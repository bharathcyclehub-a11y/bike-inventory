export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

import { randomUUID } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { errorResponse, successResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { getBooks, getInventory, getZakya } from "@/lib/integrations";
import { IntegrationRateLimitError, resolveZohoTaxIdsForPercent } from "@/lib/integrations/base";
import { getStorage } from "@/lib/storage";
import { buildKey } from "@/lib/storage/upload-policy";
import { nextSequence } from "@/lib/sequence";
import { ibSeedSql } from "@/lib/inbound/sequence";
import {
  allocateProductBatchCode,
  buildCategoryTrackingClassifier,
  getActualUsedMaxSerialNumber,
  serialPrefixFromSku,
} from "@/lib/inward/serials";
import { saveLearnedAliasesBatch } from "@/lib/invoice-extraction/learned-aliases";
import { createLogger } from "@/lib/logger";

const log = createLogger("inbound:create-from-invoice");
const SKU_KEY = "PRODUCT_SKU_NUMBER";
const LEASE_TTL_MS = 120_000;
const ZOHO_BATCH_CONCURRENCY = 4;

class ImportError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

interface InvoiceLine {
  id?: string;
  name: string;
  hsn?: string | null;
  quantity: number;
  rate: number;
  gstPercent?: number;
  taxAmount?: number;
  matchedProductId?: string | null;
  proposedSku?: string | null;
  sellingPrice?: number | null;
  brandId?: string | null;
  categoryId?: string | null;
  generateSerials?: boolean;
  serialNumbers?: string[];
  batchNumber?: string | null;
  batches?: Array<{ batchNumber: string; inQuantity: number }>;
  expenseAccountId?: string | null;
}

interface Body {
  vendorId: string;
  invoiceNumber: string;
  invoiceDate: string;
  dueDate?: string | null;
  referenceNumber?: string | null;
  lineItems: InvoiceLine[];
  taxType?: "IGST" | "CGST_SGST";
  totals: { grandTotal: number };
  unit?: string;
  salesAccountId?: string;
  purchaseAccountId?: string;
  inventoryAccountId?: string;
  fileBase64?: string | null;
  fileName?: string | null;
}

interface ZohoItemMeta {
  status: string;
  trackSerialNumber: boolean;
  trackBatchNumber: boolean;
  zohoBatches?: Array<{ batch_number?: string }>;
  hasTaxPreferences: boolean;
  fetchedViaInventory: boolean;
  billAccountId: string | null;
}

interface BillSerialSnapshotItem {
  zohoItemId: string;
  quantity: number;
  serialNumbers: string[];
  batches?: Array<{ batchNumber: string; inQuantity: number }>;
}

interface IdempotencyLeaseState {
  status: "IN_PROGRESS" | "FAILED" | "COMPLETED";
  leaseOwner: string;
  leaseExpiresAt: number;
  vendorId: string;
  organizationId: string;
  billNo: string;
  fileUrl?: string | null;
  fileName?: string | null;
  zohoBillId?: string | null;
  zohoBillNumber?: string | null;
  zohoPushProvider?: "ZAKYA_POS" | "ZOHO_INVENTORY" | "ZOHO_BOOKS" | null;
  billSerialsSnapshot?: BillSerialSnapshotItem[] | null;
  inboundShipmentId?: string | null;
  shipmentNo?: string | null;
  vendorBillId?: string | null;
  updatedAt: string;
}

function resolveBillAccountIdFromZohoItem(raw: Record<string, unknown> | null | undefined): string | null {
  if (!raw) return null;
  const itemType = String(raw.item_type || "").toLowerCase();
  const invAcc =
    typeof raw.inventory_account_id === "string" && raw.inventory_account_id
      ? raw.inventory_account_id
      : null;
  const purAcc =
    typeof raw.purchase_account_id === "string" && raw.purchase_account_id
      ? raw.purchase_account_id
      : null;
  return itemType === "inventory" ? invAcc : purAcc || invAcc;
}

function dateOnly(value: string, label: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new ImportError(`${label} must be a valid date`);
  const date = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new ImportError(`${label} must be a valid date`);
  }
  return date;
}

function buildIdempotencyKey(organizationId: string, vendorId: string, invoiceNumber: string): string {
  return `INBOUND_BILL_IDEMPOTENCY:${organizationId}:${vendorId}:${invoiceNumber.trim().toLowerCase()}`;
}

function parseLeaseState(raw: string | null | undefined): IdempotencyLeaseState | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as IdempotencyLeaseState;
  } catch {
    return null;
  }
}

async function runInBatches<T>(
  items: T[],
  batchSize: number,
  worker: (item: T) => Promise<void>,
  signal?: AbortSignal
) {
  for (let i = 0; i < items.length; i += batchSize) {
    if (signal?.aborted) {
      throw new ImportError("Request was cancelled.", 499);
    }
    const slice = items.slice(i, i + batchSize);
    await Promise.all(slice.map(worker));
  }
}

/**
 * Acquire a durable Postgres lease keyed by (organizationId, vendorId, invoiceNumber) outside any
 * long-running external API transaction so overlapping submits never double-post Zoho bills.
 */
async function acquireInboundBillLease(params: {
  idempotencyKey: string;
  vendorId: string;
  vendorName: string;
  organizationId: string;
  invoiceNumber: string;
  grandTotal: number;
  leaseOwner: string;
}) {
  return prisma.$transaction(async (tx) => {
    const existingBill = await tx.vendorBill.findUnique({
      where: { vendorId_billNo: { vendorId: params.vendorId, billNo: params.invoiceNumber } },
      include: { inboundShipment: { select: { id: true, shipmentNo: true } } },
    });

    if (existingBill?.inboundShipment) {
      if (Math.abs(existingBill.amount - params.grandTotal) > 1) {
        throw new ImportError(
          `Invoice ${params.invoiceNumber} already exists for ${params.vendorName} with a different total`,
          409
        );
      }
      return {
        alreadyImported: {
          inboundShipmentId: existingBill.inboundShipment.id,
          shipmentNo: existingBill.inboundShipment.shipmentNo,
          vendorBillId: existingBill.id,
          zohoBillId: existingBill.zohoBillId,
          zohoBillNumber: existingBill.zohoBillNumber,
          notice: "This supplier invoice was already imported to Inbound.",
        },
        existingBill,
        priorState: null as IdempotencyLeaseState | null,
      };
    }

    const rows = await tx.$queryRaw<Array<{ value: string }>>(
      Prisma.sql`SELECT "value" FROM "AppSetting" WHERE "key" = ${params.idempotencyKey} FOR UPDATE`
    );
    const prior = parseLeaseState(rows[0]?.value);

    if (prior?.status === "COMPLETED" && prior.inboundShipmentId) {
      const completedShipment = await tx.inboundShipment.findUnique({
        where: { id: prior.inboundShipmentId },
        select: {
          id: true,
          shipmentNo: true,
          totalAmount: true,
          vendorBillId: true,
          zohoBillId: true,
          zohoBillNumber: true,
        },
      });
      if (completedShipment) {
        if (Math.abs(completedShipment.totalAmount - params.grandTotal) > 1) {
          throw new ImportError(
            `Invoice ${params.invoiceNumber} already exists for ${params.vendorName} with a different total`,
            409
          );
        }
        return {
          alreadyImported: {
            inboundShipmentId: completedShipment.id,
            shipmentNo: completedShipment.shipmentNo,
            vendorBillId: completedShipment.vendorBillId || prior.vendorBillId || "",
            zohoBillId: completedShipment.zohoBillId,
            zohoBillNumber: completedShipment.zohoBillNumber,
            notice: "This supplier invoice was already imported to Inbound.",
          },
          existingBill,
          priorState: prior,
        };
      }
    }

    if (prior?.status === "IN_PROGRESS" && prior.leaseExpiresAt > Date.now()) {
      throw new ImportError(
        `Import for invoice ${params.invoiceNumber} is already in progress. Please wait a few seconds before retrying.`,
        409
      );
    }

    const nextState: IdempotencyLeaseState = {
      status: "IN_PROGRESS",
      leaseOwner: params.leaseOwner,
      leaseExpiresAt: Date.now() + LEASE_TTL_MS,
      vendorId: params.vendorId,
      organizationId: params.organizationId,
      billNo: params.invoiceNumber,
      fileUrl: prior?.fileUrl ?? null,
      fileName: prior?.fileName ?? null,
      zohoBillId: existingBill?.zohoBillId ?? prior?.zohoBillId ?? null,
      zohoBillNumber: existingBill?.zohoBillNumber ?? prior?.zohoBillNumber ?? null,
      zohoPushProvider: prior?.zohoPushProvider ?? null,
      billSerialsSnapshot: prior?.billSerialsSnapshot ?? null,
      updatedAt: new Date().toISOString(),
    };

    await tx.appSetting.upsert({
      where: { key: params.idempotencyKey },
      create: { key: params.idempotencyKey, value: JSON.stringify(nextState) },
      update: { value: JSON.stringify(nextState) },
    });

    return {
      alreadyImported: null,
      existingBill,
      priorState: nextState,
    };
  });
}

async function checkpointLeaseState(
  idempotencyKey: string,
  state: IdempotencyLeaseState,
  patch: Partial<IdempotencyLeaseState>
): Promise<IdempotencyLeaseState> {
  const next: IdempotencyLeaseState = {
    ...state,
    ...patch,
    leaseExpiresAt:
      patch.status === "COMPLETED" || patch.status === "FAILED"
        ? 0
        : Date.now() + LEASE_TTL_MS,
    updatedAt: new Date().toISOString(),
  };
  await prisma.appSetting
    .upsert({
      where: { key: idempotencyKey },
      create: { key: idempotencyKey, value: JSON.stringify(next) },
      update: { value: JSON.stringify(next) },
    })
    .catch((err) => {
      log.warn("failed to persist idempotency checkpoint", {
        key: idempotencyKey,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  return next;
}

function buildZohoItemMeta(rawItem: Record<string, unknown> | undefined, fetchedViaInventory: boolean): ZohoItemMeta {
  const taxPrefs = rawItem?.item_tax_preferences;
  const zohoBatches = Array.isArray(rawItem?.batches)
    ? (rawItem.batches as Array<{ batch_number?: string }>)
    : undefined;
  return {
    status: String(rawItem?.status || "active").toLowerCase(),
    trackSerialNumber: rawItem?.track_serial_number === true,
    trackBatchNumber: rawItem?.track_batch_number === true || rawItem?.track_batch === true,
    zohoBatches,
    hasTaxPreferences: Array.isArray(taxPrefs) && taxPrefs.length > 0,
    fetchedViaInventory,
    billAccountId: resolveBillAccountIdFromZohoItem(rawItem),
  };
}

export async function POST(req: NextRequest) {
  const resolvedDuringRun: Array<{
    id?: string;
    productId: string;
    productName: string;
    sku: string;
    zohoItemId: string;
  }> = [];

  const leaseOwner = randomUUID();
  let idempotencyKey: string | null = null;
  let leaseState: IdempotencyLeaseState | null = null;
  let leaseFinalized = false;

  try {
    const user = await requireFeature("inbound", "create");
    const body = (await req.json()) as Body;
    const invoiceNumber = body.invoiceNumber?.trim();
    if (!body.vendorId || !invoiceNumber) {
      throw new ImportError("Select a vendor and enter the supplier invoice number");
    }
    const billDate = dateOnly(body.invoiceDate, "Invoice date");
    const dueDate = body.dueDate ? dateOnly(body.dueDate, "Due date") : billDate;
    if (!Array.isArray(body.lineItems) || body.lineItems.length === 0) {
      throw new ImportError("The invoice needs at least one item");
    }
    for (const [i, li] of body.lineItems.entries()) {
      if (
        !li.name?.trim() ||
        !Number.isInteger(li.quantity) ||
        li.quantity < 1 ||
        !Number.isFinite(li.rate) ||
        li.rate < 0
      ) {
        throw new ImportError(`Line ${i + 1}: enter a name, whole quantity and valid purchase rate`);
      }
      const gst = Number(li.gstPercent ?? 0);
      if (![0, 5, 12, 18, 28].includes(gst)) {
        throw new ImportError(`Line ${i + 1}: unsupported GST rate (${gst}%). Use 0%, 5%, 12%, 18%, or 28%.`);
      }
    }

    if (!body.fileBase64 || !body.fileName || !/\.(pdf|png|jpe?g|webp)$/i.test(body.fileName)) {
      throw new ImportError("Attach the original supplier invoice PDF or image");
    }
    const fileBytes = Buffer.from(body.fileBase64, "base64");
    if (!fileBytes.length || fileBytes.length > 15 * 1024 * 1024) {
      throw new ImportError("Invoice file must be between 1 byte and 15 MB");
    }
    const extension = body.fileName.split(".").pop()!.toLowerCase();
    const mime =
      extension === "pdf"
        ? "application/pdf"
        : extension === "png"
        ? "image/png"
        : extension === "webp"
        ? "image/webp"
        : "image/jpeg";

    const [vendor, books, inventory, zakya, config] = await Promise.all([
      prisma.vendor.findUnique({
        where: { id: body.vendorId },
        select: { id: true, name: true, gstin: true, zohoVendorId: true },
      }),
      getBooks(),
      getInventory().catch(() => null),
      getZakya().catch(() => null),
      prisma.integrationConfig.findUnique({
        where: { provider: "ZOHO_BOOKS" },
        select: { organizationId: true },
      }),
    ]);

    if (!vendor) throw new ImportError("Selected vendor no longer exists", 404);
    if (!books) {
      throw new ImportError(
        "Zoho Books is not connected. Connect it in Settings → Integrations before syncing this invoice.",
        409
      );
    }
    const organizationId = config?.organizationId;
    if (!organizationId) {
      throw new ImportError("Zoho Books organization ID is missing. Check Settings → Integrations.", 409);
    }

    const serialClient = zakya ?? inventory;
    const serialProvider = zakya ? "ZAKYA_POS" : "ZOHO_INVENTORY";

    // Acquire durable DB idempotency lease before any storage or Zoho mutation.
    idempotencyKey = buildIdempotencyKey(organizationId, vendor.id, invoiceNumber);
    const leaseResult = await acquireInboundBillLease({
      idempotencyKey,
      vendorId: vendor.id,
      vendorName: vendor.name,
      organizationId,
      invoiceNumber,
      grandTotal: body.totals.grandTotal,
      leaseOwner,
    });
    if (leaseResult.alreadyImported) {
      leaseFinalized = true;
      return successResponse(leaseResult.alreadyImported);
    }
    const existingBill = leaseResult.existingBill;
    leaseState = leaseResult.priorState!;

    // Batch-load all local reference tables in parallel (eliminating per-line N+1 DB queries).
    const matchedIds = Array.from(
      new Set(body.lineItems.map((li) => li.matchedProductId).filter((id): id is string => Boolean(id)))
    );
    const proposedSkus = Array.from(
      new Set(body.lineItems.map((li) => li.proposedSku?.trim()).filter((s): s is string => Boolean(s)))
    );
    const brandIds = Array.from(
      new Set(body.lineItems.map((li) => li.brandId).filter((id): id is string => Boolean(id)))
    );

    const [candidateProducts, allCategories, loadedBrands, unbrandedBrand] = await Promise.all([
      matchedIds.length > 0 || proposedSkus.length > 0
        ? prisma.product.findMany({
            where: {
              status: "ACTIVE",
              OR: [
                ...(matchedIds.length > 0 ? [{ id: { in: matchedIds } }] : []),
                ...(proposedSkus.length > 0 ? [{ sku: { in: proposedSkus } }] : []),
              ],
            },
            include: { brand: true },
          })
        : Promise.resolve([]),
      prisma.category.findMany({ select: { id: true, name: true, parentId: true } }),
      brandIds.length > 0
        ? prisma.brand.findMany({ where: { id: { in: brandIds } } })
        : Promise.resolve([]),
      prisma.brand.findFirst({
        where: { name: { equals: "Unbranded", mode: "insensitive" } },
        select: { id: true },
      }),
    ]);

    const categoryClassifier = buildCategoryTrackingClassifier(allCategories);
    const categoryIdSet = new Set(allCategories.map((c) => c.id));
    const brandById = new Map(loadedBrands.map((b) => [b.id, b]));
    const productById = new Map(candidateProducts.map((p) => [p.id, p]));
    const productBySku = new Map(candidateProducts.map((p) => [p.sku.toLowerCase(), p]));

    let zohoVendorId = vendor.zohoVendorId;
    if (!zohoVendorId) {
      const result = await books.searchContacts(vendor.gstin || vendor.name, "vendor");
      const matched = (result.contacts || []).find(
        (contact) =>
          (vendor.gstin && contact.gst_no?.trim().toLowerCase() === vendor.gstin.trim().toLowerCase()) ||
          contact.contact_name.trim().toLowerCase() === vendor.name.trim().toLowerCase()
      );
      zohoVendorId = matched?.contact_id || null;
      if (!zohoVendorId) {
        const created = await books.createContact({ name: vendor.name, gstin: vendor.gstin || undefined });
        zohoVendorId = created.contact?.contact_id || null;
      }
      if (!zohoVendorId) throw new ImportError(`Could not link vendor ${vendor.name} to Zoho Books`);
      await prisma.vendor.update({ where: { id: vendor.id }, data: { zohoVendorId } });
    } else {
      const contactRes = await books.getContact(zohoVendorId).catch((err) => {
        if (err instanceof IntegrationRateLimitError) throw err;
        return null;
      });
      const contactStatus = String(
        (contactRes?.contact as { status?: string } | undefined)?.status || "active"
      ).toLowerCase();
      if (contactStatus !== "active") {
        throw new ImportError(
          `Vendor "${vendor.name}" is marked ${contactStatus} in Zoho. Reactivate it in Zoho Books/Zakya before creating a bill.`,
          409
        );
      }
    }

    // Check remote bill early if not already known from lease checkpoint.
    let existingRemote: { bill_id: string; bill_number: string; total?: number } | null = null;
    if (leaseState.zohoBillId) {
      existingRemote = {
        bill_id: leaseState.zohoBillId,
        bill_number: leaseState.zohoBillNumber || invoiceNumber,
        total: body.totals.grandTotal,
      };
    } else {
      const billSearch = await books.searchBills({ billNumber: invoiceNumber, vendorId: zohoVendorId });
      const foundBill = (billSearch.bills || []).find(
        (bill) =>
          bill.bill_number?.trim().toLowerCase() === invoiceNumber.toLowerCase() &&
          bill.vendor_id === zohoVendorId
      );
      if (foundBill) {
        if (foundBill.total !== undefined && Math.abs(Number(foundBill.total) - body.totals.grandTotal) > 1) {
          throw new ImportError(`Zoho bill ${invoiceNumber} exists for this vendor with a different total`, 409);
        }
        existingRemote = foundBill;
        leaseState = await checkpointLeaseState(idempotencyKey, leaseState, {
          zohoBillId: foundBill.bill_id,
          zohoBillNumber: foundBill.bill_number || invoiceNumber,
        });
      }
    }

    // Pre-resolve local matches (including interrupted retry recovery via proposedSku -> productBySku)
    type StagedLine = {
      index: number;
      li: InvoiceLine;
      local: (typeof candidateProducts)[number] | null;
      sku: string;
      productName: string;
      wantsSerials: boolean;
      isNonStock: boolean;
      isQuantityOnly: boolean;
      expenseAccountId: string | null;
      createdNewSkuNum: number | null;
      needsNewZohoItem: boolean;
      sellingPrice: number | null;
      brandName: string | null;
      existingZohoItemId: string | null;
    };

    const staged: StagedLine[] = [];
    const seenNewSkus = new Set<string>();
    const skusToLookup = new Set<string>();

    for (const [index, li] of body.lineItems.entries()) {
      let local = li.matchedProductId ? (productById.get(li.matchedProductId) ?? null) : null;
      if (li.matchedProductId && (!local || local.status !== "ACTIVE")) {
        throw new ImportError(
          `Line ${index + 1}: matched product is inactive or no longer exists. Re-match the line first.`,
          409
        );
      }

      const rawProposedSku = li.proposedSku?.trim() || "";
      const effectiveCategoryIdPreliminary = local ? local.categoryId : li.categoryId ?? null;
      const preliminaryClass = categoryClassifier.classifyLine({
        sku: local?.sku || rawProposedSku,
        hsn: li.hsn,
        categoryId: effectiveCategoryIdPreliminary,
      });

      if (preliminaryClass.isNonStock) {
        if (!li.expenseAccountId?.trim()) {
          throw new ImportError(
            `Line ${index + 1}: select an Expense or Fixed-Asset account for Store Purchase Equipment.`
          );
        }
        staged.push({
          index,
          li,
          local: null,
          sku: "NON_STOCK",
          productName: li.name.trim(),
          wantsSerials: false,
          isNonStock: true,
          isQuantityOnly: true,
          expenseAccountId: li.expenseAccountId.trim(),
          createdNewSkuNum: null,
          needsNewZohoItem: false,
          sellingPrice: null,
          brandName: null,
          existingZohoItemId: null,
        });
        continue;
      }

      if (!local && rawProposedSku) {
        const existingLocalBySku = productBySku.get(rawProposedSku.toLowerCase()) ?? null;
        if (existingLocalBySku) {
          if (
            existingLocalBySku.status === "ACTIVE" &&
            existingLocalBySku.name.trim().toLowerCase() === li.name.trim().toLowerCase()
          ) {
            local = existingLocalBySku;
          } else {
            throw new ImportError(
              `Line ${index + 1}: SKU ${rawProposedSku} already belongs to local product ${existingLocalBySku.name}`,
              409
            );
          }
        }
      }

      const sku = local?.sku || rawProposedSku;
      const productName = local?.name || li.name.trim();
      const effectiveCategoryId = local ? local.categoryId : li.categoryId ?? null;
      const { isNonStock, isQuantityOnly, isCycle } = categoryClassifier.classifyLine({
        sku,
        hsn: li.hsn,
        categoryId: effectiveCategoryId,
      });

      // Quantity-only Spares & Accessories never generate or enable serials regardless of HSN/UI state.
      const wantsSerials = isQuantityOnly
        ? false
        : typeof li.generateSerials === "boolean"
        ? li.generateSerials
        : isCycle;

      let existingZohoItemId = local?.zohoItemId || null;
      if (!existingZohoItemId && sku) {
        if (!local) {
          const upperSku = sku.toUpperCase();
          if (seenNewSkus.has(upperSku)) {
            throw new ImportError(`Line ${index + 1}: duplicate SKU ${sku} on this invoice`, 409);
          }
          seenNewSkus.add(upperSku);
        }
        skusToLookup.add(sku);
      }

      staged.push({
        index,
        li,
        local,
        sku,
        productName,
        wantsSerials,
        isNonStock,
        isQuantityOnly,
        expenseAccountId: null,
        createdNewSkuNum: null,
        needsNewZohoItem: false,
        sellingPrice: local?.sellingPrice || li.sellingPrice || null,
        brandName: local?.brand?.name || (li.brandId ? brandById.get(li.brandId)?.name ?? null : null),
        existingZohoItemId,
      });
    }

    const zohoBySku =
      skusToLookup.size > 0
        ? await books.findItemsByExactSkus(Array.from(skusToLookup))
        : new Map();

    // Check SKU collisions & determine which lines actually need new Zoho items BEFORE calling accounts/creates.
    let anyNeedsZohoCreate = false;
    let anyNonStock = false;
    for (const st of staged) {
      if (st.isNonStock) {
        anyNonStock = true;
        continue;
      }
      if (!st.existingZohoItemId && st.sku) {
        const sameSku = zohoBySku.get(st.sku) ?? [];
        if (sameSku.length > 1) {
          throw new ImportError(`Line ${st.index + 1}: SKU ${st.sku} matches multiple Zoho items`, 409);
        }
        if (sameSku.length === 1) {
          const found = sameSku[0];
          if (found.status?.toLowerCase() !== "active") {
            throw new ImportError(
              `Line ${st.index + 1}: SKU ${st.sku} belongs to inactive Zoho item ${found.name}`,
              409
            );
          }
          if (found.name.trim().toLowerCase() !== st.productName.trim().toLowerCase()) {
            throw new ImportError(
              `Line ${st.index + 1}: SKU ${st.sku} already belongs to Zoho item ${found.name}`,
              409
            );
          }
          st.existingZohoItemId = found.item_id;
        }
      }

      if (!st.local) {
        if (!st.li.brandId || !st.li.categoryId) {
          throw new ImportError(`Line ${st.index + 1}: choose a brand and category for the new product`);
        }
        if (!brandById.has(st.li.brandId) || !categoryIdSet.has(st.li.categoryId)) {
          throw new ImportError(`Line ${st.index + 1}: brand or category no longer exists`, 409);
        }
        if (!st.sellingPrice || !Number.isFinite(st.sellingPrice) || st.sellingPrice <= 0) {
          throw new ImportError(`Line ${st.index + 1}: enter a selling price for the new item`);
        }
      }

      if (!st.existingZohoItemId) {
        const skuNumMatch = /^(?:[A-Z0-9]+-)?([1-9][0-9]*)$/i.exec(st.sku);
        if (!skuNumMatch) {
          throw new ImportError(
            `Line ${st.index + 1}: select an existing product or enter a SKU ending in a numeric sequence from Settings → Product SKU`
          );
        }
        if (!st.sellingPrice || !Number.isFinite(st.sellingPrice) || st.sellingPrice <= 0) {
          throw new ImportError(`Line ${st.index + 1}: enter a selling price for the new Zoho item`);
        }
        if (!st.local) {
          st.createdNewSkuNum = Number(skuNumMatch[1]);
        } else if (!st.brandName) {
          throw new ImportError(`Line ${st.index + 1}: choose a valid brand`);
        }
        st.needsNewZohoItem = true;
        anyNeedsZohoCreate = true;
      }
    }

    // Fetch Zoho item accounts ONLY if at least one Zoho item genuinely needs creation.
    let resolvedSalesAccountId = body.salesAccountId || "";
    let resolvedPurchaseAccountId = body.purchaseAccountId || "";
    let resolvedInventoryAccountId = body.inventoryAccountId || "";

    if (anyNeedsZohoCreate || anyNonStock) {
      const accounts = await books.listItemAccounts();
      const accountById = new Map(accounts.map((a) => [a.account_id, a]));

      for (const st of staged) {
        if (!st.isNonStock) continue;
        const expAcc = st.expenseAccountId ? accountById.get(st.expenseAccountId) : undefined;
        if (!expAcc || !/expense|other_expense|fixed_asset|cost_of_goods_sold/i.test(expAcc.account_type)) {
          throw new ImportError(
            `Line ${st.index + 1}: select a valid Expense, Fixed Asset, or COGS account for Store Purchase Equipment.`
          );
        }
      }

      if (anyNeedsZohoCreate) {
      const accounts = await books.listItemAccounts();
      const accountById = new Map(accounts.map((a) => [a.account_id, a]));

      const salesAcc = accountById.get(resolvedSalesAccountId);
      if (!salesAcc || !["income", "other_income"].includes(salesAcc.account_type)) {
        const fallback =
          accounts.find((a) => a.account_type === "income" && /^sales$/i.test(a.account_name.trim())) ||
          accounts.find((a) => a.account_type === "income" && /sales/i.test(a.account_name)) ||
          accounts.find((a) => a.account_type === "income");
        if (fallback) resolvedSalesAccountId = fallback.account_id;
      }

      const purchaseAcc = accountById.get(resolvedPurchaseAccountId);
      if (!purchaseAcc || !["cost_of_goods_sold", "expense"].includes(purchaseAcc.account_type)) {
        const fallback =
          accounts.find(
            (a) => a.account_type === "cost_of_goods_sold" && /cost of goods sold/i.test(a.account_name)
          ) ||
          accounts.find((a) => a.account_type === "cost_of_goods_sold") ||
          accounts.find((a) => a.account_type === "expense" && /purchase|cogs/i.test(a.account_name));
        if (fallback) resolvedPurchaseAccountId = fallback.account_id;
      }

      const invAcc = accountById.get(resolvedInventoryAccountId);
      if (!invAcc || invAcc.account_type !== "stock") {
        const fallback =
          accounts.find((a) => a.account_type === "stock" && /inventory asset/i.test(a.account_name)) ||
          accounts.find((a) => a.account_type === "stock");
        if (fallback) resolvedInventoryAccountId = fallback.account_id;
      }

      if (
        anyNeedsZohoCreate &&
        (!body.unit?.trim() ||
          !accountById.has(resolvedSalesAccountId) ||
          !accountById.has(resolvedPurchaseAccountId) ||
          accountById.get(resolvedInventoryAccountId)?.account_type !== "stock")
      ) {
        throw new ImportError(
          "New items need a unit and valid Zoho Books Sales (Income), Cost of Goods Sold, and Inventory Asset (Stock) accounts"
        );
      }
      }
    }

    // Pre-fetch distinct existing Zoho items once per unique ID (bounded concurrency = 4).
    const distinctZohoIds = Array.from(
      new Set(
        staged
          .map((st) => st.existingZohoItemId)
          .filter((id): id is string => Boolean(id))
      )
    );
    const zohoItemMeta = new Map<string, ZohoItemMeta>();
    await runInBatches(
      distinctZohoIds,
      ZOHO_BATCH_CONCURRENCY,
      async (id) => {
        if (serialClient) {
          const inv = await serialClient.getItem(id).catch(() => null);
          if (inv?.item) {
            zohoItemMeta.set(id, buildZohoItemMeta(inv.item as Record<string, unknown>, true));
            return;
          }
        }
        const detail = await books.getItem(id);
        zohoItemMeta.set(id, buildZohoItemMeta(detail.item as Record<string, unknown> | undefined, false));
      },
      req.signal
    );

    // Check active status on all existing Zoho items & plan deduplicated per-itemId updates.
    const itemNeedsSerialEnable = new Set<string>();
    const itemNeedsTaxBackfill = new Map<string, number>();

    for (const st of staged) {
      const id = st.existingZohoItemId;
      if (!id) continue;
      const meta = zohoItemMeta.get(id);
      if (meta && meta.status !== "active") {
        throw new ImportError(
          `Line ${st.index + 1}: Zoho item ${st.sku} is inactive. Activate or choose another item.`,
          409
        );
      }
      if (meta?.trackBatchNumber && Array.isArray(st.li.batches) && st.li.batches.length > 0) {
        const invalidBatch = st.li.batches.some(
          (b) => !b.batchNumber?.trim() || !Number.isFinite(b.inQuantity) || b.inQuantity <= 0
        );
        const batchSum = st.li.batches.reduce((s, b) => s + Number(b.inQuantity || 0), 0);
        if (invalidBatch || Math.abs(batchSum - st.li.quantity) > 0.001) {
          throw new ImportError(
            `Line ${st.index + 1}: split batch quantities (${batchSum}) must equal line quantity (${st.li.quantity}).`,
            400
          );
        }
      }
      if (st.wantsSerials && meta && !meta.trackSerialNumber && serialClient) {
        itemNeedsSerialEnable.add(id);
      }
      if (meta && !meta.hasTaxPreferences && !itemNeedsTaxBackfill.has(id)) {
        itemNeedsTaxBackfill.set(id, st.li.gstPercent ?? 5);
      }
    }

    // Execute deduplicated Zoho item updates in parallel batches (max 1 write per itemId).
    const updateIds = Array.from(new Set([...itemNeedsSerialEnable, ...itemNeedsTaxBackfill.keys()]));
    await runInBatches(
      updateIds,
      ZOHO_BATCH_CONCURRENCY,
      async (itemId) => {
        const meta = zohoItemMeta.get(itemId);
        if (!meta) return;

        if (itemNeedsSerialEnable.has(itemId) && serialClient && !meta.trackSerialNumber) {
          const updatedSerial = await serialClient
            .updateItem(itemId, { track_serial_number: true })
            .catch((err) => {
              if (err instanceof IntegrationRateLimitError) throw err;
              log.warn("could not enable serial tracking on existing Zoho item", {
                itemId,
                provider: serialProvider,
                error: err instanceof Error ? err.message : String(err),
              });
              return null;
            });
          if (updatedSerial?.item) {
            meta.trackSerialNumber = true;
          }
        }

        const taxGst = itemNeedsTaxBackfill.get(itemId);
        if (taxGst !== undefined && !meta.hasTaxPreferences) {
          const { intraTaxId, interTaxId } = resolveZohoTaxIdsForPercent(taxGst);
          const updater = serialClient ?? books;
          const updatedTax = await updater
            .updateItem(itemId, {
              is_taxable: true,
              item_tax_preferences: [
                { tax_specification: "intra", tax_id: intraTaxId },
                { tax_specification: "inter", tax_id: interTaxId },
              ],
            })
            .catch((err) => {
              if (err instanceof IntegrationRateLimitError) throw err;
              log.warn("could not backfill tax preferences on existing Zoho item", {
                itemId,
                provider: serialClient ? serialProvider : "ZOHO_BOOKS",
                error: err instanceof Error ? err.message : String(err),
              });
              return null;
            });
          if (updatedTax?.item) {
            meta.hasTaxPreferences = true;
          }
        }
      },
      req.signal
    );

    // Create missing Zoho items + local Products in bounded batches of 4, checkpointing locally
    // right away so interrupted retries never duplicate Zoho items.
    const linesNeedingZohoCreate = staged.filter((st) => st.needsNewZohoItem);
    await runInBatches(
      linesNeedingZohoCreate,
      ZOHO_BATCH_CONCURRENCY,
      async (st) => {
        const { intraTaxId, interTaxId } = resolveZohoTaxIdsForPercent(st.li.gstPercent ?? 5);
        let newItemId: string | null = null;
        let isTracked = false;

        if (st.wantsSerials && serialClient) {
          const created = await serialClient.createItem({
            name: st.productName,
            sku: st.sku,
            unit: body.unit!.trim(),
            rate: st.sellingPrice!,
            purchase_rate: st.li.rate,
            account_id: resolvedSalesAccountId,
            purchase_account_id: resolvedPurchaseAccountId,
            inventory_account_id: resolvedInventoryAccountId,
            inventory_valuation_method: "fifo",
            hsn_or_sac: st.li.hsn || undefined,
            brand: st.brandName!,
            vendor_id: zohoVendorId!,
            is_taxable: true,
            item_tax_preferences: [
              { tax_specification: "intra", tax_id: intraTaxId },
              { tax_specification: "inter", tax_id: interTaxId },
            ],
            track_serial_number: true,
            item_type: "inventory",
            product_type: "goods",
          });
          newItemId = created.item?.item_id || null;
          isTracked = Boolean(newItemId);
        } else {
          const created = await books.createItem({
            name: st.productName,
            sku: st.sku,
            unit: body.unit!.trim(),
            sellingPrice: st.sellingPrice!,
            costPrice: st.li.rate,
            salesAccountId: resolvedSalesAccountId,
            purchaseAccountId: resolvedPurchaseAccountId,
            inventoryAccountId: resolvedInventoryAccountId,
            hsnCode: st.li.hsn,
            brand: st.brandName!,
            vendorId: zohoVendorId!,
            taxPreferences: [
              { specification: "intra", taxId: intraTaxId },
              { specification: "inter", taxId: interTaxId },
            ],
          });
          newItemId = created.item?.item_id || null;
        }

        if (!newItemId) {
          throw new ImportError(`Line ${st.index + 1}: Zoho did not return an item ID for ${st.sku}`, 502);
        }

        st.existingZohoItemId = newItemId;
        zohoItemMeta.set(newItemId, {
          status: "active",
          trackSerialNumber: isTracked,
          trackBatchNumber: false,
          hasTaxPreferences: true,
          fetchedViaInventory: st.wantsSerials && Boolean(serialClient),
          billAccountId: resolvedInventoryAccountId,
        });

        if (st.local && !st.local.zohoItemId) {
          await prisma.product.update({
            where: { id: st.local.id },
            data: { zohoItemId: newItemId },
          });
        } else if (!st.local) {
          const createdLocal = await prisma.product.create({
            data: {
              name: st.productName,
              sku: st.sku,
              zohoItemId: newItemId,
              brandId: st.li.brandId!,
              categoryId: st.li.categoryId!,
              costPrice: st.li.rate,
              sellingPrice: st.sellingPrice!,
              mrp: st.sellingPrice!,
              hsnCode: st.li.hsn || null,
              gstRate: st.li.gstPercent || 0,
              reorderVendorId: vendor.id,
            },
            include: { brand: true },
          });
          st.local = createdLocal;
          if (st.createdNewSkuNum !== null) {
            await prisma.$executeRaw(Prisma.sql`
              INSERT INTO counter (key, current) VALUES (${SKU_KEY}, ${st.createdNewSkuNum})
              ON CONFLICT (key) DO UPDATE SET current = GREATEST(counter.current, EXCLUDED.current)
            `);
          }
        }
      },
      req.signal
    );

    // Create any remaining local Products for lines that resolved to an existing Zoho item ID.
    const linesNeedingLocalCreate = staged.filter((st) => !st.isNonStock && !st.local && st.existingZohoItemId);
    for (const st of linesNeedingLocalCreate) {
      const createdLocal = await prisma.product.create({
        data: {
          name: st.productName,
          sku: st.sku,
          zohoItemId: st.existingZohoItemId!,
          brandId: st.li.brandId!,
          categoryId: st.li.categoryId!,
          costPrice: st.li.rate,
          sellingPrice: st.sellingPrice!,
          mrp: st.sellingPrice!,
          hsnCode: st.li.hsn || null,
          gstRate: st.li.gstPercent || 0,
          reorderVendorId: vendor.id,
        },
        include: { brand: true },
      });
      st.local = createdLocal;
    }

    // Ensure any existing local product missing zohoItemId (e.g., matched by SKU in Zoho) is linked.
    const productsToLink = staged.filter(
      (st) => !st.isNonStock && st.local && !st.local.zohoItemId && st.existingZohoItemId
    );
    await Promise.all(
      productsToLink.map((st) =>
        prisma.product.update({
          where: { id: st.local!.id },
          data: { zohoItemId: st.existingZohoItemId! },
        })
      )
    );

    const processed: Array<
      InvoiceLine & {
        productId: string | null;
        zohoItemId: string | null;
        sku: string;
        productName: string;
        isNonStock: boolean;
        wantsSerials: boolean;
        zohoSerialTracked: boolean;
        zohoBatchTracked: boolean;
        billAccountId: string | null;
        serialNumbers: string[];
        allocatedBatches: Array<{ batchNumber: string; inQuantity: number }>;
      }
    > = [];

    for (const st of staged) {
      if (st.isNonStock) {
        processed.push({
          ...st.li,
          productId: null,
          zohoItemId: null,
          sku: "NON_STOCK",
          productName: st.productName,
          isNonStock: true,
          wantsSerials: false,
          zohoSerialTracked: false,
          zohoBatchTracked: false,
          billAccountId: st.expenseAccountId,
          serialNumbers: [],
          allocatedBatches: [],
        });
        continue;
      }

      const productId = st.local!.id;
      const itemId = st.existingZohoItemId!;
      const meta = zohoItemMeta.get(itemId);
      const zohoBatchTracked = Boolean(meta?.trackBatchNumber);
      // Batch-tracked products never generate individual serial numbers.
      const zohoSerialTracked = !zohoBatchTracked && Boolean(meta?.trackSerialNumber);
      const effectiveWantsSerials = zohoBatchTracked ? false : (st.wantsSerials || zohoSerialTracked);
      const customSerials =
        !zohoBatchTracked && Array.isArray(st.li.serialNumbers) && st.li.serialNumbers.length > 0
          ? st.li.serialNumbers
          : [];
      const suppliedBatches: Array<{ batchNumber: string; inQuantity: number }> = zohoBatchTracked
        ? Array.isArray(st.li.batches) && st.li.batches.length > 0
          ? st.li.batches.map((b) => ({
              batchNumber: b.batchNumber.trim(),
              inQuantity: Number(b.inQuantity),
            }))
          : st.li.batchNumber?.trim()
          ? [{ batchNumber: st.li.batchNumber.trim(), inQuantity: st.li.quantity }]
          : []
        : [];

      processed.push({
        ...st.li,
        productId,
        zohoItemId: itemId,
        sku: st.sku,
        productName: st.productName,
        isNonStock: false,
        wantsSerials: effectiveWantsSerials,
        zohoSerialTracked,
        zohoBatchTracked,
        billAccountId: meta?.billAccountId ?? null,
        serialNumbers: customSerials,
        allocatedBatches: suppliedBatches,
      });

      resolvedDuringRun.push({
        id: st.li.id,
        productId,
        productName: st.productName,
        sku: st.sku,
        zohoItemId: itemId,
      });
    }

    // 1) Validate manually supplied serial numbers in one batched DB query.
    const seenSerials = new Set<string>();
    const allCustomSerials: string[] = [];
    for (const [index, li] of processed.entries()) {
      if (!li.wantsSerials || li.serialNumbers.length === 0) {
        if (!li.wantsSerials) li.serialNumbers = [];
        continue;
      }
      const cleaned = li.serialNumbers.map((s) => s.trim()).filter(Boolean);
      if (cleaned.length !== li.quantity) {
        throw new ImportError(`Line ${index + 1}: provide exactly ${li.quantity} serial number(s)`, 400);
      }
      for (const sn of cleaned) {
        const upper = sn.toUpperCase();
        if (seenSerials.has(upper)) {
          throw new ImportError(`Line ${index + 1}: duplicate serial number "${sn}" on this invoice`, 409);
        }
        seenSerials.add(upper);
        allCustomSerials.push(sn);
      }
      li.serialNumbers = cleaned;
    }

    if (allCustomSerials.length > 0) {
      const existingUnits = await prisma.inventoryUnit.findMany({
        where: { unitCode: { in: allCustomSerials } },
        select: { unitCode: true },
      });
      if (existingUnits.length > 0) {
        throw new ImportError(
          `Serial number "${existingUnits[0].unitCode}" already exists in inventory`,
          409
        );
      }
    }

    // 2) If resuming after an interrupted attempt or existing remote Zoho bill, reuse exact
    //    checkpointed serials & batch numbers so retries never mint duplicates or shift offsets.
    const maxAllocatedByPrefix = new Map<string, number>();
    const snapshot = leaseState.billSerialsSnapshot;
    const stockLines = processed.filter((li) => !li.isNonStock && Boolean(li.zohoItemId));
    const canRestoreSnapshot =
      Array.isArray(snapshot) &&
      snapshot.length === stockLines.length &&
      snapshot.every(
        (snap, idx) =>
          snap.zohoItemId === stockLines[idx].zohoItemId && snap.quantity === stockLines[idx].quantity
      );

    if (canRestoreSnapshot && snapshot) {
      for (let idx = 0; idx < stockLines.length; idx++) {
        const li = stockLines[idx];
        const snapSerials = snapshot[idx].serialNumbers;
        const snapBatches = snapshot[idx].batches;
        if (li.zohoBatchTracked && li.allocatedBatches.length === 0 && Array.isArray(snapBatches) && snapBatches.length > 0) {
          li.allocatedBatches = snapBatches;
        }
        if (!li.wantsSerials) continue;
        if (li.serialNumbers.length === 0 && snapSerials.length === li.quantity) {
          li.serialNumbers = snapSerials;
          const prefix = serialPrefixFromSku(li.sku, li.productId || undefined);
          const trailing = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-([0-9]+)$`, "i");
          for (const sn of snapSerials) {
            seenSerials.add(sn.toUpperCase());
            const m = trailing.exec(sn);
            if (m) {
              const n = Number.parseInt(m[1], 10);
              maxAllocatedByPrefix.set(prefix, Math.max(maxAllocatedByPrefix.get(prefix) ?? 0, n));
            }
          }
        }
      }
    }

    // 3) Allocate remaining auto-serials; query Zakya /items/serialnumbers ONLY when the Zoho item
    //    genuinely has `track_serial_number === true`, failing fast on 429 cooldowns.
    const autoPrefixMap = new Map<string, { zohoItemId: string; zohoTracked: boolean }>();
    for (const li of processed) {
      if (li.isNonStock || !li.wantsSerials || li.serialNumbers.length > 0 || !li.productId || !li.zohoItemId) continue;
      const prefix = serialPrefixFromSku(li.sku, li.productId);
      const prev = autoPrefixMap.get(prefix);
      if (!prev) {
        autoPrefixMap.set(prefix, { zohoItemId: li.zohoItemId, zohoTracked: li.zohoSerialTracked });
      } else if (li.zohoSerialTracked && !prev.zohoTracked) {
        prev.zohoTracked = true;
        prev.zohoItemId = li.zohoItemId;
      }
    }

    const baseMaxByPrefix = new Map<string, number>();
    await runInBatches(
      Array.from(autoPrefixMap.entries()),
      ZOHO_BATCH_CONCURRENCY,
      async ([prefix, info]) => {
        const [localUsedMax, zohoMax] = await Promise.all([
          getActualUsedMaxSerialNumber(prisma, prefix),
          info.zohoTracked && serialClient
            ? serialClient.getLastSerialNumberForPrefix(info.zohoItemId, prefix, {
                throwOnRateLimit: true,
                signal: req.signal,
              })
            : Promise.resolve(0),
        ]);
        baseMaxByPrefix.set(prefix, Math.max(localUsedMax, zohoMax));
      },
      req.signal
    );

    const nextCursorByPrefix = new Map<string, number>();
    for (const li of processed) {
      if (li.isNonStock || !li.wantsSerials || li.serialNumbers.length > 0 || !li.productId) continue;

      const prefix = serialPrefixFromSku(li.sku, li.productId);
      let cursor = nextCursorByPrefix.get(prefix) ?? (baseMaxByPrefix.get(prefix) ?? 0) + 1;
      const allocated: string[] = [];
      while (allocated.length < li.quantity) {
        const candidate = `${prefix}-${cursor}`;
        const upper = candidate.toUpperCase();
        if (!seenSerials.has(upper)) {
          seenSerials.add(upper);
          allocated.push(candidate);
          maxAllocatedByPrefix.set(prefix, cursor);
        }
        cursor++;
      }
      nextCursorByPrefix.set(prefix, cursor);
      li.serialNumbers = allocated;
    }

    // 4) Auto-allocate unique internal batch numbers (`{SKU}-B{N}`) for any batch-tracked
    //    lines that did not receive explicit supplier/split batches.
    for (const li of processed) {
      if (li.isNonStock || !li.zohoBatchTracked || li.allocatedBatches.length > 0 || !li.zohoItemId) continue;
      const meta = zohoItemMeta.get(li.zohoItemId);
      const batchNumber = await allocateProductBatchCode(prisma, li.sku, meta?.zohoBatches);
      li.allocatedBatches = [{ batchNumber, inQuantity: li.quantity }];
    }

    // Route bills through Zakya (paid plan) whenever Zakya/Inventory is connected,
    // supporting serialized, batch-tracked, quantity-only, and non-stock expense/asset lines in one bill.
    const billClient = serialClient ?? books;
    const zohoPushProvider = zakya ? "ZAKYA_POS" : inventory ? "ZOHO_INVENTORY" : "ZOHO_BOOKS";

    // Upload invoice attachment only once (reuse checkpointed fileUrl on retry) after all validations pass.
    let fileUrl = leaseState.fileUrl || null;
    if (!fileUrl) {
      const storage = await getStorage();
      fileUrl = await storage.put(buildKey("inbound/invoices/", body.fileName), fileBytes, mime);
    }

    // Checkpoint serial allocation + fileUrl BEFORE calling billClient.createBill so a post-bill
    // interrupted DB commit resumes cleanly with identical serial numbers and zero extra uploads.
    leaseState = await checkpointLeaseState(idempotencyKey, leaseState, {
      fileUrl,
      fileName: body.fileName,
      zohoPushProvider,
      billSerialsSnapshot: processed
        .filter((li) => !li.isNonStock && Boolean(li.zohoItemId))
        .map((li) => ({
          zohoItemId: li.zohoItemId!,
          quantity: li.quantity,
          serialNumbers: li.serialNumbers,
          batches: li.allocatedBatches.length > 0 ? li.allocatedBatches : undefined,
        })),
    });

    const zohoBillLines: Array<{
      name: string;
      itemId?: string;
      quantity: number;
      rate: number;
      gstPercent: number;
      hsn?: string;
      accountId?: string;
      serialNumbers?: string[];
      batches?: Array<{ batchNumber: string; inQuantity: number }>;
    }> = [];
    const billLineIdxByKey = new Map<string, number>();
    for (const li of processed) {
      if (li.isNonStock) {
        const mergeKey = `NON_STOCK|${li.billAccountId || ""}|${li.name.trim().toLowerCase()}|${li.rate}|${li.gstPercent || 0}`;
        const existingIdx = billLineIdxByKey.get(mergeKey);
        if (existingIdx !== undefined) {
          zohoBillLines[existingIdx].quantity += li.quantity;
        } else {
          billLineIdxByKey.set(mergeKey, zohoBillLines.length);
          zohoBillLines.push({
            name: li.name.trim(),
            quantity: li.quantity,
            rate: li.rate,
            gstPercent: li.gstPercent || 0,
            hsn: li.hsn || undefined,
            accountId: li.billAccountId || undefined,
          });
        }
        continue;
      }
      const serials =
        zohoPushProvider !== "ZOHO_BOOKS" && li.zohoSerialTracked && li.serialNumbers.length > 0
          ? li.serialNumbers
          : undefined;
      const batches =
        zohoPushProvider !== "ZOHO_BOOKS" && li.zohoBatchTracked && li.allocatedBatches.length > 0
          ? li.allocatedBatches.map((b) => ({ ...b }))
          : undefined;
      const mergeKey = `${li.zohoItemId}|${li.rate}|${li.gstPercent || 0}|${li.billAccountId || ""}`;
      const existingIdx = billLineIdxByKey.get(mergeKey);
      if (existingIdx !== undefined) {
        const target = zohoBillLines[existingIdx];
        target.quantity += li.quantity;
        if (serials) {
          target.serialNumbers = [...(target.serialNumbers || []), ...serials];
        }
        if (batches) {
          const existingBatches = [...(target.batches || [])];
          for (const incoming of batches) {
            const match = existingBatches.find((b) => b.batchNumber === incoming.batchNumber);
            if (match) {
              match.inQuantity += incoming.inQuantity;
            } else {
              existingBatches.push({ ...incoming });
            }
          }
          target.batches = existingBatches;
        }
      } else {
        billLineIdxByKey.set(mergeKey, zohoBillLines.length);
        zohoBillLines.push({
          name: li.name.trim(),
          itemId: li.zohoItemId || undefined,
          quantity: li.quantity,
          rate: li.rate,
          gstPercent: li.gstPercent || 0,
          hsn: li.hsn || undefined,
          accountId: li.billAccountId || undefined,
          serialNumbers: serials ? [...serials] : undefined,
          batches,
        });
      }
    }

    if (!existingRemote && req.signal.aborted) {
      throw new ImportError("Request cancelled before posting bill to Zoho.", 499);
    }

    const createdBill = existingRemote
      ? null
      : await billClient.createBill({
          vendorId: zohoVendorId,
          vendorName: vendor.name,
          billNo: invoiceNumber,
          billDate: body.invoiceDate,
          dueDate: body.dueDate || body.invoiceDate,
          referenceNumber: body.referenceNumber || undefined,
          gstNo: vendor.gstin || undefined,
          taxType: body.taxType,
          isDraft: zohoPushProvider === "ZOHO_BOOKS",
          lineItems: zohoBillLines,
        });

    const zohoBillId = existingRemote?.bill_id || createdBill?.bill?.bill_id;
    const zohoBillNumber = existingRemote?.bill_number || createdBill?.bill?.bill_number || invoiceNumber;
    if (!zohoBillId) {
      throw new ImportError("Zoho did not return a bill ID. Check Zoho before retrying.", 502);
    }

    // Record zohoBillId durably outside any long transaction immediately after remote creation.
    if (createdBill) {
      leaseState = await checkpointLeaseState(idempotencyKey, leaseState, {
        zohoBillId,
        zohoBillNumber,
        zohoPushProvider,
      });
    }

    // Resolve shipment brand in memory from inventory products, falling back to Unbranded for
    // mixed-brand or purely non-stock ("Store Purchase Equipment") invoices.
    const inventoryStaged = staged.filter((st) => !st.isNonStock && st.local);
    const distinctBrandIds = new Set(inventoryStaged.map((st) => st.local!.brandId));
    let shipmentBrandId = inventoryStaged[0]?.local!.brandId ?? "";
    let leadDays = inventoryStaged[0]?.local!.brand?.leadDays || 7;
    if (distinctBrandIds.size !== 1) {
      if (!unbrandedBrand) {
        throw new ImportError("Mixed-brand or non-stock invoice needs the seeded Unbranded brand", 409);
      }
      shipmentBrandId = unbrandedBrand.id;
      leadDays = 7;
    }
    const allNonStock = processed.every((li) => li.isNonStock);
    const nonStockCategory = allNonStock
      ? allCategories.find((c) => c.name.trim().toLowerCase() === "store purchase equipment") ?? null
      : null;
    const expected = new Date(billDate);
    expected.setUTCDate(expected.getUTCDate() + leadDays);
    const prefix = `IB-${new Date().getFullYear()}${String(new Date().getMonth() + 1).padStart(2, "0")}`;

    // Single short local DB transaction — zero external API calls inside.
    const result = await prisma.$transaction(async (tx) => {
      const shipmentNo = `${prefix}-${await nextSequence(tx, prefix, 4, ibSeedSql(prefix))}`;
      const vendorBill = existingBill
        ? await tx.vendorBill.update({
            where: { id: existingBill.id },
            data: { zohoBillId, zohoBillNumber, zohoOrganizationId: organizationId },
          })
        : await tx.vendorBill.create({
            data: {
              vendorId: vendor.id,
              billNo: invoiceNumber,
              billDate,
              dueDate,
              amount: body.totals.grandTotal,
              zohoBillId,
              zohoBillNumber,
              zohoOrganizationId: organizationId,
            },
          });

      const shipment = await tx.inboundShipment.create({
        data: {
          shipmentNo,
          brandId: shipmentBrandId,
          vendorId: vendor.id,
          billNo: invoiceNumber,
          billDate,
          expectedDeliveryDate: expected,
          status: allNonStock ? "DELIVERED" : undefined,
          categoryId: nonStockCategory?.id ?? undefined,
          deliveredAt: allNonStock ? new Date() : undefined,
          putawayAt: allNonStock ? new Date() : undefined,
          totalAmount: body.totals.grandTotal,
          totalItems: processed.length,
          createdById: user.id,
          vendorBillId: vendorBill.id,
          zohoBillId,
          zohoBillNumber,
          zohoPushStatus: "PUSHED",
          zohoPushProvider,
          zohoPushedAt: new Date(),
          billPdfUrl: extension === "pdf" ? fileUrl : null,
          billImageUrl: extension === "pdf" ? null : fileUrl,
          lineItems: {
            create: processed.map((li) => ({
              productName: li.name.trim(),
              productId: li.productId,
              sku: li.sku,
              quantity: li.quantity,
              rate: li.rate,
              gstPercent: li.gstPercent || 0,
              gstAmount: li.taxAmount || 0,
              amount: li.quantity * li.rate + (li.taxAmount || 0),
              hsn: li.hsn || null,
              isSerialized: li.isNonStock ? false : li.wantsSerials,
              serialNumbers: li.isNonStock ? [] : li.serialNumbers,
              isDelivered: li.isNonStock ? true : false,
              deliveredQty: li.isNonStock ? li.quantity : 0,
            })),
          },
        },
        include: {
          lineItems: {
            select: { id: true, productId: true, isSerialized: true, serialNumbers: true },
          },
        },
      });

      const unitRows: Prisma.InventoryUnitCreateManyInput[] = [];
      const hasAnySerializedLine = shipment.lineItems.some(
        (line) => line.isSerialized && line.productId && line.serialNumbers.length > 0
      );
      if (hasAnySerializedLine) {
        const primaryOrder = [
          { store: { sortOrder: "asc" as const } },
          { store: { createdAt: "asc" as const } },
          { sortOrder: "asc" as const },
          { createdAt: "asc" as const },
        ];
        const defaultWarehouse =
          (user.warehouseIds.length > 0
            ? await tx.warehouse.findFirst({
                where: { id: { in: user.warehouseIds }, isActive: true },
                select: { id: true },
                orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
              })
            : null) ??
          (user.storeIds.length > 0
            ? await tx.warehouse.findFirst({
                where: { storeId: { in: user.storeIds }, isActive: true, kind: "GODOWN" },
                select: { id: true },
                orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
              })
            : null) ??
          (await tx.warehouse.findFirst({
            where: { isActive: true, kind: "GODOWN" },
            select: { id: true },
            orderBy: primaryOrder,
          })) ??
          (await tx.warehouse.findFirst({
            where: { isActive: true },
            select: { id: true },
            orderBy: primaryOrder,
          }));
        if (!defaultWarehouse) {
          throw new ImportError("No active warehouse found to assign expected serial units", 409);
        }
        for (const line of shipment.lineItems) {
          if (!line.isSerialized || !line.productId || line.serialNumbers.length === 0) continue;
          for (const unitCode of line.serialNumbers) {
            unitRows.push({
              unitCode,
              productId: line.productId!,
              warehouseId: defaultWarehouse.id,
              inboundShipmentId: shipment.id,
              inboundLineItemId: line.id,
              status: "EXPECTED",
            });
          }
        }
        if (unitRows.length > 0) {
          await tx.inventoryUnit.createMany({ data: unitRows });
        }
        for (const [serPrefix, maxNum] of maxAllocatedByPrefix.entries()) {
          const serKey = `SERIAL:${serPrefix}`;
          await tx.$executeRaw(Prisma.sql`
            INSERT INTO counter (key, current) VALUES (${serKey}, ${maxNum})
            ON CONFLICT (key) DO UPDATE SET current = GREATEST(counter.current, EXCLUDED.current)
          `);
        }
      }

      if (idempotencyKey && leaseState) {
        const completedState: IdempotencyLeaseState = {
          ...leaseState,
          status: "COMPLETED",
          leaseExpiresAt: 0,
          inboundShipmentId: shipment.id,
          shipmentNo: shipment.shipmentNo,
          vendorBillId: vendorBill.id,
          zohoBillId,
          zohoBillNumber,
          updatedAt: new Date().toISOString(),
        };
        await tx.appSetting.upsert({
          where: { key: idempotencyKey },
          create: { key: idempotencyKey, value: JSON.stringify(completedState) },
          update: { value: JSON.stringify(completedState) },
        });
      }

      return { vendorBill, shipment, serialsGenerated: unitRows.length };
    });

    leaseFinalized = true;

    // Run independent post-commit side effects in parallel.
    await Promise.allSettled([
      saveLearnedAliasesBatch(
        processed.map((li) => ({
          vendorId: vendor.id,
          vendorName: vendor.name,
          rawLineName: li.name,
          productId: li.productId,
          productSku: li.sku,
          productName: li.productName,
        }))
      ).catch((err) => {
        log.warn("failed to persist learned invoice aliases on submit", {
          error: err instanceof Error ? err.message : String(err),
        });
      }),
      createdBill && fileBytes.length
        ? books.attachFileToBill(zohoBillId, body.fileName, fileBytes).catch((err) => {
            log.warn("bill created but attachment failed", {
              zohoBillId,
              error: err instanceof Error ? err.message : String(err),
            });
          })
        : Promise.resolve(),
    ]);

    log.info("invoice imported to inbound", {
      shipmentId: result.shipment.id,
      zohoBillId,
      vendorBillId: result.vendorBill.id,
    });

    return successResponse(
      {
        inboundShipmentId: result.shipment.id,
        shipmentNo: result.shipment.shipmentNo,
        vendorBillId: result.vendorBill.id,
        zohoBillId,
        zohoBillNumber,
        notice: existingRemote ? "Existing Zoho bill linked to Inbound." : null,
      },
      201
    );
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    const resolvedLines = resolvedDuringRun.map((p) => ({
      id: p.id,
      matchedProductId: p.productId,
      matchedProductName: p.productName,
      matchedProductSku: p.sku,
      zohoItemId: p.zohoItemId,
    }));
    const withResolved = (message: string, status: number) =>
      resolvedLines.length > 0
        ? NextResponse.json({ error: message, resolvedLines }, { status })
        : errorResponse(message, status);
    if (error instanceof IntegrationRateLimitError) {
      return withResolved(error.message, 429);
    }
    if (error instanceof ImportError) return withResolved(error.message, error.status);
    log.error("invoice import failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    if (error instanceof Error && /higher plan.*serial number tracking/i.test(error.message)) {
      return withResolved(
        "Zoho refused serial number tracking on this plan. Cycles are pushed through Zakya POS (paid plan) — check that Zakya POS is connected in Settings → Integrations, then try again.",
        402
      );
    }
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      return withResolved(
        "The invoice, SKU, or Zoho bill is already linked. Reload Inbound and review the existing record.",
        409
      );
    }
    return withResolved(
      error instanceof Error ? error.message : "Could not import the invoice",
      502
    );
  } finally {
    if (idempotencyKey && leaseState && !leaseFinalized) {
      await checkpointLeaseState(idempotencyKey, leaseState, { status: "FAILED" });
    }
  }
}

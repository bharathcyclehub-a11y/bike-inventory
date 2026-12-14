import { prisma } from "@/lib/db";
import { getBooks, getInventory, getZakya } from "@/lib/integrations";
import { IntegrationRateLimitError } from "@/lib/integrations/base";
import { buildCategoryTrackingClassifier } from "@/lib/inward/serials";

const VALID_GST_RATES = new Set([0, 5, 12, 18, 28]);
const BATCH_CONCURRENCY = 4;

export interface PrevalidateLineInput {
  id?: string;
  name: string;
  hsn?: string | null;
  quantity: number;
  rate: number;
  gstPercent?: number;
  taxAmount?: number;
  total?: number;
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

export interface PrevalidateInvoiceInput {
  vendorId?: string | null;
  invoiceNumber?: string | null;
  invoiceDate?: string | null;
  dueDate?: string | null;
  taxType?: "IGST" | "CGST_SGST";
  totals?: { subTotal?: number; taxTotal?: number; grandTotal?: number };
  unit?: string | null;
  salesAccountId?: string | null;
  purchaseAccountId?: string | null;
  inventoryAccountId?: string | null;
  hasFile?: boolean;
  fileName?: string | null;
  fileSizeBytes?: number | null;
  lineItems: PrevalidateLineInput[];
}

export interface PrevalidateSectionIssue {
  section: "vendor" | "invoiceMeta" | "accounts" | "file" | "totals";
  severity: "error" | "warning";
  message: string;
  action: string;
}

export interface PrevalidateLineIssue {
  lineNum: number;
  lineId?: string;
  sku?: string;
  severity: "error" | "warning";
  field?: string;
  message: string;
  action: string;
  zohoBatchTracked?: boolean;
  zohoSerialTracked?: boolean;
}

export interface PrevalidateResult {
  ok: boolean;
  blockingCount: number;
  warningCount: number;
  sectionIssues: PrevalidateSectionIssue[];
  lineIssues: PrevalidateLineIssue[];
  resolvedLineFlags: Array<{
    lineId?: string;
    trackingType: "SERIALIZED" | "QUANTITY_ONLY" | "NON_STOCK";
    isNonStock: boolean;
    zohoBatchTracked: boolean;
    zohoSerialTracked: boolean;
    isQuantityOnly: boolean;
  }>;
  rateLimitWarning: string | null;
}

function isValidIsoDate(value: string | null | undefined): boolean {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value.trim())) return false;
  const d = new Date(`${value.trim()}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value.trim();
}

export async function prevalidateInboundInvoice(
  input: PrevalidateInvoiceInput,
  signal?: AbortSignal
): Promise<PrevalidateResult> {
  const sectionIssues: PrevalidateSectionIssue[] = [];
  const lineIssues: PrevalidateLineIssue[] = [];
  let rateLimitWarning: string | null = null;

  const lineItems = Array.isArray(input.lineItems) ? input.lineItems : [];
  const invoiceNumber = input.invoiceNumber?.trim() || "";

  // 1. File attachment check
  if (input.hasFile === false) {
    sectionIssues.push({
      section: "file",
      severity: "error",
      message: "Original supplier invoice PDF or image is missing.",
      action: "Re-upload the invoice PDF/image before submitting.",
    });
  } else if (input.fileName && !/\.(pdf|png|jpe?g|webp)$/i.test(input.fileName)) {
    sectionIssues.push({
      section: "file",
      severity: "error",
      message: `Unsupported attachment "${input.fileName}".`,
      action: "Upload a PDF, PNG, JPG, or WEBP file.",
    });
  } else if (typeof input.fileSizeBytes === "number" && input.fileSizeBytes > 15 * 1024 * 1024) {
    sectionIssues.push({
      section: "file",
      severity: "error",
      message: "Invoice attachment exceeds the 15 MB limit.",
      action: "Compress the PDF/image below 15 MB and re-upload.",
    });
  }

  // 2. Invoice metadata & date validation
  if (!invoiceNumber) {
    sectionIssues.push({
      section: "invoiceMeta",
      severity: "error",
      message: "Supplier invoice number is required.",
      action: "Enter the exact invoice number from the supplier PDF.",
    });
  }
  if (!isValidIsoDate(input.invoiceDate)) {
    sectionIssues.push({
      section: "invoiceMeta",
      severity: "error",
      message: "Invoice date is missing or invalid.",
      action: "Select a valid invoice date (YYYY-MM-DD).",
    });
  }
  if (input.dueDate && !isValidIsoDate(input.dueDate)) {
    sectionIssues.push({
      section: "invoiceMeta",
      severity: "error",
      message: "Due date is invalid.",
      action: "Select a valid due date or clear it.",
    });
  } else if (
    isValidIsoDate(input.invoiceDate) &&
    input.dueDate &&
    isValidIsoDate(input.dueDate) &&
    input.dueDate.trim() < input.invoiceDate!.trim()
  ) {
    sectionIssues.push({
      section: "invoiceMeta",
      severity: "warning",
      message: "Due date is earlier than the invoice date.",
      action: "Verify the due date from the supplier PDF.",
    });
  }

  if (lineItems.length === 0) {
    sectionIssues.push({
      section: "invoiceMeta",
      severity: "error",
      message: "Invoice must contain at least one line item.",
      action: "Add or re-extract line items from the invoice.",
    });
  }

  // 3. Load local reference tables & integrations in parallel
  const matchedIds = Array.from(
    new Set(lineItems.map((li) => li.matchedProductId).filter((id): id is string => Boolean(id)))
  );
  const proposedSkus = Array.from(
    new Set(lineItems.map((li) => li.proposedSku?.trim()).filter((s): s is string => Boolean(s)))
  );

  const [vendor, books, inventory, zakya, booksConfig, candidateProducts, allCategories] =
    await Promise.all([
      input.vendorId
        ? prisma.vendor.findUnique({
            where: { id: input.vendorId },
            select: { id: true, name: true, gstin: true, zohoVendorId: true },
          })
        : Promise.resolve(null),
      getBooks().catch(() => null),
      getInventory().catch(() => null),
      getZakya().catch(() => null),
      prisma.integrationConfig.findUnique({
        where: { provider: "ZOHO_BOOKS" },
        select: { organizationId: true },
      }),
      matchedIds.length > 0 || proposedSkus.length > 0
        ? prisma.product.findMany({
            where: {
              OR: [
                ...(matchedIds.length > 0 ? [{ id: { in: matchedIds } }] : []),
                ...(proposedSkus.length > 0 ? [{ sku: { in: proposedSkus } }] : []),
              ],
            },
            select: {
              id: true,
              name: true,
              sku: true,
              status: true,
              categoryId: true,
              zohoItemId: true,
            },
          })
        : Promise.resolve([]),
      prisma.category.findMany({ select: { id: true, name: true, parentId: true } }),
    ]);

  const serialClient = zakya ?? inventory;
  const classifier = buildCategoryTrackingClassifier(allCategories);
  const productById = new Map(candidateProducts.map((p) => [p.id, p]));
  const productBySku = new Map(candidateProducts.map((p) => [p.sku.toLowerCase(), p]));

  // 4. Vendor & duplicate invoice checks (local + Zoho)
  if (!input.vendorId) {
    sectionIssues.push({
      section: "vendor",
      severity: "error",
      message: "No supplier/vendor selected.",
      action: "Select or create the matching vendor before submitting.",
    });
  } else if (!vendor) {
    sectionIssues.push({
      section: "vendor",
      severity: "error",
      message: "Selected vendor no longer exists in the database.",
      action: "Select an active vendor.",
    });
  }

  if (!books || !booksConfig?.organizationId) {
    sectionIssues.push({
      section: "accounts",
      severity: "error",
      message: "Zoho Books is not connected or organization ID is missing.",
      action: "Connect Zoho Books in Settings → Integrations before submitting.",
    });
  }

  // Local duplicate bill check
  const grandTotal = Number(input.totals?.grandTotal ?? 0);
  if (vendor && invoiceNumber) {
    const existingLocalBill = await prisma.vendorBill.findUnique({
      where: { vendorId_billNo: { vendorId: vendor.id, billNo: invoiceNumber } },
      include: { inboundShipment: { select: { id: true, shipmentNo: true } } },
    });
    if (existingLocalBill?.inboundShipment) {
      sectionIssues.push({
        section: "invoiceMeta",
        severity: "error",
        message: `Invoice ${invoiceNumber} is already imported (${existingLocalBill.inboundShipment.shipmentNo}).`,
        action: "Verify the invoice number or open the existing Inbound shipment.",
      });
    }
  }

  // Remote Zoho vendor status & duplicate bill check (non-fatal on rate limit)
  if (books && vendor) {
    if (vendor.zohoVendorId) {
      try {
        const contactRes = await books.getContact(vendor.zohoVendorId);
        const contactStatus = String(
          (contactRes.contact as { status?: string } | undefined)?.status || "active"
        ).toLowerCase();
        if (contactStatus !== "active") {
          sectionIssues.push({
            section: "vendor",
            severity: "error",
            message: `Vendor "${vendor.name}" is marked ${contactStatus} in Zoho.`,
            action: "Reactivate this vendor in Zoho Books/Zakya before creating a bill.",
          });
        }
      } catch (err) {
        if (err instanceof IntegrationRateLimitError) {
          rateLimitWarning = err.message;
        }
      }

      if (invoiceNumber && !rateLimitWarning) {
        try {
          const billSearch = await books.searchBills({
            billNumber: invoiceNumber,
            vendorId: vendor.zohoVendorId,
          });
          const foundBill = (billSearch.bills || []).find(
            (b) =>
              b.bill_number?.trim().toLowerCase() === invoiceNumber.toLowerCase() &&
              b.vendor_id === vendor.zohoVendorId
          );
          if (foundBill && foundBill.total !== undefined && Math.abs(Number(foundBill.total) - grandTotal) > 1) {
            sectionIssues.push({
              section: "invoiceMeta",
              severity: "error",
              message: `Zoho bill ${invoiceNumber} already exists for ${vendor.name} with a different total (₹${foundBill.total}).`,
              action: "Check the invoice number or existing Zoho bill before submitting.",
            });
          }
        } catch (err) {
          if (err instanceof IntegrationRateLimitError) {
            rateLimitWarning = err.message;
          }
        }
      }
    }
  }

  // 5. Account type validation (new inventory items + non-stock expense/fixed-asset lines)
  const hasNewInventoryItems = lineItems.some((li) => {
    if (li.matchedProductId) return false;
    const cls = classifier.classifyLine({
      sku: li.proposedSku,
      hsn: li.hsn,
      categoryId: li.categoryId,
    });
    return !cls.isNonStock;
  });
  const hasNonStockLines = lineItems.some((li) => {
    const product = li.matchedProductId ? (productById.get(li.matchedProductId) ?? null) : null;
    const cls = classifier.classifyLine({
      sku: product?.sku || li.proposedSku,
      hsn: li.hsn,
      categoryId: product ? product.categoryId : li.categoryId,
    });
    return cls.isNonStock;
  });

  let zohoAccountsById = new Map<string, { account_id: string; account_name: string; account_type: string }>();
  if ((hasNewInventoryItems || hasNonStockLines) && books && !rateLimitWarning) {
    try {
      const accounts = await books.listItemAccounts();
      zohoAccountsById = new Map(accounts.map((a) => [a.account_id, a]));
    } catch (err) {
      if (err instanceof IntegrationRateLimitError) {
        rateLimitWarning = err.message;
      }
    }
  }

  if (hasNewInventoryItems) {
    if (!input.unit?.trim()) {
      sectionIssues.push({
        section: "accounts",
        severity: "error",
        message: "New items require a default Zoho unit (e.g. pcs).",
        action: "Enter a unit in Zoho New-Item Defaults.",
      });
    }
    if (!input.salesAccountId || !input.purchaseAccountId || !input.inventoryAccountId) {
      sectionIssues.push({
        section: "accounts",
        severity: "error",
        message: "Sales, Purchase (COGS), and Inventory Asset accounts are required for new items.",
        action: "Select all three accounts in Zoho New-Item Defaults.",
      });
    } else if (zohoAccountsById.size > 0) {
      const salesAcc = zohoAccountsById.get(input.salesAccountId);
      const purchaseAcc = zohoAccountsById.get(input.purchaseAccountId);
      const invAcc = zohoAccountsById.get(input.inventoryAccountId);
      if (salesAcc && !/income/i.test(salesAcc.account_type)) {
        sectionIssues.push({
          section: "accounts",
          severity: "error",
          message: `Sales account "${salesAcc.account_name}" has type "${salesAcc.account_type}" (must be an Income account).`,
          action: "Choose an Income account for Sales Account.",
        });
      }
      if (purchaseAcc && !/cost_of_goods_sold|expense/i.test(purchaseAcc.account_type)) {
        sectionIssues.push({
          section: "accounts",
          severity: "error",
          message: `Purchase account "${purchaseAcc.account_name}" has type "${purchaseAcc.account_type}" (must be COGS or Expense).`,
          action: "Choose a Cost of Goods Sold (COGS) account for Purchase Account.",
        });
      }
      if (invAcc && !/stock/i.test(invAcc.account_type)) {
        sectionIssues.push({
          section: "accounts",
          severity: "error",
          message: `Inventory account "${invAcc.account_name}" has type "${invAcc.account_type}" (must be Stock / Inventory Asset).`,
          action: "Choose an Inventory Asset (Stock) account.",
        });
      }
    }
  }

  // 6. Totals reconciliation check
  const computedTotal = lineItems.reduce((sum, li) => {
    const qty = Number(li.quantity || 0);
    const rate = Number(li.rate || 0);
    const gst = Number(li.gstPercent || 0);
    const tax = Number.isFinite(li.taxAmount) ? Number(li.taxAmount) : (rate * qty * gst) / 100;
    return sum + rate * qty + tax;
  }, 0);
  if (grandTotal > 0 && Math.abs(computedTotal - grandTotal) > 2) {
    sectionIssues.push({
      section: "totals",
      severity: "warning",
      message: `Line items total (₹${computedTotal.toFixed(2)}) differs from invoice Grand Total (₹${grandTotal.toFixed(2)}) by ₹${Math.abs(computedTotal - grandTotal).toFixed(2)}.`,
      action: "Review line quantities, rates, and GST % for OCR misreads.",
    });
  }

  // 7. Per-line validation + Zoho item inspection
  const newItemSkuCounts = new Map<string, number>();
  for (const li of lineItems) {
    if (li.matchedProductId) continue;
    const sku = li.proposedSku?.trim().toUpperCase();
    if (sku) newItemSkuCounts.set(sku, (newItemSkuCounts.get(sku) ?? 0) + 1);
  }

  const uniqueZohoIds = Array.from(
    new Set(
      candidateProducts
        .map((p) => p.zohoItemId)
        .filter((id): id is string => Boolean(id))
    )
  );
  const zohoMetaById = new Map<
    string,
    { status: string; trackBatchNumber: boolean; trackSerialNumber: boolean }
  >();

  if ((serialClient || books) && uniqueZohoIds.length > 0 && !rateLimitWarning) {
    for (let i = 0; i < uniqueZohoIds.length; i += BATCH_CONCURRENCY) {
      if (signal?.aborted || rateLimitWarning) break;
      const slice = uniqueZohoIds.slice(i, i + BATCH_CONCURRENCY);
      await Promise.all(
        slice.map(async (id) => {
          try {
            const client = serialClient ?? books!;
            const res = await client.getItem(id);
            const raw = res?.item as Record<string, unknown> | undefined;
            if (raw) {
              zohoMetaById.set(id, {
                status: String(raw.status || "active").toLowerCase(),
                trackBatchNumber: raw.track_batch_number === true || raw.track_batch === true,
                trackSerialNumber: raw.track_serial_number === true,
              });
            }
          } catch (err) {
            if (err instanceof IntegrationRateLimitError) {
              rateLimitWarning = err.message;
            }
          }
        })
      );
    }
  }

  const seenSerials = new Set<string>();
  const resolvedLineFlags: PrevalidateResult["resolvedLineFlags"] = [];

  for (const [idx, li] of lineItems.entries()) {
    const lineNum = idx + 1;
    const product = li.matchedProductId ? (productById.get(li.matchedProductId) ?? null) : null;
    const sku = product?.sku || li.proposedSku?.trim() || "";
    const effectiveCategoryId = product ? product.categoryId : li.categoryId ?? null;
    const { trackingType, isNonStock, isQuantityOnly } = classifier.classifyLine({
      sku,
      hsn: li.hsn,
      categoryId: effectiveCategoryId,
    });

    const zohoMeta = !isNonStock && product?.zohoItemId ? zohoMetaById.get(product.zohoItemId) : undefined;
    const zohoBatchTracked = !isNonStock && Boolean(zohoMeta?.trackBatchNumber);
    const zohoSerialTracked = !isNonStock && !zohoBatchTracked && Boolean(zohoMeta?.trackSerialNumber);
    resolvedLineFlags.push({
      lineId: li.id,
      trackingType,
      isNonStock,
      zohoBatchTracked,
      zohoSerialTracked,
      isQuantityOnly,
    });

    if (!li.name?.trim()) {
      lineIssues.push({
        lineNum,
        lineId: li.id,
        sku,
        severity: "error",
        field: "name",
        message: "Item description is empty.",
        action: "Enter the product name/description.",
      });
    }
    if (!Number.isInteger(li.quantity) || li.quantity < 1) {
      lineIssues.push({
        lineNum,
        lineId: li.id,
        sku,
        severity: "error",
        field: "quantity",
        message: "Quantity must be a whole number ≥ 1.",
        action: "Correct the line quantity.",
      });
    }
    if (!Number.isFinite(li.rate) || li.rate < 0) {
      lineIssues.push({
        lineNum,
        lineId: li.id,
        sku,
        severity: "error",
        field: "rate",
        message: "Purchase rate is invalid.",
        action: "Enter a valid unit rate (≥ 0).",
      });
    }
    const gst = Number(li.gstPercent ?? 0);
    if (!VALID_GST_RATES.has(gst)) {
      lineIssues.push({
        lineNum,
        lineId: li.id,
        sku,
        severity: "error",
        field: "gstPercent",
        message: `Unsupported GST rate (${gst}%).`,
        action: "Select 0%, 5%, 12%, 18%, or 28% GST.",
      });
    }

    if (isNonStock) {
      const expAccId = li.expenseAccountId?.trim();
      if (!expAccId) {
        lineIssues.push({
          lineNum,
          lineId: li.id,
          sku: "NON_STOCK",
          severity: "error",
          field: "expenseAccountId",
          message: "Expense or Fixed-Asset account is required for Store Purchase Equipment.",
          action: "Select the appropriate Expense or Fixed-Asset account in Zoho.",
        });
      } else if (zohoAccountsById.size > 0) {
        const acc = zohoAccountsById.get(expAccId);
        if (!acc || !/expense|other_expense|fixed_asset|cost_of_goods_sold/i.test(acc.account_type)) {
          lineIssues.push({
            lineNum,
            lineId: li.id,
            sku: "NON_STOCK",
            severity: "error",
            field: "expenseAccountId",
            message: `Selected account is invalid for non-stock expense/fixed-asset billing.`,
            action: "Choose an Expense, Other Expense, Fixed Asset, or COGS account.",
          });
        }
      }
      continue;
    }

    if (li.matchedProductId) {
      if (!product || product.status !== "ACTIVE") {
        lineIssues.push({
          lineNum,
          lineId: li.id,
          sku,
          severity: "error",
          field: "match",
          message: "Matched local product is inactive or missing.",
          action: "Click Change Match and pick an active product.",
        });
      }
    } else {
      if (!sku || !/^(?:[A-Z0-9]+-)?[1-9][0-9]*$/i.test(sku)) {
        lineIssues.push({
          lineNum,
          lineId: li.id,
          sku,
          severity: "error",
          field: "proposedSku",
          message: "New item requires a valid numeric SKU (e.g. 40005 or SPR-40005).",
          action: "Enter a valid SKU or match to an existing product.",
        });
      } else {
        if ((newItemSkuCounts.get(sku.toUpperCase()) ?? 0) > 1) {
          lineIssues.push({
            lineNum,
            lineId: li.id,
            sku,
            severity: "error",
            field: "proposedSku",
            message: `Duplicate SKU ${sku} appears on multiple new lines.`,
            action: "Assign a unique SKU or match to the existing product.",
          });
        }
        const existingLocal = productBySku.get(sku.toLowerCase());
        if (
          existingLocal &&
          (existingLocal.status !== "ACTIVE" ||
            existingLocal.name.trim().toLowerCase() !== li.name.trim().toLowerCase())
        ) {
          lineIssues.push({
            lineNum,
            lineId: li.id,
            sku,
            severity: "error",
            field: "proposedSku",
            message: `SKU ${sku} already belongs to local product "${existingLocal.name}".`,
            action: "Use Change Match to link that product, or assign a different SKU.",
          });
        }
      }
      if (!li.sellingPrice || !Number.isFinite(li.sellingPrice) || li.sellingPrice <= 0) {
        lineIssues.push({
          lineNum,
          lineId: li.id,
          sku,
          severity: "error",
          field: "sellingPrice",
          message: "Selling Price (₹) is required for new items.",
          action: "Enter the MRP / selling price.",
        });
      }
      if (!li.brandId) {
        lineIssues.push({
          lineNum,
          lineId: li.id,
          sku,
          severity: "error",
          field: "brandId",
          message: "Brand is required for new items.",
          action: "Select the product brand.",
        });
      }
      if (!li.categoryId) {
        lineIssues.push({
          lineNum,
          lineId: li.id,
          sku,
          severity: "error",
          field: "categoryId",
          message: "Category is required for new items.",
          action: "Select the product category.",
        });
      }
    }

    if (zohoMeta && zohoMeta.status !== "active") {
      lineIssues.push({
        lineNum,
        lineId: li.id,
        sku,
        severity: "error",
        field: "match",
        message: `Zoho item ${sku} is inactive in Zoho/Zakya.`,
        action: "Reactivate the item in Zoho or click Change Match to select an active item.",
      });
    }

    // If supplier/split batches are explicitly provided on a batch-tracked line, validate their quantities sum to li.quantity.
    // Otherwise, a unique internal batch number will be auto-generated on submit.
    if (zohoBatchTracked && Array.isArray(li.batches) && li.batches.length > 0) {
      const invalidBatch = li.batches.some((b) => !b.batchNumber?.trim() || !Number.isFinite(b.inQuantity) || b.inQuantity <= 0);
      const batchQtySum = li.batches.reduce((s, b) => s + Number(b.inQuantity || 0), 0);
      if (invalidBatch || Math.abs(batchQtySum - li.quantity) > 0.001) {
        lineIssues.push({
          lineNum,
          lineId: li.id,
          sku,
          severity: "error",
          field: "batchNumber",
          message: `Split batch quantities (${batchQtySum}) must match line quantity (${li.quantity}) with non-empty batch numbers.`,
          action: "Fix the batch numbers/quantities or leave blank to auto-generate one batch.",
          zohoBatchTracked: true,
          zohoSerialTracked: false,
        });
      }
    }

    if (!isQuantityOnly && !zohoBatchTracked && li.generateSerials && Array.isArray(li.serialNumbers) && li.serialNumbers.length > 0) {
      if (li.serialNumbers.length !== li.quantity) {
        lineIssues.push({
          lineNum,
          lineId: li.id,
          sku,
          severity: "error",
          field: "serials",
          message: `Serial count (${li.serialNumbers.length}) does not match quantity (${li.quantity}).`,
          action: "Edit serials so the count matches the line quantity.",
        });
      } else {
        for (const sn of li.serialNumbers) {
          const upper = sn.trim().toUpperCase();
          if (!upper) continue;
          if (seenSerials.has(upper)) {
            lineIssues.push({
              lineNum,
              lineId: li.id,
              sku,
              severity: "error",
              field: "serials",
              message: `Duplicate serial number "${sn}" on this invoice.`,
              action: "Use unique serial numbers across all lines.",
            });
            break;
          }
          seenSerials.add(upper);
        }
      }
    }
  }

  const blockingCount =
    sectionIssues.filter((s) => s.severity === "error").length +
    lineIssues.filter((l) => l.severity === "error").length;
  const warningCount =
    sectionIssues.filter((s) => s.severity === "warning").length +
    lineIssues.filter((l) => l.severity === "warning").length;

  return {
    ok: blockingCount === 0,
    blockingCount,
    warningCount,
    sectionIssues,
    lineIssues,
    resolvedLineFlags,
    rateLimitWarning,
  };
}

import { prisma } from "@/lib/db";
import { nextSequence } from "@/lib/sequence";
import { ibSeedSql } from "@/lib/inbound/sequence";
import { recordApprovalEvent } from "@/lib/approvals/events";
import { notifyInboundApprovalRequested } from "@/lib/approvals/actions/inbound";
import { preGenerateShipmentSerialUnits } from "@/lib/inward/serials";
import { pushInboundShipmentToZoho, type PushInwardResult } from "@/lib/inward/zoho-push";
import { canAccessStore, canAccessWarehouse, getUserSiteScope, scopedStoreIds } from "@/lib/site-scope";

export interface InwardLineInput {
  productName: string;
  productId?: string | null;
  sku?: string | null;
  quantity: number;
  rate: number;
  gstPercent?: number;
  gstAmount?: number;
  amount: number;
  hsn?: string | null;
}

export interface CreateInwardShipmentInput {
  vendorId?: string | null;
  brandId?: string | null;
  categoryId?: string | null;
  warehouseId?: string | null;
  billNo: string;
  billDate: string;
  dueDate?: string | null;
  billImageUrl?: string | null;
  billPdfUrl?: string | null;
  notes?: string | null;
  taxType?: "IGST" | "CGST_SGST";
  pushToZoho?: boolean;
  fileBase64?: string | null;
  fileName?: string | null;
  lineItems: InwardLineInput[];
  actor: {
    id: string;
    name: string;
    storeIds?: string[];
    warehouseIds?: string[];
    warehouseStoreIds?: string[];
  };
}

/**
 * Shared Option-B creation flow for `1 Inward`:
 * 1. Matches line items to Products & resolves Vendor / Brand / default Godown.
 * 2. Creates `VendorBill` (when `vendorId` given) + `InboundShipment` (`IN_TRANSIT`, `approvedAt: null`,
 *    0 added to live stock) + `REQUESTED` approval event.
 * 3. Immediately pre-generates `{CAT}-{SKU}-{N}` `EXPECTED` unit barcodes for all Bicycle (`Cycles`)
 *    lines so thermal stickers are ready BEFORE the truck arrives (Spares remain qty-only).
 * 4. Pushes the Bill + serial numbers to Zoho Inventory / Zakya / Zoho Books and saves the push
 *    status / error directly on the shipment (never pulling it back).
 */
export async function createInwardShipmentWithSerials(input: CreateInwardShipmentInput) {
  // Match lines to products by explicit productId -> exact SKU -> partial name
  const matchedItems = await Promise.all(
    input.lineItems.map(async (li) => {
      if (li.productId) {
        const prod = await prisma.product.findUnique({
          where: { id: li.productId },
          select: { id: true, sku: true, brandId: true, categoryId: true },
        });
        if (prod) {
          return {
            ...li,
            productId: prod.id,
            sku: li.sku || prod.sku,
            resolvedBrandId: prod.brandId,
            resolvedCategoryId: prod.categoryId,
          };
        }
      }
      if (li.sku) {
        const bySku = await prisma.product.findFirst({
          where: { sku: li.sku, status: "ACTIVE" },
          select: { id: true, sku: true, brandId: true, categoryId: true },
        });
        if (bySku) {
          return {
            ...li,
            productId: bySku.id,
            sku: bySku.sku,
            resolvedBrandId: bySku.brandId,
            resolvedCategoryId: bySku.categoryId,
          };
        }
      }
      const byName = await prisma.product.findMany({
        where: { status: "ACTIVE", name: { contains: li.productName.substring(0, 20), mode: "insensitive" } },
        select: { id: true, sku: true, brandId: true, categoryId: true },
        take: 1,
      });
      if (byName.length > 0) {
        return {
          ...li,
          productId: byName[0].id,
          sku: byName[0].sku,
          resolvedBrandId: byName[0].brandId,
          resolvedCategoryId: byName[0].categoryId,
        };
      }
      return {
        ...li,
        productId: li.productId || null,
        sku: li.sku || null,
        resolvedBrandId: null as string | null,
        resolvedCategoryId: null as string | null,
      };
    })
  );

  // Resolve Vendor & Brand cleanly
  const vendor = input.vendorId
    ? await prisma.vendor.findUnique({
        where: { id: input.vendorId },
        select: { id: true, name: true, paymentTermDays: true },
      })
    : null;

  let resolvedBrandId = input.brandId?.trim() || null;
  if (!resolvedBrandId) {
    resolvedBrandId = matchedItems.find((m) => m.resolvedBrandId)?.resolvedBrandId || null;
  }
  if (!resolvedBrandId && vendor) {
    const brandByVendor = await prisma.brand.findFirst({
      where: { name: { equals: vendor.name, mode: "insensitive" } },
      select: { id: true },
    });
    if (brandByVendor) resolvedBrandId = brandByVendor.id;
  }
  if (!resolvedBrandId) {
    const fallback =
      (await prisma.brand.findFirst({
        where: { name: { in: ["Unbranded", "Unknown Brand", "Uncategorized"], mode: "insensitive" } },
        select: { id: true },
      })) ??
      (await prisma.brand.findFirst({
        where: { isActive: true },
        select: { id: true },
        orderBy: { name: "asc" },
      }));
    if (!fallback) throw new Error("No active Brand found — create a Brand under Brands first.");
    resolvedBrandId = fallback.id;
  }

  const brand = await prisma.brand.findUnique({
    where: { id: resolvedBrandId },
    select: { id: true, name: true, leadDays: true },
  });
  if (!brand) throw new Error("Brand not found");

  const leadDays = brand.leadDays ?? 7;
  const billDate = new Date(input.billDate);
  const expectedDeliveryDate = new Date(billDate);
  expectedDeliveryDate.setDate(expectedDeliveryDate.getDate() + leadDays);

  let calculatedDueDate = input.dueDate ? new Date(input.dueDate) : new Date(billDate);
  if (isNaN(calculatedDueDate.getTime())) {
    calculatedDueDate = new Date(billDate);
    calculatedDueDate.setDate(calculatedDueDate.getDate() + (vendor?.paymentTermDays ?? 30));
  }

  const totalAmount = matchedItems.reduce((s, li) => s + Number(li.amount || 0), 0);

  const now = new Date();
  const prefix = `IB-${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}`;
  const shipmentNo = `${prefix}-${await nextSequence(prisma, prefix, 4, ibSeedSql(prefix))}`;

  const waitingPreBookings = await prisma.preBooking.findMany({
    where: { status: "WAITING" },
  });

  const actorScope = getUserSiteScope({
    storeIds: input.actor.storeIds ?? [],
    warehouseIds: input.actor.warehouseIds ?? [],
    warehouseStoreIds: input.actor.warehouseStoreIds ?? [],
  });
  const actorStoreIds = scopedStoreIds(actorScope);

  let targetWarehouse: { id: string; storeId: string; name: string } | null = null;
  if (input.warehouseId?.trim()) {
    const requestedWh = await prisma.warehouse.findFirst({
      where: { id: input.warehouseId.trim(), isActive: true },
      select: { id: true, storeId: true, name: true },
    });
    if (!requestedWh) {
      throw new Error("Selected receiving warehouse was not found or is inactive.");
    }
    if (!canAccessWarehouse(actorScope, requestedWh) && !canAccessStore(actorScope, requestedWh.storeId)) {
      throw new Error(
        `Receiving warehouse ${requestedWh.name} is outside your assigned location scope.`
      );
    }
    targetWarehouse = requestedWh;
  } else if (actorScope.warehouseIds.length > 0 || actorStoreIds.length > 0) {
    // Prefer an active GODOWN in the actor's assigned warehouse(s) first, then their store's GODOWN
    // (so Accounts/Purchase staff seated at a Store Floor route inward goods to the Store's Godown).
    targetWarehouse =
      (actorScope.warehouseIds.length > 0
        ? await prisma.warehouse.findFirst({
            where: { isActive: true, id: { in: actorScope.warehouseIds }, kind: "GODOWN" },
            select: { id: true, storeId: true, name: true },
            orderBy: [{ isPrimary: "desc" }, { sortOrder: "asc" }, { name: "asc" }],
          })
        : null) ??
      (actorStoreIds.length > 0
        ? await prisma.warehouse.findFirst({
            where: { isActive: true, storeId: { in: actorStoreIds }, kind: "GODOWN" },
            select: { id: true, storeId: true, name: true },
            orderBy: [{ isPrimary: "desc" }, { sortOrder: "asc" }, { name: "asc" }],
          })
        : null) ??
      (actorScope.warehouseIds.length > 0
        ? await prisma.warehouse.findFirst({
            where: { isActive: true, id: { in: actorScope.warehouseIds } },
            select: { id: true, storeId: true, name: true },
            orderBy: [{ isPrimary: "desc" }, { sortOrder: "asc" }, { name: "asc" }],
          })
        : null) ??
      (actorStoreIds.length > 0
        ? await prisma.warehouse.findFirst({
            where: { isActive: true, storeId: { in: actorStoreIds } },
            select: { id: true, storeId: true, name: true },
            orderBy: [{ isPrimary: "desc" }, { sortOrder: "asc" }, { name: "asc" }],
          })
        : null);
  } else {
    targetWarehouse =
      (await prisma.warehouse.findFirst({
        where: { isActive: true, kind: "GODOWN" },
        select: { id: true, storeId: true, name: true },
        orderBy: [{ isPrimary: "desc" }, { sortOrder: "asc" }, { name: "asc" }],
      })) ??
      (await prisma.warehouse.findFirst({
        where: { isActive: true },
        select: { id: true, storeId: true, name: true },
        orderBy: [{ isPrimary: "desc" }, { sortOrder: "asc" }, { name: "asc" }],
      }));
  }

  const shouldPush = input.pushToZoho !== false;

  const { shipment, serialsGenerated } = await prisma.$transaction(
    async (tx) => {
      // Optionally create or link VendorBill when vendorId is known
      let vendorBillId: string | null = null;
      if (vendor) {
        const existingVB = await tx.vendorBill.findUnique({
          where: { vendorId_billNo: { vendorId: vendor.id, billNo: input.billNo.trim() } },
          select: { id: true },
        });
        if (existingVB) {
          vendorBillId = existingVB.id;
        } else {
          const vb = await tx.vendorBill.create({
            data: {
              vendorId: vendor.id,
              billNo: input.billNo.trim(),
              billDate,
              dueDate: calculatedDueDate,
              amount: totalAmount,
              status: "PENDING",
            },
            select: { id: true },
          });
          vendorBillId = vb.id;
        }
      }

      const created = await tx.inboundShipment.create({
        data: {
          shipmentNo,
          brandId: brand.id,
          vendorId: vendor?.id ?? null,
          vendorBillId,
          categoryId: input.categoryId?.trim() || null,
          warehouseId: targetWarehouse?.id ?? null,
          billNo: input.billNo.trim(),
          billImageUrl: input.billImageUrl || "",
          billPdfUrl: input.billPdfUrl || null,
          billDate,
          expectedDeliveryDate,
          totalAmount,
          totalItems: matchedItems.length,
          notes: input.notes || null,
          zohoPushStatus: shouldPush ? "PENDING" : null,
          createdById: input.actor.id,
          lineItems: {
            create: matchedItems.map((li) => {
              const preBookMatch = waitingPreBookings.find(
                (pb) =>
                  li.productName.toLowerCase().includes(pb.productName.toLowerCase().substring(0, 15)) ||
                  pb.productName.toLowerCase().includes(li.productName.toLowerCase().substring(0, 15))
              );
              return {
                productName: li.productName,
                productId: li.productId || null,
                sku: li.sku || null,
                quantity: li.quantity,
                rate: li.rate,
                gstPercent: li.gstPercent || 0,
                gstAmount: li.gstAmount || 0,
                amount: li.amount,
                hsn: li.hsn || null,
                preBookedCustomerName: preBookMatch?.customerName || null,
                preBookedCustomerPhone: preBookMatch?.customerPhone || null,
                preBookedInvoiceNo: preBookMatch?.zohoInvoiceNo || null,
              };
            }),
          },
        },
        include: {
          brand: { select: { name: true } },
          vendor: { select: { id: true, name: true } },
          lineItems: true,
          createdBy: { select: { name: true } },
        },
      });

      let generatedCount = 0;
      if (targetWarehouse) {
        const gen = await preGenerateShipmentSerialUnits(tx, {
          shipmentId: created.id,
          warehouseId: targetWarehouse.id,
          fallbackCategoryId: created.categoryId,
          lines: created.lineItems.map((li) => ({
            id: li.id,
            productId: li.productId,
            quantity: li.quantity,
          })),
        });
        generatedCount = gen.totalGenerated;
      }

      await recordApprovalEvent(tx, {
        activity: "INBOUND",
        event: "REQUESTED",
        recordId: created.id,
        recordRef: created.shipmentNo,
        actorId: input.actor.id,
        approverId: null,
        warehouseId: targetWarehouse?.id ?? null,
      });

      return { shipment: created, serialsGenerated: generatedCount };
    },
    { timeout: 30_000 }
  );

  // Best-effort approval notification & pre-booking linking after commit
  notifyInboundApprovalRequested({
    shipmentId: shipment.id,
    shipmentNo: shipment.shipmentNo,
    actorId: input.actor.id,
    actorName: input.actor.name,
    summary: `${shipment.vendor?.name || shipment.brand.name} — bill ${shipment.billNo}, ${shipment.totalItems} item(s)`,
    resubmitted: false,
  });

  for (const li of shipment.lineItems) {
    if (li.preBookedInvoiceNo) {
      const pb = waitingPreBookings.find((p) => p.zohoInvoiceNo === li.preBookedInvoiceNo);
      if (pb) {
        await prisma.preBooking.update({
          where: { id: pb.id },
          data: {
            status: "MATCHED",
            matchedShipmentId: shipment.id,
            matchedLineItemId: li.id,
            expectedDate: expectedDeliveryDate,
          },
        });
      }
    }
  }

  // Synchronously push Bill + pre-generated {CAT}-{SKU}-{N} serials to Zoho/Zakya (never pull back!)
  let pushResult: PushInwardResult | null = null;
  if (shouldPush) {
    pushResult = await pushInboundShipmentToZoho(shipment.id, {
      fileBase64: input.fileBase64,
      fileName: input.fileName,
      taxType: input.taxType,
    });
  }

  const latest = await prisma.inboundShipment.findUnique({
    where: { id: shipment.id },
    include: {
      brand: { select: { name: true } },
      vendor: { select: { id: true, name: true } },
      lineItems: true,
      createdBy: { select: { name: true } },
    },
  });

  return {
    shipment: latest ?? shipment,
    serialsGenerated,
    pushResult,
  };
}

export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse, parseSearchParams } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { createInwardShipmentWithSerials } from "@/lib/inward/create-inward-shipment";
import { inboundShipmentSchema } from "@/lib/validations";
import {
  inboundQuickFilterWhere,
  inboundWeekEnd,
  isInboundQuickFilter,
  type InboundQuickFilter,
} from "@/lib/inbound/filters";
import { createLogger } from "@/lib/logger";

const log = createLogger("inbound");

// GET: List shipments
export async function GET(req: NextRequest) {
  try {
    await requireFeature("inbound", "view");
    const { limit, skip, searchParams } = parseSearchParams(req.url);
    const status = searchParams.get("status") || undefined;
    const search = searchParams.get("search") || undefined;
    const dateFrom = searchParams.get("dateFrom") || undefined;
    const dateTo = searchParams.get("dateTo") || undefined;
    // The quick-filter chips (plan 2109-inbound-bins-navigation-fixes, R30). When present it
    // wins over `status`; `status=` keeps working on its own so existing links do not break.
    const rawFilter = searchParams.get("filter");
    const filter = isInboundQuickFilter(rawFilter) ? rawFilter : null;
    if (rawFilter && !filter && rawFilter !== "all") {
      log.warn("unknown inbound filter ignored", { filter: rawFilter });
    }

    // "arriving_this_week" is a special filter
    const isArrivingThisWeek = status === "arriving_this_week";

    const now = new Date();
    const weekEnd = inboundWeekEnd(now);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const where: any = {};

    if (filter) {
      Object.assign(where, inboundQuickFilterWhere(filter, now));
    } else if (isArrivingThisWeek) {
      where.status = "IN_TRANSIT";
      where.expectedDeliveryDate = { lte: weekEnd };
    } else if (status && status !== "ALL") {
      where.status = status;
    }

    if (search) {
      where.OR = [
        { billNo: { contains: search, mode: "insensitive" } },
        { shipmentNo: { contains: search, mode: "insensitive" } },
        { brand: { name: { contains: search, mode: "insensitive" } } },
        { vendor: { name: { contains: search, mode: "insensitive" } } },
        { inventoryUnits: { some: { unitCode: { contains: search, mode: "insensitive" } } } },
      ];
    }

    if (dateFrom || dateTo) {
      where.billDate = {
        ...(dateFrom && { gte: new Date(dateFrom) }),
        ...(dateTo && { lte: new Date(dateTo + "T23:59:59.999Z") }),
      };
    }

    // Legacy mode: show old INWARD InventoryTransactions not linked to InboundShipments
    if (status === "LEGACY" && !filter) {
      const legacyWhere: Record<string, unknown> = {
        type: "INWARD",
        NOT: { referenceNo: { startsWith: "IB-" } },
      };
      if (search) {
        legacyWhere.OR = [
          { referenceNo: { contains: search, mode: "insensitive" } },
          { notes: { contains: search, mode: "insensitive" } },
          { product: { name: { contains: search, mode: "insensitive" } } },
        ];
      }
      if (dateFrom || dateTo) {
        legacyWhere.createdAt = {
          ...(dateFrom && { gte: new Date(dateFrom) }),
          ...(dateTo && { lte: new Date(dateTo + "T23:59:59.999Z") }),
        };
      }

      const [legacyTxns, legacyTotal] = await Promise.all([
        prisma.inventoryTransaction.findMany({
          where: legacyWhere,
          include: {
            product: { select: { name: true, sku: true, brand: { select: { name: true } } } },
            user: { select: { name: true } },
          },
          orderBy: { createdAt: "desc" },
          skip,
          take: limit,
        }),
        prisma.inventoryTransaction.count({ where: legacyWhere }),
      ]);

      // Group by referenceNo to look like shipments
      const grouped = new Map<string, {
        id: string; referenceNo: string; brandName: string; createdAt: string;
        createdBy: string; items: { productName: string; sku: string; quantity: number }[];
        totalQuantity: number;
      }>();
      for (const txn of legacyTxns) {
        const ref = txn.referenceNo || txn.id;
        if (!grouped.has(ref)) {
          grouped.set(ref, {
            id: txn.id,
            referenceNo: ref,
            brandName: txn.product.brand?.name || "Unknown",
            createdAt: txn.createdAt.toISOString(),
            createdBy: txn.user.name,
            items: [],
            totalQuantity: 0,
          });
        }
        const g = grouped.get(ref)!;
        g.items.push({ productName: txn.product.name, sku: txn.product.sku, quantity: txn.quantity });
        g.totalQuantity += txn.quantity;
      }

      return successResponse({ shipments: Array.from(grouped.values()), total: legacyTotal, isLegacy: true });
    }

    // ── ONE COUNT PER CHIP, ONE BATCH (R30, Q23a) ──
    //
    // Counted over ALL shipments, deliberately not narrowed by the search box or the date
    // range: a chip reading "Not approved · 4" is the approver's to-do number, and it must not
    // drop to 0 because someone typed a bill number. Seven `count`s in the same Promise.all as
    // the list — never one request per chip.
    const [shipments, total, [chipRow], labelsReadyCount] = await Promise.all([
      prisma.inboundShipment.findMany({
        where,
        include: {
          brand: { select: { name: true } },
          vendor: { select: { id: true, name: true } },
          category: { select: { id: true, name: true } },
          createdBy: { select: { name: true } },
          lineItems: {
            select: {
              id: true,
              productName: true,
              sku: true,
              quantity: true,
              isDelivered: true,
              deliveredQty: true,
              isSerialized: true,
              serialNumbers: true,
            },
          },
          inventoryUnits: {
            select: { id: true, unitCode: true, status: true },
            orderBy: { unitCode: "asc" },
          },
          _count: { select: { lineItems: true, preBookings: true, inventoryUnits: true } },
        },
        orderBy: { createdAt: "desc" },
        skip,
        take: limit,
      }),
      prisma.inboundShipment.count({ where }),
      prisma.$queryRaw<
        Array<{
          all: number;
          not_approved: number;
          returned: number;
          approved_not_received: number;
          partial: number;
          completed: number;
          this_week: number;
        }>
      >`
        SELECT
          COUNT(*)::int AS "all",
          COUNT(*) FILTER (WHERE "approvedAt" IS NULL AND "rejectedAt" IS NULL AND "status" <> 'DELIVERED')::int AS "not_approved",
          COUNT(*) FILTER (WHERE "rejectedAt" IS NOT NULL AND "approvedAt" IS NULL)::int AS "returned",
          COUNT(*) FILTER (WHERE "approvedAt" IS NOT NULL AND "status" = 'IN_TRANSIT')::int AS "approved_not_received",
          COUNT(*) FILTER (WHERE "status" = 'PARTIALLY_DELIVERED')::int AS "partial",
          COUNT(*) FILTER (WHERE "status" = 'DELIVERED')::int AS "completed",
          COUNT(*) FILTER (WHERE "status" = 'IN_TRANSIT' AND "expectedDeliveryDate" <= ${weekEnd})::int AS "this_week"
        FROM "InboundShipment"
      `,
      prisma.inboundShipment.count({ where: inboundQuickFilterWhere("labels_ready", now) }),
    ]);

    const counts: Record<InboundQuickFilter | "all", number> = {
      all: chipRow?.all ?? 0,
      not_approved: chipRow?.not_approved ?? 0,
      labels_ready: labelsReadyCount,
      returned: chipRow?.returned ?? 0,
      approved_not_received: chipRow?.approved_not_received ?? 0,
      partial: chipRow?.partial ?? 0,
      completed: chipRow?.completed ?? 0,
      this_week: chipRow?.this_week ?? 0,
    };

    log.debug("inbound list", { filter, status: status ?? null, total, returned: shipments.length });
    return successResponse({ shipments, total, counts });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("inbound list failed", { message: error instanceof Error ? error.message : String(error) });
    return errorResponse(error instanceof Error ? error.message : "Failed", 500);
  }
}

// POST: Create shipment from verified invoice data, pre-generate Bicycle serials, and push to Zoho
export async function POST(req: NextRequest) {
  try {
    const user = await requireFeature("inbound", "create");
    const body = await req.json();
    const data = inboundShipmentSchema.parse(body);

    if (!data.brandId?.trim() && !data.vendorId?.trim()) {
      return errorResponse("Select a Vendor or Brand", 400);
    }

    const { shipment, serialsGenerated, pushResult } = await createInwardShipmentWithSerials({
      vendorId: data.vendorId || null,
      brandId: data.brandId || null,
      categoryId: data.categoryId || null,
      warehouseId: data.warehouseId || null,
      billNo: data.billNo,
      billDate: data.billDate,
      dueDate: data.dueDate || null,
      billImageUrl: data.billImageUrl || "",
      billPdfUrl: data.billPdfUrl || null,
      notes: data.notes || null,
      taxType: data.taxType,
      pushToZoho: data.pushToZoho,
      fileBase64: data.fileBase64 || null,
      fileName: data.fileName || null,
      lineItems: data.lineItems,
      actor: {
        id: user.id,
        name: user.name,
        storeIds: user.storeIds,
        warehouseIds: user.warehouseIds,
        warehouseStoreIds: user.warehouseStoreIds,
      },
    });

    return successResponse(
      {
        ...shipment,
        serialsGenerated,
        pushResult,
      },
      201
    );
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed", 400);
  }
}

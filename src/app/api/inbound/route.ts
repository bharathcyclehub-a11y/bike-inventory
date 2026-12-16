export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import type { Prisma } from "@prisma/client";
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
import {
  buildInboundScopeWhere,
  redactShipmentFinancials,
  resolveInboundViewerAccess,
} from "@/lib/inbound/access";
import { computeShipmentCartonProgress } from "@/lib/inbound/carton-pairs";
import { compareSerialCodes } from "@/lib/packing";
import { createLogger } from "@/lib/logger";

const log = createLogger("inbound");

const STAFF_FORBIDDEN_FILTERS = new Set<InboundQuickFilter>(["not_approved", "returned"]);

// GET: List shipments (role-scoped + financial-redacted for Warehouse Staff)
export async function GET(req: NextRequest) {
  try {
    const user = await requireFeature("inbound", "view");
    const access = await resolveInboundViewerAccess(user);
    const scopeWhere = buildInboundScopeWhere(access);

    const { limit, skip, searchParams } = parseSearchParams(req.url);
    const status = searchParams.get("status") || undefined;
    const search = searchParams.get("search") || undefined;
    const dateFrom = searchParams.get("dateFrom") || undefined;
    const dateTo = searchParams.get("dateTo") || undefined;

    const rawFilter = searchParams.get("filter");
    let filter = isInboundQuickFilter(rawFilter) ? rawFilter : null;
    if (rawFilter && !filter && rawFilter !== "all") {
      log.warn("unknown inbound filter ignored", { filter: rawFilter });
    }
    if (access.isStaffReceiverOnly && filter && STAFF_FORBIDDEN_FILTERS.has(filter)) {
      filter = "awaiting_arrival";
    }

    // Legacy mode is historical financial/transaction data — never exposed to Warehouse Staff
    if (status === "LEGACY" && !filter) {
      if (access.isStaffReceiverOnly) {
        return successResponse({ shipments: [], total: 0, isLegacy: true, viewerAccess: access });
      }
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

      const grouped = new Map<
        string,
        {
          id: string;
          referenceNo: string;
          brandName: string;
          createdAt: string;
          createdBy: string;
          items: { productName: string; sku: string; quantity: number }[];
          totalQuantity: number;
        }
      >();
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
        g.items.push({
          productName: txn.product.name,
          sku: txn.product.sku,
          quantity: txn.quantity,
        });
        g.totalQuantity += txn.quantity;
      }

      return successResponse({
        shipments: Array.from(grouped.values()),
        total: legacyTotal,
        isLegacy: true,
        viewerAccess: access,
      });
    }

    const now = new Date();
    const weekEnd = inboundWeekEnd(now);
    const isArrivingThisWeek = status === "arriving_this_week";

    const andClauses: Prisma.InboundShipmentWhereInput[] = [scopeWhere];

    if (filter) {
      andClauses.push(inboundQuickFilterWhere(filter, now));
    } else if (isArrivingThisWeek) {
      andClauses.push({ status: "IN_TRANSIT", expectedDeliveryDate: { lte: weekEnd } });
    } else if (status && status !== "ALL") {
      andClauses.push({ status: status as Prisma.InboundShipmentWhereInput["status"] });
    }

    if (search) {
      andClauses.push({
        OR: [
          { billNo: { contains: search, mode: "insensitive" } },
          { shipmentNo: { contains: search, mode: "insensitive" } },
          { brand: { name: { contains: search, mode: "insensitive" } } },
          { vendor: { name: { contains: search, mode: "insensitive" } } },
          { lineItems: { some: { productName: { contains: search, mode: "insensitive" } } } },
          { lineItems: { some: { sku: { contains: search, mode: "insensitive" } } } },
          { inventoryUnits: { some: { unitCode: { contains: search, mode: "insensitive" } } } },
        ],
      });
    }

    if (dateFrom || dateTo) {
      andClauses.push({
        billDate: {
          ...(dateFrom && { gte: new Date(dateFrom) }),
          ...(dateTo && { lte: new Date(dateTo + "T23:59:59.999Z") }),
        },
      });
    }

    const where: Prisma.InboundShipmentWhereInput =
      andClauses.length === 1 ? andClauses[0] : { AND: andClauses };

    const countWithScope = (f: InboundQuickFilter) => {
      if (access.isStaffReceiverOnly && STAFF_FORBIDDEN_FILTERS.has(f)) {
        return Promise.resolve(0);
      }
      return prisma.inboundShipment.count({
        where: { AND: [scopeWhere, inboundQuickFilterWhere(f, now)] },
      });
    };

    const [
      rawShipments,
      total,
      allCount,
      notApprovedCount,
      physicalReceivingCount,
      awaitingArrivalCount,
      receivingCount,
      labelsReadyCount,
      returnedCount,
      approvedNotReceivedCount,
      partialCount,
      completedCount,
      thisWeekCount,
    ] = await Promise.all([
      prisma.inboundShipment.findMany({
        where,
        include: {
          brand: { select: { name: true } },
          vendor: { select: { id: true, name: true } },
          warehouse: { select: { id: true, code: true, name: true } },
          category: { select: { id: true, name: true } },
          createdBy: { select: { name: true } },
          approvedBy: { select: { name: true } },
          deliveredBy: { select: { name: true } },
          lineItems: {
            select: {
              id: true,
              productId: true,
              productName: true,
              sku: true,
              quantity: true,
              packingType: true,
              cyclesPerBox: true,
              isDelivered: true,
              deliveredQty: true,
              isSerialized: true,
              serialNumbers: true,
              product: {
                select: {
                  id: true,
                  name: true,
                  sku: true,
                  packingType: true,
                  cyclesPerBox: true,
                  imageUrls: true,
                  brand: { select: { name: true } },
                },
              },
            },
            orderBy: { id: "asc" },
          },
          inventoryUnits: {
            where: { status: { notIn: ["LOST", "RESET"] } },
            select: {
              id: true,
              unitCode: true,
              status: true,
              unitCondition: true,
              inboundLineItemId: true,
              productId: true,
              receivedAt: true,
              receivedBy: { select: { id: true, name: true } },
              bin: { select: { id: true, code: true } },
            },
          },
          discrepancies: {
            select: {
              id: true,
              issueNo: true,
              issueType: true,
              status: true,
              discrepancyQty: true,
            },
          },
          _count: { select: { lineItems: true, preBookings: true, inventoryUnits: true } },
        },
        orderBy: [{ approvedAt: "desc" }, { createdAt: "desc" }],
        skip,
        take: limit,
      }),
      prisma.inboundShipment.count({ where }),
      prisma.inboundShipment.count({ where: scopeWhere }),
      countWithScope("not_approved"),
      countWithScope("physical_receiving"),
      countWithScope("awaiting_arrival"),
      countWithScope("receiving"),
      countWithScope("labels_ready"),
      countWithScope("returned"),
      countWithScope("approved_not_received"),
      countWithScope("partial"),
      countWithScope("completed"),
      countWithScope("this_week"),
    ]);

    const shipments = rawShipments.map((s) => {
      const sortedUnits = [...s.inventoryUnits].sort((a, b) =>
        compareSerialCodes(a.unitCode, b.unitCode)
      );
      const progress = computeShipmentCartonProgress(s.lineItems, sortedUnits);

      const receiverMap = new Map<string, { name: string; count: number; lastAt: number }>();
      const binMap = new Map<string, { code: string; count: number }>();
      for (const u of sortedUnits) {
        if (u.status !== "EXPECTED") {
          const rName = u.receivedBy?.name || "Warehouse Staff";
          const rKey = u.receivedBy?.id || rName;
          const prev = receiverMap.get(rKey);
          const ts = u.receivedAt ? u.receivedAt.getTime() : 0;
          if (prev) {
            prev.count += 1;
            if (ts > prev.lastAt) prev.lastAt = ts;
          } else {
            receiverMap.set(rKey, { name: rName, count: 1, lastAt: ts });
          }

          if (u.bin?.code) {
            const bPrev = binMap.get(u.bin.code);
            if (bPrev) bPrev.count += 1;
            else binMap.set(u.bin.code, { code: u.bin.code, count: 1 });
          }
        }
      }

      const openDiscrepancies = s.discrepancies.filter(
        (d) => d.status === "OPEN" || d.status === "IN_PROGRESS"
      );
      const openShortageCount = openDiscrepancies.filter((d) => d.issueType === "SHORTAGE").length;
      const openDamageCount = openDiscrepancies.filter((d) => d.issueType === "DAMAGE").length;

      const enriched = {
        ...s,
        inventoryUnits: sortedUnits,
        receivingSummary: {
          ...progress,
          progressPct:
            progress.expectedBicycles > 0
              ? Math.min(100, Math.round((progress.receivedBicycles / progress.expectedBicycles) * 100))
              : s.status === "DELIVERED"
                ? 100
                : 0,
          activeReceivers: [...receiverMap.values()].sort((a, b) => b.count - a.count),
          binsUsed: [...binMap.values()].sort((a, b) => b.count - a.count),
          openDiscrepancyCount: openDiscrepancies.length,
          openShortageCount,
          openDamageCount,
        },
      };

      return redactShipmentFinancials(enriched, access);
    });

    const counts: Record<InboundQuickFilter | "all", number> = {
      all: allCount,
      not_approved: notApprovedCount,
      physical_receiving: physicalReceivingCount,
      awaiting_arrival: awaitingArrivalCount,
      receiving: receivingCount,
      labels_ready: labelsReadyCount,
      returned: returnedCount,
      approved_not_received: approvedNotReceivedCount,
      partial: partialCount,
      completed: completedCount,
      this_week: thisWeekCount,
    };

    return successResponse({
      shipments,
      total,
      counts,
      viewerAccess: {
        dashboardRole: access.dashboardRole,
        isStaffReceiverOnly: access.isStaffReceiverOnly,
        canApprove: access.canApprove,
        canIntake: access.canIntake,
        canReceive: access.canReceive,
        canPrintLabels: access.canPrintLabels,
        canSeeFinancials: access.canSeeFinancials,
      },
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("inbound list failed", {
      message: error instanceof Error ? error.message : String(error),
    });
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

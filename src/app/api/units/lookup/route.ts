export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireAuth, AuthError } from "@/lib/auth-helpers";
import { userCan } from "@/lib/rbac";
import { canAccessWarehouse, getUserSiteScope } from "@/lib/site-scope";
import { getEligibleActivities } from "@/lib/units/activity-eligibility";

export interface BarcodeTimelineEvent {
  id: string;
  at: string;
  kind: "CREATED" | "ASSEMBLED" | "BIN_MOVE" | "OUTBOUND" | "AUDIT";
  title: string;
  subtitle: string;
  actor: string | null;
}

/**
 * GET /api/units/lookup?code=...
 *
 * Returns full Product + Unit info and a complete chronological timeline for any
 * scanned cycle barcode (`unitCode` / `frameNumber`).
 */
export async function GET(req: NextRequest) {
  try {
    const user = await requireAuth();
    const [canStock, canBarcode, canAudit, canAssembly, canCustodian] = await Promise.all([
      userCan(user.id, "stock", "view"),
      userCan(user.id, "barcode", "view"),
      userCan(user.id, "stock_audit", "view"),
      userCan(user.id, "assembly", "view"),
      userCan(user.id, "custodian", "view"),
    ]);
    if (!canStock && !canBarcode && !canAudit && !canAssembly && !canCustodian) {
      return errorResponse("Permission denied", 403);
    }

    let rawCode = req.nextUrl.searchParams.get("code")?.trim() || "";
    if (rawCode.toUpperCase().startsWith("UNIT:")) {
      rawCode = rawCode.slice(5).trim();
    }
    if (!rawCode) {
      return errorResponse("Barcode is required", 400);
    }

    const unit = await prisma.inventoryUnit.findFirst({
      where: {
        OR: [
          { unitCode: { equals: rawCode, mode: "insensitive" } },
          { frameNumber: { equals: rawCode, mode: "insensitive" } },
        ],
      },
      include: {
        warehouse: { select: { id: true, storeId: true, name: true, code: true, kind: true } },
        bin: { select: { id: true, code: true, name: true, floor: true, isDisplayBin: true } },
        product: {
          select: {
            id: true,
            sku: true,
            name: true,
            color: true,
            mrp: true,
            sellingPrice: true,
            brand: { select: { name: true } },
            category: { select: { name: true } },
          },
        },
        inboundShipment: {
          select: { id: true, shipmentNo: true, billNo: true, createdAt: true },
        },
        assembledBy: { select: { name: true } },
      },
    });

    if (!unit) {
      return successResponse({ found: false, code: rawCode });
    }
    const scope = getUserSiteScope(user);
    if (!canAccessWarehouse(scope, unit.warehouse)) {
      return errorResponse(`Unit ${unit.unitCode} is in ${unit.warehouse.name}, outside your assigned location`, 403);
    }

    const [movements, deliveryScans, misplacedAudits, scannedAuditItems] = await Promise.all([
      prisma.binMovementLog.findMany({
        where: { unitId: unit.id },
        include: {
          fromBin: { select: { code: true } },
          toBin: { select: { code: true } },
          movedBy: { select: { name: true } },
          warehouse: { select: { name: true } },
        },
        orderBy: { createdAt: "desc" },
        take: 50,
      }),
      prisma.deliveryUnitScan.findMany({
        where: {
          OR: [
            { unitId: unit.id },
            { scannedSerial: { equals: unit.unitCode, mode: "insensitive" } },
          ],
        },
        include: {
          delivery: {
            select: {
              id: true,
              invoiceNo: true,
              customerName: true,
              status: true,
              deliveryZone: true,
              deliveredAt: true,
            },
          },
          fromBin: { select: { code: true } },
        },
        orderBy: { scannedAt: "desc" },
        take: 10,
      }),
      prisma.stockCountMisplacedItem.findMany({
        where: { unitId: unit.id },
        include: {
          stockCount: { select: { countNo: true, title: true, status: true } },
          foundInBin: { select: { code: true } },
          homeBin: { select: { code: true } },
          movedBy: { select: { name: true } },
        },
        orderBy: { createdAt: "desc" },
        take: 10,
      }),
      prisma.stockCountItem.findMany({
        where: { scannedUnitIds: { has: unit.id } },
        include: {
          stockCount: { select: { countNo: true, title: true, status: true, createdAt: true, approvedAt: true } },
          bin: { select: { code: true } },
        },
        orderBy: { countedAt: "desc" },
        take: 10,
      }),
    ]);

    const events: BarcodeTimelineEvent[] = [];

    events.push({
      id: `created-${unit.id}`,
      at: unit.createdAt.toISOString(),
      kind: "CREATED",
      title: unit.inboundShipment
        ? `Inwarded (${unit.inboundShipment.shipmentNo} · Bill ${unit.inboundShipment.billNo})`
        : "Inducted into Inventory",
      subtitle: `${unit.warehouse.name}${unit.bin ? ` · Bin ${unit.bin.code}` : ""}`,
      actor: null,
    });

    if (unit.assembledAt) {
      events.push({
        id: `assembled-${unit.id}`,
        at: unit.assembledAt.toISOString(),
        kind: "ASSEMBLED",
        title: "Cycle Assembled (Built)",
        subtitle: "Marked Ready-to-Ride in Assembly",
        actor: unit.assembledBy?.name ?? null,
      });
    }

    for (const m of movements) {
      events.push({
        id: `move-${m.id}`,
        at: m.createdAt.toISOString(),
        kind: "BIN_MOVE",
        title: `${m.fromBin?.code ?? "New"} → ${m.toBin?.code ?? "Out"}`,
        subtitle: `${m.reason}${m.warehouse ? ` · ${m.warehouse.name}` : ""}`,
        actor: m.movedBy?.name ?? null,
      });
    }

    for (const ds of deliveryScans) {
      events.push({
        id: `del-${ds.id}`,
        at: ds.scannedAt.toISOString(),
        kind: "OUTBOUND",
        title: `Outbound ${ds.delivery.invoiceNo} (${ds.delivery.status})`,
        subtitle: `${ds.delivery.customerName}${ds.fromBin ? ` · From ${ds.fromBin.code}` : ""}${ds.isBoxPiece ? " · Box-Piece" : ""}`,
        actor: null,
      });
    }

    if (unit.status === "SOLD" && unit.soldAt && deliveryScans.length === 0) {
      events.push({
        id: `sold-${unit.id}`,
        at: unit.soldAt.toISOString(),
        kind: "OUTBOUND",
        title: unit.saleInvoiceNo ? `Sold (${unit.saleInvoiceNo})` : "Sold (Walk-out)",
        subtitle: `${unit.customerName ? `${unit.customerName} · ` : ""}Excluded from current physical stock`,
        actor: null,
      });
    }

    for (const ma of misplacedAudits) {
      events.push({
        id: `audit-misplaced-${ma.id}`,
        at: (ma.movedAt ?? ma.createdAt).toISOString(),
        kind: "AUDIT",
        title: `Audit ${ma.stockCount.countNo ?? ma.stockCount.title} (${ma.stockCount.status})`,
        subtitle: `Found in ${ma.foundInBin.code}${ma.homeBin ? ` · Home ${ma.homeBin.code}` : ""} · ${ma.status}`,
        actor: ma.movedBy?.name ?? null,
      });
    }

    for (const ai of scannedAuditItems) {
      const at = ai.countedAt ?? ai.stockCount.approvedAt ?? ai.stockCount.createdAt;
      const soldExclusion =
        unit.status === "SOLD" && unit.soldAt && unit.soldAt >= ai.stockCount.createdAt
          ? " · Sold during/after audit (excluded from missing)"
          : "";
      events.push({
        id: `audit-item-${ai.id}`,
        at: at.toISOString(),
        kind: "AUDIT",
        title: `Stock Audit ${ai.stockCount.countNo ?? ai.stockCount.title} (${ai.stockCount.status})`,
        subtitle: `${ai.bin ? `Bin ${ai.bin.code} · ` : ""}Verified in physical count${soldExclusion}`,
        actor: null,
      });
    }

    // Sort newest first for fast mobile reading
    events.sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());

    const openTask = await prisma.assemblyTask.findFirst({
      where: { unitId: unit.id, status: { in: ["PENDING", "IN_PROGRESS", "ON_HOLD"] } },
      select: {
        id: true,
        activityType: true,
        assignmentMode: true,
        status: true,
        assignedToId: true,
        assignedTo: { select: { id: true, name: true } },
        level: true,
      },
    });
    const eligibleActivities = getEligibleActivities(unit);

    return successResponse({
      found: true,
      unit: {
        id: unit.id,
        unitCode: unit.unitCode,
        frameNumber: unit.frameNumber,
        status: unit.status,
        assembled: Boolean(unit.assembledAt) || unit.nonAssemblable,
        nonAssemblable: unit.nonAssemblable,
        assembledAt: unit.assembledAt,
        receivedAt: unit.receivedAt,
        lastFinalQcAt: unit.lastFinalQcAt,
        onDisplay: Boolean(unit.bin?.isDisplayBin),
        createdAt: unit.createdAt,
        warehouse: unit.warehouse,
        bin: unit.bin,
        product: unit.product,
      },
      openTask,
      eligibleActivities,
      events,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Lookup failed", 500);
  }
}

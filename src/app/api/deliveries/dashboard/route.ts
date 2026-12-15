export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { userCan } from "@/lib/rbac";
import { classifyInvoiceLine } from "@/lib/deliveries/item-class";
import { serialsMatchForSku } from "@/lib/deliveries/serial-match";
import { OUTBOUND_BICYCLE_INVOICE_WHERE } from "@/lib/deliveries/zoho-invoice";
import { isDeliveryApproved } from "@/lib/approvals/actions/delivery";
import { istDayBounds, toISTDateString } from "@/lib/deliveries/slots";
import { LIVE_UNIT_STATUSES } from "@/lib/units";
import { createLogger } from "@/lib/logger";

const log = createLogger("deliveries:dashboard");

type OutwardTier = "admin" | "manager" | "executor";

interface RawLine {
  name?: string;
  sku?: string;
  quantity?: number;
  serialNumbers?: string[];
}

/**
 * GET /api/deliveries/dashboard
 *
 * Role-Tiered Outward Hub API (Plan 0312, R1, R2, R6):
 * - Resolves tier from DB permissions + Role.hierarchyLevel (NEVER role names).
 * - Gates `₹` invoice amounts & pending balances behind `receivables.view` || `accounts.view`.
 * - Enriches active outward orders with live Bin + Serial + Assembled/Box-Piece unit hints
 *   and linked Stock Transfer status.
 */
export async function GET(req: NextRequest) {
  try {
    const user = await requireFeature("deliveries", "view");
    const channel = req.nextUrl.searchParams.get("channel") || "ALL"; // ALL | WALKOUT | BLR | OUTSTATION | BOX_PIECE | COMPLETED
    const search = req.nextUrl.searchParams.get("search")?.trim() || "";

    const [
      canApprove,
      canEdit,
      canFetch,
      canDelete,
      canStar,
      canViewReceivables,
      canViewAccounts,
      userRow,
    ] = await Promise.all([
      userCan(user.id, "deliveries", "approve"),
      userCan(user.id, "deliveries", "edit"),
      userCan(user.id, "deliveries", "fetch"),
      userCan(user.id, "deliveries", "delete"),
      userCan(user.id, "delivery_priority", "edit"),
      userCan(user.id, "receivables", "view"),
      userCan(user.id, "accounts", "view"),
      prisma.user.findUnique({
        where: { id: user.id },
        select: {
          warehouseAssignments: {
            select: { warehouse: { select: { id: true, name: true, kind: true } } },
            orderBy: { warehouse: { sortOrder: "asc" } },
          },
          role: { select: { hierarchyLevel: true, name: true } },
        },
      }),
    ]);

    const hierarchyLevel = userRow?.role?.hierarchyLevel ?? 99;
    const tier: OutwardTier = canApprove
      ? hierarchyLevel <= 1
        ? "admin"
        : "manager"
      : "executor";
    const canSeeMoney = canViewReceivables || canViewAccounts;

    const todayStr = toISTDateString(new Date());
    const todayBounds = istDayBounds(todayStr);
    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

    const baseNonService = OUTBOUND_BICYCLE_INVOICE_WHERE;

    const [
      openDeliveries,
      blrTodaySlots,
      boxPieceTotalCount,
      deliveredThisMonthCount,
    ] = await Promise.all([
      prisma.delivery.findMany({
        where: {
          AND: [
            baseNonService,
            channel === "COMPLETED"
              ? { status: { in: ["DELIVERED", "WALK_OUT"] }, deliveredAt: { gte: startOfMonth } }
              : channel === "BOX_PIECE"
                ? { hasBoxPiece: true }
                : { status: { notIn: ["DELIVERED", "WALK_OUT"] } },
            ...(search
              ? [
                  {
                    OR: [
                      { invoiceNo: { contains: search, mode: "insensitive" as const } },
                      { customerName: { contains: search, mode: "insensitive" as const } },
                      { customerPhone: { contains: search } },
                      { customerArea: { contains: search, mode: "insensitive" as const } },
                    ],
                  },
                ]
              : []),
          ],
        },
        include: {
          warehouse: { select: { id: true, name: true, kind: true } },
          unitScans: {
            select: {
              id: true,
              scannedSerial: true,
              isBoxPiece: true,
              fromBin: { select: { code: true } },
            },
          },
          transferOrders: {
            where: { status: { in: ["PENDING", "APPROVED", "IN_TRANSIT"] } },
            select: { id: true, orderNo: true, status: true },
            orderBy: { createdAt: "desc" },
            take: 1,
          },
        },
        orderBy: [{ priorityAt: "desc" }, { scheduledDate: "asc" }, { createdAt: "desc" }],
        take: 120,
      }),
      prisma.delivery.count({
        where: {
          AND: [
            baseNonService,
            { status: { notIn: ["PREBOOKED", "WALK_OUT"] } },
            { scheduledDate: { gte: todayBounds.start, lte: todayBounds.end } },
            { OR: [{ deliveryZone: "BANGALORE" }, { deliveryZone: null, isOutstation: false }] },
          ],
        },
      }),
      prisma.delivery.count({
        where: { AND: [baseNonService, { hasBoxPiece: true }] },
      }),
      prisma.delivery.count({
        where: {
          AND: [
            baseNonService,
            { status: { in: ["DELIVERED", "WALK_OUT"] } },
            { deliveredAt: { gte: startOfMonth } },
          ],
        },
      }),
    ]);

    // Batch-resolve floor Bins & Serials for all SKUs on open deliveries (zero N+1 queries!)
    const allSkus = new Set<string>();
    const floorIds = new Set<string>();
    for (const d of openDeliveries) {
      if (d.warehouseId) floorIds.add(d.warehouseId);
      const raw = Array.isArray(d.lineItems) ? (d.lineItems as RawLine[]) : [];
      for (const li of raw) {
        const s = (li.sku ?? "").trim();
        if (s) allSkus.add(s);
      }
    }

    const products =
      allSkus.size > 0
        ? await prisma.product.findMany({
            where: { sku: { in: [...allSkus] } },
            select: { id: true, sku: true, bin: { select: { code: true } } },
          })
        : [];
    const prodBySku = new Map(products.map((p) => [p.sku, p]));
    const prodIds = products.map((p) => p.id);

    const [liveUnits, stockLevels] = await Promise.all([
      prodIds.length > 0 && floorIds.size > 0
        ? prisma.inventoryUnit.findMany({
            where: {
              productId: { in: prodIds },
              warehouseId: { in: [...floorIds] },
              status: { in: LIVE_UNIT_STATUSES },
            },
            select: {
              id: true,
              unitCode: true,
              productId: true,
              warehouseId: true,
              assembledAt: true,
              nonAssemblable: true,
              reservedForDeliveryId: true,
              bin: { select: { code: true } },
            },
            orderBy: [{ reservedForDeliveryId: "asc" }, { assembledAt: "desc" }, { unitCode: "asc" }],
          })
        : Promise.resolve([]),
      prodIds.length > 0 && floorIds.size > 0
        ? prisma.stockLevel.findMany({
            where: {
              productId: { in: prodIds },
              warehouseId: { in: [...floorIds] },
            },
            select: { productId: true, warehouseId: true, quantity: true, reservedQuantity: true },
          })
        : Promise.resolve([]),
    ]);

    const levelMap = new Map(stockLevels.map((l) => [`${l.productId}::${l.warehouseId}`, l]));

    let pendingCount = 0;
    let walkoutReady = 0;
    let blrOpen = 0;
    let outstationOpen = 0;
    let awaitingApproval = 0;
    let shortOnFloor = 0;
    let totalOpenValue = 0;
    let pendingBalanceValue = 0;

    const enriched = openDeliveries.map((d) => {
      const isOutstation = d.deliveryZone === "OUTSTATION" || d.isOutstation;
      const isPendingIntake =
        d.status === "PENDING" &&
        !isOutstation &&
        !d.deliveryZone &&
        !d.scheduledDate;
      const isWalkoutCandidate =
        d.status === "VERIFIED" &&
        !isOutstation &&
        !d.deliveryZone &&
        !d.scheduledDate;
      const isBlrScheduledOrActive =
        !isOutstation &&
        d.status !== "DELIVERED" &&
        d.status !== "WALK_OUT" &&
        !isPendingIntake &&
        !isWalkoutCandidate;
      const approved = isDeliveryApproved(d);

      if (d.status !== "DELIVERED" && d.status !== "WALK_OUT") {
        totalOpenValue += d.invoiceAmount || 0;
        if (d.zohoBalance) pendingBalanceValue += Number(d.zohoBalance);
        if (isPendingIntake) pendingCount++;
        if (isWalkoutCandidate) walkoutReady++;
        if (isOutstation) outstationOpen++;
        else if (isBlrScheduledOrActive) blrOpen++;
        if (d.approvalRequestedAt && !approved) awaitingApproval++;
      }

      const rawLines = Array.isArray(d.lineItems) ? (d.lineItems as RawLine[]) : [];
      let isShort = false;
      let neededHoldableQty = 0;
      const unitHints: Array<{
        sku: string;
        name: string;
        qty: number;
        binCode: string | null;
        unitCode: string | null;
        assembled: boolean | null;
        shortOnFloor: boolean;
      }> = [];

      for (const li of rawLines) {
        const sku = (li.sku ?? "").trim();
        const qty = Math.max(1, Number(li.quantity ?? 1));
        const cls = classifyInvoiceLine({ name: li.name, sku });
        const prod = sku ? prodBySku.get(sku) ?? null : null;

        if (cls.requiresUnitStickerCheck && prod && d.warehouseId) {
          neededHoldableQty += qty;
          const lvl = levelMap.get(`${prod.id}::${d.warehouseId}`);
          const usable = d.stockReservedAt
            ? lvl?.quantity ?? 0
            : Math.max(0, (lvl?.quantity ?? 0) - (lvl?.reservedQuantity ?? 0));
          const lineShort = usable < qty;
          if (lineShort) isShort = true;

          const candidateUnit =
            liveUnits.find(
              (u) =>
                u.productId === prod.id &&
                u.warehouseId === d.warehouseId &&
                (u.reservedForDeliveryId === d.id ||
                  (li.serialNumbers ?? []).some((sn) => serialsMatchForSku(sn, u.unitCode, sku)))
            ) ??
            liveUnits.find(
              (u) =>
                u.productId === prod.id &&
                u.warehouseId === d.warehouseId &&
                !u.reservedForDeliveryId
            ) ??
            null;

          unitHints.push({
            sku,
            name: li.name || sku,
            qty,
            binCode: candidateUnit?.bin?.code ?? prod.bin?.code ?? null,
            unitCode: candidateUnit?.unitCode ?? li.serialNumbers?.[0] ?? null,
            assembled: candidateUnit
              ? Boolean(candidateUnit.assembledAt) || candidateUnit.nonAssemblable
              : null,
            shortOnFloor: lineShort,
          });
        }
      }

      if (isShort && d.status !== "DELIVERED" && d.status !== "WALK_OUT") {
        shortOnFloor++;
      }

      return {
        id: d.id,
        invoiceNo: d.invoiceNo,
        invoiceDate: d.invoiceDate,
        invoiceAmount: canSeeMoney ? d.invoiceAmount : null,
        balance: canSeeMoney && d.zohoBalance ? Number(d.zohoBalance) : null,
        hasPendingPayment: d.zohoBalance ? Number(d.zohoBalance) > 0 : false,
        customerName: d.customerName,
        customerPhone: d.customerPhone,
        customerArea: d.customerArea,
        customerSaved: Boolean(d.customerId),
        status: d.status,
        deliveryZone: d.deliveryZone,
        isOutstation,
        scheduledDate: d.scheduledDate,
        priorityAt: d.priorityAt,
        approved,
        approvalRequested: Boolean(d.approvalRequestedAt && !approved),
        hasBoxPiece: d.hasBoxPiece || d.unitScans.some((s) => s.isBoxPiece),
        serialVerifiedAt: d.serialVerifiedAt,
        scansCount: d.unitScans.length,
        neededHoldableQty,
        isShortOnFloor: isShort,
        isDummy: !d.warehouseId && d.status !== "DELIVERED" && d.status !== "WALK_OUT",
        warehouse: d.warehouse,
        courierName: d.courierName,
        courierTrackingNo: d.courierTrackingNo,
        linkedTransfer: d.transferOrders[0] ?? null,
        unitHints,
      };
    });

    // Apply channel filter on enriched rows — each open order belongs to exactly one channel
    const filteredOrders = enriched.filter((o) => {
      const isPendingIntake =
        o.status === "PENDING" &&
        !o.isOutstation &&
        !o.scheduledDate &&
        !o.deliveryZone;
      const isWalkout =
        o.status === "VERIFIED" &&
        !o.isOutstation &&
        !o.scheduledDate &&
        !o.deliveryZone;
      if (channel === "PENDING") return isPendingIntake;
      if (channel === "WALKOUT") return isWalkout;
      if (channel === "BLR") {
        return (
          !o.isOutstation &&
          o.status !== "DELIVERED" &&
          o.status !== "WALK_OUT" &&
          !isPendingIntake &&
          !isWalkout
        );
      }
      if (channel === "OUTSTATION") return o.isOutstation && o.status !== "DELIVERED" && o.status !== "WALK_OUT";
      return true;
    });

    return successResponse({
      tier,
      roleLabel: userRow?.role?.name ?? "Staff",
      // Their pinned warehouse when assigned exactly one; several assignments (or none)
      // mean a choice, reported as no single active warehouse.
      activeWarehouse:
        userRow?.warehouseAssignments.length === 1
          ? userRow.warehouseAssignments[0].warehouse
          : null,
      permissions: {
        canApprove,
        canEdit,
        canFetch,
        canDelete,
        canStar,
        canSeeMoney,
      },
      kpis: {
        openTotal: openDeliveries.length,
        pendingCount,
        walkoutReady,
        blrOpen,
        blrTodaySlots,
        blrTodaySlotMax: 10,
        outstationOpen,
        awaitingApproval,
        shortOnFloor,
        boxPieceTotalCount,
        deliveredThisMonthCount,
        totalOpenValue: canSeeMoney ? totalOpenValue : null,
        pendingBalanceValue: canSeeMoney ? pendingBalanceValue : null,
      },
      orders: filteredOrders,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    const message = error instanceof Error ? error.message : "Failed to load Outward Hub";
    log.error("deliveries dashboard GET failed", { message });
    return errorResponse(message, 500);
  }
}

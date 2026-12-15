export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { getUserSiteScope, scopedStoreIds } from "@/lib/site-scope";

function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx] * 10) / 10;
}

/**
 * GET /api/reports/p1/deliveries?days=30
 * Covers:
 *  - #14 Delivery batches (vehicleNo / scheduledDate batches: assigned, loaded, delivered, failed, returned)
 *  - #15 Delivery turnaround (walk-outs vs vehicle deliveries: median, p90, on-time rate, QC/dispatch wait)
 *  - #21 Transfer delays (open transit time, overdue units, source/destination, partial receipt, next role)
 */
export async function GET(req: NextRequest) {
  try {
    const user = await requireFeature("deliveries", "view");
    const scope = getUserSiteScope(user);
    const stores = scopedStoreIds(scope);

    const sp = new URL(req.url).searchParams;
    const days = Math.min(180, Math.max(1, parseInt(sp.get("days") || "30", 10) || 30));
    const since = new Date(Date.now() - days * 86_400_000);

    const deliveryScope =
      scope.warehouseIds.length > 0
        ? { warehouseId: { in: scope.warehouseIds } }
        : stores.length > 0
          ? { storeId: { in: stores } }
          : {};

    const transferScope =
      scope.warehouseIds.length > 0
        ? { OR: [{ fromWarehouseId: { in: scope.warehouseIds } }, { toWarehouseId: { in: scope.warehouseIds } }] }
        : stores.length > 0
          ? {
              OR: [
                { fromWarehouse: { storeId: { in: stores } } },
                { toWarehouse: { storeId: { in: stores } } },
              ],
            }
          : {};

    const [deliveries, openTransfers] = await Promise.all([
      prisma.delivery.findMany({
        where: { ...deliveryScope, createdAt: { gte: since } },
        select: {
          id: true,
          invoiceNo: true,
          status: true,
          vehicleNo: true,
          deliveryZone: true,
          scheduledDate: true,
          createdAt: true,
          verifiedAt: true,
          dispatchedAt: true,
          deliveredAt: true,
          reversePickup: true,
        },
      }),
      prisma.transferOrder.findMany({
        where: {
          ...transferScope,
          status: { in: ["PENDING", "APPROVED", "IN_TRANSIT"] },
        },
        orderBy: { createdAt: "asc" },
        select: {
          id: true,
          orderNo: true,
          status: true,
          createdAt: true,
          dispatchedAt: true,
          fromWarehouse: { select: { name: true } },
          toWarehouse: { select: { name: true } },
          items: { select: { quantity: true, receivedQty: true } },
        },
      }),
    ]);

    // #14 Delivery batches by (vehicleNo + scheduledDate)
    const batchMap = new Map<
      string,
      {
        batchKey: string;
        vehicleNo: string;
        scheduledDate: string | null;
        assigned: number;
        loaded: number;
        delivered: number;
        failed: number;
        returned: number;
      }
    >();

    const walkoutHours: number[] = [];
    const vehicleHours: number[] = [];
    const qcDispatchWaitHours: number[] = [];
    let onTimeCount = 0;
    let onTimeEligible = 0;

    for (const d of deliveries) {
      if (d.vehicleNo || d.scheduledDate) {
        const vNo = d.vehicleNo || "UNASSIGNED_VEHICLE";
        const sDate = d.scheduledDate ? d.scheduledDate.toISOString().split("T")[0] : "UNSCHEDULED";
        const bKey = `${sDate}::${vNo}`;
        const b = batchMap.get(bKey) ?? {
          batchKey: bKey,
          vehicleNo: vNo,
          scheduledDate: sDate,
          assigned: 0,
          loaded: 0,
          delivered: 0,
          failed: 0,
          returned: 0,
        };
        b.assigned++;
        if (["OUT_FOR_DELIVERY", "DISPATCHED"].includes(d.status)) b.loaded++;
        if (["DELIVERED", "WALK_OUT"].includes(d.status)) b.delivered++;
        if (d.status === "FLAGGED") b.failed++;
        if (d.reversePickup) b.returned++;
        batchMap.set(bKey, b);
      }

      if (d.verifiedAt || d.dispatchedAt) {
        const readyTs = (d.dispatchedAt ?? d.verifiedAt)!;
        qcDispatchWaitHours.push(Math.max(0, (readyTs.getTime() - d.createdAt.getTime()) / 3_600_000));
      }

      if (d.deliveredAt) {
        const hrs = Math.max(0, (d.deliveredAt.getTime() - d.createdAt.getTime()) / 3_600_000);
        if (d.status === "WALK_OUT") walkoutHours.push(hrs);
        else vehicleHours.push(hrs);

        if (d.scheduledDate) {
          onTimeEligible++;
          if (d.deliveredAt.getTime() <= d.scheduledDate.getTime() + 86_400_000) onTimeCount++;
        }
      }
    }

    const nowMs = Date.now();
    const transferRows = openTransfers.map((t) => {
      const requestedUnits = t.items.reduce((s, i) => s + i.quantity, 0);
      const receivedUnits = t.items.reduce((s, i) => s + (i.receivedQty ?? 0), 0);
      const openUnits = Math.max(0, requestedUnits - receivedUnits);
      const openHours = Math.max(0, Math.round((nowMs - t.createdAt.getTime()) / 3_600_000));
      const transitHours =
        t.status === "IN_TRANSIT" && t.dispatchedAt
          ? Math.max(0, Math.round((nowMs - t.dispatchedAt.getTime()) / 3_600_000))
          : 0;
      const approvalWaitHours =
        t.status !== "IN_TRANSIT"
          ? Math.max(0, Math.round((nowMs - t.createdAt.getTime()) / 3_600_000))
          : 0;
      const isOverdue =
        (t.status === "IN_TRANSIT" && transitHours > 24) ||
        (t.status !== "IN_TRANSIT" && approvalWaitHours > 24);
      const nextResponsibleRole =
        t.status === "PENDING"
          ? "Warehouse Manager (Approve)"
          : t.status === "APPROVED"
            ? "Source Warehouse Staff (Dispatch)"
            : "Destination Staff (Receive)";

      return {
        id: t.id,
        orderNo: t.orderNo,
        status: t.status,
        fromWarehouse: t.fromWarehouse?.name ?? "Unknown",
        toWarehouse: t.toWarehouse?.name ?? "Unknown",
        requestedUnits,
        receivedUnits,
        openUnits,
        isPartialReceipt: receivedUnits > 0 && openUnits > 0,
        openHours,
        transitHours,
        approvalWaitHours,
        isOverdue,
        nextResponsibleRole,
      };
    });

    const batches = Array.from(batchMap.values());

    return successResponse({
      days,
      batches: {
        totalBatches: batches.length,
        insufficientData: batches.length === 0,
        rows: batches.slice(0, 100),
      },
      turnaround: {
        walkoutCount: walkoutHours.length,
        walkoutMedianHours: percentile(walkoutHours, 50),
        walkoutP90Hours: percentile(walkoutHours, 90),
        vehicleCount: vehicleHours.length,
        vehicleMedianHours: percentile(vehicleHours, 50),
        vehicleP90Hours: percentile(vehicleHours, 90),
        qcDispatchWaitMedianHours: percentile(qcDispatchWaitHours, 50),
        onTimeEligible,
        onTimeRatePct: onTimeEligible > 0 ? Math.round((onTimeCount / onTimeEligible) * 1000) / 10 : null,
        insufficientData: walkoutHours.length + vehicleHours.length < 3,
      },
      transferDelays: {
        totalOpen: transferRows.length,
        overdueCount: transferRows.filter((r) => r.isOverdue).length,
        overdueUnits: transferRows.filter((r) => r.isOverdue).reduce((s, r) => s + r.openUnits, 0),
        rows: transferRows,
      },
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed to load delivery P1 report", 500);
  }
}

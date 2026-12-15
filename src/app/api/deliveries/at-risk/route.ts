export const dynamic = "force-dynamic";

import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { getUserSiteScope, scopedStoreIds } from "@/lib/site-scope";

/**
 * GET /api/deliveries/at-risk
 * #09 Customer Orders at Risk:
 * Surfaces open deliveries with promised date, waiting time, blocker, responsible role,
 * and next action, flagging orders with missing promised dates separately.
 */
export async function GET() {
  try {
    const user = await requireFeature("deliveries", "view");
    const scope = getUserSiteScope(user);

    const stores = scopedStoreIds(scope);
    const siteWhere =
      scope.warehouseIds.length > 0
        ? { warehouseId: { in: scope.warehouseIds } }
        : stores.length > 0
          ? { storeId: { in: stores } }
          : {};

    const openDeliveries = await prisma.delivery.findMany({
      where: {
        status: {
          in: [
            "PENDING",
            "VERIFIED",
            "SCHEDULED",
            "PACKED",
            "SHIPPED",
            "IN_TRANSIT",
            "OUT_FOR_DELIVERY",
          ],
        },
        ...siteWhere,
      },
      orderBy: [{ scheduledDate: "asc" }, { createdAt: "asc" }],
      take: 200,
      select: {
        id: true,
        invoiceNo: true,
        status: true,
        customerName: true,
        warehouseId: true,
        warehouse: { select: { name: true } },
        store: { select: { name: true } },
        scheduledDate: true,
        expectedReadyDate: true,
        stockReservedAt: true,
        hasBoxPiece: true,
        boxPieceApprovedAt: true,
        serialVerifiedAt: true,
        flaggedAt: true,
        flagReason: true,
        flagResolvedAt: true,
        createdAt: true,
        _count: { select: { unitScans: true } },
      },
    });

    const nowMs = Date.now();
    const rows = openDeliveries.map((d) => {
      const promisedDate = d.scheduledDate ?? d.expectedReadyDate ?? null;
      const missingPromise = promisedDate === null;
      const waitingHours = Math.max(0, Math.round((nowMs - d.createdAt.getTime()) / 3_600_000));
      const overdueHours =
        promisedDate && promisedDate.getTime() < nowMs
          ? Math.round((nowMs - promisedDate.getTime()) / 3_600_000)
          : 0;

      let blocker = "Awaiting handover";
      let responsibleRole = "Store Staff / Delivery";
      let nextAction = "Complete Gate Walk-Out or Dispatch";

      if (d.flaggedAt && !d.flagResolvedAt) {
        blocker = d.flagReason ? `Flagged: ${d.flagReason}` : "Delivery flagged";
        responsibleRole = "Store Manager";
        nextAction = "Resolve flag before handover";
      } else if (!d.warehouseId) {
        blocker = "Showroom floor not assigned";
        responsibleRole = "Store Staff";
        nextAction = "Assign floor warehouse";
      } else if (!d.stockReservedAt) {
        blocker = "Stock not reserved on floor";
        responsibleRole = "Store Staff";
        nextAction = "Reserve floor stock or request transfer";
      } else if (d.hasBoxPiece && !d.boxPieceApprovedAt) {
        blocker = "Box-piece manager approval pending";
        responsibleRole = "Store Manager";
        nextAction = "Approve box-piece handover";
      } else if (!d.serialVerifiedAt || d._count.unitScans === 0) {
        blocker = "Serial scan / Final QC pending";
        responsibleRole = "Mechanic / Store Staff";
        nextAction = "Scan cycle serial and pass 6-point Final QC";
      }

      const isAtRisk =
        overdueHours > 0 ||
        missingPromise ||
        (d.flaggedAt !== null && !d.flagResolvedAt) ||
        !d.stockReservedAt ||
        (d.hasBoxPiece && !d.boxPieceApprovedAt) ||
        waitingHours >= 24;

      return {
        id: d.id,
        invoiceNo: d.invoiceNo,
        status: d.status,
        customerName: d.customerName,
        storeName: d.store?.name ?? null,
        warehouseName: d.warehouse?.name ?? null,
        promisedDate: promisedDate ? promisedDate.toISOString() : null,
        missingPromise,
        waitingHours,
        overdueHours,
        isAtRisk,
        blocker,
        responsibleRole,
        nextAction,
      };
    });

    return successResponse({
      summary: {
        totalOpen: rows.length,
        atRiskCount: rows.filter((r) => r.isAtRisk).length,
        overdueCount: rows.filter((r) => r.overdueHours > 0).length,
        missingPromiseCount: rows.filter((r) => r.missingPromise).length,
      },
      rows,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed to load orders at risk", 500);
  }
}

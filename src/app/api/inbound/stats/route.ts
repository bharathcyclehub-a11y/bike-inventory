export const dynamic = "force-dynamic";

import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { inboundQuickFilterWhere, inboundWeekEnd } from "@/lib/inbound/filters";

export async function GET() {
  try {
    await requireFeature("inbound", "view");

    const now = new Date();
    const weekEnd = inboundWeekEnd(now);
    const weekStart = new Date(now);
    weekStart.setDate(now.getDate() - 7);
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

    const [[shipmentAgg], preBookingsWaiting, labelsReadyCount] = await Promise.all([
      prisma.$queryRaw<
        Array<{
          inTransitShipments: number;
          inTransitItems: number;
          arrivingShipments: number;
          arrivingItems: number;
          deliveredThisMonth: number;
          notApprovedCount: number;
          partialCount: number;
          zohoPushErrorCount: number;
          completedThisWeek: number;
        }>
      >`
        SELECT
          COUNT(*) FILTER (WHERE "status" = 'IN_TRANSIT')::int AS "inTransitShipments",
          COALESCE(SUM("totalItems") FILTER (WHERE "status" = 'IN_TRANSIT'), 0)::int AS "inTransitItems",
          COUNT(*) FILTER (WHERE "status" = 'IN_TRANSIT' AND "expectedDeliveryDate" <= ${weekEnd})::int AS "arrivingShipments",
          COALESCE(SUM("totalItems") FILTER (WHERE "status" = 'IN_TRANSIT' AND "expectedDeliveryDate" <= ${weekEnd}), 0)::int AS "arrivingItems",
          COUNT(*) FILTER (WHERE "status" = 'DELIVERED' AND "deliveredAt" >= ${monthStart})::int AS "deliveredThisMonth",
          COUNT(*) FILTER (WHERE "approvedAt" IS NULL AND "rejectedAt" IS NULL AND "status" <> 'DELIVERED')::int AS "notApprovedCount",
          COUNT(*) FILTER (WHERE "status" = 'PARTIALLY_DELIVERED')::int AS "partialCount",
          COUNT(*) FILTER (WHERE "zohoPushStatus" IN ('FAILED', 'NOT_CONNECTED'))::int AS "zohoPushErrorCount",
          COUNT(*) FILTER (WHERE "status" = 'DELIVERED' AND "deliveredAt" >= ${weekStart})::int AS "completedThisWeek"
        FROM "InboundShipment"
      `,
      prisma.preBooking.count({
        where: { status: "WAITING" },
      }),
      prisma.inboundShipment.count({ where: inboundQuickFilterWhere("labels_ready", now) }),
    ]);

    return successResponse({
      inTransit: {
        shipments: shipmentAgg?.inTransitShipments ?? 0,
        items: shipmentAgg?.inTransitItems ?? 0,
      },
      arrivingThisWeek: {
        shipments: shipmentAgg?.arrivingShipments ?? 0,
        items: shipmentAgg?.arrivingItems ?? 0,
      },
      preBookingsWaiting,
      deliveredThisMonth: shipmentAgg?.deliveredThisMonth ?? 0,
      notApprovedCount: shipmentAgg?.notApprovedCount ?? 0,
      labelsReadyCount,
      partialCount: shipmentAgg?.partialCount ?? 0,
      zohoPushErrorCount: shipmentAgg?.zohoPushErrorCount ?? 0,
      completedThisWeek: shipmentAgg?.completedThisWeek ?? 0,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed", 500);
  }
}

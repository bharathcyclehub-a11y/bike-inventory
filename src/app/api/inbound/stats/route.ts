export const dynamic = "force-dynamic";

import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { inboundQuickFilterWhere, inboundWeekEnd } from "@/lib/inbound/filters";
import { buildInboundScopeWhere, resolveInboundViewerAccess } from "@/lib/inbound/access";

export async function GET() {
  try {
    const user = await requireFeature("inbound", "view");
    const access = await resolveInboundViewerAccess(user);
    const scopeWhere = buildInboundScopeWhere(access);

    const now = new Date();
    const weekEnd = inboundWeekEnd(now);
    const weekStart = new Date(now);
    weekStart.setDate(now.getDate() - 7);
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

    const [
      inTransitRows,
      arrivingRows,
      deliveredThisMonth,
      notApprovedCount,
      partialCount,
      zohoPushErrorCount,
      completedThisWeek,
      preBookingsWaiting,
      labelsReadyCount,
      awaitingArrivalCount,
      activeReceivingCount,
    ] = await Promise.all([
      prisma.inboundShipment.aggregate({
        where: { AND: [scopeWhere, { status: "IN_TRANSIT" }] },
        _count: { _all: true },
        _sum: { totalItems: true },
      }),
      prisma.inboundShipment.aggregate({
        where: {
          AND: [
            scopeWhere,
            { status: "IN_TRANSIT", expectedDeliveryDate: { lte: weekEnd } },
          ],
        },
        _count: { _all: true },
        _sum: { totalItems: true },
      }),
      prisma.inboundShipment.count({
        where: {
          AND: [scopeWhere, { status: "DELIVERED", deliveredAt: { gte: monthStart } }],
        },
      }),
      access.isStaffReceiverOnly
        ? Promise.resolve(0)
        : prisma.inboundShipment.count({
            where: { AND: [scopeWhere, inboundQuickFilterWhere("not_approved", now)] },
          }),
      prisma.inboundShipment.count({
        where: { AND: [scopeWhere, { status: "PARTIALLY_DELIVERED" }] },
      }),
      access.canSeeFinancials
        ? prisma.inboundShipment.count({
            where: {
              AND: [scopeWhere, { zohoPushStatus: { in: ["FAILED", "NOT_CONNECTED"] } }],
            },
          })
        : Promise.resolve(0),
      prisma.inboundShipment.count({
        where: {
          AND: [scopeWhere, { status: "DELIVERED", deliveredAt: { gte: weekStart } }],
        },
      }),
      access.isStaffReceiverOnly
        ? Promise.resolve(0)
        : prisma.preBooking.count({ where: { status: "WAITING" } }),
      prisma.inboundShipment.count({
        where: { AND: [scopeWhere, inboundQuickFilterWhere("labels_ready", now)] },
      }),
      prisma.inboundShipment.count({
        where: { AND: [scopeWhere, inboundQuickFilterWhere("awaiting_arrival", now)] },
      }),
      prisma.inboundShipment.count({
        where: { AND: [scopeWhere, inboundQuickFilterWhere("receiving", now)] },
      }),
    ]);

    return successResponse({
      inTransit: {
        shipments: inTransitRows._count._all,
        items: inTransitRows._sum.totalItems ?? 0,
      },
      arrivingThisWeek: {
        shipments: arrivingRows._count._all,
        items: arrivingRows._sum.totalItems ?? 0,
      },
      preBookingsWaiting,
      deliveredThisMonth,
      notApprovedCount,
      labelsReadyCount,
      awaitingArrivalCount,
      activeReceivingCount,
      partialCount,
      zohoPushErrorCount,
      completedThisWeek,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed", 500);
  }
}

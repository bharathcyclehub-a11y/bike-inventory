export const dynamic = "force-dynamic";

import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";

export async function GET() {
  try {
    await requireFeature("deliveries", "view");

    const now = new Date();
    const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

    const [row] = await prisma.$queryRaw<
      Array<{
        pending: number;
        verified: number;
        scheduled: number;
        outForDelivery: number;
        deliveredThisMonth: number;
        deliveredToday: number;
        flagged: number;
        prebooked: number;
        packed: number;
        shipped: number;
        inTransit: number;
        walkOut: number;
        walkOutToday: number;
      }>
    >`
      SELECT
        COUNT(*) FILTER (WHERE "status" = 'PENDING')::int AS "pending",
        COUNT(*) FILTER (WHERE "status" = 'VERIFIED')::int AS "verified",
        COUNT(*) FILTER (WHERE "status" = 'SCHEDULED')::int AS "scheduled",
        COUNT(*) FILTER (WHERE "status" = 'OUT_FOR_DELIVERY')::int AS "outForDelivery",
        COUNT(*) FILTER (WHERE "status" = 'DELIVERED' AND "deliveredAt" >= ${startOfMonth})::int AS "deliveredThisMonth",
        COUNT(*) FILTER (WHERE "status" = 'DELIVERED' AND "deliveredAt" >= ${startOfDay})::int AS "deliveredToday",
        COUNT(*) FILTER (WHERE "status" = 'FLAGGED')::int AS "flagged",
        COUNT(*) FILTER (WHERE "status" = 'PREBOOKED')::int AS "prebooked",
        COUNT(*) FILTER (WHERE "status" = 'PACKED')::int AS "packed",
        COUNT(*) FILTER (WHERE "status" = 'SHIPPED')::int AS "shipped",
        COUNT(*) FILTER (WHERE "status" = 'IN_TRANSIT')::int AS "inTransit",
        COUNT(*) FILTER (WHERE "status" = 'WALK_OUT' AND "deliveredAt" >= ${startOfMonth})::int AS "walkOut",
        COUNT(*) FILTER (WHERE "status" = 'WALK_OUT' AND "deliveredAt" >= ${startOfDay})::int AS "walkOutToday"
      FROM "Delivery"
      WHERE ("invoiceType" IS NULL OR "invoiceType" NOT IN ('SERVICE', 'NON_BICYCLE'))
    `;

    const pending = row?.pending ?? 0;
    const verified = row?.verified ?? 0;
    const scheduled = row?.scheduled ?? 0;
    const outForDelivery = row?.outForDelivery ?? 0;
    const deliveredThisMonth = row?.deliveredThisMonth ?? 0;
    const deliveredToday = row?.deliveredToday ?? 0;
    const flagged = row?.flagged ?? 0;
    const prebooked = row?.prebooked ?? 0;
    const packed = row?.packed ?? 0;
    const shipped = row?.shipped ?? 0;
    const inTransit = row?.inTransit ?? 0;
    const walkOut = row?.walkOut ?? 0;
    const walkOutToday = row?.walkOutToday ?? 0;

    return successResponse({
      pending,
      verified,
      scheduled,
      outForDelivery,
      delivered: deliveredThisMonth,
      deliveredToday,
      flagged,
      prebooked,
      packed,
      shipped,
      inTransit,
      walkOut,
      walkOutToday,
      total: pending + verified + scheduled + outForDelivery + flagged + prebooked + packed + shipped + inTransit,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed to fetch stats", 500);
  }
}

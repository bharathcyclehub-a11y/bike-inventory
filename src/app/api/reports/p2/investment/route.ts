export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { getAccess, userCan } from "@/lib/rbac";

/**
 * GET /api/reports/p2/investment?budget=1000000
 * #28 Inventory Investment Planning:
 * Strictly gated behind cost_price.view / accounts.view / Admin.
 * Models a configurable purchasing budget (default ₹10,00,000) across variants
 * using expected demand, gross margin, existing stock, incoming stock, and lead times,
 * returning allocated items and unallocated balance.
 */
export async function GET(req: NextRequest) {
  try {
    const user = await requireFeature("reports", "view");
    const access = await getAccess(user.id);
    const isAdmin = access.roleHierarchyLevel <= 1;
    const canSeeFinancials =
      isAdmin ||
      (await userCan(user.id, "cost_price", "view")) ||
      (await userCan(user.id, "accounts", "view"));

    if (!canSeeFinancials) {
      return errorResponse("Investment planning is restricted to Admin and authorized Accounts/Cost roles.", 403);
    }

    const sp = new URL(req.url).searchParams;
    const budget = Math.min(100_000_000, Math.max(10_000, parseInt(sp.get("budget") || "1000000", 10) || 1_000_000));
    const since60 = new Date(Date.now() - 60 * 86_400_000);

    const [products, outward60, lost60, openPOs, openInbound] = await Promise.all([
      prisma.product.findMany({
        where: { status: "ACTIVE", costPrice: { gt: 0 } },
        select: {
          id: true,
          sku: true,
          name: true,
          costPrice: true,
          sellingPrice: true,
          currentStock: true,
          reservedStock: true,
          reorderLevel: true,
          brand: { select: { name: true, leadDays: true } },
        },
      }),
      prisma.inventoryTransaction.groupBy({
        by: ["productId"],
        where: { type: "OUTWARD", createdAt: { gte: since60 } },
        _sum: { quantity: true },
      }),
      prisma.lostSale.groupBy({
        by: ["productId"],
        where: { createdAt: { gte: since60 }, productId: { not: null } },
        _sum: { quantity: true },
      }),
      prisma.purchaseOrderItem.findMany({
        where: { purchaseOrder: { status: { in: ["APPROVED", "SENT_TO_VENDOR", "INVOICED", "PARTIALLY_RECEIVED"] } } },
        select: { productId: true, quantity: true, receivedQty: true },
      }),
      prisma.inboundLineItem.findMany({
        where: { productId: { not: null }, isDelivered: false, shipment: { status: "IN_TRANSIT" } },
        select: { productId: true, quantity: true },
      }),
    ]);

    const soldMap = new Map(outward60.map((o) => [o.productId, o._sum.quantity ?? 0]));
    const lostMap = new Map(lost60.filter((l) => l.productId).map((l) => [l.productId!, l._sum.quantity ?? 0]));
    const incomingMap = new Map<string, number>();
    for (const po of openPOs) {
      if (!po.productId) continue;
      const rem = Math.max(0, po.quantity - po.receivedQty);
      if (rem > 0) incomingMap.set(po.productId, (incomingMap.get(po.productId) ?? 0) + rem);
    }
    for (const ib of openInbound) {
      if (ib.productId) incomingMap.set(ib.productId, (incomingMap.get(ib.productId) ?? 0) + ib.quantity);
    }

    const candidates = products
      .map((p) => {
        const cost = p.costPrice ?? 0;
        const sell = p.sellingPrice ?? 0;
        const marginUnit = Math.max(0, sell - cost);
        const marginPct = sell > 0 ? Math.round((marginUnit / sell) * 1000) / 10 : 0;
        const sold = soldMap.get(p.id) ?? 0;
        const lost = lostMap.get(p.id) ?? 0;
        const dailyDemand = (sold + lost) / 60;
        const leadDays = p.brand?.leadDays ?? 7;
        const available = Math.max(0, p.currentStock - p.reservedStock);
        const incoming = incomingMap.get(p.id) ?? 0;

        // Target 30-day + lead-time cover; fallback to reorderLevel when no sales history
        const targetQty = Math.max(p.reorderLevel, Math.ceil(dailyDemand * (30 + leadDays)));
        const maxNeeded = Math.max(0, targetQty - (available + incoming));
        const roiScore = cost > 0 ? ((dailyDemand * 30 + (p.reorderLevel > available ? 1 : 0)) * Math.max(1, marginUnit)) / cost : 0;

        return {
          productId: p.id,
          sku: p.sku,
          productName: p.name,
          brandName: p.brand?.name ?? null,
          costPrice: Math.round(cost),
          sellingPrice: Math.round(sell),
          marginPct,
          leadDays,
          available,
          incoming,
          expected30dDemand: Math.round(dailyDemand * 30 * 10) / 10,
          maxNeeded,
          roiScore,
        };
      })
      .filter((c) => c.maxNeeded > 0)
      .sort((a, b) => b.roiScore - a.roiScore || b.marginPct - a.marginPct);

    let remainingBudget = budget;
    const allocations: Array<
      (typeof candidates)[number] & { recommendedUnits: number; allocatedCost: number; expectedGrossProfit: number }
    > = [];

    for (const c of candidates) {
      if (remainingBudget < c.costPrice) continue;
      const affordable = Math.floor(remainingBudget / c.costPrice);
      const recommendedUnits = Math.min(c.maxNeeded, affordable);
      if (recommendedUnits <= 0) continue;
      const allocatedCost = recommendedUnits * c.costPrice;
      const expectedGrossProfit = recommendedUnits * Math.max(0, c.sellingPrice - c.costPrice);
      remainingBudget -= allocatedCost;
      allocations.push({
        ...c,
        recommendedUnits,
        allocatedCost,
        expectedGrossProfit,
      });
    }

    const allocatedCost = budget - remainingBudget;
    return successResponse({
      budget,
      allocatedCost,
      unallocatedBalance: remainingBudget,
      totalRecommendedUnits: allocations.reduce((s, a) => s + a.recommendedUnits, 0),
      expectedGrossProfitTotal: allocations.reduce((s, a) => s + a.expectedGrossProfit, 0),
      insufficientDemandData: outward60.length === 0,
      allocations,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed to compute investment plan", 500);
  }
}

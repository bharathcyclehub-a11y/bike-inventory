export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { categorySubtreeIds } from "@/lib/categories/tree";
import { getUserSiteScope, scopedStoreIds } from "@/lib/site-scope";

/** Compute signed global ledger delta from InventoryTransaction without trusting unsigned ADJUSTMENT/TRANSFER magnitude. */
function signedLedgerDelta(t: { type: string; quantity: number; previousStock: number; newStock: number }): number {
  if (t.type === "ADJUSTMENT" || t.type === "TRANSFER") {
    return t.newStock - t.previousStock;
  }
  if (t.type === "INWARD") return Math.abs(t.quantity);
  if (t.type === "OUTWARD") return -Math.abs(t.quantity);
  return t.newStock - t.previousStock;
}

export async function GET(req: NextRequest) {
  try {
    const user = await requireFeature("reports", "view");
    const scope = getUserSiteScope(user);
    const { searchParams } = new URL(req.url);

    const dateStr =
      searchParams.get("date") || new Date(Date.now() + 5.5 * 3600_000).toISOString().split("T")[0];
    const sinceStr = searchParams.get("since") || `${dateStr.slice(0, 7)}-01`;
    const storeId = searchParams.get("storeId") || null;
    const warehouseId = searchParams.get("warehouseId") || null;
    const brandId = searchParams.get("brandId") || null;
    const categoryId = searchParams.get("categoryId") || null;

    const dayStart = new Date(`${dateStr}T00:00:00.000+05:30`);
    const dayEnd = new Date(`${dateStr}T23:59:59.999+05:30`);
    const sinceStart = new Date(`${sinceStr}T00:00:00.000+05:30`);

    const [categoryIds, scopedWarehouses] = await Promise.all([
      categoryId ? categorySubtreeIds(prisma, categoryId) : Promise.resolve(null),
      prisma.warehouse.findMany({
        where: {
          isActive: true,
          ...(storeId ? { storeId } : {}),
          ...(warehouseId ? { id: warehouseId } : {}),
          ...(scope.warehouseIds.length > 0
            ? { id: { in: scope.warehouseIds } }
            : scopedStoreIds(scope).length > 0
              ? { storeId: { in: scopedStoreIds(scope) } }
              : {}),
        },
        select: { id: true, storeId: true, name: true },
      }),
    ]);

    const warehouseIds = scopedWarehouses.map((w) => w.id);
    const storeIds = [...new Set(scopedWarehouses.map((w) => w.storeId))];
    const hasLocationFilter =
      Boolean(storeId || warehouseId) || scope.warehouseIds.length > 0 || scope.storeIds.length > 0;
    const hasProductFilter = Boolean(brandId || categoryIds);

    const productWhere = hasProductFilter
      ? {
          status: "ACTIVE" as const,
          ...(brandId ? { brandId } : {}),
          ...(categoryIds && categoryIds.length > 0 ? { categoryId: { in: categoryIds } } : {}),
        }
      : undefined;

    const txnProductWhere = productWhere ? { product: productWhere } : {};

    const [
      dayTxns,
      cumulativeInwardTxns,
      postDayTxns,
      transfersSent,
      transfersReceived,
      transfersApproved,
      payments,
      expenses,
      recentTxns,
      currentStockAgg,
    ] = await Promise.all([
      prisma.inventoryTransaction.findMany({
        where: { createdAt: { gte: dayStart, lte: dayEnd }, ...txnProductWhere },
        select: { type: true, quantity: true, previousStock: true, newStock: true, notes: true },
      }),
      prisma.inventoryTransaction.aggregate({
        where: {
          type: "INWARD",
          NOT: { notes: { contains: "[SALES_RETURN]" } },
          createdAt: { gte: sinceStart, lte: dayEnd },
          ...txnProductWhere,
        },
        _count: true,
        _sum: { quantity: true },
      }),
      prisma.inventoryTransaction.findMany({
        where: { createdAt: { gt: dayEnd }, ...txnProductWhere },
        select: { type: true, quantity: true, previousStock: true, newStock: true },
      }),
      prisma.transferOrder.count({
        where: {
          status: { in: ["IN_TRANSIT", "RECEIVED"] },
          dispatchedAt: { gte: dayStart, lte: dayEnd },
          ...(hasLocationFilter ? { fromWarehouseId: { in: warehouseIds } } : {}),
        },
      }),
      prisma.transferOrder.count({
        where: {
          status: "RECEIVED",
          receivedAt: { gte: dayStart, lte: dayEnd },
          ...(hasLocationFilter ? { toWarehouseId: { in: warehouseIds } } : {}),
        },
      }),
      prisma.transferOrder.count({
        where: {
          status: { in: ["APPROVED", "IN_TRANSIT", "RECEIVED"] },
          reviewedAt: { gte: dayStart, lte: dayEnd },
          ...(hasLocationFilter
            ? { OR: [{ fromWarehouseId: { in: warehouseIds } }, { toWarehouseId: { in: warehouseIds } }] }
            : {}),
        },
      }),
      prisma.vendorPayment.aggregate({
        where: { paymentDate: { gte: dayStart, lte: dayEnd } },
        _count: true,
        _sum: { amount: true },
      }),
      prisma.expense.aggregate({
        where: {
          date: { gte: dayStart, lte: dayEnd },
          ...(hasLocationFilter ? { storeId: { in: storeIds } } : {}),
        },
        _count: true,
        _sum: { amount: true },
      }),
      prisma.inventoryTransaction.findMany({
        where: { createdAt: { gte: dayStart, lte: dayEnd }, ...txnProductWhere },
        include: {
          product: { select: { name: true, sku: true } },
          user: { select: { name: true } },
        },
        orderBy: { createdAt: "desc" },
        take: 25,
      }),
      prisma.stockLevel.aggregate({
        where: {
          ...(hasLocationFilter ? { warehouseId: { in: warehouseIds } } : {}),
          ...(productWhere ? { product: productWhere } : {}),
        },
        _sum: { quantity: true },
      }),
    ]);

    let inwardCount = 0;
    let receipts = 0;
    let returnCount = 0;
    let returns = 0;
    let outwardCount = 0;
    let outwards = 0;
    let adjCount = 0;
    let adjustments = 0;
    let transitNet = 0;

    for (const t of dayTxns) {
      const notes = t.notes || "";
      if (t.type === "INWARD") {
        if (notes.includes("[SALES_RETURN]")) {
          returnCount += 1;
          returns += Math.abs(t.quantity);
        } else {
          inwardCount += 1;
          receipts += Math.abs(t.quantity);
        }
      } else if (t.type === "OUTWARD") {
        outwardCount += 1;
        outwards += Math.abs(t.quantity);
      } else if (t.type === "ADJUSTMENT") {
        adjCount += 1;
        adjustments += t.newStock - t.previousStock;
      } else if (t.type === "TRANSFER") {
        transitNet += t.newStock - t.previousStock;
      }
    }

    const netDayDelta = receipts + returns + adjustments + transitNet - outwards;

    let postDayDelta = 0;
    for (const r of postDayTxns) {
      postDayDelta += signedLedgerDelta(r);
    }

    const currentScopedStock = currentStockAgg._sum.quantity || 0;
    // Note: InventoryTransaction logs global product deltas; when warehouse-filtered, currentScopedStock reflects
    // the exact current balance in that warehouse while global transactions roll back across the network unless unscoped.
    const closingStock = hasLocationFilter ? currentScopedStock : currentScopedStock - postDayDelta;
    const openingStock = closingStock - netDayDelta;

    return successResponse({
      date: dateStr,
      since: sinceStr,
      locationScoped: hasLocationFilter,
      inwards: { count: inwardCount, totalQty: receipts },
      returns: { count: returnCount, totalQty: returns },
      outwards: { count: outwardCount, totalQty: outwards },
      adjustments: { count: adjCount, totalQty: adjustments },
      transitNet,
      cumulativeReceipts: {
        since: sinceStr,
        count: cumulativeInwardTxns._count,
        totalQty: cumulativeInwardTxns._sum.quantity || 0,
      },
      transfersSent,
      transfersReceived,
      reconciliation: {
        openingStock,
        receipts,
        returns,
        adjustments,
        transitNet,
        outwards,
        netDayDelta,
        closingStock,
      },
      payments: { count: payments._count, totalAmount: payments._sum.amount || 0 },
      expenses: { count: expenses._count, totalAmount: expenses._sum.amount || 0 },
      transfers: transfersApproved,
      recentTransactions: recentTxns,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed to fetch daily report", 500);
  }
}

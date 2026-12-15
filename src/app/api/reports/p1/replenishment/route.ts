export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { getUserSiteScope, scopedStoreIds } from "@/lib/site-scope";
import { LIVE_UNIT_STATUSES } from "@/lib/units/constants";

/**
 * GET /api/reports/p1/replenishment?days=30&storeId=
 * Covers:
 *  - #13 Store replenishment (0 available floor stock vs available godown stock, assembled vs boxed, incoming transfers)
 *  - #16 Days of cover (available units / avg daily demand; flags zero demand, insufficient history, stockout)
 *  - #17 Overstock and shortage (cover vs brand leadDays, reorderLevel safety stock, incoming PO/Inbound)
 */
export async function GET(req: NextRequest) {
  try {
    const user = await requireFeature("stock", "view");
    const scope = getUserSiteScope(user);
    const stores = scopedStoreIds(scope);

    const sp = new URL(req.url).searchParams;
    const days = Math.min(180, Math.max(7, parseInt(sp.get("days") || "30", 10) || 30));
    const storeId = sp.get("storeId") || (stores.length === 1 ? stores[0] : null);
    const since = new Date(Date.now() - days * 86_400_000);

    const [
      warehouses,
      stockLevels,
      nonSellableUnits,
      godownUnits,
      openTransfers,
      outwardWindow,
      totalOutwardAllTime,
      openInbound,
      openPOs,
      products,
    ] = await Promise.all([
      prisma.warehouse.findMany({
        where: { isActive: true, ...(storeId ? { storeId } : {}) },
        select: { id: true, name: true, kind: true, storeId: true, store: { select: { name: true } } },
      }),
      prisma.stockLevel.findMany({
        where: {
          warehouse: { isActive: true, ...(storeId ? { storeId } : {}) },
          product: { status: "ACTIVE" },
        },
        select: { productId: true, warehouseId: true, quantity: true, reservedQuantity: true },
      }),
      prisma.inventoryUnit.groupBy({
        by: ["productId", "warehouseId"],
        where: {
          OR: [
            { status: "DAMAGED" },
            { status: { in: LIVE_UNIT_STATUSES }, unitCondition: { in: ["DAMAGED", "REPAIR"] } },
          ],
        },
        _count: true,
      }),
      prisma.inventoryUnit.findMany({
        where: {
          warehouse: { isActive: true, kind: "GODOWN", ...(storeId ? { storeId } : {}) },
          status: { in: ["RECEIVED", "PUT_AWAY", "ASSEMBLED"] },
          unitCondition: "SELL",
          reservedForDeliveryId: null,
        },
        select: { productId: true, warehouseId: true, assembledAt: true, nonAssemblable: true },
      }),
      prisma.transferOrderItem.findMany({
        where: {
          transferOrder: { status: { in: ["PENDING", "APPROVED", "IN_TRANSIT"] } },
        },
        select: {
          productId: true,
          quantity: true,
          receivedQty: true,
          transferOrder: { select: { toWarehouseId: true } },
        },
      }),
      prisma.inventoryTransaction.groupBy({
        by: ["productId"],
        where: { type: "OUTWARD", createdAt: { gte: since } },
        _sum: { quantity: true },
      }),
      prisma.inventoryTransaction.count({ where: { type: "OUTWARD" } }),
      prisma.inboundLineItem.findMany({
        where: { productId: { not: null }, isDelivered: false, shipment: { status: "IN_TRANSIT" } },
        select: { productId: true, quantity: true },
      }),
      prisma.purchaseOrderItem.findMany({
        where: { purchaseOrder: { status: { in: ["APPROVED", "SENT_TO_VENDOR", "INVOICED", "PARTIALLY_RECEIVED"] } } },
        select: { productId: true, quantity: true, receivedQty: true },
      }),
      prisma.product.findMany({
        where: { status: "ACTIVE" },
        select: {
          id: true,
          sku: true,
          name: true,
          currentStock: true,
          reservedStock: true,
          reorderLevel: true,
          reorderQty: true,
          maxStock: true,
          brand: { select: { name: true, leadDays: true } },
        },
      }),
    ]);

    const whMap = new Map(warehouses.map((w) => [w.id, w]));
    const nonSellMap = new Map<string, number>();
    for (const r of nonSellableUnits) nonSellMap.set(`${r.productId}:${r.warehouseId}`, r._count);

    const availByPW = new Map<string, number>();
    for (const sl of stockLevels) {
      const k = `${sl.productId}:${sl.warehouseId}`;
      const avail = Math.max(0, sl.quantity - sl.reservedQuantity - (nonSellMap.get(k) ?? 0));
      availByPW.set(k, avail);
    }

    const incomingToWh = new Map<string, number>();
    for (const ti of openTransfers) {
      const rem = Math.max(0, ti.quantity - (ti.receivedQty ?? 0));
      if (rem <= 0) continue;
      const k = `${ti.productId}:${ti.transferOrder.toWarehouseId}`;
      incomingToWh.set(k, (incomingToWh.get(k) ?? 0) + rem);
    }

    // Group godown units by (storeId, productId)
    const godownAvailByStoreProd = new Map<
      string,
      { assembled: number; boxed: number; noAssembly: number; total: number }
    >();
    for (const u of godownUnits) {
      const wh = whMap.get(u.warehouseId);
      if (!wh) continue;
      const k = `${wh.storeId}:${u.productId}`;
      const cur = godownAvailByStoreProd.get(k) ?? { assembled: 0, boxed: 0, noAssembly: 0, total: 0 };
      cur.total++;
      if (u.nonAssemblable) cur.noAssembly++;
      else if (u.assembledAt) cur.assembled++;
      else cur.boxed++;
      godownAvailByStoreProd.set(k, cur);
    }

    const prodMap = new Map(products.map((p) => [p.id, p]));
    const floorWarehouses = warehouses.filter((w) => w.kind === "FLOOR");
    const replenishmentSuggestions: Array<{
      productId: string;
      sku: string;
      productName: string;
      storeName: string;
      floorWarehouseName: string;
      floorAvailable: number;
      incomingToFloor: number;
      godownAssembled: number;
      godownBoxed: number;
      suggestion: "TRANSFER_ASSEMBLED" | "ASSEMBLE_THEN_TRANSFER" | "TRANSFER_THEN_ASSEMBLE";
    }> = [];

    for (const fw of floorWarehouses) {
      for (const p of products) {
        const floorAvail = availByPW.get(`${p.id}:${fw.id}`) ?? 0;
        if (floorAvail > 0) continue;
        const incoming = incomingToWh.get(`${p.id}:${fw.id}`) ?? 0;
        const gd = godownAvailByStoreProd.get(`${fw.storeId}:${p.id}`);
        if (!gd || gd.total <= 0) continue;
        const suggestion =
          gd.assembled > 0
            ? "TRANSFER_ASSEMBLED"
            : gd.boxed > 0
              ? "ASSEMBLE_THEN_TRANSFER"
              : "TRANSFER_THEN_ASSEMBLE";
        replenishmentSuggestions.push({
          productId: p.id,
          sku: p.sku,
          productName: p.name,
          storeName: fw.store.name,
          floorWarehouseName: fw.name,
          floorAvailable: floorAvail,
          incomingToFloor: incoming,
          godownAssembled: gd.assembled,
          godownBoxed: gd.boxed,
          suggestion,
        });
      }
    }

    // #16 Days of cover & #17 Overstock / Shortage
    const outwardMap = new Map<string, number>();
    for (const o of outwardWindow) outwardMap.set(o.productId, o._sum.quantity ?? 0);

    const incomingProd = new Map<string, number>();
    for (const ib of openInbound) {
      if (ib.productId) incomingProd.set(ib.productId, (incomingProd.get(ib.productId) ?? 0) + ib.quantity);
    }
    for (const po of openPOs) {
      if (!po.productId) continue;
      const rem = Math.max(0, po.quantity - po.receivedQty);
      if (rem > 0) incomingProd.set(po.productId, (incomingProd.get(po.productId) ?? 0) + rem);
    }

    const totalNonSellByProd = new Map<string, number>();
    for (const r of nonSellableUnits) {
      totalNonSellByProd.set(r.productId, (totalNonSellByProd.get(r.productId) ?? 0) + r._count);
    }

    const coverRows = products
      .filter((p) => p.currentStock > 0 || (outwardMap.get(p.id) ?? 0) > 0 || p.reorderLevel > 0)
      .map((p) => {
        const available = Math.max(
          0,
          p.currentStock - p.reservedStock - (totalNonSellByProd.get(p.id) ?? 0)
        );
        const soldInWindow = outwardMap.get(p.id) ?? 0;
        const avgDailyDemand = soldInWindow / days;
        const incomingQty = incomingProd.get(p.id) ?? 0;
        const leadDays = p.brand?.leadDays ?? 7;
        const daysOfCover =
          avgDailyDemand > 0 ? Math.round((available / avgDailyDemand) * 10) / 10 : null;
        const projectedCover =
          avgDailyDemand > 0 ? Math.round(((available + incomingQty) / avgDailyDemand) * 10) / 10 : null;

        let demandStatus: "OK" | "ZERO_DEMAND" | "INSUFFICIENT_HISTORY" | "STOCKOUT_NOW" = "OK";
        if (available <= 0) demandStatus = "STOCKOUT_NOW";
        else if (totalOutwardAllTime === 0) demandStatus = "INSUFFICIENT_HISTORY";
        else if (soldInWindow === 0) demandStatus = "ZERO_DEMAND";

        let action: "REORDER" | "STOP_BUY" | "OK" = "OK";
        let reason = "Within target cover";

        if (p.maxStock > 0 && available > p.maxStock) {
          action = "STOP_BUY";
          reason = `Available (${available}) exceeds maxStock (${p.maxStock})`;
        } else if (daysOfCover !== null && daysOfCover > Math.max(90, leadDays * 4)) {
          action = "STOP_BUY";
          reason = `${daysOfCover}d cover exceeds 90d / 4x lead time (${leadDays}d)`;
        } else if (
          (p.reorderLevel > 0 && available + incomingQty <= p.reorderLevel) ||
          (projectedCover !== null && projectedCover <= leadDays)
        ) {
          action = "REORDER";
          reason =
            projectedCover !== null && projectedCover <= leadDays
              ? `Projected cover (${projectedCover}d) <= lead time (${leadDays}d)`
              : `Available + incoming (${available + incomingQty}) <= safety stock (${p.reorderLevel})`;
        } else if (demandStatus === "INSUFFICIENT_HISTORY" || demandStatus === "ZERO_DEMAND") {
          reason = demandStatus === "INSUFFICIENT_HISTORY" ? "No sales history yet" : `0 sales in last ${days}d`;
        }

        return {
          productId: p.id,
          sku: p.sku,
          productName: p.name,
          brandName: p.brand?.name ?? null,
          leadDays,
          available,
          incomingQty,
          reorderLevel: p.reorderLevel,
          maxStock: p.maxStock,
          soldInWindow,
          avgDailyDemand: Math.round(avgDailyDemand * 100) / 100,
          daysOfCover,
          demandStatus,
          action,
          reason,
        };
      })
      .sort((a, b) => {
        const rank = (x: string) => (x === "REORDER" ? 0 : x === "STOP_BUY" ? 1 : 2);
        return rank(a.action) - rank(b.action) || a.available - b.available;
      });

    return successResponse({
      days,
      insufficientSalesHistory: totalOutwardAllTime === 0,
      replenishment: {
        totalSuggestions: replenishmentSuggestions.length,
        suggestions: replenishmentSuggestions.slice(0, 100),
      },
      coverAndShortage: {
        reorderCount: coverRows.filter((r) => r.action === "REORDER").length,
        stopBuyCount: coverRows.filter((r) => r.action === "STOP_BUY").length,
        stockoutCount: coverRows.filter((r) => r.demandStatus === "STOCKOUT_NOW").length,
        rows: coverRows.slice(0, 150),
      },
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed to load replenishment report", 500);
  }
}

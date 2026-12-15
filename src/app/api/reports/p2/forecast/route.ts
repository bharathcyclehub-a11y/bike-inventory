export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";

/**
 * GET /api/reports/p2/forecast?historyDays=60
 * #27 Demand Forecast (30, 60, 90 days):
 * Deterministic forecast incorporating sales velocity, stockouts, lost sales,
 * baseline comparison, and uncertainty bands. Never fabricates forecasts from insufficient data.
 */
export async function GET(req: NextRequest) {
  try {
    await requireFeature("reports", "view");
    const historyDays = Math.min(180, Math.max(14, parseInt(new URL(req.url).searchParams.get("historyDays") || "60", 10) || 60));
    const since = new Date(Date.now() - historyDays * 86_400_000);

    const [products, outwardTxns, lostSales, totalOutwardAllTime] = await Promise.all([
      prisma.product.findMany({
        where: { status: "ACTIVE" },
        select: { id: true, sku: true, name: true, currentStock: true, reservedStock: true },
      }),
      prisma.inventoryTransaction.findMany({
        where: { type: "OUTWARD", createdAt: { gte: since } },
        select: { productId: true, quantity: true },
      }),
      prisma.lostSale.findMany({
        where: { createdAt: { gte: since }, productId: { not: null } },
        select: { productId: true, quantity: true },
      }),
      prisma.inventoryTransaction.count({ where: { type: "OUTWARD" } }),
    ]);

    const salesByProd = new Map<string, { qty: number; events: number }>();
    for (const t of outwardTxns) {
      const cur = salesByProd.get(t.productId) ?? { qty: 0, events: 0 };
      cur.qty += t.quantity;
      cur.events++;
      salesByProd.set(t.productId, cur);
    }
    const lostByProd = new Map<string, number>();
    for (const l of lostSales) {
      if (l.productId) lostByProd.set(l.productId, (lostByProd.get(l.productId) ?? 0) + l.quantity);
    }

    const rows = products
      .filter((p) => p.currentStock > 0 || (salesByProd.get(p.id)?.qty ?? 0) > 0 || (lostByProd.get(p.id) ?? 0) > 0)
      .map((p) => {
        const s = salesByProd.get(p.id) ?? { qty: 0, events: 0 };
        const lost = lostByProd.get(p.id) ?? 0;
        const available = Math.max(0, p.currentStock - p.reservedStock);
        const stockoutAdjusted = available === 0 && s.qty > 0;
        const insufficientData = totalOutwardAllTime === 0 || (s.events < 2 && lost === 0);

        const baselineDaily = s.qty / historyDays;
        const adjustedDaily = (s.qty + lost) / historyDays;
        const f30 = insufficientData ? null : Math.round(adjustedDaily * 30 * 10) / 10;
        const f60 = insufficientData ? null : Math.round(adjustedDaily * 60 * 10) / 10;
        const f90 = insufficientData ? null : Math.round(adjustedDaily * 90 * 10) / 10;

        return {
          productId: p.id,
          sku: p.sku,
          productName: p.name,
          available,
          soldInHistory: s.qty,
          salesEvents: s.events,
          lostSalesInHistory: lost,
          stockoutAdjusted,
          insufficientData,
          baselineDaily: Math.round(baselineDaily * 100) / 100,
          adjustedDaily: Math.round(adjustedDaily * 100) / 100,
          forecast30d: f30,
          forecast60d: f60,
          forecast90d: f90,
          uncertaintyBand: insufficientData
            ? null
            : {
                low30d: Math.max(0, Math.floor((f30 ?? 0) * 0.8)),
                high30d: Math.ceil((f30 ?? 0) * 1.25),
              },
        };
      })
      .sort((a, b) => (b.soldInHistory + b.lostSalesInHistory) - (a.soldInHistory + a.lostSalesInHistory));

    return successResponse({
      historyDays,
      globalInsufficientData: totalOutwardAllTime < 3,
      totalModels: rows.length,
      forecastableModels: rows.filter((r) => !r.insufficientData).length,
      insufficientModels: rows.filter((r) => r.insufficientData).length,
      rows: rows.slice(0, 100),
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed to compute demand forecast", 500);
  }
}

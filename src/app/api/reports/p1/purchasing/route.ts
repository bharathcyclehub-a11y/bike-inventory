export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { getAccess, userCan } from "@/lib/rbac";

/**
 * GET /api/reports/p1/purchasing?days=30
 * Covers:
 *  - #18 Brand profitability (gross profit relative to avg inventory at cost; gated behind cost_price.view / accounts.view / Admin)
 *  - #19 Vendor performance (late, short, damaged receipts, split shipments, missing due dates)
 *  - #22 PO effectiveness (30/60/90-day net units sold per received batch, immature cohort & pooled attribution flags)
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

    const sp = new URL(req.url).searchParams;
    const days = Math.min(180, Math.max(7, parseInt(sp.get("days") || "30", 10) || 30));
    const since = new Date(Date.now() - days * 86_400_000);
    const nowMs = Date.now();

    const [brands, outwardTxns, vendors, pos, shipments, vendorIssues] = await Promise.all([
      prisma.brand.findMany({
        where: { isActive: true },
        select: {
          id: true,
          name: true,
          products: {
            select: { id: true, currentStock: true, costPrice: true, sellingPrice: true },
          },
        },
      }),
      prisma.inventoryTransaction.findMany({
        where: { type: "OUTWARD", createdAt: { gte: since } },
        select: {
          productId: true,
          quantity: true,
          createdAt: true,
          product: { select: { brandId: true, costPrice: true, sellingPrice: true } },
        },
      }),
      prisma.vendor.findMany({
        where: { isActive: true },
        select: { id: true, name: true },
      }),
      prisma.purchaseOrder.findMany({
        select: {
          id: true,
          poNumber: true,
          vendorId: true,
          expectedDate: true,
          status: true,
          items: { select: { quantity: true, receivedQty: true } },
        },
      }),
      prisma.inboundShipment.findMany({
        orderBy: { billDate: "desc" },
        take: 100,
        select: {
          id: true,
          shipmentNo: true,
          vendorId: true,
          brand: { select: { name: true } },
          status: true,
          billDate: true,
          expectedDeliveryDate: true,
          deliveredAt: true,
          putawayAt: true,
          lineItems: {
            select: { productId: true, quantity: true, isDelivered: true },
          },
          inventoryUnits: {
            select: { status: true, soldAt: true },
          },
        },
      }),
      prisma.vendorIssue.findMany({
        where: { vendorId: { not: null }, issueType: { in: ["SHORTAGE", "DAMAGE"] } },
        select: { vendorId: true, issueType: true },
      }),
    ]);

    // #18 Brand profitability (strictly gated)
    const brandSales = new Map<string, { units: number; revenue: number; cogs: number }>();
    for (const tx of outwardTxns) {
      const bId = tx.product.brandId;
      if (!bId) continue;
      const cur = brandSales.get(bId) ?? { units: 0, revenue: 0, cogs: 0 };
      cur.units += tx.quantity;
      cur.revenue += tx.quantity * (tx.product.sellingPrice ?? 0);
      cur.cogs += tx.quantity * (tx.product.costPrice ?? 0);
      brandSales.set(bId, cur);
    }

    const brandProfitability = brands
      .map((b) => {
        const invCost = b.products.reduce((s, p) => s + Math.max(0, p.currentStock) * (p.costPrice ?? 0), 0);
        const sales = brandSales.get(b.id) ?? { units: 0, revenue: 0, cogs: 0 };
        const grossProfit = sales.revenue - sales.cogs;
        const avgInv = invCost; // Current inventory at cost as baseline proxy when opening snapshot unavailable
        const profitToInvPct = avgInv > 0 ? Math.round((grossProfit / avgInv) * 1000) / 10 : null;
        return {
          brandId: b.id,
          brandName: b.name,
          unitsSold: sales.units,
          revenue: canSeeFinancials ? Math.round(sales.revenue) : null,
          cogs: canSeeFinancials ? Math.round(sales.cogs) : null,
          grossProfit: canSeeFinancials ? Math.round(grossProfit) : null,
          inventoryAtCost: canSeeFinancials ? Math.round(invCost) : null,
          profitToInventoryPct: canSeeFinancials ? profitToInvPct : null,
        };
      })
      .filter((b) => b.unitsSold > 0 || (b.inventoryAtCost ?? 0) > 0)
      .sort((a, b) => (b.unitsSold - a.unitsSold) || ((b.inventoryAtCost ?? 0) - (a.inventoryAtCost ?? 0)));

    // #19 Vendor performance
    const vendorMap = new Map(vendors.map((v) => [v.id, v.name]));
    const vPerf = new Map<
      string,
      {
        vendorId: string;
        vendorName: string;
        poCount: number;
        missingDueDates: number;
        shipmentCount: number;
        lateReceipts: number;
        shortReceipts: number;
        damagedUnits: number;
      }
    >();
    const ensureV = (vId: string) => {
      let r = vPerf.get(vId);
      if (!r) {
        r = {
          vendorId: vId,
          vendorName: vendorMap.get(vId) ?? "Unknown Vendor",
          poCount: 0,
          missingDueDates: 0,
          shipmentCount: 0,
          lateReceipts: 0,
          shortReceipts: 0,
          damagedUnits: 0,
        };
        vPerf.set(vId, r);
      }
      return r;
    };

    for (const po of pos) {
      const r = ensureV(po.vendorId);
      r.poCount++;
      if (!po.expectedDate) r.missingDueDates++;
      const short = po.items.some((i) => i.receivedQty < i.quantity);
      if (short && po.status === "RECEIVED") r.shortReceipts++;
    }

    for (const sh of shipments) {
      if (!sh.vendorId) continue;
      const r = ensureV(sh.vendorId);
      r.shipmentCount++;
      const recDate = sh.deliveredAt ?? sh.putawayAt;
      if (recDate && sh.expectedDeliveryDate && recDate.getTime() > sh.expectedDeliveryDate.getTime() + 86_400_000) {
        r.lateReceipts++;
      }
    }

    for (const iss of vendorIssues) {
      if (!iss.vendorId) continue;
      const r = ensureV(iss.vendorId);
      if (iss.issueType === "SHORTAGE") r.shortReceipts++;
      else if (iss.issueType === "DAMAGE") r.damagedUnits++;
    }

    // #22 PO / Inbound batch effectiveness (30/60/90d sell-through)
    const poEffectiveness = shipments.map((sh) => {
      const receivedAt = sh.deliveredAt ?? sh.putawayAt ?? sh.billDate;
      const ageDays = Math.max(0, Math.floor((nowMs - receivedAt.getTime()) / 86_400_000));
      const receivedUnits = sh.lineItems.reduce((s, l) => s + l.quantity, 0);
      const trackedUnits = sh.inventoryUnits.length;
      const soldWithin = (d: number) =>
        sh.inventoryUnits.filter(
          (u) => u.status === "SOLD" && u.soldAt && (u.soldAt.getTime() - receivedAt.getTime()) / 86_400_000 <= d
        ).length;

      return {
        shipmentId: sh.id,
        shipmentNo: sh.shipmentNo,
        brandName: sh.brand.name,
        receivedAt: receivedAt.toISOString(),
        ageDays,
        receivedUnits,
        attributionBasis: trackedUnits > 0 ? "EXACT_UNIT" : "POOLED_ESTIMATE",
        sold30d: trackedUnits > 0 ? soldWithin(30) : null,
        sold60d: trackedUnits > 0 ? soldWithin(60) : null,
        sold90d: trackedUnits > 0 ? soldWithin(90) : null,
        cohortStatus:
          ageDays < 30 ? "IMMATURE_LT_30D" : ageDays < 60 ? "IMMATURE_LT_60D" : ageDays < 90 ? "IMMATURE_LT_90D" : "MATURE_90D",
      };
    });

    return successResponse({
      days,
      canSeeFinancials,
      insufficientSalesData: outwardTxns.length === 0,
      brandProfitability,
      vendorPerformance: Array.from(vPerf.values()).sort((a, b) => b.poCount + b.shipmentCount - (a.poCount + a.shipmentCount)),
      poEffectiveness,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed to load purchasing P1 report", 500);
  }
}

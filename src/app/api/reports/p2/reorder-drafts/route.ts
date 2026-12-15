export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { userCan } from "@/lib/rbac";

const draftSchema = z.object({
  items: z
    .array(
      z.object({
        productId: z.string().min(1),
        quantity: z.number().int().min(1).max(500),
      })
    )
    .min(1)
    .max(50),
});

/**
 * GET /api/reports/p2/reorder-drafts
 * #26 Automatic Reorder Recommendations (deterministic, never auto-submits).
 */
export async function GET() {
  try {
    const user = await requireFeature("reorder", "view");
    const canSeeCost = await userCan(user.id, "cost_price", "view");
    const since30 = new Date(Date.now() - 30 * 86_400_000);

    const [products, outward, openPOs, openInbound, lostSales] = await Promise.all([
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
          costPrice: true,
          gstRate: true,
          reorderVendorId: true,
          reorderVendor: { select: { id: true, name: true } },
          brand: { select: { name: true, leadDays: true } },
        },
      }),
      prisma.inventoryTransaction.groupBy({
        by: ["productId"],
        where: { type: "OUTWARD", createdAt: { gte: since30 } },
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
      prisma.lostSale.groupBy({
        by: ["productId"],
        where: { createdAt: { gte: since30 }, productId: { not: null } },
        _sum: { quantity: true },
      }),
    ]);

    const soldMap = new Map(outward.map((o) => [o.productId, o._sum.quantity ?? 0]));
    const lostMap = new Map(lostSales.filter((l) => l.productId).map((l) => [l.productId!, l._sum.quantity ?? 0]));
    const incomingMap = new Map<string, number>();
    for (const po of openPOs) {
      if (!po.productId) continue;
      const rem = Math.max(0, po.quantity - po.receivedQty);
      if (rem > 0) incomingMap.set(po.productId, (incomingMap.get(po.productId) ?? 0) + rem);
    }
    for (const ib of openInbound) {
      if (ib.productId) incomingMap.set(ib.productId, (incomingMap.get(ib.productId) ?? 0) + ib.quantity);
    }

    const recommendations = products
      .map((p) => {
        const available = Math.max(0, p.currentStock - p.reservedStock);
        const incoming = incomingMap.get(p.id) ?? 0;
        const sold30 = soldMap.get(p.id) ?? 0;
        const lost30 = lostMap.get(p.id) ?? 0;
        const leadDays = p.brand?.leadDays ?? 7;
        const dailyDemand = (sold30 + lost30) / 30;
        const targetStock = Math.max(p.reorderLevel, Math.ceil(dailyDemand * (leadDays + 14)));
        const netPosition = available + incoming;

        if (netPosition > targetStock && !(p.reorderLevel > 0 && netPosition <= p.reorderLevel)) {
          return null;
        }
        const suggestedQty = Math.max(1, p.reorderQty || Math.max(1, targetStock - netPosition));
        return {
          productId: p.id,
          sku: p.sku,
          productName: p.name,
          brandName: p.brand?.name ?? null,
          vendorId: p.reorderVendorId,
          vendorName: p.reorderVendor?.name ?? null,
          available,
          incoming,
          sold30,
          lost30,
          leadDays,
          suggestedQty,
          estimatedCost: canSeeCost ? Math.round(suggestedQty * (p.costPrice ?? 0)) : null,
          reason:
            sold30 + lost30 > 0
              ? `Velocity ${(dailyDemand * 30).toFixed(1)}/mo (${sold30} sold, ${lost30} lost) with ${leadDays}d lead`
              : `Net stock (${netPosition}) <= safety level (${p.reorderLevel})`,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null)
      .sort((a, b) => (b.sold30 + b.lost30) - (a.sold30 + a.lost30) || a.available - b.available);

    return successResponse({
      canSeeCost,
      totalRecommendations: recommendations.length,
      recommendations: recommendations.slice(0, 100),
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed to load reorder recommendations", 500);
  }
}

/**
 * POST /api/reports/p2/reorder-drafts
 * Generates DRAFT PurchaseOrder(s) grouped by vendor. Never auto-submits.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await requireFeature("purchase_orders", "create");
    const parsed = draftSchema.safeParse(await req.json());
    if (!parsed.success) {
      return errorResponse(parsed.error.issues[0]?.message || "Invalid draft payload", 400);
    }

    const prodIds = parsed.data.items.map((i) => i.productId);
    const qtyByProd = new Map(parsed.data.items.map((i) => [i.productId, i.quantity]));

    const products = await prisma.product.findMany({
      where: { id: { in: prodIds }, status: "ACTIVE" },
      select: {
        id: true,
        name: true,
        costPrice: true,
        gstRate: true,
        reorderVendorId: true,
      },
    });

    const fallbackVendor = await prisma.vendor.findFirst({
      where: { isActive: true },
      orderBy: { name: "asc" },
      select: { id: true, name: true },
    });
    if (!fallbackVendor) {
      return errorResponse("No active vendor exists to attach a PO draft.", 400);
    }

    const byVendor = new Map<string, typeof products>();
    for (const p of products) {
      const vId = p.reorderVendorId ?? fallbackVendor.id;
      const list = byVendor.get(vId) ?? [];
      list.push(p);
      byVendor.set(vId, list);
    }

    const createdPOs = await prisma.$transaction(async (tx) => {
      const out: Array<{ id: string; poNumber: string; status: string; itemCount: number }> = [];
      let seq = 1;
      for (const [vendorId, items] of byVendor.entries()) {
        const poNumber = `PO-DRAFT-${Date.now().toString(36).toUpperCase()}-${seq++}`;
        let subtotal = 0;
        let gstTotal = 0;
        const lineData = items.map((p) => {
          const quantity = qtyByProd.get(p.id) ?? 1;
          const unitPrice = p.costPrice ?? 0;
          const amount = Math.round(quantity * unitPrice * 100) / 100;
          const gstAmt = Math.round(amount * ((p.gstRate ?? 0) / 100) * 100) / 100;
          subtotal += amount;
          gstTotal += gstAmt;
          return {
            productId: p.id,
            name: p.name,
            quantity,
            unitPrice,
            gstRate: p.gstRate ?? 0,
            amount,
          };
        });

        const po = await tx.purchaseOrder.create({
          data: {
            poNumber,
            vendorId,
            status: "DRAFT",
            subtotal: Math.round(subtotal * 100) / 100,
            gstTotal: Math.round(gstTotal * 100) / 100,
            grandTotal: Math.round((subtotal + gstTotal) * 100) / 100,
            createdById: user.id,
            notes: "Generated as DRAFT from P2 Reorder Recommendations (requires review before submission).",
            items: { create: lineData },
          },
          select: { id: true, poNumber: true, status: true },
        });
        out.push({ ...po, itemCount: lineData.length });
      }
      return out;
    });

    return successResponse({ drafts: createdPOs }, 201);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed to generate PO draft", 500);
  }
}

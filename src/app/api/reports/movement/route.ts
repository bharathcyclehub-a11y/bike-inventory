export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { userCan } from "@/lib/rbac";
import { categorySubtreeIds } from "@/lib/categories/tree";
import { getUserSiteScope, scopedStoreIds } from "@/lib/site-scope";
import { LIVE_UNIT_STATUSES } from "@/lib/units/constants";

type MovementClassification =
  | "FAST"
  | "SLOW"
  | "DEAD"
  | "UNKNOWN_HISTORY"
  | "ZERO_STOCK"
  | "NEGATIVE_STOCK";
type ConditionFilter = "ALL" | "SELL" | "REPAIR" | "DAMAGED";

export async function GET(req: NextRequest) {
  try {
    const user = await requireFeature("reports", "view");
    const canSeeCost = await userCan(user.id, "cost_price", "view");
    const scope = getUserSiteScope(user);

    const { searchParams } = new URL(req.url);
    const now = new Date();
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const dateFrom = searchParams.get("dateFrom") ? new Date(searchParams.get("dateFrom")!) : thirtyDaysAgo;
    const dateTo = searchParams.get("dateTo") ? new Date(searchParams.get("dateTo")!) : now;
    if (!Number.isFinite(dateFrom.getTime()) || !Number.isFinite(dateTo.getTime())) {
      return errorResponse("Invalid date range", 400);
    }

    const storeId = searchParams.get("storeId") || null;
    const warehouseId = searchParams.get("warehouseId") || null;
    const brandId = searchParams.get("brandId") || null;
    const categoryId = searchParams.get("categoryId") || null;
    const conditionRaw = (searchParams.get("condition") || "ALL").toUpperCase();
    const condition: ConditionFilter =
      conditionRaw === "SELL" || conditionRaw === "REPAIR" || conditionRaw === "DAMAGED"
        ? conditionRaw
        : "ALL";

    const [categoryIds, warehouses] = await Promise.all([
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
        select: { id: true },
      }),
    ]);

    const warehouseIds = warehouses.map((w) => w.id);
    const hasLocationScope =
      Boolean(storeId || warehouseId) || scope.warehouseIds.length > 0 || scope.storeIds.length > 0;

    const productWhere = {
      status: "ACTIVE" as const,
      ...(brandId ? { brandId } : {}),
      ...(categoryIds && categoryIds.length > 0 ? { categoryId: { in: categoryIds } } : {}),
    };

    const allActiveProducts = await prisma.product.findMany({
      where: productWhere,
      select: {
        id: true,
        name: true,
        sku: true,
        currentStock: true,
        costPrice: true,
        category: { select: { name: true } },
        brand: { select: { name: true } },
      },
    });

    const productIds = allActiveProducts.map((p) => p.id);

    const [windowTxns, historyAgg, unitOrStock] = await Promise.all([
      prisma.inventoryTransaction.findMany({
        where: {
          createdAt: { gte: dateFrom, lte: dateTo },
          productId: { in: productIds },
        },
        select: { productId: true, type: true, quantity: true, notes: true },
      }),
      prisma.$queryRaw<
        Array<{
          productId: string;
          hasHistory: boolean;
          lastSaleAt: Date | null;
          lastReceiptAt: Date | null;
        }>
      >`
        SELECT t."productId" AS "productId",
               BOOL_OR(t.type = 'OUTWARD' OR (t.type = 'INWARD' AND COALESCE(t.notes, '') NOT LIKE '%[SALES_RETURN]%')) AS "hasHistory",
               MAX(t."createdAt") FILTER (WHERE t.type = 'OUTWARD') AS "lastSaleAt",
               MAX(t."createdAt") FILTER (WHERE t.type = 'INWARD' AND COALESCE(t.notes, '') NOT LIKE '%[SALES_RETURN]%') AS "lastReceiptAt"
        FROM "InventoryTransaction" t
        WHERE t."productId" = ANY(${productIds})
        GROUP BY t."productId"
      `,
      (async () => {
        const qtyMap = new Map<string, number>();
        if (warehouseIds.length === 0 || productIds.length === 0) return qtyMap;

        if (condition === "REPAIR" || condition === "DAMAGED") {
          const unitRows = await prisma.inventoryUnit.groupBy({
            by: ["productId"],
            where: {
              productId: { in: productIds },
              warehouseId: { in: warehouseIds },
              status: { in: LIVE_UNIT_STATUSES },
              ...(condition === "DAMAGED"
                ? { OR: [{ unitCondition: "DAMAGED" }, { status: "DAMAGED" }] }
                : { unitCondition: "REPAIR", status: { not: "DAMAGED" } }),
            },
            _count: { _all: true },
          });
          for (const u of unitRows) qtyMap.set(u.productId, u._count._all);
        } else {
          const levelRows = await prisma.stockLevel.groupBy({
            by: ["productId"],
            where: { productId: { in: productIds }, warehouseId: { in: warehouseIds } },
            _sum: { quantity: true },
          });
          const blocked = new Map<string, number>();
          if (condition === "SELL") {
            const blockedRows = await prisma.inventoryUnit.groupBy({
              by: ["productId"],
              where: {
                productId: { in: productIds },
                warehouseId: { in: warehouseIds },
                status: { in: LIVE_UNIT_STATUSES },
                OR: [{ unitCondition: { in: ["REPAIR", "DAMAGED"] } }, { status: "DAMAGED" }],
              },
              _count: { _all: true },
            });
            for (const b of blockedRows) blocked.set(b.productId, b._count._all);
          }
          for (const l of levelRows) {
            const q = l._sum.quantity ?? 0;
            qtyMap.set(
              l.productId,
              condition === "SELL" ? Math.max(0, q - (blocked.get(l.productId) ?? 0)) : q
            );
          }
        }
        return qtyMap;
      })(),
    ]);

    const productMap = new Map<string, { inward: number; outward: number }>();
    let totalInward = 0;
    let totalOutward = 0;

    for (const t of windowTxns) {
      const entry = productMap.get(t.productId) || { inward: 0, outward: 0 };
      if (t.type === "INWARD") {
        if (!(t.notes || "").includes("[SALES_RETURN]")) {
          entry.inward += Math.abs(t.quantity);
          totalInward += Math.abs(t.quantity);
        }
      } else if (t.type === "OUTWARD") {
        entry.outward += Math.abs(t.quantity);
        totalOutward += Math.abs(t.quantity);
      }
      productMap.set(t.productId, entry);
    }

    const historyMap = new Map(historyAgg.map((h) => [h.productId, h]));

    const daysDiff = Math.max(1, Math.ceil((dateTo.getTime() - dateFrom.getTime()) / (1000 * 60 * 60 * 24)));
    const monthFactor = daysDiff / 30;

    const productDetails = allActiveProducts
      .map((p) => {
        const stock = hasLocationScope || condition !== "ALL" ? (unitOrStock.get(p.id) ?? 0) : p.currentStock;
        const movement = productMap.get(p.id) || { inward: 0, outward: 0 };
        const hist = historyMap.get(p.id);
        const hasHistory = Boolean(hist?.hasHistory);
        const monthlyOutward = monthFactor > 0 ? movement.outward / monthFactor : 0;

        let classification: MovementClassification;
        if (stock < 0) {
          classification = "NEGATIVE_STOCK";
        } else if (stock === 0 && movement.outward === 0) {
          classification = "ZERO_STOCK";
        } else if (monthlyOutward > 10) {
          classification = "FAST";
        } else if (movement.outward > 0 || monthlyOutward >= 1) {
          classification = "SLOW";
        } else if (!hasHistory) {
          classification = "UNKNOWN_HISTORY";
        } else {
          classification = "DEAD";
        }

        return {
          id: p.id,
          name: p.name,
          sku: p.sku,
          currentStock: stock,
          stockValue: canSeeCost ? Math.round(stock * p.costPrice * 100) / 100 : null,
          brand: p.brand?.name ?? "—",
          category: p.category?.name ?? "—",
          inward: movement.inward,
          outward: movement.outward,
          monthlyOutward: Math.round(monthlyOutward * 10) / 10,
          classification,
          lastSaleAt: hist?.lastSaleAt ? hist.lastSaleAt.toISOString() : null,
          lastReceiptAt: hist?.lastReceiptAt ? hist.lastReceiptAt.toISOString() : null,
        };
      })
      .filter((row) => !(hasLocationScope && row.currentStock === 0 && row.inward === 0 && row.outward === 0));

    const summary = {
      fast: productDetails.filter((p) => p.classification === "FAST").length,
      slow: productDetails.filter((p) => p.classification === "SLOW").length,
      dead: productDetails.filter((p) => p.classification === "DEAD").length,
      unknownHistory: productDetails.filter((p) => p.classification === "UNKNOWN_HISTORY").length,
      zeroStock: productDetails.filter((p) => p.classification === "ZERO_STOCK").length,
      negativeStock: productDetails.filter((p) => p.classification === "NEGATIVE_STOCK").length,
      totalInward,
      totalOutward,
    };

    return successResponse({
      canSeeCost,
      dateFrom: dateFrom.toISOString(),
      dateTo: dateTo.toISOString(),
      days: daysDiff,
      summary,
      products: productDetails.sort((a, b) => b.outward - a.outward || b.currentStock - a.currentStock),
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed to fetch movement report", 500);
  }
}

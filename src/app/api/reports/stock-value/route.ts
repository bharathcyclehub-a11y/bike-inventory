export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { userCan } from "@/lib/rbac";
import { categorySubtreeIds } from "@/lib/categories/tree";
import { getUserSiteScope, scopedStoreIds } from "@/lib/site-scope";
import { LIVE_UNIT_STATUSES } from "@/lib/units/constants";

type ConditionFilter = "ALL" | "SELL" | "REPAIR" | "DAMAGED";

export async function GET(req: NextRequest) {
  try {
    const user = await requireFeature("reports", "view");
    const canSeeCost = await userCan(user.id, "cost_price", "view");
    const scope = getUserSiteScope(user);

    const { searchParams } = new URL(req.url);
    const groupBy = searchParams.get("groupBy") || "category";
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
        select: { id: true, storeId: true, name: true },
      }),
    ]);

    const warehouseIds = warehouses.map((w) => w.id);
    const storeIds = [...new Set(warehouses.map((w) => w.storeId))];
    const hasLocationScope =
      Boolean(storeId || warehouseId) || scope.warehouseIds.length > 0 || scope.storeIds.length > 0;

    const productWhere = {
      status: "ACTIVE" as const,
      ...(brandId ? { brandId } : {}),
      ...(categoryIds && categoryIds.length > 0 ? { categoryId: { in: categoryIds } } : {}),
    };

    const products = await prisma.product.findMany({
      where: productWhere,
      select: {
        id: true,
        sku: true,
        name: true,
        categoryId: true,
        brandId: true,
        currentStock: true,
        costPrice: true,
        sellingPrice: true,
        mrp: true,
        category: { select: { name: true } },
        brand: { select: { name: true } },
      },
    });

    const productIds = products.map((p) => p.id);
    const qtyByProduct = new Map<string, number>();

    if (warehouseIds.length > 0 && productIds.length > 0) {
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
        for (const r of unitRows) qtyByProduct.set(r.productId, r._count._all);
      } else {
        const levelAgg = await prisma.stockLevel.groupBy({
          by: ["productId"],
          where: {
            productId: { in: productIds },
            warehouseId: { in: warehouseIds },
          },
          _sum: { quantity: true },
        });
        const nonSellableMap = new Map<string, number>();
        if (condition === "SELL") {
          const blocked = await prisma.inventoryUnit.groupBy({
            by: ["productId"],
            where: {
              productId: { in: productIds },
              warehouseId: { in: warehouseIds },
              status: { in: LIVE_UNIT_STATUSES },
              OR: [{ unitCondition: { in: ["REPAIR", "DAMAGED"] } }, { status: "DAMAGED" }],
            },
            _count: { _all: true },
          });
          for (const b of blocked) nonSellableMap.set(b.productId, b._count._all);
        }
        for (const l of levelAgg) {
          const rawQty = l._sum.quantity ?? 0;
          const q = condition === "SELL" ? Math.max(0, rawQty - (nonSellableMap.get(l.productId) ?? 0)) : rawQty;
          qtyByProduct.set(l.productId, q);
        }
      }
    }

    const activeSkuSet = new Set(products.map((p) => p.sku));
    const inTransitMap = new Map<string, { qty: number; value: number }>();
    const outwardMap = new Map<string, number>();

    if (condition === "ALL" || condition === "SELL") {
      const [inTransitItems, pendingDeliveries] = await Promise.all([
        prisma.inboundLineItem.findMany({
          where: {
            productId: { in: productIds },
            isDelivered: false,
            ...(hasLocationScope ? { bin: { warehouseId: { in: warehouseIds } } } : {}),
            shipment: { status: "IN_TRANSIT" },
          },
          select: { productId: true, quantity: true, rate: true },
        }),
        prisma.delivery.findMany({
          where: {
            status: {
              in: ["PENDING", "VERIFIED", "SCHEDULED", "PACKED", "SHIPPED", "IN_TRANSIT", "OUT_FOR_DELIVERY"],
            },
            ...(hasLocationScope
              ? warehouseId || scope.warehouseIds.length > 0
                ? { warehouseId: { in: warehouseIds } }
                : { OR: [{ warehouseId: { in: warehouseIds } }, { storeId: { in: storeIds } }] }
              : {}),
          },
          select: { lineItems: true },
        }),
      ]);

      for (const item of inTransitItems) {
        if (!item.productId) continue;
        const existing = inTransitMap.get(item.productId) || { qty: 0, value: 0 };
        existing.qty += item.quantity;
        existing.value += item.quantity * item.rate;
        inTransitMap.set(item.productId, existing);
      }

      for (const d of pendingDeliveries) {
        const items = (d.lineItems as Array<{ sku?: string; quantity: number }>) || [];
        for (const item of items) {
          if (!item.sku || !activeSkuSet.has(item.sku)) continue;
          outwardMap.set(item.sku, (outwardMap.get(item.sku) || 0) + item.quantity);
        }
      }
    }

    let totalItems = 0;
    let totalCostValue = 0;
    let totalSellingValue = 0;
    let totalMrpValue = 0;
    let totalInTransitQty = 0;
    let totalInTransitValue = 0;
    let totalOutwardQty = 0;
    let totalOutwardValue = 0;
    let stockedProductCount = 0;

    const groups = new Map<
      string,
      {
        name: string;
        count: number;
        qty: number;
        costValue: number;
        sellingValue: number;
        mrpValue: number;
        inTransitQty: number;
        inTransitValue: number;
        outwardQty: number;
        outwardValue: number;
      }
    >();

    for (const p of products) {
      const qty = qtyByProduct.get(p.id) ?? 0;
      const inTransit = inTransitMap.get(p.id) || { qty: 0, value: 0 };
      const outwardQty = p.sku ? outwardMap.get(p.sku) || 0 : 0;

      if ((hasLocationScope || condition !== "ALL") && qty === 0 && inTransit.qty === 0 && outwardQty === 0) {
        continue;
      }
      stockedProductCount += 1;

      const outwardValue = outwardQty * p.costPrice;
      totalItems += qty;
      totalCostValue += qty * p.costPrice;
      totalSellingValue += qty * p.sellingPrice;
      totalMrpValue += qty * p.mrp;
      totalInTransitQty += inTransit.qty;
      totalInTransitValue += inTransit.value;
      totalOutwardQty += outwardQty;
      totalOutwardValue += outwardValue;

      const key = groupBy === "brand" ? p.brandId : p.categoryId;
      const name = groupBy === "brand" ? p.brand?.name || "Unknown" : p.category?.name || "Unknown";

      const existing = groups.get(key) || {
        name,
        count: 0,
        qty: 0,
        costValue: 0,
        sellingValue: 0,
        mrpValue: 0,
        inTransitQty: 0,
        inTransitValue: 0,
        outwardQty: 0,
        outwardValue: 0,
      };
      existing.count += 1;
      existing.qty += qty;
      existing.costValue += qty * p.costPrice;
      existing.sellingValue += qty * p.sellingPrice;
      existing.mrpValue += qty * p.mrp;
      existing.inTransitQty += inTransit.qty;
      existing.inTransitValue += inTransit.value;
      existing.outwardQty += outwardQty;
      existing.outwardValue += outwardValue;
      groups.set(key, existing);
    }

    const breakdown = Array.from(groups.values())
      .sort((a, b) => (canSeeCost ? b.costValue - a.costValue : b.sellingValue - a.sellingValue))
      .map((g) => ({
        name: g.name,
        count: g.count,
        qty: g.qty,
        costValue: canSeeCost ? g.costValue : null,
        sellingValue: g.sellingValue,
        mrpValue: g.mrpValue,
        inTransitQty: g.inTransitQty,
        inTransitValue: canSeeCost ? g.inTransitValue : null,
        outwardQty: g.outwardQty,
        outwardValue: canSeeCost ? g.outwardValue : null,
      }));

    const effectiveCostValue = totalCostValue + totalInTransitValue - totalOutwardValue;

    return successResponse({
      canSeeCost,
      filters: { storeId, warehouseId, brandId, categoryId, condition },
      totalItems,
      totalProducts: stockedProductCount,
      totalCostValue: canSeeCost ? totalCostValue : null,
      totalSellingValue,
      totalMrpValue,
      totalInTransitQty,
      totalInTransitValue: canSeeCost ? totalInTransitValue : null,
      totalOutwardQty,
      totalOutwardValue: canSeeCost ? totalOutwardValue : null,
      effectiveCostValue: canSeeCost ? effectiveCostValue : null,
      effectiveQty: totalItems + totalInTransitQty - totalOutwardQty,
      breakdown,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed to fetch stock value", 500);
  }
}

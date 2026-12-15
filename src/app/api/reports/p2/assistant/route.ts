export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { userCan } from "@/lib/rbac";
import { getUserSiteScope, scopedStoreIds } from "@/lib/site-scope";
import { LIVE_UNIT_STATUSES } from "@/lib/units/constants";
import { classifyInvoiceLine } from "@/lib/deliveries/item-class";

const querySchema = z.object({
  question: z.string().trim().min(2).max(400),
});

/**
 * POST /api/reports/p2/assistant
 * #25 Inventory Assistant:
 * Deterministic, zero-token-cost NL query resolver over live, permission-scoped inventory data.
 * Clarifies selling vs cost price and units vs models, and always returns scope, basis, and cutoff.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await requireFeature("stock", "view");
    const canSeeCost = await userCan(user.id, "cost_price", "view");
    const scope = getUserSiteScope(user);
    const stores = scopedStoreIds(scope);

    const parsed = querySchema.safeParse(await req.json());
    if (!parsed.success) {
      return errorResponse(parsed.error.issues[0]?.message || "Ask a valid question", 400);
    }

    const q = parsed.data.question;
    const lower = q.toLowerCase();
    const cutoff = new Date().toISOString();
    const scopeLabel =
      scope.warehouseIds.length > 0
        ? `Assigned warehouses (${scope.warehouseIds.length})`
        : stores.length > 0
          ? `Assigned stores (${stores.length})`
          : "All active sites";

    const whWhere =
      scope.warehouseIds.length > 0
        ? { warehouseId: { in: scope.warehouseIds } }
        : stores.length > 0
          ? { warehouse: { storeId: { in: stores }, isActive: true } }
          : { warehouse: { isActive: true } };

    // 1. Price threshold queries: e.g. "How many bicycles above ₹10,000?"
    const priceMatch = lower.match(/(?:above|over|>|>=|under|below|<|<=)\s*₹?\s*([\d,]+)/);
    if (priceMatch || lower.includes("price") || lower.includes("cost") || lower.includes("above")) {
      const threshold = priceMatch ? parseInt(priceMatch[1].replace(/,/g, ""), 10) : 10000;
      const isUnder = /\b(under|below|<)\b/.test(lower);
      const onlyBicycles = /\b(bicycle|bicycles|cycle|cycles|bike|bikes)\b/.test(lower);

      const levels = await prisma.stockLevel.findMany({
        where: { ...whWhere, quantity: { gt: 0 }, product: { status: "ACTIVE" } },
        select: {
          quantity: true,
          product: {
            select: {
              id: true,
              sku: true,
              name: true,
              sellingPrice: true,
              costPrice: true,
              category: { select: { name: true } },
            },
          },
        },
      });

      const byProd = new Map<
        string,
        { sku: string; name: string; qty: number; sellingPrice: number; costPrice: number; isBicycle: boolean }
      >();
      for (const l of levels) {
        const isBicycle =
          classifyInvoiceLine({
            sku: l.product.sku,
            name: l.product.name,
            categoryName: l.product.category?.name ?? null,
          }).itemClass === "BICYCLE";
        if (onlyBicycles && !isBicycle) continue;
        const cur = byProd.get(l.product.id) ?? {
          sku: l.product.sku,
          name: l.product.name,
          qty: 0,
          sellingPrice: l.product.sellingPrice ?? 0,
          costPrice: l.product.costPrice ?? 0,
          isBicycle,
        };
        cur.qty += l.quantity;
        byProd.set(l.product.id, cur);
      }

      const list = Array.from(byProd.values());
      const cmp = (v: number) => (isUnder ? v < threshold : v > threshold);
      const sellingMatches = list.filter((p) => cmp(p.sellingPrice));
      const costMatches = canSeeCost ? list.filter((p) => cmp(p.costPrice)) : null;

      return successResponse({
        intent: "PRICE_THRESHOLD",
        scope: scopeLabel,
        cutoff,
        priceBasisClarification: canSeeCost
          ? "Both Selling Price and Cost Price are reported separately below."
          : "Selling Price basis only (Cost Price restricted).",
        threshold,
        direction: isUnder ? "below" : "above",
        itemFilter: onlyBicycles ? "Bicycles only" : "All active stocked SKUs",
        sellingBasis: {
          modelsCount: sellingMatches.length,
          unitsCount: sellingMatches.reduce((s, p) => s + p.qty, 0),
        },
        costBasis: costMatches
          ? {
              modelsCount: costMatches.length,
              unitsCount: costMatches.reduce((s, p) => s + p.qty, 0),
            }
          : null,
        answer: `Using Selling Price (${scopeLabel}): ${sellingMatches.reduce((s, p) => s + p.qty, 0)} units across ${sellingMatches.length} models are ${isUnder ? "below" : "above"} ₹${threshold.toLocaleString("en-IN")}.${costMatches ? ` Using Cost Price: ${costMatches.reduce((s, p) => s + p.qty, 0)} units across ${costMatches.length} models.` : ""}`,
      });
    }

    // 2. Repair / Damaged query
    if (/\b(repair|damaged|damage)\b/.test(lower)) {
      const units = await prisma.inventoryUnit.findMany({
        where: {
          ...whWhere,
          status: { in: LIVE_UNIT_STATUSES },
          OR: [{ unitCondition: { in: ["REPAIR", "DAMAGED"] } }, { status: "DAMAGED" }],
        },
        select: { unitCondition: true, status: true },
      });
      const repairCount = units.filter((u) => u.status !== "DAMAGED" && u.unitCondition === "REPAIR").length;
      const damagedCount = units.filter((u) => u.status === "DAMAGED" || u.unitCondition === "DAMAGED").length;
      return successResponse({
        intent: "REPAIR_DAMAGED",
        scope: scopeLabel,
        cutoff,
        repairCount,
        damagedCount,
        answer: `${scopeLabel}: ${repairCount} unit(s) in Repair and ${damagedCount} unit(s) Marked Damaged (excluded from sellable stock).`,
      });
    }

    // 3. Lost sales query
    if (/\b(lost\s*sale|walked\s*out|unmet\s*demand)\b/.test(lower)) {
      const lost = await prisma.lostSale.findMany({
        where:
          scope.warehouseIds.length > 0
            ? { warehouseId: { in: scope.warehouseIds } }
            : stores.length > 0
              ? { storeId: { in: stores } }
              : {},
        select: { quantity: true, outcome: true },
      });
      const totalUnits = lost.reduce((s, r) => s + r.quantity, 0);
      const walkedOut = lost.filter((r) => r.outcome === "WALKED_OUT").reduce((s, r) => s + r.quantity, 0);
      return successResponse({
        intent: "LOST_SALES",
        scope: scopeLabel,
        cutoff,
        entries: lost.length,
        totalUnits,
        walkedOut,
        answer: `${scopeLabel}: ${lost.length} lost-sale log(s) totaling ${totalUnits} units (${walkedOut} walked out).`,
      });
    }

    // 4. Default live inventory summary
    const levels = await prisma.stockLevel.findMany({
      where: { ...whWhere, quantity: { gt: 0 }, product: { status: "ACTIVE" } },
      select: {
        quantity: true,
        reservedQuantity: true,
        product: { select: { id: true, costPrice: true, sellingPrice: true } },
      },
    });
    const uniqueModels = new Set(levels.map((l) => l.product.id)).size;
    const totalUnits = levels.reduce((s, l) => s + l.quantity, 0);
    const reservedUnits = levels.reduce((s, l) => s + l.reservedQuantity, 0);
    const totalSelling = Math.round(levels.reduce((s, l) => s + l.quantity * (l.product.sellingPrice ?? 0), 0));
    const totalCost = canSeeCost
      ? Math.round(levels.reduce((s, l) => s + l.quantity * (l.product.costPrice ?? 0), 0))
      : null;

    return successResponse({
      intent: "SUMMARY",
      scope: scopeLabel,
      cutoff,
      modelsCount: uniqueModels,
      totalUnits,
      reservedUnits,
      availableUnits: Math.max(0, totalUnits - reservedUnits),
      totalSelling,
      totalCost,
      answer: `${scopeLabel}: ${totalUnits} units (${reservedUnits} reserved) across ${uniqueModels} active models. Selling value: ₹${totalSelling.toLocaleString("en-IN")}${totalCost !== null ? ` · Cost value: ₹${totalCost.toLocaleString("en-IN")}` : ""}.`,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Assistant query failed", 500);
  }
}

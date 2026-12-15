export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { userCan } from "@/lib/rbac";
import { categorySubtreeIds } from "@/lib/categories/tree";
import { LIVE_UNIT_STATUSES } from "@/lib/units/constants";
import { classifyInvoiceLine } from "@/lib/deliveries/item-class";

type AgeBandKey = "0-30" | "31-60" | "61-90" | "91-180" | "180+" | "UNKNOWN";

interface BandMeta {
  key: AgeBandKey;
  label: string;
}

const BANDS: BandMeta[] = [
  { key: "0-30", label: "0-30 days" },
  { key: "31-60", label: "31-60 days" },
  { key: "61-90", label: "61-90 days" },
  { key: "91-180", label: "91-180 days" },
  { key: "180+", label: "Over 180 days" },
  { key: "UNKNOWN", label: "Age Unknown" },
];

function classifyAgeBand(receivedAt: Date | null, nowMs: number): AgeBandKey {
  if (!receivedAt) return "UNKNOWN";
  const ageDays = Math.max(0, Math.floor((nowMs - receivedAt.getTime()) / 86_400_000));
  if (ageDays <= 30) return "0-30";
  if (ageDays <= 60) return "31-60";
  if (ageDays <= 90) return "61-90";
  if (ageDays <= 180) return "91-180";
  return "180+";
}

/**
 * D3 + #06 Inventory Ageing Report.
 * - Uses verified InventoryUnit.receivedAt; never fabricates dates.
 * - Never classifies missing serialized units as quantity-only stock.
 * - Never silently offsets warehouse-level discrepancies across locations;
 *   individual warehouse totals sum identically to consolidated totals.
 * - Cost values are strictly gated behind cost_price.view.
 */
export async function GET(req: NextRequest) {
  try {
    const user = await requireFeature("stock", "view");
    const canSeeCost = await userCan(user.id, "cost_price", "view");

    const sp = new URL(req.url).searchParams;
    const storeId = sp.get("storeId") || null;
    const warehouseId = sp.get("warehouseId") || null;
    const brandId = sp.get("brandId") || null;
    const categoryId = sp.get("categoryId") || null;

    const categoryIds = categoryId ? await categorySubtreeIds(prisma, categoryId) : null;

    const productWhere = {
      ...(brandId && { brandId }),
      ...(categoryIds && { categoryId: { in: categoryIds } }),
    };

    const warehouseWhere = {
      isActive: true,
      ...(storeId && { storeId }),
    };

    const [liveUnits, stockLevels, serializedProducts] = await Promise.all([
      prisma.inventoryUnit.findMany({
        where: {
          status: { in: LIVE_UNIT_STATUSES },
          ...(warehouseId ? { warehouseId } : { warehouse: warehouseWhere }),
          ...(Object.keys(productWhere).length > 0 ? { product: productWhere } : {}),
        },
        select: {
          productId: true,
          warehouseId: true,
          receivedAt: true,
          warehouse: { select: { name: true, store: { select: { name: true } } } },
          product: {
            select: {
              id: true,
              name: true,
              sku: true,
              status: true,
              costPrice: true,
              assemblyLevel: true,
              category: { select: { name: true } },
            },
          },
        },
      }),
      prisma.stockLevel.findMany({
        where: {
          quantity: { gt: 0 },
          ...(warehouseId ? { warehouseId } : { warehouse: warehouseWhere }),
          ...(Object.keys(productWhere).length > 0 ? { product: productWhere } : {}),
        },
        select: {
          productId: true,
          warehouseId: true,
          quantity: true,
          warehouse: { select: { name: true, store: { select: { name: true } } } },
          product: {
            select: {
              id: true,
              name: true,
              sku: true,
              status: true,
              costPrice: true,
              assemblyLevel: true,
              category: { select: { name: true } },
            },
          },
        },
      }),
      // Products that have ANY InventoryUnit history (even LOST/RESET/SOLD) are serialized
      // and must never have StockLevel vs live-unit discrepancies mislabeled as quantity-only.
      prisma.inventoryUnit.groupBy({
        by: ["productId"],
        _count: true,
      }),
    ]);

    const serializedProductIds = new Set(serializedProducts.map((r) => r.productId));
    const isAuthoritativelySerialized = (p: {
      id: string;
      sku: string;
      name: string;
      assemblyLevel: string | null;
      category: { name: string } | null;
    }) => {
      if (p.assemblyLevel !== null || serializedProductIds.has(p.id)) return true;
      return (
        classifyInvoiceLine({
          sku: p.sku,
          name: p.name,
          categoryName: p.category?.name ?? null,
        }).itemClass === "BICYCLE"
      );
    };

    const nowMs = Date.now();
    const bandAcc = new Map<
      AgeBandKey,
      { trackedUnits: number; quantityOnlyUnits: number; costValue: number }
    >(
      BANDS.map((b) => [b.key, { trackedUnits: 0, quantityOnlyUnits: 0, costValue: 0 }])
    );

    const trackedByPW = new Map<
      string,
      {
        productId: string;
        warehouseId: string;
        warehouseName: string;
        storeName: string;
        count: number;
        product: (typeof liveUnits)[number]["product"];
      }
    >();

    const prodAgg = new Map<
      string,
      {
        productId: string;
        sku: string;
        name: string;
        productStatus: string;
        costPrice: number;
        totalUnits: number;
        unknownUnits: number;
        quantityOnlyUnits: number;
        oldestDays: number | null;
        bands: Record<AgeBandKey, number>;
      }
    >();

    const emptyBands = (): Record<AgeBandKey, number> => ({
      "0-30": 0,
      "31-60": 0,
      "61-90": 0,
      "91-180": 0,
      "180+": 0,
      UNKNOWN: 0,
    });

    for (const u of liveUnits) {
      const pwKey = `${u.productId}:${u.warehouseId}`;
      const existingPW = trackedByPW.get(pwKey);
      if (existingPW) {
        existingPW.count += 1;
      } else {
        trackedByPW.set(pwKey, {
          productId: u.productId,
          warehouseId: u.warehouseId,
          warehouseName: u.warehouse.name,
          storeName: u.warehouse.store.name,
          count: 1,
          product: u.product,
        });
      }

      const band = classifyAgeBand(u.receivedAt, nowMs);
      const cost = u.product.costPrice ?? 0;
      const b = bandAcc.get(band)!;
      b.trackedUnits += 1;
      b.costValue += cost;

      let pRow = prodAgg.get(u.productId);
      if (!pRow) {
        pRow = {
          productId: u.productId,
          sku: u.product.sku,
          name: u.product.name,
          productStatus: u.product.status,
          costPrice: cost,
          totalUnits: 0,
          unknownUnits: 0,
          quantityOnlyUnits: 0,
          oldestDays: null,
          bands: emptyBands(),
        };
        prodAgg.set(u.productId, pRow);
      }
      pRow.totalUnits += 1;
      pRow.bands[band] += 1;
      if (band === "UNKNOWN") {
        pRow.unknownUnits += 1;
      } else if (u.receivedAt) {
        const ageDays = Math.max(0, Math.floor((nowMs - u.receivedAt.getTime()) / 86_400_000));
        pRow.oldestDays = pRow.oldestDays === null ? ageDays : Math.max(pRow.oldestDays, ageDays);
      }
    }

    const slByPW = new Map<string, (typeof stockLevels)[number]>();
    for (const sl of stockLevels) {
      slByPW.set(`${sl.productId}:${sl.warehouseId}`, sl);
    }

    const allPWKeys = new Set([...trackedByPW.keys(), ...slByPW.keys()]);
    const unreconciledWarehouses: Array<{
      productId: string;
      sku: string;
      name: string;
      warehouseId: string;
      warehouseName: string;
      storeName: string;
      stockLevelQty: number;
      liveUnitCount: number;
      variance: number;
      costImpact: number | null;
    }> = [];

    for (const pwKey of allPWKeys) {
      const sl = slByPW.get(pwKey);
      const tr = trackedByPW.get(pwKey);
      const slQty = sl?.quantity ?? 0;
      const liveCount = tr?.count ?? 0;
      const product = sl?.product ?? tr!.product;
      const warehouseIdVal = sl?.warehouseId ?? tr!.warehouseId;
      const warehouseName = sl?.warehouse.name ?? tr!.warehouseName;
      const storeName = sl?.warehouse.store.name ?? tr!.storeName;
      const isSerialized = isAuthoritativelySerialized(product);

      if (!isSerialized) {
        // Genuinely quantity-only product (never had any InventoryUnit rows):
        // additive per warehouse, placed in UNKNOWN without fabricated dates.
        const qtyOnly = Math.max(0, slQty - liveCount);
        if (qtyOnly <= 0) continue;
        const cost = product.costPrice ?? 0;
        const b = bandAcc.get("UNKNOWN")!;
        b.quantityOnlyUnits += qtyOnly;
        b.costValue += qtyOnly * cost;

        let pRow = prodAgg.get(product.id);
        if (!pRow) {
          pRow = {
            productId: product.id,
            sku: product.sku,
            name: product.name,
            productStatus: product.status,
            costPrice: cost,
            totalUnits: 0,
            unknownUnits: 0,
            quantityOnlyUnits: 0,
            oldestDays: null,
            bands: emptyBands(),
          };
          prodAgg.set(product.id, pRow);
        }
        pRow.totalUnits += qtyOnly;
        pRow.unknownUnits += qtyOnly;
        pRow.quantityOnlyUnits += qtyOnly;
        pRow.bands.UNKNOWN += qtyOnly;
      } else if (slQty !== liveCount) {
        // Serialized product with a per-warehouse StockLevel vs InventoryUnit mismatch:
        // never mislabel as quantity-only and never silently offset across locations.
        const variance = slQty - liveCount;
        unreconciledWarehouses.push({
          productId: product.id,
          sku: product.sku,
          name: product.name,
          warehouseId: warehouseIdVal,
          warehouseName,
          storeName,
          stockLevelQty: slQty,
          liveUnitCount: liveCount,
          variance,
          costImpact: canSeeCost
            ? Math.round(variance * (product.costPrice ?? 0) * 100) / 100
            : null,
        });
      }
    }

    const bands = BANDS.map((meta) => {
      const acc = bandAcc.get(meta.key)!;
      const unitCount = acc.trackedUnits + acc.quantityOnlyUnits;
      return {
        key: meta.key,
        label: meta.label,
        unitCount,
        trackedUnits: acc.trackedUnits,
        quantityOnlyUnits: acc.quantityOnlyUnits,
        costValue: canSeeCost ? Math.round(acc.costValue * 100) / 100 : null,
      };
    });

    const trackedUnits = bands.reduce((s, b) => s + b.trackedUnits, 0);
    const quantityOnlyUnits = bands.reduce((s, b) => s + b.quantityOnlyUnits, 0);
    const totalUnits = trackedUnits + quantityOnlyUnits;
    const unknownUnits = bandAcc.get("UNKNOWN")!.trackedUnits + quantityOnlyUnits;
    const totalCostValue = canSeeCost
      ? Math.round(bands.reduce((s, b) => s + (b.costValue ?? 0), 0) * 100) / 100
      : null;

    const verifiedSerializedCost = Math.round(
      liveUnits.reduce((s, u) => s + (u.product.costPrice ?? 0), 0) * 100
    ) / 100;
    const quantityOnlyCost = Math.round((bandAcc.get("UNKNOWN")!.costValue -
      liveUnits
        .filter((u) => classifyAgeBand(u.receivedAt, nowMs) === "UNKNOWN")
        .reduce((s, u) => s + (u.product.costPrice ?? 0), 0)) * 100) / 100;

    const ledgerUnits = stockLevels.reduce((s, sl) => s + sl.quantity, 0);
    const ledgerCostValue = Math.round(
      stockLevels.reduce((s, sl) => s + sl.quantity * (sl.product.costPrice ?? 0), 0) * 100
    ) / 100;

    const unreconciledNetVariance = unreconciledWarehouses.reduce((s, w) => s + w.variance, 0);
    const unreconciledAbsVariance = unreconciledWarehouses.reduce(
      (s, w) => s + Math.abs(w.variance),
      0
    );
    const unreconciledNetCost = Math.round(
      unreconciledWarehouses.reduce((s, w) => s + w.variance * (slByPW.get(`${w.productId}:${w.warehouseId}`)?.product.costPrice ?? trackedByPW.get(`${w.productId}:${w.warehouseId}`)?.product.costPrice ?? 0), 0) * 100
    ) / 100;
    const unreconciledAbsCost = Math.round(
      unreconciledWarehouses.reduce((s, w) => s + Math.abs(w.variance) * (slByPW.get(`${w.productId}:${w.warehouseId}`)?.product.costPrice ?? trackedByPW.get(`${w.productId}:${w.warehouseId}`)?.product.costPrice ?? 0), 0) * 100
    ) / 100;

    const products = Array.from(prodAgg.values())
      .map((p) => ({
        productId: p.productId,
        sku: p.sku,
        name: p.name,
        productStatus: p.productStatus,
        totalUnits: p.totalUnits,
        unknownUnits: p.unknownUnits,
        quantityOnlyUnits: p.quantityOnlyUnits,
        oldestDays: p.oldestDays,
        bands: p.bands,
        costValue: canSeeCost ? Math.round(p.totalUnits * p.costPrice * 100) / 100 : null,
      }))
      .sort((a, b) => (b.oldestDays ?? -1) - (a.oldestDays ?? -1) || b.totalUnits - a.totalUnits);

    return successResponse({
      canSeeCost,
      bands,
      totals: {
        totalUnits,
        trackedUnits,
        quantityOnlyUnits,
        unknownUnits,
        totalCostValue,
        unreconciledNetVariance,
        unreconciledAbsVariance,
        ledgerStock: {
          units: ledgerUnits,
          costValue: canSeeCost ? ledgerCostValue : null,
        },
        verifiedSerialized: {
          units: trackedUnits,
          costValue: canSeeCost ? verifiedSerializedCost : null,
        },
        quantityOnly: {
          units: quantityOnlyUnits,
          costValue: canSeeCost ? quantityOnlyCost : null,
        },
        unreconciled: {
          netUnits: unreconciledNetVariance,
          absUnits: unreconciledAbsVariance,
          netCostValue: canSeeCost ? unreconciledNetCost : null,
          absCostValue: canSeeCost ? unreconciledAbsCost : null,
        },
      },
      unreconciledWarehouses: unreconciledWarehouses.sort(
        (a, b) => Math.abs(b.variance) - Math.abs(a.variance) || a.sku.localeCompare(b.sku)
      ),
      quantityOnlyNote:
        "Genuinely quantity-only products (zero serialized unit records) and serialized units missing receivedAt are placed in Age Unknown without fabricated dates. Serialized warehouse mismatches are reported separately and never offset across locations.",
      products,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed to load inventory ageing", 500);
  }
}

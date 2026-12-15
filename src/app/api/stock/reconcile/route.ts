export const dynamic = "force-dynamic";

import { randomUUID } from "crypto";
import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireAccess, requireFeature, AuthError } from "@/lib/auth-helpers";
import { userCan } from "@/lib/rbac";
import { logActivity } from "@/lib/activity-log";
import { reconcileWarehouseReservations } from "@/lib/deliveries/floor-stock";
import { LIVE_UNIT_STATUSES } from "@/lib/units/constants";

/**
 * GET /api/stock/reconcile
 * Reports root-cause quantity drift across Product, StockLevel, BinStock, and InventoryUnit:
 * 1. Product.currentStock <> SUM(StockLevel.quantity) or reservedStock <> SUM(reservedQuantity) or negative values.
 * 2. Tracked (product, warehouse) rows where StockLevel disagrees with live InventoryUnit count
 *    (or live units exceed StockLevel / StockLevel is missing), separated from untracked quantity-only balances.
 * 3. BinStock rows disagreeing with bin live units (for tracked units), negative BinStock rows, or SUM(BinStock) > StockLevel.
 * Preserves historical APPROVED / REJECTED audit snapshots.
 */
export async function GET() {
  try {
    await requireFeature("stock", "view");
    const { user, access } = await requireAccess();
    const canApproveCorrection = await userCan(user.id, "stock_correction", "approve");
    const canReconcile = (access.roleHierarchyLevel ?? 3) <= 1 && canApproveCorrection;

    const liveStatuses = LIVE_UNIT_STATUSES as string[];

    const [
      productMismatches,
      unitVsLevelMismatches,
      untrackedWarehouseBalances,
      binVsUnitMismatches,
      binSumExceedsLevel,
      negativeRows,
    ] = await Promise.all([
      prisma.$queryRaw<
        Array<{
          id: string;
          sku: string;
          name: string;
          currentStock: number;
          stockLevelSum: number;
          reservedStock: number;
          reservedLevelSum: number;
        }>
      >`
        SELECT p.id, p.sku, p.name,
               p."currentStock"::int AS "currentStock",
               COALESCE(SUM(sl.quantity), 0)::int AS "stockLevelSum",
               p."reservedStock"::int AS "reservedStock",
               COALESCE(SUM(sl."reservedQuantity"), 0)::int AS "reservedLevelSum"
        FROM "Product" p
        LEFT JOIN "StockLevel" sl ON sl."productId" = p.id
        GROUP BY p.id, p.sku, p.name, p."currentStock", p."reservedStock"
        HAVING p."currentStock" <> COALESCE(SUM(sl.quantity), 0)::int
            OR p."reservedStock" <> COALESCE(SUM(sl."reservedQuantity"), 0)::int
            OR p."currentStock" < 0
            OR p."reservedStock" < 0
        ORDER BY p.sku ASC
      `,
      // Genuine tracked mismatches: either unit records exist in this warehouse & count differs from StockLevel,
      // OR live unit count exceeds StockLevel (including missing StockLevel rows).
      prisma.$queryRaw<
        Array<{
          productId: string;
          sku: string;
          warehouseId: string;
          warehouseName: string;
          stockLevelQty: number;
          liveUnitCount: number;
          totalUnitsInWarehouse: number;
        }>
      >`
        WITH wh_units AS (
          SELECT u.product_id,
                 u.warehouse_id,
                 COUNT(*) FILTER (WHERE u.status::text = ANY(${liveStatuses}))::int AS live_count,
                 COUNT(*)::int AS total_count
          FROM inventory_units u
          GROUP BY u.product_id, u.warehouse_id
        ),
        pairs AS (
          SELECT "productId" AS product_id, "warehouseId" AS warehouse_id FROM "StockLevel"
          UNION
          SELECT product_id, warehouse_id FROM wh_units WHERE live_count > 0
        )
        SELECT pr.product_id AS "productId",
               p.sku,
               pr.warehouse_id AS "warehouseId",
               w.name AS "warehouseName",
               COALESCE(sl.quantity, 0)::int AS "stockLevelQty",
               COALESCE(wu.live_count, 0)::int AS "liveUnitCount",
               COALESCE(wu.total_count, 0)::int AS "totalUnitsInWarehouse"
        FROM pairs pr
        JOIN "Product" p ON p.id = pr.product_id
        JOIN "Warehouse" w ON w.id = pr.warehouse_id
        LEFT JOIN "StockLevel" sl ON sl."productId" = pr.product_id AND sl."warehouseId" = pr.warehouse_id
        LEFT JOIN wh_units wu ON wu.product_id = pr.product_id AND wu.warehouse_id = pr.warehouse_id
        WHERE (COALESCE(wu.total_count, 0) > 0 AND COALESCE(sl.quantity, 0) <> COALESCE(wu.live_count, 0))
           OR COALESCE(sl.quantity, 0) < COALESCE(wu.live_count, 0)
           OR COALESCE(sl.quantity, 0) < 0
           OR COALESCE(sl."reservedQuantity", 0) > GREATEST(0, COALESCE(sl.quantity, 0))
        ORDER BY p.sku ASC, w.name ASC
      `,
      // Quantity-only balances where StockLevel > 0 in a warehouse with 0 serialized unit records (informational).
      prisma.$queryRaw<
        Array<{
          productId: string;
          sku: string;
          warehouseId: string;
          warehouseName: string;
          stockLevelQty: number;
          trackedInOtherWarehouses: boolean;
        }>
      >`
        SELECT sl."productId",
               p.sku,
               sl."warehouseId",
               w.name AS "warehouseName",
               sl.quantity::int AS "stockLevelQty",
               EXISTS (SELECT 1 FROM inventory_units iu WHERE iu.product_id = sl."productId") AS "trackedInOtherWarehouses"
        FROM "StockLevel" sl
        JOIN "Product" p ON p.id = sl."productId"
        JOIN "Warehouse" w ON w.id = sl."warehouseId"
        WHERE sl.quantity > 0
          AND NOT EXISTS (
            SELECT 1 FROM inventory_units u
            WHERE u.product_id = sl."productId" AND u.warehouse_id = sl."warehouseId"
          )
        ORDER BY p.sku ASC, w.name ASC
        LIMIT 200
      `,
      prisma.$queryRaw<
        Array<{
          productId: string;
          sku: string;
          binId: string;
          binCode: string;
          warehouseName: string;
          binStockQty: number;
          liveUnitCount: number;
        }>
      >`
        WITH bin_units AS (
          SELECT u.bin_id,
                 u.product_id,
                 COUNT(*) FILTER (WHERE u.status::text = ANY(${liveStatuses}))::int AS live_count,
                 COUNT(*)::int AS total_count
          FROM inventory_units u
          WHERE u.bin_id IS NOT NULL
          GROUP BY u.bin_id, u.product_id
        ),
        tracked_products AS (
          SELECT DISTINCT product_id FROM inventory_units
        ),
        pairs AS (
          SELECT bin_id, product_id FROM bin_stocks
          UNION
          SELECT bin_id, product_id FROM bin_units WHERE live_count > 0
        )
        SELECT pr.product_id AS "productId",
               p.sku,
               pr.bin_id AS "binId",
               b.code AS "binCode",
               w.name AS "warehouseName",
               COALESCE(bs.quantity, 0)::int AS "binStockQty",
               COALESCE(bu.live_count, 0)::int AS "liveUnitCount"
        FROM pairs pr
        JOIN bins b ON b.id = pr.bin_id
        JOIN "Warehouse" w ON w.id = b.warehouse_id
        JOIN "Product" p ON p.id = pr.product_id
        LEFT JOIN bin_stocks bs ON bs.bin_id = pr.bin_id AND bs.product_id = pr.product_id
        LEFT JOIN bin_units bu ON bu.bin_id = pr.bin_id AND bu.product_id = pr.product_id
        LEFT JOIN tracked_products tp ON tp.product_id = pr.product_id
        WHERE COALESCE(bs.quantity, 0) < 0
           OR COALESCE(bs.quantity, 0) < COALESCE(bu.live_count, 0)
           OR (tp.product_id IS NOT NULL AND COALESCE(bs.quantity, 0) <> COALESCE(bu.live_count, 0))
        ORDER BY p.sku ASC, b.code ASC
        LIMIT 200
      `,
      prisma.$queryRaw<
        Array<{
          productId: string;
          sku: string;
          warehouseId: string;
          warehouseName: string;
          binStockSum: number;
          stockLevelQty: number;
        }>
      >`
        SELECT bs.product_id AS "productId",
               p.sku,
               b.warehouse_id AS "warehouseId",
               w.name AS "warehouseName",
               SUM(bs.quantity)::int AS "binStockSum",
               COALESCE(sl.quantity, 0)::int AS "stockLevelQty"
        FROM bin_stocks bs
        JOIN bins b ON b.id = bs.bin_id AND b."isActive" = true
        JOIN "Warehouse" w ON w.id = b.warehouse_id
        JOIN "Product" p ON p.id = bs.product_id
        LEFT JOIN "StockLevel" sl ON sl."productId" = bs.product_id AND sl."warehouseId" = b.warehouse_id
        GROUP BY bs.product_id, p.sku, b.warehouse_id, w.name, sl.quantity
        HAVING SUM(bs.quantity)::int > COALESCE(sl.quantity, 0)::int
        ORDER BY p.sku ASC
        LIMIT 200
      `,
      prisma.$queryRaw<
        [{ negProducts: number; negStockLevels: number; negBinStocks: number }]
      >`
        SELECT
          (SELECT COUNT(*)::int FROM "Product" WHERE "currentStock" < 0 OR "reservedStock" < 0) AS "negProducts",
          (SELECT COUNT(*)::int FROM "StockLevel" WHERE quantity < 0 OR "reservedQuantity" < 0) AS "negStockLevels",
          (SELECT COUNT(*)::int FROM bin_stocks WHERE quantity < 0) AS "negBinStocks"
      `,
    ]);

    const neg = negativeRows[0] ?? { negProducts: 0, negStockLevels: 0, negBinStocks: 0 };

    return successResponse({
      productMismatches,
      unitVsLevelMismatches,
      binVsUnitMismatches,
      binSumExceedsLevel,
      untrackedWarehouseBalances,
      negatives: neg,
      canReconcile,
      totalDriftRows:
        productMismatches.length +
        unitVsLevelMismatches.length +
        binVsUnitMismatches.length +
        binSumExceedsLevel.length,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed to inspect stock reconciliation", 500);
  }
}

/**
 * POST /api/stock/reconcile
 * Tier-1 Admin / stock_correction.approve reconciliation:
 * 1. Clamps any negative StockLevel / BinStock quantities to 0.
 * 2. When syncTrackedLevels=true, aligns tracked (product, warehouse) StockLevel rows
 *    where unit records exist in that warehouse (or live units exceed StockLevel) to liveUnitCount,
 *    preserving untracked quantity-only warehouse balances.
 * 3. When syncBins=true, aligns tracked BinStock rows to live bin unit counts.
 * 4. Reconciles over-reserved StockLevels and recomputes Product.currentStock & Product.reservedStock.
 * Never modifies historical APPROVED / REJECTED stock audit snapshots.
 */
export async function POST(req: NextRequest) {
  try {
    await requireFeature("stock_correction", "approve");
    const { user, access } = await requireAccess();
    if ((access.roleHierarchyLevel ?? 3) > 1) {
      return errorResponse("Stock level reconciliation is restricted to Tier 1 System Administrators.", 403);
    }

    const body = (await req.json().catch(() => ({}))) as {
      syncTrackedLevels?: boolean;
      syncBins?: boolean;
    };
    const syncTrackedLevels = body.syncTrackedLevels !== false;
    const syncBins = body.syncBins !== false;
    const liveStatuses = LIVE_UNIT_STATUSES as string[];

    const result = await prisma.$transaction(async (tx) => {
      // 1. Clamp negative values cleanly
      const [clampedLevels, clampedBins] = await Promise.all([
        tx.$executeRaw`
          UPDATE "StockLevel"
          SET quantity = GREATEST(0, quantity),
              "reservedQuantity" = LEAST(GREATEST(0, quantity), GREATEST(0, "reservedQuantity")),
              "updatedAt" = NOW()
          WHERE quantity < 0 OR "reservedQuantity" < 0 OR "reservedQuantity" > quantity
        `,
        tx.$executeRaw`
          UPDATE bin_stocks
          SET quantity = GREATEST(0, quantity),
              updated_at = NOW()
          WHERE quantity < 0
        `,
      ]);

      let stockLevelsUpdated = Number(clampedLevels);
      let binStocksUpdated = Number(clampedBins);

      if (syncTrackedLevels) {
        // Update existing StockLevel rows where units exist in that warehouse or live units exceed StockLevel
        const updatedExisting = await tx.$executeRaw`
          WITH wh_units AS (
            SELECT u.product_id,
                   u.warehouse_id,
                   COUNT(*) FILTER (WHERE u.status::text = ANY(${liveStatuses}))::int AS live_count,
                   COUNT(*)::int AS total_count
            FROM inventory_units u
            GROUP BY u.product_id, u.warehouse_id
          )
          UPDATE "StockLevel" sl
          SET quantity = wu.live_count,
              "updatedAt" = NOW()
          FROM wh_units wu
          WHERE sl."productId" = wu.product_id
            AND sl."warehouseId" = wu.warehouse_id
            AND ((wu.total_count > 0 AND sl.quantity <> wu.live_count) OR sl.quantity < wu.live_count)
        `;
        stockLevelsUpdated += Number(updatedExisting);

        // Insert missing StockLevel rows for live units without a StockLevel row
        const missingLevels = await tx.$queryRaw<
          Array<{ productId: string; warehouseId: string; liveCount: number }>
        >`
          SELECT u.product_id AS "productId",
                 u.warehouse_id AS "warehouseId",
                 COUNT(*)::int AS "liveCount"
          FROM inventory_units u
          LEFT JOIN "StockLevel" sl ON sl."productId" = u.product_id AND sl."warehouseId" = u.warehouse_id
          WHERE u.status::text = ANY(${liveStatuses})
            AND sl.id IS NULL
          GROUP BY u.product_id, u.warehouse_id
        `;
        for (const m of missingLevels) {
          await tx.stockLevel.upsert({
            where: { productId_warehouseId: { productId: m.productId, warehouseId: m.warehouseId } },
            create: { id: randomUUID(), productId: m.productId, warehouseId: m.warehouseId, quantity: m.liveCount, reservedQuantity: 0 },
            update: { quantity: m.liveCount },
          });
          stockLevelsUpdated += 1;
        }
      }

      if (syncBins) {
        // Align existing BinStock rows for tracked products (units anywhere) or where live units > bin_stocks
        const updatedBinRows = await tx.$executeRaw`
          WITH bin_units AS (
            SELECT u.bin_id,
                   u.product_id,
                   COUNT(*) FILTER (WHERE u.status::text = ANY(${liveStatuses}))::int AS live_count
            FROM inventory_units u
            WHERE u.bin_id IS NOT NULL
            GROUP BY u.bin_id, u.product_id
          ),
          tracked_products AS (
            SELECT DISTINCT product_id FROM inventory_units
          )
          UPDATE bin_stocks bs
          SET quantity = COALESCE(bu.live_count, 0),
              updated_at = NOW()
          FROM tracked_products tp
          LEFT JOIN bin_units bu ON bu.product_id = tp.product_id
          WHERE bs.product_id = tp.product_id
            AND (bu.bin_id IS NULL OR bu.bin_id = bs.bin_id)
            AND EXISTS (SELECT 1 FROM tracked_products tp2 WHERE tp2.product_id = bs.product_id)
            AND bs.quantity <> COALESCE((
              SELECT COUNT(*)::int FROM inventory_units u2
              WHERE u2.bin_id = bs.bin_id
                AND u2.product_id = bs.product_id
                AND u2.status::text = ANY(${liveStatuses})
            ), 0)
        `;
        binStocksUpdated += Number(updatedBinRows);

        const missingBinRows = await tx.$queryRaw<
          Array<{ binId: string; productId: string; liveCount: number }>
        >`
          SELECT u.bin_id AS "binId",
                 u.product_id AS "productId",
                 COUNT(*)::int AS "liveCount"
          FROM inventory_units u
          LEFT JOIN bin_stocks bs ON bs.bin_id = u.bin_id AND bs.product_id = u.product_id
          WHERE u.bin_id IS NOT NULL
            AND u.status::text = ANY(${liveStatuses})
            AND bs.id IS NULL
          GROUP BY u.bin_id, u.product_id
        `;
        for (const mb of missingBinRows) {
          await tx.binStock.upsert({
            where: { binId_productId: { binId: mb.binId, productId: mb.productId } },
            create: { id: randomUUID(), binId: mb.binId, productId: mb.productId, quantity: mb.liveCount },
            update: { quantity: mb.liveCount },
          });
          binStocksUpdated += 1;
        }
      }

      // 4. Reconcile any over-reserved floor rows cleanly
      const overReserved = await tx.stockLevel.findMany({
        where: { reservedQuantity: { gt: 0 } },
        select: { productId: true, warehouseId: true, quantity: true, reservedQuantity: true },
      });
      let reservationsAdjusted = 0;
      for (const r of overReserved) {
        if (r.reservedQuantity > r.quantity) {
          reservationsAdjusted += await reconcileWarehouseReservations(tx, r.productId, r.warehouseId);
        }
      }

      // 5. Recompute Product.currentStock = SUM(StockLevel.quantity) & Product.reservedStock
      const productsRecomputed = await tx.$executeRaw`
        UPDATE "Product" p
        SET "currentStock" = s.qty,
            "reservedStock" = s.reserved,
            "updatedAt" = NOW()
        FROM (
          SELECT p2.id,
                 COALESCE(SUM(sl.quantity), 0)::int AS qty,
                 COALESCE(SUM(sl."reservedQuantity"), 0)::int AS reserved
          FROM "Product" p2
          LEFT JOIN "StockLevel" sl ON sl."productId" = p2.id
          GROUP BY p2.id
          HAVING p2."currentStock" <> COALESCE(SUM(sl.quantity), 0)::int
              OR p2."reservedStock" <> COALESCE(SUM(sl."reservedQuantity"), 0)::int
        ) s
        WHERE p.id = s.id
      `;

      await logActivity(tx, {
        module: "stock",
        action: "reconciled",
        entityType: "StockLevel",
        entityId: "reconcile",
        entityRef: "RECONCILE",
        details: `Reconciled ${stockLevelsUpdated} StockLevel(s), ${binStocksUpdated} BinStock(s), ${Number(productsRecomputed)} Product(s), ${reservationsAdjusted} reservation(s)`,
        userId: user.id,
        userName: user.name,
      });

      return {
        stockLevelsUpdated,
        binStocksUpdated,
        reservationsAdjusted,
        productsRecomputed: Number(productsRecomputed),
      };
    });

    return successResponse(result);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed to reconcile stock levels", 500);
  }
}

export const dynamic = "force-dynamic";
export const maxDuration = 60;

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireAccess, requireFeature, AuthError } from "@/lib/auth-helpers";
import { retireUnits, LIVE_UNIT_STATUSES } from "@/lib/units";

export async function POST(req: NextRequest) {
  try {
    await requireFeature("stock_audit", "approve");
    const { access } = await requireAccess();
    if ((access.roleHierarchyLevel ?? 3) > 1) {
      return errorResponse("Global stock reset is restricted to Tier 1 System Administrators.", 403);
    }

    const body = await req.json();
    const { location, confirm } = body as { location?: string; confirm?: string };

    if (confirm !== "RESET_STOCK") {
      return errorResponse("Send { confirm: 'RESET_STOCK' } to confirm this destructive action", 400);
    }

    const result = await prisma.$transaction(
      async (tx) => {
        if (location) {
          const bins = await tx.bin.findMany({
            where: { location: { startsWith: location } },
            select: { id: true, warehouseId: true },
          });
          const binIds = bins.map((b) => b.id);
          const warehouseIds = [...new Set(bins.map((b) => b.warehouseId))];

          const liveUnits = await tx.inventoryUnit.findMany({
            where: { binId: { in: binIds }, status: { in: LIVE_UNIT_STATUSES } },
            select: { id: true },
          });
          const unitsReset = await retireUnits(tx, liveUnits.map((u) => u.id), "RESET");
          await tx.binStock.updateMany({
            where: { binId: { in: binIds }, quantity: { not: 0 } },
            data: { quantity: 0 },
          });
          const levelsReset = await tx.stockLevel.updateMany({
            where: {
              warehouseId: { in: warehouseIds },
              OR: [{ quantity: { not: 0 } }, { reservedQuantity: { not: 0 } }],
            },
            data: { quantity: 0, reservedQuantity: 0 },
          });
          await tx.delivery.updateMany({
            where: { warehouseId: { in: warehouseIds }, stockReservedAt: { not: null } },
            data: { stockReservedAt: null },
          });
          const productsUpdated = await tx.$executeRaw`
            UPDATE "Product" p
            SET "currentStock" = s.qty, "reservedStock" = s.reserved, "updatedAt" = NOW()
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
          return {
            productsReset: Number(productsUpdated),
            stockLevelRowsReset: levelsReset.count,
            unitsReset,
            location,
          };
        }

        // Full all-warehouse stock reset
        await tx.inventoryUnit.deleteMany({ where: { status: "EXPECTED" } });
        const liveUnits = await tx.inventoryUnit.findMany({
          where: { status: { in: LIVE_UNIT_STATUSES } },
          select: { id: true },
        });
        const unitsReset = await retireUnits(tx, liveUnits.map((u) => u.id), "RESET");
        await tx.binStock.updateMany({ where: { quantity: { not: 0 } }, data: { quantity: 0 } });
        const levelsReset = await tx.stockLevel.updateMany({
          where: { OR: [{ quantity: { not: 0 } }, { reservedQuantity: { not: 0 } }] },
          data: { quantity: 0, reservedQuantity: 0 },
        });
        await tx.delivery.updateMany({
          where: { stockReservedAt: { not: null } },
          data: { stockReservedAt: null },
        });
        const productsReset = await tx.product.updateMany({
          where: { OR: [{ currentStock: { not: 0 } }, { reservedStock: { not: 0 } }] },
          data: { currentStock: 0, reservedStock: 0 },
        });

        return {
          productsReset: productsReset.count,
          stockLevelRowsReset: levelsReset.count,
          unitsReset,
          location: "ALL",
        };
      },
      { timeout: 55_000 }
    );

    return successResponse(result);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Reset failed", 500);
  }
}

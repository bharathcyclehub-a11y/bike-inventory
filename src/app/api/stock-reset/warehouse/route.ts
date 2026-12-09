export const dynamic = "force-dynamic";
export const maxDuration = 60;

import { NextRequest } from "next/server";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireAccess, requireFeature, AuthError } from "@/lib/auth-helpers";
import { logActivity } from "@/lib/activity-log";
import { retireUnits, LIVE_UNIT_STATUSES } from "@/lib/units";
import { createLogger } from "@/lib/logger";

const log = createLogger("stock-reset:warehouse");

const bodySchema = z.object({
  warehouseId: z.string().min(1, "Choose a warehouse"),
  confirm: z.literal("RESET_STOCK", { error: "Type RESET_STOCK to confirm" }),
  wipeAuditHistory: z.boolean().optional().default(true),
});

/**
 * POST: reset ONE warehouse's stock to nothing (plan 1709-priority-build-and-stock-flow, R11,
 * Q43, P3), before it is re-audited at unit level.
 *
 * Clears, in one transaction:
 *   - the warehouse's `StockLevel` rows — quantity AND holds (a hold on stock that no longer
 *     exists would block every outward from it);
 *   - the `BinStock` of every bin in it;
 *   - every live unit there, marked RESET (history kept, open build tasks cancelled — P3).
 *     Units in transit and units already sold / lost / reset are not touched.
 * then recomputes each affected product's cached totals and writes one ADJUSTMENT ledger row
 * per product whose quantity changed, and one activity-log entry.
 *
 * `stock_audit.approve`, like the older all-products reset — it is the supervisory action on
 * this module. The confirm string is a typo guard, not a permission.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await requireFeature("stock_audit", "approve");
    const { access } = await requireAccess();
    if ((access.roleHierarchyLevel ?? 3) > 1) {
      return errorResponse(
        "Warehouse stock reset is restricted to Tier 1 System Administrators.",
        403
      );
    }
    const raw = await req.json().catch(() => null);
    const parsed = bodySchema.safeParse(raw);
    if (!parsed.success) {
      return errorResponse(parsed.error.issues[0]?.message ?? "Invalid request", 400);
    }
    const { warehouseId, wipeAuditHistory } = parsed.data;

    const warehouse = await prisma.warehouse.findUnique({
      where: { id: warehouseId },
      select: { id: true, name: true, code: true, store: { select: { name: true } } },
    });
    if (!warehouse) return errorResponse("That warehouse does not exist", 404);

    const result = await prisma.$transaction(
      async (tx) => {
        const levels = await tx.stockLevel.findMany({
          where: { warehouseId, OR: [{ quantity: { not: 0 } }, { reservedQuantity: { not: 0 } }] },
          select: { productId: true, quantity: true, reservedQuantity: true },
        });

        // Delete unarrived pre-generated EXPECTED stickers in this warehouse so no ghost labels remain
        const expectedRemoved = await tx.inventoryUnit.deleteMany({
          where: { warehouseId, status: "EXPECTED" },
        });

        // Units first: retiring them recounts their bins, and the blanket zero below then
        // clears what untracked products had typed into those bins.
        const units = await tx.inventoryUnit.findMany({
          where: { warehouseId, status: { in: LIVE_UNIT_STATUSES } },
          select: { id: true, productId: true },
        });
        const unitsReset = await retireUnits(tx, units.map((u) => u.id), "RESET");

        // Clear any leftover priority unit holds and floor delivery reservations pointing to this warehouse
        await tx.inventoryUnit.updateMany({
          where: { warehouseId, OR: [{ reservedForDeliveryId: { not: null } }, { reservedAt: { not: null } }] },
          data: { reservedForDeliveryId: null, reservedAt: null },
        });
        await tx.delivery.updateMany({
          where: { warehouseId, stockReservedAt: { not: null } },
          data: { stockReservedAt: null },
        });

        const binStock = await tx.binStock.updateMany({
          where: { bin: { warehouseId }, quantity: { not: 0 } },
          data: { quantity: 0 },
        });

        const zeroed = await tx.stockLevel.updateMany({
          where: { warehouseId, OR: [{ quantity: { not: 0 } }, { reservedQuantity: { not: 0 } }] },
          data: { quantity: 0, reservedQuantity: 0 },
        });

        // Always delete open/unapproved stock audits in this warehouse so a post-reset audit
        // never joins a stale pre-reset snapshot; when `wipeAuditHistory` is checked, also
        // clear past approved audit records in this warehouse for a 100% blank slate.
        const auditsToClear = await tx.stockCount.findMany({
          where: {
            warehouseId,
            ...(wipeAuditHistory ? {} : { status: { not: "APPROVED" } }),
          },
          select: { id: true, status: true },
        });
        const auditIds = auditsToClear.map((a) => a.id);
        const approvedAuditsCleared = auditsToClear.filter((a) => a.status === "APPROVED").length;
        const openAuditsCleared = auditIds.length - approvedAuditsCleared;
        if (auditIds.length > 0) {
          await tx.stockCountMisplacedItem.deleteMany({ where: { stockCountId: { in: auditIds } } });
          await tx.stockCountBin.deleteMany({ where: { stockCountId: { in: auditIds } } });
          await tx.stockCountItem.deleteMany({ where: { stockCountId: { in: auditIds } } });
          await tx.stockCount.deleteMany({ where: { id: { in: auditIds } } });
        }

        const productIds = [
          ...new Set([...levels.map((l) => l.productId), ...units.map((u) => u.productId)]),
        ];
        let ledgerRows = 0;
        if (productIds.length > 0) {
          const before = await tx.product.findMany({
            where: { id: { in: productIds } },
            select: { id: true, currentStock: true },
          });
          const previous = new Map(before.map((p) => [p.id, p.currentStock]));

          // The cached totals, recomputed from the rows in ONE statement. This is what
          // `recomputeCurrentStock` + `recomputeReservedStock` do per product; a warehouse can
          // hold thousands of products, and two round trips each would not finish inside the
          // transaction on the remote pooler.
          await tx.$executeRaw`
            UPDATE "Product" p
            SET "currentStock" = s.qty, "reservedStock" = s.reserved, "updatedAt" = NOW()
            FROM (
              SELECT ids.id, COALESCE(SUM(sl.quantity), 0)::int AS qty,
                     COALESCE(SUM(sl."reservedQuantity"), 0)::int AS reserved
              FROM unnest(${productIds}::text[]) AS ids(id)
              LEFT JOIN "StockLevel" sl ON sl."productId" = ids.id
              GROUP BY ids.id
            ) s
            WHERE p.id = s.id
          `;

          const after = await tx.product.findMany({
            where: { id: { in: productIds } },
            select: { id: true, currentStock: true },
          });
          const newStock = new Map(after.map((p) => [p.id, p.currentStock]));

          const rows: Prisma.InventoryTransactionCreateManyInput[] = levels
            .filter((l) => l.quantity !== 0)
            .map((l) => ({
              type: "ADJUSTMENT" as const,
              productId: l.productId,
              quantity: l.quantity,
              previousStock: previous.get(l.productId) ?? 0,
              newStock: newStock.get(l.productId) ?? 0,
              referenceNo: `RESET-${warehouse.code}`,
              notes: `[STOCK_RESET] ${warehouse.name} reset for a unit-level audit: ${l.quantity} cleared${
                l.reservedQuantity ? `, ${l.reservedQuantity} held released` : ""
              }`,
              userId: user.id,
            }));
          if (rows.length > 0) {
            const created = await tx.inventoryTransaction.createMany({ data: rows });
            ledgerRows = created.count;
          }
        }

        // Reconcile ANY global Product.currentStock / reservedStock drift (e.g. legacy imported
        // products that had currentStock > 0 with zero StockLevel rows anywhere) so stock totals
        // always equal SUM(StockLevel.quantity) after a reset.
        const driftedProductsFixed = await tx.$executeRaw`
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

        const summary = {
          warehouseId,
          warehouse: warehouse.name,
          products: levels.length,
          unitsCleared: levels.reduce((sum, l) => sum + l.quantity, 0),
          holdsReleased: levels.reduce((sum, l) => sum + l.reservedQuantity, 0),
          stockLevelRows: zeroed.count,
          binStockRows: binStock.count,
          unitRecordsReset: unitsReset,
          expectedUnitsRemoved: expectedRemoved.count,
          driftedProductsFixed: Number(driftedProductsFixed),
          openAuditsCleared,
          approvedAuditsCleared,
          auditsCleared: auditIds.length,
          ledgerRows,
        };

        await logActivity(tx, {
          module: "stock_audit",
          action: "stock_reset",
          entityType: "Warehouse",
          entityId: warehouse.id,
          entityRef: warehouse.code,
          details: `${warehouse.store.name} · ${warehouse.name}: ${summary.unitsCleared} stock cleared across ${summary.products} products, ${unitsReset} unit records reset, ${auditIds.length} audit(s) cleared`,
          userId: user.id,
          userName: user.name,
        });

        return summary;
      },
      { timeout: 55_000, maxWait: 10_000 }
    );

    log.info("warehouse stock reset", {
      warehouseId,
      products: result.products,
      unitsCleared: result.unitsCleared,
      unitRecordsReset: result.unitRecordsReset,
      binStockRows: result.binStockRows,
      userId: user.id,
    });
    return successResponse(result);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("warehouse stock reset failed", { message: error instanceof Error ? error.message : String(error) });
    return errorResponse(error instanceof Error ? error.message : "Reset failed", 500);
  }
}

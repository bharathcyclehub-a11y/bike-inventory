import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { getBinQtyMap } from "@/lib/units/bin-qty";
import { getStoreQtyMap, getWarehouseQtyMap } from "@/lib/stock-location";

type DbClient = Prisma.TransactionClient | typeof prisma;

export interface AuditScopeRef {
  warehouseId: string | null;
  storeId: string | null;
  binId: string | null;
}

export interface ReconcilableItemRef {
  id: string;
  productId: string;
  binId: string | null;
  systemQty: number;
  countedQty: number | null;
  variance: number | null;
}

/**
 * Resolve current live physical stock per StockCountItem.id, excluding SOLD, DELIVERED,
 * EXPECTED, TRANSFERRED, LOST and RESET units via `getBinQtyMap` / scoped warehouse stock.
 */
export async function resolveLiveQtyByItem(
  items: ReadonlyArray<Pick<ReconcilableItemRef, "id" | "productId" | "binId">>,
  scope: AuditScopeRef,
  client: DbClient = prisma
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (items.length === 0) return out;

  const byBin = new Map<string, string[]>();
  const noBinProductIds = new Set<string>();

  for (const item of items) {
    const effectiveBinId = item.binId ?? scope.binId;
    if (effectiveBinId) {
      const list = byBin.get(effectiveBinId) ?? [];
      list.push(item.productId);
      byBin.set(effectiveBinId, list);
    } else {
      noBinProductIds.add(item.productId);
    }
  }

  const binMaps = new Map<string, Map<string, number>>();
  if (byBin.size > 0) {
    await Promise.all(
      Array.from(byBin.entries()).map(async ([bId, prodIds]) => {
        binMaps.set(bId, await getBinQtyMap(bId, [...new Set(prodIds)], client));
      })
    );
  }

  let fallbackMap: Map<string, number> | null = null;
  if (noBinProductIds.size > 0) {
    const prodIds = [...noBinProductIds];
    if (scope.warehouseId) {
      fallbackMap = await getWarehouseQtyMap(prodIds, scope.warehouseId, client);
    } else if (scope.storeId) {
      fallbackMap = await getStoreQtyMap(prodIds, scope.storeId, client);
    }
  }

  for (const item of items) {
    const effectiveBinId = item.binId ?? scope.binId;
    if (effectiveBinId) {
      out.set(item.id, binMaps.get(effectiveBinId)?.get(item.productId) ?? 0);
    } else if (fallbackMap) {
      out.set(item.id, fallbackMap.get(item.productId) ?? 0);
    } else {
      out.set(item.id, 0);
    }
  }

  return out;
}

/**
 * Reconcile active/unapproved audit lines (`PENDING` / `IN_PROGRESS` / `COMPLETED`) against
 * current live physical stock so mid-audit sales, transfers, and bin moves never inflate
 * missing-stock variance. Never modifies historical `APPROVED` / `REJECTED` records.
 */
export async function reconcileActiveAuditItems(
  tx: DbClient,
  stockCountId: string,
  scope: AuditScopeRef & { status?: string },
  options?: { binId?: string }
): Promise<{ reconciledCount: number; liveMap: Map<string, number> }> {
  if (scope.status === "APPROVED" || scope.status === "REJECTED") {
    return { reconciledCount: 0, liveMap: new Map() };
  }

  const items = await tx.stockCountItem.findMany({
    where: {
      stockCountId,
      ...(options?.binId ? { binId: options.binId } : {}),
    },
    select: {
      id: true,
      productId: true,
      binId: true,
      systemQty: true,
      countedQty: true,
      variance: true,
    },
  });

  const liveMap = await resolveLiveQtyByItem(items, scope, tx);
  let reconciledCount = 0;

  for (const item of items) {
    const liveQty = liveMap.get(item.id) ?? 0;
    const expectedVariance = item.countedQty !== null ? item.countedQty - liveQty : null;
    if (item.systemQty !== liveQty || item.variance !== expectedVariance) {
      await tx.stockCountItem.update({
        where: { id: item.id },
        data: {
          systemQty: liveQty,
          variance: expectedVariance,
        },
      });
      reconciledCount += 1;
    }
  }

  return { reconciledCount, liveMap };
}

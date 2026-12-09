import { canAccessStore, canAccessWarehouse, getUserSiteScope } from "@/lib/site-scope";

/**
 * Determines whether `user` may participate in (open, scan bins, count items, save bins,
 * or submit) a StockCount.
 *
 * - Single-bin / legacy audits remain locked to `assignedToId`.
 * - Whole-warehouse multi-bin audits (`isMultiBin: true`) allow parallel participation by any
 *   auditor in the same warehouse/store so 2+ staff can count different bins simultaneously.
 */
export function canParticipateInStockCount(
  user: { id: string; storeId?: string | null; warehouseId?: string | null },
  sc: {
    assignedToId: string;
    storeId: string | null;
    warehouseId: string | null;
    isMultiBin: boolean;
  }
): boolean {
  if (sc.assignedToId === user.id) return true;
  if (!sc.isMultiBin) return false;

  const scope = getUserSiteScope({
    storeId: user.storeId ?? null,
    warehouseId: user.warehouseId ?? null,
  });
  if (sc.warehouseId) {
    return canAccessWarehouse(scope, { id: sc.warehouseId, storeId: sc.storeId });
  }
  if (sc.storeId) {
    return canAccessStore(scope, sc.storeId);
  }
  return false;
}

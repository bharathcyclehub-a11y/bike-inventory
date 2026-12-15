import type { CurrentUser } from "@/lib/auth-helpers";

/**
 * Shared site-scoping helpers for Store (`user.storeIds`) and Warehouse (`user.warehouseIds`)
 * boundaries. A team member may be assigned to MANY stores and MANY warehouses.
 *
 * Rules:
 * - If `user.warehouseIds` is non-empty, the user belongs strictly to those Warehouses
 *   (warehouse assignments NARROW store assignments: ticking a warehouse names the exact
 *   godown/floor they may operate in, even when more stores are also ticked).
 * - If `user.storeIds` is set (and `warehouseIds` is empty), the user belongs to those
 *   Stores and all of their active warehouses.
 * - If both are empty (e.g. Administrator), the user has global access across all sites.
 *
 * `warehouseStoreIds` — the parent stores of the assigned warehouses — is carried so a
 * store-level question ("may they see this store at all?") can be answered for a
 * warehouse-pinned user too, exactly as the old single-column COALESCE did. Validation
 * guarantees every assigned warehouse's store is also in `storeIds`, so this is a
 * belt-and-braces derivation for legacy/backfilled rows rather than a second grant.
 */
export interface SiteScope {
  storeIds: string[];
  warehouseIds: string[];
  warehouseStoreIds: string[];
}

export type SiteScopeSource = Pick<CurrentUser, "storeIds" | "warehouseIds" | "warehouseStoreIds">;

export function getUserSiteScope(user: SiteScopeSource): SiteScope {
  return {
    storeIds: user.storeIds ?? [],
    warehouseIds: user.warehouseIds ?? [],
    warehouseStoreIds: user.warehouseStoreIds ?? [],
  };
}

/** Every store this scope touches: ticked stores plus the parents of ticked warehouses. */
export function scopedStoreIds(scope: SiteScope): string[] {
  return [...new Set([...scope.storeIds, ...scope.warehouseStoreIds])];
}

/** True when the user is restricted to some sites (false = global access). */
export function isSiteScoped(scope: SiteScope): boolean {
  return scope.storeIds.length > 0 || scope.warehouseIds.length > 0;
}

export function canAccessStore(scope: SiteScope, targetStoreId: string | null | undefined): boolean {
  const stores = scopedStoreIds(scope);
  if (stores.length === 0) return true;
  if (!targetStoreId) return false;
  return stores.includes(targetStoreId);
}

/** True when ANY of the target stores is inside this scope (team-list visibility). */
export function canAccessAnyStore(
  scope: SiteScope,
  targetStoreIds: readonly (string | null | undefined)[]
): boolean {
  const stores = scopedStoreIds(scope);
  if (stores.length === 0) return true;
  return targetStoreIds.some((id): id is string => Boolean(id) && stores.includes(id as string));
}

/**
 * True when EVERY id being assigned sits inside this scope — the check an actor-scoped
 * write (creating/editing a team member) applies to the assignment it is about to save.
 * An unscoped (global) actor passes everything, as before.
 */
export function canAssignStores(scope: SiteScope, storeIds: readonly string[]): boolean {
  const stores = scopedStoreIds(scope);
  if (stores.length === 0) return true;
  return storeIds.every((id) => stores.includes(id));
}

export function canAccessWarehouse(
  scope: SiteScope,
  warehouse: { id: string; storeId: string | null | undefined }
): boolean {
  if (scope.warehouseIds.length > 0) {
    return scope.warehouseIds.includes(warehouse.id);
  }
  if (scope.storeIds.length > 0) {
    return Boolean(warehouse.storeId) && scope.storeIds.includes(warehouse.storeId as string);
  }
  return true;
}

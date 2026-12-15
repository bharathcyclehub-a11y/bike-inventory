import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logger";

const log = createLogger("site-assignment");

export interface SiteAssignment {
  /** Stores this person may work in. Empty = no store assignment. */
  storeIds?: string[] | null;
  /** Warehouses this person may work in (narrows the stores). Empty = none assigned. */
  warehouseIds?: string[] | null;
}

/**
 * Validate a user's store/warehouse assignments before they are written.
 *
 * Returns an error MESSAGE when the assignment is not allowed, or `null` when it is.
 *
 * Shared by POST /api/users and PUT /api/users/[id] so the two cannot drift — the update
 * path is the one that gets forgotten, and a warehouse belonging to a store the person is
 * not assigned to is invisible in every list that renders them separately.
 *
 * **The client-side checkboxes on /team are cosmetic. This is the gate.** A hand-rolled
 * request can send any pair of lists, and what has to hold is: every id names a real,
 * ACTIVE store/warehouse, and every warehouse's parent store is itself assigned — a
 * warehouse without its store is an assignment nobody can act on ("which site does this
 * person work at?" has no answer). Duplicates are the caller's problem to remove upstream
 * (the write paths dedupe); a duplicate here is harmless and ignored for the pair check.
 *
 * `effective` matters on update. PUT sends only the fields that changed, so validating the
 * incoming body alone would let someone change the stores while leaving warehouses that
 * now belong to an unassigned site. The caller passes what the row will look like AFTER
 * the update, not what arrived in the body.
 */
export async function validateSiteAssignment(effective: SiteAssignment): Promise<string | null> {
  const storeIds = [...new Set(effective.storeIds ?? [])];
  const warehouseIds = [...new Set(effective.warehouseIds ?? [])];

  if (storeIds.length === 0 && warehouseIds.length === 0) return null; // unassigned is always valid

  for (const storeId of storeIds) {
    const store = await prisma.store.findUnique({
      where: { id: storeId },
      select: { id: true, isActive: true, name: true },
    });
    if (!store) return "Store not found";
    if (!store.isActive) return `${store.name} is deactivated`;
  }

  if (warehouseIds.length > 0) {
    const warehouses = await prisma.warehouse.findMany({
      where: { id: { in: warehouseIds } },
      select: { id: true, isActive: true, name: true, storeId: true, store: { select: { name: true } } },
    });
    if (warehouses.length !== warehouseIds.length) return "Warehouse not found";
    for (const warehouse of warehouses) {
      if (!warehouse.isActive) return `${warehouse.name} is deactivated`;
      // A warehouse without its store assigned narrows nothing — require the pair rather
      // than inferring the store, so the stored assignment always says both.
      if (!storeIds.includes(warehouse.storeId)) {
        log.warn("rejected warehouse assignment outside assigned stores", {
          warehouseId: warehouse.id,
          warehouseStoreId: warehouse.storeId,
          requestedStoreIds: storeIds,
        });
        return `${warehouse.name} belongs to ${warehouse.store.name}. Select that store as well.`;
      }
    }
  }

  return null;
}

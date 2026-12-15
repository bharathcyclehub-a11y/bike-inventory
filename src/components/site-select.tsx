"use client";

import { useEffect, useState } from "react";
import { Building2 } from "lucide-react";
import { apiTry } from "@/lib/api-client";
import { createLogger } from "@/lib/logger";

const log = createLogger("site-select");

interface WarehouseOption {
  id: string;
  code: string;
  name: string;
  sortOrder: number;
}

interface StoreOption {
  id: string;
  code: string;
  name: string;
  warehouses: WarehouseOption[];
}

interface SiteSelectProps {
  storeIds: string[];
  warehouseIds: string[];
  onChange: (next: { storeIds: string[]; warehouseIds: string[] }) => void;
  disabled?: boolean;
}

/**
 * Store + Warehouse assignment, used by /team/new and /team/[id]. One component so the two
 * screens cannot drift on the rules below.
 *
 * MANY stores and MANY warehouses per person, picked as grouped checkboxes: ticking a
 * warehouse also ticks its parent store (a warehouse without its store is an assignment
 * nobody can act on); unticking a store unticks all of its warehouses. Ticking NO
 * warehouses under a ticked store means "every warehouse in that store"; ticking some
 * narrows the person to exactly those warehouses.
 *
 * Reads GET /api/stores, which nests each store's warehouses AND scopes the list to the
 * actor's own sites — one request, no second call, and a store-scoped manager physically
 * cannot pick a site outside their scope here. The API still re-validates everything
 * (src/lib/site-assignment.ts); this filtering is cosmetic, never the gate.
 */
export function SiteSelect({ storeIds, warehouseIds, onChange, disabled }: SiteSelectProps) {
  const [stores, setStores] = useState<StoreOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const { data, error: err } = await apiTry<StoreOption[]>("/api/stores");
      if (cancelled) return;
      if (err) {
        // Never swallowed. An empty list with no explanation reads as "no sites exist",
        // which is the single most confusing way this can fail.
        log.error("could not load stores", { message: err });
        setError(err);
      } else {
        setStores(data ?? []);
      }
      setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const picked = storeIds.length > 0 || warehouseIds.length > 0;

  function toggleStore(store: StoreOption, checked: boolean) {
    if (checked) {
      onChange({
        storeIds: storeIds.includes(store.id) ? storeIds : [...storeIds, store.id],
        warehouseIds,
      });
    } else {
      // Unticking a store unticks every warehouse under it — leaving them ticked would
      // submit a pair the API rightly rejects.
      const childIds = new Set(store.warehouses.map((w) => w.id));
      onChange({
        storeIds: storeIds.filter((id) => id !== store.id),
        warehouseIds: warehouseIds.filter((id) => !childIds.has(id)),
      });
    }
  }

  function toggleWarehouse(store: StoreOption, warehouseId: string, checked: boolean) {
    const nextWarehouses = checked
      ? warehouseIds.includes(warehouseId)
        ? warehouseIds
        : [...warehouseIds, warehouseId]
      : warehouseIds.filter((id) => id !== warehouseId);
    onChange({
      // Ticking a warehouse pulls its parent store in with it.
      storeIds:
        checked && !storeIds.includes(store.id) ? [...storeIds, store.id] : storeIds,
      warehouseIds: nextWarehouses,
    });
  }

  return (
    <div>
      <label className="block text-sm font-medium text-slate-700 mb-1">
        Stores &amp; Warehouses
      </label>
      <p className="text-[11px] text-slate-500 mb-2">
        <strong className="text-slate-700">1.</strong> Tick a store.{" "}
        <strong className="text-slate-700">2.</strong> Its warehouses unlock below it —
        tick specific ones to narrow this person to those places, or leave them all
        unticked for every warehouse in that store.
      </p>

      {loading ? (
        <p className="text-sm text-slate-500 py-3">Loading stores…</p>
      ) : error ? (
        <p className="text-sm text-red-600 py-3">Could not load stores — {error}</p>
      ) : stores.length === 0 ? (
        <p className="text-sm text-slate-500 py-3">No stores available.</p>
      ) : (
        <div className="space-y-2.5">
          {stores.map((store) => {
            const storeChecked = storeIds.includes(store.id);
            const selectedWarehouses = store.warehouses.filter((w) =>
              warehouseIds.includes(w.id)
            );
            return (
              <div
                key={store.id}
                className={`rounded-xl border-2 transition-colors ${
                  storeChecked
                    ? "border-[#11633e]/60 bg-green-50/40"
                    : "border-slate-200 bg-white"
                }`}
              >
                {/* Store header — ticking it unlocks its warehouse panel below. */}
                <label
                  className={`flex min-h-[48px] cursor-pointer items-center gap-3 px-3 py-2.5 ${
                    disabled ? "opacity-60" : ""
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={storeChecked}
                    disabled={disabled}
                    onChange={(e) => toggleStore(store, e.target.checked)}
                    aria-label={`Assign ${store.name}`}
                    className="h-6 w-6 shrink-0 accent-[#11633e]"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-semibold text-slate-800">
                      {store.name}
                    </span>
                    <span className="block text-[11px] text-slate-500">
                      {store.code} · {store.warehouses.length} warehouse
                      {store.warehouses.length === 1 ? "" : "s"}
                    </span>
                  </span>
                  {storeChecked && (
                    <span className="shrink-0 rounded-full bg-[#11633e] px-2.5 py-1 text-[11px] font-medium text-white">
                      {selectedWarehouses.length === 0
                        ? "All warehouses"
                        : `${selectedWarehouses.length} of ${store.warehouses.length} warehouses`}
                    </span>
                  )}
                </label>

                {/* This store's warehouses — selectable only while the store is ticked. */}
                <div
                  className={`mx-3 mb-3 rounded-lg border-l-4 py-2.5 pl-3 pr-2.5 transition-colors ${
                    storeChecked
                      ? "border-[#11633e] bg-white"
                      : "border-slate-200 bg-slate-50"
                  }`}
                >
                  <p className="mb-2 text-[11px] font-semibold uppercase tracking-[0.04em] text-slate-500">
                    {store.name} warehouses
                    {storeChecked
                      ? " — tick to narrow to specific warehouses"
                      : " — select the store above to choose"}
                  </p>
                  {store.warehouses.length === 0 ? (
                    <p className="text-xs text-slate-500">No warehouses in this store.</p>
                  ) : (
                    <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                      {store.warehouses.map((w) => {
                        const whChecked = warehouseIds.includes(w.id);
                        // Locked until the parent store is ticked — except a warehouse
                        // already ticked in saved data, which stays untickable-off.
                        const whDisabled = disabled || (!storeChecked && !whChecked);
                        return (
                          <label
                            key={w.id}
                            className={`flex min-h-[44px] items-center gap-2.5 rounded-lg border px-2.5 py-2 ${
                              whChecked
                                ? "border-[#11633e]/50 bg-green-50"
                                : "border-slate-200 bg-white"
                            } ${
                              whDisabled
                                ? "opacity-50"
                                : "cursor-pointer hover:border-slate-300"
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={whChecked}
                              disabled={whDisabled}
                              onChange={(e) =>
                                toggleWarehouse(store, w.id, e.target.checked)
                              }
                              aria-label={`${w.name} (${store.name})`}
                              className="h-5 w-5 shrink-0 accent-[#11633e]"
                            />
                            <span className="min-w-0 flex-1">
                              <span className="block truncate text-sm text-slate-800">
                                {w.name}
                              </span>
                              <span className="block text-[11px] text-slate-400">{w.code}</span>
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {!picked && !loading && !error && (
        <p className="mt-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
          Nothing selected: saving like this gives this person access to <strong>all</strong>{" "}
          stores and warehouses.
        </p>
      )}

      <p className="mt-2 flex items-start gap-1.5 text-xs text-slate-500">
        <Building2 className="h-3.5 w-3.5 shrink-0 mt-0.5" />
        <span>
          Where this person may work. This limits what they can see and do — their role
          decides which modules, this decides which sites.
        </span>
      </p>
    </div>
  );
}

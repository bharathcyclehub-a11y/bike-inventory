"use client";

import { useState } from "react";
import { ArrowUpDown, Search, SlidersHorizontal, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { AssemblyData, FilterOptions, SortKey } from "./types";
import type { UnitFilters } from "./use-unit-list";

interface UnitFilterBarProps {
  filters: UnitFilters;
  options: FilterOptions | null;
  selectedProduct: AssemblyData["selectedProduct"];
  /** Any change; the caller clears a selection and any seeded URL params. */
  onChange: (next: UnitFilters) => void;
  showSort?: boolean;
}

const selectClass = "min-h-[44px] w-full rounded-xl border border-slate-200 bg-white px-3 text-xs text-slate-800";

const SORT_OPTIONS: Array<{ key: SortKey; label: string; hint: string }> = [
  { key: "received", label: "Oldest First", hint: "Default FIFO order" },
  { key: "delivery", label: "Priority Delivery", hint: "Customer orders first" },
  { key: "model", label: "Model A–Z", hint: "Group by bicycle model" },
];

/** Compact search + single Filter & Sort drawer (Stitch simplified mobile layout). */
export function UnitFilterBar({ filters, options, selectedProduct, onChange, showSort = true }: UnitFilterBarProps) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [draft, setDraft] = useState<UnitFilters>(filters);

  const set = (patch: Partial<UnitFilters>) => onChange({ ...filters, ...patch });
  const bins = (options?.bins ?? []).filter((b) => !(drawerOpen ? draft.warehouseId : filters.warehouseId) || b.warehouseId === (drawerOpen ? draft.warehouseId : filters.warehouseId));

  const activeFilterCount =
    (filters.brandId ? 1 : 0) +
    (filters.warehouseId ? 1 : 0) +
    (filters.binId ? 1 : 0) +
    (showSort && filters.sort !== "received" ? 1 : 0);

  const currentSortLabel = SORT_OPTIONS.find((s) => s.key === filters.sort)?.label ?? "Oldest First";

  function openDrawer() {
    setDraft(filters);
    setDrawerOpen(true);
  }

  function applyDrawer() {
    onChange(draft);
    setDrawerOpen(false);
  }

  function resetDrawer() {
    const cleared: UnitFilters = {
      ...filters,
      brandId: "",
      warehouseId: "",
      binId: "",
      sort: "received",
    };
    setDraft(cleared);
    onChange(cleared);
    setDrawerOpen(false);
  }

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <Input
            placeholder="Search model, box code, frame…"
            value={filters.q}
            onChange={(e) => set({ q: e.target.value })}
            className="min-h-[44px] rounded-xl bg-white pl-9 pr-9 text-sm"
            aria-label="Search bicycles"
          />
          {filters.q && (
            <button
              type="button"
              onClick={() => set({ q: "" })}
              className="absolute right-1 top-1/2 flex h-10 w-10 -translate-y-1/2 items-center justify-center text-slate-400 hover:text-slate-600"
              aria-label="Clear search"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>
        <button
          type="button"
          onClick={openDrawer}
          className={`inline-flex min-h-[44px] shrink-0 items-center gap-1.5 rounded-xl border px-3 text-xs font-semibold transition-colors ${
            activeFilterCount > 0
              ? "border-[#185ad8] bg-[#edf4ff] text-[#185ad8]"
              : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
          }`}
          aria-label="Open filters and sort"
        >
          <SlidersHorizontal className="h-3.5 w-3.5" />
          <span>Filters</span>
          {activeFilterCount > 0 && (
            <span className="flex h-4 min-w-[16px] items-center justify-center rounded-full bg-[#185ad8] px-1 text-[10px] font-bold text-white">
              {activeFilterCount}
            </span>
          )}
        </button>
      </div>

      {showSort && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
          <span className="inline-flex items-center gap-1">
            <ArrowUpDown className="h-3 w-3 text-slate-400" />
            Sorted: <strong className="font-semibold text-slate-700">{currentSortLabel}</strong>
          </span>
          {activeFilterCount > 0 && (
            <button
              type="button"
              onClick={resetDrawer}
              className="font-semibold text-[#185ad8] hover:underline"
            >
              Reset filters
            </button>
          )}
        </div>
      )}

      {filters.productId && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex min-h-[34px] items-center gap-1 rounded-full bg-[#e9f1ff] py-1 pl-3 pr-1 text-xs font-semibold text-[#1852ba] ring-1 ring-[#d6e4ff]">
            Model: {selectedProduct ? selectedProduct.name : "selected product"}
            <button
              type="button"
              onClick={() => set({ productId: "" })}
              aria-label="Clear model filter"
              className="flex h-7 w-7 items-center justify-center rounded-full hover:bg-[#dbe7ff]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </span>
        </div>
      )}

      {drawerOpen && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 sm:items-center sm:p-4">
          <div className="max-h-[85vh] w-full max-w-md overflow-y-auto rounded-t-2xl bg-white p-5 shadow-2xl sm:rounded-2xl">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <h3 className="text-sm font-bold text-slate-900">Filter &amp; Sort</h3>
              <button
                type="button"
                onClick={() => setDrawerOpen(false)}
                aria-label="Close filters"
                className="flex h-8 w-8 items-center justify-center rounded-full text-slate-400 hover:bg-slate-100 hover:text-slate-600"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mt-4 space-y-4 text-xs">
              {showSort && (
                <div>
                  <label className="mb-1.5 block font-semibold text-slate-700">Sort Order</label>
                  <div className="grid grid-cols-1 gap-1.5">
                    {SORT_OPTIONS.map((opt) => {
                      const active = draft.sort === opt.key;
                      return (
                        <button
                          key={opt.key}
                          type="button"
                          onClick={() => setDraft({ ...draft, sort: opt.key })}
                          className={`flex min-h-[44px] items-center justify-between rounded-xl border px-3 py-2 text-left transition-colors ${
                            active
                              ? "border-[#185ad8] bg-[#edf4ff] text-[#14243b]"
                              : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
                          }`}
                        >
                          <span className="font-semibold">{opt.label}</span>
                          <span className="text-[11px] text-slate-500">{opt.hint}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              <div>
                <label htmlFor="filter-brand" className="mb-1 block font-semibold text-slate-700">
                  Brand
                </label>
                <select
                  id="filter-brand"
                  value={draft.brandId}
                  onChange={(e) => setDraft({ ...draft, brandId: e.target.value })}
                  className={selectClass}
                >
                  <option value="">All brands</option>
                  {options?.brands.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name}
                    </option>
                  ))}
                </select>
              </div>

              {(options?.warehouses.length ?? 0) > 1 && (
                <div>
                  <label htmlFor="filter-location" className="mb-1 block font-semibold text-slate-700">
                    Location
                  </label>
                  <select
                    id="filter-location"
                    value={draft.warehouseId}
                    onChange={(e) => setDraft({ ...draft, warehouseId: e.target.value, binId: "" })}
                    className={selectClass}
                  >
                    <option value="">All locations</option>
                    {options?.warehouses.map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div>
                <label htmlFor="filter-bin" className="mb-1 block font-semibold text-slate-700">
                  Storage Bin
                </label>
                <select
                  id="filter-bin"
                  value={draft.binId}
                  onChange={(e) => setDraft({ ...draft, binId: e.target.value })}
                  className={selectClass}
                >
                  <option value="">All bins</option>
                  {bins.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.code} · {b.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="mt-5 flex items-center gap-2 border-t border-slate-100 pt-3">
              <Button type="button" variant="outline" onClick={resetDrawer} className="min-h-[44px] flex-1">
                Reset
              </Button>
              <Button
                type="button"
                onClick={applyDrawer}
                className="min-h-[44px] flex-1 bg-[#185ad8] font-bold text-white hover:bg-[#1047b3]"
              >
                Apply Filters
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

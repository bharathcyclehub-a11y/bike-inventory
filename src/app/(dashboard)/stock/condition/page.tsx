"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Loader2, Search, X, CheckCircle2, Wrench, PackageCheck, AlertTriangle, RefreshCw } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { ErrorBanner } from "@/components/ui/error-banner";
import { SkeletonList } from "@/components/ui/skeleton";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { WorkbenchHeader, KpiTile } from "@/components/ui/workbench";
import { apiTry } from "@/lib/api-client";
import { createLogger } from "@/lib/logger";
import { useDebounce } from "@/hooks/use-debounce";
import { useStores } from "@/hooks/use-sites";
import { usePermissions } from "@/lib/use-permissions";

const log = createLogger("stock:condition-page");

const PAGE_SIZE = 50;

interface ConditionRow {
  productId: string;
  productName: string;
  sku: string;
  brandName: string | null;
  storeId: string;
  storeName: string;
  warehouseId: string;
  warehouseName: string;
  warehouseKind: "FLOOR" | "GODOWN";
  assembled: number;
  unassembled: number;
  boxed?: number;
  inProgress?: number;
  noAssembly: number;
  total: number;
}

interface ConditionTotals {
  assembled: number;
  unassembled: number;
  boxed?: number;
  inProgress?: number;
  noAssembly: number;
  total: number;
}

interface ConditionResponse {
  rows: ConditionRow[];
  totals: ConditionTotals;
  pagination: { total: number; page: number; limit: number; totalPages: number; hasMore: boolean };
}

interface BrandItem { id: string; name: string }

interface RepairQueueRow {
  id: string;
  unitCode: string;
  frameNumber: string | null;
  status: string;
  unitCondition: "SELL" | "REPAIR" | "DAMAGED";
  conditionNote: string | null;
  conditionUpdatedAt: string;
  productName: string;
  sku: string;
  productStatus: string;
  warehouseName: string;
  storeName: string;
  binCode: string | null;
}

interface RepairQueueResponse {
  rows: RepairQueueRow[];
  summary: { total: number; repairCount: number; damagedCount: number };
}

interface ReconcileStatusResponse {
  productMismatches: Array<{ id: string; sku: string; name: string; currentStock: number; stockLevelSum: number }>;
  unitVsLevelMismatches: Array<{ productId: string; sku: string; warehouseName: string; stockLevelQty: number; liveUnitCount: number }>;
  binVsUnitMismatches: Array<{ productId: string; sku: string; binCode: string; warehouseName: string; binStockQty: number; liveUnitCount: number }>;
  binSumExceedsLevel: Array<{ productId: string; sku: string; warehouseName: string; binStockSum: number; stockLevelQty: number }>;
  canReconcile?: boolean;
  totalDriftRows: number;
}

/**
 * Assembled vs unassembled — per model, per location (plan 1709-priority-build-and-stock-flow,
 * R11, P7). Counts come from the units (GET /api/stock/condition, `stock.view`). The Unassembled
 * number opens the build line filtered to that model and warehouse; Assembled opens /stock on
 * that product in that store.
 */
export default function StockConditionPage() {
  const { stores, loading: storesLoading, error: storesError } = useStores();
  const { canView, ready: permissionsReady } = usePermissions();
  const [brands, setBrands] = useState<BrandItem[]>([]);
  const [categories, setCategories] = useState<BrandItem[]>([]);

  const [storeId, setStoreId] = useState("");
  const [warehouseId, setWarehouseId] = useState("");
  const [brandId, setBrandId] = useState("");
  const [categoryId, setCategoryId] = useState("");
  const [unitConditionFilter, setUnitConditionFilter] = useState<"SELL" | "ALL" | "REPAIR" | "DAMAGED">("SELL");
  const [search, setSearch] = useState("");
  const debouncedSearch = useDebounce(search);

  const [rows, setRows] = useState<ConditionRow[]>([]);
  const [totals, setTotals] = useState<ConditionTotals | null>(null);
  const [page, setPage] = useState(1);
  const [groupCount, setGroupCount] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [viewMode, setViewMode] = useState<"condition" | "repair">("condition");
  const [repairFilter, setRepairFilter] = useState<"ALL" | "REPAIR" | "DAMAGED">("ALL");
  const [repairData, setRepairData] = useState<RepairQueueResponse | null>(null);
  const [repairLoading, setRepairLoading] = useState(false);
  const [updatingUnitId, setUpdatingUnitId] = useState<string | null>(null);
  const [flagUnitCode, setFlagUnitCode] = useState("");
  const [flagCondition, setFlagCondition] = useState<"REPAIR" | "DAMAGED" | "SELL">("REPAIR");
  const [flagNote, setFlagNote] = useState("");
  const [flagBusy, setFlagBusy] = useState(false);
  const [flagMsg, setFlagMsg] = useState<string | null>(null);
  const [reconcileData, setReconcileData] = useState<ReconcileStatusResponse | null>(null);
  const [reconciling, setReconciling] = useState(false);
  const [reconcileMsg, setReconcileMsg] = useState<string | null>(null);

  const loadRepairQueue = useCallback(async () => {
    setRepairLoading(true);
    const params = new URLSearchParams();
    if (repairFilter !== "ALL") params.set("condition", repairFilter);
    if (warehouseId) params.set("warehouseId", warehouseId);
    if (debouncedSearch) params.set("search", debouncedSearch);
    const { data, error: err } = await apiTry<RepairQueueResponse>(
      `/api/units/repair-queue?${params.toString()}`,
      { cacheTtlMs: 0 }
    );
    setRepairLoading(false);
    if (err) {
      setError(err);
      return;
    }
    if (data) setRepairData(data);
  }, [repairFilter, warehouseId, debouncedSearch]);

  useEffect(() => {
    void loadRepairQueue();
  }, [loadRepairQueue]);

  async function updateUnitCondition(unitId: string, condition: "SELL" | "REPAIR" | "DAMAGED", note?: string) {
    setUpdatingUnitId(unitId);
    setFlagMsg(null);
    setError(null);
    const { error: err } = await apiTry(`/api/units/${unitId}/condition`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ condition, note: note?.trim() || undefined }),
    });
    setUpdatingUnitId(null);
    if (err) {
      setError(err);
      return;
    }
    await loadRepairQueue();
    setReloadKey((k) => k + 1);
  }

  async function flagUnitByCode(e: React.FormEvent) {
    e.preventDefault();
    const code = flagUnitCode.trim();
    if (!code) return;
    setFlagBusy(true);
    setFlagMsg(null);
    setError(null);
    const { data: lookup, error: lookupErr } = await apiTry<{ found?: boolean; unit?: { id: string; unitCode: string } }>(
      `/api/units/lookup?code=${encodeURIComponent(code)}`,
      { cacheTtlMs: 0 }
    );
    if (lookupErr || !lookup?.unit?.id) {
      setFlagBusy(false);
      setError(lookupErr || `Unit "${code}" not found`);
      return;
    }
    const { error: patchErr } = await apiTry(`/api/units/${lookup.unit.id}/condition`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ condition: flagCondition, note: flagNote.trim() || undefined }),
    });
    setFlagBusy(false);
    if (patchErr) {
      setError(patchErr);
      return;
    }
    setFlagMsg(`${lookup.unit.unitCode} marked ${flagCondition}`);
    setFlagUnitCode("");
    setFlagNote("");
    await loadRepairQueue();
    setReloadKey((k) => k + 1);
  }

  const loadReconcile = useCallback(async () => {
    const { data } = await apiTry<ReconcileStatusResponse>("/api/stock/reconcile", { cacheTtlMs: 0 });
    if (data) setReconcileData(data);
  }, []);

  useEffect(() => {
    void loadReconcile();
  }, [loadReconcile]);

  async function runReconcile() {
    setReconciling(true);
    setReconcileMsg(null);
    const { data, error: err } = await apiTry<{
      stockLevelsUpdated: number;
      binStocksUpdated: number;
      reservationsAdjusted: number;
      productsRecomputed: number;
    }>("/api/stock/reconcile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ syncTrackedLevels: true, syncBins: true }),
    });
    setReconciling(false);
    if (err) {
      setError(err);
      return;
    }
    if (data) {
      setReconcileMsg(
        `Reconciled ${data.stockLevelsUpdated} warehouse balance(s), ${data.binStocksUpdated} bin balance(s), ${data.productsRecomputed} SKU total(s).`
      );
    }
    await loadReconcile();
    setReloadKey((k) => k + 1);
  }

  useEffect(() => {
    if (!permissionsReady) return;
    if (canView("brands")) {
      void apiTry<BrandItem[]>("/api/brands").then(({ data, error: err }) => {
        if (data) setBrands(data);
        else log.warn("brand list unavailable", { message: err });
      });
    }
    if (canView("categories")) {
      void apiTry<BrandItem[]>("/api/categories").then(({ data }) => {
        if (data) setCategories(data);
      });
    }
  }, [permissionsReady, canView]);

  // A warehouse belongs to one store: changing the store clears a warehouse from another.
  const warehouseOptions = (storeId ? stores.filter((s) => s.id === storeId) : stores).flatMap((s) =>
    s.warehouses.map((w) => ({
      id: w.id,
      label: w.name,
      hint: `${s.name} · ${w.kind === "FLOOR" ? "Floor" : "Godown"}`,
    }))
  );

  // The filter set as a query string. Loading is DERIVED — "the rows on screen were fetched for a
  // different query" — rather than flipped on inside the effect, which would be a synchronous
  // setState in an effect body.
  const baseQuery = (() => {
    const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
    if (storeId) params.set("storeId", storeId);
    if (warehouseId) params.set("warehouseId", warehouseId);
    if (brandId) params.set("brandId", brandId);
    if (categoryId) params.set("categoryId", categoryId);
    if (unitConditionFilter !== "SELL") params.set("condition", unitConditionFilter);
    if (debouncedSearch.trim()) params.set("search", debouncedSearch.trim());
    return params.toString();
  })();
  const [loadedQuery, setLoadedQuery] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const loading = loadedQuery !== baseQuery;

  const fetchPage = useCallback(async (query: string, pageNum: number) => {
    const res = await apiTry<ConditionResponse>(
      `/api/stock/condition?${query}&page=${pageNum}`,
      { cacheTtlMs: 0 }
    );
    if (!res.data) log.error("condition list failed", { page: pageNum, query, message: res.error });
    return res;
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const { data, error: err } = await fetchPage(baseQuery, 1);
      if (cancelled) return;
      if (data) {
        setRows(data.rows);
        setTotals(data.totals);
        setGroupCount(data.pagination.total);
        setHasMore(data.pagination.hasMore);
        setPage(1);
        setError(null);
      } else {
        setRows([]);
        setError(err ?? "Could not load stock condition");
      }
      setLoadedQuery(baseQuery);
    })();
    return () => {
      cancelled = true;
    };
  }, [baseQuery, reloadKey, fetchPage]);

  async function loadMore() {
    setLoadingMore(true);
    const next = page + 1;
    const { data, error: err } = await fetchPage(baseQuery, next);
    if (data) {
      setRows((prev) => [...prev, ...data.rows]);
      setHasMore(data.pagination.hasMore);
      setPage(next);
    } else {
      setError(err ?? "Could not load more rows");
    }
    setLoadingMore(false);
  }

  function retry() {
    setError(null);
    setLoadedQuery(null);
    setReloadKey((k) => k + 1);
  }

  const assemblyHref = (r: ConditionRow) =>
    `/assembly?tab=awaiting&productId=${encodeURIComponent(r.productId)}&warehouseId=${encodeURIComponent(r.warehouseId)}`;
  // /stock has no per-warehouse filter; the closest honest view is that product in that store.
  const stockHref = (r: ConditionRow) =>
    `/stock?search=${encodeURIComponent(r.sku)}&storeId=${encodeURIComponent(r.storeId)}`;

  const activeFilters = [storeId, warehouseId, brandId, categoryId].filter(Boolean).length + (unitConditionFilter !== "SELL" ? 1 : 0);

  return (
    <div className="space-y-3.5 pb-6">
      <WorkbenchHeader
        eyebrow="Stock & Inventory"
        title="Assembled vs unassembled"
        backHref="/stock"
        backLabel="Stock & inventory"
        subtitle="Per model, per location — counted from unit codes"
      />

      {/* Unified Segmented Inventory Views */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <nav
          aria-label="Inventory views"
          className="inline-flex items-center p-0.5 rounded-lg bg-slate-100 border border-slate-200/80 text-xs max-w-full overflow-x-auto"
        >
          <Link
            href="/stock"
            className="min-h-[40px] lg:min-h-0 inline-flex items-center px-2.5 py-1.5 rounded-md text-slate-600 hover:text-slate-900 font-medium whitespace-nowrap transition-colors focus-ring"
          >
            Products
          </Link>
          <Link
            href="/stock/by-bin"
            className="min-h-[40px] lg:min-h-0 inline-flex items-center px-2.5 py-1.5 rounded-md text-slate-600 hover:text-slate-900 font-medium whitespace-nowrap transition-colors focus-ring"
          >
            By location
          </Link>
          <Link
            href="/stock/by-store"
            className="min-h-[40px] lg:min-h-0 inline-flex items-center px-2.5 py-1.5 rounded-md text-slate-600 hover:text-slate-900 font-medium whitespace-nowrap transition-colors focus-ring"
          >
            By store
          </Link>
          <span
            aria-current="page"
            className="min-h-[40px] lg:min-h-0 inline-flex items-center px-2.5 py-1.5 rounded-md bg-white text-slate-900 font-semibold shadow-2xs ring-1 ring-slate-200/80 whitespace-nowrap"
          >
            Condition
          </span>
        </nav>

        <div className="inline-flex items-center p-0.5 rounded-lg bg-slate-100 border border-slate-200/80 text-xs">
          <button
            type="button"
            onClick={() => setViewMode("condition")}
            className={`px-2.5 py-1.5 rounded-md font-medium transition-colors ${
              viewMode === "condition" ? "bg-white text-slate-900 shadow-2xs" : "text-slate-600 hover:text-slate-900"
            }`}
          >
            Sellable Split
          </button>
          <button
            type="button"
            onClick={() => setViewMode("repair")}
            className={`px-2.5 py-1.5 rounded-md font-medium transition-colors inline-flex items-center gap-1.5 ${
              viewMode === "repair" ? "bg-white text-slate-900 shadow-2xs" : "text-slate-600 hover:text-slate-900"
            }`}
          >
            <AlertTriangle className="h-3.5 w-3.5 text-amber-600" />
            Repair &amp; Damaged ({repairData?.summary.total ?? 0})
          </button>
        </div>
      </div>

      {/* Totals for the current filter */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
        <KpiTile
          label="Assembled"
          value={loading && !totals ? <Loader2 className="h-4 w-4 animate-spin text-slate-400" /> : (totals?.assembled ?? 0).toLocaleString("en-IN")}
          hint="Ready for floor / handover"
          tone="success"
          icon={<CheckCircle2 className="h-4 w-4" />}
        />
        <KpiTile
          label="Unassembled"
          value={loading && !totals ? <Loader2 className="h-4 w-4 animate-spin text-slate-400" /> : (totals?.unassembled ?? 0).toLocaleString("en-IN")}
          hint={totals ? `${totals.boxed ?? 0} boxed · ${totals.inProgress ?? 0} in progress` : "Boxed — assign to build line"}
          tone="warning"
          icon={<Wrench className="h-4 w-4" />}
        />
        <KpiTile
          label="No assembly"
          value={loading && !totals ? <Loader2 className="h-4 w-4 animate-spin text-slate-400" /> : (totals?.noAssembly ?? 0).toLocaleString("en-IN")}
          hint="Parts & accessories"
          tone="neutral"
          icon={<PackageCheck className="h-4 w-4" />}
        />
      </div>

      {/* Search & Filters */}
      <search aria-label="Filter stock condition">
        <Card className="border-slate-200 rounded-lg shadow-none bg-white">
          <CardContent className="p-3.5 space-y-3">
            <div className="relative">
              <label htmlFor="cond-search" className="sr-only">
                Search model or SKU
              </label>
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400 pointer-events-none" aria-hidden="true" />
              <Input
                id="cond-search"
                name="search"
                type="text"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                placeholder="Search model or SKU…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="pl-9 pr-9 min-h-[44px] lg:min-h-[40px] border-slate-200 rounded-lg bg-white"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch("")}
                  aria-label="Clear search"
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1.5 text-slate-400 hover:text-slate-700 cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              )}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
              <div>
                <label htmlFor="cond-store" className="text-[11px] font-semibold text-slate-500 uppercase tracking-[0.04em]">Store</label>
                <SearchableSelect
                  id="cond-store"
                  className="mt-1"
                  options={stores.map((s) => ({ id: s.id, label: s.name }))}
                  value={storeId || null}
                  onChange={(id) => {
                    setStoreId(id ?? "");
                    setWarehouseId("");
                  }}
                  placeholder={storesLoading ? "Loading stores…" : "All stores"}
                  emptyText="No matching store"
                  disabled={storesLoading || !!storesError}
                />
              </div>
              <div>
                <label htmlFor="cond-warehouse" className="text-[11px] font-semibold text-slate-500 uppercase tracking-[0.04em]">Warehouse</label>
                <SearchableSelect
                  id="cond-warehouse"
                  className="mt-1"
                  options={warehouseOptions}
                  value={warehouseId || null}
                  onChange={(id) => setWarehouseId(id ?? "")}
                  placeholder={storesLoading ? "Loading…" : "All warehouses"}
                  emptyText="No matching warehouse"
                  disabled={storesLoading || !!storesError}
                />
              </div>
              <div>
                <label htmlFor="cond-brand" className="text-[11px] font-semibold text-slate-500 uppercase tracking-[0.04em]">Brand</label>
                <SearchableSelect
                  id="cond-brand"
                  className="mt-1"
                  options={brands.map((b) => ({ id: b.id, label: b.name }))}
                  value={brandId || null}
                  onChange={(id) => setBrandId(id ?? "")}
                  placeholder="All brands"
                  emptyText="No matching brand"
                />
              </div>
              <div>
                <label htmlFor="cond-category" className="text-[11px] font-semibold text-slate-500 uppercase tracking-[0.04em]">Category</label>
                <SearchableSelect
                  id="cond-category"
                  className="mt-1"
                  options={categories.map((c) => ({ id: c.id, label: c.name }))}
                  value={categoryId || null}
                  onChange={(id) => setCategoryId(id ?? "")}
                  placeholder="All categories"
                  emptyText="No matching category"
                />
              </div>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] font-semibold uppercase tracking-[0.04em] text-slate-500 mr-1">Condition:</span>
                {([
                  ["SELL", "Sellable"],
                  ["ALL", "All Units"],
                  ["REPAIR", "Repair"],
                  ["DAMAGED", "Damaged"],
                ] as const).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setUnitConditionFilter(key)}
                    className={`px-2.5 py-1 rounded-full text-xs font-semibold transition-colors cursor-pointer ${
                      unitConditionFilter === key
                        ? "bg-[#185ad8] text-white"
                        : "bg-slate-100 text-slate-600 hover:bg-slate-200/70"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {activeFilters > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setStoreId("");
                    setWarehouseId("");
                    setBrandId("");
                    setCategoryId("");
                    setUnitConditionFilter("SELL");
                  }}
                  className="text-xs text-red-600 hover:underline font-semibold min-h-[36px] px-2 cursor-pointer"
                >
                  Clear filters
                </button>
              )}
            </div>
          </CardContent>
        </Card>
      </search>

      {error && (
        <ErrorBanner message={error} onRetry={retry} onDismiss={() => setError(null)} />
      )}

      {reconcileData && (
        <div
          className={`rounded-lg border px-3.5 py-2.5 text-xs flex flex-wrap items-center justify-between gap-2 ${
            reconcileData.totalDriftRows > 0
              ? "border-amber-200 bg-amber-50/80 text-amber-950"
              : "border-emerald-200 bg-emerald-50/70 text-emerald-900"
          }`}
        >
          <div className="space-y-0.5">
            <p className="font-semibold">
              {reconcileData.totalDriftRows > 0
                ? `Inventory drift detected (${reconcileData.totalDriftRows} row(s): ${reconcileData.productMismatches.length} SKU, ${reconcileData.unitVsLevelMismatches.length} warehouse, ${reconcileData.binVsUnitMismatches.length + reconcileData.binSumExceedsLevel.length} bin)`
                : "Product, Warehouse, Bin & Serialized unit quantities are reconciled (0 drift rows)"}
            </p>
            {reconcileMsg && <p className="text-emerald-800 font-medium">{reconcileMsg}</p>}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Button size="sm" variant="outline" onClick={() => void loadReconcile()} disabled={reconciling}>
              <RefreshCw className="h-3.5 w-3.5 mr-1" /> Check
            </Button>
            {reconcileData.totalDriftRows > 0 && reconcileData.canReconcile && (
              <Button size="sm" onClick={() => void runReconcile()} disabled={reconciling}>
                {reconciling ? "Reconciling…" : "Reconcile Now"}
              </Button>
            )}
          </div>
        </div>
      )}

      {viewMode === "repair" ? (
        <div className="space-y-3">
          <form onSubmit={flagUnitByCode} className="rounded-lg border border-slate-200 bg-white p-3.5 space-y-2.5">
            <p className="text-xs font-semibold uppercase tracking-[0.04em] text-slate-500">
              Update Cycle Condition (Repair / Damaged / Sellable)
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
              <Input
                placeholder="Scan or enter Unit QR / Frame #"
                value={flagUnitCode}
                onChange={(e) => setFlagUnitCode(e.target.value)}
                required
              />
              <select
                aria-label="Target condition"
                value={flagCondition}
                onChange={(e) => setFlagCondition(e.target.value as "REPAIR" | "DAMAGED" | "SELL")}
                className="min-h-[38px] rounded-md border border-slate-200 bg-white px-2.5 text-xs text-slate-800"
              >
                <option value="REPAIR">Mark Repair</option>
                <option value="DAMAGED">Mark Damaged</option>
                <option value="SELL">Mark Sellable</option>
              </select>
              <Input
                placeholder="Reason / repair note (optional)"
                value={flagNote}
                onChange={(e) => setFlagNote(e.target.value)}
              />
              <Button type="submit" disabled={flagBusy || !flagUnitCode.trim()}>
                {flagBusy ? "Updating…" : "Update Unit"}
              </Button>
            </div>
            {flagMsg && <p className="text-xs font-medium text-emerald-700">{flagMsg}</p>}
          </form>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex gap-2">
              {(["ALL", "REPAIR", "DAMAGED"] as const).map((f) => (
                <button
                  key={f}
                  type="button"
                  onClick={() => setRepairFilter(f)}
                  className={`px-3 py-1.5 rounded-full text-xs font-semibold transition-colors ${
                    repairFilter === f
                      ? "bg-[#185ad8] text-white"
                      : "bg-slate-100 text-slate-600 hover:bg-slate-200/70"
                  }`}
                >
                  {f === "ALL"
                    ? `All (${repairData?.summary.total ?? 0})`
                    : f === "REPAIR"
                      ? `Repair (${repairData?.summary.repairCount ?? 0})`
                      : `Damaged (${repairData?.summary.damagedCount ?? 0})`}
                </button>
              ))}
            </div>
            <p className="text-xs text-slate-500">
              Units in Repair or Damaged are excluded from sale availability while remaining visible in physical bin audits.
            </p>
          </div>

          {repairLoading ? (
            <SkeletonList count={4} type="card" />
          ) : (repairData?.rows.length ?? 0) === 0 ? (
            <Card className="border-slate-200 rounded-lg shadow-none">
              <CardContent className="p-6 text-center text-sm text-slate-500">
                No units are currently flagged as Repair or Damaged.
              </CardContent>
            </Card>
          ) : (
            <div className="space-y-2">
              {repairData!.rows.map((u) => (
                <Card key={u.id} className="border-slate-200 rounded-lg shadow-none">
                  <CardContent className="p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-mono text-xs font-semibold text-slate-900">{u.unitCode}</span>
                        <Badge variant={u.unitCondition === "DAMAGED" ? "danger" : "warning"}>
                          {u.unitCondition}
                        </Badge>
                        {u.productStatus !== "ACTIVE" && (
                          <Badge variant="default">{u.productStatus}</Badge>
                        )}
                      </div>
                      <p className="text-sm font-medium text-slate-900 mt-0.5">{u.productName}</p>
                      <p className="text-xs text-slate-500">
                        <span className="font-mono">{u.sku}</span> · {u.storeName} · {u.warehouseName}
                        {u.binCode ? ` · Bin ${u.binCode}` : ""}
                        {u.conditionNote ? ` · Note: ${u.conditionNote}` : ""}
                      </p>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={updatingUnitId === u.id}
                        onClick={() => updateUnitCondition(u.id, "SELL")}
                      >
                        Mark Sellable
                      </Button>
                      {u.unitCondition !== "REPAIR" && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={updatingUnitId === u.id}
                          onClick={() => updateUnitCondition(u.id, "REPAIR")}
                        >
                          Repair
                        </Button>
                      )}
                      {u.unitCondition !== "DAMAGED" && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={updatingUnitId === u.id}
                          onClick={() => updateUnitCondition(u.id, "DAMAGED")}
                        >
                          Damaged
                        </Button>
                      )}
                    </div>
                  </CardContent>
                </Card>
              ))}
            </div>
          )}
        </div>
      ) : (
        <>
      <p className="text-xs text-slate-500 tabular-nums">
        {loading ? "Loading…" : `${rows.length.toLocaleString("en-IN")} of ${groupCount.toLocaleString("en-IN")} model · location rows`}
      </p>

      {loading ? (
        <SkeletonList count={6} type="card" />
      ) : rows.length === 0 && !error ? (
        <Card className="border-slate-200 rounded-lg shadow-none">
          <CardContent className="p-6 text-center text-sm text-slate-500">
            No unit codes match these filters. Stock without unit codes is not counted here — generate
            codes or run a unit-level audit for that warehouse.
          </CardContent>
        </Card>
      ) : (
        <>
          {/* Phone: one card per row */}
          <div className="space-y-2 md:hidden">
            {rows.map((r) => {
              const accent = r.unassembled > 0 && r.assembled === 0
                ? "border-l-amber-500"
                : r.assembled > 0
                ? "border-l-green-600"
                : "border-l-slate-300";
              return (
                <Card key={`${r.productId}:${r.warehouseId}`} className={`border-slate-200 border-l-4 ${accent} rounded-lg shadow-none`}>
                  <CardContent className="p-3">
                    <p className="text-sm font-semibold text-slate-900 line-clamp-2 break-words" title={r.productName}>
                      {r.productName}
                    </p>
                    <p className="text-[11px] text-slate-500 mt-0.5 tabular-nums">
                      <span className="font-mono text-slate-600">{r.sku}</span>
                      {r.brandName ? ` · ${r.brandName}` : ""}
                    </p>
                    <p className="text-[11px] text-slate-500">
                      {r.storeName} · {r.warehouseName} ({r.warehouseKind === "FLOOR" ? "Floor" : "Godown"})
                    </p>
                    <div className="grid grid-cols-4 gap-1.5 mt-2.5 text-center tabular-nums">
                      <CountCell label="Assembled" value={r.assembled} href={r.assembled > 0 ? stockHref(r) : null} tone="text-green-700" />
                      <CountCell label="Unassembled" value={r.unassembled} href={r.unassembled > 0 ? assemblyHref(r) : null} tone="text-amber-800" />
                      <CountCell label="No assembly" value={r.noAssembly} href={null} tone="text-slate-600" />
                      <CountCell label="Total" value={r.total} href={null} tone="text-slate-900" />
                    </div>
                  </CardContent>
                </Card>
              );
            })}
          </div>

          {/* Wider screens: a Stitch data manifest table */}
          <Card className="hidden md:block overflow-hidden border-slate-200 rounded-lg shadow-none">
            <div tabIndex={0} role="region" aria-label="Stock condition by model and warehouse" className="overflow-x-auto">
              <table className="w-full text-sm border-collapse">
                <thead className="bg-slate-50 border-b border-slate-300 text-[11px] font-semibold uppercase tracking-[0.04em] text-slate-600">
                  <tr>
                    <th scope="col" className="text-left px-3.5 py-2.5">Model</th>
                    <th scope="col" className="text-left px-3 py-2.5">Store</th>
                    <th scope="col" className="text-left px-3 py-2.5">Warehouse</th>
                    <th scope="col" className="text-right px-3 py-2.5">Assembled</th>
                    <th scope="col" className="text-right px-3 py-2.5">Unassembled</th>
                    <th scope="col" className="text-right px-3 py-2.5">No assembly</th>
                    <th scope="col" className="text-right px-3.5 py-2.5">Total</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 bg-white">
                  {rows.map((r) => (
                    <tr key={`${r.productId}:${r.warehouseId}`} className="hover:bg-slate-50/80 transition-colors">
                      <td className="px-3.5 py-2.5">
                        <p className="font-medium text-slate-900 line-clamp-1" title={r.productName}>{r.productName}</p>
                        <p className="text-[11px] text-slate-500 mt-0.5">
                          <span className="font-mono text-slate-600">{r.sku}</span>
                          {r.brandName ? ` · ${r.brandName}` : ""}
                        </p>
                      </td>
                      <td className="px-3 py-2.5 text-slate-700">{r.storeName}</td>
                      <td className="px-3 py-2.5 text-slate-700">
                        {r.warehouseName}
                        <span className="ml-1.5 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-slate-500">
                          {r.warehouseKind === "FLOOR" ? "Floor" : "Godown"}
                        </span>
                      </td>
                      <td className="px-3 py-2.5 text-right tabular-nums">
                        <NumberLink value={r.assembled} href={r.assembled > 0 ? stockHref(r) : null} tone="text-green-700" />
                      </td>
                      <td className="px-3 py-2.5 text-right tabular-nums">
                        <NumberLink value={r.unassembled} href={r.unassembled > 0 ? assemblyHref(r) : null} tone="text-amber-800" />
                      </td>
                      <td className="px-3 py-2.5 text-right tabular-nums text-slate-600">{r.noAssembly}</td>
                      <td className="px-3.5 py-2.5 text-right tabular-nums font-semibold text-slate-900">{r.total}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>

          {hasMore && (
            <Button
              variant="outline"
              className="w-full min-h-[44px] border-slate-300 bg-white text-slate-900 hover:bg-slate-50"
              onClick={() => void loadMore()}
              disabled={loadingMore}
            >
              {loadingMore ? (
                <>
                  <Loader2 className="h-4 w-4 mr-2 animate-spin" aria-hidden="true" />
                  Loading…
                </>
              ) : (
                `Load more (${(groupCount - rows.length).toLocaleString("en-IN")} remaining)`
              )}
            </Button>
          )}
        </>
      )}
        </>
      )}
    </div>
  );
}

function CountCell({ label, value, href, tone }: { label: string; value: number; href: string | null; tone: string }) {
  const body = (
    <>
      <p className={`text-base font-bold ${tone}`}>{value}</p>
      <p className="text-[9px] font-semibold uppercase tracking-wide text-slate-500 leading-tight">{label}</p>
    </>
  );
  return href ? (
    <Link href={href} className="block rounded-lg border border-slate-200 bg-slate-50 py-1.5 min-h-[44px] hover:bg-slate-100 underline-offset-2 focus-ring">
      {body}
    </Link>
  ) : (
    <div className="rounded-lg py-1.5 min-h-[44px]">{body}</div>
  );
}

function NumberLink({ value, href, tone }: { value: number; href: string | null; tone: string }) {
  return href ? (
    <Link href={href} className={`font-semibold underline underline-offset-2 focus-ring rounded px-1 ${tone}`}>
      {value}
    </Link>
  ) : (
    <span className={value > 0 ? tone : "text-slate-400"}>{value}</span>
  );
}

"use client";

import { useDebounce } from "@/hooks/use-debounce";
import { useState, useEffect, useCallback, useRef, useId, Suspense } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import {
  Search,
  Loader2,
  SlidersHorizontal,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  RefreshCw,
  CheckSquare,
  X,
  Package,
  Store,
  Tags,
  Layers,
  Cloud,
  Download,
  Warehouse as WarehouseIcon,
  Grid,
  Info,
  MoreHorizontal,
  Printer,
  QrCode,
} from "lucide-react";
import { Input } from "@/components/ui/input";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { fuzzySearchFields } from "@/lib/utils";
import { exportToExcel, exportToPDF, type ExportColumn } from "@/lib/export";
import { usePermissions } from "@/lib/use-permissions";
import { createLogger } from "@/lib/logger";
import { ActionConfirmation } from "@/components/ui/action-confirmation";
import { apiFetch, apiFetchEnvelope, apiTry } from "@/lib/api-client";
import { ErrorBanner } from "@/components/ui/error-banner";
import { SkeletonList } from "@/components/ui/skeleton";
import { isPlaceholderBrand } from "@/lib/import-placeholders";
import {
  DEFAULT_STOCK_SORT,
  type StockProduct,
  type StockRowContext,
  type StockSort,
  type StockSortKey,
} from "./_components/stock-row";
import { StockTable } from "./_components/stock-table";
import { StockMobileList } from "./_components/stock-mobile-list";
import { StockInspectPanel } from "./_components/stock-inspect-panel";
import { ReorderSheet, type ReorderTarget, type ReorderSaved } from "@/components/reorder-sheet";
import {
  AssemblyLevelSheet,
  type AssemblyLevelTarget,
  type AssemblyLevelSaved,
} from "@/components/assembly-level-sheet";
import { ASSEMBLY_LEVELS, type AssemblyLevelValue } from "@/lib/assembly-level";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { useStockLocations } from "./_components/use-stock-locations";
import { CategoryTreeSelect } from "@/components/category-tree-select";
import { ZohoStockImportSheet } from "./_components/zoho-stock-import-sheet";
import { AddStockSheet, type AddStockTarget, type AddStockDone } from "./_components/add-stock-sheet";
import { UnitLabelSheet } from "@/components/units/unit-label-sheet";
import { BinLabelSheet } from "@/components/bins/bin-label-sheet";

const STOCK_COLUMNS: ExportColumn[] = [
  { header: "SKU", key: "sku" },
  { header: "Product Name", key: "name" },
  { header: "Category", key: "category.name" },
  { header: "Brand", key: "brand.name" },
  { header: "Stock", key: "currentStock" },
  { header: "Reorder Level", key: "reorderLevel" },
  { header: "Bin", key: "bin.code" },
];

type ProductItem = StockProduct;

interface BrandItem {
  id: string;
  name: string;
  _count: { products: number };
}
interface BinItem {
  id: string;
  code: string;
  name: string;
  location: string;
  _count: { products: number };
}
interface CategoryItem {
  id: string;
  name: string;
  parentId: string | null;
  isActive?: boolean;
  _count: { products: number };
}

type QuickFilter =
  | "ALL"
  | "IN_STOCK"
  | "NO_STOCK"
  | "LOW_STOCK"
  | "NEEDS_DETAILS"
  | "NO_ASSEMBLY";

const QUICK_KEYS = new Set<string>([
  "ALL",
  "IN_STOCK",
  "NO_STOCK",
  "LOW_STOCK",
  "NEEDS_DETAILS",
  "NO_ASSEMBLY",
]);

const PAGE_SIZE_OPTIONS = [25, 50, 100] as const;

const log = createLogger("stock");

const EXPORT_PAGE_SIZE = 500;
const EXPORT_MAX_ROWS = 10_000;

const fmt = (v: number) => v.toLocaleString("en-IN");
const WAREHOUSE_KIND_LABEL: Record<"FLOOR" | "GODOWN", string> = {
  FLOOR: "Shop floor",
  GODOWN: "Godown",
};

type Notice = { tone: "success" | "info" | "error"; text: string };

interface TabCounts {
  all: number;
  inStock: number;
  lowStock: number;
  outOfStock: number;
  needsDetails: number;
}

export default function StockPage() {
  return (
    <Suspense fallback={<SkeletonList count={6} type="card" />}>
      <StockScreen />
    </Suspense>
  );
}

function StockScreen() {
  const { canEdit, canView, canApprove, canFetch, canCreate } = usePermissions();
  const searchParams = useSearchParams();
  const searchInputId = useId();
  const searchInputRef = useRef<HTMLInputElement>(null);

  const initialQuick: QuickFilter =
    searchParams.get("condition") === "no-assembly"
      ? "NO_ASSEMBLY"
      : QUICK_KEYS.has(searchParams.get("quick") ?? "")
        ? (searchParams.get("quick") as QuickFilter)
        : "ALL";

  const initialLimit = (() => {
    const raw = Number(searchParams.get("limit"));
    return PAGE_SIZE_OPTIONS.includes(raw as (typeof PAGE_SIZE_OPTIONS)[number]) ? raw : 25;
  })();

  const initialPage = Math.max(1, parseInt(searchParams.get("page") || "1", 10) || 1);

  const canBulkEdit = canEdit("stock");
  const showCost = canView("cost_price");
  const mayDeactivate = canEdit("stock");
  const mayReorder = canEdit("reorder");
  const mayAssemblyLevel = canApprove("assembly");
  const mayAddStock = canCreate("inventory_adjustments");
  const canCreateTransfer = canCreate("transfers");
  const mayFetchZoho = canFetch("stock");

  const [addTarget, setAddTarget] = useState<AddStockTarget | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [exporting, setExporting] = useState(false);
  const [isZohoSheetOpen, setIsZohoSheetOpen] = useState(false);
  const [rowBusy, setRowBusy] = useState<string | null>(null);
  const [needsDetailsBannerDismissed, setNeedsDetailsBannerDismissed] = useState(false);

  // Dropdown menus (Export, More views, mobile utilities)
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [moreViewsOpen, setMoreViewsOpen] = useState(false);
  const [mobileUtilsOpen, setMobileUtilsOpen] = useState(false);

  // Inspected product for Desktop Right Docked Quick-Inspect Panel
  const [inspectedProduct, setInspectedProduct] = useState<ProductItem | null>(null);
  const [labelSheetTarget, setLabelSheetTarget] = useState<{
    binId?: string;
    productId?: string;
    warehouseId?: string;
    heading: string;
  } | null>(null);
  const [binStickerTarget, setBinStickerTarget] = useState<{
    binId: string;
    heading: string;
  } | null>(null);

  const [sort, setSort] = useState<StockSort>(() => {
    const by = searchParams.get("sort");
    const dir = searchParams.get("dir");
    const keys: StockSortKey[] = ["name", "sellingPrice", "costPrice", "currentStock"];
    return keys.includes(by as StockSortKey)
      ? { sortBy: by as StockSortKey, sortOrder: dir === "asc" ? "asc" : "desc" }
      : DEFAULT_STOCK_SORT;
  });

  const [reorderTarget, setReorderTarget] = useState<ReorderTarget | null>(null);
  const [levelTarget, setLevelTarget] = useState<AssemblyLevelTarget | null>(null);
  const [rowOutcome, setRowOutcome] = useState<{ ok: boolean; name: string; message: string } | null>(null);

  const [dataError, setDataError] = useState<string | null>(null);
  const [products, setProducts] = useState<ProductItem[]>([]);
  const [tabCounts, setTabCounts] = useState<TabCounts | null>(null);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState(() => searchParams.get("search") ?? "");
  const debouncedSearch = useDebounce(search);
  const [quickFilter, setQuickFilter] = useState<QuickFilter>(initialQuick);
  const [showFilters, setShowFilters] = useState(false);
  const [selectedBrand, setSelectedBrand] = useState(() => searchParams.get("brandId") ?? "");
  const [selectedCategory, setSelectedCategory] = useState(() => searchParams.get("categoryId") ?? "");

  const [selectedStore, setSelectedStore] = useState(() => searchParams.get("storeId") ?? "");
  const [selectedWarehouse, setSelectedWarehouse] = useState(() => searchParams.get("warehouseId") ?? "");
  const [selectedBin, setSelectedBin] = useState(() =>
    searchParams.get("warehouseId") ? searchParams.get("binId") ?? "" : ""
  );

  const {
    stores: locationStores,
    loading: locationsLoading,
    error: locationsError,
    reload: reloadLocations,
  } = useStockLocations();

  const [brands, setBrands] = useState<BrandItem[]>([]);
  const [bins, setBins] = useState<BinItem[]>([]);
  const [categories, setCategories] = useState<CategoryItem[]>([]);
  const [page, setPage] = useState(initialPage);
  const [pageSize, setPageSize] = useState<number>(initialLimit);
  const [total, setTotal] = useState(0);
  const [lastUpdated, setLastUpdated] = useState<Date>(new Date());
  const [refreshing, setRefreshing] = useState(false);

  // Bulk select mode
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkAction, setBulkAction] = useState<
    "" | "brand" | "status" | "category" | "bin" | "vendor" | "assembly"
  >("");
  const [bulkAssemblyLevel, setBulkAssemblyLevel] = useState<"" | "NONE" | AssemblyLevelValue>("");
  const [bulkVendorId, setBulkVendorId] = useState("");
  const [bulkVendors, setBulkVendors] = useState<Array<{ id: string; name: string; code: string }>>([]);
  const [bulkBrandId, setBulkBrandId] = useState("");
  const [bulkStatus, setBulkStatus] = useState<"ACTIVE" | "INACTIVE">("INACTIVE");
  const [bulkCategoryId, setBulkCategoryId] = useState("");
  const [bulkBinId, setBulkBinId] = useState("");
  const [bulkLoading, setBulkLoading] = useState(false);
  const [bulkMessage, setBulkMessage] = useState("");

  // Cmd+K / Ctrl+K shortcut to focus inventory search
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        searchInputRef.current?.focus();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // Mirror full filter/search/scope/sort/page state into the URL so Back from /stock/[id] or reload restores exact place
  const currentStockUrl = useCallback(() => {
    const sp = new URLSearchParams();
    if (debouncedSearch) sp.set("search", debouncedSearch);
    if (quickFilter !== "ALL") sp.set("quick", quickFilter);
    if (selectedBrand) sp.set("brandId", selectedBrand);
    if (selectedCategory) sp.set("categoryId", selectedCategory);
    if (selectedStore) sp.set("storeId", selectedStore);
    if (selectedWarehouse) {
      sp.set("warehouseId", selectedWarehouse);
      if (selectedBin) sp.set("binId", selectedBin);
    }
    if (sort.sortBy !== DEFAULT_STOCK_SORT.sortBy || sort.sortOrder !== DEFAULT_STOCK_SORT.sortOrder) {
      sp.set("sort", sort.sortBy);
      sp.set("dir", sort.sortOrder);
    }
    if (page > 1) sp.set("page", String(page));
    if (pageSize !== 25) sp.set("limit", String(pageSize));
    const qs = sp.toString();
    return qs ? `/stock?${qs}` : "/stock";
  }, [
    debouncedSearch,
    quickFilter,
    selectedBrand,
    selectedCategory,
    selectedStore,
    selectedWarehouse,
    selectedBin,
    sort,
    page,
    pageSize,
  ]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const nextHref = currentStockUrl();
    const cur = `${window.location.pathname}${window.location.search}`;
    if (cur !== nextHref) {
      window.history.replaceState(null, "", nextHref);
    }
  }, [currentStockUrl]);

  function changeSort(key: StockSortKey) {
    setSort((prev) =>
      prev.sortBy === key
        ? { sortBy: key, sortOrder: prev.sortOrder === "asc" ? "desc" : "asc" }
        : { sortBy: key, sortOrder: key === "name" ? "asc" : "desc" }
    );
  }

  function toggleSelect(id: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function selectAll() {
    setSelectedIds(new Set(filtered.map((p) => p.id)));
  }

  function deselectAll() {
    setSelectedIds(new Set());
  }

  function exitSelectMode() {
    setSelectMode(false);
    setSelectedIds(new Set());
    setBulkAction("");
    setBulkVendorId("");
    setBulkMessage("");
  }

  async function handleBulkApply() {
    if (selectedIds.size === 0) return;
    setBulkLoading(true);
    setBulkMessage("");
    try {
      const body: Record<string, unknown> = { productIds: Array.from(selectedIds) };
      if (bulkAction === "brand" && bulkBrandId) body.brandId = bulkBrandId;
      if (bulkAction === "status") body.status = bulkStatus;
      if (bulkAction === "category" && bulkCategoryId) body.categoryId = bulkCategoryId;
      if (bulkAction === "bin" && bulkBinId) body.binId = bulkBinId;
      if (bulkAction === "vendor") body.reorderVendorId = bulkVendorId || null;
      if (bulkAction === "assembly" && bulkAssemblyLevel) {
        body.assemblyLevel = bulkAssemblyLevel === "NONE" ? null : bulkAssemblyLevel;
      }

      const data = await apiFetch<{ updated: number }>("/api/products/bulk", {
        method: "POST",
        json: body,
      });

      log.info("bulk assign applied", { field: bulkAction, selected: selectedIds.size, updated: data.updated });
      reloadLocations();
      setBulkMessage(`Updated ${data.updated} products`);
      exitSelectMode();
      setPage(1);
      fetchProducts(1);
    } catch (e) {
      const message = e instanceof Error ? e.message : "Failed";
      log.error("bulk assign failed", { field: bulkAction, selected: selectedIds.size, message });
      setBulkMessage(message);
    } finally {
      setBulkLoading(false);
    }
  }

  const reloadMasterData = useCallback(() => {
    void Promise.all([
      apiTry<BrandItem[]>("/api/brands"),
      apiTry<BinItem[]>("/api/bins"),
      apiTry<CategoryItem[]>("/api/categories"),
    ]).then(([brandsRes, binsRes, catsRes]) => {
      if (brandsRes.data) setBrands(brandsRes.data);
      else log.warn("brand list unavailable", { message: brandsRes.error });
      if (binsRes.data) setBins(binsRes.data);
      else log.warn("bin list unavailable", { message: binsRes.error });
      if (catsRes.data) setCategories(catsRes.data);
      else log.warn("category list unavailable", { message: catsRes.error });
    });
  }, []);

  useEffect(() => {
    reloadMasterData();
  }, [reloadMasterData]);

  useEffect(() => {
    if (bulkAction !== "vendor" || bulkVendors.length > 0) return;
    apiTry<Array<{ id: string; name: string; code: string }>>("/api/vendors?limit=500").then(
      ({ data, error }) => {
        if (data) setBulkVendors(data);
        else {
          log.warn("bulk vendor list unavailable", { message: error });
          setBulkMessage("Could not load vendors");
        }
      }
    );
  }, [bulkAction, bulkVendors.length]);

  const scopedLocation = selectedWarehouse
    ? locationStores.flatMap((s) => s.warehouses).find((w) => w.id === selectedWarehouse) ?? null
    : null;
  const warehouseStoreId = selectedWarehouse
    ? locationStores.find((s) => s.warehouses.some((w) => w.id === selectedWarehouse))?.id ?? ""
    : "";
  const effectiveStoreId = selectedStore || warehouseStoreId;
  const scopedStore = effectiveStoreId ? locationStores.find((s) => s.id === effectiveStoreId) ?? null : null;
  const scopedBin =
    scopedLocation && selectedBin && selectedBin !== "none"
      ? scopedLocation.bins.find((b) => b.id === selectedBin) ?? null
      : null;

  const catalogFilterCount = [selectedBrand, selectedCategory].filter(Boolean).length;
  const hasScope = Boolean(effectiveStoreId || selectedWarehouse || selectedBin);

  const scopeStale =
    !locationsLoading &&
    !locationsError &&
    ((selectedStore !== "" && !scopedStore) ||
      (selectedWarehouse !== "" && !scopedLocation) ||
      (scopedLocation !== null &&
        scopedStore !== null &&
        !scopedStore.warehouses.some((w) => w.id === scopedLocation.id)) ||
      (scopedLocation !== null && selectedBin !== "" && selectedBin !== "none" && !scopedBin));

  const scopeLabel = scopedBin
    ? `${scopedLocation?.name} › ${scopedBin.code}`
    : scopedLocation && selectedBin === "none"
      ? `${scopedLocation.name} › No bin`
      : scopedLocation
        ? scopedLocation.name
        : scopedStore
          ? `${scopedStore.name} · all warehouses`
          : null;

  const scopeCaption = scopeStale
    ? "Selected store, warehouse, or bin no longer exists — reset scope."
    : scopedBin
      ? `Quantities shown for ${scopeLabel}`
      : scopedLocation && selectedBin === "none"
        ? `Quantities shown for ${scopedLocation.name} (unbinned stock)`
        : scopedLocation
          ? `Quantities shown for ${scopedLocation.name}`
          : scopedStore
            ? `Quantities shown for ${scopedStore.name}`
            : "Stock quantities shown for this scope";

  function changeScope(store: string, warehouse: string, bin: string) {
    setSelectedStore(store);
    setSelectedWarehouse(warehouse);
    setSelectedBin(bin);
    setPage(1);
    log.debug("stock scope changed", { store: store || null, warehouse: warehouse || null, bin: bin || null });
  }

  const buildParams = useCallback(
    (pageNum: number, withCounts = false) => {
      const params = new URLSearchParams({
        limit: String(pageSize),
        page: String(pageNum),
        sortBy: sort.sortBy,
        sortOrder: sort.sortOrder,
      });
      if (withCounts) params.set("includeCounts", "1");
      if (debouncedSearch) params.set("search", debouncedSearch);
      params.set("status", "ACTIVE");
      if (quickFilter === "IN_STOCK") {
        params.set("minStock", "1");
      } else if (quickFilter === "NO_STOCK") {
        params.set("maxStock", "0");
      } else if (quickFilter === "NEEDS_DETAILS") {
        params.set("needsDetails", "true");
      } else if (quickFilter === "NO_ASSEMBLY") {
        params.set("condition", "no-assembly");
      } else if (quickFilter === "LOW_STOCK") {
        params.set("lowStock", "1");
      }
      if (selectedBrand) params.set("brandId", selectedBrand);
      if (selectedCategory) params.set("categoryId", selectedCategory);
      if (selectedWarehouse) {
        params.set("warehouseId", selectedWarehouse);
        if (selectedBin) params.set("binId", selectedBin);
      } else if (selectedStore) {
        params.set("storeId", selectedStore);
      }
      return params;
    },
    [
      debouncedSearch,
      quickFilter,
      selectedBrand,
      selectedCategory,
      selectedStore,
      selectedWarehouse,
      selectedBin,
      sort,
      pageSize,
    ]
  );

  const fetchProducts = useCallback(
    (pageNum: number, silent = false) => {
      if (!silent) setLoading(true);
      else setRefreshing(true);

      const load = (n: number, steppedBack: boolean): Promise<void> =>
        apiFetchEnvelope<ProductItem[]>(`/api/products?${buildParams(n, true)}`).then((res) => {
          const count = res.pagination?.total || 0;
          const lastPage = Math.max(1, Math.ceil(count / pageSize));
          if (!steppedBack && res.data.length === 0 && n > lastPage) {
            setPage(lastPage);
            return load(lastPage, true);
          }
          setProducts(res.data);
          setTotal(count);
          if (res.counts) {
            setTabCounts({
              all: res.counts.all ?? count,
              inStock: res.counts.inStock ?? 0,
              lowStock: res.counts.lowStock ?? 0,
              outOfStock: res.counts.outOfStock ?? 0,
              needsDetails: res.counts.needsDetails ?? 0,
            });
          }
          // Sync inspected product row if open
          setInspectedProduct((prev) => {
            if (!prev) return null;
            return res.data.find((r) => r.id === prev.id) ?? prev;
          });
          setLastUpdated(new Date());
          setDataError(null);
        });

      load(pageNum, false)
        .catch((e) => {
          log.error("product list failed", {
            page: pageNum,
            message: e instanceof Error ? e.message : String(e),
          });
          if (typeof navigator !== "undefined" && !navigator.onLine) {
            setDataError("You're offline. Check your connection and retry.");
          } else {
            setDataError(e instanceof Error ? e.message : "Failed to load data. Tap retry.");
          }
        })
        .finally(() => {
          setLoading(false);
          setRefreshing(false);
        });
    },
    [buildParams, pageSize]
  );

  const filterKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const filterKey = JSON.stringify({
      debouncedSearch,
      quickFilter,
      selectedBrand,
      selectedCategory,
      selectedStore,
      selectedWarehouse,
      selectedBin,
      sort,
      pageSize,
    });
    const isInitial = filterKeyRef.current === null;
    const changed = filterKeyRef.current !== null && filterKeyRef.current !== filterKey;
    filterKeyRef.current = filterKey;

    if (changed) {
      setPage(1);
      fetchProducts(1);
    } else if (isInitial) {
      fetchProducts(initialPage);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetchProducts]);

  async function setProductStatus(p: ProductItem, status: "ACTIVE" | "INACTIVE") {
    setRowBusy(p.id);
    try {
      const res = await apiFetch<{ message: string }>(`/api/products/${p.id}`, {
        method: "PATCH",
        json: { status },
      });
      log.info("product status changed", { productId: p.id, status });
      setRowOutcome({ ok: true, name: p.name, message: res.message });
      fetchProducts(page);
      reloadLocations();
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Could not update the product";
      log.error("product status change failed", { productId: p.id, message: msg });
      setRowOutcome({ ok: false, name: p.name, message: msg });
    } finally {
      setRowBusy(null);
    }
  }

  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  function goToPage(next: number) {
    if (next < 1 || next > totalPages || next === page) return;
    setPage(next);
    fetchProducts(next);
    if (typeof window !== "undefined") window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function pageWindow(): number[] {
    const from = Math.max(1, Math.min(page - 2, totalPages - 4));
    const to = Math.min(totalPages, from + 4);
    return Array.from({ length: to - from + 1 }, (_, i) => from + i);
  }

  function clearCatalogFilters() {
    setSelectedBrand("");
    setSelectedCategory("");
    setPage(1);
  }

  function applyReorderSaved(updated: ReorderSaved) {
    setProducts((prev) =>
      prev.map((p) =>
        p.id === updated.id
          ? {
              ...p,
              reorderLevel: updated.reorderLevel,
              reorderQty: updated.reorderQty,
              reorderVendorId: updated.reorderVendorId,
            }
          : p
      )
    );
  }

  function applyAssemblyLevelSaved(updated: AssemblyLevelSaved) {
    setProducts((prev) =>
      prev.map((p) => (p.id === updated.id ? { ...p, assemblyLevel: updated.assemblyLevel } : p))
    );
  }

  function applyStockAdded(done: AddStockDone) {
    const isReduce = done.mode === "reduce";
    const changed = isReduce ? (done.reduced ?? Math.abs(done.delta ?? 0)) : done.added;
    setNotice({
      tone: "success",
      text: done.duplicate
        ? `Already updated — ${done.productName} is now ${fmt(done.newStock)}`
        : isReduce
          ? `Reduced ${fmt(changed)} from ${done.productName} — now ${fmt(done.newStock)} · bin ${done.binCode}`
          : `Added ${fmt(changed)} to ${done.productName} — now ${fmt(done.newStock)} · bin ${done.binCode}`,
    });
    fetchProducts(page, true);
    reloadLocations();
  }

  function visibleRows(rows: ProductItem[]) {
    return debouncedSearch
      ? rows.filter((p) =>
          fuzzySearchFields(debouncedSearch, [p.name, p.sku, p.brand?.name, p.category?.name])
        )
      : rows;
  }

  const filtered = visibleRows(products);

  async function exportAll(format: "excel" | "pdf") {
    setExportMenuOpen(false);
    setMobileUtilsOpen(false);
    if (exporting) return;
    setExporting(true);
    setNotice({ tone: "info", text: "Preparing the export…" });
    const started = Date.now();
    try {
      const rows: ProductItem[] = [];
      let matched = 0;
      for (let pageNum = 1; rows.length < EXPORT_MAX_ROWS; pageNum++) {
        const params = buildParams(pageNum, false);
        params.set("limit", String(EXPORT_PAGE_SIZE));
        const res = await apiFetchEnvelope<ProductItem[]>(`/api/products?${params}`);
        matched = res.pagination?.total ?? rows.length + res.data.length;
        rows.push(...res.data);
        if (res.data.length < EXPORT_PAGE_SIZE || rows.length >= matched) break;
        setNotice({
          tone: "info",
          text: `Preparing the export — ${fmt(rows.length)} of ${fmt(Math.min(matched, EXPORT_MAX_ROWS))} products…`,
        });
      }
      const data = visibleRows(rows.slice(0, EXPORT_MAX_ROWS));
      if (data.length === 0) {
        setNotice({ tone: "info", text: "Nothing to export — no products match these filters." });
        return;
      }
      const records = data as unknown as Record<string, unknown>[];
      const fileName = scopeLabel
        ? `stock-${scopeLabel.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")}`
        : "stock-inventory";
      const title = scopeLabel ? `Stock — ${scopeLabel}` : "Stock Inventory";
      if (format === "excel") await exportToExcel(records, STOCK_COLUMNS, fileName);
      else await exportToPDF(title, records, STOCK_COLUMNS, fileName);
      const truncated = matched > EXPORT_MAX_ROWS;
      log.info("stock export finished", {
        format,
        rows: data.length,
        matched,
        truncated,
        ms: Date.now() - started,
      });
      setNotice(
        truncated
          ? {
              tone: "info",
              text: `Exported the first ${fmt(EXPORT_MAX_ROWS)} of ${fmt(matched)} products — narrow filters to export the rest.`,
            }
          : {
              tone: "success",
              text: `Exported ${fmt(data.length)} product${data.length === 1 ? "" : "s"}.`,
            }
      );
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      log.error("stock export failed", { format, message });
      setNotice({ tone: "error", text: `Export failed — ${message}` });
    } finally {
      setExporting(false);
    }
  }

  const secondsAgo = Math.max(0, Math.round((Date.now() - lastUpdated.getTime()) / 1000));
  const returnToEncoded = encodeURIComponent(currentStockUrl());
  const detailHrefFor = useCallback(
    (p: StockProduct) => `/stock/${p.id}?returnTo=${returnToEncoded}`,
    [returnToEncoded]
  );

  const rowCtx: StockRowContext = {
    showCost,
    selectMode,
    selectedIds,
    onToggleSelect: toggleSelect,
    inspectedId: inspectedProduct?.id ?? null,
    onInspect: (p) => setInspectedProduct((prev) => (prev?.id === p.id ? null : p)),
    hrefFor: detailHrefFor,
    busyId: rowBusy,
    mayReorder,
    mayAssemblyLevel,
    mayDeactivate,
    mayAddStock,
    onAddStock: (p) => setAddTarget({ id: p.id, name: p.name, sku: p.sku }),
    onReorder: (p) => setReorderTarget(p),
    onAssemblyLevel: (p) =>
      setLevelTarget({
        id: p.id,
        name: p.name,
        sku: p.sku,
        assemblyLevel: p.assemblyLevel ?? null,
      }),
    onSetStatus: (p, status) => {
      void setProductStatus(p, status);
    },
    onPrintLabels: (p) => {
      setLabelSheetTarget({
        productId: p.id,
        warehouseId: selectedWarehouse || undefined,
        binId: selectedBin && selectedBin !== "none" ? selectedBin : undefined,
        heading: `${p.sku} · ${p.name}${scopeLabel ? ` (${scopeLabel})` : ""}`,
      });
    },
  };

  const showNeedsDetailsBanner =
    !needsDetailsBannerDismissed &&
    !selectMode &&
    quickFilter !== "NEEDS_DETAILS" &&
    (tabCounts?.needsDetails ?? 0) > 0;

  const secondaryFilterActive =
    quickFilter === "NEEDS_DETAILS" || quickFilter === "NO_ASSEMBLY";

  return (
    <div className="space-y-3 pb-4">
      {/* 1. Top Heading + Needs-Details Compact Notice */}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h1 className="text-xl font-bold tracking-tight text-slate-900 text-balance">
            {selectMode ? `${selectedIds.size} selected` : "Stock & inventory"}
          </h1>
          <p className="text-xs sm:text-sm text-slate-500">
            Find a product, check its quantity, and locate it.
          </p>
        </div>

        <div className="flex items-center gap-2">
          {showNeedsDetailsBanner && (
            <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-blue-50/90 border border-blue-200/80 text-xs text-slate-900 shadow-2xs">
              <Info className="h-3.5 w-3.5 text-red-600 shrink-0" aria-hidden="true" />
              <span>
                <strong className="font-semibold tabular-nums">
                  {fmt(tabCounts!.needsDetails)}
                </strong>{" "}
                {tabCounts!.needsDetails === 1 ? "product needs" : "products need"} details
              </span>
              <span className="text-slate-300" aria-hidden="true">·</span>
              <button
                type="button"
                onClick={() => setQuickFilter("NEEDS_DETAILS")}
                className="font-semibold underline hover:text-blue-700 cursor-pointer"
              >
                Review
              </button>
              <button
                type="button"
                aria-label="Dismiss needs details notice"
                onClick={() => setNeedsDetailsBannerDismissed(true)}
                className="p-0.5 rounded text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          )}

          {selectMode && (
            <button
              type="button"
              onClick={exitSelectMode}
              className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-[#14243b] text-white hover:bg-[#1e3352] cursor-pointer"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Cancel selection</span>
            </button>
          )}
        </div>
      </div>

      {/* 2. Persistent Active Scope Bar (Store › Warehouse › Bin) */}
      <section
        aria-label="Inventory location scope"
        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-white px-3 py-2 shadow-2xs"
      >
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
            Active Scope
          </span>
          <span className="text-slate-300 hidden sm:inline" aria-hidden="true">|</span>

          {/* Store Selector */}
          <div className="relative inline-flex items-center">
            <Store className="h-3.5 w-3.5 text-slate-500 absolute left-2.5 pointer-events-none" aria-hidden="true" />
            <select
              aria-label="Scope by store"
              value={effectiveStoreId}
              disabled={locationsLoading || !!locationsError}
              onChange={(e) => changeScope(e.target.value, "", "")}
              className="min-h-[36px] pl-7 pr-6 py-1 rounded-lg bg-slate-100 hover:bg-slate-200/70 text-xs font-semibold text-slate-900 focus-visible:outline-2 focus-visible:outline-blue-600 cursor-pointer disabled:opacity-50"
            >
              <option value="">
                {locationsLoading ? "Loading stores…" : `All stores (${locationStores.length})`}
              </option>
              {locationStores.map((st) => (
                <option key={st.id} value={st.id}>
                  {st.name}
                </option>
              ))}
            </select>
          </div>

          <span className="text-slate-300" aria-hidden="true">&gt;</span>

          {/* Warehouse Selector */}
          <div className="relative inline-flex items-center">
            <WarehouseIcon className="h-3.5 w-3.5 text-slate-500 absolute left-2.5 pointer-events-none" aria-hidden="true" />
            <select
              aria-label="Scope by warehouse"
              value={selectedWarehouse}
              disabled={!scopedStore}
              onChange={(e) => changeScope(effectiveStoreId, e.target.value, "")}
              className="min-h-[36px] pl-7 pr-6 py-1 rounded-lg bg-slate-100 hover:bg-slate-200/70 text-xs font-semibold text-slate-900 focus-visible:outline-2 focus-visible:outline-blue-600 cursor-pointer disabled:opacity-50"
            >
              <option value="">
                {scopedStore
                  ? `All warehouses (${scopedStore.warehouses.length})`
                  : "All warehouses"}
              </option>
              {(scopedStore?.warehouses ?? []).map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name} ({WAREHOUSE_KIND_LABEL[w.kind]})
                </option>
              ))}
            </select>
          </div>

          <span className="text-slate-300" aria-hidden="true">&gt;</span>

          {/* Bin Selector */}
          <div className="relative inline-flex items-center">
            <Grid className="h-3.5 w-3.5 text-slate-500 absolute left-2.5 pointer-events-none" aria-hidden="true" />
            <select
              aria-label="Scope by bin"
              value={selectedBin}
              disabled={!scopedLocation}
              onChange={(e) => changeScope(effectiveStoreId, selectedWarehouse, e.target.value)}
              className="min-h-[36px] pl-7 pr-6 py-1 rounded-lg bg-slate-100 hover:bg-slate-200/70 text-xs font-semibold text-slate-900 focus-visible:outline-2 focus-visible:outline-blue-600 cursor-pointer disabled:opacity-50"
            >
              <option value="">
                {scopedLocation ? `All bins (${scopedLocation.bins.length})` : "All bins"}
              </option>
              {scopedLocation && scopedLocation.noBin.items > 0 && (
                <option value="none">No bin ({fmt(scopedLocation.noBin.items)} items)</option>
              )}
              {(scopedLocation?.bins ?? []).map((b) => (
                <option key={b.id} value={b.id}>
                  {b.code}
                  {b.name && b.name !== b.code ? ` · ${b.name}` : ""} ({fmt(b.items)})
                </option>
              ))}
            </select>
          </div>

          {hasScope && (
            <button
              type="button"
              onClick={() => changeScope("", "", "")}
              className="ml-1 text-[11px] font-semibold uppercase tracking-wider text-red-600 hover:underline cursor-pointer"
            >
              Reset scope
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {scopedBin && (
            <div className="flex items-center gap-1.5">
              {scopedBin.items > 0 && (
                <button
                  type="button"
                  onClick={() =>
                    setLabelSheetTarget({
                      binId: scopedBin.id,
                      heading: `Bin ${scopedBin.code} · ${scopedLocation?.name ?? ""}`,
                    })
                  }
                  className="min-h-[34px] px-3 rounded-lg bg-[#185ad8] hover:bg-[#1047b3] text-white text-xs font-semibold inline-flex items-center gap-1.5 shadow-2xs transition-colors cursor-pointer"
                >
                  <Printer className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Print Bin Cycles ({fmt(scopedBin.items)})</span>
                </button>
              )}
              <button
                type="button"
                onClick={() =>
                  setBinStickerTarget({
                    binId: scopedBin.id,
                    heading: `Bin ${scopedBin.code} · ${scopedLocation?.name ?? ""}`,
                  })
                }
                title="Print 100×50 rack barcode sticker for this bin"
                className="min-h-[34px] px-2.5 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-700 text-xs font-semibold inline-flex items-center gap-1 transition-colors cursor-pointer"
              >
                <QrCode className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
                <span>Bin Sticker</span>
              </button>
            </div>
          )}

          <div className="flex items-center gap-1.5 text-[11px]">
            <span
              className={`w-1.5 h-1.5 rounded-full ${
                scopeStale ? "bg-red-600" : hasScope ? "bg-blue-600" : "bg-slate-400"
              }`}
              aria-hidden="true"
            />
            <span className={scopeStale ? "text-red-600 font-medium" : "text-slate-500"}>
              {scopeCaption}
            </span>
          </div>
        </div>
      </section>

      {/* Bulk & Data Error Banners */}
      {bulkMessage && (
        <div className="flex items-center justify-between bg-green-50 border border-green-200 rounded-lg p-2.5">
          <span className="text-xs text-green-700 font-medium">{bulkMessage}</span>
          <button
            type="button"
            aria-label="Dismiss bulk update message"
            onClick={() => setBulkMessage("")}
            className="text-green-600 p-1"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {dataError && (
        <ErrorBanner
          message={dataError}
          type={typeof navigator !== "undefined" && !navigator.onLine ? "offline" : "error"}
          onRetry={() => {
            setDataError(null);
            fetchProducts(page);
          }}
          onDismiss={() => setDataError(null)}
        />
      )}

      {/* 3. Search + Segmented Views + Utilities Row */}
      <search className="flex flex-col lg:flex-row lg:flex-wrap lg:items-center justify-between gap-2.5">
        {/* Search Input */}
        <div className="relative min-w-[260px] flex-1 max-w-xl">
          <label htmlFor={searchInputId} className="sr-only">
            Search inventory by product name, SKU, brand, or category
          </label>
          <Search
            className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400 pointer-events-none"
            aria-hidden="true"
          />
          <Input
            ref={searchInputRef}
            id={searchInputId}
            name="search"
            type="search"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            placeholder="Search inventory: Product name, SKU, brand, category"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="h-10 pl-9 pr-14 bg-white border-slate-200 rounded-lg text-sm shadow-2xs"
          />
          {search ? (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => setSearch("")}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          ) : (
            <kbd className="hidden sm:inline-block absolute right-2.5 top-1/2 -translate-y-1/2 px-1.5 py-0.5 rounded bg-slate-100 border border-slate-200 text-[10px] font-semibold text-slate-500 pointer-events-none">
              ⌘K
            </kbd>
          )}
        </div>

        {/* Desktop Views & Utilities */}
        {!selectMode && (
          <div className="hidden lg:flex items-center gap-2 flex-wrap">
            {/* Segmented Related Views (<nav>, not tablist per modern-web-guidance `tabs`) */}
            <nav
              aria-label="Inventory views"
              className="inline-flex items-center p-0.5 rounded-lg bg-slate-100 border border-slate-200/80 text-xs"
            >
              <span
                aria-current="page"
                className="px-2.5 py-1.5 rounded-md bg-white text-slate-900 font-semibold shadow-2xs"
              >
                Products
              </span>
              <Link
                href="/stock/by-bin"
                className="px-2.5 py-1.5 rounded-md text-slate-600 hover:text-slate-900 font-medium transition-colors"
              >
                By location
              </Link>
              <Link
                href="/stock/by-store"
                className="px-2.5 py-1.5 rounded-md text-slate-600 hover:text-slate-900 font-medium transition-colors"
              >
                By store
              </Link>
              <Link
                href="/stock/condition"
                className="px-2.5 py-1.5 rounded-md text-slate-600 hover:text-slate-900 font-medium transition-colors"
              >
                Condition
              </Link>
            </nav>

            <div className="h-6 w-px bg-slate-200" aria-hidden="true" />

            {/* Brand / Category Filters Toggle */}
            <button
              type="button"
              onClick={() => setShowFilters((v) => !v)}
              aria-expanded={showFilters}
              className={`h-10 px-3 inline-flex items-center gap-1.5 rounded-lg border text-xs font-semibold transition-colors cursor-pointer ${
                showFilters || catalogFilterCount > 0
                  ? "bg-[#185ad8] text-white border-[#185ad8]"
                  : "bg-white text-[#18283e] border-[#dce3ed] hover:bg-[#f0f4fa] shadow-2xs"
              }`}
            >
              <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Filters{catalogFilterCount > 0 ? ` (${catalogFilterCount})` : ""}</span>
            </button>

            {/* Bulk Select */}
            {canBulkEdit && (
              <button
                type="button"
                onClick={() => {
                  setInspectedProduct(null);
                  setSelectMode(true);
                }}
                className="h-10 px-3 inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-800 shadow-2xs transition-colors cursor-pointer"
              >
                <CheckSquare className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Select</span>
              </button>
            )}

            {/* Export Menu */}
            <div className="relative">
              <button
                type="button"
                disabled={exporting}
                aria-expanded={exportMenuOpen}
                aria-haspopup="menu"
                onClick={() => setExportMenuOpen((v) => !v)}
                className="h-10 px-3.5 inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-800 shadow-2xs transition-colors cursor-pointer disabled:opacity-50"
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Export</span>
                <ChevronDown className="h-3 w-3 text-slate-400" aria-hidden="true" />
              </button>
              {exportMenuOpen && (
                <>
                  <div
                    className="fixed inset-0 z-30"
                    onClick={() => setExportMenuOpen(false)}
                    aria-hidden="true"
                  />
                  <div
                    role="menu"
                    className="absolute right-0 mt-1 w-40 rounded-lg border border-slate-200 bg-white py-1 shadow-md z-40 text-xs"
                  >
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => void exportAll("excel")}
                      className="w-full px-3 py-2 text-left font-medium text-slate-800 hover:bg-slate-50 cursor-pointer"
                    >
                      Export Excel (.xlsx)
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => void exportAll("pdf")}
                      className="w-full px-3 py-2 text-left font-medium text-slate-800 hover:bg-slate-50 cursor-pointer"
                    >
                      Export PDF (.pdf)
                    </button>
                  </div>
                </>
              )}
            </div>

            {/* Import from Zoho */}
            {mayFetchZoho && (
              <button
                type="button"
                onClick={() => setIsZohoSheetOpen(true)}
                className="h-10 px-3.5 inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-900 shadow-2xs transition-colors cursor-pointer"
              >
                <Cloud className="h-3.5 w-3.5 text-blue-600" aria-hidden="true" />
                <span>Import from Zoho</span>
              </button>
            )}
          </div>
        )}

        {/* Mobile Compact Controls Row (View selector + Filters + More utilities) */}
        {!selectMode && (
          <div className="flex lg:hidden items-center gap-2">
            <select
              aria-label="Switch inventory view"
              defaultValue="/stock"
              onChange={(e) => {
                if (e.target.value !== "/stock") window.location.href = e.target.value;
              }}
              className="h-11 flex-1 px-3 py-2 rounded-lg border border-slate-200 bg-white text-xs font-semibold text-slate-900 shadow-2xs"
            >
              <option value="/stock">View: Products</option>
              <option value="/stock/by-bin">View: By location</option>
              <option value="/stock/by-store">View: By store</option>
              <option value="/stock/condition">View: Condition</option>
            </select>

            <button
              type="button"
              onClick={() => setShowFilters((v) => !v)}
              aria-expanded={showFilters}
              className={`min-h-[44px] px-3.5 inline-flex items-center gap-1.5 rounded-lg border text-xs font-semibold shadow-2xs transition-colors ${
                showFilters || catalogFilterCount > 0
                  ? "bg-[#185ad8] text-white border-[#185ad8]"
                  : "bg-white text-slate-900 border-slate-200"
              }`}
            >
              <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Filters ({catalogFilterCount})</span>
            </button>

            <div className="relative">
              <button
                type="button"
                aria-label="More inventory utilities"
                aria-expanded={mobileUtilsOpen}
                onClick={() => setMobileUtilsOpen((v) => !v)}
                className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-800 shadow-2xs"
              >
                <MoreHorizontal className="h-4.5 w-4.5" aria-hidden="true" />
              </button>
              {mobileUtilsOpen && (
                <>
                  <div
                    className="fixed inset-0 z-30"
                    onClick={() => setMobileUtilsOpen(false)}
                    aria-hidden="true"
                  />
                  <div
                    role="menu"
                    className="absolute right-0 mt-1 w-48 rounded-xl border border-slate-200 bg-white py-1.5 shadow-lg z-40 text-xs"
                  >
                    {mayFetchZoho && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setMobileUtilsOpen(false);
                          setIsZohoSheetOpen(true);
                        }}
                        className="w-full min-h-[40px] px-3.5 py-2 text-left font-semibold text-slate-900 hover:bg-slate-50 flex items-center gap-2"
                      >
                        <Cloud className="h-4 w-4 text-blue-600" aria-hidden="true" />
                        <span>Import from Zoho</span>
                      </button>
                    )}
                    {canBulkEdit && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setMobileUtilsOpen(false);
                          setSelectMode(true);
                        }}
                        className="w-full min-h-[40px] px-3.5 py-2 text-left font-medium text-slate-800 hover:bg-slate-50 flex items-center gap-2"
                      >
                        <CheckSquare className="h-4 w-4 text-slate-500" aria-hidden="true" />
                        <span>Bulk select &amp; edit</span>
                      </button>
                    )}
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => void exportAll("excel")}
                      className="w-full min-h-[40px] px-3.5 py-2 text-left font-medium text-slate-800 hover:bg-slate-50 flex items-center gap-2"
                    >
                      <Download className="h-4 w-4 text-slate-500" aria-hidden="true" />
                      <span>Export Excel</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => void exportAll("pdf")}
                      className="w-full min-h-[40px] px-3.5 py-2 text-left font-medium text-slate-800 hover:bg-slate-50 flex items-center gap-2"
                    >
                      <Download className="h-4 w-4 text-slate-500" aria-hidden="true" />
                      <span>Export PDF</span>
                    </button>
                    {canView("categories") && (
                      <Link
                        href="/categories"
                        className="w-full min-h-[40px] px-3.5 py-2 font-medium text-slate-800 hover:bg-slate-50 flex items-center gap-2"
                      >
                        <Layers className="h-4 w-4 text-violet-600" aria-hidden="true" />
                        <span>Categories</span>
                      </Link>
                    )}
                    {canView("brands") && (
                      <Link
                        href="/more/brands"
                        className="w-full min-h-[40px] px-3.5 py-2 font-medium text-slate-800 hover:bg-slate-50 flex items-center gap-2"
                      >
                        <Tags className="h-4 w-4 text-blue-600" aria-hidden="true" />
                        <span>Brands</span>
                      </Link>
                    )}
                  </div>
                </>
              )}
            </div>
          </div>
        )}
      </search>

      {/* Collapsible Category & Brand Filter Panel */}
      {showFilters && (
        <Card className="border-slate-200">
          <CardContent className="p-3 space-y-2.5">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <label
                  htmlFor="stock-filter-category"
                  className="text-[10px] font-semibold text-slate-500 uppercase tracking-wide"
                >
                  Category
                </label>
                <CategoryTreeSelect
                  id="stock-filter-category"
                  className="mt-0.5"
                  categories={categories}
                  value={selectedCategory || null}
                  onChange={(id) => {
                    setSelectedCategory(id ?? "");
                    setPage(1);
                  }}
                  placeholder={`All Categories (${categories.length})`}
                  emptyText="No matching category"
                />
              </div>

              <div>
                <label
                  htmlFor="stock-filter-brand"
                  className="text-[10px] font-semibold text-slate-500 uppercase tracking-wide"
                >
                  Brand
                </label>
                <SearchableSelect
                  id="stock-filter-brand"
                  className="mt-0.5"
                  options={brands.map((b) => ({
                    id: b.id,
                    label: b.name,
                    hint: `${b._count.products} product${b._count.products === 1 ? "" : "s"}`,
                  }))}
                  value={selectedBrand || null}
                  onChange={(id) => {
                    setSelectedBrand(id ?? "");
                    setPage(1);
                  }}
                  placeholder={`All Brands (${brands.length})`}
                  emptyText="No matching brand"
                />
              </div>
            </div>

            {catalogFilterCount > 0 && (
              <button
                type="button"
                onClick={clearCatalogFilters}
                className="text-xs text-red-600 font-semibold hover:underline cursor-pointer"
              >
                Clear category &amp; brand filters
              </button>
            )}
          </CardContent>
        </Card>
      )}

      {/* 4. Counted Product Task Tabs Strip */}
      <div className="flex flex-wrap items-center justify-between gap-y-2">
        <div className="flex items-center gap-1.5 max-w-full">
          <div className="flex items-center gap-1.5 overflow-x-auto scrollbar-hide min-w-0">
            <button
              type="button"
              aria-pressed={quickFilter === "ALL"}
              onClick={() => setQuickFilter("ALL")}
              className={`min-h-[38px] px-3 inline-flex items-center gap-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer shrink-0 ${
                quickFilter === "ALL"
                  ? "bg-[#185ad8] text-white shadow-2xs"
                  : "text-[#526178] hover:bg-[#edf2fa] hover:text-[#18283e]"
              }`}
            >
              <span>All products</span>
              {tabCounts && (
                <span
                  className={`px-1.5 py-0.5 rounded font-mono text-[11px] tabular-nums ${
                    quickFilter === "ALL" ? "bg-white/20 text-white" : "bg-slate-100 text-slate-800"
                  }`}
                >
                  {fmt(tabCounts.all)}
                </span>
              )}
            </button>

            <button
              type="button"
              aria-pressed={quickFilter === "IN_STOCK"}
              onClick={() => setQuickFilter("IN_STOCK")}
              className={`min-h-[38px] px-3 inline-flex items-center gap-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer shrink-0 ${
                quickFilter === "IN_STOCK"
                  ? "bg-[#185ad8] text-white shadow-2xs"
                  : "text-[#526178] hover:bg-[#edf2fa] hover:text-[#18283e]"
              }`}
            >
              <span>In stock</span>
              {tabCounts && (
                <span
                  className={`px-1.5 py-0.5 rounded font-mono text-[11px] tabular-nums ${
                    quickFilter === "IN_STOCK" ? "bg-white/20 text-white" : "bg-slate-100 text-slate-800"
                  }`}
                >
                  {fmt(tabCounts.inStock)}
                </span>
              )}
            </button>

            <button
              type="button"
              aria-pressed={quickFilter === "LOW_STOCK"}
              onClick={() => setQuickFilter("LOW_STOCK")}
              className={`min-h-[38px] px-3 inline-flex items-center gap-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer shrink-0 ${
                quickFilter === "LOW_STOCK"
                  ? "bg-[#185ad8] text-white shadow-2xs"
                  : "text-[#526178] hover:bg-[#edf2fa] hover:text-[#18283e]"
              }`}
            >
              <span className="inline-flex items-center gap-1.5">
                <span className="w-2 h-2 rounded-full bg-amber-500" aria-hidden="true" />
                <span>Low stock (subset)</span>
              </span>
              {tabCounts && (
                <span
                  className={`px-1.5 py-0.5 rounded font-mono text-[11px] font-bold tabular-nums ${
                    quickFilter === "LOW_STOCK"
                      ? "bg-white/20 text-white"
                      : "bg-[#fff6dd] text-[#865400]"
                  }`}
                >
                  {fmt(tabCounts.lowStock)}
                </span>
              )}
            </button>

            <button
              type="button"
              aria-pressed={quickFilter === "NO_STOCK"}
              onClick={() => setQuickFilter("NO_STOCK")}
              className={`min-h-[38px] px-3 inline-flex items-center gap-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer shrink-0 ${
                quickFilter === "NO_STOCK"
                  ? "bg-[#185ad8] text-white shadow-2xs"
                  : "text-[#526178] hover:bg-[#edf2fa] hover:text-[#18283e]"
              }`}
            >
              <span>Out of stock</span>
              {tabCounts && (
                <span
                  className={`px-1.5 py-0.5 rounded font-mono text-[11px] tabular-nums ${
                    quickFilter === "NO_STOCK" ? "bg-white/20 text-white" : "bg-slate-100 text-slate-800"
                  }`}
                >
                  {fmt(tabCounts.outOfStock)}
                </span>
              )}
            </button>
          </div>

          {/* More views menu kept outside overflow-x-auto so its dropdown never clips vertically */}
          <div className="relative inline-block shrink-0">
            <button
              type="button"
              aria-expanded={moreViewsOpen}
              aria-haspopup="menu"
              onClick={() => setMoreViewsOpen((v) => !v)}
              className={`min-h-[38px] px-2.5 inline-flex items-center gap-1 rounded-lg text-xs font-semibold transition-colors cursor-pointer ${
                secondaryFilterActive
                  ? "bg-[#185ad8] text-white"
                  : "text-[#526178] hover:bg-[#edf2fa] hover:text-[#18283e]"
              }`}
            >
              <span>
                {quickFilter === "NEEDS_DETAILS"
                  ? "Needs details"
                  : quickFilter === "NO_ASSEMBLY"
                    ? "No assembly"
                    : "More views"}
              </span>
              <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
            {moreViewsOpen && (
              <>
                <div
                  className="fixed inset-0 z-30"
                  onClick={() => setMoreViewsOpen(false)}
                  aria-hidden="true"
                />
                <div
                  role="menu"
                  className="absolute left-0 mt-1 w-52 rounded-xl border border-slate-200 bg-white py-1.5 shadow-lg z-40 text-xs"
                >
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setQuickFilter("NEEDS_DETAILS");
                      setMoreViewsOpen(false);
                    }}
                    className="w-full px-3 py-2 text-left font-medium text-slate-800 hover:bg-slate-50 flex items-center justify-between cursor-pointer"
                  >
                    <span>Needs details</span>
                    {tabCounts && (
                      <span className="px-1.5 py-0.5 rounded bg-slate-100 font-mono text-[11px] tabular-nums">
                        {fmt(tabCounts.needsDetails)}
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setQuickFilter("NO_ASSEMBLY");
                      setMoreViewsOpen(false);
                    }}
                    className="w-full px-3 py-2 text-left font-medium text-slate-800 hover:bg-slate-50 cursor-pointer"
                  >
                    No assembly required
                  </button>
                  {(canView("categories") || canView("brands")) && (
                    <div className="my-1 border-t border-slate-100" />
                  )}
                  {canView("categories") && (
                    <Link
                      href="/categories"
                      className="w-full px-3 py-2 text-slate-700 hover:bg-slate-50 flex items-center gap-2 font-medium"
                    >
                      <Layers className="h-3.5 w-3.5 text-violet-600" aria-hidden="true" />
                      <span>Manage Categories</span>
                    </Link>
                  )}
                  {canView("brands") && (
                    <Link
                      href="/more/brands"
                      className="w-full px-3 py-2 text-slate-700 hover:bg-slate-50 flex items-center gap-2 font-medium"
                    >
                      <Tags className="h-3.5 w-3.5 text-blue-600" aria-hidden="true" />
                      <span>Manage Brands</span>
                    </Link>
                  )}
                </div>
              </>
            )}
          </div>
        </div>

        <p className="text-[11px] text-slate-500 italic">
          {tabCounts
            ? `In stock count (${fmt(tabCounts.inStock)}) includes low stock items. Counts represent catalogue items.`
            : "Counts represent unique product catalogue items."}
        </p>
      </div>

      {/* Contextual Explanations for Secondary Queues */}
      {quickFilter === "NEEDS_DETAILS" && !loading && (
        <p className="text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded-lg px-3 py-2 flex items-start gap-2">
          <Package className="h-4 w-4 shrink-0 mt-0.5 text-slate-500" aria-hidden="true" />
          <span>
            {fmt(total)} product{total === 1 ? "" : "s"} missing a real brand, category, or shelf bin.
            {canBulkEdit
              ? " Use Select to assign brand, category, or bin in one batch."
              : ""}
          </span>
        </p>
      )}

      {quickFilter === "NO_ASSEMBLY" && !loading && (
        <p className="text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded-lg px-3 py-2 flex items-start gap-2">
          <Package className="h-4 w-4 shrink-0 mt-0.5 text-slate-500" aria-hidden="true" />
          <span>
            Products holding items stored in non-assemblable bins — excluded from the Assembly Line.
          </span>
        </p>
      )}

      {/* One-line Notice Banner (Stock Added / Export Progress) */}
      {notice && (
        <div
          role={notice.tone === "error" ? "alert" : "status"}
          className={`flex items-center justify-between gap-2 rounded-lg border px-3 py-2 ${
            notice.tone === "success"
              ? "bg-green-50 border-green-200 text-green-800"
              : notice.tone === "error"
                ? "bg-red-50 border-red-200 text-red-700"
                : "bg-blue-50 border-blue-200 text-blue-800"
          }`}
        >
          <span className="text-xs font-medium break-words min-w-0 flex items-center gap-1.5">
            {exporting && notice.tone === "info" && (
              <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" aria-hidden="true" />
            )}
            {notice.text}
          </span>
          {!(exporting && notice.tone === "info") && (
            <button
              type="button"
              onClick={() => setNotice(null)}
              aria-label="Dismiss notification"
              className="shrink-0 min-h-[36px] min-w-[36px] -my-1 -mr-1 flex items-center justify-center rounded-lg opacity-70 hover:opacity-100"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      )}

      {/* 5. Main Split Layout: Primary Inventory Workbench (Left) + Right Docked Quick-Inspect Panel */}
      {loading ? (
        <SkeletonList count={6} type="card" />
      ) : (
        <div className="flex items-start gap-4 w-full">
          <div className="flex-1 min-w-0 space-y-2">
            {selectMode && filtered.length > 0 && (
              <div className="flex items-center justify-between px-1">
                <button
                  type="button"
                  onClick={selectedIds.size === filtered.length ? deselectAll : selectAll}
                  className="text-xs text-blue-600 font-semibold hover:underline cursor-pointer"
                >
                  {selectedIds.size === filtered.length
                    ? "Deselect all on this page"
                    : `Select all on this page (${filtered.length})`}
                </button>
              </div>
            )}

            {filtered.length === 0 ? (
              <div className="rounded-xl border border-slate-200 bg-white py-14 px-4 text-center space-y-2">
                <p className="text-sm font-medium text-slate-600">
                  {quickFilter === "LOW_STOCK"
                    ? "No low-stock products match this view."
                    : "No products match your current search or scope."}
                </p>
                {(search || hasScope || catalogFilterCount > 0 || quickFilter !== "ALL") && (
                  <button
                    type="button"
                    onClick={() => {
                      setSearch("");
                      setQuickFilter("ALL");
                      clearCatalogFilters();
                      changeScope("", "", "");
                    }}
                    className="text-xs font-semibold text-blue-600 hover:underline cursor-pointer"
                  >
                    Reset search, tabs, and scope
                  </button>
                )}
              </div>
            ) : (
              <>
                {/* Desktop Workbench Table + Footer Container */}
                <div className="hidden lg:flex flex-col rounded-xl border border-slate-200 bg-white shadow-2xs overflow-hidden">
                  <StockTable
                    key={`${page}-${pageSize}`}
                    products={filtered}
                    ctx={rowCtx}
                    sort={sort}
                    onSort={changeSort}
                  />

                  {/* Workbench Footer */}
                  <div className="border-t border-slate-200 bg-white px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs text-slate-600">
                    <div className="flex flex-wrap items-center gap-3 tabular-nums">
                      <span>
                        Showing{" "}
                        <strong className="font-semibold text-slate-900">
                          {fmt((page - 1) * pageSize + 1)}–{fmt((page - 1) * pageSize + filtered.length)}
                        </strong>{" "}
                        of <strong className="font-semibold text-slate-900">{fmt(total)}</strong> products
                      </span>

                      <div className="flex items-center gap-1.5 pl-3 border-l border-slate-200">
                        <label
                          htmlFor="stock-rows-per-page"
                          className="text-[11px] font-semibold uppercase text-slate-500"
                        >
                          Rows:
                        </label>
                        <select
                          id="stock-rows-per-page"
                          value={pageSize}
                          onChange={(e) => {
                            setPageSize(Number(e.target.value));
                            setPage(1);
                          }}
                          className="rounded bg-slate-100 px-2 py-1 text-xs font-semibold text-slate-900 cursor-pointer focus-visible:outline-2 focus-visible:outline-blue-600"
                        >
                          {PAGE_SIZE_OPTIONS.map((opt) => (
                            <option key={opt} value={opt}>
                              {opt}
                            </option>
                          ))}
                        </select>
                      </div>

                      {totalPages > 1 && (
                        <nav aria-label="Product pages" className="flex items-center gap-1 pl-2">
                          <button
                            type="button"
                            aria-label="Previous page"
                            disabled={page === 1 || loading}
                            onClick={() => goToPage(page - 1)}
                            className="w-7 h-7 rounded hover:bg-slate-100 flex items-center justify-center text-slate-700 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                          >
                            <ChevronLeft className="h-4 w-4" aria-hidden="true" />
                          </button>
                          {pageWindow().map((n) => (
                            <button
                              key={n}
                              type="button"
                              aria-current={n === page ? "page" : undefined}
                              onClick={() => goToPage(n)}
                              className={`min-w-[28px] h-7 px-2 rounded font-mono text-xs font-semibold transition-colors cursor-pointer ${
                                n === page
                                  ? "bg-[#185ad8] text-white"
                                  : "hover:bg-slate-100 text-slate-700"
                              }`}
                            >
                              {n}
                            </button>
                          ))}
                          <button
                            type="button"
                            aria-label="Next page"
                            disabled={page === totalPages || loading}
                            onClick={() => goToPage(page + 1)}
                            className="w-7 h-7 rounded hover:bg-slate-100 flex items-center justify-center text-slate-700 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                          >
                            <ChevronRight className="h-4 w-4" aria-hidden="true" />
                          </button>
                        </nav>
                      )}
                    </div>

                    <div className="flex items-center gap-1.5 text-[11px] text-slate-500 tabular-nums">
                      <button
                        type="button"
                        onClick={() => fetchProducts(page, true)}
                        aria-label="Refresh inventory"
                        className="inline-flex items-center gap-1 hover:text-slate-900 cursor-pointer"
                      >
                        <RefreshCw
                          className={`h-3 w-3 ${refreshing ? "animate-spin" : ""}`}
                          aria-hidden="true"
                        />
                        <span>{secondsAgo < 5 ? "Updated just now" : `Updated ${secondsAgo}s ago`}</span>
                      </button>
                    </div>
                  </div>
                </div>

                {/* Mobile 393px 3-Column Quantity-First List (< lg) */}
                <div className="lg:hidden space-y-3">
                  <StockMobileList products={filtered} ctx={rowCtx} />

                  <div className="flex items-center justify-between gap-2 pt-1 tabular-nums">
                    <span className="text-xs font-medium text-slate-600">
                      Showing{" "}
                      <strong className="font-semibold text-slate-900">
                        {fmt((page - 1) * pageSize + 1)}–{fmt((page - 1) * pageSize + filtered.length)}
                      </strong>{" "}
                      of {fmt(total)}
                    </span>

                    {totalPages > 1 && (
                      <nav aria-label="Mobile product pages" className="flex items-center gap-1.5">
                        <Button
                          variant="outline"
                          size="sm"
                          className="min-h-[44px] px-3"
                          disabled={page === 1 || loading}
                          onClick={() => goToPage(page - 1)}
                          aria-label="Previous page"
                        >
                          <ChevronLeft className="h-4 w-4" />
                        </Button>
                        <span className="text-xs font-semibold px-2">
                          {page} / {totalPages}
                        </span>
                        <Button
                          variant="outline"
                          size="sm"
                          className="min-h-[44px] px-3.5 gap-1"
                          disabled={page === totalPages || loading}
                          onClick={() => goToPage(page + 1)}
                        >
                          <span>Next</span>
                          <ChevronRight className="h-4 w-4" />
                        </Button>
                      </nav>
                    )}
                  </div>
                </div>
              </>
            )}
          </div>

          {/* Right Docked Quick-Inspect Panel (Desktop lg+) */}
          {!selectMode && inspectedProduct && (
            <div className="hidden lg:block shrink-0">
              <StockInspectPanel
                product={inspectedProduct}
                scopeActive={hasScope}
                detailHref={detailHrefFor(inspectedProduct)}
                canCreateTransfer={canCreateTransfer}
                mayAddStock={mayAddStock}
                onAddStock={(p) => setAddTarget({ id: p.id, name: p.name, sku: p.sku })}
                onPrintLabels={(p) =>
                  setLabelSheetTarget({
                    productId: p.id,
                    warehouseId: selectedWarehouse || undefined,
                    binId: selectedBin && selectedBin !== "none" ? selectedBin : undefined,
                    heading: `${p.sku} · ${p.name}${scopeLabel ? ` (${scopeLabel})` : ""}`,
                  })
                }
                onClose={() => setInspectedProduct(null)}
              />
            </div>
          )}
        </div>
      )}

      {/* Existing Operational Sheets */}
      <ReorderSheet
        open={reorderTarget !== null}
        product={reorderTarget}
        onClose={() => setReorderTarget(null)}
        onSaved={applyReorderSaved}
      />

      <AssemblyLevelSheet
        open={levelTarget !== null}
        product={levelTarget}
        onClose={() => setLevelTarget(null)}
        onSaved={applyAssemblyLevelSaved}
      />

      <AddStockSheet
        open={addTarget !== null}
        product={addTarget}
        onClose={() => setAddTarget(null)}
        onAdded={applyStockAdded}
      />

      {labelSheetTarget && (
        <UnitLabelSheet
          binId={labelSheetTarget.binId}
          productId={labelSheetTarget.productId}
          warehouseId={labelSheetTarget.warehouseId}
          heading={labelSheetTarget.heading}
          onClose={() => setLabelSheetTarget(null)}
        />
      )}

      {binStickerTarget && (
        <BinLabelSheet
          binIds={[binStickerTarget.binId]}
          heading={binStickerTarget.heading}
          onClose={() => setBinStickerTarget(null)}
        />
      )}

      <ZohoStockImportSheet
        isOpen={isZohoSheetOpen}
        onClose={() => setIsZohoSheetOpen(false)}
        onImportComplete={() => {
          setPage(1);
          fetchProducts(1);
          reloadMasterData();
          reloadLocations();
        }}
      />

      {rowOutcome && (
        <ActionConfirmation
          open
          onClose={() => setRowOutcome(null)}
          type={rowOutcome.ok ? "success" : "warning"}
          title={rowOutcome.ok ? "Done" : "Not done"}
          referenceId={rowOutcome.name}
          details={rowOutcome.message}
        />
      )}

      {/* Floating Bulk Action Bar */}
      {selectMode && selectedIds.size > 0 && (
        <div className="fixed above-nav left-0 right-0 z-50 px-3">
          <div className="max-w-lg mx-auto bg-[#14243b] text-white rounded-xl shadow-lg p-3 space-y-2">
            <div className="flex items-center justify-between">
              <p className="text-xs font-semibold">
                {selectedIds.size} product{selectedIds.size !== 1 ? "s" : ""} selected
              </p>
              <button
                type="button"
                aria-label="Exit bulk selection"
                onClick={exitSelectMode}
                className="text-slate-400 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex gap-2 flex-wrap">
              <button
                type="button"
                onClick={() => setBulkAction("category")}
                className={`flex-1 min-w-[70px] py-2 rounded-lg text-xs font-medium transition-colors ${
                  bulkAction === "category"
                    ? "bg-blue-600 text-white"
                    : "bg-slate-700 text-slate-300 hover:bg-slate-600"
                }`}
              >
                Category
              </button>
              <button
                type="button"
                onClick={() => setBulkAction("brand")}
                className={`flex-1 min-w-[70px] py-2 rounded-lg text-xs font-medium transition-colors ${
                  bulkAction === "brand"
                    ? "bg-blue-600 text-white"
                    : "bg-slate-700 text-slate-300 hover:bg-slate-600"
                }`}
              >
                Brand
              </button>
              <button
                type="button"
                onClick={() => setBulkAction("bin")}
                className={`flex-1 min-w-[70px] py-2 rounded-lg text-xs font-medium transition-colors ${
                  bulkAction === "bin"
                    ? "bg-blue-600 text-white"
                    : "bg-slate-700 text-slate-300 hover:bg-slate-600"
                }`}
              >
                Bin
              </button>
              <button
                type="button"
                onClick={() => setBulkAction("status")}
                className={`flex-1 min-w-[70px] py-2 rounded-lg text-xs font-medium transition-colors ${
                  bulkAction === "status"
                    ? "bg-blue-600 text-white"
                    : "bg-slate-700 text-slate-300 hover:bg-slate-600"
                }`}
              >
                Status
              </button>
              {mayReorder && (
                <button
                  type="button"
                  onClick={() => setBulkAction("vendor")}
                  className={`flex-1 min-w-[70px] py-2 rounded-lg text-xs font-medium transition-colors ${
                    bulkAction === "vendor"
                      ? "bg-blue-600 text-white"
                      : "bg-slate-700 text-slate-300 hover:bg-slate-600"
                  }`}
                >
                  Vendor
                </button>
              )}
              {mayAssemblyLevel && (
                <button
                  type="button"
                  onClick={() => setBulkAction("assembly")}
                  className={`flex-1 min-w-[70px] py-2 rounded-lg text-xs font-medium transition-colors ${
                    bulkAction === "assembly"
                      ? "bg-blue-600 text-white"
                      : "bg-slate-700 text-slate-300 hover:bg-slate-600"
                  }`}
                >
                  Assembly
                </button>
              )}
            </div>

            {bulkAction === "assembly" && (
              <div className="flex gap-2">
                <select
                  value={bulkAssemblyLevel}
                  onChange={(e) =>
                    setBulkAssemblyLevel(e.target.value as "" | "NONE" | AssemblyLevelValue)
                  }
                  className="flex-1 h-9 rounded-lg bg-slate-700 border-0 px-2 text-xs text-white focus:ring-2 focus:ring-blue-500"
                >
                  <option value="">Select assembly level...</option>
                  {ASSEMBLY_LEVELS.map((l) => (
                    <option key={l.value} value={l.value}>
                      {l.percent} · {l.description}
                    </option>
                  ))}
                  <option value="NONE">Not set (ask at assign)</option>
                </select>
                <button
                  type="button"
                  onClick={handleBulkApply}
                  disabled={!bulkAssemblyLevel || bulkLoading}
                  className="px-4 py-2 bg-blue-600 rounded-lg text-xs font-medium disabled:opacity-50"
                >
                  {bulkLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Apply"}
                </button>
              </div>
            )}

            {bulkAction === "category" && (
              <div className="flex gap-2">
                <select
                  value={bulkCategoryId}
                  onChange={(e) => setBulkCategoryId(e.target.value)}
                  className="flex-1 h-9 rounded-lg bg-slate-700 border-0 px-2 text-xs text-white focus:ring-2 focus:ring-blue-500"
                >
                  <option value="">Select category...</option>
                  {categories
                    .filter((c) => c.name !== "General")
                    .map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name} ({c._count.products})
                      </option>
                    ))}
                </select>
                <button
                  type="button"
                  onClick={handleBulkApply}
                  disabled={!bulkCategoryId || bulkLoading}
                  className="px-4 py-2 bg-blue-600 rounded-lg text-xs font-medium disabled:opacity-50"
                >
                  {bulkLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Apply"}
                </button>
              </div>
            )}

            {bulkAction === "brand" && (
              <div className="flex gap-2">
                <select
                  value={bulkBrandId}
                  onChange={(e) => setBulkBrandId(e.target.value)}
                  className="flex-1 h-9 rounded-lg bg-slate-700 border-0 px-2 text-xs text-white focus:ring-2 focus:ring-blue-500"
                >
                  <option value="">Select brand...</option>
                  {brands
                    .filter((b) => !isPlaceholderBrand(b.name))
                    .map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name}
                      </option>
                    ))}
                </select>
                <button
                  type="button"
                  onClick={handleBulkApply}
                  disabled={!bulkBrandId || bulkLoading}
                  className="px-4 py-2 bg-blue-600 rounded-lg text-xs font-medium disabled:opacity-50"
                >
                  {bulkLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Apply"}
                </button>
              </div>
            )}

            {bulkAction === "bin" && (
              <div className="flex gap-2">
                <select
                  value={bulkBinId}
                  onChange={(e) => setBulkBinId(e.target.value)}
                  className="flex-1 h-9 rounded-lg bg-slate-700 border-0 px-2 text-xs text-white focus:ring-2 focus:ring-blue-500"
                >
                  <option value="">Select bin...</option>
                  {bins.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.code} — {b.name} ({b._count.products})
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={handleBulkApply}
                  disabled={!bulkBinId || bulkLoading}
                  className="px-4 py-2 bg-blue-600 rounded-lg text-xs font-medium disabled:opacity-50"
                >
                  {bulkLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Apply"}
                </button>
              </div>
            )}

            {bulkAction === "vendor" && (
              <div className="flex gap-2">
                <select
                  value={bulkVendorId}
                  onChange={(e) => setBulkVendorId(e.target.value)}
                  className="flex-1 h-9 rounded-lg bg-slate-700 border-0 px-2 text-xs text-white focus:ring-2 focus:ring-blue-500"
                >
                  <option value="">Clear reorder vendor</option>
                  {bulkVendors.map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.name} ({v.code})
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={handleBulkApply}
                  disabled={bulkLoading}
                  className="px-4 py-2 bg-blue-600 rounded-lg text-xs font-medium disabled:opacity-50"
                >
                  {bulkLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Apply"}
                </button>
              </div>
            )}

            {bulkAction === "status" && (
              <div className="flex gap-2">
                <select
                  value={bulkStatus}
                  onChange={(e) => setBulkStatus(e.target.value as "ACTIVE" | "INACTIVE")}
                  className="flex-1 h-9 rounded-lg bg-slate-700 border-0 px-2 text-xs text-white focus:ring-2 focus:ring-blue-500"
                >
                  <option value="INACTIVE">Set Inactive</option>
                  <option value="ACTIVE">Set Active</option>
                </select>
                <button
                  type="button"
                  onClick={handleBulkApply}
                  disabled={bulkLoading}
                  className="px-4 py-2 bg-[#185ad8] hover:bg-[#1047b3] rounded-lg text-xs font-medium transition-colors disabled:opacity-50"
                >
                  {bulkLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Apply"}
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

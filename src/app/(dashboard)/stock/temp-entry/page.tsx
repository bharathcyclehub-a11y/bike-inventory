"use client";

import { useState, useEffect, useCallback, useMemo } from "react";
import {
  CheckCircle2,
  XCircle,
  Trash2,
  Search,
  Loader2,
  RefreshCw,
  ChevronDown,
  ChevronRight,
  User as UserIcon,
  MapPin,
  CheckCheck,
  Printer,
  Pencil,
} from "lucide-react";
import { WorkbenchHeader } from "@/components/ui/workbench";
import { UnitLabelSheet } from "@/components/units/unit-label-sheet";
import { Card, CardContent } from "@/components/ui/card";
import { useDebounce } from "@/hooks/use-debounce";
import { apiTry } from "@/lib/api-client";

interface BinRow {
  id: string;
  code: string;
  name: string;
  floor: string | null;
}

interface ProductOption {
  id: string;
  sku: string;
  name: string;
  color: string | null;
  packingType?: "SKD" | "CKD";
  cyclesPerBox?: 1 | 2;
  isSpecialPacking?: boolean;
  packingLabel?: string;
  brand: { name: string } | null;
}

interface TempEntryRow {
  id: string;
  quantity: number;
  entryMethod: "SCANNED" | "TYPED";
  scannedCode: string | null;
  status: "PENDING" | "APPROVED" | "REJECTED";
  createdAt: string;
  bin: { id: string; code: string };
  product: ProductOption;
  enteredBy: { id: string; name: string };
  reviewedBy: { id: string; name: string } | null;
  unitIds?: string[];
}

interface WarehouseOption {
  id: string;
  code: string;
  name: string;
  kind: string;
}

interface TempEntryData {
  warehouse: { id: string; name: string } | null;
  warehouses?: WarehouseOption[];
  bins: BinRow[];
  entries: TempEntryRow[];
  canApprove: boolean;
  currentUserId?: string;
}

interface UserGroup {
  userId: string;
  userName: string;
  entries: TempEntryRow[];
  totalQty: number;
  pendingIds: string[];
  pendingQty: number;
}

interface BinGroup {
  binId: string;
  binCode: string;
  entries: TempEntryRow[];
  totalQty: number;
  pendingIds: string[];
  pendingQty: number;
  users: UserGroup[];
}

export default function TempStockEntryPage() {
  const [data, setData] = useState<TempEntryData | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  // Entry form state
  const [selectedWarehouseId, setSelectedWarehouseId] = useState("");
  const [selectedBinId, setSelectedBinId] = useState("");
  const [entryUnit, setEntryUnit] = useState<"CYCLES" | "BOXES">("BOXES");
  const [rowQtyMap, setRowQtyMap] = useState<Record<string, string>>({});
  const getRowQty = (id: string) => Math.max(0, Math.min(100, parseInt(rowQtyMap[id] ?? "", 10) || 0));
  const [search, setSearch] = useState("");
  const debouncedSearch = useDebounce(search, 250);
  const [searchResults, setSearchResults] = useState<ProductOption[]>([]);
  const [searching, setSearching] = useState(false);

  // Segregation & filter state
  const [filterStatus, setFilterStatus] = useState<"PENDING" | "APPROVED" | "REJECTED" | "ALL">("PENDING");
  const [filterBinId, setFilterBinId] = useState<string>("ALL");
  const [filterUserId, setFilterUserId] = useState<string>("ALL");
  const [filterMethod, setFilterMethod] = useState<"ALL" | "TYPED" | "SCANNED">("ALL");
  const [queueSearch, setQueueSearch] = useState("");
  const [expandedBins, setExpandedBins] = useState<Set<string>>(() => new Set());

  const [busy, setBusy] = useState(false);
  const [editingEntryId, setEditingEntryId] = useState<string | null>(null);
  const [editBinId, setEditBinId] = useState<string>("");
  const [editQty, setEditQty] = useState<number>(1);
  const [message, setMessage] = useState<{
    type: "ok" | "err";
    text: string;
    printUnitIds?: string[];
    printHeading?: string;
  } | null>(null);
  const [labelSheetTarget, setLabelSheetTarget] = useState<{
    unitIds?: string[];
    productId?: string;
    binId?: string;
    heading: string;
  } | null>(null);

  const loadData = useCallback(
    async (silent = false, warehouseIdOverride?: string) => {
      if (silent) setRefreshing(true);
      const targetWh = warehouseIdOverride ?? selectedWarehouseId;
      const url = targetWh
        ? `/api/stock/temp-entry?warehouseId=${encodeURIComponent(targetWh)}`
        : "/api/stock/temp-entry";
      const res = await apiTry<TempEntryData>(url);
      if (res.data) {
        setData(res.data);
        if (res.data.warehouse?.id) {
          setSelectedWarehouseId(res.data.warehouse.id);
        }
        const binIds = new Set(res.data.bins.map((b) => b.id));
        setSelectedBinId((prev) => (prev && binIds.has(prev) ? prev : res.data!.bins[0]?.id || ""));
      }
      setLoading(false);
      setRefreshing(false);
    },
    [selectedWarehouseId]
  );

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const res = await apiTry<TempEntryData>("/api/stock/temp-entry");
      if (cancelled) return;
      if (res.data) {
        setData(res.data);
        if (res.data.warehouse?.id) {
          setSelectedWarehouseId(res.data.warehouse.id);
        }
        setSelectedBinId((prev) => prev || res.data!.bins[0]?.id || "");
      }
      setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    if (debouncedSearch.trim().length < 2) {
      return;
    }
    (async () => {
      const res = await apiTry<{ products: ProductOption[] }>(
        `/api/stock/temp-entry?search=${encodeURIComponent(debouncedSearch.trim())}`
      );
      if (!cancelled) {
        setSearchResults(res.data?.products ?? []);
        setSearching(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [debouncedSearch]);

  function handleSwitchWarehouse(whId: string) {
    if (!whId || whId === selectedWarehouseId) return;
    setSelectedWarehouseId(whId);
    setSelectedBinId("");
    setFilterBinId("ALL");
    setFilterUserId("ALL");
    setExpandedBins(new Set());
    void loadData(true, whId);
  }

  function handleSelectBin(binId: string) {
    setSelectedBinId(binId);
  }

  async function handleTypedAdd(product: ProductOption) {
    if (!selectedBinId) {
      setMessage({ type: "err", text: "Select a Bin first." });
      return;
    }
    const entered = getRowQty(product.id);
    const quantity = entered > 0 ? entered : 1;
    setBusy(true);
    setMessage(null);
    const res = await apiTry<TempEntryRow>("/api/stock/temp-entry", {
      method: "POST",
      json: {
        binId: selectedBinId,
        productId: product.id,
        quantity,
        entryUnit,
        entryMethod: "TYPED",
      },
    });
    setBusy(false);
    if (res.error || !res.data) {
      setMessage({ type: "err", text: res.error || "Could not stage product." });
      return;
    }
    setRowQtyMap((prev) => {
      const next = { ...prev };
      delete next[product.id];
      return next;
    });
    setMessage({
      type: "ok",
      text: `Staged (TYPED ×${res.data.quantity} ${res.data.quantity === 1 ? "cycle" : "cycles"}): ${product.name} in ${res.data.bin.code}`,
    });
    void loadData(true);
  }

  async function handleAddAllEntered() {
    if (!selectedBinId) {
      setMessage({ type: "err", text: "Select a Bin first." });
      return;
    }
    const items = searchResults
      .map((p) => ({ product: p, quantity: getRowQty(p.id) }))
      .filter((x) => x.quantity > 0);
    if (items.length === 0) {
      setMessage({ type: "err", text: "Enter a quantity on at least one product." });
      return;
    }
    setBusy(true);
    setMessage(null);
    let okCount = 0;
    let totalUnits = 0;
    let binCode = "";
    const failed: string[] = [];
    for (const item of items) {
      const res = await apiTry<TempEntryRow>("/api/stock/temp-entry", {
        method: "POST",
        json: {
          binId: selectedBinId,
          productId: item.product.id,
          quantity: item.quantity,
          entryUnit,
          entryMethod: "TYPED",
        },
      });
      if (res.error || !res.data) {
        failed.push(`${item.product.sku}: ${res.error || "failed"}`);
      } else {
        okCount += 1;
        totalUnits += res.data.quantity;
        binCode = res.data.bin.code;
        setRowQtyMap((prev) => {
          const next = { ...prev };
          delete next[item.product.id];
          return next;
        });
      }
    }
    setBusy(false);
    if (failed.length > 0) {
      setMessage({ type: "err", text: `Added ${okCount} items, failed: ${failed.join("; ")}` });
    } else {
      setMessage({
        type: "ok",
        text: `Staged ${okCount} items (${totalUnits} units) in ${binCode}`,
      });
    }
    void loadData(true);
  }

  async function handleReview(entry: TempEntryRow, action: "approve" | "reject") {
    setBusy(true);
    setMessage(null);
    const res = await apiTry<{ createdUnitIds?: string[] }>(`/api/stock/temp-entry/${entry.id}`, {
      method: "PATCH",
      json: { action },
    });
    setBusy(false);
    if (res.error) {
      setMessage({ type: "err", text: res.error });
      return;
    }
    const createdIds = res.data?.createdUnitIds ?? [];
    setMessage({
      type: "ok",
      text:
        action === "approve"
          ? `Approved ${entry.product.name} in ${entry.bin.code} (+${createdIds.length || entry.quantity} ready to print)`
          : "Rejected.",
      printUnitIds: action === "approve" && createdIds.length > 0 ? createdIds : undefined,
      printHeading: `${entry.bin.code} · ${entry.product.sku}`,
    });
    void loadData(true);
  }

  async function handleBulkReview(ids: string[], label: string, action: "approve" | "reject") {
    if (ids.length === 0) return;
    if (
      typeof window !== "undefined" &&
      !window.confirm(
        action === "approve"
          ? `Approve ${ids.length} entry row${ids.length === 1 ? "" : "s"} in ${label} and add them to live stock?`
          : `Reject ${ids.length} entry row${ids.length === 1 ? "" : "s"} in ${label}?`
      )
    ) {
      return;
    }
    setBusy(true);
    setMessage(null);
    const res = await apiTry<{
      updatedCount: number;
      skippedCount: number;
      createdUnits: number;
      createdUnitIds?: string[];
    }>("/api/stock/temp-entry", {
      method: "PATCH",
      json: { ids, action },
    });
    setBusy(false);
    if (res.error || !res.data) {
      setMessage({ type: "err", text: res.error || "Bulk review failed." });
      return;
    }
    const createdIds = res.data.createdUnitIds ?? [];
    setMessage({
      type: "ok",
      text:
        action === "approve"
          ? `Approved ${res.data.updatedCount} row${res.data.updatedCount === 1 ? "" : "s"} in ${label} (+${res.data.createdUnits} unit codes added to stock).`
          : `Rejected ${res.data.updatedCount} row${res.data.updatedCount === 1 ? "" : "s"} in ${label}.`,
      printUnitIds: action === "approve" && createdIds.length > 0 ? createdIds : undefined,
      printHeading: `${label} · Approved Labels`,
    });
    void loadData(true);
  }

  async function handleDelete(id: string) {
    setBusy(true);
    setMessage(null);
    const res = await apiTry(`/api/stock/temp-entry/${id}`, { method: "DELETE" });
    setBusy(false);
    if (res.error) {
      setMessage({ type: "err", text: res.error });
      return;
    }
    void loadData(true);
  }

  async function handleSaveEdit(entry: TempEntryRow) {
    if (!editBinId || editQty < 1) return;
    setBusy(true);
    setMessage(null);
    const res = await apiTry(`/api/stock/temp-entry/${entry.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "edit",
        binId: editBinId,
        quantity: editQty,
      }),
    });
    setBusy(false);
    if (res.error) {
      setMessage({ type: "err", text: res.error });
      return;
    }
    setEditingEntryId(null);
    setMessage({ type: "ok", text: `Updated ${entry.product.name}` });
    void loadData(true);
  }

  function toggleBinCollapse(binId: string) {
    setExpandedBins((prev) => {
      const next = new Set(prev);
      if (next.has(binId)) next.delete(binId);
      else next.add(binId);
      return next;
    });
  }

  const allEntries = useMemo(() => data?.entries ?? [], [data?.entries]);

  // Status-scoped entries drive Bin and User filter counts so pills reflect the active tab cleanly.
  const statusEntries = useMemo(
    () =>
      allEntries.filter((e) => {
        if (filterStatus !== "ALL" && e.status !== filterStatus) return false;
        if (filterMethod !== "ALL" && e.entryMethod !== filterMethod) return false;
        return true;
      }),
    [allEntries, filterStatus, filterMethod]
  );

  const pendingByBin = useMemo(() => {
    const map = new Map<string, { rows: number; qty: number }>();
    for (const e of allEntries) {
      if (e.status !== "PENDING") continue;
      const cur = map.get(e.bin.id) ?? { rows: 0, qty: 0 };
      cur.rows += 1;
      cur.qty += e.quantity;
      map.set(e.bin.id, cur);
    }
    return map;
  }, [allEntries]);

  const binSummaryPills = useMemo(() => {
    const map = new Map<string, { id: string; code: string; rows: number; qty: number }>();
    for (const e of statusEntries) {
      const cur = map.get(e.bin.id) ?? { id: e.bin.id, code: e.bin.code, rows: 0, qty: 0 };
      cur.rows += 1;
      cur.qty += e.quantity;
      map.set(e.bin.id, cur);
    }
    return [...map.values()].sort((a, b) => a.code.localeCompare(b.code));
  }, [statusEntries]);

  const userSummaryPills = useMemo(() => {
    const map = new Map<string, { id: string; name: string; rows: number; qty: number }>();
    for (const e of statusEntries) {
      if (filterBinId !== "ALL" && e.bin.id !== filterBinId) continue;
      const cur = map.get(e.enteredBy.id) ?? { id: e.enteredBy.id, name: e.enteredBy.name, rows: 0, qty: 0 };
      cur.rows += 1;
      cur.qty += e.quantity;
      map.set(e.enteredBy.id, cur);
    }
    return [...map.values()].sort((a, b) => b.qty - a.qty || a.name.localeCompare(b.name));
  }, [statusEntries, filterBinId]);

  const filteredEntries = useMemo(() => {
    const q = queueSearch.trim().toLowerCase();
    return statusEntries.filter((e) => {
      if (filterBinId !== "ALL" && e.bin.id !== filterBinId) return false;
      if (filterUserId !== "ALL" && e.enteredBy.id !== filterUserId) return false;
      if (q) {
        const hay = `${e.product.name} ${e.product.sku} ${e.bin.code} ${e.enteredBy.name} ${e.scannedCode ?? ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [statusEntries, filterBinId, filterUserId, queueSearch]);

  const groupedByBin = useMemo<BinGroup[]>(() => {
    const binMap = new Map<string, { binId: string; binCode: string; entries: TempEntryRow[]; userMap: Map<string, UserGroup> }>();
    for (const e of filteredEntries) {
      let bg = binMap.get(e.bin.id);
      if (!bg) {
        bg = { binId: e.bin.id, binCode: e.bin.code, entries: [], userMap: new Map() };
        binMap.set(e.bin.id, bg);
      }
      bg.entries.push(e);

      let ug = bg.userMap.get(e.enteredBy.id);
      if (!ug) {
        ug = {
          userId: e.enteredBy.id,
          userName: e.enteredBy.name,
          entries: [],
          totalQty: 0,
          pendingIds: [],
          pendingQty: 0,
        };
        bg.userMap.set(e.enteredBy.id, ug);
      }
      ug.entries.push(e);
      ug.totalQty += e.quantity;
      if (e.status === "PENDING") {
        ug.pendingIds.push(e.id);
        ug.pendingQty += e.quantity;
      }
    }

    return [...binMap.values()]
      .sort((a, b) => a.binCode.localeCompare(b.binCode))
      .map((bg) => {
        const pendingEntries = bg.entries.filter((e) => e.status === "PENDING");
        return {
          binId: bg.binId,
          binCode: bg.binCode,
          entries: bg.entries,
          totalQty: bg.entries.reduce((s, x) => s + x.quantity, 0),
          pendingIds: pendingEntries.map((x) => x.id),
          pendingQty: pendingEntries.reduce((s, x) => s + x.quantity, 0),
          users: [...bg.userMap.values()].sort((a, b) => b.totalQty - a.totalQty || a.userName.localeCompare(b.userName)),
        };
      });
  }, [filteredEntries]);

  const pendingEntriesAll = allEntries.filter((e) => e.status === "PENDING");
  const pendingCount = pendingEntriesAll.length;
  const pendingUnits = pendingEntriesAll.reduce((s, e) => s + e.quantity, 0);
  const typedPendingCount = pendingEntriesAll.filter((e) => e.entryMethod === "TYPED").length;
  const scannedPendingCount = pendingEntriesAll.filter((e) => e.entryMethod === "SCANNED").length;
  const activePendingBins = pendingByBin.size;
  const activePendingStaff = new Set(pendingEntriesAll.map((e) => e.enteredBy.id)).size;

  return (
    <div className="max-w-6xl space-y-4 pb-20">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <WorkbenchHeader
          eyebrow={data?.warehouse?.name ?? "Floor Stock"}
          title="Temp Stock Entry"
          subtitle="Stage cycles by Bin & Staff — review and approve bin-by-bin into live stock"
          backHref="/stock"
          backLabel="Stock"
        />
        <button
          type="button"
          onClick={() => void loadData(true)}
          disabled={refreshing || loading}
          className="h-9 px-3 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
          <span>Refresh</span>
        </button>
      </div>

      {message && (
        <div
          className={`rounded-xl border px-3.5 py-2.5 text-xs font-medium flex flex-wrap items-center justify-between gap-2 ${
            message.type === "ok"
              ? "border-emerald-200 bg-emerald-50 text-emerald-900"
              : "border-red-200 bg-red-50 text-red-800"
          }`}
        >
          <span>{message.text}</span>
          <div className="flex items-center gap-2">
            {message.printUnitIds && message.printUnitIds.length > 0 && (
              <button
                type="button"
                onClick={() =>
                  setLabelSheetTarget({
                    unitIds: message.printUnitIds,
                    heading: message.printHeading ?? "Temp Stock Labels",
                  })
                }
                className="h-8 px-3 rounded-lg bg-[#185ad8] hover:bg-[#1047b3] text-white text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Printer className="h-3.5 w-3.5" />
                <span>Print Labels ({message.printUnitIds.length})</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => setMessage(null)}
              className="text-[11px] font-semibold opacity-70 hover:opacity-100 cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {/* Responsive Split: Entry Panel (Left / Top) + Segregated Bin->User Queue (Right / Bottom) */}
      <div className="grid grid-cols-1 lg:grid-cols-[380px_1fr] gap-4 items-start">
        {/* Entry Card */}
        <Card className="border-slate-300 bg-white lg:sticky lg:top-4">
          <CardContent className="p-4 space-y-3.5">
            {(data?.warehouses?.length ?? 0) > 1 && (
              <div>
                <label className="text-xs font-bold uppercase tracking-[0.04em] text-slate-700 block mb-1.5">
                  Warehouse / Location
                </label>
                <div className="flex flex-wrap gap-1.5">
                  {(data?.warehouses ?? []).map((w) => {
                    const isActive = (selectedWarehouseId || data?.warehouse?.id) === w.id;
                    return (
                      <button
                        key={w.id}
                        type="button"
                        onClick={() => handleSwitchWarehouse(w.id)}
                        className={`h-8 px-2.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer ${
                          isActive
                            ? "bg-[#185ad8] text-white"
                            : "border border-slate-200 bg-slate-50 text-slate-700 hover:border-slate-400"
                        }`}
                      >
                        {w.name}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
            <div>
              <label className="text-xs font-bold uppercase tracking-[0.04em] text-slate-700 block mb-1.5">
                1. Add to Bin
              </label>
              <div className="flex flex-wrap gap-1.5">
                {(data?.bins ?? []).map((b) => {
                  const isSel = selectedBinId === b.id;
                  return (
                    <button
                      key={b.id}
                      type="button"
                      onClick={() => handleSelectBin(b.id)}
                      className={`h-9 px-2.5 rounded-lg font-mono text-xs font-semibold inline-flex items-center transition-colors cursor-pointer ${
                        isSel
                          ? "bg-slate-900 text-white"
                          : "border border-slate-300 bg-white text-slate-700 hover:bg-slate-50"
                      }`}
                    >
                      <span>{b.code}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Search & Add (no scanner tab needed in Temp Stock) */}
            <div className="space-y-2.5 pt-1 border-t border-slate-100">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="text-xs font-bold uppercase tracking-[0.04em] text-slate-700 block">
                  2. Search &amp; Add Products
                </label>
                <div className="inline-flex rounded-lg border border-slate-200 bg-slate-100 p-0.5 text-[11px] font-semibold">
                  <button
                    type="button"
                    onClick={() => setEntryUnit("BOXES")}
                    className={`rounded-md px-2 py-1 transition-colors cursor-pointer ${
                      entryUnit === "BOXES"
                        ? "bg-slate-900 text-white"
                        : "text-slate-600 hover:text-slate-900"
                    }`}
                  >
                    Boxes (SKD/CKD)
                  </button>
                  <button
                    type="button"
                    onClick={() => setEntryUnit("CYCLES")}
                    className={`rounded-md px-2 py-1 transition-colors cursor-pointer ${
                      entryUnit === "CYCLES"
                        ? "bg-slate-900 text-white"
                        : "text-slate-600 hover:text-slate-900"
                    }`}
                  >
                    Loose Cycles
                  </button>
                </div>
              </div>
              <p className="text-[11px] text-slate-500">
                {entryUnit === "BOXES"
                  ? "Box count: SKD 1/Box = ×1 cycle · CKD & 2/Box cartons = ×2 cycles per box automatically."
                  : "Loose cycle count: every number entered adds that exact cycle count."}
              </p>
              <div className="relative">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
                <input
                  type="search"
                  value={search}
                  onChange={(e) => {
                    const val = e.target.value;
                    setSearch(val);
                    if (val.trim().length < 2) {
                      setSearchResults([]);
                      setSearching(false);
                    } else {
                      setSearching(true);
                    }
                  }}
                  placeholder="Type model name or SKU..."
                  className="w-full h-11 pl-9 pr-3 rounded-lg border border-slate-300 text-sm focus:outline-none focus:border-slate-900"
                />
              </div>

              {searching && (
                <p className="text-xs text-slate-500 flex items-center gap-1.5">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" /> Searching…
                </p>
              )}

              {searchResults.length > 0 && (() => {
                const selectedRows = searchResults
                  .map((p) => {
                    const q = getRowQty(p.id);
                    const cpb = p.cyclesPerBox === 2 ? 2 : 1;
                    const cycles = entryUnit === "BOXES" ? q * cpb : q;
                    return { p, q, cycles };
                  })
                  .filter((x) => x.q > 0);
                const selectedTotalEntered = selectedRows.reduce((s, x) => s + x.q, 0);
                const selectedTotalCycles = selectedRows.reduce((s, x) => s + x.cycles, 0);
                return (
                  <div className="space-y-2">
                    {selectedRows.length > 0 && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleAddAllEntered()}
                        className="w-full h-10 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                      >
                        <span>
                          {entryUnit === "BOXES" && selectedTotalCycles !== selectedTotalEntered
                            ? `Add All Entered (${selectedTotalEntered} boxes → ${selectedTotalCycles} cycles · ${selectedRows.length} items)`
                            : `Add All Entered (${selectedTotalCycles} ${selectedTotalCycles === 1 ? "cycle" : "cycles"} · ${selectedRows.length} ${selectedRows.length === 1 ? "item" : "items"})`}
                        </span>
                      </button>
                    )}
                    <div className="rounded-lg border border-slate-200 divide-y divide-slate-100 max-h-72 overflow-y-auto">
                      {searchResults.map((p) => {
                        const rawQty = rowQtyMap[p.id] ?? "";
                        const rowQty = getRowQty(p.id);
                        const cpb = p.cyclesPerBox === 2 ? 2 : 1;
                        const resolvedCycles = entryUnit === "BOXES" ? (rowQty || 1) * cpb : rowQty || 1;
                        return (
                          <div
                            key={p.id}
                            className="px-2.5 py-2.5 flex items-center gap-2.5 hover:bg-slate-50"
                          >
                            <input
                              type="text"
                              inputMode="numeric"
                              pattern="[0-9]*"
                              value={rawQty}
                              placeholder="0"
                              onFocus={(e) => e.target.select()}
                              onChange={(e) => {
                                const cleaned = e.target.value.replace(/\D/g, "").slice(0, 3);
                                setRowQtyMap((prev) => ({ ...prev, [p.id]: cleaned }));
                              }}
                              aria-label={`Quantity for ${p.sku}`}
                              className={`w-12 h-9 shrink-0 rounded-lg border text-center font-mono text-sm font-bold focus:outline-none ${
                                rowQty > 0
                                  ? "border-emerald-500 bg-emerald-50 text-emerald-900"
                                  : "border-slate-300 bg-white text-slate-900 focus:border-slate-900"
                              }`}
                            />
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <p className="text-xs font-semibold text-slate-900 break-words">{p.name}</p>
                                {p.packingLabel && (
                                  <span
                                    className={`rounded px-1.5 py-0.5 text-[10px] font-bold uppercase ${
                                      cpb === 2
                                        ? "bg-indigo-100 text-indigo-800"
                                        : "bg-slate-100 text-slate-600"
                                    }`}
                                  >
                                    {p.packingLabel}
                                  </span>
                                )}
                              </div>
                              <p className="text-[11px] font-mono text-slate-500">
                                {p.sku}
                                {p.brand ? ` · ${p.brand.name}` : ""}
                                {p.color ? ` · ${p.color}` : ""}
                              </p>
                            </div>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleTypedAdd(p)}
                              className="shrink-0 h-8 rounded-md bg-slate-900 hover:bg-slate-800 text-white px-2.5 text-xs font-semibold cursor-pointer disabled:opacity-50"
                            >
                              {entryUnit === "BOXES" && cpb === 2
                                ? `+ ${rowQty || 1} box (${resolvedCycles}c)`
                                : `+ Add${rowQty > 0 ? ` ×${rowQty}` : ""}`}
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })()}
            </div>
          </CardContent>
        </Card>

        {/* Right / Bottom: Segregated Queue */}
        <div className="space-y-3 min-w-0">
          {/* Compact KPI Strip */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            <div className="rounded-xl border border-slate-200 bg-white px-3 py-2">
              <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">Pending Stock</p>
              <p className="text-lg font-bold text-slate-900 tabular-nums">
                {pendingUnits} <span className="text-xs font-medium text-slate-500">units ({pendingCount})</span>
              </p>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white px-3 py-2">
              <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">Bins Active</p>
              <p className="text-lg font-bold text-slate-900 tabular-nums">{activePendingBins}</p>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white px-3 py-2">
              <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">Staff Active</p>
              <p className="text-lg font-bold text-slate-900 tabular-nums">{activePendingStaff}</p>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white px-3 py-2">
              <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">Scan / Typed</p>
              <p className="text-sm font-bold text-slate-900 tabular-nums mt-0.5">
                <span className="text-emerald-700">{scannedPendingCount}</span>
                <span className="mx-1 text-slate-300">/</span>
                <span className="text-amber-700">{typedPendingCount}</span>
              </p>
            </div>
          </div>

          {/* Filters Card: Status + Method + Bin Chips + User Chips */}
          <Card className="border-slate-200 bg-white">
            <CardContent className="p-3 space-y-2.5">
              {/* Row 1: Status + Method + Search */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1">
                  {(["PENDING", "APPROVED", "REJECTED", "ALL"] as const).map((s) => (
                    <button
                      key={s}
                      type="button"
                      onClick={() => setFilterStatus(s)}
                      className={`h-8 px-2.5 rounded-lg text-xs font-semibold cursor-pointer ${
                        filterStatus === s
                          ? "bg-slate-900 text-white"
                          : "border border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
                      }`}
                    >
                      {s === "PENDING"
                        ? `Pending (${pendingCount})`
                        : s === "APPROVED"
                          ? "Approved"
                          : s === "REJECTED"
                            ? "Rejected"
                            : "All"}
                    </button>
                  ))}
                </div>

                <div className="flex items-center gap-1">
                  {(["ALL", "TYPED", "SCANNED"] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => setFilterMethod(m)}
                      className={`h-8 px-2.5 rounded-lg text-xs font-semibold cursor-pointer ${
                        filterMethod === m
                          ? "bg-blue-700 text-white"
                          : "border border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
                      }`}
                    >
                      {m === "TYPED" ? `Typed (${typedPendingCount})` : m === "SCANNED" ? `Scanned (${scannedPendingCount})` : "All"}
                    </button>
                  ))}
                </div>
              </div>

              {/* Row 2: Segregate by Particular Bin */}
              <div className="flex items-center gap-1.5 overflow-x-auto scrollbar-hide pb-0.5">
                <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500 shrink-0 inline-flex items-center gap-1">
                  <MapPin className="h-3 w-3" /> Bin:
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setFilterBinId("ALL");
                  }}
                  className={`h-8 px-2.5 rounded-lg text-xs font-semibold shrink-0 cursor-pointer ${
                    filterBinId === "ALL"
                      ? "bg-[#185ad8] text-white"
                      : "border border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100"
                  }`}
                >
                  All Bins ({statusEntries.reduce((s, e) => s + e.quantity, 0)})
                </button>
                {binSummaryPills.map((b) => (
                  <button
                    key={b.id}
                    type="button"
                    onClick={() => {
                      setFilterBinId((prev) => (prev === b.id ? "ALL" : b.id));
                    }}
                    className={`h-8 px-2.5 rounded-lg font-mono text-xs font-semibold shrink-0 inline-flex items-center gap-1.5 cursor-pointer ${
                      filterBinId === b.id
                        ? "bg-[#185ad8] text-white"
                        : "border border-slate-200 bg-white text-slate-800 hover:bg-slate-50"
                    }`}
                  >
                    <span>{b.code}</span>
                    <span
                      className={`px-1.5 py-0.2 rounded text-[10px] font-bold tabular-nums ${
                        filterBinId === b.id ? "bg-white/20 text-white" : "bg-slate-100 text-slate-700"
                      }`}
                    >
                      {b.qty}
                    </span>
                  </button>
                ))}
              </div>

              {/* Row 3: Segregate by Particular Staff / User */}
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-slate-100">
                <div className="flex items-center gap-1.5 overflow-x-auto scrollbar-hide pb-0.5 max-w-full">
                  <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500 shrink-0 inline-flex items-center gap-1">
                    <UserIcon className="h-3 w-3" /> User:
                  </span>
                  <button
                    type="button"
                    onClick={() => setFilterUserId("ALL")}
                    className={`h-8 px-2.5 rounded-lg text-xs font-semibold shrink-0 cursor-pointer ${
                      filterUserId === "ALL"
                        ? "bg-slate-800 text-white"
                        : "border border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100"
                    }`}
                  >
                    All Staff
                  </button>
                  {data?.currentUserId && (
                    <button
                      type="button"
                      onClick={() =>
                        setFilterUserId((prev) => (prev === data.currentUserId ? "ALL" : data.currentUserId!))
                      }
                      className={`h-8 px-2.5 rounded-lg text-xs font-semibold shrink-0 cursor-pointer ${
                        filterUserId === data.currentUserId
                          ? "bg-violet-700 text-white"
                          : "border border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
                      }`}
                    >
                      Only Me
                    </button>
                  )}
                  {userSummaryPills.map((u) => (
                    <button
                      key={u.id}
                      type="button"
                      onClick={() => setFilterUserId((prev) => (prev === u.id ? "ALL" : u.id))}
                      className={`h-8 px-2.5 rounded-lg text-xs font-semibold shrink-0 inline-flex items-center gap-1.5 cursor-pointer ${
                        filterUserId === u.id
                          ? "bg-violet-700 text-white"
                          : "border border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
                      }`}
                    >
                      <span>{u.name}</span>
                      <span
                        className={`px-1.5 py-0.2 rounded font-mono text-[10px] font-bold tabular-nums ${
                          filterUserId === u.id ? "bg-white/20 text-white" : "bg-slate-100 text-slate-700"
                        }`}
                      >
                        {u.qty}
                      </span>
                    </button>
                  ))}
                </div>

                <div className="relative w-full sm:w-52">
                  <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-slate-400" />
                  <input
                    type="search"
                    value={queueSearch}
                    onChange={(e) => setQueueSearch(e.target.value)}
                    placeholder="Filter SKU, cycle, staff..."
                    className="w-full h-8 pl-8 pr-2.5 rounded-lg border border-slate-200 text-xs focus:outline-none focus:border-slate-900"
                  />
                </div>
              </div>
            </CardContent>
          </Card>

          {/* Segregated Bin -> User Groups */}
          {loading ? (
            <p className="text-xs text-slate-500 py-6 text-center">Loading temp stock entries…</p>
          ) : groupedByBin.length === 0 ? (
            <Card className="border-slate-200 bg-white">
              <CardContent className="p-8 text-center space-y-2">
                <p className="text-xs font-medium text-slate-500">
                  No temp stock entries match this bin / user filter.
                </p>
                {(filterBinId !== "ALL" || filterUserId !== "ALL" || filterMethod !== "ALL" || queueSearch) && (
                  <button
                    type="button"
                    onClick={() => {
                      setFilterBinId("ALL");
                      setFilterUserId("ALL");
                      setFilterMethod("ALL");
                      setQueueSearch("");
                    }}
                    className="text-xs font-semibold text-[#185ad8] hover:underline cursor-pointer"
                  >
                    Reset bin &amp; user filters
                  </button>
                )}
              </CardContent>
            </Card>
          ) : (
            <div className="space-y-3">
              {groupedByBin.map((binGroup) => {
                const isCollapsed = !expandedBins.has(binGroup.binId);
                return (
                  <section
                    key={binGroup.binId}
                    aria-label={`Bin ${binGroup.binCode}`}
                    className="rounded-xl border border-slate-200 bg-white shadow-2xs overflow-hidden"
                  >
                    {/* Bin Header */}
                    <div className="px-3.5 py-2.5 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => toggleBinCollapse(binGroup.binId)}
                        className="flex items-center gap-2 text-left cursor-pointer min-w-0"
                      >
                        {isCollapsed ? (
                          <ChevronRight className="h-4 w-4 text-slate-500 shrink-0" />
                        ) : (
                          <ChevronDown className="h-4 w-4 text-slate-500 shrink-0" />
                        )}
                        <span className="rounded-md bg-slate-900 text-white font-mono text-xs font-bold px-2 py-0.5">
                          {binGroup.binCode}
                        </span>
                        <span className="text-xs font-bold text-slate-900 tabular-nums">
                          {binGroup.totalQty} unit{binGroup.totalQty === 1 ? "" : "s"}
                        </span>
                        <span className="text-[11px] text-slate-500">
                          · {binGroup.entries.length} line{binGroup.entries.length === 1 ? "" : "s"} ·{" "}
                          {binGroup.users.length} staff
                        </span>
                      </button>

                      <div className="flex flex-wrap items-center gap-1.5">
                        {(() => {
                          const approvedBinUnitIds = binGroup.entries
                            .filter((e) => e.status === "APPROVED")
                            .flatMap((e) => e.unitIds ?? []);
                          if (approvedBinUnitIds.length === 0) return null;
                          return (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() =>
                                setLabelSheetTarget({
                                  unitIds: approvedBinUnitIds,
                                  heading: `Bin ${binGroup.binCode} · Approved Labels`,
                                })
                              }
                              className="h-8 px-3 rounded-lg border border-blue-200 bg-blue-50 hover:bg-blue-100 text-[#185ad8] text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer"
                            >
                              <Printer className="h-3.5 w-3.5" />
                              <span>Print {binGroup.binCode} ({approvedBinUnitIds.length})</span>
                            </button>
                          );
                        })()}
                        {data?.canApprove && binGroup.pendingIds.length > 0 && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              void handleBulkReview(
                                binGroup.pendingIds,
                                `Bin ${binGroup.binCode}`,
                                "approve"
                              )
                            }
                            className="h-8 px-3 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold inline-flex items-center gap-1.5 shadow-2xs cursor-pointer disabled:opacity-50"
                          >
                            <CheckCheck className="h-3.5 w-3.5" />
                            <span>Approve {binGroup.binCode} ({binGroup.pendingQty})</span>
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Inside Bin: Sub-grouped by Staff Member */}
                    {!isCollapsed && (
                      <div className="divide-y divide-slate-200">
                        {binGroup.users.map((ug) => (
                          <div key={ug.userId} className="bg-white">
                            {/* User Subheader */}
                            <div className="px-3.5 py-2 bg-slate-50/60 border-b border-slate-100 flex flex-wrap items-center justify-between gap-2">
                              <div className="flex items-center gap-2 min-w-0">
                                <span className="w-6 h-6 rounded-full bg-violet-100 text-violet-800 text-[11px] font-bold inline-flex items-center justify-center shrink-0">
                                  {ug.userName.slice(0, 2).toUpperCase()}
                                </span>
                                <span className="text-xs font-bold text-slate-800 truncate">
                                  {ug.userName}
                                </span>
                                <span className="text-[11px] font-medium text-slate-500 tabular-nums">
                                  {ug.totalQty} unit{ug.totalQty === 1 ? "" : "s"} ({ug.entries.length})
                                </span>
                              </div>

                              {data?.canApprove && ug.pendingIds.length > 1 && binGroup.users.length > 1 && (
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() =>
                                    void handleBulkReview(
                                      ug.pendingIds,
                                      `${binGroup.binCode} · ${ug.userName}`,
                                      "approve"
                                    )
                                  }
                                  className="h-7 px-2.5 rounded-md border border-emerald-200 bg-emerald-50 hover:bg-emerald-100 text-emerald-800 text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                                >
                                  <CheckCheck className="h-3 w-3" />
                                  <span>Approve {ug.userName.split(" ")[0]} ({ug.pendingQty})</span>
                                </button>
                              )}
                            </div>

                            {/* Individual Items for this User in this Bin */}
                            <div className="divide-y divide-slate-100">
                              {ug.entries.map((e) => (
                                <div
                                  key={e.id}
                                  className="px-3.5 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 hover:bg-slate-50/50"
                                >
                                  <div className="min-w-0">
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      <span
                                        className={`rounded border px-1.5 py-0.5 text-[10px] font-bold uppercase ${
                                          e.entryMethod === "SCANNED"
                                            ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                                            : "border-amber-300 bg-amber-50 text-amber-900"
                                        }`}
                                      >
                                        {e.entryMethod}
                                      </span>
                                      <span className="font-mono text-xs font-bold text-slate-900 tabular-nums">
                                        ×{e.quantity}
                                      </span>
                                      {e.product.packingLabel && (
                                        <span
                                          className={`rounded px-1.5 py-0.5 text-[10px] font-bold uppercase ${
                                            e.product.cyclesPerBox === 2
                                              ? "bg-indigo-100 text-indigo-800"
                                              : "bg-slate-100 text-slate-600"
                                          }`}
                                        >
                                          {e.product.packingLabel}
                                        </span>
                                      )}
                                      {e.status !== "PENDING" && (
                                        <span
                                          className={`rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase ${
                                            e.status === "APPROVED"
                                              ? "bg-emerald-100 text-emerald-800"
                                              : "bg-red-100 text-red-700"
                                          }`}
                                        >
                                          {e.status}
                                        </span>
                                      )}
                                      <span className="text-[11px] text-slate-400">
                                        {new Date(e.createdAt).toLocaleString("en-IN", {
                                          day: "2-digit",
                                          month: "short",
                                          hour: "2-digit",
                                          minute: "2-digit",
                                        })}
                                      </span>
                                    </div>
                                    <p className="text-xs font-semibold text-slate-900 mt-1 break-words">
                                      {e.product.name}
                                    </p>
                                    <p className="text-[11px] text-slate-500 font-mono">
                                      {e.product.sku}
                                      {e.scannedCode ? ` · Scanned: ${e.scannedCode}` : ""}
                                      {e.reviewedBy ? ` · Reviewed by ${e.reviewedBy.name}` : ""}
                                    </p>
                                  </div>

                                  {e.status === "PENDING" ? (
                                    editingEntryId === e.id ? (
                                      <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                                        <select
                                          value={editBinId}
                                          onChange={(ev) => setEditBinId(ev.target.value)}
                                          className="h-8 rounded-lg border border-slate-300 bg-white px-2 text-xs font-medium text-slate-800"
                                        >
                                          {(data?.bins || []).map((b) => (
                                            <option key={b.id} value={b.id}>
                                              {b.code}
                                            </option>
                                          ))}
                                        </select>
                                        <input
                                          type="number"
                                          min={1}
                                          max={200}
                                          value={editQty}
                                          onChange={(ev) =>
                                            setEditQty(Math.max(1, Math.min(200, Number(ev.target.value) || 1)))
                                          }
                                          className="h-8 w-14 rounded-lg border border-slate-300 bg-white px-2 text-xs font-mono text-center"
                                        />
                                        <button
                                          type="button"
                                          disabled={busy}
                                          onClick={() => void handleSaveEdit(e)}
                                          className="h-8 px-2.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold cursor-pointer disabled:opacity-50"
                                        >
                                          Save
                                        </button>
                                        <button
                                          type="button"
                                          disabled={busy}
                                          onClick={() => setEditingEntryId(null)}
                                          className="h-8 px-2 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-600 text-xs font-medium cursor-pointer"
                                        >
                                          Cancel
                                        </button>
                                      </div>
                                    ) : (
                                      <div className="flex items-center gap-1.5 shrink-0">
                                        <button
                                          type="button"
                                          disabled={busy}
                                          onClick={() => {
                                            setEditingEntryId(e.id);
                                            setEditBinId(e.bin.id);
                                            setEditQty(e.quantity);
                                          }}
                                          className="h-8 px-2.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                                          title="Edit Bin / Qty"
                                        >
                                          <Pencil className="h-3 w-3" />
                                          <span>Edit</span>
                                        </button>
                                        {data?.canApprove && (
                                          <>
                                            <button
                                              type="button"
                                              disabled={busy}
                                              onClick={() => void handleReview(e, "approve")}
                                              className="h-8 px-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                                            >
                                              <CheckCircle2 className="h-3.5 w-3.5" />
                                              <span>Approve</span>
                                            </button>
                                            <button
                                              type="button"
                                              disabled={busy}
                                              onClick={() => void handleReview(e, "reject")}
                                              className="h-8 px-2 rounded-lg border border-red-200 bg-red-50 hover:bg-red-100 text-red-700 text-xs font-semibold inline-flex items-center cursor-pointer disabled:opacity-50"
                                              aria-label="Reject"
                                              title="Reject"
                                            >
                                              <XCircle className="h-3.5 w-3.5" />
                                            </button>
                                          </>
                                        )}
                                        <button
                                          type="button"
                                          disabled={busy}
                                          onClick={() => void handleDelete(e.id)}
                                          className="h-8 w-8 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-500 inline-flex items-center justify-center cursor-pointer disabled:opacity-50"
                                          aria-label="Delete"
                                          title="Delete"
                                        >
                                          <Trash2 className="h-3.5 w-3.5" />
                                        </button>
                                      </div>
                                    )
                                  ) : e.status === "APPROVED" && e.unitIds && e.unitIds.length > 0 ? (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setLabelSheetTarget({
                                          unitIds: e.unitIds,
                                          heading: `${e.bin.code} · ${e.product.sku} · ${e.product.name}`,
                                        })
                                      }
                                      className="h-8 px-2.5 rounded-lg border border-blue-200 bg-blue-50 hover:bg-blue-100 text-[#185ad8] text-xs font-bold inline-flex items-center gap-1.5 shrink-0 cursor-pointer"
                                    >
                                      <Printer className="h-3.5 w-3.5" />
                                      <span>Print Label</span>
                                    </button>
                                  ) : null}
                                </div>
                              ))}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </section>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {labelSheetTarget && (
        <UnitLabelSheet
          unitIds={labelSheetTarget.unitIds}
          productId={labelSheetTarget.productId}
          binId={labelSheetTarget.binId}
          heading={labelSheetTarget.heading}
          onClose={() => setLabelSheetTarget(null)}
        />
      )}
    </div>
  );
}

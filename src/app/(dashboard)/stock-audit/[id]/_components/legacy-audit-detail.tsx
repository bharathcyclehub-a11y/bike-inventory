"use client";
import { useDebounce } from "@/hooks/use-debounce";

import { useState, useEffect, useCallback, useRef } from "react";
import { useSession } from "next-auth/react";
import { usePermissions } from "@/lib/use-permissions";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  Play, CheckCircle2, Save, Search, Trash2, Table,
  ShieldCheck, XCircle, RefreshCw, Plus, Minus, Zap, AlertTriangle,
  Info, X,
} from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { ActionConfirmation } from "@/components/ui/action-confirmation";
import { SkeletonList } from "@/components/ui/skeleton";
import { WorkbenchHeader, KpiTile } from "@/components/ui/workbench";
import { fuzzyMatch, formatDateTime } from "@/lib/utils";
import { apiTry } from "@/lib/api-client";
import { createLogger } from "@/lib/logger";

const log = createLogger("stock-audit:detail");

interface StockCountItemData {
  id: string;
  systemQty: number;
  countedQty: number | null;
  /** The unit-level split (plan 1709, R11, Q42). Null on lines counted before it. */
  assembledQty: number | null;
  unassembledQty: number | null;
  variance: number | null;
  notes: string | null;
  countedAt: string | null;
  product: {
    name: string;
    sku: string;
    currentStock: number;
    category: { name: string } | null;
    brand: { name: string } | null;
    bin: { code: string; location: string } | null;
  };
}

interface StockCountSummary {
  id: string;
  countNo: string | null;
  title: string;
  status: string;
  dueDate: string;
  completedAt: string | null;
  approvedAt: string | null;
  createdAt?: string;
  updatedAt?: string;
  approvedBy: { name: string } | null;
  rejectionReason: string | null;
  notes: string | null;
  assignedTo: { name: string };
  assignedToId: string;
  /** `nonAssemblable` decides how a line is counted (plan 2109, R32). */
  bin: { id: string; code: string; name: string; location: string | null; directions: string | null; floor: string | null; zone: string | null; nonAssemblable?: boolean } | null;
  // Scope (R2). scopeLabel is built by the API so every screen words it identically;
  // canCorrectStock is false for a whole-store or legacy audit — see section 5.1.
  scopeLabel: string;
  canCorrectStock: boolean;
  totalItems: number;
  countedItems: number;
  positiveItems?: number;
  zeroItems?: number;
  totalCountedUnits?: number;
  totalVariance: number;
  itemsWithVariance: number;
}

interface Split {
  assembled: number;
  unassembled: number;
}

/** A row of `/api/products/search` — the "add a product to this count" typeahead (Q26). */
interface ProductHit {
  id: string;
  sku: string;
  name: string;
  brand: { name: string } | null;
  category: { name: string } | null;
}

/**
 * One half of a line's count — Assembled or Unassembled — as a big-thumb stepper. The number
 * opens a prompt for typing a large count.
 */
function SplitStepper({ label, value, onChange, compact }: {
  label: string;
  value: number;
  onChange: (n: number) => void;
  compact?: boolean;
}) {
  const h = compact ? "min-h-[40px]" : "min-h-[44px]";
  return (
    <div className="flex items-center gap-2">
      <span className={`shrink-0 text-xs font-semibold text-slate-700 ${compact ? "w-[74px]" : "w-[88px]"}`}>{label}</span>
      <div className="flex items-center flex-1">
        <button
          type="button"
          onClick={() => { if (value > 0) onChange(value - 1); }}
          aria-label={`${label}: one less`}
          className={`${h} w-11 flex items-center justify-center bg-slate-100 hover:bg-slate-200 rounded-l-lg border border-slate-300 active:bg-slate-200 cursor-pointer`}>
          <Minus className="h-4 w-4 text-slate-700" aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={() => {
            const input = prompt(`${label} count:`, String(value));
            if (input !== null) {
              const n = parseInt(input, 10);
              if (!isNaN(n) && n >= 0) onChange(n);
            }
          }}
          aria-label={`${label}: type a count`}
          className={`${h} flex-1 min-w-[48px] flex items-center justify-center bg-white border-y border-slate-300 ${compact ? "text-sm" : "text-lg"} font-bold text-slate-900 tabular-nums cursor-pointer`}>
          {value}
        </button>
        <button
          type="button"
          onClick={() => onChange(value + 1)}
          aria-label={`${label}: one more`}
          className={`${h} w-11 flex items-center justify-center bg-slate-900 hover:bg-slate-800 rounded-r-lg border border-slate-900 active:bg-slate-700 cursor-pointer`}>
          <Plus className="h-4 w-4 text-white" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

const STATUS_STYLE: Record<string, string> = {
  PENDING: "warning",
  IN_PROGRESS: "info",
  COMPLETED: "success",
  APPROVED: "success",
  REJECTED: "danger",
};

export function LegacyAuditDetail({ id }: { id: string }) {
  const router = useRouter();
  const { data: session } = useSession();
  const { canApprove: canApproveCheck, canDelete } = usePermissions();
  // Approving — and choosing whether the counts become system stock — happens on the review
  // table, gated on stock_audit.approve alone (plan Q11). This screen only points there.
  const canApprove = canApproveCheck("stock_audit");
  const canDeleteAudit = canDelete("stock_audit");
  // WHOSE audit is this. Every start/count/complete gate keys off THIS, not off a
  // permission: the buttons used to be hidden by `!isAdmin`, so anyone holding stock.edit —
  // the owner, typically — opened their own assigned audit and found no way to begin it.
  const currentUserId = (session?.user as { userId?: string } | undefined)?.userId;
  const [summary, setSummary] = useState<StockCountSummary | null>(null);
  // Screenshot receipt shown when a count is completed (WhatsApp verification gate)
  const [receipt, setReceipt] = useState<{ referenceId: string; items: Array<{ label: string; value: string }> } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [items, setItems] = useState<StockCountItemData[]>([]);
  const [loadingSummary, setLoadingSummary] = useState(true);
  const [loadingItems, setLoadingItems] = useState(false);
  const [search, setSearch] = useState("");
  const debouncedSearch = useDebounce(search);
  const [counts, setCounts] = useState<Record<string, number | null>>({});
  // The condition split per line (Q42). `counts` keeps the TOTAL, which every variance, tab
  // and save path already reads; this holds the two halves it is the sum of.
  const [splits, setSplits] = useState<Record<string, Split>>({});
  const [saving, setSaving] = useState(false);
  const [actionLoading, setActionLoading] = useState(false);
  const [actionError, setActionError] = useState("");
  const [autoSaveStatus, setAutoSaveStatus] = useState<"idle" | "saving" | "saved">("idle");
  const [tab, setTab] = useState<"uncounted" | "counted" | "zero" | "all">("uncounted");
  const [tabCounts, setTabCounts] = useState({ total: 0, counted: 0, uncounted: 0, zero: 0, totalUnits: 0 });
  const [staleCount, setStaleCount] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [quickMode, setQuickMode] = useState(false);
  const [showRejectModal, setShowRejectModal] = useState(false);
  const [rejectReason, setRejectReason] = useState("");
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  // "Record 0 for all uncounted" (R4) — the sheet and its in-flight flag.
  const [showZeroSheet, setShowZeroSheet] = useState(false);
  const [zeroing, setZeroing] = useState(false);
  // "Add a product" (plan 2109, Q26): an empty bin's audit starts with no lines, and anything
  // found that is not listed is searched and added here.
  const [addQuery, setAddQuery] = useState("");
  const debouncedAddQuery = useDebounce(addQuery);
  const [addHits, setAddHits] = useState<ProductHit[]>([]);
  const [addSearching, setAddSearching] = useState(false);
  const [adding, setAdding] = useState<string | null>(null);
  const itemRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const autoSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dirtyRef = useRef<Set<string>>(new Set());

  // Fetch summary. Returns its promise so a caller that needs fresh data can await it.
  const fetchSummary = useCallback(() => {
    return apiTry<StockCountSummary>(`/api/stock-counts/${id}`)
      .then(({ data, error }) => {
        if (error || !data) {
          log.error("summary load failed", { countId: id, message: error ?? "empty response" });
          return;
        }
        setSummary(data);
      })
      .finally(() => setLoadingSummary(false));
  }, [id]);

  // Fetch items with tab filter. Returns its promise: the bulk-zero flow awaits it so the
  // count it shows in the confirm sheet is the one the server will be asked to match.
  const fetchItems = useCallback(() => {
    setLoadingItems(true);
    const params = new URLSearchParams();
    if (debouncedSearch) {
      params.set("search", debouncedSearch);
    } else {
      params.set("filter", tab);
    }
    type ItemsPayload = {
      items: StockCountItemData[];
      totalCount?: number;
      countedCount?: number;
      positiveCount?: number;
      uncountedCount?: number;
      zeroCount?: number;
      totalUnits?: number;
      staleCount?: number;
    };

    return apiTry<ItemsPayload>(`/api/stock-counts/${id}/items?${params}`)
      .then(({ data, error }) => {
        if (error || !data) {
          log.error("items load failed", { countId: id, tab, message: error ?? "empty response" });
          return;
        }
        const fetchedItems: StockCountItemData[] = data.items;
        // Client-side fuzzy fallback if API returns 0 results and we have a search term
        if (debouncedSearch && fetchedItems.length === 0) {
          // Re-fetch all items and filter client-side
          return apiTry<ItemsPayload>(`/api/stock-counts/${id}/items?filter=all`)
            .then(({ data: all, error: allError }) => {
              if (allError || !all) {
                log.error("items fallback load failed", { countId: id, message: allError ?? "empty response" });
                return;
              }
              const fuzzyResults = all.items.filter((item) =>
                fuzzyMatch(debouncedSearch, item.product.name) ||
                fuzzyMatch(debouncedSearch, item.product.sku) ||
                fuzzyMatch(debouncedSearch, item.product.brand?.name) ||
                fuzzyMatch(debouncedSearch, item.product.category?.name)
              );
              setItems(fuzzyResults);
              mergeServerCounts(fuzzyResults);
            });
        }

        setItems(fetchedItems);
        mergeServerCounts(fetchedItems);
        // Update tab counts
        if (data.totalCount !== undefined) {
          setTabCounts({
            total: data.totalCount,
            counted: data.positiveCount ?? (data.countedCount !== undefined ? Math.max(0, data.countedCount - (data.zeroCount ?? 0)) : 0),
            uncounted: data.uncountedCount ?? 0,
            zero: data.zeroCount ?? 0,
            totalUnits: data.totalUnits ?? 0,
          });
        }
        if (data.staleCount !== undefined) {
          setStaleCount(data.staleCount);
        }
      })
      .finally(() => setLoadingItems(false));
  }, [id, debouncedSearch, tab]);

  function mergeServerCounts(fetchedItems: StockCountItemData[]) {
    setCounts((prev) => {
      const merged = { ...prev };
      fetchedItems.forEach((item) => {
        if (!(item.id in merged) && item.countedQty !== null) {
          merged[item.id] = item.countedQty;
        }
      });
      return merged;
    });
    setSplits((prev) => {
      const merged = { ...prev };
      fetchedItems.forEach((item) => {
        if (!(item.id in merged) && item.assembledQty !== null && item.unassembledQty !== null) {
          merged[item.id] = { assembled: item.assembledQty, unassembled: item.unassembledQty };
        }
      });
      return merged;
    });
  }

  useEffect(() => { fetchSummary(); }, [fetchSummary]);
  useEffect(() => { fetchItems(); }, [fetchItems]);

  // "Add a product" typeahead (Q26). Hits and the spinner are cleared in the input's onChange,
  // so this effect only sets state after its await (react-hooks/set-state-in-effect).
  useEffect(() => {
    const q = debouncedAddQuery.trim();
    if (q.length < 2) return;
    let cancelled = false;
    (async () => {
      const { data, error } = await apiTry<ProductHit[]>(`/api/products/search?q=${encodeURIComponent(q)}`);
      if (cancelled) return;
      setAddSearching(false);
      if (error) {
        log.warn("product search failed", { countId: id, message: error });
        setAddHits([]);
        return;
      }
      setAddHits(data ?? []);
    })();
    return () => { cancelled = true; };
  }, [debouncedAddQuery, id]);

  const handleAddProduct = async (hit: ProductHit) => {
    setAdding(hit.id);
    setActionError("");
    const { error } = await apiTry(`/api/stock-counts/${id}/items`, {
      method: "POST",
      json: { productId: hit.id },
    });
    setAdding(null);
    if (error) {
      // The API's sentence verbatim — "already on this count", "not active", and so on.
      log.warn("add product failed", { countId: id, productId: hit.id, message: error });
      setActionError(error);
      return;
    }
    log.info("product added to count", { countId: id, productId: hit.id });
    setAddQuery("");
    setAddHits([]);
    // Land on the new line: it is uncounted, and searching its SKU shows exactly it.
    setTab("uncounted");
    setSearch(hit.sku);
    fetchSummary();
  };

  // R32: a non-assemblable bin is counted as one number — no condition is sent, and the
  // approval books it all as unassembled. An assemblable bin sends the two halves.
  const nonAssemblableBin = summary?.bin?.nonAssemblable === true;
  const splitFields = (itemId: string) =>
    !nonAssemblableBin && splits[itemId]
      ? { assembledQty: splits[itemId].assembled, unassembledQty: splits[itemId].unassembled }
      : {};

  // Auto-save: whenever counts change, debounce 2s then save
  useEffect(() => {
    if (dirtyRef.current.size === 0) return;
    if (autoSaveTimer.current) clearTimeout(autoSaveTimer.current);
    autoSaveTimer.current = setTimeout(() => {
      doAutoSave();
    }, 2000);
    return () => { if (autoSaveTimer.current) clearTimeout(autoSaveTimer.current); };
  }, [counts]);

  const doAutoSave = async () => {
    const dirty = Array.from(dirtyRef.current);
    if (dirty.length === 0) return;

    const batch = dirty
      .filter((itemId) => counts[itemId] !== undefined && counts[itemId] !== null)
      .map((itemId) => ({
        id: itemId,
        countedQty: counts[itemId]!,
        ...splitFields(itemId),
      }));

    if (batch.length === 0) return;

    setAutoSaveStatus("saving");
    // A FAILED AUTO-SAVE MUST BE LOUD. This was `if (data.success) { … }` with no else, so a
    // rejected save left the indicator on "Auto-saving…" and the counter carried on believing
    // their numbers were stored. `dirtyRef` is deliberately NOT cleared on failure, so the
    // next tick retries the same batch.
    const { error } = await apiTry(`/api/stock-counts/${id}/items`, {
      method: "PUT",
      json: { items: batch },
      timeoutMs: 30_000,
    });
    if (error) {
      log.error("auto-save failed", { countId: id, items: batch.length, message: error });
      setAutoSaveStatus("idle");
      setActionError(`Auto-save failed: ${error}. Your counts are not saved yet — press Save.`);
      return;
    }
    dirtyRef.current = new Set();
    setAutoSaveStatus("saved");
    setTimeout(() => setAutoSaveStatus("idle"), 2000);
    fetchSummary();
  };

  const handleManualSave = async () => {
    const batch = Object.entries(counts)
      .filter(([, val]) => val !== null && val !== undefined)
      .map(([itemId, val]) => ({
        id: itemId,
        countedQty: val!,
        ...splitFields(itemId),
      }));

    if (batch.length === 0) {
      // Nothing to send — every dirty row was cleared back to no count.
      dirtyRef.current = new Set();
      return;
    }
    setSaving(true);
    setActionError("");
    const { error } = await apiTry(`/api/stock-counts/${id}/items`, {
      method: "PUT",
      json: { items: batch },
      timeoutMs: 30_000,
    });
    if (error) {
      log.error("manual save failed", { countId: id, items: batch.length, message: error });
      setActionError(error);
    } else {
      dirtyRef.current = new Set();
      setAutoSaveStatus("saved");
      setTimeout(() => setAutoSaveStatus("idle"), 2000);
      // Awaited, so whoever called Save sees the reloaded counts before the button re-enables.
      await Promise.all([fetchSummary(), fetchItems()]);
    }
    setSaving(false);
  };

  const handleStatusChange = async (newStatus: string, extras?: Record<string, unknown>) => {
    setActionLoading(true);
    setActionError("");
    try {
      const { error } = await apiTry(`/api/stock-counts/${id}`, {
        method: "PUT",
        json: { status: newStatus, ...extras },
        timeoutMs: 60_000,
      });
      if (error) {
        // The API's sentence, verbatim — it is the one that explains WHY, e.g. "This audit
        // covers the whole store. Approve as verify-only, or raise one audit per warehouse."
        log.error("status change failed", { countId: id, newStatus, message: error });
        setActionError(error);
      } else if (newStatus === "COMPLETED" && summary) {
        // Screenshottable receipt for the WhatsApp group to verify/approve.
        setReceipt({
          referenceId: summary.countNo || summary.title,
          items: [
            { label: "Count", value: summary.title },
            { label: "Counted by", value: summary.assignedTo?.name || "—" },
            { label: "Items counted", value: `${summary.countedItems}/${summary.totalItems}` },
            { label: "Items with variance", value: `${summary.itemsWithVariance}` },
            { label: "Total variance", value: `${summary.totalVariance > 0 ? "+" : ""}${summary.totalVariance}` },
          ],
        });
      }
      fetchSummary();
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Network error";
      log.error("status change threw", { countId: id, newStatus, message: msg });
      setActionError(msg);
    }
    finally { setActionLoading(false); }
  };

  const handleRefreshSystemQty = async () => {
    setRefreshing(true);
    try {
      const { error } = await apiTry(`/api/stock-counts/${id}/items`, { method: "PATCH", timeoutMs: 30_000 });
      if (error) {
        log.error("refresh failed", { countId: id, message: error });
        setActionError(error);
      } else {
        setStaleCount(0);
        fetchItems();
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Refresh failed";
      log.error("refresh threw", { countId: id, message: msg });
      setActionError(msg);
    }
    finally { setRefreshing(false); }
  };

  const handleDelete = async () => {
    setDeleting(true);
    setActionError("");
    const { error } = await apiTry(`/api/stock-counts/${id}`, { method: "DELETE" });
    if (error) {
      log.error("delete failed", { countId: id, message: error });
      setActionError(error);
      setDeleting(false);
      return;
    }
    router.push("/stock-audit");
  };

  const handleReject = () => {
    handleStatusChange("REJECTED", { rejectionReason: rejectReason });
    setShowRejectModal(false);
    setRejectReason("");
  };

  // "Record 0 for all uncounted" (R4). Typed-but-unsaved counts are flushed FIRST: the
  // server zeroes whatever is still null, and a number sitting in local state two seconds
  // short of auto-save would otherwise be zeroed under the counter's fingers.
  const openZeroSheet = async () => {
    setActionError("");
    if (dirtyRef.current.size > 0) {
      await handleManualSave();
      // A failed save leaves dirtyRef populated and the error line already says why.
      if (dirtyRef.current.size > 0) return;
    } else {
      // Nothing to flush, but the number the sheet shows is the one the server must match —
      // reload it rather than trust a count that may be minutes old.
      await fetchItems();
    }
    setShowZeroSheet(true);
  };

  const handleZeroUncounted = async () => {
    setZeroing(true);
    setActionError("");
    const expected = tabCounts.uncounted;
    const { data, error, status } = await apiTry<{ zeroed: number }>(`/api/stock-counts/${id}/zero-uncounted`, {
      method: "POST",
      json: { expected },
      timeoutMs: 60_000,
    });
    if (error) {
      // The API's sentence, verbatim — a 409 says the list changed and names both counts.
      log.error("zero uncounted failed", { countId: id, expected, status, message: error });
      setActionError(error);
    } else {
      log.info("uncounted zeroed", { countId: id, zeroed: data?.zeroed ?? 0 });
      setShowZeroSheet(false);
    }
    // Either way the counts on screen may be stale now — reload both.
    fetchSummary();
    fetchItems();
    setZeroing(false);
  };

  const setCount = (itemId: string, value: number | null) => {
    setCounts((prev) => ({ ...prev, [itemId]: value }));
    if (value !== null) {
      dirtyRef.current.add(itemId);
    }
  };

  // The split a line shows. A line counted before the split existed (total only) shows its
  // total as Unassembled — the condition every inward starts in — until the counter corrects it.
  const splitOf = (item: StockCountItemData): Split => {
    if (splits[item.id]) return splits[item.id];
    if (item.assembledQty !== null && item.unassembledQty !== null) {
      return { assembled: item.assembledQty, unassembled: item.unassembledQty };
    }
    const total = counts[item.id] ?? item.countedQty;
    return { assembled: 0, unassembled: total ?? 0 };
  };

  const setSplit = (itemId: string, next: Split) => {
    setSplits((prev) => ({ ...prev, [itemId]: next }));
    setCount(itemId, next.assembled + next.unassembled);
  };


  if (loadingSummary) {
    return <SkeletonList count={5} type="card" />;
  }

  if (!summary) {
    return (
      <div className="text-center py-12">
        <p className="text-sm text-slate-400">Stock audit not found</p>
        <Link href="/stock-audit" className="text-sm text-blue-600 mt-2 inline-block">Back to audits</Link>
      </div>
    );
  }

  const progress = summary.totalItems > 0 ? Math.round((summary.countedItems / summary.totalItems) * 100) : 0;
  const remaining = summary.totalItems - summary.countedItems;

  // Counting is the assignee's job. Approving is a grant, not a different person (R23).
  const isAssignee = summary.assignedToId === currentUserId;
  // `!isAssignee` dropped (plan 1709, R23, Q15): anyone whose role holds `approve` may approve,
  // including their own audit. The API dropped the same block, and every approval is recorded as
  // an ApprovalEvent naming who signed it off.
  const showApproveActions = summary.status === "COMPLETED" && canApprove;

  return (
    <div className="space-y-3.5 pb-8">
      {actionError && (
        <div role="alert" className="bg-red-50 border border-red-200 rounded-lg p-3 text-xs text-red-700 flex items-center justify-between gap-2">
          <span>{actionError}</span>
          <button type="button" onClick={() => setActionError("")} className="underline font-semibold shrink-0 cursor-pointer">
            dismiss
          </button>
        </div>
      )}

      {/* Stitch Workbench Header (S125_W_StockAudit) */}
      <WorkbenchHeader
        eyebrow={`Stock Audit${summary.countNo ? ` · ${summary.countNo}` : ""}`}
        title={summary.title}
        backHref="/stock-audit"
        backLabel="Back to audits"
        badge={
          <Badge variant={STATUS_STYLE[summary.status] as "warning" | "info" | "success" | "danger"}>
            {summary.status === "IN_PROGRESS" ? "In Progress" : summary.status.charAt(0) + summary.status.slice(1).toLowerCase()}
          </Badge>
        }
        subtitle={
          <div className="space-y-1 mt-0.5 tabular-nums">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-500">
              <span>
                Counted by: <strong className="font-semibold text-slate-800">{summary.assignedTo.name}</strong>
              </span>
              {summary.completedAt ? (
                <span className="text-green-700 font-semibold">· Done: {formatDateTime(summary.completedAt)}</span>
              ) : summary.approvedAt ? (
                <span className="text-green-700 font-semibold">· Done: {formatDateTime(summary.approvedAt)}</span>
              ) : (
                <span>· Due: {new Date(summary.dueDate).toLocaleDateString("en-IN")}</span>
              )}
              {summary.scopeLabel && <span>· {summary.scopeLabel}</span>}
              {summary.bin && (
                <span>
                  · Bin <span className="rounded bg-slate-900 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-white">{summary.bin.code}</span>{" "}
                  ({summary.bin.name})
                  {summary.bin.floor ? ` Fl ${summary.bin.floor}` : ""}
                  {summary.bin.zone ? ` Zone ${summary.bin.zone}` : ""}
                </span>
              )}
            </div>
            {summary.bin?.directions && (
              <p className="text-[11px] text-blue-800 bg-blue-50 border border-blue-200 rounded px-2 py-0.5 inline-block">
                Landmark &amp; Directions: {summary.bin.directions}
              </p>
            )}
          </div>
        }
        actions={
          canDeleteAudit && summary.status !== "APPROVED" ? (
            <button
              type="button"
              onClick={() => setShowDeleteConfirm(true)}
              disabled={deleting}
              aria-label="Delete stock count"
              className="min-h-[44px] min-w-[44px] sm:min-h-[38px] sm:min-w-[38px] inline-flex items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-500 hover:text-red-600 hover:bg-red-50 disabled:opacity-50 focus-ring cursor-pointer"
            >
              <Trash2 className="h-4 w-4" aria-hidden="true" />
            </button>
          ) : undefined
        }
      />

      {/* S125_W_StockAudit 5-Card KPI Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
        <KpiTile
          label="Items Counted"
          value={`${summary.countedItems}/${summary.totalItems}`}
          hint={`${progress}% complete`}
          tone={progress === 100 ? "success" : "info"}
        />
        <KpiTile
          label="Items w/ Variance"
          value={summary.itemsWithVariance.toLocaleString("en-IN")}
          hint={
            summary.itemsWithVariance === 0
              ? "Matches system"
              : summary.status === "APPROVED"
                ? "Approved & recorded"
                : "Require review"
          }
          tone={
            summary.itemsWithVariance === 0 || summary.status === "APPROVED"
              ? "success"
              : "danger"
          }
        />
        <KpiTile
          label="Net Variance"
          value={`${summary.totalVariance > 0 ? "+" : ""}${summary.totalVariance}`}
          hint={summary.totalVariance === 0 ? "Zero delta" : summary.totalVariance > 0 ? "Net surplus" : "Net shortage"}
          tone={summary.totalVariance === 0 ? "neutral" : "danger"}
        />
        <KpiTile
          label="Total Units"
          value={(summary.totalCountedUnits ?? tabCounts.totalUnits).toLocaleString("en-IN")}
          hint={`${summary.positiveItems ?? tabCounts.counted} SKUs > 0`}
        />
        <KpiTile
          label="Zero Stock"
          value={(summary.zeroItems ?? tabCounts.zero).toLocaleString("en-IN")}
          hint="Confirmed empty"
          className="col-span-2 sm:col-span-1"
        />
      </div>

      {/* What counting does — nothing, until the approver decides. */}
      {summary.status === "IN_PROGRESS" && (
        <Card className="border-slate-200 rounded-lg shadow-none bg-white">
          <CardContent className="p-3 flex items-center gap-2.5">
            <Info className="h-4 w-4 shrink-0 text-slate-500" aria-hidden="true" />
            <p className="text-xs text-slate-600">
              Audit count — stock does not change until the approver applies the counts.
              {nonAssemblableBin
                ? " This is a non-assemblable bin: just count each item."
                : " Count each item as Assembled or Unassembled."}
            </p>
          </CardContent>
        </Card>
      )}

      {/* Movement Warning Banner */}
      {staleCount > 0 && summary.status === "IN_PROGRESS" && (
        <Card className="border-amber-300 border-l-4 border-l-amber-500 rounded-lg shadow-none bg-amber-50/70">
          <CardContent className="p-3 flex items-center gap-2.5">
            <AlertTriangle className="h-4 w-4 text-amber-700 shrink-0" aria-hidden="true" />
            <p className="text-xs font-medium text-amber-900 flex-1 tabular-nums">
              {staleCount} item{staleCount > 1 ? "s" : ""} had stock movements since count started
            </p>
            <button
              type="button"
              onClick={() => void handleRefreshSystemQty()}
              disabled={refreshing}
              className="shrink-0 min-h-[38px] inline-flex items-center gap-1 text-xs font-semibold text-amber-900 bg-white border border-amber-300 hover:bg-amber-100 px-3 rounded-lg disabled:opacity-50 cursor-pointer"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} aria-hidden="true" /> Refresh
            </button>
          </CardContent>
        </Card>
      )}

      {/* Status Banners */}
      {summary.status === "APPROVED" && (
        <Card className="border-green-200 border-l-4 border-l-green-600 rounded-lg shadow-none bg-green-50/70">
          <CardContent className="p-3.5 flex items-center gap-2.5">
            <ShieldCheck className="h-5 w-5 text-green-700 shrink-0" aria-hidden="true" />
            <div>
              <p className="text-sm font-bold text-green-950">Approved</p>
              <p className="text-xs text-green-800 tabular-nums">
                By {summary.approvedBy?.name} on {summary.approvedAt ? formatDateTime(summary.approvedAt) : "—"}
              </p>
            </div>
          </CardContent>
        </Card>
      )}
      {summary.status === "REJECTED" && (
        <Card className="border-red-200 border-l-4 border-l-red-600 rounded-lg shadow-none bg-red-50/70">
          <CardContent className="p-3.5 flex items-center gap-2.5">
            <XCircle className="h-5 w-5 text-red-700 shrink-0" aria-hidden="true" />
            <div>
              <p className="text-sm font-bold text-red-950">Rejected</p>
              {summary.rejectionReason && <p className="text-xs text-red-800">{summary.rejectionReason}</p>}
            </div>
          </CardContent>
        </Card>
      )}

      {/* Action Buttons */}
      {(summary.status === "COMPLETED" || summary.status === "APPROVED") && !showApproveActions && (
        <Link
          href={`/stock-audit/${id}/review`}
          className="w-full flex items-center justify-center gap-2 bg-[#185ad8] hover:bg-[#1047b3] text-white min-h-[48px] rounded-lg text-sm font-semibold focus-ring transition-colors"
        >
          <Table className="h-4 w-4" aria-hidden="true" /> Review Table View
        </Link>
      )}

      {showApproveActions && (
        <div className="space-y-2">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <Link
              href={`/stock-audit/${id}/review`}
              className="w-full flex items-center justify-center gap-2 bg-[#11633e] hover:bg-[#0d4f31] text-white min-h-[48px] rounded-lg text-sm font-semibold focus-ring transition-colors"
            >
              <ShieldCheck className="h-4 w-4" aria-hidden="true" /> Review differences &amp; approve →
            </Link>
            <button
              type="button"
              onClick={() => setShowRejectModal(true)}
              disabled={actionLoading}
              className="w-full flex items-center justify-center gap-2 bg-white border border-red-200 hover:bg-red-50 text-red-600 min-h-[48px] rounded-lg text-sm font-semibold disabled:opacity-50 focus-ring cursor-pointer"
            >
              <XCircle className="h-4 w-4" aria-hidden="true" /> Reject
            </button>
          </div>
          <p className="text-[11px] text-slate-500">
            The review table lists every difference between counted and system stock, and is where you choose whether the counts become system stock or are only recorded.
          </p>
        </div>
      )}

      {summary.status === "REJECTED" && isAssignee && (
        <button
          type="button"
          onClick={() => void handleStatusChange("IN_PROGRESS")}
          disabled={actionLoading}
          className="w-full flex items-center justify-center gap-2 bg-[#185ad8] hover:bg-[#1047b3] text-white min-h-[48px] rounded-lg text-sm font-semibold disabled:opacity-50 focus-ring cursor-pointer"
        >
          <Play className="h-4 w-4" aria-hidden="true" /> {actionLoading ? "Starting…" : "Re-start Counting"}
        </button>
      )}

      {summary.status === "PENDING" && isAssignee && (
        <button
          type="button"
          onClick={() => void handleStatusChange("IN_PROGRESS")}
          disabled={actionLoading}
          className="w-full flex items-center justify-center gap-2 bg-[#185ad8] hover:bg-[#1047b3] text-white min-h-[48px] rounded-lg text-sm font-semibold disabled:opacity-50 focus-ring cursor-pointer"
        >
          <Play className="h-4 w-4" aria-hidden="true" /> {actionLoading ? "Starting…" : "Start Counting"}
        </button>
      )}

      {summary.status === "IN_PROGRESS" && (
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => void handleManualSave()}
            disabled={saving || dirtyRef.current.size === 0}
            className="flex-1 flex items-center justify-center gap-2 bg-white border border-slate-300 hover:bg-slate-50 text-slate-900 min-h-[48px] rounded-lg text-sm font-semibold disabled:opacity-50 focus-ring cursor-pointer"
          >
            <Save className="h-4 w-4" aria-hidden="true" />
            {saving ? "Saving…" : autoSaveStatus === "saved" ? "Saved ✓" : `Save (${dirtyRef.current.size})`}
          </button>
          <button
            type="button"
            onClick={async () => {
              if (dirtyRef.current.size > 0) await handleManualSave();
              if (remaining > 0) {
                setActionError(
                  `${remaining} item${remaining === 1 ? "" : "s"} still uncounted. Tap "0 ✓" on any shelf that is genuinely empty, or "Record 0 for all uncounted" on the Uncounted tab, then Complete.`
                );
                return;
              }
              setActionError("");
              void handleStatusChange("COMPLETED");
            }}
            disabled={actionLoading || saving}
            className="flex-1 flex items-center justify-center gap-2 bg-[#11633e] hover:bg-[#0d4f31] text-white min-h-[48px] rounded-lg text-sm font-semibold disabled:opacity-50 focus-ring cursor-pointer"
          >
            <CheckCircle2 className="h-4 w-4" aria-hidden="true" /> {actionLoading ? "…" : "Complete"}
          </button>
        </div>
      )}

      {/* Auto-save indicator */}
      {autoSaveStatus !== "idle" && summary.status === "IN_PROGRESS" && (
        <p role="status" className={`text-xs text-center font-medium ${autoSaveStatus === "saving" ? "text-slate-500" : "text-green-700"}`}>
          {autoSaveStatus === "saving" ? "Auto-saving…" : "Auto-saved ✓"}
        </p>
      )}

      {/* Tabs, Search, Items */}
      <div role="tablist" aria-label="Audit count filters" className="flex bg-slate-100 border border-slate-200/80 rounded-lg p-1 gap-1 overflow-x-auto">
        {(["uncounted", "counted", "zero", "all"] as const).map((t) => {
          const count =
            t === "uncounted" ? tabCounts.uncounted
            : t === "counted" ? tabCounts.counted
            : t === "zero" ? tabCounts.zero
            : tabCounts.total;
          const label =
            t === "uncounted" ? "Uncounted"
            : t === "counted" ? "Stock > 0"
            : t === "zero" ? "Zero Stock"
            : "All";
          const selected = tab === t;
          return (
            <button
              key={t}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => { setTab(t); setSearch(""); }}
              className={`relative flex-1 min-h-[40px] px-2 py-1.5 rounded-md text-xs font-semibold tabular-nums whitespace-nowrap transition-colors focus-ring cursor-pointer ${
                selected
                  ? "bg-white text-slate-900 shadow-2xs ring-1 ring-slate-300/80 after:absolute after:inset-x-2 after:bottom-0.5 after:border-b-2 after:border-slate-900"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              {label} ({count})
            </button>
          );
        })}
      </div>

      {/* RECORD 0 FOR ALL UNCOUNTED (R4) */}
      {tab === "uncounted" && !debouncedSearch && isAssignee && summary.status === "IN_PROGRESS" && tabCounts.uncounted > 0 && (
        <button
          type="button"
          onClick={() => void openZeroSheet()}
          disabled={zeroing || saving || actionLoading}
          className="w-full flex items-center justify-center gap-2 border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 min-h-[44px] rounded-lg text-xs font-semibold disabled:opacity-50 focus-ring tabular-nums cursor-pointer"
        >
          <CheckCircle2 className="h-4 w-4" aria-hidden="true" /> Record 0 for all {tabCounts.uncounted} uncounted
        </button>
      )}

      {/* Search + Quick Mode Toggle */}
      <search aria-label="Search audit lines" className="flex gap-2">
        <div className="relative flex-1">
          <label htmlFor="audit-line-search" className="sr-only">
            Search name, SKU, or brand
          </label>
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400 pointer-events-none" aria-hidden="true" />
          <Input
            id="audit-line-search"
            name="search"
            type="search"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            placeholder="Search name, SKU, brand (typos ok)…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="pl-9 pr-9 min-h-[44px] lg:min-h-[40px] bg-white border-slate-200 rounded-lg"
          />
          {search && (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => setSearch("")}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1.5 text-slate-400 hover:text-slate-700 focus-ring rounded"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}
        </div>
        {summary.status === "IN_PROGRESS" && (
          <button
            type="button"
            aria-pressed={quickMode}
            onClick={() => setQuickMode(!quickMode)}
            className={`shrink-0 min-h-[44px] lg:min-h-[40px] inline-flex items-center gap-1.5 px-3 rounded-lg text-xs font-semibold border transition-colors cursor-pointer ${
              quickMode
                ? "bg-[#185ad8] border-[#185ad8] text-white"
                : "bg-white border-slate-200 text-slate-700 hover:bg-slate-50"
            }`}
          >
            <Zap className="h-3.5 w-3.5" aria-hidden="true" /> Quick
          </button>
        )}
      </search>

      {/* Hide zero-count toggle removed — zeros now have their own "Zero" tab */}

      {/* Items */}
      {loadingItems ? (
        <SkeletonList count={5} type="card" />
      ) : (
        <div className="space-y-2">
          {items.map((item) => {
            const val = counts[item.id];
            const displayVal = val ?? item.countedQty;
            const variance = displayVal !== null && displayVal !== undefined ? displayVal - item.systemQty : null;
            const isCounted = displayVal !== null && displayVal !== undefined;

            if (quickMode && summary.status === "IN_PROGRESS") {
              // Quick Count Mode — compact row: the two halves of the count, stacked.
              const qSplit = splitOf(item);
              return (
                <div key={item.id} ref={(el) => { itemRefs.current[item.id] = el; }}
                  className={`p-2 rounded-lg border ${isCounted ? "border-green-200 bg-green-50/50" : "border-slate-200"}`}>
                  <div className="flex items-center gap-2 mb-1.5">
                    <div className="flex-1 min-w-0">
                      <p className="text-xs font-medium text-slate-900 truncate">{item.product.name}</p>
                      <p className="text-[11px] text-slate-400 tabular-nums">{item.product.sku} {item.product.brand ? `| ${item.product.brand.name}` : ""}</p>
                    </div>
                    <div className="text-right shrink-0">
                      <p className="text-[11px] text-slate-400">Sys</p>
                      <p className="text-xs font-semibold text-slate-600 tabular-nums">{item.systemQty}</p>
                    </div>
                    {variance !== null && (
                      <p className={`text-xs font-bold shrink-0 min-w-[30px] text-right tabular-nums ${variance === 0 ? "text-green-600" : "text-red-600"}`}>
                        {variance > 0 ? "+" : ""}{variance}
                      </p>
                    )}
                  </div>
                  <div className="space-y-1">
                    {nonAssemblableBin ? (
                      // R32: a non-assemblable bin has no condition to record — one number.
                      <SplitStepper compact label="Count" value={displayVal ?? 0}
                        onChange={(n) => setCount(item.id, n)} />
                    ) : (
                      <>
                        <SplitStepper compact label="Assembled" value={qSplit.assembled}
                          onChange={(n) => setSplit(item.id, { ...qSplit, assembled: n })} />
                        <SplitStepper compact label="Unassembled" value={qSplit.unassembled}
                          onChange={(n) => setSplit(item.id, { ...qSplit, unassembled: n })} />
                      </>
                    )}
                    {/* EXPLICIT ZERO: "I looked and there are none" — both halves 0, and the
                        line counts as counted. The steppers alone cannot say it. */}
                    {!isCounted && (
                      <button
                        onClick={() => nonAssemblableBin ? setCount(item.id, 0) : setSplit(item.id, { assembled: 0, unassembled: 0 })}
                        title="Record zero — none found"
                        className="w-full h-9 flex items-center justify-center rounded-lg border border-slate-300 bg-white text-xs font-semibold text-slate-600 active:bg-slate-100"
                      >
                        0 ✓ None found
                      </button>
                    )}
                  </div>
                  {isCounted && item.countedAt && (
                    <p className="text-[10px] text-slate-400 mt-1 tabular-nums">
                      Counted: {formatDateTime(item.countedAt)}
                    </p>
                  )}
                </div>
              );
            }

            // Card View (default)
            return (
              <div key={item.id} ref={(el: HTMLDivElement | null) => { if (el) itemRefs.current[item.id] = el; }}>
              <Card className={`${isCounted ? "border-l-4 border-l-green-400" : ""}`}>
                <CardContent className="p-3">
                  <div className="flex items-start justify-between mb-1">
                    <div className="flex-1 min-w-0 mr-2">
                      <p className="text-sm font-medium text-slate-900">{item.product.name}</p>
                      <p className="text-xs text-slate-500 tabular-nums">
                        {item.product.sku}
                        {item.product.brand ? ` | ${item.product.brand.name}` : ""}
                        {item.product.category ? ` | ${item.product.category.name}` : ""}
                        {item.product.bin ? ` | ${item.product.bin.code}` : ""}
                      </p>
                    </div>
                    <div className="text-right shrink-0">
                      <p className="text-xs text-slate-500">System</p>
                      <p className="text-sm font-bold text-slate-900 tabular-nums">{item.systemQty}</p>
                    </div>
                  </div>

                  {summary.status === "IN_PROGRESS" ? (
                    <div className="space-y-2 mt-2">
                      {/* The count, in two halves (plan 1709, R11, Q42): what is built and what
                          is still boxed. The total — what "System" and the variance compare
                          against — is their sum. */}
                      {(() => {
                        const cSplit = splitOf(item);
                        return (
                          <div className="space-y-1.5">
                            {nonAssemblableBin ? (
                              // R32: a non-assemblable bin — no Assembled / Unassembled, just
                              // the count. Its items are non-assembly because the bin is.
                              <SplitStepper label="Count" value={displayVal ?? 0}
                                onChange={(n) => setCount(item.id, n)} />
                            ) : (
                              <>
                                <SplitStepper label="Assembled" value={cSplit.assembled}
                                  onChange={(n) => setSplit(item.id, { ...cSplit, assembled: n })} />
                                <SplitStepper label="Unassembled" value={cSplit.unassembled}
                                  onChange={(n) => setSplit(item.id, { ...cSplit, unassembled: n })} />
                              </>
                            )}
                            <div className="flex items-center gap-2">
                              {/* EXPLICIT ZERO. Complete needs every line counted, and "counted"
                                  means countedQty is not null — the steppers cannot say "I looked
                                  and there are none". */}
                              {!isCounted ? (
                                <button
                                  onClick={() => nonAssemblableBin ? setCount(item.id, 0) : setSplit(item.id, { assembled: 0, unassembled: 0 })}
                                  title="Record zero — none found"
                                  className="h-10 flex-1 flex items-center justify-center rounded-lg border border-slate-300 bg-white text-xs font-semibold text-slate-600 active:bg-slate-100"
                                >
                                  0 ✓ None found
                                </button>
                              ) : (
                                <p className="flex-1 text-xs text-slate-600 tabular-nums">
                                  Total <span className="font-semibold text-slate-900">{displayVal}</span>
                                  {item.countedAt && (
                                    <span className="text-[11px] text-slate-400 ml-1.5 font-normal">
                                      · {formatDateTime(item.countedAt)}
                                    </span>
                                  )}
                                </p>
                              )}
                              {variance !== null && (
                                <div className={`text-right shrink-0 min-w-[50px] ${variance === 0 ? "text-green-600" : "text-red-600"}`}>
                                  <p className="text-xs">Var</p>
                                  <p className="text-sm font-bold tabular-nums">{variance > 0 ? "+" : ""}{variance}</p>
                                </div>
                              )}
                            </div>
                          </div>
                        );
                      })()}
                    </div>
                  ) : item.countedQty !== null ? (
                    <div className="mt-2 text-xs tabular-nums space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-slate-700">Counted <span className="font-semibold">{item.countedQty}</span></span>
                        {!nonAssemblableBin && item.assembledQty !== null && item.unassembledQty !== null && (
                          <span className="text-slate-500">({item.assembledQty} assembled · {item.unassembledQty} unassembled)</span>
                        )}
                        {item.variance === 0 ? (
                          <span className="text-green-600">· matches</span>
                        ) : item.variance !== null ? (
                          <span className={`font-medium ${item.variance > 0 ? "text-green-600" : "text-red-600"}`}>
                            · {item.variance > 0 ? "+" : ""}{item.variance} vs system
                          </span>
                        ) : null}
                      </div>
                      {item.countedAt && (
                        <p className="text-[11px] text-slate-400">
                          Counted on {formatDateTime(item.countedAt)}
                        </p>
                      )}
                    </div>
                  ) : null}
                </CardContent>
              </Card>
              </div>
            );
          })}

          {items.length === 0 && !loadingItems && (
            <p className="text-sm text-slate-400 text-center py-8">
              {search
                ? "No items match — try a different spelling"
                : tabCounts.total === 0 && summary.bin
                  ? `Nothing is recorded in bin ${summary.bin.code} yet. Add what you find below.`
                  : tab === "counted"
                    ? "No items counted with stock > 0 yet"
                    : tab === "zero"
                      ? "No items recorded as zero stock yet"
                      : tab === "uncounted"
                        ? "All items have been counted!"
                        : "No items in this count"}
            </p>
          )}

          {items.length >= 500 && (
            <p className="text-xs text-slate-400 text-center py-2">
              Showing first 500 results. Use search to find specific items.
            </p>
          )}
        </div>
      )}

      {/* ADD A PRODUCT (plan 2109, Q26) */}
      {summary.status === "IN_PROGRESS" && isAssignee && summary.bin && (
        <Card className="border-slate-200 rounded-lg shadow-none bg-white">
          <CardContent className="p-3.5">
            <p className="text-xs font-bold text-slate-900 mb-0.5">Found something not in this list?</p>
            <p className="text-[11px] text-slate-500 mb-2">
              Search any product and add it to this count of bin <span className="font-mono font-semibold text-slate-800">{summary.bin.code}</span>.
            </p>
            <search aria-label="Search catalog to add product">
              <div className="relative">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400 pointer-events-none" aria-hidden="true" />
                <Input
                  type="search"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  placeholder="Search name or SKU to add…"
                  value={addQuery}
                  onChange={(e) => {
                    const v = e.target.value;
                    setAddQuery(v);
                    if (v.trim().length < 2) {
                      setAddHits([]);
                      setAddSearching(false);
                    } else {
                      setAddSearching(true);
                    }
                  }}
                  className="pl-9 min-h-[44px] border-slate-200 rounded-lg"
                />
              </div>
            </search>
            {addSearching && <p className="text-[11px] text-slate-400 mt-2">Searching…</p>}
            {!addSearching && addQuery.trim().length >= 2 && addHits.length === 0 && (
              <p className="text-[11px] text-slate-400 mt-2">No product matches &quot;{addQuery}&quot;.</p>
            )}
            {addHits.length > 0 && (
              <div className="mt-2 space-y-1.5 max-h-60 overflow-y-auto">
                {addHits.map((hit) => (
                  <button
                    key={hit.id}
                    onClick={() => void handleAddProduct(hit)}
                    disabled={adding !== null}
                    className="w-full min-h-[44px] text-left p-2.5 border border-slate-200 rounded-lg bg-white hover:border-blue-400 active:bg-blue-50 disabled:opacity-50 focus-ring"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <p className="text-xs font-medium text-slate-900 truncate">{hit.name}</p>
                        <p className="text-[11px] text-slate-400 truncate">
                          {hit.sku} · {hit.brand?.name || "No brand"} · {hit.category?.name || "No category"}
                        </p>
                      </div>
                      <span className="shrink-0 text-[11px] font-medium text-blue-600">
                        {adding === hit.id ? "Adding…" : "+ Add"}
                      </span>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      )}



      {/* Record-zero Bottom Sheet (R4) */}
      {showZeroSheet && (
        <div className="fixed inset-0 z-[60] flex items-end justify-center bg-black/40" onClick={() => { if (!zeroing) setShowZeroSheet(false); }}>
          <div className="w-full max-w-lg bg-white rounded-t-2xl p-4 pb-8 safe-bottom" onClick={(e) => e.stopPropagation()}>
            <div className="w-10 h-1 bg-slate-300 rounded-full mx-auto mb-4" />
            <h3 className="text-base font-bold text-slate-900 mb-2">Record 0 for all uncounted?</h3>
            <p className="text-sm text-slate-700 mb-2 tabular-nums">
              <span className="font-semibold">{tabCounts.uncounted}</span> item{tabCounts.uncounted === 1 ? "" : "s"} you have not counted will be recorded as <span className="font-semibold">0 — none found</span>.
            </p>
            <p className="text-xs text-slate-500 mb-4">
              You can still change any line afterwards. Complete will then be allowed. This is recorded in the activity log under your name.
            </p>
            <div className="flex gap-2">
              <button onClick={() => setShowZeroSheet(false)} disabled={zeroing}
                className="flex-1 min-h-[44px] rounded-lg text-sm font-medium bg-slate-100 text-slate-700 disabled:opacity-50">
                Cancel
              </button>
              <button onClick={() => void handleZeroUncounted()} disabled={zeroing}
                className="flex-1 min-h-[44px] rounded-lg text-sm font-medium bg-[#185ad8] hover:bg-[#1047b3] text-white transition-colors disabled:opacity-50 tabular-nums">
                {zeroing ? "Recording..." : `Record 0 for ${tabCounts.uncounted}`}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Rejection Bottom Sheet Modal */}
      {showRejectModal && (
        <div className="fixed inset-0 z-[60] flex items-end justify-center bg-black/40" onClick={() => setShowRejectModal(false)}>
          <div className="w-full max-w-lg bg-white rounded-t-2xl p-4 pb-8 safe-bottom" onClick={(e) => e.stopPropagation()}>
            <div className="w-10 h-1 bg-slate-300 rounded-full mx-auto mb-4" />
            <h3 className="text-base font-bold text-slate-900 mb-3">Reject Stock Count</h3>
            <div className="flex flex-wrap gap-2 mb-3">
              {["Counts seem off", "Missing items", "Recount needed", "Wrong bin"].map((r) => (
                <button key={r} onClick={() => setRejectReason(r)}
                  className={`px-3 py-1.5 rounded-full text-xs font-medium border transition-colors ${
                    rejectReason === r ? "bg-red-50 border-red-300 text-red-700" : "bg-white border-slate-200 text-slate-600"
                  }`}>
                  {r}
                </button>
              ))}
            </div>
            <textarea
              placeholder="Add details (optional)..."
              value={rejectReason}
              onChange={(e) => setRejectReason(e.target.value)}
              className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-red-400 min-h-[80px] mb-3"
            />
            <div className="flex gap-2">
              <button onClick={() => setShowRejectModal(false)}
                className="flex-1 py-2.5 rounded-lg text-sm font-medium bg-slate-100 text-slate-700">
                Cancel
              </button>
              <button onClick={handleReject} disabled={!rejectReason}
                className="flex-1 py-2.5 rounded-lg text-sm font-medium bg-red-600 text-white disabled:opacity-50">
                Reject
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {showDeleteConfirm && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40" onClick={() => setShowDeleteConfirm(false)}>
          <div className="bg-white rounded-2xl p-5 mx-4 max-w-sm w-full" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-base font-bold text-slate-900 mb-2">Delete Stock Count?</h3>
            <p className="text-sm text-slate-500 mb-4">This cannot be undone. All counted data will be lost.</p>
            <div className="flex gap-2">
              <button onClick={() => setShowDeleteConfirm(false)} className="flex-1 py-2.5 rounded-lg text-sm font-medium bg-slate-100 text-slate-700">Cancel</button>
              <button onClick={() => { setShowDeleteConfirm(false); handleDelete(); }} disabled={deleting}
                className="flex-1 py-2.5 rounded-lg text-sm font-medium bg-red-600 text-white disabled:opacity-50">
                {deleting ? "Deleting..." : "Delete"}
              </button>
            </div>
          </div>
        </div>
      )}

      <ActionConfirmation
        open={!!receipt}
        onClose={() => setReceipt(null)}
        type="success"
        title="Stock Count Completed"
        referenceId={receipt?.referenceId || ""}
        performedBy={(session?.user as { name?: string })?.name}
        items={receipt?.items}
        details="Screenshot and share on the WhatsApp group for verification."
      />
    </div>
  );
}

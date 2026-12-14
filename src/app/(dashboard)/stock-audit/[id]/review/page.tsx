"use client";

import { useState, useEffect, useCallback, useRef, use } from "react";
import { useSession } from "next-auth/react";
import { usePermissions } from "@/lib/use-permissions";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { Loader2, Download, ShieldCheck, XCircle, X, AlertTriangle, Printer } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { ErrorBanner } from "@/components/ui/error-banner";
import { ActionConfirmation } from "@/components/ui/action-confirmation";
import { WorkbenchHeader, KpiTile } from "@/components/ui/workbench";
import { SupervisorHelpButton } from "@/components/ui/supervisor-help-button";
import { exportToExcel, type ExportColumn } from "@/lib/export";
import { apiTry } from "@/lib/api-client";
import { formatDateTime } from "@/lib/utils";
import { createLogger } from "@/lib/logger";

const log = createLogger("stock-audit:review");

interface StockCountItem {
  id: string;
  binId?: string | null;
  systemQty: number;
  countedQty: number | null;
  variance: number | null;
  /** Stock in the audit's scope NOW, as opposed to `systemQty`, the snapshot at raise time. */
  liveQty?: number;
  notes: string | null;
  countedAt: string | null;
  bin?: { id: string; code: string; name: string } | null;
  product: {
    name: string;
    sku: string;
    currentStock: number;
    category: { name: string } | null;
    brand: { name: string } | null;
    bin: { code: string; location: string } | null;
  };
}

interface MisplacedReviewItem {
  id: string;
  scannedCode: string;
  quantity: number;
  status: "QUEUED" | "MOVED" | "CANCELLED";
  mismatchReason: string;
  product: { name: string; sku: string };
  foundInBin: { code: string };
  homeBin: { code: string } | null;
  movedBy?: { name: string } | null;
}

interface StockCountData {
  id: string;
  countNo: string | null;
  title: string;
  status: string;
  dueDate: string;
  completedAt: string | null;
  notes: string | null;
  assignedToId: string;
  assignedTo: { name: string };
  storeId: string | null;
  warehouseId: string | null;
  warehouse?: { id: string; name: string } | null;
  scopeLabel: string;
  isMultiBin?: boolean;
  totalBins?: number;
  savedBins?: number;
  queuedMisplacedCount?: number;
  misplacedItems?: MisplacedReviewItem[];
  /** True for both single-bin and whole-warehouse multi-bin audits. */
  canCorrectStock: boolean;
  /** Server-resolved RBAC + hierarchy check (Tier 1 Admin may approve own count; Managers cannot). */
  canReviewThisAudit?: boolean;
  bin: { id: string; code: string; name: string; location: string | null; directions: string | null; floor: string | null; zone: string | null; nonAssemblable?: boolean } | null;
  totalItems: number;
  countedItems: number;
  totalVariance: number;
  itemsWithVariance: number;
}

/** What `PUT` answers after "set system stock" — null on a verify-only approval. */
interface AppliedSummary {
  lines: number;
  changed: number;
  netUnits: number;
  zeroLines: number;
  writtenOff: number;
  warehouse: string;
  scope: "bin" | "warehouse_bins";
  bin: string;
  binId: string;
  units: {
    created: number;
    /** Exactly the units this approval coded — what "Print labels" prints (R31). */
    createdUnitIds: string[];
    reactivated?: number;
    reactivatedUnitIds?: string[];
    markedAssembled: number;
    markedUnassembled: number;
    retiredCodes: string[];
  };
}

/** `/api/units/labels` prints at most this many per sheet. */
const MAX_LABELS_PER_SHEET = 500;

type ApproveMode = "verify" | "apply";

const EXPORT_COLS: ExportColumn[] = [
  { header: "SKU", key: "sku" },
  { header: "Product", key: "name" },
  { header: "Brand", key: "brand" },
  { header: "System Qty", key: "systemQty" },
  { header: "Now", key: "liveQty" },
  { header: "Counted Qty", key: "countedQty" },
  { header: "Variance", key: "variance" },
  { header: "Bin", key: "bin" },
];

const REJECTION_REASONS = [
  "Counts seem off",
  "Missing items",
  "Recount section",
  "Wrong bin counted",
  "Incomplete count",
];

const signed = (n: number) => (n > 0 ? `+${n}` : `${n}`);

export default function StockCountReviewPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const router = useRouter();
  const { data: session } = useSession();
  const { canApprove: canApproveCheck } = usePermissions();
  const canApprove = canApproveCheck("stock_audit");
  const canCorrectStockPerm = canApproveCheck("stock_correction");
  // WHOSE audit this is. The API refuses an assignee who tries to sign off their own count;
  // the screen says so up front instead of offering a button that will be refused.
  const currentUserId = (session?.user as { userId?: string } | undefined)?.userId;

  const [actionLoading, setActionLoading] = useState(false);
  const [actionError, setActionError] = useState("");
  const [loadError, setLoadError] = useState("");
  const [data, setData] = useState<StockCountData | null>(null);
  const [items, setItems] = useState<StockCountItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<"all" | "counted" | "zero" | "variance">("counted");
  const [showRejectModal, setShowRejectModal] = useState(false);
  const [rejectReason, setRejectReason] = useState("");
  const [selectedChip, setSelectedChip] = useState<string | null>(null);

  // The approver's choice. "verify" records the differences and leaves stock alone;
  // "apply" sets system stock to the counted quantities. Approve always goes through the
  // confirm sheet — nothing that overwrites stock fires on a single tap.
  const [mode, setMode] = useState<ApproveMode>("verify");
  const [approvalNotes, setApprovalNotes] = useState("");
  const [showApproveSheet, setShowApproveSheet] = useState(false);
  const [approved, setApproved] = useState<{ mode: ApproveMode; applied: AppliedSummary | null } | null>(null);
  const approveDialogRef = useRef<HTMLDialogElement>(null);
  const rejectDialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dlg = approveDialogRef.current;
    if (!dlg) return;
    if (showApproveSheet) {
      if (!dlg.open) dlg.showModal();
    } else if (dlg.open) {
      dlg.close();
    }
  }, [showApproveSheet]);

  useEffect(() => {
    const dlg = rejectDialogRef.current;
    if (!dlg) return;
    if (showRejectModal) {
      if (!dlg.open) dlg.showModal();
    } else if (dlg.open) {
      dlg.close();
    }
  }, [showRejectModal]);

  // No synchronous setState before the first await: `loading` starts true, and the retry
  // button resets it itself, so the mount effect never sets state in its own body
  // (react-hooks/set-state-in-effect).
  const load = useCallback(() => {
    void Promise.all([
      apiTry<StockCountData>(`/api/stock-counts/${id}`),
      apiTry<{ items: StockCountItem[] } | StockCountItem[]>(`/api/stock-counts/${id}/items?filter=all&limit=10000`),
    ]).then(([summaryRes, itemsRes]) => {
      if (summaryRes.error || !summaryRes.data) {
        log.error("could not load stock count", { countId: id, message: summaryRes.error });
        setLoadError(summaryRes.error ?? "Could not load this stock count");
        return;
      }
      if (itemsRes.error || !itemsRes.data) {
        log.error("could not load count lines", { countId: id, message: itemsRes.error });
        setLoadError(itemsRes.error ?? "Could not load the count lines");
        return;
      }
      setData(summaryRes.data);
      if (
        summaryRes.data.canCorrectStock &&
        (summaryRes.data.queuedMisplacedCount ?? 0) === 0
      ) {
        setMode("apply");
      }
      setItems(Array.isArray(itemsRes.data) ? itemsRes.data : itemsRes.data.items);
    }).finally(() => setLoading(false));
  }, [id]);

  useEffect(() => { void load(); }, [load]);

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <Loader2 className="h-6 w-6 animate-spin text-slate-400" />
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="py-6">
        <ErrorBanner message={loadError} onRetry={() => { setLoading(true); setLoadError(""); void load(); }} />
        <Link href="/stock-audit" className="text-blue-600 text-sm mt-3 inline-block">Back to audits</Link>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="text-center py-12">
        <p className="text-slate-500">Stock count not found</p>
        <Link href="/stock-audit" className="text-blue-600 text-sm mt-2 inline-block">Back</Link>
      </div>
    );
  }

  const isAssignee = currentUserId !== undefined && data.assignedToId === currentUserId;
  const binScopeLabel = data.isMultiBin
    ? `all ${data.totalBins ?? 0} bins at ${data.warehouse?.name ?? data.scopeLabel}`
    : data.bin
      ? `bin ${data.bin.code} at ${data.scopeLabel}`
      : data.scopeLabel;
  const queuedMisplaced = data.queuedMisplacedCount ?? 0;
  // Tier 1 Admin may approve their own count; Managers & Staff remain blocked from self-approval.
  const mayApproveHere =
    data.status === "COMPLETED" &&
    (data.canReviewThisAudit !== undefined ? data.canReviewThisAudit : canApprove && !isAssignee);

  // What stock in the scope is NOW, per line. The items route sends `liveQty`; a response
  // without it (an older server) falls back to the snapshot so nothing renders undefined.
  const isHistorical = data.status === "APPROVED" || data.status === "REJECTED";
  const liveOf = (i: StockCountItem) => (isHistorical ? i.systemQty : (i.liveQty ?? i.systemQty));
  const effectiveVarianceOf = (i: StockCountItem) =>
    i.countedQty === null
      ? null
      : isHistorical
        ? (i.variance ?? i.countedQty - i.systemQty)
        : i.countedQty - liveOf(i);
  const anyStale = !isHistorical && items.some((i) => i.liveQty !== undefined && i.liveQty !== i.systemQty);

  // The differences the approver is deciding on — against LIVE stock, which is what "set
  // system stock" would actually change. The summary cards above keep the snapshot figures
  // the counter worked from; both are shown, neither pretends to be the other.
  const countedLines = items.filter((i) => i.countedQty !== null);
  const differing = countedLines.filter((i) => (effectiveVarianceOf(i) ?? 0) !== 0);
  const netUnits = differing.reduce((sum, i) => sum + (effectiveVarianceOf(i) ?? 0), 0);
  const zeroLines = countedLines.filter((i) => i.countedQty === 0);
  const writtenOff = zeroLines.reduce((sum, i) => sum + liveOf(i), 0);

  const filtered = tab === "counted"
    ? items.filter((i) => i.countedQty !== null && (i.countedQty ?? 0) > 0)
    : tab === "zero"
    ? items.filter((i) => i.countedQty === 0)
    : tab === "variance"
    ? items.filter((i) => {
        const v = effectiveVarianceOf(i);
        return v !== null && v !== 0;
      })
    : items.filter((i) => i.systemQty > 0 || liveOf(i) > 0 || (i.countedQty ?? 0) > 0);

  const exportData = filtered.map((i) => ({
    sku: i.product.sku,
    name: i.product.name,
    brand: i.product.brand?.name || "—",
    systemQty: i.systemQty,
    liveQty: liveOf(i),
    countedQty: i.countedQty ?? "—",
    variance: effectiveVarianceOf(i) ?? "—",
    bin: i.bin?.code || i.product.bin?.code || "—",
  }));

  // Guard against mode="apply" if user lacks stock_correction.approve
  const effectiveMode: ApproveMode =
    mode === "apply" && (!data.canCorrectStock || !canCorrectStockPerm) ? "verify" : mode;
  const applyReady = effectiveMode === "verify" || (data.canCorrectStock && queuedMisplaced === 0);

  const handleApprove = async () => {
    setActionLoading(true);
    setActionError("");
    const body: Record<string, unknown> = { status: "APPROVED" };
    if (effectiveMode === "apply") {
      body.applyToStock = true;
      if (approvalNotes.trim()) body.notes = approvalNotes.trim();
    }
    const { data: res, error } = await apiTry<{ applied: AppliedSummary | null }>(`/api/stock-counts/${id}`, {
      method: "PUT",
      json: body,
      timeoutMs: 60_000,
    });
    setActionLoading(false);
    setShowApproveSheet(false);
    if (error) {
      // The API's sentence, verbatim — it names the reason (a warehouse gone inactive, a
      // count that changed underneath, an assignee signing their own work).
      log.error("approve failed", { countId: id, mode: effectiveMode, message: error });
      setActionError(error);
      return;
    }
    log.info("stock count approved", {
      countId: id,
      mode: effectiveMode,
      changed: res?.applied?.changed ?? 0,
      unitsCreated: res?.applied?.units?.created ?? 0,
    });
    setApproved({ mode: effectiveMode, applied: res?.applied ?? null });
  };

  const handleReject = async () => {
    const reason = selectedChip && rejectReason
      ? `${selectedChip}: ${rejectReason}`
      : selectedChip || rejectReason || "No reason given";
    setActionLoading(true);
    setActionError("");
    const { error } = await apiTry(`/api/stock-counts/${id}`, {
      method: "PUT",
      json: { status: "REJECTED", rejectionReason: reason },
      timeoutMs: 60_000,
    });
    setActionLoading(false);
    setShowRejectModal(false);
    if (error) {
      log.error("reject failed", { countId: id, message: error });
      setActionError(error);
      return;
    }
    router.push("/stock-audit");
  };

  const getVarianceColor = (v: number | null) => {
    if (v === null || v === 0) return "border-l-green-500 bg-green-50/50";
    if (Math.abs(v) <= 2) return "border-l-amber-500 bg-amber-50/50";
    return "border-l-red-500 bg-red-50/50";
  };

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

      <WorkbenchHeader
        eyebrow={`Stock Audit Review${data.countNo ? ` · ${data.countNo}` : ""}`}
        title={data.title}
        backHref="/stock-audit"
        backLabel="All audits"
        badge={
          <Badge variant={data.status === "COMPLETED" ? "success" : data.status === "APPROVED" ? "success" : data.status === "REJECTED" ? "danger" : "info"}>
            {data.status === "IN_PROGRESS" ? "In Progress" : data.status.charAt(0) + data.status.slice(1).toLowerCase()}
          </Badge>
        }
        subtitle={
          <div className="space-y-1 mt-0.5 tabular-nums">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-500">
              <span className="font-semibold text-slate-800">{data.assignedTo.name}</span>
              <span>· {data.scopeLabel}</span>
              {data.bin && (
                <span>
                  · Bin <span className="rounded bg-slate-900 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-white">{data.bin.code}</span>{" "}
                  ({data.bin.name}){data.bin.floor ? ` Fl ${data.bin.floor}` : ""}{data.bin.zone ? ` Zone ${data.bin.zone}` : ""}
                </span>
              )}
              {data.completedAt && (
                <span className="text-green-700 font-semibold">· Done: {formatDateTime(data.completedAt)}</span>
              )}
            </div>
            {data.bin?.directions && (
              <p className="text-[11px] text-blue-800 bg-blue-50 border border-blue-200 rounded px-2 py-0.5 inline-block">
                Directions: {data.bin.directions}
              </p>
            )}
          </div>
        }
        actions={
          <div className="flex items-center gap-2">
            <SupervisorHelpButton
              moduleKey="stock_audit"
              recordId={data.id}
              recordRef={data.countNo || data.title}
              storeId={data.storeId}
              warehouseId={data.warehouseId}
              onResolved={() => { void load(); }}
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-[44px] sm:min-h-[38px]"
              onClick={() => exportToExcel(exportData as unknown as Record<string, unknown>[], EXPORT_COLS, data.title)}
            >
              <Download className="h-3.5 w-3.5 mr-1.5" aria-hidden="true" /> Export Excel
            </Button>
          </div>
        }
      />

      {/* Summary cards — the snapshot figures the counter worked from */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
        <KpiTile
          label="Total Lines"
          value={data.totalItems.toLocaleString("en-IN")}
        />
        <KpiTile
          label="Counted"
          value={data.countedItems.toLocaleString("en-IN")}
          tone="info"
        />
        <KpiTile
          label="Items Differ"
          value={data.itemsWithVariance.toLocaleString("en-IN")}
          tone={data.itemsWithVariance > 0 ? "warning" : "success"}
        />
        <KpiTile
          label="Net Units"
          value={signed(data.totalVariance)}
          tone={data.totalVariance === 0 ? "success" : "danger"}
        />
      </div>

      {/* Differences — against stock as it is NOW, which is what an approval would change */}
      {mayApproveHere && (
        <Card className="border-slate-200 rounded-lg shadow-none bg-white">
          <CardContent className="p-3.5">
            <p className="text-xs font-bold text-slate-900 mb-1">Differences against current stock</p>
            <p className="text-xs text-slate-600 tabular-nums">
              <span className="font-semibold text-slate-900">{differing.length}</span> line{differing.length === 1 ? "" : "s"} differ
              {" · "}net <span className={`font-semibold ${netUnits === 0 ? "text-green-700" : netUnits > 0 ? "text-blue-700" : "text-red-700"}`}>{signed(netUnits)}</span> units
              {zeroLines.length > 0 && (
                <>
                  {" · "}
                  <span className="font-semibold text-slate-900">{zeroLines.length}</span> line{zeroLines.length === 1 ? "" : "s"} counted 0
                  {writtenOff > 0 && <> (<span className="font-semibold text-red-700">{writtenOff}</span> units on the books)</>}
                </>
              )}
            </p>
            {anyStale && (
              <p className="text-[11px] text-amber-800 mt-1.5 flex items-start gap-1">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5 text-amber-600" aria-hidden="true" />
                <span>Stock moved since this audit was raised. The <span className="font-semibold">Now</span> column shows what the books hold today; the differences above use it.</span>
              </p>
            )}
          </CardContent>
        </Card>
      )}

      {/* Misplaced Items & Post-Audit Move Status */}
      {(data.misplacedItems?.length ?? 0) > 0 && (
        <Card className="border-amber-200 rounded-xl shadow-none bg-amber-50/40">
          <CardContent className="p-3.5 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-extrabold text-slate-900">
                Misplaced Items Found During Scan ({data.misplacedItems!.length})
              </p>
              {queuedMisplaced > 0 ? (
                <Badge variant="warning">{queuedMisplaced} Pending Move</Badge>
              ) : (
                <Badge variant="success">All Relocated ✓</Badge>
              )}
            </div>
            {queuedMisplaced > 0 && (
              <p className="text-xs text-amber-900">
                Complete the {queuedMisplaced} pending Post-Audit Move Task{queuedMisplaced === 1 ? "" : "s"} on the{" "}
                <Link href={`/stock-audit/${id}`} className="underline font-bold">
                  Audit Screen
                </Link>{" "}
                before choosing &ldquo;Set system stock to the counts&rdquo; so misplaced items are never written off as lost.
              </p>
            )}
            <div className="space-y-1.5 pt-1">
              {data.misplacedItems!.map((m) => (
                <div
                  key={m.id}
                  className="rounded-lg bg-white border border-amber-200/80 px-3 py-2 flex items-center justify-between gap-2 text-xs"
                >
                  <span className="truncate font-medium text-slate-800">
                    {m.product.name} (<span className="font-mono">{m.scannedCode}</span>):{" "}
                    <strong>{m.foundInBin.code}</strong> →{" "}
                    <strong>{m.homeBin?.code ?? "Home Bin"}</strong>
                  </span>
                  <Badge variant={m.status === "MOVED" ? "success" : "warning"}>
                    {m.status === "MOVED" ? "Moved ✓" : "Queued"}
                  </Badge>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      )}

      {/* Filter Tabs */}
      <div role="tablist" aria-label="Review line filters" className="inline-flex max-w-full overflow-x-auto bg-slate-100 border border-slate-200/80 rounded-lg p-1 gap-1">
        {(["counted", "zero", "variance", "all"] as const).map((t) => {
          const selected = tab === t;
          return (
            <button
              key={t}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => setTab(t)}
              className={`relative px-3 min-h-[40px] rounded-md text-xs font-semibold whitespace-nowrap tabular-nums transition-colors focus-ring cursor-pointer ${
                selected
                  ? "bg-white text-slate-900 shadow-2xs ring-1 ring-slate-300/80 after:absolute after:inset-x-2.5 after:bottom-0.5 after:border-b-2 after:border-slate-900"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              {t === "counted" ? `Stock > 0 (${items.filter((i) => (i.countedQty ?? 0) > 0).length})`
                : t === "zero" ? `Zero Stock (${items.filter((i) => i.countedQty === 0).length})`
                : t === "variance" ? `Variance (${items.filter((i) => { const v = effectiveVarianceOf(i); return v !== null && v !== 0; }).length})`
                : `All (${items.filter((i) => i.systemQty > 0 || liveOf(i) > 0 || (i.countedQty ?? 0) > 0).length})`}
            </button>
          );
        })}
      </div>

      {/* The approver's choice, then Approve / Reject */}
      {data.status === "COMPLETED" && canApprove && !mayApproveHere && (
        <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg p-3">
          {isAssignee
            ? "You counted this audit, so self-approval is blocked for your role. An administrator must review and approve it."
            : "This audit was counted by a manager or administrator, so it requires administrator sign-off."}
        </p>
      )}
      {mayApproveHere && (
        <Card className="border-slate-300 rounded-lg shadow-none bg-white">
          <CardContent className="p-4">
            <p className="text-xs font-bold uppercase tracking-[0.04em] text-slate-700 mb-2.5">How do you want to approve?</p>
            <div className="flex flex-col gap-2">
              <label className={`flex items-start gap-2.5 rounded-lg border p-3 cursor-pointer min-h-[44px] ${mode === "verify" ? "border-slate-900 bg-slate-50 ring-1 ring-slate-900" : "border-slate-200 hover:bg-slate-50/60"}`}>
                <input type="radio" name="approve-mode" className="mt-1 accent-slate-900" checked={mode === "verify"} onChange={() => setMode("verify")} />
                <span>
                  <span className="block text-sm font-semibold text-slate-900">Record the differences only</span>
                  <span className="block text-xs text-slate-500 mt-0.5">System stock is unchanged. The variance stays on this audit for reference.</span>
                </span>
              </label>
              {data.canCorrectStock ? (
                canCorrectStockPerm ? (
                  <label className={`flex items-start gap-2.5 rounded-lg border p-3 cursor-pointer min-h-[44px] ${mode === "apply" ? "border-slate-900 bg-slate-50 ring-1 ring-slate-900" : "border-slate-200 hover:bg-slate-50/60"}`}>
                    <input type="radio" name="approve-mode" className="mt-1 accent-slate-900" checked={mode === "apply"} onChange={() => setMode("apply")} />
                    <span className="flex-1 min-w-0">
                      <span className="block text-sm font-semibold text-slate-900">Set system stock to the counts</span>
                      <span className="block text-xs text-slate-500 mt-0.5">
                        {`Every counted line becomes what ${binScopeLabel} holds. Other bins are not touched; the warehouse total moves by this bin's difference. Items without a code get one in this bin. An adjustment entry is written for each line that changes.`}
                      </span>
                    </span>
                  </label>
                ) : (
                  <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs text-slate-500">
                    <p className="font-semibold text-slate-700">Set system stock to the counts (Disabled)</p>
                    <p className="text-[11px] text-amber-800 mt-0.5">
                      Requires <code>stock_correction.approve</code> module permission to apply audit counts to live system stock.
                    </p>
                  </div>
                )
              ) : (
                <p className="text-xs text-slate-500 rounded-lg border border-dashed border-slate-200 p-3">
                  This audit was saved without a bin, so it cannot say which bin a difference belongs
                  to. It can only be approved as a record of the differences — count each bin to
                  correct stock.
                </p>
              )}
            </div>
            <div className="flex gap-2 mt-3.5">
              <button
                type="button"
                onClick={() => setShowApproveSheet(true)}
                disabled={actionLoading || !applyReady}
                className="flex-1 min-h-[48px] flex items-center justify-center gap-2 bg-[#11633e] hover:bg-[#0d4f31] text-white rounded-lg text-sm font-semibold disabled:opacity-50 cursor-pointer focus-ring"
              >
                <ShieldCheck className="h-4 w-4" aria-hidden="true" /> Approve
              </button>
              <button
                type="button"
                onClick={() => setShowRejectModal(true)}
                disabled={actionLoading}
                className="flex-1 min-h-[48px] flex items-center justify-center gap-2 bg-white border border-red-200 hover:bg-red-50 text-red-600 rounded-lg text-sm font-semibold disabled:opacity-50 cursor-pointer focus-ring"
              >
                <XCircle className="h-4 w-4" aria-hidden="true" /> Reject
              </button>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Desktop Stitch Variance Manifest Table */}
      {filtered.length > 0 && (
        <Card className="hidden md:block overflow-hidden border-slate-200 rounded-lg shadow-none bg-white">
          <div tabIndex={0} role="region" aria-label="Audit variance manifest" className="overflow-x-auto">
            <table className="w-full text-sm border-collapse">
              <thead className="bg-slate-50 border-b border-slate-300 text-[11px] font-semibold uppercase tracking-[0.04em] text-slate-600">
                <tr>
                  <th scope="col" className="text-left px-3.5 py-2.5">Product &amp; SKU</th>
                  <th scope="col" className="text-left px-3 py-2.5">Bin</th>
                  <th scope="col" className="text-right px-3 py-2.5">System</th>
                  {anyStale && <th scope="col" className="text-right px-3 py-2.5">Now</th>}
                  <th scope="col" className="text-right px-3 py-2.5">Counted</th>
                  <th scope="col" className="text-right px-3.5 py-2.5">Variance</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {filtered.map((item) => (
                  <tr key={item.id} className="hover:bg-slate-50/80 transition-colors">
                    <td className="px-3.5 py-2.5">
                      <p className="font-medium text-slate-900">{item.product.name}</p>
                      <p className="text-[11px] text-slate-500 mt-0.5">
                        <span className="font-mono text-slate-600">{item.product.sku}</span>
                        {item.product.brand?.name ? ` · ${item.product.brand.name}` : ""}
                        {item.notes ? ` · Note: ${item.notes}` : ""}
                      </p>
                    </td>
                    <td className="px-3 py-2.5">
                      {item.bin?.code || item.product.bin?.code ? (
                        <span className="rounded bg-slate-900 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-white">
                          {item.bin?.code || item.product.bin?.code}
                        </span>
                      ) : (
                        <span className="text-slate-400">—</span>
                      )}
                    </td>
                    <td className="px-3 py-2.5 text-right tabular-nums text-slate-700 font-medium">{item.systemQty}</td>
                    {anyStale && (
                      <td className={`px-3 py-2.5 text-right tabular-nums font-semibold ${liveOf(item) !== item.systemQty ? "text-amber-700" : "text-slate-700"}`}>
                        {liveOf(item)}
                      </td>
                    )}
                    <td className="px-3 py-2.5 text-right tabular-nums font-bold text-slate-900">{item.countedQty ?? "—"}</td>
                    <td className={`px-3.5 py-2.5 text-right tabular-nums font-bold ${
                      item.variance === null || item.variance === 0 ? "text-green-700" :
                      item.variance > 0 ? "text-blue-700" : "text-red-700"
                    }`}>
                      {item.variance === null ? "—" : signed(item.variance)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {/* Mobile card layout */}
      <div className="space-y-2 md:hidden">
        {filtered.map((item) => (
          <div key={item.id}
            className={`border-l-4 rounded-lg border border-slate-200 p-3 ${getVarianceColor(item.variance)}`}>
            <div className="flex items-start justify-between mb-1">
              <div className="flex-1 min-w-0 mr-2">
                <p className="text-sm font-medium text-slate-900 leading-tight">{item.product.name}</p>
                <p className="text-[10px] text-slate-400 mt-0.5">{item.product.sku}</p>
              </div>
              {(item.bin?.code || item.product.bin?.code) && (
                <span className="shrink-0 px-1.5 py-0.5 bg-slate-100 rounded font-mono text-[10px] font-semibold text-slate-700">
                  {item.bin?.code || item.product.bin?.code}
                </span>
              )}
            </div>
            <div className="flex items-center gap-1 mt-1 text-[10px] text-slate-500">
              {item.product.brand?.name && <span>{item.product.brand.name}</span>}
            </div>
            <div className="flex items-center gap-2 mt-2 pt-2 border-t border-slate-100">
              <div className="text-center flex-1">
                <p className="text-[10px] text-slate-500">System</p>
                <p className="text-sm font-semibold text-slate-700">{item.systemQty}</p>
              </div>
              {anyStale && (
                <>
                  <div className="text-slate-300">→</div>
                  <div className="text-center flex-1">
                    <p className="text-[10px] text-slate-500">Now</p>
                    <p className={`text-sm font-semibold ${liveOf(item) !== item.systemQty ? "text-amber-700" : "text-slate-700"}`}>{liveOf(item)}</p>
                  </div>
                </>
              )}
              <div className="text-slate-300">→</div>
              <div className="text-center flex-1">
                <p className="text-[10px] text-slate-500">Counted</p>
                <p className="text-sm font-semibold text-blue-600">{item.countedQty ?? "—"}</p>
              </div>
              <div className="text-slate-300">→</div>
              <div className="text-center flex-1">
                <p className="text-[10px] text-slate-500">Variance</p>
                <p className={`text-sm font-bold ${
                  item.variance === null || item.variance === 0 ? "text-green-600" :
                  item.variance > 0 ? "text-blue-600" : "text-red-600"
                }`}>
                  {item.variance === null ? "—" : signed(item.variance)}
                </p>
              </div>
            </div>
            {item.notes && (
              <p className="text-[10px] text-slate-500 mt-1.5 italic">Note: {item.notes}</p>
            )}
          </div>
        ))}
      </div>

      {filtered.length === 0 && (
        <p className="text-sm text-slate-400 text-center py-6">No items in this view</p>
      )}

      {/* Approve confirm sheet — native Top-Layer <dialog> so mobile bottom nav never overlaps buttons */}
      <dialog
        ref={approveDialogRef}
        onCancel={(e) => {
          if (actionLoading) {
            e.preventDefault();
            return;
          }
          setShowApproveSheet(false);
        }}
        onClose={() => {
          if (!actionLoading) setShowApproveSheet(false);
        }}
        onClick={(e) => {
          if (e.target === e.currentTarget && !actionLoading) {
            setShowApproveSheet(false);
          }
        }}
        className="m-0 p-0 w-full max-w-none sm:m-auto sm:max-w-lg border-0 bg-transparent backdrop:bg-slate-950/50 backdrop:[overscroll-behavior:contain] [overscroll-behavior:contain] fixed inset-x-0 bottom-0 top-auto sm:inset-0"
      >
        <div className="bg-white w-full rounded-t-2xl sm:rounded-2xl p-4 pb-6 safe-bottom shadow-2xl border border-slate-200">
          <div className="flex items-center justify-between gap-2 mb-3">
            <h3 className="text-base font-bold text-slate-900">
              {mode === "apply" ? "Set system stock to the counts?" : "Approve as a record of the differences?"}
            </h3>
            <button
              type="button"
              aria-label="Close"
              onClick={() => setShowApproveSheet(false)}
              disabled={actionLoading}
              className="h-8 w-8 inline-flex items-center justify-center rounded-full hover:bg-slate-100 cursor-pointer shrink-0"
            >
              <X className="h-5 w-5 text-slate-500" />
            </button>
          </div>
          <div className="text-xs text-slate-600 space-y-1.5 mb-3.5">
            <p>
              <span className="font-semibold text-slate-900">{countedLines.length}</span> counted line{countedLines.length === 1 ? "" : "s"},{" "}
              <span className="font-semibold text-slate-900">{differing.length}</span> differ from current stock, net{" "}
              <span className="font-semibold text-slate-900">{signed(netUnits)}</span> units.
            </p>
            {zeroLines.length > 0 && (
              <p>
                <span className="font-semibold text-slate-900">{zeroLines.length}</span> line{zeroLines.length === 1 ? "" : "s"} counted 0
                {writtenOff > 0 ? (
                  <>
                    {" "}— <span className="font-semibold text-red-700">{writtenOff}</span> units{" "}
                    {mode === "apply" ? "will be written off" : "are on the books for them"}
                  </>
                ) : (
                  ""
                )}
                .
              </p>
            )}
            {mode === "apply" ? (
              <p className="text-red-700 font-medium flex items-start gap-1.5 pt-1">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                <span>This overwrites stock in {binScopeLabel}. There is no undo except another audit.</span>
              </p>
            ) : (
              <p className="pt-1">System stock stays as it is. The differences remain on this audit for reference.</p>
            )}
          </div>
          {mode === "apply" && (
            <div className="mb-3.5">
              <label htmlFor="audit-approval-reason" className="block text-[11px] font-semibold text-slate-700 mb-1">
                Adjustment reason <span className="text-red-600">*</span>
              </label>
              <input
                id="audit-approval-reason"
                type="text"
                placeholder="Why live stock differs from count (required)"
                value={approvalNotes}
                onChange={(e) => setApprovalNotes(e.target.value)}
                className="w-full min-h-[42px] rounded-lg border border-slate-300 px-3 py-2 text-xs text-slate-900 focus:outline-none focus:border-slate-900"
              />
            </div>
          )}
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setShowApproveSheet(false)}
              disabled={actionLoading}
              className="flex-1 min-h-[46px] rounded-xl text-sm font-semibold bg-slate-100 hover:bg-slate-200 text-slate-700 disabled:opacity-50 cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleApprove}
              disabled={actionLoading || (mode === "apply" && !approvalNotes.trim() && !(data.notes ?? "").trim())}
              className={`flex-1 min-h-[46px] flex items-center justify-center gap-2 text-white rounded-xl text-sm font-semibold disabled:opacity-50 transition-colors cursor-pointer ${
                mode === "apply" ? "bg-[#b32432] hover:bg-[#931d29]" : "bg-[#11633e] hover:bg-[#0d4f31]"
              }`}
            >
              {actionLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : <ShieldCheck className="h-4 w-4" />}
              <span>{actionLoading ? "Approving…" : mode === "apply" ? "Set stock & approve" : "Approve"}</span>
            </button>
          </div>
        </div>
      </dialog>

      {/* Receipt — what the approval did; closing it returns to the count screen */}
      {approved && (
        <ActionConfirmation
          open
          onClose={() => router.push("/stock-audit")}
          type="success"
          title={approved.mode === "apply" ? "Stock corrected" : "Approved"}
          referenceId={data.countNo || data.title}
          performedBy={session?.user?.name ?? undefined}
          items={
            approved.applied
              ? [
                  {
                    label: "Where",
                    value:
                      approved.applied.scope === "warehouse_bins"
                        ? `${approved.applied.bin} · ${approved.applied.warehouse}`
                        : `Bin ${approved.applied.bin} · ${approved.applied.warehouse}`,
                  },
                  { label: "Lines applied", value: `${approved.applied.lines}` },
                  { label: "Lines changed", value: `${approved.applied.changed}` },
                  { label: "Net units", value: signed(approved.applied.netUnits) },
                  ...(approved.applied.zeroLines > 0
                    ? [{ label: "Written off", value: `${approved.applied.writtenOff} units across ${approved.applied.zeroLines} line${approved.applied.zeroLines === 1 ? "" : "s"}` }]
                    : []),
                  // R31: the codes this count created — stick their labels on before leaving.
                  {
                    label: "Codes created",
                    value:
                      approved.applied.scope === "warehouse_bins"
                        ? `${approved.applied.units.created} across ${approved.applied.bin}`
                        : `${approved.applied.units.created} in bin ${approved.applied.bin}`,
                  },
                  ...((approved.applied.units.reactivated ?? 0) > 0
                    ? [
                        {
                          label: "Existing stickers reactivated",
                          value: `${approved.applied.units.reactivated} sticker${approved.applied.units.reactivated === 1 ? "" : "s"} turned back ON`,
                        },
                      ]
                    : []),
                  ...(approved.applied.units.retiredCodes.length > 0
                    ? [{ label: "Codes written off (LOST)", value: approved.applied.units.retiredCodes.join(", ") }]
                    : []),
                ]
              : [
                  { label: "Mode", value: "Differences recorded, stock unchanged" },
                  { label: "Lines that differ", value: `${differing.length}` },
                  { label: "Net units", value: signed(netUnits) },
                ]
          }
        >
          {/* Print labels for EXACTLY the units this approval coded — the existing sheet
              (`/units/labels?unitIds=…`), not a new printer. Over the sheet's limit, the whole
              bin is offered instead, which includes them. */}
          {approved.applied && approved.applied.units.createdUnitIds.length > 0 && (
            approved.applied.units.createdUnitIds.length <= MAX_LABELS_PER_SHEET ? (
              <Link
                href={`/units/labels?unitIds=${approved.applied.units.createdUnitIds.join(",")}`}
                className="flex w-full items-center justify-center gap-2 rounded-lg bg-[#185ad8] hover:bg-[#1047b3] py-2.5 text-sm font-medium text-white transition-colors"
              >
                <Printer className="h-4 w-4" /> Print {approved.applied.units.createdUnitIds.length} new label{approved.applied.units.createdUnitIds.length === 1 ? "" : "s"}
              </Link>
            ) : (
              <Link
                href={`/units/labels?binId=${approved.applied.binId}`}
                className="flex w-full items-center justify-center gap-2 rounded-lg bg-[#185ad8] hover:bg-[#1047b3] py-2.5 text-sm font-medium text-white transition-colors"
              >
                <Printer className="h-4 w-4" /> Print labels for bin {approved.applied.bin}
              </Link>
            )
          )}
          {approved.applied &&
            (approved.applied.units.reactivatedUnitIds?.length ?? 0) > 0 &&
            (approved.applied.units.reactivatedUnitIds?.length ?? 0) <= MAX_LABELS_PER_SHEET && (
              <Link
                href={`/units/labels?unitIds=${approved.applied.units.reactivatedUnitIds!.join(",")}`}
                className="mt-2 flex w-full items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 py-2 text-xs font-semibold text-slate-700 transition-colors"
              >
                <Printer className="h-3.5 w-3.5" /> Reprint{" "}
                {approved.applied.units.reactivatedUnitIds!.length} reactivated sticker
                {approved.applied.units.reactivatedUnitIds!.length === 1 ? "" : "s"} (if needed)
              </Link>
            )}
        </ActionConfirmation>
      )}

      {/* Rejection Bottom Sheet Modal — native Top-Layer <dialog> */}
      <dialog
        ref={rejectDialogRef}
        onCancel={(e) => {
          if (actionLoading) {
            e.preventDefault();
            return;
          }
          setShowRejectModal(false);
        }}
        onClose={() => {
          if (!actionLoading) setShowRejectModal(false);
        }}
        onClick={(e) => {
          if (e.target === e.currentTarget && !actionLoading) {
            setShowRejectModal(false);
          }
        }}
        className="m-0 p-0 w-full max-w-none sm:m-auto sm:max-w-lg border-0 bg-transparent backdrop:bg-slate-950/50 backdrop:[overscroll-behavior:contain] [overscroll-behavior:contain] fixed inset-x-0 bottom-0 top-auto sm:inset-0"
      >
        <div className="bg-white w-full rounded-t-2xl sm:rounded-2xl p-4 pb-6 safe-bottom shadow-2xl border border-slate-200">
          <div className="flex items-center justify-between gap-2 mb-3">
            <h3 className="text-base font-bold text-slate-900">Reject Stock Count</h3>
            <button
              type="button"
              aria-label="Close"
              onClick={() => setShowRejectModal(false)}
              disabled={actionLoading}
              className="h-8 w-8 inline-flex items-center justify-center rounded-full hover:bg-slate-100 cursor-pointer shrink-0"
            >
              <X className="h-5 w-5 text-slate-500" />
            </button>
          </div>
          <p className="text-xs text-slate-500 mb-3">Select a reason or type your own:</p>
          <div className="flex flex-wrap gap-2 mb-3">
            {REJECTION_REASONS.map((r) => (
              <button
                key={r}
                type="button"
                onClick={() => setSelectedChip(selectedChip === r ? null : r)}
                className={`px-3 py-1.5 rounded-full text-xs font-medium transition-colors cursor-pointer ${
                  selectedChip === r ? "bg-red-600 text-white" : "bg-slate-100 text-slate-600 hover:bg-slate-200"
                }`}
              >
                {r}
              </button>
            ))}
          </div>
          <textarea
            className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-red-500 min-h-[80px]"
            placeholder="Add details (optional)..."
            value={rejectReason}
            onChange={(e) => setRejectReason(e.target.value)}
          />
          <div className="flex gap-2 mt-3.5">
            <button
              type="button"
              onClick={() => setShowRejectModal(false)}
              disabled={actionLoading}
              className="flex-1 min-h-[46px] rounded-xl text-sm font-semibold bg-slate-100 hover:bg-slate-200 text-slate-700 cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleReject}
              disabled={actionLoading || (!selectedChip && !rejectReason.trim())}
              className="flex-1 min-h-[46px] flex items-center justify-center gap-2 bg-red-600 hover:bg-red-700 text-white rounded-xl text-sm font-semibold disabled:opacity-50 cursor-pointer"
            >
              <XCircle className="h-4 w-4" />
              <span>{actionLoading ? "Rejecting…" : "Confirm Reject"}</span>
            </button>
          </div>
        </div>
      </dialog>
    </div>
  );
}

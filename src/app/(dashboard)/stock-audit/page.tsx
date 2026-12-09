"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import {
  ArrowRight,
  Building2,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ClipboardCheck,
  Headphones,
  Lock,
  Plus,
  Printer,
  QrCode,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Trash2,
  Warehouse,
  X,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { SkeletonList } from "@/components/ui/skeleton";
import { ErrorBanner } from "@/components/ui/error-banner";
import { BinLabelSheet } from "@/components/bins/bin-label-sheet";
import { useStores } from "@/hooks/use-sites";
import { apiTry } from "@/lib/api-client";
import { createLogger } from "@/lib/logger";

const log = createLogger("stock-audit:dashboard");

interface ResetResult {
  warehouse: string;
  products: number;
  unitsCleared: number;
  holdsReleased: number;
  unitRecordsReset: number;
  auditsCleared?: number;
  openAuditsCleared?: number;
  approvedAuditsCleared?: number;
}

function formatINR(val: number): string {
  const sign = val < 0 ? "-" : val > 0 ? "+" : "";
  return `${sign}₹${Math.abs(val).toLocaleString("en-IN")}`;
}

function formatCompactINR(val: number): string {
  const sign = val < 0 ? "-" : val > 0 ? "+" : "";
  const abs = Math.abs(val);
  if (abs >= 1_00_00_000) return `${sign}₹${(abs / 1_00_00_000).toFixed(1).replace(/\.0$/, "")}Cr`;
  if (abs >= 1_00_000) return `${sign}₹${(abs / 1_00_000).toFixed(1).replace(/\.0$/, "")}L`;
  if (abs >= 1_000) return `${sign}₹${(abs / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  return `${sign}₹${abs.toLocaleString("en-IN")}`;
}

function cleanAuditTitle(rawTitle: string, warehouseName: string): string {
  let t = rawTitle.trim();
  const wh = warehouseName.trim();
  const escapedWh = wh.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  t = t.replace(new RegExp(`^Stock\\s+Count\\s*[-·:]\\s*${escapedWh}\\s*[-·:]?\\s*`, "i"), "");
  t = t.replace(new RegExp(`^Warehouse\\s+Audit\\s*[-·:]\\s*${escapedWh}\\s*[-·:]?\\s*`, "i"), "Full Warehouse Audit ");
  t = t.replace(new RegExp(`^${escapedWh}\\s*·\\s*`, "i"), "Site Audit · ");
  return t.trim() || rawTitle;
}

function formatStatusLabel(status: string): string {
  switch (status) {
    case "COMPLETED":
      return "Ready to Review";
    case "IN_PROGRESS":
      return "In Progress";
    case "APPROVED":
      return "Approved";
    case "REJECTED":
      return "Returned";
    case "PENDING":
      return "Not Started";
    default:
      return status.charAt(0) + status.slice(1).toLowerCase();
  }
}

function WarehouseResetCard({ onResetDone }: { onResetDone: () => void }) {
  const { stores, loading, error: storesError } = useStores();
  const [open, setOpen] = useState(false);
  const [storeId, setStoreId] = useState("");
  const [warehouseId, setWarehouseId] = useState("");
  const [wipeAuditHistory, setWipeAuditHistory] = useState(true);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<ResetResult | null>(null);

  const store = stores.find((s) => s.id === storeId) ?? null;
  const warehouse = store?.warehouses.find((w) => w.id === warehouseId) ?? null;
  const ready = !!warehouse && typed === "RESET_STOCK" && !busy;

  const reset = async () => {
    if (!warehouse) return;
    setBusy(true);
    setError("");
    const { data, error: err } = await apiTry<ResetResult>("/api/stock-reset/warehouse", {
      method: "POST",
      json: { warehouseId: warehouse.id, confirm: "RESET_STOCK", wipeAuditHistory },
      timeoutMs: 70_000,
    });
    setBusy(false);
    if (err || !data) {
      log.error("warehouse reset failed", { warehouseId: warehouse.id, message: err ?? "empty" });
      setError(err ?? "Reset failed");
      return;
    }
    setResult(data);
    setTyped("");
    onResetDone();
  };

  return (
    <div className="rounded-xl border border-red-200 border-l-4 border-l-red-600 bg-red-50/30">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="w-full flex items-center gap-2 px-3.5 min-h-[46px] text-xs font-bold text-red-700 hover:bg-red-50/60 focus-ring rounded-xl cursor-pointer"
        aria-expanded={open}
      >
        <RotateCcw className="h-4 w-4 shrink-0" aria-hidden="true" />
        <span className="flex-1 text-left">Reset Warehouse Stock (Admin Danger Zone)</span>
        <ChevronDown
          className={`h-4 w-4 transition-transform ${open ? "rotate-180" : ""}`}
          aria-hidden="true"
        />
      </button>

      {open && (
        <div className="px-3.5 pb-3.5 pt-2 space-y-3 border-t border-red-200/70 bg-white rounded-b-xl">
          <p className="text-xs text-slate-600">
            Sets every product in the chosen warehouse to 0, releases holds, empties bins, closes
            unfinished audits, and marks existing unit stickers RESET (ready to be scanned and
            reactivated in your next audit).
          </p>
          {storesError && <p className="text-xs text-red-600">{storesError}</p>}
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-[0.04em] text-slate-500 mb-1.5">
              1 · Store
            </p>
            <div className="flex flex-wrap gap-1.5">
              {loading ? (
                <span className="text-xs text-slate-400">Loading…</span>
              ) : (
                stores.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => {
                      setStoreId(s.id);
                      setWarehouseId("");
                      setResult(null);
                    }}
                    className={`px-3 min-h-[40px] rounded-lg text-xs font-semibold cursor-pointer ${
                      storeId === s.id
                        ? "bg-[#185ad8] text-white"
                        : "bg-slate-100 text-slate-800 hover:bg-slate-200"
                    }`}
                  >
                    {s.name}
                  </button>
                ))
              )}
            </div>
          </div>

          {store && (
            <div>
              <p className="text-[11px] font-semibold uppercase tracking-[0.04em] text-slate-500 mb-1.5">
                2 · Warehouse
              </p>
              <div className="flex flex-wrap gap-1.5">
                {store.warehouses.map((w) => (
                  <button
                    key={w.id}
                    type="button"
                    onClick={() => {
                      setWarehouseId(w.id);
                      setResult(null);
                    }}
                    className={`px-3 min-h-[40px] rounded-lg text-xs font-semibold cursor-pointer ${
                      warehouseId === w.id
                        ? "bg-[#185ad8] text-white"
                        : "bg-slate-100 text-slate-800 hover:bg-slate-200"
                    }`}
                  >
                    {w.name}
                  </button>
                ))}
              </div>
            </div>
          )}

          {warehouse && !result && (
            <div className="space-y-2.5">
              <label className="flex items-start gap-2.5 rounded-lg border border-slate-200 bg-slate-50/70 p-2.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={wipeAuditHistory}
                  onChange={(e) => setWipeAuditHistory(e.target.checked)}
                  className="mt-0.5 accent-red-600"
                />
                <span className="text-xs text-slate-700">
                  <span className="font-semibold text-slate-900 block">
                    Also wipe old Approved test audits in {warehouse.name}
                  </span>
                  Unfinished audits are always cleared automatically so new counts start from 0.
                </span>
              </label>
              <div>
                <label
                  htmlFor="reset-confirm"
                  className="text-[11px] font-semibold uppercase tracking-[0.04em] text-slate-500 mb-1.5 block"
                >
                  3 · Type RESET_STOCK to reset {warehouse.name}
                </label>
                <input
                  id="reset-confirm"
                  value={typed}
                  onChange={(e) => setTyped(e.target.value.trim())}
                  autoCapitalize="characters"
                  autoComplete="off"
                  placeholder="RESET_STOCK"
                  className="w-full rounded-lg border border-slate-300 bg-white px-3 min-h-[44px] text-sm font-mono"
                />
                <button
                  type="button"
                  onClick={() => void reset()}
                  disabled={!ready}
                  className="mt-2 w-full flex items-center justify-center gap-2 bg-red-600 hover:bg-red-700 text-white min-h-[46px] rounded-lg text-sm font-semibold disabled:opacity-50 cursor-pointer"
                >
                  <RotateCcw className="h-4 w-4" aria-hidden="true" />
                  <span>{busy ? "Resetting…" : `Reset ${warehouse.name}`}</span>
                </button>
              </div>
            </div>
          )}
          {error && <p className="text-xs text-red-600">{error}</p>}
          {result && (
            <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-900">
              {result.warehouse} reset complete ({result.unitsCleared} stock cleared,{" "}
              {result.unitRecordsReset} sticker(s) reset, {result.auditsCleared ?? 0} audit(s)
              cleared).{" "}
              <Link href="/stock-audit/new" className="underline font-bold">
                Start fresh warehouse audit →
              </Link>
            </div>
          )}
          <div className="pt-2 border-t border-red-200/70 flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="text-slate-600">
              Need to clear all warehouses, stickers, audits, inwards, transfers &amp; POs at once?
            </span>
            <Link
              href="/settings/data-reset"
              className="font-bold text-red-700 hover:text-red-800 underline"
            >
              Open Admin Clear Operational Data →
            </Link>
          </div>
        </div>
      )}
    </div>
  );
}

interface DashboardPayload {
  tier: "admin" | "manager" | "auditor";
  roleName: string;
  permissions: {
    canCreate: boolean;
    canApprove: boolean;
    canCorrectStock: boolean;
    canViewCost: boolean;
    canEditBins: boolean;
    canDelete?: boolean;
    canResetWarehouse: boolean;
  };
  auditorView?: {
    personalStats: {
      pendingBinsCount: number;
      binsSavedTodayCount: number;
      queuedMovesCount: number;
      openAuditsCount: number;
    };
    heroAudit: {
      id: string;
      countNo: string | null;
      title: string;
      status: string;
      dueDate: string;
      rejectionReason: string | null;
      warehouseName: string;
      isMultiBin: boolean;
      totalBins: number;
      savedBins: number;
      remainingBins: Array<{
        id: string;
        code: string;
        name: string;
        floor: string | null;
        zone: string | null;
        directions: string | null;
        ruleSummary: string;
      }>;
    } | null;
    otherAssignedAudits: Array<{
      id: string;
      countNo: string | null;
      title: string;
      status: string;
      dueDate: string;
      warehouseName: string;
      totalBins: number;
      savedBins: number;
    }>;
    postAuditMoves: Array<{
      id: string;
      auditId: string;
      auditRef: string;
      scannedCode: string;
      productName: string;
      quantity: number;
      foundInBinCode: string;
      homeBinCode: string | null;
      homeBinFloor: string | null;
    }>;
    recentSubmitted: Array<{
      id: string;
      countNo: string | null;
      title: string;
      status: string;
      completedAt: string | null;
      warehouse: { name: string } | null;
    }>;
  };
  kpis?: {
    iraPercent: number;
    netShrinkageInr: number | null;
    awaitingReviewCount: number;
    liveFloorCount: number;
    pendingMovesCount: number;
    agingBinsCount: number;
    overdueCount: number;
    openHelpCount: number;
  };
  siteCoverage?: Array<{
    warehouseId: string;
    warehouseName: string;
    storeName: string;
    kind: string;
    totalBins: number;
    verifiedBins30d: number;
    latestStatus: string | null;
    latestAuditId: string | null;
    latestBinsSaved: number;
    latestBinsTotal: number;
    varianceUnits: number;
    varianceInr: number | null;
  }>;
  awaitingReview?: Array<{
    id: string;
    countNo: string | null;
    title: string;
    warehouseName: string;
    auditorName: string;
    isManagerEscalated: boolean;
    totalBins: number;
    savedBins: number;
    missingUnits: number;
    surplusUnits: number;
    wrongBinCount: number;
    queuedMovesCount: number;
    netVarianceInr: number | null;
  }>;
  liveFloorAudits?: Array<{
    id: string;
    countNo: string | null;
    title: string;
    status: string;
    dueDate: string;
    isOverdue: boolean;
    auditorName: string;
    warehouseName: string;
    totalBins: number;
    savedBins: number;
    countedItems: number;
    totalItems: number;
  }>;
  openHelpRequests?: Array<{
    id: string;
    recordId: string;
    recordRef: string | null;
    requesterName: string;
    reason: string;
    screenshotUrl: string | null;
    audioUrl: string | null;
    createdAt: string;
  }>;
  liveBinMap?: {
    warehouseId: string;
    warehouseName: string;
    auditId?: string | null;
    auditRef: string | null;
    auditStatus?: string | null;
    savedBins?: number;
    totalBins?: number;
    bins: Array<{
      id: string;
      code: string;
      floor: string | null;
      state: "SAVED" | "SCANNING" | "MISPLACED" | "PENDING";
    }>;
  } | null;
  topVariances?: Array<{
    productId: string;
    name: string;
    sku: string;
    brand: string | null;
    netUnits: number;
    netInr: number | null;
  }>;
  allAudits?: Array<{
    id: string;
    countNo: string | null;
    title: string;
    status: string;
    createdAt?: string;
    dueDate: string;
    isOverdue: boolean;
    auditorName: string;
    warehouseId?: string | null;
    warehouseName: string;
    isMultiBin: boolean;
    totalBins: number;
    savedBins: number;
    scanningBins?: number;
    countedItems: number;
    totalItems: number;
    countedUnits?: number;
    queuedMisplacedCount: number;
    netUnits: number;
    netVarianceInr: number | null;
  }>;
}

type AuditFilterTab = "all" | "active" | "review" | "approved";

export default function StockAuditPage() {
  const [payload, setPayload] = useState<DashboardPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [warehouseFilter, setWarehouseFilter] = useState("");
  const [auditTab, setAuditTab] = useState<AuditFilterTab>("all");
  const [deletingAuditId, setDeletingAuditId] = useState<string | null>(null);
  const [showBinLabels, setShowBinLabels] = useState(false);

  const loadDashboard = useCallback(async (whId = warehouseFilter) => {
    setLoading(true);
    setLoadError("");
    const q = whId ? `?warehouseId=${encodeURIComponent(whId)}` : "";
    const { data, error } = await apiTry<DashboardPayload>(`/api/stock-counts/dashboard${q}`, {
      cacheTtlMs: 0,
    });
    if (error || !data) {
      log.error("stock audit dashboard load failed", { message: error });
      setLoadError(error ?? "Could not load stock audit dashboard");
      setLoading(false);
      return;
    }
    setPayload(data);
    setLoading(false);
  }, [warehouseFilter]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadDashboard(warehouseFilter);
  }, [loadDashboard, warehouseFilter]);

  if (loading && !payload) {
    return (
      <div className="space-y-3.5 pb-10">
        <SkeletonList count={5} type="card" />
      </div>
    );
  }

  if (loadError || !payload) {
    return (
      <div className="py-6">
        <ErrorBanner
          message={loadError || "Failed to load dashboard"}
          onRetry={() => void loadDashboard(warehouseFilter)}
        />
      </div>
    );
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // TIER 3 — FLOOR AUDITOR / EXECUTOR DASHBOARD (Mobile PWA First, Zero Clutter)
  // ═══════════════════════════════════════════════════════════════════════════
  if (payload.tier === "auditor" && payload.auditorView) {
    const { personalStats, heroAudit, otherAssignedAudits, postAuditMoves, recentSubmitted } =
      payload.auditorView;
    const heroPct =
      heroAudit && heroAudit.totalBins > 0
        ? Math.round((heroAudit.savedBins / heroAudit.totalBins) * 100)
        : 0;

    return (
      <div className="space-y-4 pb-16">
        <div className="flex items-center justify-between gap-2">
          <div>
            <p className="text-[11px] font-bold uppercase tracking-wider text-[#185ad8]">
              Warehouse Floor · {payload.roleName}
            </p>
            <h1 className="text-xl font-extrabold text-slate-900">My Stock Audit</h1>
          </div>
          <div className="flex items-center gap-2">
            {payload.permissions.canCreate && (
              <Link
                href="/stock-audit/new"
                className="min-h-[42px] px-3 rounded-xl bg-[#185ad8] hover:bg-[#1047b3] text-xs font-bold text-white inline-flex items-center gap-1.5"
              >
                <QrCode className="h-3.5 w-3.5" aria-hidden="true" />
                <span>+ Start</span>
              </Link>
            )}
            <button
              type="button"
              onClick={() => void loadDashboard()}
              aria-label="Refresh my audits"
              className="min-h-[42px] min-w-[42px] rounded-xl border border-slate-200 bg-white hover:bg-slate-50 inline-flex items-center justify-center text-slate-700 cursor-pointer"
            >
              <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* Hero Active Audit Card */}
        {heroAudit ? (
          <div className="rounded-2xl border-2 border-[#185ad8] bg-white p-4 shadow-sm space-y-3">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <span className="inline-flex items-center rounded-full bg-blue-50 border border-blue-200 px-2.5 py-0.5 text-[11px] font-extrabold uppercase tracking-wide text-[#185ad8]">
                {heroAudit.status === "REJECTED"
                  ? "Returned · Recount Needed"
                  : heroAudit.status === "IN_PROGRESS"
                    ? "Due Today · In Progress"
                    : "Assigned · Ready to Scan"}
              </span>
              {heroAudit.countNo && (
                <span className="font-mono text-xs font-bold text-slate-500">
                  {heroAudit.countNo}
                </span>
              )}
            </div>

            <div>
              <h2 className="text-base font-extrabold text-slate-900">{heroAudit.title}</h2>
              <p className="text-xs text-slate-500 mt-0.5">
                {heroAudit.warehouseName} · Due{" "}
                {new Date(heroAudit.dueDate).toLocaleDateString("en-IN", {
                  day: "numeric",
                  month: "short",
                })}
              </p>
            </div>

            {heroAudit.rejectionReason && (
              <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">
                <strong>Supervisor Note:</strong> {heroAudit.rejectionReason}
              </div>
            )}

            <div className="space-y-1">
              <div className="flex items-center justify-between text-xs font-bold tabular-nums">
                <span className="text-slate-900">
                  {heroAudit.savedBins} / {heroAudit.totalBins} Bins Scanned ({heroPct}%)
                </span>
                <span className="text-slate-500">
                  {Math.max(0, heroAudit.totalBins - heroAudit.savedBins)} left
                </span>
              </div>
              <progress
                value={heroAudit.savedBins}
                max={Math.max(1, heroAudit.totalBins)}
                aria-label="Active audit bin progress"
                className="w-full h-2.5 rounded-full overflow-hidden accent-[#185ad8]"
              />
            </div>

            <Link
              href={`/stock-audit/${heroAudit.id}`}
              className="w-full min-h-[50px] rounded-xl bg-[#185ad8] hover:bg-[#1047b3] text-white text-sm font-extrabold flex items-center justify-center gap-2 shadow-sm"
            >
              <QrCode className="h-4 w-4" aria-hidden="true" />
              <span>Scan Next Bin Barcode →</span>
            </Link>
          </div>
        ) : (
          <div className="rounded-2xl border border-slate-200 bg-white p-6 text-center space-y-2">
            <CheckCircle2 className="h-9 w-9 text-emerald-500 mx-auto" aria-hidden="true" />
            <p className="text-sm font-bold text-slate-900">No open stock audits assigned to you</p>
            <p className="text-xs text-slate-500">
              You are all caught up! Any newly assigned warehouse bin audit will appear right here.
            </p>
          </div>
        )}

        {/* Personal Shift Pills */}
        <div className="grid grid-cols-3 gap-2">
          <div className="rounded-xl border border-slate-200 bg-white p-3 text-center">
            <p className="text-lg font-extrabold text-slate-900 tabular-nums">
              {personalStats.pendingBinsCount}
            </p>
            <p className="text-[11px] font-semibold text-slate-500">Bins Left</p>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-3 text-center">
            <p className="text-lg font-extrabold text-emerald-700 tabular-nums">
              {personalStats.binsSavedTodayCount}
            </p>
            <p className="text-[11px] font-semibold text-slate-500">Saved Today</p>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-3 text-center">
            <p className="text-lg font-extrabold text-amber-700 tabular-nums">
              {personalStats.queuedMovesCount}
            </p>
            <p className="text-[11px] font-semibold text-slate-500">Post-Audit Moves</p>
          </div>
        </div>

        {/* Remaining Bins to Scan */}
        {heroAudit && heroAudit.remainingBins.length > 0 && (
          <div className="rounded-2xl border border-slate-200 bg-white p-4 space-y-2.5">
            <h3 className="text-sm font-extrabold text-slate-900">
              Remaining Bins to Scan ({heroAudit.remainingBins.length})
            </h3>
            <div className="divide-y divide-slate-100">
              {heroAudit.remainingBins.slice(0, 12).map((b) => (
                <div
                  key={b.id}
                  className="py-2.5 flex items-center justify-between gap-2.5"
                >
                  <div className="min-w-0">
                    <p className="text-xs font-bold text-slate-900">
                      Bin <span className="font-mono">{b.code}</span>
                      {b.floor ? ` · ${b.floor}` : ""}
                      {b.zone ? ` · ${b.zone}` : ""}
                    </p>
                    <p className="text-[11px] text-slate-500 flex items-center gap-1 mt-0.5 truncate">
                      <Lock className="h-3 w-3 text-amber-600 shrink-0" aria-hidden="true" />
                      <span>{b.ruleSummary}</span>
                    </p>
                  </div>
                  <Link
                    href={`/stock-audit/${heroAudit.id}`}
                    className="shrink-0 min-h-[36px] px-3 rounded-lg bg-blue-50 hover:bg-blue-100 border border-blue-200 text-xs font-bold text-[#185ad8] inline-flex items-center"
                  >
                    Scan
                  </Link>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Post-Audit Move Queue */}
        {postAuditMoves.length > 0 && (
          <div className="rounded-2xl border border-amber-200 bg-amber-50/40 p-4 space-y-2.5">
            <h3 className="text-sm font-extrabold text-slate-900">
              Post-Audit Move Queue ({postAuditMoves.length})
            </h3>
            <div className="space-y-2">
              {postAuditMoves.map((m) => (
                <Link
                  key={m.id}
                  href={`/stock-audit/${m.auditId}`}
                  className="block rounded-xl border border-amber-200 bg-white p-3 hover:border-amber-400"
                >
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-xs font-bold text-slate-900 truncate">{m.productName}</p>
                    <span className="font-mono text-[11px] font-semibold text-slate-500">
                      {m.scannedCode}
                    </span>
                  </div>
                  <p className="text-xs text-amber-900 font-semibold mt-1">
                    Pick <span className="font-mono">{m.foundInBinCode}</span> → Drop{" "}
                    <span className="font-mono">{m.homeBinCode ?? "Home Bin"}</span>
                    {m.homeBinFloor ? ` (${m.homeBinFloor})` : ""}
                  </p>
                </Link>
              ))}
            </div>
          </div>
        )}

        {/* Other Assigned Audits */}
        {otherAssignedAudits.length > 0 && (
          <div className="rounded-2xl border border-slate-200 bg-white p-4 space-y-2">
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500">
              Other Assigned Audits
            </h3>
            {otherAssignedAudits.map((a) => (
              <Link
                key={a.id}
                href={`/stock-audit/${a.id}`}
                className="flex items-center justify-between py-2 border-t border-slate-100 first:border-t-0"
              >
                <div>
                  <p className="text-xs font-bold text-slate-900">{a.title}</p>
                  <p className="text-[11px] text-slate-500">{a.warehouseName}</p>
                </div>
                <span className="text-xs font-bold text-[#185ad8] tabular-nums">
                  {a.savedBins}/{a.totalBins} Bins →
                </span>
              </Link>
            ))}
          </div>
        )}

        {/* Recently Submitted */}
        {recentSubmitted.length > 0 && (
          <div className="rounded-2xl border border-slate-200 bg-white p-4 space-y-2">
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500">
              Recently Submitted
            </h3>
            {recentSubmitted.map((r) => (
              <Link
                key={r.id}
                href={`/stock-audit/${r.id}`}
                className="flex items-center justify-between py-1.5 text-xs"
              >
                <span className="font-medium text-slate-700 truncate">{r.title}</span>
                <Badge variant="success">
                  {r.status === "APPROVED" ? "Approved" : "In Review"}
                </Badge>
              </Link>
            ))}
          </div>
        )}
      </div>
    );
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // TIER 1 (ADMIN / EXECUTIVE) & TIER 2 (MANAGER / SUPERVISOR) DASHBOARDS
  // ═══════════════════════════════════════════════════════════════════════════
  const isAdmin = payload.tier === "admin";
  const kpis = payload.kpis!;
  const siteCoverage = payload.siteCoverage ?? [];
  const awaitingReview = payload.awaitingReview ?? [];
  const openHelpRequests = payload.openHelpRequests ?? [];
  const liveBinMap = payload.liveBinMap ?? null;
  const topVariances = payload.topVariances ?? [];
  const allAudits = payload.allAudits ?? [];

  const activeFilterSite = siteCoverage.find((s) => s.warehouseId === warehouseFilter) ?? null;

  const activeAuditsCount = allAudits.filter(
    (a) => a.status === "IN_PROGRESS" || a.status === "PENDING" || a.status === "REJECTED"
  ).length;
  const reviewAuditsCount = allAudits.filter((a) => a.status === "COMPLETED").length;
  const approvedAuditsCount = allAudits.filter((a) => a.status === "APPROVED").length;

  const filteredAudits = allAudits.filter((a) => {
    if (auditTab === "active") {
      return a.status === "IN_PROGRESS" || a.status === "PENDING" || a.status === "REJECTED";
    }
    if (auditTab === "review") return a.status === "COMPLETED";
    if (auditTab === "approved") return a.status === "APPROVED";
    return true;
  });

  const handleDeleteDraft = async (auditId: string, label: string, status?: string) => {
    if (deletingAuditId) return;
    const promptText =
      status === "APPROVED"
        ? `Delete approved stock audit record "${label}"? (Current live stock levels will remain unchanged; use Reset Warehouse Stock to zero stock.)`
        : `Delete stock audit "${label}"?`;
    if (!window.confirm(promptText)) return;
    setDeletingAuditId(auditId);
    const { error } = await apiTry(`/api/stock-counts/${auditId}`, { method: "DELETE" });
    setDeletingAuditId(null);
    if (error) {
      window.alert(error);
      return;
    }
    void loadDashboard(warehouseFilter);
  };

  return (
    <div className="space-y-4 pb-14">
      {/* Clean Responsive Header: Title + Primary CTA on Row 1, Balanced Filter & Tools on Row 2 */}
      <div className="space-y-2.5">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h1 className="text-xl sm:text-2xl font-extrabold tracking-tight text-slate-900 [text-wrap:balance]">
              Stock Audit
            </h1>
            <p className="text-xs text-slate-500 mt-0.5">
              {activeFilterSite
                ? `Filtered to ${activeFilterSite.warehouseName} (${activeFilterSite.storeName})`
                : siteCoverage.length > 0
                  ? `Monitoring ${siteCoverage.length} active location${siteCoverage.length === 1 ? "" : "s"}`
                  : "Physical bin counts & stock reconciliation"}
            </p>
          </div>

          {payload.permissions.canCreate && (
            <Link
              href="/stock-audit/new"
              className="shrink-0 min-h-[44px] inline-flex items-center gap-1.5 rounded-xl bg-[#185ad8] hover:bg-[#1047b3] px-4 text-xs sm:text-sm font-extrabold text-white shadow-xs transition-colors"
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              <span>{isAdmin ? "New Audit" : "Start Audit"}</span>
            </Link>
          )}
        </div>

        {/* Symmetrical Utility Bar — Never creates jagged overhanging button rows on mobile */}
        <div className="flex flex-wrap items-center gap-2">
          {siteCoverage.length > 1 && (
            <div className="relative flex-1 min-w-[140px] sm:flex-initial sm:min-w-[180px]">
              <select
                aria-label="Filter by site"
                value={warehouseFilter}
                onChange={(e) => setWarehouseFilter(e.target.value)}
                className="w-full min-h-[42px] rounded-xl border border-slate-300 bg-white pl-3 pr-8 text-xs font-bold text-slate-800 focus:border-[#185ad8] focus:outline-none cursor-pointer"
              >
                <option value="">All {siteCoverage.length} Locations</option>
                {siteCoverage.map((s) => (
                  <option key={s.warehouseId} value={s.warehouseId}>
                    {s.warehouseName}
                  </option>
                ))}
              </select>
            </div>
          )}

          {warehouseFilter && (
            <button
              type="button"
              onClick={() => setWarehouseFilter("")}
              aria-label="Clear location filter"
              className="min-h-[42px] px-2.5 rounded-xl border border-blue-200 bg-blue-50 text-xs font-bold text-[#185ad8] inline-flex items-center gap-1 cursor-pointer"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Reset</span>
            </button>
          )}

          <div className="flex items-center gap-2 flex-1 sm:flex-initial justify-end">
            {isAdmin && payload.permissions.canEditBins && (
              <Link
                href="/bins"
                className="flex-1 sm:flex-initial min-h-[42px] inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 px-3 text-xs font-semibold text-slate-800 whitespace-nowrap transition-colors"
              >
                <Sparkles className="h-3.5 w-3.5 text-[#185ad8] shrink-0" aria-hidden="true" />
                <span>Bin Rules</span>
              </Link>
            )}

            <button
              type="button"
              onClick={() => setShowBinLabels(true)}
              className="flex-1 sm:flex-initial min-h-[42px] inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 px-3 text-xs font-semibold text-slate-800 whitespace-nowrap cursor-pointer transition-colors"
            >
              <Printer className="h-3.5 w-3.5 text-[#185ad8] shrink-0" aria-hidden="true" />
              <span>Bin Labels</span>
            </button>
          </div>
        </div>
      </div>

      {/* 4 Role-Specific KPI Cards — Single Horizontal 4-Column Row on Mobile & Desktop */}
      {isAdmin ? (
        <div className="grid grid-cols-4 gap-1.5 sm:gap-2.5">
          <div className="min-w-0 rounded-xl border border-slate-200 border-t-[3px] border-t-emerald-600 sm:border-t sm:border-t-slate-200 sm:border-l-4 sm:border-l-emerald-600 bg-white px-2 py-2.5 sm:p-3.5 shadow-2xs">
            <p className="text-[10px] sm:text-[11px] font-bold uppercase tracking-tight sm:tracking-wider text-emerald-700 truncate">
              <span className="sm:hidden">Accuracy</span>
              <span className="hidden sm:inline">IRA Accuracy</span>
            </p>
            <p className="text-base sm:text-2xl font-extrabold tabular-nums text-slate-900 mt-0.5 leading-tight">
              {kpis.iraPercent}%
            </p>
            <p className="hidden sm:block text-[11px] text-slate-500 mt-0.5 truncate">
              System vs physical match
            </p>
          </div>

          <div className="min-w-0 rounded-xl border border-slate-200 border-t-[3px] border-t-red-600 sm:border-t sm:border-t-slate-200 sm:border-l-4 sm:border-l-red-600 bg-white px-2 py-2.5 sm:p-3.5 shadow-2xs">
            <p className="text-[10px] sm:text-[11px] font-bold uppercase tracking-tight sm:tracking-wider text-red-700 truncate">
              <span className="sm:hidden">
                {kpis.netShrinkageInr !== null ? "Variance" : "Sign-Offs"}
              </span>
              <span className="hidden sm:inline">
                {kpis.netShrinkageInr !== null ? "Net Variance" : "Pending Sign-Offs"}
              </span>
            </p>
            <p className="text-base sm:text-2xl font-extrabold tabular-nums text-slate-900 mt-0.5 leading-tight truncate">
              {kpis.netShrinkageInr !== null ? (
                <>
                  <span className="sm:hidden">{formatCompactINR(kpis.netShrinkageInr)}</span>
                  <span className="hidden sm:inline">{formatINR(kpis.netShrinkageInr)}</span>
                </>
              ) : (
                kpis.awaitingReviewCount
              )}
            </p>
            <p className="hidden sm:block text-[11px] text-slate-500 mt-0.5 truncate">
              Unapplied stock impact
            </p>
          </div>

          <button
            type="button"
            onClick={() => setAuditTab(auditTab === "review" ? "all" : "review")}
            className={`min-w-0 text-left rounded-xl border border-t-[3px] border-t-amber-500 sm:border-t sm:border-l-4 sm:border-l-amber-500 bg-white px-2 py-2.5 sm:p-3.5 shadow-2xs transition-colors cursor-pointer ${
              auditTab === "review"
                ? "border-amber-400 sm:border-t-amber-400 ring-2 ring-amber-200"
                : "border-slate-200 sm:border-t-slate-200 hover:border-slate-300"
            }`}
          >
            <p className="text-[10px] sm:text-[11px] font-bold uppercase tracking-tight sm:tracking-wider text-amber-700 truncate">
              <span className="sm:hidden">To Apply</span>
              <span className="hidden sm:inline">Ready to Apply</span>
            </p>
            <p className="text-base sm:text-2xl font-extrabold tabular-nums text-slate-900 mt-0.5 leading-tight">
              {kpis.awaitingReviewCount}
            </p>
            <p className="hidden sm:block text-[11px] text-slate-500 mt-0.5 truncate">
              {kpis.awaitingReviewCount > 0 ? "Tap to review & apply →" : "All submitted applied"}
            </p>
          </button>

          <div className="min-w-0 rounded-xl border border-slate-200 border-t-[3px] border-t-slate-600 sm:border-t sm:border-t-slate-200 sm:border-l-4 sm:border-l-slate-600 bg-white px-2 py-2.5 sm:p-3.5 shadow-2xs">
            <p className="text-[10px] sm:text-[11px] font-bold uppercase tracking-tight sm:tracking-wider text-slate-600 truncate">
              <span className="sm:hidden">Aging 30d</span>
              <span className="hidden sm:inline">Aging Bins (&gt;30d)</span>
            </p>
            <p className="text-base sm:text-2xl font-extrabold tabular-nums text-slate-900 mt-0.5 leading-tight">
              {kpis.agingBinsCount}
            </p>
            <p className="hidden sm:block text-[11px] text-slate-500 mt-0.5 truncate">
              Unchecked in last 30 days
            </p>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-4 gap-1.5 sm:gap-2.5">
          <button
            type="button"
            onClick={() => setAuditTab(auditTab === "review" ? "all" : "review")}
            className={`min-w-0 text-left rounded-xl border border-t-[3px] border-t-amber-500 sm:border-t sm:border-l-4 sm:border-l-amber-500 bg-white px-2 py-2.5 sm:p-3.5 shadow-2xs transition-colors cursor-pointer ${
              auditTab === "review"
                ? "border-amber-400 sm:border-t-amber-400 ring-2 ring-amber-200"
                : "border-slate-200 sm:border-t-slate-200 hover:border-slate-300"
            }`}
          >
            <p className="text-[10px] sm:text-[11px] font-bold uppercase tracking-tight sm:tracking-wider text-amber-700 truncate">
              To Review
            </p>
            <p className="text-base sm:text-2xl font-extrabold tabular-nums text-slate-900 mt-0.5 leading-tight">
              {kpis.awaitingReviewCount}
            </p>
            <p className="hidden sm:block text-[11px] text-slate-500 mt-0.5 truncate">
              Staff counts awaiting sign-off
            </p>
          </button>

          <button
            type="button"
            onClick={() => setAuditTab(auditTab === "active" ? "all" : "active")}
            className={`min-w-0 text-left rounded-xl border border-t-[3px] border-t-[#185ad8] sm:border-t sm:border-l-4 sm:border-l-[#185ad8] bg-white px-2 py-2.5 sm:p-3.5 shadow-2xs transition-colors cursor-pointer ${
              auditTab === "active"
                ? "border-blue-400 sm:border-t-blue-400 ring-2 ring-blue-200"
                : "border-slate-200 sm:border-t-slate-200 hover:border-slate-300"
            }`}
          >
            <p className="text-[10px] sm:text-[11px] font-bold uppercase tracking-tight sm:tracking-wider text-[#185ad8] truncate">
              Live Floor
            </p>
            <p className="text-base sm:text-2xl font-extrabold tabular-nums text-slate-900 mt-0.5 leading-tight">
              {kpis.liveFloorCount}
            </p>
            <p className="hidden sm:block text-[11px] text-slate-500 mt-0.5 truncate">
              Active audits in progress
            </p>
          </button>

          <div className="min-w-0 rounded-xl border border-slate-200 border-t-[3px] border-t-orange-500 sm:border-t sm:border-t-slate-200 sm:border-l-4 sm:border-l-orange-500 bg-white px-2 py-2.5 sm:p-3.5 shadow-2xs">
            <p className="text-[10px] sm:text-[11px] font-bold uppercase tracking-tight sm:tracking-wider text-orange-700 truncate">
              Moves
            </p>
            <p className="text-base sm:text-2xl font-extrabold tabular-nums text-slate-900 mt-0.5 leading-tight">
              {kpis.pendingMovesCount}
            </p>
            <p className="hidden sm:block text-[11px] text-slate-500 mt-0.5 truncate">
              Wrong-bin boxes queued
            </p>
          </div>

          <div className="min-w-0 rounded-xl border border-slate-200 border-t-[3px] border-t-red-600 sm:border-t sm:border-t-slate-200 sm:border-l-4 sm:border-l-red-600 bg-white px-2 py-2.5 sm:p-3.5 shadow-2xs">
            <p className="text-[10px] sm:text-[11px] font-bold uppercase tracking-tight sm:tracking-wider text-red-700 truncate">
              <span className="sm:hidden">Alerts</span>
              <span className="hidden sm:inline">Help &amp; Overdue</span>
            </p>
            <p className="text-base sm:text-2xl font-extrabold tabular-nums text-slate-900 mt-0.5 leading-tight">
              {kpis.openHelpCount + kpis.overdueCount}
            </p>
            <p className="hidden sm:block text-[11px] text-slate-500 mt-0.5 truncate">
              {kpis.openHelpCount} help · {kpis.overdueCount} overdue
            </p>
          </div>
        </div>
      )}

      {/* Middle 2-Column Workspace */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3.5">
        {isAdmin ? (
          <>
            {/* Admin Left: Interactive Site Coverage Cards */}
            <Card className="border-slate-200 rounded-2xl shadow-none bg-white">
              <CardContent className="p-4 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-extrabold text-slate-900 [text-wrap:balance]">
                      Site Coverage
                    </h2>
                    <p className="text-[11px] text-slate-500">
                      30-day bin verification · tap a location to filter
                    </p>
                  </div>
                  {warehouseFilter && (
                    <button
                      type="button"
                      onClick={() => setWarehouseFilter("")}
                      className="text-xs font-bold text-[#185ad8] hover:underline cursor-pointer"
                    >
                      Show all
                    </button>
                  )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  {siteCoverage.map((site) => {
                    const hasBins = site.totalBins > 0;
                    const pct = hasBins
                      ? Math.round((site.verifiedBins30d / site.totalBins) * 100)
                      : 0;
                    const isSelected = warehouseFilter === site.warehouseId;
                    const isFloor = site.kind === "FLOOR";
                    const hasNonZeroVariance =
                      site.varianceInr !== null && site.varianceInr !== 0;

                    return (
                      <article
                        key={site.warehouseId}
                        className={`rounded-xl border p-3 transition-all flex flex-col justify-between gap-2.5 ${
                          isSelected
                            ? "border-[#185ad8] bg-blue-50/35 ring-2 ring-[#185ad8]/20"
                            : !hasBins
                              ? "border-slate-200 bg-slate-50/60"
                              : pct === 100
                                ? "border-emerald-200 bg-emerald-50/30 hover:border-emerald-300"
                                : "border-slate-200 bg-white hover:border-slate-300"
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <button
                            type="button"
                            onClick={() =>
                              setWarehouseFilter(isSelected ? "" : site.warehouseId)
                            }
                            className="text-left min-w-0 flex-1 group cursor-pointer"
                          >
                            <div className="flex items-center gap-1.5">
                              {isFloor ? (
                                <Building2
                                  className="h-3.5 w-3.5 text-slate-500 shrink-0"
                                  aria-hidden="true"
                                />
                              ) : (
                                <Warehouse
                                  className="h-3.5 w-3.5 text-slate-500 shrink-0"
                                  aria-hidden="true"
                                />
                              )}
                              <span className="text-sm font-extrabold text-slate-900 group-hover:text-[#185ad8] transition-colors truncate">
                                {site.warehouseName}
                              </span>
                            </div>
                            <p className="text-[11px] text-slate-500 mt-0.5 truncate">
                              {site.storeName} · {isFloor ? "Retail Floor" : "Godown"}
                            </p>
                          </button>

                          {!hasBins ? (
                            isAdmin && payload.permissions.canEditBins ? (
                              <Link
                                href="/bins"
                                className="shrink-0 min-h-[38px] sm:min-h-[32px] px-2.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-[11px] font-bold text-slate-700 inline-flex items-center gap-1 whitespace-nowrap"
                              >
                                <span>+ Add Bins</span>
                              </Link>
                            ) : (
                              <Badge variant="default">No Bins</Badge>
                            )
                          ) : site.latestStatus === "COMPLETED" && site.latestAuditId ? (
                            <Link
                              href={`/stock-audit/${site.latestAuditId}/review`}
                              className="shrink-0 min-h-[38px] sm:min-h-[32px] px-2.5 rounded-lg bg-[#11633e] hover:bg-[#0d4f31] text-[11px] font-bold text-white inline-flex items-center gap-1 whitespace-nowrap"
                            >
                              <span>Review →</span>
                            </Link>
                          ) : (site.latestStatus === "IN_PROGRESS" ||
                              site.latestStatus === "PENDING") &&
                            site.latestAuditId ? (
                            <Link
                              href={`/stock-audit/${site.latestAuditId}`}
                              className="shrink-0 min-h-[38px] sm:min-h-[32px] px-2.5 rounded-lg bg-[#185ad8] hover:bg-[#1047b3] text-[11px] font-bold text-white inline-flex items-center gap-1 whitespace-nowrap"
                            >
                              <span>Active →</span>
                            </Link>
                          ) : pct === 100 ? (
                            <Badge variant="success">Verified ✓</Badge>
                          ) : payload.permissions.canCreate ? (
                            <Link
                              href="/stock-audit/new"
                              className="shrink-0 min-h-[38px] sm:min-h-[32px] px-2.5 rounded-lg border border-slate-200 bg-slate-50 hover:bg-blue-50 hover:border-blue-200 hover:text-[#185ad8] text-[11px] font-bold text-slate-700 inline-flex items-center gap-1 whitespace-nowrap transition-colors"
                            >
                              <span>Audit →</span>
                            </Link>
                          ) : null}
                        </div>

                        {hasBins ? (
                          <div className="space-y-1.5">
                            <div className="w-full bg-slate-100 rounded-full h-1.5 overflow-hidden">
                              <div
                                className={`h-1.5 rounded-full transition-all ${
                                  pct === 100
                                    ? "bg-emerald-600"
                                    : pct > 0
                                      ? "bg-[#185ad8]"
                                      : "bg-slate-300"
                                }`}
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                            <div className="flex items-center justify-between gap-2 text-[11px] tabular-nums">
                              <span className="font-semibold text-slate-700">
                                {site.verifiedBins30d}/{site.totalBins} Bins ({pct}%)
                              </span>
                              {hasNonZeroVariance && (
                                <span
                                  className={`rounded px-1.5 py-0.5 font-bold ${
                                    site.varianceInr! < 0
                                      ? "bg-red-50 text-red-700"
                                      : "bg-emerald-50 text-emerald-700"
                                  }`}
                                >
                                  {formatINR(site.varianceInr!)}
                                </span>
                              )}
                            </div>
                          </div>
                        ) : (
                          <p className="text-[11px] text-slate-500">
                            No bins configured for this location yet.
                          </p>
                        )}
                      </article>
                    );
                  })}
                </div>
              </CardContent>
            </Card>

            {/* Admin Right: Pending Stock Approval + Top Variances */}
            <Card className="border-slate-200 rounded-2xl shadow-none bg-white">
              <CardContent className="p-4 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-extrabold text-slate-900 [text-wrap:balance]">
                      Pending Stock Approval
                    </h2>
                    <p className="text-[11px] text-slate-500">
                      Submitted audits ready to apply to live inventory
                    </p>
                  </div>
                  <Badge variant={awaitingReview.length > 0 ? "warning" : "success"}>
                    {awaitingReview.length > 0
                      ? `${awaitingReview.length} Waiting`
                      : "All Clear ✓"}
                  </Badge>
                </div>

                {awaitingReview.length === 0 ? (
                  <div className="rounded-xl border border-emerald-200/80 bg-emerald-50/40 px-3.5 py-3 flex items-center gap-2.5">
                    <CheckCircle2
                      className="h-4 w-4 text-emerald-600 shrink-0"
                      aria-hidden="true"
                    />
                    <p className="text-xs font-medium text-emerald-950">
                      No submitted audits waiting for approval right now.
                    </p>
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    {awaitingReview.slice(0, 3).map((a) => (
                      <div
                        key={a.id}
                        className="rounded-xl border border-amber-200/80 bg-amber-50/30 p-3 space-y-2.5"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <p className="text-xs font-extrabold text-slate-900">
                              {a.countNo ?? a.title} · {a.warehouseName}
                            </p>
                            <p className="text-[11px] text-slate-600 tabular-nums mt-0.5">
                              By <strong>{a.auditorName}</strong>
                              {a.isManagerEscalated ? " · Manager Count" : ""} ·{" "}
                              {a.savedBins}/{a.totalBins} Bins
                              {a.missingUnits > 0 ? ` · -${a.missingUnits} short` : ""}
                              {a.netVarianceInr !== null && a.netVarianceInr !== 0
                                ? ` (${formatINR(a.netVarianceInr)})`
                                : ""}
                            </p>
                          </div>
                          {a.queuedMovesCount > 0 && (
                            <Badge variant="warning">{a.queuedMovesCount} Moves Open</Badge>
                          )}
                        </div>
                        <Link
                          href={`/stock-audit/${a.id}/review`}
                          className="w-full min-h-[42px] rounded-xl bg-[#11633e] hover:bg-[#0d4f31] text-white text-xs font-bold flex items-center justify-center gap-1.5 transition-colors"
                        >
                          <ShieldCheck className="h-4 w-4" aria-hidden="true" />
                          <span>Review &amp; Apply Stock →</span>
                        </Link>
                      </div>
                    ))}
                  </div>
                )}

                {topVariances.length > 0 && (
                  <div className="pt-1 space-y-1">
                    <p className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
                      Recent High-Variance SKUs (30d)
                    </p>
                    <div className="divide-y divide-slate-100 rounded-xl border border-slate-100 bg-slate-50/60 px-3">
                      {topVariances.slice(0, 4).map((v) => (
                        <div
                          key={v.productId}
                          className="py-2 flex items-center justify-between gap-2 text-xs"
                        >
                          <span className="font-medium text-slate-800 truncate">
                            {v.name}
                          </span>
                          <span
                            className={`font-bold tabular-nums shrink-0 ${
                              v.netUnits < 0 ? "text-red-700" : "text-emerald-700"
                            }`}
                          >
                            {v.netUnits > 0 ? `+${v.netUnits}` : v.netUnits} u
                            {v.netInr !== null ? ` · ${formatINR(v.netInr)}` : ""}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </CardContent>
            </Card>
          </>
        ) : (
          <>
            {/* Manager Left: Operator Help Alert + Awaiting My Sign-Off */}
            <div className="space-y-3">
              {openHelpRequests.length > 0 && (
                <Card className="border-red-200 rounded-2xl shadow-none bg-white">
                  <CardContent className="p-4 space-y-2.5">
                    <h2 className="text-sm font-extrabold text-slate-900 flex items-center gap-1.5">
                      <Headphones className="h-4 w-4 text-red-600" aria-hidden="true" />
                      <span>Operator Help Alerts ({openHelpRequests.length})</span>
                    </h2>
                    {openHelpRequests.map((h) => (
                      <div
                        key={h.id}
                        className="rounded-xl border border-red-100 bg-red-50/50 p-3 flex items-center justify-between gap-2"
                      >
                        <div className="min-w-0">
                          <p className="text-xs font-bold text-slate-900">
                            {h.requesterName} · {h.recordRef ?? "Audit"}
                          </p>
                          <p className="text-[11px] text-slate-600 truncate">{h.reason}</p>
                        </div>
                        <Link
                          href={`/stock-audit/${h.recordId}`}
                          className="shrink-0 min-h-[36px] px-3 rounded-lg bg-white border border-slate-300 hover:bg-slate-50 text-xs font-bold text-slate-800 inline-flex items-center"
                        >
                          Resolve
                        </Link>
                      </div>
                    ))}
                  </CardContent>
                </Card>
              )}

              <Card className="border-slate-200 rounded-2xl shadow-none bg-white">
                <CardContent className="p-4 space-y-2.5">
                  <h2 className="text-sm font-extrabold text-slate-900">
                    Awaiting My Sign-Off ({awaitingReview.length})
                  </h2>
                  {awaitingReview.length === 0 ? (
                    <p className="text-xs text-slate-500 py-3">
                      No completed audits waiting for your review right now.
                    </p>
                  ) : (
                    awaitingReview.map((a) => (
                      <div
                        key={a.id}
                        className="rounded-xl border border-slate-200 p-3 space-y-2"
                      >
                        <div>
                          <p className="text-xs font-extrabold text-slate-900">
                            {a.countNo ?? a.title} · {a.warehouseName}
                          </p>
                          <p className="text-[11px] text-slate-600 tabular-nums mt-0.5">
                            {a.savedBins}/{a.totalBins} Bins by {a.auditorName}
                            {a.missingUnits > 0 ? ` · ${a.missingUnits} Missing` : ""}
                            {a.wrongBinCount > 0 ? `, ${a.wrongBinCount} Wrong-Bin` : ""}
                          </p>
                        </div>
                        <Link
                          href={`/stock-audit/${a.id}/review`}
                          className="w-full min-h-[42px] rounded-xl bg-[#11633e] hover:bg-[#0d4f31] text-white text-xs font-bold flex items-center justify-center gap-1.5"
                        >
                          <span>Review Variances</span>
                          <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                        </Link>
                      </div>
                    ))
                  )}
                </CardContent>
              </Card>
            </div>

            {/* Manager Right: Live Warehouse Bin Map */}
            <Card className="border-slate-200 rounded-2xl shadow-none bg-white">
              <CardContent className="p-4 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-sm font-extrabold text-slate-900">
                    Live Bin Map{liveBinMap ? ` (${liveBinMap.warehouseName})` : ""}
                  </h2>
                  {liveBinMap?.auditRef && (
                    <span className="font-mono text-[11px] font-bold text-slate-500">
                      {liveBinMap.auditRef}
                    </span>
                  )}
                </div>

                {!liveBinMap || liveBinMap.bins.length === 0 ? (
                  <p className="text-xs text-slate-500 py-4 text-center">
                    No active bins configured in this warehouse yet.
                  </p>
                ) : (
                  <>
                    <div className="grid grid-cols-3 sm:grid-cols-4 gap-2">
                      {liveBinMap.bins.map((b) => {
                        const cls =
                          b.state === "SAVED"
                            ? "bg-emerald-600 text-white"
                            : b.state === "SCANNING"
                              ? "bg-[#185ad8] text-white ring-2 ring-blue-300"
                              : b.state === "MISPLACED"
                                ? "bg-amber-500 text-slate-950"
                                : "bg-slate-200 text-slate-700";
                        return liveBinMap.auditId ? (
                          <Link
                            key={b.id}
                            href={`/stock-audit/${liveBinMap.auditId}`}
                            className={`min-h-[40px] rounded-lg px-2 py-1.5 text-center font-mono text-xs font-bold flex items-center justify-center hover:opacity-90 transition-opacity ${cls}`}
                          >
                            {b.code}
                            {b.state === "SAVED" ? " ✓" : ""}
                          </Link>
                        ) : (
                          <div
                            key={b.id}
                            className={`min-h-[40px] rounded-lg px-2 py-1.5 text-center font-mono text-xs font-bold flex items-center justify-center ${cls}`}
                          >
                            {b.code}
                            {b.state === "SAVED" ? " ✓" : ""}
                          </div>
                        );
                      })}
                    </div>
                    <p className="text-[11px] text-slate-500 flex flex-wrap gap-x-3 gap-y-1 pt-1">
                      <span className="text-emerald-700 font-semibold">● Green = Saved ✓</span>
                      <span className="text-[#185ad8] font-semibold">● Blue = Scanning</span>
                      <span className="text-amber-700 font-semibold">● Amber = Misplaced</span>
                      <span>● Slate = Pending</span>
                    </p>

                    {liveBinMap.auditId && (
                      <div className="pt-2 border-t border-slate-100 flex flex-wrap items-center gap-2">
                        {liveBinMap.auditStatus === "COMPLETED" ? (
                          <Link
                            href={`/stock-audit/${liveBinMap.auditId}/review`}
                            className="flex-1 min-h-[40px] px-3 rounded-xl bg-[#11633e] hover:bg-[#0d4f31] text-white text-xs font-extrabold inline-flex items-center justify-center gap-1.5"
                          >
                            <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Review &amp; Approve Audit →</span>
                          </Link>
                        ) : (
                          <>
                            {(liveBinMap.savedBins ?? 0) > 0 && (
                              <button
                                type="button"
                                onClick={async () => {
                                  const saved = liveBinMap.savedBins ?? 0;
                                  const tot = liveBinMap.totalBins ?? 0;
                                  if (
                                    saved < tot &&
                                    !window.confirm(
                                      `Submit the ${saved} saved bin(s) for approval? The other ${tot - saved} unsaved bin(s) will not be modified.`
                                    )
                                  ) {
                                    return;
                                  }
                                  const { error } = await apiTry(
                                    `/api/stock-counts/${liveBinMap.auditId}`,
                                    {
                                      method: "PUT",
                                      json: { status: "COMPLETED" },
                                      timeoutMs: 60_000,
                                    }
                                  );
                                  if (error) {
                                    window.alert(error);
                                    return;
                                  }
                                  void loadDashboard(warehouseFilter);
                                }}
                                className="flex-1 min-h-[40px] px-3 rounded-xl bg-[#11633e] hover:bg-[#0d4f31] text-white text-xs font-extrabold inline-flex items-center justify-center gap-1.5 cursor-pointer"
                              >
                                <ClipboardCheck className="h-3.5 w-3.5" aria-hidden="true" />
                                <span>
                                  Submit Audit ({liveBinMap.savedBins}/{liveBinMap.totalBins} Saved)
                                </span>
                              </button>
                            )}
                            <Link
                              href={`/stock-audit/${liveBinMap.auditId}`}
                              className="min-h-[40px] px-3 rounded-xl bg-[#185ad8] hover:bg-[#1047b3] text-white text-xs font-bold inline-flex items-center justify-center gap-1.5"
                            >
                              <span>Open Audit →</span>
                            </Link>
                            {liveBinMap.bins.some((b) => b.state !== "PENDING") && (
                              <button
                                type="button"
                                onClick={async () => {
                                  if (
                                    !window.confirm(
                                      `Clear all scanned/saved bin data in ${liveBinMap.auditRef ?? "this audit"} and reset all bins to Pending?`
                                    )
                                  ) {
                                    return;
                                  }
                                  const { error } = await apiTry(
                                    `/api/stock-counts/${liveBinMap.auditId}/clear-bin`,
                                    {
                                      method: "POST",
                                      json: { clearAll: true },
                                    }
                                  );
                                  if (error) {
                                    window.alert(error);
                                    return;
                                  }
                                  void loadDashboard(warehouseFilter);
                                }}
                                className="min-h-[40px] px-3 rounded-xl border border-red-200 bg-white hover:bg-red-50 text-xs font-bold text-red-600 inline-flex items-center justify-center gap-1 cursor-pointer"
                              >
                                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                                <span>Clear Bin Data</span>
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    )}
                  </>
                )}
              </CardContent>
            </Card>
          </>
        )}
      </div>

      {/* Live Floor In-Progress & Recent Audits List */}
      <Card className="border-slate-200 rounded-2xl shadow-none bg-white">
        <CardContent className="p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-extrabold text-slate-900 [text-wrap:balance]">
                {isAdmin ? "All-Network Audits" : "Warehouse Audits"}
              </h2>
              <p className="text-[11px] text-slate-500">
                Tap an audit to continue counting, review variances, or inspect receipt
              </p>
            </div>
            <button
              type="button"
              onClick={() => void loadDashboard(warehouseFilter)}
              className="min-h-[42px] sm:min-h-[36px] px-3 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 text-xs font-semibold text-[#185ad8] inline-flex items-center gap-1.5 cursor-pointer shrink-0 transition-colors"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} aria-hidden="true" />
              <span>Refresh</span>
            </button>
          </div>

          {/* Segmented Status Filter Pills */}
          {allAudits.length > 0 && (
            <div
              role="tablist"
              aria-label="Filter stock audits by status"
              className="flex items-center gap-1.5 overflow-x-auto pb-0.5"
            >
              {(
                [
                  { key: "all", label: "All", count: allAudits.length },
                  { key: "active", label: "In Progress", count: activeAuditsCount },
                  { key: "review", label: "To Review", count: reviewAuditsCount },
                  { key: "approved", label: "Approved", count: approvedAuditsCount },
                ] as const
              ).map((tabItem) => {
                const selected = auditTab === tabItem.key;
                return (
                  <button
                    key={tabItem.key}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    onClick={() => setAuditTab(tabItem.key)}
                    className={`min-h-[42px] sm:min-h-[36px] px-3 rounded-lg text-xs font-bold whitespace-nowrap tabular-nums inline-flex items-center gap-1.5 transition-colors cursor-pointer ${
                      selected
                        ? "bg-slate-900 text-white shadow-2xs"
                        : "bg-slate-100 text-slate-600 hover:bg-slate-200/70 hover:text-slate-900"
                    }`}
                  >
                    <span>{tabItem.label}</span>
                    <span
                      className={`rounded-full px-1.5 py-0.2 text-[10px] ${
                        selected ? "bg-white/20 text-white" : "bg-white text-slate-700"
                      }`}
                    >
                      {tabItem.count}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {filteredAudits.length === 0 ? (
            <div className="py-8 text-center rounded-xl border border-dashed border-slate-200 bg-slate-50/40">
              <ClipboardCheck className="h-8 w-8 text-slate-300 mx-auto mb-1.5" aria-hidden="true" />
              <p className="text-xs font-medium text-slate-600">
                {allAudits.length === 0
                  ? "No stock audits recorded yet."
                  : "No audits match this filter."}
              </p>
              {allAudits.length > 0 && auditTab !== "all" && (
                <button
                  type="button"
                  onClick={() => setAuditTab("all")}
                  className="mt-2 text-xs font-bold text-[#185ad8] hover:underline cursor-pointer"
                >
                  Show all {allAudits.length} audits
                </button>
              )}
            </div>
          ) : (
            <div className="space-y-2.5">
              {filteredAudits.map((a) => {
                const scanningBins = a.scanningBins ?? 0;
                const countedUnits = a.countedUnits ?? 0;
                const isEmptyDraft =
                  !a.isMultiBin && a.totalItems === 0 && a.countedItems === 0;
                const progress = a.isMultiBin
                  ? a.totalBins > 0
                    ? Math.round((a.savedBins / a.totalBins) * 100)
                    : 0
                  : a.totalItems > 0
                    ? Math.round((a.countedItems / a.totalItems) * 100)
                    : a.status === "APPROVED" || a.status === "COMPLETED"
                      ? 100
                      : 0;

                const href =
                  a.status === "COMPLETED" ? `/stock-audit/${a.id}/review` : `/stock-audit/${a.id}`;

                const accentClass =
                  a.status === "APPROVED"
                    ? "border-l-emerald-600"
                    : a.status === "COMPLETED"
                      ? "border-l-amber-500"
                      : a.status === "REJECTED"
                        ? "border-l-red-600"
                        : a.status === "IN_PROGRESS"
                          ? "border-l-[#185ad8]"
                          : "border-l-slate-400";

                const badgeVariant: "default" | "success" | "warning" | "danger" | "info" =
                  a.status === "APPROVED"
                    ? "success"
                    : a.status === "COMPLETED"
                      ? "warning"
                      : a.status === "REJECTED"
                        ? "danger"
                        : a.status === "IN_PROGRESS"
                          ? "info"
                          : "default";

                const displayTitle = cleanAuditTitle(a.title, a.warehouseName);

                const progressText = a.isMultiBin
                  ? `${a.savedBins}/${a.totalBins} Bins saved${
                      scanningBins > 0 ? ` · ${scanningBins} scanning` : ""
                    }${countedUnits > 0 ? ` · ${countedUnits} units` : ""}`
                  : isEmptyDraft
                    ? "Empty draft · 0 SKUs counted"
                    : `${a.countedItems}/${a.totalItems} SKUs counted${
                        countedUnits > 0 ? ` (${countedUnits} units)` : ""
                      }`;

                const actionLabel =
                  a.status === "COMPLETED"
                    ? "Review"
                    : a.status === "APPROVED"
                      ? "Details"
                      : "Continue";

                const mayDeleteHere =
                  Boolean(payload.permissions.canDelete) &&
                  (a.status !== "APPROVED" || payload.permissions.canResetWarehouse) &&
                  (a.status !== "COMPLETED" || payload.permissions.canApprove);

                return (
                  <article
                    key={a.id}
                    className={`relative rounded-xl border border-slate-200 border-l-4 ${accentClass} bg-white hover:border-slate-300 hover:bg-slate-50/40 has-[a:focus-visible]:ring-2 has-[a:focus-visible]:ring-[#185ad8] p-3.5 transition-colors space-y-2.5`}
                  >
                    {/* Top Row: Ref + Location Chip on left, Single-Line Status Pill on right */}
                    <header className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                        {a.countNo && (
                          <span className="rounded-md bg-slate-100 border border-slate-200/80 px-1.5 py-0.5 font-mono text-[11px] font-bold text-slate-700 whitespace-nowrap">
                            {a.countNo}
                          </span>
                        )}
                        <span className="rounded-md bg-blue-50/80 border border-blue-100 px-2 py-0.5 text-[11px] font-bold text-slate-700 truncate max-w-[165px] sm:max-w-none">
                          {a.warehouseName}
                        </span>
                        {a.isOverdue && <Badge variant="danger">Overdue</Badge>}
                        {a.queuedMisplacedCount > 0 && (
                          <Badge variant="warning">{a.queuedMisplacedCount} Moves Left</Badge>
                        )}
                      </div>

                      <Badge variant={badgeVariant}>{formatStatusLabel(a.status)}</Badge>
                    </header>

                    {/* Middle Row: Full Readable Title (stretched primary link) + Auditor + Separate Variance Chip */}
                    <div className="space-y-1">
                      <h3 className="text-sm font-extrabold text-slate-900 leading-snug">
                        <Link
                          href={href}
                          className="focus:outline-none after:content-[''] after:absolute after:inset-0"
                        >
                          {displayTitle}
                        </Link>
                      </h3>

                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500 tabular-nums">
                        <span>
                          Auditor: <strong className="text-slate-800">{a.auditorName}</strong>
                        </span>
                        {a.netVarianceInr !== null && a.netVarianceInr !== 0 && (
                          <span
                            className={`rounded-md px-1.5 py-0.5 text-[11px] font-bold ${
                              a.netVarianceInr < 0
                                ? "bg-red-50 text-red-700 border border-red-200/70"
                                : "bg-emerald-50 text-emerald-800 border border-emerald-200/70"
                            }`}
                          >
                            {formatINR(a.netVarianceInr)}
                          </span>
                        )}
                      </div>
                    </div>

                    {/* Footer Row: Progress Bar + Human-Readable Count + Action Cue & Optional Delete Draft */}
                    <footer className="pt-1 flex items-center justify-between gap-3">
                      <div className="flex-1 min-w-0 space-y-1">
                        <div className="w-full bg-slate-100 rounded-full h-1.5 overflow-hidden">
                          <div
                            className={`h-1.5 rounded-full transition-all ${
                              progress === 100
                                ? "bg-emerald-600"
                                : progress > 0 || scanningBins > 0
                                  ? "bg-[#185ad8]"
                                  : "bg-slate-300"
                            }`}
                            style={{
                              width: `${
                                progress === 0 && scanningBins > 0
                                  ? Math.min(25, Math.round((scanningBins / Math.max(1, a.totalBins)) * 100))
                                  : progress
                              }%`,
                            }}
                          />
                        </div>
                        <p className="text-[11px] font-semibold text-slate-600 tabular-nums truncate">
                          {progressText}
                        </p>
                      </div>

                      <div className="shrink-0 flex items-center gap-1.5">
                        <span
                          className={`inline-flex items-center gap-0.5 text-xs font-bold ${
                            a.status === "COMPLETED" ? "text-[#11633e]" : "text-[#185ad8]"
                          }`}
                        >
                          <span>{actionLabel}</span>
                          <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                        </span>

                        {mayDeleteHere && (
                          <button
                            type="button"
                            disabled={deletingAuditId === a.id}
                            onClick={() =>
                              void handleDeleteDraft(a.id, a.countNo ?? displayTitle, a.status)
                            }
                            aria-label={`Delete audit ${a.countNo ?? displayTitle}`}
                            className="relative z-10 min-h-[44px] min-w-[44px] sm:min-h-[36px] sm:min-w-[36px] rounded-lg border border-slate-200 bg-white hover:border-red-200 hover:bg-red-50 text-slate-400 hover:text-red-600 inline-flex items-center justify-center transition-colors cursor-pointer disabled:opacity-50"
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                        )}
                      </div>
                    </footer>
                  </article>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Bottom Collapsed Danger Zone — Strictly Tier 1 Admin Only */}
      {payload.permissions.canResetWarehouse && (
        <WarehouseResetCard onResetDone={() => void loadDashboard(warehouseFilter)} />
      )}

      {showBinLabels && (
        <BinLabelSheet
          warehouseId={warehouseFilter || undefined}
          onClose={() => setShowBinLabels(false)}
        />
      )}
    </div>
  );
}

"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  ArrowLeftRight,
  ArrowRight,
  ChevronDown,
  Loader2,
  Printer,
  QrCode,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Trash2,
  Warehouse,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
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
}

function formatCoveragePct(done: number, total: number): number {
  if (total <= 0) return 0;
  if (done >= total) return 100;
  return Math.min(99.9, Math.floor((done / total) * 1000) / 10);
}

function formatINR(val: number): string {
  const sign = val < 0 ? "-" : val > 0 ? "+" : "";
  return `${sign}₹${Math.abs(val).toLocaleString("en-IN")}`;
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

function statusBadgeVariant(status: string): "success" | "warning" | "danger" | "info" {
  switch (status) {
    case "APPROVED":
    case "COMPLETED":
      return "success";
    case "IN_PROGRESS":
      return "info";
    case "REJECTED":
      return "danger";
    default:
      return "warning";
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
        className="w-full flex items-center gap-2 px-4 min-h-[48px] text-xs font-bold text-red-700 hover:bg-red-50/60 focus-ring rounded-xl cursor-pointer"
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
        <div className="px-4 pb-4 pt-3 space-y-3 border-t border-red-200/70 bg-white rounded-b-xl">
          <p className="text-xs text-slate-600">
            Sets every product in the chosen warehouse to 0, releases holds, empties bins, closes
            unfinished audits, and resets unit stickers for the next audit.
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
              {result.unitRecordsReset} sticker(s) reset, {result.auditsCleared ?? 0} audit(s) cleared).
            </div>
          )}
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
    scopedSite?: {
      storeId: string;
      warehouseId: string;
      warehouseName: string;
      warehouseKind: "FLOOR" | "GODOWN";
    } | null;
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
    } | null;
    otherAssignedAudits: Array<{
      id: string;
      countNo: string | null;
      title: string;
      status: string;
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
  };
  siteCoverage?: Array<{
    warehouseId: string;
    warehouseName: string;
    storeName: string;
    totalBins: number;
    verifiedBins30d?: number;
    coveragePercent?: number;
  }>;
  awaitingReview?: Array<{
    id: string;
    countNo: string | null;
    title: string;
    warehouseName: string;
    auditorName: string;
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
    warehouseId: string | null;
    warehouseName: string;
    totalBins: number;
    savedBins: number;
    countedItems: number;
    totalItems: number;
  }>;
  allAudits?: Array<{
    id: string;
    countNo: string | null;
    title: string;
    status: string;
    createdAt?: string;
    auditorName: string;
    warehouseId?: string | null;
    warehouseName: string;
    isMultiBin: boolean;
    totalBins: number;
    savedBins: number;
    countedUnits?: number;
    netUnits: number;
    netVarianceInr: number | null;
  }>;
}

type AuditFilterTab = "all" | "active" | "review" | "approved";

export default function StockAuditPage() {
  const router = useRouter();
  const { stores } = useStores();
  const [payload, setPayload] = useState<DashboardPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [quickStarting, setQuickStarting] = useState(false);
  const [quickStartError, setQuickStartError] = useState("");
  const [selectedWhId, setSelectedWhId] = useState("");
  const [auditTab, setAuditTab] = useState<AuditFilterTab>("all");
  const [deletingAuditId, setDeletingAuditId] = useState<string | null>(null);
  const [showBinLabels, setShowBinLabels] = useState(false);

  const loadDashboard = useCallback(async () => {
    setLoading(true);
    setLoadError("");
    const { data, error } = await apiTry<DashboardPayload>("/api/stock-counts/dashboard", {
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
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadDashboard();
  }, [loadDashboard]);

  const warehouseOptions = useMemo(() => {
    const out: Array<{ storeId: string; warehouseId: string; name: string }> = [];
    for (const st of stores) {
      for (const w of st.warehouses) {
        out.push({ storeId: st.id, warehouseId: w.id, name: w.name });
      }
    }
    return out;
  }, [stores]);

  const activeSite = useMemo(() => {
    if (payload?.auditorView?.scopedSite) {
      return {
        storeId: payload.auditorView.scopedSite.storeId,
        warehouseId: payload.auditorView.scopedSite.warehouseId,
        name: payload.auditorView.scopedSite.warehouseName,
      };
    }
    if (selectedWhId) {
      const found = warehouseOptions.find((w) => w.warehouseId === selectedWhId);
      if (found) return found;
    }
    return warehouseOptions[0] ?? null;
  }, [payload, selectedWhId, warehouseOptions]);

  // Unified active audit for the hero card (works identically for Staff, Manager & Admin)
  const heroAudit = useMemo(() => {
    if (!payload) return null;
    if (payload.auditorView?.heroAudit) {
      if (!activeSite || payload.tier === "auditor") {
        return {
          ...payload.auditorView.heroAudit,
          countedUnits: undefined as number | undefined,
        };
      }
    }
    const candidates = payload.liveFloorAudits ?? [];
    const liveMatch = activeSite
      ? candidates.find((a) => a.warehouseId === activeSite.warehouseId) ?? null
      : candidates[0] ?? null;
    if (liveMatch) {
      const full = payload.allAudits?.find((a) => a.id === liveMatch.id);
      return {
        id: liveMatch.id,
        countNo: liveMatch.countNo,
        title: liveMatch.title,
        status: liveMatch.status,
        warehouseName: liveMatch.warehouseName,
        totalBins: liveMatch.totalBins,
        savedBins: liveMatch.savedBins,
        countedUnits: full?.countedUnits,
        rejectionReason: null as string | null,
      };
    }
    if (activeSite) {
      const openInWh = (payload.allAudits ?? []).find(
        (a) =>
          a.warehouseId === activeSite.warehouseId &&
          (a.status === "IN_PROGRESS" || a.status === "PENDING" || a.status === "REJECTED")
      );
      if (openInWh) {
        return {
          id: openInWh.id,
          countNo: openInWh.countNo,
          title: openInWh.title,
          status: openInWh.status,
          warehouseName: openInWh.warehouseName,
          totalBins: openInWh.totalBins,
          savedBins: openInWh.savedBins,
          countedUnits: openInWh.countedUnits,
          rejectionReason: null as string | null,
        };
      }
      return null;
    }
    return null;
  }, [payload, activeSite]);

  const handleStartOrJoinAudit = async () => {
    if (heroAudit) {
      router.push(`/stock-audit/${heroAudit.id}`);
      return;
    }
    if (!activeSite) {
      setQuickStartError("No active warehouse found. Configure a warehouse first.");
      return;
    }
    setQuickStarting(true);
    setQuickStartError("");
    const { data, error } = await apiTry<{ id: string }>("/api/stock-counts", {
      method: "POST",
      json: {
        storeId: activeSite.storeId,
        warehouseId: activeSite.warehouseId,
        selfCount: true,
      },
    });
    setQuickStarting(false);
    if (error || !data) {
      setQuickStartError(error ?? "Could not start stock audit");
      return;
    }
    router.push(`/stock-audit/${data.id}`);
  };

  const handleDeleteAudit = async (auditId: string, label: string) => {
    if (!confirm(`Cancel & remove unapproved audit ${label}? Stock balances will not change.`)) return;
    setDeletingAuditId(auditId);
    const { error } = await apiTry(`/api/stock-counts/${auditId}`, { method: "DELETE" });
    setDeletingAuditId(null);
    if (error) {
      setQuickStartError(error);
      return;
    }
    void loadDashboard();
  };

  if (loading && !payload) {
    return (
      <div className="space-y-3.5 pb-12 max-w-2xl mx-auto">
        <SkeletonList count={4} type="card" />
      </div>
    );
  }

  if (loadError || !payload) {
    return (
      <div className="py-6 max-w-2xl mx-auto">
        <ErrorBanner
          message={loadError || "Failed to load Stock Audit"}
          onRetry={() => void loadDashboard()}
        />
      </div>
    );
  }

  const awaitingReview = payload.awaitingReview ?? [];
  const allAudits = payload.allAudits ?? [];
  const postAuditMoves = payload.auditorView?.postAuditMoves ?? [];
  const recentSubmitted = payload.auditorView?.recentSubmitted ?? [];
  const heroPct = heroAudit ? formatCoveragePct(heroAudit.savedBins, heroAudit.totalBins) : 0;

  const filteredAudits = allAudits.filter((a) => {
    if (selectedWhId && a.warehouseId && a.warehouseId !== selectedWhId) return false;
    if (auditTab === "active") return a.status === "IN_PROGRESS" || a.status === "PENDING" || a.status === "REJECTED";
    if (auditTab === "review") return a.status === "COMPLETED";
    if (auditTab === "approved") return a.status === "APPROVED";
    return true;
  });

  return (
    <div className="space-y-5 pb-28 sm:pb-12 max-w-2xl mx-auto">
      {/* Stitch Top Bar */}
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <h1 className="text-xl font-bold tracking-tight text-slate-900 text-balance">
          Stock Audit
        </h1>

        <div className="flex items-center gap-2">
          {!payload.auditorView?.scopedSite && warehouseOptions.length > 1 ? (
            <div className="relative">
              <Warehouse className="h-3.5 w-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <select
                aria-label="Select warehouse"
                value={activeSite?.warehouseId ?? ""}
                onChange={(e) => setSelectedWhId(e.target.value)}
                className="h-10 py-0 pl-8 pr-7 rounded-full border border-slate-200 bg-white text-xs font-semibold text-slate-800 cursor-pointer leading-10"
              >
                {warehouseOptions.map((w) => (
                  <option key={w.warehouseId} value={w.warehouseId}>
                    {w.name}
                  </option>
                ))}
              </select>
            </div>
          ) : activeSite ? (
            <span className="inline-flex items-center gap-1.5 min-h-[38px] px-3 rounded-full border border-slate-200 bg-white text-xs font-semibold text-slate-700">
              <Warehouse className="h-3.5 w-3.5 text-slate-500" />
              {activeSite.name}
            </span>
          ) : null}

          <Link
            href="/bins"
            className="min-h-[40px] px-3 rounded-full border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 inline-flex items-center gap-1.5"
          >
            <ArrowLeftRight className="h-3.5 w-3.5 text-[#185ad8]" aria-hidden="true" />
            <span>Move Bin</span>
          </Link>

          {payload.permissions.canEditBins && activeSite && (
            <button
              type="button"
              onClick={() => setShowBinLabels(true)}
              aria-label="Print bin stickers"
              className="min-h-[40px] px-3 rounded-full border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Printer className="h-3.5 w-3.5 text-[#185ad8]" aria-hidden="true" />
              <span className="hidden sm:inline">Stickers</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => void loadDashboard()}
            aria-label="Refresh stock audit"
            className="min-h-[40px] min-w-[40px] rounded-full border border-slate-200 bg-white hover:bg-slate-50 inline-flex items-center justify-center text-slate-700 cursor-pointer"
          >
            <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} aria-hidden="true" />
          </button>
        </div>
      </div>

      {quickStartError && (
        <ErrorBanner message={quickStartError} onDismiss={() => setQuickStartError("")} />
      )}

      {/* Section 1: Active Warehouse Audit Hero Card (Unified for All Roles) */}
      <section aria-label="Active Audit">
        <div className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 space-y-4 shadow-2xs">
          {heroAudit ? (
            <>
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-slate-500">
                    {heroAudit.countNo ? `${heroAudit.countNo} · ` : ""}
                    {heroAudit.warehouseName}
                  </p>
                  <h2 className="text-base sm:text-lg font-bold text-slate-900 mt-0.5 truncate">
                    Active Warehouse Audit
                  </h2>
                </div>
                <Badge variant={statusBadgeVariant(heroAudit.status)} className="shrink-0">
                  {formatStatusLabel(heroAudit.status)}
                </Badge>
              </div>

              {heroAudit.rejectionReason && (
                <div className="rounded-xl border border-red-200 bg-red-50 p-3 text-xs font-medium text-red-800">
                  Returned by supervisor: {heroAudit.rejectionReason}
                </div>
              )}

              <div className="space-y-2">
                <div className="h-2.5 w-full rounded-full bg-slate-100 overflow-hidden">
                  <div
                    className="h-full rounded-full bg-slate-900 transition-all duration-300"
                    style={{ width: `${heroPct}%` }}
                  />
                </div>
                <div className="flex items-center justify-between text-xs font-medium text-slate-600 tabular-nums">
                  <span>
                    {heroAudit.savedBins} of {heroAudit.totalBins} Bins Saved ({heroPct}%)
                    {typeof heroAudit.countedUnits === "number"
                      ? ` · ${heroAudit.countedUnits} Units`
                      : ""}
                  </span>
                  <span className="font-semibold text-emerald-700">2+ can scan same bin</span>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => router.push(`/stock-audit/${heroAudit.id}`)}
                  className="flex-1 min-h-[48px] px-4 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-sm font-semibold inline-flex items-center justify-center gap-2 active:scale-[0.99] transition-all cursor-pointer"
                >
                  <QrCode className="h-4 w-4" aria-hidden="true" />
                  <span>Continue Counting</span>
                  <ArrowRight className="h-4 w-4" aria-hidden="true" />
                </button>
                {(payload.permissions.canDelete || payload.permissions.canApprove) &&
                  heroAudit.status !== "APPROVED" && (
                    <button
                      type="button"
                      disabled={deletingAuditId === heroAudit.id}
                      onClick={() =>
                        void handleDeleteAudit(
                          heroAudit.id,
                          heroAudit.countNo ?? heroAudit.title
                        )
                      }
                      aria-label={`Cancel ${heroAudit.countNo ?? heroAudit.title}`}
                      className="min-h-[48px] px-3.5 rounded-xl border border-red-200 bg-white hover:bg-red-50 text-xs font-semibold text-red-600 inline-flex items-center justify-center gap-1.5 shrink-0 cursor-pointer disabled:opacity-50"
                    >
                      {deletingAuditId === heroAudit.id ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Trash2 className="h-3.5 w-3.5" />
                      )}
                      <span>Cancel Audit</span>
                    </button>
                  )}
              </div>
            </>
          ) : (
            <>
              <div className="flex items-start justify-between gap-2">
                <div>
                  <h2 className="text-base sm:text-lg font-bold text-slate-900">
                    {activeSite ? `Start Audit · ${activeSite.name}` : "Start Warehouse Audit"}
                  </h2>
                  <p className="text-sm text-slate-600 mt-1">
                    Scan bins and cycle barcodes together — multiple team members can scan the same bin at once.
                  </p>
                </div>
              </div>
              {payload.permissions.canCreate && (
                <button
                  type="button"
                  disabled={quickStarting || !activeSite}
                  onClick={() => void handleStartOrJoinAudit()}
                  className="w-full min-h-[48px] px-4 rounded-xl bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white text-sm font-semibold inline-flex items-center justify-center gap-2 active:scale-[0.99] transition-all cursor-pointer"
                >
                  {quickStarting ? (
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <QrCode className="h-4 w-4" aria-hidden="true" />
                  )}
                  <span>{quickStarting ? "Opening Scanner…" : "Start Stock Audit"}</span>
                  <ArrowRight className="h-4 w-4" aria-hidden="true" />
                </button>
              )}
            </>
          )}
        </div>
      </section>

      {/* Queued Post-Audit Moves Alert (when wrong-bin items need physical relocation) */}
      {postAuditMoves.length > 0 && (
        <section aria-label="Post-Audit Moves">
          <Link
            href={`/stock-audit/${postAuditMoves[0].auditId}?step=moves`}
            className="flex items-center justify-between gap-3 rounded-2xl border border-amber-300 bg-amber-50 p-4 hover:bg-amber-100/70 transition-colors"
          >
            <div className="flex items-start gap-2.5 min-w-0">
              <AlertTriangle className="h-5 w-5 text-amber-700 shrink-0 mt-0.5" aria-hidden="true" />
              <div className="min-w-0">
                <p className="text-sm font-bold text-amber-950">
                  {postAuditMoves.length} Wrong-Bin Cycle{postAuditMoves.length === 1 ? "" : "s"} to Move
                </p>
                <p className="text-xs text-amber-800 truncate">
                  e.g. {postAuditMoves[0].scannedCode}: {postAuditMoves[0].foundInBinCode} →{" "}
                  {postAuditMoves[0].homeBinCode ?? "Home Bin"}
                </p>
              </div>
            </div>
            <ArrowRight className="h-4 w-4 text-amber-800 shrink-0" />
          </Link>
        </section>
      )}

      {/* Audit Accuracy & 30-Day Bin Coverage (Tier 1 & Tier 2) */}
      {payload.kpis && payload.siteCoverage && payload.siteCoverage.length > 0 && (
        <section aria-label="Audit Coverage" className="rounded-2xl border border-slate-200 bg-white p-4 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-xs font-bold uppercase tracking-[0.04em] text-slate-600">
              Bin Coverage (30d) &amp; Accuracy
            </h2>
            <Badge variant={payload.kpis.iraPercent >= 98 ? "success" : "warning"} className="tabular-nums">
              IRA {payload.kpis.iraPercent}%
            </Badge>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            {payload.siteCoverage.map((site) => {
              const verified = site.verifiedBins30d ?? 0;
              const pct = site.coveragePercent ?? formatCoveragePct(verified, site.totalBins);
              return (
                <div key={site.warehouseId} className="rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2 text-xs flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <p className="font-semibold text-slate-900 truncate">{site.warehouseName}</p>
                    <p className="text-[11px] text-slate-500">{site.storeName}</p>
                  </div>
                  <span className="font-bold tabular-nums text-slate-800 shrink-0">
                    {verified}/{site.totalBins} ({pct}%)
                  </span>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Section 2: Ready for Review (Managers & Admins) */}
      {payload.permissions.canApprove && awaitingReview.length > 0 && (
        <section aria-label="Ready for Review" className="space-y-3">
          <div className="flex items-center justify-between px-1">
            <h2 className="text-sm font-bold uppercase tracking-[0.04em] text-slate-700">
              Ready for Review ({awaitingReview.length})
            </h2>
          </div>

          <div className="space-y-3">
            {awaitingReview.map((a) => (
              <div
                key={a.id}
                className="rounded-2xl border border-slate-200 border-l-4 border-l-emerald-500 bg-white p-4 space-y-3"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <h3 className="text-base font-bold text-slate-900 truncate">
                      {a.countNo ? `${a.countNo} · ` : ""}
                      {a.warehouseName}
                    </h3>
                    <p className="text-xs text-slate-600 mt-0.5">
                      Submitted by {a.auditorName} · {a.savedBins}/{a.totalBins} Bins
                    </p>
                  </div>
                  {(a.missingUnits > 0 || a.surplusUnits > 0) && (
                    <Badge variant="warning" className="shrink-0 tabular-nums">
                      {a.missingUnits > 0 ? `-${a.missingUnits} Missing` : `+${a.surplusUnits} Extra`}
                    </Badge>
                  )}
                </div>

                <Link
                  href={`/stock-audit/${a.id}/review`}
                  className="w-full min-h-[48px] px-4 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-sm font-semibold inline-flex items-center justify-center gap-2 transition-colors"
                >
                  <ShieldCheck className="h-4 w-4" aria-hidden="true" />
                  <span>Review &amp; Approve</span>
                  <ArrowRight className="h-4 w-4" aria-hidden="true" />
                </Link>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Section 3: Recent Audits History */}
      <section aria-label="Recent Audits" className="space-y-3">
        <div className="flex items-center justify-between gap-2 flex-wrap px-1">
          <h2 className="text-sm font-bold uppercase tracking-[0.04em] text-slate-700">
            Recent Audits
          </h2>

          {allAudits.length > 0 && (
            <div className="inline-flex rounded-full border border-slate-200 bg-white p-0.5 text-xs font-semibold">
              {(
                [
                  { key: "all", label: "All" },
                  { key: "active", label: "Active" },
                  { key: "review", label: "Review" },
                ] as const
              ).map((t) => (
                <button
                  key={t.key}
                  type="button"
                  onClick={() => setAuditTab(t.key)}
                  className={`min-h-[32px] px-3 rounded-full cursor-pointer transition-colors ${
                    auditTab === t.key
                      ? "bg-slate-900 text-white"
                      : "text-slate-600 hover:text-slate-900"
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>
          )}
        </div>

        {allAudits.length > 0 ? (
          filteredAudits.length === 0 ? (
            <div className="rounded-2xl border border-slate-200 bg-white p-6 text-center text-sm text-slate-500">
              No audits in this filter.
            </div>
          ) : (
            <div className="space-y-2.5">
              {filteredAudits.map((a) => {
                const href =
                  a.status === "COMPLETED" && payload.permissions.canApprove
                    ? `/stock-audit/${a.id}/review`
                    : `/stock-audit/${a.id}`;
                return (
                  <div
                    key={a.id}
                    className="rounded-2xl border border-slate-200 bg-white p-4 flex items-center justify-between gap-3"
                  >
                    <Link href={href} className="min-w-0 flex-1 space-y-1">
                      <p className="text-sm font-bold text-slate-900 truncate">
                        {a.countNo ? `${a.countNo} · ` : ""}
                        {a.warehouseName}
                      </p>
                      <p className="text-xs text-slate-500">
                        {a.savedBins}/{a.totalBins} Bins · By {a.auditorName}
                        {a.netVarianceInr !== null && a.netVarianceInr !== 0
                          ? ` · ${formatINR(a.netVarianceInr)}`
                          : ""}
                      </p>
                    </Link>

                    <div className="flex items-center gap-2 shrink-0">
                      <Badge variant={statusBadgeVariant(a.status)}>
                        {formatStatusLabel(a.status)}
                      </Badge>
                      {(payload.permissions.canDelete || payload.permissions.canApprove) &&
                        a.status !== "APPROVED" && (
                        <button
                          type="button"
                          disabled={deletingAuditId === a.id}
                          aria-label={`Cancel ${a.countNo ?? a.title}`}
                          onClick={() => void handleDeleteAudit(a.id, a.countNo ?? a.title)}
                          className="min-h-[36px] px-2.5 rounded-lg border border-red-200 bg-white hover:bg-red-50 text-[11px] font-semibold text-red-600 inline-flex items-center justify-center gap-1 cursor-pointer"
                        >
                          {deletingAuditId === a.id ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Trash2 className="h-3.5 w-3.5" />
                          )}
                          <span>Cancel</span>
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )
        ) : recentSubmitted.length > 0 ? (
          <div className="space-y-2.5">
            {recentSubmitted.map((s) => (
              <Link
                key={s.id}
                href={`/stock-audit/${s.id}`}
                className="rounded-2xl border border-slate-200 bg-white p-4 flex items-center justify-between gap-3 hover:border-slate-300"
              >
                <div className="min-w-0">
                  <p className="text-sm font-bold text-slate-900 truncate">
                    {s.countNo ? `${s.countNo} · ` : ""}
                    {s.warehouse?.name ?? s.title}
                  </p>
                  <p className="text-xs text-slate-500 mt-0.5">
                    {s.completedAt
                      ? new Date(s.completedAt).toLocaleDateString("en-IN", {
                          day: "numeric",
                          month: "short",
                        })
                      : "Submitted"}
                  </p>
                </div>
                <Badge variant={statusBadgeVariant(s.status)}>{formatStatusLabel(s.status)}</Badge>
              </Link>
            ))}
          </div>
        ) : (
          <div className="rounded-2xl border border-slate-200 bg-white p-6 text-center text-sm text-slate-500">
            No completed stock audits yet.
          </div>
        )}
      </section>

      {payload.permissions.canResetWarehouse && (
        <WarehouseResetCard onResetDone={() => void loadDashboard()} />
      )}

      {showBinLabels && activeSite && (
        <BinLabelSheet
          warehouseId={activeSite.warehouseId}
          heading={`Bin Stickers · ${activeSite.name}`}
          onClose={() => setShowBinLabels(false)}
        />
      )}
    </div>
  );
}

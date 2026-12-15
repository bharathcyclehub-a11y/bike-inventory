"use client";

import { useState, useEffect, useCallback } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  Truck,
  Box,
  Search,
  SlidersHorizontal,
  X,
  ArrowRight,
  Star,
  Phone,
} from "lucide-react";
import { useDebounce } from "@/hooks/use-debounce";
import { apiTry } from "@/lib/api-client";
import { createLogger } from "@/lib/logger";
import { getStatusLabel } from "@/lib/status-colors";
import { formatINR } from "@/lib/utils";
import { SkeletonList } from "@/components/ui/skeleton";
import { ErrorBanner } from "@/components/ui/error-banner";
import { ZohoImportFlow } from "./_components/zoho-import-flow";

const log = createLogger("deliveries:hub-ui");

type OutwardTier = "admin" | "manager" | "executor";
type ChannelKey = "PENDING" | "WALKOUT" | "BLR" | "OUTSTATION" | "COMPLETED";

interface UnitHint {
  sku: string;
  name: string;
  qty: number;
  binCode: string | null;
  unitCode: string | null;
  assembled: boolean | null;
  shortOnFloor: boolean;
}

interface OutwardOrderRow {
  id: string;
  invoiceNo: string;
  invoiceDate: string;
  invoiceAmount: number | null;
  balance: number | null;
  hasPendingPayment: boolean;
  customerName: string;
  customerPhone: string | null;
  customerArea: string | null;
  customerSaved: boolean;
  status: string;
  deliveryZone: string | null;
  isOutstation: boolean;
  scheduledDate: string | null;
  priorityAt: string | null;
  approved: boolean;
  approvalRequested: boolean;
  hasBoxPiece: boolean;
  serialVerifiedAt: string | null;
  scansCount: number;
  neededHoldableQty: number;
  isShortOnFloor: boolean;
  isDummy: boolean;
  warehouse: { id: string; name: string; kind: string } | null;
  courierName: string | null;
  courierTrackingNo: string | null;
  linkedTransfer: { id: string; orderNo: string; status: string } | null;
  unitHints: UnitHint[];
}

interface DashboardResponse {
  tier: OutwardTier;
  roleLabel: string;
  activeWarehouse: { id: string; name: string; kind: string } | null;
  permissions: {
    canApprove: boolean;
    canEdit: boolean;
    canFetch: boolean;
    canDelete: boolean;
    canStar: boolean;
    canSeeMoney: boolean;
  };
  kpis: {
    openTotal: number;
    pendingCount: number;
    walkoutReady: number;
    blrOpen: number;
    blrTodaySlots: number;
    blrTodaySlotMax: number;
    outstationOpen: number;
    awaitingApproval: number;
    shortOnFloor: number;
    boxPieceTotalCount: number;
    deliveredThisMonthCount: number;
    totalOpenValue: number | null;
    pendingBalanceValue: number | null;
  };
  orders: OutwardOrderRow[];
}

const CHANNELS: Array<{ key: ChannelKey; label: string }> = [
  { key: "PENDING", label: "Pending" },
  { key: "WALKOUT", label: "Walk-Out" },
  { key: "BLR", label: "BLR Van" },
  { key: "OUTSTATION", label: "Courier" },
  { key: "COMPLETED", label: "Dispatched" },
];

const PRIMARY_CHANNELS: ChannelKey[] = ["PENDING", "WALKOUT", "COMPLETED"];
type ExceptionFilter = "ALL" | "SHORT" | "APPROVAL" | "BOX_PIECE";

export default function DeliveriesPage() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const initialChannel = (searchParams.get("channel") as ChannelKey | null) || "PENDING";
  const initialEx = searchParams.get("ex");

  const [channel, setChannel] = useState<ChannelKey>(
    CHANNELS.some((c) => c.key === initialChannel) ? initialChannel : "PENDING"
  );
  const [search, setSearch] = useState(searchParams.get("search") ?? "");
  const debouncedSearch = useDebounce(search, 250);
  const [filterDrawerOpen, setFilterDrawerOpen] = useState(false);
  const [exceptionFilter, setExceptionFilter] = useState<ExceptionFilter>(
    initialEx === "SHORT" || initialEx === "APPROVAL" || initialEx === "BOX_PIECE" ? initialEx : "ALL"
  );

  const [hub, setHub] = useState<DashboardResponse | null>(null);
  const [atRisk, setAtRisk] = useState<{
    summary: { totalOpen: number; atRiskCount: number; overdueCount: number; missingPromiseCount: number };
    rows: Array<{
      id: string;
      invoiceNo: string;
      customerName: string;
      promisedDate: string | null;
      missingPromise: boolean;
      waitingHours: number;
      overdueHours: number;
      isAtRisk: boolean;
      blocker: string;
      responsibleRole: string;
      nextAction: string;
    }>;
  } | null>(null);
  const [showAtRisk, setShowAtRisk] = useState(false);
  const [atRiskFilter, setAtRiskFilter] = useState<"ALL" | "OVERDUE" | "NO_DATE">("ALL");
  const [loading, setLoading] = useState(true);
  const [dataError, setDataError] = useState<string | null>(null);

  const loadHub = useCallback(async () => {
    const params = new URLSearchParams({ channel });
    if (debouncedSearch) params.set("search", debouncedSearch);

    const res = await apiTry<DashboardResponse>(`/api/deliveries/dashboard?${params}`);
    if (res.error || !res.data) {
      log.warn("outward hub load failed", { channel, error: res.error });
      setDataError(
        typeof navigator !== "undefined" && !navigator.onLine
          ? "You're offline. Check your connection and retry."
          : res.error ?? "Failed to load Outward queue."
      );
    } else {
      setHub(res.data);
      setDataError(null);
    }
    setLoading(false);
  }, [channel, debouncedSearch]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const params = new URLSearchParams({ channel });
      if (debouncedSearch) params.set("search", debouncedSearch);
      const res = await apiTry<DashboardResponse>(`/api/deliveries/dashboard?${params}`);
      if (cancelled) return;
      if (res.error || !res.data) {
        setDataError(res.error ?? "Failed to load Outward queue.");
      } else {
        setHub(res.data);
        setDataError(null);
      }
      setLoading(false);
    })();
    void apiTry<NonNullable<typeof atRisk>>("/api/deliveries/at-risk").then((r) => {
      if (r.data) setAtRisk(r.data);
    });
    return () => {
      cancelled = true;
    };
  }, [channel, debouncedSearch]);

  const tier = hub?.tier ?? "executor";
  const perms = hub?.permissions;
  const kpis = hub?.kpis;
  const rawOrders = hub?.orders ?? [];
  const orders = rawOrders.filter((o) => {
    if (exceptionFilter === "SHORT") return o.isShortOnFloor;
    if (exceptionFilter === "APPROVAL") return (o.hasBoxPiece && !o.approved) || o.approvalRequested;
    if (exceptionFilter === "BOX_PIECE") return o.hasBoxPiece;
    return true;
  });
  const activeFilterCount = (channel === "BLR" || channel === "OUTSTATION" ? 1 : 0) + (exceptionFilter !== "ALL" ? 1 : 0);

  function isWalkoutCandidate(order: OutwardOrderRow) {
    return (
      !order.isDummy &&
      (order.status === "PENDING" || order.status === "VERIFIED") &&
      !order.isOutstation &&
      !order.scheduledDate
    );
  }

  function currentQueueHref(): string {
    const p = new URLSearchParams();
    if (channel !== "PENDING") p.set("channel", channel);
    if (search.trim()) p.set("search", search.trim());
    if (exceptionFilter !== "ALL") p.set("ex", exceptionFilter);
    const qs = p.toString();
    return qs ? `/deliveries?${qs}` : "/deliveries";
  }

  function orderHref(id: string, target: "detail" | "walkout", extra?: Record<string, string>): string {
    const p = new URLSearchParams(extra);
    const ret = currentQueueHref();
    if (ret !== "/deliveries") p.set("returnTo", ret);
    const qs = p.toString();
    const base = target === "walkout" ? `/deliveries/${id}/walkout` : `/deliveries/${id}`;
    return qs ? `${base}?${qs}` : base;
  }

  function openOrder(order: OutwardOrderRow) {
    if (isWalkoutCandidate(order)) {
      router.push(orderHref(order.id, "walkout"));
      return;
    }
    router.push(orderHref(order.id, "detail"));
  }

  function channelCount(key: ChannelKey): number | null {
    if (!kpis) return null;
    if (key === "PENDING") return kpis.pendingCount;
    if (key === "WALKOUT") return kpis.walkoutReady;
    if (key === "BLR") return kpis.blrOpen;
    if (key === "OUTSTATION") return kpis.outstationOpen;
    return null;
  }

  return (
    <div className="max-w-xl lg:max-w-6xl mx-auto space-y-3.5 pb-20">
      {/* Compact Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <h1 className="text-lg sm:text-xl font-bold tracking-tight text-slate-900">Deliveries</h1>
          {hub?.activeWarehouse && (
            <span className="truncate rounded-lg border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-600">
              {hub.activeWarehouse.name}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {perms?.canFetch && (
            <ZohoImportFlow canFetch={perms.canFetch} onImported={() => void loadHub()} />
          )}
          <Link
            href="/reports/lost-sales"
            className="h-9 px-3 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold inline-flex items-center gap-1.5 shrink-0 transition-colors"
          >
            <span>Lost Sale</span>
          </Link>
          <Link
            href="/deliveries/dispatch"
            className="h-9 px-3 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold inline-flex items-center gap-1.5 shrink-0 transition-colors"
          >
            <Truck className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Van Batch</span>
          </Link>
        </div>
      </div>

      {/* 3 Primary Tabs + Single-Row Search & Filter Drawer */}
      <div className="space-y-2.5">
        <div
          role="tablist"
          aria-label="Delivery queues"
          className="grid grid-cols-3 gap-1.5 rounded-xl border border-slate-200 bg-slate-100 p-1"
        >
          {PRIMARY_CHANNELS.map((key) => {
            const meta = CHANNELS.find((c) => c.key === key)!;
            const selected = channel === key;
            const cnt = channelCount(key);
            return (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() => {
                  setLoading(true);
                  setChannel(key);
                }}
                className={`min-h-[40px] rounded-lg px-2 text-xs font-semibold transition-colors cursor-pointer ${
                  selected
                    ? "bg-[#185ad8] text-white shadow-2xs"
                    : "text-slate-600 hover:text-slate-900"
                }`}
              >
                {meta.label}
                {cnt !== null ? ` (${cnt})` : ""}
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-2">
          <search aria-label="Search outward orders" className="relative flex-1">
            <Search
              className="absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400 pointer-events-none"
              aria-hidden="true"
            />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              aria-label="Search customer, invoice, serial, or bin"
              placeholder="Search customer, invoice, box..."
              className="w-full h-11 pl-10 pr-9 rounded-xl border border-slate-200 bg-white text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-[#185ad8]"
            />
            {search && (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => setSearch("")}
                className="absolute right-2 top-1/2 -translate-y-1/2 p-1.5 text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            )}
          </search>
          <button
            type="button"
            onClick={() => setFilterDrawerOpen(true)}
            className={`inline-flex h-11 shrink-0 items-center gap-1.5 rounded-xl border px-3 text-xs font-semibold transition-colors cursor-pointer ${
              activeFilterCount > 0
                ? "border-[#185ad8] bg-[#edf4ff] text-[#185ad8]"
                : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
            }`}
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

        {activeFilterCount > 0 && (
          <div className="flex flex-wrap items-center gap-1.5">
            {(channel === "BLR" || channel === "OUTSTATION") && (
              <button
                type="button"
                onClick={() => {
                  setLoading(true);
                  setChannel("PENDING");
                }}
                className="inline-flex items-center gap-1 rounded-full bg-[#edf4ff] px-2.5 py-1 text-[11px] font-semibold text-[#185ad8]"
              >
                Channel: {CHANNELS.find((c) => c.key === channel)?.label}
                <X className="h-3 w-3" />
              </button>
            )}
            {exceptionFilter !== "ALL" && (
              <button
                type="button"
                onClick={() => setExceptionFilter("ALL")}
                className="inline-flex items-center gap-1 rounded-full bg-amber-50 px-2.5 py-1 text-[11px] font-semibold text-amber-800 border border-amber-200"
              >
                {exceptionFilter === "SHORT"
                  ? "0 on Floor"
                  : exceptionFilter === "APPROVAL"
                    ? "Needs Approval"
                    : "Box-Piece"}
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
        )}
      </div>

      {filterDrawerOpen && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 sm:items-center sm:p-4">
          <div className="w-full max-w-md rounded-t-2xl bg-white p-5 shadow-2xl sm:rounded-2xl space-y-4">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <h3 className="text-sm font-bold text-slate-900">Delivery Channels &amp; Filters</h3>
              <button
                type="button"
                onClick={() => setFilterDrawerOpen(false)}
                aria-label="Close filters"
                className="flex h-8 w-8 items-center justify-center rounded-full text-slate-400 hover:bg-slate-100"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-3 text-xs">
              <div>
                <div className="mb-1.5 font-semibold text-slate-700">Channel</div>
                <div className="grid grid-cols-2 gap-1.5">
                  {CHANNELS.map((c) => {
                    const active = channel === c.key;
                    const cnt = channelCount(c.key);
                    return (
                      <button
                        key={c.key}
                        type="button"
                        onClick={() => {
                          setLoading(true);
                          setChannel(c.key);
                          setFilterDrawerOpen(false);
                        }}
                        className={`min-h-[42px] rounded-xl border px-3 text-left font-semibold ${
                          active
                            ? "border-[#185ad8] bg-[#edf4ff] text-[#185ad8]"
                            : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
                        }`}
                      >
                        {c.label}
                        {cnt !== null ? ` (${cnt})` : ""}
                      </button>
                    );
                  })}
                </div>
              </div>
              <div>
                <div className="mb-1.5 font-semibold text-slate-700">Exceptions</div>
                <div className="grid grid-cols-2 gap-1.5">
                  {([
                    ["ALL", "All Orders"],
                    ["APPROVAL", "Needs Approval"],
                    ["SHORT", "0 on Floor"],
                    ["BOX_PIECE", "Box-Piece"],
                  ] as const).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => {
                        setExceptionFilter(key);
                        setFilterDrawerOpen(false);
                      }}
                      className={`min-h-[42px] rounded-xl border px-3 text-left font-semibold ${
                        exceptionFilter === key
                          ? "border-[#185ad8] bg-[#edf4ff] text-[#185ad8]"
                          : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {atRisk && atRisk.summary.atRiskCount > 0 && (
        <div className="rounded-xl border border-amber-200 bg-amber-50/80 p-3 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <div className="text-xs text-amber-950">
              <span className="font-semibold">{atRisk.summary.atRiskCount} orders at risk</span>
              {" · "}
              {atRisk.summary.overdueCount} overdue · {atRisk.summary.missingPromiseCount} missing promised date
            </div>
            <button
              type="button"
              onClick={() => setShowAtRisk((v) => !v)}
              className="text-xs font-semibold text-[#185ad8] hover:underline shrink-0"
            >
              {showAtRisk ? "Hide" : "View blockers"}
            </button>
          </div>
          {showAtRisk && (
            <div className="space-y-2 pt-1">
              <div className="flex flex-wrap gap-1.5">
                {([
                  ["ALL", `All At Risk (${atRisk.summary.atRiskCount})`],
                  ["OVERDUE", `Overdue (${atRisk.summary.overdueCount})`],
                  ["NO_DATE", `Missing Promise (${atRisk.summary.missingPromiseCount})`],
                ] as const).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setAtRiskFilter(key)}
                    className={`px-2.5 py-1 rounded-full text-[11px] font-semibold cursor-pointer ${
                      atRiskFilter === key ? "bg-amber-900 text-white" : "bg-white text-amber-900 border border-amber-200"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {atRisk.rows
                .filter((r) => {
                  if (!r.isAtRisk) return false;
                  if (atRiskFilter === "OVERDUE") return r.overdueHours > 0;
                  if (atRiskFilter === "NO_DATE") return r.missingPromise;
                  return true;
                })
                .slice(0, 20)
                .map((r) => (
                  <Link
                    key={r.id}
                    href={`/deliveries/${r.id}`}
                    className="block rounded-lg border border-amber-200 bg-white p-2.5 text-xs hover:border-[#185ad8]"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-slate-900">
                        {r.invoiceNo} · {r.customerName}
                      </span>
                      <span className="text-[11px] text-amber-800 font-medium tabular-nums">
                        {r.overdueHours > 0
                          ? `${r.overdueHours}h overdue`
                          : r.missingPromise
                            ? `No promised date · Waiting ${r.waitingHours}h`
                            : `Due ${new Date(r.promisedDate!).toLocaleDateString("en-IN")} · Waiting ${r.waitingHours}h`}
                      </span>
                    </div>
                    <p className="text-[11px] text-slate-600 mt-0.5">
                      Blocker: <strong>{r.blocker}</strong> · Owner: {r.responsibleRole} · Next: {r.nextAction}
                    </p>
                  </Link>
                ))}
            </div>
          )}
        </div>
      )}

      {dataError && (
        <ErrorBanner
          message={dataError}
          onRetry={() => {
            setLoading(true);
            void loadHub();
          }}
          onDismiss={() => setDataError(null)}
        />
      )}

      {/* Content */}
      {loading ? (
        <SkeletonList count={4} type="card" />
      ) : orders.length === 0 ? (
        <div className="rounded-xl border border-slate-200 bg-white text-center py-12 px-4 space-y-1">
          <Truck className="h-8 w-8 text-slate-300 mx-auto mb-1" aria-hidden="true" />
          <p className="text-sm font-semibold text-slate-700">
            No outward orders in {CHANNELS.find((c) => c.key === channel)?.label ?? "this view"}
          </p>
        </div>
      ) : (
        <>
          {/* MOBILE TOUCH CARDS (< lg — Screen 1 Stitch PWA) */}
          <div className="lg:hidden space-y-2.5">
            {orders.map((o) => {
              const firstHint = o.unitHints[0];
              const walkoutCandidate = isWalkoutCandidate(o);
              const isClosed = o.status === "DELIVERED" || o.status === "WALK_OUT";
              const cardAccent = isClosed
                ? "border-l-emerald-600"
                : o.isShortOnFloor || o.status === "FLAGGED"
                  ? "border-l-rose-600"
                  : o.priorityAt || o.status === "OUT_FOR_DELIVERY" || o.status === "SHIPPED" || o.status === "IN_TRANSIT"
                    ? "border-l-amber-500"
                    : walkoutCandidate
                      ? "border-l-indigo-600"
                      : "border-l-blue-600";

              return (
                <div
                  key={o.id}
                  onClick={() => openOrder(o)}
                  className={`rounded-xl border border-slate-300 border-l-4 ${cardAccent} bg-white p-3 space-y-2 cursor-pointer shadow-xs active:bg-slate-50`}
                >
                  {/* Top row: Invoice + Status Pill (or Amount if Pending) */}
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        {o.priorityAt && (
                          <Star
                            className="h-3.5 w-3.5 fill-amber-400 text-amber-500 shrink-0"
                            aria-hidden="true"
                          />
                        )}
                        <span className="font-mono text-sm font-semibold text-slate-900 tabular-nums">
                          {o.invoiceNo}
                        </span>
                      </div>
                      <p className="text-[13px] font-medium text-slate-800 leading-snug mt-0.5">
                        {o.customerName}
                        {o.isOutstation
                          ? ` · ${o.customerArea || "Courier"}`
                          : o.scheduledDate
                            ? ` · Van ${new Date(o.scheduledDate).toLocaleDateString("en-IN", {
                                day: "2-digit",
                                month: "short",
                              })}`
                            : o.customerPhone
                              ? ` · ${o.customerPhone}`
                              : ""}
                      </p>
                    </div>

                    {o.customerPhone && (
                      <a
                        href={`tel:${o.customerPhone}`}
                        aria-label={`Call ${o.customerName}`}
                        onClick={(e) => e.stopPropagation()}
                        className="h-9 w-9 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 inline-flex items-center justify-center text-slate-700 shrink-0"
                      >
                        <Phone className="h-4 w-4" aria-hidden="true" />
                      </a>
                    )}
                  </div>

                  {/* Product + Bin + Serial Inner Box */}
                  {firstHint && (
                    <div className="rounded-lg border border-slate-100 bg-[#F8FAFC] p-2.5 space-y-1.5">
                      <p className="text-xs font-semibold text-slate-900 truncate">
                        {firstHint.name}
                        {firstHint.qty > 1 ? ` ×${firstHint.qty}` : ""}
                        {o.unitHints.length > 1 ? ` (+${o.unitHints.length - 1})` : ""}
                      </p>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {firstHint.binCode && (
                          <span className="rounded bg-slate-900 text-white font-mono text-[11px] font-medium px-1.5 py-0.5 tabular-nums">
                            BIN {firstHint.binCode}
                          </span>
                        )}
                        {firstHint.unitCode && (
                          <span className="rounded border border-[#BFDBFE] bg-[#EFF6FF] text-[#1D4ED8] font-mono text-[11px] font-semibold px-1.5 py-0.5 tabular-nums">
                            {firstHint.unitCode}
                          </span>
                        )}
                        {o.linkedTransfer && (
                          <Link
                            href={`/transfers/${o.linkedTransfer.id}`}
                            onClick={(e) => e.stopPropagation()}
                            className="rounded border border-[#A7F3D0] bg-[#ECFDF5] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[#047857]"
                          >
                            {o.linkedTransfer.orderNo}
                          </Link>
                        )}
                      </div>
                    </div>
                  )}

                  {/* Bottom Action Row: Amount + Status Badge, plus full-width 3-button grid for Pending */}
                  <div className="space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <div className="font-mono text-xs tabular-nums min-w-0">
                        {perms?.canSeeMoney && o.invoiceAmount !== null ? (
                          <span className="inline-flex flex-wrap items-center gap-1">
                            <span className="font-semibold text-slate-900">
                              {formatINR(o.invoiceAmount)}
                            </span>
                            {o.hasPendingPayment && o.balance !== null ? (
                              <span className="text-[#BE123C] font-medium">
                                · Due {formatINR(o.balance)}
                              </span>
                            ) : (
                              <span className="text-[#047857] font-medium">· Paid</span>
                            )}
                          </span>
                        ) : (
                          <span className="font-sans text-slate-500">{o.warehouse?.name ?? ""}</span>
                        )}
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        {o.isShortOnFloor ? (
                          <span className="inline-flex items-center gap-1 rounded border border-[#FECDD3] bg-[#FFF1F2] px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.04em] text-[#BE123C]">
                            0 on Floor
                          </span>
                        ) : o.hasBoxPiece ? (
                          <span className="inline-flex items-center gap-1 rounded border border-[#BFDBFE] bg-[#EFF6FF] px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.04em] text-[#1D4ED8]">
                            Box-Piece
                          </span>
                        ) : o.serialVerifiedAt ? (
                          <span className="inline-flex items-center gap-1 rounded border border-[#A7F3D0] bg-[#ECFDF5] px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.04em] text-[#047857]">
                            Verified
                          </span>
                        ) : o.status !== "PENDING" && !isClosed ? (
                          <span className="rounded border border-slate-300 bg-[#F1F5F9] px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.04em] text-slate-700">
                            {getStatusLabel(o.status)}
                          </span>
                        ) : null}

                        {isClosed ? (
                          <span className="px-2 text-[11px] font-semibold uppercase text-slate-400">
                            Closed
                          </span>
                        ) : o.status === "PENDING" && !o.isOutstation && !o.scheduledDate && !o.deliveryZone ? null : o.isShortOnFloor ? (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              router.push(orderHref(o.id, walkoutCandidate ? "walkout" : "detail"));
                            }}
                            className="h-9 px-3 rounded-lg bg-[#BE123C] hover:bg-[#9F1239] text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                          >
                            <span>Bring from Godown</span>
                            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                        ) : walkoutCandidate ? (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              router.push(orderHref(o.id, "walkout"));
                            }}
                            className="h-9 px-3 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                          >
                            <span>Walk-Out</span>
                            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              router.push(orderHref(o.id, "detail"));
                            }}
                            className="h-9 px-3 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                          >
                            <span>Open</span>
                            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                        )}
                      </div>
                    </div>

                    {!isClosed && o.status === "PENDING" && !o.isOutstation && !o.scheduledDate && !o.deliveryZone && (
                      <div className="grid grid-cols-3 gap-1.5">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            router.push(orderHref(o.id, "walkout"));
                          }}
                          className="h-10 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold cursor-pointer"
                        >
                          Walk-Out
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            router.push(orderHref(o.id, "detail", { schedule: "BLR" }));
                          }}
                          className="h-10 rounded-lg border border-blue-300 bg-blue-50 hover:bg-blue-100 text-blue-800 text-xs font-semibold cursor-pointer"
                        >
                          BLR Van
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            router.push(orderHref(o.id, "detail", { schedule: "OUTSTATION" }));
                          }}
                          className="h-10 rounded-lg border border-amber-300 bg-amber-50 hover:bg-amber-100 text-amber-900 text-xs font-semibold cursor-pointer"
                        >
                          Courier
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {/* DESKTOP TABLE (lg+ — preserved cleanly for wide monitors) */}
          <div
            tabIndex={0}
            role="region"
            aria-label="Outward dispatch manifest"
            className="hidden lg:block rounded-xl border border-slate-200 bg-white overflow-hidden"
          >
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left">
                <thead>
                  <tr className="h-[38px] bg-[#F8FAFC] border-b border-slate-200 text-[11px] font-semibold uppercase tracking-[0.04em] text-slate-500">
                    <th className="px-3.5">Invoice &amp; Customer</th>
                    <th className="px-3.5">Channel &amp; Slot</th>
                    <th className="px-3.5">Model &amp; Location</th>
                    <th className="px-3.5">Build &amp; Scan</th>
                    {perms?.canSeeMoney && <th className="px-3.5 text-right">Amount</th>}
                    <th className="px-3.5 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-[13px]">
                  {orders.map((o) => {
                    const firstHint = o.unitHints[0];
                    const walkoutCandidate = isWalkoutCandidate(o);
                    const isClosed = o.status === "DELIVERED" || o.status === "WALK_OUT";
                    return (
                      <tr
                        key={o.id}
                        onClick={() => openOrder(o)}
                        className="min-h-[48px] bg-white hover:bg-[#F8FAFC] transition-colors cursor-pointer"
                      >
                        <td className="px-3.5 py-2.5">
                          <span className="font-mono text-[13px] font-semibold text-slate-900 tabular-nums">
                            {o.invoiceNo}
                          </span>
                          <p className="text-xs text-slate-500 truncate max-w-[220px]">
                            {o.customerName}
                          </p>
                        </td>
                        <td className="px-3.5 py-2.5 text-xs">
                          {o.isOutstation ? (
                            <span className="inline-flex items-center rounded-md bg-amber-50 border border-amber-200 px-2 py-0.5 font-medium text-amber-900">
                              Courier{o.customerArea ? ` · ${o.customerArea}` : ""}
                            </span>
                          ) : o.scheduledDate ? (
                            <span className="inline-flex items-center rounded-md bg-blue-50 border border-blue-200 px-2 py-0.5 font-medium text-blue-800">
                              BLR Van ·{" "}
                              {new Date(o.scheduledDate).toLocaleDateString("en-IN", {
                                day: "2-digit",
                                month: "short",
                              })}
                            </span>
                          ) : o.status === "VERIFIED" ? (
                            <span className="inline-flex items-center rounded-md bg-slate-100 px-2 py-0.5 font-medium text-slate-700">
                              Walk-Out Ready
                            </span>
                          ) : (
                            <span className="inline-flex items-center rounded-md bg-indigo-50 border border-indigo-200 px-2 py-0.5 font-medium text-indigo-800">
                              Needs Channel
                            </span>
                          )}
                        </td>
                        <td className="px-3.5 py-2.5 max-w-[320px]">
                          {firstHint ? (
                            <div className="space-y-1">
                              <p className="text-xs font-semibold text-slate-900 leading-snug line-clamp-1">
                                {firstHint.name}
                                {firstHint.qty > 1 ? ` ×${firstHint.qty}` : ""}
                              </p>
                              <div className="flex flex-wrap items-center gap-1.5">
                                {firstHint.binCode && (
                                  <span className="rounded bg-slate-900 text-white font-mono text-[10px] px-1.5 py-0.5">
                                    BIN {firstHint.binCode}
                                  </span>
                                )}
                                {firstHint.unitCode && (
                                  <span className="rounded border border-[#BFDBFE] bg-[#EFF6FF] text-[#1D4ED8] font-mono text-[10px] font-semibold px-1.5 py-0.5">
                                    {firstHint.unitCode}
                                  </span>
                                )}
                              </div>
                            </div>
                          ) : (
                            <span className="text-xs text-slate-400">—</span>
                          )}
                        </td>
                        <td className="px-3.5 py-2.5">
                          {o.isShortOnFloor ? (
                            <span className="inline-flex items-center gap-1 rounded border border-[#FECDD3] bg-[#FFF1F2] px-2 py-0.5 text-[10px] font-semibold uppercase text-[#BE123C]">
                              0 on Floor
                            </span>
                          ) : o.hasBoxPiece ? (
                            <span className="inline-flex items-center gap-1 rounded border border-[#BFDBFE] bg-[#EFF6FF] px-2 py-0.5 text-[10px] font-semibold uppercase text-[#1D4ED8]">
                              <Box className="h-3 w-3" aria-hidden="true" /> Box-Piece
                            </span>
                          ) : o.serialVerifiedAt ? (
                            <span className="inline-flex items-center gap-1 rounded border border-[#A7F3D0] bg-[#ECFDF5] px-2 py-0.5 text-[10px] font-semibold uppercase text-[#047857]">
                              Verified
                            </span>
                          ) : o.status !== "PENDING" ? (
                            <span className="rounded border border-slate-300 bg-[#F1F5F9] px-2 py-0.5 text-[10px] font-semibold uppercase text-slate-700">
                              {getStatusLabel(o.status)}
                            </span>
                          ) : (
                            <span className="text-xs text-slate-400">—</span>
                          )}
                        </td>
                        {perms?.canSeeMoney && (
                          <td className="px-3.5 py-2.5 text-right font-mono text-xs tabular-nums">
                            {o.invoiceAmount !== null ? formatINR(o.invoiceAmount) : "—"}
                          </td>
                        )}
                        <td className="px-3.5 py-2.5 text-right">
                          {isClosed ? (
                            <span className="text-[11px] font-semibold uppercase text-slate-400">
                              Closed
                            </span>
                          ) : o.status === "PENDING" && !o.isOutstation && !o.scheduledDate && !o.deliveryZone ? (
                            <div className="inline-flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                              <Link
                                href={orderHref(o.id, "walkout")}
                                className="inline-flex items-center rounded-md bg-slate-900 hover:bg-slate-800 px-2.5 py-1 text-[11px] font-semibold text-white"
                              >
                                Walk-Out
                              </Link>
                              <Link
                                href={orderHref(o.id, "detail", { schedule: "BLR" })}
                                className="inline-flex items-center rounded-md border border-blue-300 bg-blue-50 hover:bg-blue-100 px-2.5 py-1 text-[11px] font-semibold text-blue-800"
                              >
                                BLR Van
                              </Link>
                              <Link
                                href={orderHref(o.id, "detail", { schedule: "OUTSTATION" })}
                                className="inline-flex items-center rounded-md border border-amber-300 bg-amber-50 hover:bg-amber-100 px-2.5 py-1 text-[11px] font-semibold text-amber-900"
                              >
                                Courier
                              </Link>
                            </div>
                          ) : walkoutCandidate ? (
                            <Link
                              href={orderHref(o.id, "walkout")}
                              onClick={(e) => e.stopPropagation()}
                              className="inline-flex items-center gap-1 rounded-md bg-slate-900 hover:bg-slate-800 px-2.5 py-1 text-[11px] font-semibold text-white"
                            >
                              Walk-Out <ArrowRight className="h-3 w-3" aria-hidden="true" />
                            </Link>
                          ) : (
                            <span className="inline-flex items-center gap-1 rounded-md bg-slate-900 px-2.5 py-1 text-[11px] font-semibold text-white">
                              Open <ArrowRight className="h-3 w-3" aria-hidden="true" />
                            </span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

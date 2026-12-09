"use client";

import { useState, useEffect, useCallback } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  Truck,
  Box,
  Search,
  X,
  ArrowRight,
  Star,
  Phone,
  Wrench,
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
type ChannelKey = "WALKOUT" | "BLR" | "OUTSTATION" | "BOX_PIECE" | "COMPLETED";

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
  { key: "WALKOUT", label: "Walk-Out" },
  { key: "BLR", label: "BLR Van" },
  { key: "OUTSTATION", label: "Courier" },
  { key: "BOX_PIECE", label: "Box-Piece" },
  { key: "COMPLETED", label: "Done" },
];

export default function DeliveriesPage() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const initialChannel = (searchParams.get("channel") as ChannelKey | null) || "BLR";

  const [channel, setChannel] = useState<ChannelKey>(
    CHANNELS.some((c) => c.key === initialChannel) ? initialChannel : "BLR"
  );
  const [search, setSearch] = useState("");
  const debouncedSearch = useDebounce(search, 250);

  const [hub, setHub] = useState<DashboardResponse | null>(null);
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
    return () => {
      cancelled = true;
    };
  }, [channel, debouncedSearch]);

  const tier = hub?.tier ?? "executor";
  const perms = hub?.permissions;
  const kpis = hub?.kpis;
  const orders = hub?.orders ?? [];

  function isWalkoutCandidate(order: OutwardOrderRow) {
    return (
      !order.isDummy &&
      (order.status === "PENDING" || order.status === "VERIFIED") &&
      !order.isOutstation &&
      !order.scheduledDate
    );
  }

  function openOrder(order: OutwardOrderRow) {
    if (isWalkoutCandidate(order)) {
      router.push(`/deliveries/${order.id}/walkout`);
      return;
    }
    router.push(`/deliveries/${order.id}`);
  }

  function channelCount(key: ChannelKey): number | null {
    if (!kpis) return null;
    if (key === "WALKOUT") return kpis.walkoutReady;
    if (key === "BLR") return kpis.blrOpen;
    if (key === "OUTSTATION") return kpis.outstationOpen;
    if (key === "BOX_PIECE") return kpis.boxPieceTotalCount;
    return null;
  }

  return (
    <div className="max-w-xl lg:max-w-6xl mx-auto space-y-3.5 pb-20">
      {/* Screen 1 Mobile Header — clean full-width title so it never truncates at 390px */}
      <div className="space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <h1 className="text-lg sm:text-xl font-semibold tracking-tight text-slate-900">
              Outward &amp; Dispatch
            </h1>
            {hub?.activeWarehouse && (
              <p className="text-xs text-slate-500 truncate">{hub.activeWarehouse.name}</p>
            )}
          </div>
          <Link
            href="/deliveries/dispatch"
            className="h-9 px-3 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold inline-flex items-center gap-1.5 shrink-0 transition-colors"
          >
            <Truck className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Van Batch</span>
          </Link>
        </div>

        {/* Utility row wrapped cleanly below heading on 390px */}
        {perms?.canFetch && (
          <div className="flex flex-wrap items-center gap-2">
            <ZohoImportFlow canFetch={perms.canFetch} onImported={() => void loadHub()} />
          </div>
        )}
      </div>

      {/* Compact 4-column Single-Line KPI Strip */}
      {kpis && (
        <div className="grid grid-cols-4 gap-1.5 sm:gap-2.5">
          {tier === "executor" ? (
            <>
              <div className="rounded-xl border border-slate-300 border-l-4 border-l-indigo-600 bg-white p-2 sm:p-3.5 min-w-0 shadow-xs">
                <p className="text-[10px] sm:text-[11px] font-semibold text-slate-600 truncate">Walk-Out</p>
                <p className="text-lg sm:text-xl font-bold text-slate-900 tabular-nums mt-0.5">
                  {kpis.walkoutReady}
                </p>
              </div>
              <div className="rounded-xl border border-slate-300 border-l-4 border-l-blue-600 bg-white p-2 sm:p-3.5 min-w-0 shadow-xs">
                <p className="text-[10px] sm:text-[11px] font-semibold text-slate-600 truncate">BLR Van</p>
                <p className="text-lg sm:text-xl font-bold text-slate-900 tabular-nums mt-0.5">
                  {kpis.blrOpen}
                </p>
              </div>
              <div className="rounded-xl border border-slate-300 border-l-4 border-l-amber-500 bg-white p-2 sm:p-3.5 min-w-0 shadow-xs">
                <p className="text-[10px] sm:text-[11px] font-semibold text-slate-600 truncate">Courier</p>
                <p className="text-lg sm:text-xl font-bold text-slate-900 tabular-nums mt-0.5">
                  {kpis.outstationOpen}
                </p>
              </div>
              <div className="rounded-xl border border-slate-300 border-l-4 border-l-emerald-600 bg-white p-2 sm:p-3.5 min-w-0 shadow-xs">
                <p className="text-[10px] sm:text-[11px] font-semibold text-slate-600 truncate">Done</p>
                <p className="text-lg sm:text-xl font-bold text-[#047857] tabular-nums mt-0.5">
                  {kpis.deliveredThisMonthCount}
                </p>
              </div>
            </>
          ) : (
            <>
              <div className="rounded-xl border border-slate-300 border-l-4 border-l-blue-600 bg-white p-2 sm:p-3.5 min-w-0 shadow-xs">
                <p className="text-[10px] sm:text-[11px] font-semibold text-slate-600 truncate">Open</p>
                <p className="text-lg sm:text-xl font-bold text-slate-900 tabular-nums mt-0.5">
                  {kpis.openTotal}
                </p>
              </div>
              <div className="rounded-xl border border-slate-300 border-l-4 border-l-amber-500 bg-white p-2 sm:p-3.5 min-w-0 shadow-xs">
                <p className="text-[10px] sm:text-[11px] font-semibold text-slate-600 truncate">BLR Today</p>
                <p className="text-lg sm:text-xl font-bold text-slate-900 tabular-nums mt-0.5">
                  {kpis.blrTodaySlots}
                  <span className="text-xs sm:text-sm font-normal text-slate-400">/{kpis.blrTodaySlotMax}</span>
                </p>
              </div>
              <div
                className={`rounded-xl border border-slate-300 border-l-4 ${
                  kpis.shortOnFloor > 0 ? "border-l-rose-600" : "border-l-slate-400"
                } bg-white p-2 sm:p-3.5 min-w-0 shadow-xs`}
              >
                <p className="text-[10px] sm:text-[11px] font-semibold text-slate-600 truncate">Floor Short</p>
                <p
                  className={`text-lg sm:text-xl font-bold tabular-nums mt-0.5 ${
                    kpis.shortOnFloor > 0 ? "text-[#BE123C]" : "text-slate-900"
                  }`}
                >
                  {kpis.shortOnFloor}
                </p>
              </div>
              <div className="rounded-xl border border-slate-300 border-l-4 border-l-indigo-600 bg-white p-2 sm:p-3.5 min-w-0 shadow-xs">
                <p className="text-[10px] sm:text-[11px] font-semibold text-slate-600 truncate">Box-Piece</p>
                <p className="text-lg sm:text-xl font-bold text-[#1D4ED8] tabular-nums mt-0.5">
                  {kpis.boxPieceTotalCount}
                </p>
              </div>
            </>
          )}
        </div>
      )}

      {/* Horizontal Scrollable Channel Pills + 44px Search Bar */}
      <div className="space-y-2.5">
        <div
          role="tablist"
          aria-label="Outward fulfillment channels"
          className="flex items-center gap-1.5 overflow-x-auto scrollbar-hide pb-0.5"
        >
          {CHANNELS.map((c) => {
            const selected = channel === c.key;
            const cnt = channelCount(c.key);
            return (
              <button
                key={c.key}
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() => {
                  setLoading(true);
                  setChannel(c.key);
                }}
                className={`relative shrink-0 h-10 px-3 rounded-lg text-xs font-medium whitespace-nowrap transition-colors cursor-pointer ${
                  selected
                    ? "bg-slate-900 text-white font-semibold after:content-[''] after:absolute after:inset-x-2.5 after:bottom-0 after:border-b-2 after:border-white"
                    : "border border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
                }`}
              >
                {c.label}
                {cnt !== null ? ` ${cnt}` : ""}
              </button>
            );
          })}
        </div>

        <search aria-label="Search outward orders" className="relative">
          <Search
            className="absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400 pointer-events-none"
            aria-hidden="true"
          />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            aria-label="Search invoice, customer, serial, or bin"
            placeholder="Search invoice, customer, serial, or bin..."
            className="w-full h-11 pl-10 pr-9 rounded-xl border border-slate-300 bg-white text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-slate-900"
          />
          {search && (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => setSearch("")}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1.5 text-slate-400 hover:text-slate-700 cursor-pointer"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          )}
        </search>
      </div>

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
                  className={`rounded-xl border border-slate-300 border-l-4 ${cardAccent} bg-white p-3.5 space-y-2.5 cursor-pointer shadow-xs active:bg-slate-50`}
                >
                  {/* Top row: Invoice + Status Pill */}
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
                      <p className="text-[13px] font-medium text-slate-800 truncate mt-0.5">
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

                    {o.isShortOnFloor ? (
                      <span className="inline-flex items-center gap-1 rounded border border-[#FECDD3] bg-[#FFF1F2] px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.04em] text-[#BE123C] shrink-0">
                        <span className="h-1.5 w-1.5 rounded-full bg-[#BE123C]" aria-hidden="true" />
                        0 on Floor
                      </span>
                    ) : o.hasBoxPiece ? (
                      <span className="inline-flex items-center gap-1 rounded border border-[#BFDBFE] bg-[#EFF6FF] px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.04em] text-[#1D4ED8] shrink-0">
                        <span className="h-1.5 w-1.5 rounded-full bg-[#2563EB]" aria-hidden="true" />
                        Box-Piece
                      </span>
                    ) : o.serialVerifiedAt ? (
                      <span className="inline-flex items-center gap-1 rounded border border-[#A7F3D0] bg-[#ECFDF5] px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.04em] text-[#047857] shrink-0">
                        <span className="h-1.5 w-1.5 rounded-full bg-[#059669]" aria-hidden="true" />
                        Verified
                      </span>
                    ) : firstHint?.assembled ? (
                      <span className="inline-flex items-center gap-1 rounded border border-[#A7F3D0] bg-[#ECFDF5] px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.04em] text-[#047857] shrink-0">
                        <span className="h-1.5 w-1.5 rounded-full bg-[#059669]" aria-hidden="true" />
                        Assembled
                      </span>
                    ) : (
                      <span className="rounded border border-slate-300 bg-[#F1F5F9] px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.04em] text-slate-700 shrink-0">
                        {getStatusLabel(o.status)}
                      </span>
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

                  {/* Bottom Action Row: Amount / Site + Call + Primary 44px CTA */}
                  <div className="flex items-center justify-between gap-2 pt-0.5">
                    <div className="font-mono text-xs tabular-nums min-w-0">
                      {perms?.canSeeMoney && o.invoiceAmount !== null ? (
                        <>
                          <span className="font-semibold text-slate-900">
                            {formatINR(o.invoiceAmount)}
                          </span>
                          {o.hasPendingPayment && o.balance !== null ? (
                            <span className="text-[#BE123C] font-medium">
                              {" "}
                              · Due {formatINR(o.balance)}
                            </span>
                          ) : (
                            <span className="text-[#047857] font-medium"> · Paid</span>
                          )}
                        </>
                      ) : (
                        <span className="font-sans text-slate-500">{o.warehouse?.name ?? ""}</span>
                      )}
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      {o.customerPhone && (
                        <a
                          href={`tel:${o.customerPhone}`}
                          aria-label={`Call ${o.customerName}`}
                          onClick={(e) => e.stopPropagation()}
                          className="h-11 w-11 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 inline-flex items-center justify-center text-slate-700"
                        >
                          <Phone className="h-4 w-4" aria-hidden="true" />
                        </a>
                      )}
                      {isClosed ? (
                        <span className="px-2 text-[11px] font-semibold uppercase text-slate-400">
                          Closed
                        </span>
                      ) : o.isShortOnFloor ? (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            router.push(walkoutCandidate ? `/deliveries/${o.id}/walkout` : `/deliveries/${o.id}`);
                          }}
                          className="h-11 px-3.5 rounded-lg bg-[#BE123C] hover:bg-[#9F1239] text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                        >
                          <span>Bring from Godown</span>
                          <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      ) : walkoutCandidate ? (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            router.push(`/deliveries/${o.id}/walkout`);
                          }}
                          className="h-11 px-3.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                        >
                          <span>Gate Handover</span>
                          <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            router.push(`/deliveries/${o.id}`);
                          }}
                          className="h-11 px-3.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                        >
                          <span>Open</span>
                          <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      )}
                    </div>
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
                        <td className="px-3.5 py-2.5 text-xs text-slate-700">
                          {o.isOutstation
                            ? `Courier${o.customerArea ? ` · ${o.customerArea}` : ""}`
                            : o.scheduledDate
                              ? `BLR Van · ${new Date(o.scheduledDate).toLocaleDateString("en-IN", {
                                  day: "2-digit",
                                  month: "short",
                                })}`
                              : "Counter Walk-Out"}
                        </td>
                        <td className="px-3.5 py-2.5 max-w-[300px]">
                          {firstHint ? (
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="text-xs font-semibold text-slate-900 truncate max-w-[200px]">
                                {firstHint.name}
                              </span>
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
                          ) : firstHint?.assembled ? (
                            <span className="inline-flex items-center gap-1 rounded border border-[#A7F3D0] bg-[#ECFDF5] px-2 py-0.5 text-[10px] font-semibold uppercase text-[#047857]">
                              <Wrench className="h-3 w-3" aria-hidden="true" /> Assembled
                            </span>
                          ) : (
                            <span className="rounded border border-slate-300 bg-[#F1F5F9] px-2 py-0.5 text-[10px] font-semibold uppercase text-slate-700">
                              {getStatusLabel(o.status)}
                            </span>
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
                          ) : (
                            <span className="inline-flex items-center gap-1 rounded-md bg-slate-900 px-2.5 py-1 text-[11px] font-semibold text-white">
                              {walkoutCandidate ? "Gate Handover" : "Open"}{" "}
                              <ArrowRight className="h-3 w-3" aria-hidden="true" />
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

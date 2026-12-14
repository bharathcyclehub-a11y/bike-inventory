"use client";

import { Suspense, useState, useEffect, useCallback, useMemo } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  ArrowRight,
  AlertTriangle,
  Plus,
  ChevronRight,
  CheckCircle2,
  Search,
  X,
} from "lucide-react";
import { SkeletonList } from "@/components/ui/skeleton";
import { ErrorBanner } from "@/components/ui/error-banner";
import { LocationIconBox, LocationPicker } from "@/components/ui/location-badge";
import { apiTry } from "@/lib/api-client";
import { createLogger } from "@/lib/logger";

const log = createLogger("transfers:mobile-home");

interface WarehouseOption {
  id: string;
  name: string;
  kind: "FLOOR" | "GODOWN" | string;
}

interface WorkspaceTransfer {
  id: string;
  orderNo: string;
  status: string;
  notes: string | null;
  createdAt: string;
  dispatchedAt: string | null;
  receivedAt: string | null;
  missingEscalatedAt: string | null;
  missingEscalationNote: string | null;
  createdBy: { name: string };
  assignedTo?: { id: string; name: string } | null;
  delivery: { id: string; invoiceNo: string; customerName: string } | null;
  fromWarehouse: { id: string; name: string; kind: string } | null;
  toWarehouse: { id: string; name: string; kind: string } | null;
  items: Array<{
    id: string;
    quantity: number;
    receivedQty: number | null;
    product: { id: string; name: string; sku: string };
  }>;
  units: Array<{
    id: string;
    takeInScannedAt: string | null;
    unit: { unitCode: string };
  }>;
}

interface WorkspacePayload {
  pinnedWarehouseId: string | null;
  activeWarehouse: WarehouseOption | null;
  warehouses: WarehouseOption[];
  permissions: { canApprove: boolean; canEdit: boolean; canCreate: boolean };
  toSend: WorkspaceTransfer[];
  takeIn: WorkspaceTransfer[];
  myRequests: WorkspaceTransfer[];
  outboundInTransit?: WorkspaceTransfer[];
  history: WorkspaceTransfer[];
  managerOpen: WorkspaceTransfer[];
  managerAlerts: WorkspaceTransfer[];
}

type TabKey = "send" | "receive" | "history";

function formatCompactWhen(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return d.toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" });
  }
  const yest = new Date(now);
  yest.setDate(now.getDate() - 1);
  const isYesterday =
    d.getFullYear() === yest.getFullYear() &&
    d.getMonth() === yest.getMonth() &&
    d.getDate() === yest.getDate();
  if (isYesterday) return "Yesterday";
  return d.toLocaleDateString("en-IN", { day: "2-digit", month: "short" });
}

function sumUnits(order: WorkspaceTransfer): number {
  const itemSum = order.items.reduce((s, i) => s + i.quantity, 0);
  return itemSum > 0 ? itemSum : order.units.length;
}

export default function TransfersPage() {
  return (
    <Suspense fallback={<SkeletonList count={3} type="card" />}>
      <TransfersScreen />
    </Suspense>
  );
}

function TransfersScreen() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const initialTab = searchParams.get("tab");
  const hasExplicitTab = initialTab === "send" || initialTab === "receive" || initialTab === "history";
  const [tab, setTab] = useState<TabKey>(hasExplicitTab ? initialTab : "send");
  const [search, setSearch] = useState(searchParams.get("q") ?? "");
  const [selectedWhId, setSelectedWhId] = useState<string>("");
  const [data, setData] = useState<WorkspacePayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const transferDetailHref = useCallback(
    (orderId: string) => {
      const p = new URLSearchParams();
      if (tab !== "send") p.set("tab", tab);
      if (search.trim()) p.set("q", search.trim());
      const qs = p.toString();
      const back = qs ? `/transfers?${qs}` : "/transfers";
      return back === "/transfers" ? `/transfers/${orderId}` : `/transfers/${orderId}?returnTo=${encodeURIComponent(back)}`;
    },
    [tab, search]
  );

  const loadWorkspace = useCallback(async (whId?: string) => {
    const qs = whId ? `?warehouseId=${encodeURIComponent(whId)}` : "";
    const res = await apiTry<WorkspacePayload>(`/api/transfer-orders/workspace${qs}`);
    if (res.error || !res.data) {
      log.warn("transfer workspace load failed", { error: res.error });
      setError(res.error ?? "Failed to load Stock Transfer");
    } else {
      setData(res.data);
      if (!whId && res.data.activeWarehouse) {
        setSelectedWhId(res.data.activeWarehouse.id);
      }
      setError(null);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const qs = selectedWhId ? `?warehouseId=${encodeURIComponent(selectedWhId)}` : "";
      const res = await apiTry<WorkspacePayload>(`/api/transfer-orders/workspace${qs}`);
      if (cancelled) return;
      if (res.error || !res.data) {
        setError(res.error ?? "Failed to load Stock Transfer");
      } else {
        setData(res.data);
        if (!selectedWhId && res.data.activeWarehouse) {
          setSelectedWhId(res.data.activeWarehouse.id);
          if (!hasExplicitTab && res.data.toSend.length === 0) {
            const hasInProgress =
              (res.data.outboundInTransit?.length ?? 0) > 0 ||
              res.data.myRequests.length > 0;
            if (res.data.takeIn.length > 0) setTab("receive");
            else if (hasInProgress) setTab("history");
          }
        }
        setError(null);
      }
      setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedWhId]);

  const inProgressOrders = useMemo(() => {
    const map = new Map<string, WorkspaceTransfer>();
    for (const o of data?.outboundInTransit ?? []) {
      map.set(o.id, o);
    }
    for (const o of data?.myRequests ?? []) {
      if (!map.has(o.id)) {
        map.set(o.id, o);
      }
    }
    return Array.from(map.values());
  }, [data?.outboundInTransit, data?.myRequests]);

  const matchesSearch = useCallback(
    (o: WorkspaceTransfer) => {
      const q = search.trim().toLowerCase();
      if (!q) return true;
      const hay = [
        o.orderNo,
        o.fromWarehouse?.name ?? "",
        o.toWarehouse?.name ?? "",
        o.delivery?.invoiceNo ?? "",
        o.delivery?.customerName ?? "",
        ...o.items.map((i) => `${i.product.name} ${i.product.sku}`),
        ...o.units.map((u) => u.unit.unitCode),
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    },
    [search]
  );

  const toSendList = useMemo(() => (data?.toSend ?? []).filter(matchesSearch), [data?.toSend, matchesSearch]);
  const takeInList = useMemo(() => (data?.takeIn ?? []).filter(matchesSearch), [data?.takeIn, matchesSearch]);
  const filteredInProgress = useMemo(() => inProgressOrders.filter(matchesSearch), [inProgressOrders, matchesSearch]);
  const filteredHistory = useMemo(() => (data?.history ?? []).filter(matchesSearch), [data?.history, matchesSearch]);

  const toSendCount = data?.toSend.length ?? 0;
  const receiveCount = data?.takeIn.length ?? 0;
  const inProgressCount = inProgressOrders.length;
  const isManager = Boolean(data?.permissions.canApprove);
  const managerAlerts = data?.managerAlerts ?? [];
  const managerOpen = data?.managerOpen ?? [];
  const showBottomBar =
    tab === "send" &&
    (data?.permissions.canCreate !== false || data?.permissions.canEdit !== false);

  return (
    <div className={`max-w-xl mx-auto space-y-4 ${showBottomBar ? "pb-36" : "pb-12"}`}>
      {/* Compact Mobile Header */}
      <div className="flex items-center justify-between gap-2 pt-0.5">
        <h1 className="text-lg font-semibold tracking-tight text-slate-900">
          Stock Transfer
        </h1>

        <div className="flex items-center gap-2">
          {!data?.pinnedWarehouseId && data && data.warehouses.length > 1 && (
            <LocationPicker
              compact
              label="Active location"
              value={selectedWhId}
              options={data.warehouses}
              onChange={(nextId) => {
                setLoading(true);
                setSelectedWhId(nextId);
              }}
            />
          )}
          {data?.permissions.canCreate !== false && (
            <Link
              href="/transfers/new"
              className="inline-flex h-9 items-center gap-1 rounded-lg bg-[#185ad8] px-3 text-xs font-semibold text-white hover:bg-[#1047b3]"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              <span>New</span>
            </Link>
          )}
        </div>
      </div>

      {error && (
        <ErrorBanner
          message={error}
          onRetry={() => {
            setLoading(true);
            void loadWorkspace(selectedWhId);
          }}
          onDismiss={() => setError(null)}
        />
      )}

      {/* ─── MANAGER MISSING-CYCLE ALERTS ──────────────────────────────────────────────── */}
      {!loading && isManager && managerAlerts.length > 0 && (
        <div className="space-y-2.5">
          {managerAlerts.map((alert) => {
            const missingCodes = alert.units
              .filter((u) => u.takeInScannedAt === null)
              .map((u) => u.unit.unitCode);
            return (
              <div
                key={alert.id}
                className="rounded-xl border border-[#FECDD3] bg-[#FFF1F2] p-4 space-y-3"
              >
                <div className="flex items-start gap-2.5">
                  <AlertTriangle
                    className="h-5 w-5 text-[#BE123C] shrink-0 mt-0.5"
                    aria-hidden="true"
                  />
                  <div className="min-w-0 space-y-0.5">
                    <p className="text-sm font-semibold text-[#9F1239]">
                      Missing cycle reported
                    </p>
                    <p className="font-mono text-xs font-semibold text-slate-900 tabular-nums break-all">
                      {alert.orderNo}
                      {missingCodes.length > 0 ? ` · ${missingCodes.join(", ")}` : ""}
                    </p>
                    <p className="text-xs text-slate-600">
                      {alert.toWarehouse?.name ?? "Destination"}
                      {alert.missingEscalationNote ? ` · ${alert.missingEscalationNote}` : ""}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => router.push(`/transfers/${alert.id}`)}
                  className="w-full h-11 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-sm font-semibold inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                >
                  <span>Review &amp; Process</span>
                  <ArrowRight className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>
            );
          })}
        </div>
      )}

      {/* ─── 3-SEGMENT MOBILE CONTROL (Send · Receive · History) ───────────────────────── */}
      <div
        role="tablist"
        aria-label="Stock transfer queues"
        className="grid grid-cols-3 gap-1 rounded-xl border border-slate-200 bg-[#F1F5F9] p-1"
      >
        <button
          type="button"
          role="tab"
          id="tab-send"
          aria-selected={tab === "send"}
          onClick={() => setTab("send")}
          className={`relative min-h-[44px] rounded-lg px-2 text-xs font-medium inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
            tab === "send"
              ? "bg-white text-slate-900 font-semibold border border-slate-200/80 after:content-[''] after:absolute after:inset-x-3 after:bottom-0 after:border-b-2 after:border-slate-900"
              : "text-slate-600 hover:text-slate-900"
          }`}
        >
          <span>Send</span>
          {toSendCount > 0 && (
            <span
              className={`rounded-full px-1.5 py-0.5 font-mono text-[11px] font-semibold tabular-nums ${
                tab === "send"
                  ? "bg-slate-900 text-white"
                  : "bg-slate-200 text-slate-700"
              }`}
            >
              {toSendCount}
            </span>
          )}
        </button>

        <button
          type="button"
          role="tab"
          id="tab-receive"
          aria-selected={tab === "receive"}
          onClick={() => setTab("receive")}
          className={`relative min-h-[44px] rounded-lg px-2 text-xs font-medium inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
            tab === "receive"
              ? "bg-white text-slate-900 font-semibold border border-slate-200/80 after:content-[''] after:absolute after:inset-x-3 after:bottom-0 after:border-b-2 after:border-slate-900"
              : "text-slate-600 hover:text-slate-900"
          }`}
        >
          <span>Receive</span>
          {receiveCount > 0 && (
            <span
              className={`rounded-full px-1.5 py-0.5 font-mono text-[11px] font-semibold tabular-nums ${
                tab === "receive"
                  ? "bg-slate-900 text-white"
                  : "bg-[#DBEAFE] text-[#1D4ED8]"
              }`}
            >
              {receiveCount}
            </span>
          )}
        </button>

        <button
          type="button"
          role="tab"
          id="tab-history"
          aria-selected={tab === "history"}
          onClick={() => setTab("history")}
          className={`relative min-h-[44px] rounded-lg px-2 text-xs font-medium inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
            tab === "history"
              ? "bg-white text-slate-900 font-semibold border border-slate-200/80 after:content-[''] after:absolute after:inset-x-3 after:bottom-0 after:border-b-2 after:border-slate-900"
              : "text-slate-600 hover:text-slate-900"
          }`}
        >
          <span>History</span>
          {inProgressCount > 0 && (
            <span
              className={`rounded-full px-1.5 py-0.5 font-mono text-[11px] font-semibold tabular-nums ${
                tab === "history"
                  ? "bg-slate-900 text-white"
                  : "bg-slate-200 text-slate-700"
              }`}
            >
              {inProgressCount}
            </span>
          )}
        </button>
      </div>

      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" aria-hidden="true" />
        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search transfer, model, box..."
          aria-label="Search stock transfers"
          className="h-11 w-full rounded-xl border border-slate-200 bg-white pl-9 pr-9 text-sm text-slate-900 placeholder:text-slate-400 focus:border-[#185ad8] focus:outline-none"
        />
        {search && (
          <button
            type="button"
            onClick={() => setSearch("")}
            aria-label="Clear search"
            className="absolute right-2 top-1/2 -translate-y-1/2 p-1.5 text-slate-400 hover:text-slate-700"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        )}
      </div>

      {loading ? (
        <SkeletonList count={3} type="card" />
      ) : (
        <>
          {/* ─── TAB 1: WAITING TO SEND ──────────────────────────────────────────────────── */}
          {tab === "send" && (
            <section role="tabpanel" aria-labelledby="tab-send" className="space-y-3">
              <p className="text-[11px] font-semibold uppercase tracking-[0.05em] text-slate-500">
                Waiting to Send
              </p>

              {toSendList.length === 0 ? (
                <div className="rounded-xl border border-slate-200 bg-white py-10 px-4 text-center space-y-1">
                  <p className="text-sm font-semibold text-slate-700">
                    {search.trim() ? "No transfers match your search" : "Nothing queued to send"}
                  </p>
                  {!search.trim() && (
                    <p className="text-xs text-slate-500">
                      Tap + New above or + Send Stock below to scan cycle stickers and send directly to another location.
                    </p>
                  )}
                </div>
              ) : (
                toSendList.map((order) => {
                  const isBalance = Boolean(order.notes?.startsWith("Balance of "));
                  const totalUnits = sumUnits(order);
                  return (
                    <div
                      key={order.id}
                      onClick={() => router.push(transferDetailHref(order.id))}
                      className={`relative overflow-hidden rounded-xl border border-slate-200 bg-white p-4 space-y-3 cursor-pointer active:bg-slate-50 ${
                        isBalance ? "" : "border-l-[3px] border-l-slate-900"
                      }`}
                    >
                      {/* Top Header: Destination + Status / Assignee Badge */}
                      <div className="space-y-1">
                        <div className="flex items-start justify-between gap-2">
                          <div className="flex items-center gap-2 min-w-0">
                            <LocationIconBox kind={order.toWarehouse?.kind} size="xs" />
                            <p className="text-[15px] font-semibold text-slate-900 truncate">
                              Send to {order.toWarehouse?.name ?? "Destination"}
                            </p>
                          </div>
                          {isBalance ? (
                            <span className="rounded border border-[#BFDBFE] bg-[#EFF6FF] px-2 py-0.5 font-mono text-[11px] font-semibold uppercase tracking-[0.04em] text-[#1D4ED8] shrink-0 tabular-nums">
                              {totalUnits} Left
                            </span>
                          ) : order.delivery ? (
                            <span className="rounded border border-[#FDE68A] bg-[#FFFBEB] px-2 py-0.5 font-mono text-[11px] font-semibold uppercase text-[#B45309] shrink-0">
                              {order.delivery.invoiceNo}
                            </span>
                          ) : order.assignedTo ? (
                            <span className="rounded border border-[#BFDBFE] bg-[#EFF6FF] px-2 py-0.5 text-[11px] font-semibold text-[#1D4ED8] shrink-0 max-w-[150px] truncate">
                              Assigned: {order.assignedTo.name}
                            </span>
                          ) : (
                            <span className="rounded border border-slate-300 bg-[#F1F5F9] px-2 py-0.5 text-[11px] font-semibold uppercase tracking-[0.04em] text-slate-700 shrink-0">
                              Pending
                            </span>
                          )}
                        </div>

                        {/* Metadata row */}
                        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-slate-500">
                          <span className="font-mono font-medium text-slate-800 whitespace-nowrap tabular-nums">
                            {order.orderNo}
                          </span>
                          <span>·</span>
                          <span>{formatCompactWhen(order.createdAt)}</span>
                          <span>·</span>
                          <span>by {order.createdBy.name}</span>
                          {order.assignedTo && (
                            <>
                              <span>·</span>
                              <span className="font-medium text-slate-700">
                                Assigned to {order.assignedTo.name}
                              </span>
                            </>
                          )}
                        </div>
                      </div>

                      {/* Items List */}
                      <div className="border-t border-slate-100 pt-2.5 space-y-1.5">
                        {order.items.map((item) => (
                          <div
                            key={item.id}
                            className="flex items-center justify-between gap-3 text-[13px]"
                          >
                            <span className="text-slate-800 truncate">{item.product.name}</span>
                            <span className="font-mono font-semibold text-slate-900 shrink-0 tabular-nums">
                              ×{item.quantity}
                            </span>
                          </div>
                        ))}
                      </div>

                      {/* Full-width 44px Action Button */}
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          router.push(`/transfers/${order.id}`);
                        }}
                        className={`w-full h-11 rounded-lg text-sm font-semibold inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
                          isBalance
                            ? "border border-slate-300 bg-white hover:bg-slate-50 text-slate-900"
                            : "bg-slate-900 hover:bg-slate-800 text-white"
                        }`}
                      >
                        <span>{isBalance ? "Continue Scan" : "Scan & Send"}</span>
                        <ArrowRight className="h-4 w-4" aria-hidden="true" />
                      </button>
                    </div>
                  );
                })
              )}
            </section>
          )}

          {/* ─── TAB 2: RECEIVE (ARRIVING CYCLES) ────────────────────────────────────────── */}
          {tab === "receive" && (
            <section role="tabpanel" aria-labelledby="tab-receive" className="space-y-3">
              <p className="text-[11px] font-semibold uppercase tracking-[0.05em] text-slate-500">
                Arriving at {data?.activeWarehouse?.name ?? "Your Location"}
              </p>

              {takeInList.length === 0 ? (
                <div className="rounded-xl border border-slate-200 bg-white py-10 px-4 text-center space-y-1">
                  <p className="text-sm font-semibold text-slate-700">
                    {search.trim() ? "No arriving transfers match your search" : "Nothing arriving right now"}
                  </p>
                  {!search.trim() && (
                    <p className="text-xs text-slate-500">
                      When stock is sent to your location, it appears here to scan and receive.
                    </p>
                  )}
                </div>
              ) : (
                takeInList.map((order) => {
                  const totalUnits = order.units.length || sumUnits(order);
                  const matchedUnits = order.units.filter((u) => u.takeInScannedAt !== null).length;
                  const escalated = Boolean(order.missingEscalatedAt);

                  return (
                    <div
                      key={order.id}
                      onClick={() => router.push(transferDetailHref(order.id))}
                      className="rounded-xl border border-slate-200 bg-white p-4 space-y-3 cursor-pointer active:bg-slate-50"
                    >
                      <div className="space-y-1">
                        <div className="flex items-start justify-between gap-2">
                          <div className="flex items-center gap-2 min-w-0">
                            <LocationIconBox kind={order.fromWarehouse?.kind} size="xs" />
                            <p className="text-[15px] font-semibold text-slate-900 truncate">
                              From {order.fromWarehouse?.name ?? "Source"}
                            </p>
                          </div>
                          <span
                            className={`inline-flex items-center gap-1.5 rounded border px-2 py-0.5 font-mono text-[11px] font-semibold uppercase tabular-nums shrink-0 ${
                              escalated
                                ? "border-[#FECDD3] bg-[#FFF1F2] text-[#BE123C]"
                                : matchedUnits === totalUnits && totalUnits > 0
                                  ? "border-[#A7F3D0] bg-[#ECFDF5] text-[#047857]"
                                  : "border-slate-300 bg-[#F1F5F9] text-slate-700"
                            }`}
                          >
                            <span
                              className={`h-1.5 w-1.5 rounded-full ${
                                escalated
                                  ? "bg-[#BE123C]"
                                  : matchedUnits === totalUnits && totalUnits > 0
                                    ? "bg-[#059669]"
                                    : "bg-slate-500"
                              }`}
                              aria-hidden="true"
                            />
                            {order.units.length > 0
                              ? `Matched ${matchedUnits} / ${totalUnits}`
                              : `${totalUnits} Units`}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-x-1.5 text-xs text-slate-500">
                          <span className="font-mono font-medium text-slate-800 whitespace-nowrap">
                            {order.orderNo}
                          </span>
                          <span>·</span>
                          <span>{formatCompactWhen(order.dispatchedAt ?? order.createdAt)}</span>
                        </div>
                      </div>

                      {order.units.length > 0 ? (
                        <div className="flex flex-wrap gap-1.5 pt-1">
                          {order.units.map((u) => {
                            const matched = u.takeInScannedAt !== null;
                            return (
                              <span
                                key={u.id}
                                className={`inline-flex items-center gap-1 rounded border px-2 py-1 font-mono text-xs font-medium tabular-nums ${
                                  matched
                                    ? "border-[#A7F3D0] bg-[#ECFDF5] text-[#047857]"
                                    : "border-slate-200 bg-[#F8FAFC] text-slate-700"
                                }`}
                              >
                                {matched && (
                                  <CheckCircle2
                                    className="h-3.5 w-3.5 text-[#059669]"
                                    aria-hidden="true"
                                  />
                                )}
                                {u.unit.unitCode}
                              </span>
                            );
                          })}
                        </div>
                      ) : (
                        <div className="border-t border-slate-100 pt-2 space-y-1">
                          {order.items.map((item) => (
                            <div
                              key={item.id}
                              className="flex items-center justify-between gap-2 text-xs text-slate-700"
                            >
                              <span className="truncate">{item.product.name}</span>
                              <span className="font-mono font-semibold text-slate-900">
                                ×{item.quantity}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}

                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          router.push(`/transfers/${order.id}`);
                        }}
                        className="w-full h-11 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-sm font-semibold inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                      >
                        <span>{escalated && isManager ? "Review & Process" : "Scan & Receive"}</span>
                        <ArrowRight className="h-4 w-4" aria-hidden="true" />
                      </button>
                    </div>
                  );
                })
              )}
            </section>
          )}

          {/* ─── TAB 3: HISTORY (IN PROGRESS + RECENTLY COMPLETED) ───────────────────────── */}
          {tab === "history" && (
            <section role="tabpanel" aria-labelledby="tab-history" className="space-y-4">
              {filteredInProgress.length > 0 && (
                <div className="space-y-2.5">
                  <p className="text-[11px] font-semibold uppercase tracking-[0.05em] text-slate-500">
                    In Progress / On the Way
                  </p>

                  {filteredInProgress.map((order) => {
                    const onTheWay = order.status === "IN_TRANSIT";
                    const total = sumUnits(order);
                    return (
                      <div
                        key={order.id}
                        onClick={() => router.push(transferDetailHref(order.id))}
                        className="rounded-xl border border-slate-200 bg-white p-3.5 space-y-2 cursor-pointer active:bg-slate-50"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="flex items-center gap-1.5 text-sm font-semibold text-slate-900 flex-wrap min-w-0">
                            <LocationIconBox kind={order.fromWarehouse?.kind} size="xs" />
                            <span className="truncate">{order.fromWarehouse?.name ?? "—"}</span>
                            <span className="text-slate-400">→</span>
                            <LocationIconBox kind={order.toWarehouse?.kind} size="xs" />
                            <span className="truncate">{order.toWarehouse?.name ?? "—"}</span>
                          </div>
                          <span
                            className={`rounded border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.04em] shrink-0 ${
                              onTheWay
                                ? "border-[#BFDBFE] bg-[#EFF6FF] text-[#1D4ED8]"
                                : "border-slate-300 bg-[#F1F5F9] text-slate-700"
                            }`}
                          >
                            {onTheWay ? "On the Way" : "Waiting to Send"}
                          </span>
                        </div>
                        <div className="flex items-center justify-between gap-2 text-xs text-slate-500">
                          <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                            <span className="font-mono font-medium text-slate-800 whitespace-nowrap">
                              {order.orderNo}
                            </span>
                            {order.assignedTo && (
                              <>
                                <span>·</span>
                                <span className="truncate">Assigned to {order.assignedTo.name}</span>
                              </>
                            )}
                          </div>
                          <span className="font-mono font-semibold text-slate-900 tabular-nums shrink-0">
                            {total} {total === 1 ? "unit" : "units"} ·{" "}
                            {formatCompactWhen(order.dispatchedAt ?? order.createdAt)}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {filteredHistory.length > 0 && (
                <div className="space-y-2">
                  <p className="text-[11px] font-semibold uppercase tracking-[0.05em] text-slate-500">
                    Recently Completed
                  </p>
                  <div className="rounded-xl border border-slate-200 bg-white divide-y divide-slate-100 overflow-hidden">
                    {filteredHistory.slice(0, 10).map((order) => {
                      const hasShortfall = order.items.some(
                        (i) => i.receivedQty !== null && i.receivedQty < i.quantity
                      );
                      const total = sumUnits(order);
                      return (
                        <div
                          key={order.id}
                          onClick={() => router.push(transferDetailHref(order.id))}
                          className="p-3.5 flex items-center justify-between gap-3 cursor-pointer hover:bg-[#F8FAFC]"
                        >
                          <div className="min-w-0 space-y-0.5">
                            <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-900 flex-wrap">
                              <LocationIconBox kind={order.fromWarehouse?.kind} size="xs" />
                              <span>{order.fromWarehouse?.name ?? "—"}</span>
                              <span className="text-slate-400">→</span>
                              <LocationIconBox kind={order.toWarehouse?.kind} size="xs" />
                              <span>{order.toWarehouse?.name ?? "—"}</span>
                            </div>
                            <p className="font-mono text-[11px] text-slate-500 tabular-nums">
                              {order.orderNo} · {total} {total === 1 ? "unit" : "units"} ·{" "}
                              {formatCompactWhen(order.receivedAt ?? order.createdAt)}
                            </p>
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            <span
                              className={`rounded border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.04em] ${
                                hasShortfall
                                  ? "border-[#FDE68A] bg-[#FFFBEB] text-[#B45309]"
                                  : "border-[#A7F3D0] bg-[#ECFDF5] text-[#047857]"
                              }`}
                            >
                              {hasShortfall ? "Short" : "Completed"}
                            </span>
                            <ChevronRight className="h-4 w-4 text-slate-400" aria-hidden="true" />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {filteredInProgress.length === 0 && filteredHistory.length === 0 && (
                <div className="rounded-xl border border-slate-200 bg-white py-10 px-4 text-center space-y-1">
                  <p className="text-sm font-semibold text-slate-700">
                    No transfer history yet
                  </p>
                  <p className="text-xs text-slate-500">
                    In-transit and completed stock transfers for this location appear here.
                  </p>
                </div>
              )}
            </section>
          )}

          {/* ─── MANAGER ACTIVE TRANSFERS ACROSS LOCATIONS STRIP ─────────────────────────── */}
          {isManager && managerOpen.length > 0 && (
            <section className="space-y-2.5 pt-2">
              <div className="flex items-center gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-[0.05em] text-slate-500">
                  Active Transfers Across Locations
                </span>
                <span className="rounded-full bg-[#EFF6FF] border border-[#BFDBFE] px-2 py-0.5 font-mono text-[11px] font-semibold text-[#1D4ED8] tabular-nums">
                  {managerOpen.length}
                </span>
              </div>

              <div className="space-y-2">
                {managerOpen.map((order) => {
                  const onTheWay = order.status === "IN_TRANSIT";
                  const total = sumUnits(order);

                  return (
                    <div
                      key={order.id}
                      onClick={() => router.push(`/transfers/${order.id}`)}
                      className="rounded-xl border border-slate-200 bg-white p-3.5 flex items-center justify-between gap-3 cursor-pointer hover:border-slate-300 active:bg-slate-50"
                    >
                      <div className="min-w-0 space-y-1.5">
                        <div className="flex items-center gap-1.5 text-[14px] font-semibold text-slate-900 flex-wrap">
                          <LocationIconBox kind={order.fromWarehouse?.kind} size="xs" />
                          <span>{order.fromWarehouse?.name ?? "—"}</span>
                          <span className="text-slate-400">→</span>
                          <LocationIconBox kind={order.toWarehouse?.kind} size="xs" />
                          <span>{order.toWarehouse?.name ?? "—"}</span>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-[0.04em] ${
                              onTheWay
                                ? "border-[#BFDBFE] bg-[#EFF6FF] text-[#1D4ED8]"
                                : "border-slate-300 bg-[#F1F5F9] text-slate-700"
                            }`}
                          >
                            {onTheWay ? "On the Way" : "Waiting to Send"}
                          </span>
                          <span className="font-mono text-xs text-slate-600 whitespace-nowrap tabular-nums">
                            {order.orderNo}
                          </span>
                          {order.assignedTo && (
                            <span className="text-xs font-medium text-slate-700">
                              · Assigned to {order.assignedTo.name}
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        <div className="text-right">
                          <p className="font-mono text-xs font-semibold text-slate-900 tabular-nums">
                            {total} {total === 1 ? "unit" : "units"}
                          </p>
                          <p className="text-[11px] text-slate-500">
                            {formatCompactWhen(order.createdAt)}
                          </p>
                        </div>
                        <ChevronRight className="h-4 w-4 text-slate-400" aria-hidden="true" />
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}
        </>
      )}

      {/* Sticky Thumb-Zone Bottom Action Bar */}
      {showBottomBar && (
        <div className="fixed above-nav left-0 right-0 z-40 border-t border-slate-200 bg-white px-4 py-3 pb-safe">
          <div className="max-w-xl mx-auto grid grid-cols-2 gap-2.5">
            <Link
              href="/transfers/new?mode=send"
              className="h-12 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-sm font-semibold inline-flex items-center justify-center gap-1.5 transition-colors"
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              <span>Send Stock</span>
            </Link>
            <Link
              href={isManager ? "/transfers/new?mode=assign" : "/transfers/new?mode=bring"}
              className="h-12 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-900 text-sm font-semibold inline-flex items-center justify-center gap-1.5 transition-colors"
            >
              <span>{isManager ? "Assign Transfer" : "Bring From"}</span>
            </Link>
          </div>
        </div>
      )}
    </div>
  );
}

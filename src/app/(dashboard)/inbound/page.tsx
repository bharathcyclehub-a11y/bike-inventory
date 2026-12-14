"use client";

import { Suspense, useState, useEffect, useCallback } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  Search,
  Loader2,
  Printer,
  CheckCircle2,
  AlertTriangle,
  RefreshCw,
  ArrowRight,
  Inbox,
} from "lucide-react";
import { Input } from "@/components/ui/input";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { useDebounce } from "@/hooks/use-debounce";
import { type DateRangeKey } from "@/components/date-filter";
import { FilterSheet } from "@/components/filter-sheet";
import { usePermissions } from "@/lib/use-permissions";
import { ErrorBanner } from "@/components/ui/error-banner";
import { SkeletonList } from "@/components/ui/skeleton";
import { UnitLabelSheet } from "@/components/units/unit-label-sheet";
import { apiFetch, apiTry } from "@/lib/api-client";
import { createLogger } from "@/lib/logger";
import { isInboundQuickFilter, type InboundQuickFilter } from "@/lib/inbound/filters";
import { InvoiceReviewModal } from "../purchase-orders/new/_components/invoice-review-modal";
import type { VendorOption } from "../purchase-orders/new/_components/vendor-section";
import { ManualInwardModal } from "./_components/manual-inward-modal";

const log = createLogger("inward");

interface InboundUnitSummary {
  id: string;
  unitCode: string;
  status: string;
}

interface InboundLineSummary {
  id: string;
  productName: string;
  sku: string | null;
  quantity: number;
  isDelivered: boolean;
  deliveredQty: number | null;
  isSerialized: boolean;
  serialNumbers: string[];
}

interface InboundShipment {
  id: string;
  shipmentNo: string;
  billNo: string;
  billDate: string;
  expectedDeliveryDate: string;
  status: string;
  totalAmount: number;
  totalItems: number;
  approvedAt: string | null;
  rejectedAt: string | null;
  deliveredAt: string | null;
  zohoBillId: string | null;
  zohoBillNumber: string | null;
  zohoPushStatus: string | null;
  zohoPushProvider: string | null;
  zohoPushError: string | null;
  createdAt: string;
  brand: { name: string };
  vendor: { id: string; name: string } | null;
  category: { id: string; name: string } | null;
  createdBy: { name: string };
  lineItems: InboundLineSummary[];
  inventoryUnits?: InboundUnitSummary[];
  _count: { lineItems: number; preBookings: number; inventoryUnits?: number };
}

interface Stats {
  inTransit: { shipments: number; items: number };
  arrivingThisWeek: { shipments: number; items: number };
  preBookingsWaiting: number;
  deliveredThisMonth: number;
  notApprovedCount?: number;
  labelsReadyCount?: number;
  partialCount?: number;
  zohoPushErrorCount?: number;
  completedThisWeek?: number;
}

type StatusFilter = "ALL" | "IN_TRANSIT" | "LEGACY";

interface LegacyInward {
  id: string;
  referenceNo: string;
  brandName: string;
  createdAt: string;
  createdBy: string;
  items: { productName: string; sku: string; quantity: number }[];
  totalQuantity: number;
}

function formatINR(n: number) {
  return new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 }).format(n);
}

function formatDate(d: string) {
  return new Date(d).toLocaleDateString("en-IN", { day: "numeric", month: "short" });
}

function summarizeSerialRange(units: InboundUnitSummary[] | undefined, lines: InboundLineSummary[]): string | null {
  const codes =
    units && units.length > 0
      ? units.map((u) => u.unitCode)
      : lines.flatMap((l) => l.serialNumbers || []);
  if (codes.length === 0) return null;
  if (codes.length === 1) return codes[0];
  return `${codes[0]} .. ${codes[codes.length - 1]}`;
}

function summarizeItemMix(lines: InboundLineSummary[]): string {
  const cycleQty = lines
    .filter((l) => l.isSerialized || (l.serialNumbers && l.serialNumbers.length > 0))
    .reduce((s, l) => s + l.quantity, 0);
  const spareQty = lines
    .filter((l) => !l.isSerialized && (!l.serialNumbers || l.serialNumbers.length === 0))
    .reduce((s, l) => s + l.quantity, 0);
  const parts: string[] = [];
  if (cycleQty > 0) parts.push(`${cycleQty} Cycle${cycleQty === 1 ? "" : "s"}`);
  if (spareQty > 0) parts.push(`${spareQty} Spare${spareQty === 1 ? "" : "s"}`);
  if (parts.length === 0) parts.push(`${lines.length} Line${lines.length === 1 ? "" : "s"}`);
  return parts.join(" · ");
}

function stageBadge(s: InboundShipment): { label: string; className: string } {
  const units = s.inventoryUnits ?? [];
  const scanned = units.filter((u) => u.status !== "EXPECTED").length;
  if (s.status === "DELIVERED") {
    return { label: "Completed", className: "bg-emerald-50 text-emerald-700 border-emerald-200" };
  }
  if (!s.approvedAt && s.rejectedAt) {
    return { label: "Sent Back", className: "bg-red-50 text-red-700 border-red-200" };
  }
  if (!s.approvedAt) {
    return { label: "Not Approved", className: "bg-amber-50 text-amber-800 border-amber-200" };
  }
  if (s.status === "PARTIALLY_DELIVERED" || (units.length > 0 && scanned > 0 && scanned < units.length)) {
    const label = units.length > 0 ? `Approved · ${scanned}/${units.length} Scanned` : "Partial Arrival";
    return { label, className: "bg-blue-50 text-[#185ad8] border-blue-200" };
  }
  if (units.some((u) => u.status === "EXPECTED")) {
    return { label: "Approved · Labels Ready", className: "bg-sky-50 text-sky-800 border-sky-200" };
  }
  return { label: "Approved", className: "bg-emerald-50 text-emerald-700 border-emerald-200" };
}

function zohoPushBadge(s: InboundShipment): { label: string; className: string; isError: boolean } {
  if (s.zohoPushStatus === "PUSHED" || s.zohoBillId) {
    return { label: "Zoho Pushed ✓", className: "bg-emerald-50 text-emerald-700 border-emerald-200", isError: false };
  }
  if (s.zohoPushStatus === "FAILED" || s.zohoPushStatus === "NOT_CONNECTED") {
    return { label: "Zoho Push Failed !", className: "bg-red-50 text-red-700 border-red-200", isError: true };
  }
  if (s.zohoPushStatus === "PENDING") {
    return { label: "Push Pending", className: "bg-amber-50 text-amber-700 border-amber-200", isError: false };
  }
  return { label: "Local Only", className: "bg-slate-100 text-slate-600 border-slate-200", isError: false };
}

// Status lives in the tab row only; the Filter sheet keeps the non-status "source" switch.
const STATUS_OPTIONS: { key: StatusFilter; label: string }[] = [
  { key: "ALL", label: "Current" },
  { key: "LEGACY", label: "Pre-Merge History" },
];

type QuickChip = "all" | InboundQuickFilter;

export default function InwardPage() {
  return (
    <Suspense fallback={<SkeletonList count={6} type="card" />}>
      <InwardScreen />
    </Suspense>
  );
}

function InwardScreen() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { canCreate, canApprove, canEdit, canView } = usePermissions();
  const canIntake = canCreate("inbound");
  const canApproveInward = canApprove("inbound");
  const canReceive = canEdit("inbound");
  const canPrintLabels = canCreate("barcode") || canView("inbound");

  const defaultChip: QuickChip = canReceive && !canApproveInward && !canIntake ? "labels_ready" : "not_approved";
  const rawChip = searchParams.get("filter");
  const chip: QuickChip =
    rawChip === "all" ? "all" : isInboundQuickFilter(rawChip) ? rawChip : defaultChip;

  const [vendors, setVendors] = useState<VendorOption[]>([]);
  useEffect(() => {
    if (!canIntake) return;
    let cancelled = false;
    apiTry<VendorOption[]>("/api/vendors?limit=500").then(({ data }) => {
      if (!cancelled && data) setVendors(data);
    });
    return () => {
      cancelled = true;
    };
  }, [canIntake]);

  const [shipments, setShipments] = useState<InboundShipment[]>([]);
  const [counts, setCounts] = useState<Partial<Record<QuickChip, number>>>({});
  const [legacyInwards, setLegacyInwards] = useState<LegacyInward[]>([]);
  const [isLegacy, setIsLegacy] = useState(false);
  const [stats, setStats] = useState<Stats | null>(null);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<StatusFilter>("ALL");
  const [search, setSearch] = useState(searchParams.get("search") ?? "");
  const debouncedSearch = useDebounce(search);

  const inboundDetailHref = (shipmentId: string) => {
    const p = new URLSearchParams();
    if (chip !== defaultChip) p.set("filter", chip);
    if (debouncedSearch.length >= 2) p.set("search", debouncedSearch);
    const qs = p.toString();
    const back = qs ? `/inbound?${qs}` : "/inbound";
    return back === "/inbound" ? `/inbound/${shipmentId}` : `/inbound/${shipmentId}?returnTo=${encodeURIComponent(back)}`;
  };
  const [dateFilter, setDateFilter] = useState<DateRangeKey>("all");
  const [dateFrom, setDateFrom] = useState<string | undefined>();
  const [dateTo, setDateTo] = useState<string | undefined>();
  const [listError, setListError] = useState("");
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [labelShipmentId, setLabelShipmentId] = useState<string | null>(null);
  const [labelShipmentTitle, setLabelShipmentTitle] = useState<string>("");

  const selectChip = (next: QuickChip) => {
    setFilter("ALL");
    router.replace(next === "not_approved" ? "/inbound" : `/inbound?filter=${next}`, { scroll: false });
  };
  const selectStatus = (next: StatusFilter) => {
    setFilter(next);
    if (chip !== "all") router.replace("/inbound?filter=all", { scroll: false });
  };

  const [reloadTick, setReloadTick] = useState(0);

  const fetchData = useCallback(() => {
    setLoading(true);
    setListError("");
    setReloadTick((t) => t + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const params = new URLSearchParams({ limit: "50" });
    if (chip !== "all") params.set("filter", chip);
    else if (filter !== "ALL") params.set("status", filter);
    if (debouncedSearch.length >= 2) params.set("search", debouncedSearch);
    if (dateFrom) params.set("dateFrom", dateFrom);
    if (dateTo) params.set("dateTo", dateTo);

    Promise.all([
      apiFetch<{
        shipments: InboundShipment[] | LegacyInward[];
        isLegacy?: boolean;
        counts?: Partial<Record<QuickChip, number>>;
      }>(`/api/inbound?${params}`),
      apiFetch<Stats>("/api/inbound/stats"),
    ])
      .then(([list, statsData]) => {
        if (cancelled) return;
        setListError("");
        if (list.isLegacy) {
          setIsLegacy(true);
          setLegacyInwards((list.shipments as LegacyInward[]) || []);
          setShipments([]);
        } else {
          setIsLegacy(false);
          setShipments((list.shipments as InboundShipment[]) || []);
          setLegacyInwards([]);
          if (list.counts) setCounts(list.counts);
        }
        setStats(statsData);
      })
      .catch((e) => {
        if (cancelled) return;
        log.error("inward list load failed", { message: e instanceof Error ? e.message : String(e) });
        setListError(e instanceof Error ? e.message : "Could not load inward shipments");
        setShipments([]);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [chip, filter, debouncedSearch, dateFrom, dateTo, reloadTick]);

  async function handleRetryPush(e: React.MouseEvent, shipmentId: string) {
    e.preventDefault();
    e.stopPropagation();
    setRetryingId(shipmentId);
    const { data, error } = await apiTry<{ pushResult?: { ok: boolean; error?: string | null } }>(
      `/api/inbound/${shipmentId}/push-zoho`,
      { method: "POST", json: {} }
    );
    setRetryingId(null);
    if (error) {
      setListError(error);
    } else if (data?.pushResult && !data.pushResult.ok && data.pushResult.error) {
      setListError(data.pushResult.error);
    }
    fetchData();
  }

  // Single status tab row (the old stat strip + "This Week" chip duplicated these; dates live in Filter).
  const primaryChips: Array<{ key: QuickChip; label: string }> =
    canReceive && !canApproveInward && !canIntake
      ? [
          { key: "labels_ready", label: "To Put Away" },
          { key: "partial", label: "Receiving" },
          { key: "completed", label: "Done" },
        ]
      : [
          { key: "not_approved", label: "Needs Approval" },
          { key: "labels_ready", label: "To Put Away" },
          { key: "partial", label: "Receiving" },
        ];
  const secondaryChipLabel =
    chip === "completed" && (canApproveInward || canIntake)
      ? "Done"
      : chip === "returned"
        ? "Sent Back"
        : chip === "all"
          ? "All"
          : null;
  const zohoErrorCount = canIntake ? stats?.zohoPushErrorCount ?? 0 : 0;

  return (
    <div className="space-y-3 pb-28 sm:pb-10">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <h1 className="text-xl font-bold tracking-tight text-slate-900 text-balance">Inward</h1>
        {canIntake && (
          <div className="flex items-center gap-2">
            <InvoiceReviewModal
              mode="inward"
              vendors={vendors}
              onSuccess={(res) => {
                const id = res.shipmentId ?? res.inboundShipmentId;
                if (id) {
                  router.push(`/inbound/${id}`);
                } else {
                  fetchData();
                }
              }}
            />
            <ManualInwardModal
              vendors={vendors}
              onCreated={(shipmentId) => router.push(`/inbound/${shipmentId}`)}
            />
          </div>
        )}
      </div>

      {zohoErrorCount > 0 && (
        <div role="status" className="flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs font-semibold text-red-700">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          {zohoErrorCount} shipment{zohoErrorCount === 1 ? "" : "s"} failed to push to Zoho — open and retry.
        </div>
      )}

      {listError && (
        <ErrorBanner
          message={listError}
          onRetry={() => {
            setListError("");
            fetchData();
          }}
          onDismiss={() => setListError("")}
        />
      )}

      {/* 3 Primary Tabs + Single Search & FilterSheet */}
      <div className="space-y-2.5">
        <div
          role="tablist"
          aria-label="Inward queues"
          className="grid grid-cols-3 gap-1.5 rounded-xl border border-slate-200 bg-slate-100 p-1"
        >
          {primaryChips.map((c) => {
            const count = counts[c.key];
            const active = chip === c.key;
            return (
              <button
                key={c.key}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => selectChip(c.key)}
                className={`min-h-[40px] rounded-lg px-2 text-xs font-semibold transition-colors cursor-pointer ${
                  active
                    ? "bg-[#185ad8] text-white shadow-2xs"
                    : "text-slate-600 hover:text-slate-900"
                }`}
              >
                <span>{c.label}</span>
                {count !== undefined && (
                  <span className={`ml-1 text-[11px] tabular-nums ${active ? "text-blue-100" : "text-slate-400"}`}>
                    ({count})
                  </span>
                )}
              </button>
            );
          })}
        </div>

        <search aria-label="Search inward shipments" className="flex items-center gap-2">
          <div className="relative flex-1">
            <Search className="h-4 w-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" aria-hidden="true" />
            <Input
              id="inward-search"
              placeholder="Search vendor, invoice, box…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="pl-10 h-11 sm:h-9 bg-white text-sm sm:text-xs rounded-xl"
            />
          </div>
          <FilterSheet
            dateValue={dateFilter}
            onDateChange={(key, from, to) => {
              setDateFilter(key);
              setDateFrom(from);
              setDateTo(to);
            }}
            groups={[
              {
                label: "Queue",
                value: chip,
                defaultValue: defaultChip,
                options: [
                  { key: "labels_ready", label: "To Put Away" },
                  { key: "partial", label: "Receiving" },
                  { key: "not_approved", label: "Needs Approval" },
                  { key: "completed", label: "Done" },
                  ...(canReceive && !canApproveInward && !canIntake ? [] : [{ key: "returned", label: "Sent Back" }]),
                  { key: "all", label: "All Shipments" },
                ],
                onChange: (k) => selectChip(k as QuickChip),
              },
              {
                label: "Records",
                value: chip === "all" ? filter : "ALL",
                defaultValue: "ALL",
                options: STATUS_OPTIONS,
                onChange: (k) => selectStatus(k as StatusFilter),
              },
            ]}
          />
        </search>

        {secondaryChipLabel && (
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => selectChip(defaultChip)}
              className="inline-flex items-center gap-1 rounded-full bg-[#edf4ff] px-2.5 py-1 text-[11px] font-semibold text-[#185ad8]"
            >
              Viewing: {secondaryChipLabel} ×
            </button>
          </div>
        )}
      </div>

      {/* Results */}
      {loading ? (
        <SkeletonList count={4} type="card" />
      ) : isLegacy ? (
        <div className="space-y-2.5">
          <div className="bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 text-xs text-amber-800 font-medium">
            Pre-Merge Legacy Inwards ({legacyInwards.length}) — read-only historical entries
          </div>
          {legacyInwards.map((leg) => (
            <Card key={leg.id} className="rounded-xl border-slate-200 shadow-none">
              <CardContent className="p-3.5 space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-xs font-bold text-slate-900">{leg.referenceNo}</span>
                  <Badge variant="success" className="text-[10px]">Pre-Merge</Badge>
                </div>
                <p className="text-xs font-semibold text-slate-800">{leg.brandName}</p>
                <p className="text-[11px] text-slate-500">
                  {leg.totalQuantity} units · By {leg.createdBy} · {formatDate(leg.createdAt)}
                </p>
              </CardContent>
            </Card>
          ))}
        </div>
      ) : shipments.length === 0 ? (
        <Card className="rounded-xl border-slate-200 shadow-none">
          <CardContent className="py-12 px-4 text-center space-y-2">
            <Inbox className="h-8 w-8 text-slate-300 mx-auto" />
            <p className="text-sm font-semibold text-slate-700">No inward shipments match this filter</p>
            <p className="text-xs text-slate-500">
              {canIntake
                ? "Enter a vendor invoice or upload a bill PDF to pre-generate Zoho serial labels."
                : "New vendor invoices entered by the manager will appear here automatically."}
            </p>
          </CardContent>
        </Card>
      ) : (
        <>
          {/* MOBILE PWA STACKED TOUCH CARDS (<768px) */}
          <div className="space-y-3 md:hidden">
            {shipments.map((s) => {
              const stage = stageBadge(s);
              const push = zohoPushBadge(s);
              const units = s.inventoryUnits ?? [];
              const serialRange = summarizeSerialRange(units, s.lineItems);
              const itemMix = summarizeItemMix(s.lineItems);
              const vendorLabel = s.vendor?.name || s.brand.name;
              const hasLabels = units.length > 0;

              return (
                <Card key={s.id} className="rounded-xl border-slate-200 shadow-none bg-white">
                  <CardContent className="p-4 space-y-3">
                    <div className="flex items-start justify-between gap-2">
                      <Link href={inboundDetailHref(s.id)} className="min-w-0">
                        <span className="block font-mono text-[15px] font-bold text-slate-900 leading-tight">
                          {s.shipmentNo}
                        </span>
                        <span className="block font-mono text-xs text-slate-500 mt-0.5">
                          Bill: {s.billNo}
                        </span>
                      </Link>
                      <div className="flex items-center gap-1.5 shrink-0">
                        {push.isError && (
                          <span className={`inline-flex items-center h-7 rounded-full border px-2.5 text-xs font-semibold ${push.className}`}>
                            {push.label}
                          </span>
                        )}
                        <span className={`inline-flex items-center h-7 rounded-full border px-2.5 text-xs font-semibold ${stage.className}`}>
                          {stage.label}
                        </span>
                      </div>
                    </div>

                    <Link href={inboundDetailHref(s.id)} className="block space-y-1">
                      <p className="text-base font-semibold text-slate-900 leading-snug text-pretty">
                        {vendorLabel}
                        {s.vendor?.name && s.brand.name !== s.vendor.name ? ` · ${s.brand.name}` : ""}
                      </p>
                      <p className="text-xs text-slate-500">
                        {formatDate(s.billDate)} · By {s.createdBy.name}
                      </p>
                    </Link>

                    <div className="flex flex-wrap items-center justify-between gap-2 pt-2.5 border-t border-slate-100">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="inline-flex items-center h-7 px-2.5 rounded-full bg-slate-100 text-slate-800 text-xs font-semibold">
                          {itemMix}
                        </span>
                        {serialRange ? (
                          <span className="font-mono text-xs text-[#185ad8] font-medium">
                            {serialRange}
                          </span>
                        ) : null}
                      </div>
                      <span className="font-mono text-base font-bold text-slate-900">
                        {formatINR(s.totalAmount)}
                      </span>
                    </div>

                    {/* Permission-tailored 44px+ bottom actions */}
                    <div className="flex items-center gap-2 pt-1">
                      <Link
                        href={inboundDetailHref(s.id)}
                        className="flex-1 min-h-[44px] px-4 inline-flex items-center justify-center gap-1.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-sm font-semibold text-white active:scale-[0.98] transition-all"
                      >
                        <span>
                          {!s.approvedAt && canApproveInward
                            ? "Approve & Open"
                            : s.approvedAt && s.status !== "DELIVERED" && canReceive
                              ? "Open & Receive"
                              : "Open"}
                        </span>
                        <ArrowRight className="h-4 w-4" aria-hidden="true" />
                      </Link>

                      {push.isError && canIntake ? (
                        <button
                          type="button"
                          onClick={(e) => void handleRetryPush(e, s.id)}
                          disabled={retryingId === s.id}
                          className="min-h-[44px] px-3.5 inline-flex items-center justify-center gap-1.5 rounded-xl border border-red-200 bg-red-50 text-sm font-semibold text-red-700 hover:bg-red-100 active:scale-[0.98] transition-all"
                        >
                          {retryingId === s.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
                          Retry
                        </button>
                      ) : hasLabels && canPrintLabels ? (
                        <button
                          type="button"
                          onClick={() => {
                            setLabelShipmentId(s.id);
                            setLabelShipmentTitle(`${s.shipmentNo} · ${vendorLabel}`);
                          }}
                          aria-label={`Print labels for ${s.shipmentNo}`}
                          className="min-h-[44px] px-3.5 inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-300 bg-white text-sm font-semibold text-slate-800 hover:bg-slate-50 active:scale-[0.98] transition-all"
                        >
                          <Printer className="h-4 w-4 text-[#185ad8]" aria-hidden="true" />
                          <span>Labels</span>
                        </button>
                      ) : null}
                    </div>
                  </CardContent>
                </Card>
              );
            })}
          </div>

          {/* DESKTOP VIEWING WORKBENCH TABLE (>=768px) */}
          <div className="hidden md:block bg-white border border-slate-200 rounded-xl overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/80 text-[11px] font-bold uppercase tracking-[0.04em] text-slate-500">
                    <th className="py-3 px-4">Shipment / Bill</th>
                    <th className="py-3 px-3">Vendor &amp; Brand</th>
                    <th className="py-3 px-3">Items</th>
                    <th className="py-3 px-3">Zoho Serials Ready</th>
                    <th className="py-3 px-3">Zoho Push Status</th>
                    <th className="py-3 px-3">Stage</th>
                    <th className="py-3 px-4 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-xs">
                  {shipments.map((s) => {
                    const stage = stageBadge(s);
                    const push = zohoPushBadge(s);
                    const units = s.inventoryUnits ?? [];
                    const serialRange = summarizeSerialRange(units, s.lineItems);
                    const itemMix = summarizeItemMix(s.lineItems);
                    const hasLabels = units.length > 0;

                    return (
                      <tr key={s.id} className="hover:bg-slate-50/70 transition-colors">
                        <td className="py-3 px-4 align-top">
                          <Link href={`/inbound/${s.id}`} className="font-mono font-bold text-slate-900 hover:text-[#185ad8] block">
                            {s.shipmentNo}
                          </Link>
                          <span className="font-mono text-[11px] text-slate-500">
                            {s.billNo} · {formatDate(s.billDate)}
                          </span>
                        </td>
                        <td className="py-3 px-3 align-top">
                          <p className="font-semibold text-slate-900">{s.vendor?.name || s.brand.name}</p>
                          <p className="text-[11px] text-slate-500">{s.brand.name} · {formatINR(s.totalAmount)}</p>
                        </td>
                        <td className="py-3 px-3 align-top text-slate-700 font-medium">
                          {itemMix}
                        </td>
                        <td className="py-3 px-3 align-top">
                          {serialRange ? (
                            <span className="inline-block rounded-md border border-slate-200 bg-slate-50 px-2 py-1 font-mono text-[11px] font-semibold text-slate-800">
                              {serialRange}
                            </span>
                          ) : (
                            <span className="text-[11px] text-slate-400">Qty only (Spares)</span>
                          )}
                        </td>
                        <td className="py-3 px-3 align-top">
                          {push.isError && canIntake ? (
                            <button
                              type="button"
                              onClick={(e) => void handleRetryPush(e, s.id)}
                              disabled={retryingId === s.id}
                              title={s.zohoPushError || "Retry pushing to Zoho"}
                              className="inline-flex items-center gap-1 rounded-full border border-red-200 bg-red-50 px-2.5 py-1 text-[11px] font-semibold text-red-700 hover:bg-red-100"
                            >
                              {retryingId === s.id ? <Loader2 className="h-3 w-3 animate-spin" /> : <AlertTriangle className="h-3 w-3" />}
                              Failed · Retry
                            </button>
                          ) : (
                            <span
                              title={s.zohoPushError || s.zohoBillNumber || ""}
                              className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-semibold ${push.className}`}
                            >
                              {!push.isError && s.zohoPushStatus === "PUSHED" && <CheckCircle2 className="h-3 w-3" />}
                              {push.label}
                            </span>
                          )}
                        </td>
                        <td className="py-3 px-3 align-top">
                          <span className={`inline-flex items-center rounded-full border px-2.5 py-1 text-[11px] font-semibold ${stage.className}`}>
                            {stage.label}
                          </span>
                        </td>
                        <td className="py-3 px-4 align-top text-right">
                          <div className="inline-flex items-center justify-end gap-1.5">
                            {hasLabels && canPrintLabels && (
                              <button
                                type="button"
                                onClick={() => {
                                  setLabelShipmentId(s.id);
                                  setLabelShipmentTitle(`${s.shipmentNo} · ${s.vendor?.name || s.brand.name}`);
                                }}
                                title="Print or Download PDF Labels"
                                className="h-8 w-8 inline-flex items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-100"
                              >
                                <Printer className="h-3.5 w-3.5" />
                              </button>
                            )}
                            <Link
                              href={`/inbound/${s.id}`}
                              className="h-8 inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 text-[11px] font-semibold text-slate-800 hover:border-[#185ad8] hover:text-[#185ad8]"
                            >
                              Open →
                            </Link>
                          </div>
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

      {/* Pre-Arrival Label Sheet Modal (Print + Download PDF) */}
      {labelShipmentId && (
        <UnitLabelSheet
          inboundShipmentId={labelShipmentId}
          heading={labelShipmentTitle}
          onClose={() => setLabelShipmentId(null)}
        />
      )}
    </div>
  );
}

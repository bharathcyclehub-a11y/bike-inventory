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
  ShieldCheck,
  QrCode,
  RefreshCw,
  ArrowRight,
  Clock,
  Inbox,
} from "lucide-react";
import { Input } from "@/components/ui/input";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { WorkbenchHeader, KpiTile } from "@/components/ui/workbench";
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

const STATUS_OPTIONS: { key: StatusFilter; label: string }[] = [
  { key: "ALL", label: "All" },
  { key: "IN_TRANSIT", label: "Awaiting Arrival" },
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
  const rawChip = searchParams.get("filter");
  const chip: QuickChip = isInboundQuickFilter(rawChip) ? rawChip : "all";

  const { canCreate, canApprove, canEdit, canView } = usePermissions();
  const canIntake = canCreate("inbound");
  const canApproveInward = canApprove("inbound");
  const canReceive = canEdit("inbound");
  const canPrintLabels = canCreate("barcode") || canView("inbound");

  // Access-level UX profile (tailored per capability, never comparing role names)
  const accessRoleBanner = canIntake && canApproveInward
    ? "Admin / Ops Lead View — enter bills, verify Zoho push, approve shipments & oversee dock arrival."
    : canApproveInward
      ? "Approver View — review pending invoices & serial lots first, then approve before physical arrival."
      : canIntake
        ? "Manager Intake View — enter vendor invoices, pre-generate Cycle serials & verify Zoho Push status."
        : canReceive
          ? "Dock Receiver View — print/download {CAT}-{SKU}-{N} labels, take truck photo & scan cycles into bins."
          : "Read-Only View — inspect shipment status, Zoho serials & audit trail.";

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
  const [search, setSearch] = useState("");
  const debouncedSearch = useDebounce(search);
  const [dateFilter, setDateFilter] = useState<DateRangeKey>("all");
  const [dateFrom, setDateFrom] = useState<string | undefined>();
  const [dateTo, setDateTo] = useState<string | undefined>();
  const [listError, setListError] = useState("");
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [labelShipmentId, setLabelShipmentId] = useState<string | null>(null);
  const [labelShipmentTitle, setLabelShipmentTitle] = useState<string>("");

  const selectChip = (next: QuickChip) => {
    setFilter("ALL");
    router.replace(next === "all" ? "/inbound" : `/inbound?filter=${next}`, { scroll: false });
  };
  const selectStatus = (next: StatusFilter) => {
    setFilter(next);
    if (chip !== "all") router.replace("/inbound", { scroll: false });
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

  // Filter chip strip tailored slightly so Approvers & Dock Staff both find their primary queue cleanly
  const chips: Array<{ key: QuickChip; label: string }> = canReceive && !canApproveInward && !canIntake
    ? [
        { key: "all", label: "All" },
        { key: "labels_ready", label: "Labels Ready" },
        { key: "partial", label: "Partial Arrival" },
        { key: "not_approved", label: "Not Approved" },
        { key: "completed", label: "Completed" },
      ]
    : [
        { key: "all", label: "All" },
        { key: "not_approved", label: "Not Approved" },
        { key: "labels_ready", label: "Labels Ready" },
        { key: "partial", label: "Partial" },
        { key: "completed", label: "Completed" },
        { key: "returned", label: "Sent Back" },
        { key: "this_week", label: "This Week" },
      ];

  return (
    <div className="space-y-3 sm:space-y-3.5 pb-24 sm:pb-10">
      <WorkbenchHeader
        eyebrow="Operations · Stock Management"
        title="Inward"
        subtitle="Vendor invoice entry, Zoho serial push, pre-arrival barcode labels & dock scan putaway"
        actions={
          canIntake ? (
            <div className="grid grid-cols-2 sm:flex sm:items-center gap-2 w-full sm:w-auto">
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
          ) : undefined
        }
      />

      {/* Access-level contextual UX ribbon */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs text-slate-700">
        <div className="flex items-start sm:items-center gap-2 min-w-0">
          {canApproveInward && !canIntake ? (
            <ShieldCheck className="h-4 w-4 text-amber-600 shrink-0 mt-0.5 sm:mt-0" />
          ) : canReceive && !canIntake ? (
            <QrCode className="h-4 w-4 text-[#185ad8] shrink-0 mt-0.5 sm:mt-0" />
          ) : (
            <Clock className="h-4 w-4 text-[#185ad8] shrink-0 mt-0.5 sm:mt-0" />
          )}
          <span className="font-medium leading-snug">{accessRoleBanner}</span>
        </div>
        {canApproveInward && (counts.not_approved ?? stats?.notApprovedCount ?? 0) > 0 && chip !== "not_approved" && (
          <button
            type="button"
            onClick={() => selectChip("not_approved")}
            className="shrink-0 rounded-md bg-amber-50 border border-amber-200 px-2.5 py-1 text-[11px] font-semibold text-amber-900 hover:bg-amber-100"
          >
            Review {counts.not_approved ?? stats?.notApprovedCount} Pending Approval →
          </button>
        )}
      </div>

      {/* 2x2 Mobile / 4-Col Desktop KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5">
        <KpiTile
          label="Not Approved"
          value={counts.not_approved ?? stats?.notApprovedCount ?? 0}
          tone="warning"
          onClick={() => selectChip("not_approved")}
          active={chip === "not_approved"}
        />
        <KpiTile
          label="Labels Ready · Expected"
          value={`${counts.labels_ready ?? stats?.labelsReadyCount ?? 0}`}
          tone="info"
          onClick={() => selectChip("labels_ready")}
          active={chip === "labels_ready"}
        />
        {canIntake ? (
          <KpiTile
            label="Zoho Push Errors"
            value={stats?.zohoPushErrorCount ?? 0}
            tone={(stats?.zohoPushErrorCount ?? 0) > 0 ? "danger" : "success"}
          />
        ) : (
          <KpiTile
            label="Partial Arrival"
            value={counts.partial ?? stats?.partialCount ?? 0}
            tone="neutral"
            onClick={() => selectChip("partial")}
            active={chip === "partial"}
          />
        )}
        <KpiTile
          label="Done This Week"
          value={stats?.completedThisWeek ?? stats?.deliveredThisMonth ?? 0}
          tone="success"
          onClick={() => selectChip("completed")}
          active={chip === "completed"}
        />
      </div>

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

      {/* Single-Row Scrollable Quick Chips + Search Toolbar */}
      <div className="bg-white border border-slate-200 rounded-xl p-2.5 sm:p-3 space-y-2.5">
        <div
          role="tablist"
          aria-label="Filter inward shipments"
          className="flex flex-nowrap items-center gap-1.5 overflow-x-auto pb-0.5 scrollbar-hide"
        >
          {chips.map((c) => {
            const count = counts[c.key];
            const active = chip === c.key;
            return (
              <button
                key={c.key}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => selectChip(c.key)}
                className={`shrink-0 whitespace-nowrap inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer ${
                  active
                    ? "bg-[#185ad8] border-[#185ad8] text-white"
                    : "bg-slate-50 border-slate-200 text-slate-700 hover:bg-slate-100"
                }`}
              >
                <span>{c.label}</span>
                {count !== undefined && (
                  <span
                    className={`rounded-full px-1.5 py-0.5 text-[10px] font-bold tabular-nums ${
                      active ? "bg-white/20 text-white" : "bg-white text-slate-600 border border-slate-200"
                    }`}
                  >
                    {count}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        <search aria-label="Search inward shipments" className="flex items-center gap-2">
          <div className="relative flex-1">
            <Search className="h-4 w-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true" />
            <Input
              id="inward-search"
              placeholder="Search IB #, bill #, vendor, serial C20-…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="pl-9 min-h-[44px] sm:min-h-[38px] text-xs"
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
                label: "Shipment Mode",
                value: chip === "all" ? filter : "ALL",
                defaultValue: "ALL",
                options: STATUS_OPTIONS,
                onChange: (k) => selectStatus(k as StatusFilter),
              },
            ]}
          />
        </search>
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
          <div className="space-y-2.5 md:hidden">
            {shipments.map((s) => {
              const stage = stageBadge(s);
              const push = zohoPushBadge(s);
              const units = s.inventoryUnits ?? [];
              const serialRange = summarizeSerialRange(units, s.lineItems);
              const itemMix = summarizeItemMix(s.lineItems);
              const vendorLabel = s.vendor?.name || s.brand.name;
              const hasLabels = units.length > 0;

              return (
                <Card key={s.id} className="rounded-xl border-slate-200 shadow-none bg-white overflow-hidden">
                  <CardContent className="p-3.5 space-y-2.5">
                    <div className="flex items-center justify-between gap-1.5 flex-wrap">
                      <Link href={`/inbound/${s.id}`} className="font-mono text-xs font-bold text-slate-900 hover:text-[#185ad8]">
                        {s.shipmentNo} · <span className="text-slate-600">{s.billNo}</span>
                      </Link>
                      <div className="flex items-center gap-1.5">
                        <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-semibold ${push.className}`}>
                          {push.label}
                        </span>
                        <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-semibold ${stage.className}`}>
                          {stage.label}
                        </span>
                      </div>
                    </div>

                    <Link href={`/inbound/${s.id}`} className="block space-y-0.5">
                      <p className="text-sm font-bold text-slate-900">
                        {vendorLabel}
                        {s.vendor?.name && s.brand.name !== s.vendor.name ? ` — ${s.brand.name}` : ""}
                      </p>
                      <p className="text-xs text-slate-600">
                        {itemMix}
                        {serialRange ? (
                          <span className="ml-1 font-mono text-[11px] text-[#185ad8] font-medium">
                            ({serialRange})
                          </span>
                        ) : null}
                      </p>
                    </Link>

                    <div className="flex items-center justify-between text-[11px] text-slate-500 pt-0.5">
                      <span>Bill: {formatDate(s.billDate)} · By {s.createdBy.name}</span>
                      <span className="font-mono font-semibold text-slate-800">{formatINR(s.totalAmount)}</span>
                    </div>

                    {/* Permission-tailored bottom actions */}
                    <div className="grid grid-cols-2 gap-2 pt-1">
                      {push.isError && canIntake ? (
                        <button
                          type="button"
                          onClick={(e) => void handleRetryPush(e, s.id)}
                          disabled={retryingId === s.id}
                          className="min-h-[42px] inline-flex items-center justify-center gap-1.5 rounded-lg border border-red-200 bg-red-50 text-xs font-semibold text-red-700 hover:bg-red-100"
                        >
                          {retryingId === s.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
                          Retry Zoho Push
                        </button>
                      ) : hasLabels && canPrintLabels ? (
                        <button
                          type="button"
                          onClick={() => {
                            setLabelShipmentId(s.id);
                            setLabelShipmentTitle(`${s.shipmentNo} · ${vendorLabel}`);
                          }}
                          className="min-h-[42px] inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-300 bg-white text-xs font-semibold text-slate-800 hover:bg-slate-50"
                        >
                          <Printer className="h-3.5 w-3.5 text-[#185ad8]" />
                          Print / PDF Labels
                        </button>
                      ) : (
                        <Link
                          href={`/inbound/${s.id}`}
                          className="min-h-[42px] inline-flex items-center justify-center rounded-lg border border-slate-200 bg-slate-50 text-xs font-semibold text-slate-700"
                        >
                          Details
                        </Link>
                      )}

                      <Link
                        href={`/inbound/${s.id}`}
                        className="min-h-[42px] inline-flex items-center justify-center gap-1 rounded-lg bg-[#185ad8] hover:bg-[#1047b3] text-xs font-semibold text-white"
                      >
                        <span>
                          {!s.approvedAt && canApproveInward
                            ? "Approve & Open"
                            : s.approvedAt && s.status !== "DELIVERED" && canReceive
                              ? "Receive Scan"
                              : "Open"}
                        </span>
                        <ArrowRight className="h-3.5 w-3.5" />
                      </Link>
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

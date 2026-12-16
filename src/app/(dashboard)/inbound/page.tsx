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
  Package,
  Users,
  MapPin,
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
import { compareSerialCodes } from "@/lib/packing";
import { InvoiceReviewModal } from "../purchase-orders/new/_components/invoice-review-modal";
import type { VendorOption } from "../purchase-orders/new/_components/vendor-section";
import { ManualInwardModal } from "./_components/manual-inward-modal";

const log = createLogger("inward");

interface InboundUnitSummary {
  id: string;
  unitCode: string;
  status: string;
  unitCondition?: string;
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
  product?: {
    id: string;
    name: string;
    sku: string;
    imageUrls?: string[];
  } | null;
}

interface ReceivingSummary {
  expectedBicycles: number;
  receivedBicycles: number;
  damagedBicycles: number;
  pendingBicycles: number;
  expectedBoxes: number;
  receivedBoxes: number;
  pendingBoxes: number;
  progressPct: number;
  packingLabels: string[];
  activeReceivers: Array<{ name: string; count: number; lastAt: number }>;
  binsUsed: Array<{ code: string; count: number }>;
  openDiscrepancyCount: number;
  openShortageCount: number;
  openDamageCount: number;
}

interface ViewerAccessPayload {
  dashboardRole: "MANAGER" | "STAFF";
  isStaffReceiverOnly: boolean;
  canApprove: boolean;
  canIntake: boolean;
  canReceive: boolean;
  canPrintLabels: boolean;
  canSeeFinancials: boolean;
}

interface InboundShipment {
  id: string;
  shipmentNo: string;
  billNo: string;
  billDate: string;
  expectedDeliveryDate: string;
  status: string;
  totalAmount: number | null;
  totalItems: number;
  approvedAt: string | null;
  rejectedAt: string | null;
  deliveredAt: string | null;
  zohoBillId: string | null;
  zohoBillNumber: string | null;
  zohoPushStatus: string | null;
  zohoPushProvider: string | null;
  zohoPushError: string | null;
  financialsRedacted?: boolean;
  createdAt: string;
  brand: { name: string };
  vendor: { id: string; name: string } | null;
  warehouse?: { id: string; code: string; name: string } | null;
  category: { id: string; name: string } | null;
  createdBy: { name: string };
  approvedBy?: { name: string } | null;
  deliveredBy?: { name: string } | null;
  lineItems: InboundLineSummary[];
  inventoryUnits?: InboundUnitSummary[];
  receivingSummary?: ReceivingSummary;
  _count: { lineItems: number; preBookings: number; inventoryUnits?: number };
}

interface Stats {
  inTransit: { shipments: number; items: number };
  arrivingThisWeek: { shipments: number; items: number };
  preBookingsWaiting: number;
  deliveredThisMonth: number;
  notApprovedCount?: number;
  labelsReadyCount?: number;
  awaitingArrivalCount?: number;
  activeReceivingCount?: number;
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
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 0,
  }).format(n);
}

function formatDate(d: string) {
  return new Date(d).toLocaleDateString("en-IN", { day: "numeric", month: "short" });
}

function formatDateTimeShort(d: string) {
  return new Date(d).toLocaleString("en-IN", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  });
}

function summarizeSerialRange(
  units: InboundUnitSummary[] | undefined,
  lines: InboundLineSummary[]
): string | null {
  const rawCodes =
    units && units.length > 0
      ? units.map((u) => u.unitCode)
      : lines.flatMap((l) => l.serialNumbers || []);
  if (rawCodes.length === 0) return null;
  const codes = [...rawCodes].sort(compareSerialCodes);
  if (codes.length === 1) return codes[0];
  return `${codes[0]} .. ${codes[codes.length - 1]}`;
}

function summarizePrimaryProducts(lines: InboundLineSummary[]): string {
  if (lines.length === 0) return "No items";
  const first = lines[0].product?.name || lines[0].productName;
  if (lines.length === 1) return first;
  return `${first} +${lines.length - 1} more`;
}

function stageBadge(s: InboundShipment): { label: string; className: string } {
  const rec = s.receivingSummary;
  const expected = rec?.expectedBicycles ?? (s.inventoryUnits?.length || s.totalItems);
  const received =
    rec?.receivedBicycles ??
    (s.inventoryUnits?.filter((u) => u.status !== "EXPECTED").length || 0);

  if (s.status === "DELIVERED") {
    return {
      label: "Completed",
      className: "bg-emerald-50 text-emerald-700 border-emerald-200",
    };
  }
  if (!s.approvedAt && s.rejectedAt) {
    return { label: "Sent Back", className: "bg-red-50 text-red-700 border-red-200" };
  }
  if (!s.approvedAt) {
    return {
      label: "Needs Approval",
      className: "bg-amber-50 text-amber-800 border-amber-200",
    };
  }
  if (rec && rec.openShortageCount > 0) {
    return {
      label: `Shortage · ${received}/${expected}`,
      className: "bg-amber-50 text-amber-900 border-amber-300",
    };
  }
  if (s.status === "PARTIALLY_DELIVERED" || (expected > 0 && received > 0 && received < expected)) {
    return {
      label: expected > 0 ? `Receiving · ${received}/${expected}` : "Receiving",
      className: "bg-blue-50 text-[#185ad8] border-blue-200",
    };
  }
  return {
    label: "Awaiting Arrival",
    className: "bg-sky-50 text-sky-800 border-sky-200",
  };
}

function zohoPushBadge(s: InboundShipment): { label: string; className: string; isError: boolean } {
  if (s.zohoPushStatus === "PUSHED" || s.zohoBillId) {
    return {
      label: "Zoho Pushed ✓",
      className: "bg-emerald-50 text-emerald-700 border-emerald-200",
      isError: false,
    };
  }
  if (s.zohoPushStatus === "FAILED" || s.zohoPushStatus === "NOT_CONNECTED") {
    return {
      label: "Zoho Push Failed !",
      className: "bg-red-50 text-red-700 border-red-200",
      isError: true,
    };
  }
  if (s.zohoPushStatus === "PENDING") {
    return {
      label: "Push Pending",
      className: "bg-amber-50 text-amber-700 border-amber-200",
      isError: false,
    };
  }
  return {
    label: "Local Only",
    className: "bg-slate-100 text-slate-600 border-slate-200",
    isError: false,
  };
}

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
  const canIntakePerm = canCreate("inbound");
  const canApprovePerm = canApprove("inbound");
  const canReceivePerm = canEdit("inbound");
  const canPrintPerm = canCreate("barcode") || canView("inbound");
  const canAccountsPerm = canView("accounts") || canView("purchase_orders");

  const [serverAccess, setServerAccess] = useState<ViewerAccessPayload | null>(null);

  const isStaffMode = serverAccess
    ? serverAccess.dashboardRole === "STAFF"
    : !canApprovePerm && !canIntakePerm && !canAccountsPerm;

  const canSeeFinancials = serverAccess
    ? serverAccess.canSeeFinancials
    : canApprovePerm || canIntakePerm || canAccountsPerm;
  const canIntake = serverAccess ? serverAccess.canIntake : canIntakePerm;
  const canApproveInward = serverAccess ? serverAccess.canApprove : canApprovePerm;
  const canReceive = serverAccess ? serverAccess.canReceive : canReceivePerm;
  const canPrintLabels = serverAccess ? serverAccess.canPrintLabels : canPrintPerm;

  const defaultChip: QuickChip = isStaffMode ? "awaiting_arrival" : "not_approved";
  const rawChip = searchParams.get("filter");
  const resolvedRawChip: QuickChip =
    rawChip === "all" && !isStaffMode
      ? "all"
      : isInboundQuickFilter(rawChip)
        ? rawChip
        : defaultChip;

  // Warehouse Staff can ONLY view their 3 operational queues
  const chip: QuickChip =
    isStaffMode &&
    resolvedRawChip !== "awaiting_arrival" &&
    resolvedRawChip !== "receiving" &&
    resolvedRawChip !== "completed"
      ? "awaiting_arrival"
      : resolvedRawChip;

  const [vendors, setVendors] = useState<VendorOption[]>([]);
  useEffect(() => {
    if (!canIntake || isStaffMode) return;
    let cancelled = false;
    apiTry<VendorOption[]>("/api/vendors?limit=500").then(({ data }) => {
      if (!cancelled && data) setVendors(data);
    });
    return () => {
      cancelled = true;
    };
  }, [canIntake, isStaffMode]);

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
    return back === "/inbound"
      ? `/inbound/${shipmentId}`
      : `/inbound/${shipmentId}?returnTo=${encodeURIComponent(back)}`;
  };

  const [dateFilter, setDateFilter] = useState<DateRangeKey>("all");
  const [dateFrom, setDateFrom] = useState<string | undefined>();
  const [dateTo, setDateTo] = useState<string | undefined>();
  const [listError, setListError] = useState("");
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [labelShipmentId, setLabelShipmentId] = useState<string | null>(null);
  const [labelShipmentTitle, setLabelShipmentTitle] = useState<string>("");
  const [reloadTick, setReloadTick] = useState(0);

  const selectChip = (next: QuickChip) => {
    setFilter("ALL");
    router.replace(next === defaultChip ? "/inbound" : `/inbound?filter=${next}`, {
      scroll: false,
    });
  };
  const selectStatus = (next: StatusFilter) => {
    if (isStaffMode) return;
    setFilter(next);
    if (chip !== "all") router.replace("/inbound?filter=all", { scroll: false });
  };

  const fetchData = useCallback((silent = false) => {
    if (!silent) {
      setLoading(true);
      setListError("");
    }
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
        viewerAccess?: ViewerAccessPayload;
      }>(`/api/inbound?${params}`),
      apiFetch<Stats>("/api/inbound/stats"),
    ])
      .then(([list, statsData]) => {
        if (cancelled) return;
        setListError("");
        if (list.viewerAccess) setServerAccess(list.viewerAccess);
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
        log.error("inward list load failed", {
          message: e instanceof Error ? e.message : String(e),
        });
        setListError(e instanceof Error ? e.message : "Could not load inward shipments");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [chip, filter, debouncedSearch, dateFrom, dateTo, reloadTick]);

  // Live background sync so newly approved shipments and multi-staff scan counts update automatically
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        fetchData(true);
      }
    }, 5000);
    return () => window.clearInterval(timer);
  }, [fetchData]);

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

  // Role-specific 3 Primary Queues (Section 2)
  const primaryChips: Array<{ key: QuickChip; label: string }> = isStaffMode
    ? [
        { key: "awaiting_arrival", label: "Awaiting Arrival" },
        { key: "receiving", label: "Receiving" },
        { key: "completed", label: "Completed" },
      ]
    : [
        { key: "not_approved", label: "Needs Approval" },
        { key: "physical_receiving", label: "Physical Receiving" },
        { key: "completed", label: "Completed" },
      ];

  const isViewingManagerSubFilter =
    !isStaffMode &&
    (chip === "awaiting_arrival" ||
      chip === "receiving" ||
      chip === "returned" ||
      chip === "all");

  const secondaryChipLabel = !isStaffMode
    ? chip === "awaiting_arrival"
      ? "Physical Receiving · Awaiting Arrival"
      : chip === "receiving"
        ? "Physical Receiving · In Progress"
        : chip === "returned"
          ? "Sent Back"
          : chip === "all"
            ? "All Shipments"
            : null
    : null;

  const zohoErrorCount = canSeeFinancials && canIntake ? stats?.zohoPushErrorCount ?? 0 : 0;

  return (
    <div className="space-y-3 pb-28 sm:pb-10">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2">
          <h1 className="text-xl font-bold tracking-tight text-slate-900 text-balance">
            {isStaffMode ? "Inward Receiving" : "Inward"}
          </h1>
          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 border border-emerald-200 px-2 py-0.5 text-[10px] font-bold text-emerald-800">
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" aria-hidden="true" />
            Live
          </span>
        </div>

        {canIntake && !isStaffMode && (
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
        <div
          role="status"
          className="flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs font-semibold text-red-700"
        >
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          {zohoErrorCount} shipment{zohoErrorCount === 1 ? "" : "s"} failed to push to Zoho — open
          and retry.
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

      {/* 3 Primary Queues + Search & Filter */}
      <div className="space-y-2.5">
        <div
          role="tablist"
          aria-label="Inward queues"
          className="grid grid-cols-3 gap-1.5 rounded-xl border border-slate-200 bg-slate-100 p-1"
        >
          {primaryChips.map((c) => {
            const count = counts[c.key];
            const active =
              chip === c.key ||
              (!isStaffMode &&
                c.key === "physical_receiving" &&
                (chip === "awaiting_arrival" || chip === "receiving"));
            return (
              <button
                key={c.key}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => selectChip(c.key)}
                className={`min-h-[42px] rounded-lg px-2 text-xs font-semibold transition-colors cursor-pointer ${
                  active
                    ? "bg-[#185ad8] text-white shadow-2xs"
                    : "text-slate-600 hover:text-slate-900"
                }`}
              >
                <span>{c.label}</span>
                {count !== undefined && (
                  <span
                    className={`ml-1 text-[11px] tabular-nums ${
                      active ? "text-blue-100" : "text-slate-400"
                    }`}
                  >
                    ({count})
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {/* Warehouse Manager Live Monitoring Breakdown Strip inside Physical Receiving */}
        {!isStaffMode &&
          (chip === "physical_receiving" ||
            chip === "awaiting_arrival" ||
            chip === "receiving") && (
            <div className="grid grid-cols-3 gap-2">
              <button
                type="button"
                onClick={() => selectChip("physical_receiving")}
                className={`rounded-xl border px-3 py-2 text-left transition-colors cursor-pointer ${
                  chip === "physical_receiving"
                    ? "border-[#185ad8] bg-blue-50/70"
                    : "border-slate-200 bg-white hover:bg-slate-50"
                }`}
              >
                <span className="block text-[10px] font-bold uppercase tracking-wider text-slate-500">
                  All Approved Open
                </span>
                <span className="text-base font-extrabold text-slate-900 tabular-nums">
                  {counts.physical_receiving ?? 0}
                </span>
              </button>
              <button
                type="button"
                onClick={() => selectChip("awaiting_arrival")}
                className={`rounded-xl border px-3 py-2 text-left transition-colors cursor-pointer ${
                  chip === "awaiting_arrival"
                    ? "border-sky-600 bg-sky-50/70"
                    : "border-slate-200 bg-white hover:bg-slate-50"
                }`}
              >
                <span className="block text-[10px] font-bold uppercase tracking-wider text-sky-700">
                  Awaiting Arrival
                </span>
                <span className="text-base font-extrabold text-slate-900 tabular-nums">
                  {counts.awaiting_arrival ?? 0}
                </span>
              </button>
              <button
                type="button"
                onClick={() => selectChip("receiving")}
                className={`rounded-xl border px-3 py-2 text-left transition-colors cursor-pointer ${
                  chip === "receiving"
                    ? "border-emerald-600 bg-emerald-50/70"
                    : "border-slate-200 bg-white hover:bg-slate-50"
                }`}
              >
                <span className="block text-[10px] font-bold uppercase tracking-wider text-emerald-700">
                  Receiving Live
                </span>
                <span className="text-base font-extrabold text-slate-900 tabular-nums">
                  {counts.receiving ?? 0}
                </span>
              </button>
            </div>
          )}

        <search aria-label="Search inward shipments" className="flex items-center gap-2">
          <div className="relative flex-1">
            <Search
              className="h-4 w-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2"
              aria-hidden="true"
            />
            <Input
              id="inward-search"
              placeholder={
                isStaffMode
                  ? "Search shipment, brand, model, or serial…"
                  : "Search vendor, invoice, shipment, serial…"
              }
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="pl-10 h-11 sm:h-9 bg-white text-sm sm:text-xs rounded-xl"
            />
          </div>
          {!isStaffMode && (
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
                    { key: "not_approved", label: "Needs Approval" },
                    { key: "physical_receiving", label: "Physical Receiving (All)" },
                    { key: "awaiting_arrival", label: "Awaiting Arrival" },
                    { key: "receiving", label: "Receiving In Progress" },
                    { key: "completed", label: "Completed" },
                    { key: "returned", label: "Sent Back" },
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
          )}
        </search>

        {isViewingManagerSubFilter && secondaryChipLabel && (
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() =>
                selectChip(
                  chip === "awaiting_arrival" || chip === "receiving"
                    ? "physical_receiving"
                    : defaultChip
                )
              }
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
      ) : isLegacy && !isStaffMode ? (
        <div className="space-y-2.5">
          <div className="bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 text-xs text-amber-800 font-medium">
            Pre-Merge Legacy Inwards ({legacyInwards.length}) — read-only historical entries
          </div>
          {legacyInwards.map((leg) => (
            <Card key={leg.id} className="rounded-xl border-slate-200 shadow-none">
              <CardContent className="p-3.5 space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-xs font-bold text-slate-900">
                    {leg.referenceNo}
                  </span>
                  <Badge variant="success" className="text-[10px]">
                    Pre-Merge
                  </Badge>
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
            <p className="text-sm font-semibold text-slate-700">
              {isStaffMode
                ? chip === "awaiting_arrival"
                  ? "No approved shipments awaiting arrival right now"
                  : chip === "receiving"
                    ? "No shipments currently being scanned"
                    : "No completed shipments yet"
                : "No inward shipments match this filter"}
            </p>
            <p className="text-xs text-slate-500">
              {isStaffMode
                ? "As soon as the Warehouse Manager approves an inward shipment for your warehouse, it appears here automatically."
                : canIntake
                  ? "Enter a vendor invoice or upload a bill PDF to pre-generate Zoho serial labels."
                  : "Shipments assigned to your warehouse will appear here."}
            </p>
          </CardContent>
        </Card>
      ) : (
        <>
          {/* MOBILE STACKED OPERATIONAL CARDS (<768px) */}
          <div className="space-y-3 md:hidden">
            {shipments.map((s) => {
              const stage = stageBadge(s);
              const push = zohoPushBadge(s);
              const units = s.inventoryUnits ?? [];
              const rec = s.receivingSummary;
              const expectedBikes = rec?.expectedBicycles ?? (units.length || s.totalItems);
              const receivedBikes =
                rec?.receivedBicycles ?? units.filter((u) => u.status !== "EXPECTED").length;
              const pendingBikes = Math.max(0, expectedBikes - receivedBikes);
              const expectedBoxes = rec?.expectedBoxes ?? expectedBikes;
              const progressPct = rec?.progressPct ?? 0;
              const serialRange = summarizeSerialRange(units, s.lineItems);
              const productSummary = summarizePrimaryProducts(s.lineItems);
              const vendorLabel = s.vendor?.name || s.brand.name;
              const hasLabels = units.length > 0;

              const ctaLabel =
                !s.approvedAt && canApproveInward
                  ? "Review & Approve"
                  : s.approvedAt && s.status !== "DELIVERED" && canReceive
                    ? receivedBikes > 0
                      ? `Continue Receiving (${receivedBikes}/${expectedBikes})`
                      : "Start Receiving"
                    : "Open";

              return (
                <Card key={s.id} className="rounded-2xl border-slate-200 shadow-none bg-white">
                  <CardContent className="p-4 space-y-3">
                    <div className="flex items-start justify-between gap-2">
                      <Link href={inboundDetailHref(s.id)} className="min-w-0">
                        <span className="block text-xs font-bold uppercase tracking-wide text-slate-500 truncate">
                          {vendorLabel}
                        </span>
                        <span className="block font-mono text-base font-bold text-slate-900 leading-tight mt-0.5">
                          {s.shipmentNo}
                        </span>
                        {canSeeFinancials && !s.financialsRedacted && (
                          <span className="block font-mono text-[11px] text-slate-500 mt-0.5">
                            Bill: {s.billNo}
                          </span>
                        )}
                      </Link>
                      <div className="flex flex-col items-end gap-1 shrink-0">
                        <span
                          className={`inline-flex items-center h-6 rounded-full border px-2.5 text-[11px] font-semibold ${stage.className}`}
                        >
                          {stage.label}
                        </span>
                        {s.warehouse && (
                          <span className="text-[10px] font-semibold text-slate-500">
                            {s.warehouse.name}
                          </span>
                        )}
                      </div>
                    </div>

                    <Link href={inboundDetailHref(s.id)} className="block space-y-2">
                      <div className="flex items-center gap-2">
                        <Package className="h-4 w-4 text-[#185ad8] shrink-0" aria-hidden="true" />
                        <p className="text-sm font-bold text-slate-900 leading-snug truncate">
                          {productSummary}
                        </p>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5 text-xs">
                        <span className="inline-flex items-center rounded-md bg-slate-100 px-2 py-0.5 font-semibold text-slate-800 tabular-nums">
                          {expectedBoxes} Box{expectedBoxes === 1 ? "" : "es"} · {expectedBikes}{" "}
                          Bicycle{expectedBikes === 1 ? "" : "s"}
                        </span>
                        {rec && rec.packingLabels.length > 0 && (
                          <span className="inline-flex items-center rounded-md bg-blue-50 border border-blue-200 px-2 py-0.5 text-[11px] font-bold text-[#185ad8]">
                            {rec.packingLabels.join(" + ")}
                          </span>
                        )}
                      </div>

                      {s.approvedAt && expectedBikes > 0 && (
                        <div className="rounded-xl bg-slate-50 border border-slate-200/80 p-2.5 space-y-1.5">
                          <div className="flex items-center justify-between text-xs tabular-nums">
                            <span className="font-semibold text-emerald-800">
                              Received: {receivedBikes}/{expectedBikes}
                            </span>
                            <span className="font-semibold text-slate-600">
                              Pending: {pendingBikes}
                            </span>
                          </div>
                          <div className="h-2 w-full rounded-full bg-slate-200 overflow-hidden">
                            <div
                              className="h-full rounded-full bg-emerald-500 transition-all duration-300"
                              style={{ width: `${progressPct}%` }}
                            />
                          </div>
                        </div>
                      )}
                    </Link>

                    {/* Live Multi-User & Discrepancy Badges */}
                    {rec &&
                      (rec.activeReceivers.length > 0 ||
                        rec.binsUsed.length > 0 ||
                        rec.openDiscrepancyCount > 0) && (
                        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                          {rec.activeReceivers.slice(0, 3).map((r) => (
                            <span
                              key={r.name}
                              className="inline-flex items-center gap-1 rounded-full bg-slate-100 px-2 py-0.5 font-medium text-slate-700"
                            >
                              <Users className="h-3 w-3 text-slate-500" aria-hidden="true" />
                              {r.name} ({r.count})
                            </span>
                          ))}
                          {rec.binsUsed.slice(0, 2).map((b) => (
                            <span
                              key={b.code}
                              className="inline-flex items-center gap-1 rounded-full bg-emerald-50 border border-emerald-200 px-2 py-0.5 font-mono font-semibold text-emerald-800"
                            >
                              <MapPin className="h-3 w-3" aria-hidden="true" />
                              {b.code}
                            </span>
                          ))}
                          {rec.openDiscrepancyCount > 0 && (
                            <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 border border-amber-300 px-2 py-0.5 font-semibold text-amber-900">
                              <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                              {rec.openDiscrepancyCount} Discrepanc
                              {rec.openDiscrepancyCount === 1 ? "y" : "ies"}
                            </span>
                          )}
                        </div>
                      )}

                    {canSeeFinancials && !s.financialsRedacted && s.totalAmount !== null && (
                      <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-100 text-xs">
                        {serialRange ? (
                          <span className="font-mono text-[11px] text-[#185ad8] font-medium truncate">
                            {serialRange}
                          </span>
                        ) : (
                          <span className="text-slate-400">{formatDate(s.billDate)}</span>
                        )}
                        <span className="font-mono text-sm font-bold text-slate-900 shrink-0">
                          {formatINR(s.totalAmount)}
                        </span>
                      </div>
                    )}

                    {/* 44px+ Primary Touch Actions */}
                    <div className="flex items-center gap-2 pt-1">
                      <Link
                        href={inboundDetailHref(s.id)}
                        className={`flex-1 min-h-[44px] px-4 inline-flex items-center justify-center gap-1.5 rounded-xl text-sm font-semibold text-white active:scale-[0.98] transition-all ${
                          s.approvedAt && s.status !== "DELIVERED" && canReceive
                            ? "bg-[#185ad8] hover:bg-[#134ab4]"
                            : "bg-slate-900 hover:bg-slate-800"
                        }`}
                      >
                        <span>{ctaLabel}</span>
                        <ArrowRight className="h-4 w-4" aria-hidden="true" />
                      </Link>

                      {canSeeFinancials && push.isError && canIntake ? (
                        <button
                          type="button"
                          onClick={(e) => void handleRetryPush(e, s.id)}
                          disabled={retryingId === s.id}
                          className="min-h-[44px] px-3.5 inline-flex items-center justify-center gap-1.5 rounded-xl border border-red-200 bg-red-50 text-sm font-semibold text-red-700 hover:bg-red-100"
                        >
                          {retryingId === s.id ? (
                            <Loader2 className="h-4 w-4 animate-spin" />
                          ) : (
                            <RefreshCw className="h-4 w-4" />
                          )}
                          Retry
                        </button>
                      ) : hasLabels && canPrintLabels && s.approvedAt ? (
                        <button
                          type="button"
                          onClick={() => {
                            setLabelShipmentId(s.id);
                            setLabelShipmentTitle(`${s.shipmentNo} · ${vendorLabel}`);
                          }}
                          aria-label={`Print labels for ${s.shipmentNo}`}
                          className="min-h-[44px] px-3.5 inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-300 bg-white text-sm font-semibold text-slate-800 hover:bg-slate-50"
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

          {/* DESKTOP WORKBENCH TABLE (>=768px) */}
          <div className="hidden md:block bg-white border border-slate-200 rounded-xl overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/80 text-[11px] font-bold uppercase tracking-[0.04em] text-slate-500">
                    <th className="py-3 px-4">Shipment</th>
                    <th className="py-3 px-3">Supplier &amp; Product</th>
                    <th className="py-3 px-3">Cartons &amp; Bicycles</th>
                    <th className="py-3 px-3">Receiving Progress</th>
                    {canSeeFinancials && <th className="py-3 px-3">Zoho Status</th>}
                    <th className="py-3 px-3">Stage</th>
                    <th className="py-3 px-4 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-xs">
                  {shipments.map((s) => {
                    const stage = stageBadge(s);
                    const push = zohoPushBadge(s);
                    const units = s.inventoryUnits ?? [];
                    const rec = s.receivingSummary;
                    const expectedBikes = rec?.expectedBicycles ?? (units.length || s.totalItems);
                    const receivedBikes =
                      rec?.receivedBicycles ??
                      units.filter((u) => u.status !== "EXPECTED").length;
                    const pendingBikes = Math.max(0, expectedBikes - receivedBikes);
                    const expectedBoxes = rec?.expectedBoxes ?? expectedBikes;
                    const serialRange = summarizeSerialRange(units, s.lineItems);
                    const productSummary = summarizePrimaryProducts(s.lineItems);
                    const hasLabels = units.length > 0;

                    return (
                      <tr key={s.id} className="hover:bg-slate-50/70 transition-colors">
                        <td className="py-3 px-4 align-top">
                          <Link
                            href={inboundDetailHref(s.id)}
                            className="font-mono font-bold text-slate-900 hover:text-[#185ad8] block"
                          >
                            {s.shipmentNo}
                          </Link>
                          {canSeeFinancials && !s.financialsRedacted ? (
                            <span className="font-mono text-[11px] text-slate-500 block">
                              {s.billNo} · {formatDate(s.billDate)}
                            </span>
                          ) : (
                            <span className="text-[11px] text-slate-500 block">
                              {s.warehouse?.name || "Assigned Warehouse"}
                            </span>
                          )}
                          {s.status === "DELIVERED" && s.deliveredAt && (
                            <span className="text-[10px] text-emerald-700 font-medium block mt-0.5">
                              Done {formatDateTimeShort(s.deliveredAt)}
                            </span>
                          )}
                        </td>
                        <td className="py-3 px-3 align-top">
                          <p className="font-semibold text-slate-900">
                            {s.vendor?.name || s.brand.name}
                          </p>
                          <p className="text-[11px] text-slate-600">{productSummary}</p>
                          {canSeeFinancials && !s.financialsRedacted && s.totalAmount !== null && (
                            <p className="text-[11px] font-mono font-semibold text-slate-500 mt-0.5">
                              {formatINR(s.totalAmount)}
                            </p>
                          )}
                        </td>
                        <td className="py-3 px-3 align-top">
                          <p className="font-semibold text-slate-800 tabular-nums">
                            {expectedBoxes} Box{expectedBoxes === 1 ? "" : "es"} · {expectedBikes}{" "}
                            Bicycle{expectedBikes === 1 ? "" : "s"}
                          </p>
                          {serialRange && (
                            <span className="inline-block mt-1 rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-slate-700">
                              {serialRange}
                            </span>
                          )}
                        </td>
                        <td className="py-3 px-3 align-top min-w-[175px]">
                          {s.approvedAt ? (
                            <div className="space-y-1">
                              <div className="flex items-center justify-between text-[11px] font-semibold tabular-nums">
                                <span className="text-emerald-800">
                                  {receivedBikes}/{expectedBikes} received
                                </span>
                                <span className="text-slate-500">{pendingBikes} pending</span>
                              </div>
                              <div className="h-1.5 w-full rounded-full bg-slate-100 overflow-hidden">
                                <div
                                  className="h-full rounded-full bg-emerald-500"
                                  style={{ width: `${rec?.progressPct ?? 0}%` }}
                                />
                              </div>
                              {rec && rec.activeReceivers.length > 0 && (
                                <p className="text-[10px] text-slate-500 truncate">
                                  {rec.activeReceivers
                                    .map((r) => `${r.name} (${r.count})`)
                                    .join(" · ")}
                                  {rec.binsUsed.length > 0
                                    ? ` · Bin ${rec.binsUsed.map((b) => b.code).join(", ")}`
                                    : ""}
                                </p>
                              )}
                              {rec && rec.openDiscrepancyCount > 0 && (
                                <p className="text-[10px] font-bold text-amber-800">
                                  ⚠ {rec.openDiscrepancyCount} open discrepanc
                                  {rec.openDiscrepancyCount === 1 ? "y" : "ies"}
                                </p>
                              )}
                            </div>
                          ) : (
                            <span className="text-[11px] text-slate-400">
                              Waiting for approval
                            </span>
                          )}
                        </td>
                        {canSeeFinancials && (
                          <td className="py-3 px-3 align-top">
                            {push.isError && canIntake ? (
                              <button
                                type="button"
                                onClick={(e) => void handleRetryPush(e, s.id)}
                                disabled={retryingId === s.id}
                                title={s.zohoPushError || "Retry pushing to Zoho"}
                                className="inline-flex items-center gap-1 rounded-full border border-red-200 bg-red-50 px-2.5 py-1 text-[11px] font-semibold text-red-700 hover:bg-red-100"
                              >
                                {retryingId === s.id ? (
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                ) : (
                                  <AlertTriangle className="h-3 w-3" />
                                )}
                                Failed · Retry
                              </button>
                            ) : (
                              <span
                                title={s.zohoPushError || s.zohoBillNumber || ""}
                                className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-semibold ${push.className}`}
                              >
                                {!push.isError && s.zohoPushStatus === "PUSHED" && (
                                  <CheckCircle2 className="h-3 w-3" />
                                )}
                                {push.label}
                              </span>
                            )}
                          </td>
                        )}
                        <td className="py-3 px-3 align-top">
                          <span
                            className={`inline-flex items-center rounded-full border px-2.5 py-1 text-[11px] font-semibold ${stage.className}`}
                          >
                            {stage.label}
                          </span>
                        </td>
                        <td className="py-3 px-4 align-top text-right">
                          <div className="inline-flex items-center justify-end gap-1.5">
                            {hasLabels && canPrintLabels && (s.approvedAt || !isStaffMode) && (
                              <button
                                type="button"
                                onClick={() => {
                                  setLabelShipmentId(s.id);
                                  setLabelShipmentTitle(
                                    `${s.shipmentNo} · ${s.vendor?.name || s.brand.name}`
                                  );
                                }}
                                title="Print Stickers"
                                className="h-8 w-8 inline-flex items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-100 cursor-pointer"
                              >
                                <Printer className="h-3.5 w-3.5" />
                              </button>
                            )}
                            <Link
                              href={inboundDetailHref(s.id)}
                              className={`h-8 inline-flex items-center gap-1 rounded-lg px-3 text-[11px] font-semibold ${
                                s.approvedAt && s.status !== "DELIVERED" && canReceive
                                  ? "bg-[#185ad8] text-white hover:bg-[#134ab4]"
                                  : "border border-slate-200 bg-white text-slate-800 hover:border-[#185ad8] hover:text-[#185ad8]"
                              }`}
                            >
                              {!s.approvedAt && canApproveInward
                                ? "Approve →"
                                : s.approvedAt && s.status !== "DELIVERED" && canReceive
                                  ? receivedBikes > 0
                                    ? "Receive →"
                                    : "Start Receiving →"
                                  : "Open →"}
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

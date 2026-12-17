"use client";

import { Suspense, useState, useEffect, useCallback } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  FileText,
  Search,
  Cloud,
  Loader2,
  ChevronLeft,
  ChevronRight,
  Zap,
} from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { WorkbenchHeader } from "@/components/ui/workbench";
import { ExportButtons } from "@/components/export-buttons";
import { DesktopTable } from "@/components/desktop-table";
import { ErrorBanner } from "@/components/ui/error-banner";
import { ReconciliationPendingBanner } from "@/components/accounts/reconciliation-pending-banner";
import { exportToExcel, exportToPDF, type ExportColumn } from "@/lib/export";
import { useDebounce } from "@/hooks/use-debounce";
import { type DateRangeKey } from "@/components/date-filter";
import { FilterSheet } from "@/components/filter-sheet";
import { usePermissions } from "@/lib/use-permissions";
import { SkeletonList } from "@/components/ui/skeleton";
import { createLogger } from "@/lib/logger";
import { apiFetch, apiTry } from "@/lib/api-client";
import type { DuplicateOpeningFlag } from "@/lib/accounts/payables-engine";

const log = createLogger("bills");

const BILL_COLUMNS: ExportColumn[] = [
  { header: "Bill No", key: "billNo" },
  { header: "Vendor", key: "vendor.name" },
  { header: "Bill Date", key: "billDate", format: (v) => new Date(String(v)).toLocaleDateString("en-IN") },
  { header: "Due Date (IST)", key: "dueDate", format: (v) => new Date(String(v)).toLocaleDateString("en-IN") },
  { header: "Amount", key: "amount", format: (v) => `₹${Number(v || 0).toLocaleString("en-IN")}` },
  { header: "Paid", key: "paidAmount", format: (v) => `₹${Number(v || 0).toLocaleString("en-IN")}` },
  { header: "Balance", key: "effectiveBalance", format: (v) => `₹${Number(v || 0).toLocaleString("en-IN")}` },
  { header: "Status", key: "computedStatus", format: (v) => String(v).replace(/_/g, " ") },
];

interface BillItem {
  id: string;
  vendorId: string;
  billNo: string;
  amount: number;
  paidAmount: number;
  creditApplied: number;
  returnApplied: number;
  effectiveBalance: number;
  daysOverdue: number;
  isVerified: boolean;
  status: string;
  computedStatus: string;
  dueDate: string;
  billDate: string;
  billedTo: string | null;
  vendor: { id: string; name: string; code: string; paymentTermDays?: number };
}

interface ZohoBillPreview {
  id: string;
  zohoId: string;
  data: {
    billNumber: string;
    vendorName: string;
    date: string;
    dueDate: string;
    total: number;
    balance: number;
    status: string;
  };
}

interface AgingSummaryData {
  buckets: {
    current: { count: number; amount: number };
    days30: { count: number; amount: number };
    days60: { count: number; amount: number };
    days90plus: { count: number; amount: number };
  };
  totalOutstanding: number;
  verifiedOutstanding: number;
  unverifiedOutstanding: number;
  reconciliationPending: boolean;
  reconciliationReasons: string[];
  duplicateOpeningFlags: DuplicateOpeningFlag[];
  cdWarnings: Array<{
    billId: string;
    vendorName: string;
    cdDeadline: string;
    cdPercentage: number;
    balance: number;
    daysLeft: number;
  }>;
}

const STATUS_FILTERS = ["ALL", "OVERDUE", "PENDING", "PARTIALLY_PAID", "DISPUTED", "PAID"];

function formatCurrency(amount: number) {
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 0,
  }).format(amount || 0);
}

function statusBadgeVariant(status: string) {
  switch (status) {
    case "PAID":
      return "success" as const;
    case "OVERDUE":
    case "DISPUTED":
      return "danger" as const;
    case "PARTIALLY_PAID":
      return "warning" as const;
    default:
      return "default" as const;
  }
}

export default function BillsPage() {
  return (
    <Suspense fallback={<SkeletonList count={6} type="card" />}>
      <BillsScreen />
    </Suspense>
  );
}

function BillsScreen() {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const { canView, canFetch: canFetchCheck, loading: permsLoading } = usePermissions();

  const canAccess = canView("bills") || canView("payables");
  const canFetchBills = canFetchCheck("bills");

  // URL-persisted filters & pagination (fixes Back-button filter loss & 50-row silent truncation!)
  const urlStatus = searchParams.get("status") || (searchParams.get("overdue") === "true" ? "OVERDUE" : "ALL");
  const urlQ = searchParams.get("q") || "";
  const urlBilledTo = (searchParams.get("billedTo") as "ALL" | "HUB" | "CENTRE") || "ALL";
  const urlAging = searchParams.get("aging");
  const urlDue = searchParams.get("due"); // "today" | "upcoming"
  const urlVerified = searchParams.get("verified"); // "true" | "false"
  const urlDateKey = (searchParams.get("dateKey") as DateRangeKey) || "all";
  const urlDateFrom = searchParams.get("dateFrom") || undefined;
  const urlDateTo = searchParams.get("dateTo") || undefined;
  const urlPage = Math.max(1, Number(searchParams.get("page") || "1"));
  const urlLimit = [25, 50, 100].includes(Number(searchParams.get("limit")))
    ? Number(searchParams.get("limit"))
    : 50;

  const [searchInput, setSearchInput] = useState(urlQ);
  const debouncedSearch = useDebounce(searchInput, 250);

  const updateUrl = useCallback(
    (patch: Record<string, string | null | undefined>, resetPage = true) => {
      const next = new URLSearchParams(searchParams.toString());
      next.delete("overdue"); // normalize legacy param into status=OVERDUE
      for (const [k, v] of Object.entries(patch)) {
        if (v === null || v === undefined || v === "" || v === "ALL" || (k === "dateKey" && v === "all")) {
          next.delete(k);
        } else {
          next.set(k, v);
        }
      }
      if (resetPage && patch.page === undefined) {
        next.delete("page");
      }
      const qs = next.toString();
      router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
    },
    [pathname, router, searchParams]
  );

  useEffect(() => {
    if (debouncedSearch !== urlQ) {
      updateUrl({ q: debouncedSearch || null });
    }
  }, [debouncedSearch, urlQ, updateUrl]);

  const [bills, setBills] = useState<BillItem[]>([]);
  const [totalBills, setTotalBills] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [filteredBalanceSum, setFilteredBalanceSum] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [aging, setAging] = useState<AgingSummaryData | null>(null);

  // Zoho pull UI state
  const [fetchStep, setFetchStep] = useState<"idle" | "pickDate" | "fetching" | "selecting" | "importing">("idle");
  const [fetchProgress, setFetchProgress] = useState("");
  const [billPreviews, setBillPreviews] = useState<ZohoBillPreview[]>([]);
  const [selectedBills, setSelectedBills] = useState<Set<string>>(new Set());
  const [fetchError, setFetchError] = useState("");
  const [fetchPullId, setFetchPullId] = useState("");
  const [billSearch, setBillSearch] = useState("");
  const [fetchDays, setFetchDays] = useState<number>(7);
  const [fetchCustomFrom, setFetchCustomFrom] = useState("");
  const [fetchCustomTo, setFetchCustomTo] = useState("");

  useEffect(() => {
    if (permsLoading || !canAccess) return;
    const qs = urlBilledTo !== "ALL" ? `?billedTo=${urlBilledTo}` : "";
    apiTry<AgingSummaryData>(`/api/bills/aging-summary${qs}`).then(({ data }) => {
      if (data) setAging(data);
    });
  }, [permsLoading, canAccess, urlBilledTo]);

  const fetchData = useCallback(async () => {
    if (permsLoading || !canAccess) {
      if (!permsLoading) setLoading(false);
      return;
    }
    setLoading(true);
    const params = new URLSearchParams({
      page: String(urlPage),
      limit: String(urlLimit),
    });
    if (urlAging) params.set("aging", urlAging);
    else if (urlStatus !== "ALL") params.set("status", urlStatus);
    if (urlDue) params.set("due", urlDue);
    if (urlVerified) params.set("verified", urlVerified);
    if (urlQ.trim().length >= 2) params.set("search", urlQ.trim());
    if (urlDateFrom) params.set("dateFrom", urlDateFrom);
    if (urlDateTo) params.set("dateTo", urlDateTo);
    if (urlBilledTo !== "ALL") params.set("billedTo", urlBilledTo);

    try {
      const res = await fetch(`/api/bills?${params.toString()}`, { credentials: "same-origin" });
      const json = (await res.json()) as {
        success: boolean;
        error?: string;
        data?: BillItem[];
        pagination?: { total: number; page: number; limit: number; totalPages: number };
        totals?: { count: number; amount: number; balance: number };
      };
      if (!res.ok || !json.success) {
        setLoadError(json.error || "Failed to load purchase bills");
        setBills([]);
      } else {
        setLoadError(null);
        setBills(json.data || []);
        setTotalBills(json.pagination?.total ?? (json.data?.length || 0));
        setTotalPages(json.pagination?.totalPages ?? 1);
        setFilteredBalanceSum(json.totals?.balance ?? 0);
      }
    } catch (e) {
      log.error("bills load failed", { error: e instanceof Error ? e.message : String(e) });
      setLoadError("Failed to load purchase bills");
    } finally {
      setLoading(false);
    }
  }, [
    permsLoading,
    canAccess,
    urlPage,
    urlLimit,
    urlAging,
    urlStatus,
    urlDue,
    urlVerified,
    urlQ,
    urlDateFrom,
    urlDateTo,
    urlBilledTo,
  ]);

  useEffect(() => {
    void fetchData();
  }, [fetchData]);

  const handleFetchBills = async () => {
    setFetchStep("fetching");
    setFetchError("");
    setFetchProgress("Connecting to Zoho...");
    try {
      const { pullId } = await apiFetch<{ pullId: string }>("/api/zoho/trigger-pull", {
        method: "POST",
        json: { module: "bills", step: "init" },
        timeoutMs: 20_000,
      });
      setFetchPullId(pullId);

      const searchTerm = billSearch.trim();
      const windowBody = searchTerm
        ? { searchText: searchTerm }
        : fetchDays === -1
          ? { fromDate: fetchCustomFrom || undefined, toDate: fetchCustomTo || undefined }
          : { days: fetchDays };

      setFetchProgress("Pulling bills non-destructively...");
      const billData = await apiFetch<{
        source?: string;
        billsNew?: number;
        apiCalls?: number;
        errors?: string[];
      }>("/api/zoho/trigger-pull", {
        method: "POST",
        json: { module: "bills", step: "bills", pullId, ...windowBody },
        timeoutMs: 60_000,
      });

      await apiFetch("/api/zoho/trigger-pull", {
        method: "POST",
        json: {
          module: "bills",
          step: "finalize",
          pullId,
          billsNew: billData.billsNew,
          apiCalls: billData.apiCalls,
          allErrors: billData.errors || [],
        },
        timeoutMs: 20_000,
      }).catch((e) => log.warn("finalize warning", { error: String(e) }));

      const preview = await apiFetch<{
        previews?: (ZohoBillPreview & { entityType: string; status: string })[];
      }>(`/api/zoho/pull-review?module=bills&pullId=${encodeURIComponent(pullId)}`, {
        timeoutMs: 20_000,
      });
      const billItems = (preview.previews || []).filter(
        (p) => p.entityType === "bill" && p.status === "PENDING"
      );
      setBillPreviews(billItems);
      setSelectedBills(new Set(billItems.map((b) => b.id)));
      setFetchStep(billItems.length > 0 ? "selecting" : "idle");
      if (billItems.length === 0) {
        setFetchError("No new unimported bills found in Zoho for this window.");
      }
    } catch (e) {
      setFetchError(e instanceof Error ? e.message : "Fetch failed");
      setFetchStep("idle");
    } finally {
      setFetchProgress("");
    }
  };

  const handleImportSelected = async () => {
    if (selectedBills.size === 0) return;
    setFetchStep("importing");
    try {
      await apiFetch("/api/zoho/pull-review/approve", {
        method: "POST",
        json: {
          module: "bills",
          pullId: fetchPullId,
          action: "approve",
          previewIds: Array.from(selectedBills),
        },
        timeoutMs: 60_000,
      });
      setFetchStep("idle");
      setBillPreviews([]);
      setSelectedBills(new Set());
      void fetchData();
    } catch (e) {
      setFetchError(e instanceof Error ? e.message : "Import failed");
      setFetchStep("selecting");
    }
  };

  if (permsLoading) {
    return <SkeletonList count={6} type="card" />;
  }

  if (!canAccess) {
    return (
      <div className="text-center py-12">
        <p className="text-sm font-medium text-red-600">Access Denied</p>
        <p className="text-xs text-slate-500 mt-1">
          You do not have permission to view purchase bills.
        </p>
      </div>
    );
  }

  const returnBackUrl = searchParams.toString() ? `/bills?${searchParams.toString()}` : "/bills";

  return (
    <div className="space-y-4">
      <WorkbenchHeader
        backHref="/accounts"
        backLabel="Accounts Dashboard"
        eyebrow="Accounts Payable"
        title="Purchase Bills"
        subtitle="Supplier invoices with IST due-date ageing, verification badges, and URL-persisted filters."
        actions={
          <div className="flex items-center gap-2 flex-wrap">
            {canFetchBills && (
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  placeholder="Zoho Bill #..."
                  aria-label="Search specific Zoho bill number"
                  value={billSearch}
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  onChange={(e) => setBillSearch(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && !e.nativeEvent.isComposing && handleFetchBills()}
                  className="w-28 sm:w-32 min-h-[40px] px-2.5 text-xs font-mono border border-slate-300 bg-white rounded-lg focus:outline-none focus:border-slate-900"
                />
                <button
                  type="button"
                  onClick={() => (billSearch.trim() ? void handleFetchBills() : setFetchStep("pickDate"))}
                  disabled={fetchStep === "fetching" || fetchStep === "importing"}
                  className="min-h-[40px] inline-flex items-center gap-1.5 bg-[#185ad8] hover:bg-[#1047b3] text-white px-3.5 rounded-lg text-xs font-semibold disabled:opacity-50 transition-colors"
                >
                  {fetchStep === "fetching" ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Cloud className="h-3.5 w-3.5" />
                  )}
                  {billSearch.trim() ? "Search Zoho" : "Fetch Bills"}
                </button>
              </div>
            )}
            <ExportButtons
              onExcel={() =>
                exportToExcel(bills as unknown as Record<string, unknown>[], BILL_COLUMNS, "purchase-bills")
              }
              onPDF={() =>
                exportToPDF(
                  "Purchase Bills",
                  bills as unknown as Record<string, unknown>[],
                  BILL_COLUMNS,
                  "purchase-bills"
                )
              }
            />
          </div>
        }
      />

      {aging && (
        <ReconciliationPendingBanner
          pending={aging.reconciliationPending}
          reasons={aging.reconciliationReasons}
          duplicateOpeningFlags={aging.duplicateOpeningFlags}
          verifiedOutstanding={aging.verifiedOutstanding}
          unverifiedOutstanding={aging.unverifiedOutstanding}
          compact
        />
      )}

      {/* Zoho Date Window Picker & Preview */}
      {fetchStep === "pickDate" && (
        <div className="bg-slate-50 border border-slate-200 rounded-lg p-3">
          <p className="text-xs font-medium text-slate-700 mb-2">Fetch Zoho bills within:</p>
          <div className="flex flex-wrap gap-2 mb-3">
            {[
              { label: "7 days", value: 7 },
              { label: "14 days", value: 14 },
              { label: "30 days", value: 30 },
              { label: "Custom", value: -1 },
            ].map((opt) => (
              <button
                key={opt.value}
                type="button"
                onClick={() => setFetchDays(opt.value)}
                className={`min-h-[38px] px-3 py-1.5 rounded-lg text-xs font-medium border ${
                  fetchDays === opt.value
                    ? "bg-[#185ad8] text-white border-[#185ad8]"
                    : "bg-white text-slate-600 border-slate-300"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
          {fetchDays === -1 && (
            <div className="flex flex-wrap gap-2 mb-3">
              <input
                type="date"
                value={fetchCustomFrom}
                onChange={(e) => setFetchCustomFrom(e.target.value)}
                className="min-h-[38px] px-2 text-xs border border-slate-300 rounded-lg"
              />
              <input
                type="date"
                value={fetchCustomTo}
                onChange={(e) => setFetchCustomTo(e.target.value)}
                className="min-h-[38px] px-2 text-xs border border-slate-300 rounded-lg"
              />
            </div>
          )}
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => void handleFetchBills()}
              className="min-h-[38px] px-3 rounded-lg text-xs font-semibold bg-[#185ad8] text-white"
            >
              Fetch Preview
            </button>
            <button
              type="button"
              onClick={() => setFetchStep("idle")}
              className="min-h-[38px] px-3 rounded-lg text-xs font-medium bg-white border border-slate-300"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {fetchStep === "fetching" && fetchProgress && (
        <div className="flex items-center gap-2 bg-blue-50 border border-blue-200 rounded-lg p-2.5 text-xs text-blue-800">
          <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
          <span>{fetchProgress}</span>
        </div>
      )}

      {fetchStep === "selecting" && billPreviews.length > 0 && (
        <Card className="border-blue-300 bg-blue-50/40">
          <CardContent className="p-4 space-y-2.5">
            <div className="flex items-center justify-between">
              <p className="text-xs font-bold text-slate-900">
                Preview Zoho Bills Before Importing ({selectedBills.size} of {billPreviews.length} selected)
              </p>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => void handleImportSelected()}
                  className="min-h-[36px] px-3 rounded-lg bg-[#185ad8] text-white text-xs font-semibold"
                >
                  Import Selected
                </button>
                <button
                  type="button"
                  onClick={() => setFetchStep("idle")}
                  className="min-h-[36px] px-3 rounded-lg bg-white border border-slate-300 text-xs"
                >
                  Cancel
                </button>
              </div>
            </div>
            <div className="max-h-48 overflow-y-auto divide-y divide-slate-200 text-xs bg-white rounded-lg border p-2">
              {billPreviews.map((bp) => (
                <label key={bp.id} className="flex items-center justify-between py-1.5 gap-2">
                  <span className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={selectedBills.has(bp.id)}
                      onChange={() =>
                        setSelectedBills((prev) => {
                          const next = new Set(prev);
                          if (next.has(bp.id)) next.delete(bp.id);
                          else next.add(bp.id);
                          return next;
                        })
                      }
                    />
                    <span className="font-mono font-semibold">{bp.data.billNumber}</span>
                    <span className="text-slate-600">{bp.data.vendorName}</span>
                  </span>
                  <span className="font-bold tabular-nums">{formatCurrency(bp.data.total)}</span>
                </label>
              ))}
            </div>
          </CardContent>
        </Card>
      )}

      {fetchError && (
        <div className="bg-amber-50 border border-amber-200 rounded-lg p-2.5 text-xs text-amber-800">
          {fetchError}
          <button type="button" onClick={() => setFetchError("")} className="ml-2 underline">
            dismiss
          </button>
        </div>
      )}

      {/* IST Payables Ageing Buckets */}
      {aging && (
        <Card>
          <CardContent className="p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-2.5">
              <span className="text-xs font-bold text-slate-900">
                Payables Ageing (IST Due Date)
              </span>
              <span className="text-xs font-bold text-slate-800 tabular-nums">
                Open Bill Total: {formatCurrency(aging.totalOutstanding)}
              </span>
            </div>
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
              {[
                { key: "current", label: "Current (Not Due)", data: aging.buckets.current, cls: "border-slate-200" },
                { key: "0-30", label: "1–30 Days Overdue", data: aging.buckets.days30, cls: "border-amber-300 bg-amber-50/40" },
                { key: "30-60", label: "31–60 Days Overdue", data: aging.buckets.days60, cls: "border-orange-300 bg-orange-50/40" },
                { key: "60+", label: "60+ Days Overdue", data: aging.buckets.days90plus, cls: "border-red-300 bg-red-50/40" },
              ].map((b) => {
                const active = urlAging === b.key;
                return (
                  <button
                    key={b.key}
                    type="button"
                    aria-pressed={active}
                    onClick={() =>
                      updateUrl({
                        aging: active ? null : b.key,
                        status: null,
                        due: null,
                      })
                    }
                    className={`rounded-lg border p-2.5 text-left transition-colors focus-ring ${b.cls} ${
                      active ? "ring-2 ring-[#185ad8]" : ""
                    }`}
                  >
                    <p className="text-[11px] font-semibold text-slate-600">{b.label}</p>
                    <p className="text-sm font-bold text-slate-900 tabular-nums mt-0.5">
                      {formatCurrency(b.data.amount)}
                    </p>
                    <p className="text-[11px] text-slate-500">{b.data.count} bills</p>
                  </button>
                );
              })}
            </div>

            {aging.cdWarnings.length > 0 && (
              <div className="mt-2.5 rounded-lg border border-emerald-200 bg-emerald-50 p-2 text-xs text-emerald-900 flex items-center gap-2">
                <Zap className="h-4 w-4 shrink-0 text-emerald-700" />
                <span>
                  {aging.cdWarnings.length} bill(s) eligible for early Cash Discount (CD) within 7 days!
                </span>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* Search & URL-Persisted Filter Controls */}
      <search aria-label="Filter purchase bills" className="space-y-2.5">
        <div className="relative">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
          <Input
            placeholder="Search invoice number or supplier name..."
            value={searchInput}
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            onChange={(e) => setSearchInput(e.target.value)}
            className="pl-9 min-h-[44px]"
          />
        </div>

        {/* Status + Quick Filter Chips (Non-clipping horizontal scroll) */}
        <div className="flex items-center gap-1.5 overflow-x-auto scrollbar-hide pb-0.5">
          {STATUS_FILTERS.map((st) => {
            const selected = !urlAging && !urlDue && urlStatus === st;
            return (
              <button
                key={st}
                type="button"
                aria-pressed={selected}
                onClick={() => updateUrl({ status: st, aging: null, due: null })}
                className={`flex-none min-h-[40px] px-3 rounded-lg text-xs font-semibold border transition-colors ${
                  selected
                    ? "bg-[#185ad8] text-white border-[#185ad8]"
                    : "bg-white text-slate-700 border-slate-200 hover:bg-slate-50"
                }`}
              >
                {st.replace(/_/g, " ")}
              </button>
            );
          })}
          <button
            type="button"
            aria-pressed={urlDue === "today"}
            onClick={() => updateUrl({ due: urlDue === "today" ? null : "today", status: null, aging: null })}
            className={`flex-none min-h-[40px] px-3 rounded-lg text-xs font-semibold border transition-colors ${
              urlDue === "today"
                ? "bg-amber-700 text-white border-amber-700"
                : "bg-white text-slate-700 border-slate-200 hover:bg-slate-50"
            }`}
          >
            Due Today
          </button>
          <button
            type="button"
            aria-pressed={urlDue === "upcoming"}
            onClick={() => updateUrl({ due: urlDue === "upcoming" ? null : "upcoming", status: null, aging: null })}
            className={`flex-none min-h-[40px] px-3 rounded-lg text-xs font-semibold border transition-colors ${
              urlDue === "upcoming"
                ? "bg-blue-700 text-white border-blue-700"
                : "bg-white text-slate-700 border-slate-200 hover:bg-slate-50"
            }`}
          >
            Upcoming (7d)
          </button>
          <button
            type="button"
            aria-pressed={urlVerified === "true"}
            onClick={() => updateUrl({ verified: urlVerified === "true" ? null : "true" })}
            className={`flex-none min-h-[40px] px-3 rounded-lg text-xs font-semibold border transition-colors ${
              urlVerified === "true"
                ? "bg-emerald-700 text-white border-emerald-700"
                : "bg-white text-slate-700 border-slate-200 hover:bg-slate-50"
            }`}
          >
            Verified Only
          </button>
        </div>

        <FilterSheet
          dateValue={urlDateKey}
          onDateChange={(key, from, to) =>
            updateUrl({ dateKey: key, dateFrom: from ?? null, dateTo: to ?? null })
          }
          groups={[
            {
              label: "Entity / Location",
              value: urlBilledTo,
              defaultValue: "ALL",
              options: [
                { key: "ALL", label: "All Stores (BCH + BCC)" },
                { key: "HUB", label: "BCH Hub" },
                { key: "CENTRE", label: "BCC Centre" },
              ],
              onChange: (key) => updateUrl({ billedTo: key }),
            },
          ]}
        />
      </search>

      {loadError && <ErrorBanner message={loadError} onRetry={() => void fetchData()} />}

      {loading ? (
        <SkeletonList count={6} type="card" />
      ) : bills.length === 0 ? (
        <Card>
          <CardContent className="py-12 text-center">
            <FileText className="h-8 w-8 text-slate-300 mx-auto mb-2" />
            <p className="text-sm font-medium text-slate-600">No purchase bills match these filters</p>
          </CardContent>
        </Card>
      ) : (
        <>
          {/* Desktop Table */}
          <div className="hidden md:block">
            <DesktopTable
              rows={bills}
              rowKey={(b) => b.id}
              rowHref={(b) => `/bills/${b.id}?from=${encodeURIComponent(returnBackUrl)}`}
              columns={[
                {
                  header: "Bill #",
                  className: "font-mono font-semibold text-slate-900",
                  cell: (b) => (
                    <Link
                      href={`/bills/${b.id}?from=${encodeURIComponent(returnBackUrl)}`}
                      onClick={(e) => e.stopPropagation()}
                      className="hover:underline text-[#185ad8]"
                    >
                      {b.billNo}
                    </Link>
                  ),
                },
                {
                  header: "Supplier",
                  className: "font-medium text-slate-900",
                  cell: (b) => (
                    <Link
                      href={`/vendors/${b.vendor.id}?from=${encodeURIComponent(returnBackUrl)}`}
                      onClick={(e) => e.stopPropagation()}
                      className="hover:underline"
                    >
                      {b.vendor.name}
                    </Link>
                  ),
                },
                {
                  header: "Entity",
                  className: "text-slate-600",
                  cell: (b) => (b.billedTo === "CENTRE" ? "BCC" : "BCH"),
                },
                {
                  header: "Bill Date",
                  className: "tabular-nums text-slate-600",
                  cell: (b) => new Date(b.billDate).toLocaleDateString("en-IN"),
                },
                {
                  header: "Due Date (IST)",
                  className: "tabular-nums text-slate-700",
                  cell: (b) => (
                    <span>
                      {new Date(b.dueDate).toLocaleDateString("en-IN")}
                      {b.daysOverdue > 0 && b.effectiveBalance > 0 && (
                        <span className="ml-1 text-[10px] font-bold text-red-600">({b.daysOverdue}d)</span>
                      )}
                    </span>
                  ),
                },
                {
                  header: "Verification",
                  cell: (b) =>
                    b.isVerified ? (
                      <Badge variant="success" className="text-[10px]">Verified</Badge>
                    ) : (
                      <Badge variant="warning" className="text-[10px]">Unverified</Badge>
                    ),
                },
                {
                  header: "Status",
                  cell: (b) => (
                    <Badge variant={statusBadgeVariant(b.computedStatus)}>
                      {b.computedStatus.replace(/_/g, " ")}
                    </Badge>
                  ),
                },
                {
                  header: "Amount",
                  className: "text-right tabular-nums text-slate-700",
                  headClassName: "text-right",
                  cell: (b) => formatCurrency(b.amount),
                },
                {
                  header: "Balance",
                  className: "text-right font-bold tabular-nums text-slate-900",
                  headClassName: "text-right",
                  cell: (b) => formatCurrency(b.effectiveBalance),
                },
                {
                  header: "Action",
                  className: "text-right",
                  headClassName: "text-right",
                  cell: (b) =>
                    b.effectiveBalance > 0 ? (
                      <Link
                        href={`/payments/new?vendorId=${b.vendor.id}&billId=${b.id}&from=${encodeURIComponent(returnBackUrl)}`}
                        onClick={(e) => e.stopPropagation()}
                        className="inline-flex min-h-[34px] items-center rounded-md bg-[#185ad8] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-[#1047b3]"
                      >
                        Pay
                      </Link>
                    ) : null,
                },
              ]}
            />
          </div>

          {/* Mobile Stacked Cards */}
          <div className="md:hidden space-y-2">
            {bills.map((b) => (
              <Card key={b.id}>
                <CardContent className="p-3.5 space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <Link
                        href={`/bills/${b.id}?from=${encodeURIComponent(returnBackUrl)}`}
                        className="text-sm font-bold font-mono text-[#185ad8] hover:underline"
                      >
                        {b.billNo}
                      </Link>
                      <p className="text-xs font-medium text-slate-800 truncate">{b.vendor.name}</p>
                    </div>
                    <Badge variant={statusBadgeVariant(b.computedStatus)}>
                      {b.computedStatus.replace(/_/g, " ")}
                    </Badge>
                  </div>
                  <div className="flex items-center justify-between text-xs text-slate-600 tabular-nums">
                    <span>Due: {new Date(b.dueDate).toLocaleDateString("en-IN")}</span>
                    <span className="font-bold text-slate-900">
                      Balance: {formatCurrency(b.effectiveBalance)}
                    </span>
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>

          {/* Proper Pagination Footer (Fixes 50-row truncation & "50 bill s" typo!) */}
          <div className="rounded-lg border border-slate-200 bg-white px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="text-slate-700 font-medium tabular-nums">
              Showing{" "}
              <strong>
                {(urlPage - 1) * urlLimit + 1}–{Math.min(urlPage * urlLimit, totalBills)}
              </strong>{" "}
              of <strong>{totalBills}</strong> {totalBills === 1 ? "bill" : "bills"} · Filtered open balance:{" "}
              <strong>{formatCurrency(filteredBalanceSum)}</strong>
            </div>

            <div className="flex items-center gap-2">
              <select
                aria-label="Rows per page"
                value={urlLimit}
                onChange={(e) => updateUrl({ limit: e.target.value, page: "1" }, false)}
                className="min-h-[38px] rounded-lg border border-slate-300 bg-white px-2 text-xs font-medium"
              >
                <option value={25}>25 / page</option>
                <option value={50}>50 / page</option>
                <option value={100}>100 / page</option>
              </select>

              <button
                type="button"
                disabled={urlPage <= 1}
                onClick={() => updateUrl({ page: String(urlPage - 1) }, false)}
                className="inline-flex min-h-[38px] items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 font-semibold text-slate-700 disabled:opacity-40"
              >
                <ChevronLeft className="h-3.5 w-3.5" /> Prev
              </button>
              <span className="font-semibold text-slate-700 tabular-nums px-1">
                Page {urlPage} of {totalPages}
              </span>
              <button
                type="button"
                disabled={urlPage >= totalPages}
                onClick={() => updateUrl({ page: String(urlPage + 1) }, false)}
                className="inline-flex min-h-[38px] items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 font-semibold text-slate-700 disabled:opacity-40"
              >
                Next <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

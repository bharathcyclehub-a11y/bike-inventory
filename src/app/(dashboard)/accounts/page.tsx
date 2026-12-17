"use client";

import { useState, useEffect } from "react";
import { useSession } from "next-auth/react";
import Link from "next/link";
import {
  Building2,
  FileText,
  AlertTriangle,
  CreditCard,
  IndianRupee,
  Receipt,
  ShoppingCart,
  HandCoins,
  Plus,
  FileSpreadsheet,
  BookOpen,
  Calculator,
  Upload,
  CheckCircle2,
  Clock,
  CalendarClock,
  Landmark,
  Wallet,
  ShieldCheck,
  RefreshCw,
} from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { WorkbenchHeader, KpiTile } from "@/components/ui/workbench";
import { SkeletonDashboard } from "@/components/ui/skeleton";
import { ErrorBanner } from "@/components/ui/error-banner";
import { ReconciliationPendingBanner } from "@/components/accounts/reconciliation-pending-banner";
import { usePermissions } from "@/lib/use-permissions";
import { apiFetch } from "@/lib/api-client";
import { createLogger } from "@/lib/logger";
import type { DuplicateOpeningFlag } from "@/lib/accounts/payables-engine";
import type { VendorReconciliationMatrix } from "@/lib/accounts/vendor-reconciliation";

const log = createLogger("accounts:hub");

interface AccountsSummary {
  stats: {
    totalVendors: number;
    activeVendors: number;
    pendingBills: number;
    overdueBills: number;
    overdueAmount: number;
    verifiedOutstanding: number;
    unverifiedOutstanding: number;
    disputedOutstanding: number;
    unreconciledBalances: number;
    outstandingPayable: number;
    netBookPayable: number;
    dueTodayCount: number;
    dueTodayAmount: number;
    upcomingPaymentsCount: number;
    upcomingPaymentsAmount: number;
    unallocatedPayments: number;
    vendorAdvances: number;
    pendingBankReconCount: number;
    pendingBankReconAmount: number;
    monthlyExpenses: number;
    totalPaid30d: number;
    totalExpenses30d: number;
    pendingPOs: number;
    outstandingReceivable?: number;
    pendingReceivables?: number;
    reconciliationPending: boolean;
    reconciliationReasons: string[];
  };
  snapshot?: {
    duplicateOpeningFlags?: DuplicateOpeningFlag[];
  };
  reconOverview?: {
    totals: VendorReconciliationMatrix["totals"];
    entitySummary: VendorReconciliationMatrix["entitySummary"];
  };
  recentPayments: Array<{
    id: string;
    amount: number;
    unallocatedAmount?: number;
    isAdvance?: boolean;
    paymentDate: string;
    vendor: { id: string; name: string };
    bill?: { id: string; billNo: string } | null;
    allocations?: Array<{ bill: { id: string; billNo: string } }>;
  }>;
  overdueBillsList: Array<{
    id: string;
    billNo: string;
    amount: number;
    paidAmount: number;
    effectiveBalance: number;
    dueDate: string;
    daysOverdue: number;
    isVerified: boolean;
    vendor: { id: string; name: string };
  }>;
}

function formatCurrency(amount: number) {
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 0,
  }).format(amount || 0);
}

export default function AccountsPage() {
  const { status: sessionStatus } = useSession();
  const { canView, loading: permsLoading } = usePermissions();
  const canAccess = canView("accounts") || canView("payables") || canView("bills");

  const [data, setData] = useState<AccountsSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activeSubView, setActiveSubView] = useState<"overdue" | "payments" | "directory">("overdue");

  useEffect(() => {
    if (permsLoading || !canAccess) {
      if (!permsLoading) setLoading(false);
      return;
    }
    apiFetch<AccountsSummary>("/api/accounts/summary")
      .then((summary) => {
        setData(summary);
        log.debug("accounts summary loaded", {
          overdue: summary.overdueBillsList?.length ?? 0,
          reconciliationPending: summary.stats.reconciliationPending,
        });
      })
      .catch((e: unknown) => {
        const msg = e instanceof Error ? e.message : "Could not load the accounts summary";
        log.error("accounts summary failed", { message: msg });
        setError(msg);
      })
      .finally(() => setLoading(false));
  }, [permsLoading, canAccess]);

  if (sessionStatus === "loading" || permsLoading || loading) {
    return (
      <div>
        <div className="mb-4">
          <div className="h-5 w-28 rounded bg-slate-200 animate-pulse" />
        </div>
        <SkeletonDashboard />
      </div>
    );
  }

  if (!canAccess) {
    return (
      <div className="text-center py-12">
        <p className="text-sm font-medium text-red-600">Access Denied</p>
        <p className="text-xs text-slate-500 mt-1">
          You do not have permission to view accounts.
        </p>
      </div>
    );
  }

  const s = data?.stats;
  const ro = data?.reconOverview;
  const overdueList = data?.overdueBillsList ?? [];
  const recentPayments = data?.recentPayments ?? [];

  const quickLinks = [
    { label: "Pending Review (Srinu Bhai)", href: "/accounts/pending-review", icon: AlertTriangle },
    { label: "Payables & Ageing", href: "/accounts/payables", icon: IndianRupee },
    { label: "Vendor Ledgers", href: "/accounts/vendor-ledger", icon: BookOpen },
    { label: "Bulk Import Ledgers", href: "/accounts/vendor-ledger/import", icon: Upload },
    { label: "Purchase Bills", href: "/bills", icon: FileText, count: s?.pendingBills },
    { label: "Bank Reconciliation", href: "/accounts/bank-upload", icon: Landmark, count: s?.pendingBankReconCount },
    { label: "Receivables", href: "/receivables", icon: HandCoins, count: s?.pendingReceivables },
    { label: "Purchase Orders", href: "/purchase-orders", icon: ShoppingCart, count: s?.pendingPOs },
    { label: "Expenses", href: "/expenses", icon: Receipt },
    { label: "GST Reconciliation", href: "/accounts/gst", icon: FileSpreadsheet },
    { label: "TDS & Challan Register", href: "/accounts/tds", icon: Calculator },
    { label: "POS Cash Settlement", href: "/accounts/settlement", icon: Calculator },
    ...(canView("attendance_payroll")
      ? [{ label: "Attendance & Payroll", href: "/team/attendance", icon: FileText }]
      : []),
    ...(canView("vendors")
      ? [{ label: "Vendor Directory", href: "/vendors", icon: Building2, count: s?.activeVendors }]
      : []),
  ];

  const todayLabel = new Date().toLocaleDateString("en-IN", {
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
  });

  return (
    <div className="space-y-4">
      <WorkbenchHeader
        eyebrow="Finance & Accounting Cockpit"
        title="Accounts Dashboard"
        badge={
          s?.reconciliationPending ? (
            <Badge variant="warning" className="uppercase tracking-wider text-[10px]">
              Reconciliation Pending
            </Badge>
          ) : (
            <Badge variant="success" className="uppercase tracking-wider text-[10px]">
              Reconciled
            </Badge>
          )
        }
        subtitle={
          <span className="tabular-nums">
            Verified liabilities, due schedules, bank reconciliation, and vendor sub-ledgers · {todayLabel}
          </span>
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Link href="/accounts/pending-review">
              <Button variant="primary" size="md" className="min-h-[44px] gap-1.5">
                <AlertTriangle className="h-4 w-4" />
                <span>Pending Review</span>
              </Button>
            </Link>
            <Link href="/payments/new">
              <Button variant="outline" size="md" className="min-h-[44px] gap-1.5">
                <CreditCard className="h-4 w-4 text-slate-600" />
                <span>+ Record Payment</span>
              </Button>
            </Link>
            <Link href="/accounts/bank-upload">
              <Button variant="outline" size="md" className="min-h-[44px] gap-1.5">
                <Upload className="h-4 w-4 text-slate-600" />
                <span>Upload Bank Statement</span>
              </Button>
            </Link>
            <Link href="/accounts/payables?tab=zoho-sync">
              <Button variant="outline" size="md" className="min-h-[44px] gap-1.5">
                <RefreshCw className="h-4 w-4 text-slate-600" />
                <span>Zoho Sync &amp; Diff</span>
              </Button>
            </Link>
          </div>
        }
      />

      {error && <ErrorBanner message={error} />}

      <ReconciliationPendingBanner
        pending={s?.reconciliationPending}
        reasons={s?.reconciliationReasons}
        duplicateOpeningFlags={data?.snapshot?.duplicateOpeningFlags}
        verifiedOutstanding={s?.verifiedOutstanding}
        unverifiedOutstanding={s?.unreconciledBalances}
        unverifiedImportedLedgerNet={ro?.totals.netLedgerClosing}
      />

      {/* 9 Actionable Financial KPIs — Every single figure opens its filtered records (P0.6) */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
        <KpiTile
          label="Verified Outstanding"
          value={formatCurrency(s?.verifiedOutstanding || 0)}
          hint="Confirmed GRN / verified payables only"
          icon={<ShieldCheck className="h-4 w-4" />}
          tone="success"
          href="/bills?verified=true"
        />
        <KpiTile
          label="Unreconciled Balances"
          value={formatCurrency(s?.unreconciledBalances || 0)}
          hint={
            s?.disputedOutstanding
              ? `Incl. ${formatCurrency(s.disputedOutstanding)} disputed`
              : "Unverified opening & unverified bills"
          }
          icon={<AlertTriangle className="h-4 w-4" />}
          tone={(s?.unreconciledBalances || 0) > 0 ? "warning" : "neutral"}
          href="/accounts/payables"
        />
        <KpiTile
          label="Overdue Bills"
          value={`${s?.overdueBills || 0} bills`}
          hint={s?.overdueAmount ? `${formatCurrency(s.overdueAmount)} past IST due date` : "0 overdue"}
          icon={<AlertTriangle className="h-4 w-4" />}
          tone={(s?.overdueBills || 0) > 0 ? "danger" : "neutral"}
          href="/bills?status=OVERDUE"
        />
        <KpiTile
          label="Payments Due Today"
          value={formatCurrency(s?.dueTodayAmount || 0)}
          hint={`${s?.dueTodayCount || 0} bill(s) due today (IST)`}
          icon={<Clock className="h-4 w-4" />}
          tone={(s?.dueTodayCount || 0) > 0 ? "warning" : "neutral"}
          href="/bills?due=today"
        />
        <KpiTile
          label="Upcoming Payments (7d)"
          value={formatCurrency(s?.upcomingPaymentsAmount || 0)}
          hint={`${s?.upcomingPaymentsCount || 0} bill(s) due in next 7 days`}
          icon={<CalendarClock className="h-4 w-4" />}
          tone="info"
          href="/bills?due=upcoming"
        />
        <KpiTile
          label="Unallocated Payments"
          value={formatCurrency(s?.unallocatedPayments || 0)}
          hint="Recorded payments awaiting bill allocation"
          icon={<Wallet className="h-4 w-4" />}
          tone={(s?.unallocatedPayments || 0) > 0 ? "warning" : "neutral"}
          href="/accounts/payables?tab=unallocated"
        />
        <KpiTile
          label="Vendor Advances"
          value={formatCurrency(s?.vendorAdvances || 0)}
          hint={
            ro?.totals.advanceVendorsAmount
              ? `Books: ₹0 · Statement Advances: ${formatCurrency(ro.totals.advanceVendorsAmount)} (${ro.totals.advanceVendorsCount} vendors)`
              : "Open supplier advances available to apply"
          }
          icon={<HandCoins className="h-4 w-4" />}
          tone="info"
          href={ro?.totals.advanceVendorsCount ? "/accounts/payables?tab=vendor-recon&filter=advances" : "/accounts/payables?tab=advances"}
        />
        <KpiTile
          label="Pending Bank Reconciliation"
          value={`${s?.pendingBankReconCount || 0} txns`}
          hint={
            s?.pendingBankReconAmount
              ? `${formatCurrency(s.pendingBankReconAmount)} unmatched`
              : "All uploaded bank lines reconciled"
          }
          icon={<Landmark className="h-4 w-4" />}
          tone={(s?.pendingBankReconCount || 0) > 0 ? "warning" : "neutral"}
          href="/accounts/bank-upload"
        />
        <KpiTile
          label="Monthly Expenses"
          value={formatCurrency(s?.monthlyExpenses || 0)}
          hint={`Current month · Paid 30d: ${formatCurrency(s?.totalPaid30d || 0)}`}
          icon={<Receipt className="h-4 w-4" />}
          tone="neutral"
          href="/expenses"
        />
      </div>

      {/* Entity-Separated (BCH vs BCC) & Vendor Statement Reconciliation Summary */}
      {ro && (ro.totals.ledgerVendorsCount > 0 || ro.totals.uniqueCategorizedDebitsCount > 0) && (
        <Card className="border-slate-300 bg-white">
          <CardContent className="p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-slate-100">
              <div>
                <h2 className="text-sm font-bold text-slate-900">
                  Vendor Ledger &amp; Entity Bank Reconciliation (BCH vs BCC Separated)
                </h2>
                <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
                  {ro.totals.ledgerVendorsCount} supplier ledgers ({ro.totals.payableVendorsCount} payable ·{" "}
                  {ro.totals.advanceVendorsCount} advance · {ro.totals.settledVendorsCount} settled) ·{" "}
                  {ro.totals.uniqueTransactionsTotal.toLocaleString("en-IN")} /{" "}
                  {ro.totals.uniqueTransactionsTotal.toLocaleString("en-IN")} unique bank transactions categorized (
                  {ro.totals.uniqueCategorizedDebitsCount.toLocaleString("en-IN")} Dr +{" "}
                  {ro.totals.uniqueCategorizedCreditsCount.toLocaleString("en-IN")} Cr)
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Link href="/accounts/pending-review">
                  <Button variant="primary" size="sm" className="min-h-[38px]">
                    Srinu Bhai Pending Review
                  </Button>
                </Link>
                <Link href="/accounts/payables?tab=vendor-recon">
                  <Button variant="outline" size="sm" className="min-h-[38px]">
                    Vendor-Wise Reconciliation
                  </Button>
                </Link>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs tabular-nums">
              <Link
                href="/accounts/payables?tab=vendor-recon&entity=BCH"
                className="rounded-lg border border-blue-200 bg-blue-50/40 p-3 hover:border-blue-400 transition-colors focus-ring block"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center rounded bg-[#185ad8] px-2 py-0.5 text-[10px] font-bold text-white">
                    BCH · HUB
                  </span>
                  <span className="text-[11px] font-semibold text-slate-600">
                    {ro.entitySummary.BCH.uniqueDebitsCount.toLocaleString("en-IN")} outflows
                  </span>
                </div>
                <p className="text-sm font-bold text-slate-900 mt-1.5">
                  BHARATH CYCLE HUB (ICICI + HDFC Hub)
                </p>
                <p className="text-slate-600 mt-1">
                  Outflows: <span className="font-semibold text-slate-900">{formatCurrency(ro.entitySummary.BCH.uniqueDebitsAmount)}</span>
                </p>
                <p className="text-blue-800 font-semibold mt-0.5">
                  Suggested Vendor Matches: {formatCurrency(ro.entitySummary.BCH.suggestedVendorAmount)} ({ro.entitySummary.BCH.suggestedVendorCount})
                </p>
              </Link>

              <Link
                href="/accounts/payables?tab=vendor-recon&entity=BCC"
                className="rounded-lg border border-purple-200 bg-purple-50/40 p-3 hover:border-purple-400 transition-colors focus-ring block"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center rounded bg-purple-700 px-2 py-0.5 text-[10px] font-bold text-white">
                    BCC · CENTRE
                  </span>
                  <span className="text-[11px] font-semibold text-slate-600">
                    {ro.entitySummary.BCC.uniqueDebitsCount.toLocaleString("en-IN")} outflows
                  </span>
                </div>
                <p className="text-sm font-bold text-slate-900 mt-1.5">
                  BHARATH CYCLE CENTRE (Dhanlaxmi)
                </p>
                <p className="text-slate-600 mt-1">
                  Outflows: <span className="font-semibold text-slate-900">{formatCurrency(ro.entitySummary.BCC.uniqueDebitsAmount)}</span>
                </p>
                <p className="text-purple-800 font-semibold mt-0.5">
                  Suggested Vendor Matches: {formatCurrency(ro.entitySummary.BCC.suggestedVendorAmount)} ({ro.entitySummary.BCC.suggestedVendorCount}) · Contra→BCH: {formatCurrency(ro.entitySummary.interEntityContraBccToBch)}
                </p>
              </Link>

              <Link
                href="/accounts/pending-review"
                className="rounded-lg border border-amber-300 bg-amber-50/60 p-3 hover:border-amber-500 transition-colors focus-ring block"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center rounded bg-amber-800 px-2 py-0.5 text-[10px] font-bold text-white">
                    UNVERIFIED · NOT CONFIRMED
                  </span>
                  <span className="text-[11px] font-semibold text-amber-900">
                    {ro.totals.brokenSheetsCount} sheet errors · {ro.totals.unrecordedBankTxnsCount} missing bank refs
                  </span>
                </div>
                <p className="text-sm font-bold text-amber-950 mt-1.5">
                  Unverified Sheet Claim: {formatCurrency(ro.totals.netLedgerClosing)} net ({formatCurrency(ro.totals.payableVendorsAmount)} gross)
                </p>
                <p className="text-slate-700 mt-1">
                  Confirmed Verified Payable: <span className="font-bold text-emerald-800">{formatCurrency(s?.verifiedOutstanding || 0)}</span>
                </p>
                <p className="text-amber-900 font-semibold mt-0.5">
                  Unrecorded Bank Paid: {formatCurrency(ro.totals.unrecordedBankAmount)} ({ro.totals.unrecordedBankTxnsCount} refs)
                </p>
              </Link>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Non-clipping horizontal scroll tab & action strip (fixes mobile 390x844 clipping) */}
      <div className="rounded-lg border border-slate-200 bg-white p-1.5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
        <div
          className="flex items-center gap-1 overflow-x-auto scrollbar-hide"
          role="tablist"
          aria-label="Accounts workspace view"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeSubView === "overdue"}
            onClick={() => setActiveSubView("overdue")}
            className={`flex-none min-h-[44px] px-3.5 rounded-lg text-xs font-semibold inline-flex items-center gap-2 whitespace-nowrap transition-colors focus-ring ${
              activeSubView === "overdue"
                ? "bg-[#185ad8] text-white shadow-xs"
                : "text-slate-600 hover:text-slate-900 hover:bg-slate-100"
            }`}
          >
            <span>Overdue Bills</span>
            <span
              className={`px-1.5 py-0.5 rounded-full text-[11px] font-bold tabular-nums ${
                activeSubView === "overdue"
                  ? "bg-white text-[#185ad8]"
                  : "bg-slate-100 text-slate-700"
              }`}
            >
              {overdueList.length}
            </span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeSubView === "payments"}
            onClick={() => setActiveSubView("payments")}
            className={`flex-none min-h-[44px] px-3.5 rounded-lg text-xs font-semibold inline-flex items-center gap-2 whitespace-nowrap transition-colors focus-ring ${
              activeSubView === "payments"
                ? "bg-[#185ad8] text-white shadow-xs"
                : "text-slate-600 hover:text-slate-900 hover:bg-slate-100"
            }`}
          >
            <span>Recent Payments</span>
            <span
              className={`px-1.5 py-0.5 rounded-full text-[11px] font-bold tabular-nums ${
                activeSubView === "payments"
                  ? "bg-white text-[#185ad8]"
                  : "bg-slate-100 text-slate-700"
              }`}
            >
              {recentPayments.length}
            </span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeSubView === "directory"}
            onClick={() => setActiveSubView("directory")}
            className={`flex-none min-h-[44px] px-3.5 rounded-lg text-xs font-semibold inline-flex items-center gap-2 whitespace-nowrap transition-colors focus-ring lg:hidden ${
              activeSubView === "directory"
                ? "bg-[#185ad8] text-white shadow-xs"
                : "text-slate-600 hover:text-slate-900 hover:bg-slate-100"
            }`}
          >
            <span>All Modules</span>
          </button>
        </div>

        <div className="flex items-center gap-1.5 overflow-x-auto scrollbar-hide">
          <Link
            href="/accounts/vendor-ledger/import"
            className="flex-none inline-flex min-h-[44px] items-center gap-1.5 px-3 rounded-lg border border-slate-300 bg-white text-slate-900 hover:bg-slate-50 text-xs font-semibold whitespace-nowrap transition-colors focus-ring"
          >
            <Upload className="h-3.5 w-3.5" />
            <span>Import Vendor Ledgers</span>
          </Link>
          <Link
            href="/receivables/new"
            className="flex-none inline-flex min-h-[44px] items-center gap-1.5 px-3 rounded-lg border border-slate-300 bg-white text-slate-900 hover:bg-slate-50 text-xs font-semibold whitespace-nowrap transition-colors focus-ring"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>New Receivable</span>
          </Link>
        </div>
      </div>

      {/* Main Workspace Split View */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        <div className={`lg:col-span-8 space-y-4 ${activeSubView === "directory" ? "hidden lg:block" : ""}`}>
          {activeSubView === "overdue" && (
            <Card>
              <CardContent className="p-4">
                <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-200">
                  <div className="flex items-center gap-2">
                    <h2 id="accounts-overdue-heading" className="text-sm font-bold text-slate-900">
                      Priority Overdue Bills (IST Due Date)
                    </h2>
                    {overdueList.length > 0 && (
                      <Badge variant="danger" className="text-[10px] uppercase">
                        {s?.overdueBills || overdueList.length} Overdue
                      </Badge>
                    )}
                  </div>
                  <Link href="/bills?status=OVERDUE" className="text-xs font-semibold text-[#185ad8] hover:underline">
                    View all overdue bills →
                  </Link>
                </div>

                {overdueList.length === 0 ? (
                  <div className="py-10 text-center">
                    <CheckCircle2 className="h-7 w-7 text-green-600 mx-auto mb-1.5" />
                    <p className="text-sm font-semibold text-slate-800">No overdue vendor bills</p>
                    <p className="text-xs text-slate-500 mt-0.5">
                      All active supplier bills are within their IST due dates.
                    </p>
                  </div>
                ) : (
                  <div
                    tabIndex={0}
                    role="region"
                    aria-labelledby="accounts-overdue-heading"
                    className="overflow-x-auto mt-2"
                  >
                    <table className="w-full text-left border-collapse">
                      <thead>
                        <tr className="border-b border-slate-200 text-[11px] font-bold uppercase tracking-wider text-slate-500">
                          <th className="py-2 pr-3">Vendor</th>
                          <th className="py-2 px-3">Bill #</th>
                          <th className="py-2 px-3">Due Date</th>
                          <th className="py-2 px-3">Verification</th>
                          <th className="py-2 px-3 text-right">Balance</th>
                          <th className="py-2 pl-3 text-right">Action</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 text-xs">
                        {overdueList.map((b) => (
                          <tr key={b.id} className="hover:bg-slate-50">
                            <td className="py-2.5 pr-3 font-semibold text-slate-900">
                              <Link href={`/vendors/${b.vendor.id}`} className="hover:underline">
                                {b.vendor.name}
                              </Link>
                            </td>
                            <td className="py-2.5 px-3 font-mono text-slate-700">
                              <Link href={`/bills/${b.id}?from=/accounts`} className="hover:underline">
                                {b.billNo}
                              </Link>
                            </td>
                            <td className="py-2.5 px-3 text-red-700 font-medium tabular-nums">
                              {new Date(b.dueDate).toLocaleDateString("en-IN")} ({b.daysOverdue}d)
                            </td>
                            <td className="py-2.5 px-3">
                              {b.isVerified ? (
                                <Badge variant="success" className="text-[10px]">Verified</Badge>
                              ) : (
                                <Badge variant="warning" className="text-[10px]">Unverified</Badge>
                              )}
                            </td>
                            <td className="py-2.5 px-3 text-right font-bold text-slate-900 tabular-nums">
                              {formatCurrency(b.effectiveBalance)}
                            </td>
                            <td className="py-2.5 pl-3 text-right">
                              <Link
                                href={`/payments/new?vendorId=${b.vendor.id}&billId=${b.id}`}
                                className="inline-flex min-h-[34px] items-center rounded-md bg-[#185ad8] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-[#1047b3]"
                              >
                                Pay
                              </Link>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </CardContent>
            </Card>
          )}

          {activeSubView === "payments" && (
            <Card>
              <CardContent className="p-4">
                <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-200">
                  <h2 className="text-sm font-bold text-slate-900">Recent Vendor Payments</h2>
                  <Link href="/accounts/payables?tab=unallocated" className="text-xs font-semibold text-[#185ad8] hover:underline">
                    Manage Advances &amp; Allocations →
                  </Link>
                </div>
                {recentPayments.length === 0 ? (
                  <p className="py-8 text-center text-xs text-slate-500">
                    No vendor payments recorded yet.
                  </p>
                ) : (
                  <div className="divide-y divide-slate-100">
                    {recentPayments.map((p) => {
                      const billNos =
                        p.allocations && p.allocations.length > 0
                          ? p.allocations.map((a) => a.bill.billNo).join(", ")
                          : p.bill?.billNo || (p.isAdvance ? "Vendor Advance" : "Unallocated");
                      return (
                        <div key={p.id} className="py-2.5 flex items-center justify-between gap-2 text-xs">
                          <div>
                            <Link href={`/vendors/${p.vendor.id}?tab=payments`} className="font-semibold text-slate-900 hover:underline">
                              {p.vendor.name}
                            </Link>
                            <p className="text-slate-500">
                              {new Date(p.paymentDate).toLocaleDateString("en-IN")} · {billNos}
                            </p>
                          </div>
                          <div className="text-right">
                            <p className="font-bold text-emerald-700 tabular-nums">
                              {formatCurrency(p.amount)}
                            </p>
                            {(p.unallocatedAmount || 0) > 0 && (
                              <span className="text-[10px] font-semibold text-amber-700">
                                Unallocated: {formatCurrency(p.unallocatedAmount || 0)}
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </CardContent>
            </Card>
          )}
        </div>

        {/* Right 4 Columns: Clean Finance Module Directory */}
        <div className="lg:col-span-4">
          <Card>
            <CardContent className="p-4">
              <h2 className="text-sm font-bold text-slate-900 mb-3">Finance Modules</h2>
              <div className="grid grid-cols-1 gap-1.5">
                {quickLinks.map((q) => {
                  const Icon = q.icon;
                  return (
                    <Link
                      key={q.href}
                      href={q.href}
                      className="flex min-h-[44px] items-center justify-between gap-2 rounded-lg border border-slate-200 px-3 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-50 hover:border-slate-300 transition-colors focus-ring"
                    >
                      <span className="flex items-center gap-2.5 min-w-0">
                        <Icon className="h-4 w-4 text-[#185ad8] shrink-0" aria-hidden="true" />
                        <span className="truncate">{q.label}</span>
                      </span>
                      {q.count !== undefined && (
                        <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-bold text-slate-700 tabular-nums">
                          {q.count}
                        </span>
                      )}
                    </Link>
                  );
                })}
              </div>
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}

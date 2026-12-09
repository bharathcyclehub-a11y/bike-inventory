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
  ChevronRight,
  HandCoins,
  AlertCircle,
  Plus,
  FileSpreadsheet,
  BookOpen,
  Calculator,
  Upload,
  ArrowRight,
  CheckCircle2,
} from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { WorkbenchHeader, KpiTile } from "@/components/ui/workbench";
import { SkeletonDashboard } from "@/components/ui/skeleton";
import { ErrorBanner } from "@/components/ui/error-banner";
import { usePermissions } from "@/lib/use-permissions";
import { apiFetch } from "@/lib/api-client";
import { createLogger } from "@/lib/logger";

const log = createLogger("accounts:hub");

interface AccountsSummary {
  stats: {
    totalVendors: number;
    activeVendors: number;
    pendingBills: number;
    overdueBills: number;
    outstandingPayable: number;
    totalPaid30d: number;
    totalExpenses30d: number;
    pendingPOs: number;
    outstandingReceivable?: number;
    pendingReceivables?: number;
  };
  recentPayments: Array<{
    id: string;
    amount: number;
    paymentDate: string;
    vendor: { name: string };
    bill?: { billNo: string } | null;
  }>;
  overdueBillsList: Array<{
    id: string;
    billNo: string;
    amount: number;
    paidAmount: number;
    dueDate: string;
    vendor: { name: string };
  }>;
}

function formatCurrency(amount: number) {
  return new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 }).format(amount);
}

export default function AccountsPage() {
  const { status: sessionStatus } = useSession();
  const { canView } = usePermissions();
  // This hub has its own module now, so it is no longer gated on `bills.view`. Cosmetic
  // either way — /api/accounts/summary re-checks `accounts.view`.
  const canAccess = canView("accounts");

  const [data, setData] = useState<AccountsSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activeSubView, setActiveSubView] = useState<"overdue" | "payments" | "directory">("overdue");

  useEffect(() => {
    // apiFetch, not fetch().then(r => r.json()). An expired session answers 307 -> /login,
    // which returns HTML with status 200, so `res.ok` and `res.success` both miss it and
    // the raw .json() failed with `Unexpected token '<'`. The old handler then swallowed
    // that in a bare `.catch(() => {})` and rendered an empty dashboard as if the numbers
    // were genuinely zero — a silent wrong answer on a financial screen.
    apiFetch<AccountsSummary>("/api/accounts/summary")
      .then((summary) => {
        setData(summary);
        log.debug("accounts summary loaded", {
          overdue: summary.overdueBillsList?.length ?? 0,
          recentPayments: summary.recentPayments?.length ?? 0,
        });
      })
      .catch((e: unknown) => {
        const msg = e instanceof Error ? e.message : "Could not load the accounts summary";
        log.error("accounts summary failed", { message: msg });
        setError(msg);
      })
      .finally(() => setLoading(false));
  }, []);

  if (sessionStatus === "loading" || loading) {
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
        <p className="text-xs text-slate-500 mt-1">You do not have permission to view accounts.</p>
      </div>
    );
  }

  const s = data?.stats;

  const quickLinks = [
    { label: "Vendor Ledger", href: "/accounts/vendor-ledger", icon: BookOpen },
    { label: "GST Reconciliation & ITC Hub", href: "/accounts/gst", icon: FileSpreadsheet },
    { label: "TDS & Challan Register", href: "/accounts/tds", icon: Calculator },
    ...(canView("attendance_payroll")
      ? [{ label: "Petpooja Attendance & Payroll", href: "/team/attendance", icon: FileText }]
      : []),
    { label: "Bank Statement", href: "/accounts/bank-upload", icon: FileSpreadsheet },
    { label: "Vendors", href: "/vendors", icon: Building2, count: s?.activeVendors },
    { label: "Bills", href: "/bills", icon: FileText, count: s?.pendingBills },
    { label: "Purchase Orders", href: "/purchase-orders", icon: ShoppingCart, count: s?.pendingPOs },
    { label: "Expenses", href: "/expenses", icon: Receipt },
    { label: "Daily Settlement", href: "/accounts/settlement", icon: Calculator },
  ];

  const todayLabel = new Date().toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short", year: "numeric" });
  const overdueList = data?.overdueBillsList ?? [];
  const recentPayments = data?.recentPayments ?? [];

  return (
    <div className="space-y-4">
      <WorkbenchHeader
        eyebrow="Accounts Hub"
        title="Accounts & Ledger"
        badge={
          <Badge variant="danger" className="uppercase tracking-wider text-[10px]">
            Live Operations
          </Badge>
        }
        subtitle={
          <span className="tabular-nums">
            Financial operations, vendor bills, and settlement reconciliation · {todayLabel}
          </span>
        }
        actions={
          <>
            <Link href="/accounts/settlement">
              <Button variant="outline" size="md" className="min-h-[44px] gap-1.5">
                <Calculator className="h-4 w-4 text-slate-600" />
                <span>Daily Settlement</span>
              </Button>
            </Link>
            <Link href="/accounts/bank-upload">
              <Button variant="primary" size="md" className="min-h-[44px] gap-1.5">
                <Upload className="h-4 w-4" />
                <span>+ Upload Bank Statement</span>
              </Button>
            </Link>
          </>
        }
      />

      {/* Say the numbers are missing rather than rendering zeros. On a payables screen a
          silent ₹0 reads as "nothing is owed", which is the opposite of "we could not ask". */}
      {error && <ErrorBanner message={error} />}

      {/* 4 Key Metric Summary Cards (S002 W) */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <KpiTile
          label="Vendor Payable"
          value={formatCurrency(s?.outstandingPayable || 0)}
          hint={`${s?.pendingBills || 0} pending bills`}
          icon={<IndianRupee className="h-4 w-4" />}
          tone="danger"
          href="/bills"
        />
        <KpiTile
          label="Overdue Bills"
          value={`${s?.overdueBills || 0} bills`}
          hint={overdueList.length > 0 ? "Priority clearance" : "All within terms"}
          icon={<AlertTriangle className="h-4 w-4" />}
          tone={s?.overdueBills ? "warning" : "neutral"}
          href="/bills"
        />
        <KpiTile
          label="Receivables"
          value={`${s?.pendingReceivables || 0} pending`}
          hint={
            s?.outstandingReceivable
              ? formatCurrency(s.outstandingReceivable)
              : "Customer invoices"
          }
          icon={<HandCoins className="h-4 w-4" />}
          tone="info"
          href="/receivables"
        />
        <KpiTile
          label="Paid (30d)"
          value={formatCurrency(s?.totalPaid30d || 0)}
          hint={
            s?.totalExpenses30d
              ? `Expenses: ${formatCurrency(s.totalExpenses30d)}`
              : "Vendor disbursements"
          }
          icon={<CreditCard className="h-4 w-4" />}
          tone="success"
        />
      </div>

      {/* Sub-Tab & Quick Action Bar (S002 W crimson active pill) */}
      <div className="rounded-lg border border-slate-200 bg-white p-1.5 flex items-center justify-between gap-2 overflow-x-auto scrollbar-hide">
        <div className="flex items-center gap-1 shrink-0" role="group" aria-label="Accounts workspace view">
          <button
            type="button"
            aria-pressed={activeSubView === "overdue"}
            onClick={() => setActiveSubView("overdue")}
            className={`min-h-[44px] px-3.5 rounded-lg text-xs font-semibold inline-flex items-center gap-2 whitespace-nowrap transition-colors focus-ring ${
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
            aria-pressed={activeSubView === "payments"}
            onClick={() => setActiveSubView("payments")}
            className={`min-h-[44px] px-3.5 rounded-lg text-xs font-semibold inline-flex items-center gap-2 whitespace-nowrap transition-colors focus-ring ${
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
            aria-pressed={activeSubView === "directory"}
            onClick={() => setActiveSubView("directory")}
            className={`min-h-[44px] px-3.5 rounded-lg text-xs font-semibold inline-flex items-center gap-2 whitespace-nowrap transition-colors focus-ring lg:hidden ${
              activeSubView === "directory"
                ? "bg-[#185ad8] text-white shadow-xs"
                : "text-slate-600 hover:text-slate-900 hover:bg-slate-100"
            }`}
          >
            <span>All Modules</span>
          </button>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <Link
            href="/payments/new"
            className="inline-flex min-h-[44px] items-center gap-1.5 px-3 rounded-lg bg-[#185ad8] text-white hover:bg-[#1047b3] text-xs font-semibold whitespace-nowrap transition-colors focus-ring"
          >
            <CreditCard className="h-3.5 w-3.5" />
            <span>Record Payment</span>
          </Link>
          <Link
            href="/receivables/new"
            className="inline-flex min-h-[44px] items-center gap-1.5 px-3 rounded-lg border border-slate-300 bg-white text-slate-900 hover:bg-slate-50 text-xs font-semibold whitespace-nowrap transition-colors focus-ring"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>New Invoice</span>
          </Link>
          <Link
            href="/vendor-issues/new"
            className="inline-flex min-h-[44px] items-center gap-1.5 px-3 rounded-lg border border-slate-300 bg-white text-slate-900 hover:bg-slate-50 text-xs font-semibold whitespace-nowrap transition-colors focus-ring"
          >
            <AlertCircle className="h-3.5 w-3.5 text-red-600" />
            <span>Log Issue</span>
          </Link>
        </div>
      </div>

      {/* Main Workspace Split View (S002 W: 8 cols primary ledger / 4 cols quick links & payments) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        {/* Left 8 Columns */}
        <div className={`lg:col-span-8 space-y-4 ${activeSubView === "directory" ? "hidden lg:block" : ""}`}>
          {/* Overdue Bills Panel */}
          {(activeSubView === "overdue" || activeSubView === "directory") && (
            <Card>
              <CardContent className="p-4">
                <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-200">
                  <div className="flex items-center gap-2">
                    <h2 id="accounts-overdue-heading" className="text-sm font-bold text-slate-900">
                      Overdue Bills
                    </h2>
                    {overdueList.length > 0 && (
                      <Badge variant="danger" className="text-[10px] uppercase">
                        Priority Clearance
                      </Badge>
                    )}
                  </div>
                  <Link href="/bills?overdue=true" className="text-xs font-semibold text-red-700 hover:underline">
                    View all bills
                  </Link>
                </div>

                {overdueList.length === 0 ? (
                  <div className="py-10 text-center">
                    <CheckCircle2 className="h-7 w-7 text-green-600 mx-auto mb-1.5" />
                    <p className="text-sm font-semibold text-slate-800">No overdue vendor bills</p>
                    <p className="text-xs text-slate-500 mt-0.5">All supplier bills are within their payment terms.</p>
                  </div>
                ) : (
                  <>
                    {/* Desktop Table */}
                    <div
                      tabIndex={0}
                      role="region"
                      aria-labelledby="accounts-overdue-heading"
                      className="hidden sm:block overflow-x-auto mt-2"
                    >
                      <table className="w-full text-left border-collapse">
                        <thead>
                          <tr className="bg-slate-50 border-b border-slate-300 text-[11px] font-semibold uppercase tracking-[0.04em] text-slate-600">
                            <th className="py-2.5 px-3">Vendor</th>
                            <th className="py-2.5 px-3">Bill Ref</th>
                            <th className="py-2.5 px-3">Due Date</th>
                            <th className="py-2.5 px-3 text-right">Balance Due</th>
                            <th className="py-2.5 px-3 text-right">Action</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-200 text-xs">
                          {overdueList.map((bill) => {
                            const balanceDue = bill.amount - bill.paidAmount;
                            return (
                              <tr key={bill.id} className="hover:bg-slate-50 transition-colors">
                                <td className="py-2.5 px-3 font-semibold text-slate-900">
                                  <Link href={`/bills/${bill.id}`} className="hover:underline">
                                    {bill.vendor.name}
                                  </Link>
                                </td>
                                <td className="py-2.5 px-3 font-mono tabular-nums text-slate-700">
                                  {bill.billNo}
                                </td>
                                <td className="py-2.5 px-3 text-red-700 font-medium tabular-nums whitespace-nowrap">
                                  {new Date(bill.dueDate).toLocaleDateString("en-IN")}
                                </td>
                                <td className="py-2.5 px-3 text-right font-bold text-red-700 tabular-nums whitespace-nowrap">
                                  {formatCurrency(balanceDue)}
                                </td>
                                <td className="py-2.5 px-3 text-right">
                                  <Link
                                    href={`/bills/${bill.id}`}
                                    className="inline-flex min-h-[36px] items-center gap-1 rounded-lg bg-red-50 border border-red-200 px-2.5 py-1 text-xs font-semibold text-red-700 hover:bg-red-700 hover:text-white transition-colors"
                                  >
                                    <span>Pay bill</span>
                                    <ArrowRight className="h-3.5 w-3.5" />
                                  </Link>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>

                    {/* Mobile Stacked List */}
                    <div className="space-y-2 mt-3 sm:hidden">
                      {overdueList.map((bill) => (
                        <Link
                          key={bill.id}
                          href={`/bills/${bill.id}`}
                          className="block rounded-lg border border-slate-200 border-l-4 border-l-red-600 bg-white p-3 hover:bg-slate-50 transition-colors focus-ring"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="min-w-0">
                              <p className="text-sm font-semibold text-slate-900 truncate">{bill.vendor.name}</p>
                              <p className="text-xs text-slate-500 tabular-nums mt-0.5">
                                {bill.billNo} · Due {new Date(bill.dueDate).toLocaleDateString("en-IN")}
                              </p>
                            </div>
                            <p className="text-sm font-bold text-red-700 tabular-nums shrink-0">
                              {formatCurrency(bill.amount - bill.paidAmount)}
                            </p>
                          </div>
                        </Link>
                      ))}
                    </div>

                    <div className="mt-3 pt-2.5 border-t border-slate-200 flex items-center justify-between text-xs text-slate-500 bg-slate-50 px-3 py-2 rounded-lg">
                      <span>Showing {overdueList.length} monitored overdue bill{overdueList.length === 1 ? "" : "s"}</span>
                      <span className="font-bold text-slate-900 tabular-nums">
                        Subtotal: {formatCurrency(overdueList.reduce((acc, b) => acc + (b.amount - b.paidAmount), 0))}
                      </span>
                    </div>
                  </>
                )}
              </CardContent>
            </Card>
          )}

          {/* Recent Payments Main View (when Recent Payments sub-tab is active) */}
          {activeSubView === "payments" && (
            <Card>
              <CardContent className="p-4">
                <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-200">
                  <h2 className="text-sm font-bold text-slate-900">Recent Vendor Payments</h2>
                  <Link href="/payments/new" className="text-xs font-semibold text-red-700 hover:underline">
                    + Record Payment
                  </Link>
                </div>
                {recentPayments.length === 0 ? (
                  <p className="py-8 text-center text-xs text-slate-400">No recent payments recorded.</p>
                ) : (
                  <div className="divide-y divide-slate-200 mt-1">
                    {recentPayments.map((payment) => (
                      <div key={payment.id} className="py-3 flex items-center justify-between gap-3">
                        <div className="min-w-0">
                          <p className="text-sm font-semibold text-slate-900 truncate">{payment.vendor.name}</p>
                          <p className="text-xs text-slate-500 tabular-nums">
                            {payment.bill?.billNo || "Advance"} · {new Date(payment.paymentDate).toLocaleDateString("en-IN")}
                          </p>
                        </div>
                        <p className="text-sm font-bold text-green-700 tabular-nums shrink-0">
                          {formatCurrency(payment.amount)}
                        </p>
                      </div>
                    ))}
                  </div>
                )}
              </CardContent>
            </Card>
          )}
        </div>

        {/* Right 4 Columns: Recent Payments Rail + Full Accounts & Ledger Quick Links */}
        <div className="lg:col-span-4 space-y-4">
          {recentPayments.length > 0 && activeSubView !== "payments" && (
            <Card>
              <CardContent className="p-4">
                <div className="flex items-center justify-between pb-2.5 mb-2 border-b border-slate-200">
                  <div className="flex items-center gap-1.5">
                    <CheckCircle2 className="h-4 w-4 text-green-700" />
                    <h2 className="text-sm font-bold text-slate-900">Recent Payments</h2>
                  </div>
                  <button
                    type="button"
                    onClick={() => setActiveSubView("payments")}
                    className="text-xs font-semibold text-red-700 hover:underline"
                  >
                    View All
                  </button>
                </div>
                <div className="space-y-2">
                  {recentPayments.slice(0, 5).map((payment) => (
                    <div
                      key={payment.id}
                      className="p-2.5 rounded-lg bg-slate-50 border border-slate-200/80 flex items-center justify-between gap-2"
                    >
                      <div className="min-w-0">
                        <p className="text-xs font-semibold text-slate-900 truncate">{payment.vendor.name}</p>
                        <p className="text-[11px] text-slate-500 font-mono tabular-nums">
                          {payment.bill?.billNo || "Advance"} · {new Date(payment.paymentDate).toLocaleDateString("en-IN")}
                        </p>
                      </div>
                      <span className="text-xs font-bold text-green-700 tabular-nums shrink-0">
                        {formatCurrency(payment.amount)}
                      </span>
                    </div>
                  ))}
                </div>
              </CardContent>
            </Card>
          )}

          {/* Accounts & Ledger Directory */}
          <Card>
            <CardContent className="p-4">
              <div className="flex items-center justify-between gap-3 pb-2.5 mb-2 border-b border-slate-200">
                <h2 className="text-sm font-bold text-slate-900">Ledger &amp; Compliance Modules</h2>
                <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 shrink-0">Directory</span>
              </div>
              <div className="divide-y divide-slate-100">
                {quickLinks.map((link) => {
                  const Icon = link.icon;
                  return (
                    <Link
                      key={link.href}
                      href={link.href}
                      className="flex min-h-[44px] items-center gap-3 px-2 py-2.5 rounded-md hover:bg-slate-50 transition-colors group focus-ring"
                    >
                      <span className="h-8 w-8 rounded-md bg-slate-100 text-slate-600 group-hover:bg-[#185ad8] group-hover:text-white transition-colors inline-flex items-center justify-center shrink-0">
                        <Icon className="h-4 w-4" />
                      </span>
                      <span className="flex-1 text-xs sm:text-sm font-medium text-slate-800 group-hover:text-slate-900">
                        {link.label}
                      </span>
                      {link.count !== undefined && (
                        <span className="text-[11px] font-semibold bg-slate-100 text-slate-700 px-2 py-0.5 rounded-full tabular-nums">
                          {link.count}
                        </span>
                      )}
                      <ChevronRight className="h-4 w-4 text-slate-400 group-hover:translate-x-0.5 transition-transform shrink-0" />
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

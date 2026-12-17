"use client";

import { Suspense, useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import {
  AlertTriangle,
  CheckCircle2,
  Cloud,
  CreditCard,
  HandCoins,
  IndianRupee,
  Loader2,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Wallet,
} from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { WorkbenchHeader, KpiTile } from "@/components/ui/workbench";
import { ErrorBanner } from "@/components/ui/error-banner";
import { SkeletonDashboard } from "@/components/ui/skeleton";
import { ReconciliationPendingBanner } from "@/components/accounts/reconciliation-pending-banner";
import { usePermissions } from "@/lib/use-permissions";
import { apiFetch, apiTry } from "@/lib/api-client";
import { createLogger } from "@/lib/logger";
import type { PayablesSnapshot } from "@/lib/accounts/payables-engine";
import type { VendorReconciliationMatrix } from "@/lib/accounts/vendor-reconciliation";
import type { LegalEntityCode } from "@/lib/accounts/entity-scope";
import {
  VendorReconciliationPanel,
  type ReconFilterKey,
} from "@/components/accounts/vendor-reconciliation-panel";

const log = createLogger("accounts:payables");

function fmtInr(n: number) {
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 0,
  }).format(n || 0);
}

type TabKey = "vendor-recon" | "aging" | "unallocated" | "advances" | "zoho-sync";

interface PaymentRow {
  id: string;
  vendorId: string;
  amount: number;
  unallocatedAmount: number;
  isAdvance: boolean;
  cdDiscountAmount: number;
  paymentMode: string;
  paymentDate: string;
  referenceNo: string | null;
  notes: string | null;
  vendor: { id: string; name: string; code: string };
  allocations?: Array<{ bill: { id: string; billNo: string }; amount: number }>;
}

interface OpenBillOption {
  id: string;
  vendorId: string;
  billNo: string;
  effectiveBalance: number;
  dueDate: string;
}

interface ZohoSyncPreviewData {
  connected: boolean;
  executionMode: string;
  isStagingMock: boolean;
  notice: string;
  counts?: {
    zohoBills: number;
    bchBills: number;
    zohoPayments: number;
    bchPayments: number;
    zohoCredits: number;
    bchCredits: number;
  };
  missingInBchOps: {
    bills: Array<{
      zohoBillId: string;
      billNo: string;
      vendorName: string;
      date: string;
      dueDate: string;
      total: number;
      balance: number;
      status: string;
    }>;
    payments: Array<{
      zohoPaymentId: string;
      paymentNumber: string;
      vendorName: string;
      date: string;
      paymentMode: string;
      referenceNo: string;
      amount: number;
    }>;
    credits: Array<{
      zohoCreditId: string;
      creditNoteNo: string;
      vendorName: string;
      date: string;
      amount: number;
    }>;
  };
  onlyInBchOps?: {
    bills?: Array<{ id: string; billNo: string; vendorName: string; amount: number; status: string }>;
  };
  syncLogs: Array<{
    id: string;
    syncType: string;
    status: string;
    totalItems: number;
    synced: number;
    failed: number;
    errors: string | null;
    startedAt: string;
  }>;
}

export default function PayablesPage() {
  return (
    <Suspense fallback={<SkeletonDashboard />}>
      <PayablesScreen />
    </Suspense>
  );
}

function parsePayablesTab(rawTab: string | null): TabKey {
  return rawTab === "aging" ||
    rawTab === "unallocated" ||
    rawTab === "advances" ||
    rawTab === "zoho-sync" ||
    rawTab === "vendor-recon"
    ? rawTab
    : "vendor-recon";
}

function parseEntityParam(rawEntity: string | null): "ALL" | LegalEntityCode {
  return rawEntity === "BCH" || rawEntity === "BCC" ? rawEntity : "ALL";
}

function parseReconFilterParam(rawFilter: string | null): ReconFilterKey {
  if (
    rawFilter === "missing-ledger" ||
    rawFilter === "unmatched-debits" ||
    rawFilter === "unmatched"
  ) {
    return "missing-ledger";
  }
  return rawFilter === "payable" ||
    rawFilter === "advances" ||
    rawFilter === "settled" ||
    rawFilter === "issues" ||
    rawFilter === "unrecorded-refs" ||
    rawFilter === "flagged-manual"
    ? rawFilter
    : "all";
}

function PayablesScreen() {
  const searchParams = useSearchParams();
  const { canView, canEdit, canFetch, loading: permsLoading } = usePermissions();

  const canAccess = canView("payables") || canView("bills") || canView("accounts");
  const mayEdit = canEdit("bills");
  const maySyncZoho = canFetch("bills");

  const [tab, setTabState] = useState<TabKey>(() => parsePayablesTab(searchParams.get("tab")));
  const [entityFilter, setEntityState] = useState<"ALL" | LegalEntityCode>(() =>
    parseEntityParam(searchParams.get("entity"))
  );
  const [reconFilter, setReconFilterState] = useState<ReconFilterKey>(() =>
    parseReconFilterParam(searchParams.get("filter"))
  );

  useEffect(() => {
    setTabState(parsePayablesTab(searchParams.get("tab")));
    setEntityState(parseEntityParam(searchParams.get("entity")));
    setReconFilterState(parseReconFilterParam(searchParams.get("filter")));
  }, [searchParams]);

  const syncHistoryQuery = (patch: Record<string, string | null>) => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    for (const [k, v] of Object.entries(patch)) {
      if (!v || v === "ALL" || v === "all") params.delete(k);
      else params.set(k, v);
    }
    const qs = params.toString();
    window.history.replaceState(
      null,
      "",
      qs ? `/accounts/payables?${qs}` : "/accounts/payables"
    );
  };

  const setTab = (next: TabKey) => {
    setTabState(next);
    syncHistoryQuery({ tab: next === "vendor-recon" ? null : next });
  };

  const handleEntityChange = (next: "ALL" | LegalEntityCode) => {
    setEntityState(next);
    syncHistoryQuery({ entity: next });
  };

  const handleReconFilterChange = (next: ReconFilterKey) => {
    setReconFilterState(next);
    syncHistoryQuery({ filter: next });
  };

  const [snapshot, setSnapshot] = useState<PayablesSnapshot | null>(null);
  const [reconMatrix, setReconMatrix] = useState<VendorReconciliationMatrix | null>(null);
  const [payments, setPayments] = useState<PaymentRow[]>([]);
  const [openBills, setOpenBills] = useState<OpenBillOption[]>([]);
  const [zohoPreview, setZohoPreview] = useState<ZohoSyncPreviewData | null>(null);
  const [loading, setLoading] = useState(true);
  const [zohoLoading, setZohoLoading] = useState(false);
  const [syncingZoho, setSyncingZoho] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [flash, setFlash] = useState<string | null>(null);

  // Allocate & Reverse modal state
  const [allocatingPayment, setAllocatingPayment] = useState<PaymentRow | null>(null);
  const [targetBillId, setTargetBillId] = useState("");
  const [allocAmount, setAllocAmount] = useState("");
  const [reversingPayment, setReversingPayment] = useState<PaymentRow | null>(null);
  const [reverseReason, setReverseReason] = useState("");
  const [submitting, setSubmitting] = useState(false);

  // Zoho selection sets
  const [selBills, setSelBills] = useState<Set<string>>(new Set());
  const [selPays, setSelPays] = useState<Set<string>>(new Set());
  const [selCredits, setSelCredits] = useState<Set<string>>(new Set());

  const loadCore = useCallback(async () => {
    setLoading(true);
    const [sumRes, payRes, billRes, reconRes] = await Promise.all([
      apiTry<{ snapshot: PayablesSnapshot }>("/api/accounts/summary"),
      apiTry<PaymentRow[]>("/api/payments?limit=200"),
      apiTry<OpenBillOption[]>("/api/bills?limit=200"),
      apiTry<VendorReconciliationMatrix>("/api/accounts/vendor-reconciliation"),
    ]);
    if (sumRes.error || !sumRes.data) {
      setError(sumRes.error || "Failed to load payables snapshot");
    } else {
      setError(null);
      setSnapshot(sumRes.data.snapshot);
    }
    if (payRes.data) setPayments(payRes.data);
    if (billRes.data) {
      setOpenBills(billRes.data.filter((b) => (b.effectiveBalance || 0) > 0));
    }
    if (reconRes.data) {
      setReconMatrix(reconRes.data);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    if (!permsLoading && canAccess) {
      void loadCore();
    } else if (!permsLoading) {
      setLoading(false);
    }
  }, [permsLoading, canAccess, loadCore]);

  const loadZohoDiff = useCallback(async () => {
    if (!maySyncZoho) return;
    setZohoLoading(true);
    const { data, error: err } = await apiTry<ZohoSyncPreviewData>("/api/zoho/payables-sync");
    if (err || !data) {
      log.warn("zoho sync preview failed", { error: err });
      setError(err || "Could not load Zoho reconciliation preview");
    } else {
      setZohoPreview(data);
      setSelBills(new Set(data.missingInBchOps.bills.map((b) => b.zohoBillId)));
      setSelPays(new Set(data.missingInBchOps.payments.map((p) => p.zohoPaymentId)));
      setSelCredits(new Set(data.missingInBchOps.credits.map((c) => c.zohoCreditId)));
    }
    setZohoLoading(false);
  }, [maySyncZoho]);

  useEffect(() => {
    if (tab === "zoho-sync" && maySyncZoho && !zohoPreview && !zohoLoading) {
      void loadZohoDiff();
    }
  }, [tab, maySyncZoho, zohoPreview, zohoLoading, loadZohoDiff]);

  const handleAllocateSubmit = async () => {
    if (!allocatingPayment || !targetBillId) return;
    const amt = parseFloat(allocAmount);
    if (!amt || amt <= 0) return;
    setSubmitting(true);
    setError(null);
    try {
      await apiFetch(`/api/payments/${allocatingPayment.id}/allocate`, {
        method: "POST",
        json: { allocations: [{ billId: targetBillId, amount: amt }] },
      });
      setFlash(`Allocated ${fmtInr(amt)} to supplier bill.`);
      setAllocatingPayment(null);
      setTargetBillId("");
      setAllocAmount("");
      await loadCore();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Allocation failed");
    } finally {
      setSubmitting(false);
    }
  };

  const handleReverseSubmit = async () => {
    if (!reversingPayment || reverseReason.trim().length < 3) return;
    setSubmitting(true);
    setError(null);
    try {
      await apiFetch(`/api/payments/${reversingPayment.id}/reverse`, {
        method: "POST",
        json: { reason: reverseReason.trim() },
      });
      setFlash(`Reversed payment of ${fmtInr(reversingPayment.amount)} and restored bill balances.`);
      setReversingPayment(null);
      setReverseReason("");
      await loadCore();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Reversal failed");
    } finally {
      setSubmitting(false);
    }
  };

  const handleImportZohoSelected = async () => {
    setSyncingZoho(true);
    setError(null);
    try {
      const res = await apiFetch<{
        billsImported: number;
        paymentsImported: number;
        creditsImported: number;
        skipped: number;
        errors: string[];
      }>("/api/zoho/payables-sync", {
        method: "POST",
        json: {
          importBillIds: Array.from(selBills),
          importPaymentIds: Array.from(selPays),
          importCreditIds: Array.from(selCredits),
        },
      });
      setFlash(
        `Zoho incremental sync complete: ${res.billsImported} bills, ${res.paymentsImported} payments, ${res.creditsImported} credits imported (${res.skipped} already synced).`
      );
      if (res.errors.length > 0) {
        setError(`Sync warnings: ${res.errors.join("; ")}`);
      }
      await Promise.all([loadCore(), loadZohoDiff()]);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Zoho sync failed");
    } finally {
      setSyncingZoho(false);
    }
  };

  if (permsLoading || loading) return <SkeletonDashboard />;

  if (!canAccess) {
    return (
      <div className="text-center py-12">
        <p className="text-sm font-medium text-red-600">Access Denied</p>
        <p className="text-xs text-slate-500 mt-1">You do not have permission to view payables.</p>
      </div>
    );
  }

  const unallocatedRows = payments.filter((p) => (p.unallocatedAmount || 0) > 0);
  const advanceRows = payments.filter((p) => p.isAdvance && (p.unallocatedAmount || 0) > 0);

  return (
    <div className="space-y-4">
      <WorkbenchHeader
        backHref="/accounts"
        backLabel="Accounts Dashboard"
        eyebrow="Accounts Payable & Reconciliation"
        title="Payables, Advances & Zoho Sync"
        subtitle="Separated verified vs unverified payables, IST due ageing, vendor advances, and non-destructive Zoho sync."
        actions={
          <div className="flex flex-wrap gap-2">
            <Link href="/accounts/pending-review">
              <Button variant="primary" size="md" className="min-h-[44px] gap-1.5">
                <AlertTriangle className="h-4 w-4" />
                <span>Pending Review</span>
              </Button>
            </Link>
            <Link href="/payments/new">
              <Button variant="outline" size="md" className="min-h-[44px] gap-1.5">
                <CreditCard className="h-4 w-4 text-slate-600" />
                <span>+ Record Payment / Advance</span>
              </Button>
            </Link>
            <Link href="/bills">
              <Button variant="outline" size="md" className="min-h-[44px]">
                All Purchase Bills
              </Button>
            </Link>
          </div>
        }
      />

      {flash && (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-xs font-medium text-emerald-900 flex items-center justify-between">
          <span>{flash}</span>
          <button type="button" onClick={() => setFlash(null)} className="underline ml-2">
            Dismiss
          </button>
        </div>
      )}

      {error && <ErrorBanner message={error} />}

      {snapshot && (
        <ReconciliationPendingBanner
          pending={snapshot.reconciliationPending}
          reasons={snapshot.reconciliationReasons}
          duplicateOpeningFlags={snapshot.duplicateOpeningFlags}
          verifiedOutstanding={snapshot.verifiedOutstanding}
          unverifiedOutstanding={snapshot.unreconciledTotal}
          unverifiedImportedLedgerNet={reconMatrix?.totals.netLedgerClosing}
        />
      )}

      {snapshot && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <KpiTile
            label="Verified Outstanding"
            value={fmtInr(snapshot.verifiedOutstanding)}
            hint={`Verified OB ${fmtInr(snapshot.verifiedOpeningBalances)} + Verified Bills ${fmtInr(snapshot.verifiedBillsBalance)}`}
            icon={<ShieldCheck className="h-4 w-4" />}
            tone="success"
            href="/bills?verified=true"
          />
          <KpiTile
            label="Unverified Balances"
            value={fmtInr(snapshot.unverifiedOutstanding)}
            hint={`Unverified OB ${fmtInr(snapshot.unverifiedOpeningBalances)} + Unverified Bills ${fmtInr(snapshot.unverifiedBillsBalance)}`}
            icon={<AlertTriangle className="h-4 w-4" />}
            tone={snapshot.unverifiedOutstanding > 0 ? "warning" : "neutral"}
            href="/bills?verified=false"
          />
          <KpiTile
            label="Disputed & Credits"
            value={fmtInr(snapshot.disputedOutstanding)}
            hint={`Unapplied Credits/Returns: ${fmtInr(snapshot.unappliedCreditsTotal)}`}
            icon={<IndianRupee className="h-4 w-4" />}
            tone={snapshot.disputedOutstanding > 0 ? "danger" : "neutral"}
            href="/bills?status=DISPUTED"
          />
          <KpiTile
            label="Advances & Suggested Recon"
            value={
              reconMatrix?.totals.advanceVendorsAmount
                ? fmtInr(reconMatrix.totals.advanceVendorsAmount)
                : fmtInr(snapshot.unallocatedPaymentsTotal)
            }
            hint={
              reconMatrix
                ? `${reconMatrix.totals.advanceVendorsCount} ledger advances · Suggested Bank: ${fmtInr(reconMatrix.totals.suggestedBankAmount)} (${reconMatrix.totals.suggestedBankCount})`
                : `Vendor Advances: ${fmtInr(snapshot.vendorAdvancesTotal)}`
            }
            icon={<Wallet className="h-4 w-4" />}
            tone="info"
          />
        </div>
      )}

      {/* Horizontal Scroll Tabs */}
      <div
        role="tablist"
        aria-label="Payables sections"
        className="flex gap-1 overflow-x-auto scrollbar-hide rounded-lg border border-slate-200 bg-white p-1"
      >
        {(
          [
            {
              key: "vendor-recon" as const,
              label: reconMatrix
                ? `Vendor Reconciliation — BCH / BCC (${reconMatrix.totals.ledgerVendorsCount})`
                : "Vendor Reconciliation — BCH / BCC",
            },
            { key: "aging" as const, label: "IST Ageing & Balance Sheet" },
            { key: "unallocated" as const, label: `Unallocated Payments (${unallocatedRows.length})` },
            {
              key: "advances" as const,
              label: reconMatrix?.totals.advanceVendorsCount
                ? `Vendor Advances (${advanceRows.length} books · ${reconMatrix.totals.advanceVendorsCount} ledger)`
                : `Vendor Advances (${advanceRows.length})`,
            },
            ...(maySyncZoho ? [{ key: "zoho-sync" as const, label: "Zoho vs BCH Sync & Diff" }] : []),
          ]
        ).map((t) => {
          const active = tab === t.key;
          return (
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setTab(t.key)}
              className={`flex-none min-h-[44px] px-4 rounded-md text-xs font-semibold whitespace-nowrap transition-colors focus-ring ${
                active ? "bg-[#185ad8] text-white" : "text-slate-600 hover:text-slate-900 hover:bg-slate-100"
              }`}
            >
              {t.label}
            </button>
          );
        })}
      </div>

      {tab === "vendor-recon" && reconMatrix && (
        <VendorReconciliationPanel
          matrix={reconMatrix}
          entityFilter={entityFilter}
          onEntityChange={handleEntityChange}
          statusFilter={reconFilter}
          onStatusChange={handleReconFilterChange}
        />
      )}

      {tab === "aging" && snapshot && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
          <Link href="/bills?aging=current" className="block focus-ring rounded-xl">
            <Card className="hover:border-slate-400">
              <CardContent className="p-4">
                <p className="text-xs font-semibold text-slate-500">Current (Not Overdue)</p>
                <p className="text-xl font-bold text-slate-900 tabular-nums mt-1">
                  {fmtInr(snapshot.agingBuckets.current.amount)}
                </p>
                <p className="text-xs text-slate-500 mt-1">
                  {snapshot.agingBuckets.current.count} bills ({snapshot.dueTodayCount} due today)
                </p>
              </CardContent>
            </Card>
          </Link>
          <Link href="/bills?aging=0-30" className="block focus-ring rounded-xl">
            <Card className="border-amber-200 hover:border-amber-400">
              <CardContent className="p-4">
                <p className="text-xs font-semibold text-amber-800">1–30 Days Overdue</p>
                <p className="text-xl font-bold text-amber-900 tabular-nums mt-1">
                  {fmtInr(snapshot.agingBuckets.days30.amount)}
                </p>
                <p className="text-xs text-amber-700 mt-1">{snapshot.agingBuckets.days30.count} bills</p>
              </CardContent>
            </Card>
          </Link>
          <Link href="/bills?aging=30-60" className="block focus-ring rounded-xl">
            <Card className="border-orange-200 hover:border-orange-400">
              <CardContent className="p-4">
                <p className="text-xs font-semibold text-orange-800">31–60 Days Overdue</p>
                <p className="text-xl font-bold text-orange-900 tabular-nums mt-1">
                  {fmtInr(snapshot.agingBuckets.days60.amount)}
                </p>
                <p className="text-xs text-orange-700 mt-1">{snapshot.agingBuckets.days60.count} bills</p>
              </CardContent>
            </Card>
          </Link>
          <Link href="/bills?aging=60+" className="block focus-ring rounded-xl">
            <Card className="border-red-200 hover:border-red-400">
              <CardContent className="p-4">
                <p className="text-xs font-semibold text-red-800">61–90 Days Overdue</p>
                <p className="text-xl font-bold text-red-900 tabular-nums mt-1">
                  {fmtInr(snapshot.agingBuckets.days61to90.amount)}
                </p>
                <p className="text-xs text-red-700 mt-1">{snapshot.agingBuckets.days61to90.count} bills</p>
              </CardContent>
            </Card>
          </Link>
          <Link href="/bills?aging=60+" className="block focus-ring rounded-xl">
            <Card className="border-red-300 bg-red-50/40 hover:border-red-500">
              <CardContent className="p-4">
                <p className="text-xs font-semibold text-red-900">90+ Days Overdue</p>
                <p className="text-xl font-bold text-red-950 tabular-nums mt-1">
                  {fmtInr(snapshot.agingBuckets.over90.amount)}
                </p>
                <p className="text-xs text-red-800 mt-1">{snapshot.agingBuckets.over90.count} bills</p>
              </CardContent>
            </Card>
          </Link>
        </div>
      )}

      {(tab === "unallocated" || tab === "advances") && (
        <Card>
          <CardContent className="p-4">
            <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-200">
              <div>
                <h2 className="text-sm font-bold text-slate-900">
                  {tab === "advances" ? "Open Vendor Advances" : "Unallocated Vendor Payments"}
                </h2>
                <p className="text-xs text-slate-500">
                  Allocate open credit balances against supplier invoices or reverse erroneous entries atomically.
                </p>
              </div>
              <HandCoins className="h-5 w-5 text-[#185ad8]" aria-hidden="true" />
            </div>

            {(tab === "advances" ? advanceRows : unallocatedRows).length === 0 ? (
              <div className="py-10 text-center text-xs text-slate-500">
                No {tab === "advances" ? "open vendor advances" : "unallocated vendor payments"} right now.
              </div>
            ) : (
              <div className="divide-y divide-slate-100">
                {(tab === "advances" ? advanceRows : unallocatedRows).map((p) => (
                  <div
                    key={p.id}
                    className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs"
                  >
                    <div>
                      <Link
                        href={`/vendors/${p.vendor.id}?tab=payments`}
                        className="font-bold text-slate-900 hover:underline"
                      >
                        {p.vendor.name}
                      </Link>
                      <p className="text-slate-500 mt-0.5">
                        {new Date(p.paymentDate).toLocaleDateString("en-IN")} · {p.paymentMode}
                        {p.referenceNo ? ` · Ref: ${p.referenceNo}` : ""}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="rounded-md bg-blue-50 border border-blue-200 px-2.5 py-1 font-bold text-blue-900 tabular-nums">
                        Available: {fmtInr(p.unallocatedAmount)} / {fmtInr(p.amount)}
                      </span>
                      {mayEdit && (
                        <>
                          <Button
                            size="sm"
                            variant="primary"
                            className="min-h-[38px]"
                            onClick={() => {
                              setAllocatingPayment(p);
                              setAllocAmount(String(p.unallocatedAmount));
                              setTargetBillId("");
                            }}
                          >
                            Allocate to Bill
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            className="min-h-[38px] text-red-700 border-red-200 hover:bg-red-50"
                            onClick={() => {
                              setReversingPayment(p);
                              setReverseReason("");
                            }}
                          >
                            <RotateCcw className="h-3.5 w-3.5 mr-1" /> Reverse
                          </Button>
                        </>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {tab === "zoho-sync" && maySyncZoho && (
        <Card>
          <CardContent className="p-4 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-200">
              <div>
                <h2 className="text-sm font-bold text-slate-900">
                  Zoho Books vs BCH Ops — Non-Destructive Incremental Sync
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Preview records missing in BCH Ops before importing. Existing bills, GRNs, and payment allocations are never deleted.
                </p>
              </div>
              <Button
                size="sm"
                variant="outline"
                onClick={() => void loadZohoDiff()}
                disabled={zohoLoading}
                className="min-h-[40px] gap-1.5"
              >
                {zohoLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
                <span>Refresh Diff Preview</span>
              </Button>
            </div>

            {zohoLoading ? (
              <div className="py-10 text-center text-xs text-slate-500">
                <Loader2 className="h-5 w-5 animate-spin mx-auto mb-2" />
                Comparing BCH Ops against Zoho Books...
              </div>
            ) : zohoPreview ? (
              <div className="space-y-4">
                <div className="rounded-lg border border-blue-200 bg-blue-50 p-3 text-xs text-blue-900">
                  <p className="font-semibold">
                    Mode: {zohoPreview.executionMode.toUpperCase()} {zohoPreview.isStagingMock ? "(Isolated Staging Mock)" : ""}
                  </p>
                  <p className="mt-0.5">{zohoPreview.notice}</p>
                </div>

                {zohoPreview.counts && (
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-xs">
                    <div className="rounded-lg border border-slate-200 p-3">
                      <p className="text-slate-500 font-semibold">Purchase Bills</p>
                      <p className="text-base font-bold text-slate-900 mt-0.5 tabular-nums">
                        BCH: {zohoPreview.counts.bchBills} · Zoho: {zohoPreview.counts.zohoBills}
                      </p>
                      <p className="text-amber-700 font-medium mt-0.5">
                        {zohoPreview.missingInBchOps.bills.length} missing in BCH Ops
                      </p>
                    </div>
                    <div className="rounded-lg border border-slate-200 p-3">
                      <p className="text-slate-500 font-semibold">Vendor Payments</p>
                      <p className="text-base font-bold text-slate-900 mt-0.5 tabular-nums">
                        BCH: {zohoPreview.counts.bchPayments} · Zoho: {zohoPreview.counts.zohoPayments}
                      </p>
                      <p className="text-amber-700 font-medium mt-0.5">
                        {zohoPreview.missingInBchOps.payments.length} missing in BCH Ops
                      </p>
                    </div>
                    <div className="rounded-lg border border-slate-200 p-3">
                      <p className="text-slate-500 font-semibold">Vendor Credit Notes</p>
                      <p className="text-base font-bold text-slate-900 mt-0.5 tabular-nums">
                        BCH: {zohoPreview.counts.bchCredits} · Zoho: {zohoPreview.counts.zohoCredits}
                      </p>
                      <p className="text-amber-700 font-medium mt-0.5">
                        {zohoPreview.missingInBchOps.credits.length} missing in BCH Ops
                      </p>
                    </div>
                  </div>
                )}

                {(zohoPreview.missingInBchOps.bills.length > 0 ||
                  zohoPreview.missingInBchOps.payments.length > 0 ||
                  zohoPreview.missingInBchOps.credits.length > 0) && (
                  <div className="space-y-3">
                    {zohoPreview.missingInBchOps.bills.length > 0 && (
                      <div className="rounded-lg border border-slate-200 p-3">
                        <h3 className="text-xs font-bold text-slate-900 mb-2">
                          Zoho Bills Missing in BCH Ops ({zohoPreview.missingInBchOps.bills.length})
                        </h3>
                        <div className="space-y-1.5 max-h-48 overflow-y-auto text-xs">
                          {zohoPreview.missingInBchOps.bills.map((b) => (
                            <label key={b.zohoBillId} className="flex items-center justify-between gap-2 py-1">
                              <span className="flex items-center gap-2">
                                <input
                                  type="checkbox"
                                  checked={selBills.has(b.zohoBillId)}
                                  onChange={() =>
                                    setSelBills((prev) => {
                                      const n = new Set(prev);
                                      if (n.has(b.zohoBillId)) n.delete(b.zohoBillId);
                                      else n.add(b.zohoBillId);
                                      return n;
                                    })
                                  }
                                />
                                <span className="font-mono font-semibold">{b.billNo}</span>
                                <span className="text-slate-600">{b.vendorName}</span>
                              </span>
                              <span className="font-bold tabular-nums">{fmtInr(b.total)}</span>
                            </label>
                          ))}
                        </div>
                      </div>
                    )}

                    {zohoPreview.missingInBchOps.payments.length > 0 && (
                      <div className="rounded-lg border border-slate-200 p-3">
                        <h3 className="text-xs font-bold text-slate-900 mb-2">
                          Zoho Vendor Payments Missing in BCH Ops ({zohoPreview.missingInBchOps.payments.length})
                        </h3>
                        <div className="space-y-1.5 max-h-48 overflow-y-auto text-xs">
                          {zohoPreview.missingInBchOps.payments.map((p) => (
                            <label key={p.zohoPaymentId} className="flex items-center justify-between gap-2 py-1">
                              <span className="flex items-center gap-2">
                                <input
                                  type="checkbox"
                                  checked={selPays.has(p.zohoPaymentId)}
                                  onChange={() =>
                                    setSelPays((prev) => {
                                      const n = new Set(prev);
                                      if (n.has(p.zohoPaymentId)) n.delete(p.zohoPaymentId);
                                      else n.add(p.zohoPaymentId);
                                      return n;
                                    })
                                  }
                                />
                                <span className="font-mono font-semibold">{p.referenceNo}</span>
                                <span className="text-slate-600">{p.vendorName} ({p.date})</span>
                              </span>
                              <span className="font-bold text-emerald-700 tabular-nums">{fmtInr(p.amount)}</span>
                            </label>
                          ))}
                        </div>
                      </div>
                    )}

                    {zohoPreview.missingInBchOps.credits.length > 0 && (
                      <div className="rounded-lg border border-slate-200 p-3">
                        <h3 className="text-xs font-bold text-slate-900 mb-2">
                          Zoho Vendor Credit Notes Missing in BCH Ops ({zohoPreview.missingInBchOps.credits.length})
                        </h3>
                        <div className="space-y-1.5 max-h-48 overflow-y-auto text-xs">
                          {zohoPreview.missingInBchOps.credits.map((c) => (
                            <label key={c.zohoCreditId} className="flex items-center justify-between gap-2 py-1">
                              <span className="flex items-center gap-2">
                                <input
                                  type="checkbox"
                                  checked={selCredits.has(c.zohoCreditId)}
                                  onChange={() =>
                                    setSelCredits((prev) => {
                                      const n = new Set(prev);
                                      if (n.has(c.zohoCreditId)) n.delete(c.zohoCreditId);
                                      else n.add(c.zohoCreditId);
                                      return n;
                                    })
                                  }
                                />
                                <span className="font-mono font-semibold">{c.creditNoteNo}</span>
                                <span className="text-slate-600">{c.vendorName} ({c.date})</span>
                              </span>
                              <span className="font-bold text-blue-700 tabular-nums">{fmtInr(c.amount)}</span>
                            </label>
                          ))}
                        </div>
                      </div>
                    )}

                    <Button
                      variant="primary"
                      size="md"
                      className="min-h-[44px] gap-2"
                      disabled={
                        syncingZoho ||
                        (selBills.size === 0 && selPays.size === 0 && selCredits.size === 0)
                      }
                      onClick={() => void handleImportZohoSelected()}
                    >
                      {syncingZoho ? <Loader2 className="h-4 w-4 animate-spin" /> : <Cloud className="h-4 w-4" />}
                      <span>
                        Import Selected ({selBills.size} Bills, {selPays.size} Payments, {selCredits.size} Credits)
                      </span>
                    </Button>
                  </div>
                )}

                {zohoPreview.syncLogs.length > 0 && (
                  <div className="pt-2 border-t border-slate-200">
                    <h3 className="text-xs font-bold text-slate-900 mb-2">Recent Sync History</h3>
                    <div className="space-y-1.5 text-xs">
                      {zohoPreview.syncLogs.slice(0, 6).map((l) => (
                        <div
                          key={l.id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-slate-50 px-3 py-2"
                        >
                          <div>
                            <span className="font-semibold text-slate-800">{l.syncType}</span>
                            <span className="text-slate-500 ml-2">
                              {new Date(l.startedAt).toLocaleString("en-IN")}
                            </span>
                            {l.errors && <p className="text-red-600 text-[11px] mt-0.5">{l.errors}</p>}
                          </div>
                          <div className="flex items-center gap-2">
                            <Badge
                              variant={
                                l.status === "success"
                                  ? "success"
                                  : l.status === "failed"
                                    ? "danger"
                                    : "warning"
                              }
                            >
                              {l.status} ({l.synced}/{l.totalItems})
                            </Badge>
                            {l.failed > 0 && (
                              <Button
                                size="sm"
                                variant="outline"
                                className="min-h-[32px]"
                                onClick={() => void loadZohoDiff()}
                              >
                                Retry
                              </Button>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            ) : null}
          </CardContent>
        </Card>
      )}

      {/* Allocate Modal */}
      {allocatingPayment && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-xl bg-white p-5 shadow-xl space-y-3">
            <h3 className="text-sm font-bold text-slate-900">
              Allocate Advance / Unallocated Payment — {allocatingPayment.vendor.name}
            </h3>
            <p className="text-xs text-slate-600">
              Available unallocated balance: <strong>{fmtInr(allocatingPayment.unallocatedAmount)}</strong>
            </p>
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">Select Unpaid Bill</label>
              <select
                value={targetBillId}
                onChange={(e) => {
                  setTargetBillId(e.target.value);
                  const b = openBills.find((x) => x.id === e.target.value);
                  if (b) {
                    setAllocAmount(String(Math.min(allocatingPayment.unallocatedAmount, b.effectiveBalance)));
                  }
                }}
                className="w-full min-h-[42px] rounded-lg border border-slate-300 px-3 text-xs"
              >
                <option value="">Choose bill...</option>
                {openBills
                  .filter((b) => b.vendorId === allocatingPayment.vendorId)
                  .map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.billNo} — Open: {fmtInr(b.effectiveBalance)} (Due {new Date(b.dueDate).toLocaleDateString("en-IN")})
                    </option>
                  ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">Amount to Allocate (₹)</label>
              <input
                type="number"
                min="0.01"
                step="0.01"
                max={allocatingPayment.unallocatedAmount}
                value={allocAmount}
                onChange={(e) => setAllocAmount(e.target.value)}
                className="w-full min-h-[42px] rounded-lg border border-slate-300 px-3 text-xs font-bold tabular-nums"
              />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <Button variant="outline" size="sm" onClick={() => setAllocatingPayment(null)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={submitting || !targetBillId}
                onClick={() => void handleAllocateSubmit()}
              >
                {submitting ? "Allocating..." : "Confirm Allocation"}
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Reverse Modal */}
      {reversingPayment && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-xl bg-white p-5 shadow-xl space-y-3">
            <h3 className="text-sm font-bold text-red-700">
              Reverse Vendor Payment — {reversingPayment.vendor.name} ({fmtInr(reversingPayment.amount)})
            </h3>
            <p className="text-xs text-slate-600">
              Reversing restores unpaid balances on any settled bills and re-opens linked bank statement lines.
            </p>
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Audit Reason for Reversal *
              </label>
              <input
                type="text"
                placeholder="e.g. Wrong vendor selected / cheque returned"
                value={reverseReason}
                onChange={(e) => setReverseReason(e.target.value)}
                className="w-full min-h-[42px] rounded-lg border border-slate-300 px-3 text-xs"
              />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <Button variant="outline" size="sm" onClick={() => setReversingPayment(null)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                size="sm"
                className="bg-red-600 hover:bg-red-700"
                disabled={submitting || reverseReason.trim().length < 3}
                onClick={() => void handleReverseSubmit()}
              >
                {submitting ? "Reversing..." : "Confirm Reversal"}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

"use client";

import { Suspense, useState, useEffect, useCallback, use } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  Phone,
  MessageSquare,
  Check,
  Loader2,
  Power,
  BookOpen,
  FileSpreadsheet,
  FileDown,
  Plus,
  RotateCcw,
  ShieldCheck,
  ShieldAlert,
  Upload,
  CreditCard,
  AlertTriangle,
  FileText,
} from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { WorkbenchHeader, KpiTile } from "@/components/ui/workbench";
import { SkeletonList } from "@/components/ui/skeleton";
import { ErrorBanner } from "@/components/ui/error-banner";
import { ReconciliationPendingBanner } from "@/components/accounts/reconciliation-pending-banner";
import type { DuplicateOpeningFlag } from "@/lib/accounts/payables-engine";
import type { Vendor, PurchaseOrder, VendorBill, VendorCredit } from "@/types";
import { usePermissions } from "@/lib/use-permissions";
import { apiFetch, apiTry } from "@/lib/api-client";
import { exportToExcel, exportToPDF, type ExportColumn } from "@/lib/export";
import { createLogger } from "@/lib/logger";
import { VendorBrands } from "./_components/vendor-brands";
import { VendorContact } from "./_components/vendor-contact";

const log = createLogger("vendors:detail");

function formatCurrency(amount: number) {
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 0,
  }).format(amount);
}

interface CanonicalLedgerEntry {
  id: string;
  date: string;
  type: "BILL" | "PAYMENT" | "VENDOR_ADVANCE" | "CREDIT_NOTE" | "DEBIT_NOTE" | "PURCHASE_RETURN";
  description: string;
  debit: number;
  credit: number;
  balance: number;
  reference: string | null;
  status: string;
  isVerified: boolean;
  sourceEntity: "VendorBill" | "VendorPayment" | "VendorCredit";
  sourceId: string;
}

interface CanonicalLedgerPayload {
  openingBalance: number;
  openingBalanceVerified: boolean;
  totalBills: number;
  totalPayments: number;
  cashPaymentsOnly: number;
  totalCreditsAndReturns: number;
  currentBalance: number;
  verifiedOutstanding: number;
  unverifiedOutstanding: number;
  disputedOutstanding: number;
  overdueAmount: number;
  overdueBillsCount: number;
  vendorAdvances: number;
  unallocatedPayments: number;
  reconciliationPending: boolean;
  reconciliationReasons: string[];
  duplicateOpeningFlags: DuplicateOpeningFlag[];
  statementReconciliation: {
    theirClaimedClosing: number | null;
    theirBalLabel: string | null;
    ourProfileBal: number | null;
    varianceVsVendorStatement: number | null;
    totalStatementEntries: number;
    unmatchedStatementEntries: number;
    recoverableClaimsCount: number;
    recoverableClaimsAmount: number;
    statementsCount: number;
  };
  entries: CanonicalLedgerEntry[];
  totalEntries: number;
}

interface VendorPaymentRow {
  id: string;
  amount: number;
  cdDiscountAmount: number;
  unallocatedAmount: number;
  isAdvance: boolean;
  paymentMode: string;
  paymentDate: string;
  referenceNo: string | null;
  notes: string | null;
  zohoPaymentId: string | null;
  reversedAt: string | null;
  reversalReason: string | null;
  bill: { id: string; billNo: string } | null;
  allocations: Array<{
    id: string;
    amount: number;
    reversedAt: string | null;
    bill: { id: string; billNo: string };
  }>;
  recordedBy?: { name: string } | null;
}

interface VendorCreditRow extends VendorCredit {
  docType?: string;
  zohoCreditId?: string | null;
  bill?: { id: string; billNo: string } | null;
}

interface VendorStatementRow {
  id: string;
  sourceName: string;
  periodStart: string | null;
  periodEnd: string | null;
  statementDate: string;
  openingBalance: number | null;
  claimedClosing: number | null;
  computedClosing: number | null;
  tieOutStatus: string | null;
  importedBy?: { name: string } | null;
  importBatch?: { id: string; batchNo: string; status: string } | null;
  _count?: { entries: number };
}

interface VendorUploadRow {
  id: string;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  kind: string;
  createdAt: string;
  uploadedBy?: { name: string } | null;
}

interface LedgerGapRow {
  id: string;
  number: string;
  title: string;
  amount: number;
  gapType: string;
  status: string;
}

type VendorBillRow = VendorBill & {
  creditApplied?: number;
  returnApplied?: number;
  isVerified?: boolean;
  zohoBillId?: string | null;
  inboundShipment?: { id: string; shipmentNo: string; status: string } | null;
  payments: Array<{ amount: number }>;
};

type VendorDetail = Vendor & {
  openingBalanceVerified?: boolean;
  openingBalanceFlag?: string | null;
  zohoVendorId?: string | null;
  purchaseOrders: PurchaseOrder[];
  bills: VendorBillRow[];
  credits: VendorCreditRow[];
  payments: VendorPaymentRow[];
  statements: VendorStatementRow[];
  uploads: VendorUploadRow[];
  ledgerGaps?: LedgerGapRow[];
  canonicalLedger?: CanonicalLedgerPayload | null;
  _count?: { issues: number };
};

type VendorTabKey =
  | "overview"
  | "ledger"
  | "bills"
  | "payments"
  | "credits"
  | "statements"
  | "reconciliation"
  | "documents";

const VALID_TABS: VendorTabKey[] = [
  "overview",
  "ledger",
  "bills",
  "payments",
  "credits",
  "statements",
  "reconciliation",
  "documents",
];

function computeBillRemaining(b: VendorBillRow): number {
  const net = b.amount - (b.paidAmount || 0) - (b.creditApplied || 0) - (b.returnApplied || 0);
  return Math.max(0, Math.round(net * 100) / 100);
}

function getTodayIstString(): string {
  const ist = new Date(Date.now() + 5.5 * 3600 * 1000);
  return `${ist.getUTCFullYear()}-${String(ist.getUTCMonth() + 1).padStart(2, "0")}-${String(
    ist.getUTCDate()
  ).padStart(2, "0")}`;
}

function toIstDateStr(iso: string | Date): string {
  const d = typeof iso === "string" ? new Date(iso) : iso;
  const ist = new Date(d.getTime() + 5.5 * 3600 * 1000);
  return `${ist.getUTCFullYear()}-${String(ist.getUTCMonth() + 1).padStart(2, "0")}-${String(
    ist.getUTCDate()
  ).padStart(2, "0")}`;
}

const LEDGER_EXPORT_COLS: ExportColumn[] = [
  { header: "Date", key: "dateFormatted" },
  { header: "Type", key: "type" },
  { header: "Reference", key: "reference" },
  { header: "Description", key: "description" },
  { header: "Debit (₹)", key: "debit" },
  { header: "Credit (₹)", key: "credit" },
  { header: "Balance (₹)", key: "balance" },
  { header: "Verified", key: "verifiedLabel" },
];

export default function VendorDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  return (
    <Suspense fallback={<SkeletonList count={6} type="card" />}>
      <VendorDetailScreen id={id} />
    </Suspense>
  );
}

function VendorDetailScreen({ id }: { id: string }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { canEdit: canEditCheck, canCreate: canCreateCheck, canView, loading: permsLoading } =
    usePermissions();

  const canAccess =
    canView("vendors") || canView("vendor_ledgers") || canView("bills") || canView("payables");
  const canEditVendor = canEditCheck("vendors");
  const canCreateBill = canCreateCheck("bills");
  const canEditBill = canEditCheck("bills");
  const canOpenBrandLedger = canView("brand_ledger");

  const rawTab = searchParams.get("tab") as VendorTabKey | null;
  const activeTab: VendorTabKey =
    rawTab && VALID_TABS.includes(rawTab) ? rawTab : "overview";
  const fromParam = searchParams.get("from");
  const backHref = fromParam && fromParam.startsWith("/") ? fromParam : "/accounts/vendor-ledger";
  const backLabel =
    backHref.startsWith("/vendors")
      ? "Vendors"
      : backHref.startsWith("/accounts/payables")
        ? "Payables"
        : backHref.startsWith("/bills")
          ? "Bills"
          : "Vendor Ledgers";

  const [vendor, setVendor] = useState<VendorDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState("");
  const [flash, setFlash] = useState("");

  // Opening balance / terms / CD inline edit state
  const [editingBalance, setEditingBalance] = useState(false);
  const [balanceValue, setBalanceValue] = useState("");
  const [savingBalance, setSavingBalance] = useState(false);
  const [verifyingOpening, setVerifyingOpening] = useState(false);
  const [editingTerms, setEditingTerms] = useState(false);
  const [termsValue, setTermsValue] = useState("");
  const [savingTerms, setSavingTerms] = useState(false);
  const [editingCd, setEditingCd] = useState(false);
  const [cdDaysValue, setCdDaysValue] = useState("");
  const [cdPctValue, setCdPctValue] = useState("");
  const [savingCd, setSavingCd] = useState(false);

  // Payment allocate / reverse inline state
  const [allocatingPaymentId, setAllocatingPaymentId] = useState<string | null>(null);
  const [allocTargetBillId, setAllocTargetBillId] = useState("");
  const [allocAmount, setAllocAmount] = useState("");
  const [busyPaymentId, setBusyPaymentId] = useState<string | null>(null);

  // Credit Note / Debit Note / Purchase Return form state
  const [showCreditForm, setShowCreditForm] = useState(false);
  const [creditDocType, setCreditDocType] = useState<"CREDIT_NOTE" | "DEBIT_NOTE" | "PURCHASE_RETURN">(
    "CREDIT_NOTE"
  );
  const [creditNo, setCreditNo] = useState("");
  const [creditAmount, setCreditAmount] = useState("");
  const [creditDate, setCreditDate] = useState(() => getTodayIstString());
  const [creditBillId, setCreditBillId] = useState("");
  const [creditReason, setCreditReason] = useState("");
  const [savingCredit, setSavingCredit] = useState(false);

  // Rollback batch state
  const [rollingBackBatchId, setRollingBackBatchId] = useState<string | null>(null);

  const setTab = useCallback(
    (next: VendorTabKey) => {
      const nextParams = new URLSearchParams(searchParams.toString());
      nextParams.set("tab", next);
      router.replace(`/vendors/${id}?${nextParams.toString()}`, { scroll: false });
    },
    [id, router, searchParams]
  );

  const loadVendor = useCallback(async () => {
    setLoadError(null);
    const { data, error } = await apiTry<VendorDetail>(`/api/vendors/${id}`);
    if (error || !data) {
      log.warn("vendor failed to load", { vendorId: id, error });
      setLoadError(error || "Could not load vendor financial profile");
    } else {
      setVendor(data);
    }
    setLoading(false);
  }, [id]);

  useEffect(() => {
    if (!permsLoading && canAccess) {
      void loadVendor();
    } else if (!permsLoading) {
      setLoading(false);
    }
  }, [permsLoading, canAccess, loadVendor]);

  if (permsLoading || loading) {
    return (
      <div className="py-2">
        <SkeletonList count={5} type="card" />
      </div>
    );
  }

  if (!canAccess) {
    return (
      <div className="text-center py-12">
        <p className="text-sm font-semibold text-red-600">Access Denied</p>
        <p className="text-xs text-slate-500 mt-1">
          You do not have permission to view vendor financial records.
        </p>
      </div>
    );
  }

  if (loadError || !vendor) {
    return (
      <div className="space-y-4 py-6">
        <ErrorBanner
          message={loadError || "Vendor not found"}
          onRetry={() => {
            setLoading(true);
            void loadVendor();
          }}
        />
        <Link href={backHref} className="text-sm text-blue-600 hover:underline inline-block">
          ← Back to {backLabel}
        </Link>
      </div>
    );
  }

  const cl = vendor.canonicalLedger;
  const todayIst = getTodayIstString();
  const openVendorBills = vendor.bills.filter(
    (b) => b.status !== "PAID" && b.status !== "VOID" && computeBillRemaining(b) > 0
  );

  const whatsappLink = vendor.whatsappNumber
    ? `https://wa.me/91${vendor.whatsappNumber.replace(/\D/g, "").slice(-10)}`
    : null;

  const activePayments = (vendor.payments || []).filter((p) => !p.reversedAt);
  const currentPathEncoded = encodeURIComponent(
    `/vendors/${id}?${searchParams.toString() || `tab=${activeTab}`}`
  );

  const tabs: Array<{ key: VendorTabKey; label: string }> = [
    { key: "overview", label: "Overview" },
    { key: "ledger", label: `Running Ledger (${cl?.totalEntries ?? 0})` },
    { key: "bills", label: `Purchase Bills (${vendor.bills.length})` },
    { key: "payments", label: `Payments (${vendor.payments?.length ?? 0})` },
    { key: "credits", label: `Credits & Returns (${vendor.credits.length})` },
    { key: "statements", label: `Uploaded Statements (${vendor.statements?.length ?? 0})` },
    { key: "reconciliation", label: "Reconciliation" },
    {
      key: "documents",
      label: `Supporting Docs (${(vendor.uploads?.length ?? 0) + vendor.purchaseOrders.length})`,
    },
  ];

  const handleToggleVerifyOpening = async (verified: boolean) => {
    setVerifyingOpening(true);
    setActionError("");
    try {
      await apiFetch(`/api/vendors/${id}`, {
        method: "PUT",
        json: { openingBalanceVerified: verified },
      });
      setFlash(
        verified
          ? "Apr-1 opening balance marked Verified."
          : "Apr-1 opening balance marked Unverified (Reconciliation Pending)."
      );
      await loadVendor();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Could not update verification status");
    } finally {
      setVerifyingOpening(false);
    }
  };

  const handleReversePayment = async (paymentId: string) => {
    const reason = window.prompt(
      "Enter reason for reversing this vendor payment (restores bill balance & reopens linked bank txn):",
      "Incorrect payment allocation / entry correction"
    );
    if (!reason || reason.trim().length < 3) return;
    setBusyPaymentId(paymentId);
    setActionError("");
    const { error } = await apiTry(`/api/payments/${paymentId}/reverse`, {
      method: "POST",
      json: { reason: reason.trim() },
    });
    setBusyPaymentId(null);
    if (error) {
      setActionError(error);
      return;
    }
    setFlash("Payment reversed and vendor bill balances restored.");
    await loadVendor();
  };

  const handleAllocateAdvance = async (paymentId: string) => {
    const amt = parseFloat(allocAmount);
    if (!allocTargetBillId || isNaN(amt) || amt <= 0) {
      setActionError("Select an open bill and enter a valid positive allocation amount.");
      return;
    }
    setBusyPaymentId(paymentId);
    setActionError("");
    const { error } = await apiTry(`/api/payments/${paymentId}/allocate`, {
      method: "POST",
      json: { billAllocations: [{ billId: allocTargetBillId, amount: amt }] },
    });
    setBusyPaymentId(null);
    if (error) {
      setActionError(error);
      return;
    }
    setAllocatingPaymentId(null);
    setAllocTargetBillId("");
    setAllocAmount("");
    setFlash("Unallocated payment / advance applied to bill.");
    await loadVendor();
  };

  const handleCreateCreditOrReturn = async (e: React.FormEvent) => {
    e.preventDefault();
    const amt = parseFloat(creditAmount);
    if (!creditNo.trim() || isNaN(amt) || amt <= 0) {
      setActionError("Enter document reference number and valid amount.");
      return;
    }
    setSavingCredit(true);
    setActionError("");
    const { error } = await apiTry(`/api/vendors/${id}/credits`, {
      method: "POST",
      json: {
        creditNoteNo: creditNo.trim(),
        docType: creditDocType,
        amount: amt,
        creditDate,
        billId: creditBillId || null,
        reason: creditReason.trim() || undefined,
      },
    });
    setSavingCredit(false);
    if (error) {
      setActionError(error);
      return;
    }
    setShowCreditForm(false);
    setCreditNo("");
    setCreditAmount("");
    setCreditBillId("");
    setCreditReason("");
    setFlash(`${creditDocType.replace(/_/g, " ")} recorded.`);
    await loadVendor();
  };

  const handleRollbackBatch = async (batchId: string, batchNo: string) => {
    if (
      !window.confirm(
        `Roll back import batch ${batchNo}? This removes the imported statement lines without deleting canonical BCH purchase bills or payments.`
      )
    ) {
      return;
    }
    setRollingBackBatchId(batchId);
    setActionError("");
    const { error } = await apiTry(`/api/ledger/bulk-import/${batchId}/rollback`, {
      method: "POST",
      json: { reason: "Rolled back from Vendor Detail screen" },
    });
    setRollingBackBatchId(null);
    if (error) {
      setActionError(error);
      return;
    }
    setFlash(`Import batch ${batchNo} rolled back cleanly.`);
    await loadVendor();
  };

  const handleExportLedger = (format: "excel" | "pdf") => {
    if (!cl) return;
    const rows = [
      {
        dateFormatted: "01 Apr (Opening)",
        type: "OPENING_BALANCE",
        reference: "APR-1",
        description: `Opening Balance (${cl.openingBalanceVerified ? "Verified" : "Unverified"})`,
        debit: cl.openingBalance > 0 ? cl.openingBalance : 0,
        credit: cl.openingBalance < 0 ? Math.abs(cl.openingBalance) : 0,
        balance: cl.openingBalance,
        verifiedLabel: cl.openingBalanceVerified ? "Verified" : "Pending",
      },
      ...cl.entries.map((e) => ({
        dateFormatted: new Date(e.date).toLocaleDateString("en-IN"),
        type: e.type,
        reference: e.reference || "-",
        description: e.description,
        debit: e.debit,
        credit: e.credit,
        balance: e.balance,
        verifiedLabel: e.isVerified ? "Verified" : "Unverified",
      })),
    ];
    if (format === "excel") {
      void exportToExcel(rows, LEDGER_EXPORT_COLS, `Vendor-Ledger-${vendor.code}`);
    } else {
      void exportToPDF(
        `${vendor.name} (${vendor.code}) — Canonical Running Ledger`,
        rows,
        LEDGER_EXPORT_COLS,
        `Vendor-Ledger-${vendor.code}`
      );
    }
  };

  return (
    <div className="space-y-4">
      <WorkbenchHeader
        backHref={backHref}
        backLabel={backLabel}
        eyebrow={`${vendor.code}${vendor.gstin ? ` · GSTIN ${vendor.gstin}` : ""}`}
        title={vendor.name}
        badge={
          <div className="flex items-center gap-1.5 flex-wrap">
            {canEditVendor ? (
              <button
                type="button"
                onClick={async () => {
                  const newStatus = !vendor.isActive;
                  if (!window.confirm(`Mark this vendor as ${newStatus ? "Active" : "Inactive"}?`))
                    return;
                  try {
                    await apiFetch(`/api/vendors/${id}`, {
                      method: "PUT",
                      json: { isActive: newStatus },
                    });
                    setVendor({ ...vendor, isActive: newStatus });
                  } catch (e) {
                    setActionError(
                      e instanceof Error ? e.message : "Could not change vendor status"
                    );
                  }
                }}
                className={`inline-flex min-h-[32px] items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-semibold border transition-colors ${
                  vendor.isActive
                    ? "bg-green-50 border-green-200 text-green-700 hover:bg-green-100"
                    : "bg-slate-100 border-slate-200 text-slate-600 hover:bg-slate-200"
                }`}
              >
                <Power className="h-3 w-3" />
                {vendor.isActive ? "Active" : "Inactive"}
              </button>
            ) : (
              <Badge variant={vendor.isActive ? "success" : "default"}>
                {vendor.isActive ? "Active" : "Inactive"}
              </Badge>
            )}
            {cl && (
              <Badge variant={cl.reconciliationPending ? "warning" : "success"}>
                {cl.reconciliationPending ? "Reconciliation Pending" : "Verified Ledger"}
              </Badge>
            )}
          </div>
        }
        actions={
          <div className="flex items-center gap-2 flex-wrap">
            {canCreateBill && (
              <Link href={`/payments/new?vendorId=${id}&from=${currentPathEncoded}`}>
                <Button variant="success" size="sm" className="min-h-[40px]">
                  <CreditCard className="h-3.5 w-3.5 mr-1.5" /> Record Payment
                </Button>
              </Link>
            )}
            {vendor.phone && (
              <a href={`tel:${vendor.phone}`}>
                <Button variant="outline" size="sm" className="min-h-[40px]">
                  <Phone className="h-3.5 w-3.5 mr-1.5" /> Call
                </Button>
              </a>
            )}
            {whatsappLink && (
              <a href={whatsappLink} target="_blank" rel="noopener noreferrer">
                <Button
                  variant="outline"
                  size="sm"
                  className="min-h-[40px] text-green-700 border-green-300 hover:bg-green-50"
                >
                  <MessageSquare className="h-3.5 w-3.5 mr-1.5" /> WhatsApp
                </Button>
              </a>
            )}
            {canOpenBrandLedger && (
              <Link href={`/ledger/${id}`}>
                <Button variant="primary" size="sm" className="min-h-[40px]">
                  <BookOpen className="h-3.5 w-3.5 mr-1.5" /> Statement Workbench
                </Button>
              </Link>
            )}
          </div>
        }
      />

      {actionError && (
        <div className="bg-red-50 border border-red-200 rounded-lg p-3 text-xs text-red-700 flex items-center justify-between gap-2">
          <span>{actionError}</span>
          <button type="button" onClick={() => setActionError("")} className="underline font-semibold">
            Dismiss
          </button>
        </div>
      )}

      {flash && (
        <div className="bg-green-50 border border-green-200 rounded-lg p-3 text-xs text-green-800 flex items-center justify-between gap-2">
          <span>{flash}</span>
          <button type="button" onClick={() => setFlash("")} className="underline font-semibold">
            Dismiss
          </button>
        </div>
      )}

      {cl && (
        <ReconciliationPendingBanner
          pending={cl.reconciliationPending}
          reasons={cl.reconciliationReasons}
          duplicateOpeningFlags={cl.duplicateOpeningFlags}
          verifiedOutstanding={cl.verifiedOutstanding}
          unverifiedOutstanding={cl.unverifiedOutstanding}
        />
      )}

      {/* Consolidated Financial KPI Strip (clickable drill-downs to tabs) */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
        <button type="button" onClick={() => setTab("reconciliation")} className="text-left">
          <KpiTile
            label="Verified Payable"
            value={formatCurrency(cl?.verifiedOutstanding ?? 0)}
            hint="GRN / CA confirmed"
            tone="success"
          />
        </button>
        <button type="button" onClick={() => setTab("reconciliation")} className="text-left">
          <KpiTile
            label="Unreconciled"
            value={formatCurrency((cl?.unverifiedOutstanding ?? 0) + (cl?.disputedOutstanding ?? 0))}
            hint="Pending verification"
            tone={(cl?.unverifiedOutstanding ?? 0) > 0 ? "warning" : "neutral"}
          />
        </button>
        <button type="button" onClick={() => setTab("bills")} className="text-left">
          <KpiTile
            label="Total Purchases"
            value={formatCurrency(cl?.totalBills ?? 0)}
            hint={`${vendor.bills.length} bills`}
            tone="neutral"
          />
        </button>
        <button type="button" onClick={() => setTab("payments")} className="text-left">
          <KpiTile
            label="Total Paid"
            value={formatCurrency(cl?.cashPaymentsOnly ?? 0)}
            hint={`${activePayments.length} payments`}
            tone="info"
          />
        </button>
        <button type="button" onClick={() => setTab("bills")} className="text-left">
          <KpiTile
            label="Overdue (IST)"
            value={formatCurrency(cl?.overdueAmount ?? 0)}
            hint={`${cl?.overdueBillsCount ?? 0} overdue bills`}
            tone={(cl?.overdueAmount ?? 0) > 0 ? "danger" : "neutral"}
          />
        </button>
        <button type="button" onClick={() => setTab("payments")} className="text-left">
          <KpiTile
            label="Advances / Credits"
            value={formatCurrency(
              (cl?.unallocatedPayments ?? 0) + (cl?.totalCreditsAndReturns ?? 0)
            )}
            hint={`Adv ${formatCurrency(cl?.vendorAdvances ?? 0)}`}
            tone="info"
          />
        </button>
      </div>

      {/* 8-Tab Navigation Bar (scrollable on mobile without clipping) */}
      <div
        role="tablist"
        aria-label="Vendor financial sections"
        className="flex gap-1 overflow-x-auto scrollbar-hide bg-white border border-slate-200 rounded-lg p-1"
      >
        {tabs.map((t) => {
          const selected = activeTab === t.key;
          return (
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => setTab(t.key)}
              className={`shrink-0 min-h-[40px] px-3 text-xs font-semibold rounded-md whitespace-nowrap transition-colors focus-ring ${
                selected
                  ? "bg-[#185ad8] text-white"
                  : "text-[#526178] hover:text-[#18283e] hover:bg-[#f0f4fa]"
              }`}
            >
              {t.label}
            </button>
          );
        })}
      </div>

      {/* 1. OVERVIEW TAB */}
      {activeTab === "overview" && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <Card>
            <CardContent className="p-4 space-y-3">
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                    Opening Balance (Apr 1)
                  </p>
                  {!editingBalance ? (
                    <div className="flex items-center gap-2 mt-0.5">
                      <p className="text-lg font-bold text-slate-900 tabular-nums">
                        {formatCurrency(vendor.openingBalance || 0)}
                      </p>
                      <Badge variant={cl?.openingBalanceVerified ? "success" : "warning"}>
                        {cl?.openingBalanceVerified ? "Verified" : "Unverified"}
                      </Badge>
                    </div>
                  ) : (
                    <input
                      type="number"
                      value={balanceValue}
                      onChange={(e) => setBalanceValue(e.target.value)}
                      className="mt-1 w-40 px-2.5 py-1.5 text-sm font-bold border border-slate-300 rounded-lg tabular-nums focus:outline-none focus:border-slate-900"
                      autoFocus
                      min="0"
                      step="0.01"
                    />
                  )}
                </div>

                {canEditVendor && (
                  <div className="flex items-center gap-2">
                    {!editingBalance ? (
                      <>
                        <button
                          type="button"
                          onClick={() => {
                            setBalanceValue(String(vendor.openingBalance || 0));
                            setEditingBalance(true);
                          }}
                          className="min-h-[36px] px-2.5 text-xs text-blue-700 font-semibold underline"
                        >
                          Edit
                        </button>
                        {(vendor.openingBalance || 0) > 0 && (
                          <Button
                            type="button"
                            size="sm"
                            variant={cl?.openingBalanceVerified ? "outline" : "success"}
                            disabled={verifyingOpening}
                            onClick={() => handleToggleVerifyOpening(!cl?.openingBalanceVerified)}
                            className="min-h-[36px] text-xs"
                          >
                            {verifyingOpening ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : cl?.openingBalanceVerified ? (
                              "Mark Unverified"
                            ) : (
                              "Verify Opening"
                            )}
                          </Button>
                        )}
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={() => setEditingBalance(false)}
                          className="min-h-[36px] px-2 text-xs text-slate-500"
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          disabled={savingBalance}
                          onClick={async () => {
                            setSavingBalance(true);
                            try {
                              await apiFetch(`/api/vendors/${id}`, {
                                method: "PUT",
                                json: { openingBalance: parseFloat(balanceValue) || 0 },
                              });
                              setEditingBalance(false);
                              await loadVendor();
                            } catch (e) {
                              setActionError(
                                e instanceof Error ? e.message : "Save balance failed"
                              );
                            } finally {
                              setSavingBalance(false);
                            }
                          }}
                          className="min-h-[36px] flex items-center gap-1 bg-[#11633e] hover:bg-[#0d4f31] text-white px-3 rounded-lg text-xs font-semibold disabled:opacity-50"
                        >
                          {savingBalance ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <Check className="h-3 w-3" />
                          )}
                          Save
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>

              <div className="grid grid-cols-2 gap-3 pt-3 border-t border-slate-100 text-sm">
                <div>
                  <p className="text-xs text-slate-500 mb-0.5">GSTIN</p>
                  <p className="font-mono text-xs font-semibold text-slate-800">
                    {vendor.gstin || "Not configured"}
                  </p>
                </div>
                <div>
                  <p className="text-xs text-slate-500 mb-0.5">Zoho Vendor ID</p>
                  <p className="font-mono text-xs text-slate-700 select-all">
                    {vendor.zohoVendorId || "Not linked"}
                  </p>
                </div>
                <div>
                  <p className="text-xs text-slate-500 mb-0.5">Payment Terms</p>
                  {canEditVendor && editingTerms ? (
                    <div className="flex items-center gap-1.5">
                      <input
                        type="number"
                        value={termsValue}
                        onChange={(e) => setTermsValue(e.target.value)}
                        className="w-16 px-2 py-1 text-xs border border-slate-300 rounded-md"
                        min="0"
                      />
                      <button
                        type="button"
                        disabled={savingTerms}
                        onClick={async () => {
                          setSavingTerms(true);
                          try {
                            const val = parseInt(termsValue) || 0;
                            await apiFetch(`/api/vendors/${id}`, {
                              method: "PUT",
                              json: { paymentTermDays: val },
                            });
                            setVendor({ ...vendor, paymentTermDays: val });
                            setEditingTerms(false);
                          } catch (e) {
                            setActionError(e instanceof Error ? e.message : "Save terms failed");
                          } finally {
                            setSavingTerms(false);
                          }
                        }}
                        className="p-1 bg-slate-900 text-white rounded"
                      >
                        <Check className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        onClick={() => setEditingTerms(false)}
                        className="text-xs text-slate-500"
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-semibold text-slate-800 tabular-nums">
                        {vendor.paymentTermDays} days
                      </span>
                      {canEditVendor && (
                        <button
                          type="button"
                          onClick={() => {
                            setTermsValue(String(vendor.paymentTermDays));
                            setEditingTerms(true);
                          }}
                          className="text-xs text-blue-600 font-medium"
                        >
                          Edit
                        </button>
                      )}
                    </div>
                  )}
                </div>
                <div>
                  <p className="text-xs text-slate-500 mb-0.5">Cash Discount (CD)</p>
                  {editingCd ? (
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <input
                        type="number"
                        value={cdPctValue}
                        onChange={(e) => setCdPctValue(e.target.value)}
                        placeholder="%"
                        className="w-14 px-1.5 py-1 text-xs border border-slate-300 rounded"
                      />
                      <span className="text-xs text-slate-400">in</span>
                      <input
                        type="number"
                        value={cdDaysValue}
                        onChange={(e) => setCdDaysValue(e.target.value)}
                        placeholder="days"
                        className="w-14 px-1.5 py-1 text-xs border border-slate-300 rounded"
                      />
                      <button
                        type="button"
                        disabled={savingCd}
                        onClick={async () => {
                          setSavingCd(true);
                          try {
                            await apiFetch(`/api/vendors/${id}`, {
                              method: "PUT",
                              json: {
                                cdPercentage: parseFloat(cdPctValue) || 0,
                                cdTermsDays: parseInt(cdDaysValue) || 0,
                              },
                            });
                            setEditingCd(false);
                            await loadVendor();
                          } catch (e) {
                            setActionError(e instanceof Error ? e.message : "Save CD failed");
                          } finally {
                            setSavingCd(false);
                          }
                        }}
                        className="p-1 bg-slate-900 text-white rounded"
                      >
                        <Check className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        onClick={() => setEditingCd(false)}
                        className="text-xs text-slate-500"
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <div className="flex items-center gap-2">
                      <span className="text-xs text-slate-700 tabular-nums">
                        {vendor.cdPercentage && vendor.cdTermsDays
                          ? `${vendor.cdPercentage}% within ${vendor.cdTermsDays}d`
                          : "Not set"}
                      </span>
                      {canEditVendor && (
                        <button
                          type="button"
                          onClick={() => {
                            setCdPctValue(String(vendor.cdPercentage || ""));
                            setCdDaysValue(String(vendor.cdTermsDays || ""));
                            setEditingCd(true);
                          }}
                          className="text-xs text-blue-600 font-medium"
                        >
                          Edit
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>

              {vendor.addressLine1 && (
                <div className="pt-2 border-t border-slate-100">
                  <p className="text-xs text-slate-500 mb-0.5">Registered Address</p>
                  <p className="text-xs text-slate-700">
                    {vendor.addressLine1}
                    {vendor.city ? `, ${vendor.city}` : ""}
                    {vendor.state ? `, ${vendor.state}` : ""} {vendor.pincode || ""}
                  </p>
                </div>
              )}
            </CardContent>
          </Card>

          <div className="space-y-3">
            <VendorContact
              vendorId={id}
              contact={vendor}
              canEdit={canEditVendor}
              onSaved={(patch) => setVendor(vendor ? { ...vendor, ...patch } : vendor)}
            />
            <VendorBrands
              vendorId={id}
              vendorName={vendor.name}
              initial={vendor.brands ?? []}
              canEdit={canEditVendor}
              onSaved={(brands) => setVendor(vendor ? { ...vendor, brands } : vendor)}
            />
          </div>
        </div>
      )}

      {/* 2. RUNNING LEDGER TAB */}
      {activeTab === "ledger" && cl && (
        <Card>
          <CardContent className="p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-bold text-slate-900">
                  Canonical BCH Running Ledger
                </h2>
                <p className="text-xs text-slate-500">
                  Derived exclusively from BCH canonical books (Opening + Bills + Debit Notes − Payments − Credits/Returns). External supplier statements are never double-counted here.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => handleExportLedger("excel")}
                  className="min-h-[38px]"
                >
                  <FileSpreadsheet className="h-3.5 w-3.5 mr-1.5" /> Excel
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => handleExportLedger("pdf")}
                  className="min-h-[38px]"
                >
                  <FileDown className="h-3.5 w-3.5 mr-1.5" /> PDF
                </Button>
              </div>
            </div>

            <div className="overflow-x-auto border border-slate-200 rounded-lg">
              <table className="w-full text-xs text-left">
                <thead className="bg-slate-50 text-slate-600 font-semibold border-b border-slate-200">
                  <tr>
                    <th className="px-3 py-2.5 whitespace-nowrap">Date</th>
                    <th className="px-3 py-2.5 whitespace-nowrap">Type</th>
                    <th className="px-3 py-2.5">Reference &amp; Details</th>
                    <th className="px-3 py-2.5 text-right whitespace-nowrap">Debit (+)</th>
                    <th className="px-3 py-2.5 text-right whitespace-nowrap">Credit (−)</th>
                    <th className="px-3 py-2.5 text-right whitespace-nowrap">Running Bal</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  <tr className="bg-slate-50/60">
                    <td className="px-3 py-2.5 tabular-nums text-slate-600 whitespace-nowrap">
                      01 Apr (FY Open)
                    </td>
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      <Badge variant={cl.openingBalanceVerified ? "success" : "warning"}>
                        OPENING
                      </Badge>
                    </td>
                    <td className="px-3 py-2.5 text-slate-800 font-medium">
                      Opening Balance{" "}
                      <span className="text-slate-500 font-normal">
                        ({cl.openingBalanceVerified ? "Verified" : "Pending CA/Tally verification"})
                      </span>
                    </td>
                    <td className="px-3 py-2.5 text-right tabular-nums font-medium">
                      {cl.openingBalance > 0 ? formatCurrency(cl.openingBalance) : "—"}
                    </td>
                    <td className="px-3 py-2.5 text-right tabular-nums font-medium text-green-700">
                      {cl.openingBalance < 0 ? formatCurrency(Math.abs(cl.openingBalance)) : "—"}
                    </td>
                    <td className="px-3 py-2.5 text-right tabular-nums font-bold text-slate-900">
                      {formatCurrency(cl.openingBalance)}
                    </td>
                  </tr>

                  {cl.entries.map((entry) => (
                    <tr key={entry.id} className="hover:bg-slate-50">
                      <td className="px-3 py-2.5 tabular-nums text-slate-600 whitespace-nowrap">
                        {new Date(entry.date).toLocaleDateString("en-IN")}
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <Badge
                          variant={
                            entry.type === "BILL" || entry.type === "DEBIT_NOTE"
                              ? entry.isVerified
                                ? "info"
                                : "warning"
                              : "success"
                          }
                        >
                          {entry.type.replace(/_/g, " ")}
                        </Badge>
                      </td>
                      <td className="px-3 py-2.5 text-slate-800">
                        {entry.sourceEntity === "VendorBill" ? (
                          <Link
                            href={`/bills/${entry.sourceId}?from=${currentPathEncoded}`}
                            className="font-medium text-blue-700 hover:underline"
                          >
                            {entry.description}
                          </Link>
                        ) : (
                          <span>{entry.description}</span>
                        )}
                        {entry.reference && (
                          <span className="ml-1.5 font-mono text-[11px] text-slate-500">
                            [{entry.reference}]
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-right tabular-nums text-red-700 font-medium">
                        {entry.debit > 0 ? formatCurrency(entry.debit) : "—"}
                      </td>
                      <td className="px-3 py-2.5 text-right tabular-nums text-green-700 font-medium">
                        {entry.credit > 0 ? formatCurrency(entry.credit) : "—"}
                      </td>
                      <td className="px-3 py-2.5 text-right tabular-nums font-bold text-slate-900">
                        {formatCurrency(entry.balance)}
                      </td>
                    </tr>
                  ))}

                  {cl.entries.length === 0 && (
                    <tr>
                      <td colSpan={6} className="px-3 py-6 text-center text-slate-400">
                        No bill, payment, or credit transactions recorded yet.
                      </td>
                    </tr>
                  )}
                </tbody>
                <tfoot className="bg-slate-100 font-bold text-slate-900 border-t border-slate-200">
                  <tr>
                    <td colSpan={3} className="px-3 py-2.5">
                      Closing Book Balance
                    </td>
                    <td className="px-3 py-2.5 text-right tabular-nums text-red-700">
                      {formatCurrency(cl.totalBills)}
                    </td>
                    <td className="px-3 py-2.5 text-right tabular-nums text-green-700">
                      {formatCurrency(cl.totalPayments)}
                    </td>
                    <td className="px-3 py-2.5 text-right tabular-nums">
                      {formatCurrency(cl.currentBalance)}
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </CardContent>
        </Card>
      )}

      {/* 3. PURCHASE BILLS TAB */}
      {activeTab === "bills" && (
        <div className="space-y-2.5">
          {vendor.bills.map((bill) => {
            const remaining = computeBillRemaining(bill);
            const dueDateIst = toIstDateStr(bill.dueDate);
            const isOverdue =
              bill.status !== "PAID" &&
              bill.status !== "VOID" &&
              bill.status !== "DISPUTED" &&
              remaining > 0 &&
              dueDateIst < todayIst;
            const isVerified = Boolean(
              bill.isVerified || bill.inboundShipment?.status === "DELIVERED"
            );

            return (
              <Card
                key={bill.id}
                className={`hover:border-slate-300 ${isOverdue ? "border-red-200" : ""}`}
              >
                <CardContent className="p-3.5 flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-2 flex-wrap">
                      <Link
                        href={`/bills/${bill.id}?from=${currentPathEncoded}`}
                        className="text-sm font-bold text-blue-700 hover:underline tabular-nums"
                      >
                        {bill.billNo}
                      </Link>
                      <Badge
                        variant={
                          remaining <= 0 || bill.status === "PAID"
                            ? "success"
                            : bill.status === "DISPUTED"
                              ? "warning"
                              : isOverdue
                                ? "danger"
                                : "info"
                        }
                      >
                        {remaining <= 0
                          ? "PAID"
                          : isOverdue
                            ? "OVERDUE"
                            : bill.status.replace(/_/g, " ")}
                      </Badge>
                      <Badge variant={isVerified ? "success" : "warning"}>
                        {isVerified ? "GRN / Verified" : "Unverified"}
                      </Badge>
                      {bill.zohoBillId && (
                        <span className="text-[10px] font-mono text-slate-400">
                          Zoho #{bill.zohoBillId}
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-slate-500 tabular-nums mt-1">
                      Billed: {new Date(bill.billDate).toLocaleDateString("en-IN")} · Due:{" "}
                      {new Date(bill.dueDate).toLocaleDateString("en-IN")} · Gross:{" "}
                      {formatCurrency(bill.amount)}
                      {(bill.creditApplied || 0) + (bill.returnApplied || 0) > 0 && (
                        <span className="text-blue-700 ml-1.5">
                          · Credits/Returns:{" "}
                          {formatCurrency((bill.creditApplied || 0) + (bill.returnApplied || 0))}
                        </span>
                      )}
                    </p>
                  </div>

                  <div className="flex items-center gap-3">
                    <div className="text-right tabular-nums">
                      <p className="text-[11px] text-slate-500">Effective Balance</p>
                      <p
                        className={`text-sm font-bold ${
                          remaining > 0 ? "text-red-700" : "text-green-700"
                        }`}
                      >
                        {formatCurrency(remaining)}
                      </p>
                    </div>
                    {remaining > 0 && canCreateBill && (
                      <Link
                        href={`/payments/new?vendorId=${id}&billId=${bill.id}&from=${currentPathEncoded}`}
                      >
                        <Button variant="outline" size="sm" className="min-h-[38px]">
                          Pay
                        </Button>
                      </Link>
                    )}
                  </div>
                </CardContent>
              </Card>
            );
          })}
          {vendor.bills.length === 0 && (
            <Card>
              <CardContent className="py-8 text-center text-sm text-slate-400">
                No purchase bills recorded for this vendor.
              </CardContent>
            </Card>
          )}
        </div>
      )}

      {/* 4. PAYMENTS TAB */}
      {activeTab === "payments" && (
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <p className="text-xs text-slate-600">
              Includes invoice settlements, partial allocations, vendor advances, and reversed entries.
            </p>
            {canCreateBill && (
              <Link href={`/payments/new?vendorId=${id}&from=${currentPathEncoded}`}>
                <Button variant="primary" size="sm" className="min-h-[38px]">
                  <Plus className="h-3.5 w-3.5 mr-1" /> New Payment / Advance
                </Button>
              </Link>
            )}
          </div>

          {(vendor.payments || []).map((p) => {
            const isReversed = Boolean(p.reversedAt);
            const activeAllocs = (p.allocations || []).filter((a) => !a.reversedAt);
            const unalloc = !isReversed
              ? p.unallocatedAmount > 0
                ? p.unallocatedAmount
                : !p.bill && activeAllocs.length === 0
                  ? p.amount
                  : 0
              : 0;

            return (
              <Card
                key={p.id}
                className={isReversed ? "opacity-60 border-slate-200 bg-slate-50" : ""}
              >
                <CardContent className="p-3.5 space-y-2">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-sm font-bold text-slate-900 tabular-nums">
                          {formatCurrency(p.amount)}
                        </span>
                        <Badge
                          variant={
                            isReversed
                              ? "danger"
                              : unalloc > 0
                                ? "warning"
                                : "success"
                          }
                        >
                          {isReversed
                            ? "REVERSED"
                            : p.isAdvance || unalloc > 0
                              ? `ADVANCE / UNALLOCATED (${formatCurrency(unalloc)})`
                              : "APPLIED"}
                        </Badge>
                        <span className="text-xs font-semibold text-slate-600">
                          {p.paymentMode}
                        </span>
                        {p.referenceNo && (
                          <span className="text-xs font-mono text-slate-500">
                            Ref: {p.referenceNo}
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
                        {new Date(p.paymentDate).toLocaleDateString("en-IN")}
                        {activeAllocs.length > 0 && (
                          <span className="ml-1.5 text-slate-700">
                            · Allocated to:{" "}
                            {activeAllocs
                              .map((a) => `${a.bill.billNo} (${formatCurrency(a.amount)})`)
                              .join(", ")}
                          </span>
                        )}
                        {activeAllocs.length === 0 && p.bill && (
                          <span className="ml-1.5 text-slate-700">
                            · Bill: {p.bill.billNo}
                          </span>
                        )}
                      </p>
                      {isReversed && p.reversalReason && (
                        <p className="text-xs text-red-700 mt-0.5">
                          Reversal reason: {p.reversalReason}
                        </p>
                      )}
                    </div>

                    {!isReversed && canEditBill && (
                      <div className="flex items-center gap-2">
                        {unalloc > 0 && openVendorBills.length > 0 && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => {
                              setAllocatingPaymentId(
                                allocatingPaymentId === p.id ? null : p.id
                              );
                              setAllocTargetBillId(openVendorBills[0]?.id || "");
                              setAllocAmount(
                                String(
                                  Math.min(
                                    unalloc,
                                    openVendorBills[0]
                                      ? computeBillRemaining(openVendorBills[0])
                                      : unalloc
                                  )
                                )
                              );
                            }}
                            className="min-h-[36px] text-xs"
                          >
                            Allocate to Bill
                          </Button>
                        )}
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={busyPaymentId === p.id}
                          onClick={() => handleReversePayment(p.id)}
                          className="min-h-[36px] text-xs text-red-700 border-red-200 hover:bg-red-50"
                        >
                          {busyPaymentId === p.id ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <>
                              <RotateCcw className="h-3 w-3 mr-1" /> Reverse
                            </>
                          )}
                        </Button>
                      </div>
                    )}
                  </div>

                  {allocatingPaymentId === p.id && (
                    <div className="bg-blue-50/70 border border-blue-200 rounded-lg p-3 flex flex-wrap items-end gap-2">
                      <div className="flex-1 min-w-[180px]">
                        <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                          Open Bill
                        </label>
                        <select
                          value={allocTargetBillId}
                          onChange={(e) => {
                            const bId = e.target.value;
                            setAllocTargetBillId(bId);
                            const b = openVendorBills.find((x) => x.id === bId);
                            if (b) {
                              setAllocAmount(String(Math.min(unalloc, computeBillRemaining(b))));
                            }
                          }}
                          className="w-full min-h-[38px] text-xs border border-slate-300 rounded-lg px-2.5 bg-white"
                        >
                          {openVendorBills.map((b) => (
                            <option key={b.id} value={b.id}>
                              {b.billNo} — Due {formatCurrency(computeBillRemaining(b))}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="w-32">
                        <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                          Amount (₹)
                        </label>
                        <Input
                          type="number"
                          min="0.01"
                          max={unalloc}
                          step="0.01"
                          value={allocAmount}
                          onChange={(e) => setAllocAmount(e.target.value)}
                          className="min-h-[38px] text-xs tabular-nums"
                        />
                      </div>
                      <Button
                        type="button"
                        variant="primary"
                        size="sm"
                        disabled={busyPaymentId === p.id}
                        onClick={() => handleAllocateAdvance(p.id)}
                        className="min-h-[38px]"
                      >
                        Apply
                      </Button>
                    </div>
                  )}
                </CardContent>
              </Card>
            );
          })}

          {(vendor.payments || []).length === 0 && (
            <Card>
              <CardContent className="py-8 text-center text-sm text-slate-400">
                No vendor payments recorded in BCH Ops yet.
              </CardContent>
            </Card>
          )}
        </div>
      )}

      {/* 5. CREDITS & RETURNS TAB */}
      {activeTab === "credits" && (
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <p className="text-xs text-slate-600">
              Credit Notes &amp; Purchase Returns reduce vendor liability; Debit Notes increase payable balance.
            </p>
            {canEditBill && (
              <Button
                type="button"
                variant="primary"
                size="sm"
                onClick={() => setShowCreditForm(!showCreditForm)}
                className="min-h-[38px]"
              >
                <Plus className="h-3.5 w-3.5 mr-1" /> Record Note / Return
              </Button>
            )}
          </div>

          {showCreditForm && (
            <Card className="border-blue-200 bg-blue-50/40">
              <CardContent className="p-4">
                <form onSubmit={handleCreateCreditOrReturn} className="space-y-3">
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">
                        Document Type
                      </label>
                      <select
                        value={creditDocType}
                        onChange={(e) =>
                          setCreditDocType(
                            e.target.value as "CREDIT_NOTE" | "DEBIT_NOTE" | "PURCHASE_RETURN"
                          )
                        }
                        className="w-full min-h-[40px] text-xs border border-slate-300 rounded-lg px-2.5 bg-white"
                      >
                        <option value="CREDIT_NOTE">Credit Note (Reduces Payable)</option>
                        <option value="PURCHASE_RETURN">Purchase Return (Reduces Payable)</option>
                        <option value="DEBIT_NOTE">Supplier Debit Note (Increases Payable)</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">
                        Document / Note No *
                      </label>
                      <Input
                        value={creditNo}
                        onChange={(e) => setCreditNo(e.target.value)}
                        placeholder="CN-2026-001"
                        className="min-h-[40px] text-xs font-mono"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">
                        Amount (₹) *
                      </label>
                      <Input
                        type="number"
                        min="0.01"
                        step="0.01"
                        value={creditAmount}
                        onChange={(e) => setCreditAmount(e.target.value)}
                        placeholder="0.00"
                        className="min-h-[40px] text-xs tabular-nums"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">
                        Date *
                      </label>
                      <Input
                        type="date"
                        value={creditDate}
                        onChange={(e) => setCreditDate(e.target.value)}
                        className="min-h-[40px] text-xs"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">
                        Apply Against Open Bill (optional)
                      </label>
                      <select
                        value={creditBillId}
                        onChange={(e) => setCreditBillId(e.target.value)}
                        disabled={creditDocType === "DEBIT_NOTE"}
                        className="w-full min-h-[40px] text-xs border border-slate-300 rounded-lg px-2.5 bg-white disabled:opacity-50"
                      >
                        <option value="">Unapplied (Account-level)</option>
                        {openVendorBills.map((b) => (
                          <option key={b.id} value={b.id}>
                            {b.billNo} — Bal {formatCurrency(computeBillRemaining(b))}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">
                        Reason
                      </label>
                      <Input
                        value={creditReason}
                        onChange={(e) => setCreditReason(e.target.value)}
                        placeholder="Damaged frame / rate diff..."
                        className="min-h-[40px] text-xs"
                      />
                    </div>
                  </div>

                  <div className="flex justify-end gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => setShowCreditForm(false)}
                    >
                      Cancel
                    </Button>
                    <Button type="submit" variant="success" size="sm" disabled={savingCredit}>
                      {savingCredit ? "Saving..." : "Save Adjustment"}
                    </Button>
                  </div>
                </form>
              </CardContent>
            </Card>
          )}

          {vendor.credits.map((credit) => (
            <Card key={credit.id}>
              <CardContent className="p-3.5 flex items-center justify-between gap-2">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-bold text-slate-900 font-mono">
                      {credit.creditNoteNo}
                    </span>
                    <Badge
                      variant={
                        (credit.docType || "CREDIT_NOTE") === "DEBIT_NOTE" ? "warning" : "success"
                      }
                    >
                      {(credit.docType || "CREDIT_NOTE").replace(/_/g, " ")}
                    </Badge>
                    {credit.bill && (
                      <span className="text-xs text-blue-700">→ Bill {credit.bill.billNo}</span>
                    )}
                  </div>
                  <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
                    {new Date(credit.creditDate).toLocaleDateString("en-IN")}
                    {credit.reason ? ` · ${credit.reason}` : ""}
                  </p>
                </div>
                <div className="text-right tabular-nums">
                  <p className="text-sm font-bold text-slate-900">
                    {formatCurrency(credit.amount)}
                  </p>
                  <p className="text-xs text-slate-500">
                    Applied: {formatCurrency(credit.usedAmount)}
                  </p>
                </div>
              </CardContent>
            </Card>
          ))}

          {vendor.credits.length === 0 && (
            <Card>
              <CardContent className="py-8 text-center text-sm text-slate-400">
                No credit notes, debit notes, or purchase returns recorded.
              </CardContent>
            </Card>
          )}
        </div>
      )}

      {/* 6. UPLOADED STATEMENTS TAB */}
      {activeTab === "statements" && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-slate-600">
              Imported supplier statements (&ldquo;Their Books&rdquo;) are matched deterministically against BCH bills &amp; payments and never double-counted as extra payables.
            </p>
            <div className="flex items-center gap-2">
              <Link href="/accounts/vendor-ledger/import">
                <Button variant="primary" size="sm" className="min-h-[38px]">
                  <Upload className="h-3.5 w-3.5 mr-1.5" /> Bulk Import Statement
                </Button>
              </Link>
              {canOpenBrandLedger && (
                <Link href={`/ledger/${id}`}>
                  <Button variant="outline" size="sm" className="min-h-[38px]">
                    Open Line Matcher
                  </Button>
                </Link>
              )}
            </div>
          </div>

          {(vendor.statements || []).map((st) => (
            <Card key={st.id}>
              <CardContent className="p-3.5 flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-sm font-bold text-slate-900">{st.sourceName}</span>
                    {st.tieOutStatus && (
                      <Badge variant={st.tieOutStatus === "TIED" ? "success" : "warning"}>
                        {st.tieOutStatus}
                      </Badge>
                    )}
                    {st.importBatch && (
                      <span className="text-xs font-mono text-slate-500">
                        Batch {st.importBatch.batchNo} ({st.importBatch.status})
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-slate-500 mt-1 tabular-nums">
                    Imported {new Date(st.statementDate).toLocaleDateString("en-IN")} ·{" "}
                    {st._count?.entries ?? 0} entries
                    {st.openingBalance !== null &&
                      ` · Open: ${formatCurrency(st.openingBalance)}`}
                    {st.claimedClosing !== null &&
                      ` · Claimed Close: ${formatCurrency(st.claimedClosing)}`}
                    {st.computedClosing !== null &&
                      ` · Computed: ${formatCurrency(st.computedClosing)}`}
                  </p>
                </div>

                {st.importBatch &&
                  (st.importBatch.status === "IMPORTED" || st.importBatch.status === "COMMITTED") &&
                  canEditVendor && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={rollingBackBatchId === st.importBatch.id}
                      onClick={() =>
                        handleRollbackBatch(st.importBatch!.id, st.importBatch!.batchNo)
                      }
                      className="min-h-[36px] text-xs text-red-700 border-red-200 hover:bg-red-50"
                    >
                      {rollingBackBatchId === st.importBatch.id ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <>
                          <RotateCcw className="h-3 w-3 mr-1" /> Rollback Batch
                        </>
                      )}
                    </Button>
                  )}
              </CardContent>
            </Card>
          ))}

          {(vendor.statements || []).length === 0 && (
            <Card>
              <CardContent className="py-8 text-center text-sm text-slate-400">
                No supplier statements uploaded for {vendor.name} yet.
              </CardContent>
            </Card>
          )}
        </div>
      )}

      {/* 7. RECONCILIATION TAB */}
      {activeTab === "reconciliation" && cl && (
        <div className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <Card className="border-slate-200">
              <CardContent className="p-4">
                <p className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                  BCH Canonical Books
                </p>
                <p className="text-xl font-bold text-slate-900 tabular-nums mt-1">
                  {formatCurrency(cl.currentBalance)}
                </p>
                <p className="text-xs text-slate-500 mt-1 tabular-nums">
                  Verified: {formatCurrency(cl.verifiedOutstanding)} · Unverified:{" "}
                  {formatCurrency(cl.unverifiedOutstanding)}
                </p>
              </CardContent>
            </Card>

            <Card className="border-slate-200">
              <CardContent className="p-4">
                <p className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                  Vendor Statement (&ldquo;Their Books&rdquo;)
                </p>
                <p className="text-xl font-bold text-slate-900 tabular-nums mt-1">
                  {cl.statementReconciliation.theirClaimedClosing !== null
                    ? formatCurrency(cl.statementReconciliation.theirClaimedClosing)
                    : "Awaiting Statement"}
                </p>
                <p className="text-xs text-slate-500 mt-1 tabular-nums">
                  {cl.statementReconciliation.totalStatementEntries} statement rows (
                  {cl.statementReconciliation.unmatchedStatementEntries} unmatched)
                </p>
              </CardContent>
            </Card>

            <Card
              className={
                cl.statementReconciliation.varianceVsVendorStatement !== null &&
                Math.abs(cl.statementReconciliation.varianceVsVendorStatement) > 1
                  ? "border-amber-300 bg-amber-50/40"
                  : "border-green-200 bg-green-50/30"
              }
            >
              <CardContent className="p-4">
                <p className="text-xs font-semibold uppercase tracking-wider text-slate-600">
                  Statement Variance
                </p>
                <p className="text-xl font-bold text-slate-900 tabular-nums mt-1">
                  {cl.statementReconciliation.varianceVsVendorStatement !== null
                    ? formatCurrency(cl.statementReconciliation.varianceVsVendorStatement)
                    : "Pending Upload"}
                </p>
                <p className="text-xs text-slate-600 mt-1">
                  {cl.statementReconciliation.recoverableClaimsCount > 0
                    ? `${cl.statementReconciliation.recoverableClaimsCount} open discrepancy claims (${formatCurrency(
                        cl.statementReconciliation.recoverableClaimsAmount
                      )})`
                    : "No open discrepancy claims logged"}
                </p>
              </CardContent>
            </Card>
          </div>

          <Card>
            <CardContent className="p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  {cl.openingBalanceVerified ? (
                    <ShieldCheck className="h-4 w-4 text-green-700" />
                  ) : (
                    <ShieldAlert className="h-4 w-4 text-amber-700" />
                  )}
                  <h3 className="text-sm font-bold text-slate-900">
                    Apr-1 Opening Balance Verification ({formatCurrency(cl.openingBalance)})
                  </h3>
                </div>
                {canEditVendor && cl.openingBalance > 0 && (
                  <Button
                    type="button"
                    size="sm"
                    variant={cl.openingBalanceVerified ? "outline" : "success"}
                    disabled={verifyingOpening}
                    onClick={() => handleToggleVerifyOpening(!cl.openingBalanceVerified)}
                  >
                    {cl.openingBalanceVerified
                      ? "Revoke Verification"
                      : "Confirm Verified Against Tally / CA"}
                  </Button>
                )}
              </div>

              {cl.duplicateOpeningFlags.length > 0 && (
                <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-800 space-y-1">
                  <div className="flex items-center gap-1.5 font-bold">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    Suspected Duplicate Opening Balance — Do Not Auto-Merge
                  </div>
                  {cl.duplicateOpeningFlags.map((flag, idx) => (
                    <p key={idx}>
                      {flag.reason}:{" "}
                      {flag.vendors
                        .map((v) => `${v.name} (${v.code}: ${formatCurrency(v.openingBalance)})`)
                        .join(" vs ")}
                    </p>
                  ))}
                </div>
              )}

              {(vendor.ledgerGaps || []).length > 0 && (
                <div className="pt-2 border-t border-slate-100 space-y-2">
                  <p className="text-xs font-bold text-slate-800">
                    Discrepancy &amp; Recoverable Claims ({vendor.ledgerGaps?.length})
                  </p>
                  {vendor.ledgerGaps?.map((gap) => (
                    <div
                      key={gap.id}
                      className="flex items-center justify-between text-xs bg-slate-50 border border-slate-200 rounded-lg px-3 py-2"
                    >
                      <div>
                        <span className="font-mono font-semibold text-slate-700 mr-2">
                          {gap.number}
                        </span>
                        <span className="font-medium text-slate-900">{gap.title}</span>
                      </div>
                      <div className="flex items-center gap-2 tabular-nums">
                        <Badge variant={gap.status === "OPEN" ? "warning" : "success"}>
                          {gap.status}
                        </Badge>
                        <span className="font-bold">{formatCurrency(gap.amount)}</span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>
        </div>
      )}

      {/* 8. SUPPORTING DOCUMENTS TAB */}
      {activeTab === "documents" && (
        <div className="space-y-4">
          <Card>
            <CardContent className="p-4 space-y-2.5">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-bold text-slate-900">
                  Uploaded Ledger &amp; Invoice Files ({vendor.uploads?.length ?? 0})
                </h3>
                {canOpenBrandLedger && (
                  <Link
                    href={`/ledger/${id}`}
                    className="text-xs font-semibold text-blue-700 hover:underline"
                  >
                    Manage in Statement Workbench →
                  </Link>
                )}
              </div>
              {(vendor.uploads || []).map((u) => (
                <div
                  key={u.id}
                  className="flex items-center justify-between text-xs border border-slate-200 rounded-lg px-3 py-2.5"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <FileText className="h-4 w-4 text-slate-500 shrink-0" />
                    <div className="truncate">
                      <p className="font-semibold text-slate-900 truncate">{u.originalName}</p>
                      <p className="text-slate-500">
                        {u.kind} · {(u.sizeBytes / 1024).toFixed(1)} KB ·{" "}
                        {new Date(u.createdAt).toLocaleDateString("en-IN")}
                      </p>
                    </div>
                  </div>
                </div>
              ))}
              {(vendor.uploads || []).length === 0 && (
                <p className="text-xs text-slate-400 py-3">
                  No raw statement or voucher files uploaded yet.
                </p>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardContent className="p-4 space-y-2.5">
              <h3 className="text-sm font-bold text-slate-900">
                Linked Purchase Orders ({vendor.purchaseOrders.length})
              </h3>
              {vendor.purchaseOrders.map((po) => (
                <Link key={po.id} href={`/purchase-orders/${po.id}`} className="block">
                  <div className="flex items-center justify-between text-xs border border-slate-200 hover:border-slate-300 rounded-lg px-3 py-2.5">
                    <div>
                      <p className="font-bold text-slate-900 tabular-nums">{po.poNumber}</p>
                      <p className="text-slate-500 tabular-nums">
                        {new Date(po.orderDate).toLocaleDateString("en-IN")}
                      </p>
                    </div>
                    <div className="text-right tabular-nums">
                      <p className="font-bold text-slate-900">{formatCurrency(po.grandTotal)}</p>
                      <Badge
                        variant={
                          po.status === "RECEIVED"
                            ? "success"
                            : po.status === "CANCELLED"
                              ? "danger"
                              : "warning"
                        }
                      >
                        {po.status.replace(/_/g, " ")}
                      </Badge>
                    </div>
                  </div>
                </Link>
              ))}
              {vendor.purchaseOrders.length === 0 && (
                <p className="text-xs text-slate-400 py-3">No purchase orders linked.</p>
              )}
            </CardContent>
          </Card>
        </div>
      )}
    </div>
  );
}

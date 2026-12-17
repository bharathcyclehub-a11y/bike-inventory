"use client";

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardCheck,
  Copy,
  Edit3,
  FileSpreadsheet,
  Search,
  ShieldAlert,
  ShieldCheck,
  X,
} from "lucide-react";
import type { ExpenseCategory } from "@prisma/client";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { WorkbenchHeader } from "@/components/ui/workbench";
import { ErrorBanner } from "@/components/ui/error-banner";
import { SkeletonDashboard } from "@/components/ui/skeleton";
import { usePermissions } from "@/lib/use-permissions";
import { apiFetch, apiTry } from "@/lib/api-client";
import { createLogger } from "@/lib/logger";
import type { LegalEntityCode } from "@/lib/accounts/entity-scope";

const log = createLogger("accounts:pending-review-ui");

type ReviewTab = "payments" | "duplicates" | "ledger" | "suspense";

interface PaymentQueueItem {
  txnId: string;
  statementId: string;
  entity: LegalEntityCode;
  bank: string;
  date: string;
  amount: number;
  reference: string;
  description: string;
  matchStatus: string;
  flagReason: string | null;
  vendorId: string;
  vendorName: string;
  vendorCode: string;
  sheetName: string | null;
  ledgerStatus:
    | "GENUINELY_UNRECORDED"
    | "IN_SHEET_WITH_VARIANCE"
    | "IN_UPLOADED_SHEET"
    | "NO_UPLOADED_SHEET";
  ledgerExplanation: string;
  manualVerificationFlag: boolean;
  manualVerificationReason: string | null;
  defaultRejectMode:
    | "IGNORE_NON_ACCOUNTING"
    | "OWNER_DRAWINGS"
    | "HOLD_SUSPENSE_VOUCHER_NEEDED";
}

interface SuspectedBankPair {
  pairKey: string;
  entity: LegalEntityCode;
  payeeDisplay: string;
  amount: number;
  first: {
    txnId: string;
    bank: string;
    date: string;
    reference: string;
    description: string;
    flagReason: string | null;
  };
  second: {
    txnId: string;
    bank: string;
    date: string;
    reference: string;
    description: string;
    flagReason: string | null;
  };
}

interface IntraSheetDuplicateItem {
  entryId: string;
  statementId: string;
  vendorId: string;
  vendorName: string;
  sheetName: string;
  entity: LegalEntityCode;
  entryDate: string;
  amount: number;
  direction: number;
  ref: string;
  note: string;
  matchStatus: string;
  reviewNote: string | null;
}

interface LedgerSheetEntry {
  id: string;
  entryDate: string;
  type: string;
  direction: number;
  amount: number;
  ref: string;
  note: string;
  matchStatus: string;
  reviewNote: string | null;
  isDuplicateFlagged: boolean;
}

interface LedgerDiscrepancySheet {
  statementId: string;
  vendorId: string;
  vendorName: string;
  sheetName: string;
  entity: LegalEntityCode;
  openingBalance: number;
  computedClosing: number;
  claimedClosing: number;
  sheetFormulaDiff: number;
  tiesOut: boolean;
  unrecordedBankCount: number;
  unrecordedBankAmount: number;
  varianceBankCount: number;
  intraSheetDupCount: number;
  extractionNote: string | null;
  issueSummary: string[];
  entries: LedgerSheetEntry[];
}

interface SuspenseQueueItem {
  txnId: string;
  statementId: string;
  entity: LegalEntityCode;
  bank: string;
  date: string;
  amount: number;
  reference: string;
  description: string;
  matchStatus: string;
  suggestedCategory: string | null;
  flagReason: string | null;
  subBucket:
    | "SUSPENSE_DRAWINGS"
    | "MISSING_VENDOR_LEDGER"
    | "CREDIT_CARD_OR_REPEATED_UPI"
    | "CONTRA_OR_STATUTORY"
    | "SMALL_STORE_UPI";
  payeeLabel: string;
  actionHint: string;
}

interface PendingReviewPayload {
  summary: {
    confirmedVerifiedPayable: number;
    unverifiedBchBooks: number;
    unverifiedImportedLedgerNet: number;
    unverifiedImportedLedgerGross: number;
    unrecordedBankCount: number;
    unrecordedBankAmount: number;
    standardUnrecordedBankCount: number;
    standardUnrecordedBankAmount: number;
    flaggedManualVerifyCount: number;
    flaggedManualVerifyAmount: number;
    varianceMatchedBankCount: number;
    varianceMatchedBankAmount: number;
    uniqueTransactionsTotal: number;
    uniqueDebitsCount: number;
    uniqueCreditsCount: number;
    counts: {
      paymentsTotal: number;
      paymentsBch: number;
      paymentsBcc: number;
      duplicatesTotal: number;
      ledgerIssuesTotal: number;
      suspenseTotal: number;
      suspenseBch: number;
      suspenseBcc: number;
    };
  };
  stores: Array<{ id: string; name: string }>;
  vendors: Array<{ id: string; name: string; code: string }>;
  openBillsByVendor: Record<
    string,
    Array<{ id: string; billNo: string; effectiveBalance: number; dueDate: string }>
  >;
  expenseCategories: ExpenseCategory[];
  paymentsQueue: PaymentQueueItem[];
  duplicatesQueue: {
    suspectedBankPairs: SuspectedBankPair[];
    intraSheetDuplicates: IntraSheetDuplicateItem[];
    blockedDuplicatesCount: number;
    blockedDuplicatesDebits: number;
    blockedDuplicatesCredits: number;
    blockedDuplicatesSample: Array<{
      txnId: string;
      entity: LegalEntityCode;
      bank: string;
      fileName: string;
      date: string;
      type: string;
      amount: number;
      reference: string;
      description: string;
      flagReason: string | null;
    }>;
  };
  ledgerDiscrepanciesQueue: LedgerDiscrepancySheet[];
  suspenseQueue: SuspenseQueueItem[];
}

function fmtInr(n: number) {
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 0,
  }).format(n || 0);
}

function fmtExact(n: number) {
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(n || 0);
}

type ModalState =
  | { kind: "verify_payment"; item: PaymentQueueItem }
  | {
      kind: "classify_txn";
      txn: {
        txnId: string;
        entity: LegalEntityCode;
        bank: string;
        date: string;
        amount: number;
        reference: string;
        description: string;
        defaultMode?: string;
        defaultVendorId?: string;
        defaultNote?: string;
        modalTitle?: string;
      };
    }
  | {
      kind: "edit_ledger_entry";
      vendorName: string;
      sheetName: string;
      entry: LedgerSheetEntry;
    }
  | {
      kind: "resolve_sheet";
      sheet: LedgerDiscrepancySheet;
    };

export default function PendingReviewPage() {
  return (
    <Suspense fallback={<SkeletonDashboard />}>
      <PendingReviewScreen />
    </Suspense>
  );
}

function parseReviewTab(rawTab: string | null): ReviewTab {
  return rawTab === "duplicates" || rawTab === "ledger" || rawTab === "suspense"
    ? rawTab
    : "payments";
}

function parseReviewEntity(rawEntity: string | null): "ALL" | LegalEntityCode {
  return rawEntity === "BCH" || rawEntity === "BCC" ? rawEntity : "ALL";
}

function PendingReviewScreen() {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const { canView, canEdit, loading: permsLoading } = usePermissions();

  const canAccess =
    canView("accounts") ||
    canView("bank_reconciliation") ||
    canView("payables") ||
    canView("bills");
  const mayEdit =
    canEdit("accounts") ||
    canEdit("bank_reconciliation") ||
    canEdit("bills") ||
    canEdit("brand_ledger");

  const [activeTab, setActiveTab] = useState<ReviewTab>(() =>
    parseReviewTab(searchParams.get("tab"))
  );
  const [entityFilter, setEntityFilter] = useState<"ALL" | LegalEntityCode>(() =>
    parseReviewEntity(searchParams.get("entity"))
  );

  const urlQuery = searchParams.get("q") || "";
  const [search, setSearch] = useState(urlQuery);

  useEffect(() => {
    setActiveTab(parseReviewTab(searchParams.get("tab")));
    setEntityFilter(parseReviewEntity(searchParams.get("entity")));
    const q = searchParams.get("q");
    if (q !== null) setSearch(q);
  }, [searchParams]);

  const [data, setData] = useState<PendingReviewPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [flash, setFlash] = useState<string | null>(null);

  // Sub-filters & pagination
  const [paymentFilter, setPaymentFilter] = useState<
    | "ALL"
    | "FLAGGED_MANUAL_CHECK"
    | "GENUINELY_UNRECORDED"
    | "IN_SHEET_WITH_VARIANCE"
    | "IN_UPLOADED_SHEET"
  >("ALL");
  const [suspenseBucket, setSuspenseBucket] = useState<
    | "ALL"
    | "SUSPENSE_DRAWINGS"
    | "MISSING_VENDOR_LEDGER"
    | "CREDIT_CARD_OR_REPEATED_UPI"
    | "CONTRA_OR_STATUTORY"
    | "SMALL_STORE_UPI"
  >("ALL");
  const [suspensePage, setSuspensePage] = useState(1);
  const [expandedSheets, setExpandedSheets] = useState<Record<string, boolean>>({});

  // Native <dialog> modal state (per modern-web-guidance dialog guide)
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const [modal, setModal] = useState<ModalState | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);

  // Form states inside dialog
  const [payVendorId, setPayVendorId] = useState("");
  const [payAllocMode, setPayAllocMode] = useState<"ADVANCE" | "FIFO" | "BILL">("ADVANCE");
  const [payBillId, setPayBillId] = useState("");
  const [reviewNote, setReviewNote] = useState("");

  const [classifyMode, setClassifyMode] = useState<
    | "HOLD_SUSPENSE_VOUCHER_NEEDED"
    | "STORE_EXPENSE"
    | "OWNER_DRAWINGS"
    | "INTERNAL_TRANSFER"
    | "STATUTORY_TAX_GST_TDS"
    | "POS_REVERSAL_OR_REFUND"
    | "LINK_SUGGESTED_VENDOR"
    | "VALID_SPLIT_TRANCHE"
    | "FLAG_DUPLICATE_OVERPAYMENT"
    | "IGNORE_NON_ACCOUNTING"
  >("HOLD_SUSPENSE_VOUCHER_NEEDED");
  const [expStoreId, setExpStoreId] = useState("");
  const [expCategory, setExpCategory] = useState<ExpenseCategory>("MISCELLANEOUS");
  const [linkVendorId, setLinkVendorId] = useState("");

  const [editAmount, setEditAmount] = useState("");
  const [editDate, setEditDate] = useState("");
  const [editDirection, setEditDirection] = useState<1 | -1>(-1);
  const [editRef, setEditRef] = useState("");
  const [editStatus, setEditStatus] = useState<
    "UNMATCHED" | "MATCHED" | "NEEDS_REVIEW" | "THEY_MISSING" | "WE_MISSING" | "DISPUTED" | "IGNORED"
  >("UNMATCHED");

  const [sheetResolveMode, setSheetResolveMode] = useState<
    "ACCEPT_COMPUTED_CLOSING" | "ADD_AUDIT_NOTE"
  >("ACCEPT_COMPUTED_CLOSING");

  const updateUrl = useCallback(
    (patch: Record<string, string | null>) => {
      if ("tab" in patch) {
        setActiveTab(parseReviewTab(patch.tab ?? null));
      }
      if ("entity" in patch) {
        setEntityFilter(parseReviewEntity(patch.entity ?? null));
      }
      if (typeof window === "undefined") return;
      const next = new URLSearchParams(window.location.search);
      for (const [k, v] of Object.entries(patch)) {
        if (!v || v === "ALL" || (k === "tab" && v === "payments")) next.delete(k);
        else next.set(k, v);
      }
      const qs = next.toString();
      window.history.replaceState(null, "", qs ? `${pathname}?${qs}` : pathname);
    },
    [pathname]
  );

  const loadData = useCallback(async () => {
    setLoading(true);
    const { data: res, error: err } = await apiTry<PendingReviewPayload>(
      "/api/accounts/pending-review"
    );
    if (err || !res) {
      log.error("failed to load pending review data", { error: err });
      setError(err || "Unable to load Pending Review workspace");
    } else {
      setError(null);
      setData(res);
      if (res.stores[0] && !expStoreId) {
        setExpStoreId(res.stores[0].id);
      }
    }
    setLoading(false);
  }, [expStoreId]);

  useEffect(() => {
    if (!permsLoading && canAccess) {
      void loadData();
    } else if (!permsLoading) {
      setLoading(false);
    }
  }, [permsLoading, canAccess, loadData]);

  // Open native <dialog> via showModal() whenever modal state becomes non-null
  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (modal && !dlg.open) {
      dlg.showModal();
      requestAnimationFrame(() => {
        cancelBtnRef.current?.focus();
      });
    } else if (!modal && dlg.open) {
      dlg.close();
    }
  }, [modal]);

  const closeModal = () => {
    if (dialogRef.current?.open) {
      dialogRef.current.returnValue = "";
      dialogRef.current.close();
    }
    setModal(null);
    setModalError(null);
  };

  const openVerifyPaymentModal = (item: PaymentQueueItem) => {
    setPayVendorId(item.vendorId);
    const vendorBills = data?.openBillsByVendor[item.vendorId] || [];
    const exactBill = vendorBills.find((b) => Math.abs(b.effectiveBalance - item.amount) <= 1);
    if (exactBill) {
      setPayAllocMode("BILL");
      setPayBillId(exactBill.id);
    } else if (vendorBills.length > 0) {
      setPayAllocMode("FIFO");
      setPayBillId(vendorBills[0].id);
    } else {
      setPayAllocMode("ADVANCE");
      setPayBillId("");
    }
    setReviewNote("");
    setModalError(null);
    setModal({ kind: "verify_payment", item });
  };

  const openClassifyTxnModal = (
    txn: Extract<ModalState, { kind: "classify_txn" }>["txn"]
  ) => {
    setClassifyMode(
      (txn.defaultMode as typeof classifyMode) || "HOLD_SUSPENSE_VOUCHER_NEEDED"
    );
    setLinkVendorId(txn.defaultVendorId || "");
    if (data?.stores[0] && !expStoreId) setExpStoreId(data.stores[0].id);
    setReviewNote(txn.defaultNote || "");
    setModalError(null);
    setModal({ kind: "classify_txn", txn });
  };

  const openEditLedgerEntryModal = (
    vendorName: string,
    sheetName: string,
    entry: LedgerSheetEntry,
    presetStatus?: typeof editStatus,
    presetNote?: string
  ) => {
    setEditAmount(String(entry.amount));
    setEditDate(entry.entryDate);
    setEditDirection(entry.direction >= 0 ? 1 : -1);
    setEditRef(entry.ref);
    setEditStatus(
      presetStatus ??
        ((entry.isDuplicateFlagged && entry.matchStatus === "UNMATCHED"
          ? "IGNORED"
          : entry.matchStatus) as typeof editStatus)
    );
    setReviewNote(
      presetNote ??
        (entry.reviewNote ||
          (entry.isDuplicateFlagged
            ? "Duplicate row inside LEDGER.xlsx — struck from closing balance"
            : ""))
    );
    setModalError(null);
    setModal({ kind: "edit_ledger_entry", vendorName, sheetName, entry });
  };

  const openResolveSheetModal = (sheet: LedgerDiscrepancySheet) => {
    setSheetResolveMode(sheet.tiesOut ? "ADD_AUDIT_NOTE" : "ACCEPT_COMPUTED_CLOSING");
    setReviewNote("");
    setModalError(null);
    setModal({ kind: "resolve_sheet", sheet });
  };

  const handleSubmitModal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!modal) return;
    setSubmitting(true);
    setModalError(null);

    try {
      if (modal.kind === "verify_payment") {
        const res = await apiFetch<{ message: string }>("/api/accounts/pending-review", {
          method: "POST",
          json: {
            action: "verify_vendor_payment",
            txnId: modal.item.txnId,
            vendorId: payVendorId,
            allocationMode: payAllocMode,
            billId: payAllocMode === "BILL" ? payBillId : undefined,
            reviewNote: reviewNote.trim() || undefined,
          },
        });
        setFlash(res.message);
      } else if (modal.kind === "classify_txn") {
        if (classifyMode === "STORE_EXPENSE") {
          const res = await apiFetch<{ message: string }>("/api/accounts/pending-review", {
            method: "POST",
            json: {
              action: "classify_bank_expense",
              txnId: modal.txn.txnId,
              storeId: expStoreId,
              expenseCategory: expCategory,
              reviewNote: reviewNote.trim() || undefined,
            },
          });
          setFlash(res.message);
        } else {
          const res = await apiFetch<{ message: string }>("/api/accounts/pending-review", {
            method: "POST",
            json: {
              action: "classify_bank_non_pnl",
              txnId: modal.txn.txnId,
              classification: classifyMode,
              vendorId: classifyMode === "LINK_SUGGESTED_VENDOR" ? linkVendorId : undefined,
              reviewNote: reviewNote.trim(),
            },
          });
          setFlash(res.message);
        }
      } else if (modal.kind === "edit_ledger_entry") {
        const numAmt = Number(editAmount);
        if (!Number.isFinite(numAmt) || numAmt <= 0) {
          throw new Error("Enter a valid positive amount");
        }
        const res = await apiFetch<{ message: string }>("/api/accounts/pending-review", {
          method: "POST",
          json: {
            action: "correct_ledger_entry",
            entryId: modal.entry.id,
            amount: numAmt,
            entryDate: editDate,
            direction: editDirection,
            ref: editRef,
            matchStatus: editStatus,
            reviewNote: reviewNote.trim(),
          },
        });
        setFlash(res.message);
      } else if (modal.kind === "resolve_sheet") {
        const res = await apiFetch<{ message: string }>("/api/accounts/pending-review", {
          method: "POST",
          json: {
            action: "resolve_sheet_formula",
            statementId: modal.sheet.statementId,
            mode: sheetResolveMode,
            reviewNote: reviewNote.trim(),
          },
        });
        setFlash(res.message);
      }

      closeModal();
      await loadData();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not save review action";
      setModalError(msg);
      log.warn("pending review action refused", { message: msg });
    } finally {
      setSubmitting(false);
    }
  };

  const qLower = search.trim().toLowerCase();

  const filteredPayments = useMemo(() => {
    if (!data) return [];
    return data.paymentsQueue.filter((p) => {
      if (entityFilter !== "ALL" && p.entity !== entityFilter) return false;
      if (paymentFilter === "FLAGGED_MANUAL_CHECK" && !p.manualVerificationFlag) return false;
      if (
        paymentFilter !== "ALL" &&
        paymentFilter !== "FLAGGED_MANUAL_CHECK" &&
        p.ledgerStatus !== paymentFilter
      ) {
        return false;
      }
      if (
        qLower &&
        !`${p.vendorName} ${p.vendorCode} ${p.sheetName || ""} ${p.reference} ${p.bank} ${p.amount} ${p.description}`
          .toLowerCase()
          .includes(qLower)
      ) {
        return false;
      }
      return true;
    });
  }, [data, entityFilter, paymentFilter, qLower]);

  const filteredBankPairs = useMemo(() => {
    if (!data) return [];
    return data.duplicatesQueue.suspectedBankPairs.filter((p) => {
      if (entityFilter !== "ALL" && p.entity !== entityFilter) return false;
      if (
        qLower &&
        !`${p.payeeDisplay} ${p.amount} ${p.first.reference} ${p.second.reference} ${p.first.description}`
          .toLowerCase()
          .includes(qLower)
      ) {
        return false;
      }
      return true;
    });
  }, [data, entityFilter, qLower]);

  const filteredSheetDups = useMemo(() => {
    if (!data) return [];
    return data.duplicatesQueue.intraSheetDuplicates.filter((d) => {
      if (entityFilter !== "ALL" && d.entity !== entityFilter) return false;
      if (
        qLower &&
        !`${d.vendorName} ${d.sheetName} ${d.ref} ${d.amount} ${d.note}`
          .toLowerCase()
          .includes(qLower)
      ) {
        return false;
      }
      return true;
    });
  }, [data, entityFilter, qLower]);

  const filteredLedgerSheets = useMemo(() => {
    if (!data) return [];
    return data.ledgerDiscrepanciesQueue.filter((s) => {
      if (entityFilter !== "ALL" && s.entity !== entityFilter) return false;
      if (
        qLower &&
        !`${s.vendorName} ${s.sheetName} ${s.issueSummary.join(" ")}`
          .toLowerCase()
          .includes(qLower)
      ) {
        return false;
      }
      return true;
    });
  }, [data, entityFilter, qLower]);

  const filteredSuspense = useMemo(() => {
    if (!data) return [];
    return data.suspenseQueue.filter((s) => {
      if (entityFilter !== "ALL" && s.entity !== entityFilter) return false;
      if (suspenseBucket !== "ALL" && s.subBucket !== suspenseBucket) return false;
      if (
        qLower &&
        !`${s.payeeLabel} ${s.reference} ${s.bank} ${s.amount} ${s.description} ${s.flagReason || ""}`
          .toLowerCase()
          .includes(qLower)
      ) {
        return false;
      }
      return true;
    });
  }, [data, entityFilter, suspenseBucket, qLower]);

  const PAGE_SIZE = 40;
  const totalSuspensePages = Math.max(1, Math.ceil(filteredSuspense.length / PAGE_SIZE));
  const pagedSuspense = filteredSuspense.slice(
    (suspensePage - 1) * PAGE_SIZE,
    suspensePage * PAGE_SIZE
  );

  if (permsLoading || loading) return <SkeletonDashboard />;

  if (!canAccess) {
    return (
      <div className="text-center py-12">
        <p className="text-sm font-medium text-red-600">Access Denied</p>
        <p className="text-xs text-slate-500 mt-1">
          You do not have permission to access Pending Review.
        </p>
      </div>
    );
  }

  const sum = data?.summary;

  return (
    <div className="space-y-4">
      <WorkbenchHeader
        backHref="/accounts"
        backLabel="Accounts Dashboard"
        eyebrow="Srinu Bhai Individual Verification Workspace"
        title="Pending Review & Reconciliation"
        badge={
          <Badge variant="warning" className="uppercase tracking-wider text-[10px]">
            Individual Verification Only · Zero Auto-Confirm
          </Badge>
        }
        subtitle="Verify vendor payments against UTRs, resolve duplicate payouts, fix LEDGER.xlsx sheet discrepancies, and classify suspense items one by one — with BCH and BCC strictly separated."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Link href="/accounts/payables?tab=vendor-recon">
              <Button variant="outline" size="md" className="min-h-[44px]">
                Vendor Reconciliation Matrix
              </Button>
            </Link>
            <Link href="/accounts/bank-upload">
              <Button variant="outline" size="md" className="min-h-[44px]">
                Bank Statements
              </Button>
            </Link>
          </div>
        }
      />

      {flash && (
        <div
          role="status"
          className="rounded-xl border border-emerald-300 bg-emerald-50 p-3 text-xs font-semibold text-emerald-950 flex items-center justify-between gap-2"
        >
          <span className="flex items-center gap-2">
            <CheckCircle2 className="h-4 w-4 text-emerald-700 shrink-0" />
            <span>{flash}</span>
          </span>
          <button
            type="button"
            onClick={() => setFlash(null)}
            className="underline text-emerald-900 px-2 py-1"
          >
            Dismiss
          </button>
        </div>
      )}

      {error && <ErrorBanner message={error} />}

      {/* Unverified Ledger Guardrail + Confirmed vs Unverified Separation */}
      {sum && (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs tabular-nums">
          <div className="rounded-xl border border-emerald-300 bg-emerald-50/70 p-3.5">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1 rounded bg-emerald-800 px-2 py-0.5 text-[10px] font-bold text-white">
                <ShieldCheck className="h-3 w-3" />
                CONFIRMED PAYABLE
              </span>
              <Link href="/bills?verified=true" className="text-[11px] font-semibold text-emerald-900 hover:underline">
                View verified bills →
              </Link>
            </div>
            <p className="text-lg font-bold text-emerald-950 mt-1.5">
              {fmtInr(sum.confirmedVerifiedPayable)}
            </p>
            <p className="text-emerald-900 mt-0.5">
              GRN-backed verified bills only · Unverified BCH books: {fmtInr(sum.unverifiedBchBooks)}
            </p>
          </div>

          <div className="rounded-xl border-2 border-red-300 bg-red-50/80 p-3.5">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1 rounded bg-red-800 px-2 py-0.5 text-[10px] font-bold text-white">
                <ShieldAlert className="h-3 w-3" />
                UNVERIFIED · NOT CONFIRMED
              </span>
              <span className="text-[11px] font-semibold text-red-900">
                Pending Reconciliation
              </span>
            </div>
            <p className="text-lg font-bold text-red-950 mt-1.5">
              {fmtInr(sum.unverifiedImportedLedgerNet)} net imported sheet claim
            </p>
            <p className="text-red-900 mt-0.5">
              Gross {fmtInr(sum.unverifiedImportedLedgerGross)} · Omits{" "}
              <span className="font-bold">{fmtInr(sum.unrecordedBankAmount)}</span> ({sum.unrecordedBankCount} bank refs)
            </p>
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-3.5">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center rounded bg-slate-800 px-2 py-0.5 text-[10px] font-bold text-white">
                BCH vs BCC SEPARATED
              </span>
              <span className="text-[11px] font-semibold text-slate-700">
                {sum.uniqueTransactionsTotal.toLocaleString("en-IN")} / {sum.uniqueTransactionsTotal.toLocaleString("en-IN")} txns
              </span>
            </div>
            <p className="text-sm font-bold text-slate-900 mt-1.5">
              {sum.uniqueDebitsCount.toLocaleString("en-IN")} Debits +{" "}
              {sum.uniqueCreditsCount.toLocaleString("en-IN")} Credits Categorized
            </p>
            <div className="mt-1 flex flex-wrap gap-2 text-[11px]">
              <span className="font-semibold text-blue-800">
                BCH Queue: {sum.counts.paymentsBch} pays · {sum.counts.suspenseBch} suspense
              </span>
              <span className="font-semibold text-purple-800">
                BCC Queue: {sum.counts.paymentsBcc} pays · {sum.counts.suspenseBcc} suspense
              </span>
            </div>
          </div>
        </div>
      )}

      {/* Entity Scope Switcher (BCH vs BCC) + Global Search */}
      <Card className="border-slate-200 bg-white">
        <CardContent className="p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="relative flex-1 max-w-md">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
            <Input
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setSuspensePage(1);
                updateUrl({ q: e.target.value.trim() || null });
              }}
              placeholder="Search vendor, UTR / bank reference, amount, or payee..."
              className="pl-9 min-h-[42px] text-xs"
            />
          </div>

          <div
            className="flex flex-wrap items-center gap-1.5"
            role="group"
            aria-label="Filter Pending Review by legal entity"
          >
            {(
              [
                { key: "ALL", label: "All Entities (BCH + BCC)" },
                { key: "BCH", label: "BCH — Bharath Cycle Hub" },
                { key: "BCC", label: "BCC — Bharath Cycle Centre" },
              ] as const
            ).map((ent) => (
              <button
                key={ent.key}
                type="button"
                aria-pressed={entityFilter === ent.key}
                onClick={() => {
                  setSuspensePage(1);
                  updateUrl({ entity: ent.key });
                }}
                className={`min-h-[42px] px-3.5 rounded-lg text-xs font-semibold border transition-colors focus-ring ${
                  entityFilter === ent.key
                    ? ent.key === "BCC"
                      ? "bg-purple-700 text-white border-purple-700"
                      : "bg-[#185ad8] text-white border-[#185ad8]"
                    : "bg-white text-slate-700 border-slate-200 hover:bg-slate-50"
                }`}
              >
                {ent.label}
              </button>
            ))}
          </div>
        </CardContent>
      </Card>

      {/* Accessible Single-Row Scrollable Tablist (modern-web-guidance: aria-selected with bottom border shape indicator) */}
      <div className="border-b border-slate-200 bg-white rounded-t-xl px-2">
        <div
          role="tablist"
          aria-label="Srinu Bhai pending verification queues"
          className="flex items-center gap-1 overflow-x-auto scrollbar-hide"
        >
          {(
            [
              {
                key: "payments" as const,
                id: "pr-tab-payments",
                label: "1. Verify Payments",
                count: sum?.counts.paymentsTotal ?? 0,
              },
              {
                key: "duplicates" as const,
                id: "pr-tab-duplicates",
                label: "2. Resolve Duplicates",
                count: sum?.counts.duplicatesTotal ?? 0,
              },
              {
                key: "ledger" as const,
                id: "pr-tab-ledger",
                label: "3. Correct Ledger Discrepancies",
                count: sum?.counts.ledgerIssuesTotal ?? 0,
              },
              {
                key: "suspense" as const,
                id: "pr-tab-suspense",
                label: "4. Classify Suspense & Unmatched",
                count: sum?.counts.suspenseTotal ?? 0,
              },
            ]
          ).map((t) => {
            const selected = activeTab === t.key;
            return (
              <button
                key={t.key}
                id={t.id}
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() => updateUrl({ tab: t.key })}
                className={`relative flex-none min-h-[46px] px-4 text-xs font-semibold inline-flex items-center gap-2 whitespace-nowrap transition-colors focus-ring ${
                  selected
                    ? "text-[#185ad8] after:content-[''] after:absolute after:inset-x-0 after:bottom-0 after:border-b-[3px] after:border-[#185ad8]"
                    : "text-slate-600 hover:text-slate-900"
                }`}
              >
                <span>{t.label}</span>
                <span
                  className={`rounded-full px-2 py-0.5 text-[11px] font-bold tabular-nums ${
                    selected
                      ? "bg-blue-100 text-[#185ad8]"
                      : "bg-slate-100 text-slate-700"
                  }`}
                >
                  {t.count}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* TAB 1: VERIFY PAYMENTS */}
      <div
        role="tabpanel"
        aria-labelledby="pr-tab-payments"
        hidden={activeTab !== "payments"}
      >
        {activeTab === "payments" && (
          <div className="space-y-3">
            {(sum?.flaggedManualVerifyCount ?? 0) > 0 && (
              <div className="rounded-xl border border-amber-300 bg-amber-50/90 p-3 text-xs text-amber-950 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 tabular-nums">
                <div className="flex items-start gap-2">
                  <AlertTriangle className="h-4 w-4 text-amber-700 shrink-0 mt-0.5" />
                  <div>
                    <p className="font-bold">
                      {sum?.flaggedManualVerifyCount} Separately Flagged Items Require Srinu Bhai Manual Verification ({fmtExact(sum?.flaggedManualVerifyAmount || 0)})
                    </p>
                    <p className="text-amber-900 mt-0.5">
                      Includes <span className="font-semibold">₹500.00 Farhan Ali phone UPI</span> (individual VPA <span className="font-mono">Q087399627@YBL</span> vs corporate supplier <span className="font-semibold">FARHAN TEXTILES</span>) and{" "}
                      <span className="font-semibold">₹1.00 NP Green test UPI</span> (penny-drop verification Ref <span className="font-mono">539970907236</span>). Use <span className="font-semibold">Approve</span> or <span className="font-semibold">Reject</span> individually.
                    </p>
                  </div>
                </div>
                <Button
                  type="button"
                  variant={paymentFilter === "FLAGGED_MANUAL_CHECK" ? "outline" : "warning"}
                  size="sm"
                  onClick={() =>
                    setPaymentFilter(
                      paymentFilter === "FLAGGED_MANUAL_CHECK" ? "ALL" : "FLAGGED_MANUAL_CHECK"
                    )
                  }
                  className="min-h-[36px] shrink-0 whitespace-nowrap"
                >
                  {paymentFilter === "FLAGGED_MANUAL_CHECK"
                    ? "Show All 238 Payments"
                    : `Review ${sum?.flaggedManualVerifyCount} Flagged Items`}
                </Button>
              </div>
            )}

            <div
              className="flex flex-wrap items-center gap-1.5"
              role="group"
              aria-label="Filter suggested vendor payments by ledger verification status"
            >
              {(
                [
                  { key: "ALL", label: `All Pending Vendor Payments (${data?.paymentsQueue.length || 0})` },
                  {
                    key: "FLAGGED_MANUAL_CHECK",
                    label: `Flagged Manual Check (${sum?.flaggedManualVerifyCount || 0} · ${fmtInr(sum?.flaggedManualVerifyAmount || 0)})`,
                  },
                  {
                    key: "GENUINELY_UNRECORDED",
                    label: `Missing from LEDGER.xlsx (${sum?.unrecordedBankCount || 0} refs · ${fmtInr(sum?.unrecordedBankAmount || 0)})`,
                  },
                  {
                    key: "IN_SHEET_WITH_VARIANCE",
                    label: `In Sheet with Typo / Lump-Sum (${sum?.varianceMatchedBankCount || 0} refs · ${fmtInr(sum?.varianceMatchedBankAmount || 0)})`,
                  },
                  { key: "IN_UPLOADED_SHEET", label: "Matches Uploaded Sheet Row" },
                ] as const
              ).map((f) => (
                <button
                  key={f.key}
                  type="button"
                  aria-pressed={paymentFilter === f.key}
                  onClick={() => setPaymentFilter(f.key)}
                  className={`flex-none min-h-[38px] px-3 rounded-lg text-xs font-semibold border whitespace-nowrap transition-colors focus-ring ${
                    paymentFilter === f.key
                      ? "bg-slate-900 text-white border-slate-900"
                      : "bg-white text-slate-700 border-slate-200 hover:bg-slate-50"
                  }`}
                >
                  {f.label}
                </button>
              ))}
            </div>

            <Card className="border-slate-200 bg-white">
              <CardContent className="p-0">
                <div
                  tabIndex={0}
                  role="region"
                  aria-labelledby="pr-payments-caption"
                  className="overflow-x-auto max-w-full max-h-[70vh] focus-ring rounded-xl"
                >
                  <table className="w-full border-separate border-spacing-0 text-left text-xs tabular-nums">
                    <caption
                      id="pr-payments-caption"
                      className="px-4 py-3 text-left text-xs font-bold text-slate-900 border-b border-slate-200 bg-slate-50"
                    >
                      Showing {filteredPayments.length} unconfirmed vendor bank outflow(s) — Verify UTR &amp; confirm individually
                    </caption>
                    <thead className="sticky top-0 z-20 bg-slate-100 text-[11px] font-bold uppercase tracking-wider text-slate-600">
                      <tr>
                        <th scope="col" className="sticky left-0 z-30 bg-slate-100 px-4 py-2.5 border-b border-slate-200">
                          Date &amp; UTR / Ref
                        </th>
                        <th scope="col" className="px-3 py-2.5 border-b border-slate-200">Entity &amp; Bank</th>
                        <th scope="col" className="px-3 py-2.5 border-b border-slate-200">Supplier &amp; Sheet</th>
                        <th scope="col" className="px-3 py-2.5 border-b border-slate-200 text-right">Amount</th>
                        <th scope="col" className="px-3 py-2.5 border-b border-slate-200">Ledger Ref Check</th>
                        <th scope="col" className="px-4 py-2.5 border-b border-slate-200 text-right">Individual Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {filteredPayments.length === 0 ? (
                        <tr>
                          <td colSpan={6} className="px-4 py-10 text-center text-slate-500">
                            No pending vendor payments match the current filter.
                          </td>
                        </tr>
                      ) : (
                        filteredPayments.map((p) => (
                          <tr key={p.txnId} className="hover:bg-slate-50/80 align-top">
                            <th
                              scope="row"
                              className="sticky left-0 z-10 bg-white px-4 py-3 border-b border-slate-100 whitespace-nowrap"
                            >
                              <p className="font-bold text-slate-900">{p.date}</p>
                              <p className="font-mono text-[11px] text-slate-600">
                                {p.reference || "No UTR"}
                              </p>
                            </th>
                            <td className="px-3 py-3 border-b border-slate-100 whitespace-nowrap">
                              <span
                                className={`inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-bold text-white mr-1.5 ${
                                  p.entity === "BCC" ? "bg-purple-700" : "bg-[#185ad8]"
                                }`}
                              >
                                {p.entity}
                              </span>
                              <span className="font-medium text-slate-700">{p.bank}</span>
                            </td>
                            <td className="px-3 py-3 border-b border-slate-100 min-w-[200px]">
                              <Link
                                prefetch={false}
                                href={`/accounts/vendor-ledger?vendorId=${p.vendorId}`}
                                className="font-bold text-slate-900 hover:text-[#185ad8] hover:underline"
                              >
                                {p.vendorName}
                              </Link>
                              <p className="text-[10px] text-slate-500 mt-0.5">
                                {p.vendorCode}
                                {p.sheetName ? ` · Tab [${p.sheetName}]` : " · No sheet tab"}
                              </p>
                              <p className="text-[10px] font-mono text-slate-500 truncate max-w-xs mt-0.5">
                                {p.description}
                              </p>
                            </td>
                            <td className="px-3 py-3 border-b border-slate-100 text-right font-bold text-slate-900 whitespace-nowrap">
                              {fmtExact(p.amount)}
                            </td>
                            <td className="px-3 py-3 border-b border-slate-100 min-w-[240px]">
                              <div className="flex flex-wrap items-center gap-1">
                                {p.manualVerificationFlag && (
                                  <Badge variant="danger" className="text-[10px]">
                                    Flagged Manual Check
                                  </Badge>
                                )}
                                {p.ledgerStatus === "GENUINELY_UNRECORDED" ? (
                                  <Badge variant="warning" className="text-[10px]">
                                    Missing from LEDGER.xlsx
                                  </Badge>
                                ) : p.ledgerStatus === "IN_SHEET_WITH_VARIANCE" ? (
                                  <Badge variant="info" className="text-[10px]">
                                    In Sheet (Typo / Lump-Sum)
                                  </Badge>
                                ) : p.ledgerStatus === "IN_UPLOADED_SHEET" ? (
                                  <Badge variant="success" className="text-[10px]">
                                    Found in Uploaded Sheet
                                  </Badge>
                                ) : (
                                  <Badge variant="default" className="text-[10px]">
                                    No Uploaded Sheet
                                  </Badge>
                                )}
                              </div>
                              {p.manualVerificationReason && (
                                <p className="text-[11px] font-semibold text-red-800 mt-1 leading-snug">
                                  {p.manualVerificationReason}
                                </p>
                              )}
                              <p className="text-[11px] text-slate-700 mt-1 leading-snug">
                                {p.ledgerExplanation}
                              </p>
                              {p.flagReason && !p.manualVerificationFlag && (
                                <p className="text-[10px] text-amber-800 font-medium mt-0.5">
                                  Note: {p.flagReason}
                                </p>
                              )}
                            </td>
                            <td className="px-4 py-3 border-b border-slate-100 text-right whitespace-nowrap">
                              <div className="inline-flex flex-wrap justify-end gap-1.5">
                                <Button
                                  type="button"
                                  variant="success"
                                  size="sm"
                                  disabled={!mayEdit}
                                  onClick={() => openVerifyPaymentModal(p)}
                                  className="min-h-[36px] text-xs"
                                >
                                  Approve
                                </Button>
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  disabled={!mayEdit}
                                  onClick={() =>
                                    openClassifyTxnModal({
                                      txnId: p.txnId,
                                      entity: p.entity,
                                      bank: p.bank,
                                      date: p.date,
                                      amount: p.amount,
                                      reference: p.reference,
                                      description: p.description,
                                      defaultMode: p.defaultRejectMode,
                                      defaultVendorId: p.vendorId,
                                      defaultNote:
                                        p.defaultRejectMode === "IGNORE_NON_ACCOUNTING"
                                          ? "Rejected ₹1 penny-drop / test UPI transaction out of vendor payments"
                                          : p.defaultRejectMode === "OWNER_DRAWINGS"
                                          ? "Rejected supplier match: phone UPI to individual Farhan Ali (Q087399627@YBL), reclassified to Drawings"
                                          : "",
                                      modalTitle: "Reject Vendor Payment Match & Reclassify",
                                    })
                                  }
                                  className="min-h-[36px] text-xs text-red-700 border-red-200 hover:bg-red-50"
                                >
                                  Reject
                                </Button>
                              </div>
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </CardContent>
            </Card>
          </div>
        )}
      </div>

      {/* TAB 2: RESOLVE DUPLICATES */}
      <div
        role="tabpanel"
        aria-labelledby="pr-tab-duplicates"
        hidden={activeTab !== "duplicates"}
      >
        {activeTab === "duplicates" && (
          <div className="space-y-4">
            {/* Section 2A: Same-Day / Next-Day Equal-Amount Bank Payout Pairs */}
            <Card className="border-slate-200 bg-white">
              <CardContent className="p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-2.5">
                  <div>
                    <h2 className="text-sm font-bold text-slate-900">
                      A. Same-Day / Next-Day Equal-Amount Bank Payout Pairs ({filteredBankPairs.length})
                    </h2>
                    <p className="text-xs text-slate-500 mt-0.5">
                      Distinct UTRs paid for the identical rupee amount within 24 hours — confirm whether deliberate split tranche (IMPS/UPI cap) or accidental double payment.
                    </p>
                  </div>
                </div>

                {filteredBankPairs.length === 0 ? (
                  <p className="text-xs text-slate-500 py-4 text-center">
                    No equal-amount bank payout pairs match the current filter.
                  </p>
                ) : (
                  <div className="space-y-2.5">
                    {filteredBankPairs.map((pair) => (
                      <div
                        key={pair.pairKey}
                        className="rounded-xl border border-slate-200 p-3 text-xs tabular-nums space-y-2"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <span
                              className={`inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-bold text-white ${
                                pair.entity === "BCC" ? "bg-purple-700" : "bg-[#185ad8]"
                              }`}
                            >
                              {pair.entity}
                            </span>
                            <span className="font-bold text-slate-900">{pair.payeeDisplay}</span>
                            <Badge variant="warning" className="text-[10px]">
                              2 × {fmtExact(pair.amount)}
                            </Badge>
                          </div>
                        </div>

                        <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                          {[pair.first, pair.second].map((leg, idx) => (
                            <div
                              key={leg.txnId}
                              className="rounded-lg border border-slate-200 bg-slate-50/70 p-2.5 flex flex-col justify-between gap-2"
                            >
                              <div>
                                <div className="flex items-center justify-between gap-2">
                                  <span className="font-bold text-slate-800">
                                    Payout #{idx + 1} · {leg.date} · {leg.bank}
                                  </span>
                                  <span className="font-mono text-[11px] font-semibold text-slate-700">
                                    UTR: {leg.reference || "N/A"}
                                  </span>
                                </div>
                                <p className="text-[11px] font-mono text-slate-600 truncate mt-1">
                                  {leg.description}
                                </p>
                                {leg.flagReason && (
                                  <p className="text-[10px] font-semibold text-amber-800 mt-1">
                                    {leg.flagReason}
                                  </p>
                                )}
                              </div>
                              <div className="flex flex-wrap gap-1.5 pt-1">
                                <Button
                                  type="button"
                                  variant="success"
                                  size="sm"
                                  disabled={!mayEdit}
                                  onClick={() =>
                                    openClassifyTxnModal({
                                      txnId: leg.txnId,
                                      entity: pair.entity,
                                      bank: leg.bank,
                                      date: leg.date,
                                      amount: pair.amount,
                                      reference: leg.reference,
                                      description: leg.description,
                                      defaultMode: "VALID_SPLIT_TRANCHE",
                                      modalTitle: "Approve Valid Split Payment Tranche",
                                    })
                                  }
                                  className="min-h-[34px] text-[11px]"
                                >
                                  Approve Split
                                </Button>
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  disabled={!mayEdit}
                                  onClick={() =>
                                    openClassifyTxnModal({
                                      txnId: leg.txnId,
                                      entity: pair.entity,
                                      bank: leg.bank,
                                      date: leg.date,
                                      amount: pair.amount,
                                      reference: leg.reference,
                                      description: leg.description,
                                      defaultMode: "FLAG_DUPLICATE_OVERPAYMENT",
                                      modalTitle: "Reject Duplicate / Flag Overpayment",
                                    })
                                  }
                                  className="min-h-[34px] text-[11px] text-red-700 border-red-200 hover:bg-red-50"
                                >
                                  Reject Duplicate
                                </Button>
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </CardContent>
            </Card>

            {/* Section 2B: 17 Intra-Sheet Repeated Rows in LEDGER.xlsx */}
            <Card className="border-slate-200 bg-white">
              <CardContent className="p-0">
                <div
                  tabIndex={0}
                  role="region"
                  aria-labelledby="pr-sheet-dups-caption"
                  className="overflow-x-auto max-w-full focus-ring rounded-xl"
                >
                  <table className="w-full border-separate border-spacing-0 text-left text-xs tabular-nums">
                    <caption
                      id="pr-sheet-dups-caption"
                      className="px-4 py-3 text-left text-xs font-bold text-slate-900 border-b border-slate-200 bg-slate-50"
                    >
                      B. Repeated Payment Rows Inside LEDGER.xlsx ({filteredSheetDups.length} rows — Strike true duplicates like LITTELE UTR DLXBH00017062296 or confirm distinct ₹1L tranches)
                    </caption>
                    <thead className="sticky top-0 z-10 bg-slate-100 text-[11px] font-bold uppercase tracking-wider text-slate-600">
                      <tr>
                        <th scope="col" className="px-4 py-2.5 border-b border-slate-200">Vendor &amp; Tab</th>
                        <th scope="col" className="px-3 py-2.5 border-b border-slate-200">Date &amp; Ref</th>
                        <th scope="col" className="px-3 py-2.5 border-b border-slate-200 text-right">Amount</th>
                        <th scope="col" className="px-3 py-2.5 border-b border-slate-200">Status &amp; Note</th>
                        <th scope="col" className="px-4 py-2.5 border-b border-slate-200 text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {filteredSheetDups.map((d) => (
                        <tr
                          key={d.entryId}
                          className={`hover:bg-slate-50 ${d.matchStatus === "IGNORED" ? "opacity-60 line-through" : ""}`}
                        >
                          <td className="px-4 py-2.5 border-b border-slate-100">
                            <span
                              className={`inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-bold text-white mr-1.5 ${
                                d.entity === "BCC" ? "bg-purple-700" : "bg-[#185ad8]"
                              }`}
                            >
                              {d.entity}
                            </span>
                            <span className="font-bold text-slate-900">{d.vendorName}</span>
                            <span className="ml-1.5 text-[10px] text-slate-500">[{d.sheetName}]</span>
                          </td>
                          <td className="px-3 py-2.5 border-b border-slate-100 whitespace-nowrap">
                            <span className="font-semibold text-slate-800">{d.entryDate}</span>{" "}
                            <span className="font-mono text-slate-500">· {d.ref || "No Ref"}</span>
                          </td>
                          <td className="px-3 py-2.5 border-b border-slate-100 text-right font-bold text-slate-900">
                            {fmtExact(d.amount)}
                          </td>
                          <td className="px-3 py-2.5 border-b border-slate-100">
                            <Badge
                              variant={d.matchStatus === "IGNORED" ? "default" : "warning"}
                              className="text-[10px]"
                            >
                              {d.matchStatus}
                            </Badge>
                            {d.reviewNote && (
                              <span className="ml-2 text-[11px] text-slate-600">{d.reviewNote}</span>
                            )}
                          </td>
                          <td className="px-4 py-2.5 border-b border-slate-100 text-right whitespace-nowrap">
                            <div className="inline-flex flex-wrap justify-end gap-1.5">
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                disabled={!mayEdit}
                                onClick={() =>
                                  openEditLedgerEntryModal(
                                    d.vendorName,
                                    d.sheetName,
                                    {
                                      id: d.entryId,
                                      entryDate: d.entryDate,
                                      type: d.direction < 0 ? "PAYMENT" : "INVOICE",
                                      direction: d.direction,
                                      amount: d.amount,
                                      ref: d.ref,
                                      note: d.note,
                                      matchStatus: d.matchStatus,
                                      reviewNote: d.reviewNote,
                                      isDuplicateFlagged: true,
                                    },
                                    "MATCHED",
                                    d.reviewNote || "Approved as valid distinct payment tranche"
                                  )
                                }
                                className="min-h-[34px] text-xs"
                              >
                                Approve / Correct
                              </Button>
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                disabled={!mayEdit}
                                onClick={() =>
                                  openEditLedgerEntryModal(
                                    d.vendorName,
                                    d.sheetName,
                                    {
                                      id: d.entryId,
                                      entryDate: d.entryDate,
                                      type: d.direction < 0 ? "PAYMENT" : "INVOICE",
                                      direction: d.direction,
                                      amount: d.amount,
                                      ref: d.ref,
                                      note: d.note,
                                      matchStatus: d.matchStatus,
                                      reviewNote: d.reviewNote,
                                      isDuplicateFlagged: true,
                                    },
                                    "IGNORED",
                                    d.reviewNote ||
                                      "Rejected duplicate row inside LEDGER.xlsx — struck from closing balance"
                                  )
                                }
                                className="min-h-[34px] text-xs gap-1 text-red-700 border-red-200 hover:bg-red-50"
                              >
                                <Copy className="h-3 w-3" />
                                <span>{d.matchStatus === "IGNORED" ? "Rejected" : "Reject Duplicate"}</span>
                              </Button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </CardContent>
            </Card>

            {/* Section 2C: 135 Auto-Blocked Exact Bank Statement Duplicates */}
            <details className="rounded-xl border border-slate-200 bg-white p-3.5 text-xs">
              <summary className="cursor-pointer font-bold text-slate-900">
                C. {data?.duplicatesQueue.blockedDuplicatesCount || 0} Auto-Blocked Exact Statement Duplicates ({data?.duplicatesQueue.blockedDuplicatesDebits || 0} Debits + {data?.duplicatesQueue.blockedDuplicatesCredits || 0} Credits — Already Excluded from Totals)
              </summary>
              <p className="text-slate-600 mt-1.5">
                Includes 130 overlapping Dec 1–16 rows from <span className="font-mono">Acct_Statement_...2592.xls</span> and 5 copy-pasted Sep-10 rows inside <span className="font-mono">HDFC 26-27.xlsx</span> (Rows 1339–1343). None of these are counted in the 4,664 unique transactions.
              </p>
            </details>
          </div>
        )}
      </div>

      {/* TAB 3: CORRECT LEDGER DISCREPANCIES */}
      <div
        role="tabpanel"
        aria-labelledby="pr-tab-ledger"
        hidden={activeTab !== "ledger"}
      >
        {activeTab === "ledger" && (
          <div className="space-y-3">
            {filteredLedgerSheets.length === 0 ? (
              <Card>
                <CardContent className="p-8 text-center text-xs text-slate-500">
                  No ledger sheet discrepancies match the current filter.
                </CardContent>
              </Card>
            ) : (
              filteredLedgerSheets.map((sheet) => {
                const isOpen = expandedSheets[sheet.statementId] ?? !sheet.tiesOut;
                return (
                  <Card key={sheet.statementId} className="border-slate-200 bg-white">
                    <CardContent className="p-4 space-y-3 text-xs tabular-nums">
                      <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                        <div className="space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span
                              className={`inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-bold text-white ${
                                sheet.entity === "BCC" ? "bg-purple-700" : "bg-[#185ad8]"
                              }`}
                            >
                              {sheet.entity}
                            </span>
                            <h3 className="text-sm font-bold text-slate-900">
                              {sheet.vendorName}{" "}
                              <span className="text-xs font-mono text-slate-500">
                                [{sheet.sheetName}]
                              </span>
                            </h3>
                            <Badge variant="warning" className="text-[10px]">
                              UNVERIFIED SHEET
                            </Badge>
                            {!sheet.tiesOut && (
                              <Badge variant="danger" className="text-[10px]">
                                Formula Error: {sheet.sheetFormulaDiff > 0 ? "+" : ""}
                                {fmtExact(sheet.sheetFormulaDiff)}
                              </Badge>
                            )}
                          </div>

                          <p className="text-slate-600">
                            Sheet Claimed Closing:{" "}
                            <span className="font-semibold text-slate-900">
                              {fmtExact(sheet.claimedClosing)}
                            </span>{" "}
                            · True Computed Closing:{" "}
                            <span className="font-bold text-amber-950">
                              {fmtExact(sheet.computedClosing)}
                            </span>
                            {sheet.unrecordedBankCount > 0 && (
                              <span className="text-amber-900 font-semibold">
                                {" "}
                                · Unrecorded Bank Paid: {fmtInr(sheet.unrecordedBankAmount)} (
                                {sheet.unrecordedBankCount})
                              </span>
                            )}
                          </p>

                          <ul className="list-disc pl-4 space-y-0.5 text-slate-700 pt-0.5">
                            {sheet.issueSummary.map((iss, i) => (
                              <li key={i}>{iss}</li>
                            ))}
                          </ul>
                          {sheet.extractionNote && (
                            <p className="text-[11px] text-emerald-800 font-medium pt-0.5">
                              Audit Log: {sheet.extractionNote}
                            </p>
                          )}
                        </div>

                        <div className="flex flex-wrap items-center gap-2 shrink-0">
                          <Button
                            type="button"
                            variant={sheet.tiesOut ? "outline" : "success"}
                            size="sm"
                            disabled={!mayEdit}
                            onClick={() => openResolveSheetModal(sheet)}
                            className="min-h-[38px] text-xs gap-1.5"
                          >
                            <FileSpreadsheet className="h-3.5 w-3.5" />
                            <span>
                              {sheet.tiesOut ? "Review / Add Note" : "Approve True Closing"}
                            </span>
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() =>
                              setExpandedSheets((prev) => ({
                                ...prev,
                                [sheet.statementId]: !isOpen,
                              }))
                            }
                            className="min-h-[38px] text-xs"
                          >
                            {isOpen ? "Hide Rows" : `Inspect Rows (${sheet.entries.length})`}
                          </Button>
                        </div>
                      </div>

                      {isOpen && (
                        <div className="overflow-x-auto border border-slate-200 rounded-lg">
                          <table className="w-full text-left text-xs border-collapse">
                            <thead className="bg-slate-50 text-[11px] font-bold uppercase text-slate-600 border-b border-slate-200">
                              <tr>
                                <th className="px-3 py-2">Date</th>
                                <th className="px-3 py-2">Direction</th>
                                <th className="px-3 py-2">Voucher / Ref</th>
                                <th className="px-3 py-2 text-right">Amount</th>
                                <th className="px-3 py-2">Status &amp; Note</th>
                                <th className="px-3 py-2 text-right">Correct Row</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100">
                              {sheet.entries.map((e) => (
                                <tr
                                  key={e.id}
                                  className={`hover:bg-slate-50 ${
                                    e.matchStatus === "IGNORED" ? "opacity-55 line-through" : ""
                                  }`}
                                >
                                  <td className="px-3 py-2 whitespace-nowrap font-medium">
                                    {e.entryDate}
                                  </td>
                                  <td className="px-3 py-2 whitespace-nowrap">
                                    {e.direction > 0 ? (
                                      <span className="text-red-800 font-semibold">
                                        + Purchase / Bill
                                      </span>
                                    ) : (
                                      <span className="text-emerald-800 font-semibold">
                                        − Payment / Credit
                                      </span>
                                    )}
                                  </td>
                                  <td className="px-3 py-2 font-mono text-[11px] text-slate-700">
                                    {e.ref || "—"}{" "}
                                    {e.note ? (
                                      <span className="font-sans text-slate-500">({e.note})</span>
                                    ) : null}
                                  </td>
                                  <td className="px-3 py-2 text-right font-bold text-slate-900">
                                    {fmtExact(e.amount)}
                                  </td>
                                  <td className="px-3 py-2">
                                    <Badge
                                      variant={
                                        e.isDuplicateFlagged
                                          ? "warning"
                                          : e.matchStatus === "IGNORED"
                                          ? "default"
                                          : "info"
                                      }
                                      className="text-[10px]"
                                    >
                                      {e.isDuplicateFlagged ? "DUP ROW" : e.matchStatus}
                                    </Badge>
                                    {e.reviewNote && (
                                      <span className="ml-1.5 text-[11px] text-slate-600">
                                        {e.reviewNote}
                                      </span>
                                    )}
                                  </td>
                                  <td className="px-3 py-2 text-right whitespace-nowrap">
                                    <div className="inline-flex flex-wrap justify-end gap-1">
                                      <Button
                                        type="button"
                                        variant="outline"
                                        size="sm"
                                        disabled={!mayEdit}
                                        onClick={() =>
                                          openEditLedgerEntryModal(
                                            sheet.vendorName,
                                            sheet.sheetName,
                                            e
                                          )
                                        }
                                        className="min-h-[32px] text-[11px] gap-1"
                                      >
                                        <Edit3 className="h-3 w-3" />
                                        <span>Correct</span>
                                      </Button>
                                      <Button
                                        type="button"
                                        variant="outline"
                                        size="sm"
                                        disabled={!mayEdit}
                                        onClick={() =>
                                          openEditLedgerEntryModal(
                                            sheet.vendorName,
                                            sheet.sheetName,
                                            e,
                                            "IGNORED",
                                            e.reviewNote ||
                                              "Rejected duplicate / invalid sheet entry — excluded from closing balance"
                                          )
                                        }
                                        className="min-h-[32px] text-[11px] text-red-700 border-red-200 hover:bg-red-50"
                                      >
                                        Reject
                                      </Button>
                                    </div>
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </CardContent>
                  </Card>
                );
              })
            )}
          </div>
        )}
      </div>

      {/* TAB 4: CLASSIFY SUSPENSE & UNMATCHED */}
      <div
        role="tabpanel"
        aria-labelledby="pr-tab-suspense"
        hidden={activeTab !== "suspense"}
      >
        {activeTab === "suspense" && (
          <div className="space-y-3">
            <div
              className="flex items-center gap-1.5 overflow-x-auto scrollbar-hide"
              role="group"
              aria-label="Filter suspense and unmatched transactions by bucket"
            >
              {(
                [
                  { key: "ALL", label: `All Suspense & Unmatched (${data?.suspenseQueue.length || 0})` },
                  { key: "SUSPENSE_DRAWINGS", label: "Tagged [SUSPENSE] & Owner Drawings" },
                  {
                    key: "MISSING_VENDOR_LEDGER",
                    label: "Missing Supplier Ledgers (Spinn, Compressor, Kidzauto...)",
                  },
                  {
                    key: "CREDIT_CARD_OR_REPEATED_UPI",
                    label: "Credit Card, Thyagaraju & Repeated Individual UPI",
                  },
                  { key: "CONTRA_OR_STATUTORY", label: "Contra Transfers, GST/TDS & POS Reversals" },
                  { key: "SMALL_STORE_UPI", label: "Small Store / Phone UPI" },
                ] as const
              ).map((b) => (
                <button
                  key={b.key}
                  type="button"
                  aria-pressed={suspenseBucket === b.key}
                  onClick={() => {
                    setSuspenseBucket(b.key);
                    setSuspensePage(1);
                  }}
                  className={`flex-none min-h-[38px] px-3 rounded-lg text-xs font-semibold border whitespace-nowrap transition-colors focus-ring ${
                    suspenseBucket === b.key
                      ? "bg-slate-900 text-white border-slate-900"
                      : "bg-white text-slate-700 border-slate-200 hover:bg-slate-50"
                  }`}
                >
                  {b.label}
                </button>
              ))}
            </div>

            <Card className="border-slate-200 bg-white">
              <CardContent className="p-0">
                <div
                  tabIndex={0}
                  role="region"
                  aria-labelledby="pr-suspense-caption"
                  className="overflow-x-auto max-w-full max-h-[70vh] focus-ring rounded-xl"
                >
                  <table className="w-full border-separate border-spacing-0 text-left text-xs tabular-nums">
                    <caption
                      id="pr-suspense-caption"
                      className="px-4 py-3 text-left text-xs font-bold text-slate-900 border-b border-slate-200 bg-slate-50"
                    >
                      Showing {pagedSuspense.length} of {filteredSuspense.length} item(s) (Page{" "}
                      {suspensePage} of {totalSuspensePages}) — Classify individually; uncertain debits are never auto-booked as expense
                    </caption>
                    <thead className="sticky top-0 z-20 bg-slate-100 text-[11px] font-bold uppercase tracking-wider text-slate-600">
                      <tr>
                        <th scope="col" className="sticky left-0 z-30 bg-slate-100 px-4 py-2.5 border-b border-slate-200">
                          Date &amp; Ref
                        </th>
                        <th scope="col" className="px-3 py-2.5 border-b border-slate-200">Entity &amp; Bank</th>
                        <th scope="col" className="px-3 py-2.5 border-b border-slate-200">Bucket / Payee</th>
                        <th scope="col" className="px-3 py-2.5 border-b border-slate-200">Narration &amp; Review Note</th>
                        <th scope="col" className="px-3 py-2.5 border-b border-slate-200 text-right">Amount</th>
                        <th scope="col" className="px-4 py-2.5 border-b border-slate-200 text-right">Classify</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {pagedSuspense.length === 0 ? (
                        <tr>
                          <td colSpan={6} className="px-4 py-10 text-center text-slate-500">
                            No suspense or unmatched items match the current filter.
                          </td>
                        </tr>
                      ) : (
                        pagedSuspense.map((s) => (
                          <tr key={s.txnId} className="hover:bg-slate-50/80 align-top">
                            <th
                              scope="row"
                              className="sticky left-0 z-10 bg-white px-4 py-2.5 border-b border-slate-100 whitespace-nowrap"
                            >
                              <p className="font-bold text-slate-900">{s.date}</p>
                              <p className="font-mono text-[11px] text-slate-500">
                                {s.reference || "No Ref"}
                              </p>
                            </th>
                            <td className="px-3 py-2.5 border-b border-slate-100 whitespace-nowrap">
                              <span
                                className={`inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-bold text-white mr-1.5 ${
                                  s.entity === "BCC" ? "bg-purple-700" : "bg-[#185ad8]"
                                }`}
                              >
                                {s.entity}
                              </span>
                              <span className="text-slate-700 font-medium">{s.bank}</span>
                            </td>
                            <td className="px-3 py-2.5 border-b border-slate-100 whitespace-nowrap">
                              <Badge variant="warning" className="text-[10px]">
                                {s.payeeLabel}
                              </Badge>
                            </td>
                            <td className="px-3 py-2.5 border-b border-slate-100 min-w-[260px]">
                              <p className="font-mono text-[11px] text-slate-800 break-all line-clamp-2">
                                {s.description}
                              </p>
                              <p className="text-[11px] text-slate-500 mt-0.5">{s.actionHint}</p>
                              {s.flagReason && (
                                <p className="text-[10px] font-semibold text-amber-900 mt-0.5">
                                  {s.flagReason}
                                </p>
                              )}
                            </td>
                            <td className="px-3 py-2.5 border-b border-slate-100 text-right font-bold text-slate-900 whitespace-nowrap">
                              {fmtExact(s.amount)}
                            </td>
                            <td className="px-4 py-2.5 border-b border-slate-100 text-right whitespace-nowrap">
                              <div className="inline-flex flex-wrap justify-end gap-1.5">
                                <Button
                                  type="button"
                                  variant="primary"
                                  size="sm"
                                  disabled={!mayEdit}
                                  onClick={() =>
                                    openClassifyTxnModal({
                                      txnId: s.txnId,
                                      entity: s.entity,
                                      bank: s.bank,
                                      date: s.date,
                                      amount: s.amount,
                                      reference: s.reference,
                                      description: s.description,
                                      defaultMode:
                                        s.subBucket === "MISSING_VENDOR_LEDGER"
                                          ? "LINK_SUGGESTED_VENDOR"
                                          : s.subBucket === "CONTRA_OR_STATUTORY" &&
                                            s.suggestedCategory === "INTERNAL_TRANSFER"
                                          ? "INTERNAL_TRANSFER"
                                          : "STORE_EXPENSE",
                                      modalTitle: "Approve & Classify Bank Transaction",
                                    })
                                  }
                                  className="min-h-[36px] text-xs"
                                >
                                  Approve / Classify
                                </Button>
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  disabled={!mayEdit}
                                  onClick={() =>
                                    openClassifyTxnModal({
                                      txnId: s.txnId,
                                      entity: s.entity,
                                      bank: s.bank,
                                      date: s.date,
                                      amount: s.amount,
                                      reference: s.reference,
                                      description: s.description,
                                      defaultMode: "HOLD_SUSPENSE_VOUCHER_NEEDED",
                                      modalTitle: "Reject / Hold in Suspense (Voucher Required)",
                                    })
                                  }
                                  className="min-h-[36px] text-xs text-red-700 border-red-200 hover:bg-red-50"
                                >
                                  Reject / Hold
                                </Button>
                              </div>
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>

                {totalSuspensePages > 1 && (
                  <div className="px-4 py-3 border-t border-slate-200 flex items-center justify-between text-xs">
                    <span className="text-slate-600 tabular-nums">
                      Page {suspensePage} of {totalSuspensePages} ({filteredSuspense.length} items)
                    </span>
                    <div className="flex items-center gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={suspensePage <= 1}
                        onClick={() => setSuspensePage((p) => Math.max(1, p - 1))}
                        className="min-h-[36px]"
                      >
                        Previous
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={suspensePage >= totalSuspensePages}
                        onClick={() =>
                          setSuspensePage((p) => Math.min(totalSuspensePages, p + 1))
                        }
                        className="min-h-[36px]"
                      >
                        Next
                      </Button>
                    </div>
                  </div>
                )}
              </CardContent>
            </Card>
          </div>
        )}
      </div>

      {/* Native <dialog> Modal for Single-Item Confirmation / Classification (modern-web-guidance Rule 1) */}
      <dialog
        ref={dialogRef}
        aria-labelledby="pr-modal-heading"
        onClose={() => {
          if (dialogRef.current) dialogRef.current.returnValue = "";
          setModal(null);
          setModalError(null);
        }}
        className="m-auto w-[calc(100%-1.5rem)] max-w-lg rounded-2xl border border-slate-200 bg-white p-0 text-slate-900 shadow-2xl backdrop:bg-slate-950/50 backdrop:overflow-hidden [overscroll-behavior:contain]"
      >
        {modal && (
          <form onSubmit={handleSubmitModal} className="p-5 space-y-4 text-xs">
            <div className="flex items-start justify-between gap-3 border-b border-slate-200 pb-3">
              <div>
                <h1 id="pr-modal-heading" className="text-sm font-bold text-slate-900">
                  {modal.kind === "verify_payment"
                    ? "Approve & Post Individual Vendor Payment"
                    : modal.kind === "classify_txn"
                    ? modal.txn.modalTitle || "Review & Classify Individual Bank Transaction"
                    : modal.kind === "edit_ledger_entry"
                    ? `Correct / Reject Ledger Row — ${modal.vendorName} [${modal.sheetName}]`
                    : `Approve / Reconcile Sheet Closing — ${modal.sheet.vendorName} [${modal.sheet.sheetName}]`}
                </h1>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  Single-record human verification · Full audit log recorded
                </p>
              </div>
              <button
                type="button"
                aria-label="Close verification dialog"
                onClick={closeModal}
                className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {modalError && (
              <div
                role="alert"
                className="rounded-lg border border-red-300 bg-red-50 p-2.5 text-xs font-semibold text-red-900 flex items-center gap-2"
              >
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span>{modalError}</span>
              </div>
            )}

            {modal.kind === "verify_payment" && (
              <div className="space-y-3">
                <div className="rounded-lg bg-slate-50 border border-slate-200 p-3 space-y-1 tabular-nums">
                  <div className="flex items-center justify-between">
                    <span className="font-bold text-slate-900">
                      {modal.item.entity} · {modal.item.bank} · {modal.item.date}
                    </span>
                    <span className="text-sm font-bold text-emerald-800">
                      {fmtExact(modal.item.amount)}
                    </span>
                  </div>
                  <p className="font-mono text-[11px] text-slate-700">
                    UTR / Ref: {modal.item.reference || "None"}
                  </p>
                  <p className="font-mono text-[11px] text-slate-500 break-all">
                    {modal.item.description}
                  </p>
                </div>

                <div>
                  <label htmlFor="pr-pay-vendor" className="block font-semibold text-slate-800 mb-1">
                    Confirmed Vendor
                  </label>
                  <select
                    id="pr-pay-vendor"
                    value={payVendorId}
                    onChange={(e) => setPayVendorId(e.target.value)}
                    className="w-full min-h-[40px] rounded-lg border border-slate-300 bg-white px-3 text-xs"
                  >
                    {(data?.vendors || []).map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.name} ({v.code})
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label htmlFor="pr-pay-alloc" className="block font-semibold text-slate-800 mb-1">
                    Payment Allocation Mode
                  </label>
                  <select
                    id="pr-pay-alloc"
                    value={payAllocMode}
                    onChange={(e) => setPayAllocMode(e.target.value as typeof payAllocMode)}
                    className="w-full min-h-[40px] rounded-lg border border-slate-300 bg-white px-3 text-xs"
                  >
                    <option value="ADVANCE">
                      Record as Vendor Advance / Unallocated Payment (Safe when bill not synced yet)
                    </option>
                    <option value="FIFO">
                      Auto-Allocate FIFO across Open BCH Ops Bills (Excess kept unallocated)
                    </option>
                    {(data?.openBillsByVendor[payVendorId] || []).length > 0 && (
                      <option value="BILL">Allocate to Specific Open Bill</option>
                    )}
                  </select>
                </div>

                {payAllocMode === "BILL" && (
                  <div>
                    <label htmlFor="pr-pay-bill" className="block font-semibold text-slate-800 mb-1">
                      Select Open Bill
                    </label>
                    <select
                      id="pr-pay-bill"
                      value={payBillId}
                      onChange={(e) => setPayBillId(e.target.value)}
                      className="w-full min-h-[40px] rounded-lg border border-slate-300 bg-white px-3 text-xs"
                    >
                      {(data?.openBillsByVendor[payVendorId] || []).map((b) => (
                        <option key={b.id} value={b.id}>
                          {b.billNo} — Balance {fmtExact(b.effectiveBalance)} (Due {b.dueDate})
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                <div>
                  <label htmlFor="pr-pay-note" className="block font-semibold text-slate-800 mb-1">
                    Verification Note (Optional)
                  </label>
                  <Input
                    id="pr-pay-note"
                    value={reviewNote}
                    onChange={(e) => setReviewNote(e.target.value)}
                    placeholder="e.g. Verified UTR against ICICI Nov statement & supplier WhatsApp confirmation"
                    className="min-h-[40px] text-xs"
                  />
                </div>
              </div>
            )}

            {modal.kind === "classify_txn" && (
              <div className="space-y-3">
                <div className="rounded-lg bg-slate-50 border border-slate-200 p-3 space-y-1 tabular-nums">
                  <div className="flex items-center justify-between">
                    <span className="font-bold text-slate-900">
                      {modal.txn.entity} · {modal.txn.bank} · {modal.txn.date}
                    </span>
                    <span className="text-sm font-bold text-slate-900">
                      {fmtExact(modal.txn.amount)}
                    </span>
                  </div>
                  <p className="font-mono text-[11px] text-slate-700">
                    Ref: {modal.txn.reference || "None"}
                  </p>
                  <p className="font-mono text-[11px] text-slate-500 break-all">
                    {modal.txn.description}
                  </p>
                </div>

                <div>
                  <label htmlFor="pr-cls-mode" className="block font-semibold text-slate-800 mb-1">
                    Accounting Classification
                  </label>
                  <select
                    id="pr-cls-mode"
                    value={classifyMode}
                    onChange={(e) => setClassifyMode(e.target.value as typeof classifyMode)}
                    className="w-full min-h-[40px] rounded-lg border border-slate-300 bg-white px-3 text-xs"
                  >
                    <option value="HOLD_SUSPENSE_VOUCHER_NEEDED">
                      Hold in Suspense — Supporting Voucher / Clarification Needed
                    </option>
                    <option value="STORE_EXPENSE">
                      Confirm &amp; Post as Store Operating Expense
                    </option>
                    <option value="LINK_SUGGESTED_VENDOR">
                      Link to Supplier (Move to Verify Payments Queue)
                    </option>
                    <option value="OWNER_DRAWINGS">
                      Classify as Owner Drawings / Personal (Non-P&amp;L)
                    </option>
                    <option value="INTERNAL_TRANSFER">
                      Classify as Internal Contra Transfer (BCH ↔ BCC)
                    </option>
                    <option value="STATUTORY_TAX_GST_TDS">
                      Classify as Statutory GST / TDS Challan
                    </option>
                    <option value="POS_REVERSAL_OR_REFUND">
                      Classify as Customer Refund / POS Settlement Reversal
                    </option>
                    <option value="VALID_SPLIT_TRANCHE">
                      Duplicate Check: Confirmed Valid Split Payment Tranche
                    </option>
                    <option value="FLAG_DUPLICATE_OVERPAYMENT">
                      Duplicate Check: Flag as Suspected Double Payment / Recovery Claim
                    </option>
                    <option value="IGNORE_NON_ACCOUNTING">
                      Ignore Line (With Audit Reason)
                    </option>
                  </select>
                </div>

                {classifyMode === "STORE_EXPENSE" && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <div>
                      <label htmlFor="pr-exp-store" className="block font-semibold text-slate-800 mb-1">
                        Assign Store
                      </label>
                      <select
                        id="pr-exp-store"
                        value={expStoreId}
                        onChange={(e) => setExpStoreId(e.target.value)}
                        className="w-full min-h-[40px] rounded-lg border border-slate-300 bg-white px-3 text-xs"
                      >
                        {(data?.stores || []).map((st) => (
                          <option key={st.id} value={st.id}>
                            {st.name}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label htmlFor="pr-exp-cat" className="block font-semibold text-slate-800 mb-1">
                        Expense Category
                      </label>
                      <select
                        id="pr-exp-cat"
                        value={expCategory}
                        onChange={(e) => setExpCategory(e.target.value as ExpenseCategory)}
                        className="w-full min-h-[40px] rounded-lg border border-slate-300 bg-white px-3 text-xs"
                      >
                        {(data?.expenseCategories || []).map((c) => (
                          <option key={c} value={c}>
                            {c.replace(/_/g, " ")}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                )}

                {classifyMode === "LINK_SUGGESTED_VENDOR" && (
                  <div>
                    <label htmlFor="pr-link-vendor" className="block font-semibold text-slate-800 mb-1">
                      Select Supplier
                    </label>
                    <select
                      id="pr-link-vendor"
                      value={linkVendorId}
                      onChange={(e) => setLinkVendorId(e.target.value)}
                      className="w-full min-h-[40px] rounded-lg border border-slate-300 bg-white px-3 text-xs"
                    >
                      <option value="">— Choose Supplier —</option>
                      {(data?.vendors || []).map((v) => (
                        <option key={v.id} value={v.id}>
                          {v.name} ({v.code})
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                <div>
                  <label htmlFor="pr-cls-note" className="block font-semibold text-slate-800 mb-1">
                    Srinu Bhai Review Note {classifyMode !== "STORE_EXPENSE" ? "(Required)" : "(Optional)"}
                  </label>
                  <Input
                    id="pr-cls-note"
                    value={reviewNote}
                    onChange={(e) => setReviewNote(e.target.value)}
                    required={classifyMode !== "STORE_EXPENSE"}
                    placeholder="Explain voucher check, contra match, or owner confirmation..."
                    className="min-h-[40px] text-xs"
                  />
                </div>
              </div>
            )}

            {modal.kind === "edit_ledger_entry" && (
              <div className="space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <div>
                    <label htmlFor="pr-le-date" className="block font-semibold text-slate-800 mb-1">
                      Entry Date
                    </label>
                    <Input
                      id="pr-le-date"
                      type="date"
                      value={editDate}
                      onChange={(e) => setEditDate(e.target.value)}
                      className="min-h-[40px] text-xs"
                    />
                  </div>
                  <div>
                    <label htmlFor="pr-le-amt" className="block font-semibold text-slate-800 mb-1">
                      Amount (₹)
                    </label>
                    <Input
                      id="pr-le-amt"
                      type="number"
                      step="0.01"
                      value={editAmount}
                      onChange={(e) => setEditAmount(e.target.value)}
                      className="min-h-[40px] text-xs"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <div>
                    <label htmlFor="pr-le-dir" className="block font-semibold text-slate-800 mb-1">
                      Entry Sign / Direction
                    </label>
                    <select
                      id="pr-le-dir"
                      value={String(editDirection)}
                      onChange={(e) => setEditDirection(Number(e.target.value) === 1 ? 1 : -1)}
                      className="w-full min-h-[40px] rounded-lg border border-slate-300 bg-white px-3 text-xs"
                    >
                      <option value="1">+1 · Purchase / Bill (Increases Payable)</option>
                      <option value="-1">−1 · Payment / Credit Note (Reduces Payable)</option>
                    </select>
                  </div>
                  <div>
                    <label htmlFor="pr-le-status" className="block font-semibold text-slate-800 mb-1">
                      Reconciliation Status
                    </label>
                    <select
                      id="pr-le-status"
                      value={editStatus}
                      onChange={(e) => setEditStatus(e.target.value as typeof editStatus)}
                      className="w-full min-h-[40px] rounded-lg border border-slate-300 bg-white px-3 text-xs"
                    >
                      <option value="IGNORED">
                        IGNORED — Strike Duplicate Row from Sheet Closing
                      </option>
                      <option value="MATCHED">MATCHED — Confirmed Valid Entry</option>
                      <option value="NEEDS_REVIEW">NEEDS_REVIEW — Flagged for Check</option>
                      <option value="THEY_MISSING">THEY_MISSING — Paid by Us, Missing on Supplier</option>
                      <option value="WE_MISSING">WE_MISSING — On Supplier Sheet, Missing in BCH</option>
                      <option value="DISPUTED">DISPUTED — Disputed Entry</option>
                      <option value="UNMATCHED">UNMATCHED</option>
                    </select>
                  </div>
                </div>

                <div>
                  <label htmlFor="pr-le-ref" className="block font-semibold text-slate-800 mb-1">
                    Voucher / UTR Reference
                  </label>
                  <Input
                    id="pr-le-ref"
                    value={editRef}
                    onChange={(e) => setEditRef(e.target.value)}
                    className="min-h-[40px] text-xs"
                  />
                </div>

                <div>
                  <label htmlFor="pr-le-note" className="block font-semibold text-slate-800 mb-1">
                    Correction Audit Note (Required)
                  </label>
                  <Input
                    id="pr-le-note"
                    required
                    value={reviewNote}
                    onChange={(e) => setReviewNote(e.target.value)}
                    placeholder="e.g. Fixed ₹6 typo (467407 → 467401) to match ICICI Ref S49851276"
                    className="min-h-[40px] text-xs"
                  />
                </div>
              </div>
            )}

            {modal.kind === "resolve_sheet" && (
              <div className="space-y-3">
                <div className="rounded-lg bg-amber-50 border border-amber-200 p-3 space-y-1 tabular-nums text-amber-950">
                  <p className="font-bold">
                    Sheet Claimed Closing: {fmtExact(modal.sheet.claimedClosing)} → True Computed Closing:{" "}
                    {fmtExact(modal.sheet.computedClosing)}
                  </p>
                  <p className="text-[11px]">
                    Note: Resolving the spreadsheet formula error updates the imported sheet closing figure only — it still remains segregated as UNVERIFIED until bills &amp; bank payments are reconciled.
                  </p>
                </div>

                <div>
                  <label htmlFor="pr-sh-mode" className="block font-semibold text-slate-800 mb-1">
                    Resolution Action
                  </label>
                  <select
                    id="pr-sh-mode"
                    value={sheetResolveMode}
                    onChange={(e) =>
                      setSheetResolveMode(e.target.value as typeof sheetResolveMode)
                    }
                    className="w-full min-h-[40px] rounded-lg border border-slate-300 bg-white px-3 text-xs"
                  >
                    <option value="ACCEPT_COMPUTED_CLOSING">
                      Accept True Computed Closing ({fmtExact(modal.sheet.computedClosing)}) &amp; Mark Formula Fixed
                    </option>
                    <option value="ADD_AUDIT_NOTE">
                      Keep Flagged &amp; Save Audit Note Only
                    </option>
                  </select>
                </div>

                <div>
                  <label htmlFor="pr-sh-note" className="block font-semibold text-slate-800 mb-1">
                    Audit Explanation (Required)
                  </label>
                  <Input
                    id="pr-sh-note"
                    required
                    value={reviewNote}
                    onChange={(e) => setReviewNote(e.target.value)}
                    placeholder="e.g. Verified rows 59–60 had blank Excel balance cells; true sheet closing confirmed"
                    className="min-h-[40px] text-xs"
                  />
                </div>
              </div>
            )}

            <div className="flex items-center justify-end gap-2 border-t border-slate-200 pt-3">
              <Button
                ref={cancelBtnRef}
                type="button"
                variant="outline"
                size="sm"
                autoFocus
                disabled={submitting}
                onClick={closeModal}
                className="min-h-[40px]"
              >
                Cancel
              </Button>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                disabled={submitting}
                className="min-h-[40px]"
              >
                {submitting ? "Saving..." : "Save Individual Verification"}
              </Button>
            </div>
          </form>
        )}
      </dialog>
    </div>
  );
}

"use client";

import { useState, useEffect, use, useCallback, useMemo } from "react";
import Link from "next/link";
import {
  CheckCircle2, XCircle, Building2,
  Loader2, CreditCard, Receipt, ChevronDown, ChevronUp, CheckSquare, Square, Layers, RotateCcw, AlertTriangle, Search,
} from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { WorkbenchHeader, KpiTile } from "@/components/ui/workbench";
import { apiTry } from "@/lib/api-client";
import { createLogger } from "@/lib/logger";
import { resolveBankEntity, type LegalEntityCode } from "@/lib/accounts/entity-scope";

const log = createLogger("accounts:reconcile");

interface BankTxn {
  id: string;
  date: string;
  description: string;
  reference: string | null;
  amount: number;
  type: "CREDIT" | "DEBIT";
  balance: number | null;
  matchStatus: string;
  flagReason: string | null;
  suggestedCategory: string | null;
  confidence: number | null;
  suggestedVendor: { id: string; name: string } | null;
  suggestedBill: { id: string; billNo: string; amount: number; paidAmount: number } | null;
  confirmedVendorId: string | null;
  confirmedPaymentId: string | null;
  confirmedExpenseId: string | null;
  processedAt: string | null;
}

interface Statement {
  id: string;
  bank: string;
  legalEntity?: LegalEntityCode;
  legalEntityLabel?: string;
  legalEntityName?: string;
  maskedAccountHint?: string;
  impliedOpeningBalance?: number | null;
  closingBalance?: number | null;
  rawBalanceVariance?: number | null;
  deduplicatedBalanceVariance?: number | null;
  fileName: string;
  fromDate: string | null;
  toDate: string | null;
  totalCredits: number;
  totalDebits: number;
  txnCount: number;
  matchedCount: number;
  flaggedCount: number;
  uploadedBy: { name: string };
  transactions: BankTxn[];
  /** Active stores, for the Expense panels. Served by the review route so no expenses grant is needed. */
  expenseStores: ExpenseStore[];
}

interface ExpenseStore { id: string; name: string; }
interface Vendor { id: string; name: string; code: string; }
interface PendingBill { id: string; billNo: string; amount: number; paidAmount: number; vendorId: string; }

function formatCurrency(n: number) {
  return new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 }).format(n);
}

type FilterKey =
  | "ALL"
  | "PENDING_REVIEW"
  | "SUGGESTED_MATCH"
  | "PARTIALLY_MATCHED"
  | "MATCHED"
  | "DUPLICATE"
  | "FLAGGED"
  | "EXPENSE"
  | "IGNORED";

const FILTERS: { key: FilterKey; label: string }[] = [
  { key: "ALL", label: "All" },
  { key: "PENDING_REVIEW", label: "To Review" },
  { key: "SUGGESTED_MATCH", label: "Suggested" },
  { key: "PARTIALLY_MATCHED", label: "Partial" },
  { key: "MATCHED", label: "Matched" },
  { key: "DUPLICATE", label: "Duplicates" },
  { key: "FLAGGED", label: "Flagged" },
  { key: "EXPENSE", label: "Expenses" },
  { key: "IGNORED", label: "Ignored" },
];

const PENDING_REVIEW_STATUSES = new Set([
  "UNMATCHED",
  "SUGGESTED_MATCH",
  "REQUIRES_REVIEW",
  "PARTIALLY_MATCHED",
  "REVERSED",
]);

const EXPENSE_CATEGORIES = [
  { key: "EXPENSE_SALARY", label: "Salary / Advance" },
  { key: "EXPENSE_RENT", label: "Rent / Maintenance" },
  { key: "EXPENSE_UTILITY", label: "Utility Bills" },
  { key: "EXPENSE_DELIVERY", label: "Delivery / Transport" },
  { key: "EXPENSE_TRANSPORT", label: "Transport" },
  { key: "EXPENSE_OTHER", label: "Other / Misc" },
];

/**
 * The Store row of an Expense panel. Every expense names its store (plan 1210, R6); with one
 * active store it is shown already chosen, with several none is chosen until somebody taps one.
 */
function ExpenseStoreChips({ stores, value, onChange }: {
  stores: ExpenseStore[];
  value: string;
  onChange: (storeId: string) => void;
}) {
  if (stores.length === 0) {
    return (
      <p className="text-[11px] text-amber-700">
        No active store. Add one under Settings › Store management before recording an expense.
      </p>
    );
  }
  return (
    <div className="flex flex-wrap gap-1.5">
      {stores.map((s) => {
        const active = s.id === value;
        return (
          <button key={s.id} type="button" onClick={() => onChange(s.id)} aria-pressed={active}
            className={`min-h-11 px-3 rounded-lg text-xs font-medium border ${
              active ? "bg-purple-600 border-purple-600 text-white" : "bg-white border-purple-200 text-purple-700 hover:bg-purple-100"
            }`}>
            {s.name}
          </button>
        );
      })}
    </div>
  );
}

// Group transactions by flag reason or category for clubbing
function groupTransactions(txns: BankTxn[]): { label: string; txns: BankTxn[] }[] {
  const groups: Record<string, BankTxn[]> = {};
  const ungrouped: BankTxn[] = [];

  for (const t of txns) {
    const key = t.flagReason || t.suggestedCategory || "";
    if (key && !t.processedAt) {
      if (!groups[key]) groups[key] = [];
      groups[key].push(t);
    } else {
      ungrouped.push(t);
    }
  }

  const result: { label: string; txns: BankTxn[] }[] = [];
  // Groups with 2+ items get clubbed together
  for (const [label, items] of Object.entries(groups)) {
    if (items.length >= 2) {
      result.push({ label, txns: items });
    } else {
      ungrouped.push(...items);
    }
  }
  // Ungrouped items as individual entries
  for (const t of ungrouped) {
    result.push({ label: "", txns: [t] });
  }

  // Sort: groups first (by count desc), then individuals by date desc
  result.sort((a, b) => {
    if (a.txns.length > 1 && b.txns.length <= 1) return -1;
    if (a.txns.length <= 1 && b.txns.length > 1) return 1;
    if (a.txns.length > 1 && b.txns.length > 1) return b.txns.length - a.txns.length;
    return new Date(b.txns[0].date).getTime() - new Date(a.txns[0].date).getTime();
  });

  return result;
}

export default function ReconcilePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const [statement, setStatement] = useState<Statement | null>(null);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<FilterKey>("PENDING_REVIEW");
  const [typeFilter, setTypeFilter] = useState<"ALL" | "DEBIT" | "CREDIT">("DEBIT");
  const [searchText, setSearchText] = useState("");
  const [page, setPage] = useState(1);
  const PAGE_SIZE = 50;
  const [processing, setProcessing] = useState<string>("");
  const [bulkProcessing, setBulkProcessing] = useState(false);
  const [actionError, setActionError] = useState("");
  const [loadError, setLoadError] = useState("");
  // The store chosen in whichever Expense panel is open. Reset each time a panel opens, so a
  // store picked for one line is never silently carried onto the next.
  const [expenseStoreId, setExpenseStoreId] = useState("");

  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [pendingBills, setPendingBills] = useState<PendingBill[]>([]);
  const [expandedTxn, setExpandedTxn] = useState<string | null>(null);
  const [selectedVendor, setSelectedVendor] = useState<Record<string, string>>({});
  const [selectedBill, setSelectedBill] = useState<Record<string, string>>({});
  const [multiBillAllocs, setMultiBillAllocs] = useState<Record<string, Record<string, number>>>({});
  const [markAsAdvance, setMarkAsAdvance] = useState<Record<string, boolean>>({});
  const [vendorSearch, setVendorSearch] = useState<Record<string, string>>({});
  const [expenseTxn, setExpenseTxn] = useState<string | null>(null);

  // Multi-select
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkExpenseOpen, setBulkExpenseOpen] = useState(false);
  const [bulkVendorOpen, setBulkVendorOpen] = useState(false);
  const [bulkVendorId, setBulkVendorId] = useState("");
  const [bulkVendorSearch, setBulkVendorSearch] = useState("");

  // Collapsed groups
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());

  // apiTry, not fetch().then(r => r.json()): an expired session answers with the login page,
  // which used to fail silently here and leave "Statement not found" on screen.
  // State is set only in the promise callback, so the mount effect below does not set state
  // synchronously (react-hooks/set-state-in-effect); `loading` already starts true.
  const loadStatement = useCallback(() => {
    apiTry<Statement>(`/api/bank-statements/${id}/review`).then(({ data, error, status }) => {
      if (error) {
        log.error("statement load failed", { statementId: id, status, message: error });
        setLoadError(error);
      } else {
        setLoadError("");
        setStatement(data);
      }
      setLoading(false);
    });
  }, [id]);

  useEffect(() => { loadStatement(); }, [loadStatement]);

  /** Reload after an action — spinner first, as before. */
  const fetchData = () => {
    setLoading(true);
    loadStatement();
  };

  useEffect(() => {
    // Each list loads on its own: one failing no longer blanks the other.
    apiTry<Vendor[]>("/api/vendors?limit=500").then(({ data, error, status }) => {
      if (error) log.error("vendor list load failed", { status, message: error });
      else setVendors(data || []);
    });
    Promise.all([
      apiTry<PendingBill[]>("/api/bills?status=PENDING&limit=500"),
      apiTry<PendingBill[]>("/api/bills?status=PARTIALLY_PAID&limit=500"),
    ]).then(([p1, p2]) => {
      if (p1.error && p2.error) {
        log.error("pending bills load failed", { status: p1.status, message: p1.error });
      } else {
        const merged = [...(p1.data || []), ...(p2.data || [])];
        setPendingBills(merged);
      }
    });
  }, []);

  const handleAction = async (txnId: string, action: string, extra?: Record<string, unknown>) => {
    setProcessing(txnId);
    setActionError("");
    const { error, status } = await apiTry(`/api/bank-statements/${id}/review`, {
      method: "POST",
      json: { txnId, action, ...extra },
    });
    setProcessing("");
    if (error) {
      log.error("reconcile action failed", { statementId: id, txnId, action, status, message: error });
      setActionError(error);
      // 409: somebody (or an earlier tap) already processed this line. Close the panel and
      // reload so the line shows what actually happened to it.
      if (status === 409) {
        setExpandedTxn(null);
        setExpenseTxn(null);
        fetchData();
      }
      return;
    }
    setExpandedTxn(null);
    setExpenseTxn(null);
    fetchData();
  };

  const handleBulkAction = async (action: string, extra?: Record<string, unknown>) => {
    if (selected.size === 0) return;
    setBulkProcessing(true);
    setActionError("");
    const txnIds = Array.from(selected);
    const { error, status } = await apiTry(`/api/bank-statements/${id}/review`, {
      method: "POST",
      json: { txnIds, action, ...extra },
    });
    setBulkProcessing(false);
    if (error) {
      log.error("reconcile bulk action failed", { statementId: id, action, count: txnIds.length, status, message: error });
      setActionError(error);
      if (status !== 409) return;
    }
    setSelected(new Set());
    setBulkExpenseOpen(false);
    setBulkVendorOpen(false);
    setBulkVendorId("");
    fetchData();
  };

  const expenseStores = statement?.expenseStores ?? [];
  // One active store → it is the answer, already chosen (E5). Otherwise whatever was tapped,
  // provided it is still one of the active stores.
  const chosenStoreId = expenseStores.length === 1
    ? expenseStores[0].id
    : expenseStores.some((s) => s.id === expenseStoreId) ? expenseStoreId : "";

  const handleManualPayment = (txnId: string) => {
    const vendorId = selectedVendor[txnId];
    if (!vendorId) return;
    const isAdv = Boolean(markAsAdvance[txnId]);
    const allocMap = multiBillAllocs[txnId] || {};
    const billAllocations = Object.entries(allocMap)
      .filter(([, amt]) => amt > 0)
      .map(([billId, amount]) => ({ billId, amount }));

    if (isAdv) {
      handleAction(txnId, "confirm_payment", { vendorId, isAdvance: true });
    } else if (billAllocations.length > 0) {
      handleAction(txnId, "confirm_payment", { vendorId, billAllocations });
    } else {
      handleAction(txnId, "confirm_payment", {
        vendorId,
        billId: selectedBill[txnId] || undefined,
        autoAllocateFifo: !selectedBill[txnId],
      });
    }
  };

  const filtered = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    return (
      statement?.transactions.filter((t) => {
        if (typeFilter !== "ALL" && t.type !== typeFilter) return false;
        if (filter !== "ALL") {
          if (filter === "PENDING_REVIEW") {
            if (!PENDING_REVIEW_STATUSES.has(t.matchStatus)) return false;
          } else if (filter === "FLAGGED") {
            if (t.matchStatus !== "FLAGGED" && t.matchStatus !== "REQUIRES_REVIEW") return false;
          } else if (t.matchStatus !== filter) {
            return false;
          }
        }
        if (q) {
          const hay = `${t.description} ${t.reference || ""} ${t.suggestedVendor?.name || ""} ${t.suggestedCategory || ""} ${t.amount}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      }) || []
    );
  }, [statement, filter, typeFilter, searchText]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pagedFiltered = useMemo(
    () => filtered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE),
    [filtered, safePage]
  );

  const grouped = useMemo(() => groupTransactions(pagedFiltered), [pagedFiltered]);

  const counts = useMemo(() => {
    const base =
      statement?.transactions.filter((t) => typeFilter === "ALL" || t.type === typeFilter) || [];
    return {
      ALL: base.length,
      PENDING_REVIEW: base.filter((t) => PENDING_REVIEW_STATUSES.has(t.matchStatus)).length,
      SUGGESTED_MATCH: base.filter((t) => t.matchStatus === "SUGGESTED_MATCH").length,
      PARTIALLY_MATCHED: base.filter((t) => t.matchStatus === "PARTIALLY_MATCHED").length,
      MATCHED: base.filter((t) => t.matchStatus === "MATCHED").length,
      DUPLICATE: base.filter((t) => t.matchStatus === "DUPLICATE").length,
      FLAGGED: base.filter(
        (t) => t.matchStatus === "FLAGGED" || t.matchStatus === "REQUIRES_REVIEW"
      ).length,
      EXPENSE: base.filter((t) => t.matchStatus === "EXPENSE").length,
      IGNORED: base.filter((t) => t.matchStatus === "IGNORED").length,
    };
  }, [statement, typeFilter]);

  const getFilteredVendors = (search: string) => {
    const q = search.toLowerCase();
    if (!q) return vendors;
    return vendors.filter((v) => v.name.toLowerCase().includes(q) || v.code.toLowerCase().includes(q));
  };

  const getVendorBills = (vendorId: string) => pendingBills.filter((b) => b.vendorId === vendorId);

  const toggleSelect = (txnId: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(txnId)) next.delete(txnId);
      else next.add(txnId);
      return next;
    });
  };

  const toggleGroupSelect = (txns: BankTxn[]) => {
    const actionable = txns.filter((t) => !t.processedAt && t.type === "DEBIT" && t.matchStatus !== "DUPLICATE");
    const allSelected = actionable.every((t) => selected.has(t.id));
    setSelected((prev) => {
      const next = new Set(prev);
      for (const t of actionable) {
        if (allSelected) next.delete(t.id);
        else next.add(t.id);
      }
      return next;
    });
  };

  const selectAll = () => {
    const actionable = filtered.filter((t) => !t.processedAt && t.type === "DEBIT" && t.matchStatus !== "DUPLICATE");
    const allSelected = actionable.every((t) => selected.has(t.id));
    setSelected(allSelected ? new Set() : new Set(actionable.map((t) => t.id)));
  };

  const toggleGroupCollapse = (label: string) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(label)) next.delete(label);
      else next.add(label);
      return next;
    });
  };

  const actionableCount = filtered.filter((t) => !t.processedAt && t.type === "DEBIT" && t.matchStatus !== "DUPLICATE").length;
  const selectedTotal = filtered.filter((t) => selected.has(t.id)).reduce((s, t) => s + t.amount, 0);

  if (loading) {
    return <div className="flex items-center justify-center py-12"><div className="h-6 w-6 border-2 border-slate-900 border-t-transparent rounded-full animate-spin" /></div>;
  }

  if (!statement) {
    return (
      <div className="text-center py-12">
        <p className={`text-sm ${loadError ? "text-red-600" : "text-slate-400"}`}>{loadError || "Statement not found"}</p>
        {loadError && <button onClick={() => fetchData()} className="text-sm text-slate-700 underline mt-2 mr-4 inline-block">Retry</button>}
        <Link href="/accounts/bank-upload" className="text-sm text-blue-600 underline mt-2 inline-block">Back</Link>
      </div>
    );
  }

  const renderTxnCard = (txn: BankTxn, compact = false) => {
    const isDebit = txn.type === "DEBIT";
    const isDuplicate = txn.matchStatus === "DUPLICATE";
    const isProcessing = processing === txn.id;
    const isProcessed = Boolean(txn.processedAt) && txn.matchStatus !== "PARTIALLY_MATCHED" && txn.matchStatus !== "REVERSED";
    const isExpanded = expandedTxn === txn.id;
    const isChecked = selected.has(txn.id);
    const vendorBills = getVendorBills(selectedVendor[txn.id] || "");
    const txnMultiAllocs = multiBillAllocs[txn.id] || {};
    const txnAllocTotal = Object.values(txnMultiAllocs).reduce((s, v) => s + (v || 0), 0);

    return (
      <div key={txn.id} className={`${compact ? "py-2 border-b border-slate-100 last:border-0" : ""}`}>
        <div className="flex items-start gap-2">
          {/* Checkbox */}
          {!isProcessed && !isDuplicate && isDebit && (
            <button
              type="button"
              onClick={() => toggleSelect(txn.id)}
              aria-label="Select transaction"
              className="min-h-[44px] min-w-[44px] -ml-2 -mt-2 inline-flex items-center justify-center shrink-0"
            >
              {isChecked
                ? <CheckSquare className="h-4 w-4 text-slate-900" />
                : <Square className="h-4 w-4 text-slate-400" />}
            </button>
          )}

          <div className="flex-1 min-w-0">
            <div className="flex items-start justify-between gap-2">
              <div className="flex-1 min-w-0">
                <p className="text-xs text-slate-500 tabular-nums">
                  {new Date(txn.date).toLocaleDateString("en-IN")}
                  {txn.reference && <span className="font-mono"> · {txn.reference}</span>}
                </p>
                <p className={`text-slate-800 mt-0.5 ${compact ? "text-xs truncate" : "text-sm font-medium line-clamp-2"}`}>{txn.description}</p>
              </div>
              <div className="text-right shrink-0 tabular-nums">
                <p className={`text-sm font-bold ${isDebit ? "text-red-700" : "text-green-700"}`}>
                  {isDebit ? "-" : "+"}{formatCurrency(txn.amount)}
                </p>
                {!compact && txn.balance !== null && (
                  <p className="text-[11px] text-slate-400">Bal: {formatCurrency(txn.balance)}</p>
                )}
              </div>
            </div>

            {/* Match classification badge & AI/Deterministic Suggestion */}
            {!compact && (
              <div className="flex items-center gap-1.5 flex-wrap mt-1">
                <Badge
                  variant={
                    txn.matchStatus === "MATCHED"
                      ? "success"
                      : txn.matchStatus === "SUGGESTED_MATCH" || txn.matchStatus === "PARTIALLY_MATCHED"
                        ? "info"
                        : txn.matchStatus === "DUPLICATE" || txn.matchStatus === "FLAGGED"
                          ? "danger"
                          : "warning"
                  }
                >
                  {txn.matchStatus.replace(/_/g, " ")}
                </Badge>
                {txn.suggestedCategory && txn.suggestedCategory !== "DUPLICATE" && (
                  <Badge variant="default" className="text-[10px]">
                    {txn.suggestedCategory.replace(/_/g, " ")}
                  </Badge>
                )}
                {txn.flagReason && (
                  <span className="text-[11px] text-amber-800">{txn.flagReason}</span>
                )}
              </div>
            )}

            {isDuplicate && (
              <div className="bg-red-50 border border-red-200 rounded-md p-2 mt-1.5 text-[11px] text-red-800 flex items-center gap-1.5">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                <span>Duplicate bank transaction fingerprint detected — posting blocked to prevent double payment.</span>
              </div>
            )}

            {!compact && txn.suggestedVendor && txn.matchStatus !== "IGNORED" && !isDuplicate && (
              <div className="bg-blue-50 rounded-md p-2 mb-2 mt-1.5 text-[11px]">
                <div className="flex items-center gap-1">
                  <Building2 className="h-3 w-3 text-blue-500" />
                  <span className="font-medium text-blue-800">Suggested Match (Unconfirmed): {txn.suggestedVendor.name}</span>
                  {txn.confidence && <Badge variant="info" className="text-[9px] px-1 py-0">{Math.round(txn.confidence * 100)}%</Badge>}
                </div>
                {txn.suggestedBill && (
                  <p className="text-blue-600 ml-4">Bill {txn.suggestedBill.billNo} — Bal: {formatCurrency(txn.suggestedBill.amount - txn.suggestedBill.paidAmount)}</p>
                )}
              </div>
            )}

            {/* Status + 1-click Reversal on confirmed payments */}
            {isProcessed && (
              <div className="flex items-center justify-between gap-2 mt-1.5">
                <div className="flex items-center gap-1">
                  <CheckCircle2 className="h-3 w-3 text-green-500" />
                  <span className="text-[11px] text-green-700 font-medium">
                    {txn.matchStatus === "MATCHED" ? "Payment confirmed & allocated" : txn.matchStatus === "EXPENSE" ? "Expense recorded" : txn.matchStatus === "IGNORED" ? "Ignored" : "Processed"}
                  </span>
                </div>
                {txn.matchStatus === "MATCHED" && txn.confirmedPaymentId && (
                  <button
                    type="button"
                    disabled={isProcessing}
                    onClick={() => {
                      const reason = window.prompt("Reason for reversing this bank payment confirmation:", "Reconciliation adjustment");
                      if (!reason || reason.trim().length < 3) return;
                      void handleAction(txn.id, "reverse_payment", { reason: reason.trim() });
                    }}
                    className="inline-flex items-center gap-1 min-h-[32px] px-2.5 rounded-md border border-red-200 text-[11px] font-semibold text-red-700 hover:bg-red-50 disabled:opacity-50"
                  >
                    <RotateCcw className="h-3 w-3" /> Reverse Payment
                  </button>
                )}
              </div>
            )}

            {/* Individual actions (only when NOT in multi-select mode, not duplicate, and not compact) */}
            {!isProcessed && !isDuplicate && isDebit && selected.size === 0 && !compact && (
              <div className="space-y-2 mt-2">
                <div className="flex gap-1.5 flex-wrap">
                  {txn.suggestedVendor && (
                    <button type="button" onClick={() => handleAction(txn.id, "confirm_payment", { vendorId: txn.suggestedVendor!.id, billId: txn.suggestedBill?.id })}
                      disabled={isProcessing} className="min-h-[38px] flex items-center gap-1 bg-green-700 hover:bg-green-800 text-white px-3 rounded-lg text-xs font-semibold disabled:opacity-50">
                      {isProcessing ? <Loader2 className="h-3 w-3 animate-spin" /> : <CreditCard className="h-3 w-3" />} Confirm
                    </button>
                  )}
                  <button type="button" onClick={() => { setExpandedTxn(isExpanded ? null : txn.id); setExpenseTxn(null); }}
                    className="min-h-[38px] flex items-center gap-1 bg-white border border-slate-300 text-slate-800 hover:bg-slate-50 px-3 rounded-lg text-xs font-semibold">
                    <Building2 className="h-3 w-3" /> Vendor {isExpanded ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
                  </button>
                  <button type="button" onClick={() => { setExpenseTxn(expenseTxn === txn.id ? null : txn.id); setExpandedTxn(null); setExpenseStoreId(""); setActionError(""); }}
                    className="min-h-[38px] flex items-center gap-1 bg-[#185ad8] hover:bg-[#1047b3] text-white px-3 rounded-lg text-xs font-semibold transition-colors">
                    <Receipt className="h-3 w-3" /> Expense {expenseTxn === txn.id ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
                  </button>
                  <button type="button" onClick={() => handleAction(txn.id, "ignore")} disabled={isProcessing}
                    className="min-h-[38px] flex items-center gap-1 bg-slate-100 hover:bg-slate-200 text-slate-600 px-3 rounded-lg text-xs font-semibold disabled:opacity-50">
                    <XCircle className="h-3 w-3" /> Skip
                  </button>
                </div>

                {expenseTxn === txn.id && (
                  <div className="bg-purple-50 border border-purple-200 rounded-lg p-2.5">
                    <p className="text-[10px] font-medium text-purple-700 mb-1.5">Store:</p>
                    <ExpenseStoreChips stores={expenseStores} value={chosenStoreId} onChange={setExpenseStoreId} />
                    <p className="text-[10px] font-medium text-purple-700 mt-2.5 mb-1.5">
                      Expense type:{!chosenStoreId && expenseStores.length > 1 && <span className="text-amber-700 font-normal"> pick the store first</span>}
                    </p>
                    <div className="grid grid-cols-2 gap-1.5">
                      {EXPENSE_CATEGORIES.map((cat) => (
                        <button key={cat.key} onClick={() => handleAction(txn.id, "confirm_expense", { category: cat.key, storeId: chosenStoreId })}
                          disabled={isProcessing || !chosenStoreId} className="py-1.5 px-2 rounded-lg text-xs font-medium bg-white border border-purple-200 text-purple-700 hover:bg-purple-100 disabled:opacity-50">
                          {isProcessing ? "..." : cat.label}
                        </button>
                      ))}
                    </div>
                    {actionError && <p className="text-[11px] text-red-600 mt-2">{actionError}</p>}
                  </div>
                )}

                {isExpanded && (
                  <div className="bg-slate-50 border border-slate-200 rounded-lg p-3 space-y-2">
                    <p className="text-[11px] font-semibold text-slate-700">Select vendor</p>
                    <input type="text" placeholder="Search vendor..." value={vendorSearch[txn.id] || ""}
                      autoCorrect="off" autoCapitalize="none" spellCheck={false}
                      onChange={(e) => setVendorSearch((prev) => ({ ...prev, [txn.id]: e.target.value }))}
                      className="w-full min-h-[40px] text-xs border border-slate-300 rounded-lg px-2.5 py-1.5 bg-white" />
                    <select value={selectedVendor[txn.id] || ""}
                      onChange={(e) => { setSelectedVendor((prev) => ({ ...prev, [txn.id]: e.target.value })); setSelectedBill((prev) => { const n = { ...prev }; delete n[txn.id]; return n; }); }}
                      className="w-full min-h-[40px] text-xs border border-slate-300 rounded-lg px-2 py-1.5 bg-white text-slate-800">
                      <option value="">Select vendor</option>
                      {getFilteredVendors(vendorSearch[txn.id] || "").map((v) => (
                        <option key={v.id} value={v.id}>{v.name} ({v.code})</option>
                      ))}
                    </select>
                    {selectedVendor[txn.id] && (
                      <label className="flex items-center gap-2 text-xs text-slate-700 py-1 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={Boolean(markAsAdvance[txn.id])}
                          onChange={(e) =>
                            setMarkAsAdvance((prev) => ({ ...prev, [txn.id]: e.target.checked }))
                          }
                          className="h-4 w-4 rounded border-slate-300"
                        />
                        <span>Record as Vendor Advance / Unallocated Payment</span>
                      </label>
                    )}
                    {selectedVendor[txn.id] && !markAsAdvance[txn.id] && vendorBills.length > 0 && (
                      <div className="space-y-1.5">
                        <p className="text-[11px] font-semibold text-slate-700">
                          Allocate across 1 or multiple open bills (leave unchecked for FIFO):
                        </p>
                        <div className="max-h-44 overflow-y-auto border border-slate-200 rounded-lg bg-white divide-y divide-slate-100">
                          {vendorBills.map((b) => {
                            const due = Math.max(0, b.amount - b.paidAmount);
                            const currentAlloc = txnMultiAllocs[b.id] || 0;
                            const checked = currentAlloc > 0;
                            return (
                              <div key={b.id} className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-xs">
                                <label className="flex items-center gap-2 cursor-pointer min-w-0">
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    onChange={() => {
                                      setMultiBillAllocs((prev) => {
                                        const cur = { ...(prev[txn.id] || {}) };
                                        if (cur[b.id]) {
                                          delete cur[b.id];
                                        } else {
                                          const rem = Math.max(0, txn.amount - txnAllocTotal);
                                          cur[b.id] = rem > 0 ? Math.min(due, rem) : Math.min(due, txn.amount);
                                        }
                                        return { ...prev, [txn.id]: cur };
                                      });
                                    }}
                                    className="h-4 w-4 rounded border-slate-300"
                                  />
                                  <span className="font-mono font-semibold truncate">{b.billNo}</span>
                                  <span className="text-slate-500 tabular-nums">Due {formatCurrency(due)}</span>
                                </label>
                                {checked && (
                                  <input
                                    type="number"
                                    min="0.01"
                                    max={Math.min(due, txn.amount)}
                                    step="0.01"
                                    value={currentAlloc}
                                    onChange={(e) => {
                                      const val = parseFloat(e.target.value) || 0;
                                      setMultiBillAllocs((prev) => ({
                                        ...prev,
                                        [txn.id]: { ...(prev[txn.id] || {}), [b.id]: val },
                                      }));
                                    }}
                                    className="w-24 px-2 py-1 text-right text-xs border border-slate-300 rounded tabular-nums"
                                  />
                                )}
                              </div>
                            );
                          })}
                        </div>
                        {txnAllocTotal > 0 && (
                          <p className="text-[11px] text-slate-600 tabular-nums">
                            Allocating {formatCurrency(txnAllocTotal)} of {formatCurrency(txn.amount)}
                            {txnAllocTotal < txn.amount && (
                              <span className="text-amber-700">
                                {" "}· Remainder {formatCurrency(txn.amount - txnAllocTotal)} stays unallocated
                              </span>
                            )}
                          </p>
                        )}
                      </div>
                    )}
                    <button type="button" onClick={() => handleManualPayment(txn.id)} disabled={!selectedVendor[txn.id] || isProcessing}
                      className="w-full min-h-[44px] flex items-center justify-center gap-1.5 bg-[#11633e] hover:bg-[#0d4f31] text-white py-2 rounded-lg text-xs font-semibold transition-colors disabled:opacity-50 tabular-nums">
                      {isProcessing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <CreditCard className="h-3.5 w-3.5" />}
                      Record Payment ({formatCurrency(txn.amount)})
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="pb-20">
      {actionError && (
        <div className="bg-red-50 border border-red-200 rounded-lg p-2.5 mb-3 text-xs text-red-700">
          {actionError}
          <button onClick={() => setActionError("")} className="ml-2 underline">dismiss</button>
        </div>
      )}
      {loadError && (
        <div className="bg-red-50 border border-red-200 rounded-lg p-2.5 mb-3 text-xs text-red-700">
          Could not refresh: {loadError}
          <button onClick={() => fetchData()} className="ml-2 underline">retry</button>
        </div>
      )}

      <WorkbenchHeader
        backHref="/accounts/bank-upload"
        backLabel="Bank Upload"
        eyebrow={`${statement.bank} · ${(statement.legalEntityName || resolveBankEntity(statement.bank).legalName)}`}
        title="Statement Reconciliation"
        badge={
          <span
            className={`inline-flex items-center rounded px-2 py-0.5 text-[10px] font-bold text-white ${
              (statement.legalEntity || resolveBankEntity(statement.bank).code) === "BCC"
                ? "bg-purple-700"
                : "bg-[#185ad8]"
            }`}
          >
            {(statement.legalEntity || resolveBankEntity(statement.bank).code) === "BCC"
              ? "BCC · BHARATH CYCLE CENTRE"
              : "BCH · BHARATH CYCLE HUB"}
          </span>
        }
        subtitle={
          <span className="tabular-nums">
            {statement.fileName} · {statement.txnCount} transactions
            {statement.impliedOpeningBalance !== null && statement.impliedOpeningBalance !== undefined
              ? ` · Open: ₹${statement.impliedOpeningBalance.toLocaleString("en-IN")}`
              : ""}
            {statement.closingBalance !== null && statement.closingBalance !== undefined
              ? ` · Close: ₹${statement.closingBalance.toLocaleString("en-IN")}`
              : ""}
            {statement.deduplicatedBalanceVariance !== null && statement.deduplicatedBalanceVariance !== undefined
              ? Math.abs(statement.rawBalanceVariance || 0) > 0.01 && Math.abs(statement.deduplicatedBalanceVariance) <= 0.01
                ? ` · Raw Sheet Var: ₹${(statement.rawBalanceVariance || 0).toLocaleString("en-IN")} → Deduplicated Net Var: ₹0.00`
                : ` · Net Var: ₹${statement.deduplicatedBalanceVariance.toLocaleString("en-IN")}`
              : ""}
          </span>
        }
        className="mb-3"
      />

      {/* Summary */}
      <div className="grid grid-cols-3 gap-2 mb-3">
        <KpiTile label="Credits" value={formatCurrency(statement.totalCredits)} tone="success" />
        <KpiTile label="Debits" value={formatCurrency(statement.totalDebits)} tone="danger" />
        <KpiTile label="To Review" value={counts.PENDING_REVIEW} tone="info" />
      </div>

      {/* Search + Debit/Credit Toggle */}
      <div className="flex flex-col sm:flex-row gap-2 mb-3">
        <div className="relative flex-1">
          <Search className="h-4 w-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchText}
            onChange={(e) => {
              setSearchText(e.target.value);
              setPage(1);
            }}
            placeholder="Search narration, UTR / Txn ID, vendor, tag, or amount..."
            className="w-full min-h-[40px] pl-9 pr-3 text-xs border border-slate-300 rounded-lg bg-white"
          />
        </div>
        <div className="flex gap-1 bg-white border border-slate-200 rounded-lg p-1 shrink-0">
          {(["DEBIT", "CREDIT", "ALL"] as const).map((tp) => (
            <button
              key={tp}
              type="button"
              onClick={() => {
                setTypeFilter(tp);
                setPage(1);
              }}
              className={`min-h-[32px] px-3 rounded-md text-xs font-semibold transition-colors ${
                typeFilter === tp ? "bg-slate-900 text-white" : "text-slate-600 hover:bg-slate-100"
              }`}
            >
              {tp === "DEBIT" ? "Outflows (Dr)" : tp === "CREDIT" ? "Inflows (Cr)" : "All Types"}
            </button>
          ))}
        </div>
      </div>

      {/* Filters */}
      <search aria-label="Filter statement transactions" className="flex gap-1.5 overflow-x-auto scrollbar-hide mb-3 pb-1">
        {FILTERS.map((f) => (
          <button key={f.key} type="button" aria-pressed={filter === f.key} onClick={() => { setFilter(f.key); setSelected(new Set()); setPage(1); }}
            className={`shrink-0 min-h-[40px] px-3 rounded-lg text-xs font-semibold border transition-colors tabular-nums ${
              filter === f.key ? "bg-[#185ad8] text-white border-[#185ad8]" : "bg-white text-slate-600 border-slate-200 hover:bg-slate-50"
            }`}>
            {f.label}{counts[f.key] > 0 ? ` (${counts[f.key]})` : ""}
          </button>
        ))}
      </search>

      {/* Select All toggle */}
      {actionableCount > 0 && (
        <div className="flex items-center justify-between mb-2">
          <button onClick={selectAll} className="flex items-center gap-1.5 text-xs text-slate-500 hover:text-slate-700">
            {selected.size === actionableCount
              ? <CheckSquare className="h-3.5 w-3.5 text-blue-600" />
              : <Square className="h-3.5 w-3.5" />}
            Select all ({actionableCount})
          </button>
          {selected.size > 0 && (
            <p className="text-[10px] text-blue-600 font-medium">{selected.size} selected — {formatCurrency(selectedTotal)}</p>
          )}
        </div>
      )}

      {/* Grouped Transactions */}
      <div className="space-y-2">
        {grouped.map((group, gi) => {
          if (group.txns.length === 1) {
            // Single transaction — render as card
            const txn = group.txns[0];
            return (
              <Card key={txn.id} className={`${
                txn.matchStatus === "FLAGGED" ? "border-red-200 bg-red-50/30" :
                txn.matchStatus === "MATCHED" ? "border-green-200 bg-green-50/30" :
                txn.matchStatus === "EXPENSE" ? "border-purple-200 bg-purple-50/30" :
                txn.matchStatus === "IGNORED" ? "border-slate-200 opacity-50" : ""
              }`}>
                <CardContent className="p-3">{renderTxnCard(txn)}</CardContent>
              </Card>
            );
          }

          // Grouped transactions
          const isCollapsed = collapsedGroups.has(group.label);
          const groupTotal = group.txns.reduce((s, t) => s + t.amount, 0);
          const actionable = group.txns.filter((t) => !t.processedAt && t.type === "DEBIT");
          const allGroupSelected = actionable.length > 0 && actionable.every((t) => selected.has(t.id));

          return (
            <Card key={`group-${gi}-${group.label}`} className="border-amber-200 bg-amber-50/30">
              <CardContent className="p-0">
                {/* Group Header. It is a DIV, not a button: the select-all control below sits
                    inside it, and a <button> inside a <button> is invalid HTML — React's
                    validateDOMNesting warned on every render of this list. So collapse/expand is
                    an absolutely-positioned overlay button covering the header, and the select
                    button sits above it on z-10. Both stay real buttons; neither contains the other. */}
                <div className="relative w-full p-3 flex items-center gap-2 text-left rounded-xl focus-within:ring-2 focus-within:ring-slate-900">
                  <button
                    onClick={() => toggleGroupCollapse(group.label)}
                    aria-label={`${isCollapsed ? "Expand" : "Collapse"} ${group.label}`}
                    className="absolute inset-0 z-0 rounded-xl focus:outline-none"
                  />
                  <Layers className="h-4 w-4 text-amber-600 shrink-0" />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <p className="text-xs font-semibold text-slate-800 truncate">{group.label}</p>
                      <Badge variant="warning" className="text-[9px] shrink-0">{group.txns.length} txns</Badge>
                    </div>
                    <p className="text-[10px] text-slate-500">Total: {formatCurrency(groupTotal)}</p>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {actionable.length > 0 && (
                      <button onClick={() => toggleGroupSelect(group.txns)}
                        className="relative z-10 p-1">
                        {allGroupSelected
                          ? <CheckSquare className="h-4 w-4 text-blue-600" />
                          : <Square className="h-4 w-4 text-slate-300" />}
                      </button>
                    )}
                    {isCollapsed ? <ChevronDown className="h-4 w-4 text-slate-400" /> : <ChevronUp className="h-4 w-4 text-slate-400" />}
                  </div>
                </div>

                {/* Group Items (collapsible) */}
                {!isCollapsed && (
                  <div className="px-3 pb-3 border-t border-amber-100">
                    {group.txns.map((txn) => renderTxnCard(txn, true))}
                  </div>
                )}
              </CardContent>
            </Card>
          );
        })}

        {filtered.length === 0 && (
          <div className="text-center py-8">
            <CheckCircle2 className="h-6 w-6 text-slate-300 mx-auto mb-1" />
            <p className="text-xs text-slate-400">{filter === "PENDING_REVIEW" ? "All transactions reviewed!" : "No transactions in this category"}</p>
          </div>
        )}

        {filtered.length > PAGE_SIZE && (
          <div className="flex items-center justify-between pt-3 text-xs text-slate-600">
            <span className="tabular-nums">
              Showing {(safePage - 1) * PAGE_SIZE + 1}–{Math.min(safePage * PAGE_SIZE, filtered.length)} of{" "}
              {filtered.length.toLocaleString("en-IN")} transactions
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={safePage <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                className="min-h-[36px] px-3 rounded-lg border border-slate-300 bg-white font-semibold disabled:opacity-40"
              >
                Prev
              </button>
              <span className="font-semibold tabular-nums">
                Page {safePage} of {totalPages}
              </span>
              <button
                type="button"
                disabled={safePage >= totalPages}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                className="min-h-[36px] px-3 rounded-lg border border-slate-300 bg-white font-semibold disabled:opacity-40"
              >
                Next
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Bulk Action Bar (sticky bottom) */}
      {selected.size > 0 && (
        <div className="fixed above-nav left-0 right-0 bg-white border-t border-slate-200 shadow-lg p-3 z-50">
          <div className="max-w-lg mx-auto">
            <p className="text-xs text-slate-600 mb-2 text-center">
              {selected.size} selected — {formatCurrency(selectedTotal)}
            </p>

            {!bulkExpenseOpen && !bulkVendorOpen && (
              <div className="flex gap-2">
                <button onClick={() => { setBulkVendorOpen(true); setBulkExpenseOpen(false); }}
                  className="flex-1 flex items-center justify-center gap-1.5 bg-blue-100 text-blue-700 py-2.5 rounded-lg text-xs font-medium">
                  <Building2 className="h-3.5 w-3.5" /> Vendor
                </button>
                <button onClick={() => { setBulkExpenseOpen(true); setBulkVendorOpen(false); setExpenseStoreId(""); setActionError(""); }}
                  className="flex-1 flex items-center justify-center gap-1.5 bg-purple-600 text-white py-2.5 rounded-lg text-xs font-medium">
                  <Receipt className="h-3.5 w-3.5" /> Expense
                </button>
                <button onClick={() => handleBulkAction("ignore")} disabled={bulkProcessing}
                  className="flex-1 flex items-center justify-center gap-1.5 bg-slate-200 text-slate-600 py-2.5 rounded-lg text-xs font-medium disabled:opacity-50">
                  {bulkProcessing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <XCircle className="h-3.5 w-3.5" />} Skip All
                </button>
              </div>
            )}

            {bulkExpenseOpen && (
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <p className="text-[10px] font-medium text-purple-700">Store for {selected.size} items:</p>
                  <button onClick={() => setBulkExpenseOpen(false)} className="text-[10px] text-slate-500 underline">Cancel</button>
                </div>
                <ExpenseStoreChips stores={expenseStores} value={chosenStoreId} onChange={setExpenseStoreId} />
                <p className="text-[10px] font-medium text-purple-700">
                  Expense type:{!chosenStoreId && expenseStores.length > 1 && <span className="text-amber-700 font-normal"> pick the store first</span>}
                </p>
                <div className="grid grid-cols-3 gap-1.5">
                  {EXPENSE_CATEGORIES.map((cat) => (
                    <button key={cat.key} onClick={() => handleBulkAction("confirm_expense", { category: cat.key, storeId: chosenStoreId })}
                      disabled={bulkProcessing || !chosenStoreId}
                      className="py-2 rounded-lg text-[11px] font-medium bg-purple-50 border border-purple-200 text-purple-700 hover:bg-purple-100 disabled:opacity-50">
                      {bulkProcessing ? "..." : cat.label}
                    </button>
                  ))}
                </div>
                {actionError && <p className="text-[11px] text-red-600">{actionError}</p>}
              </div>
            )}

            {bulkVendorOpen && (
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <p className="text-[10px] font-medium text-blue-700">Assign vendor to {selected.size} items:</p>
                  <button onClick={() => setBulkVendorOpen(false)} className="text-[10px] text-slate-500 underline">Cancel</button>
                </div>
                <input type="text" placeholder="Search vendor..." value={bulkVendorSearch}
                  autoCorrect="off" autoCapitalize="none" spellCheck={false}
                  onChange={(e) => setBulkVendorSearch(e.target.value)}
                  className="w-full min-h-[40px] text-xs border border-slate-300 rounded-lg px-2.5 py-1.5 bg-white" />
                <select value={bulkVendorId} onChange={(e) => setBulkVendorId(e.target.value)}
                  className="w-full text-xs border border-slate-200 rounded-lg px-2 py-1.5 bg-white text-slate-700">
                  <option value="">Select vendor</option>
                  {getFilteredVendors(bulkVendorSearch).map((v) => (
                    <option key={v.id} value={v.id}>{v.name} ({v.code})</option>
                  ))}
                </select>
                <button onClick={() => { if (bulkVendorId) handleBulkAction("confirm_payment", { vendorId: bulkVendorId }); }}
                  disabled={!bulkVendorId || bulkProcessing}
                  className="w-full flex items-center justify-center gap-1.5 bg-green-600 text-white py-2 rounded-lg text-xs font-medium disabled:opacity-50">
                  {bulkProcessing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <CreditCard className="h-3.5 w-3.5" />}
                  Record {selected.size} Payments
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

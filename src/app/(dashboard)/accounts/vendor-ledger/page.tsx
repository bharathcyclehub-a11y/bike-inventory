"use client";

import { Suspense, useState, useEffect, useCallback } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  ArrowLeft,
  Building2,
  Search,
  ChevronRight,
  Upload,
  ExternalLink,
  AlertTriangle,
  ShieldCheck,
} from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { WorkbenchHeader, KpiTile } from "@/components/ui/workbench";
import { ExportButtons } from "@/components/export-buttons";
import { ErrorBanner } from "@/components/ui/error-banner";
import { SkeletonList } from "@/components/ui/skeleton";
import { ReconciliationPendingBanner } from "@/components/accounts/reconciliation-pending-banner";
import { exportToExcel, exportToPDF, type ExportColumn } from "@/lib/export";
import { useDebounce } from "@/hooks/use-debounce";
import { usePermissions } from "@/lib/use-permissions";
import { apiTry } from "@/lib/api-client";
import { createLogger } from "@/lib/logger";
import type { DuplicateOpeningFlag } from "@/lib/accounts/payables-engine";
import type {
  VendorReconciliationMatrix,
  VendorReconciliationRow,
} from "@/lib/accounts/vendor-reconciliation";

const log = createLogger("accounts:vendor-ledger");

interface LedgerEntry {
  id: string;
  date: string;
  type: string;
  description: string;
  debit: number;
  credit: number;
  reference: string;
  balance: number;
  status?: string;
  isVerified?: boolean;
  sourceEntity?: string;
  sourceId?: string;
}

interface VendorLedgerResponse {
  vendor: {
    id: string;
    name: string;
    code: string;
    gstin: string | null;
    openingBalanceVerified: boolean;
    openingBalanceFlag: string | null;
  };
  openingBalance: number;
  openingBalanceVerified: boolean;
  totalBills: number;
  totalPayments: number;
  totalCreditsAndReturns: number;
  currentBalance: number;
  verifiedOutstanding: number;
  unverifiedOutstanding: number;
  overdueAmount: number;
  vendorAdvances: number;
  unallocatedPayments: number;
  reconciliationPending: boolean;
  reconciliationReasons: string[];
  duplicateOpeningFlags: DuplicateOpeningFlag[];
  statementReconciliation: {
    theirClaimedClosing: number | null;
    theirBalLabel: string | null;
    varianceVsVendorStatement: number | null;
    totalStatementEntries: number;
    unmatchedStatementEntries: number;
    recoverableClaimsCount: number;
    recoverableClaimsAmount: number;
  };
  entries: LedgerEntry[];
  totalEntries: number;
}

interface VendorItem {
  id: string;
  name: string;
  code: string;
  openingBalance: number;
  outstandingBalance?: number;
}

const LEDGER_COLUMNS: ExportColumn[] = [
  {
    header: "Date",
    key: "date",
    format: (v) => {
      const d = new Date(String(v));
      return isNaN(d.getTime())
        ? String(v ?? "")
        : d.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
    },
  },
  { header: "Type", key: "type" },
  { header: "Description", key: "description" },
  {
    header: "Debit (Bill / DN)",
    key: "debit",
    align: "right",
    format: (v) => (Number(v) > 0 ? `₹${Number(v).toLocaleString("en-IN")}` : ""),
  },
  {
    header: "Credit (Payment / CN / Return)",
    key: "credit",
    align: "right",
    format: (v) => (Number(v) > 0 ? `₹${Number(v).toLocaleString("en-IN")}` : ""),
  },
  {
    header: "Running Balance",
    key: "balance",
    align: "right",
    format: (v) => `₹${Number(v).toLocaleString("en-IN")}`,
  },
  { header: "Reference", key: "reference" },
];

function formatCurrency(amount: number) {
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 0,
  }).format(amount || 0);
}

export default function VendorLedgerPage() {
  return (
    <Suspense fallback={<SkeletonList count={6} type="card" />}>
      <VendorLedgerScreen />
    </Suspense>
  );
}

function VendorLedgerScreen() {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const { canView, loading: permsLoading } = usePermissions();

  const canAccess =
    canView("vendor_ledgers") || canView("vendors") || canView("bills") || canView("accounts");

  const selectedVendor = searchParams.get("vendorId") || "";
  const billedToFilter = (searchParams.get("billedTo") as "ALL" | "HUB" | "CENTRE") || "ALL";
  const urlSearch = searchParams.get("q") || "";

  const [search, setSearch] = useState(urlSearch);
  const debouncedSearch = useDebounce(search, 250);
  const [vendors, setVendors] = useState<VendorItem[]>([]);
  const [reconByVendor, setReconByVendor] = useState<Record<string, VendorReconciliationRow>>({});
  const [ledger, setLedger] = useState<VendorLedgerResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [ledgerLoading, setLedgerLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [ledgerError, setLedgerError] = useState<string | null>(null);

  const setParams = useCallback(
    (patch: Record<string, string | null>) => {
      const next = new URLSearchParams(searchParams.toString());
      for (const [k, v] of Object.entries(patch)) {
        if (!v || v === "ALL") next.delete(k);
        else next.set(k, v);
      }
      const qs = next.toString();
      router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
    },
    [pathname, router, searchParams]
  );

  useEffect(() => {
    if (debouncedSearch !== urlSearch) {
      setParams({ q: debouncedSearch || null });
    }
  }, [debouncedSearch, urlSearch, setParams]);

  useEffect(() => {
    if (permsLoading || !canAccess) {
      if (!permsLoading) setLoading(false);
      return;
    }
    Promise.all([
      apiTry<VendorItem[]>("/api/vendors?limit=200"),
      apiTry<VendorReconciliationMatrix>("/api/accounts/vendor-reconciliation"),
    ])
      .then(([vRes, rRes]) => {
        if (vRes.error || !vRes.data) {
          log.warn("Failed to load vendors", { error: vRes.error });
          setListError(vRes.error || "Unable to load vendor directory");
        } else {
          setListError(null);
          setVendors(vRes.data);
        }
        if (rRes.data) {
          const map: Record<string, VendorReconciliationRow> = {};
          for (const row of rRes.data.vendors) {
            map[row.vendorId] = row;
          }
          setReconByVendor(map);
        }
      })
      .finally(() => setLoading(false));
  }, [permsLoading, canAccess]);

  const loadSelectedLedger = useCallback(() => {
    if (!selectedVendor) return;
    setLedgerLoading(true);
    setLedgerError(null);
    const qs = billedToFilter !== "ALL" ? `?billedTo=${billedToFilter}` : "";
    apiTry<VendorLedgerResponse>(`/api/vendors/${selectedVendor}/ledger${qs}`)
      .then(({ data, error }) => {
        if (error || !data) {
          log.warn("Failed to load vendor ledger", { selectedVendor, error });
          setLedgerError(error || "Unable to load ledger for this vendor");
          setLedger(null);
        } else {
          setLedger(data);
        }
      })
      .finally(() => setLedgerLoading(false));
  }, [selectedVendor, billedToFilter]);

  useEffect(() => {
    if (selectedVendor && canAccess && !permsLoading) {
      loadSelectedLedger();
    }
  }, [selectedVendor, canAccess, permsLoading, loadSelectedLedger]);

  if (permsLoading) return <SkeletonList count={6} type="card" />;

  if (!canAccess) {
    return (
      <div className="text-center py-12">
        <p className="text-sm font-medium text-red-600">Access Denied</p>
        <p className="text-xs text-slate-500 mt-1">
          You do not have permission to view vendor ledgers.
        </p>
      </div>
    );
  }

  const filteredVendors = vendors.filter((v) => {
    const r = reconByVendor[v.id];
    if (billedToFilter === "HUB" && r && r.bchBankCount === 0 && r.bccBankCount > 0) return false;
    if (billedToFilter === "CENTRE" && (!r || r.bccBankCount === 0)) return false;
    return (
      !debouncedSearch ||
      v.name.toLowerCase().includes(debouncedSearch.toLowerCase()) ||
      v.code.toLowerCase().includes(debouncedSearch.toLowerCase()) ||
      (r?.sheetName || "").toLowerCase().includes(debouncedSearch.toLowerCase())
    );
  });

  if (!selectedVendor) {
    return (
      <div className="space-y-4">
        <WorkbenchHeader
          backHref="/accounts"
          backLabel="Accounts Dashboard"
          eyebrow="Payables Sub-Ledger"
          title="Vendor Ledgers"
          subtitle="Canonical supplier sub-ledgers separated from external brand statements, with deterministic bulk Excel/CSV/Tally import."
          actions={
            <Link href="/accounts/vendor-ledger/import">
              <Button variant="primary" size="md" className="min-h-[44px] gap-1.5">
                <Upload className="h-4 w-4" />
                <span>Bulk Import Vendor Ledgers</span>
              </Button>
            </Link>
          }
        />

        {listError && <ErrorBanner message={listError} />}

        <search aria-label="Filter vendors for ledger" className="space-y-2.5">
          <div className="relative">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
            <Input
              placeholder="Search vendor name or code..."
              value={search}
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              onChange={(e) => setSearch(e.target.value)}
              className="pl-9 min-h-[44px]"
            />
          </div>

          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Store entity scope">
            {(
              [
                { key: "ALL", label: "All Stores (BCH + BCC)" },
                { key: "HUB", label: "BCH (Hub)" },
                { key: "CENTRE", label: "BCC (Centre)" },
              ] as const
            ).map((opt) => (
              <button
                key={opt.key}
                type="button"
                aria-pressed={billedToFilter === opt.key}
                onClick={() => setParams({ billedTo: opt.key })}
                className={`min-h-[40px] px-3.5 rounded-lg text-xs font-semibold border transition-colors ${
                  billedToFilter === opt.key
                    ? "bg-[#185ad8] text-white border-[#185ad8]"
                    : "bg-white text-slate-600 border-slate-200 hover:bg-slate-50"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </search>

        {loading ? (
          <SkeletonList count={6} type="card" />
        ) : (
          <div className="space-y-1.5">
            {filteredVendors.map((v) => {
              const r = reconByVendor[v.id];
              return (
                <button
                  key={v.id}
                  type="button"
                  onClick={() => setParams({ vendorId: v.id })}
                  className="w-full text-left focus-ring rounded-lg"
                >
                  <Card className="hover:border-slate-300 transition-colors">
                    <CardContent className="p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div className="flex items-center gap-3 min-w-0">
                        <span className="h-8 w-8 rounded-md bg-slate-100 text-slate-600 inline-flex items-center justify-center shrink-0">
                          <Building2 className="h-4 w-4" />
                        </span>
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <p className="text-sm font-semibold text-slate-900 truncate">{v.name}</p>
                            {r && r.bchBankCount > 0 && (
                              <span className="rounded bg-blue-100 px-1.5 py-0.5 text-[10px] font-bold text-blue-900">
                                BCH
                              </span>
                            )}
                            {r && r.bccBankCount > 0 && (
                              <span className="rounded bg-purple-100 px-1.5 py-0.5 text-[10px] font-bold text-purple-900">
                                BCC
                              </span>
                            )}
                            {r && !r.tiesOut && (
                              <span className="rounded bg-red-50 border border-red-200 px-1.5 py-0.5 text-[10px] font-bold text-red-800">
                                Sheet Error
                              </span>
                            )}
                            {r && r.unrecordedBankCount > 0 && (
                              <span className="rounded bg-amber-50 border border-amber-200 px-1.5 py-0.5 text-[10px] font-bold text-amber-900">
                                Unrecorded Bank Paid: {formatCurrency(r.unrecordedBankAmount)}
                              </span>
                            )}
                          </div>
                          <p className="text-xs font-mono text-slate-500 tabular-nums">
                            {v.code}
                            {r?.sheetName ? ` · Sheet: ${r.sheetName}` : ""}
                          </p>
                        </div>
                      </div>
                      <div className="flex items-center justify-between sm:justify-end gap-3 shrink-0">
                        <div className="text-left sm:text-right text-xs tabular-nums space-y-0.5">
                          <p className="font-bold text-slate-900">
                            {r?.hasImportedLedger
                              ? r.statementAdvance > 0
                                ? `Unverified Sheet Advance: ${formatCurrency(r.statementAdvance)}`
                                : `Unverified Sheet Claim: ${formatCurrency(r.statementPayable)}`
                              : `Unverified BCH Bills: ${formatCurrency(v.outstandingBalance || 0)}`}
                          </p>
                          <p className="text-[11px] text-slate-500">
                            Confirmed Verified: {formatCurrency(r?.verifiedPayable || 0)}
                            {r && r.suggestedBankCount > 0
                              ? ` · Bank Suggested: ${formatCurrency(r.suggestedBankAmount)} (${r.suggestedBankCount})`
                              : v.openingBalance > 0
                              ? ` · Apr-1 OB: ${formatCurrency(v.openingBalance)}`
                              : ""}
                          </p>
                        </div>
                        <ChevronRight className="h-4 w-4 text-slate-400 shrink-0" />
                      </div>
                    </CardContent>
                  </Card>
                </button>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <WorkbenchHeader
        eyebrow={ledger?.vendor.code || "Vendor Sub-Ledger"}
        title={ledger?.vendor.name || "Vendor Ledger"}
        subtitle="FY 2026–27 canonical BCH book ledger (opening balance, bills, payments, advances, credits & returns)"
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setParams({ vendorId: null })}
              className="min-h-[40px] gap-1.5"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              <span>All Vendors</span>
            </Button>
            {ledger && (
              <>
                <Link href={`/vendors/${ledger.vendor.id}?tab=ledger`}>
                  <Button variant="outline" size="sm" className="min-h-[40px] gap-1.5">
                    <ExternalLink className="h-3.5 w-3.5" />
                    <span>Vendor Financial Hub</span>
                  </Button>
                </Link>
                <ExportButtons
                  onExcel={() => {
                    const exportRows = [
                      {
                        date: "2026-04-01",
                        type: "OPENING",
                        description: "Opening Balance (FY 2026-27)",
                        debit: ledger.openingBalance,
                        credit: 0,
                        balance: ledger.openingBalance,
                        reference: "FY 2026-27",
                      },
                      ...ledger.entries,
                      {
                        date: new Date().toISOString(),
                        type: "CLOSING",
                        description: "Closing Balance",
                        debit: ledger.totalBills,
                        credit: ledger.totalPayments,
                        balance: ledger.currentBalance,
                        reference: "Net Book Balance",
                      },
                    ] as unknown as Record<string, unknown>[];
                    exportToExcel(exportRows, LEDGER_COLUMNS, `ledger-${ledger.vendor.code}`);
                  }}
                  onPDF={() => {
                    const exportRows = [
                      {
                        date: "2026-04-01",
                        type: "OPENING",
                        description: "Opening Balance (FY 2026-27)",
                        debit: ledger.openingBalance,
                        credit: 0,
                        balance: ledger.openingBalance,
                        reference: "FY 2026-27",
                      },
                      ...ledger.entries,
                    ] as unknown as Record<string, unknown>[];
                    exportToPDF(
                      `Vendor Ledger — ${ledger.vendor.name}`,
                      exportRows,
                      LEDGER_COLUMNS,
                      `ledger-${ledger.vendor.code}`
                    );
                  }}
                />
              </>
            )}
          </div>
        }
      />

      {ledgerError && <ErrorBanner message={ledgerError} onRetry={loadSelectedLedger} />}

      {ledgerLoading ? (
        <SkeletonList count={5} type="card" />
      ) : ledger ? (
        <>
          <ReconciliationPendingBanner
            pending={ledger.reconciliationPending}
            reasons={ledger.reconciliationReasons}
            duplicateOpeningFlags={ledger.duplicateOpeningFlags}
            verifiedOutstanding={ledger.verifiedOutstanding}
            unverifiedOutstanding={ledger.unverifiedOutstanding}
            compact
          />

          <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5">
            <KpiTile
              label="Opening Balance (1 Apr)"
              value={formatCurrency(ledger.openingBalance)}
              hint={ledger.openingBalanceVerified ? "Verified" : "Unverified — pending audit"}
              icon={ledger.openingBalanceVerified ? <ShieldCheck className="h-4 w-4" /> : <AlertTriangle className="h-4 w-4" />}
              tone={ledger.openingBalanceVerified || ledger.openingBalance === 0 ? "neutral" : "warning"}
            />
            <KpiTile
              label="Bills & Debit Notes (+)"
              value={formatCurrency(ledger.totalBills)}
              hint={`${ledger.totalEntries} total ledger rows`}
              tone="danger"
            />
            <KpiTile
              label="Payments & Credits (-)"
              value={formatCurrency(ledger.totalPayments)}
              hint={`Credits/Returns: ${formatCurrency(ledger.totalCreditsAndReturns)}`}
              tone="success"
            />
            <KpiTile
              label="Current Book Balance"
              value={formatCurrency(ledger.currentBalance)}
              hint={`Verified: ${formatCurrency(ledger.verifiedOutstanding)} · Unverified: ${formatCurrency(ledger.unverifiedOutstanding)}`}
              tone={ledger.reconciliationPending ? "warning" : "info"}
            />
          </div>

          {ledger.statementReconciliation.theirClaimedClosing !== null && (
            <Card className="border-blue-200 bg-blue-50/40">
              <CardContent className="p-3.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                <div>
                  <p className="font-bold text-slate-900">
                    External Vendor Statement Comparison (Never Double-Counted Into BCH Liabilities)
                  </p>
                  <p className="text-slate-600 mt-0.5">
                    {ledger.statementReconciliation.theirBalLabel || "Vendor Statement"}:{" "}
                    <strong>{formatCurrency(ledger.statementReconciliation.theirClaimedClosing)}</strong> vs BCH Books:{" "}
                    <strong>{formatCurrency(ledger.currentBalance)}</strong>
                  </p>
                </div>
                <Badge
                  variant={
                    Math.abs(ledger.statementReconciliation.varianceVsVendorStatement || 0) <= 1
                      ? "success"
                      : "warning"
                  }
                >
                  Variance: {formatCurrency(ledger.statementReconciliation.varianceVsVendorStatement || 0)}
                </Badge>
              </CardContent>
            </Card>
          )}

          <Card>
            <CardContent className="p-0">
              <div
                tabIndex={0}
                role="region"
                aria-label="Vendor running ledger table"
                className="overflow-x-auto"
              >
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-bold uppercase tracking-wider text-slate-600">
                      <th className="p-3">Date</th>
                      <th className="p-3">Type</th>
                      <th className="p-3">Particulars / Reference</th>
                      <th className="p-3 text-right">Debit (+)</th>
                      <th className="p-3 text-right">Credit (-)</th>
                      <th className="p-3 text-right">Running Balance</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    <tr className="bg-slate-50/60 font-semibold">
                      <td className="p-3 tabular-nums">01 Apr 2026</td>
                      <td className="p-3">
                        <Badge variant={ledger.openingBalanceVerified ? "success" : "warning"}>
                          OPENING
                        </Badge>
                      </td>
                      <td className="p-3">
                        Brought Forward Opening Balance{" "}
                        {!ledger.openingBalanceVerified && ledger.openingBalance > 0 && (
                          <span className="text-amber-700 font-normal">(Unverified)</span>
                        )}
                      </td>
                      <td className="p-3 text-right tabular-nums">
                        {ledger.openingBalance > 0 ? formatCurrency(ledger.openingBalance) : "—"}
                      </td>
                      <td className="p-3 text-right tabular-nums">—</td>
                      <td className="p-3 text-right font-bold tabular-nums">
                        {formatCurrency(ledger.openingBalance)}
                      </td>
                    </tr>
                    {ledger.entries.map((e) => (
                      <tr key={e.id} className="hover:bg-slate-50">
                        <td className="p-3 tabular-nums whitespace-nowrap">
                          {new Date(e.date).toLocaleDateString("en-IN")}
                        </td>
                        <td className="p-3 whitespace-nowrap">
                          <Badge variant={e.debit > 0 ? "warning" : "success"}>
                            {e.type.replace(/_/g, " ")}
                          </Badge>
                        </td>
                        <td className="p-3">
                          {e.sourceEntity === "VendorBill" && e.sourceId ? (
                            <Link
                              href={`/bills/${e.sourceId}`}
                              className="font-semibold text-[#185ad8] hover:underline"
                            >
                              {e.description}
                            </Link>
                          ) : (
                            <span className="font-medium text-slate-900">{e.description}</span>
                          )}
                          <span className="block text-[11px] font-mono text-slate-500">
                            Ref: {e.reference}
                          </span>
                        </td>
                        <td className="p-3 text-right tabular-nums text-red-700 font-medium">
                          {e.debit > 0 ? formatCurrency(e.debit) : "—"}
                        </td>
                        <td className="p-3 text-right tabular-nums text-emerald-700 font-medium">
                          {e.credit > 0 ? formatCurrency(e.credit) : "—"}
                        </td>
                        <td className="p-3 text-right font-bold tabular-nums text-slate-900">
                          {formatCurrency(e.balance)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </CardContent>
          </Card>
        </>
      ) : null}
    </div>
  );
}

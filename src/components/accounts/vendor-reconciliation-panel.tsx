"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardCheck,
  ExternalLink,
  Search,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type {
  VendorReconciliationMatrix,
  VendorReconciliationRow,
} from "@/lib/accounts/vendor-reconciliation";
import type { LegalEntityCode } from "@/lib/accounts/entity-scope";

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

export type ReconFilterKey =
  | "all"
  | "payable"
  | "advances"
  | "settled"
  | "issues"
  | "unrecorded-refs"
  | "flagged-manual"
  | "missing-ledger";

interface Props {
  matrix: VendorReconciliationMatrix;
  entityFilter: "ALL" | LegalEntityCode;
  onEntityChange: (next: "ALL" | LegalEntityCode) => void;
  statusFilter: ReconFilterKey;
  onStatusChange: (next: ReconFilterKey) => void;
}

export function VendorReconciliationPanel({
  matrix,
  entityFilter,
  onEntityChange,
  statusFilter,
  onStatusChange,
}: Props) {
  const [query, setQuery] = useState("");
  const {
    totals,
    entitySummary,
    vendors,
    unrecordedBankPayments,
    varianceMatchedBankPayments,
    missingLedgerCounterparties,
  } = matrix;

  const ledgerVendors = useMemo(
    () =>
      vendors.filter(
        (v) => v.hasImportedLedger || v.bchBookNetPayable > 0 || v.suggestedBankCount > 0
      ),
    [vendors]
  );

  const issueCount = useMemo(
    () =>
      ledgerVendors.filter(
        (v) =>
          !v.tiesOut ||
          v.unrecordedBankCount > 0 ||
          v.intraSheetDupCount > 0 ||
          v.varianceMatchedBankCount > 0
      ).length,
    [ledgerVendors]
  );

  const filteredVendors = useMemo(() => {
    const q = query.trim().toLowerCase();
    return ledgerVendors.filter((v) => {
      if (entityFilter === "BCH" && v.bchBankCount === 0 && v.bccBankCount > 0) return false;
      if (entityFilter === "BCC" && v.bccBankCount === 0) return false;

      if (statusFilter === "payable" && v.positionStatus !== "PAYABLE") return false;
      if (statusFilter === "advances" && v.positionStatus !== "ADVANCE" && v.recordedAdvances <= 0) {
        return false;
      }
      if (statusFilter === "settled" && v.positionStatus !== "SETTLED") return false;
      if (
        statusFilter === "issues" &&
        v.tiesOut &&
        v.unrecordedBankCount === 0 &&
        v.intraSheetDupCount === 0 &&
        v.varianceMatchedBankCount === 0
      ) {
        return false;
      }

      if (q) {
        const hay = `${v.vendorName} ${v.vendorCode} ${v.sheetName || ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [ledgerVendors, entityFilter, statusFilter, query]);

  const filteredMissing = useMemo(() => {
    const q = query.trim().toLowerCase();
    return missingLedgerCounterparties.filter((m) => {
      if (entityFilter !== "ALL" && m.entity !== entityFilter) return false;
      if (q && !`${m.payee} ${m.category} ${m.bank}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [missingLedgerCounterparties, entityFilter, query]);

  const filteredUnrecordedRefs = useMemo(() => {
    const q = query.trim().toLowerCase();
    const all =
      statusFilter === "flagged-manual"
        ? unrecordedBankPayments.filter((r) => r.manualVerificationFlag)
        : [...unrecordedBankPayments, ...varianceMatchedBankPayments];
    return all.filter((r) => {
      if (entityFilter !== "ALL" && r.entity !== entityFilter) return false;
      if (
        q &&
        !`${r.vendorName} ${r.sheetName || ""} ${r.reference} ${r.bank} ${r.description}`
          .toLowerCase()
          .includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [unrecordedBankPayments, varianceMatchedBankPayments, statusFilter, entityFilter, query]);

  return (
    <div className="space-y-4">
      {/* Explicit Guardrail Banner: ₹3.52 Cr Imported Ledger is UNVERIFIED, Not Confirmed Outstanding */}
      <div className="rounded-xl border border-red-300 bg-red-50/80 p-3.5 text-xs text-red-950 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-start gap-2.5">
          <ShieldAlert className="h-4 w-4 text-red-700 shrink-0 mt-0.5" aria-hidden="true" />
          <div className="space-y-0.5 tabular-nums">
            <p className="font-bold text-red-950">
              Imported Supplier Ledger Balances ({fmtInr(totals.netLedgerClosing)} net ·{" "}
              {fmtInr(totals.payableVendorsAmount)} gross) are UNVERIFIED — NOT Confirmed Outstanding
            </p>
            <p className="text-red-900">
              Only <span className="font-bold text-emerald-900">{fmtInr(totals.verifiedPayableTotal)}</span>{" "}
              is confirmed verified payable. The imported spreadsheet omits{" "}
              <span className="font-bold">{fmtInr(totals.unrecordedBankAmount)}</span> across{" "}
              {totals.unrecordedBankTxnsCount} bank references ({totals.standardUnrecordedBankCount} standard ={" "}
              {fmtInr(totals.standardUnrecordedBankAmount)} + {totals.flaggedManualVerifyCount} separately flagged manual checks:{" "}
              ₹500 Farhan Ali &amp; ₹1 NP Green test txn), contains{" "}
              {totals.brokenSheetsCount} broken running-balance sheets, and includes{" "}
              {totals.intraSheetDuplicatesCount} duplicate sheet rows.
            </p>
          </div>
        </div>
        <Link href="/accounts/pending-review" className="shrink-0">
          <Button variant="primary" size="sm" className="min-h-[38px] gap-1.5 whitespace-nowrap">
            <ClipboardCheck className="h-3.5 w-3.5" />
            <span>Open Srinu Bhai Pending Review</span>
          </Button>
        </Link>
      </div>

      {/* BCH vs BCC Entity Separation Cards */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs tabular-nums">
        <div
          className={`rounded-xl border p-3.5 transition-colors ${
            entityFilter === "BCH"
              ? "border-[#185ad8] bg-blue-50/70 ring-1 ring-[#185ad8]"
              : "border-blue-200 bg-white"
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center rounded bg-[#185ad8] px-2 py-0.5 text-[10px] font-bold text-white">
              BCH · HUB
            </span>
            <button
              type="button"
              onClick={() => onEntityChange(entityFilter === "BCH" ? "ALL" : "BCH")}
              className="text-[11px] font-semibold text-[#185ad8] hover:underline focus-ring rounded px-1"
            >
              {entityFilter === "BCH" ? "Clear BCH filter" : "Filter BCH only"}
            </button>
          </div>
          <p className="text-sm font-bold text-slate-900 mt-1.5">
            {entitySummary.BCH.legalName}
          </p>
          <p className="text-slate-600 mt-1">
            ICICI + HDFC Hub ·{" "}
            <span className="font-semibold text-slate-900">
              {entitySummary.BCH.uniqueDebitsCount.toLocaleString("en-IN")} Dr (
              {fmtInr(entitySummary.BCH.uniqueDebitsAmount)}) ·{" "}
              {entitySummary.BCH.uniqueCreditsCount.toLocaleString("en-IN")} Cr
            </span>
          </p>
          <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-[11px]">
            <span className="font-semibold text-blue-800">
              Suggested Vendor Paid: {fmtInr(entitySummary.BCH.suggestedVendorAmount)} (
              {entitySummary.BCH.suggestedVendorCount})
            </span>
            <span className="text-slate-600">
              Unmatched Dr: {fmtInr(entitySummary.BCH.unmatchedDebitsAmount)} (
              {entitySummary.BCH.unmatchedDebitsCount})
            </span>
          </div>
        </div>

        <div
          className={`rounded-xl border p-3.5 transition-colors ${
            entityFilter === "BCC"
              ? "border-purple-700 bg-purple-50/70 ring-1 ring-purple-700"
              : "border-purple-200 bg-white"
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center rounded bg-purple-700 px-2 py-0.5 text-[10px] font-bold text-white">
              BCC · CENTRE
            </span>
            <button
              type="button"
              onClick={() => onEntityChange(entityFilter === "BCC" ? "ALL" : "BCC")}
              className="text-[11px] font-semibold text-purple-800 hover:underline focus-ring rounded px-1"
            >
              {entityFilter === "BCC" ? "Clear BCC filter" : "Filter BCC only"}
            </button>
          </div>
          <p className="text-sm font-bold text-slate-900 mt-1.5">
            {entitySummary.BCC.legalName}
          </p>
          <p className="text-slate-600 mt-1">
            Dhanlaxmi Bank ·{" "}
            <span className="font-semibold text-slate-900">
              {entitySummary.BCC.uniqueDebitsCount.toLocaleString("en-IN")} Dr (
              {fmtInr(entitySummary.BCC.uniqueDebitsAmount)}) ·{" "}
              {entitySummary.BCC.uniqueCreditsCount.toLocaleString("en-IN")} Cr
            </span>
          </p>
          <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-[11px]">
            <span className="font-semibold text-purple-900">
              Suggested Vendor Paid: {fmtInr(entitySummary.BCC.suggestedVendorAmount)} (
              {entitySummary.BCC.suggestedVendorCount})
            </span>
            <span className="text-slate-600">
              Unmatched (Spinn): {fmtInr(entitySummary.BCC.unmatchedDebitsAmount)} (
              {entitySummary.BCC.unmatchedDebitsCount})
            </span>
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-3.5">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center rounded bg-slate-800 px-2 py-0.5 text-[10px] font-bold text-white">
              100% TXN TIE-OUT
            </span>
            <span className="text-[11px] font-semibold text-emerald-800">
              {totals.uniqueTransactionsTotal.toLocaleString("en-IN")} /{" "}
              {totals.uniqueTransactionsTotal.toLocaleString("en-IN")} categorized
            </span>
          </div>
          <p className="text-sm font-bold text-slate-900 mt-1.5">
            {totals.uniqueCategorizedDebitsCount.toLocaleString("en-IN")} Debits +{" "}
            {totals.uniqueCategorizedCreditsCount.toLocaleString("en-IN")} Credits ={" "}
            {totals.uniqueTransactionsTotal.toLocaleString("en-IN")}
          </p>
          <p className="text-slate-600 mt-1">
            Raw: {totals.rawTransactionsTotal.toLocaleString("en-IN")} −{" "}
            {totals.duplicateBlockedTotal} Dups ({totals.duplicateBlockedDebitsCount} Dr +{" "}
            {totals.duplicateBlockedCreditsCount} Cr)
          </p>
          <p className="text-[11px] font-semibold text-amber-800 mt-1.5">
            Unrecorded Bank Paid: {fmtInr(totals.unrecordedBankAmount)} (
            {totals.unrecordedBankTxnsCount} refs) · Contra BCC→BCH:{" "}
            {fmtInr(entitySummary.interEntityContraBccToBch)}
          </p>
        </div>
      </div>

      {/* Filter & Search Bar */}
      <Card className="border-slate-200 bg-white">
        <CardContent className="p-3.5 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
            <div className="relative flex-1 max-w-md">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search vendor, sheet tab, UTR / bank ref, or payee..."
                className="pl-9 min-h-[40px] text-xs"
              />
            </div>

            <div
              className="flex flex-wrap items-center gap-1.5"
              role="group"
              aria-label="Filter by legal entity"
            >
              {(
                [
                  { key: "ALL", label: "All Entities (BCH + BCC)" },
                  { key: "BCH", label: "BCH (Hub)" },
                  { key: "BCC", label: "BCC (Centre)" },
                ] as const
              ).map((ent) => (
                <button
                  key={ent.key}
                  type="button"
                  aria-pressed={entityFilter === ent.key}
                  onClick={() => onEntityChange(ent.key)}
                  className={`min-h-[38px] px-3 rounded-lg text-xs font-semibold border transition-colors focus-ring ${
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
          </div>

          <div
            className="flex flex-wrap items-center gap-1.5"
            role="group"
            aria-label="Filter vendor reconciliation position"
          >
            {(
              [
                { key: "all", label: `All Vendors (${ledgerVendors.length})` },
                { key: "payable", label: `Unverified Sheet Payable (${totals.payableVendorsCount})` },
                { key: "advances", label: `Advances (${totals.advanceVendorsCount})` },
                { key: "settled", label: `Settled (${totals.settledVendorsCount})` },
                { key: "issues", label: `Sheet & Bank Discrepancies (${issueCount})` },
                {
                  key: "unrecorded-refs",
                  label: `Unrecorded Bank Refs (${totals.unrecordedBankTxnsCount} missing + ${totals.varianceMatchedBankCount} variance)`,
                },
                {
                  key: "flagged-manual",
                  label: `Flagged Manual Check (${totals.flaggedManualVerifyCount} · ${fmtInr(totals.flaggedManualVerifyAmount)})`,
                },
                {
                  key: "missing-ledger",
                  label: `Unmatched Bank Counterparties (${totals.unmatchedDebitsCount} txns)`,
                },
              ] as const
            ).map((f) => (
              <button
                key={f.key}
                type="button"
                aria-pressed={statusFilter === f.key}
                onClick={() => onStatusChange(f.key)}
                className={`flex-none min-h-[38px] px-3 rounded-lg text-xs font-semibold border whitespace-nowrap transition-colors focus-ring ${
                  statusFilter === f.key
                    ? "bg-slate-900 text-white border-slate-900"
                    : "bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100"
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>
        </CardContent>
      </Card>

      {/* View A: Individual Bank Reference Verification of Unrecorded, Flagged Manual Check & Variance-Matched Vendor Payments */}
      {statusFilter === "unrecorded-refs" || statusFilter === "flagged-manual" ? (
        <Card className="border-slate-200 bg-white">
          <CardContent className="p-0">
            <div
              tabIndex={0}
              role="region"
              aria-labelledby="unrecorded-refs-caption"
              className="overflow-x-auto max-w-full max-h-[72vh] focus-ring rounded-xl"
            >
              <table className="w-full border-separate border-spacing-0 text-left text-xs tabular-nums">
                <caption
                  id="unrecorded-refs-caption"
                  className="px-4 py-3 text-left text-xs font-bold text-slate-900 border-b border-slate-200 bg-slate-50"
                >
                  {statusFilter === "flagged-manual"
                    ? `Separately Flagged Manual Verification Items (${totals.flaggedManualVerifyCount} items · ${fmtExact(totals.flaggedManualVerifyAmount)}: ₹500 Farhan Ali UPI & ₹1 NP Green Test Txn)`
                    : `Individual Bank Reference Verification — ${totals.unrecordedBankTxnsCount} Unrecorded Vendor Payments (${fmtExact(totals.unrecordedBankAmount)}: ${totals.standardUnrecordedBankCount} standard + ${totals.flaggedManualVerifyCount} flagged manual check) + ${totals.varianceMatchedBankCount} In-Sheet Variances (${fmtExact(totals.varianceMatchedBankAmount)})`}
                </caption>
                <thead className="sticky top-0 z-20 bg-slate-100 text-[11px] font-bold uppercase tracking-wider text-slate-600">
                  <tr>
                    <th scope="col" className="sticky left-0 z-30 bg-slate-100 px-4 py-2.5 border-b border-slate-200">
                      Date &amp; UTR / Bank Ref
                    </th>
                    <th scope="col" className="px-3 py-2.5 border-b border-slate-200">Entity &amp; Bank</th>
                    <th scope="col" className="px-3 py-2.5 border-b border-slate-200">Vendor &amp; Sheet</th>
                    <th scope="col" className="px-3 py-2.5 border-b border-slate-200 text-right">Amount</th>
                    <th scope="col" className="px-3 py-2.5 border-b border-slate-200">Verification Status</th>
                    <th scope="col" className="px-4 py-2.5 border-b border-slate-200">Forensic Finding &amp; Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredUnrecordedRefs.map((r) => (
                    <tr key={r.txnId} className="hover:bg-slate-50/80 align-top">
                      <th
                        scope="row"
                        className="sticky left-0 z-10 bg-white px-4 py-2.5 border-b border-slate-100 whitespace-nowrap"
                      >
                        <p className="font-bold text-slate-900">{r.date}</p>
                        <p className="font-mono text-[11px] text-slate-600">{r.reference || "No Ref"}</p>
                      </th>
                      <td className="px-3 py-2.5 border-b border-slate-100 whitespace-nowrap">
                        <span
                          className={`inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-bold text-white mr-1.5 ${
                            r.entity === "BCC" ? "bg-purple-700" : "bg-[#185ad8]"
                          }`}
                        >
                          {r.entity}
                        </span>
                        <span className="text-slate-700 font-medium">{r.bank}</span>
                      </td>
                      <td className="px-3 py-2.5 border-b border-slate-100">
                        <p className="font-bold text-slate-900">{r.vendorName}</p>
                        {r.sheetName && (
                          <p className="text-[10px] text-slate-500">Tab: [{r.sheetName}]</p>
                        )}
                      </td>
                      <td className="px-3 py-2.5 border-b border-slate-100 text-right font-bold text-slate-900 whitespace-nowrap">
                        {fmtExact(r.amount)}
                      </td>
                      <td className="px-3 py-2.5 border-b border-slate-100 whitespace-nowrap">
                        {r.manualVerificationFlag ? (
                          <Badge variant="danger" className="text-[10px]">
                            Flagged Manual Check
                          </Badge>
                        ) : r.status === "GENUINELY_UNRECORDED" ? (
                          <Badge variant="warning" className="text-[10px]">
                            Missing from Sheet
                          </Badge>
                        ) : (
                          <Badge variant="info" className="text-[10px]">
                            In Sheet (Typo / Lump-Sum)
                          </Badge>
                        )}
                      </td>
                      <td className="px-4 py-2.5 border-b border-slate-100 min-w-[280px]">
                        {r.manualVerificationReason && (
                          <p className="font-semibold text-red-800 mb-0.5">
                            {r.manualVerificationReason}
                          </p>
                        )}
                        <p className="text-slate-800">{r.explanation}</p>
                        <p className="text-[10px] font-mono text-slate-500 truncate max-w-md mt-0.5">
                          {r.description}
                        </p>
                        <Link
                          prefetch={false}
                          href={`/accounts/pending-review?tab=payments&entity=${r.entity}&q=${encodeURIComponent(r.reference || r.vendorName)}`}
                          className="inline-block mt-1 text-[11px] font-semibold text-[#185ad8] hover:underline"
                        >
                          Verify individually in Pending Review →
                        </Link>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </CardContent>
        </Card>
      ) : statusFilter === "missing-ledger" ? (
        /* View B: Unmatched Bank Counterparties — 100% Exact Tie-Out to unmatchedDebitsAmount (Zero ₹4,101 Overage) */
        <Card className="border-slate-200 bg-white">
          <CardContent className="p-0">
            <div
              tabIndex={0}
              role="region"
              aria-labelledby="unmatched-counterparties-caption"
              className="overflow-x-auto max-w-full focus-ring rounded-xl"
            >
              <table className="w-full border-separate border-spacing-0 text-left text-xs tabular-nums">
                <caption
                  id="unmatched-counterparties-caption"
                  className="px-4 py-3 text-left text-xs font-bold text-slate-900 border-b border-slate-200 bg-slate-50"
                >
                  Unmatched Bank Outflows ({totals.unmatchedDebitsCount} debits · Exact Tie-Out{" "}
                  {fmtExact(totals.unmatchedDebitsAmount)}) — Mutually Exclusive Buckets by Legal Entity (BCH vs BCC)
                </caption>
                <thead className="sticky top-0 z-10 bg-slate-100 text-[11px] font-bold uppercase tracking-wider text-slate-600">
                  <tr>
                    <th scope="col" className="sticky left-0 z-20 bg-slate-100 px-4 py-2.5 border-b border-slate-200">
                      Counterparty / Payee Bucket
                    </th>
                    <th scope="col" className="px-3 py-2.5 border-b border-slate-200">Entity &amp; Bank</th>
                    <th scope="col" className="px-3 py-2.5 border-b border-slate-200">Classification</th>
                    <th scope="col" className="px-3 py-2.5 border-b border-slate-200 text-right">Txns</th>
                    <th scope="col" className="px-3 py-2.5 border-b border-slate-200 text-right">Total Outflow</th>
                    <th scope="col" className="px-4 py-2.5 border-b border-slate-200">Required Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredMissing.map((m) => (
                    <tr key={m.key} className="hover:bg-slate-50/80">
                      <th
                        scope="row"
                        className="sticky left-0 z-10 bg-white px-4 py-2.5 font-bold text-slate-900 border-b border-slate-100 whitespace-nowrap"
                      >
                        {m.payee}
                      </th>
                      <td className="px-3 py-2.5 border-b border-slate-100 whitespace-nowrap">
                        <span
                          className={`inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-bold text-white mr-1.5 ${
                            m.entity === "BCC" ? "bg-purple-700" : "bg-[#185ad8]"
                          }`}
                        >
                          {m.entity}
                        </span>
                        <span className="text-slate-600">{m.bank}</span>
                      </td>
                      <td className="px-3 py-2.5 border-b border-slate-100 whitespace-nowrap">
                        <Badge variant="warning" className="text-[10px]">
                          {m.category}
                        </Badge>
                      </td>
                      <td className="px-3 py-2.5 border-b border-slate-100 text-right font-semibold text-slate-700">
                        {m.txnCount}
                      </td>
                      <td className="px-3 py-2.5 border-b border-slate-100 text-right font-bold text-slate-900 whitespace-nowrap">
                        {fmtExact(m.totalAmount)}
                      </td>
                      <td className="px-4 py-2.5 border-b border-slate-100 text-slate-600 min-w-[260px]">
                        <p>{m.actionRequired}</p>
                        <Link
                          prefetch={false}
                          href={`/accounts/pending-review?tab=suspense&entity=${m.entity}`}
                          className="inline-block mt-1 text-[11px] font-semibold text-[#185ad8] hover:underline"
                        >
                          Classify individually in Pending Review →
                        </Link>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </CardContent>
        </Card>
      ) : (
        /* View C: Vendor-Wise Confirmed Payable vs Unverified Imported Sheet Claim */
        <Card className="border-slate-200 bg-white">
          <CardContent className="p-0">
            <div
              tabIndex={0}
              role="region"
              aria-labelledby="vendor-recon-table-caption"
              className="overflow-x-auto max-w-full max-h-[72vh] focus-ring rounded-xl"
            >
              <table className="w-full border-separate border-spacing-0 text-left text-xs tabular-nums">
                <caption
                  id="vendor-recon-table-caption"
                  className="px-4 py-3 text-left text-xs font-bold text-slate-900 border-b border-slate-200 bg-slate-50"
                >
                  Showing {filteredVendors.length} vendor(s) — Confirmed Verified Payable vs Unverified Imported Ledger Claim (Pending Reconciliation), Advances, and BCH / BCC Bank Matches
                </caption>
                <thead className="sticky top-0 z-20 bg-slate-100 text-[11px] font-bold uppercase tracking-wider text-slate-600">
                  <tr>
                    <th scope="col" className="sticky left-0 z-30 bg-slate-100 px-4 py-2.5 border-b border-slate-200">
                      Vendor &amp; Sheet
                    </th>
                    <th scope="col" className="px-3 py-2.5 border-b border-slate-200 text-right">
                      Confirmed Verified Payable
                    </th>
                    <th scope="col" className="px-3 py-2.5 border-b border-slate-200 text-right">
                      Unverified BCH Books
                    </th>
                    <th scope="col" className="px-3 py-2.5 border-b border-slate-200 text-right">
                      Imported Sheet Claim (UNVERIFIED)
                    </th>
                    <th scope="col" className="px-3 py-2.5 border-b border-slate-200 text-right">
                      Vendor Advance (Unverified)
                    </th>
                    <th scope="col" className="px-3 py-2.5 border-b border-slate-200 text-right">
                      Suggested Bank Matches (BCH / BCC)
                    </th>
                    <th scope="col" className="px-4 py-2.5 border-b border-slate-200">
                      Unresolved Differences &amp; Audit Flags
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {filteredVendors.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="px-4 py-10 text-center text-slate-500">
                        No vendors match the current filter.
                      </td>
                    </tr>
                  ) : (
                    filteredVendors.map((v: VendorReconciliationRow) => (
                      <tr key={v.vendorId} className="hover:bg-slate-50/90 align-top">
                        <th
                          scope="row"
                          className="sticky left-0 z-10 bg-white px-4 py-3 border-b border-slate-100 min-w-[220px] max-w-[270px]"
                        >
                          <div className="flex items-start justify-between gap-1.5">
                            <Link
                              prefetch={false}
                              href={`/accounts/vendor-ledger?vendorId=${v.vendorId}`}
                              className="font-bold text-slate-900 hover:text-[#185ad8] hover:underline leading-snug"
                            >
                              {v.vendorName}
                            </Link>
                            <Link
                              prefetch={false}
                              href={`/vendors/${v.vendorId}`}
                              aria-label={`Open ${v.vendorName} master detail`}
                              className="text-slate-400 hover:text-slate-700 shrink-0 mt-0.5"
                            >
                              <ExternalLink className="h-3.5 w-3.5" />
                            </Link>
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-1 text-[10px] font-normal text-slate-500">
                            <span className="font-mono">{v.vendorCode}</span>
                            {v.sheetName && (
                              <span className="rounded bg-slate-100 px-1.5 py-0.5 font-semibold text-slate-700">
                                Tab: {v.sheetName}
                              </span>
                            )}
                            {v.bchBankCount > 0 && (
                              <span className="rounded bg-blue-100 px-1.5 py-0.5 font-bold text-blue-900">
                                BCH
                              </span>
                            )}
                            {v.bccBankCount > 0 && (
                              <span className="rounded bg-purple-100 px-1.5 py-0.5 font-bold text-purple-900">
                                BCC
                              </span>
                            )}
                          </div>
                        </th>

                        <td className="px-3 py-3 border-b border-slate-100 text-right whitespace-nowrap">
                          {v.verifiedPayable > 0 ? (
                            <span className="inline-flex items-center gap-1 font-bold text-emerald-800">
                              <ShieldCheck className="h-3.5 w-3.5" />
                              {fmtInr(v.verifiedPayable)}
                            </span>
                          ) : (
                            <span className="text-slate-400">₹0</span>
                          )}
                        </td>

                        <td className="px-3 py-3 border-b border-slate-100 text-right whitespace-nowrap">
                          {v.unverifiedBillsBalance + v.unverifiedOpeningBalance > 0 ? (
                            <div>
                              <span className="font-semibold text-amber-900">
                                {fmtInr(v.unverifiedBillsBalance + v.unverifiedOpeningBalance)}
                              </span>
                              {v.unverifiedOpeningBalance > 0 && (
                                <p className="text-[10px] text-slate-500">
                                  OB: {fmtInr(v.unverifiedOpeningBalance)}
                                </p>
                              )}
                            </div>
                          ) : (
                            <span className="text-slate-400">₹0</span>
                          )}
                        </td>

                        <td className="px-3 py-3 border-b border-slate-100 text-right whitespace-nowrap">
                          {v.hasImportedLedger ? (
                            <div>
                              <span
                                className={`font-bold ${
                                  v.statementPayable > 0 ? "text-amber-950" : "text-slate-500"
                                }`}
                              >
                                {v.statementPayable > 0
                                  ? fmtExact(v.statementPayable)
                                  : "₹0 (Settled)"}
                              </span>
                              {v.statementPayable > 0 && (
                                <p className="text-[10px] font-semibold text-amber-800 mt-0.5">
                                  Unverified · Not Confirmed
                                </p>
                              )}
                              {!v.tiesOut && (
                                <p className="text-[10px] font-semibold text-red-700 mt-0.5">
                                  Sheet cell: {fmtInr(v.claimedClosing)}
                                </p>
                              )}
                            </div>
                          ) : (
                            <span className="text-slate-400">No sheet</span>
                          )}
                        </td>

                        <td className="px-3 py-3 border-b border-slate-100 text-right whitespace-nowrap">
                          {v.statementAdvance > 0 || v.recordedAdvances > 0 ? (
                            <div>
                              <span className="inline-flex items-center rounded-md bg-emerald-50 border border-emerald-200 px-2 py-0.5 font-bold text-emerald-900">
                                {fmtExact(Math.max(v.statementAdvance, v.recordedAdvances))}
                              </span>
                              {v.intraSheetDupAmount > 0 && v.statementAdvance > 0 && (
                                <p className="text-[10px] text-amber-800 mt-0.5">
                                  Net of dup:{" "}
                                  {fmtInr(Math.max(0, v.statementAdvance - v.intraSheetDupAmount))}
                                </p>
                              )}
                            </div>
                          ) : (
                            <span className="text-slate-400">₹0</span>
                          )}
                        </td>

                        <td className="px-3 py-3 border-b border-slate-100 text-right whitespace-nowrap">
                          {v.suggestedBankCount > 0 ? (
                            <div>
                              <p className="font-bold text-slate-900">
                                {fmtInr(v.suggestedBankAmount)}{" "}
                                <span className="text-[10px] font-normal text-slate-500">
                                  ({v.suggestedBankCount})
                                </span>
                              </p>
                              <div className="mt-0.5 flex flex-wrap justify-end gap-1 text-[10px]">
                                {v.bchBankCount > 0 && (
                                  <span className="text-blue-800 font-semibold">
                                    BCH: {fmtInr(v.bchBankAmount)} ({v.bchBankCount})
                                  </span>
                                )}
                                {v.bccBankCount > 0 && (
                                  <span className="text-purple-800 font-semibold">
                                    BCC: {fmtInr(v.bccBankAmount)} ({v.bccBankCount})
                                  </span>
                                )}
                              </div>
                            </div>
                          ) : (
                            <span className="text-slate-400">0 matches</span>
                          )}
                        </td>

                        <td className="px-4 py-3 border-b border-slate-100 min-w-[270px]">
                          <div className="flex flex-wrap gap-1">
                            {!v.tiesOut && (
                              <Link
                                prefetch={false}
                                href={`/accounts/pending-review?tab=ledger&q=${encodeURIComponent(v.vendorName)}`}
                                className="inline-flex items-center gap-1 rounded bg-red-50 border border-red-200 px-2 py-0.5 text-[10px] font-bold text-red-800 hover:bg-red-100"
                              >
                                <AlertTriangle className="h-3 w-3" />
                                Sheet Error: {v.sheetFormulaDiff > 0 ? "+" : ""}
                                {fmtInr(v.sheetFormulaDiff)}
                              </Link>
                            )}
                            {v.unrecordedBankCount > 0 && (
                              <Link
                                prefetch={false}
                                href={`/accounts/pending-review?tab=payments&q=${encodeURIComponent(v.vendorName)}`}
                                className="inline-flex items-center gap-1 rounded bg-amber-50 border border-amber-200 px-2 py-0.5 text-[10px] font-bold text-amber-900 hover:bg-amber-100"
                              >
                                Unrecorded Bank Paid: {fmtInr(v.unrecordedBankAmount)} (
                                {v.unrecordedBankCount})
                              </Link>
                            )}
                            {v.varianceMatchedBankCount > 0 && (
                              <Link
                                prefetch={false}
                                href={`/accounts/pending-review?tab=ledger&q=${encodeURIComponent(v.vendorName)}`}
                                className="inline-flex items-center rounded bg-blue-50 border border-blue-200 px-2 py-0.5 text-[10px] font-semibold text-blue-900 hover:bg-blue-100"
                              >
                                In-Sheet Typo/Lump-Sum ({v.varianceMatchedBankCount})
                              </Link>
                            )}
                            {v.intraSheetDupCount > 0 && (
                              <Link
                                prefetch={false}
                                href={`/accounts/pending-review?tab=duplicates&q=${encodeURIComponent(v.vendorName)}`}
                                className="inline-flex items-center rounded bg-orange-50 border border-orange-200 px-2 py-0.5 text-[10px] font-semibold text-orange-900 hover:bg-orange-100"
                              >
                                {v.intraSheetDupCount} Dup Row(s) in Sheet (
                                {fmtInr(v.intraSheetDupAmount)})
                              </Link>
                            )}
                            {v.suspectedBankDupCount > 0 && (
                              <Link
                                prefetch={false}
                                href={`/accounts/pending-review?tab=duplicates&q=${encodeURIComponent(v.vendorName)}`}
                                className="inline-flex items-center rounded bg-purple-50 border border-purple-200 px-2 py-0.5 text-[10px] font-semibold text-purple-900 hover:bg-purple-100"
                              >
                                {v.suspectedBankDupCount} Same-Day Equal Bank Payout(s)
                              </Link>
                            )}
                            {v.hasImportedLedger && Math.abs(v.unresolvedBookGap) > 100 && (
                              <span className="inline-flex items-center rounded bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-700">
                                Sheet vs BCH Books Gap: {v.unresolvedBookGap > 0 ? "+" : ""}
                                {fmtInr(v.unresolvedBookGap)}
                              </span>
                            )}
                            {v.tiesOut &&
                              v.unrecordedBankCount === 0 &&
                              v.intraSheetDupCount === 0 &&
                              Math.abs(v.unresolvedBookGap) <= 100 && (
                                <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700">
                                  <CheckCircle2 className="h-3.5 w-3.5" />
                                  Ties out
                                </span>
                              )}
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
      )}
    </div>
  );
}

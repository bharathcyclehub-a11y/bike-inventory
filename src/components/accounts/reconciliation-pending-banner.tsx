"use client";

import Link from "next/link";
import { AlertTriangle, ShieldAlert } from "lucide-react";
import type { DuplicateOpeningFlag } from "@/lib/accounts/payables-engine";

interface ReconciliationPendingBannerProps {
  pending?: boolean;
  reasons?: string[];
  duplicateOpeningFlags?: DuplicateOpeningFlag[];
  verifiedOutstanding?: number;
  unverifiedOutstanding?: number;
  unverifiedImportedLedgerNet?: number;
  compact?: boolean;
}

function fmtInr(n: number) {
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 0,
  }).format(n || 0);
}

export function ReconciliationPendingBanner({
  pending,
  reasons = [],
  duplicateOpeningFlags = [],
  verifiedOutstanding,
  unverifiedOutstanding,
  unverifiedImportedLedgerNet,
  compact = false,
}: ReconciliationPendingBannerProps) {
  if (!pending && reasons.length === 0 && duplicateOpeningFlags.length === 0) {
    return null;
  }

  return (
    <div
      role="alert"
      className="rounded-xl border-2 border-amber-400 bg-amber-50 p-3.5 sm:p-4 text-amber-950 shadow-xs"
    >
      <div className="flex items-start gap-3">
        <div className="h-9 w-9 rounded-lg bg-amber-200/80 text-amber-900 flex items-center justify-center shrink-0">
          <AlertTriangle className="h-5 w-5" aria-hidden="true" />
        </div>
        <div className="flex-1 min-w-0 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <span className="inline-flex items-center gap-1 rounded-md bg-amber-900 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-white">
                Reconciliation Pending
              </span>
              <h2 className="mt-1 text-sm font-bold text-amber-950">
                Unverified balances are segregated and NOT counted as confirmed payables
              </h2>
            </div>
            {(verifiedOutstanding !== undefined ||
              unverifiedOutstanding !== undefined ||
              unverifiedImportedLedgerNet !== undefined) && (
              <div className="flex flex-wrap items-center gap-2 text-xs font-semibold tabular-nums">
                {verifiedOutstanding !== undefined && (
                  <span className="rounded-lg bg-emerald-100 border border-emerald-300 px-2.5 py-1 text-emerald-900">
                    Confirmed Verified Payable: {fmtInr(verifiedOutstanding)}
                  </span>
                )}
                {unverifiedOutstanding !== undefined && (
                  <span className="rounded-lg bg-amber-200/70 border border-amber-400 px-2.5 py-1 text-amber-950">
                    Unverified BCH Books: {fmtInr(unverifiedOutstanding)}
                  </span>
                )}
                {unverifiedImportedLedgerNet !== undefined && unverifiedImportedLedgerNet > 0 && (
                  <span className="rounded-lg bg-red-100 border border-red-300 px-2.5 py-1 text-red-900">
                    Unverified Imported Ledger Claim (NOT Confirmed): {fmtInr(unverifiedImportedLedgerNet)}
                  </span>
                )}
              </div>
            )}
          </div>

          {!compact && reasons.length > 0 && (
            <ul className="list-disc pl-4 space-y-0.5 text-xs text-amber-900">
              {reasons.map((r, i) => (
                <li key={i}>{r}</li>
              ))}
            </ul>
          )}

          {duplicateOpeningFlags.length > 0 && (
            <div className="rounded-lg border border-red-300 bg-red-50 p-2.5 text-xs text-red-900 space-y-1">
              <div className="flex items-center gap-1.5 font-bold">
                <ShieldAlert className="h-4 w-4 text-red-700 shrink-0" aria-hidden="true" />
                <span>Suspected Duplicate Opening Balance — Manual Verification Required</span>
              </div>
              {duplicateOpeningFlags.map((flag) => (
                <div key={flag.key} className="pl-5 space-y-1">
                  <p>{flag.reason}</p>
                  <div className="flex flex-wrap gap-2">
                    {flag.vendors.map((v) => (
                      <Link
                        key={v.id}
                        href={`/vendors/${v.id}?tab=reconciliation`}
                        className="inline-flex min-h-[32px] items-center rounded-md border border-red-300 bg-white px-2.5 py-0.5 font-semibold text-red-800 hover:bg-red-100"
                      >
                        Inspect {v.name} ({fmtInr(v.openingBalance)})
                      </Link>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            <Link
              href="/accounts/pending-review"
              className="inline-flex min-h-[36px] items-center rounded-lg bg-amber-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-950"
            >
              Open Pending Review Queue (Srinu Bhai)
            </Link>
            <Link
              href="/accounts/payables"
              className="inline-flex min-h-[36px] items-center rounded-lg border border-amber-600 bg-white px-3 py-1.5 text-xs font-semibold text-amber-950 hover:bg-amber-100"
            >
              Payables Reconciliation
            </Link>
            <Link
              href="/accounts/vendor-ledger/import"
              className="inline-flex min-h-[36px] items-center rounded-lg border border-amber-500 bg-white px-3 py-1.5 text-xs font-semibold text-amber-950 hover:bg-amber-100"
            >
              Bulk Import Vendor Ledgers
            </Link>
            <Link
              href="/accounts/payables?tab=zoho-sync"
              className="inline-flex min-h-[36px] items-center rounded-lg border border-amber-500 bg-white px-3 py-1.5 text-xs font-semibold text-amber-950 hover:bg-amber-100"
            >
              Zoho vs BCH Diff
            </Link>
          </div>
        </div>
      </div>
    </div>
  );
}

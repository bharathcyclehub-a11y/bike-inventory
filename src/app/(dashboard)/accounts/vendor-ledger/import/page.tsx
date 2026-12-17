"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  FileSpreadsheet,
  Loader2,
  RotateCcw,
  Upload,
} from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { WorkbenchHeader, KpiTile } from "@/components/ui/workbench";
import { ErrorBanner } from "@/components/ui/error-banner";
import { usePermissions } from "@/lib/use-permissions";
import { apiFetch, apiTry } from "@/lib/api-client";
import type { ParsedVendorSheetPreview } from "@/lib/brand-ledger/deterministic-ledger-parser";

interface VendorOption {
  id: string;
  name: string;
  code: string;
}

interface BatchItem {
  id: string;
  batchNo: string;
  fileName: string;
  sourceFormat: string;
  financialYear: string;
  status: string;
  importedAt: string | null;
  rolledBackAt: string | null;
  rollbackReason: string | null;
  createdAt: string;
  uploadedBy: { name: string };
  _count: { statements: number; entries: number };
}

function fmtInr(n: number) {
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 2,
  }).format(n || 0);
}

export default function BulkVendorLedgerImportPage() {
  const { canView, loading: permsLoading } = usePermissions();
  const canAccess = canView("vendor_ledgers") || canView("vendors") || canView("brand_ledger");

  const [vendors, setVendors] = useState<VendorOption[]>([]);
  const [batches, setBatches] = useState<BatchItem[]>([]);
  const [uploading, setUploading] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [rollingBackId, setRollingBackId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [flash, setFlash] = useState<string | null>(null);

  const [previewBatchId, setPreviewBatchId] = useState<string | null>(null);
  const [previewBatchNo, setPreviewBatchNo] = useState<string>("");
  const [dupWarning, setDupWarning] = useState<string | null>(null);
  const [previewGroups, setPreviewGroups] = useState<ParsedVendorSheetPreview[]>([]);
  const [vendorOverrides, setVendorOverrides] = useState<Record<string, string>>({});
  const [autoCreateMissingVendors, setAutoCreateMissingVendors] = useState(true);
  const [allowVarianceForReview, setAllowVarianceForReview] = useState(true);
  const [expandedSheets, setExpandedSheets] = useState<Record<number, boolean>>({});
  const [filterMode, setFilterMode] = useState<"ALL" | "VARIANCE" | "MATCHED" | "NEW_VENDOR">("ALL");

  const loadHistory = useCallback(async () => {
    const [vRes, bRes] = await Promise.all([
      apiTry<VendorOption[]>("/api/vendors?limit=500"),
      apiTry<BatchItem[]>("/api/ledger/bulk-import"),
    ]);
    if (vRes.data) setVendors(vRes.data);
    if (bRes.data) setBatches(bRes.data);
  }, []);

  useEffect(() => {
    if (!permsLoading && canAccess) void loadHistory();
  }, [permsLoading, canAccess, loadHistory]);

  const handleFilesSelected = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setUploading(true);
    setError(null);
    setFlash(null);

    const fd = new FormData();
    for (const f of Array.from(fileList)) fd.append("files", f);
    fd.append("financialYear", "2026-27");

    const res = await apiTry<{
      batchId: string;
      batchNo: string;
      duplicateFileWarning: string | null;
      vendors: ParsedVendorSheetPreview[];
    }>("/api/ledger/bulk-import", { method: "POST", body: fd });

    setUploading(false);
    if (res.error || !res.data) {
      setError(res.error || "Failed to parse uploaded ledger files");
      return;
    }

    setPreviewBatchId(res.data.batchId);
    setPreviewBatchNo(res.data.batchNo);
    setDupWarning(res.data.duplicateFileWarning);
    setPreviewGroups(res.data.vendors);
    setVendorOverrides({});
    // Auto-expand first 2 sheets or any sheet with variance if <= 6 sheets
    const initExp: Record<number, boolean> = {};
    res.data.vendors.forEach((v, i) => {
      if (i < 2 || !v.balanceTiesOut) initExp[i] = true;
    });
    setExpandedSheets(initExp);
    void loadHistory();
  };

  const handleCommit = async () => {
    if (!previewBatchId) return;
    setCommitting(true);
    setError(null);
    try {
      const res = await apiFetch<{
        entriesCreated: number;
        statementsCreated: number;
        matchedToBooks: number;
        duplicatesSkipped: number;
        vendorsCreated?: number;
      }>("/api/ledger/bulk-import", {
        method: "POST",
        json: {
          batchId: previewBatchId,
          vendorOverrides,
          autoCreateMissingVendors,
          allowVarianceForReview,
        },
      });
      setFlash(
        `Committed batch ${previewBatchNo}: ${res.entriesCreated.toLocaleString("en-IN")} entries across ${res.statementsCreated} vendor ledger(s)${
          res.vendorsCreated ? ` (${res.vendorsCreated} new vendor profiles created)` : ""
        } · ${res.matchedToBooks} matched to existing BCH bills/payments without duplicate liability · ${res.duplicatesSkipped} duplicates skipped.`
      );
      setPreviewBatchId(null);
      setPreviewGroups([]);
      await loadHistory();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Commit failed");
    } finally {
      setCommitting(false);
    }
  };

  const handleRollback = async (batch: BatchItem) => {
    const reason = prompt(
      `Enter audit reason to safely rollback batch ${batch.batchNo} (${batch._count.entries} statement entries):`,
      "Incorrect statement period / superseded upload"
    );
    if (!reason || reason.trim().length < 3) return;
    setRollingBackId(batch.id);
    setError(null);
    try {
      const res = await apiFetch<{ deletedEntries: number }>(`/api/ledger/bulk-import/${batch.id}/rollback`, {
        method: "POST",
        json: { reason },
      });
      setFlash(`Rolled back batch ${batch.batchNo} (${res.deletedEntries} statement entries cleanly removed).`);
      await loadHistory();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Rollback failed");
    } finally {
      setRollingBackId(null);
    }
  };

  const previewStats = useMemo(() => {
    const totalSheets = previewGroups.length;
    const totalRows = previewGroups.reduce((s, g) => s + g.rows.length, 0);
    const matchedSheets = previewGroups.filter(
      (g, idx) => Boolean(vendorOverrides[String(idx)] || g.matchedVendor?.id)
    ).length;
    const tiedSheets = previewGroups.filter((g) => g.balanceTiesOut).length;
    const varianceSheets = totalSheets - tiedSheets;
    const netComputedPayable = previewGroups.reduce((s, g) => s + g.computedClosingBalance, 0);
    const totalPurchases = previewGroups.reduce((s, g) => s + (g.totalDebits || 0), 0);
    const totalPayments = previewGroups.reduce((s, g) => s + (g.totalCredits || 0), 0);
    return {
      totalSheets,
      totalRows,
      matchedSheets,
      unmatchedSheets: totalSheets - matchedSheets,
      tiedSheets,
      varianceSheets,
      netComputedPayable,
      totalPurchases,
      totalPayments,
    };
  }, [previewGroups, vendorOverrides]);

  if (permsLoading) {
    return (
      <div className="py-12 text-center">
        <Loader2 className="h-6 w-6 animate-spin mx-auto" />
      </div>
    );
  }

  if (!canAccess) {
    return (
      <div className="text-center py-12">
        <p className="text-sm font-medium text-red-600">Access Denied</p>
        <p className="text-xs text-slate-500 mt-1">
          You do not have permission to import vendor ledgers.
        </p>
      </div>
    );
  }

  const canCommit =
    previewGroups.length > 0 &&
    previewGroups.every((g, idx) => {
      const hasVendor = Boolean(vendorOverrides[String(idx)] || g.matchedVendor?.id) || autoCreateMissingVendors;
      const tieOk = g.balanceTiesOut || allowVarianceForReview;
      return hasVendor && tieOk;
    });

  const visibleGroups = previewGroups
    .map((g, idx) => ({ g, idx }))
    .filter(({ g, idx }) => {
      const mapped = Boolean(vendorOverrides[String(idx)] || g.matchedVendor?.id);
      if (filterMode === "VARIANCE") return !g.balanceTiesOut || g.warnings.some((w) => w.includes("Duplicate") || w.includes("blank BALANCE"));
      if (filterMode === "MATCHED") return mapped;
      if (filterMode === "NEW_VENDOR") return !mapped;
      return true;
    });

  return (
    <div className="space-y-4">
      <WorkbenchHeader
        backHref="/accounts/vendor-ledger"
        backLabel="Vendor Ledgers"
        eyebrow="Deterministic Statement Onboarding (0 AI Tokens)"
        title="Bulk Vendor Ledger Upload & Reconciliation"
        subtitle="Upload multi-sheet Excel workbooks (LEDGER.xlsx), Zoho Vendor Statements, CSVs, or Tally XMLs with deterministic tie-out validation and safe batch rollback."
        actions={
          <a
            href="/api/ledger/bulk-import/template"
            className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 text-xs font-semibold text-slate-900 hover:bg-slate-50"
          >
            <Download className="h-4 w-4 text-[#185ad8]" />
            <span>Download Standard Excel Template</span>
          </a>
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

      <Card>
        <CardContent className="p-5 text-center space-y-3">
          <div className="h-10 w-10 rounded-lg bg-blue-50 text-[#185ad8] inline-flex items-center justify-center mx-auto">
            <FileSpreadsheet className="h-5 w-5" />
          </div>
          <div>
            <p className="text-sm font-bold text-slate-900">
              Upload One or Multiple Vendor Ledger Files
            </p>
            <p className="text-xs text-slate-500 mt-0.5">
              Supports multi-tab Excel (.xlsx, .xls), CSV (.csv), Zoho Vendor Statements, and TallyPrime XML exports. Previewed deterministically before any commit.
            </p>
          </div>
          <label className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-lg bg-[#185ad8] px-5 py-2.5 text-xs font-semibold text-white hover:bg-[#1047b3] cursor-pointer">
            {uploading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}
            <span>{uploading ? "Parsing & Validating..." : "Choose Ledger Files to Preview"}</span>
            <input
              type="file"
              multiple
              accept=".xlsx,.xls,.csv,.xml"
              className="sr-only"
              disabled={uploading}
              onChange={(e) => {
                void handleFilesSelected(e.target.files);
                e.target.value = "";
              }}
            />
          </label>
        </CardContent>
      </Card>

      {/* Preview Panel */}
      {previewBatchId && previewGroups.length > 0 && (
        <Card className="border-blue-300">
          <CardContent className="p-4 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-200">
              <div>
                <Badge variant="info">Preview Batch {previewBatchNo}</Badge>
                <h2 className="text-sm font-bold text-slate-900 mt-1">
                  {previewStats.totalSheets} Vendor Ledger(s) Parsed ({previewStats.totalRows.toLocaleString("en-IN")} Transactions)
                </h2>
              </div>
              <div className="flex gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setPreviewBatchId(null);
                    setPreviewGroups([]);
                  }}
                >
                  Discard Preview
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={committing || !canCommit}
                  onClick={() => void handleCommit()}
                >
                  {committing ? "Importing..." : `Confirm & Import All ${previewStats.totalSheets} Ledgers`}
                </Button>
              </div>
            </div>

            {/* Aggregate Preview Summary Strip */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
              <KpiTile
                label="Total Purchases (Debits)"
                value={fmtInr(previewStats.totalPurchases)}
                hint={`${previewStats.totalRows.toLocaleString("en-IN")} rows`}
                tone="neutral"
              />
              <KpiTile
                label="Total Payments & Credits"
                value={fmtInr(previewStats.totalPayments)}
                hint="Payments, CNs & returns"
                tone="info"
              />
              <KpiTile
                label="Net Statement Closing"
                value={fmtInr(previewStats.netComputedPayable)}
                hint="Stored as Their Books (never double-counted)"
                tone="warning"
              />
              <KpiTile
                label="Math Tie-Out Check"
                value={`${previewStats.tiedSheets} / ${previewStats.totalSheets} Tied`}
                hint={
                  previewStats.varianceSheets > 0
                    ? `${previewStats.varianceSheets} sheet(s) have Excel formula variance`
                    : "100% tied out"
                }
                tone={previewStats.varianceSheets > 0 ? "danger" : "success"}
              />
            </div>

            {/* Safe Onboarding Controls */}
            <div className="rounded-lg bg-slate-50 border border-slate-200 p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
              <div className="space-y-1.5">
                {previewStats.unmatchedSheets > 0 && (
                  <label className="flex items-center gap-2 cursor-pointer font-medium text-slate-800">
                    <input
                      type="checkbox"
                      checked={autoCreateMissingVendors}
                      onChange={(e) => setAutoCreateMissingVendors(e.target.checked)}
                      className="h-4 w-4 rounded border-slate-300"
                    />
                    <span>
                      Auto-create missing vendor master profiles ({previewStats.unmatchedSheets} new vendors; canonical book opening kept ₹0 / unverified)
                    </span>
                  </label>
                )}
                {previewStats.varianceSheets > 0 && (
                  <label className="flex items-center gap-2 cursor-pointer font-medium text-slate-800">
                    <input
                      type="checkbox"
                      checked={allowVarianceForReview}
                      onChange={(e) => setAllowVarianceForReview(e.target.checked)}
                      className="h-4 w-4 rounded border-slate-300"
                    />
                    <span>
                      Import statements with flagged Excel formula variances ({previewStats.varianceSheets} sheet(s)) for reconciliation review
                    </span>
                  </label>
                )}
              </div>

              <div className="flex flex-wrap gap-1.5">
                {(
                  [
                    { key: "ALL", label: `All (${previewStats.totalSheets})` },
                    { key: "VARIANCE", label: `Flagged / Variance (${previewStats.varianceSheets})` },
                    { key: "MATCHED", label: `Existing Vendors (${previewStats.matchedSheets})` },
                    { key: "NEW_VENDOR", label: `New Vendors (${previewStats.unmatchedSheets})` },
                  ] as const
                ).map((f) => (
                  <button
                    key={f.key}
                    type="button"
                    onClick={() => setFilterMode(f.key)}
                    className={`min-h-[34px] px-2.5 rounded-md font-semibold border transition-colors ${
                      filterMode === f.key
                        ? "bg-[#185ad8] text-white border-[#185ad8]"
                        : "bg-white text-slate-600 border-slate-200 hover:bg-slate-100"
                    }`}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
            </div>

            {dupWarning && (
              <div className="rounded-lg border border-amber-300 bg-amber-50 p-2.5 text-xs text-amber-900 flex items-center gap-2">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span>{dupWarning}</span>
              </div>
            )}

            <div className="space-y-2.5">
              {visibleGroups.map(({ g, idx }) => {
                const chosenVendorId = vendorOverrides[String(idx)] || g.matchedVendor?.id || "";
                const matchedCount = g.rows.filter((r) => Boolean(r.matchedBookRecord)).length;
                const dupCount = g.rows.filter((r) => r.isDuplicateInStatement || r.isIntraSheetDuplicate).length;
                const isExpanded = Boolean(expandedSheets[idx]);

                return (
                  <div
                    key={`${g.sheetName}-${idx}`}
                    className={`rounded-xl border p-3.5 space-y-2.5 ${
                      !g.balanceTiesOut ? "border-red-200 bg-red-50/20" : "border-slate-200 bg-white"
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <p className="text-xs font-bold text-slate-900">
                          {g.rawVendorName} {g.rawGstin ? `(${g.rawGstin})` : ""}{" "}
                          <span className="font-normal text-slate-500">· Tab: {g.sheetName}</span>
                        </p>
                        <p className="text-xs text-slate-600 mt-0.5 tabular-nums">
                          Open: <strong>{fmtInr(g.openingBalance)}</strong> · Purchases:{" "}
                          <strong>{fmtInr(g.totalDebits || 0)}</strong> · Paid/Cr:{" "}
                          <strong>{fmtInr(g.totalCredits || 0)}</strong> · Computed Close:{" "}
                          <strong>{fmtInr(g.computedClosingBalance)}</strong>
                          {g.declaredClosingBalance !== null && (
                            <>
                              {" "}
                              · Sheet Close: <strong>{fmtInr(g.declaredClosingBalance)}</strong>
                            </>
                          )}
                        </p>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        {g.balanceTiesOut ? (
                          <Badge variant="success">
                            <CheckCircle2 className="h-3 w-3 mr-1 inline" /> Tied Out
                          </Badge>
                        ) : (
                          <Badge variant="danger">
                            <AlertTriangle className="h-3 w-3 mr-1 inline" /> Variance Δ {fmtInr(g.balanceDelta)}
                          </Badge>
                        )}

                        <select
                          aria-label={`Map BCH vendor for ${g.rawVendorName}`}
                          value={chosenVendorId}
                          onChange={(e) =>
                            setVendorOverrides((prev) => ({ ...prev, [String(idx)]: e.target.value }))
                          }
                          className="min-h-[36px] rounded-lg border border-slate-300 bg-white px-2.5 text-xs font-semibold max-w-[230px]"
                        >
                          <option value="">
                            {autoCreateMissingVendors
                              ? `+ Auto-Create "${g.rawVendorName.slice(0, 24)}"`
                              : "-- Select BCH Vendor --"}
                          </option>
                          {vendors.map((v) => (
                            <option key={v.id} value={v.id}>
                              {v.name} ({v.code})
                            </option>
                          ))}
                        </select>

                        <button
                          type="button"
                          onClick={() =>
                            setExpandedSheets((prev) => ({ ...prev, [idx]: !prev[idx] }))
                          }
                          className="inline-flex min-h-[36px] items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-2.5 text-xs font-semibold text-slate-700 hover:bg-slate-100"
                        >
                          <span>{g.rows.length} rows</span>
                          {isExpanded ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                        </button>
                      </div>
                    </div>

                    {g.warnings.length > 0 && (
                      <div className="rounded-lg bg-amber-50 border border-amber-200 p-2 text-xs text-amber-900 space-y-0.5">
                        {g.warnings.map((w, wi) => (
                          <p key={wi}>• {w}</p>
                        ))}
                      </div>
                    )}

                    <div className="flex flex-wrap gap-2 text-[11px] font-semibold">
                      <span className="rounded bg-slate-100 px-2 py-0.5 text-slate-700">
                        Rows: {g.rows.length}
                      </span>
                      {matchedCount > 0 && (
                        <span className="rounded bg-emerald-100 px-2 py-0.5 text-emerald-800">
                          Matched to Existing BCH Books: {matchedCount}
                        </span>
                      )}
                      {dupCount > 0 && (
                        <span className="rounded bg-amber-100 px-2 py-0.5 text-amber-900">
                          Duplicates Flagged: {dupCount}
                        </span>
                      )}
                    </div>

                    {isExpanded && (
                      <div className="max-h-56 overflow-auto border border-slate-100 rounded-lg">
                        <table className="w-full text-left border-collapse text-xs">
                          <thead>
                            <tr className="bg-slate-50 border-b text-[10px] font-bold uppercase text-slate-500">
                              <th className="p-2">Date</th>
                              <th className="p-2">Type</th>
                              <th className="p-2">Ref / Invoice #</th>
                              <th className="p-2 text-right">Debit</th>
                              <th className="p-2 text-right">Credit</th>
                              <th className="p-2">Reconciliation Status</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100">
                            {g.rows.slice(0, 150).map((r) => (
                              <tr key={r.rowNumber}>
                                <td className="p-2 tabular-nums whitespace-nowrap">{r.entryDate}</td>
                                <td className="p-2 whitespace-nowrap">{r.entryType}</td>
                                <td className="p-2 font-mono">{r.invoiceOrRefNo}</td>
                                <td className="p-2 text-right tabular-nums">{r.debit > 0 ? fmtInr(r.debit) : "—"}</td>
                                <td className="p-2 text-right tabular-nums">{r.credit > 0 ? fmtInr(r.credit) : "—"}</td>
                                <td className="p-2">
                                  {r.isDuplicateInStatement ? (
                                    <Badge variant="warning">Already Imported (Skip)</Badge>
                                  ) : r.isIntraSheetDuplicate ? (
                                    <Badge variant="danger">Duplicate in Sheet</Badge>
                                  ) : r.matchedBookRecord ? (
                                    <Badge variant="success">
                                      Matched {r.matchedBookRecord.kind} ({r.matchedBookRecord.ref})
                                    </Badge>
                                  ) : (
                                    <Badge variant="info">Statement Entry</Badge>
                                  )}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </CardContent>
        </Card>
      )}

      {/* Batch History & Safe Rollback */}
      <Card>
        <CardContent className="p-4">
          <h2 className="text-sm font-bold text-slate-900 mb-3">Import Batch History &amp; Safe Rollback</h2>
          {batches.length === 0 ? (
            <p className="py-6 text-center text-xs text-slate-500">No bulk ledger import batches yet.</p>
          ) : (
            <div className="divide-y divide-slate-100 text-xs">
              {batches.map((b) => (
                <div key={b.id} className="py-3 flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="font-bold text-slate-900">
                      {b.batchNo} · <span className="font-normal text-slate-600">{b.fileName}</span>
                    </p>
                    <p className="text-slate-500 mt-0.5">
                      {new Date(b.createdAt).toLocaleString("en-IN")} by {b.uploadedBy.name} ·{" "}
                      {b._count.statements} statement(s), {b._count.entries.toLocaleString("en-IN")} entries
                    </p>
                    {b.rollbackReason && (
                      <p className="text-red-600 text-[11px] mt-0.5">Rolled back: {b.rollbackReason}</p>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <Badge
                      variant={
                        b.status === "IMPORTED"
                          ? "success"
                          : b.status === "ROLLED_BACK"
                            ? "danger"
                            : "warning"
                      }
                    >
                      {b.status}
                    </Badge>
                    {b.status === "IMPORTED" && (
                      <Button
                        size="sm"
                        variant="outline"
                        className="min-h-[36px] text-red-700 border-red-200 hover:bg-red-50"
                        disabled={rollingBackId === b.id}
                        onClick={() => void handleRollback(b)}
                      >
                        <RotateCcw className="h-3.5 w-3.5 mr-1" />
                        {rollingBackId === b.id ? "Rolling back..." : "Rollback Batch"}
                      </Button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

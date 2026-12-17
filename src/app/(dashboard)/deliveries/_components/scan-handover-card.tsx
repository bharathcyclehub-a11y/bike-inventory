"use client";

import { useState, useEffect } from "react";
import Link from "next/link";
import {
  CheckCircle2,
  AlertTriangle,
  Box,
  Wrench,
  ShieldAlert,
  X,
  Loader2,
  ArrowRight,
} from "lucide-react";
import { InlineBarcodeInput } from "@/components/scanner/inline-barcode-input";
import { apiTry } from "@/lib/api-client";
import { createLogger } from "@/lib/logger";

const log = createLogger("deliveries:scan-handover-card");

interface ManifestLine {
  index: number;
  name: string;
  sku: string;
  quantity: number;
  itemClass: string;
  requiresFloorStockHold: boolean;
  requiresBarcodeScan: boolean;
  productId: string | null;
  defaultBinCode: string | null;
  floorStockQty?: number;
  floorStockUsable?: number;
  missingFromLocalInventory?: boolean;
  billedSerials: string[];
  floorUnits: Array<{
    id: string;
    unitCode: string;
    binCode: string | null;
    assembled: boolean;
    nonAssemblable: boolean;
    isReservedForThis: boolean;
  }>;
  godowns: Array<{ warehouseId: string; warehouseName: string; usable: number }>;
  scans: Array<{
    id: string;
    scannedSerial: string;
    billedSerial: string | null;
    quantity: number;
    fromBinCode: string | null;
    isBoxPiece: boolean;
    swapped: boolean;
    swapReason: string | null;
  }>;
  verifiedQty: number;
  isComplete: boolean;
}

interface ScanManifest {
  deliveryId: string;
  invoiceNo: string;
  status: string;
  warehouseName: string | null;
  hasBoxPiece: boolean;
  serialVerifiedAt: string | null;
  canApprove: boolean;
  allVerified: boolean;
  lines: ManifestLine[];
}

interface MismatchPrompt {
  scannedBarcode: string;
  billedSerial: string;
  billedBin: string | null;
  scannedSerial: string;
  scannedBin: string | null;
  canApprove: boolean;
}

interface UnassembledPrompt {
  barcode: string;
  unitCode: string;
  productName: string;
}

interface FinalQcPrompt {
  unitId: string | null;
  unitCode: string;
  productName: string;
  canAssignQc: boolean;
  message: string;
  queued: boolean;
}

interface ScanHandoverCardProps {
  deliveryId: string;
  readOnly?: boolean;
  onVerifiedChange?: (allVerified: boolean) => void;
  onBoxPieceChange?: (hasBoxPiece: boolean) => void;
  onRefreshParent?: () => void;
}

export function ScanHandoverCard({
  deliveryId,
  readOnly = false,
  onVerifiedChange,
  onBoxPieceChange,
  onRefreshParent,
}: ScanHandoverCardProps) {
  const [manifest, setManifest] = useState<ScanManifest | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [boxPieceMode, setBoxPieceMode] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mismatch, setMismatch] = useState<MismatchPrompt | null>(null);
  const [swapReason, setSwapReason] = useState("");
  const [unassembledPrompt, setUnassembledPrompt] = useState<UnassembledPrompt | null>(null);
  const [finalQcPrompt, setFinalQcPrompt] = useState<FinalQcPrompt | null>(null);
  const [raisedTransfers, setRaisedTransfers] = useState<Record<string, { id: string; orderNo: string }>>({});

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const res = await apiTry<ScanManifest>(`/api/deliveries/${deliveryId}/scan-unit`, {
        cacheTtlMs: 0,
      });
      if (cancelled) return;
      if (res.error) {
        log.warn("scan manifest load failed", { deliveryId, error: res.error });
      } else if (res.data) {
        setManifest(res.data);
        setBoxPieceMode(res.data.hasBoxPiece);
        onVerifiedChange?.(res.data.allVerified);
        onBoxPieceChange?.(res.data.hasBoxPiece);
      }
      setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [deliveryId, onVerifiedChange, onBoxPieceChange]);

  async function submitScan(
    barcode: string,
    opts?: { forceBoxPiece?: boolean; managerOverride?: boolean; swapReason?: string }
  ): Promise<boolean> {
    setBusy(true);
    setError(null);

    const res = await apiTry<ScanManifest>(`/api/deliveries/${deliveryId}/scan-unit`, {
      method: "POST",
      json: {
        action: "scan",
        barcode,
        isBoxPiece: opts?.forceBoxPiece ?? boxPieceMode,
        managerOverride: opts?.managerOverride ?? false,
        ...(opts?.swapReason ? { swapReason: opts.swapReason } : {}),
      },
    });
    setBusy(false);

    if (res.error || !res.data) {
      const errDetail = res.errorData as {
        code?: string;
        mismatch?: Omit<MismatchPrompt, "scannedBarcode">;
        unitId?: string;
        unitCode?: string;
        productName?: string;
        canAssignQc?: boolean;
      } | null;

      if (errDetail?.code === "SERIAL_MISMATCH" && errDetail.mismatch) {
        setMismatch({
          scannedBarcode: barcode,
          ...errDetail.mismatch,
        });
        return false;
      }

      if (errDetail?.code === "UNASSEMBLED_NEEDS_BOX_PIECE") {
        setUnassembledPrompt({
          barcode,
          unitCode: errDetail.unitCode ?? barcode,
          productName: errDetail.productName ?? "Cycle",
        });
        return false;
      }

      if (errDetail?.code === "FINAL_QC_REQUIRED") {
        setFinalQcPrompt({
          unitId: errDetail.unitId ?? null,
          unitCode: errDetail.unitCode ?? barcode,
          productName: errDetail.productName ?? "Cycle",
          canAssignQc: Boolean(errDetail.canAssignQc),
          message:
            res.error ??
            `Final QC (6-point safety check) has not passed for ${errDetail.unitCode ?? barcode}.`,
          queued: false,
        });
        return false;
      }

      setError(res.error ?? "Could not verify cycle barcode");
      return false;
    }

    setMismatch(null);
    setSwapReason("");
    setUnassembledPrompt(null);
    setFinalQcPrompt(null);
    setManifest(res.data);
    onVerifiedChange?.(res.data.allVerified);
    onBoxPieceChange?.(res.data.hasBoxPiece);
    onRefreshParent?.();
    return true;
  }

  async function checkNonSerial(sku: string, quantity: number) {
    setBusy(true);
    setError(null);
    const res = await apiTry<ScanManifest>(`/api/deliveries/${deliveryId}/scan-unit`, {
      method: "POST",
      json: { action: "check_non_serial", sku, quantity },
    });
    setBusy(false);
    if (res.error || !res.data) {
      setError(res.error ?? "Failed to verify item");
      return;
    }
    setManifest(res.data);
    onVerifiedChange?.(res.data.allVerified);
    onRefreshParent?.();
  }

  async function removeScan(scanId: string) {
    setBusy(true);
    setError(null);
    const res = await apiTry<ScanManifest>(`/api/deliveries/${deliveryId}/scan-unit`, {
      method: "POST",
      json: { action: "remove_scan", scanId },
    });
    setBusy(false);
    if (res.data) {
      setManifest(res.data);
      onVerifiedChange?.(res.data.allVerified);
      onBoxPieceChange?.(res.data.hasBoxPiece);
      onRefreshParent?.();
    }
  }

  async function queueFinalQcInTeamPool() {
    if (!finalQcPrompt?.unitId || busy) return;
    setBusy(true);
    setError(null);
    const res = await apiTry("/api/assembly/tasks", {
      method: "POST",
      json: {
        unitId: finalQcPrompt.unitId,
        activityType: "FINAL_QC",
        assignmentMode: "TEAM",
        level: "A85",
        deliveryId,
      },
    });
    setBusy(false);
    if (res.error) {
      if (res.error.toLowerCase().includes("already has an active task")) {
        setFinalQcPrompt((prev) => (prev ? { ...prev, queued: true } : prev));
        return;
      }
      setError(res.error);
      return;
    }
    setFinalQcPrompt((prev) => (prev ? { ...prev, queued: true } : prev));
  }

  async function requestBringFromGodown(productId: string, warehouseId: string, qty: number) {
    setBusy(true);
    setError(null);
    const res = await apiTry<{ transfers: Array<{ id: string; orderNo: string }> }>(
      `/api/deliveries/${deliveryId}/find-stock`,
      {
        method: "POST",
        json: { sources: [{ productId, warehouseId, qty }] },
      }
    );
    setBusy(false);
    if (res.error || !res.data || res.data.transfers.length === 0) {
      setError(res.error ?? "Could not create Godown transfer request");
      return;
    }
    const first = res.data.transfers[0];
    setRaisedTransfers((prev) => ({ ...prev, [`${productId}:${warehouseId}`]: first }));
    onRefreshParent?.();
  }

  if (loading) {
    return (
      <div className="rounded-xl border border-slate-200 bg-white p-4 flex items-center gap-2.5 text-xs text-slate-500">
        <Loader2 className="h-4 w-4 animate-spin text-slate-400" aria-hidden="true" />
        <span>Loading barcode scan manifest…</span>
      </div>
    );
  }

  if (!manifest || manifest.lines.length === 0) return null;

  const isCompletedOrder = manifest.status === "DELIVERED" || manifest.status === "WALK_OUT";
  const effectiveReadOnly = readOnly || isCompletedOrder;
  const hasUnmatchedProduct = manifest.lines.some((l) => l.requiresFloorStockHold && !l.productId);
  const missingLocalStockLines = manifest.lines.filter((l) => l.missingFromLocalInventory);
  const hasAnyScanOrCheck =
    Boolean(manifest.serialVerifiedAt) || manifest.lines.some((l) => l.scans.length > 0);
  const showScannerBar = !effectiveReadOnly;
  const scannerState: "success" | "error" | null =
    error || mismatch || unassembledPrompt || finalQcPrompt
      ? "error"
      : manifest.allVerified && hasAnyScanOrCheck
        ? "success"
        : null;
  const scannerBoxClass =
    scannerState === "success"
      ? "border-[#059669] bg-[#ECFDF5]"
      : scannerState === "error"
        ? "border-[#BE123C] bg-[#FFF1F2]"
        : "border-slate-300 bg-white";

  return (
    <div className="space-y-3">
      {/* 1. 48px Mobile Scanner Command Bar — always visible for cycle orders */}
      {showScannerBar && (
        <div className={`rounded-xl border p-3.5 space-y-2 shadow-xs transition-colors ${scannerBoxClass}`}>
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-bold uppercase tracking-[0.04em] text-slate-700">
              Step: Scan Cycle Barcode to Mark Out
            </p>
            {manifest.allVerified && hasAnyScanOrCheck && (
              <span className="inline-flex items-center gap-1 rounded border border-[#A7F3D0] bg-white px-2 py-0.5 text-[10px] font-semibold uppercase text-[#047857]">
                <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                Verified
              </span>
            )}
          </div>
          <InlineBarcodeInput
            label="Scan cycle barcode"
            placeholder="Scan cycle barcode"
            hideSubmitButton
            feedback={scannerState}
            loading={busy}
            onScan={(code) => submitScan(code)}
          />
          {hasUnmatchedProduct && (
            <p className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5">
              One or more invoice SKUs are not linked to a catalog product yet — you can still scan the cycle barcode above.
            </p>
          )}
          {missingLocalStockLines.length > 0 && (
            <div className="text-[11px] text-[#9F1239] bg-[#FFF1F2] border border-[#FECDD3] rounded-lg px-2.5 py-2 space-y-1">
              <p className="font-semibold">
                Stock missing on {manifest.warehouseName || "showroom floor"} — cannot validate handover yet:
              </p>
              <ul className="list-disc pl-4 space-y-0.5">
                {missingLocalStockLines.map((l) => (
                  <li key={`${l.index}-${l.sku}`}>
                    <span className="font-mono font-semibold">{l.sku}</span> ({l.name}):{" "}
                    {l.floorStockUsable ?? 0} on floor, needs {l.quantity}
                    {l.billedSerials.length > 0 ? ` · Zoho serial: ${l.billedSerials.join(", ")}` : ""}
                  </li>
                ))}
              </ul>
              <p className="text-[#881337]">
                Receive via Inward, transfer from Godown, or add via Stock Audit / Temp Stock Entry first, then scan here.
              </p>
            </div>
          )}
        </div>
      )}

      {/* 3. Mobile Serial Mismatch Gate (Screen 3 — Billed vs Scanned comparison + non-truncating buttons) */}
      {mismatch && (
        <div
          role="alert"
          className="rounded-xl border border-[#FECDD3] bg-[#FFF1F2] p-4 space-y-3"
        >
          <div className="flex items-start gap-2.5">
            <ShieldAlert className="h-4 w-4 text-[#BE123C] shrink-0 mt-0.5" aria-hidden="true" />
            <div className="min-w-0 space-y-1">
              <span className="inline-flex items-center gap-1 rounded border border-[#FECDD3] bg-white px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.04em] text-[#BE123C]">
                <span className="h-1.5 w-1.5 rounded-full bg-[#BE123C]" aria-hidden="true" />
                Serial Mismatch Blocked
              </span>
              <p className="text-xs font-semibold text-[#9F1239]">
                Wrong cycle frame scanned
              </p>
            </div>
          </div>

          <div className="rounded-lg border border-[#FECDD3] bg-white divide-y divide-slate-100 text-xs">
            <div className="px-3 py-2 flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold uppercase text-slate-500">Billed</span>
              <span className="font-mono font-semibold text-slate-900 tabular-nums">
                {mismatch.billedSerial}
                {mismatch.billedBin ? ` · BIN ${mismatch.billedBin}` : ""}
              </span>
            </div>
            <div className="px-3 py-2 flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold uppercase text-[#BE123C]">Scanned</span>
              <span className="font-mono font-semibold text-[#BE123C] tabular-nums">
                {mismatch.scannedSerial}
                {mismatch.scannedBin ? ` · BIN ${mismatch.scannedBin}` : ""}
              </span>
            </div>
          </div>

          {mismatch.canApprove ? (
            <div className="space-y-2">
              <input
                type="text"
                value={swapReason}
                onChange={(e) => setSwapReason(e.target.value)}
                placeholder="Reason for Manager swap override..."
                aria-label="Reason for Manager swap override"
                className="w-full h-11 rounded-lg border border-[#FECDD3] bg-white px-3 text-xs text-slate-900 focus:outline-none focus:border-[#BE123C]"
              />
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setMismatch(null);
                    setSwapReason("");
                  }}
                  className="h-11 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 px-2 text-xs font-semibold text-slate-900 cursor-pointer"
                >
                  Pick Billed Unit
                </button>
                <button
                  type="button"
                  disabled={busy || swapReason.trim().length < 3}
                  onClick={() =>
                    void submitScan(mismatch.scannedBarcode, {
                      managerOverride: true,
                      swapReason: swapReason.trim(),
                    })
                  }
                  className="h-11 rounded-lg bg-[#BE123C] hover:bg-[#9F1239] px-2 text-xs font-semibold text-white disabled:opacity-40 cursor-pointer"
                >
                  Swap Override
                </button>
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              <p className="text-xs text-[#9F1239]">
                Pick billed frame <span className="font-mono font-semibold">{mismatch.billedSerial}</span> or ask your Store Manager for a swap override.
              </p>
              <button
                type="button"
                onClick={() => setMismatch(null)}
                className="w-full h-11 rounded-lg border border-[#FECDD3] bg-white text-xs font-semibold text-[#9F1239] cursor-pointer"
              >
                Pick Billed Unit
              </button>
            </div>
          )}
        </div>
      )}

      {/* 4. Unassembled Carton Prompt */}
      {unassembledPrompt && (
        <div
          role="alert"
          className="rounded-xl border border-[#FDE68A] bg-[#FFFBEB] p-4 space-y-2.5"
        >
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="h-4 w-4 text-[#B45309] shrink-0 mt-0.5" aria-hidden="true" />
            <div className="text-xs text-[#92400E]">
              <p className="font-semibold text-slate-900">
                Unit <span className="font-mono">{unassembledPrompt.unitCode}</span> is Unassembled (Carton)
              </p>
              <p className="mt-0.5">
                Confirm Box-Piece handover to deliver <strong>{unassembledPrompt.productName}</strong> unbuilt.
              </p>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => setUnassembledPrompt(null)}
              className="h-11 rounded-lg border border-slate-300 bg-white text-xs font-medium text-slate-700 cursor-pointer"
            >
              Assemble First
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setBoxPieceMode(true);
                onBoxPieceChange?.(true);
                void submitScan(unassembledPrompt.barcode, { forceBoxPiece: true });
              }}
              className="h-11 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <Box className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Box-Piece Sale</span>
            </button>
          </div>
        </div>
      )}

      {/* 4b. Final QC Required Actionable Gate */}
      {finalQcPrompt && (
        <div
          role="alert"
          className="rounded-xl border border-[#FECDD3] bg-[#FFF1F2] p-4 space-y-3"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-start gap-2.5 min-w-0">
              <ShieldAlert className="h-4 w-4 text-[#BE123C] shrink-0 mt-0.5" aria-hidden="true" />
              <div className="min-w-0 space-y-1">
                <span className="inline-flex items-center gap-1 rounded border border-[#FECDD3] bg-white px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.04em] text-[#BE123C]">
                  <span className="h-1.5 w-1.5 rounded-full bg-[#BE123C]" aria-hidden="true" />
                  6-Point Final QC Required
                </span>
                <p className="text-xs font-semibold text-[#9F1239]">
                  {finalQcPrompt.unitCode} · {finalQcPrompt.productName}
                </p>
                <p className="text-xs text-[#881337]">{finalQcPrompt.message}</p>
              </div>
            </div>
            <button
              type="button"
              aria-label="Dismiss Final QC alert"
              onClick={() => setFinalQcPrompt(null)}
              className="p-1 text-[#9F1239] hover:text-slate-900 cursor-pointer shrink-0"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>

          {finalQcPrompt.queued && (
            <div className="rounded-lg border border-[#A7F3D0] bg-[#ECFDF5] px-3 py-2 text-xs font-semibold text-[#047857]">
              Queued in Assembly Team Pool — ask the mechanic to scan{" "}
              <span className="font-mono">{finalQcPrompt.unitCode}</span> in Assembly → My Work.
            </div>
          )}

          <div className="flex flex-col sm:flex-row gap-2">
            {finalQcPrompt.canAssignQc && finalQcPrompt.unitId && !finalQcPrompt.queued && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void queueFinalQcInTeamPool()}
                className="min-h-[44px] flex-1 rounded-lg bg-slate-900 hover:bg-slate-800 px-3 text-xs font-semibold text-white inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-40"
              >
                <Wrench className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Queue Final QC (Team Pool)</span>
              </button>
            )}
            <Link
              href="/assembly?tab=mine"
              className="min-h-[44px] flex-1 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 px-3 text-xs font-semibold text-slate-900 inline-flex items-center justify-center gap-1.5"
            >
              <span>Open Assembly → My Work</span>
              <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Link>
          </div>
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="rounded-xl border border-[#FECDD3] bg-[#FFF1F2] px-3.5 py-2.5 text-xs font-medium text-[#BE123C]"
        >
          {error}
        </div>
      )}

      {/* 5. Mobile Line Item Cards (only items needing scan, stock action, or already scanned) */}
      <div className="space-y-2">
        {manifest.lines
          .filter(
            (line) =>
              line.requiresBarcodeScan ||
              !line.isComplete ||
              line.scans.length > 0 ||
              line.floorUnits.length > 0 ||
              line.godowns.length > 0
          )
          .map((line) => {
          const leftBorder = line.isComplete
            ? "border-l-emerald-600"
            : !line.isComplete && line.floorUnits.length === 0 && line.godowns.length > 0
              ? "border-l-rose-600"
              : "border-l-amber-500";
          return (
          <div
            key={`${line.sku}-${line.index}`}
            className={`rounded-xl border border-slate-300 border-l-4 ${leftBorder} bg-white p-2.5 space-y-2 shadow-xs`}
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="text-[13px] font-semibold text-slate-900 leading-snug">{line.name}</p>
                {(line.sku || line.defaultBinCode) && (
                  <p className="font-mono text-[11px] text-slate-500 mt-0.5 flex flex-wrap items-center gap-1.5">
                    {line.defaultBinCode && (
                      <span className="rounded bg-slate-900 text-white px-1.5 py-0.5 text-[10px] font-semibold tabular-nums">
                        {line.defaultBinCode}
                      </span>
                    )}
                    {line.billedSerials.length > 0 ? (
                      <span className="truncate font-mono text-slate-800 font-semibold">
                        {line.billedSerials.join(" · ")}
                      </span>
                    ) : line.floorUnits.length > 0 ? (
                      <span className="truncate font-mono text-slate-700">
                        {line.floorUnits[0].unitCode}
                      </span>
                    ) : (
                      line.sku && <span className="truncate">{line.sku}</span>
                    )}
                  </p>
                )}
              </div>
              {line.isComplete ? (
                <span className="inline-flex items-center gap-1 rounded-md border border-[#A7F3D0] bg-[#ECFDF5] px-1.5 py-0.5 font-mono text-[11px] font-semibold text-[#047857] shrink-0 tabular-nums">
                  <CheckCircle2 className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span>{line.verifiedQty}/{line.quantity}</span>
                </span>
              ) : (
                <span className="rounded-md border border-amber-300 bg-amber-50 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-amber-800 shrink-0 tabular-nums">
                  {line.verifiedQty}/{line.quantity}
                </span>
              )}
            </div>

            {/* 0 in Showroom -> Bring from Godown (Screen 3) */}
            {!line.isComplete && line.floorUnits.length === 0 && line.godowns.length > 0 && (
              <div className="rounded-xl border border-[#FECDD3] bg-[#FFF1F2] overflow-hidden">
                <div className="px-3 py-1.5 border-b border-[#FECDD3] flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.04em] text-[#BE123C]">
                  <span className="h-1.5 w-1.5 rounded-full bg-[#BE123C]" aria-hidden="true" />
                  <span>0 in Showroom · Godown Transfer Needed</span>
                </div>
                <div className="p-3 bg-white space-y-2.5">
                  {line.godowns.map((g) => {
                    const key = `${line.productId ?? ""}:${g.warehouseId}`;
                    const raised = raisedTransfers[key];
                    const neededQty = Math.max(1, Math.min(g.usable, line.quantity - line.verifiedQty));
                    return (
                      <div key={g.warehouseId} className="space-y-2">
                        <div className="rounded-lg border border-[#FECDD3] bg-[#FFF1F2]/60 px-3 py-2 text-xs text-[#9F1239]">
                          0 in {manifest.warehouseName ?? "Showroom"} ·{" "}
                          <strong>{g.usable} usable in {g.warehouseName}</strong>
                        </div>
                        {raised ? (
                          <Link
                            href={`/transfers/${raised.id}`}
                            className="w-full h-11 rounded-lg border border-[#A7F3D0] bg-[#ECFDF5] px-3 flex items-center justify-between text-xs font-semibold text-[#047857]"
                          >
                            <span>Transfer Requested · {raised.orderNo}</span>
                            <ArrowRight className="h-4 w-4" aria-hidden="true" />
                          </Link>
                        ) : line.productId && !effectiveReadOnly ? (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              void requestBringFromGodown(line.productId!, g.warehouseId, neededQty)
                            }
                            className="w-full h-11 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-40"
                          >
                            <span>Bring from Godown ({g.warehouseName})</span>
                            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Non-serialized 1-tap Qty Check */}
            {!line.isComplete && !effectiveReadOnly && !line.requiresBarcodeScan && line.productId && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void checkNonSerial(line.sku, line.quantity)}
                className="w-full h-11 inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-900 cursor-pointer"
              >
                <CheckCircle2 className="h-4 w-4 text-[#059669]" aria-hidden="true" />
                <span>Confirm Quantity ({line.quantity})</span>
              </button>
            )}

            {/* Verified Scanned Sub-row — Clean single-line layout (no wrapping on 390px) */}
            {line.scans.length > 0 && (
              <div className="space-y-1.5">
                {line.scans.map((s) => (
                  <div
                    key={s.id}
                    className="rounded-lg border border-[#A7F3D0] bg-[#ECFDF5] px-3 py-2.5 flex items-center justify-between gap-2 text-xs"
                  >
                    <div className="flex items-center gap-2 min-w-0 flex-wrap">
                      <CheckCircle2 className="h-4 w-4 text-[#059669] shrink-0" aria-hidden="true" />
                      <span className="font-mono font-semibold text-slate-900 tabular-nums">
                        {s.scannedSerial.startsWith("QTY:")
                          ? `QTY ×${s.quantity}`
                          : s.scannedSerial}
                      </span>
                      {!s.scannedSerial.startsWith("QTY:") && (
                        s.isBoxPiece ? (
                          <span className="rounded border border-[#BFDBFE] bg-white px-1.5 py-0.5 text-[10px] font-semibold uppercase text-[#1D4ED8] whitespace-nowrap">
                            Box-Piece
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 rounded border border-[#A7F3D0] bg-white px-1.5 py-0.5 text-[10px] font-semibold uppercase text-[#047857] whitespace-nowrap">
                            <Wrench className="h-2.5 w-2.5" aria-hidden="true" /> Assembled
                          </span>
                        )
                      )}
                      {s.swapped && (
                        <span className="rounded border border-[#FDE68A] bg-[#FFFBEB] px-1.5 py-0.5 text-[10px] font-semibold uppercase text-[#B45309] whitespace-nowrap">
                          Swap
                        </span>
                      )}
                    </div>

                    {!effectiveReadOnly && (
                      <button
                        type="button"
                        aria-label={`Remove scan ${s.scannedSerial}`}
                        onClick={() => void removeScan(s.id)}
                        className="h-7 w-7 rounded inline-flex items-center justify-center text-slate-500 hover:bg-white hover:text-slate-900 shrink-0 cursor-pointer"
                      >
                        <X className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
          );
        })}
      </div>
    </div>
  );
}

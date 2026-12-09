"use client";

import { useState } from "react";
import { ArrowRight, CheckCircle2, MapPin, QrCode } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { apiTry } from "@/lib/api-client";
import { playScanSound } from "@/lib/scan-sound";
import { createLogger } from "@/lib/logger";
import { LiveBarcodeCamera } from "./live-barcode-camera";
import type { MisplacedItemRow } from "./types";

const log = createLogger("stock-audit:post-moves");

interface PostAuditMovesProps {
  auditId: string;
  canAct: boolean;
  misplacedItems: MisplacedItemRow[];
  onBack: () => void;
  onMoved: () => void;
}

/**
 * Step 4 — Post-Audit Move Tasks (plan 0212, R7, Q3):
 * Unlocked immediately once the Whole Audit is submitted (`COMPLETED` or `APPROVED`).
 * Worker picks each wrong-bin item from `foundInBin` and scans its `homeBin` rack barcode to confirm drop.
 */
export function PostAuditMoves({
  auditId,
  canAct,
  misplacedItems,
  onBack,
  onMoved,
}: PostAuditMovesProps) {
  const [activeMoveItem, setActiveMoveItem] = useState<MisplacedItemRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [successBanner, setSuccessBanner] = useState("");

  const queued = misplacedItems.filter((m) => m.status === "QUEUED");
  const moved = misplacedItems.filter((m) => m.status === "MOVED");

  async function confirmDropScan(scannedBinCode: string) {
    if (!activeMoveItem || busy) return;
    setBusy(true);
    setError("");
    const { data, error: err } = await apiTry<{ alreadyMoved: boolean }>(
      `/api/stock-counts/${auditId}/misplaced/${activeMoveItem.id}/move`,
      {
        method: "POST",
        json: { scannedBinCode },
      }
    );
    setBusy(false);

    if (err || !data) {
      log.warn("post-audit move refused", { itemId: activeMoveItem.id, message: err });
      playScanSound("error");
      setError(err || "Could not confirm drop");
      return;
    }

    playScanSound("success");

    const dropCode = activeMoveItem.homeBin?.code ?? scannedBinCode.toUpperCase();
    setSuccessBanner(
      `Moved ${activeMoveItem.scannedCode} (${activeMoveItem.product.name}) → Bin ${dropCode}`
    );
    setActiveMoveItem(null);
    onMoved();
  }

  return (
    <div className="space-y-3.5 pb-16">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h2 className="text-base font-bold text-slate-900">Post-Audit Move Tasks</h2>
          <p className="text-xs text-slate-500">
            Pick misplaced items and scan their Home Bin barcode to confirm physical relocation
          </p>
        </div>
        <button
          type="button"
          onClick={onBack}
          className="min-h-[40px] px-3 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 cursor-pointer"
        >
          ← Audit Summary
        </button>
      </div>

      {successBanner && (
        <div
          role="status"
          aria-live="polite"
          className="rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-xs font-semibold text-emerald-800 flex items-center gap-2"
        >
          <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" aria-hidden="true" />
          <span>{successBanner}</span>
        </div>
      )}

      {activeMoveItem && (
        <div className="rounded-2xl border-2 border-[#185ad8] bg-white p-3.5 space-y-3 shadow-sm">
          <div className="flex items-start justify-between gap-2">
            <div>
              <p className="text-[11px] font-bold uppercase tracking-wider text-[#185ad8]">
                Scan Destination Rack Barcode
              </p>
              <p className="text-sm font-bold text-slate-900 mt-0.5">
                {activeMoveItem.product.name} ·{" "}
                <span className="font-mono">{activeMoveItem.scannedCode}</span>
              </p>
              <p className="text-xs text-slate-600 mt-0.5">
                Pick from <span className="font-mono font-bold">{activeMoveItem.foundInBin.code}</span>{" "}
                → Scan{" "}
                <span className="font-mono font-bold text-[#185ad8]">
                  {activeMoveItem.homeBin ? `BIN:${activeMoveItem.homeBin.code}` : "target Home Bin"}
                </span>
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                setActiveMoveItem(null);
                setError("");
              }}
              className="min-h-[36px] px-2.5 rounded-lg bg-slate-100 text-xs font-semibold text-slate-600 cursor-pointer"
            >
              Cancel
            </button>
          </div>

          {error && (
            <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-2.5 text-xs text-red-700">
              {error}
            </div>
          )}

          <LiveBarcodeCamera
            placeholder={
              activeMoveItem.homeBin
                ? `Scan or type ${activeMoveItem.homeBin.code}…`
                : "Scan or type destination bin code…"
            }
            busy={busy}
            autoStartCamera
            onScan={(code) => void confirmDropScan(code)}
          />
        </div>
      )}

      {queued.length === 0 && moved.length === 0 ? (
        <div className="rounded-xl border border-slate-200 bg-white p-8 text-center">
          <CheckCircle2 className="h-8 w-8 text-emerald-500 mx-auto mb-2" aria-hidden="true" />
          <p className="text-sm font-semibold text-slate-800">No misplaced items in this audit</p>
          <p className="text-xs text-slate-500 mt-0.5">Every scanned item matched its Bin Rule.</p>
        </div>
      ) : (
        <div className="space-y-2.5">
          {queued.map((item) => (
            <div
              key={item.id}
              className="rounded-xl border border-amber-200 border-l-4 border-l-amber-500 bg-white p-3.5 space-y-2.5"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-sm font-bold text-slate-900">{item.product.name}</p>
                  <p className="text-xs text-slate-500 font-mono">
                    Code: {item.scannedCode}
                    {item.quantity > 1 ? ` · Qty ${item.quantity}` : ""}
                  </p>
                </div>
                <Badge variant="warning">Pending Move</Badge>
              </div>

              <div className="rounded-lg bg-amber-50/80 border border-amber-200/80 px-3 py-2 flex flex-wrap items-center gap-2 text-xs">
                <span className="text-slate-600">
                  Pick:{" "}
                  <strong className="font-mono text-slate-900">{item.foundInBin.code}</strong>
                </span>
                <ArrowRight className="h-3.5 w-3.5 text-amber-700" aria-hidden="true" />
                <span className="text-amber-950 font-semibold flex items-center gap-1">
                  <MapPin className="h-3.5 w-3.5 text-amber-700" aria-hidden="true" />
                  Drop:{" "}
                  <strong className="font-mono">
                    {item.homeBin ? item.homeBin.code : "Choose Rule-Valid Bin"}
                  </strong>
                  {item.homeBin?.floor ? ` (${item.homeBin.floor})` : ""}
                  {item.homeBin?.zone ? ` · ${item.homeBin.zone}` : ""}
                </span>
              </div>

              <p className="text-[11px] text-slate-500">{item.mismatchReason}</p>

              {canAct && (
                <button
                  type="button"
                  onClick={() => {
                    setError("");
                    setSuccessBanner("");
                    setActiveMoveItem(item);
                  }}
                  className="w-full min-h-[44px] rounded-xl bg-[#185ad8] hover:bg-[#1047b3] text-white text-xs font-bold flex items-center justify-center gap-2 cursor-pointer"
                >
                  <QrCode className="h-4 w-4" aria-hidden="true" />
                  <span>
                    Scan {item.homeBin ? item.homeBin.code : "Home Bin"} to Confirm Move
                  </span>
                </button>
              )}
            </div>
          ))}

          {moved.map((item) => (
            <div
              key={item.id}
              className="rounded-xl border border-slate-200 border-l-4 border-l-emerald-600 bg-slate-50/60 p-3 flex items-center justify-between gap-2"
            >
              <div className="min-w-0">
                <p className="text-xs font-bold text-slate-800">{item.product.name}</p>
                <p className="text-[11px] text-slate-500 font-mono">
                  {item.scannedCode} · {item.foundInBin.code} → {item.homeBin?.code ?? "Relocated"}
                </p>
              </div>
              <Badge variant="success">Moved ✓</Badge>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

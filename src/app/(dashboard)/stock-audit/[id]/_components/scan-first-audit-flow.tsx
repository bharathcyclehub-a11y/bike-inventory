"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  Box,
  Camera,
  CheckCircle2,
  ClipboardCheck,
  Loader2,
  Lock,
  Minus,
  Plus,
  Printer,
  QrCode,
  RotateCcw,
  Search,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { WorkbenchHeader } from "@/components/ui/workbench";
import { SupervisorHelpButton } from "@/components/ui/supervisor-help-button";
import { BinLabelSheet } from "@/components/bins/bin-label-sheet";
import { apiTry } from "@/lib/api-client";
import { playScanSound, unlockScanAudio } from "@/lib/scan-sound";
import { createLogger } from "@/lib/logger";
import { LiveBarcodeCamera } from "./live-barcode-camera";
import { PostAuditMoves } from "./post-audit-moves";
import { WrongBinDialog } from "./wrong-bin-dialog";
import type {
  ActiveScannedBin,
  AuditDetailSummary,
  AuditLineItem,
  AuditSkuSearchResult,
  MisplacedItemRow,
  ScanBinApiResponse,
  ScanItemApiResponse,
} from "./types";

const log = createLogger("stock-audit:scan-flow");

interface ScanFirstAuditFlowProps {
  summary: AuditDetailSummary;
  currentUserId?: string;
  canApprove: boolean;
  canDeleteAudit: boolean;
  onReload: () => Promise<void>;
}

type StepMode = "hub" | "scan_bin" | "scan_boxes" | "moves";

export function ScanFirstAuditFlow({
  summary,
  currentUserId,
  canApprove,
  canDeleteAudit,
  onReload,
}: ScanFirstAuditFlowProps) {
  const router = useRouter();
  const isAssignee = Boolean(currentUserId && summary.assignedToId === currentUserId);
  const canCount = Boolean(summary.canParticipate) || isAssignee;
  const isEditable =
    canCount &&
    (summary.status === "PENDING" ||
      summary.status === "IN_PROGRESS" ||
      summary.status === "REJECTED");
  const isSubmittedOrApproved =
    summary.status === "COMPLETED" || summary.status === "APPROVED";

  const totalBins = summary.totalBins ?? summary.stockCountBins?.length ?? 0;
  const savedBins = summary.savedBins ?? 0;
  const allBinsSaved = totalBins > 0 && savedBins === totalBins;

  // Start directly on Scan Bin if assignee opens a fresh/incomplete audit with 0 saved bins
  const [step, setStep] = useState<StepMode>(() =>
    isEditable && savedBins === 0 ? "scan_bin" : "hub"
  );

  const [scanBinBusy, setScanBinBusy] = useState(false);
  const [scanBinError, setScanBinError] = useState("");

  // Step 2 — Active Bin Continuous Scan state
  const [activeBin, setActiveBin] = useState<ActiveScannedBin | null>(null);
  const [binItems, setBinItems] = useState<AuditLineItem[]>([]);
  const [binMisplaced, setBinMisplaced] = useState<MisplacedItemRow[]>([]);
  const [binProgress, setBinProgress] = useState({ binIndex: 1, savedBins: 0, totalBins });
  const [itemTab, setItemTab] = useState<"remaining" | "found" | "wrong_bin">("remaining");
  const [scanItemBusy, setScanItemBusy] = useState(false);
  const [scanBanner, setScanBanner] = useState<{
    tone: "green" | "amber" | "red";
    text: string;
  } | null>(null);
  const [bulkMultiplier, setBulkMultiplier] = useState<number>(1);
  const [confirmZeroToggle, setConfirmZeroToggle] = useState(false);
  const [savingBin, setSavingBin] = useState(false);
  const [showItemCamera, setShowItemCamera] = useState(false);

  // Typing-first SKU / Name search + quantity state
  const [skuQuery, setSkuQuery] = useState("");
  const [typedQty, setTypedQty] = useState("1");
  const [skuResults, setSkuResults] = useState<AuditSkuSearchResult[]>([]);
  const [skuSearching, setSkuSearching] = useState(false);
  const [highlightIdx, setHighlightIdx] = useState(0);
  const skuInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const q = skuQuery.trim();
    if (step !== "scan_boxes" || q.length < 2) {
      return;
    }
    let cancelled = false;
    const timer = setTimeout(async () => {
      const { data } = await apiTry<AuditSkuSearchResult[]>(
        `/api/stock-counts/${summary.id}/scan-item?q=${encodeURIComponent(q)}`
      );
      if (!cancelled) {
        setSkuResults(data ?? []);
        setHighlightIdx(0);
        setSkuSearching(false);
      }
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [skuQuery, step, summary.id]);

  // Step 3 — Wrong-Bin Dialog state
  const [wrongBinAlert, setWrongBinAlert] = useState<
    Extract<ScanItemApiResponse, { outcome: "WRONG_BIN" }> | null
  >(null);
  const [undoing, setUndoing] = useState(false);

  // Step 4 — Whole-Audit Submit, Clear Bin & Delete
  const [submittingWhole, setSubmittingWhole] = useState(false);
  const [clearingBin, setClearingBin] = useState(false);
  const [wholeError, setWholeError] = useState("");
  const [showBinStickerSheet, setShowBinStickerSheet] = useState(false);
  const [deleting, setDeleting] = useState(false);

  async function handleScanBinBarcode(rawBarcode: string) {
    if (scanBinBusy) return;
    setScanBinBusy(true);
    setScanBinError("");
    const { data, error } = await apiTry<ScanBinApiResponse>(
      `/api/stock-counts/${summary.id}/scan-bin`,
      {
        method: "POST",
        json: { barcode: rawBarcode },
      }
    );
    setScanBinBusy(false);

    if (error || !data) {
      log.warn("scan-bin rejected", { barcode: rawBarcode, message: error });
      playScanSound("error");
      setScanBinError(error || "Could not scan bin");
      return;
    }

    playScanSound("success");
    // Auto-select scanned bin directly into box/cycle scanning
    enterBinBoxScanning(data);
  }

  function enterBinBoxScanning(data: ScanBinApiResponse) {
    const hasExpected = data.items.some(
      (i) => i.countedQty === null || (i.countedQty ?? 0) < i.systemQty
    );
    setActiveBin(data.bin);
    setBinItems(data.items);
    setBinMisplaced(data.misplacedItems);
    setBinProgress(data.binProgress);
    setItemTab(hasExpected ? "remaining" : "found");
    setScanBanner(null);
    setConfirmZeroToggle(false);
    setBulkMultiplier(1);
    setSkuQuery("");
    setTypedQty("1");
    setSkuResults([]);
    setShowItemCamera(false);
    setStep("scan_boxes");
  }

  async function handleScanProductBarcode(
    rawBarcode: string,
    overrideQty?: number,
    exactSetQty?: number
  ) {
    if (!activeBin || scanItemBusy) return;
    setScanItemBusy(true);
    setScanBanner(null);

    const isExact = typeof exactSetQty === "number";
    const qtyToSend = isExact
      ? undefined
      : overrideQty ?? (bulkMultiplier > 1 ? bulkMultiplier : undefined);
    const { data, error } = await apiTry<ScanItemApiResponse>(
      `/api/stock-counts/${summary.id}/scan-item`,
      {
        method: "POST",
        json: {
          binId: activeBin.id,
          barcode: rawBarcode,
          ...(isExact ? { setQuantity: exactSetQty } : qtyToSend ? { quantity: qtyToSend } : {}),
        },
      }
    );
    setScanItemBusy(false);

    if (error || !data) {
      playScanSound("error");
      setScanBanner({ tone: "red", text: error || "Scan failed" });
      return;
    }

    if (data.outcome === "ALREADY_SCANNED") {
      playScanSound("warning");
      setScanBanner({ tone: "amber", text: data.message });
      return;
    }

    if (data.outcome === "WRONG_BIN") {
      playScanSound("error");
      setBinMisplaced((prev) => {
        const exists = prev.some((m) => m.id === data.misplacedItem.id);
        return exists ? prev : [data.misplacedItem, ...prev];
      });
      setWrongBinAlert(data);
      return;
    }

    // MATCHED
    playScanSound("success");
    setBinItems((prev) => {
      const idx = prev.findIndex((i) => i.id === data.item.id);
      const next = idx === -1 ? [data.item, ...prev] : prev.map((it, k) => (k === idx ? data.item : it));
      const stillRemaining = next.some(
        (i) => i.countedQty === null || (i.countedQty ?? 0) < i.systemQty
      );
      if (!stillRemaining) {
        setItemTab("found");
      }
      return next;
    });
    setBulkMultiplier(1);
    setSkuQuery("");
    setTypedQty("1");
    setSkuResults([]);
    setScanBanner({
      tone: "green",
      text: isExact
        ? `✓ Set ${data.item.product.sku} (${data.item.product.name}) → Qty ${data.item.countedQty ?? 0}`
        : `✓ Counted: ${data.item.product.sku} · ${data.item.product.name}${data.addedQty > 1 ? ` (+${data.addedQty})` : ""} (Total: ${data.item.countedQty ?? 0})`,
    });
  }

  function submitTypedSku(skuOrCode: string) {
    unlockScanAudio();
    const parsedQty = parseInt(typedQty, 10);
    const qty = !isNaN(parsedQty) && parsedQty > 0 ? parsedQty : 1;
    void handleScanProductBarcode(skuOrCode, qty);
    skuInputRef.current?.focus();
  }

  async function handleUndoWrongBin(misplacedItemId: string) {
    setUndoing(true);
    const { error } = await apiTry(`/api/stock-counts/${summary.id}/scan-item`, {
      method: "DELETE",
      json: { misplacedItemId },
    });
    setUndoing(false);
    if (!error) {
      setBinMisplaced((prev) => prev.filter((m) => m.id !== misplacedItemId));
      setWrongBinAlert(null);
      setScanBanner({ tone: "amber", text: "Last wrong-bin scan undone." });
    }
  }

  async function handleUndoMatchedLine(item: AuditLineItem) {
    const lastUnitId =
      item.scannedUnitIds && item.scannedUnitIds.length > 0
        ? item.scannedUnitIds[item.scannedUnitIds.length - 1]
        : undefined;
    const { data, error } = await apiTry<{ item: AuditLineItem | null }>(
      `/api/stock-counts/${summary.id}/scan-item`,
      {
        method: "DELETE",
        json: { itemId: item.id, unitId: lastUnitId, decrementBy: 1 },
      }
    );
    if (!error && data?.item) {
      setBinItems((prev) => prev.map((i) => (i.id === data.item!.id ? data.item! : i)));
      setScanBanner({ tone: "amber", text: `Decremented ${item.product.name} by 1` });
    }
  }

  async function handleSaveBinAndNext(goToHubAfterSave = false) {
    if (!activeBin || savingBin) return;
    const uncountedLines = binItems.filter((i) => i.countedQty === null).length;
    if (uncountedLines > 0 && !confirmZeroToggle) {
      setScanBanner({
        tone: "amber",
        text: `${uncountedLines} expected line${uncountedLines === 1 ? "" : "s"} still unscanned. Turn on "Confirm Zero for Unscanned Items" below before saving this bin.`,
      });
      return;
    }

    setSavingBin(true);
    const { data, error } = await apiTry<{
      savedBins: number;
      totalBins: number;
      allBinsSaved: boolean;
    }>(`/api/stock-counts/${summary.id}/save-bin`, {
      method: "POST",
      json: {
        binId: activeBin.id,
        confirmZeroRemaining: confirmZeroToggle,
      },
    });
    setSavingBin(false);

    if (error || !data) {
      setScanBanner({ tone: "red", text: error || "Could not save bin" });
      return;
    }

    await onReload();
    setActiveBin(null);
    setStep(goToHubAfterSave || data.allBinsSaved ? "hub" : "scan_bin");
  }

  async function handleClearBin(binIdToClear?: string, binCodeLabel?: string, clearAll = false) {
    if (clearingBin) return;
    const msg = clearAll
      ? "Clear all scanned/saved bin counts in this audit and reset every bin back to Pending?"
      : `Clear all scanned counts in Bin ${binCodeLabel ?? ""} and reset it to Pending?`;
    if (!confirm(msg)) return;

    setClearingBin(true);
    setWholeError("");
    const { error } = await apiTry(`/api/stock-counts/${summary.id}/clear-bin`, {
      method: "POST",
      json: clearAll ? { clearAll: true } : { binId: binIdToClear },
    });
    setClearingBin(false);

    if (error) {
      if (step === "scan_boxes") {
        setScanBanner({ tone: "red", text: error });
      } else {
        setWholeError(error);
      }
      return;
    }

    await onReload();
    if (step === "scan_boxes" && (clearAll || activeBin?.id === binIdToClear)) {
      if (!clearAll && binCodeLabel) {
        await handleScanBinBarcode(binCodeLabel);
        setScanBanner({ tone: "green", text: `Cleared Bin ${binCodeLabel} back to 0.` });
      } else {
        setActiveBin(null);
        setStep("hub");
      }
    }
  }

  async function handleSubmitWholeAudit() {
    if (submittingWhole) return;
    if (
      savedBins > 0 &&
      savedBins < totalBins &&
      !confirm(
        `Submit the ${savedBins} saved bin(s) for supervisor approval? The remaining ${totalBins - savedBins} unsaved bin(s) will not be modified.`
      )
    ) {
      return;
    }
    setSubmittingWhole(true);
    setWholeError("");
    const { error } = await apiTry(`/api/stock-counts/${summary.id}`, {
      method: "PUT",
      json: { status: "COMPLETED" },
      timeoutMs: 60_000,
    });
    setSubmittingWhole(false);

    if (error) {
      setWholeError(error);
      return;
    }

    await onReload();
    const hasQueuedMoves = (summary.misplacedItems ?? []).some((m) => m.status === "QUEUED");
    if (hasQueuedMoves) {
      setStep("moves");
    }
  }

  async function handleDeleteAudit() {
    if (!confirm("Delete this unapproved stock audit?")) return;
    setDeleting(true);
    const { error } = await apiTry(`/api/stock-counts/${summary.id}`, {
      method: "DELETE",
    });
    setDeleting(false);
    if (error) {
      setWholeError(error);
      return;
    }
    router.push("/stock-audit");
  }

  // ── Mode D: Post-Audit Move Tasks ──
  if (step === "moves") {
    return (
      <PostAuditMoves
        auditId={summary.id}
        canAct={canCount || canApprove}
        misplacedItems={summary.misplacedItems ?? []}
        onBack={() => setStep("hub")}
        onMoved={() => {
          void onReload();
        }}
      />
    );
  }

  // ── Mode B: Step 1 — Scan Bin (Rule Locked) ──
  if (step === "scan_bin" && isEditable) {
    const binsList = summary.stockCountBins ?? [];
    const pendingBins = binsList.filter((b) => b.status !== "SAVED");

    return (
      <div className="space-y-3.5 pb-16">
        <div className="flex items-center justify-between gap-2">
          <div>
            <p className="text-[11px] font-bold uppercase tracking-wider text-[#185ad8]">
              Step 1 · Scan Bin ({savedBins} / {totalBins} Done)
            </p>
            <h1 className="text-lg font-extrabold text-slate-900">
              Stock Audit · Scan Bin
            </h1>
          </div>
          <button
            type="button"
            onClick={() => {
              setScanBinError("");
              setStep("hub");
            }}
            className="min-h-[40px] px-3 rounded-lg border border-slate-300 bg-white text-xs font-semibold text-slate-700 cursor-pointer"
          >
            All Bins ({savedBins}/{totalBins})
          </button>
        </div>

        <LiveBarcodeCamera
          placeholder="Type or scan rack code (e.g. A_BIN)…"
          busy={scanBinBusy}
          autoStartCamera={false}
          onScan={(code) => void handleScanBinBarcode(code)}
        />

        {scanBinError && (
          <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-3 text-xs font-medium text-red-700">
            {scanBinError}
          </div>
        )}

        {savedBins > 0 && (
          <button
            type="button"
            disabled={submittingWhole}
            onClick={() => void handleSubmitWholeAudit()}
            className="w-full min-h-[46px] rounded-xl bg-[#11633e] hover:bg-[#0d4f31] disabled:opacity-50 text-white text-xs font-extrabold flex items-center justify-center gap-2 shadow-xs cursor-pointer"
          >
            <ClipboardCheck className="h-4 w-4" aria-hidden="true" />
            <span>
              {submittingWhole
                ? "Submitting…"
                : `Done Counting? Submit Audit (${savedBins} Saved Bin${savedBins === 1 ? "" : "s"}) →`}
            </span>
          </button>
        )}

        {pendingBins.length > 0 && (
          <div className="rounded-xl border border-slate-200 bg-white p-3.5 space-y-2">
            <p className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
              Bins Remaining to Scan ({pendingBins.length})
            </p>
            <div className="flex flex-wrap gap-1.5">
              {pendingBins.map((b) => (
                <button
                  key={b.id}
                  type="button"
                  onClick={() => void handleScanBinBarcode(b.bin.code)}
                  className="min-h-[38px] px-2.5 rounded-lg border border-slate-200 bg-slate-50 hover:bg-blue-50 hover:border-blue-300 text-xs font-mono font-bold text-slate-800 cursor-pointer"
                >
                  {b.bin.code}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    );
  }

  // ── Mode C: Step 2 & Step 3 — Continuous Box Scan Inside Active Bin ──
  if (step === "scan_boxes" && activeBin) {
    const expectedTotalUnits = binItems.reduce((s, i) => s + i.systemQty, 0);
    const scannedTotalUnits = binItems.reduce((s, i) => s + (i.countedQty ?? 0), 0);

    const remainingLines = binItems.filter(
      (i) => i.countedQty === null || (i.countedQty ?? 0) < i.systemQty
    );
    const foundLines = binItems.filter((i) => (i.countedQty ?? 0) > 0);
    const uncountedNullLines = binItems.filter((i) => i.countedQty === null);

    const progressMax = Math.max(1, expectedTotalUnits || binItems.length || 1);
    const progressVal = Math.min(
      progressMax,
      expectedTotalUnits > 0 ? scannedTotalUnits : foundLines.length
    );

    return (
      <div className="space-y-3 pb-28">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => {
              setActiveBin(null);
              setStep("hub");
            }}
            className="min-h-[40px] px-3 rounded-lg border border-slate-300 bg-white text-xs font-semibold text-slate-700 cursor-pointer"
          >
            ← All Bins
          </button>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={clearingBin || scanItemBusy}
              onClick={() => void handleClearBin(activeBin.id, activeBin.code, false)}
              className="min-h-[40px] px-2.5 rounded-lg border border-red-200 bg-white hover:bg-red-50 text-xs font-bold text-red-600 inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Clear Bin</span>
            </button>
            <button
              type="button"
              onClick={() => {
                unlockScanAudio();
                setShowItemCamera((v) => !v);
              }}
              className={`min-h-[40px] px-3 rounded-lg border text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer ${
                showItemCamera
                  ? "border-[#185ad8] bg-[#185ad8] text-white"
                  : "border-slate-300 bg-white text-slate-700 hover:bg-slate-50"
              }`}
            >
              <Camera className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{showItemCamera ? "Hide Camera" : "Camera"}</span>
            </button>
          </div>
        </div>

        {/* Typing-First SKU / Number / Name Search + Qty Box */}
        <div className="rounded-2xl border-2 border-[#185ad8]/30 bg-white p-3 space-y-2 shadow-xs">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const q = skuQuery.trim();
              if (!q || scanItemBusy) return;
              if (skuResults.length === 1) {
                submitTypedSku(skuResults[0].sku);
                return;
              }
              if (skuResults.length > 1 && highlightIdx >= 0 && highlightIdx < skuResults.length) {
                const picked = skuResults[highlightIdx];
                if (picked) {
                  submitTypedSku(picked.sku);
                  return;
                }
              }
              submitTypedSku(q);
            }}
            className="flex items-center gap-2"
          >
            <div className="relative flex-1 min-w-0">
              <Search
                className="h-4 w-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                aria-hidden="true"
              />
              <input
                ref={skuInputRef}
                type="text"
                value={skuQuery}
                onChange={(e) => {
                  const val = e.target.value;
                  setSkuQuery(val);
                  if (val.trim().length < 2) {
                    setSkuResults([]);
                    setSkuSearching(false);
                  } else {
                    setSkuSearching(true);
                  }
                }}
                onKeyDown={(e) => {
                  if (skuResults.length === 0) return;
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    setHighlightIdx((i) => (i + 1) % skuResults.length);
                  } else if (e.key === "ArrowUp") {
                    e.preventDefault();
                    setHighlightIdx((i) => (i - 1 + skuResults.length) % skuResults.length);
                  }
                }}
                placeholder={`Type SKU / number (e.g. 4005) or name in ${activeBin.code}…`}
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
                autoFocus
                disabled={scanItemBusy}
                className="w-full min-h-[46px] pl-9 pr-8 rounded-xl border border-slate-300 bg-slate-50 focus:bg-white focus:border-[#185ad8] focus:outline-none text-sm font-medium text-slate-900 placeholder:text-slate-400"
              />
              {skuQuery && (
                <button
                  type="button"
                  onClick={() => {
                    setSkuQuery("");
                    setSkuResults([]);
                    skuInputRef.current?.focus();
                  }}
                  aria-label="Clear search"
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 h-6 w-6 rounded-full hover:bg-slate-200 flex items-center justify-center text-slate-500 cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            <div className="shrink-0 flex items-center gap-1.5">
              <input
                type="number"
                min={1}
                max={5000}
                inputMode="numeric"
                aria-label="Quantity to add"
                value={typedQty}
                onChange={(e) => setTypedQty(e.target.value)}
                disabled={scanItemBusy}
                className="w-16 min-h-[46px] px-2 rounded-xl border border-slate-300 bg-slate-50 focus:bg-white focus:border-[#185ad8] focus:outline-none text-center font-mono text-sm font-extrabold text-slate-900 tabular-nums"
              />
              <button
                type="submit"
                disabled={scanItemBusy || !skuQuery.trim()}
                className="min-h-[46px] px-4 rounded-xl bg-[#185ad8] hover:bg-[#1047b3] disabled:opacity-50 text-xs font-extrabold text-white cursor-pointer"
              >
                {scanItemBusy ? "…" : "Add"}
              </button>
            </div>
          </form>

          {/* Live SKU Autocomplete Dropdown */}
          {skuQuery.trim().length >= 2 && (
            <div className="rounded-xl border border-slate-200 bg-slate-50/70 divide-y divide-slate-200/80 max-h-72 overflow-y-auto">
              {skuSearching && skuResults.length === 0 ? (
                <div className="px-3 py-2.5 text-xs text-slate-500 flex items-center gap-2">
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-[#185ad8]" />
                  <span>Searching SKUs…</span>
                </div>
              ) : skuResults.length === 0 ? (
                <div className="px-3 py-2.5 text-xs text-slate-500">
                  No active SKU or product matched &ldquo;{skuQuery.trim()}&rdquo;
                </div>
              ) : (
                skuResults.map((p, idx) => {
                  const existingInBin = binItems.find(
                    (b) => b.product.sku.toUpperCase() === p.sku.toUpperCase()
                  );
                  const addN = Math.max(1, parseInt(typedQty, 10) || 1);
                  return (
                    <button
                      key={p.id}
                      type="button"
                      disabled={scanItemBusy}
                      onClick={() => submitTypedSku(p.sku)}
                      className={`w-full px-3 py-2.5 text-left flex items-center justify-between gap-2 transition-colors cursor-pointer ${
                        idx === highlightIdx ? "bg-blue-50/90" : "bg-white hover:bg-slate-50"
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="rounded bg-[#185ad8]/10 border border-[#185ad8]/25 px-1.5 py-0.5 font-mono text-xs font-extrabold text-[#185ad8]">
                            {p.sku}
                          </span>
                          {p.brandName && (
                            <span className="text-[10px] font-semibold text-slate-500">
                              {p.brandName}
                            </span>
                          )}
                          {existingInBin && (existingInBin.countedQty ?? 0) > 0 && (
                            <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-bold text-emerald-800 tabular-nums">
                              Counted: {existingInBin.countedQty}
                            </span>
                          )}
                        </div>
                        <p className="text-xs font-semibold text-slate-900 truncate mt-0.5">
                          {p.name}
                        </p>
                      </div>
                      <span className="shrink-0 rounded-lg bg-[#185ad8] px-2.5 py-1.5 text-xs font-extrabold text-white tabular-nums">
                        +{addN}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          )}
        </div>

        {showItemCamera && (
          <LiveBarcodeCamera
            placeholder={`Scan U-* box or SKU in ${activeBin.code}…`}
            busy={scanItemBusy}
            paused={Boolean(wrongBinAlert)}
            autoStartCamera
            onScan={(code) => void handleScanProductBarcode(code)}
          />
        )}

        {scanBanner && (
          <div
            role="status"
            aria-live="polite"
            className={`rounded-xl px-3.5 py-2.5 text-xs font-bold flex items-center gap-2 ${
              scanBanner.tone === "green"
                ? "bg-emerald-600 text-white"
                : scanBanner.tone === "amber"
                  ? "bg-amber-100 border border-amber-300 text-amber-950"
                  : "bg-red-100 border border-red-300 text-red-900"
            }`}
          >
            <span>{scanBanner.text}</span>
          </div>
        )}

        {/* Active Bin Progress & Rule Card matching V3 Screen 2 */}
        <div className="rounded-2xl border border-slate-200 bg-white p-3.5 space-y-2.5 shadow-2xs">
          <div className="flex items-start justify-between gap-2">
            <div>
              <h2 className="text-base font-extrabold text-slate-900">
                BIN {activeBin.code}
                {activeBin.floor ? ` · ${activeBin.floor}` : ""}
              </h2>
              <span className="mt-1 inline-flex items-center gap-1 rounded-full bg-blue-50 border border-blue-200 px-2.5 py-0.5 text-[11px] font-semibold text-blue-800">
                <Lock className="h-3 w-3" aria-hidden="true" />
                <span>Rule: {activeBin.ruleSummary}</span>
              </span>
            </div>
            <span className="text-xs font-bold text-slate-500 tabular-nums shrink-0">
              Bin {binProgress.binIndex}/{binProgress.totalBins}
            </span>
          </div>

          <div className="space-y-1">
            <div className="flex items-center justify-between text-xs font-bold tabular-nums">
              <span className="text-[#185ad8]">
                {scannedTotalUnits} / {expectedTotalUnits} Scanned
              </span>
              <span className="text-slate-500">
                {binItems.length - uncountedNullLines.length}/{binItems.length} SKUs checked
              </span>
            </div>
            <progress
              value={progressVal}
              max={progressMax}
              aria-label={`Bin ${activeBin.code} scan progress`}
              className="w-full h-2.5 rounded-full overflow-hidden accent-[#185ad8]"
            />
          </div>

          {/* 3-Tab Filter Strip */}
          <div
            role="tablist"
            aria-label="Bin item status filter"
            className="grid grid-cols-3 gap-1 rounded-xl bg-slate-100 p-1"
          >
            <button
              type="button"
              role="tab"
              aria-selected={itemTab === "remaining"}
              onClick={() => setItemTab("remaining")}
              className={`min-h-[38px] rounded-lg text-xs font-bold tabular-nums cursor-pointer ${
                itemTab === "remaining" ? "bg-white text-slate-900 shadow-2xs" : "text-slate-600"
              }`}
            >
              Remaining ({remainingLines.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={itemTab === "found"}
              onClick={() => setItemTab("found")}
              className={`min-h-[38px] rounded-lg text-xs font-bold tabular-nums cursor-pointer ${
                itemTab === "found" ? "bg-white text-emerald-700 shadow-2xs" : "text-slate-600"
              }`}
            >
              Found ({foundLines.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={itemTab === "wrong_bin"}
              onClick={() => setItemTab("wrong_bin")}
              className={`min-h-[38px] rounded-lg text-xs font-bold tabular-nums cursor-pointer ${
                itemTab === "wrong_bin" ? "bg-white text-amber-800 shadow-2xs" : "text-slate-600"
              }`}
            >
              Wrong Bin ({binMisplaced.length})
            </button>
          </div>
        </div>

        {/* Clean Vertical Item List */}
        {itemTab === "wrong_bin" ? (
          binMisplaced.length === 0 ? (
            <div className="rounded-xl border border-slate-200 bg-white p-6 text-center text-xs text-slate-500">
              No wrong-bin items scanned in {activeBin.code}.
            </div>
          ) : (
            <div className="space-y-2">
              {binMisplaced.map((m) => (
                <div
                  key={m.id}
                  className="rounded-xl border border-amber-200 bg-amber-50/60 p-3 flex items-center justify-between gap-2"
                >
                  <div className="min-w-0">
                    <p className="text-sm font-bold text-slate-900 truncate">{m.product.name}</p>
                    <p className="text-xs font-mono text-slate-600">
                      {m.scannedCode} → Home:{" "}
                      <strong>{m.homeBin ? m.homeBin.code : "Unassigned"}</strong>
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleUndoWrongBin(m.id)}
                    className="shrink-0 min-h-[38px] px-2.5 rounded-lg border border-amber-300 bg-white text-xs font-semibold text-amber-900 cursor-pointer"
                  >
                    Undo
                  </button>
                </div>
              ))}
            </div>
          )
        ) : (
          <div className="space-y-2">
            {(itemTab === "remaining" ? remainingLines : foundLines).length === 0 ? (
              <div className="rounded-xl border border-slate-200 bg-white p-6 text-center text-xs text-slate-500">
                {itemTab === "remaining"
                  ? "No remaining expected items — type a SKU above or check Found."
                  : "Type a SKU or product name above to add items to this bin."}
              </div>
            ) : (
              (itemTab === "remaining" ? remainingLines : foundLines).map((line) => {
                const counted = line.countedQty ?? 0;
                const matched = line.countedQty !== null && counted >= line.systemQty;
                return (
                  <div
                    key={line.id}
                    className="rounded-xl border border-slate-200 bg-white p-3 flex items-center gap-3"
                  >
                    <div className="h-10 w-10 rounded-lg bg-slate-100 flex items-center justify-center shrink-0">
                      <Box className="h-5 w-5 text-slate-600" aria-hidden="true" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-bold text-slate-900 leading-snug">
                        {line.product.name}
                      </p>
                      <div className="flex flex-wrap items-center gap-1.5 mt-0.5">
                        <span className="font-mono text-xs text-slate-500">
                          {line.product.sku}
                        </span>
                        <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold text-slate-700">
                          {activeBin.nonAssemblable
                            ? "No-Assembly"
                            : (line.assembledQty ?? 0) > 0
                              ? `${line.assembledQty} Built · ${line.unassembledQty ?? 0} Boxed`
                              : "Boxed"}
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      {counted > 0 && (
                        <button
                          type="button"
                          disabled={scanItemBusy}
                          onClick={() => void handleUndoMatchedLine(line)}
                          aria-label={`Subtract 1 from ${line.product.name}`}
                          className="min-h-[36px] min-w-[36px] rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 flex items-center justify-center text-slate-700 cursor-pointer"
                        >
                          <Minus className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={scanItemBusy}
                        onClick={() => {
                          const typed = prompt(
                            `Set exact total quantity in ${activeBin.code} for ${line.product.sku} (${line.product.name}):`,
                            String(counted)
                          );
                          if (typed === null) return;
                          const n = parseInt(typed.trim(), 10);
                          if (!isNaN(n) && n >= 0) {
                            void handleScanProductBarcode(line.product.sku, undefined, n);
                          }
                        }}
                        aria-label={`Edit exact quantity for ${line.product.name}`}
                        title="Tap to type exact total quantity"
                        className="min-h-[36px] px-2.5 rounded-lg border border-slate-300 bg-white hover:bg-blue-50 text-xs font-extrabold tabular-nums text-slate-900 cursor-pointer"
                      >
                        <span className={matched ? "text-emerald-700" : ""}>
                          {line.systemQty > 0 ? `${counted}/${line.systemQty}` : `Qty ${counted}`}
                        </span>
                      </button>
                      <button
                        type="button"
                        disabled={scanItemBusy}
                        onClick={() => void handleScanProductBarcode(line.product.sku, 1)}
                        aria-label={`Add 1 to ${line.product.name}`}
                        className="min-h-[36px] min-w-[36px] rounded-lg border border-blue-200 bg-blue-50 hover:bg-blue-100 flex items-center justify-center text-[#185ad8] cursor-pointer"
                      >
                        <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        )}

        {/* Confirm Zero card when unscanned expected lines remain */}
        {uncountedNullLines.length > 0 && (
          <label className="flex items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50/70 p-3.5 cursor-pointer min-h-[52px]">
            <div className="min-w-0">
              <p className="text-xs font-bold text-slate-900">
                Confirm Zero for {uncountedNullLines.length} Unscanned SKU
                {uncountedNullLines.length === 1 ? "" : "s"}
              </p>
              <p className="text-[11px] text-slate-600">
                Required before saving {activeBin.code} if those items are not physically in this bin
              </p>
            </div>
            <input
              type="checkbox"
              checked={confirmZeroToggle}
              onChange={(e) => setConfirmZeroToggle(e.target.checked)}
              className="h-5 w-5 accent-[#185ad8] shrink-0"
            />
          </label>
        )}

        {/* Sticky Save Bin Bar */}
        <div className="fixed inset-x-0 bottom-14 md:bottom-0 md:left-64 z-30 bg-white/95 backdrop-blur border-t border-slate-200 px-4 py-2.5 pb-[max(0.65rem,env(safe-area-inset-bottom,0px))]">
          <div className="max-w-2xl mx-auto flex items-center gap-2">
            <button
              type="button"
              disabled={savingBin}
              onClick={() => void handleSaveBinAndNext(false)}
              className="flex-1 min-h-[48px] rounded-xl bg-[#185ad8] hover:bg-[#1047b3] disabled:opacity-50 text-white text-xs sm:text-sm font-extrabold flex items-center justify-center gap-1.5 shadow-sm cursor-pointer px-3"
            >
              {savingBin ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  <span>Saving…</span>
                </>
              ) : (
                <span>Save &amp; Next Bin →</span>
              )}
            </button>
            <button
              type="button"
              disabled={savingBin}
              onClick={() => void handleSaveBinAndNext(true)}
              className="min-h-[48px] rounded-xl bg-[#11633e] hover:bg-[#0d4f31] disabled:opacity-50 text-white text-xs sm:text-sm font-extrabold flex items-center justify-center gap-1.5 shadow-sm cursor-pointer px-3.5 shrink-0"
            >
              <ClipboardCheck className="h-4 w-4" aria-hidden="true" />
              <span>Save &amp; Submit</span>
            </button>
          </div>
        </div>

        <WrongBinDialog
          alert={wrongBinAlert}
          undoing={undoing}
          onContinue={() => setWrongBinAlert(null)}
          onUndo={(mId) => void handleUndoWrongBin(mId)}
        />
      </div>
    );
  }

  // ── Mode A: Step 4 — Whole-Audit Summary & Submit Screen (matching V3 Screen 4) ──
  const binsList = summary.stockCountBins ?? [];
  const misplacedAll = summary.misplacedItems ?? [];
  const queuedMovesCount = misplacedAll.filter((m) => m.status === "QUEUED").length;
  const missingUnits = (summary.items ?? []).reduce((sum, i) => {
    if (i.variance !== null && i.variance < 0) return sum + Math.abs(i.variance);
    return sum;
  }, 0);

  return (
    <div className="space-y-4 pb-16">
      <WorkbenchHeader
        eyebrow={`Whole-Warehouse Audit${summary.countNo ? ` · ${summary.countNo}` : ""}`}
        title={summary.title}
        subtitle={`${summary.warehouse?.name ?? summary.scopeLabel} · Assigned to ${summary.assignedTo.name}`}
        backHref="/stock-audit"
        backLabel="All audits"
        badge={
          <span className="inline-flex items-center rounded-full bg-[#185ad8] px-3 py-1 text-xs font-extrabold text-white tabular-nums">
            {savedBins} / {totalBins} Bins Scanned
          </span>
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <SupervisorHelpButton
              moduleKey="stock_audit"
              recordId={summary.id}
              recordRef={summary.countNo || summary.title}
              storeId={summary.storeId ?? null}
              warehouseId={summary.warehouseId ?? null}
              onResolved={() => {
                void onReload();
              }}
            />
            {summary.warehouseId && (
              <button
                type="button"
                onClick={() => setShowBinStickerSheet(true)}
                className="min-h-[40px] px-3 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Printer className="h-3.5 w-3.5 text-[#185ad8]" aria-hidden="true" />
                <span>Bin Stickers</span>
              </button>
            )}
            {canDeleteAudit && summary.status !== "APPROVED" && (
              <button
                type="button"
                disabled={deleting}
                onClick={() => void handleDeleteAudit()}
                aria-label="Delete stock audit"
                className="min-h-[40px] px-2.5 rounded-lg border border-red-200 bg-white hover:bg-red-50 text-xs font-semibold text-red-600 inline-flex items-center gap-1 cursor-pointer"
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            )}
          </div>
        }
      />

      {summary.rejectionReason && summary.status === "REJECTED" && (
        <div className="rounded-xl border border-red-200 bg-red-50 p-3.5 text-xs text-red-800">
          <strong>Returned by Supervisor:</strong> {summary.rejectionReason}
        </div>
      )}

      {wholeError && (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-3 text-xs font-medium text-red-700">
          {wholeError}
        </div>
      )}

      {/* 3 Semantic KPI Pills matching V3 Screen 4 */}
      <div className="grid grid-cols-3 gap-2.5">
        <div className="rounded-2xl border border-emerald-200 bg-emerald-50/80 p-3 text-center">
          <p className="text-xl font-extrabold text-emerald-800 tabular-nums">
            {summary.totalCountedUnits ?? 0}
          </p>
          <p className="text-[11px] font-bold text-emerald-700">Found</p>
        </div>
        <div className="rounded-2xl border border-red-200 bg-red-50/80 p-3 text-center">
          <p className="text-xl font-extrabold text-red-700 tabular-nums">{missingUnits}</p>
          <p className="text-[11px] font-bold text-red-700">Missing</p>
        </div>
        <div className="rounded-2xl border border-amber-200 bg-amber-50/80 p-3 text-center">
          <p className="text-xl font-extrabold text-amber-800 tabular-nums">
            {misplacedAll.length}
          </p>
          <p className="text-[11px] font-bold text-amber-800">Wrong-Bin Queued</p>
        </div>
      </div>

      {/* Primary Action Card */}
      <div className="rounded-2xl border border-slate-200 bg-white p-4 space-y-2.5">
        {isEditable && savedBins > 0 && (
          <button
            type="button"
            disabled={submittingWhole}
            onClick={() => void handleSubmitWholeAudit()}
            className="w-full min-h-[50px] rounded-xl bg-[#11633e] hover:bg-[#0d4f31] disabled:opacity-50 text-white text-sm font-extrabold flex items-center justify-center gap-2 shadow-sm cursor-pointer"
          >
            {submittingWhole ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                <span>Submitting Audit…</span>
              </>
            ) : (
              <>
                <ClipboardCheck className="h-4 w-4" aria-hidden="true" />
                <span>
                  {allBinsSaved
                    ? "Submit Whole Audit for Supervisor Review →"
                    : `Submit Audit (${savedBins} of ${totalBins} Bins Saved) →`}
                </span>
              </>
            )}
          </button>
        )}

        {isEditable && !allBinsSaved && (
          <button
            type="button"
            onClick={() => setStep("scan_bin")}
            className={`w-full min-h-[48px] rounded-xl text-sm font-extrabold flex items-center justify-center gap-2 cursor-pointer ${
              savedBins > 0
                ? "border border-[#185ad8] bg-blue-50/70 hover:bg-blue-100/70 text-[#185ad8]"
                : "bg-[#185ad8] hover:bg-[#1047b3] text-white shadow-sm"
            }`}
          >
            <QrCode className="h-4 w-4" aria-hidden="true" />
            <span>
              Scan Next Bin ({totalBins - savedBins} Remaining) →
            </span>
          </button>
        )}

        {isEditable && allBinsSaved && (
          <button
            type="button"
            onClick={() => setStep("scan_bin")}
            className="w-full min-h-[44px] rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-xs font-bold text-slate-800 flex items-center justify-center gap-1.5 cursor-pointer"
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Re-Scan a Bin Before Submitting</span>
          </button>
        )}

        {isEditable && binsList.some((b) => b.status !== "PENDING" || b.foundUnits > 0) && (
          <button
            type="button"
            disabled={clearingBin}
            onClick={() => void handleClearBin(undefined, undefined, true)}
            className="w-full min-h-[42px] rounded-xl border border-red-200 bg-white hover:bg-red-50 text-xs font-bold text-red-600 flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{clearingBin ? "Clearing…" : "Clear All Bin Data in This Audit"}</span>
          </button>
        )}

        {isSubmittedOrApproved && misplacedAll.length > 0 && (
          <button
            type="button"
            onClick={() => setStep("moves")}
            className={`w-full min-h-[48px] rounded-xl text-sm font-extrabold flex items-center justify-center gap-2 cursor-pointer ${
              queuedMovesCount > 0
                ? "bg-amber-500 hover:bg-amber-600 text-slate-950"
                : "border border-slate-300 bg-white text-slate-800 hover:bg-slate-50"
            }`}
          >
            <AlertTriangle className="h-4 w-4" aria-hidden="true" />
            <span>
              {queuedMovesCount > 0
                ? `Open ${queuedMovesCount} Post-Audit Move Task${queuedMovesCount === 1 ? "" : "s"} →`
                : `View Completed Post-Audit Moves (${misplacedAll.length})`}
            </span>
          </button>
        )}

        {!isSubmittedOrApproved && misplacedAll.length > 0 && (
          <p className="text-center text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-lg py-2 px-3">
            <strong>{queuedMovesCount} misplaced item{queuedMovesCount === 1 ? "" : "s"}</strong>{" "}
            queued — Post-Audit Move Tasks unlock right after submitting the Whole Audit.
          </p>
        )}

        {(summary.status === "COMPLETED" || summary.status === "APPROVED") && canApprove && (
          <Link
            href={`/stock-audit/${summary.id}/review`}
            className="w-full min-h-[48px] rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-sm font-bold flex items-center justify-center gap-2"
          >
            <ShieldCheck className="h-4 w-4" aria-hidden="true" />
            <span>
              {summary.status === "COMPLETED"
                ? "Open Supervisor Review & Approve →"
                : "View Audit Review Sheet"}
            </span>
          </Link>
        )}
      </div>

      {/* All Warehouse Bins Checklist */}
      <div className="rounded-2xl border border-slate-200 bg-white p-4 space-y-2.5">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-extrabold text-slate-900">Warehouse Bins</h2>
          <span className="text-xs font-semibold text-slate-500 tabular-nums">
            {savedBins} of {totalBins} completed
          </span>
        </div>

        <div className="divide-y divide-slate-100">
          {binsList.map((row) => {
            const done = row.status === "SAVED";
            return (
              <div
                key={row.id}
                className="py-2.5 flex items-center justify-between gap-3"
              >
                <div className="min-w-0 flex items-start gap-2.5">
                  <CheckCircle2
                    className={`h-4 w-4 mt-0.5 shrink-0 ${
                      done ? "text-emerald-600" : "text-slate-300"
                    }`}
                    aria-hidden="true"
                  />
                  <div className="min-w-0">
                    <p className="text-xs font-bold text-slate-900">
                      Bin <span className="font-mono">{row.bin.code}</span>
                      {row.bin.name && row.bin.name !== row.bin.code ? ` · ${row.bin.name}` : ""}
                    </p>
                    <p className="text-[11px] text-slate-500 truncate">
                      {row.ruleSummary || "General Bin"}
                    </p>
                  </div>
                </div>

                <div className="shrink-0 flex items-center gap-1.5">
                  <span className="text-xs font-bold text-slate-700 tabular-nums">
                    {row.foundUnits} found · {row.countedLines}/{row.totalLines} SKUs
                  </span>
                  {isEditable && (row.status !== "PENDING" || row.foundUnits > 0) && (
                    <button
                      type="button"
                      disabled={clearingBin}
                      onClick={() => void handleClearBin(row.binId, row.bin.code, false)}
                      title={`Clear Bin ${row.bin.code}`}
                      className="min-h-[34px] px-2 rounded-lg border border-red-200 bg-white hover:bg-red-50 text-[11px] font-bold text-red-600 cursor-pointer disabled:opacity-50"
                    >
                      Clear
                    </button>
                  )}
                  {isEditable ? (
                    <button
                      type="button"
                      onClick={() => void handleScanBinBarcode(row.bin.code)}
                      className={`min-h-[34px] px-2.5 rounded-lg text-[11px] font-bold cursor-pointer ${
                        done
                          ? "bg-emerald-50 text-emerald-800 border border-emerald-200"
                          : "bg-blue-50 text-[#185ad8] border border-blue-200"
                      }`}
                    >
                      {done ? "Saved ✓" : "Scan"}
                    </button>
                  ) : (
                    <Badge variant={done ? "success" : "warning"}>
                      {done ? "Saved" : row.status}
                    </Badge>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {showBinStickerSheet && summary.warehouseId && (
        <BinLabelSheet
          warehouseId={summary.warehouseId}
          heading={`Bin stickers for ${summary.warehouse?.name ?? "Warehouse"}`}
          onClose={() => setShowBinStickerSheet(false)}
        />
      )}
    </div>
  );
}

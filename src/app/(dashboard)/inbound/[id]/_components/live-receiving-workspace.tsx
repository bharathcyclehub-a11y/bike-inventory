"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import {
  CheckCircle2,
  AlertTriangle,
  MapPin,
  Package,
  Printer,
  Users,
  WifiOff,
  RefreshCw,
  ChevronDown,
  ChevronUp,
  Camera,
  X,
  Lock,
  Loader2,
  QrCode,
} from "lucide-react";
import { InlineBarcodeInput } from "@/components/scanner/inline-barcode-input";
import { playScanSound } from "@/lib/scan-sound";
import type { ResolvedCartonGroup } from "@/lib/inbound/carton-pairs";

export interface ReceivingBinOption {
  id: string;
  code: string;
  name: string;
  location?: string | null;
  warehouseId?: string;
}

export interface ReceivingLineSummary {
  id: string;
  productId?: string | null;
  productName: string;
  sku: string | null;
  quantity: number;
  isSerialized: boolean;
  isDelivered: boolean;
  deliveredQty: number | null;
  product?: {
    id: string;
    name: string;
    sku: string;
    imageUrls?: string[];
  } | null;
}

export interface ReceivingUnitSummary {
  id: string;
  unitCode: string;
  status: string;
  unitCondition?: string;
  inboundLineItemId: string | null;
  productId: string;
  binId: string | null;
  bin: { id: string; code: string; name: string } | null;
  receivedAt?: string | null;
  receivedBy?: { id: string; name: string } | null;
}

export interface ReceivingTelemetry {
  expectedBicycles: number;
  receivedBicycles: number;
  damagedBicycles: number;
  pendingBicycles: number;
  expectedBoxes: number;
  receivedBoxes: number;
  pendingBoxes: number;
  progressPct: number;
  packingLabels: string[];
  cartonsByLine: Record<string, ResolvedCartonGroup[]>;
  staffBreakdown: Array<{
    userId: string | null;
    name: string;
    receivedCount: number;
    damagedCount: number;
    lastReceivedAt: string | null;
    isActiveNow: boolean;
  }>;
  binBreakdown: Array<{
    binId: string;
    binCode: string;
    binName: string;
    count: number;
    damagedCount: number;
  }>;
  recentScans: Array<{
    id: string;
    unitCode: string;
    status: string;
    unitCondition?: string;
    productName: string;
    sku: string;
    binCode: string | null;
    binName: string | null;
    receivedByName: string;
    receivedAt: string | null;
  }>;
  discrepancies: Array<{
    id: string;
    issueNo: string;
    issueType: string;
    status: string;
    priority: string;
    description: string;
    discrepancyQty: number | null;
    affectedSerials: string[];
    photoUrls: string[];
    inboundLineItemId: string | null;
    createdByName: string;
    createdAt: string;
    resolvedAt: string | null;
    resolution: string | null;
  }>;
  openDiscrepancyCount: number;
  openShortageCount: number;
  openDamageCount: number;
  firstReceivedAt: string | null;
  lastReceivedAt: string | null;
  completedAt: string | null;
}

interface CartonPromptState {
  cartonNumber: number;
  totalCartonsInLine: number;
  lineItemId: string;
  sku: string;
  productName: string;
  packingLabel: string;
  scannedUnitCode: string;
  units: Array<{
    id: string;
    unitCode: string;
    status: string;
    alreadyReceived: boolean;
    receivedByName: string | null;
    binCode: string | null;
  }>;
}

interface OfflineQueuedScan {
  clientScanId: string;
  rawCode: string;
  binId: string;
  binCode: string;
  queuedAt: string;
}

interface ScanFeedbackCard {
  tone: "success" | "warning" | "error";
  headline: string;
  subline?: string;
  errorCode?: string;
  suggestedCode?: string;
  suggestedLineId?: string;
}

async function compressPhotoToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Could not read image"));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => resolve(String(reader.result || ""));
      img.onload = () => {
        const maxDim = 960;
        let w = img.width;
        let h = img.height;
        if (w > maxDim || h > maxDim) {
          const scale = maxDim / Math.max(w, h);
          w = Math.round(w * scale);
          h = Math.round(h * scale);
        }
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          resolve(String(reader.result || ""));
          return;
        }
        ctx.drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL("image/jpeg", 0.72));
      };
      img.src = String(reader.result || "");
    };
    reader.readAsDataURL(file);
  });
}

function formatScanTime(iso: string | null | undefined): string {
  if (!iso) return "Just now";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "Just now";
  return d.toLocaleTimeString("en-IN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });
}

export function LiveReceivingWorkspace({
  shipmentId,
  shipmentNo,
  shipmentStatus,
  warehouseName,
  vendorDisplay,
  lines,
  units,
  bins,
  telemetry,
  lockedBin,
  canPrintLabels,
  focusTrigger,
  onPrintAll,
  onPrintSingleUnit,
  onRefresh,
}: {
  shipmentId: string;
  shipmentNo: string;
  shipmentStatus: string;
  warehouseName: string | null;
  vendorDisplay: string;
  lines: ReceivingLineSummary[];
  units: ReceivingUnitSummary[];
  bins: ReceivingBinOption[];
  telemetry: ReceivingTelemetry;
  lockedBin?: { id: string; code: string; name: string; label?: string } | null;
  canPrintLabels: boolean;
  focusTrigger?: number;
  onPrintAll: () => void;
  onPrintSingleUnit: (unitId: string, unitCode: string) => void;
  onRefresh: () => Promise<void>;
}) {
  const storageBinKey = `bch_inbound_bin_${shipmentId}`;
  const offlineQueueKey = `bch_inbound_offline_${shipmentId}`;

  const [selectedBinId, setSelectedBinId] = useState<string>(() => {
    if (lockedBin?.id) return lockedBin.id;
    if (typeof window !== "undefined") {
      const saved = window.sessionStorage.getItem(storageBinKey);
      if (saved) return saved;
    }
    return bins[0]?.id ?? "";
  });
  const [showBinPicker, setShowBinPicker] = useState(false);
  const [scanBusy, setScanBusy] = useState(false);
  const [feedback, setFeedback] = useState<ScanFeedbackCard | null>(null);
  const [cartonPrompt, setCartonPrompt] = useState<CartonPromptState | null>(null);
  const [showPendingSerials, setShowPendingSerials] = useState(false);
  const [isOnline, setIsOnline] = useState<boolean>(
    typeof navigator !== "undefined" ? navigator.onLine : true
  );
  const [offlineQueue, setOfflineQueue] = useState<OfflineQueuedScan[]>([]);
  const [syncingOffline, setSyncingOffline] = useState(false);

  // Discrepancy / Exception modal (`<dialog>` per Modern Web Guidance)
  const discrepancyDialogRef = useRef<HTMLDialogElement>(null);
  const [showDiscrepancyModal, setShowDiscrepancyModal] = useState(false);
  const [discLineId, setDiscLineId] = useState<string>(lines[0]?.id ?? "");
  const [discCategory, setDiscCategory] = useState<
    "SHORTAGE" | "PARTIAL_DELIVERY" | "DAMAGE" | "EXTRA_BICYCLE" | "WRONG_ITEM" | "UNREADABLE_STICKER"
  >("SHORTAGE");
  const [discQty, setDiscQty] = useState<number>(1);
  const [discSerials, setDiscSerials] = useState<string[]>([]);
  const [discDamagedHandling, setDiscDamagedHandling] = useState<"HOLD_EXPECTED" | "RECEIVE_DAMAGED">(
    "HOLD_EXPECTED"
  );
  const [discNotes, setDiscNotes] = useState("");
  const [discPhotos, setDiscPhotos] = useState<string[]>([]);
  const [discSaving, setDiscSaving] = useState(false);
  const [discError, setDiscError] = useState("");

  useEffect(() => {
    if (lockedBin?.id) {
      setSelectedBinId(lockedBin.id);
      return;
    }
    if (!selectedBinId && bins.length > 0) {
      const saved =
        typeof window !== "undefined" ? window.sessionStorage.getItem(storageBinKey) : null;
      const validSaved = saved && bins.some((b) => b.id === saved) ? saved : null;
      setSelectedBinId(validSaved || bins[0].id);
    } else if (selectedBinId && bins.length > 0 && !bins.some((b) => b.id === selectedBinId)) {
      setSelectedBinId(bins[0].id);
    }
  }, [bins, lockedBin?.id, selectedBinId, storageBinKey]);

  useEffect(() => {
    if (typeof window !== "undefined" && selectedBinId) {
      window.sessionStorage.setItem(storageBinKey, selectedBinId);
    }
  }, [selectedBinId, storageBinKey]);

  // Load persisted offline queue on mount
  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      const raw = window.localStorage.getItem(offlineQueueKey);
      if (raw) {
        const parsed = JSON.parse(raw) as OfflineQueuedScan[];
        if (Array.isArray(parsed)) setOfflineQueue(parsed);
      }
    } catch {
      // ignore corrupted storage
    }
  }, [offlineQueueKey]);

  const persistOfflineQueue = useCallback(
    (next: OfflineQueuedScan[]) => {
      setOfflineQueue(next);
      if (typeof window !== "undefined") {
        try {
          if (next.length === 0) window.localStorage.removeItem(offlineQueueKey);
          else window.localStorage.setItem(offlineQueueKey, JSON.stringify(next));
        } catch {
          // ignore quota errors
        }
      }
    },
    [offlineQueueKey]
  );

  const flushOfflineQueue = useCallback(async () => {
    if (syncingOffline || offlineQueue.length === 0) return;
    setSyncingOffline(true);
    const remaining: OfflineQueuedScan[] = [];
    let syncedCount = 0;

    for (const item of offlineQueue) {
      try {
        const res = await fetch(`/api/inbound/${shipmentId}/receive`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            rawCode: item.rawCode,
            binId: item.binId,
            clientScanId: item.clientScanId,
          }),
        });
        if (res.ok || (res.status >= 400 && res.status < 500)) {
          syncedCount += 1;
        } else {
          remaining.push(item);
        }
      } catch {
        remaining.push(item);
      }
    }

    persistOfflineQueue(remaining);
    setSyncingOffline(false);
    if (syncedCount > 0) {
      await onRefresh();
      setFeedback({
        tone: "success",
        headline: `Synced ${syncedCount} offline scan${syncedCount === 1 ? "" : "s"} ✓`,
      });
    }
  }, [offlineQueue, onRefresh, persistOfflineQueue, shipmentId, syncingOffline]);

  useEffect(() => {
    const onOnline = () => {
      setIsOnline(true);
      void flushOfflineQueue();
    };
    const onOffline = () => setIsOnline(false);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, [flushOfflineQueue]);

  useEffect(() => {
    const dlg = discrepancyDialogRef.current;
    if (showDiscrepancyModal && dlg && !dlg.open) dlg.showModal();
    else if (!showDiscrepancyModal && dlg?.open) dlg.close();
  }, [showDiscrepancyModal]);

  const activeBin =
    (lockedBin
      ? bins.find((b) => b.id === lockedBin.id) ?? lockedBin
      : bins.find((b) => b.id === selectedBinId)) ?? null;

  const primaryLine = lines[0] ?? null;
  const primaryImageUrl =
    lines.map((l) => l.product?.imageUrls?.[0]).find(Boolean) ?? null;
  const primaryTitle =
    lines.length === 1
      ? primaryLine?.product?.name || primaryLine?.productName || shipmentNo
      : `${primaryLine?.product?.name || primaryLine?.productName || "Multiple Models"} +${
          lines.length - 1
        } more`;
  const primarySku =
    lines.length === 1 ? primaryLine?.product?.sku || primaryLine?.sku || null : `${lines.length} SKUs`;

  const pendingUnits = units.filter((u) => u.status === "EXPECTED");
  const isCompleted = shipmentStatus === "DELIVERED";

  const openDiscrepancyWithDefaults = (opts?: {
    category?: typeof discCategory;
    serials?: string[];
    lineId?: string;
    notes?: string;
  }) => {
    setDiscLineId(opts?.lineId || lines[0]?.id || "");
    setDiscCategory(opts?.category || "SHORTAGE");
    setDiscSerials(opts?.serials || []);
    setDiscQty(opts?.serials && opts.serials.length > 0 ? opts.serials.length : 1);
    setDiscDamagedHandling("HOLD_EXPECTED");
    setDiscNotes(opts?.notes || "");
    setDiscPhotos([]);
    setDiscError("");
    setShowDiscrepancyModal(true);
  };

  const executeScanRequest = async (params: {
    rawCode: string;
    confirmCartonSerials?: string[];
    allowSingleFromCarton?: boolean;
  }): Promise<boolean | "warning"> => {
    const cleaned = params.rawCode.trim();
    if (!cleaned) return false;

    const clientScanId = `${shipmentId}:${cleaned.toUpperCase()}:${Date.now()}`;

    if (!navigator.onLine) {
      if (!activeBin?.id) {
        setFeedback({
          tone: "error",
          headline: "Select a storage bin before scanning offline.",
        });
        return false;
      }
      const nextQueue: OfflineQueuedScan[] = [
        ...offlineQueue,
        {
          clientScanId,
          rawCode: cleaned,
          binId: activeBin.id,
          binCode: activeBin.code,
          queuedAt: new Date().toISOString(),
        },
      ];
      persistOfflineQueue(nextQueue);
      setFeedback({
        tone: "warning",
        headline: `Offline: ${cleaned} queued for Bin ${activeBin.code}`,
        subline: "Will sync automatically as soon as connection returns.",
      });
      return "warning";
    }

    setScanBusy(true);
    try {
      const res = await fetch(`/api/inbound/${shipmentId}/receive`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          rawCode: cleaned,
          binId: activeBin?.id ?? null,
          confirmCartonSerials: params.confirmCartonSerials ?? null,
          allowSingleFromCarton: params.allowSingleFromCarton === true,
          clientScanId,
        }),
      });

      const json = (await res.json().catch(() => null)) as {
        success?: boolean;
        error?: string;
        errorCode?: string;
        meta?: Record<string, unknown>;
        data?: {
          outcome: "BIN_SELECTED" | "CARTON_CONFIRM_REQUIRED" | "RECEIVED" | "ALREADY_RECEIVED";
          message: string;
          unitCodes: string[];
          bin?: { id: string; code: string; name: string } | null;
          alreadyReceivedBy?: {
            staffName: string;
            timeLabel: string;
            binCode: string;
          } | null;
          cartonPrompt?: CartonPromptState | null;
          shipmentDelivered?: boolean;
          blockedByOpenShortage?: boolean;
        };
      } | null;

      setScanBusy(false);

      if (!res.ok || !json?.success || !json.data) {
        setCartonPrompt(null);
        setFeedback({
          tone: "error",
          headline: json?.error || "Scan rejected",
          errorCode: json?.errorCode,
          suggestedCode: cleaned,
          suggestedLineId:
            typeof json?.meta?.lineItemId === "string" ? json.meta.lineItemId : lines[0]?.id,
        });
        return false;
      }

      const d = json.data;

      if (d.outcome === "BIN_SELECTED" && d.bin) {
        if (!lockedBin) {
          setSelectedBinId(d.bin.id);
          setShowBinPicker(false);
        }
        setFeedback({
          tone: "success",
          headline: `Storage Bin set to ${d.bin.code}`,
          subline: `${d.bin.name} — ready to scan cartons`,
        });
        return true;
      }

      if (d.outcome === "CARTON_CONFIRM_REQUIRED" && d.cartonPrompt) {
        setCartonPrompt(d.cartonPrompt);
        setFeedback({
          tone: "warning",
          headline: `2-Bicycle Carton (${d.cartonPrompt.packingLabel})`,
          subline: `Verify ${d.cartonPrompt.units.map((u) => u.unitCode).join(" & ")} and tap Confirm Both.`,
        });
        return "warning";
      }

      if (d.outcome === "ALREADY_RECEIVED") {
        setCartonPrompt(null);
        setFeedback({
          tone: "warning",
          headline: d.message,
          subline: `Duplicate scan blocked — inventory was not incremented.`,
        });
        await onRefresh();
        return "warning";
      }

      // RECEIVED
      setCartonPrompt(null);
      setFeedback({
        tone: "success",
        headline:
          d.unitCodes.length === 2
            ? `${d.unitCodes[0]} & ${d.unitCodes[1]} ✓`
            : `${d.unitCodes[0] || cleaned} ✓`,
        subline: d.shipmentDelivered
          ? `Placed in Bin ${d.bin?.code || activeBin?.code || ""} · All ${telemetry.expectedBicycles} bicycles received!`
          : d.blockedByOpenShortage
            ? `Placed in Bin ${d.bin?.code || activeBin?.code || ""} · Open shortage prevents auto-completion`
            : `Placed in Bin ${d.bin?.code || activeBin?.code || ""}`,
      });
      await onRefresh();
      return true;
    } catch {
      setScanBusy(false);
      // Network dropped mid-request: queue locally so scan is never lost!
      if (activeBin?.id && !params.confirmCartonSerials) {
        const nextQueue: OfflineQueuedScan[] = [
          ...offlineQueue,
          {
            clientScanId,
            rawCode: cleaned,
            binId: activeBin.id,
            binCode: activeBin.code,
            queuedAt: new Date().toISOString(),
          },
        ];
        persistOfflineQueue(nextQueue);
        setIsOnline(false);
        setFeedback({
          tone: "warning",
          headline: `Connection interrupted — ${cleaned} saved offline`,
          subline: `Queued for Bin ${activeBin.code}. Tap Sync Now or reconnect to upload.`,
        });
        return "warning";
      }
      setFeedback({
        tone: "error",
        headline: "Network error — check Wi-Fi / mobile data and retry.",
      });
      return false;
    }
  };

  const handleConfirmCartonBoth = async () => {
    if (!cartonPrompt) return;
    const serials = cartonPrompt.units.map((u) => u.unitCode);
    const outcome = await executeScanRequest({
      rawCode: cartonPrompt.scannedUnitCode,
      confirmCartonSerials: serials,
    });
    if (outcome === true) playScanSound("success");
    else if (outcome === "warning") playScanSound("warning");
    else playScanSound("error");
  };

  const handleReceiveSingleAndReportPartner = async () => {
    if (!cartonPrompt) return;
    const scannedCode = cartonPrompt.scannedUnitCode;
    const partner = cartonPrompt.units.find(
      (u) => u.unitCode.toUpperCase() !== scannedCode.toUpperCase()
    );
    const lineId = cartonPrompt.lineItemId;
    const outcome = await executeScanRequest({
      rawCode: scannedCode,
      allowSingleFromCarton: true,
    });
    if (outcome === true) {
      playScanSound("success");
      if (partner && !partner.alreadyReceived) {
        openDiscrepancyWithDefaults({
          category: "SHORTAGE",
          serials: [partner.unitCode],
          lineId,
          notes: `2-bike carton arrived with only ${scannedCode}; linked partner ${partner.unitCode} missing/damaged`,
        });
      }
    }
  };

  const handleSubmitDiscrepancy = async () => {
    if (!discLineId) return;
    setDiscSaving(true);
    setDiscError("");

    const issueType =
      discCategory === "SHORTAGE" || discCategory === "PARTIAL_DELIVERY"
        ? "SHORTAGE"
        : discCategory === "DAMAGE"
          ? "DAMAGE"
          : discCategory === "WRONG_ITEM"
            ? "WRONG_ITEM"
            : "OTHER";

    const subCategory =
      discCategory === "PARTIAL_DELIVERY" ||
      discCategory === "EXTRA_BICYCLE" ||
      discCategory === "UNREADABLE_STICKER"
        ? discCategory
        : undefined;

    try {
      const res = await fetch(`/api/inbound/${shipmentId}/issues`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          lineItemId: discLineId,
          issueType,
          subCategory,
          issueQty: Math.max(1, discQty),
          affectedSerials: discSerials.length > 0 ? discSerials : undefined,
          photoUrls: discPhotos.length > 0 ? discPhotos : undefined,
          damagedHandling: issueType === "DAMAGE" ? discDamagedHandling : undefined,
          binId:
            issueType === "DAMAGE" && discDamagedHandling === "RECEIVE_DAMAGED"
              ? activeBin?.id
              : undefined,
          notes: discNotes.trim() || undefined,
        }),
      });
      const json = (await res.json().catch(() => null)) as {
        success?: boolean;
        error?: string;
        data?: { issueNo?: string };
      } | null;

      setDiscSaving(false);
      if (!res.ok || !json?.success) {
        setDiscError(json?.error || "Could not submit discrepancy report");
        return;
      }

      setShowDiscrepancyModal(false);
      setFeedback({
        tone: "warning",
        headline: `Discrepancy logged (${json.data?.issueNo || "Reported"})`,
        subline: "Warehouse Manager has been notified.",
      });
      await onRefresh();
    } catch {
      setDiscSaving(false);
      setDiscError("Network error while reporting discrepancy — please retry.");
    }
  };

  const lastScan = telemetry.recentScans[0] ?? null;

  return (
    <section aria-label="Live physical receiving workspace" className="space-y-3">
      {/* ABOVE-THE-FOLD LIVE RECEIVING CARD (390×844 optimized) */}
      <div className="rounded-2xl border border-slate-200 bg-white shadow-2xs overflow-hidden">
        {/* Compact Product + Live Status Strip */}
        <div className="p-3.5 space-y-2.5 border-b border-slate-100">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 min-w-0">
              {primaryImageUrl ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={primaryImageUrl}
                  alt={primaryTitle}
                  className="h-11 w-11 rounded-xl object-cover border border-slate-200 bg-slate-50 shrink-0"
                />
              ) : (
                <div className="h-11 w-11 rounded-xl bg-blue-50 border border-blue-100 text-[#185ad8] flex items-center justify-center shrink-0">
                  <Package className="h-5 w-5" aria-hidden="true" />
                </div>
              )}
              <div className="min-w-0">
                <p className="text-sm font-bold text-slate-900 truncate leading-tight">
                  {primaryTitle}
                </p>
                <div className="flex flex-wrap items-center gap-1.5 mt-1 text-[11px]">
                  {primarySku && (
                    <span className="font-mono font-semibold text-slate-700 bg-slate-100 px-1.5 py-0.5 rounded">
                      {primarySku}
                    </span>
                  )}
                  {telemetry.packingLabels.map((lbl) => (
                    <span
                      key={lbl}
                      className="font-bold text-[#185ad8] bg-blue-50 border border-blue-200 px-1.5 py-0.5 rounded"
                    >
                      {lbl}
                    </span>
                  ))}
                  <span className="font-semibold text-slate-600 tabular-nums">
                    {telemetry.expectedBoxes} Box{telemetry.expectedBoxes === 1 ? "" : "es"}
                  </span>
                </div>
              </div>
            </div>

            <div className="flex flex-col items-end gap-1 shrink-0">
              {isOnline ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 border border-emerald-200 px-2 py-0.5 text-[10px] font-bold text-emerald-800">
                  <span
                    className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse"
                    aria-hidden="true"
                  />
                  Live
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 border border-amber-300 px-2 py-0.5 text-[10px] font-bold text-amber-900">
                  <WifiOff className="h-3 w-3" aria-hidden="true" />
                  Offline
                </span>
              )}
              {warehouseName && (
                <span className="text-[10px] font-semibold text-slate-500">{warehouseName}</span>
              )}
            </div>
          </div>

          {/* Expected | Received | Pending + Progress Bar */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-1 text-xs font-bold tabular-nums">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-slate-800">{telemetry.expectedBicycles} Expected</span>
                <span className="text-slate-300">|</span>
                <span className="text-emerald-700">{telemetry.receivedBicycles} Received</span>
                <span className="text-slate-300">|</span>
                <span className="text-[#185ad8]">{telemetry.pendingBicycles} Pending</span>
              </div>
              <span className="font-mono text-slate-900">{telemetry.progressPct}%</span>
            </div>
            <div className="h-2.5 w-full rounded-full bg-slate-100 overflow-hidden">
              <div
                className="h-full rounded-full bg-emerald-500 transition-all duration-300"
                style={{ width: `${telemetry.progressPct}%` }}
              />
            </div>
          </div>
        </div>

        {/* Selected Physical Storage Bin + Scanner */}
        <div className="p-3.5 space-y-2.5 bg-slate-50/50">
          {/* Bin Selector Row */}
          <div className="flex items-center justify-between gap-2 rounded-xl border border-slate-200 bg-white px-3 py-2">
            <div className="flex items-center gap-2 min-w-0">
              <MapPin
                className={`h-4 w-4 shrink-0 ${
                  activeBin ? "text-emerald-600" : "text-amber-600"
                }`}
                aria-hidden="true"
              />
              <div className="min-w-0">
                <span className="text-[11px] font-semibold text-slate-500 mr-1.5">Bin:</span>
                {activeBin ? (
                  <strong className="font-mono text-sm font-bold text-slate-900">
                    {activeBin.code}
                  </strong>
                ) : (
                  <span className="text-xs font-bold text-amber-800">
                    Select or scan storage bin *
                  </span>
                )}
              </div>
            </div>

            {lockedBin ? (
              <span className="inline-flex items-center gap-1 rounded-md bg-blue-50 border border-blue-200 px-2 py-0.5 text-[10px] font-bold text-[#185ad8] shrink-0">
                <Lock className="h-3 w-3" aria-hidden="true" />
                Rule Locked
              </span>
            ) : !isCompleted ? (
              <button
                type="button"
                onClick={() => setShowBinPicker((v) => !v)}
                className="min-h-[34px] px-2.5 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 text-xs font-bold text-[#185ad8] shrink-0 cursor-pointer"
              >
                {showBinPicker ? "Done" : "Change"}
              </button>
            ) : null}
          </div>

          {showBinPicker && !lockedBin && !isCompleted && (
            <div className="rounded-xl border border-slate-200 bg-white p-2.5 space-y-2">
              <p className="text-[11px] font-semibold text-slate-600">
                Tap storage bin (or scan the rack&apos;s bin barcode directly below):
              </p>
              <div className="flex flex-wrap gap-1.5 max-h-36 overflow-y-auto">
                {bins.map((b) => {
                  const selected = b.id === activeBin?.id;
                  return (
                    <button
                      key={b.id}
                      type="button"
                      onClick={() => {
                        setSelectedBinId(b.id);
                        setShowBinPicker(false);
                      }}
                      className={`min-h-[38px] px-3 rounded-lg font-mono text-xs font-bold border transition-colors cursor-pointer ${
                        selected
                          ? "bg-slate-900 text-white border-slate-900"
                          : "bg-slate-50 text-slate-800 border-slate-200 hover:bg-slate-100"
                      }`}
                    >
                      {b.code}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Large Continuous Barcode Scanner (Immediately accessible without scrolling) */}
          {!isCompleted ? (
            <InlineBarcodeInput
              autoFocus
              continuous
              emptySubmitOpensCamera
              focusTrigger={focusTrigger}
              loading={scanBusy}
              buttonLabel="Scan Next Box"
              label="Scan box barcode or storage bin code"
              placeholder={
                pendingUnits[0]
                  ? `Scan box e.g. ${pendingUnits[0].unitCode}`
                  : "Scan carton or bin barcode…"
              }
              feedback={feedback?.tone ?? null}
              onScan={(code) => executeScanRequest({ rawCode: code })}
            />
          ) : (
            <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-3 flex items-center gap-2.5 text-xs font-bold text-emerald-900">
              <CheckCircle2 className="h-5 w-5 text-emerald-600 shrink-0" aria-hidden="true" />
              <div>
                <p>All {telemetry.expectedBicycles} expected bicycles received and binned.</p>
                {telemetry.completedAt && (
                  <p className="text-[11px] font-medium text-emerald-700 mt-0.5">
                    Completed at {formatScanTime(telemetry.completedAt)}
                  </p>
                )}
              </div>
            </div>
          )}

          {/* 2-Bicycle Carton Confirmation Prompt (CKD 2/Box & SKD 2/Box) */}
          {cartonPrompt && !isCompleted && (
            <div className="rounded-xl border-2 border-indigo-300 bg-indigo-50/90 p-3 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-extrabold text-indigo-950">
                  Carton #{cartonPrompt.cartonNumber}/{cartonPrompt.totalCartonsInLine} ·{" "}
                  {cartonPrompt.packingLabel}
                </span>
                <span className="text-[11px] font-mono font-semibold text-indigo-800">
                  Bin: {activeBin?.code || "—"}
                </span>
              </div>
              <p className="text-xs text-indigo-900">
                2 bicycles share this carton. Verify both linked serial numbers:
              </p>
              <div className="grid grid-cols-2 gap-2">
                {cartonPrompt.units.map((u) => (
                  <div
                    key={u.id}
                    className={`rounded-lg border px-2.5 py-2 font-mono text-xs font-bold flex items-center justify-between ${
                      u.alreadyReceived
                        ? "border-amber-300 bg-amber-50 text-amber-900"
                        : "border-indigo-200 bg-white text-slate-900"
                    }`}
                  >
                    <span className="truncate">{u.unitCode}</span>
                    {u.alreadyReceived ? (
                      <span className="text-[10px] font-sans font-semibold text-amber-800">
                        Done
                      </span>
                    ) : (
                      <QrCode className="h-3.5 w-3.5 text-indigo-600 shrink-0" />
                    )}
                  </div>
                ))}
              </div>
              <div className="flex flex-col sm:flex-row gap-2">
                <button
                  type="button"
                  disabled={scanBusy}
                  onClick={() => void handleConfirmCartonBoth()}
                  className="flex-1 min-h-[44px] rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-sm font-bold inline-flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  {scanBusy ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <CheckCircle2 className="h-4 w-4" />
                  )}
                  <span>Confirm Both (2 Bicycles)</span>
                </button>
                <button
                  type="button"
                  disabled={scanBusy}
                  onClick={() => void handleReceiveSingleAndReportPartner()}
                  className="min-h-[40px] px-3 rounded-xl border border-amber-300 bg-white hover:bg-amber-50 text-xs font-bold text-amber-900 cursor-pointer"
                >
                  Only 1 Inside / Issue
                </button>
                <button
                  type="button"
                  disabled={scanBusy}
                  onClick={() => setCartonPrompt(null)}
                  className="min-h-[40px] px-3 rounded-xl border border-slate-200 bg-white text-xs font-semibold text-slate-600 cursor-pointer"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          {/* Offline Queued Scans Recovery Card */}
          {offlineQueue.length > 0 && (
            <div className="rounded-xl border border-amber-300 bg-amber-50 px-3 py-2.5 flex items-center justify-between gap-2 text-xs">
              <div className="min-w-0">
                <p className="font-bold text-amber-950">
                  {offlineQueue.length} scan{offlineQueue.length === 1 ? "" : "s"} saved offline
                </p>
                <p className="text-[11px] text-amber-800 truncate">
                  {offlineQueue.map((q) => q.rawCode).join(", ")}
                </p>
              </div>
              <button
                type="button"
                disabled={syncingOffline || !isOnline}
                onClick={() => void flushOfflineQueue()}
                className="min-h-[38px] px-3 rounded-lg bg-amber-900 hover:bg-amber-800 disabled:opacity-50 text-white text-xs font-bold inline-flex items-center gap-1.5 shrink-0 cursor-pointer"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 ${syncingOffline ? "animate-spin" : ""}`}
                  aria-hidden="true"
                />
                <span>{syncingOffline ? "Syncing…" : "Sync Now"}</span>
              </button>
            </div>
          )}

          {/* Instant Visual Scan Feedback OR Last Received Summary */}
          {feedback ? (
            <div
              role="status"
              aria-live="polite"
              className={`rounded-xl border px-3.5 py-2.5 text-xs space-y-1 ${
                feedback.tone === "success"
                  ? "border-emerald-300 bg-emerald-50 text-emerald-950"
                  : feedback.tone === "warning"
                    ? "border-amber-300 bg-amber-50 text-amber-950"
                    : "border-red-300 bg-red-50 text-red-950"
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <p className="font-bold text-[13px] leading-snug">{feedback.headline}</p>
                {feedback.tone === "error" && (
                  <button
                    type="button"
                    onClick={() =>
                      openDiscrepancyWithDefaults({
                        category:
                          feedback.errorCode === "EXTRA_BICYCLE"
                            ? "EXTRA_BICYCLE"
                            : feedback.errorCode === "INCORRECT_SKU"
                              ? "WRONG_ITEM"
                              : "SHORTAGE",
                        lineId: feedback.suggestedLineId,
                        notes: feedback.suggestedCode
                          ? `Scanned barcode: ${feedback.suggestedCode} — ${feedback.headline}`
                          : feedback.headline,
                      })
                    }
                    className="shrink-0 rounded-lg border border-red-300 bg-white px-2.5 py-1 text-[11px] font-bold text-red-800 hover:bg-red-100 cursor-pointer"
                  >
                    Report Issue
                  </button>
                )}
              </div>
              {feedback.subline && <p className="text-[11px] opacity-90">{feedback.subline}</p>}
            </div>
          ) : lastScan ? (
            <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 px-3.5 py-2.5 flex items-center justify-between gap-2 text-xs">
              <div className="min-w-0">
                <span className="block text-[10px] font-bold uppercase tracking-wider text-emerald-700">
                  Last received
                </span>
                <span className="font-mono font-bold text-sm text-slate-900">
                  {lastScan.unitCode} ✓
                </span>
                <span className="block text-[11px] text-slate-600">
                  Received by <strong className="text-slate-900">{lastScan.receivedByName}</strong>
                  {lastScan.binCode ? ` · Bin ${lastScan.binCode}` : ""}
                </span>
              </div>
              <span className="text-[11px] font-mono text-slate-500 shrink-0">
                {formatScanTime(lastScan.receivedAt)}
              </span>
            </div>
          ) : null}
        </div>

        {/* Quick Operational Actions Footer */}
        <div className="px-3.5 py-2.5 bg-white border-t border-slate-100 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setShowPendingSerials((v) => !v)}
              className="min-h-[38px] px-3 rounded-xl border border-slate-200 bg-slate-50 hover:bg-slate-100 text-xs font-semibold text-slate-800 inline-flex items-center gap-1.5 cursor-pointer"
            >
              <span>View Pending Serials ({pendingUnits.length})</span>
              {showPendingSerials ? (
                <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
              )}
            </button>

            {!isCompleted && (
              <button
                type="button"
                onClick={() => openDiscrepancyWithDefaults()}
                className="min-h-[38px] px-3 rounded-xl border border-amber-200 bg-amber-50 hover:bg-amber-100 text-xs font-bold text-amber-900 inline-flex items-center gap-1.5 cursor-pointer"
              >
                <AlertTriangle className="h-3.5 w-3.5 text-amber-600" aria-hidden="true" />
                <span>Report Shortage / Damage</span>
              </button>
            )}
          </div>

          {canPrintLabels && units.length > 0 && (
            <button
              type="button"
              onClick={onPrintAll}
              className="min-h-[38px] px-3 rounded-xl bg-slate-900 hover:bg-slate-800 text-xs font-semibold text-white inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Printer className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Print Stickers ({units.length})</span>
            </button>
          )}
        </div>
      </div>

      {/* Expandable Pending Serials & Unreadable Sticker Helper */}
      {showPendingSerials && (
        <div className="rounded-2xl border border-slate-200 bg-white p-3.5 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-700">
              Pending Serials ({pendingUnits.length})
            </h3>
            <span className="text-[11px] text-slate-500">
              Unreadable sticker? Reprint or tap to receive
            </span>
          </div>

          {pendingUnits.length === 0 ? (
            <p className="text-xs text-emerald-700 font-semibold">
              No pending serials remaining — all expected units have been scanned!
            </p>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 max-h-64 overflow-y-auto">
              {pendingUnits.map((u) => (
                <div
                  key={u.id}
                  className="flex items-center justify-between gap-2 rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2 text-xs"
                >
                  <span className="font-mono font-bold text-slate-900 truncate">{u.unitCode}</span>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {canPrintLabels && (
                      <button
                        type="button"
                        onClick={() => onPrintSingleUnit(u.id, u.unitCode)}
                        title={`Reprint sticker for ${u.unitCode}`}
                        className="min-h-[32px] px-2 rounded-lg border border-slate-200 bg-white hover:bg-slate-100 text-[11px] font-semibold text-slate-700 inline-flex items-center gap-1 cursor-pointer"
                      >
                        <Printer className="h-3 w-3" aria-hidden="true" />
                        Reprint
                      </button>
                    )}
                    {!isCompleted && (
                      <button
                        type="button"
                        disabled={scanBusy}
                        onClick={() => void executeScanRequest({ rawCode: u.unitCode })}
                        className="min-h-[32px] px-2.5 rounded-lg bg-[#185ad8] hover:bg-[#134ab4] disabled:opacity-50 text-[11px] font-bold text-white cursor-pointer"
                      >
                        Receive
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Staff Currently Receiving + Recently Scanned Bicycles */}
      {(telemetry.staffBreakdown.length > 0 || telemetry.recentScans.length > 0) && (
        <div className="rounded-2xl border border-slate-200 bg-white p-3.5 space-y-3">
          {telemetry.staffBreakdown.length > 0 && (
            <div className="space-y-1.5">
              <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-slate-500">
                <Users className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
                <span>Staff Receiving ({telemetry.staffBreakdown.length})</span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {telemetry.staffBreakdown.map((st) => (
                  <span
                    key={st.userId || st.name}
                    className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-semibold text-slate-800"
                  >
                    <span
                      className={`h-2 w-2 rounded-full ${
                        st.isActiveNow ? "bg-emerald-500" : "bg-slate-300"
                      }`}
                      aria-hidden="true"
                    />
                    <span>{st.name}</span>
                    <strong className="font-mono text-[#185ad8] tabular-nums">
                      {st.receivedCount}
                    </strong>
                  </span>
                ))}
              </div>
            </div>
          )}

          {telemetry.recentScans.length > 0 && (
            <div className="space-y-1.5">
              <h3 className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
                Recently Scanned Bicycles
              </h3>
              <div className="divide-y divide-slate-100 max-h-56 overflow-y-auto">
                {telemetry.recentScans.slice(0, 12).map((sc) => {
                  const isDamaged = sc.status === "DAMAGED" || sc.unitCondition === "DAMAGED";
                  return (
                    <div
                      key={sc.id}
                      className="py-2 flex items-center justify-between gap-2 text-xs"
                    >
                      <div className="min-w-0">
                        <span className="font-mono font-bold text-slate-900">
                          {sc.unitCode}{" "}
                          {isDamaged ? (
                            <span className="text-red-700 font-sans text-[11px]">(Damaged)</span>
                          ) : (
                            <span className="text-emerald-600">✓</span>
                          )}
                        </span>
                        <span className="block text-[11px] text-slate-500 truncate">
                          Received by {sc.receivedByName}
                          {sc.binCode ? ` · Bin ${sc.binCode}` : ""}
                        </span>
                      </div>
                      <span className="font-mono text-[11px] text-slate-400 shrink-0 tabular-nums">
                        {formatScanTime(sc.receivedAt)}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Native Modal `<dialog>` for Physical Receiving Discrepancies (Modern Web Guidance) */}
      <dialog
        ref={discrepancyDialogRef}
        aria-labelledby="receiving-discrepancy-title"
        onClose={() => setShowDiscrepancyModal(false)}
        className="m-auto w-[calc(100%-1.5rem)] max-w-md rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 text-slate-900 shadow-xl [overscroll-behavior:contain] backdrop:bg-slate-950/50 backdrop:[overflow:hidden] backdrop:[overscroll-behavior:contain]"
      >
        <div className="space-y-3">
          <div className="flex items-start justify-between gap-2">
            <div>
              <h1 id="receiving-discrepancy-title" className="text-base font-bold text-slate-900">
                Report Receiving Discrepancy
              </h1>
              <p className="text-xs text-slate-500">
                {shipmentNo} · {vendorDisplay} — notifies Warehouse Manager
              </p>
            </div>
            <button
              type="button"
              aria-label="Close discrepancy dialog"
              onClick={() => setShowDiscrepancyModal(false)}
              className="h-8 w-8 rounded-full inline-flex items-center justify-center text-slate-500 hover:bg-slate-100 cursor-pointer"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>

          {discError && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs font-semibold text-red-700">
              {discError}
            </div>
          )}

          {lines.length > 1 && (
            <div>
              <label
                htmlFor="disc-line-select"
                className="block text-xs font-semibold text-slate-700 mb-1"
              >
                Product Line
              </label>
              <select
                id="disc-line-select"
                value={discLineId}
                onChange={(e) => setDiscLineId(e.target.value)}
                className="w-full h-10 rounded-xl border border-slate-300 bg-white px-3 text-xs font-semibold"
              >
                {lines.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.product?.name || l.productName} ({l.sku || "No SKU"})
                  </option>
                ))}
              </select>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <div className="sm:col-span-2">
              <label
                htmlFor="disc-type-select"
                className="block text-xs font-semibold text-slate-700 mb-1"
              >
                Exception Type
              </label>
              <select
                id="disc-type-select"
                value={discCategory}
                onChange={(e) => setDiscCategory(e.target.value as typeof discCategory)}
                className="w-full h-10 rounded-xl border border-slate-300 bg-white px-3 text-xs font-semibold"
              >
                <option value="SHORTAGE">Missing Bicycle (Shortage)</option>
                <option value="PARTIAL_DELIVERY">Partial Vehicle Delivery</option>
                <option value="DAMAGE">Damaged Carton / Bicycle</option>
                <option value="EXTRA_BICYCLE">Extra Unbilled Bicycle</option>
                <option value="WRONG_ITEM">Incorrect SKU / Wrong Item</option>
                <option value="UNREADABLE_STICKER">Unreadable Sticker</option>
              </select>
            </div>
            <div>
              <label
                htmlFor="disc-qty-input"
                className="block text-xs font-semibold text-slate-700 mb-1"
              >
                Quantity
              </label>
              <input
                id="disc-qty-input"
                type="number"
                min={1}
                max={999}
                value={discQty}
                onChange={(e) => setDiscQty(Math.max(1, parseInt(e.target.value || "1", 10)))}
                className="w-full h-10 rounded-xl border border-slate-300 px-3 text-xs font-mono font-bold"
              />
            </div>
          </div>

          {pendingUnits.length > 0 &&
            (discCategory === "SHORTAGE" ||
              discCategory === "PARTIAL_DELIVERY" ||
              discCategory === "DAMAGE" ||
              discCategory === "UNREADABLE_STICKER") && (
              <div>
                <span className="block text-xs font-semibold text-slate-700 mb-1">
                  Affected Serial(s) (optional)
                </span>
                <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto rounded-xl border border-slate-200 bg-slate-50 p-2">
                  {pendingUnits.map((u) => {
                    const picked = discSerials.includes(u.unitCode);
                    return (
                      <button
                        key={u.id}
                        type="button"
                        onClick={() => {
                          const next = picked
                            ? discSerials.filter((s) => s !== u.unitCode)
                            : [...discSerials, u.unitCode];
                          setDiscSerials(next);
                          if (next.length > 0) setDiscQty(next.length);
                        }}
                        className={`px-2 py-1 rounded-lg font-mono text-[11px] font-bold border cursor-pointer ${
                          picked
                            ? "bg-amber-600 text-white border-amber-700"
                            : "bg-white text-slate-700 border-slate-200 hover:bg-slate-100"
                        }`}
                      >
                        {u.unitCode}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

          {discCategory === "DAMAGE" && discSerials.length > 0 && (
            <div className="rounded-xl border border-slate-200 bg-slate-50 p-2.5 space-y-1.5 text-xs">
              <span className="font-semibold text-slate-800 block">Physical Handling</span>
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="radio"
                  name="damagedHandling"
                  checked={discDamagedHandling === "HOLD_EXPECTED"}
                  onChange={() => setDiscDamagedHandling("HOLD_EXPECTED")}
                />
                <span>Hold / Rejected at truck (do not add to warehouse stock)</span>
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="radio"
                  name="damagedHandling"
                  checked={discDamagedHandling === "RECEIVE_DAMAGED"}
                  onChange={() => setDiscDamagedHandling("RECEIVE_DAMAGED")}
                />
                <span>
                  Unload into Bin {activeBin?.code || "selected"} as Damaged (excluded from Assembly)
                </span>
              </label>
            </div>
          )}

          <div>
            <label
              htmlFor="disc-notes-input"
              className="block text-xs font-semibold text-slate-700 mb-1"
            >
              Notes
            </label>
            <textarea
              id="disc-notes-input"
              rows={2}
              value={discNotes}
              onChange={(e) => setDiscNotes(e.target.value)}
              placeholder="Describe carton condition, driver remark, or missing serials…"
              className="w-full rounded-xl border border-slate-300 p-2.5 text-xs focus:outline-none focus:border-slate-900"
            />
          </div>

          {/* Optional Photo Evidence */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-slate-700">
                Photographs (optional, up to 4)
              </span>
              {discPhotos.length < 4 && (
                <label className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-slate-50 hover:bg-slate-100 px-2.5 py-1 text-xs font-semibold text-slate-800 cursor-pointer">
                  <Camera className="h-3.5 w-3.5 text-[#185ad8]" aria-hidden="true" />
                  <span>Add Photo</span>
                  <input
                    type="file"
                    accept="image/*"
                    capture="environment"
                    className="sr-only"
                    onChange={async (e) => {
                      const file = e.target.files?.[0];
                      e.target.value = "";
                      if (!file) return;
                      try {
                        const url = await compressPhotoToDataUrl(file);
                        setDiscPhotos((prev) => [...prev, url].slice(0, 4));
                      } catch {
                        setDiscError("Could not process photo");
                      }
                    }}
                  />
                </label>
              )}
            </div>
            {discPhotos.length > 0 && (
              <div className="flex items-center gap-2 flex-wrap">
                {discPhotos.map((src, idx) => (
                  <div key={idx} className="relative h-14 w-14 rounded-lg overflow-hidden border">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={src} alt={`Evidence ${idx + 1}`} className="h-full w-full object-cover" />
                    <button
                      type="button"
                      aria-label="Remove photo"
                      onClick={() => setDiscPhotos((prev) => prev.filter((_, i) => i !== idx))}
                      className="absolute top-0.5 right-0.5 h-5 w-5 rounded-full bg-slate-900/80 text-white flex items-center justify-center"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              disabled={discSaving}
              onClick={() => setShowDiscrepancyModal(false)}
              className="min-h-[40px] px-3.5 rounded-xl border border-slate-200 text-xs font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={discSaving}
              onClick={() => void handleSubmitDiscrepancy()}
              className="min-h-[40px] px-4 rounded-xl bg-amber-600 hover:bg-amber-700 disabled:opacity-50 text-xs font-bold text-white cursor-pointer"
            >
              {discSaving ? "Submitting…" : "Submit & Notify Manager"}
            </button>
          </div>
        </div>
      </dialog>
    </section>
  );
}

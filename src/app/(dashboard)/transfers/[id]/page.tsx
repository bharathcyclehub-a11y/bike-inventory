"use client";

import { use, useCallback, useEffect, useState } from "react";
import Link from "next/link";
import {
  ArrowLeft,
  ArrowRight,
  Loader2,
  CheckCircle2,
  Circle,
  AlertTriangle,
  X,
  Info,
} from "lucide-react";
import { SkeletonList } from "@/components/ui/skeleton";
import { ErrorBanner } from "@/components/ui/error-banner";
import { LocationIconBox } from "@/components/ui/location-badge";
import { InlineBarcodeInput } from "@/components/scanner/inline-barcode-input";
import { getStatusLabel } from "@/lib/status-colors";
import { apiTry } from "@/lib/api-client";
import { createLogger } from "@/lib/logger";

const log = createLogger("transfers:mobile-detail");

type Action =
  | "approve"
  | "reject"
  | "dispatch"
  | "receive"
  | "cancel"
  | "attach_document"
  | "edit"
  | "resubmit";

interface AvailableSourceUnit {
  id: string;
  unitCode: string;
  productId: string;
  status: string;
  assembledAt: string | null;
  nonAssemblable: boolean;
  reservedForDeliveryId: string | null;
  bin: { id: string; code: string } | null;
  product: { name: string; sku: string };
}

interface DispatchedUnitRow {
  id: string;
  unitId: string;
  dispatchedAt: string | null;
  takeInScannedAt: string | null;
  receivedBinId: string | null;
  receivedAt: string | null;
  unit: {
    id: string;
    unitCode: string;
    status: string;
    assembledAt: string | null;
    nonAssemblable: boolean;
    bin: { id: string; code: string } | null;
    product: { id: string; name: string; sku: string };
  };
}

interface TransferDetail {
  id: string;
  orderNo: string;
  status: string;
  notes: string | null;
  createdAt: string;
  dispatchedAt: string | null;
  dispatchedByName: string | null;
  receivedAt: string | null;
  receivedByName: string | null;
  receiveNote: string | null;
  missingEscalatedAt: string | null;
  missingEscalationNote: string | null;
  deliveryId: string | null;
  delivery: { id: string; invoiceNo: string; customerName: string; status: string } | null;
  createdBy: { id: string; name: string };
  assignedTo: { id: string; name: string } | null;
  fromWarehouse: { id: string; code: string; name: string; kind?: string } | null;
  toWarehouse: { id: string; code: string; name: string; kind?: string } | null;
  items: Array<{
    id: string;
    productId: string;
    quantity: number;
    receivedQty: number | null;
    product: { id: string; name: string; sku: string };
    fromBin: { id: string; code: string; name: string } | null;
    toBin: { id: string; code: string; name: string } | null;
  }>;
  units: DispatchedUnitRow[];
  availableSourceUnits: AvailableSourceUnit[];
  destBins: Array<{ id: string; code: string; name: string }>;
  actions: Action[];
  canApprove: boolean;
  canEdit: boolean;
}

function formatWhen(iso: string | null): string {
  if (!iso) return "";
  return new Date(iso).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" });
}

export default function TransferDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ returnTo?: string }>;
}) {
  const { id } = use(params);
  const sp = use(searchParams);
  const backHref = sp?.returnTo && sp.returnTo.startsWith("/transfers") ? sp.returnTo : "/transfers";

  const [order, setOrder] = useState<TransferDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [banner, setBanner] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Scan & Send scanned unit codes
  const [outwardCodes, setOutwardCodes] = useState<string[]>([]);
  const [confirmingCancel, setConfirmingCancel] = useState(false);

  // Receive Stock state
  const [selectedDestBinId, setSelectedDestBinId] = useState("");
  const [missingNote, setMissingNote] = useState("");
  const [showMissingBox, setShowMissingBox] = useState(false);

  const refresh = useCallback(async () => {
    const { data, error } = await apiTry<TransferDetail>(`/api/transfer-orders/${id}`, {
      cacheTtlMs: 0,
    });
    if (error || !data) {
      log.error("could not load transfer", { id, message: error });
      setLoadError(error ?? "Transfer not found");
    } else {
      setOrder(data);
      if (data.missingEscalationNote && !missingNote) {
        setMissingNote(data.missingEscalationNote);
      }
      setLoadError(null);
    }
  }, [id, missingNote]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const { data, error } = await apiTry<TransferDetail>(`/api/transfer-orders/${id}`);
      if (cancelled) return;
      if (error || !data) {
        setLoadError(error ?? "Transfer not found");
      } else {
        setOrder(data);
        if (data.missingEscalationNote) setMissingNote(data.missingEscalationNote);
        setLoadError(null);
      }
      setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [id]);

  if (loading) {
    return (
      <div className="max-w-xl mx-auto py-3">
        <SkeletonList count={3} type="card" />
      </div>
    );
  }

  if (loadError || !order) {
    return (
      <div className="max-w-xl mx-auto pb-24 space-y-3">
        <ErrorBanner message={loadError ?? "Transfer not found"} onRetry={() => void refresh()} />
        <Link
          href={backHref}
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-900"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden="true" /> Back to Stock Transfer
        </Link>
      </div>
    );
  }

  const isSendStep =
    (order.status === "PENDING" || order.status === "APPROVED") &&
    order.actions.includes("dispatch");
  const isReceiveStep = order.status === "IN_TRANSIT" && order.actions.includes("receive");
  const canCancel = order.actions.includes("cancel");

  const hasSerializedSourceUnits = order.availableSourceUnits.length > 0;
  const totalOrdered = order.items.reduce((s, i) => s + i.quantity, 0);

  // Map scanned unitCodes to their full AvailableSourceUnit details
  const scannedUnitObjects = outwardCodes
    .map((code) =>
      order.availableSourceUnits.find((u) => u.unitCode.toUpperCase() === code.toUpperCase())
    )
    .filter((u): u is AvailableSourceUnit => Boolean(u));

  // Count non-serialized units that automatically travel alongside scanned cycles
  const nonSerialQty = order.items.reduce((sum, item) => {
    const anyLiveUnits = order.availableSourceUnits.some((u) => u.productId === item.productId);
    return sum + (anyLiveUnits ? 0 : item.quantity);
  }, 0);

  const totalSendingCount = hasSerializedSourceUnits
    ? scannedUnitObjects.length + nonSerialQty
    : totalOrdered;
  const remainingAfterSend = Math.max(0, totalOrdered - totalSendingCount);

  async function handleScanOutward(raw: string): Promise<boolean> {
    if (!order) return false;
    setActionError(null);
    let clean = raw.trim();
    if (clean.toUpperCase().startsWith("UNIT:")) clean = clean.slice(5).trim();
    if (!clean) return false;

    if (outwardCodes.some((c) => c.toUpperCase() === clean.toUpperCase())) {
      setActionError(`Cycle ${clean} is already scanned.`);
      return false;
    }

    let unit = order.availableSourceUnits.find(
      (u) => u.unitCode.toUpperCase() === clean.toUpperCase()
    );

    if (!unit && order.fromWarehouse?.id) {
      const lookup = await apiTry<{
        ok: boolean;
        unit: {
          id: string;
          unitCode: string;
          productId: string;
          productName: string;
          productSku: string;
          binCode: string | null;
        };
      }>("/api/transfer-orders/workspace", {
        method: "POST",
        json: {
          action: "lookup-unit",
          warehouseId: order.fromWarehouse.id,
          barcode: clean,
        },
      });
      if (lookup.error || !lookup.data?.unit) {
        setActionError(
          lookup.error ??
            `Cycle "${clean}" is not available in ${order.fromWarehouse?.name ?? "this location"}.`
        );
        return false;
      }
      const liveUnit = lookup.data.unit;
      unit = {
        id: liveUnit.id,
        unitCode: liveUnit.unitCode,
        productId: liveUnit.productId,
        status: "ASSEMBLED",
        assembledAt: null,
        nonAssemblable: false,
        reservedForDeliveryId: null,
        bin: liveUnit.binCode ? { id: liveUnit.binCode, code: liveUnit.binCode } : null,
        product: { name: liveUnit.productName, sku: liveUnit.productSku },
      };
      const matchesOrderLine = order.items.some((i) => i.productId === unit!.productId);
      if (!matchesOrderLine) {
        setActionError(`Cycle ${unit.unitCode} (${unit.product.sku}) is not on request ${order.orderNo}.`);
        return false;
      }
      setOrder((prev) =>
        prev
          ? {
              ...prev,
              availableSourceUnits: prev.availableSourceUnits.some((u) => u.id === unit!.id)
                ? prev.availableSourceUnits
                : [unit!, ...prev.availableSourceUnits],
            }
          : prev
      );
    }

    if (!unit) {
      setActionError(
        `Cycle "${clean}" is not an available cycle for this transfer in ${order.fromWarehouse?.name ?? "this location"}.`
      );
      return false;
    }

    const wantedForProd = order.items
      .filter((i) => i.productId === unit.productId)
      .reduce((s, i) => s + i.quantity, 0);
    const alreadyForProd = scannedUnitObjects.filter((u) => u.productId === unit.productId).length;
    if (alreadyForProd >= wantedForProd) {
      setActionError(`Already scanned all ${wantedForProd} needed for ${unit.product.name}.`);
      return false;
    }

    setOutwardCodes((prev) => [...prev, unit.unitCode]);
    return true;
  }

  async function submitSendOutward() {
    if (busy || totalSendingCount === 0) return;
    setBusy(true);
    setActionError(null);
    const res = await apiTry<{
      message: string;
      totalSent: number;
      balanceOrderNo: string | null;
    }>(`/api/transfer-orders/${id}/dispatch`, {
      method: "POST",
      json: {
        ...(outwardCodes.length > 0 ? { unitCodes: outwardCodes } : {}),
      },
    });
    setBusy(false);
    if (res.error || !res.data) {
      setActionError(res.error ?? "Failed to send stock");
      return;
    }
    const balMsg = res.data.balanceOrderNo
      ? ` Remaining units stayed open on ${res.data.balanceOrderNo}.`
      : "";
    setBanner(`${res.data.message} to ${order?.toWarehouse?.name ?? "destination"}.${balMsg}`);
    setOutwardCodes([]);
    await refresh();
  }

  const totalDispatchedUnits = order.units.length;
  const scannedInCount = order.units.filter((u) => u.takeInScannedAt !== null).length;
  const allUnitsScanned = totalDispatchedUnits === 0 || scannedInCount === totalDispatchedUnits;
  const missingUnits = order.units.filter((u) => u.takeInScannedAt === null);

  async function handleReceiveScan(barcode: string): Promise<boolean> {
    setBusy(true);
    setActionError(null);
    const res = await apiTry<{
      matched: boolean;
      alreadyScanned: boolean;
      unitCode: string;
      productName: string;
    }>(`/api/transfer-orders/${id}/scan-in`, {
      method: "POST",
      json: {
        action: "scan_unit",
        barcode,
        ...(selectedDestBinId ? { binId: selectedDestBinId } : {}),
      },
    });
    setBusy(false);
    if (res.error || !res.data) {
      setActionError(res.error ?? "Barcode did not match any cycle sent on this transfer");
      return false;
    }
    setBanner(
      res.data.alreadyScanned
        ? `${res.data.unitCode} is already matched`
        : `Matched ${res.data.unitCode}`
    );
    await refresh();
    return true;
  }

  async function handleReportMissing() {
    if (!missingNote.trim() || busy) return;
    setBusy(true);
    setActionError(null);
    const res = await apiTry<{ message: string }>(`/api/transfer-orders/${id}/scan-in`, {
      method: "POST",
      json: { action: "escalate_missing", note: missingNote.trim() },
    });
    setBusy(false);
    if (res.error || !res.data) {
      setActionError(res.error ?? "Failed to report missing cycle");
      return;
    }
    setBanner("Reported to Manager. A Manager can process the arrived cycles.");
    setShowMissingBox(false);
    await refresh();
  }

  async function confirmReceive() {
    if (busy) return;
    setBusy(true);
    setActionError(null);
    const res = await apiTry<{
      message: string;
      deliveryHold?: { held: boolean; shortLines: number } | null;
    }>(`/api/transfer-orders/${id}/receive`, {
      method: "POST",
      json: {
        confirmTakeIn: true,
        ...(selectedDestBinId ? { toBinId: selectedDestBinId } : {}),
        ...(missingNote.trim() ? { note: missingNote.trim() } : {}),
      },
    });
    setBusy(false);
    if (res.error || !res.data) {
      setActionError(res.error ?? "Could not complete receive");
      return;
    }
    const holdMsg = res.data.deliveryHold?.held ? " Customer order stock reserved." : "";
    setBanner(`${res.data.message}${holdMsg}`);
    await refresh();
  }

  async function cancelOrder() {
    if (busy) return;
    setBusy(true);
    setActionError(null);
    const res = await apiTry<{ message: string }>(`/api/transfer-orders/${id}/cancel`, {
      method: "POST",
      json: {},
    });
    setBusy(false);
    if (res.error) {
      setActionError(res.error);
      return;
    }
    setConfirmingCancel(false);
    setBanner("Transfer cancelled (stock untouched).");
    await refresh();
  }

  const hasShortfall =
    order.status === "RECEIVED" &&
    order.items.some((i) => i.receivedQty !== null && i.receivedQty < i.quantity);

  const readOnlyStatusLabel = hasShortfall
    ? "Short Received"
    : order.status === "IN_TRANSIT"
      ? "On the Way"
      : order.status === "APPROVED" || order.status === "PENDING"
        ? "Waiting to Send"
        : getStatusLabel(order.status);

  return (
    <div className="max-w-xl mx-auto space-y-4 pb-40">
      {/* Top Mobile Bar */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5 min-w-0">
          <Link
            href={backHref}
            aria-label="Back to Stock Transfer"
            className="h-10 w-10 -ml-2 rounded-lg inline-flex items-center justify-center text-slate-700 hover:bg-slate-100 shrink-0"
          >
            <ArrowLeft className="h-5 w-5" aria-hidden="true" />
          </Link>
          <h1 className="text-lg font-semibold tracking-tight text-slate-900 truncate">
            {isReceiveStep ? (
              "Receive Stock"
            ) : (
              <span className="font-mono tabular-nums">{order.orderNo}</span>
            )}
          </h1>
        </div>

        {!isSendStep && !isReceiveStep && (
          <span
            className={`rounded border px-2.5 py-0.5 text-[11px] font-semibold uppercase tracking-[0.04em] shrink-0 ${
              hasShortfall
                ? "border-[#FDE68A] bg-[#FFFBEB] text-[#B45309]"
                : order.status === "RECEIVED"
                  ? "border-[#A7F3D0] bg-[#ECFDF5] text-[#047857]"
                  : order.status === "IN_TRANSIT"
                    ? "border-[#BFDBFE] bg-[#EFF6FF] text-[#1D4ED8]"
                    : "border-slate-300 bg-[#F1F5F9] text-slate-700"
            }`}
          >
            {readOnlyStatusLabel}
          </span>
        )}
      </div>

      {banner && (
        <div
          role="status"
          className="flex items-center justify-between gap-2 rounded-xl border border-[#A7F3D0] bg-[#ECFDF5] px-3.5 py-2.5"
        >
          <p className="text-xs font-semibold text-[#047857]">{banner}</p>
          <button
            type="button"
            onClick={() => setBanner(null)}
            aria-label="Dismiss message"
            className="text-[#047857] p-1 cursor-pointer"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      )}

      {actionError && <ErrorBanner message={actionError} onDismiss={() => setActionError(null)} />}

      {/* ─── SCAN & SEND STEP (PARTIAL SEND ALLOWED) ───────────────────────────────────── */}
      {isSendStep && (
        <>
          {/* Summary Card */}
          <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-2">
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <LocationIconBox kind={order.toWarehouse?.kind} size="xs" />
                <p className="text-base font-semibold text-slate-900 truncate">
                  Send to {order.toWarehouse?.name ?? "Destination"}
                </p>
              </div>
              {order.delivery && (
                <Link
                  href={`/deliveries/${order.delivery.id}`}
                  className="rounded border border-[#FDE68A] bg-[#FFFBEB] px-2 py-0.5 font-mono text-[11px] font-semibold text-[#B45309] shrink-0"
                >
                  {order.delivery.invoiceNo}
                </Link>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-xs text-slate-500">
                Created by {order.createdBy.name} · {formatWhen(order.createdAt)}
              </p>
              {order.assignedTo && (
                <span className="rounded border border-[#BFDBFE] bg-[#EFF6FF] px-2 py-0.5 text-[11px] font-semibold text-[#1D4ED8]">
                  Assigned to {order.assignedTo.name}
                </span>
              )}
            </div>
            {canCancel && (
              <div className="pt-1">
                {confirmingCancel ? (
                  <div className="flex flex-wrap items-center gap-2 rounded-lg border border-[#FECDD3] bg-[#FFF1F2] p-2">
                    <span className="text-[11px] font-semibold text-[#9F1239] mr-auto">
                      Cancel {order.orderNo}? Stock will not be changed.
                    </span>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void cancelOrder()}
                      className="min-h-[34px] rounded-md bg-[#BE123C] px-3 text-xs font-semibold text-white cursor-pointer"
                    >
                      {busy ? "Cancelling…" : "Confirm Cancel"}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setConfirmingCancel(false)}
                      className="min-h-[34px] rounded-md border border-slate-300 bg-white px-2.5 text-xs font-medium text-slate-700 cursor-pointer"
                    >
                      Keep
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setConfirmingCancel(true)}
                    className="min-h-[36px] rounded-lg border border-[#FECDD3] bg-white hover:bg-[#FFF1F2] px-3 text-xs font-semibold text-[#BE123C] cursor-pointer"
                  >
                    Cancel Transfer
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Scanner Row */}
          {hasSerializedSourceUnits && (
            <InlineBarcodeInput
              label="Scan cycle barcode to send"
              placeholder="Scan cycle barcode"
              buttonLabel="Add"
              loading={busy}
              autoFocus
              onScan={handleScanOutward}
            />
          )}

          {/* Transfer Line Cards with Progress Bars & Scanned Chips */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-semibold uppercase tracking-[0.05em] text-slate-500">
                Items
              </span>
              <span className="font-mono text-xs text-slate-500 tabular-nums">
                {order.items.length} {order.items.length === 1 ? "line" : "lines"}
              </span>
            </div>

            {order.items.map((item) => {
              const availForLine = order.availableSourceUnits.filter(
                (u) => u.productId === item.productId
              );
              const scannedForLine = scannedUnitObjects.filter(
                (u) => u.productId === item.productId
              );
              const pct = Math.min(100, Math.round((scannedForLine.length / item.quantity) * 100));

              return (
                <div
                  key={item.id}
                  className="rounded-xl border border-slate-200 bg-white p-4 space-y-3"
                >
                  <div className="flex items-start justify-between gap-3">
                    <p className="text-[14px] font-semibold text-slate-900 break-words">
                      {item.product.name}
                    </p>
                    <span className="font-mono text-xs font-medium text-slate-700 whitespace-nowrap tabular-nums shrink-0">
                      {availForLine.length > 0 || scannedForLine.length > 0
                        ? `Scanned ${scannedForLine.length} / ${item.quantity}`
                        : `Qty ${item.quantity}`}
                    </span>
                  </div>

                  {/* 4px Emerald Progress Bar */}
                  <div className="h-1 w-full rounded-full bg-slate-100 overflow-hidden">
                    <div
                      className="h-full rounded-full bg-[#059669] transition-all"
                      style={{
                        width: `${availForLine.length === 0 && !hasSerializedSourceUnits ? 100 : pct}%`,
                      }}
                    />
                  </div>

                  {/* Scanned Cycle Rows */}
                  {scannedForLine.length > 0 && (
                    <div className="space-y-1.5">
                      {scannedForLine.map((u) => (
                        <div
                          key={u.id}
                          className="min-h-[44px] rounded-lg border border-slate-200 bg-[#F8FAFC] px-3 py-2 flex items-center justify-between gap-2"
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <CheckCircle2
                              className="h-4 w-4 text-[#059669] shrink-0"
                              aria-hidden="true"
                            />
                            <span className="font-mono text-sm font-semibold text-slate-900 tabular-nums">
                              {u.unitCode}
                            </span>
                            {u.bin && (
                              <span className="rounded bg-slate-900 text-white font-mono text-[10px] font-semibold px-1.5 py-0.5">
                                BIN {u.bin.code}
                              </span>
                            )}
                          </div>
                          <button
                            type="button"
                            aria-label={`Remove ${u.unitCode}`}
                            onClick={() =>
                              setOutwardCodes((prev) =>
                                prev.filter((c) => c.toUpperCase() !== u.unitCode.toUpperCase())
                              )
                            }
                            className="h-8 w-8 rounded-md inline-flex items-center justify-center text-slate-400 hover:bg-slate-200 hover:text-slate-900 cursor-pointer"
                          >
                            <X className="h-4 w-4" aria-hidden="true" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* Quick-tap available chips OR 0-here tag */}
                  {availForLine.length === 0 && hasSerializedSourceUnits ? (
                    <span className="inline-flex items-center rounded border border-slate-200 bg-[#F8FAFC] px-2 py-0.5 text-xs font-medium text-slate-500">
                      0 in stock here
                    </span>
                  ) : (
                    scannedForLine.length < item.quantity &&
                    availForLine.length > 0 && (
                      <div className="flex flex-wrap gap-1.5 pt-0.5">
                        {availForLine
                          .filter(
                            (u) =>
                              !outwardCodes.some(
                                (c) => c.toUpperCase() === u.unitCode.toUpperCase()
                              )
                          )
                          .slice(0, 6)
                          .map((u) => (
                            <button
                              key={u.id}
                              type="button"
                              onClick={() => handleScanOutward(u.unitCode)}
                              className="min-h-[36px] inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-[#F8FAFC] hover:border-slate-900 px-2.5 py-1 font-mono text-xs font-medium text-slate-800 cursor-pointer"
                            >
                              <span>+ {u.unitCode}</span>
                              {u.bin && (
                                <span className="text-[10px] text-slate-500">BIN {u.bin.code}</span>
                              )}
                            </button>
                          ))}
                      </div>
                    )
                  )}
                </div>
              );
            })}
          </div>

          {/* Partial-Send Notice Strip */}
          {totalSendingCount > 0 && remainingAfterSend > 0 && (
            <div className="rounded-xl border border-[#FDE68A] bg-[#FFFBEB] p-3.5 flex items-start gap-2.5 text-xs text-[#92400E]">
              <Info className="h-4 w-4 text-[#B45309] shrink-0 mt-0.5" aria-hidden="true" />
              <p>
                Sending <strong>{totalSendingCount}</strong> of <strong>{totalOrdered}</strong>. The
                remaining <strong>{remainingAfterSend}</strong> stay open to send later.
              </p>
            </div>
          )}

          {/* Sticky Bottom Bar: Send N Units */}
          <div className="fixed above-nav left-0 right-0 z-40 border-t border-slate-200 bg-white px-4 py-3 pb-safe">
            <div className="max-w-xl mx-auto">
              <button
                type="button"
                disabled={busy || totalSendingCount === 0}
                onClick={() => void submitSendOutward()}
                className="w-full h-12 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-sm font-semibold inline-flex items-center justify-center gap-2 transition-colors disabled:opacity-40 cursor-pointer"
              >
                {busy ? (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : (
                  <>
                    <span>
                      {totalSendingCount === 0
                        ? "Scan Cycles to Send"
                        : `Send ${totalSendingCount} ${totalSendingCount === 1 ? "Unit" : "Units"}`}
                    </span>
                    {totalSendingCount > 0 && <ArrowRight className="h-4 w-4" aria-hidden="true" />}
                  </>
                )}
              </button>
            </div>
          </div>
        </>
      )}

      {/* ─── RECEIVE STOCK STEP (ARRIVING CYCLES SCAN) ─────────────────────────────────── */}
      {isReceiveStep && (
        <>
          {/* Summary Card */}
          <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-1">
            <div className="flex items-start justify-between gap-2">
              <p className="font-mono text-xs font-medium text-slate-600 tabular-nums">
                {order.orderNo}
              </p>
              {totalDispatchedUnits > 0 && (
                <span
                  className={`inline-flex items-center gap-1.5 rounded border px-2 py-0.5 font-mono text-[11px] font-semibold uppercase tabular-nums shrink-0 ${
                    allUnitsScanned
                      ? "border-[#A7F3D0] bg-[#ECFDF5] text-[#047857]"
                      : "border-slate-300 bg-[#F8FAFC] text-slate-800"
                  }`}
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      allUnitsScanned ? "bg-[#059669]" : "bg-slate-600"
                    }`}
                    aria-hidden="true"
                  />
                  Matched {scannedInCount} / {totalDispatchedUnits}
                </span>
              )}
            </div>
            <div className="flex items-center gap-2">
              <LocationIconBox kind={order.fromWarehouse?.kind} size="xs" />
              <p className="text-base font-semibold text-slate-900">
                From {order.fromWarehouse?.name ?? "Source"}
              </p>
            </div>
            <p className="text-xs text-slate-500">
              Sent{order.dispatchedByName ? ` by ${order.dispatchedByName}` : ""} ·{" "}
              {formatWhen(order.dispatchedAt)}
            </p>
          </div>

          {/* Scanner Row + Optional Bin Selector */}
          {totalDispatchedUnits > 0 && (
            <InlineBarcodeInput
              label="Scan arriving cycle"
              placeholder="Scan arriving cycle"
              buttonLabel="Add"
              loading={busy}
              autoFocus
              onScan={handleReceiveScan}
            />
          )}

          {order.destBins.length > 0 && (
            <select
              value={selectedDestBinId}
              onChange={(e) => setSelectedDestBinId(e.target.value)}
              aria-label="Destination bin"
              className="w-full h-11 px-3 rounded-xl border border-slate-300 bg-white text-xs font-medium text-slate-900 focus:outline-none focus:border-slate-900"
            >
              <option value="">Assign Floor Bin Later (Optional)</option>
              {order.destBins.map((b) => (
                <option key={b.id} value={b.id}>
                  Place into BIN {b.code} ({b.name})
                </option>
              ))}
            </select>
          )}

          {/* Arriving Cycles List */}
          {totalDispatchedUnits > 0 && (
            <div className="space-y-2">
              <span className="block text-[11px] font-semibold uppercase tracking-[0.05em] text-slate-500">
                Arriving Cycles
              </span>

              <div className="space-y-2">
                {order.units.map((tu) => {
                  const matched = Boolean(tu.takeInScannedAt);
                  return (
                    <div
                      key={tu.id}
                      className={`min-h-[56px] rounded-xl border px-3.5 py-2.5 flex items-center justify-between gap-3 transition-colors ${
                        matched
                          ? "border-[#A7F3D0] bg-[#ECFDF5]"
                          : "border-slate-200 bg-white"
                      }`}
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        {matched ? (
                          <CheckCircle2
                            className="h-5 w-5 text-[#059669] shrink-0"
                            aria-hidden="true"
                          />
                        ) : (
                          <Circle className="h-5 w-5 text-slate-400 shrink-0" aria-hidden="true" />
                        )}
                        <div className="min-w-0">
                          <p className="font-mono text-sm font-semibold text-slate-900 tabular-nums">
                            {tu.unit.unitCode}
                          </p>
                          <p className="text-xs text-slate-600 truncate">
                            {tu.unit.product.name}
                          </p>
                        </div>
                      </div>

                      {matched ? (
                        <span className="inline-flex items-center gap-1.5 rounded border border-[#A7F3D0] bg-white px-2.5 py-1 text-[11px] font-semibold uppercase tracking-[0.04em] text-[#047857] shrink-0">
                          <span className="h-1.5 w-1.5 rounded-full bg-[#059669]" aria-hidden="true" />
                          Matched
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1.5 rounded border border-slate-300 bg-[#F1F5F9] px-2.5 py-1 text-[11px] font-semibold uppercase tracking-[0.04em] text-slate-600 shrink-0">
                          <span className="h-1.5 w-1.5 rounded-full bg-slate-500" aria-hidden="true" />
                          Waiting
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Missing-Cycle Governance Card */}
          {!allUnitsScanned && (
            <div className="rounded-xl border border-[#FECDD3] bg-[#FFF1F2] p-4 space-y-3">
              <div className="flex items-start gap-2.5 text-xs text-[#9F1239]">
                <AlertTriangle className="h-4 w-4 text-[#BE123C] shrink-0 mt-0.5" aria-hidden="true" />
                <p>
                  {order.canApprove
                    ? `${missingUnits.length} cycle(s) not scanned (${missingUnits.map((m) => m.unit.unitCode).join(", ")}). Add a Manager note below to process the arrived cycles and log the missing shortfall.`
                    : `${missingUnits.length} ${missingUnits.length === 1 ? "cycle" : "cycles"} not scanned yet. If it did not arrive, report it to the Manager.`}
                </p>
              </div>

              {order.canApprove ? (
                <div className="space-y-2">
                  <input
                    type="text"
                    value={missingNote}
                    onChange={(e) => setMissingNote(e.target.value)}
                    placeholder="Manager shortfall note (required)..."
                    aria-label="Manager shortfall note"
                    className="w-full h-11 rounded-lg border border-[#FECDD3] bg-white px-3 text-xs text-slate-900 focus:outline-none focus:border-[#BE123C]"
                  />
                  <button
                    type="button"
                    disabled={busy || !missingNote.trim()}
                    onClick={() => void confirmReceive()}
                    className="w-full h-11 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 disabled:opacity-40 cursor-pointer"
                  >
                    {busy ? (
                      <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                    ) : (
                      <span>
                        Process {scannedInCount} Arrived &amp; Log {missingUnits.length} Missing
                      </span>
                    )}
                  </button>
                </div>
              ) : !showMissingBox ? (
                <button
                  type="button"
                  onClick={() => setShowMissingBox(true)}
                  className="w-full h-11 rounded-lg border border-[#FECDD3] bg-white hover:bg-[#FFE4E6] text-xs font-semibold text-[#9F1239] cursor-pointer"
                >
                  {order.missingEscalatedAt ? "Update Missing Report" : "Report Missing to Manager"}
                </button>
              ) : (
                <div className="space-y-2">
                  <input
                    type="text"
                    value={missingNote}
                    onChange={(e) => setMissingNote(e.target.value)}
                    placeholder="Which cycle did not arrive?"
                    aria-label="Missing cycle note"
                    className="w-full h-11 rounded-lg border border-[#FECDD3] bg-white px-3 text-xs text-slate-900 focus:outline-none focus:border-[#BE123C]"
                  />
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => setShowMissingBox(false)}
                      className="flex-1 h-10 rounded-lg border border-slate-300 bg-white text-xs font-medium text-slate-700 cursor-pointer"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      disabled={busy || missingNote.trim().length < 3}
                      onClick={() => void handleReportMissing()}
                      className="flex-1 h-10 rounded-lg bg-[#BE123C] text-white text-xs font-semibold disabled:opacity-40 cursor-pointer"
                    >
                      Send Report
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Sticky Bottom Bar: Complete Receive */}
          <div className="fixed above-nav left-0 right-0 z-40 border-t border-slate-200 bg-white px-4 py-3 pb-safe">
            <div className="max-w-xl mx-auto space-y-1.5">
              {!allUnitsScanned && (
                <p className="text-center text-xs text-slate-500">
                  Scan all cycles to complete
                </p>
              )}
              <button
                type="button"
                disabled={busy || !allUnitsScanned}
                onClick={() => void confirmReceive()}
                className="w-full h-12 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-sm font-semibold inline-flex items-center justify-center gap-2 transition-colors disabled:opacity-40 cursor-pointer"
              >
                {busy ? (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : (
                  <span>Complete Receive</span>
                )}
              </button>
            </div>
          </div>
        </>
      )}

      {/* ─── READ-ONLY SUMMARY CARD (VIEWER / COMPLETED / HISTORY) ─────────────────────── */}
      {!isSendStep && !isReceiveStep && (
        <section className="rounded-xl border border-slate-200 bg-white p-4 space-y-3.5">
          <div className="space-y-1">
            <div className="flex items-center gap-1.5 text-sm font-semibold text-slate-900 flex-wrap">
              <LocationIconBox kind={order.fromWarehouse?.kind} size="xs" />
              <span>{order.fromWarehouse?.name ?? "—"}</span>
              <span className="text-slate-400">→</span>
              <LocationIconBox kind={order.toWarehouse?.kind} size="xs" />
              <span>{order.toWarehouse?.name ?? "—"}</span>
            </div>
            <p className="text-xs text-slate-500">
              Created by {order.createdBy.name} ·{" "}
              {new Date(order.createdAt).toLocaleString("en-IN")}
            </p>
            {order.assignedTo && (
              <p className="text-xs font-medium text-slate-700">
                Assigned to: {order.assignedTo.name}
              </p>
            )}
          </div>

          <div className="divide-y divide-slate-100 border-t border-slate-100">
            {order.items.map((item) => (
              <div key={item.id} className="py-2.5 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-slate-900 break-words">
                    {item.product.name}
                  </p>
                  <p className="font-mono text-xs text-slate-500">{item.product.sku}</p>
                </div>
                <div className="text-right font-mono text-xs shrink-0 tabular-nums">
                  <p className="font-semibold text-slate-900">×{item.quantity}</p>
                  {item.receivedQty !== null && (
                    <p
                      className={
                        item.receivedQty < item.quantity ? "text-[#BE123C]" : "text-[#047857]"
                      }
                    >
                      Received: {item.receivedQty}
                    </p>
                  )}
                </div>
              </div>
            ))}
          </div>

          {order.units.length > 0 && (
            <div className="pt-2 border-t border-slate-100 space-y-1.5">
              <p className="text-[11px] font-semibold uppercase tracking-[0.05em] text-slate-500">
                Cycles
              </p>
              <div className="flex flex-wrap gap-1.5">
                {order.units.map((tu) => {
                  const received = Boolean(tu.receivedAt || tu.takeInScannedAt);
                  return (
                    <span
                      key={tu.id}
                      className={`inline-flex items-center gap-1 rounded border px-2 py-1 font-mono text-xs font-medium tabular-nums ${
                        received
                          ? "border-[#A7F3D0] bg-[#ECFDF5] text-[#047857]"
                          : "border-slate-200 bg-[#F8FAFC] text-slate-700"
                      }`}
                    >
                      {received && (
                        <CheckCircle2 className="h-3.5 w-3.5 text-[#059669]" aria-hidden="true" />
                      )}
                      {tu.unit.unitCode}
                    </span>
                  );
                })}
              </div>
            </div>
          )}

          {(order.dispatchedAt || order.receivedAt || order.receiveNote) && (
            <div className="pt-2 border-t border-slate-100 text-xs text-slate-600 space-y-1">
              {order.dispatchedAt && (
                <p>
                  <strong className="text-slate-900">Sent:</strong>{" "}
                  {new Date(order.dispatchedAt).toLocaleString("en-IN")}
                  {order.dispatchedByName ? ` by ${order.dispatchedByName}` : ""}
                </p>
              )}
              {order.receivedAt && (
                <p>
                  <strong className="text-slate-900">Received:</strong>{" "}
                  {new Date(order.receivedAt).toLocaleString("en-IN")}
                  {order.receivedByName ? ` by ${order.receivedByName}` : ""}
                </p>
              )}
              {order.receiveNote && (
                <p>
                  <strong className="text-slate-900">Shortfall Note:</strong> {order.receiveNote}
                </p>
              )}
            </div>
          )}

          {canCancel && (
            <div className="pt-2 border-t border-slate-100">
              {confirmingCancel ? (
                <div className="flex flex-wrap items-center gap-2 rounded-lg border border-[#FECDD3] bg-[#FFF1F2] p-2.5">
                  <span className="text-xs font-semibold text-[#9F1239] mr-auto">
                    Cancel {order.orderNo}? Stock will remain unchanged.
                  </span>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void cancelOrder()}
                    className="min-h-[38px] rounded-lg bg-[#BE123C] px-3.5 text-xs font-semibold text-white cursor-pointer"
                  >
                    {busy ? "Cancelling…" : "Confirm Cancel"}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setConfirmingCancel(false)}
                    className="min-h-[38px] rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium text-slate-700 cursor-pointer"
                  >
                    Keep
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setConfirmingCancel(true)}
                  className="w-full h-11 rounded-lg border border-[#FECDD3] bg-white hover:bg-[#FFF1F2] text-xs font-semibold text-[#BE123C] cursor-pointer"
                >
                  Cancel Transfer
                </button>
              )}
            </div>
          )}
        </section>
      )}
    </div>
  );
}

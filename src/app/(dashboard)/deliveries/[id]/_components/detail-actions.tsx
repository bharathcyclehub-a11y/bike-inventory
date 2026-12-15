"use client";

import { useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { CheckCircle2, Truck, Package, AlertTriangle, ArrowRight, Copy, Check } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { usePermissions } from "@/lib/use-permissions";
import { DeliveryData, StockShortLine, isOutstationDelivery } from "./types";
import { ScheduleForm } from "./schedule-form";
import { DispatchForm } from "./dispatch-form";
import { HandoverChecklist } from "./handover-checklist";
import { ServiceInvoiceSection } from "./service-invoice-section";
import { FlagSection } from "./flag-section";
import { ApprovalSection } from "./approval-section";
import { PriorityStar } from "./priority-star";

interface DetailActionsProps {
  data: DeliveryData;
  deliveryId: string;
  /** `data.customerId` is set. Schedule and Walk-out need it; the server re-checks (plan 1609 A6). */
  customerSaved: boolean;
  templates: Record<string, string>;
  onStatusChange: (status: string, extra?: Record<string, unknown>) => Promise<void>;
  onRefetch: () => void;
  /** Floor lines a SCHEDULED change could not hold; the page shows them on the stock-hold card. */
  onStockShort: (lines: StockShortLine[]) => void;
  onError: (msg: string) => void;
  onConfirmation: (conf: {
    type: "success";
    title: string;
    referenceId: string;
    items: Array<{ label: string; value: string }>;
    details?: string;
  }) => void;
}

export function DetailActions({
  data,
  deliveryId,
  customerSaved,
  templates,
  onStatusChange,
  onRefetch,
  onStockShort,
  onError,
  onConfirmation,
}: DetailActionsProps) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const scheduleParam = searchParams.get("schedule");
  const initialZone =
    scheduleParam === "OUTSTATION"
      ? "OUTSTATION"
      : scheduleParam === "BLR"
        ? "BANGALORE"
        : undefined;
  const [showSchedule, setShowSchedule] = useState(
    Boolean(initialZone) && (data.status === "PENDING" || data.status === "VERIFIED")
  );
  const [showDispatch, setShowDispatch] = useState(false);
  // Walk-out has its own focused screen (plan 1609 A44, A45); inline handover is Delivered only.
  const [showHandover, setShowHandover] = useState<"DELIVERED" | null>(null);
  const [actionLoading, setActionLoading] = useState(false);
  const [inlineCourierName, setInlineCourierName] = useState(data.courierName || "");
  const [inlineTrackingNo, setInlineTrackingNo] = useState(data.courierTrackingNo || "");

  const isOuts = isOutstationDelivery(data);

  // Plan 1709, R19/R26a. Every one of these is COSMETIC — each route re-checks its own grant.
  // `delivery_priority` is its own module (Q21), so starring does not require `deliveries.edit`.
  const { canEdit, canApprove } = usePermissions();
  const mayStar = canEdit("delivery_priority");
  const mayApprove = canApprove("deliveries");
  const mayEditDelivery = canEdit("deliveries");

  // Final-step gates: approval + cycle barcode scan
  const blockedByApproval = !data.approved;
  const barcodeScanned = Boolean(data.serialVerifiedAt) || (data.unitScans?.length ?? 0) > 0;

  const handleStatusUpdate = async (status: string, extra?: Record<string, unknown>) => {
    setActionLoading(true);
    try {
      await onStatusChange(status, extra);
    } finally {
      setActionLoading(false);
    }
  };

  return (
    <div className="space-y-3">
      {/* Compact accessory packing reminder (Q7) */}
      {(data.status === "PENDING" || data.status === "VERIFIED" || data.status === "SCHEDULED" || data.status === "PACKED") && (
        <div className="flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50/70 px-3 py-2 text-xs text-amber-900">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600" aria-hidden="true" />
          <span className="truncate font-medium">Check: Charger · Bell · Stand · Mudguards</span>
        </div>
      )}

      {/* Flag Banner + Flag button */}
      <FlagSection
        data={data}
        deliveryId={deliveryId}
        onFlagged={onRefetch}
        onResolved={onRefetch}
      />

      {/* ★ priority (R16, R19–R21). Shown to anyone who may set it; the grant is its own module. */}
      {mayStar && (
        <PriorityStar
          deliveryId={deliveryId}
          priorityAt={data.priorityAt}
          canEdit={mayStar}
          onChanged={onRefetch}
          variant="button"
        />
      )}

      {/* Outbound approval (R25, R26a). Blocks Dispatch and Ship; a walk-out needs none. */}
      <ApprovalSection
        data={data}
        deliveryId={deliveryId}
        canApprove={mayApprove}
        canRequest={mayEditDelivery}
        onChanged={onRefetch}
      />

      {/* Prebook Info */}
      {data.status === "PREBOOKED" && (
        <Card className="mb-3 border-purple-200 bg-purple-50">
          <CardContent className="p-3">
            <div className="flex items-center gap-2">
              <Package className="h-5 w-5 text-purple-600 shrink-0" />
              <div>
                <p className="text-sm font-medium text-purple-900">Prebooked</p>
                {data.expectedReadyDate && (
                  <p className="text-xs text-purple-700">
                    Expected ready: {new Date(data.expectedReadyDate).toLocaleDateString("en-IN")}
                  </p>
                )}
                {data.prebookNotes && (
                  <p className="text-xs text-purple-600 mt-0.5">{data.prebookNotes}</p>
                )}
              </div>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Schedule Form */}
      {showSchedule && (
        <ScheduleForm
          data={data}
          deliveryId={deliveryId}
          templates={templates}
          initialZone={initialZone}
          onScheduled={(stockShort) => {
            setShowSchedule(false);
            onStockShort(stockShort);
            onRefetch();
          }}
          onCancel={() => setShowSchedule(false)}
          onConfirmation={onConfirmation}
        />
      )}

      {/* Handover Checklist */}
      {showHandover && (
        <HandoverChecklist
          data={data}
          type={showHandover}
          deliveryId={deliveryId}
          onConfirmed={() => {
            setShowHandover(null);
            onRefetch();
          }}
          onCancel={() => setShowHandover(null)}
          onConfirmation={onConfirmation}
        />
      )}

      {/* Dispatch Form */}
      {showDispatch && data.status === "SCHEDULED" && isOuts && (
        <DispatchForm
          data={data}
          deliveryId={deliveryId}
          onDispatched={() => {
            setShowDispatch(false);
            onRefetch();
          }}
          onCancel={() => setShowDispatch(false)}
          onError={onError}
          onStatusChange={onStatusChange}
        />
      )}

      {/* Action Buttons */}
      {(data.status === "PENDING" || data.status === "VERIFIED") && !showSchedule && !showHandover && (
        <div className="space-y-2">
          {/* Regardless of whether a phone exists: staff can type one in the customer card (B2). */}
          {!customerSaved ? (
            <p className="rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900 font-medium">
              Save the customer below to schedule or complete Gate Walk-Out.
            </p>
          ) : (
            <div className="grid grid-cols-2 gap-2">
              <button
                onClick={() => setShowSchedule(true)}
                className="border border-slate-200 bg-white hover:bg-slate-50 text-slate-900 py-2.5 min-h-[48px] rounded-xl text-sm font-semibold transition-colors cursor-pointer"
              >
                Schedule
              </button>
              <button
                onClick={() => {
                  if (!customerSaved) return;
                  router.push(`/deliveries/${deliveryId}/walkout`);
                }}
                className="bg-[#0F172A] hover:bg-slate-800 text-white py-2.5 min-h-[48px] rounded-xl text-sm font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
              >
                <span>Gate Walk-Out</span>
                <ArrowRight className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
          )}
        </div>
      )}

      {/* Inside Bangalore: SCHEDULED -> OUT_FOR_DELIVERY / Batch Dispatch (visible with clear gate checklist) */}
      {data.status === "SCHEDULED" && !isOuts && !showHandover && (
        <div className="space-y-2">
          {(blockedByApproval || !barcodeScanned) && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-medium text-amber-900 space-y-0.5">
              <p className="font-semibold">Before marking Out:</p>
              <p>{data.approved ? "✓" : "•"} Manager Approval</p>
              <p>{barcodeScanned ? "✓" : "•"} Scan Cycle Barcode (use scanner on this page)</p>
            </div>
          )}
          <div className="grid grid-cols-2 gap-2">
            <button
              onClick={() => handleStatusUpdate("OUT_FOR_DELIVERY")}
              disabled={actionLoading || blockedByApproval || !barcodeScanned}
              className="flex items-center justify-center gap-1.5 border border-slate-200 bg-white hover:bg-slate-50 text-slate-900 py-2.5 min-h-[48px] rounded-xl text-sm font-semibold disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer"
            >
              <Truck className="h-4 w-4 text-slate-500" />
              <span>Out Now</span>
            </button>
            <button
              onClick={() => router.push(`/deliveries/dispatch?select=${encodeURIComponent(deliveryId)}`)}
              disabled={actionLoading || blockedByApproval || !barcodeScanned}
              className="flex items-center justify-center gap-1.5 bg-[#0F172A] hover:bg-slate-800 text-white py-2.5 min-h-[48px] rounded-xl text-sm font-semibold disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer"
            >
              <span>Van Batch</span>
              <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        </div>
      )}

      {/* Outstation: SCHEDULED -> PACKED, plus Dispatch (visible with clear gate checklist) */}
      {data.status === "SCHEDULED" && isOuts && !showDispatch && (
        <div className="space-y-2">
          {(blockedByApproval || !barcodeScanned) && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-medium text-amber-900 space-y-0.5">
              <p className="font-semibold">Before Dispatch:</p>
              <p>{data.approved ? "✓" : "•"} Manager Approval</p>
              <p>{barcodeScanned ? "✓" : "•"} Scan Cycle Barcode (use scanner on this page)</p>
            </div>
          )}
          <div className="grid grid-cols-2 gap-2">
            <button
              onClick={() => handleStatusUpdate("PACKED")}
              disabled={actionLoading || blockedByApproval || !barcodeScanned}
              className="flex items-center justify-center gap-1.5 border border-slate-200 bg-white hover:bg-slate-50 text-slate-900 py-2.5 min-h-[48px] rounded-xl text-sm font-semibold disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer"
            >
              <Package className="h-4 w-4 text-slate-500" />
              <span>Mark Packed</span>
            </button>
            <button
              onClick={() => setShowDispatch(true)}
              disabled={actionLoading || blockedByApproval || !barcodeScanned}
              className="flex items-center justify-center gap-1.5 bg-[#0F172A] hover:bg-slate-800 text-white py-2.5 min-h-[48px] rounded-xl text-sm font-semibold disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer"
            >
              <Truck className="h-4 w-4" />
              <span>Dispatch</span>
            </button>
          </div>
        </div>
      )}

      {/* Outstation: SCHEDULED -> PACKED when dispatch form open */}
      {data.status === "SCHEDULED" && isOuts && showDispatch && (
        <button
          onClick={() => handleStatusUpdate("PACKED")}
          disabled={actionLoading || blockedByApproval || !barcodeScanned}
          className="w-full flex items-center justify-center gap-2 border border-slate-200 bg-white hover:bg-slate-50 text-slate-900 py-2.5 min-h-[44px] rounded-xl text-sm font-semibold disabled:opacity-45 disabled:cursor-not-allowed"
        >
          <Package className="h-4 w-4 text-slate-500" /> Mark Packed
        </button>
      )}

      {/* Outstation: PACKED -> Inline Courier + AWB Tracking -> SHIPPED (R8: no window.prompt()) */}
      {data.status === "PACKED" && (
        <div className="space-y-3 rounded-xl border border-slate-200 bg-white p-4">
          <div className="flex items-center justify-between gap-2">
            <p className="text-sm font-bold text-slate-900">Dispatch Tracking</p>
            <span className="rounded bg-slate-100 px-2 py-0.5 text-[11px] font-bold uppercase tracking-wider text-slate-600">
              {isOuts ? "Outstation" : "Packed"}
            </span>
          </div>
          {isOuts && (
            <div className="space-y-2.5">
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1" htmlFor="inline-courier-input">
                  Courier / Transport (Delhivery / VRL)
                </label>
                <input
                  id="inline-courier-input"
                  type="text"
                  value={inlineCourierName}
                  onChange={(e) => setInlineCourierName(e.target.value)}
                  placeholder="Delhivery Surface, VRL..."
                  className="w-full min-h-[48px] rounded-xl border border-slate-200 bg-white px-3.5 text-sm text-slate-900 placeholder:text-slate-400 focus-ring"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1" htmlFor="inline-awb-input">
                  AWB / LR Number (Required)
                </label>
                <div className="relative">
                  <input
                    id="inline-awb-input"
                    type="text"
                    value={inlineTrackingNo}
                    onChange={(e) => setInlineTrackingNo(e.target.value)}
                    placeholder="DLV99482011"
                    className="w-full min-h-[48px] rounded-xl border border-slate-200 bg-white pl-3.5 pr-11 font-mono text-sm text-slate-900 placeholder:text-slate-400 focus-ring"
                  />
                  {inlineTrackingNo.trim() && (
                    <CopyAwbButton text={inlineTrackingNo.trim()} />
                  )}
                </div>
              </div>
            </div>
          )}
          <button
            onClick={() => {
              if (isOuts) {
                if (!inlineTrackingNo.trim()) {
                  onError("Enter the Courier AWB / Tracking Number before marking Shipped.");
                  return;
                }
                void handleStatusUpdate("SHIPPED", {
                  courierTrackingNo: inlineTrackingNo.trim(),
                  ...(inlineCourierName.trim() ? { courierName: inlineCourierName.trim() } : {}),
                });
              } else {
                void handleStatusUpdate("SHIPPED");
              }
            }}
            disabled={actionLoading || blockedByApproval || !barcodeScanned || (isOuts && !inlineTrackingNo.trim())}
            className="w-full flex items-center justify-center gap-2 bg-[#0F172A] hover:bg-slate-800 text-white py-2.5 min-h-[48px] rounded-xl text-sm font-semibold disabled:opacity-45 disabled:cursor-not-allowed transition-colors cursor-pointer"
          >
            <span>
              {blockedByApproval
                ? "Mark Shipped (Needs Approval)"
                : !barcodeScanned
                  ? "Mark Shipped (Scan Cycle Barcode First)"
                  : "Mark Shipped"}
            </span>
            <ArrowRight className="h-4 w-4" aria-hidden="true" />
          </button>
          <button
            onClick={() => handleStatusUpdate("VERIFIED")}
            disabled={actionLoading}
            className="w-full flex items-center justify-center gap-2 border border-slate-200 bg-white hover:bg-slate-50 text-slate-600 py-2 min-h-[44px] rounded-xl text-xs font-semibold disabled:opacity-50"
          >
            Cancel Pack (Return to Verified)
          </button>
        </div>
      )}

      {/* Outstation: SHIPPED -> IN_TRANSIT */}
      {data.status === "SHIPPED" && (
        <button
          onClick={() => handleStatusUpdate("IN_TRANSIT")}
          disabled={actionLoading}
          className="w-full flex items-center justify-center gap-2 bg-[#0F172A] hover:bg-slate-800 text-white py-2.5 min-h-[48px] rounded-xl text-sm font-semibold disabled:opacity-50"
        >
          <Truck className="h-4 w-4" /> Mark In Transit
        </button>
      )}

      {/* Outstation: IN_TRANSIT -> DELIVERED */}
      {data.status === "IN_TRANSIT" && !showHandover && (
        <button
          onClick={() => setShowHandover("DELIVERED")}
          disabled={actionLoading}
          className="w-full flex items-center justify-center gap-2 bg-emerald-600 hover:bg-emerald-700 text-white py-2.5 min-h-[48px] rounded-xl text-sm font-semibold disabled:opacity-50"
        >
          <CheckCircle2 className="h-4 w-4" /> Mark Delivered
        </button>
      )}

      {/* OUT_FOR_DELIVERY -> DELIVERED */}
      {data.status === "OUT_FOR_DELIVERY" && !showHandover && (
        <button
          onClick={() => setShowHandover("DELIVERED")}
          disabled={actionLoading}
          className="w-full flex items-center justify-center gap-2 bg-emerald-600 hover:bg-emerald-700 text-white py-2.5 min-h-[48px] rounded-xl text-sm font-semibold disabled:opacity-50"
        >
          <CheckCircle2 className="h-4 w-4" /> Mark Delivered
        </button>
      )}

      {/* Service Invoice Section */}
      <ServiceInvoiceSection
        data={data}
        deliveryId={deliveryId}
        onMarked={onRefetch}
      />

      {/* FLAGGED -> Resolve */}
      {data.status === "FLAGGED" && (
        <button
          onClick={() => handleStatusUpdate("PENDING")}
          disabled={actionLoading}
          className="w-full bg-[#0F172A] hover:bg-slate-800 text-white py-2.5 min-h-[48px] rounded-xl text-sm font-semibold transition-colors disabled:opacity-50"
        >
          Resolve Flag
        </button>
      )}

      {/* PREBOOKED -> VERIFIED (cycle is now available) */}
      {data.status === "PREBOOKED" && (
        <button
          onClick={() => handleStatusUpdate("VERIFIED")}
          disabled={actionLoading}
          className="w-full bg-[#0F172A] hover:bg-slate-800 text-white py-2.5 min-h-[48px] rounded-xl text-sm font-semibold disabled:opacity-50"
        >
          Mark Ready (Cycle Available)
        </button>
      )}

      {/* Delivered banner */}
      {data.status === "DELIVERED" && (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 p-4 text-center space-y-1">
          <CheckCircle2 className="h-6 w-6 text-emerald-600 mx-auto" />
          <p className="text-sm font-bold text-emerald-950">Delivered</p>
          {data.deliveredAt && (
            <p className="text-xs text-emerald-700 tabular-nums">
              {new Date(data.deliveredAt).toLocaleString("en-IN")}
            </p>
          )}
        </div>
      )}

      {/* Walk-out banner */}
      {data.status === "WALK_OUT" && (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 p-4 text-center space-y-1">
          <CheckCircle2 className="h-6 w-6 text-emerald-600 mx-auto" />
          <p className="text-sm font-bold text-emerald-950">Walk-out Complete</p>
          <p className="text-xs text-emerald-700">Customer took the cycle. Stock deducted.</p>
        </div>
      )}
    </div>
  );
}

function CopyAwbButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };
  return (
    <button
      type="button"
      onClick={copy}
      aria-label="Copy AWB number"
      className="absolute right-2 top-1/2 -translate-y-1/2 inline-flex h-8 w-8 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-900"
    >
      {copied ? <Check className="h-4 w-4 text-emerald-600" /> : <Copy className="h-4 w-4" />}
    </button>
  );
}

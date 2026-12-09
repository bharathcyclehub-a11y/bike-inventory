"use client";

import { useState, useEffect, useCallback } from "react";
import {
  FileText, RotateCcw, Truck,
  Plus, Save, ArrowRight,
} from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { apiTry } from "@/lib/api-client";
import type { DeliveryData } from "./types";
import type {
  DeliveryEWayBillState,
  SalesReturnRecord,
  ReversePickupState,
  ReversePickupStage,
} from "@/app/api/deliveries/[id]/outward-ops/route";

interface OutwardOpsResponse {
  eWayBill: DeliveryEWayBillState;
  salesReturns: SalesReturnRecord[];
  reversePickup: ReversePickupState;
}

const REVERSE_STAGES: Array<{ key: ReversePickupStage; label: string }> = [
  { key: "REQUESTED", label: "1. Requested" },
  { key: "SCHEDULED", label: "2. Scheduled" },
  { key: "PICKED_UP", label: "3. Picked Up" },
  { key: "RECEIVED_AT_STORE", label: "4. Rcvd at Store" },
];

export function OutwardComplianceCard({
  delivery,
  onDeliveryRefresh,
}: {
  delivery: DeliveryData;
  onDeliveryRefresh: () => void;
}) {
  const [ops, setOps] = useState<OutwardOpsResponse | null>(null);
  const [activePanel, setActivePanel] = useState<"eway" | "returns" | "reverse">("eway");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  // E-Way Bill form state (INV-071)
  const [ewbNo, setEwbNo] = useState("");
  const [ewbDate, setEwbDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [ewbTransporter, setEwbTransporter] = useState("");
  const [ewbVehicle, setEwbVehicle] = useState("");
  const [ewbRequired, setEwbRequired] = useState(false);

  // Sales Return form state (INV-087)
  const [retSku, setRetSku] = useState("");
  const [retQty, setRetQty] = useState("1");
  const [retReason, setRetReason] = useState("Customer size/model exchange request");
  const [retStockDisp, setRetStockDisp] =
    useState<SalesReturnRecord["stockDisposition"]>("RESTOCK_TO_FLOOR");
  const [retFinDisp, setRetFinDisp] =
    useState<SalesReturnRecord["financialDisposition"]>("CREDIT_NOTE");
  const [retRef, setRetRef] = useState("");
  const [retUnitCode, setRetUnitCode] = useState("");

  // Reverse Pickup form state (INV-057)
  const [rpTrigger, setRpTrigger] = useState("Post-delivery exchange / warranty pickup");
  const [rpOwner, setRpOwner] = useState("Dispatch Desk (BCH Hub)");
  const [rpDate, setRpDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [rpDriver, setRpDriver] = useState("Ramesh (BCH Tempo)");
  const [rpPhone, setRpPhone] = useState("9845012345");
  const [rpNote, setRpNote] = useState("");

  const loadOps = useCallback(() => {
    apiTry<OutwardOpsResponse>(`/api/deliveries/${delivery.id}/outward-ops`).then(
      ({ data }) => {
        if (!data) return;
        setOps(data);
        setEwbNo(data.eWayBill.eWayBillNo ?? "");
        setEwbDate(data.eWayBill.eWayBillDate ?? new Date().toISOString().slice(0, 10));
        setEwbTransporter(data.eWayBill.transporterName ?? delivery.courierName ?? "");
        setEwbVehicle(data.eWayBill.vehicleNo ?? delivery.vehicleNo ?? "");
        setEwbRequired(data.eWayBill.eWayBillRequired);

        if (data.reversePickup.triggerReason) setRpTrigger(data.reversePickup.triggerReason);
        if (data.reversePickup.ownerName) setRpOwner(data.reversePickup.ownerName);
        if (data.reversePickup.scheduledDate) setRpDate(data.reversePickup.scheduledDate);
        if (data.reversePickup.driverName) setRpDriver(data.reversePickup.driverName);
        if (data.reversePickup.driverPhone) setRpPhone(data.reversePickup.driverPhone);
        if (data.reversePickup.conditionNote) setRpNote(data.reversePickup.conditionNote);
      }
    );
  }, [delivery.id, delivery.courierName, delivery.vehicleNo]);

  useEffect(() => {
    loadOps();
  }, [loadOps]);

  useEffect(() => {
    if (!retSku && delivery.lineItems && delivery.lineItems.length > 0) {
      setRetSku(delivery.lineItems[0].sku);
    }
  }, [delivery.lineItems, retSku]);

  const handleSaveEwb = async () => {
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      const { error } = await apiTry(`/api/deliveries/${delivery.id}/outward-ops`, {
        method: "POST",
        json: {
          action: "save_eway_bill",
          eWayBillRequired: ewbRequired,
          eWayBillNo: ewbNo,
          eWayBillDate: ewbDate,
          transporterName: ewbTransporter,
          vehicleNo: ewbVehicle,
        },
      });
      if (error) setErr(error);
      else {
        setMsg("E-Way Bill status saved.");
        loadOps();
        onDeliveryRefresh();
      }
    } finally {
      setBusy(false);
    }
  };

  const handleRecordReturn = async () => {
    const selectedLine = (delivery.lineItems ?? []).find((l) => l.sku === retSku);
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      const { error } = await apiTry(`/api/deliveries/${delivery.id}/outward-ops`, {
        method: "POST",
        json: {
          action: "record_sales_return",
          sku: retSku,
          itemName: selectedLine?.name ?? retSku,
          quantity: Number(retQty) || 1,
          reason: retReason,
          stockDisposition: retStockDisp,
          financialDisposition: retFinDisp,
          creditOrRefundRef: retRef || `CN-${delivery.invoiceNo}`,
          unitCode: retUnitCode || undefined,
        },
      });
      if (error) setErr(error);
      else {
        setMsg("Customer sales return recorded and linked to invoice.");
        loadOps();
        onDeliveryRefresh();
      }
    } finally {
      setBusy(false);
    }
  };

  const handleAdvanceReversePickup = async (nextStage: ReversePickupStage) => {
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      const { error } = await apiTry(`/api/deliveries/${delivery.id}/outward-ops`, {
        method: "POST",
        json: {
          action: "update_reverse_pickup",
          stage: nextStage,
          triggerReason: rpTrigger,
          ownerName: rpOwner,
          scheduledDate: rpDate,
          driverName: rpDriver,
          driverPhone: rpPhone,
          vehicleNo: ewbVehicle || delivery.vehicleNo || "KA-01-AB-4421",
          conditionNote:
            rpNote ||
            (nextStage === "RECEIVED_AT_STORE"
              ? "Cycle received at BCH store; frame & battery inspected."
              : undefined),
        },
      });
      if (error) setErr(error);
      else {
        setMsg(`Reverse pickup moved to ${nextStage.replace(/_/g, " ")}.`);
        loadOps();
        onDeliveryRefresh();
      }
    } finally {
      setBusy(false);
    }
  };

  const ewb = ops?.eWayBill;
  const returns = ops?.salesReturns ?? [];
  const rp = ops?.reversePickup;

  return (
    <Card className="mb-1 border-slate-300 shadow-xs">
      <CardContent className="p-3 space-y-2.5">
        {/* 3-Tab Segmented Switcher */}
        <div className="grid grid-cols-3 gap-1 bg-slate-100 p-1 rounded-lg text-xs font-semibold">
          <button
            type="button"
            onClick={() => setActivePanel("eway")}
            className={`py-1.5 px-2 rounded-md flex items-center justify-center gap-1 whitespace-nowrap transition-colors ${
              activePanel === "eway"
                ? "bg-white text-slate-900 shadow-sm"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            <FileText className="h-3.5 w-3.5 shrink-0" />
            <span>E-Way</span>
            {ewb?.status === "RESOLVED" ? (
              <span className="h-2 w-2 rounded-full bg-emerald-500 shrink-0" />
            ) : ewb?.status === "REQUIRED_UNRESOLVED" ? (
              <span className="h-2 w-2 rounded-full bg-amber-500 shrink-0" />
            ) : null}
          </button>

          <button
            type="button"
            onClick={() => setActivePanel("returns")}
            className={`py-1.5 px-2 rounded-md flex items-center justify-center gap-1 whitespace-nowrap transition-colors ${
              activePanel === "returns"
                ? "bg-white text-slate-900 shadow-sm"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            <RotateCcw className="h-3.5 w-3.5 shrink-0" />
            <span>Returns ({returns.length})</span>
          </button>

          <button
            type="button"
            onClick={() => setActivePanel("reverse")}
            className={`py-1.5 px-2 rounded-md flex items-center justify-center gap-1 whitespace-nowrap transition-colors ${
              activePanel === "reverse"
                ? "bg-white text-slate-900 shadow-sm"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            <Truck className="h-3.5 w-3.5 shrink-0" />
            <span>Pickup</span>
            {rp?.stage && rp.stage !== "NONE" ? (
              <span className="h-2 w-2 rounded-full bg-blue-500 shrink-0" />
            ) : null}
          </button>
        </div>

        {err && (
          <div className="rounded-lg border border-red-200 bg-red-50 p-2 text-xs text-red-700">
            {err}
          </div>
        )}
        {msg && (
          <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-2 text-xs text-emerald-800">
            {msg}
          </div>
        )}

        {/* PANEL 1: E-WAY BILL (INV-071) */}
        {activePanel === "eway" && (
          <div className="space-y-2.5 pt-0.5">
            <div className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-2">
              <div className="min-w-0">
                {ewb?.status === "RESOLVED" ? (
                  <Badge variant="success" className="text-[10px]">
                    Linked · {ewb.eWayBillNo}
                  </Badge>
                ) : ewb?.status === "REQUIRED_UNRESOLVED" || ewbRequired ? (
                  <Badge variant="warning" className="text-[10px]">
                    Required (Pending)
                  </Badge>
                ) : (
                  <Badge variant="default" className="text-[10px]">
                    Optional (&lt; ₹50k)
                  </Badge>
                )}
              </div>
              <label className="flex items-center gap-1.5 text-xs font-medium text-slate-700 cursor-pointer shrink-0 whitespace-nowrap">
                <input
                  type="checkbox"
                  checked={ewbRequired}
                  onChange={(e) => setEwbRequired(e.target.checked)}
                  className="rounded border-slate-300"
                />
                Required
              </label>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="text-[11px] text-slate-500">E-Way Bill No.</label>
                <Input
                  value={ewbNo}
                  onChange={(e) => setEwbNo(e.target.value)}
                  placeholder="12-digit number"
                  className="font-mono text-xs tabular-nums"
                />
              </div>
              <div>
                <label className="text-[11px] text-slate-500">Date</label>
                <Input
                  type="date"
                  value={ewbDate}
                  onChange={(e) => setEwbDate(e.target.value)}
                  className="text-xs tabular-nums"
                />
              </div>
              <div>
                <label className="text-[11px] text-slate-500">Transporter</label>
                <Input
                  value={ewbTransporter}
                  onChange={(e) => setEwbTransporter(e.target.value)}
                  placeholder="VRL / BCH Tempo"
                  className="text-xs"
                />
              </div>
              <div>
                <label className="text-[11px] text-slate-500">Vehicle No.</label>
                <Input
                  value={ewbVehicle}
                  onChange={(e) => setEwbVehicle(e.target.value.toUpperCase())}
                  placeholder="KA-01-AB-4421"
                  className="font-mono text-xs uppercase"
                />
              </div>
            </div>

            <Button
              size="sm"
              onClick={handleSaveEwb}
              disabled={busy}
              className="w-full h-10 bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold"
            >
              <Save className="h-3.5 w-3.5 mr-1.5" />
              Save E-Way Bill
            </Button>
          </div>
        )}

        {/* PANEL 2: CUSTOMER SALES RETURNS (INV-087) */}
        {activePanel === "returns" && (
          <div className="space-y-3 pt-1">
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-2.5 space-y-2">
              <p className="text-xs font-semibold text-slate-800">
                Record Customer Sales Return (Linked to {delivery.invoiceNo})
              </p>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <div className="sm:col-span-2">
                  <label className="text-[11px] text-slate-500">Invoice Item</label>
                  <select
                    value={retSku}
                    onChange={(e) => setRetSku(e.target.value)}
                    className="w-full py-1.5 px-2 rounded-md border border-slate-300 bg-white text-xs"
                  >
                    {(delivery.lineItems ?? []).map((li, idx) => (
                      <option key={`${li.sku}-${idx}`} value={li.sku}>
                        {li.name} ({li.sku}) — Sold Qty: {li.quantity}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="text-[11px] text-slate-500">Return Qty</label>
                  <Input
                    type="number"
                    min={1}
                    value={retQty}
                    onChange={(e) => setRetQty(e.target.value)}
                    className="text-xs tabular-nums"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <div>
                  <label className="text-[11px] text-slate-500">Approved Stock Disposition</label>
                  <select
                    value={retStockDisp}
                    onChange={(e) =>
                      setRetStockDisp(e.target.value as SalesReturnRecord["stockDisposition"])
                    }
                    className="w-full py-1.5 px-2 rounded-md border border-slate-300 bg-white text-xs"
                  >
                    <option value="RESTOCK_TO_FLOOR">Restock Good to Floor (+Stock INWARD)</option>
                    <option value="DAMAGED_QUARANTINE">Damaged Quarantine (No Sellable Stock Add)</option>
                    <option value="VENDOR_WARRANTY">Hold for Vendor Warranty Claim</option>
                    <option value="NON_STOCK_SERVICE">Non-Stock / Service Adjustment</option>
                  </select>
                </div>
                <div>
                  <label className="text-[11px] text-slate-500">Refund / Credit Disposition</label>
                  <select
                    value={retFinDisp}
                    onChange={(e) =>
                      setRetFinDisp(e.target.value as SalesReturnRecord["financialDisposition"])
                    }
                    className="w-full py-1.5 px-2 rounded-md border border-slate-300 bg-white text-xs"
                  >
                    <option value="CREDIT_NOTE">Issue Customer Credit Note</option>
                    <option value="EXCHANGE_REPLACEMENT">Exchange Towards Replacement Model</option>
                    <option value="REFUND_ISSUED">Bank / UPI Refund</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <div>
                  <label className="text-[11px] text-slate-500">Return Reason</label>
                  <Input
                    value={retReason}
                    onChange={(e) => setRetReason(e.target.value)}
                    placeholder="Reason for return..."
                    className="text-xs"
                  />
                </div>
                <div>
                  <label className="text-[11px] text-slate-500">
                    Returned Cycle Barcode (Optional)
                  </label>
                  <Input
                    value={retUnitCode}
                    onChange={(e) => setRetUnitCode(e.target.value)}
                    placeholder="e.g. C20-2282-1"
                    className="text-xs font-mono"
                  />
                </div>
                <div>
                  <label className="text-[11px] text-slate-500">
                    Credit Note / Refund Ref (Optional)
                  </label>
                  <Input
                    value={retRef}
                    onChange={(e) => setRetRef(e.target.value)}
                    placeholder={`CN-${delivery.invoiceNo}`}
                    className="text-xs font-mono"
                  />
                </div>
              </div>

              <Button
                size="sm"
                onClick={handleRecordReturn}
                disabled={busy}
                className="w-full bg-blue-600 hover:bg-blue-700 text-white text-xs"
              >
                <Plus className="h-3.5 w-3.5 mr-1.5" />
                Record Return & Apply Disposition
              </Button>
            </div>

            {returns.length > 0 && (
              <div className="space-y-1.5">
                <p className="text-xs font-semibold text-slate-700">
                  Linked Returns on Invoice {delivery.invoiceNo}
                </p>
                {returns.map((r) => (
                  <div
                    key={r.id}
                    className="rounded-lg border border-emerald-200 bg-emerald-50/50 p-2.5 text-xs space-y-1"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-bold text-slate-900">
                        {r.itemName} ({r.sku}) × {r.quantity}
                      </span>
                      <Badge variant="success" className="text-[10px]">
                        {r.stockDisposition.replace(/_/g, " ")}
                      </Badge>
                    </div>
                    <p className="text-[11px] text-slate-600">
                      Reason: {r.reason} · Settlement:{" "}
                      <strong>{r.financialDisposition.replace(/_/g, " ")}</strong>{" "}
                      {r.creditOrRefundRef ? `(${r.creditOrRefundRef})` : ""}
                    </p>
                    <p className="text-[10px] text-slate-500 tabular-nums">
                      {r.stockAdjusted
                        ? `Floor stock incremented (+${r.quantity}) · Ref: RET-${r.invoiceNo}-${r.sku}`
                        : "Quarantine / Non-sellable disposition (0 sellable stock inflation)"}{" "}
                      · By {r.recordedBy}
                    </p>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* PANEL 3: REVERSE PICKUP (INV-057) */}
        {activePanel === "reverse" && (
          <div className="space-y-3 pt-1">
            {/* 4-Stage Stepper */}
            <div className="grid grid-cols-4 gap-1">
              {REVERSE_STAGES.map((st, idx) => {
                const currentIdx = REVERSE_STAGES.findIndex((s) => s.key === rp?.stage);
                const done = currentIdx >= idx && currentIdx !== -1;
                const active = rp?.stage === st.key;
                return (
                  <div
                    key={st.key}
                    className={`rounded-md border px-2 py-1.5 text-center text-[10px] font-semibold ${
                      active
                        ? "border-blue-600 bg-blue-600 text-white"
                        : done
                        ? "border-emerald-300 bg-emerald-50 text-emerald-800"
                        : "border-slate-200 bg-slate-50 text-slate-500"
                    }`}
                  >
                    {st.label}
                  </div>
                );
              })}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <div>
                <label className="text-[11px] text-slate-500">Reverse Pickup Trigger</label>
                <Input
                  value={rpTrigger}
                  onChange={(e) => setRpTrigger(e.target.value)}
                  placeholder="e.g. Warranty repair / Customer return pickup"
                  className="text-xs"
                />
              </div>
              <div>
                <label className="text-[11px] text-slate-500">Assigned Owner</label>
                <Input
                  value={rpOwner}
                  onChange={(e) => setRpOwner(e.target.value)}
                  placeholder="e.g. Dispatch Desk (BCH Hub)"
                  className="text-xs"
                />
              </div>
              <div>
                <label className="text-[11px] text-slate-500">Pickup Driver / Courier</label>
                <Input
                  value={rpDriver}
                  onChange={(e) => setRpDriver(e.target.value)}
                  placeholder="Driver name"
                  className="text-xs"
                />
              </div>
              <div>
                <label className="text-[11px] text-slate-500">Scheduled Pickup Date</label>
                <Input
                  type="date"
                  value={rpDate}
                  onChange={(e) => setRpDate(e.target.value)}
                  className="text-xs tabular-nums"
                />
              </div>
              <div className="sm:col-span-2">
                <label className="text-[11px] text-slate-500">
                  Condition / Handover Note on Pickup
                </label>
                <Input
                  value={rpNote}
                  onChange={(e) => setRpNote(e.target.value)}
                  placeholder="e.g. Picked up with charger & keys; received at BCH Hub floor"
                  className="text-xs"
                />
              </div>
            </div>

            <div className="flex flex-wrap gap-1.5">
              {REVERSE_STAGES.map((st) => (
                <button
                  key={st.key}
                  type="button"
                  disabled={busy}
                  onClick={() => handleAdvanceReversePickup(st.key)}
                  className={`flex-1 min-w-[110px] py-2 px-2.5 rounded-lg border text-xs font-semibold flex items-center justify-center gap-1 transition-colors ${
                    rp?.stage === st.key
                      ? "border-[#185ad8] bg-[#edf4ff] text-[#14243b]"
                      : "border-[#185ad8] bg-[#185ad8] text-white hover:bg-[#1047b3]"
                  }`}
                >
                  <ArrowRight className="h-3 w-3" />
                  {st.label}
                </button>
              ))}
            </div>

            {rp?.history && rp.history.length > 0 && (
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-2 space-y-1 text-[11px]">
                <p className="font-semibold text-slate-700">Reverse Pickup Audit Trail:</p>
                {rp.history.map((h, i) => (
                  <p key={i} className="text-slate-600 tabular-nums">
                    • <strong>{h.stage.replace(/_/g, " ")}</strong> — {h.summary} ({h.by})
                  </p>
                ))}
              </div>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

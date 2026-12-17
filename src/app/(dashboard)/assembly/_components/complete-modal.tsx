"use client";

import { useEffect, useRef, useState } from "react";
import { AlertTriangle, Camera, CheckCircle, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { InlineBarcodeInput } from "@/components/scanner/inline-barcode-input";
import { apiTry } from "@/lib/api-client";
import { createLogger } from "@/lib/logger";
import { FINAL_QC_CHECKLIST, type FinalQcChecklistPayload } from "@/lib/units/qc-checklist";
import type { AssemblyTask, Bin } from "./types";

const log = createLogger("assembly:complete-modal");

interface CompleteModalProps {
  task: AssemblyTask;
  initialScannedCode?: string;
  onClose: () => void;
  onCompleted: (unitCode: string) => void;
}

/** Finish Assembly / Display Prep (Pedal Fixing) / Final QC (6-point checklist). */
export function CompleteModal({ task, initialScannedCode, onClose, onCompleted }: CompleteModalProps) {
  const activity = task.activityType ?? "ASSEMBLY";
  const isFinalQc = activity === "FINAL_QC";
  const isDisplayPrep = activity === "DISPLAY_PREP";
  const isSimpleAssembly = !isFinalQc && !isDisplayPrep;
  const prodName = task.unit.product.name.toLowerCase();
  const catName = task.unit.product.category.name.toLowerCase();
  const [isEcycle, setIsEcycle] = useState(
    catName.includes("e-cycle") || catName.includes("electric") || prodName.includes("emotorad")
  );
  const [qcChecklist, setQcChecklist] = useState<FinalQcChecklistPayload>({
    brakes: false,
    gears_drivetrain: false,
    stem_handlebar_axles: false,
    tyres_wheels: false,
    bell_stand_accessories: false,
    ecycle_power: false,
  });
  const [qcFailMode, setQcFailMode] = useState(false);
  const [evidencePending, setEvidencePending] = useState(false);
  const [scannedCode, setScannedCode] = useState(initialScannedCode ?? "");
  const [photoDataUrl, setPhotoDataUrl] = useState<string>("");
  const [frameNumber, setFrameNumber] = useState<string>("");
  const [destinationBinId, setDestinationBinId] = useState<string>("");
  const [availableBins, setAvailableBins] = useState<Bin[]>([]);
  const [completing, setCompleting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string>("");
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (initialScannedCode) {
      setScannedCode(initialScannedCode);
    }
  }, [initialScannedCode]);

  // Load the warehouse's bins only for workflows that choose a destination bin.
  useEffect(() => {
    if (isSimpleAssembly) return;
    let cancelled = false;
    (async () => {
      const { data, error } = await apiTry<Bin[]>(`/api/bins?warehouseId=${encodeURIComponent(task.warehouse.id)}`);
      if (cancelled) return;
      if (error) {
        // Without `bins.view` the list is empty and the build stays in the assembly area.
        log.warn("bins load failed", { warehouseId: task.warehouse.id, message: error });
        return;
      }
      setAvailableBins(data ?? []);
    })();
    return () => {
      cancelled = true;
    };
  }, [isSimpleAssembly, task.warehouse.id]);

  function handlePhotoCapture(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      setPhotoDataUrl(reader.result as string);
      setErrorMsg("");
    };
    reader.onerror = () => log.warn("photo read failed", { taskId: task.id });
    reader.readAsDataURL(file);
  }

  async function submitCompletion(rawCode: string): Promise<boolean> {
    if (completing) return false;
    const cleaned = rawCode.trim();
    if (!cleaned) {
      setErrorMsg(`Scan or enter the barcode for ${task.unit.unitCode} to confirm completion.`);
      return false;
    }
    if (isFinalQc && qcFailMode && !photoDataUrl.trim() && !evidencePending) {
      setErrorMsg("A defect photo (or Evidence Pending) is required when Final QC fails.");
      return false;
    }
    setCompleting(true);
    setErrorMsg("");
    const { error, status } = await apiTry(`/api/assembly/tasks/${task.id}/complete`, {
      method: "POST",
      json: {
        scannedCode: cleaned,
        photoUrl: photoDataUrl || undefined,
        evidencePending: qcFailMode ? evidencePending : undefined,
        destinationBinId: !isSimpleAssembly ? destinationBinId || undefined : undefined,
        frameNumber: !isSimpleAssembly ? frameNumber.trim() || undefined : undefined,
        ...(isFinalQc
          ? {
              qcChecklist,
              qcPassed: !qcFailMode,
              isEcycle,
            }
          : {}),
      },
    });
    setCompleting(false);
    if (error) {
      log.error("complete failed", { taskId: task.id, status });
      setErrorMsg(error);
      return false;
    }
    onCompleted(task.unit.unitCode);
    return true;
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs">
      <div className="max-h-[92vh] w-full max-w-md overflow-y-auto rounded-2xl bg-white p-5 shadow-xl">
        <div className="flex items-center justify-between">
          <h3 className="flex items-center gap-1.5 text-sm font-bold text-slate-900">
            <CheckCircle className="h-4 w-4 text-emerald-600" />
            {isFinalQc
              ? "Final QC (6-Point Safety Check)"
              : isDisplayPrep
                ? "Complete Display Prep (Pedal Fixing)"
                : "Complete Assembly"}
          </h3>
          <button type="button" onClick={onClose} aria-label="Close" className="text-slate-400 hover:text-slate-600">
            <X className="h-4 w-4" />
          </button>
        </div>
        <p className="mt-1 text-xs text-slate-500">
          Unit <strong className="font-mono text-slate-900">{task.unit.unitCode}</strong> · {task.unit.product.name}
        </p>
        {isDisplayPrep && (
          <p className="mt-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-[11px] text-slate-600">
            Pedal fixing only — Store Staff will scan this bike into a Showroom Display Bin afterward.
          </p>
        )}

        {isSimpleAssembly ? (
          <div className="mt-4 space-y-3 text-xs">
            <div className="rounded-lg border border-emerald-200 bg-emerald-50/70 px-3 py-2 text-[11px] font-medium text-emerald-900">
              Scan cycle barcode below to complete and keep in{" "}
              <span className="font-bold">
                {task.unit.bin ? `${task.unit.bin.code} (${task.unit.bin.name})` : "Assembly Bin"}
              </span>
              .
            </div>
            <InlineBarcodeInput
              autoOpenCamera
              continuous
              autoFocus
              emptySubmitOpensCamera
              loading={completing}
              buttonLabel="Complete"
              placeholder={`Scan ${task.unit.unitCode}...`}
              onScan={submitCompletion}
            />
            {errorMsg && (
              <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-2.5 text-xs text-red-700">
                {errorMsg}
              </div>
            )}
            <div className="flex justify-end pt-1">
              <Button size="sm" type="button" variant="outline" onClick={onClose} disabled={completing} className="min-h-[44px]">
                Cancel
              </Button>
            </div>
          </div>
        ) : (
        <div className="mt-4 space-y-3.5 text-xs">
          <div className="space-y-2">
            <label className="block font-semibold text-slate-700">
              1. Scan Unit Barcode to Complete (Required: <span className="font-mono">{task.unit.unitCode}</span>)
            </label>
            <InlineBarcodeInput
              autoFocus
              autoOpenCamera
              continuous
              emptySubmitOpensCamera
              buttonLabel="Verify"
              loading={completing}
              placeholder={`Scan ${task.unit.unitCode}...`}
              onInputChange={(val) => {
                setScannedCode(val);
                setErrorMsg("");
              }}
              onScan={(code) => {
                setScannedCode(code.trim());
                setErrorMsg("");
                return true;
              }}
            />
            {scannedCode.trim() && (
              <div className="flex items-center justify-between gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-900">
                <span className="flex items-center gap-1.5 font-medium">
                  <CheckCircle className="h-3.5 w-3.5 text-emerald-600 shrink-0" aria-hidden="true" />
                  <span>
                    Barcode captured: <strong className="font-mono">{scannedCode.trim()}</strong>
                  </span>
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setScannedCode("");
                    setErrorMsg("");
                  }}
                  className="text-[11px] font-semibold text-emerald-800 underline cursor-pointer shrink-0"
                >
                  Clear
                </button>
              </div>
            )}
          </div>
          {isFinalQc && (
            <div className="space-y-2 rounded-xl border border-slate-200 bg-slate-50 p-3">
              <div className="flex items-center justify-between">
                <span className="font-bold text-slate-800">6-Point Final QC Checklist</span>
                <label className="flex items-center gap-1.5 text-[11px] font-medium text-slate-600">
                  <input
                    type="checkbox"
                    checked={isEcycle}
                    onChange={(e) => setIsEcycle(e.target.checked)}
                    className="h-3.5 w-3.5 rounded"
                  />
                  E-cycle
                </label>
              </div>
              {FINAL_QC_CHECKLIST.map((item, idx) => {
                const disabled = !item.requiredForAll && !isEcycle;
                const checked = Boolean(qcChecklist[item.key]);
                return (
                  <label
                    key={item.key}
                    className={`flex min-h-[40px] cursor-pointer items-center gap-2.5 rounded-lg border px-2.5 py-1.5 ${
                      disabled
                        ? "border-slate-100 bg-slate-100/60 text-slate-400"
                        : checked
                          ? "border-emerald-200 bg-emerald-50 text-emerald-900"
                          : "border-slate-200 bg-white text-slate-800"
                    }`}
                  >
                    <input
                      type="checkbox"
                      disabled={disabled}
                      checked={disabled ? false : checked}
                      onChange={(e) =>
                        setQcChecklist((prev) => ({ ...prev, [item.key]: e.target.checked }))
                      }
                      className="h-4 w-4 rounded"
                    />
                    <span className="text-xs font-medium">
                      {idx + 1}. {item.label}
                      {disabled ? " (N/A)" : ""}
                    </span>
                  </label>
                );
              })}

              <button
                type="button"
                onClick={() => setQcFailMode((v) => !v)}
                className={`flex w-full items-center justify-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-semibold ${
                  qcFailMode
                    ? "border-rose-300 bg-rose-50 text-rose-700"
                    : "border-slate-200 bg-white text-slate-600"
                }`}
              >
                <AlertTriangle className="h-3.5 w-3.5" />
                {qcFailMode ? "QC Failed — Defect Photo Required" : "Mark Final QC Failed (Report Defect)"}
              </button>
            </div>
          )}

          {(!isFinalQc || qcFailMode) && (
          <div>
            <label className="mb-1 block font-semibold text-slate-700">
              {qcFailMode ? "Defect Photo (Required for QC Failure)" : "Photo (Optional — not required for normal work)"}
            </label>
            <input
              type="file"
              accept="image/*"
              capture="environment"
              ref={fileInputRef}
              onChange={handlePhotoCapture}
              className="hidden"
            />
            {photoDataUrl ? (
              <div className="relative overflow-hidden rounded-xl border border-slate-200">
                <img src={photoDataUrl} alt="Build preview" className="h-44 w-full object-cover" />
                <button
                  type="button"
                  onClick={() => setPhotoDataUrl("")}
                  aria-label="Remove photo"
                  className="absolute right-2 top-2 rounded-full bg-black/60 p-1 text-white hover:bg-black"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="flex h-32 w-full flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed border-slate-200 bg-slate-50 transition-colors hover:bg-slate-100"
              >
                <Camera className="h-6 w-6 text-slate-400" />
                <span className="font-medium text-slate-600">Take Photo or Upload</span>
              </button>
            )}
            {qcFailMode && (
              <label className="mt-2 flex items-center gap-2 text-[11px] text-slate-600">
                <input
                  type="checkbox"
                  checked={evidencePending}
                  onChange={(e) => setEvidencePending(e.target.checked)}
                  className="h-3.5 w-3.5 rounded"
                />
                Camera/upload issue? Mark Evidence Pending
              </label>
            )}
          </div>
          )}

          <div>
            <label className="mb-1 block font-semibold text-slate-700">2. Frame Number (Engraved on BB / Headtube)</label>
            <Input
              placeholder="e.g. SN-892019-2026"
              value={frameNumber}
              onChange={(e) => setFrameNumber(e.target.value)}
              className="font-mono text-xs uppercase"
            />
          </div>

          <div>
            <label className="mb-1 block font-semibold text-slate-700">3. Move To Destination Bin</label>
            <select
              value={destinationBinId}
              onChange={(e) => setDestinationBinId(e.target.value)}
              className="min-h-[44px] w-full rounded-lg border border-slate-200 bg-white p-2.5 text-xs text-slate-800"
            >
              <option value="">Keep in current assembly area...</option>
              {availableBins.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.code} ({b.name}) {b.isAssemblyArea ? "— Assembly Area" : ""}
                </option>
              ))}
            </select>
          </div>

          {errorMsg && (
            <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-2.5 text-xs text-red-700">
              {errorMsg}
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <Button size="sm" type="button" variant="outline" onClick={onClose} className="min-h-[44px]">
              Cancel
            </Button>
            <Button
              size="sm"
              type="button"
              onClick={() => void submitCompletion(scannedCode)}
              disabled={
                completing ||
                !scannedCode.trim() ||
                (isFinalQc && qcFailMode && !photoDataUrl.trim() && !evidencePending)
              }
              className="min-h-[44px] bg-emerald-600 font-bold text-white hover:bg-emerald-700"
            >
              {completing
                ? "Completing..."
                : isFinalQc
                  ? qcFailMode
                    ? "Submit QC Failure"
                    : "Confirm Final QC Passed"
                  : isDisplayPrep
                    ? "Complete Pedal Fixing"
                    : "Complete Build"}
            </Button>
          </div>
        </div>
        )}
      </div>
    </div>
  );
}

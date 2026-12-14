"use client";

import { useRef, useState } from "react";
import { AlertTriangle, Camera, Hammer, X } from "lucide-react";
import { apiTry } from "@/lib/api-client";
import { createLogger } from "@/lib/logger";
import type { HoldIssue } from "./types";

const log = createLogger("assembly:hold-sheet");

interface HoldSheetProps {
  taskId: string;
  unitCode: string;
  onClose: () => void;
  onHeld: () => void;
  onError: (message: string) => void;
}

const DEFECT_REASONS = [
  "Missing Part",
  "Brake",
  "Gear",
  "Wheel",
  "Frame",
  "Electrical / Battery",
  "Wrong Item",
  "Other",
] as const;

/**
 * Exception & Hold Sheet (Screen E):
 * - Workfloor Hold (one-tap)
 * - Product Defect — Blocks Sale (requires photo or Evidence Pending fallback)
 */
export function HoldSheet({ taskId, unitCode, onClose, onHeld, onError }: HoldSheetProps) {
  const [mode, setMode] = useState<"WORKFLOOR" | "DEFECT">("WORKFLOOR");
  const [reason, setReason] = useState<string>("Brake");
  const [photoUrl, setPhotoUrl] = useState("");
  const [evidencePending, setEvidencePending] = useState(false);
  const [note, setNote] = useState("");
  const [sending, setSending] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  function handlePhoto(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => setPhotoUrl(String(reader.result ?? ""));
    reader.readAsDataURL(file);
  }

  async function submitHold(issue: HoldIssue, markDamaged = false) {
    if (sending) return;
    if (markDamaged && !photoUrl && !evidencePending) {
      onError("Defect photo or Evidence Pending is required to report a product defect.");
      return;
    }
    setSending(true);
    const { error, status } = await apiTry(`/api/assembly/tasks/${taskId}/hold`, {
      method: "POST",
      json: {
        action: "HOLD",
        issue,
        markDamaged,
        photoUrl: photoUrl || undefined,
        evidencePending,
        notes: markDamaged ? `${reason}${note.trim() ? `: ${note.trim()}` : ""}` : undefined,
      },
    });
    setSending(false);
    if (error) {
      log.error("hold failed", { taskId, issue, status });
      onError(error);
      return;
    }
    onClose();
    onHeld();
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 backdrop-blur-xs sm:items-center sm:p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="hold-sheet-title"
        className="max-h-[90vh] w-full max-w-md overflow-y-auto rounded-t-2xl bg-white p-4 pb-6 shadow-xl sm:rounded-2xl sm:p-5"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <h3 id="hold-sheet-title" className="text-sm font-bold text-slate-900">
            Report Problem · <span className="font-mono text-slate-700">SN {unitCode}</span>
          </h3>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="-mr-2 flex h-11 w-11 items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-600"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="mt-3 grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={() => setMode("WORKFLOOR")}
            className={`flex min-h-[48px] items-center justify-center gap-1.5 rounded-xl border px-3 text-xs font-bold ${
              mode === "WORKFLOOR"
                ? "border-amber-400 bg-amber-50 text-amber-900"
                : "border-slate-200 bg-white text-slate-600"
            }`}
          >
            <Hammer className="h-4 w-4" />
            Workfloor Hold
          </button>
          <button
            type="button"
            onClick={() => setMode("DEFECT")}
            className={`flex min-h-[48px] items-center justify-center gap-1.5 rounded-xl border px-3 text-xs font-bold ${
              mode === "DEFECT"
                ? "border-rose-300 bg-rose-50 text-rose-700"
                : "border-slate-200 bg-white text-slate-600"
            }`}
          >
            <AlertTriangle className="h-4 w-4" />
            Product Defect
          </button>
        </div>

        {mode === "WORKFLOOR" ? (
          <div className="mt-4 space-y-3">
            <p className="text-xs text-slate-600">
              Pause this job for a workfloor blocker (e.g. bay space, tools, power). No photo required.
            </p>
            <button
              type="button"
              disabled={sending}
              onClick={() => submitHold("WORKFLOOR", false)}
              className="flex min-h-[48px] w-full items-center justify-center rounded-xl bg-slate-900 text-xs font-bold text-white hover:bg-slate-800 disabled:opacity-60"
            >
              Put on Workfloor Hold
            </button>
          </div>
        ) : (
          <div className="mt-4 space-y-3">
            <div className="flex flex-wrap gap-1.5">
              {DEFECT_REASONS.map((r) => (
                <button
                  key={r}
                  type="button"
                  onClick={() => setReason(r)}
                  className={`min-h-[36px] rounded-lg border px-2.5 text-xs font-semibold ${
                    reason === r
                      ? "border-slate-900 bg-slate-900 text-white"
                      : "border-slate-200 bg-white text-slate-700"
                  }`}
                >
                  {r}
                </button>
              ))}
            </div>

            <input ref={fileRef} type="file" accept="image/*" capture="environment" onChange={handlePhoto} className="hidden" />
            <button
              type="button"
              onClick={() => fileRef.current?.click()}
              className="flex min-h-[64px] w-full flex-col items-center justify-center gap-1 rounded-xl border border-dashed border-slate-300 bg-slate-50 text-xs font-semibold text-slate-700"
            >
              <Camera className="h-5 w-5 text-slate-500" />
              {photoUrl ? "Defect Photo Attached ✓ (Tap to replace)" : "Capture Defect Photo (Required)"}
            </button>

            <label className="flex items-center gap-2 text-xs text-slate-600">
              <input
                type="checkbox"
                checked={evidencePending}
                onChange={(e) => setEvidencePending(e.target.checked)}
                className="h-4 w-4 rounded"
              />
              Camera/upload issue? Mark Evidence Pending & Block Sale
            </label>

            <input
              type="text"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Short note (optional)..."
              className="h-10 w-full rounded-lg border border-slate-200 px-3 text-xs"
            />

            <button
              type="button"
              disabled={sending}
              onClick={() => submitHold("CYCLE", true)}
              className="flex min-h-[48px] w-full items-center justify-center rounded-xl bg-rose-700 text-xs font-bold text-white hover:bg-rose-800 disabled:opacity-60"
            >
              Submit Defect & Block Sale →
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

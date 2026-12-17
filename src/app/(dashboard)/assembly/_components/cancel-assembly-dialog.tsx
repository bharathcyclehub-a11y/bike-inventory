"use client";

import { useState } from "react";
import { AlertTriangle, Ban, Loader2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { apiTry } from "@/lib/api-client";
import { createLogger } from "@/lib/logger";
import type { AssemblyTask } from "./types";

const log = createLogger("assembly:cancel-dialog");

interface CancelAssemblyDialogProps {
  task: AssemblyTask;
  onClose: () => void;
  onCancelled: (message: string) => void;
}

const STATUS_LABEL: Record<string, string> = {
  PENDING: "Waiting to Start",
  IN_PROGRESS: "Building Now",
  ON_HOLD: "On Hold",
};

/**
 * Manager cancellation for a Waiting to Start / In Progress / On Hold assembly task.
 * Reason + explicit confirmation are required; for a build that already started the manager
 * states the bicycle's real physical condition so the unit lands in the right place.
 */
export function CancelAssemblyDialog({ task, onClose, onCancelled }: CancelAssemblyDialogProps) {
  const wasStarted = task.status === "IN_PROGRESS" || task.status === "ON_HOLD";
  const isBuild = (task.activityType ?? "ASSEMBLY") === "ASSEMBLY";
  const needsCondition = wasStarted && isBuild;

  const [reason, setReason] = useState("");
  const [condition, setCondition] = useState<"UNOPENED" | "PARTIAL" | "">("");
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const canSubmit =
    reason.trim().length >= 3 && confirmed && (!needsCondition || condition !== "") && !busy;

  async function submit() {
    if (!canSubmit) return;
    setBusy(true);
    setError("");
    const { data, error: failed, status } = await apiTry<{
      unitOutcome: string;
      releasedMechanic: string | null;
    }>(`/api/assembly/tasks/${task.id}`, {
      method: "PATCH",
      json: {
        action: "CANCEL",
        reason: reason.trim(),
        confirm: true,
        ...(needsCondition ? { physicalCondition: condition } : {}),
      },
    });
    setBusy(false);
    if (failed || !data) {
      log.error("cancel failed", { taskId: task.id, status });
      setError(failed ?? "Could not cancel this task");
      return;
    }
    const released = data.releasedMechanic ? ` ${data.releasedMechanic} is free to start another job.` : "";
    onCancelled(`Cancelled ${task.unit.unitCode}. ${data.unitOutcome}.${released}`);
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby={`cancel-title-${task.id}`}
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 p-0 sm:items-center sm:p-4"
    >
      <div className="max-h-[92vh] w-full max-w-md overflow-y-auto rounded-t-2xl bg-white p-5 shadow-xl sm:rounded-2xl">
        <div className="flex items-start justify-between gap-2">
          <div>
            <h3 id={`cancel-title-${task.id}`} className="flex items-center gap-1.5 text-sm font-bold text-slate-900">
              <Ban className="h-4 w-4 text-red-600" aria-hidden="true" />
              Cancel Assembly
            </h3>
            <p className="mt-0.5 text-xs text-slate-500">
              <span className="font-mono font-semibold text-slate-900">{task.unit.unitCode}</span> · {task.unit.product.name}
            </p>
            <p className="mt-0.5 text-[11px] text-slate-500">
              {STATUS_LABEL[task.status] ?? task.status} · Mechanic:{" "}
              <strong className="text-slate-700">{task.assignedTo?.name ?? "Team Pool"}</strong>
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="flex h-10 w-10 items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div className="mt-4 space-y-3.5 text-xs">
          <div>
            <label htmlFor={`cancel-reason-${task.id}`} className="mb-1 block font-semibold text-slate-700">
              Reason for cancelling <span className="text-red-600">*</span>
            </label>
            <textarea
              id={`cancel-reason-${task.id}`}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              maxLength={500}
              rows={3}
              autoFocus
              placeholder="e.g. Wrong box scanned, customer cancelled, parts missing…"
              className="w-full rounded-xl border border-slate-300 bg-white p-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-slate-900"
            />
          </div>

          {needsCondition && (
            <fieldset className="space-y-2">
              <legend className="mb-1 font-semibold text-slate-700">
                Bicycle&apos;s physical condition now <span className="text-red-600">*</span>
              </legend>
              <label
                className={`flex min-h-[52px] cursor-pointer items-start gap-2.5 rounded-xl border p-3 ${
                  condition === "UNOPENED" ? "border-[#185ad8] bg-[#edf4ff]" : "border-slate-200 bg-white"
                }`}
              >
                <input
                  type="radio"
                  name={`cond-${task.id}`}
                  checked={condition === "UNOPENED"}
                  onChange={() => setCondition("UNOPENED")}
                  className="mt-0.5 h-4 w-4"
                />
                <span>
                  <span className="block font-semibold text-slate-900">Box not opened</span>
                  <span className="text-[11px] text-slate-600">
                    Move it back to the storage bin it came from and return it to To Assign.
                  </span>
                </span>
              </label>
              <label
                className={`flex min-h-[52px] cursor-pointer items-start gap-2.5 rounded-xl border p-3 ${
                  condition === "PARTIAL" ? "border-[#185ad8] bg-[#edf4ff]" : "border-slate-200 bg-white"
                }`}
              >
                <input
                  type="radio"
                  name={`cond-${task.id}`}
                  checked={condition === "PARTIAL"}
                  onChange={() => setCondition("PARTIAL")}
                  className="mt-0.5 h-4 w-4"
                />
                <span>
                  <span className="block font-semibold text-slate-900">Partially assembled</span>
                  <span className="text-[11px] text-slate-600">
                    Keep it where it is ({task.unit.bin?.code ?? "current location"}), note its condition, and
                    allow reassigning later.
                  </span>
                </span>
              </label>
            </fieldset>
          )}

          <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-amber-200 bg-amber-50 p-3 text-amber-900">
            <input
              type="checkbox"
              checked={confirmed}
              onChange={(e) => setConfirmed(e.target.checked)}
              className="mt-0.5 h-4 w-4"
            />
            <span>
              I confirm cancelling this job. The mechanic gets <strong>no completion or payroll credit</strong>, and
              the barcode history is kept.
            </span>
          </label>

          {error && (
            <div role="alert" className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 p-2.5 text-red-700">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{error}</span>
            </div>
          )}

          <div className="flex justify-end gap-2 pt-1">
            <Button type="button" variant="outline" onClick={onClose} disabled={busy} className="min-h-[44px] rounded-xl">
              Keep Task
            </Button>
            <Button
              type="button"
              disabled={!canSubmit}
              onClick={() => void submit()}
              className="min-h-[44px] gap-1.5 rounded-xl bg-red-600 font-bold text-white hover:bg-red-700"
            >
              {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
              Cancel Assembly
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

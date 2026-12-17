"use client";

import { useState } from "react";
import { AlertTriangle, Bike, CheckCircle, CheckCircle2, MapPin, Pause, Play, QrCode } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { InlineBarcodeInput } from "@/components/scanner/inline-barcode-input";
import { apiTry } from "@/lib/api-client";
import { createLogger } from "@/lib/logger";
import { unlockScanAudio } from "@/lib/scan-sound";
import { ASSEMBLY_LEVELS, assemblyLevelLabel, type AssemblyLevelValue } from "@/lib/assembly-level";
import { toISTDateString } from "@/lib/deliveries/slots";
import { HoldIssueChip, LevelChip, StarChip } from "./chips";
import { CompleteModal } from "./complete-modal";
import { HoldSheet } from "./hold-sheet";
import { deliveryDayLabel, type AssemblyTask } from "./types";

const log = createLogger("assembly:my-queue");

const ACTIVITY_BADGE: Record<string, string> = {
  ASSEMBLY: "Assembly",
  DISPLAY_PREP: "Display Prep (Pedals)",
  FINAL_QC: "Final QC",
};

interface MyQueueTabProps {
  /** My tasks, ★ first (the API orders them, R20). */
  tasks: AssemblyTask[];
  loading: boolean;
  onChanged: () => void;
  onSuccess: (message: string) => void;
}

/** My Build Queue — the mechanic's screen: the active build with Start / Hold / Finish. */
export function MyQueueTab({ tasks, loading, onChanged, onSuccess }: MyQueueTabProps) {
  // Only a RUNNING build is the "current active build". A held job is parked and listed
  // separately, so it never stops the mechanic from scanning and starting another box.
  const activeTask = tasks.find((t) => t.status === "IN_PROGRESS") ?? null;
  const heldTasks = tasks.filter((t) => t.status === "ON_HOLD");
  const todayIst = toISTDateString(new Date());
  const pendingTasks = tasks.filter((t) => t.status === "PENDING");
  const completedTasks = tasks.filter(
    (t) =>
      t.status === "COMPLETED" &&
      Boolean(t.completedAt) &&
      toISTDateString(new Date(t.completedAt!)) === todayIst
  );

  const [scanError, setScanError] = useState("");
  const [scanPromptCode, setScanPromptCode] = useState<string | null>(null);
  const [focusTrigger, setFocusTrigger] = useState(0);
  const [levelPrompt, setLevelPrompt] = useState<{
    scannedCode: string;
    suggestedLevel: AssemblyLevelValue;
    unitCode: string;
    productName: string;
  } | null>(null);
  const [finalQcOffer, setFinalQcOffer] = useState<{
    unitCode: string;
    productName: string;
    alreadyQcPassed: boolean;
  } | null>(null);
  const [completeInitialCode, setCompleteInitialCode] = useState<string | undefined>(undefined);
  const [showHold, setShowHold] = useState(false);
  const [showComplete, setShowComplete] = useState(false);
  const [busy, setBusy] = useState(false);

  async function handleSelfStart(
    code: string,
    level?: AssemblyLevelValue,
    activityType?: "ASSEMBLY" | "FINAL_QC"
  ): Promise<boolean | "warning"> {
    setBusy(true);
    const { data, error } = await apiTry<{
      started?: boolean;
      alreadyActive?: boolean;
      matchActiveBuild?: boolean;
      canStartFinalQc?: boolean;
      alreadyQcPassed?: boolean;
      taskId?: string;
      activityType?: "ASSEMBLY" | "DISPLAY_PREP" | "FINAL_QC";
      needsLevel?: boolean;
      scannedCode?: string;
      suggestedLevel?: AssemblyLevelValue;
      unitCode?: string;
      productName?: string;
      unit?: {
        id: string;
        unitCode: string;
        productName: string;
        sku: string;
        lastFinalQcAt?: string | null;
      };
    }>("/api/assembly/tasks/self-start", {
      method: "POST",
      json: {
        scannedCode: code,
        ...(level ? { level } : {}),
        ...(activityType ? { activityType } : {}),
      },
    });
    setBusy(false);

    if (error || !data) {
      setScanError(error || `Could not start box "${code}".`);
      return false;
    }

    if (data.matchActiveBuild) {
      setLevelPrompt(null);
      setFinalQcOffer(null);
      setScanPromptCode(null);
      const resolvedTaskId = data.taskId ?? activeTask?.id;
      const resolvedActivity = data.activityType ?? activeTask?.activityType ?? "ASSEMBLY";
      const resolvedUnitCode = data.unitCode ?? activeTask?.unit.unitCode ?? code;

      if (resolvedActivity === "ASSEMBLY" && resolvedTaskId) {
        setBusy(true);
        const completeRes = await apiTry(`/api/assembly/tasks/${resolvedTaskId}/complete`, {
          method: "POST",
          json: { scannedCode: code },
        });
        setBusy(false);
        if (completeRes.error) {
          log.error("direct complete failed", { taskId: resolvedTaskId, status: completeRes.status });
          setScanError(completeRes.error);
          return false;
        }
        onSuccess(
          `Great job! ${resolvedUnitCode} marked assembled & credited to your workshop earnings.`
        );
        onChanged();
        return true;
      }

      setCompleteInitialCode(resolvedUnitCode);
      setShowComplete(true);
      if (!activeTask || activeTask.id !== resolvedTaskId) {
        onChanged();
      }
      return true;
    }

    if (data.canStartFinalQc && data.unit) {
      setLevelPrompt(null);
      setScanPromptCode(null);
      setFinalQcOffer({
        unitCode: data.unit.unitCode,
        productName: data.unit.productName,
        alreadyQcPassed: Boolean(data.alreadyQcPassed),
      });
      return "warning";
    }

    if (data.needsLevel && data.unit) {
      setFinalQcOffer(null);
      setLevelPrompt({
        scannedCode: data.scannedCode || code,
        suggestedLevel: data.suggestedLevel || "A85",
        unitCode: data.unit.unitCode,
        productName: data.unit.productName,
      });
      return true;
    }

    setLevelPrompt(null);
    setFinalQcOffer(null);
    setScanPromptCode(null);
    const labelUnit = data.unitCode ?? code;
    const labelProd = data.productName ? ` · ${data.productName}` : "";
    if (data.activityType === "FINAL_QC") {
      onSuccess(`Started 6-Point Final QC for ${labelUnit}${labelProd}`);
    } else if (data.activityType === "DISPLAY_PREP") {
      onSuccess(`Started Display Prep (Pedal Fixing) for ${labelUnit}${labelProd}`);
    } else {
      onSuccess(`Started building ${labelUnit}${labelProd}`);
    }
    onChanged();
    return true;
  }

  async function handleBarcodeValue(raw: string): Promise<boolean | "warning"> {
    const code = raw.trim();
    if (!code) return false;
    setScanError("");
    setLevelPrompt(null);
    setFinalQcOffer(null);
    return await handleSelfStart(code);
  }

  function promptScanToStart(unitCode: string) {
    setScanPromptCode(unitCode);
    setScanError("");
    setFocusTrigger((n) => n + 1);
  }

  async function handleResume(taskId?: string) {
    const targetId = taskId ?? activeTask?.id;
    if (!targetId) return;
    setBusy(true);
    setScanError("");
    const { error, status } = await apiTry(`/api/assembly/tasks/${targetId}/hold`, {
      method: "POST",
      json: { action: "RESUME" },
    });
    setBusy(false);
    if (error) {
      log.error("resume failed", { taskId: targetId, status });
      setScanError(error);
      return;
    }
    onChanged();
  }

  return (
    <div role="tabpanel" className="mx-auto max-w-2xl space-y-4">
      <div className="rounded-xl border border-slate-200 bg-white p-2.5 space-y-2">
        <InlineBarcodeInput
          placeholder={
            scanPromptCode
              ? `Scan barcode for ${scanPromptCode} to start...`
              : "Scan ANY box / bike barcode to start or complete..."
          }
          buttonLabel="Scan"
          emptySubmitOpensCamera
          focusTrigger={focusTrigger}
          loading={busy}
          onScan={handleBarcodeValue}
        />
        {scanPromptCode && (
          <div className="flex items-center justify-between rounded-lg bg-blue-50 border border-blue-200 px-2.5 py-1.5 text-xs text-[#185ad8]">
            <span>
              Ready to scan <strong className="font-mono">{scanPromptCode}</strong> (use camera, scanner gun, or type code)
            </span>
            <button
              type="button"
              onClick={() => setScanPromptCode(null)}
              className="text-[11px] font-semibold underline cursor-pointer ml-2"
            >
              Clear
            </button>
          </div>
        )}
      </div>
      {scanError && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2.5 text-xs font-medium text-rose-800"
        >
          <AlertTriangle className="h-4 w-4 shrink-0 text-rose-600 mt-0.5" aria-hidden="true" />
          <span>{scanError}</span>
        </div>
      )}
      {finalQcOffer && (
        <div
          role="status"
          className="rounded-xl border border-amber-200 bg-amber-50/80 p-3.5 space-y-2.5"
        >
          <div className="flex items-start justify-between gap-2">
            <div>
              <p className="text-xs font-bold text-slate-900">
                Cycle <span className="font-mono text-[#185ad8]">{finalQcOffer.unitCode}</span> is already assembled
              </p>
              <p className="text-[11px] text-slate-700 mt-0.5">
                {finalQcOffer.productName} ·{" "}
                {finalQcOffer.alreadyQcPassed
                  ? "6-Point Final QC has already passed — tap below if you need to re-run Final QC."
                  : "6-Point Final QC is required before customer handover."}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setFinalQcOffer(null)}
              className="text-xs text-slate-500 hover:text-slate-800 cursor-pointer"
            >
              Dismiss
            </button>
          </div>
          <Button
            type="button"
            disabled={busy}
            onClick={() => void handleSelfStart(finalQcOffer.unitCode, undefined, "FINAL_QC")}
            className="min-h-[44px] w-full gap-1.5 bg-[#185ad8] text-xs font-bold text-white hover:bg-[#1047b3]"
          >
            <CheckCircle className="h-4 w-4" aria-hidden="true" />
            <span>Start 6-Point Final QC</span>
          </Button>
        </div>
      )}
      {levelPrompt && (
        <div className="rounded-xl border border-blue-200 bg-blue-50/70 p-3.5 space-y-2.5">
          <div className="flex items-start justify-between gap-2">
            <div>
              <p className="text-xs font-bold text-slate-900">
                Choose Box Assembly Condition for <span className="font-mono text-[#185ad8]">{levelPrompt.unitCode}</span>
              </p>
              <p className="text-[11px] text-slate-600 mt-0.5">
                {levelPrompt.productName} — pick once to start building (saved for future boxes of this model).
              </p>
            </div>
            <button
              type="button"
              onClick={() => setLevelPrompt(null)}
              className="text-xs text-slate-500 hover:text-slate-800 cursor-pointer"
            >
              Cancel
            </button>
          </div>
          <div className="grid grid-cols-3 gap-2">
            {ASSEMBLY_LEVELS.map((lvl) => {
              const isSuggested = lvl.value === levelPrompt.suggestedLevel;
              return (
                <button
                  key={lvl.value}
                  type="button"
                  disabled={busy}
                  onClick={() => void handleSelfStart(levelPrompt.scannedCode, lvl.value)}
                  className={`min-h-[42px] rounded-lg border px-2.5 py-1.5 text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50 ${
                    isSuggested
                      ? "border-[#185ad8] bg-[#185ad8] text-white"
                      : "border-slate-300 bg-white text-slate-800 hover:bg-slate-50"
                  }`}
                >
                  <div className="font-bold">{lvl.percent}</div>
                  <div className="text-[10px] opacity-90">{lvl.description}</div>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {activeTask ? (
        <Card className="overflow-hidden border-2 border-[#185ad8] bg-gradient-to-b from-white to-slate-50 shadow-md">
          <div className="flex items-center justify-between gap-2 bg-[#14243b] px-4 py-2.5 text-xs font-bold text-white">
            <div className="flex items-center gap-2">
              <span className="h-2 w-2 animate-ping rounded-full bg-emerald-400" />
              <span>CURRENT ACTIVE BUILD</span>
            </div>
            <span className="rounded bg-[#185ad8] px-2 py-0.5 font-mono text-[11px]">
              Condition: {assemblyLevelLabel(activeTask.level)}
            </span>
          </div>

          <CardContent className="space-y-4 p-4 sm:p-5">
            <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-start">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-xl font-black text-[#185ad8] sm:text-2xl">{activeTask.unit.unitCode}</span>
                  <StarChip reservedFor={activeTask.unit.reservedFor} />
                </div>
                <h2 className="mt-0.5 text-base font-bold text-slate-900">{activeTask.unit.product.name}</h2>
                <p className="text-xs text-slate-500">
                  {activeTask.unit.product.brand.name} · {activeTask.unit.product.category.name}
                </p>
                {activeTask.unit.reservedFor && (
                  <p className="mt-1 text-[11px] font-semibold text-amber-800">
                    Priority — delivery {deliveryDayLabel(activeTask.unit.reservedFor.scheduledDate)}
                  </p>
                )}
                {activeTask.unit.bin && (
                  <p className="mt-1 flex items-center gap-1 text-[11px] text-slate-600">
                    <MapPin className="h-3 w-3 text-slate-400" />
                    Location:{" "}
                    <strong className="text-slate-800">
                      {activeTask.unit.bin.name} ({activeTask.unit.bin.code})
                    </strong>
                  </p>
                )}
              </div>

              <div className="flex items-center justify-between gap-2 rounded-xl bg-slate-100 p-2 sm:flex-col sm:items-end sm:justify-start sm:bg-transparent sm:p-0">
                <Badge variant={activeTask.status === "ON_HOLD" ? "warning" : "info"} className="text-[11px] font-bold uppercase">
                  {ACTIVITY_BADGE[activeTask.activityType ?? "ASSEMBLY"]} ·{" "}
                  {activeTask.status === "ON_HOLD" ? "On Hold" : "In Progress"}
                </Badge>
              </div>
            </div>

            {activeTask.status === "ON_HOLD" && (
              <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
                <div className="flex flex-wrap items-center gap-1.5 font-bold">
                  <AlertTriangle className="h-4 w-4 text-amber-600" />
                  <span>Job On Hold</span>
                  <HoldIssueChip issue={activeTask.holdIssue} legacyReason={activeTask.holdReason} />
                </div>
                {activeTask.holdNote && <p className="mt-1 text-slate-700">Note: {activeTask.holdNote}</p>}
              </div>
            )}

            <div className="grid grid-cols-2 gap-3 pt-1">
              {activeTask.status === "ON_HOLD" ? (
                <Button
                  onClick={() => void handleResume()}
                  disabled={busy}
                  className="h-12 gap-2 bg-emerald-600 text-sm font-bold text-white shadow-sm hover:bg-emerald-700"
                >
                  <Play className="h-4 w-4 fill-current" />
                  Resume Build
                </Button>
              ) : (
                <Button
                  variant="outline"
                  onClick={() => setShowHold(true)}
                  disabled={busy}
                  className="h-12 gap-2 border-amber-300 font-bold text-amber-800 hover:bg-amber-50"
                >
                  <Pause className="h-4 w-4" />
                  Put On Hold
                </Button>
              )}

              <Button
                onClick={() => {
                  unlockScanAudio();
                  setCompleteInitialCode(undefined);
                  setShowComplete(true);
                }}
                disabled={busy}
                className="h-12 gap-2 bg-[#11633e] text-sm font-bold text-white shadow-sm hover:bg-[#0d4f31]"
              >
                <CheckCircle className="h-4 w-4" />
                Complete
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : (
        <div className="rounded-2xl border border-dashed border-slate-200 bg-white p-6 text-center shadow-xs">
          <Bike className="mx-auto h-8 w-8 text-slate-400" />
          <div className="mt-2 text-sm font-bold text-slate-800">No Active Build Right Now</div>
          <p className="mt-0.5 text-xs text-slate-500">
            {pendingTasks.length > 0
              ? "Scan any urgent box barcode above to start immediately, or pick from your assigned queue below."
              : "Scan any box barcode above to start building immediately."}
          </p>
        </div>
      )}

      {heldTasks.length > 0 && (
        <div className="space-y-2">
          <div className="text-xs font-bold uppercase text-slate-600">On Hold ({heldTasks.length})</div>
          {heldTasks.map((t) => (
            <div
              key={t.id}
              className="flex items-center justify-between gap-3 rounded-xl border border-amber-200 border-l-4 border-l-amber-500 bg-amber-50/50 p-3"
            >
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-mono text-xs font-bold text-slate-900">{t.unit.unitCode}</span>
                  <HoldIssueChip issue={t.holdIssue} legacyReason={t.holdReason} />
                </div>
                <div className="mt-0.5 truncate text-xs font-semibold text-slate-800">{t.unit.product.name}</div>
                {activeTask && (
                  <p className="mt-0.5 text-[11px] text-amber-800">
                    Finish or hold {activeTask.unit.unitCode} to resume this one.
                  </p>
                )}
              </div>
              <Button
                type="button"
                onClick={() => void handleResume(t.id)}
                disabled={busy || activeTask !== null}
                size="sm"
                className="min-h-[44px] shrink-0 gap-1 bg-emerald-600 text-xs font-semibold text-white hover:bg-emerald-700"
              >
                <Play className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
                Resume
              </Button>
            </div>
          ))}
        </div>
      )}

      <div className="space-y-2.5">
        <div className="flex items-center justify-between text-xs font-bold uppercase text-slate-600">
          <span>My Assigned Tasks ({pendingTasks.length})</span>
        </div>

        {loading ? (
          <div className="space-y-2">
            {[1, 2].map((i) => (
              <div key={i} className="h-16 animate-pulse rounded-xl bg-slate-100" />
            ))}
          </div>
        ) : pendingTasks.length === 0 ? (
          <div className="rounded-xl border border-slate-200 bg-white p-5 text-center text-xs text-slate-400">
            No pending tasks in your queue.
          </div>
        ) : (
          <div className="space-y-2">
            {pendingTasks.map((t) => (
              <div
                key={t.id}
                className={`flex items-center justify-between gap-3 rounded-xl border bg-white p-3.5 shadow-xs transition-all hover:border-[#185ad8] ${
                  t.unit.reservedFor ? "border-amber-300" : "border-slate-200"
                }`}
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-xs font-bold text-[#185ad8]">{t.unit.unitCode}</span>
                    <Badge variant="default" className="text-[10px]">
                      {ACTIVITY_BADGE[t.activityType ?? "ASSEMBLY"]}
                      {t.assignmentMode === "TEAM" && !t.assignedTo ? " · TEAM POOL" : ""}
                    </Badge>
                    <StarChip reservedFor={t.unit.reservedFor} />
                    <LevelChip level={t.level} />
                  </div>
                  <div className="mt-0.5 truncate text-xs font-semibold text-slate-900">{t.unit.product.name}</div>
                  <div className="text-[11px] text-slate-500">
                    {t.unit.product.brand.name} · {t.unit.product.category.name}
                  </div>
                </div>

                <Button
                  onClick={() => promptScanToStart(t.unit.unitCode)}
                  disabled={activeTask !== null || busy}
                  size="sm"
                  className="min-h-[44px] shrink-0 gap-1 bg-[#185ad8] text-xs font-semibold text-white hover:bg-[#1047b3]"
                >
                  <QrCode className="h-3.5 w-3.5" />
                  Scan to Start
                </Button>
              </div>
            ))}
          </div>
        )}
      </div>

      {completedTasks.length > 0 && (
        <div className="space-y-2.5 pt-2">
          <div className="flex items-center justify-between text-xs font-bold uppercase text-slate-600">
            <span>Completed Today ({completedTasks.length})</span>
          </div>
          <div className="space-y-2">
            {completedTasks.map((t) => (
              <div
                key={t.id}
                className="flex items-center justify-between gap-2 rounded-xl border border-emerald-100 bg-emerald-50/40 p-3 text-xs"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" />
                    <span className="font-mono font-bold text-slate-800">{t.unit.unitCode}</span>
                    <span className="text-slate-400">·</span>
                    <span className="font-medium text-slate-700">{t.unit.product.name}</span>
                  </div>
                  <p className="mt-0.5 text-[10px] text-slate-500">
                    Assembled:{" "}
                    {t.completedAt
                      ? new Date(t.completedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
                      : "Done"}
                    {t.unit.frameNumber && ` · Frame #${t.unit.frameNumber}`}
                  </p>
                </div>
                <Badge variant="success" className="px-1.5 py-0 text-[10px]">
                  Assembled
                </Badge>
              </div>
            ))}
          </div>
        </div>
      )}

      {showHold && activeTask && (
        <HoldSheet
          taskId={activeTask.id}
          unitCode={activeTask.unit.unitCode}
          onClose={() => setShowHold(false)}
          onHeld={onChanged}
          onError={(message) => {
            alert(message);
            onChanged();
          }}
        />
      )}

      {showComplete && activeTask && (
        <CompleteModal
          task={activeTask}
          initialScannedCode={completeInitialCode}
          onClose={() => {
            setShowComplete(false);
            setCompleteInitialCode(undefined);
          }}
          onCompleted={(unitCode) => {
            setShowComplete(false);
            setCompleteInitialCode(undefined);
            if (activeTask.activityType === "FINAL_QC") {
              onSuccess(`Final QC completed for ${unitCode} — ready for customer handover.`);
            } else if (activeTask.activityType === "DISPLAY_PREP") {
              onSuccess(`Display Prep (Pedal Fixing) completed for ${unitCode}.`);
            } else {
              onSuccess(`Great job! ${unitCode} marked assembled & credited to your workshop earnings.`);
            }
            onChanged();
          }}
        />
      )}
    </div>
  );
}

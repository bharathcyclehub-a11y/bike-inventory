"use client";

import { useRef, useState } from "react";
import { AlertTriangle, Bike, CheckCircle, CheckCircle2, MapPin, Pause, Play, QrCode } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { apiTry } from "@/lib/api-client";
import { createLogger } from "@/lib/logger";
import { assemblyLevelLabel } from "@/lib/assembly-level";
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
  const activeTask = tasks.find((t) => t.status === "IN_PROGRESS" || t.status === "ON_HOLD") ?? null;
  const todayIst = toISTDateString(new Date());
  const pendingTasks = tasks.filter((t) => t.status === "PENDING");
  const completedTasks = tasks.filter(
    (t) =>
      t.status === "COMPLETED" &&
      Boolean(t.completedAt) &&
      toISTDateString(new Date(t.completedAt!)) === todayIst
  );

  const [scanCode, setScanCode] = useState("");
  const [scanError, setScanError] = useState("");
  const [scanPromptCode, setScanPromptCode] = useState<string | null>(null);
  const [showHold, setShowHold] = useState(false);
  const [showComplete, setShowComplete] = useState(false);
  const [busy, setBusy] = useState(false);
  const scanInputRef = useRef<HTMLInputElement>(null);

  async function handleBarcodeScan(e: React.FormEvent) {
    e.preventDefault();
    const code = scanCode.trim().replace(/^UNIT:/i, "").trim().toUpperCase();
    if (!code) return;
    setScanError("");
    if (
      activeTask &&
      (activeTask.unit.unitCode.toUpperCase() === code ||
        (activeTask.unit.frameNumber ?? "").toUpperCase() === code)
    ) {
      setScanCode("");
      setScanPromptCode(null);
      setShowComplete(true);
      return;
    }
    const matchingPending = pendingTasks.find(
      (t) => t.unit.unitCode.toUpperCase() === code || (t.unit.frameNumber ?? "").toUpperCase() === code
    );
    if (matchingPending) {
      setScanCode("");
      setScanPromptCode(null);
      await handleStart(matchingPending.id, code);
      return;
    }
    setScanError(`No open task matching "${code}" in your queue or Team Pool.`);
  }

  async function handleStart(taskId: string, scannedCode: string) {
    setBusy(true);
    const { error, status } = await apiTry(`/api/assembly/tasks/${taskId}/start`, {
      method: "POST",
      json: { scannedCode },
    });
    setBusy(false);
    if (error) {
      log.error("start failed", { taskId, status });
      alert(error);
      return;
    }
    onChanged();
  }

  function promptScanToStart(unitCode: string) {
    setScanPromptCode(unitCode);
    setScanError("");
    scanInputRef.current?.focus();
  }

  async function handleResume() {
    if (!activeTask) return;
    setBusy(true);
    const { error, status } = await apiTry(`/api/assembly/tasks/${activeTask.id}/hold`, {
      method: "POST",
      json: { action: "RESUME" },
    });
    setBusy(false);
    if (error) {
      log.error("resume failed", { taskId: activeTask.id, status });
      alert(error);
      return;
    }
    onChanged();
  }

  return (
    <div role="tabpanel" className="mx-auto max-w-2xl space-y-4">
      <form onSubmit={handleBarcodeScan} className="flex gap-2 rounded-xl border border-slate-200 bg-white p-2.5">
        <div className="relative flex-1">
          <QrCode className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <Input
            ref={scanInputRef}
            value={scanCode}
            onChange={(e) => setScanCode(e.target.value)}
            placeholder={
              scanPromptCode
                ? `Scan barcode for ${scanPromptCode} to start...`
                : "Scan box / bike barcode to start or complete..."
            }
            className="h-11 pl-9 font-mono text-xs"
          />
        </div>
        <Button type="submit" disabled={busy || !scanCode.trim()} className="h-11 bg-slate-900 px-4 text-xs font-bold text-white hover:bg-slate-800">
          Scan
        </Button>
      </form>
      {scanError && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">{scanError}</div>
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
                  onClick={handleResume}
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
                onClick={() => setShowComplete(true)}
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
              ? "Select a bicycle from your queue below to start assembling."
              : "No bicycles currently assigned to you."}
          </p>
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
          onClose={() => setShowComplete(false)}
          onCompleted={(unitCode) => {
            setShowComplete(false);
            onSuccess(`Great job! ${unitCode} marked assembled & credited to your workshop earnings.`);
            onChanged();
          }}
        />
      )}
    </div>
  );
}

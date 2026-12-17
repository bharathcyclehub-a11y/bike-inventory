"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { Ban, CheckCircle2, Loader2, PauseCircle, Pencil, Search, TriangleAlert, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { apiTry } from "@/lib/api-client";
import { createLogger } from "@/lib/logger";
import { usePermissions } from "@/lib/use-permissions";
import { HoldIssueChip, LevelChip, StarChip } from "./chips";
import { CancelAssemblyDialog } from "./cancel-assembly-dialog";
import { HOLD_ISSUE_LABEL, type AssemblyTask, type Mechanic, type ServiceAssemblyLogRef } from "./types";

const log = createLogger("assembly:tasks-tab");

interface TasksTabProps {
  mode: "assigned" | "on-hold";
  /** Every task, ★ first (the API orders them, R20). */
  tasks: AssemblyTask[];
  mechanics: Mechanic[];
  serviceAssemblyLogs?: ServiceAssemblyLogRef[];
  loading: boolean;
  onChanged: () => void;
}

function statusVariant(status: AssemblyTask["status"]) {
  return status === "COMPLETED" ? "success" : status === "IN_PROGRESS" ? "info" : status === "ON_HOLD" ? "warning" : "default";
}

function statusLabel(status: AssemblyTask["status"]): string {
  switch (status) {
    case "PENDING":
      return "Waiting to Start";
    case "IN_PROGRESS":
      return "Building Now";
    case "ON_HOLD":
      return "On Hold";
    case "COMPLETED":
      return "Done";
    case "CANCELLED":
      return "Cancelled";
  }
}

function activityLabel(activityType?: AssemblyTask["activityType"]): string | null {
  if (activityType === "DISPLAY_PREP") return "Pedal Fixing";
  if (activityType === "FINAL_QC") return "Final QC";
  return null;
}

function heldSince(iso: string | null | undefined): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

/** Manager queues: "Assigned" (Waiting to Start / Building Now / Done) or "On Hold" (actionable holds). */
export function TasksTab({ mode, tasks, mechanics, loading, onChanged }: TasksTabProps) {
  const { can } = usePermissions();
  // Cosmetic — POST /api/vendor-issues re-checks vendor_issues.create.
  const mayRaiseVendorIssue = can("vendor_issues", "create");

  const [statusFilter, setStatusFilter] = useState<"ACTIVE" | "PENDING" | "IN_PROGRESS" | "COMPLETED">("ACTIVE");
  const [mechanicFilter, setMechanicFilter] = useState<string>("ALL");
  const [searchQuery, setSearchQuery] = useState("");
  const [reassigningTaskId, setReassigningTaskId] = useState<string | null>(null);
  const [reassignTarget, setReassignTarget] = useState<string>("TEAM");
  const [taskBusyId, setTaskBusyId] = useState<string | null>(null);
  const [taskActionError, setTaskActionError] = useState("");
  const [cancelTarget, setCancelTarget] = useState<AssemblyTask | null>(null);
  const [cancelNotice, setCancelNotice] = useState("");

  function handleCancelled(message: string) {
    setCancelTarget(null);
    setCancelNotice(message);
    setTimeout(() => setCancelNotice(""), 9000);
    onChanged();
  }

  const cancelDialog = cancelTarget ? (
    <CancelAssemblyDialog task={cancelTarget} onClose={() => setCancelTarget(null)} onCancelled={handleCancelled} />
  ) : null;

  const cancelBanner = cancelNotice ? (
    <div
      role="status"
      className="flex items-start gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs font-medium text-emerald-800"
    >
      <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
      <span>{cancelNotice}</span>
    </div>
  ) : null;

  async function handleReassignTask(taskId: string) {
    setTaskBusyId(taskId);
    setTaskActionError("");
    const isTeam = reassignTarget === "TEAM";
    const { error: failed } = await apiTry(`/api/assembly/tasks/${taskId}`, {
      method: "PATCH",
      json: {
        action: "REASSIGN",
        assignmentMode: isTeam ? "TEAM" : "INDIVIDUAL",
        ...(isTeam ? {} : { assignedToId: reassignTarget }),
      },
    });
    setTaskBusyId(null);
    if (failed) {
      setTaskActionError(failed);
      return;
    }
    setReassigningTaskId(null);
    onChanged();
  }

  const held = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return tasks.filter((t) => {
      if (t.status !== "ON_HOLD") return false;
      if (!q) return true;
      const hay = [t.unit.unitCode, t.unit.product.name, t.unit.product.brand.name, t.assignedTo?.name ?? "Team Pool"]
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
  }, [tasks, searchQuery]);

  const filtered = useMemo(() => {
    return tasks.filter((t) => {
      if (t.status === "ON_HOLD" || t.status === "CANCELLED") return false;
      if (statusFilter === "ACTIVE" && t.status !== "PENDING" && t.status !== "IN_PROGRESS") return false;
      if (statusFilter !== "ACTIVE" && t.status !== statusFilter) return false;
      if (mechanicFilter !== "ALL") {
        if (mechanicFilter === "TEAM") {
          if (t.assignedTo) return false;
        } else if (t.assignedTo?.id !== mechanicFilter) {
          return false;
        }
      }
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase();
        const hay = [t.unit.unitCode, t.unit.product.name, t.unit.product.brand.name, t.assignedTo?.name ?? "Team Pool"]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [tasks, statusFilter, mechanicFilter, searchQuery]);

  if (mode === "on-hold") {
    return (
      <div role="tabpanel" className="space-y-3">
        {cancelDialog}
        {cancelBanner}
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" aria-hidden="true" />
          <Input
            type="search"
            placeholder="Search held boxes, model, mechanic…"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="min-h-[44px] w-full rounded-xl border-slate-200 bg-white pl-9 pr-9 text-sm"
          />
          {searchQuery && (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => setSearchQuery("")}
              className="absolute right-1 top-1/2 flex h-10 w-10 -translate-y-1/2 items-center justify-center text-slate-400 hover:text-slate-700"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          )}
        </div>

        {loading && held.length === 0 ? (
          <div className="space-y-2">
            <div className="h-24 animate-pulse rounded-xl bg-slate-100" />
            <div className="h-24 animate-pulse rounded-xl bg-slate-100" />
          </div>
        ) : held.length === 0 ? (
          <div className="rounded-xl border border-dashed border-slate-200 bg-white p-6 text-center text-xs text-slate-500">
            <PauseCircle className="mx-auto mb-1.5 h-5 w-5 text-slate-400" />
            No bicycles are on hold right now.
          </div>
        ) : (
          <ul className="space-y-2.5">
            {held.map((t) => (
              <HeldBuildRow
                key={t.id}
                task={t}
                mayRaiseVendorIssue={mayRaiseVendorIssue}
                onChanged={onChanged}
                onCancel={() => setCancelTarget(t)}
              />
            ))}
          </ul>
        )}
      </div>
    );
  }

  return (
    <div role="tabpanel" className="space-y-3">
      {cancelDialog}
      {cancelBanner}
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" aria-hidden="true" />
          <Input
            id="assembly-task-search"
            type="search"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            placeholder="Search box code, model, mechanic…"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="min-h-[44px] w-full rounded-xl border-slate-200 bg-white pl-9 pr-9 text-sm"
          />
          {searchQuery && (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => setSearchQuery("")}
              className="absolute right-1 top-1/2 flex h-10 w-10 -translate-y-1/2 items-center justify-center text-slate-400 hover:text-slate-700"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          )}
        </div>
        <select
          value={mechanicFilter}
          onChange={(e) => setMechanicFilter(e.target.value)}
          aria-label="Filter by mechanic"
          className="min-h-[44px] rounded-xl border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-800"
        >
          <option value="ALL">All Mechanics</option>
          <option value="TEAM">Team Pool</option>
          {mechanics.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
            </option>
          ))}
        </select>
      </div>

      <div className="-mx-1 overflow-x-auto px-1 scrollbar-hide">
        <div className="inline-flex min-w-max gap-1.5">
          {([
            ["ACTIVE", "Active"],
            ["PENDING", "Waiting to Start"],
            ["IN_PROGRESS", "Building Now"],
            ["COMPLETED", "Done"],
          ] as const).map(([key, label]) => {
            const active = statusFilter === key;
            return (
              <button
                key={key}
                type="button"
                onClick={() => setStatusFilter(key)}
                className={`min-h-[36px] rounded-full border px-3 text-xs font-semibold transition-colors ${
                  active
                    ? "border-[#185ad8] bg-[#edf4ff] text-[#185ad8]"
                    : "border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
                }`}
              >
                {label}
              </button>
            );
          })}
        </div>
      </div>

      {taskActionError && (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
          {taskActionError}
        </div>
      )}

      {filtered.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-200 bg-white p-8 text-center text-xs text-slate-500">
          {loading ? "Loading…" : "No bicycles in this queue."}
        </div>
      ) : (
        <div className="divide-y divide-slate-200 overflow-hidden rounded-xl border border-slate-200 bg-white">
          {filtered.map((task) => {
            const act = activityLabel(task.activityType);
            const isPending = task.status === "PENDING";
            const isEditingReassign = reassigningTaskId === task.id;
            const eligibleMechanics = mechanics.filter((m) => {
              const whIds = m.warehouseIds ?? [];
              const stIds = m.storeIds ?? [];
              if (whIds.length === 0 && stIds.length === 0) return true;
              if (whIds.length > 0) return whIds.includes(task.warehouse.id);
              return Boolean(task.warehouse.storeId && stIds.includes(task.warehouse.storeId));
            });
            const rowAccent =
              task.status === "IN_PROGRESS"
                ? "border-l-4 border-l-blue-600"
                : task.status === "COMPLETED"
                ? "border-l-4 border-l-green-600"
                : "border-l-4 border-l-slate-300";
            return (
              <div
                key={task.id}
                className={`flex flex-col gap-2 p-3 text-xs transition-colors hover:bg-slate-50/80 ${rowAccent} ${
                  task.unit.reservedFor ? "bg-amber-50/20" : ""
                }`}
              >
                <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-mono text-xs font-bold text-slate-900 tabular-nums">{task.unit.unitCode}</span>
                      <StarChip reservedFor={task.unit.reservedFor} />
                      <LevelChip level={task.level} />
                      {act && (
                        <span className="rounded bg-indigo-50 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-700">
                          {act}
                        </span>
                      )}
                    </div>
                    <div className="truncate text-sm font-semibold text-slate-900" title={task.unit.product.name}>
                      {task.unit.product.name}
                    </div>
                    <div className="truncate text-[11px] text-slate-500">
                      {task.unit.product.brand.name} ·{" "}
                      <span className="font-semibold text-slate-700">{task.assignedTo?.name ?? "Team Pool"}</span>
                      {" · "}
                      {task.warehouse.name}
                      {" · "}
                      {new Date(task.assignedAt).toLocaleDateString("en-IN", { day: "2-digit", month: "short" })}
                    </div>
                  </div>

                  <div className="flex flex-wrap shrink-0 items-center gap-1.5 self-start sm:self-center">
                    <Badge variant={statusVariant(task.status)} className="px-2 py-0.5 text-[11px] whitespace-nowrap">
                      {statusLabel(task.status)}
                    </Badge>
                    {isPending && !isEditingReassign && (
                      <>
                        <button
                          type="button"
                          disabled={taskBusyId === task.id}
                          onClick={() => {
                            setTaskActionError("");
                            setReassignTarget(
                              task.assignedTo?.id && eligibleMechanics.some((m) => m.id === task.assignedTo?.id)
                                ? task.assignedTo.id
                                : eligibleMechanics[0]?.id ?? "TEAM"
                            );
                            setReassigningTaskId(task.id);
                          }}
                          className="min-h-[34px] rounded-lg border border-slate-200 bg-white px-2.5 text-[11px] font-semibold text-slate-700 hover:bg-slate-100 cursor-pointer"
                        >
                          Reassign
                        </button>
                        <button
                          type="button"
                          disabled={taskBusyId === task.id}
                          onClick={() => setCancelTarget(task)}
                          className="inline-flex min-h-[34px] items-center gap-1 rounded-lg border border-red-200 bg-white px-2.5 text-[11px] font-semibold text-red-600 hover:bg-red-50 cursor-pointer"
                        >
                          <Ban className="h-3 w-3" aria-hidden="true" />
                          Cancel Assembly
                        </button>
                      </>
                    )}
                    {task.status === "IN_PROGRESS" && (
                      <button
                        type="button"
                        onClick={() => setCancelTarget(task)}
                        className="inline-flex min-h-[34px] items-center gap-1 rounded-lg border border-red-200 bg-white px-2.5 text-[11px] font-semibold text-red-600 hover:bg-red-50 cursor-pointer"
                      >
                        <Ban className="h-3 w-3" aria-hidden="true" />
                        Cancel Assembly
                      </button>
                    )}
                  </div>
                </div>

                {isPending && isEditingReassign && (
                  <div className="flex flex-wrap items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 p-2">
                    <select
                      aria-label={`Reassign ${task.unit.unitCode} to`}
                      value={reassignTarget}
                      onChange={(e) => setReassignTarget(e.target.value)}
                      className="min-h-[38px] flex-1 min-w-[160px] rounded-lg border border-slate-300 bg-white px-2.5 text-xs font-medium text-slate-800"
                    >
                      <option value="TEAM">Team Pool ({task.warehouse.name})</option>
                      {eligibleMechanics.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.name}
                          {m.warehouseNames && m.warehouseNames.length > 0 ? ` (${m.warehouseNames.join(", ")})` : ""}
                        </option>
                      ))}
                    </select>
                    <Button
                      size="sm"
                      type="button"
                      disabled={taskBusyId === task.id}
                      onClick={() => void handleReassignTask(task.id)}
                      className="min-h-[38px] bg-[#185ad8] text-white hover:bg-[#1047b3]"
                    >
                      {taskBusyId === task.id ? "Saving…" : "Save"}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      type="button"
                      onClick={() => setReassigningTaskId(null)}
                      className="min-h-[38px]"
                    >
                      Close
                    </Button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** One held build: unit · product · issue · mechanic · on hold since · note (Q6). */
function HeldBuildRow({
  task,
  mayRaiseVendorIssue,
  onChanged,
  onCancel,
}: {
  task: AssemblyTask;
  mayRaiseVendorIssue: boolean;
  onChanged: () => void;
  onCancel: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [note, setNote] = useState(task.holdNote ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  async function saveNote() {
    setSaving(true);
    setError("");
    const { error: failed, status } = await apiTry(`/api/assembly/tasks/${task.id}/hold-note`, {
      method: "PUT",
      json: { note },
    });
    setSaving(false);
    if (failed) {
      log.error("hold note save failed", { taskId: task.id, status });
      setError(failed);
      return;
    }
    setEditing(false);
    onChanged();
  }

  const vendorIssueHref = (() => {
    const params = new URLSearchParams({
      description: `${task.unit.unitCode} · ${task.unit.product.name} · ${HOLD_ISSUE_LABEL.CYCLE}${task.holdNote ? ` — ${task.holdNote}` : ""}`,
      issueType: "QUALITY",
      brandName: task.unit.product.brand.name,
      returnTo: "/assembly?tab=on-hold",
    });
    if (task.unit.vendorId) params.set("vendorId", task.unit.vendorId);
    return `/vendor-issues/new?${params.toString()}`;
  })();

  return (
    <li
      className={`rounded-xl border border-slate-200 border-l-4 bg-white p-3.5 text-xs ${
        task.holdIssue === "CYCLE" ? "border-l-red-600" : "border-l-amber-500"
      }`}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="rounded bg-slate-900 px-1.5 py-0.5 font-mono text-[11px] font-bold text-white tabular-nums">
          {task.unit.unitCode}
        </span>
        <StarChip reservedFor={task.unit.reservedFor} />
        <HoldIssueChip issue={task.holdIssue} legacyReason={task.holdReason} />
      </div>
      <div className="mt-1 text-sm font-semibold text-slate-900">{task.unit.product.name}</div>
      <div className="mt-0.5 grid grid-cols-1 gap-x-3 text-[11px] text-slate-500 sm:grid-cols-2 tabular-nums">
        <span>
          Mechanic: <strong className="text-slate-700">{task.assignedTo?.name ?? "Team Pool"}</strong>
        </span>
        <span>On hold since: {heldSince(task.holdStartedAt)}</span>
      </div>

      {editing ? (
        <div className="mt-2.5 space-y-2">
          <textarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            maxLength={500}
            rows={2}
            autoFocus
            aria-label={`Note for ${task.unit.unitCode}`}
            placeholder="What was agreed with the mechanic…"
            className="w-full rounded-xl border border-slate-300 bg-white p-2.5 text-xs focus:outline-none focus:ring-2 focus:ring-slate-900"
          />
          {error && <p className="text-[11px] text-red-600">{error}</p>}
          <div className="flex justify-end gap-2">
            <Button
              size="sm"
              variant="outline"
              type="button"
              className="min-h-[44px] rounded-xl"
              onClick={() => {
                setEditing(false);
                setNote(task.holdNote ?? "");
                setError("");
              }}
            >
              Cancel
            </Button>
            <Button
              size="sm"
              type="button"
              disabled={saving}
              onClick={() => void saveNote()}
              className="min-h-[44px] gap-1 rounded-xl bg-[#11633e] text-white hover:bg-[#0d4f31]"
            >
              {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
              Save note
            </Button>
          </div>
        </div>
      ) : (
        <>
          {task.holdNote && (
            <p className="mt-2 rounded-lg border border-slate-100 bg-slate-50 p-2 text-slate-700">{task.holdNote}</p>
          )}
          <div className="mt-2.5 flex flex-wrap gap-2">
            <Button size="sm" variant="outline" type="button" onClick={() => setEditing(true)} className="min-h-[44px] gap-1 rounded-xl text-xs">
              <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
              {task.holdNote ? "Edit note" : "Add note"}
            </Button>
            <Button
              size="sm"
              variant="outline"
              type="button"
              onClick={onCancel}
              className="min-h-[44px] gap-1 rounded-xl border-red-200 text-xs font-semibold text-red-600 hover:bg-red-50"
            >
              <Ban className="h-3.5 w-3.5" aria-hidden="true" />
              Cancel Assembly
            </Button>
            {task.holdIssue === "CYCLE" && mayRaiseVendorIssue && (
              <Link
                href={vendorIssueHref}
                className="inline-flex min-h-[44px] items-center gap-1 rounded-xl border border-red-200 bg-red-50 px-3 text-xs font-semibold text-red-700 hover:bg-red-100 focus-ring"
              >
                <TriangleAlert className="h-3.5 w-3.5" aria-hidden="true" />
                Report Supplier Issue
              </Link>
            )}
          </div>
        </>
      )}
    </li>
  );
}

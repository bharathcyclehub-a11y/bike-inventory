"use client";

import { useState } from "react";
import { Check, Users, Wrench, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { apiTry } from "@/lib/api-client";
import { createLogger } from "@/lib/logger";
import { ASSEMBLY_LEVELS, assemblyLevelLabel, type AssemblyLevelValue } from "@/lib/assembly-level";
import type { Mechanic, PendingUnit } from "./types";

const log = createLogger("assembly:assign-modal");

interface AssignResult {
  assigned: number;
  assignedTo: { id: string; name: string } | null;
  level: AssemblyLevelValue | null;
  levelSource: "product" | "saved-now";
  levelsSaved: Array<{ productId: string; productName: string; level: AssemblyLevelValue }>;
}

interface AssignModalProps {
  /** Every selected unit id — may include units not loaded on screen ("Select all N matching"). */
  unitIds: string[];
  /** The selected units that ARE loaded, for the summary and the level question. */
  units: PendingUnit[];
  mechanics: Mechanic[];
  onClose: () => void;
  onAssigned: (message: string) => void;
}

/**
 * 3-step assignment sheet:
 * Step 1: Review selected boxes
 * Step 2: Pick Mechanic or Team Pool
 * Step 3: Confirm assignment (physical bin move happens when mechanic scans at start)
 */
export function AssignModal({ unitIds, units, mechanics, onClose, onAssigned }: AssignModalProps) {
  const [assignmentMode, setAssignmentMode] = useState<"INDIVIDUAL" | "TEAM">("INDIVIDUAL");
  const [mechanicId, setMechanicId] = useState("");
  const [level, setLevel] = useState<AssemblyLevelValue | null>(null);
  const [notes, setNotes] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const single = unitIds.length === 1 ? units.find((u) => u.id === unitIds[0]) ?? null : null;
  const productsWithoutLevel = [
    ...new Map(units.filter((u) => !u.product.assemblyLevel).map((u) => [u.product.id, u.product])).values(),
  ];
  const unloaded = unitIds.length - units.length;
  const levelRequired = productsWithoutLevel.length > 0;
  const levelOffered = levelRequired || unloaded > 0;

  const targetWarehouses = [
    ...new Map(
      units.map((u) => [u.warehouse.id, { id: u.warehouse.id, storeId: u.warehouse.storeId ?? null, name: u.warehouse.name }])
    ).values(),
  ];
  const eligibleMechanics = mechanics.filter((m) => {
    const whIds = m.warehouseIds ?? [];
    const stIds = m.storeIds ?? [];
    if (whIds.length === 0 && stIds.length === 0) return true;
    return targetWarehouses.every((w) =>
      whIds.length > 0 ? whIds.includes(w.id) : Boolean(w.storeId && stIds.includes(w.storeId))
    );
  });

  const blockReason =
    assignmentMode === "INDIVIDUAL" && !mechanicId
      ? "Choose a mechanic or switch to Team Pool"
      : levelRequired && !level
      ? "Choose the assembly level"
      : "";

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (blockReason || saving) return;
    setSaving(true);
    setError("");
    const { data, error: failed, status } = await apiTry<AssignResult>("/api/assembly/tasks", {
      method: "POST",
      json: {
        unitIds,
        assignmentMode,
        ...(assignmentMode === "INDIVIDUAL" ? { assignedToId: mechanicId } : {}),
        ...(level ? { level } : {}),
        notes: notes.trim() || undefined,
      },
    });
    setSaving(false);

    if (failed || !data) {
      log.error("assign failed", { units: unitIds.length, assignmentMode, assignedToId: mechanicId, status });
      setError(failed || "Failed to assign");
      return;
    }

    log.info("assigned", { units: data.assigned, assignmentMode, assignedToId: mechanicId });
    const who = assignmentMode === "TEAM" ? "Team Pool" : data.assignedTo?.name ?? "the mechanic";
    const saved =
      data.levelsSaved.length === 1
        ? ` — saved to ${data.levelsSaved[0].productName}, the next one won't ask.`
        : data.levelsSaved.length > 1
        ? ` — level saved to ${data.levelsSaved.length} products.`
        : ".";
    onAssigned(
      single
        ? `${single.unitCode} assigned to ${who}${data.level ? ` (${assemblyLevelLabel(data.level)})` : ""}${saved}`
        : `${data.assigned} boxes assigned to ${who}${saved}`
    );
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 sm:items-center sm:p-4 backdrop-blur-xs">
      <div className="max-h-[92vh] w-full max-w-md overflow-y-auto rounded-t-2xl bg-white p-5 shadow-xl sm:rounded-2xl">
        <div className="flex items-center justify-between">
          <h3 className="flex items-center gap-1.5 text-sm font-bold text-slate-900">
            <Wrench className="h-4 w-4 text-[#185ad8]" />
            {single ? "Assign Box" : `Assign ${unitIds.length} Boxes`}
          </h3>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="flex h-8 w-8 items-center justify-center rounded-full text-slate-400 hover:bg-slate-100 hover:text-slate-600"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Step 1 summary */}
        <div className="mt-3 rounded-xl bg-slate-50 p-3 text-xs">
          <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Step 1 · Selected</div>
          {single ? (
            <>
              <div className="mt-0.5 flex items-center gap-1.5">
                <span className="font-mono font-bold text-[#185ad8]">{single.unitCode}</span>
                <span className="text-slate-400">·</span>
                <span className="font-semibold text-slate-900">{single.product.name}</span>
              </div>
              <div className="text-[11px] text-slate-500">
                {single.product.brand.name} · {single.warehouse.code}
              </div>
            </>
          ) : (
            <>
              <div className="mt-0.5 font-semibold text-slate-900">{unitIds.length} boxes selected</div>
              {units.length > 0 && (
                <div className="mt-0.5 line-clamp-2 font-mono text-[11px] text-slate-500">
                  {units.slice(0, 6).map((u) => u.unitCode).join(", ")}
                  {unitIds.length > 6 ? ` +${unitIds.length - 6} more` : ""}
                </div>
              )}
            </>
          )}
        </div>

        <form onSubmit={handleSubmit} className="mt-4 space-y-3.5 text-xs">
          {/* Step 2: Mechanic or Team Pool */}
          <div>
            <div className="mb-1.5 text-[10px] font-bold uppercase tracking-wider text-slate-400">
              Step 2 · Who builds it?
            </div>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setAssignmentMode("INDIVIDUAL")}
                className={`flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl border px-3 py-2 font-semibold transition-colors ${
                  assignmentMode === "INDIVIDUAL"
                    ? "border-[#185ad8] bg-[#edf4ff] text-[#14243b]"
                    : "border-slate-200 text-slate-600 hover:bg-slate-50"
                }`}
              >
                <Wrench className="h-3.5 w-3.5" />
                <span>Mechanic</span>
              </button>
              <button
                type="button"
                onClick={() => setAssignmentMode("TEAM")}
                className={`flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl border px-3 py-2 font-semibold transition-colors ${
                  assignmentMode === "TEAM"
                    ? "border-[#185ad8] bg-[#edf4ff] text-[#14243b]"
                    : "border-slate-200 text-slate-600 hover:bg-slate-50"
                }`}
              >
                <Users className="h-3.5 w-3.5" />
                <span>Team Pool</span>
              </button>
            </div>

            {assignmentMode === "INDIVIDUAL" ? (
              <div className="mt-2">
                <select
                  id="assign-mechanic"
                  required
                  value={mechanicId}
                  onChange={(e) => setMechanicId(e.target.value)}
                  className="min-h-[44px] w-full rounded-xl border border-slate-200 bg-white p-2.5 text-xs text-slate-800"
                >
                  <option value="">Choose mechanic...</option>
                  {eligibleMechanics.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                      {m.warehouseNames && m.warehouseNames.length > 0
                        ? ` · ${m.warehouseNames.join(", ")}`
                        : m.roleName
                          ? ` · ${m.roleName}`
                          : ""}
                    </option>
                  ))}
                </select>
                {eligibleMechanics.length === 0 && (
                  <p className="mt-1.5 text-[11px] font-medium text-amber-700">
                    No individual mechanic is pinned to this warehouse — switch to Team Pool above.
                  </p>
                )}
              </div>
            ) : (
              <p className="mt-2 rounded-xl bg-slate-50 p-2.5 text-[11px] text-slate-600">
                Any mechanic in this location can scan the box barcode to claim and start it.
              </p>
            )}
          </div>

          {single && single.product.assemblyLevel ? (
            <div className="rounded-xl border border-[#d6e4ff] bg-[#edf4ff] p-2.5">
              <div className="font-semibold text-slate-700">
                Build Level: <span className="text-[#185ad8]">{assemblyLevelLabel(single.product.assemblyLevel)}</span>
              </div>
            </div>
          ) : levelOffered ? (
            <div>
              <label className="mb-1 block font-semibold text-slate-700">
                Build Level {levelRequired ? "*" : "(for products with no level)"}
              </label>
              <div className="grid grid-cols-3 gap-2">
                {ASSEMBLY_LEVELS.map((lvl) => (
                  <button
                    type="button"
                    key={lvl.value}
                    onClick={() => setLevel(lvl.value)}
                    aria-pressed={level === lvl.value}
                    className={`min-h-[44px] rounded-xl border p-2 text-center transition-all ${
                      level === lvl.value
                        ? "border-[#185ad8] bg-[#edf4ff] text-[#14243b]"
                        : "border-slate-200 text-slate-600 hover:bg-slate-50"
                    }`}
                  >
                    <div className="font-bold">{lvl.percent}</div>
                    <div className="text-[10px] text-slate-400">{lvl.description}</div>
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          <div>
            <label className="mb-1 block font-semibold text-slate-700">Note (Optional)</label>
            <Input
              placeholder="e.g. Urgent customer order"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              className="min-h-[44px] rounded-xl text-xs"
            />
          </div>

          <p className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-[11px] text-slate-600">
            Box stays in its current bin until the mechanic scans the barcode to start.
          </p>

          {error && <div className="rounded-xl border border-red-200 bg-red-50 p-2.5 text-xs text-red-700">{error}</div>}

          <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
            {blockReason && !saving && <span className="mr-auto text-[11px] text-slate-500">{blockReason}</span>}
            <Button size="sm" type="button" variant="outline" onClick={onClose} className="min-h-[44px] rounded-xl">
              Cancel
            </Button>
            <Button
              size="sm"
              type="submit"
              disabled={saving || !!blockReason}
              className="min-h-[44px] gap-1.5 rounded-xl bg-[#185ad8] px-4 font-bold text-white hover:bg-[#1047b3]"
            >
              <Check className="h-4 w-4" />
              {saving ? "Assigning..." : "Confirm Assignment"}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}

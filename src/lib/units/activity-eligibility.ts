import type { AssemblyActivityType, UnitCondition, UnitStatus } from "@prisma/client";

export interface EligibilityUnitSnapshot {
  status: UnitStatus;
  unitCondition?: UnitCondition;
  nonAssemblable: boolean;
  assembledAt: Date | string | null;
  lastFinalQcAt?: Date | string | null;
}

export interface ActivityEligibilityResult {
  eligible: AssemblyActivityType[];
  locked: Array<{ activity: AssemblyActivityType; reason: string }>;
}

const DEAD_OR_BLOCKED_STATUSES = new Set<UnitStatus>([
  "EXPECTED",
  "SOLD",
  "DAMAGED",
  "TRANSFERRED",
  "LOST",
  "RESET",
]);

/**
 * Determines which assembly station activities a unit is eligible for.
 * - ASSEMBLY: first full build on an unassembled, assemblable live unit.
 * - DISPLAY_PREP: pedal fixing on an assembled sellable unit (never marks On Display).
 * - FINAL_QC: 6-point safety check on an assembled sellable unit before customer delivery.
 */
export function getEligibleActivities(
  unit: EligibilityUnitSnapshot
): ActivityEligibilityResult {
  const eligible: AssemblyActivityType[] = [];
  const locked: Array<{ activity: AssemblyActivityType; reason: string }> = [];

  if (
    DEAD_OR_BLOCKED_STATUSES.has(unit.status) ||
    unit.unitCondition === "DAMAGED" ||
    unit.unitCondition === "REPAIR"
  ) {
    const reason =
      unit.status === "DAMAGED" || unit.unitCondition === "DAMAGED"
        ? "Unit is marked Damaged (non-sellable)"
        : unit.unitCondition === "REPAIR"
          ? "Unit is in Repair queue (non-sellable)"
          : `Unit status ${unit.status} is not eligible for workshop activity`;
    return {
      eligible: [],
      locked: [
        { activity: "ASSEMBLY", reason },
        { activity: "DISPLAY_PREP", reason },
        { activity: "FINAL_QC", reason },
      ],
    };
  }

  const isAssembled = Boolean(unit.assembledAt) || unit.nonAssemblable;

  if (unit.nonAssemblable) {
    locked.push({
      activity: "ASSEMBLY",
      reason: "Pre-assembled / non-assemblable stock",
    });
  } else if (unit.assembledAt) {
    locked.push({
      activity: "ASSEMBLY",
      reason: "Already assembled (first build completed)",
    });
  } else if (unit.status === "IN_ASSEMBLY") {
    locked.push({
      activity: "ASSEMBLY",
      reason: "Assembly already in progress",
    });
  } else {
    eligible.push("ASSEMBLY");
  }

  if (!isAssembled) {
    locked.push({
      activity: "DISPLAY_PREP",
      reason: "Requires completed assembly first",
    });
    locked.push({
      activity: "FINAL_QC",
      reason: "Requires completed assembly first",
    });
  } else if (unit.status === "RESERVED") {
    locked.push({
      activity: "DISPLAY_PREP",
      reason: "Reserved for customer order",
    });
    eligible.push("FINAL_QC");
  } else {
    eligible.push("DISPLAY_PREP");
    eligible.push("FINAL_QC");
  }

  return { eligible, locked };
}

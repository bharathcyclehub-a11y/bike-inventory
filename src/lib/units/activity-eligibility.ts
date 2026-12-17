import type { AssemblyActivityType, UnitCondition, UnitStatus } from "@prisma/client";

export const ASSEMBLY_STARTABLE_STATUSES: readonly UnitStatus[] = [
  "RECEIVED",
  "PUT_AWAY",
  "ASSIGNED",
  "RESERVED",
  "RETURNED",
];

export interface EligibilityUnitSnapshot {
  unitCode?: string;
  productName?: string | null;
  status: UnitStatus;
  unitCondition?: UnitCondition;
  nonAssemblable: boolean;
  assembledAt: Date | string | null;
  lastFinalQcAt?: Date | string | null;
  saleInvoiceNo?: string | null;
  inTransitOrderNo?: string | null;
  inTransitRouteLabel?: string | null;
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

function formatUnitLabel(unit: EligibilityUnitSnapshot): string {
  if (!unit.unitCode) return "Unit";
  return unit.productName ? `Cycle ${unit.unitCode} (${unit.productName})` : `Cycle ${unit.unitCode}`;
}

function blockedStatusReason(unit: EligibilityUnitSnapshot): string {
  const label = formatUnitLabel(unit);
  if (unit.inTransitOrderNo || unit.status === "TRANSFERRED") {
    const trf = unit.inTransitOrderNo
      ? ` on Stock Transfer ${unit.inTransitOrderNo}${unit.inTransitRouteLabel ? ` (${unit.inTransitRouteLabel})` : ""}`
      : " on a Stock Transfer";
    return `${label} is currently in transit${trf}. Receive the transfer at the destination warehouse first.`;
  }
  if (unit.status === "EXPECTED") {
    return `${label} has not been physically scanned in at Inward yet (status: EXPECTED). Complete physical receiving in Inward first.`;
  }
  if (unit.status === "SOLD") {
    const inv = unit.saleInvoiceNo ? ` (Invoice ${unit.saleInvoiceNo})` : "";
    return `${label} is already SOLD${inv} and is no longer in inventory.`;
  }
  if (unit.status === "DAMAGED" || unit.unitCondition === "DAMAGED") {
    return `${label} is marked DAMAGED (non-sellable). Clear or repair it in Stock Condition / Repair Queue first.`;
  }
  if (unit.unitCondition === "REPAIR") {
    return `${label} is in the Repair Queue (REPAIR condition). Complete the repair before workshop assembly or QC.`;
  }
  if (unit.status === "LOST" || unit.status === "RESET") {
    return `${label} is marked ${unit.status} and is not in active physical stock. Re-induct it via Stock Audit first.`;
  }
  return `${label} cannot be processed in workshop status ${unit.status}.`;
}

/**
 * Determines which assembly station activities a unit is eligible for.
 * - ASSEMBLY: first full build on an unassembled, assemblable live unit (`RECEIVED`, `PUT_AWAY`, `ASSIGNED`, `RESERVED`, `RETURNED`).
 * - DISPLAY_PREP: pedal fixing on an assembled sellable unit (never marks On Display).
 * - FINAL_QC: 6-point safety check on an assembled sellable unit before customer delivery.
 */
export function getEligibleActivities(
  unit: EligibilityUnitSnapshot
): ActivityEligibilityResult {
  const eligible: AssemblyActivityType[] = [];
  const locked: Array<{ activity: AssemblyActivityType; reason: string }> = [];

  if (
    Boolean(unit.inTransitOrderNo) ||
    DEAD_OR_BLOCKED_STATUSES.has(unit.status) ||
    unit.unitCondition === "DAMAGED" ||
    unit.unitCondition === "REPAIR"
  ) {
    const reason = blockedStatusReason(unit);
    return {
      eligible: [],
      locked: [
        { activity: "ASSEMBLY", reason },
        { activity: "DISPLAY_PREP", reason },
        { activity: "FINAL_QC", reason },
      ],
    };
  }

  const label = formatUnitLabel(unit);
  const isAssembled = Boolean(unit.assembledAt) || unit.status === "ASSEMBLED" || unit.nonAssemblable;

  if (unit.nonAssemblable) {
    locked.push({
      activity: "ASSEMBLY",
      reason: `${label} is marked No Assembly (pre-built / box-sale stock) and needs no workshop build.`,
    });
  } else if (unit.assembledAt || unit.status === "ASSEMBLED") {
    locked.push({
      activity: "ASSEMBLY",
      reason: `${label} is already assembled.`,
    });
  } else if (unit.status === "IN_ASSEMBLY") {
    locked.push({
      activity: "ASSEMBLY",
      reason: `${label} already has an assembly build in progress.`,
    });
  } else if ((ASSEMBLY_STARTABLE_STATUSES as readonly string[]).includes(unit.status)) {
    eligible.push("ASSEMBLY");
  } else {
    locked.push({
      activity: "ASSEMBLY",
      reason: `${label} is in status ${unit.status} and cannot start assembly.`,
    });
  }

  if (!isAssembled) {
    locked.push({
      activity: "DISPLAY_PREP",
      reason: `${label} is still unassembled (in box). Complete Assembly first.`,
    });
    locked.push({
      activity: "FINAL_QC",
      reason: `${label} is still unassembled (in box). Complete Assembly first.`,
    });
  } else if (unit.status === "RESERVED") {
    locked.push({
      activity: "DISPLAY_PREP",
      reason: `${label} is reserved for a customer order (use Final QC instead of Display Prep).`,
    });
    eligible.push("FINAL_QC");
  } else {
    eligible.push("DISPLAY_PREP");
    eligible.push("FINAL_QC");
  }

  return { eligible, locked };
}

export function checkUnitActivityEligibility(
  unit: EligibilityUnitSnapshot,
  activityType: AssemblyActivityType
): { ok: true } | { ok: false; httpStatus: 400 | 409; reason: string } {
  const result = getEligibleActivities(unit);
  if (result.eligible.includes(activityType)) {
    return { ok: true };
  }
  const reason =
    result.locked.find((l) => l.activity === activityType)?.reason ??
    `${formatUnitLabel(unit)} is not eligible for ${activityType}.`;
  return { ok: false, httpStatus: 409, reason };
}

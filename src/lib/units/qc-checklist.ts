export interface FinalQcCheckItem {
  key:
    | "brakes"
    | "gears_drivetrain"
    | "stem_handlebar_axles"
    | "tyres_wheels"
    | "bell_stand_accessories"
    | "ecycle_power";
  label: string;
  requiredForAll: boolean;
}

export const FINAL_QC_CHECKLIST: readonly FinalQcCheckItem[] = [
  {
    key: "brakes",
    label: "Brakes & stopping power",
    requiredForAll: true,
  },
  {
    key: "gears_drivetrain",
    label: "Gears & drivetrain shifting",
    requiredForAll: true,
  },
  {
    key: "stem_handlebar_axles",
    label: "Stem, handlebar & axle bolts",
    requiredForAll: true,
  },
  {
    key: "tyres_wheels",
    label: "Tyre pressure & wheel trueness",
    requiredForAll: true,
  },
  {
    key: "bell_stand_accessories",
    label: "Bell, stand & accessories",
    requiredForAll: true,
  },
  {
    key: "ecycle_power",
    label: "E-cycle battery, display & charger",
    requiredForAll: false,
  },
] as const;

export type FinalQcChecklistPayload = Partial<
  Record<FinalQcCheckItem["key"], boolean | "NA">
>;

/**
 * Validates the 6-point Final QC safety checklist.
 * Items 1-5 are always required; item 6 (e-cycle) is required when `isEcycle` is true.
 */
export function validateFinalQcChecklist(
  input: FinalQcChecklistPayload | null | undefined,
  isEcycle: boolean
): {
  valid: boolean;
  allPassed: boolean;
  normalized: Record<FinalQcCheckItem["key"], boolean | "NA">;
  missingLabels: string[];
} {
  const safe = input ?? {};
  const missingLabels: string[] = [];
  const normalized = {} as Record<FinalQcCheckItem["key"], boolean | "NA">;

  for (const item of FINAL_QC_CHECKLIST) {
    const val = safe[item.key];
    const required = item.requiredForAll || isEcycle;
    if (!required) {
      normalized[item.key] = "NA";
      continue;
    }
    if (val !== true) {
      missingLabels.push(item.label);
      normalized[item.key] = false;
    } else {
      normalized[item.key] = true;
    }
  }

  return {
    valid: missingLabels.length === 0,
    allPassed: missingLabels.length === 0,
    normalized,
    missingLabels,
  };
}

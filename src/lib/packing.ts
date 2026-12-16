export type PackingAssemblyType = "SKD" | "CKD";
export type CyclesPerBox = 1 | 2;

export interface PackingSubject {
  packingType?: string | null;
  cyclesPerBox?: number | null;
  name?: string | null;
  sku?: string | null;
  brandName?: string | null;
}

export interface ResolvedPacking {
  packingType: PackingAssemblyType;
  cyclesPerBox: CyclesPerBox;
  isSpecialPacking: boolean;
  /** Default label count per box/carton: 2 for 1-per-box SKD, 4 for 2-per-box CKD/special carton. */
  labelsPerBox: number;
  /** Standard stickers per bicycle (2 stickers per bicycle in both SKD [A|A] and CKD [A|B][A|B]). */
  labelsPerCycle: number;
  shortLabel: string;
  ruleDescription: string;
}

export interface PackingSummary {
  packingType: PackingAssemblyType;
  cyclesPerBox: CyclesPerBox;
  isSpecialPacking: boolean;
  bicycleCount: number;
  boxCount: number;
  serialCount: number;
  labelCount: number;
  shortLabel: string;
}

const SERIAL_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/**
 * Natural numeric comparator for serial numbers so `ECYC-9173-2` sorts before `ECYC-9173-10`.
 * Shared across label printing, carton pairing, and inward serial range displays.
 */
export function compareSerialCodes(a: string, b: string): number {
  return SERIAL_COLLATOR.compare(a, b);
}

/**
 * Normalizes a raw packing type string into SKD or CKD.
 */
export function normalizePackingType(val: string | null | undefined): PackingAssemblyType | null {
  if (!val) return null;
  const upper = val.trim().toUpperCase();
  if (upper === "CKD") return "CKD";
  if (upper === "SKD") return "SKD";
  return null;
}

/**
 * Default bicycles per box for a given packing type:
 * - SKD default: 1 bicycle per box
 * - CKD default: 2 bicycles per box
 */
export function defaultCyclesPerBox(packingType: PackingAssemblyType): CyclesPerBox {
  return packingType === "CKD" ? 2 : 1;
}

/**
 * Detects Cult Sport Xenon SKD special carton packing (2 bicycles per carton).
 */
export function isCultSportXenonSkd(subject: {
  name?: string | null;
  brandName?: string | null;
  sku?: string | null;
}): boolean {
  const combined = `${subject.brandName ?? ""} ${subject.name ?? ""} ${subject.sku ?? ""}`.toLowerCase();
  return combined.includes("xenon") && (combined.includes("cult") || combined.includes("cultsport"));
}

/**
 * Resolves the effective packing rule for a product or inward line item,
 * honoring explicit overrides (product master or confirmed inward override)
 * and Cult Sport Xenon SKD special 2-per-carton packing.
 */
export function resolveProductPacking(
  product?: PackingSubject | null,
  inwardOverride?: { packingType?: string | null; cyclesPerBox?: number | null } | null
): ResolvedPacking {
  const overrideType = normalizePackingType(inwardOverride?.packingType);
  const overrideCpb =
    inwardOverride?.cyclesPerBox === 2 ? 2 : inwardOverride?.cyclesPerBox === 1 ? 1 : null;

  const productType = normalizePackingType(product?.packingType);
  const productCpb = product?.cyclesPerBox === 2 ? 2 : product?.cyclesPerBox === 1 ? 1 : null;

  const packingType: PackingAssemblyType =
    overrideType ?? productType ?? "SKD";

  let cyclesPerBox: CyclesPerBox;
  if (overrideCpb !== null) {
    cyclesPerBox = overrideCpb;
  } else if (overrideType !== null) {
    // When an inward override specifies packingType without explicit cyclesPerBox,
    // follow the packing type's standard default (CKD=2, SKD=1).
    cyclesPerBox = defaultCyclesPerBox(overrideType);
  } else if (productCpb !== null) {
    // Honor explicit Product Master cyclesPerBox (including SKD 2/Box exceptions).
    cyclesPerBox = productCpb;
  } else {
    cyclesPerBox = defaultCyclesPerBox(packingType);
  }

  const isSpecialPacking = packingType === "SKD" && cyclesPerBox === 2;
  const labelsPerCycle = 2;
  const labelsPerBox = cyclesPerBox * labelsPerCycle;

  const shortLabel = isSpecialPacking
    ? "SKD · 2/Box"
    : packingType === "CKD"
      ? "CKD · 2/Box"
      : "SKD · 1/Box";

  const ruleDescription = isSpecialPacking
    ? "SKD Special Carton: 2 bicycles per carton, 2 unique serials, 4 labels ([A | B] / [A | B])"
    : packingType === "CKD"
      ? "CKD: 2 bicycles per box, 2 unique serials, 4 labels ([A | B] / [A | B])"
      : "SKD: 1 bicycle per box, 1 serial, 2 labels ([A | A])";

  return {
    packingType,
    cyclesPerBox,
    isSpecialPacking,
    labelsPerBox,
    labelsPerCycle,
    shortLabel,
    ruleDescription,
  };
}

/**
 * Computes box count, serial count, and label count from an exact bicycle piece count.
 * Never doubles bicycle quantity or serial count.
 */
export function computePackingSummary(params: {
  bicycleCount: number;
  packingType: PackingAssemblyType;
  cyclesPerBox: CyclesPerBox;
  isSpecialPacking?: boolean;
  singleReplacement?: boolean;
}): PackingSummary {
  const bicycleCount = Math.max(0, Math.floor(params.bicycleCount));
  const cyclesPerBox: CyclesPerBox = params.cyclesPerBox === 2 ? 2 : 1;
  const boxCount = bicycleCount === 0 ? 0 : Math.ceil(bicycleCount / cyclesPerBox);
  const serialCount = bicycleCount;
  const labelCount = params.singleReplacement ? bicycleCount : bicycleCount * 2;
  const isSpecialPacking =
    params.isSpecialPacking ?? (params.packingType === "SKD" && cyclesPerBox === 2);

  const shortLabel = isSpecialPacking
    ? "SKD · 2/Box"
    : params.packingType === "CKD"
      ? "CKD · 2/Box"
      : "SKD · 1/Box";

  return {
    packingType: params.packingType,
    cyclesPerBox,
    isSpecialPacking,
    bicycleCount,
    boxCount,
    serialCount,
    labelCount,
    shortLabel,
  };
}

export interface PackingIssue {
  sku: string;
  message: string;
}

/**
 * Flags missing or conflicting packaging configuration on a product/line item
 * rather than silently guessing.
 */
export function detectPackingConfigIssues(
  product?: PackingSubject | null,
  inwardOverride?: { packingType?: string | null; cyclesPerBox?: number | null } | null
): string[] {
  const issues: string[] = [];
  if (!product) return issues;
  const rawType = inwardOverride?.packingType ?? product.packingType;
  const rawCpb = inwardOverride?.cyclesPerBox ?? product.cyclesPerBox;
  const normType = normalizePackingType(rawType);

  if (!normType) {
    issues.push("Missing packingType in Product Master (defaulted to SKD)");
  }
  if (rawCpb !== 1 && rawCpb !== 2) {
    issues.push("Missing cyclesPerBox in Product Master");
  }
  if (normType === "CKD" && rawCpb === 1) {
    issues.push("Conflicting config: CKD is set to 1/Box (expected 2/Box)");
  }
  return issues;
}

export interface MixedPackingPlan<T> {
  sequence: T[];
  boxCount: number;
  bicycleCount: number;
  stickerCount: number;
  rowCount: number;
  skdBicycleCount: number;
  skdBoxCount: number;
  skdSpecialBicycleCount: number;
  skdSpecialBoxCount: number;
  ckdBicycleCount: number;
  ckdBoxCount: number;
  packingSummary: string;
  warnings: PackingIssue[];
}

/**
 * Builds the 2-across sticker sequence for thermal and A4/PDF printing:
 * - Single replacement (explicitly requested): [A]
 * - 1 bicycle per box (SKD): [A, A] -> 1 row [A | A]
 * - 2 bicycles per carton (CKD or 2-per-box SKD):
 *   Groups by `groupKey` (SKU + packing rule) so different SKUs NEVER pair together,
 *   while preserving serial number order within each group.
 *   Pairs consecutive 2-per-box units (A, B) -> [A, B, A, B] (2 rows: [A | B] / [A | B]).
 *   Any odd trailing 2-per-box unit C prints [C, C] -> 1 row [C | C].
 */
export function buildPairedLabelSequence<T>(
  items: T[],
  getPacking: (item: T) => { cyclesPerBox: CyclesPerBox; groupKey?: string },
  options?: { singleReplacement?: boolean }
): T[] {
  if (items.length === 0) return [];
  if (options?.singleReplacement) {
    return [...items];
  }

  // Partition into SKU/packing groups in first-seen order while keeping serial order inside each group.
  const hasGroupKeys = items.some((item) => Boolean(getPacking(item).groupKey));
  const groups: T[][] = [];
  if (hasGroupKeys) {
    const groupMap = new Map<string, T[]>();
    for (const item of items) {
      const { cyclesPerBox, groupKey } = getPacking(item);
      const key = groupKey || `__ungrouped_${cyclesPerBox}`;
      let list = groupMap.get(key);
      if (!list) {
        list = [];
        groupMap.set(key, list);
        groups.push(list);
      }
      list.push(item);
    }
  } else {
    groups.push(items);
  }

  const out: T[] = [];
  for (const groupItems of groups) {
    let pendingTwoPerBox: T | null = null;
    for (const item of groupItems) {
      const { cyclesPerBox } = getPacking(item);
      if (cyclesPerBox === 2) {
        if (pendingTwoPerBox === null) {
          pendingTwoPerBox = item;
        } else {
          // Pair two bicycles of the same SKU in one 2-per-box carton:
          // Row 1: [A | B]
          // Row 2: [A | B]
          out.push(pendingTwoPerBox, item, pendingTwoPerBox, item);
          pendingTwoPerBox = null;
        }
      } else {
        if (pendingTwoPerBox !== null) {
          out.push(pendingTwoPerBox, pendingTwoPerBox);
          pendingTwoPerBox = null;
        }
        // 1 bicycle per box (SKD): [A | A]
        out.push(item, item);
      }
    }
    if (pendingTwoPerBox !== null) {
      // Unpaired trailing unit (e.g. odd count or single reprint): [A | A]
      out.push(pendingTwoPerBox, pendingTwoPerBox);
    }
  }

  return out;
}

/**
 * Shared backend/frontend printing plan calculator for any list of bicycle units
 * (single SKU or mixed SKD/CKD bin/queue).
 */
export function computeMixedPackingPlan<T>(
  items: T[],
  getPacking: (item: T) => {
    sku: string;
    packingType: PackingAssemblyType;
    cyclesPerBox: CyclesPerBox;
    packingLabel?: string;
    warning?: string | null;
  },
  options?: { singleReplacement?: boolean }
): MixedPackingPlan<T> {
  const singleReplacement = Boolean(options?.singleReplacement);
  const sequence = buildPairedLabelSequence(
    items,
    (item) => {
      const p = getPacking(item);
      return {
        cyclesPerBox: p.cyclesPerBox === 2 ? 2 : 1,
        groupKey: `${p.sku}::${p.packingType}::${p.cyclesPerBox === 2 ? 2 : 1}`,
      };
    },
    { singleReplacement }
  );

  // Count boxes per SKU+packing group so odd 2/box units of different SKUs never merge into one box.
  const groupCounts = new Map<
    string,
    { packingType: PackingAssemblyType; cyclesPerBox: CyclesPerBox; count: number; label: string }
  >();
  const labelOrder = new Set<string>();
  const warningMap = new Map<string, string>();

  let skdBicycleCount = 0;
  let skdSpecialBicycleCount = 0;
  let ckdBicycleCount = 0;

  for (const item of items) {
    const p = getPacking(item);
    const cpb: CyclesPerBox = p.cyclesPerBox === 2 ? 2 : 1;
    const pType: PackingAssemblyType = p.packingType === "CKD" ? "CKD" : "SKD";
    const label =
      p.packingLabel ||
      (pType === "SKD" && cpb === 2 ? "SKD · 2/Box" : pType === "CKD" ? "CKD · 2/Box" : "SKD · 1/Box");
    labelOrder.add(label);

    if (p.warning && !warningMap.has(p.sku)) {
      warningMap.set(p.sku, p.warning);
    }

    if (pType === "CKD") ckdBicycleCount += 1;
    else if (cpb === 2) skdSpecialBicycleCount += 1;
    else skdBicycleCount += 1;

    const gKey = `${p.sku}::${pType}::${cpb}`;
    const existing = groupCounts.get(gKey);
    if (existing) {
      existing.count += 1;
    } else {
      groupCounts.set(gKey, { packingType: pType, cyclesPerBox: cpb, count: 1, label });
    }
  }

  let boxCount = 0;
  let skdBoxCount = 0;
  let skdSpecialBoxCount = 0;
  let ckdBoxCount = 0;

  for (const g of groupCounts.values()) {
    const boxes = Math.ceil(g.count / g.cyclesPerBox);
    boxCount += boxes;
    if (g.packingType === "CKD") ckdBoxCount += boxes;
    else if (g.cyclesPerBox === 2) skdSpecialBoxCount += boxes;
    else skdBoxCount += boxes;
  }

  const bicycleCount = items.length;
  const stickerCount = sequence.length;
  const rowCount = Math.ceil(stickerCount / 2);
  const packingSummary = labelOrder.size > 0 ? [...labelOrder].join(" + ") : "SKD · 1/Box";
  const warnings: PackingIssue[] = [...warningMap.entries()].map(([sku, message]) => ({ sku, message }));

  return {
    sequence,
    boxCount,
    bicycleCount,
    stickerCount,
    rowCount,
    skdBicycleCount,
    skdBoxCount,
    skdSpecialBicycleCount,
    skdSpecialBoxCount,
    ckdBicycleCount,
    ckdBoxCount,
    packingSummary,
    warnings,
  };
}

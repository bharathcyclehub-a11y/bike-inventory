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

  const specialXenon = Boolean(product && isCultSportXenonSkd(product));

  const packingType: PackingAssemblyType =
    overrideType ?? productType ?? "SKD";

  let cyclesPerBox: CyclesPerBox;
  if (overrideCpb !== null) {
    cyclesPerBox = overrideCpb;
  } else if (overrideType !== null) {
    // When an inward override specifies packingType without explicit cyclesPerBox,
    // follow the packing type's standard default (unless special Xenon SKD with 2/box).
    cyclesPerBox =
      overrideType === "CKD" ? 2 : specialXenon && productCpb === 2 ? 2 : 1;
  } else if (productCpb !== null) {
    // Honor explicit Product Master cyclesPerBox, while ensuring Cult Sport Xenon SKD
    // defaults to 2/box if still at legacy unconfigured default (SKD + 1) unless explicitly overridden.
    if (specialXenon && packingType === "SKD" && productCpb === 1 && !product?.packingType) {
      cyclesPerBox = 2;
    } else {
      cyclesPerBox = productCpb;
    }
  } else {
    cyclesPerBox =
      packingType === "CKD" ? 2 : specialXenon ? 2 : 1;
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

/**
 * Builds the 2-across sticker sequence for thermal and A4/PDF printing:
 * - Single replacement (explicitly requested): [A]
 * - 1 bicycle per box (SKD): [A, A] -> 1 row [A | A]
 * - 2 bicycles per carton (CKD or 2-per-box SKD):
 *   Pairs consecutive 2-per-box units (A, B) -> [A, B, A, B] (2 rows: [A | B] / [A | B])
 *   Any odd trailing 2-per-box unit C prints [C, C] -> 1 row [C | C]
 */
export function buildPairedLabelSequence<T>(
  items: T[],
  getPacking: (item: T) => { cyclesPerBox: CyclesPerBox },
  options?: { singleReplacement?: boolean }
): T[] {
  if (items.length === 0) return [];
  if (options?.singleReplacement) {
    return [...items];
  }

  const out: T[] = [];
  let pendingTwoPerBox: T | null = null;

  for (const item of items) {
    const { cyclesPerBox } = getPacking(item);
    if (cyclesPerBox === 2) {
      if (pendingTwoPerBox === null) {
        pendingTwoPerBox = item;
      } else {
        // Pair two bicycles in one 2-per-box carton:
        // Row 1: [A | B]
        // Row 2: [A | B]
        out.push(pendingTwoPerBox, item, pendingTwoPerBox, item);
        pendingTwoPerBox = null;
      }
    } else {
      if (pendingTwoPerBox !== null) {
        // Flush unpaired 2-per-box unit before switching to a 1-per-box unit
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

  return out;
}

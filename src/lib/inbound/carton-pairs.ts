import {
  compareSerialCodes,
  computePackingSummary,
  resolveProductPacking,
  type CyclesPerBox,
  type PackingAssemblyType,
} from "@/lib/packing";

export interface CartonUnitLike {
  id: string;
  unitCode: string;
  status: string;
  unitCondition?: string | null;
  inboundLineItemId?: string | null;
  productId: string;
  binId?: string | null;
  bin?: { id: string; code: string; name?: string | null } | null;
  receivedAt?: Date | string | null;
  receivedBy?: { id?: string; name: string } | null;
}

export interface CartonLineLike {
  id: string;
  productId?: string | null;
  productName: string;
  sku?: string | null;
  quantity: number;
  isSerialized?: boolean;
  packingType?: string | null;
  cyclesPerBox?: number | null;
  product?: {
    id: string;
    name: string;
    sku: string;
    packingType?: string | null;
    cyclesPerBox?: number | null;
    brand?: { name: string } | null;
  } | null;
}

export interface ResolvedCartonGroup<U extends CartonUnitLike = CartonUnitLike> {
  cartonNumber: number;
  totalCartonsInLine: number;
  lineItemId: string;
  sku: string;
  productName: string;
  packingType: PackingAssemblyType;
  cyclesPerBox: CyclesPerBox;
  packingLabel: string;
  units: U[];
  isTwoBikeCarton: boolean;
  allReceived: boolean;
}

/**
 * Deterministically groups a line item's pre-generated units into physical cartons
 * in natural serial number order, matching `buildPairedLabelSequence` in `src/lib/packing.ts`.
 *
 * Rules:
 * - SKD (1/Box): 1 serial per carton.
 * - CKD (2/Box) & SKD Special (2/Box): pairs consecutive serials of the SAME line item / SKU
 *   ([1, 2], [3, 4], ...). An odd trailing unit forms a 1-bicycle carton ([N]).
 * - Never pairs across different line items or different SKUs.
 * - Never invents new serial numbers.
 */
export function buildLineCartonGroups<U extends CartonUnitLike>(
  line: CartonLineLike,
  allShipmentUnits: readonly U[]
): ResolvedCartonGroup<U>[] {
  const lineUnits = allShipmentUnits
    .filter(
      (u) =>
        u.inboundLineItemId === line.id ||
        (!u.inboundLineItemId && Boolean(line.productId) && u.productId === line.productId)
    )
    .sort((a, b) => compareSerialCodes(a.unitCode, b.unitCode));

  if (lineUnits.length === 0) return [];

  const resolved = resolveProductPacking(
    {
      packingType: line.product?.packingType,
      cyclesPerBox: line.product?.cyclesPerBox,
      name: line.product?.name ?? line.productName,
      sku: line.product?.sku ?? line.sku,
      brandName: line.product?.brand?.name ?? null,
    },
    {
      packingType: line.packingType,
      cyclesPerBox: line.cyclesPerBox,
    }
  );

  const step = resolved.cyclesPerBox === 2 ? 2 : 1;
  const totalCartonsInLine = Math.ceil(lineUnits.length / step);
  const sku = line.product?.sku || line.sku || "SKU";
  const productName = line.product?.name || line.productName;

  const groups: ResolvedCartonGroup<U>[] = [];
  for (let i = 0; i < lineUnits.length; i += step) {
    const slice = lineUnits.slice(i, i + step);
    groups.push({
      cartonNumber: Math.floor(i / step) + 1,
      totalCartonsInLine,
      lineItemId: line.id,
      sku,
      productName,
      packingType: resolved.packingType,
      cyclesPerBox: resolved.cyclesPerBox,
      packingLabel: resolved.shortLabel,
      units: slice,
      isTwoBikeCarton: slice.length === 2,
      allReceived: slice.every((u) => u.status !== "EXPECTED"),
    });
  }

  return groups;
}

/**
 * Finds the exact physical carton containing `unitId` (and its linked carton partner, if 2/Box).
 */
export function findCartonForUnit<U extends CartonUnitLike>(
  unit: U,
  lines: readonly CartonLineLike[],
  allShipmentUnits: readonly U[]
): ResolvedCartonGroup<U> | null {
  const line =
    lines.find((l) => l.id === unit.inboundLineItemId) ??
    lines.find((l) => Boolean(l.productId) && l.productId === unit.productId) ??
    null;
  if (!line) return null;

  const cartons = buildLineCartonGroups(line, allShipmentUnits);
  return cartons.find((c) => c.units.some((u) => u.id === unit.id)) ?? null;
}

/**
 * Computes shipment-wide carton & bicycle totals (expected, received, pending)
 * respecting SKD 1/Box, CKD 2/Box, and SKD 2/Box packing rules.
 */
export function computeShipmentCartonProgress<U extends CartonUnitLike>(
  lines: readonly CartonLineLike[],
  units: readonly U[]
): {
  expectedBicycles: number;
  receivedBicycles: number;
  damagedBicycles: number;
  pendingBicycles: number;
  expectedBoxes: number;
  receivedBoxes: number;
  pendingBoxes: number;
  packingLabels: string[];
} {
  let expectedBicycles = 0;
  let receivedBicycles = 0;
  let damagedBicycles = 0;
  let expectedBoxes = 0;
  let receivedBoxes = 0;
  const labelSet = new Set<string>();

  for (const line of lines) {
    const cartons = buildLineCartonGroups(line, units);
    if (cartons.length > 0) {
      for (const carton of cartons) {
        labelSet.add(carton.packingLabel);
        expectedBoxes += 1;
        if (carton.allReceived) receivedBoxes += 1;
        for (const u of carton.units) {
          expectedBicycles += 1;
          if (u.status === "DAMAGED" || u.unitCondition === "DAMAGED") {
            damagedBicycles += 1;
          }
          if (u.status !== "EXPECTED") {
            receivedBicycles += 1;
          }
        }
      }
    } else if (line.isSerialized) {
      const resolved = resolveProductPacking(
        {
          packingType: line.product?.packingType,
          cyclesPerBox: line.product?.cyclesPerBox,
          name: line.product?.name ?? line.productName,
          sku: line.product?.sku ?? line.sku,
          brandName: line.product?.brand?.name ?? null,
        },
        { packingType: line.packingType, cyclesPerBox: line.cyclesPerBox }
      );
      const summary = computePackingSummary({
        bicycleCount: line.quantity,
        packingType: resolved.packingType,
        cyclesPerBox: resolved.cyclesPerBox,
        isSpecialPacking: resolved.isSpecialPacking,
      });
      labelSet.add(summary.shortLabel);
      expectedBicycles += summary.bicycleCount;
      expectedBoxes += summary.boxCount;
    }
  }

  return {
    expectedBicycles,
    receivedBicycles,
    damagedBicycles,
    pendingBicycles: Math.max(0, expectedBicycles - receivedBicycles),
    expectedBoxes,
    receivedBoxes,
    pendingBoxes: Math.max(0, expectedBoxes - receivedBoxes),
    packingLabels: [...labelSet],
  };
}

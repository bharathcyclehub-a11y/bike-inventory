// @ts-nocheck — Node 24 native TS runner uses explicit .ts extension
import assert from "node:assert/strict";
import test from "node:test";
import {
  computeMixedPackingPlan,
  detectPackingConfigIssues,
  resolveProductPacking,
} from "../src/lib/packing.ts";

interface MockUnit {
  id: string;
  unitCode: string;
  sku: string;
  packingType: "SKD" | "CKD";
  cyclesPerBox: 1 | 2;
}

function makeUnits(count: number, sku: string, packingType: "SKD" | "CKD", cyclesPerBox: 1 | 2, start = 1): MockUnit[] {
  return Array.from({ length: count }, (_, idx) => {
    const n = start + idx;
    return {
      id: `${sku}-${n}`,
      unitCode: `U-${String(n).padStart(6, "0")}`,
      sku,
      packingType,
      cyclesPerBox,
    };
  });
}

test("Scenario 1: Single SKD (1 bicycle -> 2 stickers, 1 row [A|A])", () => {
  const units = makeUnits(1, "SKD-1", "SKD", 1);
  const plan = computeMixedPackingPlan(units, (u) => u);
  assert.equal(plan.bicycleCount, 1);
  assert.equal(plan.boxCount, 1);
  assert.equal(plan.stickerCount, 2);
  assert.equal(plan.rowCount, 1);
  assert.deepEqual(
    plan.sequence.map((u) => u.unitCode),
    ["U-000001", "U-000001"]
  );
});

test("Scenario 2: Single CKD carton (2 bicycles -> 4 stickers, 2 rows [A|B]/[A|B])", () => {
  const units = makeUnits(2, "CKD-1", "CKD", 2);
  const plan = computeMixedPackingPlan(units, (u) => u);
  assert.equal(plan.bicycleCount, 2);
  assert.equal(plan.boxCount, 1);
  assert.equal(plan.stickerCount, 4);
  assert.equal(plan.rowCount, 2);
  assert.deepEqual(
    plan.sequence.map((u) => u.unitCode),
    ["U-000001", "U-000002", "U-000001", "U-000002"]
  );
});

test("Scenario 3: Xenon SKD 2/Box (2 bicycles -> 4 stickers, 2 rows [A|B]/[A|B])", () => {
  const resolved = resolveProductPacking({
    sku: "C20-10089",
    name: "XENON 20T SS IC BEIGE",
    packingType: "SKD",
    cyclesPerBox: 2,
  });
  assert.equal(resolved.packingType, "SKD");
  assert.equal(resolved.cyclesPerBox, 2);
  assert.equal(resolved.isSpecialPacking, true);

  const units = makeUnits(2, "C20-10089", "SKD", 2);
  const plan = computeMixedPackingPlan(units, (u) => u);
  assert.equal(plan.bicycleCount, 2);
  assert.equal(plan.boxCount, 1);
  assert.equal(plan.stickerCount, 4);
  assert.equal(plan.rowCount, 2);
  assert.deepEqual(
    plan.sequence.map((u) => u.unitCode),
    ["U-000001", "U-000002", "U-000001", "U-000002"]
  );
});

test("Scenario 4: Three CKD cartons (6 bicycles -> 12 stickers, 6 rows)", () => {
  const units = makeUnits(6, "CKD-3", "CKD", 2);
  const plan = computeMixedPackingPlan(units, (u) => u);
  assert.equal(plan.bicycleCount, 6);
  assert.equal(plan.boxCount, 3);
  assert.equal(plan.stickerCount, 12);
  assert.equal(plan.rowCount, 6);
});

test("Scenario 5: Mixed SKD and CKD (10 bicycles -> 20 stickers, 10 rows)", () => {
  const skd = makeUnits(4, "SKD-MIX", "SKD", 1, 1);
  const ckd = makeUnits(6, "CKD-MIX", "CKD", 2, 10);
  // Interleave them to prove grouping preserves SKU cartons & serial order
  const mixed = [skd[0], ckd[0], skd[1], ckd[1], ckd[2], skd[2], ckd[3], ckd[4], skd[3], ckd[5]];
  const plan = computeMixedPackingPlan(mixed, (u) => u);
  assert.equal(plan.bicycleCount, 10);
  assert.equal(plan.boxCount, 4 + 3);
  assert.equal(plan.stickerCount, 20);
  assert.equal(plan.rowCount, 10);
});

test("Scenario 6: Mixed bin (93 bicycles -> 186 stickers, 93 rows)", () => {
  const units: MockUnit[] = [
    ...makeUnits(60, "SKD-BIN", "SKD", 1, 1),
    ...makeUnits(28, "CKD-BIN-A", "CKD", 2, 100),
    ...makeUnits(5, "XENON-BIN", "SKD", 2, 200),
  ];
  const plan = computeMixedPackingPlan(units, (u) => u);
  assert.equal(plan.bicycleCount, 93);
  assert.equal(plan.boxCount, 60 + 14 + 3);
  assert.equal(plan.stickerCount, 186);
  assert.equal(plan.rowCount, 93);
});

test("Scenario 7: Single replacement (1 bicycle -> 1 sticker, 1 row [A])", () => {
  const units = makeUnits(1, "SKD-1", "SKD", 1);
  const plan = computeMixedPackingPlan(units, (u) => u, { singleReplacement: true });
  assert.equal(plan.bicycleCount, 1);
  assert.equal(plan.stickerCount, 1);
  assert.equal(plan.rowCount, 1);
  assert.deepEqual(
    plan.sequence.map((u) => u.unitCode),
    ["U-000001"]
  );
});

test("Different 2/Box SKUs never pair together & odd quantities use [A|A]", () => {
  const ckdA = makeUnits(1, "SKU-A", "CKD", 2, 1);
  const ckdB = makeUnits(1, "SKU-B", "CKD", 2, 2);
  const plan = computeMixedPackingPlan([...ckdA, ...ckdB], (u) => u);
  assert.equal(plan.boxCount, 2);
  assert.equal(plan.bicycleCount, 2);
  assert.equal(plan.stickerCount, 4);
  assert.equal(plan.rowCount, 2);
  assert.deepEqual(
    plan.sequence.map((u) => u.unitCode),
    ["U-000001", "U-000001", "U-000002", "U-000002"]
  );
});

test("resolveProductPacking never hardcodes product names; honors explicit cyclesPerBox", () => {
  const xenonExplicit1 = resolveProductPacking({
    name: "Cultsport Xenon 20T",
    packingType: "SKD",
    cyclesPerBox: 1,
  });
  assert.equal(xenonExplicit1.cyclesPerBox, 1);

  const missingConfig = detectPackingConfigIssues({
    sku: "TEST-MISSING",
    packingType: null,
    cyclesPerBox: null,
  });
  assert.ok(missingConfig.length >= 2);
});

import assert from "node:assert/strict";
import test from "node:test";
import type { UnitStatus } from "@prisma/client";
import {
  parseScannedUnitInput,
  doesScanMatchUnit,
  resolveInventoryUnitByScan,
  PROMO_QR_REJECTION_MESSAGE,
} from "../src/lib/units/barcode-resolution";
import {
  ASSEMBLY_STARTABLE_STATUSES,
  checkUnitActivityEligibility,
  getEligibleActivities,
} from "../src/lib/units/activity-eligibility";
import {
  SENDABLE_UNIT_STATUSES,
  transferableUnitsWhere,
} from "../src/lib/transfers/sendable-units";

test("parseScannedUnitInput handles prefixes, zero-padded serials, legacy U-XXXXXX, bare-core serials, QR URLs, and rejects store promo QR", () => {
  // 1. Store promo QR on top-right of 40x30 sticker must be rejected with clear guidance
  const promo1 = parseScannedUnitInput("https://bharathcyclehub.store");
  assert.equal(promo1.kind, "PROMO_QR");

  const promo2 = parseScannedUnitInput("https://bicyclecare.in/");
  assert.equal(promo2.kind, "PROMO_QR");

  // 2. Customer / unit /p/<token> QR URL extracts publicQrToken cleanly
  const qrUnit = parseScannedUnitInput("https://bicyclecare.in/p/qr_tok_abc123XYZ");
  assert.equal(qrUnit.kind, "CODE");
  if (qrUnit.kind === "CODE") {
    assert.equal(qrUnit.qrToken, "qr_tok_abc123XYZ");
  }

  // 3. Prefixes (`UNIT:`, `SN:`, `S/N:`) and zero-padded serials (`ECYC-7001-0022` <-> `ECYC-7001-22`)
  const padded = parseScannedUnitInput("  UNIT: ecyc-7001-0022 \u200B ");
  assert.equal(padded.kind, "CODE");
  if (padded.kind === "CODE") {
    assert.equal(padded.normalizedCode, "ECYC-7001-0022");
    assert.ok(padded.codeCandidates.includes("ECYC-7001-22"));
    assert.ok(padded.codeCandidates.includes("ECYC-7001-0022"));
  }

  const unpadded = parseScannedUnitInput("SN: ECYC-7001-22");
  assert.equal(unpadded.kind, "CODE");
  if (unpadded.kind === "CODE") {
    assert.equal(unpadded.normalizedCode, "ECYC-7001-22");
    assert.ok(unpadded.codeCandidates.includes("ECYC-7001-22"));
    assert.ok(unpadded.codeCandidates.includes("ECYC-7001-0022"));
  }

  // 4. Legacy U-XXXXXX (`U-008919` <-> `U-8919` <-> `U8919`)
  const legShort = parseScannedUnitInput("u-8919");
  assert.equal(legShort.kind, "CODE");
  if (legShort.kind === "CODE") {
    assert.ok(legShort.codeCandidates.includes("U-008919"));
    assert.ok(legShort.codeCandidates.includes("U-8919"));
  }

  const legNoDash = parseScannedUnitInput("U8920");
  assert.equal(legNoDash.kind, "CODE");
  if (legNoDash.kind === "CODE") {
    assert.ok(legNoDash.codeCandidates.includes("U-008920"));
  }

  // 5. Legacy Zoho bare-core serial (`9158-6` with knownSku `C275SS-9158` -> `C275SS-9158-6`)
  const bareWithSku = parseScannedUnitInput("9158-6", ["C275SS-9158"]);
  assert.equal(bareWithSku.kind, "CODE");
  if (bareWithSku.kind === "CODE") {
    assert.ok(bareWithSku.codeCandidates.includes("C275SS-9158-6"));
    assert.deepEqual(bareWithSku.bareNumericCore, { core: "9158", seq: "6" });
  }
});

test("doesScanMatchUnit matches unitCode, zero-padded alias, legacy U-XXXXXX, bare-core serial, frameNumber, and publicQrToken", () => {
  const doodleUnit = {
    unitCode: "ECYC-7001-22",
    frameNumber: "FRM-DOODLE-22",
    publicQrToken: "tok_doodle_22",
    productSku: "ECYC-7001",
  };

  assert.equal(doesScanMatchUnit("ECYC-7001-22", doodleUnit).matched, true);
  assert.equal(doesScanMatchUnit("UNIT:ecyc-7001-22", doodleUnit).matched, true);
  assert.equal(doesScanMatchUnit("SN: ECYC-7001-0022", doodleUnit).matched, true);
  assert.equal(doesScanMatchUnit("7001-22", doodleUnit).matched, true);
  assert.equal(doesScanMatchUnit("frm-doodle-22", doodleUnit).matched, true);
  assert.equal(doesScanMatchUnit("https://bicyclecare.in/p/tok_doodle_22", doodleUnit).matched, true);

  const promoCheck = doesScanMatchUnit("https://bharathcyclehub.store", doodleUnit);
  assert.equal(promoCheck.matched, false);
  if (!promoCheck.matched) {
    assert.equal(promoCheck.isPromoQr, true);
  }
  assert.equal(doesScanMatchUnit("ECYC-7001-23", doodleUnit).matched, false);

  const legacyUnit = {
    unitCode: "U-008919",
    frameNumber: null,
    publicQrToken: null,
    productSku: "C20-10231",
  };
  assert.equal(doesScanMatchUnit("U-008919", legacyUnit).matched, true);
  assert.equal(doesScanMatchUnit("U-8919", legacyUnit).matched, true);
  assert.equal(doesScanMatchUnit("u8919", legacyUnit).matched, true);
});

test("resolveInventoryUnitByScan rejects store promo QR, resolves bare-core fallback unambiguously, and blocks ambiguous bare-core", async () => {
  type FakeProd = { id: string; sku: string };
  type FakeRow = { id: string; productId: string; unitCode: string; warehouseId: string; status: string };

  const fakeProds: FakeProd[] = [
    { id: "p1", sku: "ECYC-7001" },
    { id: "p2", sku: "C275SS-9158" },
    { id: "p3", sku: "C26SS-9999" },
    { id: "p4", sku: "C29SS-9999" },
  ];

  const fakeUnits: FakeRow[] = [
    { id: "u1", productId: "p1", unitCode: "ECYC-7001-22", warehouseId: "wh-godown", status: "PUT_AWAY" },
    { id: "u2", productId: "p2", unitCode: "C275SS-9158-6", warehouseId: "wh-floor", status: "PUT_AWAY" },
    { id: "u3", productId: "p3", unitCode: "C26SS-9999-1", warehouseId: "wh-godown", status: "PUT_AWAY" },
    { id: "u4", productId: "p4", unitCode: "C29SS-9999-1", warehouseId: "wh-floor", status: "PUT_AWAY" },
  ];

  const fakeDb = {
    product: {
      findMany: async ({ where }: { where: { OR?: Array<{ sku?: { endsWith?: string; equals?: string } }> } }) => {
        const ors = where.OR ?? [];
        return fakeProds.filter((p) =>
          ors.some((o) => {
            if (o.sku?.endsWith) return p.sku.toUpperCase().endsWith(o.sku.endsWith.toUpperCase());
            if (o.sku?.equals) return p.sku.toUpperCase() === o.sku.equals.toUpperCase();
            return false;
          })
        );
      },
    },
    inventoryUnit: {
      findFirst: async () => null,
      findMany: async ({
        where,
      }: {
        where: {
          productId?: { in: string[] };
          OR?: Array<{ unitCode?: { equals: string }; frameNumber?: { equals: string } }>;
        };
      }) => {
        const codes = (where.OR ?? [])
          .map((o) => o.unitCode?.equals?.toUpperCase())
          .filter((s): s is string => Boolean(s));
        return fakeUnits.filter((u) => {
          if (where.productId?.in && !where.productId.in.includes(u.productId)) return false;
          return codes.includes(u.unitCode.toUpperCase());
        });
      },
    },
  };

  // Promo QR rejection
  const promoRes = await resolveInventoryUnitByScan(fakeDb as never, "https://bharathcyclehub.store", {});
  assert.equal(promoRes.ok, false);
  if (!promoRes.ok) {
    assert.equal(promoRes.code, "PROMO_QR");
    assert.equal(promoRes.reason, PROMO_QR_REJECTION_MESSAGE);
  }

  // Exact + zero-padded resolution for PUT_AWAY ECYC-7001-22
  const exactRes = await resolveInventoryUnitByScan(fakeDb as never, "ECYC-7001-0022", {});
  assert.equal(exactRes.ok, true);
  if (exactRes.ok) {
    assert.equal((exactRes.unit as unknown as FakeRow).unitCode, "ECYC-7001-22");
  }

  // Unambiguous bare-core resolution (`9158-6` -> `C275SS-9158-6`)
  const bareOk = await resolveInventoryUnitByScan(fakeDb as never, "9158-6", {});
  assert.equal(bareOk.ok, true);
  if (bareOk.ok) {
    assert.equal((bareOk.unit as unknown as FakeRow).unitCode, "C275SS-9158-6");
    assert.equal(bareOk.matchedVia, "LEGACY_NUMERIC_CORE");
  }

  // Ambiguous bare-core (`9999-1` matches C26SS-9999-1 and C29SS-9999-1) -> 409 AMBIGUOUS_LEGACY_BARCODE
  const bareAmb = await resolveInventoryUnitByScan(fakeDb as never, "9999-1", {});
  assert.equal(bareAmb.ok, false);
  if (!bareAmb.ok) {
    assert.equal(bareAmb.code, "AMBIGUOUS_LEGACY_BARCODE");
    assert.equal(bareAmb.httpStatus, 409);
  }
});

test("checkUnitActivityEligibility accepts RECEIVED, PUT_AWAY, ASSIGNED, RESERVED, RETURNED for ASSEMBLY and preserves all safety restrictions", () => {
  const startable: UnitStatus[] = ["RECEIVED", "PUT_AWAY", "ASSIGNED", "RESERVED", "RETURNED"];
  for (const st of startable) {
    assert.ok(ASSEMBLY_STARTABLE_STATUSES.includes(st));
    const res = checkUnitActivityEligibility(
      {
        unitCode: "ECYC-7001-22",
        productName: "DOODLE V4",
        status: st,
        unitCondition: "SELL",
        nonAssemblable: false,
        assembledAt: null,
      },
      "ASSEMBLY"
    );
    assert.equal(res.ok, true, `Expected status ${st} to be eligible for ASSEMBLY`);
  }

  // EXPECTED -> blocked
  const expectedRes = checkUnitActivityEligibility(
    {
      unitCode: "ECYC-7001-22",
      status: "EXPECTED",
      unitCondition: "SELL",
      nonAssemblable: false,
      assembledAt: null,
    },
    "ASSEMBLY"
  );
  assert.equal(expectedRes.ok, false);

  // IN_TRANSIT -> blocked across ASSEMBLY, DISPLAY_PREP, FINAL_QC
  for (const act of ["ASSEMBLY", "DISPLAY_PREP", "FINAL_QC"] as const) {
    const transitRes = checkUnitActivityEligibility(
      {
        unitCode: "ECYC-7001-22",
        status: act === "ASSEMBLY" ? "PUT_AWAY" : "ASSEMBLED",
        unitCondition: "SELL",
        nonAssemblable: false,
        assembledAt: act === "ASSEMBLY" ? null : new Date(),
        inTransitOrderNo: "TRF-202612-0099",
      },
      act
    );
    assert.equal(transitRes.ok, false);
    if (!transitRes.ok) {
      assert.match(transitRes.reason, /TRF-202612-0099/);
    }
  }

  // DAMAGED / REPAIR -> blocked
  const damagedRes = checkUnitActivityEligibility(
    {
      unitCode: "ECYC-7001-22",
      status: "PUT_AWAY",
      unitCondition: "DAMAGED",
      nonAssemblable: false,
      assembledAt: null,
    },
    "ASSEMBLY"
  );
  assert.equal(damagedRes.ok, false);

  // nonAssemblable -> blocked for ASSEMBLY & FINAL_QC
  const nonAsm = checkUnitActivityEligibility(
    {
      unitCode: "ACC-100-1",
      status: "PUT_AWAY",
      unitCondition: "SELL",
      nonAssemblable: true,
      assembledAt: null,
    },
    "ASSEMBLY"
  );
  assert.equal(nonAsm.ok, false);

  // ASSEMBLED -> eligible for FINAL_QC and DISPLAY_PREP, not ASSEMBLY
  const eligAssembled = getEligibleActivities({
    status: "ASSEMBLED",
    unitCondition: "SELL",
    nonAssemblable: false,
    assembledAt: new Date(),
  });
  assert.deepEqual(eligAssembled.eligible, ["DISPLAY_PREP", "FINAL_QC"]);
});

test("transferableUnitsWhere includes PUT_AWAY & ASSEMBLED units while excluding IN_ASSEMBLY, active bench tasks, IN_TRANSIT, and active reservations", () => {
  for (const st of ["RECEIVED", "PUT_AWAY", "ASSIGNED", "ASSEMBLED", "RESERVED", "RETURNED"] as UnitStatus[]) {
    assert.ok(SENDABLE_UNIT_STATUSES.includes(st));
  }
  assert.equal(SENDABLE_UNIT_STATUSES.includes("IN_ASSEMBLY"), false);
  assert.equal(SENDABLE_UNIT_STATUSES.includes("EXPECTED"), false);
  assert.equal(SENDABLE_UNIT_STATUSES.includes("SOLD"), false);
  assert.equal(SENDABLE_UNIT_STATUSES.includes("DAMAGED"), false);

  const where = transferableUnitsWhere({
    warehouseId: "wh-1",
    allowReservedForDeliveryId: "del-123",
  });
  assert.equal(where.warehouseId, "wh-1");
  assert.deepEqual(where.unitCondition, { not: "DAMAGED" });
  assert.ok(Array.isArray(where.OR) && where.OR.length === 3);
});

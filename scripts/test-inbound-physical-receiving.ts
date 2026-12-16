import assert from "node:assert/strict";
import test from "node:test";
import { compareSerialCodes } from "../src/lib/packing";
import {
  buildLineCartonGroups,
  computeShipmentCartonProgress,
  findCartonForUnit,
} from "../src/lib/inbound/carton-pairs";
import {
  assertViewerCanAccessShipment,
  redactShipmentFinancials,
  type InboundViewerAccess,
} from "../src/lib/inbound/access";

test("compareSerialCodes sorts ECYC-9173-1 through ECYC-9173-15 in natural numeric order", () => {
  const raw = Array.from({ length: 15 }, (_, i) => `ECYC-9173-${i + 1}`).sort();
  // Lexicographic puts ECYC-9173-10 second
  assert.equal(raw[1], "ECYC-9173-10");

  const natural = [...raw].sort(compareSerialCodes);
  assert.equal(natural[0], "ECYC-9173-1");
  assert.equal(natural[1], "ECYC-9173-2");
  assert.equal(natural[9], "ECYC-9173-10");
  assert.equal(natural[14], "ECYC-9173-15");
});

test("SKD 1/Box creates 15 single-bicycle cartons (15 boxes, 15 bicycles)", () => {
  const line = {
    id: "line-skd",
    productId: "prod-skd",
    productName: "Viper Apex Blue",
    sku: "ECYC-9173",
    quantity: 15,
    isSerialized: true,
    product: {
      id: "prod-skd",
      name: "EMBC/VIPER APEX BLU",
      sku: "ECYC-9173",
      packingType: "SKD",
      cyclesPerBox: 1,
    },
  };
  const units = Array.from({ length: 15 }, (_, i) => ({
    id: `u-${i + 1}`,
    unitCode: `ECYC-9173-${i + 1}`,
    status: i < 9 ? "PUT_AWAY" : "EXPECTED",
    inboundLineItemId: "line-skd",
    productId: "prod-skd",
  }));

  const cartons = buildLineCartonGroups(line, units);
  assert.equal(cartons.length, 15);
  assert.equal(cartons[0].isTwoBikeCarton, false);
  assert.equal(cartons[0].units[0].unitCode, "ECYC-9173-1");

  const progress = computeShipmentCartonProgress([line], units);
  assert.equal(progress.expectedBoxes, 15);
  assert.equal(progress.expectedBicycles, 15);
  assert.equal(progress.receivedBoxes, 9);
  assert.equal(progress.receivedBicycles, 9);
  assert.equal(progress.pendingBicycles, 6);
});

test("CKD 2/Box and SKD 2/Box pair consecutive natural serials and never pair across SKUs", () => {
  const ckdLine = {
    id: "line-ckd",
    productId: "prod-ckd",
    productName: "Cult CKD Model",
    sku: "CKD-200",
    quantity: 10,
    isSerialized: true,
    product: {
      id: "prod-ckd",
      name: "Cult CKD Model",
      sku: "CKD-200",
      packingType: "CKD",
      cyclesPerBox: 2,
    },
  };
  const xenonLine = {
    id: "line-xenon",
    productId: "prod-xenon",
    productName: "Cult Sport Xenon",
    sku: "C20-10080",
    quantity: 2,
    isSerialized: true,
    product: {
      id: "prod-xenon",
      name: "Cult Sport Xenon",
      sku: "C20-10080",
      packingType: "SKD",
      cyclesPerBox: 2,
    },
  };

  // Deliberately pass lexicographically shuffled units (CKD-200-1, CKD-200-10, CKD-200-2...)
  const allUnits = [
    ...Array.from({ length: 10 }, (_, i) => ({
      id: `ckd-${i + 1}`,
      unitCode: `CKD-200-${i + 1}`,
      status: "EXPECTED",
      inboundLineItemId: "line-ckd",
      productId: "prod-ckd",
    })).sort((a, b) => a.unitCode.localeCompare(b.unitCode)),
    {
      id: "xen-1",
      unitCode: "C20-10080-1",
      status: "EXPECTED",
      inboundLineItemId: "line-xenon",
      productId: "prod-xenon",
    },
    {
      id: "xen-2",
      unitCode: "C20-10080-2",
      status: "EXPECTED",
      inboundLineItemId: "line-xenon",
      productId: "prod-xenon",
    },
  ];

  const ckdCartons = buildLineCartonGroups(ckdLine, allUnits);
  assert.equal(ckdCartons.length, 5);
  assert.deepEqual(
    ckdCartons[0].units.map((u) => u.unitCode),
    ["CKD-200-1", "CKD-200-2"]
  );
  assert.deepEqual(
    ckdCartons[4].units.map((u) => u.unitCode),
    ["CKD-200-9", "CKD-200-10"]
  );

  // Scanning CKD-200-2 resolves Carton #1 with linked partner CKD-200-1
  const unit2 = allUnits.find((u) => u.unitCode === "CKD-200-2")!;
  const found = findCartonForUnit(unit2, [ckdLine, xenonLine], allUnits);
  assert.ok(found);
  assert.equal(found.cartonNumber, 1);
  assert.equal(found.isTwoBikeCarton, true);
  assert.deepEqual(
    found.units.map((u) => u.unitCode),
    ["CKD-200-1", "CKD-200-2"]
  );

  // Xenon SKD 2/Box also resolves as 2-bicycle carton
  const xenUnit = allUnits.find((u) => u.unitCode === "C20-10080-2")!;
  const xenCarton = findCartonForUnit(xenUnit, [ckdLine, xenonLine], allUnits);
  assert.ok(xenCarton);
  assert.equal(xenCarton.packingLabel, "SKD · 2/Box");
  assert.equal(xenCarton.isTwoBikeCarton, true);
  assert.deepEqual(
    xenCarton.units.map((u) => u.unitCode),
    ["C20-10080-1", "C20-10080-2"]
  );
});

test("Warehouse Staff access blocks unapproved & cross-warehouse shipments and redacts all financial fields", () => {
  const staffAccess: InboundViewerAccess = {
    dashboardRole: "STAFF",
    isStaffReceiverOnly: true,
    canApprove: false,
    canIntake: false,
    canReceive: true,
    canDelete: false,
    canPrintLabels: true,
    canSeeFinancials: false,
    scope: {
      storeIds: ["store-bch"],
      warehouseIds: ["wh-bch"],
      warehouseStoreIds: ["store-bch"],
    },
    isScoped: true,
  };

  // Unapproved blocked for staff
  const unapprovedCheck = assertViewerCanAccessShipment(staffAccess, {
    approvedAt: null,
    warehouseId: "wh-bch",
    warehouse: { id: "wh-bch", storeId: "store-bch" },
  });
  assert.equal(unapprovedCheck.allowed, false);

  // Other warehouse blocked for staff
  const wrongWhCheck = assertViewerCanAccessShipment(staffAccess, {
    approvedAt: new Date(),
    warehouseId: "wh-bcc",
    warehouse: { id: "wh-bcc", storeId: "store-bcc" },
  });
  assert.equal(wrongWhCheck.allowed, false);

  // Approved + authorized warehouse allowed
  const okCheck = assertViewerCanAccessShipment(staffAccess, {
    approvedAt: new Date(),
    warehouseId: "wh-bch",
    warehouse: { id: "wh-bch", storeId: "store-bch" },
  });
  assert.equal(okCheck.allowed, true);

  // Financial redaction strips invoice total, bill PDF/image, Zoho refs, and line rates/amounts
  const redacted = redactShipmentFinancials(
    {
      id: "ship-1",
      shipmentNo: "IB-202612-0002",
      totalAmount: 832484.99,
      billPdfUrl: "https://example.com/bill.pdf",
      billImageUrl: "data:image/png;base64,...",
      vendorBillId: "vb-1",
      vendorBill: { vendorId: "v-1" },
      zohoBillId: "1593656000019275002",
      zohoPushStatus: "PUSHED",
      lineItems: [
        {
          id: "li-1",
          sku: "ECYC-9173",
          quantity: 15,
          rate: 47033.05,
          amount: 832484.99,
          gstPercent: 18,
          gstAmount: 126989.24,
        },
      ],
    },
    staffAccess
  );

  assert.equal(redacted.totalAmount, null);
  assert.equal(redacted.billPdfUrl, null);
  assert.equal(redacted.billImageUrl, null);
  assert.equal(redacted.vendorBillId, null);
  assert.equal(redacted.vendorBill, null);
  assert.equal(redacted.zohoBillId, null);
  assert.equal(redacted.financialsRedacted, true);
  assert.equal(redacted.lineItems[0].rate, null);
  assert.equal(redacted.lineItems[0].amount, null);
  assert.equal(redacted.lineItems[0].gstPercent, null);
  assert.equal(redacted.lineItems[0].gstAmount, null);
  assert.equal(redacted.lineItems[0].quantity, 15);
});

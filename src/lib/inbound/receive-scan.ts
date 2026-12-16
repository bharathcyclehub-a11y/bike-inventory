import { prisma } from "@/lib/db";
import type { CurrentUser } from "@/lib/auth-helpers";
import { adjustWarehouseQty } from "@/lib/stock-location";
import { primaryFloorWarehouse } from "@/lib/warehouses";
import { BinMoveRefused, placeUnitsInBin } from "@/lib/units";
import { assertRuleBin, RuleBinLocked } from "@/lib/inbound/rule-bin";
import { finaliseDelivered, scheduleDeliveredSideEffects } from "@/lib/inbound/complete-shipment";
import { logActivity } from "@/lib/activity-log";
import { canAccessWarehouse } from "@/lib/site-scope";
import {
  assertViewerCanAccessShipment,
  resolveInboundViewerAccess,
} from "@/lib/inbound/access";
import {
  computeShipmentCartonProgress,
  findCartonForUnit,
} from "@/lib/inbound/carton-pairs";
import { compareSerialCodes } from "@/lib/packing";

export type ReceiveScanErrorCode =
  | "SHIPMENT_NOT_FOUND"
  | "FORBIDDEN"
  | "NOT_APPROVED"
  | "ALREADY_COMPLETED"
  | "BIN_REQUIRED"
  | "INCORRECT_BIN"
  | "INCORRECT_WAREHOUSE"
  | "RULE_BIN_LOCKED"
  | "WRONG_SHIPMENT"
  | "ALREADY_IN_INVENTORY"
  | "EXTRA_BICYCLE"
  | "INCORRECT_SKU"
  | "NON_STOCK_ITEM"
  | "UNKNOWN_BARCODE"
  | "INVALID_CARTON_PAIR";

export class ReceiveScanError extends Error {
  status: number;
  errorCode: ReceiveScanErrorCode;
  meta?: Record<string, unknown>;

  constructor(
    message: string,
    status: number,
    errorCode: ReceiveScanErrorCode,
    meta?: Record<string, unknown>
  ) {
    super(message);
    this.name = "ReceiveScanError";
    this.status = status;
    this.errorCode = errorCode;
    this.meta = meta;
  }
}

export interface ReceiveScanInput {
  shipmentId: string;
  user: CurrentUser;
  rawCode?: string | null;
  binId?: string | null;
  /** Passed when confirming both linked serials of a 2-bicycle (CKD or SKD 2/Box) carton. */
  confirmCartonSerials?: string[] | null;
  /** Explicit override when only 1 bicycle was physically present inside a 2-bicycle carton. */
  allowSingleFromCarton?: boolean;
  /** Client idempotency token for safe offline/retry replays. */
  clientScanId?: string | null;
}

export interface ReceiveScanResult {
  outcome: "BIN_SELECTED" | "CARTON_CONFIRM_REQUIRED" | "RECEIVED" | "ALREADY_RECEIVED";
  message: string;
  scanned: boolean;
  alreadyScanned: boolean;
  receivedCount: number;
  unitCodes: string[];
  bin?: { id: string; code: string; name: string } | null;
  ruleBinCode?: string | null;
  alreadyReceivedBy?: {
    staffName: string;
    receivedAt: string | null;
    timeLabel: string;
    binCode: string;
  } | null;
  cartonPrompt?: {
    cartonNumber: number;
    totalCartonsInLine: number;
    lineItemId: string;
    sku: string;
    productName: string;
    packingLabel: string;
    scannedUnitCode: string;
    units: Array<{
      id: string;
      unitCode: string;
      status: string;
      alreadyReceived: boolean;
      receivedByName: string | null;
      binCode: string | null;
    }>;
  } | null;
  lineCompleted: boolean;
  shipmentDelivered: boolean;
  blockedByOpenShortage: boolean;
  progress: {
    expectedBicycles: number;
    receivedBicycles: number;
    damagedBicycles: number;
    pendingBicycles: number;
    expectedBoxes: number;
    receivedBoxes: number;
    pendingBoxes: number;
  };
}

export function formatIstScanTime(date: Date | string | null | undefined): string {
  if (!date) return "earlier";
  const d = typeof date === "string" ? new Date(date) : date;
  if (Number.isNaN(d.getTime())) return "earlier";
  return d.toLocaleTimeString("en-IN", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  });
}

function buildAlreadyReceivedMessage(params: {
  staffName?: string | null;
  receivedAt?: Date | string | null;
  binCode?: string | null;
  binName?: string | null;
}): {
  message: string;
  staffName: string;
  timeLabel: string;
  binCode: string;
} {
  const staffName = params.staffName?.trim() || "Warehouse Staff";
  const timeLabel = formatIstScanTime(params.receivedAt);
  const binLabel = params.binCode?.trim() || params.binName?.trim() || "Unassigned";
  return {
    message: `Already received by ${staffName} at ${timeLabel} · Bin ${binLabel}`,
    staffName,
    timeLabel,
    binCode: binLabel,
  };
}

function normalizeBinScanCandidate(raw: string): string {
  const trimmed = raw.trim();
  if (/^BIN:/i.test(trimmed)) {
    return trimmed.slice(4).trim();
  }
  return trimmed;
}

/**
 * Atomic, multi-user safe physical receiving scan handler.
 *
 * Concurrency guarantee:
 * - Acquires row-level `FOR UPDATE` locks on `InboundShipment` and `Product` (and `Bin` inside
 *   `syncBinStock`) in strict hierarchical order so concurrent scans from multiple staff phones
 *   never double-increment `StockLevel` / `Product.currentStock`, never overwrite `BinStock` with
 *   stale counts, and always report exact attribution when two phones scan the same serial.
 */
export async function executeInboundPhysicalScan(
  input: ReceiveScanInput
): Promise<ReceiveScanResult> {
  const { shipmentId, user } = input;
  const access = await resolveInboundViewerAccess(user);

  const shipment = await prisma.inboundShipment.findUnique({
    where: { id: shipmentId },
    include: {
      brand: { select: { id: true, name: true } },
      warehouse: { select: { id: true, code: true, name: true, storeId: true, isActive: true } },
      lineItems: {
        include: {
          product: {
            select: {
              id: true,
              name: true,
              sku: true,
              packingType: true,
              cyclesPerBox: true,
              brand: { select: { name: true } },
            },
          },
          preBooking: true,
        },
        orderBy: { id: "asc" },
      },
      inventoryUnits: {
        where: { status: { notIn: ["LOST", "RESET"] } },
        include: {
          warehouse: { select: { id: true, storeId: true } },
          bin: { select: { id: true, code: true, name: true } },
          receivedBy: { select: { id: true, name: true } },
        },
      },
    },
  });

  if (!shipment) {
    throw new ReceiveScanError("Inward shipment not found.", 404, "SHIPMENT_NOT_FOUND");
  }

  const accessCheck = assertViewerCanAccessShipment(access, {
    approvedAt: shipment.approvedAt,
    warehouseId: shipment.warehouseId,
    warehouse: shipment.warehouse,
    fallbackUnitWarehouses: shipment.inventoryUnits.map((u) => u.warehouse),
  });
  if (!accessCheck.allowed) {
    throw new ReceiveScanError(accessCheck.message, accessCheck.status, "FORBIDDEN");
  }

  if (!shipment.approvedAt) {
    throw new ReceiveScanError(
      "This shipment has not been approved yet — Warehouse Manager approval is required before physical receiving.",
      403,
      "NOT_APPROVED"
    );
  }

  const sortedShipmentUnits = [...shipment.inventoryUnits].sort((a, b) =>
    compareSerialCodes(a.unitCode, b.unitCode)
  );
  const currentProgress = () =>
    computeShipmentCartonProgress(shipment.lineItems, sortedShipmentUnits);

  const effectiveShipmentWarehouseId =
    shipment.warehouseId ?? sortedShipmentUnits[0]?.warehouseId ?? null;

  const confirmList = (input.confirmCartonSerials ?? [])
    .map((s) => s.trim())
    .filter(Boolean);
  const primaryRaw = (input.rawCode ?? confirmList[0] ?? "").trim();

  if (!primaryRaw) {
    throw new ReceiveScanError("Scan or enter a barcode serial.", 400, "UNKNOWN_BARCODE");
  }

  // ─── 1. CHECK IF STAFF SCANNED A PHYSICAL STORAGE BIN BARCODE ─────────────────────────
  // Only check bin codes when not confirming a 2-bike carton and code does not match a shipment unit.
  const directShipmentUnit = sortedShipmentUnits.find(
    (u) => u.unitCode.toUpperCase() === primaryRaw.toUpperCase()
  );

  // Idempotent duplicate check even after the final unit flipped shipment.status to DELIVERED
  if (shipment.status === "DELIVERED") {
    if (directShipmentUnit && directShipmentUnit.status !== "EXPECTED") {
      const dup = buildAlreadyReceivedMessage({
        staffName: directShipmentUnit.receivedBy?.name,
        receivedAt: directShipmentUnit.receivedAt,
        binCode: directShipmentUnit.bin?.code,
        binName: directShipmentUnit.bin?.name,
      });
      return {
        outcome: "ALREADY_RECEIVED",
        message: dup.message,
        scanned: false,
        alreadyScanned: true,
        receivedCount: 0,
        unitCodes: [directShipmentUnit.unitCode],
        bin: directShipmentUnit.bin
          ? {
              id: directShipmentUnit.bin.id,
              code: directShipmentUnit.bin.code,
              name: directShipmentUnit.bin.name,
            }
          : null,
        alreadyReceivedBy: {
          staffName: dup.staffName,
          receivedAt: directShipmentUnit.receivedAt
            ? directShipmentUnit.receivedAt.toISOString()
            : null,
          timeLabel: dup.timeLabel,
          binCode: dup.binCode,
        },
        lineCompleted: true,
        shipmentDelivered: false,
        blockedByOpenShortage: false,
        progress: currentProgress(),
      };
    }
    throw new ReceiveScanError(
      `Shipment ${shipment.shipmentNo} is already completed (100% received).`,
      400,
      "ALREADY_COMPLETED"
    );
  }

  if (!directShipmentUnit && confirmList.length === 0) {
    const binCandidate = normalizeBinScanCandidate(primaryRaw);
    const matchingBins = await prisma.bin.findMany({
      where: {
        code: { equals: binCandidate, mode: "insensitive" },
        isActive: true,
      },
      include: {
        warehouse: { select: { id: true, name: true, storeId: true, isActive: true } },
      },
    });

    if (matchingBins.length > 0) {
      const binInShipmentWh = effectiveShipmentWarehouseId
        ? matchingBins.find((b) => b.warehouseId === effectiveShipmentWarehouseId)
        : matchingBins.find((b) => canAccessWarehouse(access.scope, b.warehouse));

      if (binInShipmentWh) {
        if (!canAccessWarehouse(access.scope, binInShipmentWh.warehouse)) {
          throw new ReceiveScanError(
            `Incorrect warehouse: Bin ${binInShipmentWh.code} belongs to ${binInShipmentWh.warehouse.name}, outside your assigned warehouse.`,
            403,
            "INCORRECT_WAREHOUSE"
          );
        }
        return {
          outcome: "BIN_SELECTED",
          message: `Selected storage bin ${binInShipmentWh.code} (${binInShipmentWh.name})`,
          scanned: false,
          alreadyScanned: false,
          receivedCount: 0,
          unitCodes: [],
          bin: {
            id: binInShipmentWh.id,
            code: binInShipmentWh.code,
            name: binInShipmentWh.name,
          },
          lineCompleted: false,
          shipmentDelivered: false,
          blockedByOpenShortage: false,
          progress: currentProgress(),
        };
      }

      const wrongWhBin = matchingBins[0];
      const expectedWhName = shipment.warehouse?.name || "this shipment's warehouse";
      throw new ReceiveScanError(
        `Incorrect warehouse: Bin ${wrongWhBin.code} belongs to ${wrongWhBin.warehouse.name}, not ${expectedWhName}.`,
        400,
        "INCORRECT_WAREHOUSE",
        { binCode: wrongWhBin.code, binWarehouse: wrongWhBin.warehouse.name }
      );
    }
  }

  // ─── 2. CLASSIFY BARCODE EXCEPTIONS WHEN SERIAL IS NOT ON THIS SHIPMENT ───────────────
  if (!directShipmentUnit) {
    const otherUnit = await prisma.inventoryUnit.findFirst({
      where: { unitCode: { equals: primaryRaw, mode: "insensitive" } },
      include: {
        inboundShipment: { select: { id: true, shipmentNo: true } },
        product: { select: { id: true, sku: true, name: true } },
        bin: { select: { code: true } },
      },
    });

    if (otherUnit?.inboundShipment && otherUnit.inboundShipment.id !== shipment.id) {
      throw new ReceiveScanError(
        `Wrong shipment barcode: ${otherUnit.unitCode} belongs to shipment ${otherUnit.inboundShipment.shipmentNo}, not ${shipment.shipmentNo}.`,
        409,
        "WRONG_SHIPMENT",
        {
          scannedCode: otherUnit.unitCode,
          otherShipmentNo: otherUnit.inboundShipment.shipmentNo,
        }
      );
    }

    if (otherUnit) {
      throw new ReceiveScanError(
        `Duplicate / existing stock barcode: ${otherUnit.unitCode} (${otherUnit.product.sku}) is already in inventory${
          otherUnit.bin?.code ? ` at Bin ${otherUnit.bin.code}` : ""
        } and does not belong to ${shipment.shipmentNo}.`,
        409,
        "ALREADY_IN_INVENTORY",
        { scannedCode: otherUnit.unitCode, sku: otherUnit.product.sku }
      );
    }

    // Check if barcode looks like an EXTRA serial of a SKU on this shipment (e.g. ECYC-9173-16 when 1..15 expected)
    const upperRaw = primaryRaw.toUpperCase();
    for (const li of shipment.lineItems) {
      const sku = (li.product?.sku || li.sku || "").trim().toUpperCase();
      if (sku && upperRaw.startsWith(`${sku}-`)) {
        const suffix = upperRaw.slice(sku.length + 1);
        if (/^\d+$/.test(suffix)) {
          throw new ReceiveScanError(
            `Extra bicycle barcode: ${primaryRaw} exceeds the expected ${li.quantity} bicycles of ${sku} on ${shipment.shipmentNo}. Use "Report Shortage / Damage → Extra Bicycle" to notify the manager.`,
            409,
            "EXTRA_BICYCLE",
            { scannedCode: primaryRaw, lineItemId: li.id, sku }
          );
        }
      }
      if (sku && upperRaw === sku) {
        throw new ReceiveScanError(
          `Product SKU barcode scanned (${sku}). Please scan the individual bicycle serial sticker (e.g. ${
            sortedShipmentUnits.find((u) => u.status === "EXPECTED")?.unitCode || `${sku}-1`
          }).`,
          400,
          "UNKNOWN_BARCODE",
          { scannedCode: primaryRaw, lineItemId: li.id, sku }
        );
      }
    }

    // Check if barcode matches another catalog Product SKU (or `<OTHER_SKU>-<N>`) not on this shipment
    const serialPrefixMatch = primaryRaw.match(/^(.+)-\d+$/);
    const skuCandidates = [primaryRaw, ...(serialPrefixMatch ? [serialPrefixMatch[1]] : [])];
    const wrongProduct = await prisma.product.findFirst({
      where: {
        OR: skuCandidates.map((c) => ({ sku: { equals: c, mode: "insensitive" } })),
      },
      select: { id: true, sku: true, name: true },
    });

    if (wrongProduct) {
      throw new ReceiveScanError(
        `Incorrect SKU: ${wrongProduct.sku} (${wrongProduct.name}) is not part of shipment ${shipment.shipmentNo}.`,
        409,
        "INCORRECT_SKU",
        { scannedCode: primaryRaw, sku: wrongProduct.sku, productName: wrongProduct.name }
      );
    }

    throw new ReceiveScanError(
      `Unrecognized barcode "${primaryRaw}" — not in expected serials for ${shipment.shipmentNo}.`,
      404,
      "UNKNOWN_BARCODE",
      { scannedCode: primaryRaw }
    );
  }

  // ─── 3. VALIDATE DESTINATION STORAGE BIN & WAREHOUSE ──────────────────────────────────
  const binId = typeof input.binId === "string" && input.binId.trim() ? input.binId.trim() : null;
  if (!binId) {
    throw new ReceiveScanError(
      "Select or scan a physical storage bin before scanning cartons.",
      400,
      "BIN_REQUIRED"
    );
  }

  const targetBin = await prisma.bin.findUnique({
    where: { id: binId },
    select: {
      id: true,
      code: true,
      name: true,
      isActive: true,
      nonAssemblable: true,
      warehouse: { select: { id: true, code: true, name: true, storeId: true, isActive: true } },
    },
  });

  if (!targetBin || !targetBin.isActive) {
    throw new ReceiveScanError(
      "Incorrect bin: the selected storage bin does not exist or is inactive.",
      400,
      "INCORRECT_BIN"
    );
  }
  if (!targetBin.warehouse.isActive) {
    throw new ReceiveScanError(
      `Incorrect warehouse: ${targetBin.warehouse.name} is inactive.`,
      400,
      "INCORRECT_WAREHOUSE"
    );
  }
  if (effectiveShipmentWarehouseId && targetBin.warehouse.id !== effectiveShipmentWarehouseId) {
    throw new ReceiveScanError(
      `Incorrect warehouse: Bin ${targetBin.code} is in ${targetBin.warehouse.name}, but shipment ${shipment.shipmentNo} belongs to ${
        shipment.warehouse?.name || "another warehouse"
      }.`,
      400,
      "INCORRECT_WAREHOUSE"
    );
  }
  if (!canAccessWarehouse(access.scope, targetBin.warehouse)) {
    throw new ReceiveScanError(
      `Cross-warehouse scan blocked: Bin ${targetBin.code} belongs to ${targetBin.warehouse.name}, outside your assigned warehouse.`,
      403,
      "INCORRECT_WAREHOUSE"
    );
  }

  const lineItem =
    shipment.lineItems.find((li) => li.id === directShipmentUnit.inboundLineItemId) ??
    shipment.lineItems.find((li) => li.productId === directShipmentUnit.productId) ??
    null;

  if (!lineItem) {
    throw new ReceiveScanError(
      "Line item for that barcode could not be resolved on this shipment.",
      404,
      "UNKNOWN_BARCODE"
    );
  }
  if (lineItem.sku === "NON_STOCK") {
    throw new ReceiveScanError(
      "Non-stock Store Purchase Equipment items do not enter warehouse bins.",
      400,
      "NON_STOCK_ITEM"
    );
  }

  // ─── 4. RESOLVE SKD / CKD CARTON PAIRING (1/BOX vs 2/BOX) ─────────────────────────────
  const carton = findCartonForUnit(directShipmentUnit, shipment.lineItems, sortedShipmentUnits);
  const isTwoBikeCarton = Boolean(carton && carton.isTwoBikeCarton && carton.units.length === 2);

  // Determine which unit(s) this request wants to receive
  let targetUnits = [directShipmentUnit];

  if (isTwoBikeCarton && carton && !input.allowSingleFromCarton) {
    if (confirmList.length === 0) {
      // If both units in the carton are already received, report duplicate immediately without prompting
      if (carton.units.every((u) => u.status !== "EXPECTED")) {
        const refUnit = directShipmentUnit.status !== "EXPECTED" ? directShipmentUnit : carton.units[0];
        const dup = buildAlreadyReceivedMessage({
          staffName: refUnit.receivedBy?.name,
          receivedAt: refUnit.receivedAt,
          binCode: refUnit.bin?.code,
          binName: refUnit.bin?.name,
        });
        return {
          outcome: "ALREADY_RECEIVED",
          message: dup.message,
          scanned: false,
          alreadyScanned: true,
          receivedCount: 0,
          unitCodes: carton.units.map((u) => u.unitCode),
          bin: refUnit.bin ? { id: refUnit.bin.id, code: refUnit.bin.code, name: refUnit.bin.name } : null,
          alreadyReceivedBy: {
            staffName: dup.staffName,
            receivedAt: refUnit.receivedAt ? refUnit.receivedAt.toISOString() : null,
            timeLabel: dup.timeLabel,
            binCode: dup.binCode,
          },
          lineCompleted: false,
          shipmentDelivered: false,
          blockedByOpenShortage: false,
          progress: currentProgress(),
        };
      }

      // Prompt staff to confirm BOTH linked serials on this 2-bicycle carton
      return {
        outcome: "CARTON_CONFIRM_REQUIRED",
        message: `2-bicycle carton (${carton.packingLabel}): verify both serials ${carton.units
          .map((u) => u.unitCode)
          .join(" & ")} and tap Confirm Both.`,
        scanned: false,
        alreadyScanned: false,
        receivedCount: 0,
        unitCodes: carton.units.map((u) => u.unitCode),
        bin: { id: targetBin.id, code: targetBin.code, name: targetBin.name },
        cartonPrompt: {
          cartonNumber: carton.cartonNumber,
          totalCartonsInLine: carton.totalCartonsInLine,
          lineItemId: carton.lineItemId,
          sku: carton.sku,
          productName: carton.productName,
          packingLabel: carton.packingLabel,
          scannedUnitCode: directShipmentUnit.unitCode,
          units: carton.units.map((u) => ({
            id: u.id,
            unitCode: u.unitCode,
            status: u.status,
            alreadyReceived: u.status !== "EXPECTED",
            receivedByName: u.receivedBy?.name ?? null,
            binCode: u.bin?.code ?? null,
          })),
        },
        lineCompleted: false,
        shipmentDelivered: false,
        blockedByOpenShortage: false,
        progress: currentProgress(),
      };
    }

    // Validate `confirmCartonSerials` matches the exact linked carton units (never pair unrelated serials!)
    const allowedSet = new Set(carton.units.map((u) => u.unitCode.toUpperCase()));
    const normalizedConfirm = [...new Set(confirmList.map((c) => c.toUpperCase()))];
    const invalidSerial = normalizedConfirm.find((c) => !allowedSet.has(c));
    if (invalidSerial) {
      throw new ReceiveScanError(
        `Serial ${invalidSerial} is not a linked carton partner of ${directShipmentUnit.unitCode}. Never pair unrelated serials.`,
        400,
        "INVALID_CARTON_PAIR"
      );
    }
    targetUnits = carton.units.filter((u) => normalizedConfirm.includes(u.unitCode.toUpperCase()));
    if (targetUnits.length === 0) {
      targetUnits = [...carton.units];
    }
  }

  // ─── 5. ATOMIC MULTI-USER TRANSACTION (`FOR UPDATE` SERIALIZATION) ────────────────────
  let ruleBinCode: string | null = null;
  const targetUnitIds = targetUnits.map((u) => u.id);
  const productId = directShipmentUnit.productId;

  let txResult: {
    alreadyReceivedInfo: {
      staffName: string;
      receivedAtIso: string | null;
      timeLabel: string;
      binCode: string;
      message: string;
      unitCodes: string[];
    } | null;
    claimedUnitCodes: string[];
    lineCompleted: boolean;
    shipmentDelivered: boolean;
    blockedByOpenShortage: boolean;
    snapshot: Awaited<ReturnType<typeof finaliseDelivered>>;
  };

  try {
    txResult = await prisma.$transaction(
      async (tx) => {
        // 5a. Lock InboundShipment row first (linearizes concurrent scans on the same shipment)
        const [lockedShipment] = await tx.$queryRaw<
          Array<{ id: string; status: string; approvedAt: Date | null }>
        >`
          SELECT "id", "status"::text AS "status", "approvedAt"
          FROM "InboundShipment"
          WHERE "id" = ${shipmentId}
          FOR UPDATE
        `;
        if (!lockedShipment || !lockedShipment.approvedAt) {
          throw new ReceiveScanError(
            "This shipment is not approved for receiving.",
            403,
            "NOT_APPROVED"
          );
        }

        // 5b. Lock Product row second (guarantees exact `previousStock` -> `newStock` ledger sequence)
        const [lockedProduct] = await tx.$queryRaw<
          Array<{ id: string; currentStock: number; sku: string }>
        >`
          SELECT "id", "currentStock", "sku"
          FROM "Product"
          WHERE "id" = ${productId}
          FOR UPDATE
        `;
        if (!lockedProduct) {
          throw new ReceiveScanError("Catalog product not found for this unit.", 404, "INCORRECT_SKU");
        }

        // 5c. Re-read target unit(s) inside the lock so concurrent scans see committed truth
        // (checked BEFORE ALREADY_COMPLETED so an in-flight duplicate scan right as the 15th unit
        // completes the shipment returns ALREADY_RECEIVED idempotently!)
        const freshUnits = await tx.inventoryUnit.findMany({
          where: { id: { in: targetUnitIds }, inboundShipmentId: shipmentId },
          include: {
            bin: { select: { id: true, code: true, name: true } },
            receivedBy: { select: { id: true, name: true } },
          },
        });
        freshUnits.sort((a, b) => compareSerialCodes(a.unitCode, b.unitCode));

        const expectedFresh = freshUnits.filter((u) => u.status === "EXPECTED");
        if (expectedFresh.length === 0) {
          const ref = freshUnits[0];
          const dup = buildAlreadyReceivedMessage({
            staffName: ref?.receivedBy?.name,
            receivedAt: ref?.receivedAt,
            binCode: ref?.bin?.code,
            binName: ref?.bin?.name,
          });
          return {
            alreadyReceivedInfo: {
              staffName: dup.staffName,
              receivedAtIso: ref?.receivedAt ? ref.receivedAt.toISOString() : null,
              timeLabel: dup.timeLabel,
              binCode: dup.binCode,
              message: dup.message,
              unitCodes: freshUnits.map((u) => u.unitCode),
            },
            claimedUnitCodes: [],
            lineCompleted: false,
            shipmentDelivered: false,
            blockedByOpenShortage: false,
            snapshot: null,
          };
        }

        if (lockedShipment.status === "DELIVERED") {
          throw new ReceiveScanError(
            `Shipment ${shipment.shipmentNo} is already completed.`,
            400,
            "ALREADY_COMPLETED"
          );
        }

        // 5d. Home-bin rule lock check before mutating anything
        const ruleMatch = await assertRuleBin(tx, {
          productId,
          warehouseId: targetBin.warehouse.id,
          shipmentBrandId: shipment.brandId,
          shipmentCategoryId: shipment.categoryId,
          lineItemId: lineItem.id,
          binId: targetBin.id,
        });
        if (ruleMatch) ruleBinCode = ruleMatch.bin.code;

        // 5e. Atomic claim of EXPECTED -> RECEIVED (exact count = number of units physically received now)
        const now = new Date();
        const claimIds = expectedFresh.map((u) => u.id);
        const claimCodes = expectedFresh.map((u) => u.unitCode);
        const claim = await tx.inventoryUnit.updateMany({
          where: { id: { in: claimIds }, status: "EXPECTED" },
          data: {
            status: "RECEIVED",
            warehouseId: targetBin.warehouse.id,
            receivedAt: now,
            receivedById: user.id,
          },
        });

        if (claim.count === 0) {
          const dup = buildAlreadyReceivedMessage({});
          return {
            alreadyReceivedInfo: {
              staffName: dup.staffName,
              receivedAtIso: null,
              timeLabel: dup.timeLabel,
              binCode: dup.binCode,
              message: dup.message,
              unitCodes: claimCodes,
            },
            claimedUnitCodes: [],
            lineCompleted: false,
            shipmentDelivered: false,
            blockedByOpenShortage: false,
            snapshot: null,
          };
        }

        const qty = claim.count;
        const previousStock = lockedProduct.currentStock;
        const newStock = await adjustWarehouseQty(tx, productId, targetBin.warehouse.id, qty);
        await tx.product.update({
          where: { id: productId },
          data: { binId: targetBin.id },
        });

        const inwardTxn = await tx.inventoryTransaction.create({
          data: {
            type: "INWARD",
            productId,
            quantity: qty,
            previousStock,
            newStock,
            referenceNo: shipment.shipmentNo,
            notes: `[INWARD SCAN] ${claimCodes.join(", ")} | Bill: ${shipment.billNo} | ${
              lineItem.productName
            } → Bin: ${targetBin.code}`,
            userId: user.id,
          },
          select: { id: true },
        });

        await placeUnitsInBin(tx, claimIds, targetBin.id);
        await tx.inventoryUnit.updateMany({
          where: { id: { in: claimIds } },
          data: { sourceTransactionId: inwardTxn.id },
        });

        await tx.binMovementLog.createMany({
          data: claimIds.map((uid, idx) => ({
            warehouseId: targetBin.warehouse.id,
            unitId: uid,
            productId,
            quantity: 1,
            fromBinId: null,
            toBinId: targetBin.id,
            reason: ruleMatch
              ? `Inward scan — home bin rule (${ruleMatch.label})`
              : qty === 2
                ? `Inward 2-bike carton scan (${claimCodes[idx]})`
                : `Inward arrival scan (${claimCodes[idx]})`,
            movedById: user.id,
          })),
        });

        // 5f. Update line item progress (only non-EXPECTED live units count as physically received)
        const lineScannedCount = await tx.inventoryUnit.count({
          where: {
            inboundShipmentId: shipmentId,
            OR: [
              { inboundLineItemId: lineItem.id },
              { inboundLineItemId: null, productId },
            ],
            status: { notIn: ["EXPECTED", "LOST", "RESET"] },
          },
        });
        const linePendingExpected = await tx.inventoryUnit.count({
          where: {
            inboundShipmentId: shipmentId,
            OR: [
              { inboundLineItemId: lineItem.id },
              { inboundLineItemId: null, productId },
            ],
            status: "EXPECTED",
          },
        });
        const lineOpenShortages = await tx.vendorIssue.count({
          where: {
            inboundShipmentId: shipmentId,
            inboundLineItemId: lineItem.id,
            issueType: "SHORTAGE",
            status: { in: ["OPEN", "IN_PROGRESS"] },
          },
        });

        const lineCompleted =
          linePendingExpected === 0 &&
          lineOpenShortages === 0 &&
          lineScannedCount >= lineItem.quantity;

        await tx.inboundLineItem.update({
          where: { id: lineItem.id },
          data: {
            binId: targetBin.id,
            deliveredQty: Math.min(lineScannedCount, lineItem.quantity),
            isDelivered: lineCompleted,
          },
        });

        // Ensure shipment.warehouseId is stamped if it was null on a legacy row
        if (!shipment.warehouseId) {
          await tx.inboundShipment.update({
            where: { id: shipmentId },
            data: { warehouseId: targetBin.warehouse.id },
          });
        }

        // Pre-booked customer fulfilment when line completes cleanly
        if (lineCompleted && lineItem.preBookedCustomerName) {
          const existingDelivery = await tx.delivery.findFirst({
            where: { invoiceNo: lineItem.preBookedInvoiceNo || `PB-${lineItem.id}` },
          });
          if (!existingDelivery) {
            const floor = await primaryFloorWarehouse(tx, targetBin.warehouse.storeId);
            await tx.delivery.create({
              data: {
                invoiceNo: lineItem.preBookedInvoiceNo || `PB-${lineItem.id}`,
                invoiceDate: now,
                invoiceAmount: 0,
                customerName: lineItem.preBookedCustomerName,
                customerPhone: lineItem.preBookedCustomerPhone || null,
                warehouseId: floor?.id ?? null,
                storeId: floor?.storeId ?? null,
                status: "PENDING",
                prebookNotes: `Pre-booked item arrived: ${lineItem.productName} x${lineItem.quantity} | ${shipment.brand.name} | ${shipment.shipmentNo}`,
                lineItems: [
                  {
                    name: lineItem.productName,
                    sku: lockedProduct.sku || lineItem.sku || "",
                    quantity: lineItem.quantity,
                  },
                ],
                verifiedById: user.id,
              },
            });
          }
          if (lineItem.preBooking) {
            await tx.preBooking.update({
              where: { id: lineItem.preBooking.id },
              data: { status: "FULFILLED", fulfilledAt: now },
            });
          }
        }

        await logActivity(tx, {
          module: "inbound",
          action: "received",
          entityType: "InboundShipment",
          entityId: shipmentId,
          entityRef: shipment.shipmentNo,
          details: `Scanned ${claimCodes.join(" & ")} (${lineItem.productName}) → ${targetBin.code}`,
          userId: user.id,
          userName: user.name,
        });

        // 5g. Shipment auto-completion check:
        // NEVER auto-complete if ANY expected unit remains unreceived OR ANY open shortage exists!
        const [remainingExpectedUnits, remainingLines, openShortages] = await Promise.all([
          tx.inventoryUnit.count({
            where: { inboundShipmentId: shipmentId, status: "EXPECTED" },
          }),
          tx.inboundLineItem.count({
            where: {
              shipmentId,
              sku: { not: "NON_STOCK" },
              isDelivered: false,
            },
          }),
          tx.vendorIssue.count({
            where: {
              inboundShipmentId: shipmentId,
              issueType: "SHORTAGE",
              status: { in: ["OPEN", "IN_PROGRESS"] },
            },
          }),
        ]);

        const blockedByOpenShortage = openShortages > 0;
        if (remainingExpectedUnits === 0 && remainingLines === 0 && !blockedByOpenShortage) {
          const snapshot = await finaliseDelivered(
            tx,
            shipmentId,
            user.id,
            user.name,
            lockedShipment.status
          );
          return {
            alreadyReceivedInfo: null,
            claimedUnitCodes: claimCodes,
            lineCompleted,
            shipmentDelivered: Boolean(snapshot),
            blockedByOpenShortage: false,
            snapshot,
          };
        }

        if (lockedShipment.status === "IN_TRANSIT") {
          await tx.inboundShipment.update({
            where: { id: shipmentId },
            data: { status: "PARTIALLY_DELIVERED" },
          });
        }

        return {
          alreadyReceivedInfo: null,
          claimedUnitCodes: claimCodes,
          lineCompleted,
          shipmentDelivered: false,
          blockedByOpenShortage,
          snapshot: null,
        };
      },
      { maxWait: 25_000, timeout: 30_000 }
    );
  } catch (err) {
    if (err instanceof ReceiveScanError) throw err;
    if (err instanceof RuleBinLocked) {
      throw new ReceiveScanError(err.message, 409, "RULE_BIN_LOCKED", {
        ruleBinId: err.context.ruleBinId,
        ruleId: err.context.ruleId,
      });
    }
    if (err instanceof BinMoveRefused) {
      throw new ReceiveScanError(err.message, 409, "INCORRECT_BIN");
    }
    throw err;
  }

  if (txResult.snapshot) {
    scheduleDeliveredSideEffects(txResult.snapshot, { id: user.id, name: user.name });
  }

  // Recompute updated progress snapshot
  const updatedUnits = await prisma.inventoryUnit.findMany({
    where: { inboundShipmentId: shipmentId, status: { notIn: ["LOST", "RESET"] } },
    select: {
      id: true,
      unitCode: true,
      status: true,
      unitCondition: true,
      inboundLineItemId: true,
      productId: true,
      binId: true,
    },
  });
  const nextProgress = computeShipmentCartonProgress(shipment.lineItems, updatedUnits);

  if (txResult.alreadyReceivedInfo) {
    return {
      outcome: "ALREADY_RECEIVED",
      message: txResult.alreadyReceivedInfo.message,
      scanned: false,
      alreadyScanned: true,
      receivedCount: 0,
      unitCodes: txResult.alreadyReceivedInfo.unitCodes,
      bin: { id: targetBin.id, code: targetBin.code, name: targetBin.name },
      alreadyReceivedBy: {
        staffName: txResult.alreadyReceivedInfo.staffName,
        receivedAt: txResult.alreadyReceivedInfo.receivedAtIso,
        timeLabel: txResult.alreadyReceivedInfo.timeLabel,
        binCode: txResult.alreadyReceivedInfo.binCode,
      },
      lineCompleted: false,
      shipmentDelivered: false,
      blockedByOpenShortage: false,
      progress: nextProgress,
    };
  }

  return {
    outcome: "RECEIVED",
    message:
      txResult.claimedUnitCodes.length === 2
        ? `Received carton (${txResult.claimedUnitCodes.join(" & ")}) → Bin ${targetBin.code} ✓`
        : `${txResult.claimedUnitCodes[0]} → Bin ${targetBin.code} ✓`,
    scanned: true,
    alreadyScanned: false,
    receivedCount: txResult.claimedUnitCodes.length,
    unitCodes: txResult.claimedUnitCodes,
    bin: { id: targetBin.id, code: targetBin.code, name: targetBin.name },
    ruleBinCode,
    lineCompleted: txResult.lineCompleted,
    shipmentDelivered: txResult.shipmentDelivered,
    blockedByOpenShortage: txResult.blockedByOpenShortage,
    progress: nextProgress,
  };
}

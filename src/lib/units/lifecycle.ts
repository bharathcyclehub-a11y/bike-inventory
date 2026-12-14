import type { UnitStatus } from "@prisma/client";
import { createLogger } from "@/lib/logger";
import { reconcileWarehouseReservations } from "@/lib/deliveries/floor-stock";
import { FINAL_UNIT_STATUSES, LIVE_UNIT_STATUSES, type Tx } from "./constants";
import { syncBinStock } from "./bin-stock";
import { cancelOpenTasks } from "./tasks";
import { pickUnitsUpTo } from "./pick";

const logMove = createLogger("units:moveUnits");
const logTransit = createLogger("units:markUnitsInTransit");
const logSell = createLogger("units:sellUnits");
const logRetire = createLogger("units:retireUnits");

async function binsOf(tx: Tx, unitIds: string[]): Promise<string[]> {
  const rows = await tx.inventoryUnit.findMany({
    where: { id: { in: unitIds }, binId: { not: null } },
    select: { binId: true },
  });
  return [...new Set(rows.map((r) => r.binId as string))];
}

/**
 * Move units into another warehouse (transfer receive, R7). They arrive with no bin, as
 * ASSEMBLED when built and RECEIVED otherwise (defect 6: they used to all become PUT_AWAY with
 * no bin). `nonAssemblable` is kept — that stamp is what survives a transfer (P6).
 * Returns the bins they left, already recounted.
 */
export async function moveUnits(
  tx: Tx,
  unitIds: string[],
  destWarehouseId: string,
  destBinId?: string | null
): Promise<string[]> {
  const ids = [...new Set(unitIds)];
  if (ids.length === 0) return [];
  const sourceBins = await binsOf(tx, ids);
  const movable = { id: { in: ids }, status: { notIn: FINAL_UNIT_STATUSES } };

  const validDestBin = destBinId
    ? await tx.bin.findFirst({
        where: { id: destBinId, warehouseId: destWarehouseId, isActive: true },
        select: { id: true, nonAssemblable: true },
      })
    : null;

  const built = await tx.inventoryUnit.updateMany({
    where: {
      ...movable,
      assembledAt: { not: null },
      ...(validDestBin && !validDestBin.nonAssemblable ? { nonAssemblable: false } : {}),
    },
    data: {
      warehouseId: destWarehouseId,
      binId: validDestBin?.id ?? null,
      status: "ASSEMBLED",
      lastFinalQcAt: null,
      lastFinalQcById: null,
      lastFinalQcTaskId: null,
      lastFinalQcDeliveryId: null,
      ...(validDestBin?.nonAssemblable ? { nonAssemblable: true } : {}),
    },
  });
  // If destBin is assemblable, any built nonAssemblable item still moves to destWarehouse without violating P6
  const builtFallback =
    validDestBin && !validDestBin.nonAssemblable
      ? await tx.inventoryUnit.updateMany({
          where: { ...movable, assembledAt: { not: null }, nonAssemblable: true },
          data: {
            warehouseId: destWarehouseId,
            binId: null,
            status: "ASSEMBLED",
            lastFinalQcAt: null,
            lastFinalQcById: null,
            lastFinalQcTaskId: null,
            lastFinalQcDeliveryId: null,
          },
        })
      : { count: 0 };

  const unbuilt = await tx.inventoryUnit.updateMany({
    where: {
      ...movable,
      assembledAt: null,
      ...(validDestBin && !validDestBin.nonAssemblable ? { nonAssemblable: false } : {}),
    },
    data: {
      warehouseId: destWarehouseId,
      binId: validDestBin?.id ?? null,
      status: validDestBin ? "PUT_AWAY" : "RECEIVED",
      ...(validDestBin?.nonAssemblable ? { nonAssemblable: true } : {}),
    },
  });
  const unbuiltFallback =
    validDestBin && !validDestBin.nonAssemblable
      ? await tx.inventoryUnit.updateMany({
          where: { ...movable, assembledAt: null, nonAssemblable: true },
          data: { warehouseId: destWarehouseId, binId: null, status: "RECEIVED" },
        })
      : { count: 0 };

  const moved = built.count + builtFallback.count + unbuilt.count + unbuiltFallback.count;
  if (moved !== ids.length) {
    logMove.warn("some units were not movable (already sold, lost or reset)", { requested: ids.length, moved });
  }
  await syncBinStock(tx, [...sourceBins, validDestBin?.id ?? null]);
  logMove.info("units moved", {
    destWarehouseId,
    destBinId: validDestBin?.id ?? null,
    moved,
    assembled: built.count + builtFallback.count,
    sourceBins: sourceBins.length,
  });
  return sourceBins;
}

/**
 * Put units on a van (transfer dispatch): TRANSFERRED, no bin, open tasks cancelled, the bins
 * they left recounted. Refuses units that are no longer live.
 */
export async function markUnitsInTransit(tx: Tx, unitIds: string[]): Promise<number> {
  const ids = [...new Set(unitIds)];
  if (ids.length === 0) return 0;
  const sourceBins = await binsOf(tx, ids);
  const { count } = await tx.inventoryUnit.updateMany({
    where: { id: { in: ids }, status: { in: LIVE_UNIT_STATUSES } },
    data: { status: "TRANSFERRED", binId: null },
  });
  if (count !== ids.length) {
    logTransit.error("dispatch named units that are not in stock", { requested: ids.length, updated: count });
    throw new Error("Some of the chosen units are no longer in stock. Reload the transfer and dispatch again.");
  }
  await cancelOpenTasks(tx, ids, "dispatched on a transfer");
  await syncBinStock(tx, sourceBins);
  logTransit.info("units in transit", { units: count, sourceBins: sourceBins.length });
  return count;
}

/**
 * Sell units (R7, R38): SOLD, sold date and invoice, reservation cleared, out of their bin —
 * and the bins they sat in are recounted in the same transaction, so a sale from FLOOR-R3
 * lowers FLOOR-R3.
 */
export async function sellUnits(
  tx: Tx,
  unitIds: string[],
  sale: {
    invoiceNo?: string | null;
    customerName?: string | null;
    customerPhone?: string | null;
    soldAsBoxPiece?: boolean;
    movedByUserId?: string | null;
  }
): Promise<number> {
  const ids = [...new Set(unitIds)];
  if (ids.length === 0) return 0;

  const existingRows = await tx.inventoryUnit.findMany({
    where: { id: { in: ids }, status: { in: LIVE_UNIT_STATUSES } },
    select: { id: true, warehouseId: true, productId: true, binId: true },
  });
  const sourceBins = [...new Set(existingRows.map((r) => r.binId).filter((b): b is string => Boolean(b)))];

  const { count } = await tx.inventoryUnit.updateMany({
    where: { id: { in: ids }, status: { in: LIVE_UNIT_STATUSES } },
    data: {
      status: "SOLD",
      soldAt: new Date(),
      saleInvoiceNo: sale.invoiceNo ?? null,
      ...(sale.customerName ? { customerName: sale.customerName } : {}),
      ...(sale.customerPhone ? { customerPhone: sale.customerPhone } : {}),
      ...(sale.soldAsBoxPiece !== undefined ? { soldAsBoxPiece: sale.soldAsBoxPiece } : {}),
      reservedForDeliveryId: null,
      reservedAt: null,
      binId: null,
    },
  });
  if (count !== ids.length) {
    logSell.error("sale named units that are not in stock", { requested: ids.length, sold: count });
    throw new Error("Some of the picked units are no longer in stock. Try again.");
  }

  if (sale.movedByUserId && existingRows.length > 0) {
    const reason = sale.soldAsBoxPiece
      ? `Outward handover (Box Piece)${sale.invoiceNo ? ` ${sale.invoiceNo}` : ""}`
      : `Outward handover${sale.invoiceNo ? ` ${sale.invoiceNo}` : ""}`;
    await tx.binMovementLog.createMany({
      data: existingRows.map((r) => ({
        warehouseId: r.warehouseId,
        unitId: r.id,
        productId: r.productId,
        quantity: 1,
        fromBinId: r.binId,
        toBinId: null,
        reason,
        movedById: sale.movedByUserId!,
      })),
    });
  }

  await cancelOpenTasks(tx, ids, "sold");
  await syncBinStock(tx, sourceBins);
  logSell.info("units sold", {
    units: count,
    invoiceNo: sale.invoiceNo ?? null,
    soldAsBoxPiece: Boolean(sale.soldAsBoxPiece),
    bins: sourceBins.length,
  });
  return count;
}

/**
 * Retire units that are gone: LOST (missing, short on arrival, deleted shipment) or RESET
 * (cleared by a stock reset or a cleanup, P3). Bin and reservation cleared, open assembly tasks
 * cancelled (P3 for RESET; a lost cycle cannot be built either), bins recounted. Units already
 * SOLD / LOST / RESET are left alone. Returns how many changed.
 */
export async function retireUnits(tx: Tx, unitIds: string[], status: "LOST" | "RESET"): Promise<number> {
  const ids = [...new Set(unitIds)];
  if (ids.length === 0) return 0;
  let total = 0;
  const affectedHolds = new Map<string, Set<string>>(); // `${productId}|${warehouseId}` -> Set<deliveryId>

  // Chunked so a warehouse reset of thousands of units stays inside Postgres' bind limit.
  for (let i = 0; i < ids.length; i += 1000) {
    const chunk = ids.slice(i, i + 1000);
    const retireableWhere = {
      id: { in: chunk },
      status: { notIn: [...FINAL_UNIT_STATUSES, "EXPECTED"] as UnitStatus[] },
      ...(status === "LOST"
        ? {
            NOT: {
              OR: [
                { reservedForDelivery: { status: "DELIVERED" as const } },
                { deliveryScans: { some: { delivery: { status: "DELIVERED" as const } } } },
              ],
            },
          }
        : {}),
    };

    const heldRows = await tx.inventoryUnit.findMany({
      where: {
        ...retireableWhere,
        reservedForDeliveryId: { not: null },
      },
      select: { productId: true, warehouseId: true, reservedForDeliveryId: true },
    });
    for (const r of heldRows) {
      if (!r.reservedForDeliveryId) continue;
      const key = `${r.productId}|${r.warehouseId}`;
      const set = affectedHolds.get(key) ?? new Set<string>();
      set.add(r.reservedForDeliveryId);
      affectedHolds.set(key, set);
    }

    const sourceBins = await binsOf(tx, chunk);
    const { count } = await tx.inventoryUnit.updateMany({
      where: retireableWhere,
      data: { status, binId: null, reservedForDeliveryId: null, reservedAt: null },
    });
    total += count;
    await cancelOpenTasks(tx, chunk, status === "RESET" ? "stock reset" : "unit lost");
    await syncBinStock(tx, sourceBins);
  }

  // Reconcile delivery reservation totals when retired units carried an outward reservation
  for (const [key, deliveryIds] of affectedHolds) {
    const [productId, warehouseId] = key.split("|");
    await reconcileWarehouseReservations(tx, productId, warehouseId, [...deliveryIds]);
  }

  if (total !== ids.length) {
    logRetire.warn("some units were already sold, lost or reset", { requested: ids.length, retired: total, status });
  }
  logRetire.info("units retired", { units: total, status });
  return total;
}

/**
 * Sell the units behind a handed-over outward (DELIVERED / WALK_OUT), one line at a time, from
 * the outward's floor warehouse — its own held units first (R16), then built, then oldest.
 *
 * Tolerant (P8, P11): a line whose stock predates units sells only the units that exist, and a
 * line with none sells none; the quantity deduction the caller already made stands either way.
 * Any unit still held for this outward elsewhere (a ★ pick that never arrived) is released,
 * because the outward it was held for is finished.
 */
export async function sellDeliveryUnits(
  tx: Tx,
  delivery: {
    id: string;
    warehouseId: string | null;
    invoiceNo: string;
    customerName?: string | null;
    customerPhone?: string | null;
  },
  lines: Array<{ productId: string; quantity: number }>,
  movedByUserId?: string | null
): Promise<{ sold: number; released: number; boxPieceSold: number }> {
  if (!delivery.warehouseId) return { sold: 0, released: 0, boxPieceSold: 0 };

  // Plan 0312 (R3–R6): Retire exact scanned units from `DeliveryUnitScan` first (preserving
  // Assembled vs Box-Piece tracking & BinMovementLog), then fall back to `pickUnitsUpTo` for
  // any remaining un-scanned quantity (e.g. legacy orders).
  const unitScans = await tx.deliveryUnitScan.findMany({
    where: {
      deliveryId: delivery.id,
      unitId: { not: null },
      unit: { status: { in: LIVE_UNIT_STATUSES } },
    },
    select: { unitId: true, productId: true, isBoxPiece: true },
  });

  const scannedByProduct = new Map<string, Array<{ unitId: string; isBoxPiece: boolean }>>();
  for (const s of unitScans) {
    if (!s.unitId) continue;
    const arr = scannedByProduct.get(s.productId) ?? [];
    arr.push({ unitId: s.unitId, isBoxPiece: s.isBoxPiece });
    scannedByProduct.set(s.productId, arr);
  }

  let sold = 0;
  let boxPieceSold = 0;
  const alreadySoldIds: string[] = [];

  for (const line of lines) {
    const scannedList = scannedByProduct.get(line.productId) ?? [];
    const takeScanned = scannedList.splice(0, line.quantity);
    const boxIds = takeScanned.filter((x) => x.isBoxPiece).map((x) => x.unitId);
    const builtIds = takeScanned.filter((x) => !x.isBoxPiece).map((x) => x.unitId);

    if (boxIds.length > 0) {
      const c = await sellUnits(tx, boxIds, {
        invoiceNo: delivery.invoiceNo,
        customerName: delivery.customerName,
        customerPhone: delivery.customerPhone,
        soldAsBoxPiece: true,
        movedByUserId,
      });
      sold += c;
      boxPieceSold += c;
      alreadySoldIds.push(...boxIds);
    }

    if (builtIds.length > 0) {
      sold += await sellUnits(tx, builtIds, {
        invoiceNo: delivery.invoiceNo,
        customerName: delivery.customerName,
        customerPhone: delivery.customerPhone,
        soldAsBoxPiece: false,
        movedByUserId,
      });
      alreadySoldIds.push(...builtIds);
    }

    const remaining = Math.max(0, line.quantity - takeScanned.length);
    if (remaining > 0) {
      const fallbackIds = await pickUnitsUpTo(tx, {
        productId: line.productId,
        warehouseId: delivery.warehouseId,
        qty: remaining,
        reservedForDeliveryId: delivery.id,
        excludeUnitIds: alreadySoldIds,
        order: "sale",
      });
      if (fallbackIds.length > 0) {
        sold += await sellUnits(tx, fallbackIds, {
          invoiceNo: delivery.invoiceNo,
          customerName: delivery.customerName,
          customerPhone: delivery.customerPhone,
          soldAsBoxPiece: false,
          movedByUserId,
        });
        alreadySoldIds.push(...fallbackIds);
      }
    }
  }

  if (boxPieceSold > 0) {
    await tx.delivery.update({
      where: { id: delivery.id },
      data: { hasBoxPiece: true },
    });
  }

  const { count: released } = await tx.inventoryUnit.updateMany({
    where: { reservedForDeliveryId: delivery.id },
    data: { reservedForDeliveryId: null, reservedAt: null },
  });
  if (released > 0) {
    logSell.warn("outward finished with units still held elsewhere — released", {
      deliveryId: delivery.id,
      released,
    });
  }
  logSell.info("outward units sold", { deliveryId: delivery.id, lines: lines.length, sold, boxPieceSold });
  return { sold, released, boxPieceSold };
}

import { randomUUID } from "crypto";
import type { Prisma } from "@prisma/client";
import { recomputeCurrentStock, recomputeReservedStock } from "@/lib/stock-location";
import { classifyInvoiceLine } from "@/lib/deliveries/item-class";
import { LIVE_UNIT_STATUSES } from "@/lib/units/constants";
import { createLogger } from "@/lib/logger";

const log = createLogger("stock:hold");

type Tx = Prisma.TransactionClient;

/**
 * A delivery's stock, on ONE floor warehouse (plan 1609-deliveries, Phase 1).
 *
 * ─── THE RULES THIS FILE ENFORCES ─────────────────────────────────────────────────────────
 *
 * - An outward names a FLOOR warehouse (`Delivery.warehouseId`) and never touches a godown
 *   (owner, A40). `deductFromStore`, which cascades floor → godown, is NOT used for deliveries
 *   any more; it stays for manual outwards and store audits.
 * - A hold is `StockLevel.reservedQuantity` on that floor (A46); `Product.reservedStock` is only
 *   its cache (`recomputeReservedStock`).
 * - Holding NEVER fails on a shortage (A26, A37). A delivery is held all-or-nothing (T5): if any
 *   line is short, nothing is held and `stockReservedAt` stays null, which the screens show as
 *   "Stock not reserved" with a "Reserve stock now" button (A38).
 * - Handing over (Walk-out / Delivered) REFUSES when the floor is short (A40b). Nothing clamps.
 * - Plan 1709 (R13) adds a THIRD moment and one sentence. The third moment is `OUT_FOR_DELIVERY`
 *   — `floorShortForDispatch` — which blocks unless the outward is held or the floor covers it.
 *   The sentence is `shortLineMessage`: every refusal and every warning now names where the stock
 *   actually is ("0 on BCH Floor · 2 in BCH Godown"), because "not enough stock" tells nobody what
 *   to do next. "Elsewhere" here means a GODOWN OF THE SAME STORE (R12); the wider search across
 *   every store is Find stock, in `api/deliveries/[id]/find-stock`.
 *
 * Call every function inside the caller's `$transaction`.
 */

export interface DeliveryLine {
  name: string;
  sku: string;
  quantity: number;
}

/** One place, other than the outward's own floor, that holds this product (plan 1709, R13, Q10). */
export interface ElsewhereStock {
  warehouseId: string;
  warehouseName: string;
  kind: "FLOOR" | "GODOWN";
  /** Usable = quantity − reservedQuantity. Quantity only, never condition (R13, Q11). */
  quantity: number;
}

export interface ShortLine {
  name: string;
  sku: string;
  available: number;
  needed: number;
  /**
   * Where the missing stock actually is — the SAME STORE's godowns (R12: "the warehouse" means a
   * godown of the same store). Empty when the store's godowns hold none either; the refusal then
   * simply says nothing is anywhere, which is still the true answer.
   */
  elsewhere: ElsewhereStock[];
  /** The product, so ★ and Find stock can pick units without re-resolving the SKU. */
  productId: string;
}

/**
 * The same store's GODOWN quantities for one product (plan 1709, R12, Q10).
 *
 * Deliberately store-scoped and godown-only: R12 defines "the warehouse" a shortage points at as
 * a godown of the store that sold the invoice. Find stock (R45, P15) is the wider search — every
 * store, floors and godowns — and lives in its own route.
 */
export async function nonSellableUnitCount(
  tx: Tx,
  productId: string,
  warehouseId: string
): Promise<number> {
  return tx.inventoryUnit.count({
    where: {
      productId,
      warehouseId,
      status: { in: LIVE_UNIT_STATUSES },
      OR: [{ unitCondition: { in: ["REPAIR", "DAMAGED"] } }, { status: "DAMAGED" }],
    },
  });
}

async function nonSellableMapByWarehouse(
  tx: Tx,
  productId: string,
  warehouseIds: string[]
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (warehouseIds.length === 0) return out;
  const rows = await tx.inventoryUnit.groupBy({
    by: ["warehouseId"],
    where: {
      productId,
      warehouseId: { in: warehouseIds },
      status: { in: LIVE_UNIT_STATUSES },
      OR: [{ unitCondition: { in: ["REPAIR", "DAMAGED"] } }, { status: "DAMAGED" }],
    },
    _count: { _all: true },
  });
  for (const r of rows) out.set(r.warehouseId, r._count._all);
  return out;
}

export async function stockElsewhere(
  tx: Tx,
  productId: string,
  storeId: string,
  floorWarehouseId: string
): Promise<ElsewhereStock[]> {
  const rows = await tx.stockLevel.findMany({
    where: {
      productId,
      warehouseId: { not: floorWarehouseId },
      warehouse: { isActive: true, storeId, kind: "GODOWN" },
    },
    select: {
      quantity: true,
      reservedQuantity: true,
      warehouse: { select: { id: true, name: true, kind: true } },
    },
  });
  const blocked = await nonSellableMapByWarehouse(
    tx,
    productId,
    rows.map((r) => r.warehouse.id)
  );
  return rows
    .map((r) => ({
      warehouseId: r.warehouse.id,
      warehouseName: r.warehouse.name,
      kind: r.warehouse.kind as "FLOOR" | "GODOWN",
      quantity: Math.max(0, r.quantity - r.reservedQuantity - (blocked.get(r.warehouse.id) ?? 0)),
    }))
    .filter((r) => r.quantity > 0)
    .sort((a, b) => b.quantity - a.quantity);
}

/**
 * The sentence a person reads when the floor cannot hand the goods over (plan 1709, R13):
 *
 *   "Hero Sprint 29: 0 on BCH Floor · 2 in BCH Godown. A transfer is needed."
 *
 * One line per short product, so the refusal names the product, the floor AND where the stock
 * is — the whole point of R13 is that "not enough stock" on its own tells nobody what to do.
 */
export function shortLineMessage(line: ShortLine, floorName: string): string {
  const here = `${line.available} on ${floorName}`;
  const there = line.elsewhere.map((e) => `${e.quantity} in ${e.warehouseName}`).join(" · ");
  const where = there ? `${here} · ${there}` : here;
  const tail = there
    ? "A transfer is needed."
    : "None in this store's godowns either — use Find stock.";
  return `${line.name}: ${where}. Needs ${line.needed}. ${tail}`;
}

/** The whole refusal for a set of short lines. */
export function shortRefusalMessage(lines: ShortLine[], floorName: string): string {
  return lines.map((l) => shortLineMessage(l, floorName)).join(" ");
}

/** Holdable lines: SKU present, positive quantity, requiresFloorStockHold (excludes SERVICE / non-stock lines), the same SKU summed across lines. */
export function stockLines(lineItems: unknown): DeliveryLine[] {
  const raw = Array.isArray(lineItems) ? (lineItems as Array<Partial<DeliveryLine>>) : [];
  const bySku = new Map<string, DeliveryLine>();
  for (const li of raw) {
    const sku = typeof li.sku === "string" ? li.sku.trim() : "";
    const qty = Number(li.quantity ?? 0);
    if (!sku || !(qty > 0)) continue;
    const cls = classifyInvoiceLine({ name: li.name, sku });
    if (!cls.requiresFloorStockHold) continue;
    const key = sku.toLowerCase();
    const prev = bySku.get(key);
    if (prev) prev.quantity += qty;
    else bySku.set(key, { name: String(li.name ?? sku), sku, quantity: qty });
  }
  return [...bySku.values()];
}

/**
 * The product a delivery line refers to. `Product.sku` is `@unique`, so this is one lookup —
 * the old "Bharath Cycle Hub bin first, then any" pair of queries could only ever find one row.
 */
export async function findDeliveryProduct(tx: Tx, sku: string) {
  return tx.product.findFirst({
    where: { sku: { equals: sku.trim(), mode: "insensitive" } },
    select: { id: true, name: true },
  });
}

interface DeliveryForStock {
  id: string;
  invoiceNo: string;
  warehouseId: string | null;
  lineItems: unknown;
  stockReservedAt: Date | null;
}

/** The store a floor warehouse belongs to, for the godown lookup in `stockElsewhere`. */
async function storeOfWarehouse(tx: Tx, warehouseId: string): Promise<string | null> {
  const row = await tx.warehouse.findUnique({ where: { id: warehouseId }, select: { storeId: true } });
  if (!row) log.warn("warehouse row missing while resolving its store", { warehouseId });
  return row?.storeId ?? null;
}

async function levelOf(tx: Tx, productId: string, warehouseId: string) {
  const row = await tx.stockLevel.findUnique({
    where: { productId_warehouseId: { productId, warehouseId } },
    select: { quantity: true, reservedQuantity: true },
  });
  return { quantity: row?.quantity ?? 0, reserved: row?.reservedQuantity ?? 0 };
}

/**
 * Ensure the `(productId, warehouseId)` StockLevel row exists and acquire a row-level
 * `FOR UPDATE` lock inside the caller's transaction so concurrent reservations or handovers
 * serialize cleanly instead of promising or deducting the same unit twice.
 */
async function lockLevelOf(tx: Tx, productId: string, warehouseId: string) {
  const newId = randomUUID();
  await tx.$executeRaw`
    INSERT INTO "StockLevel" ("id", "productId", "warehouseId", "quantity", "reservedQuantity", "createdAt", "updatedAt")
    VALUES (${newId}, ${productId}, ${warehouseId}, 0, 0, NOW(), NOW())
    ON CONFLICT ("productId", "warehouseId") DO NOTHING
  `;
  const rows = await tx.$queryRaw<Array<{ quantity: number; reservedQuantity: number }>>`
    SELECT "quantity", "reservedQuantity"
    FROM "StockLevel"
    WHERE "productId" = ${productId} AND "warehouseId" = ${warehouseId}
    FOR UPDATE
  `;
  return { quantity: rows[0]?.quantity ?? 0, reserved: rows[0]?.reservedQuantity ?? 0 };
}

export interface UnmatchedHoldableLine {
  name: string;
  sku: string;
  quantity: number;
  reason: string;
}

/**
 * Physical/holdable invoice lines that cannot be matched to a `Product` (either because the line
 * carries no SKU or because its SKU does not exist in `products`). Service/non-stock lines
 * (`!cls.requiresFloorStockHold`) are excluded.
 */
export async function unmatchedHoldableLines(tx: Tx, lineItems: unknown): Promise<UnmatchedHoldableLine[]> {
  const raw = Array.isArray(lineItems) ? (lineItems as Array<Partial<DeliveryLine>>) : [];
  const unmatched: UnmatchedHoldableLine[] = [];
  for (const li of raw) {
    const qty = Number(li.quantity ?? 0);
    if (!(qty > 0)) continue;
    const sku = typeof li.sku === "string" ? li.sku.trim() : "";
    const name = typeof li.name === "string" && li.name.trim() ? li.name.trim() : sku || "Unnamed item";
    const cls = classifyInvoiceLine({ name, sku });
    if (!cls.requiresFloorStockHold) continue;
    if (!sku) {
      unmatched.push({ name, sku: "", quantity: qty, reason: "missing SKU" });
      continue;
    }
    const product = await findDeliveryProduct(tx, sku);
    if (!product) {
      unmatched.push({ name, sku, quantity: qty, reason: `SKU "${sku}" not found in Stock` });
    }
  }
  return unmatched;
}

/**
 * Try to hold this delivery's stock on its floor. Never throws on a shortage.
 *
 * Returns `held: true` and sets `stockReservedAt` when every line fits; otherwise holds nothing
 * and returns the short lines. Already held → no-op.
 */
export async function holdDeliveryStock(
  tx: Tx,
  delivery: DeliveryForStock
): Promise<{ held: boolean; short: ShortLine[] }> {
  if (delivery.stockReservedAt) return { held: true, short: [] };
  if (!delivery.warehouseId) {
    throw new Error("Dummy delivery: no warehouse matched this invoice number. No actions are allowed.");
  }

  const unmatched = await unmatchedHoldableLines(tx, delivery.lineItems);
  if (unmatched.length > 0) {
    log.warn("hold refused — unmatched holdable lines", {
      deliveryId: delivery.id,
      warehouseId: delivery.warehouseId,
      unmatched: unmatched.map((u) => ({ name: u.name, sku: u.sku, reason: u.reason })),
    });
    return {
      held: false,
      short: unmatched.map((u) => ({
        name: u.name,
        sku: u.sku || "NO-SKU",
        available: 0,
        needed: u.quantity,
        productId: "",
        elsewhere: [],
      })),
    };
  }

  const storeId = await storeOfWarehouse(tx, delivery.warehouseId);
  const resolved: Array<DeliveryLine & { productId: string }> = [];
  for (const line of stockLines(delivery.lineItems)) {
    const product = await findDeliveryProduct(tx, line.sku);
    if (!product) continue;
    resolved.push({ ...line, productId: product.id });
  }
  // Lock StockLevel rows in deterministic productId order to prevent deadlocks.
  resolved.sort((a, b) => a.productId.localeCompare(b.productId));

  const plan: Array<{ productId: string; qty: number }> = [];
  const short: ShortLine[] = [];
  for (const line of resolved) {
    const { quantity, reserved } = await lockLevelOf(tx, line.productId, delivery.warehouseId);
    const blocked = await nonSellableUnitCount(tx, line.productId, delivery.warehouseId);
    const available = quantity - reserved - blocked;
    if (available < line.quantity) {
      short.push({
        name: line.name,
        sku: line.sku,
        available: Math.max(0, available),
        needed: line.quantity,
        productId: line.productId,
        // R13: the warning names the godown quantity, so the screen can say where to transfer from.
        elsewhere: storeId ? await stockElsewhere(tx, line.productId, storeId, delivery.warehouseId) : [],
      });
    } else {
      plan.push({ productId: line.productId, qty: line.quantity });
    }
  }

  if (short.length > 0) {
    log.warn("hold short — nothing held", {
      deliveryId: delivery.id,
      warehouseId: delivery.warehouseId,
      shortLines: short.length,
    });
    return { held: false, short };
  }

  for (const p of plan) {
    await tx.stockLevel.update({
      where: { productId_warehouseId: { productId: p.productId, warehouseId: delivery.warehouseId } },
      data: { reservedQuantity: { increment: p.qty } },
    });
    await recomputeReservedStock(tx, p.productId);
  }
  await tx.delivery.update({ where: { id: delivery.id }, data: { stockReservedAt: new Date() } });
  log.info("delivery stock held", { deliveryId: delivery.id, warehouseId: delivery.warehouseId, lines: plan.length });
  return { held: true, short: [] };
}

/** Give the hold back. No-op when nothing is held. Does not write the delivery row — the caller does. */
export async function releaseDeliveryStock(tx: Tx, delivery: DeliveryForStock): Promise<boolean> {
  if (!delivery.stockReservedAt || !delivery.warehouseId) return false;
  for (const line of stockLines(delivery.lineItems)) {
    const product = await findDeliveryProduct(tx, line.sku);
    if (!product) continue;
    const { reserved } = await levelOf(tx, product.id, delivery.warehouseId);
    await tx.stockLevel.updateMany({
      where: { productId: product.id, warehouseId: delivery.warehouseId },
      data: { reservedQuantity: Math.max(0, reserved - line.quantity) },
    });
    await recomputeReservedStock(tx, product.id);
  }
  log.info("delivery stock released", { deliveryId: delivery.id, warehouseId: delivery.warehouseId });
  return true;
}

/**
 * A refusal caused by a short floor (plan 1709, R13, R14). It carries the short lines so the
 * route can raise `stock.transfer_needed` AFTER the transaction has rolled back — a notification
 * sent inside the transaction would survive a rollback it should not have outlived.
 */
export class FloorShortError extends Error {
  short: ShortLine[];
  constructor(message: string, short: ShortLine[]) {
    super(message);
    this.name = "FloorShortError";
    this.short = short;
  }
}

/**
 * The dispatch gate (plan 1709, R13): may this outward leave the building?
 *
 * Passes when the delivery is HELD (`stockReservedAt` — the floor already owes it the goods) or
 * when the floor's usable quantity covers every line. Otherwise it returns the short lines, with
 * the godown quantities filled in, and the caller refuses and notifies. Reads only; call it
 * inside the caller's transaction so the answer cannot go stale before the status is written.
 */
export async function floorShortForDispatch(tx: Tx, delivery: DeliveryForStock): Promise<ShortLine[]> {
  if (!delivery.warehouseId) return []; // Dummy — every new rule skips it (Q37); the caller refuses separately.
  if (delivery.stockReservedAt) return []; // Held: the quantity is already set aside for this outward.

  const storeId = await storeOfWarehouse(tx, delivery.warehouseId);
  const short: ShortLine[] = [];
  for (const line of stockLines(delivery.lineItems)) {
    const product = await findDeliveryProduct(tx, line.sku);
    if (!product) continue;
    const { quantity, reserved } = await levelOf(tx, product.id, delivery.warehouseId);
    const blocked = await nonSellableUnitCount(tx, product.id, delivery.warehouseId);
    const usable = quantity - reserved - blocked;
    if (usable < line.quantity) {
      short.push({
        name: line.name,
        sku: line.sku,
        available: Math.max(0, usable),
        needed: line.quantity,
        productId: product.id,
        elsewhere: storeId ? await stockElsewhere(tx, product.id, storeId, delivery.warehouseId) : [],
      });
    }
  }
  if (short.length > 0) {
    log.warn("dispatch gate: floor short", {
      deliveryId: delivery.id,
      warehouseId: delivery.warehouseId,
      lines: short.length,
    });
  }
  return short;
}

export interface DeductedLine {
  productId: string;
  name: string;
  sku: string;
  quantity: number;
  previousStock: number;
  newStock: number;
}

/**
 * Hand the goods over: take every line out of the floor, refusing if any line is short (A40b).
 *
 * Checks every line BEFORE writing any, so a refusal leaves nothing half-done even before the
 * transaction rolls back. When the delivery was held, its own hold is consumed; otherwise the
 * holds of other deliveries are respected. Returns what moved, for the OUTWARD ledger rows and
 * the reorder notifications. Does not write the delivery row.
 */
export async function deductDeliveryFromFloor(
  tx: Tx,
  delivery: DeliveryForStock,
  warehouseName: string
): Promise<DeductedLine[]> {
  if (!delivery.warehouseId) {
    throw new Error("Dummy delivery: no warehouse matched this invoice number. No actions are allowed.");
  }
  const unmatched = await unmatchedHoldableLines(tx, delivery.lineItems);
  if (unmatched.length > 0) {
    const details = unmatched.map((u) => `${u.name} (${u.reason})`).join("; ");
    log.warn("handover refused: unmatched holdable lines", {
      deliveryId: delivery.id,
      warehouseId: delivery.warehouseId,
      unmatched,
    });
    throw new Error(
      `Cannot complete handover: ${details}. Import or match every physical product SKU in Stock so inventory is deducted accurately.`
    );
  }

  const wasHeld = !!delivery.stockReservedAt;
  const storeId = await storeOfWarehouse(tx, delivery.warehouseId);

  const resolved: Array<DeliveryLine & { productId: string }> = [];
  for (const line of stockLines(delivery.lineItems)) {
    const product = await findDeliveryProduct(tx, line.sku);
    if (!product) continue;
    resolved.push({ ...line, productId: product.id });
  }
  resolved.sort((a, b) => a.productId.localeCompare(b.productId));

  const plan: Array<DeliveryLine & { productId: string; quantity: number; reserved: number; onFloor: number }> = [];
  for (const line of resolved) {
    const { quantity, reserved } = await lockLevelOf(tx, line.productId, delivery.warehouseId);
    const blocked = await nonSellableUnitCount(tx, line.productId, delivery.warehouseId);
    const sellableQty = Math.max(0, quantity - blocked);
    const usable = wasHeld ? sellableQty : sellableQty - reserved;
    if (usable < line.quantity) {
      log.warn("handover refused: floor short", {
        deliveryId: delivery.id,
        warehouseId: delivery.warehouseId,
        productId: line.productId,
        usable,
        needed: line.quantity,
      });
      // Plan 1709, R13: the refusal names where the stock IS, not merely that it is missing.
      // `FloorShortError` carries the lines so the route can notify `transfers.create` holders
      // after the transaction has rolled back.
      const shortLine: ShortLine = {
        name: line.name,
        sku: line.sku,
        available: Math.max(0, usable),
        needed: line.quantity,
        productId: line.productId,
        elsewhere: storeId ? await stockElsewhere(tx, line.productId, storeId, delivery.warehouseId) : [],
      };
      throw new FloorShortError(shortLineMessage(shortLine, warehouseName), [shortLine]);
    }
    plan.push({ ...line, reserved, onFloor: quantity });
  }

  const moved: DeductedLine[] = [];
  for (const p of plan) {
    const previousStock = (await tx.product.findUnique({ where: { id: p.productId }, select: { currentStock: true } }))
      ?.currentStock ?? 0;
    await tx.$executeRaw`
      UPDATE "StockLevel"
      SET
        "quantity" = GREATEST(0, "quantity" - ${p.quantity}::int),
        "reservedQuantity" = CASE
          WHEN ${wasHeld} THEN GREATEST(0, "reservedQuantity" - ${p.quantity}::int)
          ELSE "reservedQuantity"
        END,
        "updatedAt" = NOW()
      WHERE "productId" = ${p.productId} AND "warehouseId" = ${delivery.warehouseId}
    `;
    const newStock = await recomputeCurrentStock(tx, p.productId);
    if (wasHeld) await recomputeReservedStock(tx, p.productId);
    moved.push({ productId: p.productId, name: p.name, sku: p.sku, quantity: p.quantity, previousStock, newStock });
  }
  log.info("delivery stock deducted from floor", {
    deliveryId: delivery.id,
    warehouseId: delivery.warehouseId,
    lines: moved.length,
    wasHeld,
  });
  return moved;
}

/**
 * Reconcile floor reservations after an audit shrinkage or unit retirement reduces physical
 * stock on `warehouseId` below `reservedQuantity` (or retires units held for an outward).
 *
 * Releases the newest held active deliveries on that warehouse that carry `productId` (and any
 * specific `affectedDeliveryIds` whose reserved units were retired) so `reservedQuantity <= quantity`
 * always holds and affected orders visibly revert to "Stock not reserved".
 */
export async function reconcileWarehouseReservations(
  tx: Tx,
  productId: string,
  warehouseId: string,
  affectedDeliveryIds: string[] = []
): Promise<number> {
  const product = await tx.product.findUnique({ where: { id: productId }, select: { sku: true } });
  if (!product) return 0;

  let releasedCount = 0;

  // 1. Release any explicitly affected deliveries (e.g. whose reserved unit was retired as LOST/RESET)
  if (affectedDeliveryIds.length > 0) {
    const explicitDeliveries = await tx.delivery.findMany({
      where: {
        id: { in: affectedDeliveryIds },
        warehouseId,
        stockReservedAt: { not: null },
        status: { notIn: [...TERMINAL_STATUSES] },
      },
      select: { id: true, invoiceNo: true, warehouseId: true, lineItems: true, stockReservedAt: true },
    });
    for (const d of explicitDeliveries) {
      const released = await releaseDeliveryStock(tx, d);
      if (released) {
        await tx.delivery.update({ where: { id: d.id }, data: { stockReservedAt: null } });
        await tx.inventoryUnit.updateMany({
          where: { reservedForDeliveryId: d.id },
          data: {
            reservedForDeliveryId: null,
            reservedAt: null,
            lastFinalQcAt: null,
            lastFinalQcById: null,
            lastFinalQcTaskId: null,
            lastFinalQcDeliveryId: null,
          },
        });
        releasedCount += 1;
      }
    }
  }

  // 2. Check if physical quantity on this warehouse is now below reservedQuantity
  let { quantity, reserved } = await lockLevelOf(tx, productId, warehouseId);
  if (reserved <= quantity) return releasedCount;

  const heldDeliveries = await tx.delivery.findMany({
    where: {
      warehouseId,
      stockReservedAt: { not: null },
      status: { notIn: [...TERMINAL_STATUSES] },
    },
    orderBy: { stockReservedAt: "desc" },
    select: { id: true, invoiceNo: true, warehouseId: true, lineItems: true, stockReservedAt: true },
  });

  for (const d of heldDeliveries) {
    if (reserved <= quantity) break;
    const carriesProduct = stockLines(d.lineItems).some((l) => l.sku === product.sku);
    if (!carriesProduct) continue;
    const released = await releaseDeliveryStock(tx, d);
    if (released) {
      await tx.delivery.update({ where: { id: d.id }, data: { stockReservedAt: null } });
      await tx.inventoryUnit.updateMany({
        where: { reservedForDeliveryId: d.id },
        data: {
          reservedForDeliveryId: null,
          reservedAt: null,
          lastFinalQcAt: null,
          lastFinalQcById: null,
          lastFinalQcTaskId: null,
          lastFinalQcDeliveryId: null,
        },
      });
      releasedCount += 1;
      const refreshed = await levelOf(tx, productId, warehouseId);
      quantity = refreshed.quantity;
      reserved = refreshed.reserved;
    }
  }

  // 3. Final safety clamp if any orphan reservedQuantity exceeds physical quantity
  if (reserved > quantity) {
    await tx.stockLevel.update({
      where: { productId_warehouseId: { productId, warehouseId } },
      data: { reservedQuantity: Math.max(0, quantity) },
    });
    await recomputeReservedStock(tx, productId);
    log.warn("clamped orphan reservedQuantity to physical stock", {
      productId,
      warehouseId,
      previousReserved: reserved,
      quantity,
    });
  }

  if (releasedCount > 0) {
    log.warn("reconciled floor reservations after stock reduction", {
      productId,
      warehouseId,
      releasedDeliveries: releasedCount,
    });
  }
  return releasedCount;
}

/** Statuses in which a delivery ought to hold stock; null `stockReservedAt` in one of these = "not reserved". */
export const HOLDING_STATUSES = ["SCHEDULED", "PACKED", "OUT_FOR_DELIVERY", "SHIPPED", "IN_TRANSIT"] as const;

/** Statuses that are finished; a null warehouse on anything else is a Dummy. */
export const TERMINAL_STATUSES = ["DELIVERED", "WALK_OUT"] as const;

export function isDummy(d: { warehouseId: string | null; status: string }): boolean {
  return !d.warehouseId && !(TERMINAL_STATUSES as readonly string[]).includes(d.status);
}

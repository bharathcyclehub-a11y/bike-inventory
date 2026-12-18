import type { Prisma } from "@prisma/client";
import { buildCategoryTrackingClassifier, type CategoryTreeNode } from "@/lib/inward/serials";

type Db = Prisma.TransactionClient | import("@prisma/client").PrismaClient;

export type ProductTrackingMode = "INHERIT" | "BATCH" | "SERIAL" | "QUANTITY_ONLY";
export type EffectiveTrackingMode = "CYCLE_SERIAL" | "SERIAL" | "BATCH" | "QUANTITY_ONLY" | "NON_STOCK";

export type BatchMovementType =
  | "INWARD"
  | "OPENING_COUNT"
  | "TRANSFER_OUT"
  | "TRANSFER_IN"
  | "SALE_BILLING"
  | "OUTWARD_DELIVERY"
  | "ZOHO_POS_SALE"
  | "SERVICE_CONSUMPTION"
  | "WARRANTY_REPLACEMENT"
  | "FREE_ACCESSORY"
  | "INTERNAL_CONSUMPTION"
  | "RETURN_RESTOCK"
  | "DAMAGED"
  | "ADJUSTMENT"
  | "TEMP_RECONCILE";

export function normalizeTrackingMode(raw?: string | null): ProductTrackingMode {
  const up = (raw ?? "").trim().toUpperCase();
  if (up === "BATCH" || up === "REGULAR" || up === "BATCH_TRACKING") return "BATCH";
  if (up === "SERIAL" || up === "SERIALIZED" || up === "IRREGULAR" || up === "SERIAL_TRACKING") return "SERIAL";
  if (up === "QUANTITY_ONLY" || up === "QTY_ONLY" || up === "QTY") return "QUANTITY_ONLY";
  return "INHERIT";
}

export function resolveEffectiveTrackingMode(
  product: {
    sku?: string | null;
    hsnCode?: string | null;
    categoryId?: string | null;
    trackingMode?: string | null;
  },
  classifier: ReturnType<typeof buildCategoryTrackingClassifier>
): EffectiveTrackingMode {
  const base = classifier.classifyLine({
    sku: product.sku,
    hsn: product.hsnCode,
    categoryId: product.categoryId,
  });
  if (base.isNonStock) return "NON_STOCK";
  // Preserve existing bicycle workflows untouched
  if (base.isCycle) return "CYCLE_SERIAL";

  const explicit = normalizeTrackingMode(product.trackingMode);
  if (explicit === "BATCH") return "BATCH";
  if (explicit === "SERIAL") return "SERIAL";
  if (explicit === "QUANTITY_ONLY") return "QUANTITY_ONLY";
  return "QUANTITY_ONLY";
}

export async function loadTrackingClassifier(db: Db) {
  const cats = await db.category.findMany({
    select: { id: true, name: true, parentId: true },
  });
  return buildCategoryTrackingClassifier(cats as CategoryTreeNode[]);
}

export function sanitizeCodeToken(raw: string, maxLen = 18): string {
  const clean = raw.toUpperCase().replace(/[^A-Z0-9-]+/g, "").replace(/^-+|-+$/g, "");
  return (clean || "ITEM").slice(0, maxLen);
}

/**
 * Generates a unique batch code: B-{SKU}-{YYMMDD}-{SEQ}
 */
export async function nextBatchCode(tx: Db, sku: string, now = new Date()): Promise<string> {
  const yy = String(now.getUTCFullYear()).slice(-2);
  const mm = String(now.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(now.getUTCDate()).padStart(2, "0");
  const prefix = `B-${sanitizeCodeToken(sku, 16)}-${yy}${mm}${dd}-`;
  const existing = await tx.batchLot.findMany({
    where: { batchCode: { startsWith: prefix } },
    select: { batchCode: true },
    orderBy: { batchCode: "desc" },
    take: 5,
  });
  let maxSeq = 0;
  for (const row of existing) {
    const tail = Number(row.batchCode.slice(prefix.length));
    if (Number.isFinite(tail) && tail > maxSeq) maxSeq = tail;
  }
  return `${prefix}${String(maxSeq + 1).padStart(3, "0")}`;
}

/**
 * Creates a BatchLot + BatchLotBinStock + initial BatchMovement atomically inside a transaction.
 */
export async function mintBatchLotTx(
  tx: Db,
  opts: {
    productId: string;
    sku: string;
    warehouseId: string;
    binId?: string | null;
    quantity: number;
    unitCost?: number | null;
    vendorBatchNo?: string | null;
    inboundShipmentId?: string | null;
    sourceType: "INWARD" | "OPENING_COUNT" | "TEMP_RECONCILE" | "ADJUSTMENT";
    movementType?: BatchMovementType;
    referenceType?: string;
    referenceId?: string;
    dedupKey?: string;
    notes?: string;
    actorId?: string | null;
  }
) {
  if (opts.quantity <= 0) throw new Error("Batch quantity must be positive");

  if (opts.dedupKey) {
    const dup = await tx.batchMovement.findUnique({ where: { dedupKey: opts.dedupKey } });
    if (dup) {
      return tx.batchLot.findUniqueOrThrow({ where: { id: dup.batchLotId } });
    }
  }

  const batchCode = await nextBatchCode(tx, opts.sku);
  const lot = await tx.batchLot.create({
    data: {
      batchCode,
      productId: opts.productId,
      warehouseId: opts.warehouseId,
      vendorBatchNo: opts.vendorBatchNo ?? null,
      inboundShipmentId: opts.inboundShipmentId ?? null,
      initialQty: opts.quantity,
      remainingQty: opts.quantity,
      unitCost: opts.unitCost ?? null,
      sourceType: opts.sourceType,
      notes: opts.notes ?? null,
      createdById: opts.actorId ?? null,
    },
  });

  if (opts.binId) {
    await tx.batchLotBinStock.upsert({
      where: { batchLotId_binId: { batchLotId: lot.id, binId: opts.binId } },
      update: { quantity: { increment: opts.quantity } },
      create: { batchLotId: lot.id, binId: opts.binId, quantity: opts.quantity },
    });
  }

  await tx.batchMovement.create({
    data: {
      batchLotId: lot.id,
      productId: opts.productId,
      warehouseId: opts.warehouseId,
      binId: opts.binId ?? null,
      movementType: opts.movementType ?? (opts.sourceType === "INWARD" ? "INWARD" : "OPENING_COUNT"),
      qtyDelta: opts.quantity,
      referenceType: opts.referenceType ?? null,
      referenceId: opts.referenceId ?? null,
      dedupKey: opts.dedupKey ?? null,
      notes: opts.notes ?? null,
      actorId: opts.actorId ?? null,
    },
  });

  return lot;
}

/**
 * Applies a positive or negative BatchLot movement with strict non-negative stock enforcement
 * and idempotent dedupKey protection (prevents double-deduction across BCH Ops & Zoho/Zakya).
 */
export async function applyBatchMovementTx(
  tx: Db,
  opts: {
    batchLotId: string;
    warehouseId?: string | null;
    binId?: string | null;
    movementType: BatchMovementType;
    qtyDelta: number;
    referenceType?: string;
    referenceId?: string;
    dedupKey?: string;
    notes?: string;
    actorId?: string | null;
  }
) {
  if (opts.qtyDelta === 0) return null;

  if (opts.dedupKey) {
    const existing = await tx.batchMovement.findUnique({ where: { dedupKey: opts.dedupKey } });
    if (existing) return existing;
  }

  const lot = await tx.batchLot.findUniqueOrThrow({ where: { id: opts.batchLotId } });
  const nextRemaining = lot.remainingQty + opts.qtyDelta;
  if (nextRemaining < 0) {
    throw new Error(
      `Insufficient stock in batch ${lot.batchCode}: available ${lot.remainingQty}, requested ${Math.abs(opts.qtyDelta)}`
    );
  }

  await tx.batchLot.update({
    where: { id: lot.id },
    data: { remainingQty: nextRemaining },
  });

  if (opts.binId) {
    if (opts.qtyDelta < 0) {
      const binRow = await tx.batchLotBinStock.findUnique({
        where: { batchLotId_binId: { batchLotId: lot.id, binId: opts.binId } },
      });
      const availableInBin = binRow?.quantity ?? 0;
      if (availableInBin + opts.qtyDelta < 0) {
        throw new Error(
          `Insufficient stock for batch ${lot.batchCode} in selected bin (available ${availableInBin}, requested ${Math.abs(opts.qtyDelta)})`
        );
      }
      await tx.batchLotBinStock.update({
        where: { batchLotId_binId: { batchLotId: lot.id, binId: opts.binId } },
        data: { quantity: { increment: opts.qtyDelta } },
      });
    } else {
      await tx.batchLotBinStock.upsert({
        where: { batchLotId_binId: { batchLotId: lot.id, binId: opts.binId } },
        update: { quantity: { increment: opts.qtyDelta } },
        create: { batchLotId: lot.id, binId: opts.binId, quantity: opts.qtyDelta },
      });
    }
  }

  return tx.batchMovement.create({
    data: {
      batchLotId: lot.id,
      productId: lot.productId,
      warehouseId: opts.warehouseId || lot.warehouseId,
      binId: opts.binId ?? null,
      movementType: opts.movementType,
      qtyDelta: opts.qtyDelta,
      referenceType: opts.referenceType ?? null,
      referenceId: opts.referenceId ?? null,
      dedupKey: opts.dedupKey ?? null,
      notes: opts.notes ?? null,
      actorId: opts.actorId ?? null,
    },
  });
}

/**
 * Mints individual unit serial codes (`SPR-{SKU}-0001` / `ACC-{SKU}-0001`) into InventoryUnit
 * with `nonAssemblable: true` so spares & accessories never enter the bicycle assembly line.
 */
export async function mintSpareSerialUnitsTx(
  tx: Db,
  opts: {
    productId: string;
    sku: string;
    categoryName?: string | null;
    warehouseId: string;
    binId?: string | null;
    quantity: number;
    inboundShipmentId?: string | null;
    sourceTransactionId?: string | null;
    status?: "RECEIVED" | "PUT_AWAY";
  }
) {
  if (opts.quantity <= 0) return [];
  const catLower = (opts.categoryName ?? "").toLowerCase();
  const prefixTag = catLower.includes("spare") ? "SPR" : catLower.includes("accessor") ? "ACC" : "ITM";
  const skuToken = sanitizeCodeToken(opts.sku, 16);
  const codePrefix = `${prefixTag}-${skuToken}-`;

  const existing = await tx.inventoryUnit.findMany({
    where: { unitCode: { startsWith: codePrefix } },
    select: { unitCode: true },
    orderBy: { unitCode: "desc" },
    take: 5,
  });
  let seq = 0;
  for (const row of existing) {
    const tail = Number(row.unitCode.slice(codePrefix.length));
    if (Number.isFinite(tail) && tail > seq) seq = tail;
  }

  const created = [];
  for (let i = 1; i <= opts.quantity; i++) {
    const unitCode = `${codePrefix}${String(seq + i).padStart(4, "0")}`;
    const u = await tx.inventoryUnit.create({
      data: {
        unitCode,
        productId: opts.productId,
        warehouseId: opts.warehouseId,
        binId: opts.binId ?? null,
        status: opts.status ?? (opts.binId ? "PUT_AWAY" : "RECEIVED"),
        nonAssemblable: true,
        inboundShipmentId: opts.inboundShipmentId ?? null,
        sourceTransactionId: opts.sourceTransactionId ?? null,
      },
    });
    created.push(u);
  }
  return created;
}

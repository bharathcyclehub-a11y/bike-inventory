import type { Prisma } from "@prisma/client";
import {
  applyBatchMovementTx,
  loadTrackingClassifier,
  mintBatchLotTx,
  mintSpareSerialUnitsTx,
  resolveEffectiveTrackingMode,
  type BatchMovementType,
} from "./tracking-mode";

type Db = Prisma.TransactionClient;

export type LifecycleEventInput = {
  productId: string;
  warehouseId: string;
  binId?: string | null;
  movementType: BatchMovementType;
  quantity: number; // Always positive; direction is inferred from movementType (or adjustmentSign for ADJUSTMENT)
  adjustmentSign?: 1 | -1;
  batchLotId?: string | null;
  batchCode?: string | null;
  unitIds?: string[];
  toWarehouseId?: string | null;
  toBinId?: string | null;
  referenceType?: string | null;
  referenceId?: string | null;
  dedupKey?: string | null;
  notes?: string | null;
  actorId: string;
};

const INBOUND_TYPES = new Set<BatchMovementType>(["INWARD", "OPENING_COUNT", "TRANSFER_IN", "RETURN_RESTOCK"]);
const OUTBOUND_TYPES = new Set<BatchMovementType>([
  "TRANSFER_OUT",
  "SALE_BILLING",
  "OUTWARD_DELIVERY",
  "ZOHO_POS_SALE",
  "SERVICE_CONSUMPTION",
  "WARRANTY_REPLACEMENT",
  "FREE_ACCESSORY",
  "INTERNAL_CONSUMPTION",
  "DAMAGED",
]);

/**
 * Executes a single tracking-enforced inventory lifecycle movement inside an active Prisma transaction.
 * - Preserves `dedupKey` idempotency (prevents duplicate deductions across BCH Ops and Zoho/Zakya).
 * - Enforces Batch (`BatchLot` + `BatchLotBinStock`) or Serial (`InventoryUnit`) rules automatically.
 * - Updates `StockLevel`, `BinStock`, `Product.currentStock`, and `InventoryTransaction` atomically.
 */
export async function executeTrackedLifecycleTx(tx: Db, input: LifecycleEventInput) {
  if (!Number.isInteger(input.quantity) || input.quantity <= 0) {
    throw new Error("Quantity must be a positive integer");
  }

  if (input.dedupKey) {
    const existingTx = await tx.inventoryTransaction.findUnique({
      where: { dedupKey: input.dedupKey },
    });
    if (existingTx) {
      return { deduplicated: true, transactionId: existingTx.id };
    }
  }

  // Cross-system invoice deduplication with advisory lock:
  // - Concurrent BCH Ops & Zoho/Zakya sync for the same (productId, invoice) serialize and deduct once.
  // - Partial deliveries / multiple lines within BCH Ops (different dedupKeys) are NOT blocked.
  // - Returns/cancellations offset prior outward qty so re-sales/replacements remain possible.
  const SALE_TYPES = new Set<BatchMovementType>(["SALE_BILLING", "OUTWARD_DELIVERY", "ZOHO_POS_SALE"]);
  const cleanRef = input.referenceId?.trim();
  if (cleanRef && SALE_TYPES.has(input.movementType)) {
    const lockKey = `sale-ref:${input.productId}:${cleanRef.toLowerCase()}`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;

    if (input.dedupKey) {
      const recheckDedup = await tx.inventoryTransaction.findUnique({
        where: { dedupKey: input.dedupKey },
      });
      if (recheckDedup) {
        return { deduplicated: true, transactionId: recheckDedup.id };
      }
    }

    const counterpartTag = input.movementType === "ZOHO_POS_SALE" ? "[BCH_SALE]" : "[ZOHO_POS_SALE]";
    const existingRefTxs = await tx.inventoryTransaction.findMany({
      where: {
        productId: input.productId,
        referenceNo: { equals: cleanRef, mode: "insensitive" },
      },
      select: { id: true, type: true, quantity: true, notes: true },
    });

    let counterpartOut = 0;
    let returnedQty = 0;
    let counterpartTxId: string | null = null;
    for (const row of existingRefTxs) {
      const n = row.notes ?? "";
      if (row.type === "OUTWARD" && n.includes(counterpartTag)) {
        counterpartOut += row.quantity;
        counterpartTxId = row.id;
      } else if (row.type === "INWARD" && n.includes("[RETURN_RESTOCK]")) {
        returnedQty += row.quantity;
      }
    }
    if (counterpartTxId && counterpartOut - returnedQty > 0) {
      return { deduplicated: true, transactionId: counterpartTxId };
    }
  }

  const product = await tx.product.findUniqueOrThrow({
    where: { id: input.productId },
    select: {
      id: true,
      sku: true,
      name: true,
      hsnCode: true,
      categoryId: true,
      trackingMode: true,
      currentStock: true,
      costPrice: true,
      category: { select: { name: true } },
    },
  });

  const classifier = await loadTrackingClassifier(tx);
  const effectiveMode = resolveEffectiveTrackingMode(product, classifier);
  if (effectiveMode === "NON_STOCK") {
    throw new Error(`${product.sku} is classified as NON_STOCK and cannot be moved through inventory.`);
  }

  const isInbound =
    INBOUND_TYPES.has(input.movementType) ||
    (input.movementType === "ADJUSTMENT" && (input.adjustmentSign ?? 1) > 0);
  const sign = isInbound ? 1 : -1;
  const qtyDelta = sign * input.quantity;

  if (!isInbound && product.currentStock + qtyDelta < 0) {
    throw new Error(
      `Insufficient stock for ${product.sku}: current ${product.currentStock}, requested ${input.quantity}`
    );
  }

  let resolvedBatchLotId: string | null = input.batchLotId ?? null;
  const touchedUnitIds: string[] = [];

  // ── 1. Enforce Batch or Serial Rules ─────────────────────────────────────────
  if (effectiveMode === "BATCH") {
    if (isInbound) {
      if (resolvedBatchLotId || input.batchCode) {
        const lot = await tx.batchLot.findFirst({
          where: resolvedBatchLotId
            ? { id: resolvedBatchLotId }
            : { batchCode: input.batchCode! },
        });
        if (!lot) throw new Error(`Batch ${input.batchCode ?? resolvedBatchLotId} not found`);
        await applyBatchMovementTx(tx, {
          batchLotId: lot.id,
          warehouseId: input.warehouseId,
          binId: input.binId,
          movementType: input.movementType,
          qtyDelta: input.quantity,
          referenceType: input.referenceType ?? undefined,
          referenceId: input.referenceId ?? undefined,
          dedupKey: input.dedupKey ? `bm:${input.dedupKey}` : undefined,
          notes: input.notes ?? undefined,
          actorId: input.actorId,
        });
        resolvedBatchLotId = lot.id;
      } else {
        const minted = await mintBatchLotTx(tx, {
          productId: product.id,
          sku: product.sku,
          warehouseId: input.warehouseId,
          binId: input.binId,
          quantity: input.quantity,
          unitCost: product.costPrice ?? null,
          sourceType: input.movementType === "INWARD" ? "INWARD" : "ADJUSTMENT",
          movementType: input.movementType,
          referenceType: input.referenceType ?? undefined,
          referenceId: input.referenceId ?? undefined,
          dedupKey: input.dedupKey ? `bm:${input.dedupKey}` : undefined,
          notes: input.notes ?? undefined,
          actorId: input.actorId,
        });
        resolvedBatchLotId = minted.id;
      }
    } else {
      // Outbound / Consumption / Damage / Transfer Out
      let lot =
        resolvedBatchLotId || input.batchCode
          ? await tx.batchLot.findFirst({
              where: resolvedBatchLotId
                ? { id: resolvedBatchLotId }
                : { batchCode: input.batchCode! },
            })
          : null;

      if (!lot) {
        // FIFO fallback within warehouse when POS/sync does not specify a batch scan
        lot = await tx.batchLot.findFirst({
          where: {
            productId: product.id,
            warehouseId: input.warehouseId,
            remainingQty: { gte: input.quantity },
          },
          orderBy: { createdAt: "asc" },
        });
      }
      if (!lot) {
        throw new Error(
          `No batch lot with >= ${input.quantity} remaining units found for ${product.sku} in selected warehouse`
        );
      }

      await applyBatchMovementTx(tx, {
        batchLotId: lot.id,
        warehouseId: input.warehouseId,
        binId: input.binId,
        movementType: input.movementType,
        qtyDelta: -input.quantity,
        referenceType: input.referenceType ?? undefined,
        referenceId: input.referenceId ?? undefined,
        dedupKey: input.dedupKey ? `bm:${input.dedupKey}` : undefined,
        notes: input.notes ?? undefined,
        actorId: input.actorId,
      });
      resolvedBatchLotId = lot.id;

      // If TRANSFER_OUT with destination warehouse, also record TRANSFER_IN on destination bin
      if (input.movementType === "TRANSFER_OUT" && input.toWarehouseId) {
        await applyBatchMovementTx(tx, {
          batchLotId: lot.id,
          warehouseId: input.toWarehouseId,
          binId: input.toBinId ?? null,
          movementType: "TRANSFER_IN",
          qtyDelta: input.quantity,
          referenceType: input.referenceType ?? undefined,
          referenceId: input.referenceId ?? undefined,
          dedupKey: input.dedupKey ? `bm-in:${input.dedupKey}` : undefined,
          notes: input.notes ?? undefined,
          actorId: input.actorId,
        });
      }
    }
  } else if (effectiveMode === "SERIAL" || effectiveMode === "CYCLE_SERIAL") {
    if (isInbound) {
      if (input.unitIds && input.unitIds.length > 0) {
        for (const uid of input.unitIds) {
          await tx.inventoryUnit.update({
            where: { id: uid },
            data: {
              warehouseId: input.warehouseId,
              binId: input.binId ?? null,
              status: input.movementType === "RETURN_RESTOCK" ? "RETURNED" : "PUT_AWAY",
              ...(input.movementType === "RETURN_RESTOCK" ? { soldAt: null, saleInvoiceNo: null } : {}),
            },
          });
          touchedUnitIds.push(uid);
        }
      } else {
        const minted = await mintSpareSerialUnitsTx(tx, {
          productId: product.id,
          sku: product.sku,
          categoryName: product.category?.name ?? null,
          warehouseId: input.warehouseId,
          binId: input.binId ?? null,
          quantity: input.quantity,
          status: input.binId ? "PUT_AWAY" : "RECEIVED",
        });
        touchedUnitIds.push(...minted.map((u) => u.id));
      }
    } else {
      const unitIds = input.unitIds ?? [];
      if (unitIds.length !== input.quantity) {
        throw new Error(
          `${product.sku} requires ${input.quantity} individual serial unit scan(s), received ${unitIds.length}.`
        );
      }
      const units = await tx.inventoryUnit.findMany({
        where: { id: { in: unitIds }, productId: product.id },
      });
      if (units.length !== input.quantity) {
        throw new Error("One or more scanned serial units do not match this SKU.");
      }

      const nextStatus =
        input.movementType === "DAMAGED"
          ? "DAMAGED"
          : input.movementType === "TRANSFER_OUT"
            ? input.toWarehouseId
              ? "PUT_AWAY"
              : "TRANSFERRED"
            : "SOLD";

      for (const u of units) {
        await tx.inventoryUnit.update({
          where: { id: u.id },
          data: {
            status: nextStatus,
            ...(input.movementType === "TRANSFER_OUT" && input.toWarehouseId
              ? { warehouseId: input.toWarehouseId, binId: input.toBinId ?? null }
              : {}),
            ...(nextStatus === "SOLD" ? { soldAt: new Date(), saleInvoiceNo: input.referenceId ?? null } : {}),
          },
        });
        touchedUnitIds.push(u.id);
      }
    }
  }

  // ── 2. Update StockLevel, BinStock, Product.currentStock, InventoryTransaction ──
  const isInternalTransfer = input.movementType === "TRANSFER_OUT" && Boolean(input.toWarehouseId);

  if (isInternalTransfer && input.toWarehouseId) {
    // Move StockLevel & BinStock from source to destination; net Product.currentStock unchanged
    await tx.stockLevel.updateMany({
      where: { productId: product.id, warehouseId: input.warehouseId },
      data: { quantity: { decrement: input.quantity } },
    });
    await tx.stockLevel.upsert({
      where: { productId_warehouseId: { productId: product.id, warehouseId: input.toWarehouseId } },
      update: { quantity: { increment: input.quantity } },
      create: { productId: product.id, warehouseId: input.toWarehouseId, quantity: input.quantity },
    });
    if (input.binId) {
      await tx.binStock.updateMany({
        where: { binId: input.binId, productId: product.id },
        data: { quantity: { decrement: input.quantity } },
      });
    }
    if (input.toBinId) {
      await tx.binStock.upsert({
        where: { binId_productId: { binId: input.toBinId, productId: product.id } },
        update: { quantity: { increment: input.quantity } },
        create: { binId: input.toBinId, productId: product.id, quantity: input.quantity },
      });
    }
  } else {
    const existingLevel = await tx.stockLevel.findUnique({
      where: { productId_warehouseId: { productId: product.id, warehouseId: input.warehouseId } },
    });
    const nextWhQty = (existingLevel?.quantity ?? 0) + qtyDelta;
    if (nextWhQty < 0) {
      throw new Error(`Insufficient warehouse stock for ${product.sku} (available ${existingLevel?.quantity ?? 0})`);
    }
    await tx.stockLevel.upsert({
      where: { productId_warehouseId: { productId: product.id, warehouseId: input.warehouseId } },
      update: { quantity: nextWhQty },
      create: { productId: product.id, warehouseId: input.warehouseId, quantity: nextWhQty },
    });

    if (input.binId) {
      const existingBin = await tx.binStock.findUnique({
        where: { binId_productId: { binId: input.binId, productId: product.id } },
      });
      const nextBinQty = (existingBin?.quantity ?? 0) + qtyDelta;
      if (nextBinQty < 0) {
        throw new Error(`Insufficient bin stock for ${product.sku} (available ${existingBin?.quantity ?? 0})`);
      }
      await tx.binStock.upsert({
        where: { binId_productId: { binId: input.binId, productId: product.id } },
        update: { quantity: nextBinQty },
        create: { binId: input.binId, productId: product.id, quantity: nextBinQty },
      });
    }

    await tx.product.update({
      where: { id: product.id },
      data: { currentStock: product.currentStock + qtyDelta },
    });
  }

  const txType = isInbound
    ? "INWARD"
    : input.movementType === "TRANSFER_OUT"
      ? "TRANSFER"
      : input.movementType === "ADJUSTMENT" || input.movementType === "DAMAGED"
        ? "ADJUSTMENT"
        : "OUTWARD";

  const invTx = await tx.inventoryTransaction.create({
    data: {
      type: txType,
      productId: product.id,
      quantity: input.quantity,
      previousStock: product.currentStock,
      newStock: isInternalTransfer ? product.currentStock : product.currentStock + qtyDelta,
      referenceNo: input.referenceId ?? null,
      notes:
        `${input.movementType === "ZOHO_POS_SALE" ? "[ZOHO_POS_SALE]" : SALE_TYPES.has(input.movementType) ? "[BCH_SALE]" : `[${input.movementType}]`} ` +
        (input.notes ?? `${input.movementType} (${effectiveMode})`),
      userId: input.actorId,
      trackingMode: effectiveMode,
      batchLotId: resolvedBatchLotId,
      dedupKey: input.dedupKey ?? null,
    },
  });

  return {
    deduplicated: false,
    transactionId: invTx.id,
    effectiveMode,
    batchLotId: resolvedBatchLotId,
    unitIds: touchedUnitIds,
  };
}

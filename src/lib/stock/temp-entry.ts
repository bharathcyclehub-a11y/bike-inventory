import { Prisma } from "@prisma/client";
import { userCan } from "@/lib/rbac";
import { adjustWarehouseQty } from "@/lib/stock-location";
import { LIVE_UNIT_STATUSES, syncWarehouseUnits } from "@/lib/units";

type Tx = Prisma.TransactionClient;

/** Check whether a user can approve/reject staged temp stock entries. */
export async function userCanReviewTempStock(userId: string): Promise<boolean> {
  const [canEditTemp, canEditStock, canApproveAudit] = await Promise.all([
    userCan(userId, "temp_stock", "edit"),
    userCan(userId, "stock", "edit"),
    userCan(userId, "stock_audit", "approve"),
  ]);
  return canEditTemp || canEditStock || canApproveAudit;
}

/**
 * Approve or reject a single PENDING TempStockEntry inside an active Prisma transaction.
 * Approving mints units in the entry's bin, increments StockLevel/BinStock, and logs movement.
 */
export async function reviewTempStockEntry(
  tx: Tx,
  params: {
    id: string;
    action: "approve" | "reject";
    reviewerId: string;
    quantity?: number;
  }
) {
  const { id, action, reviewerId, quantity } = params;
  const now = new Date();

  // Atomically claim the PENDING entry inside this transaction to prevent duplicate approval/serials.
  const claimed = await tx.tempStockEntry.updateMany({
    where: { id, status: "PENDING" },
    data: {
      status: action === "reject" ? "REJECTED" : "APPROVED",
      reviewedById: reviewerId,
      reviewedAt: now,
    },
  });
  if (claimed.count === 0) {
    const existing = await tx.tempStockEntry.findUnique({
      where: { id },
      select: { status: true },
    });
    if (!existing) throw new Error("Temp stock entry not found");
    throw new Error(`Entry is already ${existing.status.toLowerCase()}`);
  }

  const entry = await tx.tempStockEntry.findUnique({
    where: { id },
    include: {
      bin: { select: { id: true, code: true, nonAssemblable: true } },
      product: { select: { id: true, sku: true, name: true } },
    },
  });
  if (!entry) throw new Error("Temp stock entry not found");

  if (action === "reject") {
    return { updated: entry, createdUnitIds: [] as string[] };
  }

  const qtyToAdd = quantity ?? entry.quantity;

  const currentBinUnits = await tx.inventoryUnit.count({
    where: {
      productId: entry.productId,
      warehouseId: entry.warehouseId,
      binId: entry.binId,
      status: { in: LIVE_UNIT_STATUSES },
    },
  });
  const newBinTotal = currentBinUnits + qtyToAdd;

  const synced = await syncWarehouseUnits(tx, {
    productId: entry.productId,
    warehouseId: entry.warehouseId,
    binId: entry.binId,
    ...(entry.bin.nonAssemblable
      ? { assembled: 0, unassembled: newBinTotal }
      : { total: newBinTotal }),
  });

  await adjustWarehouseQty(tx, entry.productId, entry.warehouseId, qtyToAdd);

  await tx.binStock.upsert({
    where: { binId_productId: { binId: entry.binId, productId: entry.productId } },
    create: { binId: entry.binId, productId: entry.productId, quantity: newBinTotal },
    update: { quantity: newBinTotal },
  });

  await tx.binMovementLog.create({
    data: {
      warehouseId: entry.warehouseId,
      productId: entry.productId,
      toBinId: entry.binId,
      quantity: qtyToAdd,
      reason: `Temp Stock Approved (${entry.entryMethod})`,
      movedById: reviewerId,
    },
  });

  const updated = await tx.tempStockEntry.update({
    where: { id },
    data: {
      quantity: qtyToAdd,
      approvedUnitIds: synced.createdUnitIds,
    },
  });

  return { updated, createdUnitIds: synced.createdUnitIds };
}

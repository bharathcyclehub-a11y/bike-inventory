export const dynamic = "force-dynamic";
export const maxDuration = 60;

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { deductAnywhere, addAnywhere, recomputeCurrentStock } from "@/lib/stock-location";
import { retireUnits, FINAL_UNIT_STATUSES } from "@/lib/units";
import { createLogger } from "@/lib/logger";

const log = createLogger("inventory:cleanup");

/** Ledger rows reversed per transaction — small enough to stay well inside the 60 s budget. */
const CHUNK = 100;

const VERIFIED_ZOHO = { notes: { contains: "[ZOHO][VERIFIED]" } };

// DELETE — remove all Zoho-imported transactions + optionally reverse stock
// Query param: ?reverse=true (default) reverses stock, ?reverse=false keeps stock
export async function DELETE(req: NextRequest) {
  try {
    await requireFeature("stock", "delete");

    const reverseStock = req.nextUrl.searchParams.get("reverse") !== "false";
    let stockReversals = 0;
    let unitsRetired = 0;

    if (reverseStock) {
      for (;;) {
        const chunk = await prisma.inventoryTransaction.findMany({
          where: VERIFIED_ZOHO,
          select: { id: true, productId: true, quantity: true, type: true },
          orderBy: { createdAt: "asc" },
          take: CHUNK,
        });
        if (chunk.length === 0) break;

        const done = await prisma.$transaction(
          async (tx) => {
            let retired = 0;
            for (const txn of chunk) {
              if (txn.type === "INWARD") {
                // Clamp deduction to actual remaining StockLevel sum so post-reset (0 stock)
                // cleanups never fail with "Insufficient stock Available: 0".
                const agg = await tx.stockLevel.aggregate({
                  where: { productId: txn.productId },
                  _sum: { quantity: true },
                });
                const available = Math.max(0, agg._sum.quantity ?? 0);
                const toDeduct = Math.min(txn.quantity, available);
                if (toDeduct > 0) {
                  await deductAnywhere(tx, txn.productId, toDeduct);
                } else {
                  await recomputeCurrentStock(tx, txn.productId);
                }
                const units = await tx.inventoryUnit.findMany({
                  where: { sourceTransactionId: txn.id, status: { notIn: FINAL_UNIT_STATUSES } },
                  select: { id: true },
                });
                retired += await retireUnits(tx, units.map((u) => u.id), "RESET");
              } else {
                await addAnywhere(tx, txn.productId, txn.quantity);
              }
            }
            await tx.inventoryTransaction.deleteMany({ where: { id: { in: chunk.map((t) => t.id) } } });
            return retired;
          },
          { timeout: 45_000 }
        );

        stockReversals += chunk.length;
        unitsRetired += done;
        log.info("cleanup chunk reversed", { rows: chunk.length, unitsRetired: done, totalReversed: stockReversals });
      }
    }

    // Delete all remaining Zoho transactions (InventoryUnit.sourceTransactionId is onDelete: SetNull)
    const zohoTransactions = await prisma.inventoryTransaction.deleteMany({
      where: { notes: { contains: "[ZOHO]" } },
    });

    // Safely delete unpaid vendor bills by unlinking nullable FKs first so Postgres never throws P2003
    const zohoBills = await prisma.$transaction(
      async (tx) => {
        const unpaidBills = await tx.vendorBill.findMany({
          where: { billNo: { not: "" }, payments: { none: {} } },
          select: { id: true },
        });
        const billIds = unpaidBills.map((b) => b.id);
        if (billIds.length === 0) return { count: 0 };

        await tx.inboundShipment.updateMany({
          where: { vendorBillId: { in: billIds } },
          data: { vendorBillId: null },
        });
        await tx.vendorIssue.updateMany({
          where: { billId: { in: billIds } },
          data: { billId: null },
        });
        await tx.bankTransaction.updateMany({
          where: { suggestedBillId: { in: billIds } },
          data: { suggestedBillId: null },
        });
        await tx.brandLedgerEntry.updateMany({
          where: { billId: { in: billIds } },
          data: { billId: null },
        });

        return tx.vendorBill.deleteMany({ where: { id: { in: billIds } } });
      },
      { timeout: 45_000 }
    );

    // Clean up pull previews and logs
    const previews = await prisma.zohoPullPreview.deleteMany({});
    const pullLogs = await prisma.zohoPullLog.deleteMany({});

    log.info("zoho cleanup finished", {
      reversed: reverseStock,
      stockReversals,
      unitsRetired,
      transactionsDeleted: zohoTransactions.count + stockReversals,
      vendorBills: zohoBills.count,
    });

    return successResponse({
      deleted: {
        transactions: zohoTransactions.count + stockReversals,
        vendorBills: zohoBills.count,
        previews: previews.count,
        pullLogs: pullLogs.count,
      },
      stockReversals,
      unitsRetired,
      reversed: reverseStock,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("zoho cleanup failed", { message: error instanceof Error ? error.message : String(error) });
    return errorResponse(error instanceof Error ? error.message : "Cleanup failed", 500);
  }
}

// GET — preview what would be deleted (dry run)
export async function GET() {
  try {
    await requireFeature("stock", "view");

    const zohoTransactions = await prisma.inventoryTransaction.count({
      where: { notes: { contains: "[ZOHO]" } },
    });

    const verifiedTransactions = await prisma.inventoryTransaction.count({
      where: VERIFIED_ZOHO,
    });

    const unitScope = {
      status: { notIn: FINAL_UNIT_STATUSES },
      sourceTransaction: { type: "INWARD" as const, ...VERIFIED_ZOHO },
    };
    const [unitsAffected, binRows] = await Promise.all([
      prisma.inventoryUnit.count({ where: unitScope }),
      prisma.inventoryUnit.findMany({
        where: { ...unitScope, binId: { not: null } },
        select: { binId: true },
        distinct: ["binId"],
      }),
    ]);

    const vendorBills = await prisma.vendorBill.count({ where: { payments: { none: {} } } });
    const previews = await prisma.zohoPullPreview.count();

    return successResponse({
      wouldDelete: {
        transactions: zohoTransactions,
        verifiedTransactions,
        vendorBills,
        previews,
        unitsAffected,
        binsAffected: binRows.length,
      },
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("zoho cleanup preview failed", { message: error instanceof Error ? error.message : String(error) });
    return errorResponse(error instanceof Error ? error.message : "Preview failed", 500);
  }
}

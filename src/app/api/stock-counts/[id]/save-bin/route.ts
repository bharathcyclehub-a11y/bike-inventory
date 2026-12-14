export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { canParticipateInStockCount } from "@/lib/stock-counts/access";
import { stockCountSaveBinSchema } from "@/lib/validations";
import { logActivity } from "@/lib/activity-log";
import { reconcileActiveAuditItems } from "@/lib/stock-counts/reconcile";
import { createLogger } from "@/lib/logger";

const log = createLogger("stock-counts:save-bin");

/**
 * Save one bin inside a Whole-Warehouse Stock Audit (`Save Bin & Scan Next Bin →` — plan 0212, R6):
 * - Optionally confirms 0 for remaining uncounted lines in THAT bin (`confirmZeroRemaining: true`).
 * - Refuses to mark the bin `SAVED` while any line in that bin still has `countedQty === null`.
 * - Does NOT submit the whole audit; returns `{ savedBins, totalBins, allBinsSaved }` so the UI
 *   either prompts `Scan Next Bin` or unlocks `Submit Whole Audit for Supervisor Review`.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    const user = await requireFeature("stock_audit", "edit");
    const raw = await req.json().catch(() => null);
    const parsed = stockCountSaveBinSchema.safeParse(raw);
    if (!parsed.success) {
      return errorResponse(parsed.error.issues[0]?.message ?? "Invalid save-bin request", 400);
    }

    const { binId, confirmZeroRemaining } = parsed.data;

    const sc = await prisma.stockCount.findUnique({
      where: { id },
      include: {
        stockCountBins: {
          include: {
            bin: { select: { id: true, code: true, name: true } },
            startedBy: { select: { name: true } },
          },
        },
        bin: { select: { id: true, code: true, name: true } },
      },
    });
    if (!sc) return errorResponse("Stock audit not found", 404);
    const canSave = canParticipateInStockCount(user, {
      assignedToId: sc.assignedToId,
      storeId: sc.storeId,
      warehouseId: sc.warehouseId,
      isMultiBin: sc.stockCountBins.length > 0,
    });
    if (!canSave) {
      return errorResponse("Only team members in this warehouse can save bin counts", 403);
    }
    if (sc.status !== "IN_PROGRESS") {
      return errorResponse(
        `This audit is ${sc.status.toLowerCase().replace(/_/g, " ")}; bins can only be saved while in progress.`,
        409
      );
    }

    const isMultiBin = sc.stockCountBins.length > 0;
    const targetScBin = isMultiBin
      ? sc.stockCountBins.find((b) => b.binId === binId) ?? null
      : null;
    const targetBin = targetScBin?.bin ?? (sc.bin?.id === binId ? sc.bin : null);

    if (!targetBin) {
      return errorResponse("That bin is not part of this stock audit", 400);
    }

    const outcome = await prisma.$transaction(async (tx) => {
      const auditLockKey = `stock-count:${id}`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${auditLockKey}))`;

      const itemWhere = {
        stockCountId: id,
        ...(isMultiBin ? { binId } : {}),
        countedQty: null,
      };

      const uncountedCount = await tx.stockCountItem.count({ where: itemWhere });

      if (uncountedCount > 0 && !confirmZeroRemaining) {
        return {
          ok: false as const,
          uncountedCount,
        };
      }

      let zeroed = 0;
      if (uncountedCount > 0 && confirmZeroRemaining) {
        const now = new Date();
        const res = await tx.stockCountItem.updateMany({
          where: itemWhere,
          data: {
            countedQty: 0,
            assembledQty: 0,
            unassembledQty: 0,
            countedAt: now,
          },
        });
        zeroed = res.count;

        if (isMultiBin) {
          await tx.$executeRaw`
            UPDATE "StockCountItem"
            SET variance = 0 - "systemQty"
            WHERE "stockCountId" = ${id} AND "bin_id" = ${binId} AND "countedQty" = 0 AND variance IS NULL
          `;
        } else {
          await tx.$executeRaw`
            UPDATE "StockCountItem"
            SET variance = 0 - "systemQty"
            WHERE "stockCountId" = ${id} AND "countedQty" = 0 AND variance IS NULL
          `;
        }

        await logActivity(tx, {
          module: "stock_audit",
          action: "zeroed_uncounted",
          entityType: "StockCount",
          entityId: id,
          entityRef: sc.countNo ?? sc.title,
          details: `Bin ${targetBin.code}: ${zeroed} uncounted line${zeroed === 1 ? "" : "s"} confirmed as 0`,
          userId: user.id,
          userName: user.name,
        });
      }

      if (targetScBin) {
        await tx.stockCountBin.update({
          where: { id: targetScBin.id },
          data: {
            status: "SAVED",
            startedById: targetScBin.startedById ?? user.id,
            savedAt: new Date(),
            savedById: user.id,
          },
        });
      }

      await reconcileActiveAuditItems(
        tx,
        id,
        { warehouseId: sc.warehouseId, storeId: sc.storeId, binId: sc.binId, status: sc.status },
        { binId }
      );

      const binsAfter = isMultiBin
        ? await tx.stockCountBin.findMany({
            where: { stockCountId: id },
            select: { status: true },
          })
        : [];

      const totalBins = isMultiBin ? binsAfter.length : 1;
      const savedBins = isMultiBin
        ? binsAfter.filter((b) => b.status === "SAVED").length
        : 1;

      return {
        ok: true as const,
        zeroed,
        savedBins,
        totalBins,
        allBinsSaved: savedBins === totalBins,
      };
    });

    if (!outcome.ok) {
      return errorResponse(
        `${outcome.uncountedCount} item${outcome.uncountedCount === 1 ? "" : "s"} in Bin ${targetBin.code} have not been scanned yet. Toggle "Confirm Zero for Unscanned Items" to confirm none are physically present.`,
        400
      );
    }

    log.info("audit bin saved", {
      stockCountId: id,
      binCode: targetBin.code,
      zeroed: outcome.zeroed,
      savedBins: outcome.savedBins,
      totalBins: outcome.totalBins,
    });

    return successResponse({
      binId,
      binCode: targetBin.code,
      zeroed: outcome.zeroed,
      savedBins: outcome.savedBins,
      totalBins: outcome.totalBins,
      allBinsSaved: outcome.allBinsSaved,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("save-bin failed", {
      stockCountId: id,
      message: error instanceof Error ? error.message : String(error),
    });
    return errorResponse(error instanceof Error ? error.message : "Failed to save bin", 500);
  }
}

export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { userCan } from "@/lib/rbac";
import { canParticipateInStockCount } from "@/lib/stock-counts/access";
import { logActivity } from "@/lib/activity-log";
import { createLogger } from "@/lib/logger";

const log = createLogger("stock-counts:clear-bin");

const clearBinSchema = z.object({
  binId: z.string().min(1).optional(),
  clearAll: z.boolean().optional(),
});

/**
 * POST /api/stock-counts/[id]/clear-bin
 * Clears counted scans and resets bin status back to PENDING for one bin (`binId`) or all bins
 * (`clearAll: true`) in an unapproved stock audit.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    const user = await requireFeature("stock_audit", "edit");
    const raw = await req.json().catch(() => ({}));
    const parsed = clearBinSchema.safeParse(raw);
    if (!parsed.success || (!parsed.data.binId && !parsed.data.clearAll)) {
      return errorResponse("Provide binId or clearAll: true", 400);
    }
    const { binId, clearAll } = parsed.data;

    const sc = await prisma.stockCount.findUnique({
      where: { id },
      select: {
        id: true,
        countNo: true,
        title: true,
        status: true,
        assignedToId: true,
        storeId: true,
        warehouseId: true,
        stockCountBins: {
          select: {
            id: true,
            binId: true,
            status: true,
            startedById: true,
            savedById: true,
            startedBy: { select: { name: true } },
            savedBy: { select: { name: true } },
            bin: { select: { code: true } },
          },
        },
      },
    });
    if (!sc) return errorResponse("Stock audit not found", 404);

    const canApprove = await userCan(user.id, "stock_audit", "approve");
    const canClear =
      canApprove ||
      canParticipateInStockCount(user, {
        assignedToId: sc.assignedToId,
        storeId: sc.storeId,
        warehouseId: sc.warehouseId,
        isMultiBin: sc.stockCountBins.length > 0,
      });
    if (!canClear) {
      return errorResponse("Only team members in this warehouse can clear bin counts", 403);
    }

    if (!["PENDING", "IN_PROGRESS", "REJECTED"].includes(sc.status)) {
      return errorResponse(
        `Cannot clear bin data once the audit is ${sc.status.toLowerCase()}.`,
        409
      );
    }

    const targetBinRow = binId
      ? sc.stockCountBins.find((b) => b.binId === binId) ?? null
      : null;
    if (binId && sc.stockCountBins.length > 0 && !targetBinRow) {
      return errorResponse("That bin is not part of this warehouse audit", 400);
    }

    if (!canApprove && sc.stockCountBins.length > 0 && clearAll) {
      return errorResponse(
        "Only a Store Manager can clear all bins at once.",
        403
      );
    }

    await prisma.$transaction(async (tx) => {
      const binFilter = clearAll ? {} : binId ? { binId } : {};
      const misplacedBinFilter = clearAll ? {} : binId ? { foundInBinId: binId } : {};

      // Cancel / remove unmoved misplaced scan tasks from the cleared bin(s)
      await tx.stockCountMisplacedItem.deleteMany({
        where: {
          stockCountId: id,
          status: { not: "MOVED" },
          ...misplacedBinFilter,
        },
      });

      // Remove ad-hoc lines (systemQty = 0) added during scanning in the cleared bin(s)
      await tx.stockCountItem.deleteMany({
        where: {
          stockCountId: id,
          systemQty: 0,
          ...binFilter,
        },
      });

      // Reset expected lines (systemQty > 0) back to uncounted
      await tx.stockCountItem.updateMany({
        where: {
          stockCountId: id,
          ...binFilter,
        },
        data: {
          countedQty: null,
          assembledQty: null,
          unassembledQty: null,
          variance: null,
          countedAt: null,
          scannedUnitIds: [],
        },
      });

      if (sc.stockCountBins.length > 0) {
        await tx.stockCountBin.updateMany({
          where: {
            stockCountId: id,
            ...(clearAll ? {} : { binId: binId! }),
          },
          data: {
            status: "PENDING",
            startedAt: null,
            startedById: null,
            savedAt: null,
            savedById: null,
          },
        });
      }

      if (clearAll && sc.status === "IN_PROGRESS") {
        await tx.stockCount.update({
          where: { id },
          data: { status: "PENDING" },
        });
      }

      await logActivity(tx, {
        module: "stock_audit",
        action: "updated",
        entityType: "StockCount",
        entityId: id,
        entityRef: sc.countNo ?? sc.title,
        details: clearAll
          ? "Cleared all bin scan data in draft audit"
          : `Cleared scan data for Bin ${targetBinRow?.bin.code ?? binId}`,
        userId: user.id,
        userName: user.name,
      });
    });

    log.info("audit bin data cleared", {
      stockCountId: id,
      clearAll: Boolean(clearAll),
      binCode: targetBinRow?.bin.code ?? null,
    });

    return successResponse({
      cleared: true,
      clearAll: Boolean(clearAll),
      binCode: targetBinRow?.bin.code ?? null,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("clear-bin failed", {
      stockCountId: id,
      message: error instanceof Error ? error.message : String(error),
    });
    return errorResponse(error instanceof Error ? error.message : "Failed to clear bin", 500);
  }
}

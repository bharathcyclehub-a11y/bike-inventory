export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { stockCountUpdateSchema } from "@/lib/validations";
import { requireAccess, requireFeature, AuthError } from "@/lib/auth-helpers";
import { userCan, getAccess, canApproveByHierarchy, assertApprovalHierarchy } from "@/lib/rbac";
import { canParticipateInStockCount } from "@/lib/stock-counts/access";
import { canAccessWarehouse, getUserSiteScope } from "@/lib/site-scope";
import { syncMissingDisplayBinsForAudit } from "@/lib/stock-counts/sync-bins";
import { logActivity } from "@/lib/activity-log";
import { recordApprovalEvent } from "@/lib/approvals/events";
import { syncBinStock } from "@/lib/units";
import { getBinQtyMap } from "@/lib/units/bin-qty";
import { reconcileActiveAuditItems, resolveLiveQtyByItem } from "@/lib/stock-counts/reconcile";
import { applyBinCountLine } from "../_lib/apply-bin-line";
import { assignBinToCountedProducts } from "../_lib/assign-product-bin";
import { createLogger } from "@/lib/logger";
import { notifyStockAudit } from "@/lib/notify/stock-audit";

// This route applies a counter's numbers — and used to apply their spelling of a brand name
// straight into the brand list — with no record of either beyond the response body.
const log = createLogger("stock-counts");

/**
 * Where an approved count's numbers go when the approver chooses "set system stock": ONE bin
 * of one warehouse (plan 2109, R33, R36).
 *
 * Each counted quantity becomes what THAT BIN holds. The warehouse total moves by the bin's
 * difference (`adjustWarehouseQty`) — never set to the bin's count, which is what used to wipe
 * every other bin of the warehouse.
 *
 * Removed in plan 2109 (R36): the `warehouse` scope (a count of a whole warehouse, applied with
 * `setWarehouseQty`) and the `store` scope (a whole-store count, surplus booked to a warehouse
 * the approver named, shortage via `deductFromStore`). Neither can say which bin a difference
 * belongs to; such audits still approve as verify-only.
 */
type CorrectionTarget = {
  warehouseId: string;
  name: string;
  binId: string;
  binCode: string;
  /** R32: a non-assemblable bin's count has no condition; everything in it is unassembled. */
  nonAssemblable: boolean;
};

/** What "set system stock" actually did, returned to the screen so the receipt can say it. */
interface AppliedSummary {
  lines: number;
  changed: number;
  netUnits: number;
  zeroLines: number;
  writtenOff: number;
  warehouse: string;
  scope: "bin" | "warehouse_bins";
  /** The bin corrected, by code (or "All N bins" for a whole-warehouse multi-bin audit). */
  bin: string;
  binId: string;
  binsCorrected?: number;
  /** Products that had no home bin and were given this bin by the approval (plan 2209, R1). */
  productsGivenBin: number;
  /** Unit records brought in line with the counts (plan 1709, Part B, Q42). */
  units: {
    created: number;
    /** The units created by this approval — "Print labels" on the receipt prints exactly these (R31). */
    createdUnitIds: string[];
    reactivated: number;
    reactivatedUnitIds: string[];
    markedAssembled: number;
    markedUnassembled: number;
    /** Codes retired as LOST — their labels are on real items, so they are listed (P9). */
    retiredCodes: string[];
  };
}

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    const user = await requireFeature("stock_audit", "view");

    // Floor staff can view counts assigned to them OR parallel multi-bin audits in their warehouse
    if (!(await userCan(user.id, "stock_audit", "approve"))) {
      const check = await prisma.stockCount.findUnique({
        where: { id },
        select: {
          assignedToId: true,
          storeId: true,
          warehouseId: true,
          _count: { select: { stockCountBins: true } },
        },
      });
      if (!check) return errorResponse("Stock count not found", 404);
      const allowed = canParticipateInStockCount(user, {
        assignedToId: check.assignedToId,
        storeId: check.storeId,
        warehouseId: check.warehouseId,
        isMultiBin: check._count.stockCountBins > 0,
      });
      if (!allowed) return errorResponse("You can only access stock counts in your warehouse", 403);
    }

    const loadAuditDetail = () =>
      prisma.stockCount.findUnique({
        where: { id },
        include: {
          assignedTo: { select: { name: true, role: { select: { hierarchyLevel: true } } } },
          approvedBy: { select: { name: true } },
          store: { select: { id: true, name: true } },
          warehouse: { select: { id: true, name: true } },
          // `nonAssemblable` decides the count screen (R32): Assembled / Unassembled in an
          // assemblable bin, a single count in a non-assemblable one.
          bin: { select: { id: true, code: true, name: true, location: true, directions: true, floor: true, zone: true, nonAssemblable: true } },
          stockCountBins: {
            include: {
              bin: {
                select: {
                  id: true,
                  code: true,
                  name: true,
                  floor: true,
                  zone: true,
                  directions: true,
                  nonAssemblable: true,
                },
              },
              startedBy: { select: { id: true, name: true } },
              savedBy: { select: { id: true, name: true } },
            },
            orderBy: { bin: { code: "asc" } },
          },
          misplacedItems: {
            where: { status: { not: "CANCELLED" } },
            include: {
              product: { select: { id: true, name: true, sku: true, brand: { select: { name: true } } } },
              unit: { select: { id: true, unitCode: true } },
              foundInBin: { select: { id: true, code: true, name: true, floor: true, zone: true } },
              homeBin: { select: { id: true, code: true, name: true, floor: true, zone: true } },
              movedBy: { select: { name: true } },
            },
            orderBy: { createdAt: "desc" },
          },
          items: {
            include: {
              bin: { select: { id: true, code: true, name: true, nonAssemblable: true } },
              product: {
                select: { name: true, sku: true, currentStock: true, category: { select: { name: true } }, brand: { select: { name: true } }, bin: { select: { code: true, location: true } } },
              },
            },
            orderBy: { product: { name: "asc" } },
          },
        },
      });

    let stockCount = await loadAuditDetail();
    if (!stockCount) return errorResponse("Stock count not found", 404);

    const isHistorical = stockCount.status === "APPROVED" || stockCount.status === "REJECTED";
    if (!isHistorical && stockCount.warehouseId && stockCount.stockCountBins.length > 0) {
      const addedDisplayBins = await syncMissingDisplayBinsForAudit(
        stockCount.id,
        stockCount.warehouseId
      );
      if (addedDisplayBins > 0) {
        stockCount = await loadAuditDetail();
        if (!stockCount) return errorResponse("Stock count not found", 404);
      }
    }
    const liveQtyByItem = !isHistorical
      ? await resolveLiveQtyByItem(stockCount.items, {
          warehouseId: stockCount.warehouseId,
          storeId: stockCount.storeId,
          binId: stockCount.binId,
        })
      : null;

    const enrichedItems = stockCount.items.map((i) => {
      const liveQty = liveQtyByItem ? (liveQtyByItem.get(i.id) ?? 0) : undefined;
      const effectiveVariance =
        !isHistorical && liveQty !== undefined && i.countedQty !== null
          ? i.countedQty - liveQty
          : i.variance;
      return {
        ...i,
        ...(liveQty !== undefined ? { liveQty } : {}),
        reconciledVariance: effectiveVariance,
      };
    });

    const countedItems = enrichedItems.filter((i) => i.countedQty !== null).length;
    const positiveItems = enrichedItems.filter((i) => (i.countedQty ?? 0) > 0).length;
    const zeroItems = enrichedItems.filter((i) => i.countedQty === 0).length;
    const totalCountedUnits = enrichedItems.reduce((sum, i) => sum + (i.countedQty || 0), 0);
    const totalVariance = enrichedItems.reduce((sum, i) => sum + (i.reconciledVariance || 0), 0);
    const itemsWithVariance = enrichedItems.filter(
      (i) => i.reconciledVariance !== null && i.reconciledVariance !== 0
    ).length;

    const totalBins = stockCount.stockCountBins.length;
    const savedBins = stockCount.stockCountBins.filter((b) => b.status === "SAVED").length;
    const isMultiBin = totalBins > 0;
    const queuedMisplacedCount = stockCount.misplacedItems.filter((m) => m.status === "QUEUED").length;
    const movedMisplacedCount = stockCount.misplacedItems.filter((m) => m.status === "MOVED").length;

    // Per-bin item & found counts so the Whole Audit summary screen renders every bin cleanly
    const binCountsById = new Map<string, { totalLines: number; countedLines: number; foundUnits: number }>();
    if (isMultiBin) {
      for (const item of stockCount.items) {
        if (!item.binId) continue;
        const cur = binCountsById.get(item.binId) ?? { totalLines: 0, countedLines: 0, foundUnits: 0 };
        cur.totalLines += 1;
        if (item.countedQty !== null) cur.countedLines += 1;
        cur.foundUnits += item.countedQty ?? 0;
        binCountsById.set(item.binId, cur);
      }
    }

    const enrichedBins = stockCount.stockCountBins.map((b) => {
      const stats = binCountsById.get(b.binId) ?? { totalLines: 0, countedLines: 0, foundUnits: 0 };
      return {
        ...b,
        ...stats,
      };
    });

    const canParticipate = canParticipateInStockCount(user, {
      assignedToId: stockCount.assignedToId,
      storeId: stockCount.storeId,
      warehouseId: stockCount.warehouseId,
      isMultiBin,
    });

    const viewerAccess = await getAccess(user.id);
    const viewerCanApprove = await userCan(user.id, "stock_audit", "approve");
    const creatorTier = stockCount.assignedTo?.role?.hierarchyLevel ?? 3;
    const canReviewThisAudit =
      stockCount.status === "COMPLETED" &&
      viewerCanApprove &&
      (viewerAccess.roleHierarchyLevel <= 1 ||
        (stockCount.assignedToId !== user.id &&
          canApproveByHierarchy(viewerAccess.roleHierarchyLevel, creatorTier)));

    return successResponse({
      ...stockCount,
      items: enrichedItems,
      isHistorical,
      canParticipate,
      canReviewThisAudit,
      stockCountBins: enrichedBins,
      isMultiBin,
      totalBins,
      savedBins,
      queuedMisplacedCount,
      movedMisplacedCount,
      scopeLabel: isMultiBin
        ? `${stockCount.warehouse?.name ?? "Warehouse"} · ${totalBins} Bin${totalBins === 1 ? "" : "s"} (${savedBins}/${totalBins} scanned)`
        : stockCount.bin && stockCount.warehouse
          ? `${stockCount.warehouse.name} · Bin ${stockCount.bin.code}`
          : stockCount.warehouse?.name ??
            (stockCount.store ? `${stockCount.store.name} — whole store` : "Legacy audit — no location"),
      // Both single-bin audits and whole-warehouse multi-bin audits know exact per-bin differences.
      canCorrectStock: Boolean(stockCount.warehouseId && (stockCount.binId || isMultiBin)),
      countedItems,
      positiveItems,
      zeroItems,
      totalCountedUnits,
      totalItems: stockCount.items.length,
      totalVariance,
      itemsWithVariance,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("stock count fetch failed", {
      stockCountId: id,
      message: error instanceof Error ? error.message : String(error),
    });
    return errorResponse(error instanceof Error ? error.message : "Failed to fetch stock count", 500);
  }
}

/** Thrown inside the update's transaction when another request changed the status first. */
class StaleStatusError extends Error {
  constructor(readonly expected: string, readonly wanted: string) {
    super("stock count status changed under the request");
  }
}

export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  // Resolved outside the try so the catch can name the audit in its log line.
  const { id } = await params;
  try {
    const user = await requireFeature("stock_audit", "edit");
    const body = await req.json();
    const data = stockCountUpdateSchema.parse(body);

    const existing = await prisma.stockCount.findUnique({
      where: { id },
      include: {
        stockCountBins: {
          include: {
            startedBy: { select: { name: true } },
            bin: {
              select: {
                id: true,
                code: true,
                warehouseId: true,
                isActive: true,
                nonAssemblable: true,
              },
            },
          },
          orderBy: { bin: { code: "asc" } },
        },
      },
    });
    if (!existing) return errorResponse("Stock count not found", 404);
    const isMultiBin = existing.stockCountBins.length > 0;

    // ─── WHO MAY DO WHAT (R2) ─────────────────────────────────────────────────────────────
    //
    // Two independent facts, resolved once: is this MY audit, and may I approve audits?
    // They used to be tangled into three overlapping checks, and the last of them refused an
    // approve-holder the Start action outright ("Admin can only complete, approve, or reject
    // … not initiate them"). That is why an owner who assigned an audit to themselves could
    // open it and find no way to begin — holding `approve` disqualified them from counting.
    //
    // Holding `approve` no longer takes anything away. The only thing it still cannot do is
    // approve YOUR OWN count, which is the separation of duties that matters.
    const multiBinCount = await prisma.stockCountBin.count({ where: { stockCountId: id } });
    const isAssignee = existing.assignedToId === user.id;
    const isParticipant = canParticipateInStockCount(user, {
      assignedToId: existing.assignedToId,
      storeId: existing.storeId,
      warehouseId: existing.warehouseId,
      isMultiBin: multiBinCount > 0,
    });
    const canApprove = await userCan(user.id, "stock_audit", "approve");

    if (!isParticipant && !canApprove) {
      return errorResponse("You can only update stock counts in your warehouse", 403);
    }

    // Counts are written while the audit is IN PROGRESS and at no other time. The items
    // route refuses this already; this body's own `items` loop is the second door, and a
    // line rewritten after approval would contradict the stock that was corrected from it.
    if (data.items && data.items.length > 0 && existing.status !== "IN_PROGRESS") {
      log.warn("count write refused by status", { stockCountId: id, status: existing.status, userId: user.id });
      return errorResponse(
        `This audit is ${existing.status.toLowerCase().replace(/_/g, " ")}; counts can only be saved while it is in progress`,
        409
      );
    }

    const isReview = data.status === "APPROVED" || data.status === "REJECTED";

    if (isReview) {
      if (!canApprove) {
        return errorResponse("You do not have permission to approve or reject stock counts", 403);
      }
      const tierCheck = await assertApprovalHierarchy(user.id, existing.assignedToId, {
        allowTier1Self: true,
      });
      if (!tierCheck.ok) {
        log.warn("stock audit approval blocked by hierarchy/self rule", {
          stockCountId: id,
          userId: user.id,
          isAssignee,
        });
        return errorResponse(tierCheck.error, 403);
      }
    } else if (!isParticipant) {
      return errorResponse(
        "Only auditors in this warehouse can start, count or complete this audit",
        403
      );
    }

    // Status transition guards
    if (data.status) {
      const VALID_TRANSITIONS: Record<string, string[]> = {
        PENDING: ["IN_PROGRESS"],
        IN_PROGRESS: ["COMPLETED"],
        COMPLETED: ["APPROVED", "REJECTED"],
        REJECTED: ["IN_PROGRESS"], // Can re-start after rejection
        APPROVED: [], // Final state
      };
      const allowed = VALID_TRANSITIONS[existing.status] || [];
      if (!allowed.includes(data.status)) {
        return errorResponse(
          `Cannot change status from ${existing.status} to ${data.status}. ${
            existing.status === "APPROVED" ? "This stock count is already approved." : `Must be ${allowed.join(" or ")} next.`
          }`,
          400
        );
      }
    }

    // Stock Count is VERIFY-ONLY by default: approving records the count + variance but does
    // not change inventory (Inwards is the way stock is added). Only an approver who
    // explicitly sends applyToStock=true pushes the counted quantities onto stock.
    // Per R16 / owner decision, applying counts to live system stock requires the dedicated
    // `stock_correction.approve` permission (or admin bypass).
    const canApplyCorrection = await userCan(user.id, "stock_correction", "approve");
    if (data.status === "APPROVED" && data.applyToStock === true && !canApplyCorrection) {
      return errorResponse(
        "You do not have permission to apply stock corrections to live inventory (requires stock_correction.approve)",
        403
      );
    }

    const applyToStock =
      data.status === "APPROVED" &&
      data.applyToStock === true &&
      canApplyCorrection;

    // ─── RESOLVE THE CORRECTION TARGET BEFORE THE TRANSACTION ─────────────────────────────
    //
    // This is a DATA-INTEGRITY guard, not a refactor.
    //
    // The old code resolved the target INSIDE the transaction, with
    // `warehouseByCode(existing.location)` — on the root `prisma` client, against a
    // module-level cache, using a free-text code. When that lookup returned null it set
    // `isLocCount = false`, and two `else` branches then wrote `Product.currentStock`
    // **globally** — while the comment directly above them claimed the count "is NOT applied
    // to stock". A count of one warehouse silently overwrote the product's total across
    // every store.
    //
    // ONE value, not a boolean plus a nullable warehouse. `applyToStock === true` with no
    // target was a representable state that meant "correct stock, but nowhere" — precisely
    // the state the old code fell into and resolved by writing globally. Non-null here means
    // "apply the counts, HERE", and nothing else can.
    //
    // Only a BIN audit is applied (plan 2109, R33, R36). The whole-warehouse branch
    // (`setWarehouseQty`) and the whole-store branch (`correctionWarehouseId` + `deductFromStore`)
    // were removed: neither can say which bin a difference belongs to, and the warehouse one
    // overwrote every other bin's stock with this bin's count.
    let correctionTargets: CorrectionTarget[] = [];
    if (applyToStock) {
      const adjustmentReason = (data.notes ?? existing.notes ?? "").trim();
      if (!adjustmentReason) {
        return errorResponse(
          "Provide an adjustment reason in notes before applying count corrections to live stock.",
          400
        );
      }

      const queuedMisplaced = await prisma.stockCountMisplacedItem.count({
        where: { stockCountId: id, status: "QUEUED" },
      });
      if (queuedMisplaced > 0) {
        return errorResponse(
          `${queuedMisplaced} misplaced item${queuedMisplaced === 1 ? "" : "s"} in Post-Audit Move Tasks have not been moved to their Home Bin yet. Complete their bin moves first (or approve as Verify-Only) so misplaced stock is never written off as lost.`,
          400
        );
      }

      if (!existing.warehouseId || (!existing.binId && !isMultiBin)) {
        log.warn("apply to stock refused: audit has no bin", {
          stockCountId: id,
          warehouseId: existing.warehouseId,
          storeId: existing.storeId,
        });
        return errorResponse(
          "This audit was saved without bins, so it cannot say which bin a difference belongs to. Approve it as verify-only.",
          400
        );
      }
      const w = await prisma.warehouse.findUnique({
        where: { id: existing.warehouseId },
        select: { id: true, name: true, isActive: true },
      });
      if (!w) return errorResponse("The warehouse this audit covers no longer exists", 400);
      if (!w.isActive) {
        return errorResponse(`${w.name} is no longer active — stock cannot be corrected there`, 400);
      }

      if (isMultiBin) {
        const activeTargets = existing.stockCountBins
          .filter((scb) => scb.bin.isActive && scb.bin.warehouseId === w.id)
          .map((scb) => ({
            warehouseId: w.id,
            name: w.name,
            binId: scb.bin.id,
            binCode: scb.bin.code,
            nonAssemblable: scb.bin.nonAssemblable,
          }));
        if (activeTargets.length === 0) {
          return errorResponse("None of the bins in this audit are still active. Approve as verify-only.", 400);
        }
        correctionTargets = activeTargets;
      } else {
        const bin = await prisma.bin.findUnique({
          where: { id: existing.binId! },
          select: { id: true, code: true, warehouseId: true, isActive: true, nonAssemblable: true },
        });
        if (!bin || bin.warehouseId !== w.id) {
          log.warn("apply to stock refused: bin missing or moved", { stockCountId: id, binId: existing.binId });
          return errorResponse("The bin this audit counted no longer exists in its warehouse. Approve it as verify-only.", 400);
        }
        if (!bin.isActive) {
          return errorResponse(`Bin ${bin.code} is no longer active — stock cannot be corrected there. Approve as verify-only.`, 400);
        }
        correctionTargets = [
          {
            warehouseId: w.id,
            name: w.name,
            binId: bin.id,
            binCode: bin.code,
            nonAssemblable: bin.nonAssemblable,
          },
        ];
      }
    }

    // Filled inside the transaction when `correctionTargets.length > 0`; null for verify-only.
    let applied: AppliedSummary | null = null;

    const result = await prisma.$transaction(async (tx) => {
      // ─── CLAIM THE AUDIT BEFORE ANYTHING ELSE (plan 0510, §3.3) ───────────────────────────
      //
      // The transition was checked against `existing`, read BEFORE this transaction. Two
      // approvals of one audit — a retry after the browser timed out while the first was still
      // running — both passed that check, and both applied the counts: the stock twice over.
      // This conditional write takes the row lock, so a second request waits here until the
      // first commits, then finds the status no longer what it read and is refused before it
      // touches stock. Same pattern as the delete below (`StaleDeleteError`).
      if (data.status) {
        const claimed = await tx.stockCount.updateMany({
          where: { id, status: existing.status },
          data: { updatedAt: new Date() },
        });
        if (claimed.count !== 1) throw new StaleStatusError(existing.status, data.status);
      }

      if (data.items && data.items.length > 0) {
        for (const item of data.items) {
          if (item.countedQty < 0) continue; // Reject negative counts
          const existingItem = await tx.stockCountItem.findUnique({ where: { id: item.id } });
          if (existingItem) {
            await tx.stockCountItem.update({
              where: { id: item.id },
              data: {
                countedQty: item.countedQty,
                // This older path carries no condition split; a split that no longer sums to
                // the count would be applied wrongly, so it is cleared (plan 1709, Q42).
                assembledQty: null,
                unassembledQty: null,
                variance: item.countedQty - existingItem.systemQty,
                notes: item.notes ?? existingItem.notes,
                countedAt: new Date(),
              },
            });
          }
        }
      }

      const updateData: Record<string, unknown> = {};
      if (data.status) updateData.status = data.status;
      if (data.notes !== undefined) updateData.notes = data.notes;
      if (data.status === "COMPLETED") {
        updateData.completedAt = new Date();

        // Multi-bin audit: require at least 1 saved bin, and refuse submission if ANY other bin is still
        // actively IN_PROGRESS (teammates counting) so nobody's unsaved scans are wiped.
        if (isMultiBin) {
          const allBins = await tx.stockCountBin.findMany({
            where: { stockCountId: id },
            select: {
              id: true,
              binId: true,
              status: true,
              bin: { select: { code: true } },
              startedBy: { select: { name: true } },
            },
          });
          const inProgressBins = allBins.filter((b) => b.status === "IN_PROGRESS");
          if (inProgressBins.length > 0) {
            const labels = inProgressBins
              .map((b) => `${b.bin.code}${b.startedBy?.name ? ` (${b.startedBy.name})` : ""}`)
              .join(", ");
            throw new Error(
              `Cannot submit audit yet — ${labels} ${inProgressBins.length === 1 ? "is" : "are"} still being counted. Save or Clear active bin(s) first.`
            );
          }
          const savedBinRows = allBins.filter((b) => b.status === "SAVED");
          if (savedBinRows.length === 0) {
            throw new Error(
              "Save at least 1 bin before submitting this audit for approval."
            );
          }
          const unsavedBinIds = allBins
            .filter((b) => b.status !== "SAVED")
            .map((b) => b.binId);
          if (unsavedBinIds.length > 0) {
            await tx.stockCountMisplacedItem.deleteMany({
              where: {
                stockCountId: id,
                foundInBinId: { in: unsavedBinIds },
                status: { not: "MOVED" },
              },
            });
            await tx.stockCountItem.deleteMany({
              where: {
                stockCountId: id,
                binId: { in: unsavedBinIds },
              },
            });
            await tx.stockCountBin.deleteMany({
              where: {
                stockCountId: id,
                binId: { in: unsavedBinIds },
              },
            });
          }
        }

        // Every line in the submitted scope must carry a number before sign-off.
        const uncountedItems = await tx.stockCountItem.count({
          where: { stockCountId: id, countedQty: null },
        });
        if (uncountedItems > 0) {
          throw new Error(`${uncountedItems} item${uncountedItems > 1 ? "s" : ""} not yet counted. Count all items, or record 0 for the rest, before completing.`);
        }

        // Reconcile mid-audit sales, transfers, and bin movements before submitting for approval.
        await reconcileActiveAuditItems(tx, id, {
          warehouseId: existing.warehouseId,
          storeId: existing.storeId,
          binId: existing.binId,
          status: existing.status,
        });
      }
      if (data.status === "APPROVED") {
        updateData.approvedById = user.id;
        updateData.approvedAt = new Date();
      }
      if (data.status === "REJECTED") {
        updateData.rejectionReason = data.rejectionReason || null;
      }

      // Apply counted quantities to stock ONLY on an explicit correction (applyToStock).
      // A plain approval is verify-only and leaves inventory untouched.
      if (correctionTargets.length > 0) {
        const firstTarget = correctionTargets[0]!;
        const summary: AppliedSummary = {
          lines: 0,
          changed: 0,
          netUnits: 0,
          zeroLines: 0,
          writtenOff: 0,
          warehouse: firstTarget.name,
          scope: isMultiBin ? "warehouse_bins" : "bin",
          bin: isMultiBin
            ? `All ${correctionTargets.length} bins`
            : firstTarget.binCode,
          binId: isMultiBin ? "" : firstTarget.binId,
          binsCorrected: correctionTargets.length,
          productsGivenBin: 0,
          units: {
            created: 0,
            createdUnitIds: [],
            reactivated: 0,
            reactivatedUnitIds: [],
            markedAssembled: 0,
            markedUnassembled: 0,
            retiredCodes: [],
          },
        };

        for (const target of correctionTargets) {
          const countedItems = await tx.stockCountItem.findMany({
            where: {
              stockCountId: id,
              ...(isMultiBin ? { binId: target.binId } : {}),
              countedQty: { not: null },
            },
            include: {
              product: { select: { id: true, name: true, sku: true } },
            },
          });

          const productIds = countedItems.map((i) => i.productId);
          const liveMap = await getBinQtyMap(target.binId, productIds, tx);

          for (const item of countedItems) {
            if (item.countedQty === null) continue;
            const counted = item.countedQty;
            const product = item.product;
            const live = liveMap.get(item.productId) ?? 0;
            const delta = counted - live;

            summary.lines += 1;
            if (counted === 0) {
              summary.zeroLines += 1;
              summary.writtenOff += live;
            }
            if (live !== item.systemQty || delta !== item.variance) {
              log.warn("stale line applied against live stock", {
                stockCountId: id,
                binId: target.binId,
                productId: product.id,
                snapshot: item.systemQty,
                live,
                counted,
              });
              await tx.stockCountItem.update({
                where: { id: item.id },
                data: { systemQty: live, variance: delta },
              });
            }

            const lineResult = await applyBinCountLine(tx, {
              productId: product.id,
              warehouseId: target.warehouseId,
              binId: target.binId,
              nonAssemblable: target.nonAssemblable,
              counted,
              live,
              assembledQty: item.assembledQty,
              unassembledQty: item.unassembledQty,
              scannedUnitIds: item.scannedUnitIds,
            });
            const { synced, warehouseBefore, warehouseAfter } = lineResult;
            summary.units.created += synced.createdAssembled + synced.createdUnassembled;
            summary.units.createdUnitIds.push(...synced.createdUnitIds);
            summary.units.reactivated += synced.reactivated;
            summary.units.reactivatedUnitIds.push(...synced.reactivatedUnitIds);
            summary.units.markedAssembled += synced.markedAssembled;
            summary.units.markedUnassembled += synced.markedUnassembled;
            summary.units.retiredCodes.push(...synced.retired.map((r) => r.unitCode));

            if (delta === 0) continue;
            summary.changed += 1;
            summary.netUnits += delta;

            await recordApprovalEvent(tx, {
              activity: "STOCK_AUDIT",
              event: "CORRECTED",
              recordId: id,
              recordRef: existing.countNo ?? existing.title,
              actorId: user.id,
              approverId: null,
              productId: product.id,
              warehouseId: target.warehouseId,
              quantity: delta,
              note: `counted ${counted} in bin ${target.binCode}, bin held ${live}`,
            });

            await tx.binMovementLog.create({
              data: {
                warehouseId: target.warehouseId,
                productId: product.id,
                quantity: Math.abs(delta),
                fromBinId: delta < 0 ? target.binId : null,
                toBinId: delta > 0 ? target.binId : null,
                reason: `Stock Count Audit Correction (${existing.countNo || existing.title})`,
                movedById: user.id,
              },
            });

            await tx.inventoryTransaction.create({
              data: {
                type: "ADJUSTMENT",
                productId: product.id,
                quantity: Math.abs(delta),
                previousStock: warehouseBefore,
                newStock: warehouseAfter,
                referenceNo: existing.title,
                notes: `[STOCK_COUNT] [VERIFICATION] ${delta > 0 ? "Surplus" : "Shortage"} of ${Math.abs(delta)} (snapshot ${item.systemQty}, bin held ${live}, counted ${counted}) in bin ${target.binCode} at ${target.name} during "${existing.title}"`,
                userId: user.id,
              },
            });
          }

          await syncBinStock(tx, [target.binId]);
          summary.productsGivenBin += await assignBinToCountedProducts(tx, target.binId, countedItems);
        }

        applied = summary;
        log.info("stock corrected", {
          stockCountId: id,
          scope: summary.scope,
          binsCorrected: summary.binsCorrected,
          lines: summary.lines,
          changed: summary.changed,
          netUnits: summary.netUnits,
          zeroLines: summary.zeroLines,
          writtenOff: summary.writtenOff,
          unitsCreated: summary.units.created,
          unitsMarkedAssembled: summary.units.markedAssembled,
          unitsMarkedUnassembled: summary.units.markedUnassembled,
          unitsRetired: summary.units.retiredCodes.length,
        });
      }

      // Logged INSIDE the transaction and BEFORE the update, so an approval that fails to
      // record itself fails outright rather than leaving an unexplained status change.
      // Only real transitions are logged — saving individual counts is deliberately not.
      if (data.status && data.status !== existing.status) {
        const action =
          data.status === "APPROVED" ? "approved"
          : data.status === "REJECTED" ? "rejected"
          : "status_changed";

        const appliedTargetLabel =
          correctionTargets.length > 0
            ? isMultiBin
              ? `applied to stock across ${correctionTargets.length} bins at ${correctionTargets[0]!.name}`
              : `applied to stock in bin ${correctionTargets[0]!.binCode} at ${correctionTargets[0]!.name}`
            : null;

        if (data.status === "APPROVED" || data.status === "REJECTED") {
          await recordApprovalEvent(tx, {
            activity: "STOCK_AUDIT",
            event: data.status === "APPROVED" ? "APPROVED" : "REJECTED",
            recordId: id,
            recordRef: existing.countNo ?? existing.title,
            actorId: user.id,
            approverId: data.status === "APPROVED" ? user.id : null,
            warehouseId: existing.warehouseId,
            note:
              data.status === "REJECTED"
                ? data.rejectionReason || null
                : appliedTargetLabel ?? "verify only",
          });
        }
        await logActivity(tx, {
          module: "stock_audit",
          action,
          entityType: "StockCount",
          entityId: id,
          entityRef: existing.countNo,
          fromValue: existing.status,
          toValue: data.status,
          details:
            data.status === "APPROVED"
              ? appliedTargetLabel ?? "verify only"
              : data.status === "REJECTED"
                ? (data.rejectionReason || "no reason given")
                : undefined,
          userId: user.id,
          userName: user.name,
        });
      }

      const updated = await tx.stockCount.update({
        where: { id },
        data: updateData,
        include: {
          assignedTo: { select: { name: true, role: { select: { hierarchyLevel: true } } } },
          store: { select: { id: true, name: true } },
          warehouse: { select: { id: true, name: true } },
          _count: { select: { items: true } },
        },
      });

      return updated;
    }, { timeout: 120000 }); // 2 min timeout for large stock counts

    // After the commit (plan 2409-stock-audit-push, R2/R3): one push for the transition that
    // just happened. Starting a count (PENDING/REJECTED → IN_PROGRESS) pushes nobody.
    if (data.status && data.status !== existing.status) {
      const kind =
        data.status === "COMPLETED" ? "completed"
        : data.status === "APPROVED" ? "approved"
        : data.status === "REJECTED" ? "rejected"
        : null;
      if (kind) {
        notifyStockAudit(kind, {
          stockCountId: id,
          countNo: existing.countNo,
          title: existing.title,
          assignedToId: existing.assignedToId,
          actorId: user.id,
          actorName: user.name,
          reason: data.status === "REJECTED" ? data.rejectionReason ?? null : null,
        });
      }
    }

    // `applied` rides alongside the updated count rather than replacing the response shape —
    // every existing reader of this endpoint keeps the object it already reads. `applied` is
    // null unless stock was actually corrected. A count never changes a product's brand
    // (plan 3009, R6); `brandNotices` went with the brand-apply block.
    return successResponse({ ...result, applied });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    if (error instanceof StaleStatusError) {
      log.warn("stock count update refused: status changed by another request", {
        stockCountId: id,
        expected: error.expected,
        wanted: error.wanted,
      });
      return errorResponse("This audit changed while you were saving it — refresh the page to see where it stands.", 409);
    }
    // This is the route that overwrites stock; a failed approval must leave a server-side
    // trace and not only a response body somebody may never read.
    log.error("stock count update failed", {
      stockCountId: id,
      message: error instanceof Error ? error.message : String(error),
    });
    return errorResponse(error instanceof Error ? error.message : "Failed to update stock count", 400);
  }
}

/** Thrown inside the delete's transaction to roll it back when the count changed under it. */
class StaleDeleteError extends Error {}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    const user = await requireFeature("stock_audit", "view");
    const { access } = await requireAccess();
    const isTier1Admin = (access.roleHierarchyLevel ?? 3) <= 1;

    const stockCount = await prisma.stockCount.findUnique({
      where: { id },
      select: {
        id: true,
        countNo: true,
        title: true,
        status: true,
        assignedToId: true,
        storeId: true,
        warehouseId: true,
      },
    });
    if (!stockCount) return errorResponse("Stock count not found", 404);

    const [canDeleteFeature, canApproveFeature] = await Promise.all([
      userCan(user.id, "stock_audit", "delete"),
      userCan(user.id, "stock_audit", "approve"),
    ]);

    if (stockCount.status === "APPROVED" && !isTier1Admin) {
      return errorResponse(
        "Approved stock counts are locked as audit history. Only a Tier 1 System Administrator can delete an approved audit record.",
        403
      );
    }

    const scope = getUserSiteScope(user);
    const inSiteScope = stockCount.warehouseId
      ? canAccessWarehouse(scope, { id: stockCount.warehouseId, storeId: stockCount.storeId })
      : true;
    const canCancelUnapproved =
      stockCount.status !== "APPROVED" &&
      ((canApproveFeature && inSiteScope) ||
        (stockCount.assignedToId === user.id && stockCount.status === "PENDING"));

    if (!canDeleteFeature && !canCancelUnapproved) {
      return errorResponse("You do not have permission to cancel or delete this stock audit", 403);
    }

    if (stockCount.status === "COMPLETED" && !canApproveFeature && !canDeleteFeature) {
      return errorResponse("Only managers can cancel a completed stock count", 403);
    }

    const movedItemsCount = await prisma.stockCountMisplacedItem.count({
      where: { stockCountId: id, status: "MOVED" },
    });
    if (movedItemsCount > 0 && !isTier1Admin) {
      return errorResponse(
        "This audit already has executed bin moves and cannot be cancelled without losing move integrity.",
        409
      );
    }

    // ─── A DELETE NEVER TOUCHES STOCK (plan 0310-audit-delete-reverses-another-audit, R2) ─────
    //
    // The COMPLETED branch used to "reverse" the count: it found ledger rows by
    // `referenceNo: stockCount.title` + `[STOCK_COUNT]`, wrote `Product.currentStock` back to each
    // row's `previousStock`, cleared the product's bin and deleted the rows. Both halves were wrong:
    //
    //   1. A COMPLETED count never applied stock. Only an APPROVED count with "apply to stock"
    //      does (PATCH above); the branch that applied stock at Complete ended 31 Jul 2026. So
    //      there was nothing of its own to reverse.
    //   2. Titles are not unique — every audit of a bin gets the same default title
    //      (`stock-audit/new/page.tsx`). It reversed a DIFFERENT, approved audit's rows. On
    //      30 Sep 2026 deleting a completed EMOTORAD audit zeroed the shown stock of 25 products
    //      (7002 among them), cleared their bins and erased their ledger rows — while their
    //      StockLevel rows and units stayed, because it wrote only the `currentStock` cache.
    //
    // Every delete now removes the count and its lines, and nothing else.
    await prisma.$transaction(async (tx) => {
      await tx.stockCountMisplacedItem.deleteMany({ where: { stockCountId: id } });
      await tx.stockCountBin.deleteMany({ where: { stockCountId: id } });
      await tx.stockCountItem.deleteMany({ where: { stockCountId: id } });
      // The status read above is the precondition: a count approved between that read and this
      // write may have moved stock, so it is not deleted.
      const removed = await tx.stockCount.deleteMany({ where: { id, status: stockCount.status } });
      if (removed.count !== 1) throw new StaleDeleteError();

      // Inside the transaction: the deletes of 30 Sep 2026 left no trace at all, and the log row
      // is the only record that the count ever existed.
      await logActivity(tx, {
        module: "stock_audit",
        action: "deleted",
        entityType: "StockCount",
        entityId: id,
        entityRef: stockCount.countNo,
        fromValue: stockCount.status,
        details: stockCount.title,
        userId: user.id,
        userName: user.name,
      });
    });

    log.info("stock count deleted", { stockCountId: id, countNo: stockCount.countNo, status: stockCount.status });
    return successResponse({ deleted: true });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    if (error instanceof StaleDeleteError) {
      log.warn("stock count delete refused: changed while deleting", { stockCountId: id });
      return errorResponse("This stock count changed while you were deleting it. Reload and try again.", 409);
    }
    log.error("stock count delete failed", {
      stockCountId: id,
      message: error instanceof Error ? error.message : String(error),
    });
    return errorResponse(error instanceof Error ? error.message : "Failed to delete stock count", 400);
  }
}

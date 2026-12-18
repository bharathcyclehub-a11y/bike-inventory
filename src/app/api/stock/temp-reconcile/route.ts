export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireAccess, requireFeature, AuthError } from "@/lib/auth-helpers";
import { userCan } from "@/lib/rbac";
import { logActivity } from "@/lib/activity-log";
import { executeTrackedLifecycleTx } from "@/lib/tracking/lifecycle";

const createDraftSchema = z.object({
  title: z.string().trim().min(2).max(160).optional(),
  stockCountId: z.string().optional().nullable(),
  warehouseId: z.string().optional().nullable(),
});

const decideSchema = z.object({
  reconciliationId: z.string().min(1),
  action: z.enum(["approve", "reject"]),
  warehouseId: z.string().optional().nullable(),
  binId: z.string().optional().nullable(),
});

/**
 * GET /api/stock/temp-reconcile
 * Read-only audit of the 369 BCHRETAILFLOOR temporary stock InventoryTransactions (10 units each),
 * subsequent legitimate transactions, and existing reconciliation drafts.
 */
export async function GET() {
  try {
    await requireFeature("stock", "view");
    const { user, access } = await requireAccess();
    const canApprove =
      (access.roleHierarchyLevel ?? 3) <= 1 && (await userCan(user.id, "stock_correction", "approve"));

    const tempTxs = await prisma.inventoryTransaction.findMany({
      where: {
        type: "ADJUSTMENT",
        quantity: 10,
        notes: { contains: "BCHRETAILFLOOR", mode: "insensitive" },
      },
      select: {
        id: true,
        productId: true,
        quantity: true,
        notes: true,
        createdAt: true,
        product: {
          select: {
            sku: true,
            name: true,
            costPrice: true,
            currentStock: true,
            trackingMode: true,
          },
        },
      },
      orderBy: { createdAt: "asc" },
    });

    const totalTempQty = tempTxs.reduce((s, t) => s + t.quantity, 0);
    const totalTempValue = tempTxs.reduce((s, t) => s + t.quantity * (t.product.costPrice ?? 0), 0);

    const [reconciliations, stockCounts, warehouses] = await Promise.all([
      prisma.tempStockReconciliation.findMany({
        include: { items: { take: 100, orderBy: { sku: "asc" } } },
        orderBy: { createdAt: "desc" },
        take: 10,
      }),
      prisma.stockCount.findMany({
        where: { status: { in: ["IN_PROGRESS", "COMPLETED", "APPROVED"] } },
        select: { id: true, countNo: true, title: true, status: true, warehouseId: true },
        orderBy: { createdAt: "desc" },
        take: 25,
      }),
      prisma.warehouse.findMany({
        where: { isActive: true },
        select: { id: true, code: true, name: true },
        orderBy: { name: "asc" },
      }),
    ]);

    return successResponse({
      canApprove,
      auditSummary: {
        txCount: tempTxs.length,
        totalTempQty,
        totalTempValue: Math.round(totalTempValue * 100) / 100,
        sample: tempTxs.slice(0, 20),
      },
      reconciliations,
      stockCounts,
      warehouses,
    });
  } catch (err) {
    if (err instanceof AuthError) return errorResponse(err.message, err.status);
    return errorResponse("Failed to audit temporary stock transactions", 500);
  }
}

/**
 * POST /api/stock/temp-reconcile
 * Creates a DRAFT reconciliation snapshot comparing the 369 BCHRETAILFLOOR temp transactions
 * + subsequent legitimate transactions against an optional physical StockCount.
 * Never mutates inventory until explicitly approved via PATCH.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await requireFeature("stock", "edit");
    const body = await req.json().catch(() => ({}));
    const parsed = createDraftSchema.safeParse(body);
    if (!parsed.success) {
      return errorResponse(parsed.error.issues[0]?.message || "Invalid request", 400);
    }

    const tempTxs = await prisma.inventoryTransaction.findMany({
      where: {
        type: "ADJUSTMENT",
        quantity: 10,
        notes: { contains: "BCHRETAILFLOOR", mode: "insensitive" },
      },
      select: {
        id: true,
        productId: true,
        quantity: true,
        createdAt: true,
        product: {
          select: {
            sku: true,
            name: true,
            costPrice: true,
            currentStock: true,
            trackingMode: true,
          },
        },
      },
    });

    if (tempTxs.length === 0) {
      return errorResponse(
        "No BCHRETAILFLOOR 10-unit temporary ADJUSTMENT transactions found in this database (staging stock was flushed).",
        404
      );
    }

    const productIds = tempTxs.map((t) => t.productId);
    const minCreatedAt = tempTxs.reduce(
      (min, t) => (t.createdAt < min ? t.createdAt : min),
      tempTxs[0].createdAt
    );

    const [subsequentTxs, countItems] = await Promise.all([
      prisma.inventoryTransaction.findMany({
        where: {
          productId: { in: productIds },
          createdAt: { gt: minCreatedAt },
          id: { notIn: tempTxs.map((t) => t.id) },
        },
        select: { productId: true, type: true, quantity: true, createdAt: true },
      }),
      parsed.data.stockCountId
        ? prisma.stockCountItem.findMany({
            where: {
              stockCountId: parsed.data.stockCountId,
              productId: { in: productIds },
              countedQty: { not: null },
            },
            select: { productId: true, countedQty: true },
          })
        : Promise.resolve([]),
    ]);

    const countedByProd = new Map<string, number>();
    for (const ci of countItems) {
      countedByProd.set(ci.productId, (countedByProd.get(ci.productId) ?? 0) + (ci.countedQty ?? 0));
    }

    const itemsData = tempTxs.map((t) => {
      const subForProd = subsequentTxs.filter(
        (s) => s.productId === t.productId && s.createdAt > t.createdAt
      );
      let subIn = 0;
      let subOut = 0;
      for (const s of subForProd) {
        if (s.type === "INWARD") subIn += Math.abs(s.quantity);
        else if (s.type === "OUTWARD") subOut += Math.abs(s.quantity);
        else if (s.type === "ADJUSTMENT") {
          if (s.quantity >= 0) subIn += s.quantity;
          else subOut += Math.abs(s.quantity);
        }
      }
      const expectedBeforeCount = t.quantity + subIn - subOut;
      const physical = countedByProd.has(t.productId) ? countedByProd.get(t.productId)! : null;
      const delta = physical !== null ? physical - expectedBeforeCount : null;
      const unitCost = t.product.costPrice ?? 0;

      return {
        productId: t.productId,
        sku: t.product.sku,
        productName: t.product.name,
        sourceTransactionId: t.id,
        sourceCreatedAt: t.createdAt,
        tempQty: t.quantity,
        unitCost,
        tempValue: Math.round(t.quantity * unitCost * 100) / 100,
        subsequentInwardQty: subIn,
        subsequentOutwardQty: subOut,
        expectedBeforeCount,
        physicalCountQty: physical,
        adjustmentDelta: delta,
        trackingMode: t.product.trackingMode,
      };
    });

    const created = await prisma.tempStockReconciliation.create({
      data: {
        title: parsed.data.title || `BCHRETAILFLOOR Temp Stock Audit (${new Date().toISOString().slice(0, 10)})`,
        stockCountId: parsed.data.stockCountId ?? null,
        totalSkus: itemsData.length,
        totalTempQty: itemsData.reduce((s, i) => s + i.tempQty, 0),
        totalTempValue: Math.round(itemsData.reduce((s, i) => s + i.tempValue, 0) * 100) / 100,
        totalCountedQty: itemsData.reduce((s, i) => s + (i.physicalCountQty ?? 0), 0),
        totalVarianceQty: itemsData.reduce((s, i) => s + (i.adjustmentDelta ?? 0), 0),
        createdById: user.id,
        items: { create: itemsData },
      },
      include: { items: { take: 100, orderBy: { sku: "asc" } } },
    });

    return successResponse({ reconciliation: created });
  } catch (err) {
    if (err instanceof AuthError) return errorResponse(err.message, err.status);
    return errorResponse("Failed to create reconciliation draft", 500);
  }
}

/**
 * PATCH /api/stock/temp-reconcile
 * Approves or rejects a DRAFT TempStockReconciliation.
 * Approval is strictly gated on `stock_correction.approve` + `roleHierarchyLevel <= 1`.
 */
export async function PATCH(req: NextRequest) {
  try {
    const { user, access } = await requireAccess();
    const canApprove =
      (access.roleHierarchyLevel ?? 3) <= 1 && (await userCan(user.id, "stock_correction", "approve"));
    if (!canApprove) {
      return errorResponse("Only Admin/Owner with stock_correction.approve can approve reconciliation.", 403);
    }

    const body = await req.json().catch(() => ({}));
    const parsed = decideSchema.safeParse(body);
    if (!parsed.success) {
      return errorResponse(parsed.error.issues[0]?.message || "Invalid decision payload", 400);
    }

    const rec = await prisma.tempStockReconciliation.findUnique({
      where: { id: parsed.data.reconciliationId },
      include: { items: true },
    });
    if (!rec) return errorResponse("Reconciliation not found", 404);
    if (rec.status !== "DRAFT") {
      return errorResponse(`Reconciliation is already ${rec.status}`, 409);
    }

    if (parsed.data.action === "reject") {
      const updated = await prisma.tempStockReconciliation.update({
        where: { id: rec.id },
        data: { status: "REJECTED", approvedById: user.id, approvedAt: new Date() },
      });
      return successResponse({ reconciliation: updated });
    }

    if (!parsed.data.warehouseId) {
      return errorResponse("Select target warehouse before approving reconciliation", 400);
    }

    const whId = parsed.data.warehouseId;
    const binId = parsed.data.binId ?? null;

    await prisma.$transaction(async (tx) => {
      for (const item of rec.items) {
        if (item.applied || item.adjustmentDelta === null || item.adjustmentDelta === 0) continue;
        await executeTrackedLifecycleTx(tx, {
          productId: item.productId,
          warehouseId: whId,
          binId,
          movementType: "ADJUSTMENT",
          quantity: Math.abs(item.adjustmentDelta),
          adjustmentSign: item.adjustmentDelta > 0 ? 1 : -1,
          referenceType: "TEMP_RECONCILE",
          referenceId: rec.id,
          dedupKey: `temp-reconcile:${rec.id}:${item.id}`,
          notes: `Reconciled BCHRETAILFLOOR temp qty (${item.tempQty}) + net (${item.subsequentInwardQty - item.subsequentOutwardQty}) vs physical (${item.physicalCountQty})`,
          actorId: user.id,
        });
        await tx.tempStockReconciliationItem.update({
          where: { id: item.id },
          data: { applied: true },
        });
      }

      await tx.tempStockReconciliation.update({
        where: { id: rec.id },
        data: { status: "APPROVED", approvedById: user.id, approvedAt: new Date() },
      });
    });

    await logActivity(prisma, {
      module: "stock",
      userId: user.id,
      userName: user.name,
      action: "TEMP_STOCK_RECONCILIATION_APPROVED",
      entityType: "TempStockReconciliation",
      entityId: rec.id,
      details: `Approved reconciliation: ${rec.totalSkus} SKUs, variance qty ${rec.totalVarianceQty}`,
    });

    const updated = await prisma.tempStockReconciliation.findUnique({
      where: { id: rec.id },
      include: { items: { take: 100, orderBy: { sku: "asc" } } },
    });
    return successResponse({ reconciliation: updated });
  } catch (err) {
    if (err instanceof AuthError) return errorResponse(err.message, err.status);
    return errorResponse(err instanceof Error ? err.message : "Failed to approve reconciliation", 400);
  }
}

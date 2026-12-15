export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { userCan } from "@/lib/rbac";
import { listWarehouses } from "@/lib/warehouses";
import { canAccessAnyStore, getUserSiteScope, isSiteScoped, scopedStoreIds } from "@/lib/site-scope";
import { modeForKinds, docTypeForLane } from "@/lib/transfers/mode";
import { nextSequence } from "@/lib/sequence";
import { trfSeedSql, trfSequenceKey, currentTransferYm, TRF_SEQUENCE_PAD } from "@/lib/transfers/sequence";
import { logActivity } from "@/lib/activity-log";
import { notifyStockRequested } from "@/lib/approvals/actions/transfer";
import { createLogger } from "@/lib/logger";

const log = createLogger("transfer-orders:request");

const requestSchema = z.object({
  fromWarehouseId: z.string({ error: "Choose where to bring the stock from" }).min(1, "Choose where to bring the stock from"),
  toWarehouseId: z.string().min(1).optional(),
  assignedToId: z.string().min(1).nullable().optional(),
  items: z
    .array(
      z.object({
        productId: z.string().min(1),
        quantity: z.number().int().min(1, "Quantity must be at least 1").max(999),
      })
    )
    .min(1, "Add at least one product"),
  notes: z.string().max(500).optional(),
});

/**
 * POST /api/transfer-orders/request — raise or assign a STOCK TRANSFER (Dec 2026).
 *
 * Supports both:
 * - Pull ("Bring From"): staff ask for stock into their own location (`toWarehouseId` defaults to `user.warehouseId`)
 * - Push / Manager assignment: From A → To B + optional `assignedToId` sender staff at A.
 *
 * The order is written straight as APPROVED — no approval gate — and notifies the assigned sender
 * (or source staff) plus managers (`notifyStockRequested`).
 */
export async function POST(req: NextRequest) {
  try {
    const user = await requireFeature("transfers", "create");
    const data = requestSchema.parse(await req.json());

    const destinationId =
      data.toWarehouseId &&
      (user.warehouseIds.length === 0 ||
        user.warehouseIds.includes(data.fromWarehouseId) ||
        user.warehouseIds.includes(data.toWarehouseId))
        ? data.toWarehouseId
        : (user.warehouseIds[0] ?? data.toWarehouseId ?? null);

    if (!destinationId) {
      return errorResponse("Choose which location this transfer is for.", 400);
    }

    const warehouses = await listWarehouses();
    const fromWh = warehouses.find((w) => w.id === data.fromWarehouseId);
    const toWh = warehouses.find((w) => w.id === destinationId);
    if (!fromWh) return errorResponse("The source location is not an active warehouse.", 400);
    if (!toWh) return errorResponse("The destination location is not an active warehouse.", 400);
    if (fromWh.id === toWh.id) {
      return errorResponse("Source and destination locations must be different.", 400);
    }
    if (
      user.warehouseIds.length > 0 &&
      !user.warehouseIds.includes(fromWh.id) &&
      !user.warehouseIds.includes(toWh.id)
    ) {
      return errorResponse("Your account is locked to your assigned locations.", 403);
    }

    const actorScope = getUserSiteScope(user);
    const actorStores = scopedStoreIds(actorScope);
    if (
      actorStores.length > 0 &&
      (!actorStores.includes(fromWh.storeId) || !actorStores.includes(toWh.storeId))
    ) {
      return errorResponse("You can only create stock transfers within your assigned stores.", 403);
    }

    let assignee: { id: string; name: string } | null = null;
    if (data.assignedToId) {
      const found = await prisma.user.findUnique({
        where: { id: data.assignedToId },
        select: {
          id: true,
          name: true,
          isActive: true,
          warehouseAssignments: { select: { warehouseId: true } },
          storeAssignments: { select: { storeId: true } },
        },
      });
      if (!found || !found.isActive) {
        return errorResponse("The assigned staff member was not found or is inactive.", 400);
      }
      if (!(await userCan(found.id, "transfers", "edit"))) {
        return errorResponse(`${found.name} does not have permission to send stock transfers.`, 400);
      }
      const foundWarehouseIds = found.warehouseAssignments.map((a) => a.warehouseId);
      if (foundWarehouseIds.length > 0 && !foundWarehouseIds.includes(fromWh.id)) {
        return errorResponse(`${found.name} is pinned to a different location than ${fromWh.name}.`, 400);
      }
      if (
        isSiteScoped(actorScope) &&
        found.storeAssignments.length > 0 &&
        !canAccessAnyStore(actorScope, found.storeAssignments.map((a) => a.storeId))
      ) {
        return errorResponse(`${found.name} is not assigned to this store.`, 403);
      }
      assignee = { id: found.id, name: found.name };
    }

    // One line per product: the same product added twice is one request for the total.
    const qtyByProduct = new Map<string, number>();
    for (const item of data.items) {
      qtyByProduct.set(item.productId, (qtyByProduct.get(item.productId) ?? 0) + item.quantity);
    }
    const products = await prisma.product.findMany({
      where: { id: { in: [...qtyByProduct.keys()] }, status: "ACTIVE" },
      select: { id: true, name: true },
    });
    if (products.length !== qtyByProduct.size) {
      return errorResponse("One of the products was not found.", 404);
    }
    const totalUnits = [...qtyByProduct.values()].reduce((s, q) => s + q, 0);

    const mode = modeForKinds(fromWh.kind, toWh.kind);
    const requiredDocType = docTypeForLane(fromWh, toWh);

    const order = await prisma.$transaction(async (tx) => {
      const ym = currentTransferYm();
      const prefix = `TRF-${ym}`;
      const seq = await nextSequence(tx, trfSequenceKey(ym), TRF_SEQUENCE_PAD, trfSeedSql(prefix));
      const orderNo = `${prefix}-${seq}`;

      const created = await tx.transferOrder.create({
        data: {
          orderNo,
          status: "APPROVED",
          notes: data.notes?.trim() || null,
          createdById: user.id,
          assignedToId: assignee?.id ?? null,
          mode,
          fromStoreId: fromWh.storeId,
          toStoreId: toWh.storeId,
          fromWarehouseId: fromWh.id,
          toWarehouseId: toWh.id,
          requiredDocType,
          items: {
            create: [...qtyByProduct.entries()].map(([productId, quantity]) => ({
              productId,
              quantity,
              fromWarehouseId: fromWh.id,
              toWarehouseId: toWh.id,
            })),
          },
        },
        select: { id: true, orderNo: true },
      });

      await logActivity(tx, {
        module: "transfers",
        action: "requested",
        entityType: "TransferOrder",
        entityId: created.id,
        entityRef: created.orderNo,
        toValue: "APPROVED",
        details: `${fromWh.name} → ${toWh.name}: ${totalUnits} unit(s)${assignee ? ` (assigned to ${assignee.name})` : ""}`,
        userId: user.id,
        userName: user.name,
      });

      return created;
    });

    log.info("stock request raised", {
      orderId: order.id,
      orderNo: order.orderNo,
      fromWarehouseId: fromWh.id,
      toWarehouseId: toWh.id,
      assignedToId: assignee?.id ?? null,
      lines: qtyByProduct.size,
      units: totalUnits,
    });

    notifyStockRequested({
      orderId: order.id,
      orderNo: order.orderNo,
      actorId: user.id,
      actorName: user.name,
      fromWarehouseId: fromWh.id,
      fromName: fromWh.name,
      toName: toWh.name,
      units: totalUnits,
      assignedToId: assignee?.id ?? null,
      assignedToName: assignee?.name ?? null,
    });

    return successResponse(
      {
        id: order.id,
        orderNo: order.orderNo,
        fromName: fromWh.name,
        toName: toWh.name,
        units: totalUnits,
        assignedToName: assignee?.name ?? null,
      },
      201
    );
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    if (error instanceof z.ZodError) {
      return errorResponse(error.issues[0]?.message ?? "Invalid stock request", 400);
    }
    const message = error instanceof Error ? error.message : "Failed to raise stock request";
    log.error("stock request failed", { message });
    return errorResponse(message, 400);
  }
}

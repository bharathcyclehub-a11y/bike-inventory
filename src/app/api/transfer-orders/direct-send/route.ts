export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { userCan } from "@/lib/rbac";
import { listWarehouses } from "@/lib/warehouses";
import { getUserSiteScope, scopedStoreIds } from "@/lib/site-scope";
import { modeForKinds, docTypeForLane } from "@/lib/transfers/mode";
import { nextSequence } from "@/lib/sequence";
import { trfSeedSql, trfSequenceKey, currentTransferYm, TRF_SEQUENCE_PAD } from "@/lib/transfers/sequence";
import { moveOutOfWarehouse, writeTransferLedgerRow } from "@/lib/transfers/stock";
import {
  SENDABLE_UNIT_STATUSES,
  lookupTransferableUnitForWarehouse,
  normalizeTransferBarcode,
} from "@/lib/transfers/sendable-units";
import { markUnitsInTransit } from "@/lib/units";
import { logActivity } from "@/lib/activity-log";
import { notifyTransferDispatched } from "@/lib/approvals/actions/transfer";
import { createLogger } from "@/lib/logger";

const log = createLogger("transfer-orders:direct-send");

const directSendSchema = z.object({
  fromWarehouseId: z.string().min(1).optional(),
  toWarehouseId: z.string({ error: "Choose where to send the stock" }).min(1, "Choose where to send the stock"),
  unitCodes: z
    .array(z.string().trim().min(1))
    .min(1, "Scan at least one cycle barcode to send")
    .max(200, "Scan at most 200 cycles per transfer"),
  notes: z.string().max(500).optional(),
});

/**
 * POST /api/transfer-orders/direct-send — Direct Scan & Send.
 *
 * Pick destination warehouse, scan cycle barcode stickers in your location, and send immediately
 * into `IN_TRANSIT` without needing a pre-created request.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await requireFeature("transfers", "view");
    const [canEdit, canCreate] = await Promise.all([
      userCan(user.id, "transfers", "edit"),
      userCan(user.id, "transfers", "create"),
    ]);
    if (!canEdit && !canCreate) {
      throw new AuthError("You do not have permission to send stock transfers", 403);
    }

    const data = directSendSchema.parse(await req.json());
    const warehouses = await listWarehouses();

    // Pinned users are strictly locked to their own assigned warehouse(s). With exactly
    // one assignment it is the implicit source; with several (or none) the sender picks.
    const sourceId =
      (user.warehouseIds.length === 1 ? user.warehouseIds[0] : null) ??
      data.fromWarehouseId ??
      null;

    if (!sourceId) {
      return errorResponse("Choose which location you are sending stock from.", 400);
    }

    const sourceWh = warehouses.find((w) => w.id === sourceId);
    const destWh = warehouses.find((w) => w.id === data.toWarehouseId);
    if (!sourceWh) return errorResponse("The source location is not an active warehouse.", 400);
    if (!destWh) return errorResponse("The destination location is not an active warehouse.", 400);
    if (sourceWh.id === destWh.id) {
      return errorResponse("Source and destination locations must be different.", 400);
    }
    if (user.warehouseIds.length > 0 && !user.warehouseIds.includes(sourceWh.id)) {
      return errorResponse("You can only send stock from your assigned warehouses.", 403);
    }
    const assignedStores = scopedStoreIds(getUserSiteScope(user));
    if (
      assignedStores.length > 0 &&
      (!assignedStores.includes(sourceWh.storeId) || !assignedStores.includes(destWh.storeId))
    ) {
      return errorResponse("You can only send stock transfers within your assigned stores.", 403);
    }

    const cleanCodes: string[] = [];
    const seenUpper = new Set<string>();
    for (const raw of data.unitCodes) {
      const stripped = normalizeTransferBarcode(raw);
      if (!stripped) continue;
      const upper = stripped.toUpperCase();
      if (!seenUpper.has(upper)) {
        seenUpper.add(upper);
        cleanCodes.push(stripped);
      }
    }
    if (cleanCodes.length === 0) {
      return errorResponse("Scan at least one cycle barcode to send.", 400);
    }

    const mode = modeForKinds(sourceWh.kind, destWh.kind);
    const requiredDocType = docTypeForLane(sourceWh, destWh);

    const result = await prisma.$transaction(
      async (tx) => {
        const foundUnits = await tx.inventoryUnit.findMany({
          where: {
            warehouseId: sourceWh.id,
            OR: cleanCodes.map((c) => ({ unitCode: { equals: c, mode: "insensitive" as const } })),
          },
          include: {
            product: { select: { id: true, name: true, costPrice: true } },
          },
        });

        if (foundUnits.length !== cleanCodes.length) {
          const foundSet = new Set(foundUnits.map((u) => u.unitCode.toUpperCase()));
          const missingCode = cleanCodes.find((c) => !foundSet.has(c.toUpperCase())) ?? cleanCodes[0];
          const diag = await lookupTransferableUnitForWarehouse(tx, {
            warehouseId: sourceWh.id,
            warehouseName: sourceWh.name,
            rawCode: missingCode,
            allowedStoreIds: assignedStores,
          });
          throw new Error(
            diag.ok
              ? `Scanned barcode "${missingCode}" was not found in ${sourceWh.name}.`
              : diag.reason
          );
        }

        const sendableSet = new Set<string>(SENDABLE_UNIT_STATUSES);
        for (const u of foundUnits) {
          if (!sendableSet.has(u.status)) {
            throw new Error(
              `Cycle ${u.unitCode} (${u.product.name}) is ${u.status.toLowerCase()} and cannot be transferred.`
            );
          }
          if (u.reservedForDeliveryId !== null) {
            throw new Error(
              `Cycle ${u.unitCode} (${u.product.name}) is reserved for a customer delivery and cannot be transferred.`
            );
          }
        }

        const groupedMap = new Map<
          string,
          { productId: string; productName: string; qty: number; unitCost: number }
        >();
        for (const u of foundUnits) {
          const existing = groupedMap.get(u.productId);
          if (existing) {
            existing.qty += 1;
          } else {
            groupedMap.set(u.productId, {
              productId: u.productId,
              productName: u.product.name,
              qty: 1,
              unitCost: Number(u.product.costPrice ?? 0),
            });
          }
        }
        const grouped = [...groupedMap.values()];

        const ym = currentTransferYm();
        const prefix = `TRF-${ym}`;
        const seq = await nextSequence(tx, trfSequenceKey(ym), TRF_SEQUENCE_PAD, trfSeedSql(prefix));
        const orderNo = `${prefix}-${seq}`;

        const consignmentValue = grouped.reduce((sum, g) => sum + g.qty * g.unitCost, 0);
        const now = new Date();

        const created = await tx.transferOrder.create({
          data: {
            orderNo,
            status: "IN_TRANSIT",
            notes: data.notes?.trim() || null,
            createdById: user.id,
            dispatchedById: user.id,
            dispatchedAt: now,
            mode,
            fromStoreId: sourceWh.storeId,
            toStoreId: destWh.storeId,
            fromWarehouseId: sourceWh.id,
            toWarehouseId: destWh.id,
            requiredDocType,
            consignmentValue,
            items: {
              create: grouped.map((g) => ({
                productId: g.productId,
                quantity: g.qty,
                unitCost: g.unitCost,
                fromWarehouseId: sourceWh.id,
                toWarehouseId: destWh.id,
              })),
            },
            units: {
              create: foundUnits.map((u) => ({
                unitId: u.id,
                dispatchedAt: now,
              })),
            },
          },
          select: { id: true, orderNo: true },
        });

        for (const g of grouped) {
          const previousStock = await tx.product
            .findUnique({ where: { id: g.productId }, select: { currentStock: true } })
            .then((p) => p?.currentStock ?? 0);

          const newStock = await moveOutOfWarehouse(
            tx,
            g.productId,
            sourceWh.id,
            g.qty,
            g.productName,
            sourceWh.name
          );

          await writeTransferLedgerRow(tx, {
            type: "TRANSFER",
            productId: g.productId,
            quantity: g.qty,
            previousStock,
            newStock,
            orderNo,
            tag: "[DISPATCHED]",
            fromLabel: sourceWh.name,
            toLabel: destWh.name,
            userId: user.id,
          });
        }

        await markUnitsInTransit(
          tx,
          foundUnits.map((u) => u.id)
        );

        await logActivity(tx, {
          module: "transfers",
          action: "dispatched",
          entityType: "TransferOrder",
          entityId: created.id,
          entityRef: created.orderNo,
          toValue: "IN_TRANSIT",
          details: `Direct send: ${foundUnits.length} cycle(s) scanned out from ${sourceWh.name} to ${destWh.name}`,
          userId: user.id,
          userName: user.name,
        });

        return {
          id: created.id,
          orderNo: created.orderNo,
          totalSent: foundUnits.length,
        };
      },
      { timeout: 30_000 }
    );

    log.info("direct stock transfer dispatched", {
      orderId: result.id,
      orderNo: result.orderNo,
      fromWarehouseId: sourceWh.id,
      toWarehouseId: destWh.id,
      units: result.totalSent,
    });

    notifyTransferDispatched({
      orderId: result.id,
      orderNo: result.orderNo,
      actorId: user.id,
      actorName: user.name,
      fromName: sourceWh.name,
      toWarehouseId: destWh.id,
      toName: destWh.name,
      units: result.totalSent,
    });

    return successResponse(
      {
        id: result.id,
        orderNo: result.orderNo,
        fromName: sourceWh.name,
        toName: destWh.name,
        totalSent: result.totalSent,
        unitsDispatched: result.totalSent,
      },
      201
    );
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    if (error instanceof z.ZodError) {
      return errorResponse(error.issues[0]?.message ?? "Invalid direct transfer details", 400);
    }
    const message = error instanceof Error ? error.message : "Failed to send stock";
    log.error("direct transfer send failed", { message });
    return errorResponse(message, 400);
  }
}

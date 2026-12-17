export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { z } from "zod";
import { warehouseById } from "@/lib/warehouses";
import { canAccessWarehouse, getUserSiteScope, scopedStoreIds } from "@/lib/site-scope";
import { lookupTransferableUnitForWarehouse } from "@/lib/transfers/sendable-units";
import { buildCategoryTrackingClassifier } from "@/lib/inward/serials";
import { assertTransition, TransitionError } from "@/lib/transfers/transitions";
import { EWAY_BILL_THRESHOLD } from "@/lib/transfers/policy";
import { moveOutOfWarehouse, writeTransferLedgerRow } from "@/lib/transfers/stock";
import { getWarehouseQty } from "@/lib/stock-location";
import { nextSequence } from "@/lib/sequence";
import { trfSeedSql, trfSequenceKey, currentTransferYm, TRF_SEQUENCE_PAD } from "@/lib/transfers/sequence";
import { logActivity } from "@/lib/activity-log";
import { notifyTransferDispatched } from "@/lib/approvals/actions/transfer";
import { LIVE_UNIT_STATUSES, pickUnitsUpTo, markUnitsInTransit } from "@/lib/units";
import { createLogger } from "@/lib/logger";

const log = createLogger("transfer-orders:dispatch");

/** The note written on the order that carries what a short send left behind. */
const BALANCE_NOTE_PREFIX = "Balance of ";

const schema = z.object({
  vehicleNo: z.string().max(30).optional(),
  transporterName: z.string().max(100).optional(),
  eWayBillNo: z.string().max(30).optional(),
  unitIds: z.array(z.string()).optional(),
  unitCodes: z.array(z.string().trim().min(1)).optional(),
  /**
   * Scan mode only: how many of a NON-serialised line (spares/accessories with no cycle barcode)
   * to send, keyed by TransferOrderItem id. Absent → as many as were requested, capped at what the
   * source actually holds.
   */
  sendQty: z.record(z.string(), z.number().int().min(0)).optional(),
});

/**
 * POST: dispatch a transfer (Scan & Send). Stock LEAVES the source warehouse here.
 *
 * Request-only flow (Dec 2026):
 * - The sender scans the cycles going out (`unitCodes`). Only products on the request are
 *   accepted, and never more than requested.
 * - A SHORT SEND IS ALLOWED. Each line is cut down to what was actually sent; whatever was not
 *   sent is written onto a NEW open request (`Balance of TRF-…`, APPROVED, same route) so the
 *   requester's need is not lost and the sender sees it again in To Send.
 * - At least one unit must leave, otherwise nothing is dispatched.
 * - Legacy callers that send no `unitCodes` keep the old behaviour: the full quantity is sent and
 *   units are auto-picked.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireFeature("transfers", "edit");
    const { id } = await params;
    const body = await req.json().catch(() => ({}));
    const input = schema.parse(body ?? {});

    const order = await prisma.transferOrder.findUnique({
      where: { id },
      select: {
        id: true,
        orderNo: true,
        status: true,
        notes: true,
        createdById: true,
        mode: true,
        fromStoreId: true,
        toStoreId: true,
        requiredDocType: true,
        fromWarehouseId: true,
        toWarehouseId: true,
        eWayBillNo: true,
        deliveryId: true,
        items: {
          select: {
            id: true,
            productId: true,
            quantity: true,
            fromWarehouseId: true,
            toWarehouseId: true,
            fromBinId: true,
            toBinId: true,
            product: { select: { name: true, sku: true, costPrice: true, hsnCode: true, categoryId: true } },
          },
        },
      },
    });

    if (!order) return errorResponse("Transfer order not found", 404);
    assertTransition(order.status, "IN_TRANSIT");

    const sourceId = order.fromWarehouseId ?? order.items[0]?.fromWarehouseId ?? null;
    if (!sourceId) {
      return errorResponse("This transfer has no source warehouse recorded, so it cannot be dispatched.", 400);
    }

    // Warehouse-scoped custody: staff send only from their own location(s).
    if (user.warehouseIds.length > 0 && !user.warehouseIds.includes(sourceId)) {
      return errorResponse("You can only send stock from your own location.", 403);
    }

    const sourceWh = await warehouseById(sourceId);
    if (!sourceWh) return errorResponse("This transfer's source is no longer an active warehouse.", 400);
    const scope = getUserSiteScope(user);
    const assignedStores = scopedStoreIds(scope);
    if (!canAccessWarehouse(scope, { id: sourceWh.id, storeId: sourceWh.storeId })) {
      return errorResponse("You can only dispatch stock from your assigned store or warehouse.", 403);
    }
    const destWh = order.toWarehouseId ? await warehouseById(order.toWarehouseId) : null;

    const eWayBillNo = input.eWayBillNo?.trim() || order.eWayBillNo || null;
    const scanMode = Boolean(input.unitCodes && input.unitCodes.length > 0);

    const result = await prisma.$transaction(async (tx) => {
      // ── 1. Resolve and check the scanned cycles via shared backend barcode resolver ─────
      let scannedUnitIds: string[] = [];
      const scannedByProduct = new Map<string, number>();
      const wantedByProduct = new Map<string, number>();
      const expectedSkus: string[] = [];
      for (const item of order.items) {
        wantedByProduct.set(item.productId, (wantedByProduct.get(item.productId) ?? 0) + item.quantity);
        if (item.product.sku) expectedSkus.push(item.product.sku);
      }

      if (scanMode) {
        const seenUnitIds = new Set<string>();
        const staleReservationIds: string[] = [];
        const expectedProductIds = [...wantedByProduct.keys()];

        for (const rawCode of input.unitCodes!) {
          const check = await lookupTransferableUnitForWarehouse(tx, {
            warehouseId: sourceId,
            warehouseName: sourceWh.name,
            rawCode,
            allowedStoreIds: assignedStores,
            allowReservedForDeliveryId: order.deliveryId,
            expectedProductIds,
            expectedSkus,
            orderNo: order.orderNo,
          });
          if (!check.ok) {
            throw new Error(check.reason);
          }
          if (seenUnitIds.has(check.unit.id)) {
            throw new Error(`Cycle ${check.unit.unitCode} was scanned twice in the same dispatch.`);
          }
          seenUnitIds.add(check.unit.id);
          scannedUnitIds.push(check.unit.id);
          if (check.clearStaleReservation) {
            staleReservationIds.push(check.unit.id);
          }
          scannedByProduct.set(
            check.unit.productId,
            (scannedByProduct.get(check.unit.productId) ?? 0) + 1
          );
        }

        for (const [productId, scannedQty] of scannedByProduct) {
          const needed = wantedByProduct.get(productId) ?? 0;
          if (scannedQty > needed) {
            const line = order.items.find((i) => i.productId === productId);
            throw new Error(
              `Scanned ${scannedQty} cycle(s) for ${line?.product.name ?? "product"}, but only ${needed} requested.`
            );
          }
        }

        if (staleReservationIds.length > 0) {
          await tx.inventoryUnit.updateMany({
            where: { id: { in: staleReservationIds } },
            data: { reservedForDeliveryId: null, reservedAt: null },
          });
        }
      } else if (!input.unitIds || input.unitIds.length === 0) {
        // Prevent accidental zero-scan bypass when serialized bicycles exist on this transfer
        const allCategories = await tx.category.findMany({
          select: { id: true, name: true, parentId: true },
        });
        const classifier = buildCategoryTrackingClassifier(allCategories);
        for (const item of order.items) {
          const cls = classifier.classifyLine({
            sku: item.product.sku,
            hsn: item.product.hsnCode,
            categoryId: item.product.categoryId,
          });
          const liveUnitCount = await tx.inventoryUnit.count({
            where: {
              productId: item.productId,
              warehouseId: sourceId,
              status: { in: LIVE_UNIT_STATUSES },
            },
          });
          if (cls.trackingType === "SERIALIZED" || liveUnitCount > 0) {
            throw new Error(
              `Scan the bicycle barcode sticker(s) for ${item.product.name} (${item.product.sku}) before sending.`
            );
          }
        }
      }

      // ── 2. Decide how many of each line actually leave ─────────────────────────────────
      const sentByItem = new Map<string, number>();
      const scanBudget = new Map(scannedByProduct);

      for (const item of order.items) {
        if (!scanMode) {
          sentByItem.set(item.id, item.quantity);
          continue;
        }
        const budget = scanBudget.get(item.productId) ?? 0;
        if (budget > 0) {
          const take = Math.min(budget, item.quantity);
          scanBudget.set(item.productId, budget - take);
          sentByItem.set(item.id, take);
          continue;
        }
        // Nothing scanned for this line. If the source holds serialised cycles of it, they had
        // to be scanned — so none leave and the line goes to the balance. Otherwise it is a
        // non-serialised item: send what was asked (or what the sender typed), capped at stock.
        const liveUnits = await tx.inventoryUnit.count({
          where: { productId: item.productId, warehouseId: sourceId, status: { in: LIVE_UNIT_STATUSES } },
        });
        if (liveUnits > 0) {
          sentByItem.set(item.id, 0);
          continue;
        }
        const available = await getWarehouseQty(item.productId, sourceId, tx);
        const asked = input.sendQty?.[item.id] ?? item.quantity;
        sentByItem.set(item.id, Math.max(0, Math.min(asked, item.quantity, available)));
      }

      const totalSent = [...sentByItem.values()].reduce((s, n) => s + n, 0);
      if (totalSent === 0) {
        throw new Error("Scan at least one cycle before sending.");
      }

      // ── 3. Claim the order ─────────────────────────────────────────────────────────────
      const claim = await tx.transferOrder.updateMany({
        where: { id, status: { in: ["PENDING", "APPROVED"] } },
        data: {
          status: "IN_TRANSIT",
          dispatchedById: user.id,
          dispatchedAt: new Date(),
          vehicleNo: input.vehicleNo?.trim() || null,
          transporterName: input.transporterName?.trim() || null,
          eWayBillNo,
        },
      });
      if (claim.count !== 1) return { claimed: false as const };

      // ── 4. Move the stock that leaves ──────────────────────────────────────────────────
      let consignmentValue = 0;
      const pickedUnitIds: string[] = [...scannedUnitIds];

      for (const item of order.items) {
        const sent = sentByItem.get(item.id) ?? 0;
        if (sent === 0) continue;

        const unitCost = item.product.costPrice ?? 0;
        consignmentValue += unitCost * sent;

        const previousStock = await tx.product
          .findUnique({ where: { id: item.productId }, select: { currentStock: true } })
          .then((p) => p?.currentStock ?? 0);

        const newStock = await moveOutOfWarehouse(
          tx,
          item.productId,
          sourceId,
          sent,
          item.product.name,
          sourceWh.name,
          { deliveryId: order.deliveryId }
        );

        await tx.transferOrderItem.update({ where: { id: item.id }, data: { unitCost } });

        let linePicked = scanMode ? Math.min(sent, scannedByProduct.get(item.productId) ?? 0) : 0;
        if (!scanMode && (!input.unitIds || input.unitIds.length === 0)) {
          const ids = await pickUnitsUpTo(tx, {
            productId: item.productId,
            warehouseId: sourceId,
            qty: sent,
            order: "sale",
            preferBinId: item.fromBinId,
            reservedForDeliveryId: order.deliveryId,
            excludeUnitIds: pickedUnitIds,
          });
          linePicked += ids.length;
          pickedUnitIds.push(...ids);
        }

        const uncodedLeavingBin = sent - linePicked;
        if (item.fromBinId && (!input.unitIds || input.unitIds.length === 0) && uncodedLeavingBin > 0) {
          await tx.$executeRaw`
            UPDATE "bin_stocks"
            SET "quantity" = GREATEST(0, "quantity" - ${uncodedLeavingBin}::int), "updatedAt" = NOW()
            WHERE "bin_id" = ${item.fromBinId} AND "product_id" = ${item.productId}
          `;
        }

        await writeTransferLedgerRow(tx, {
          type: "TRANSFER",
          productId: item.productId,
          quantity: sent,
          previousStock,
          newStock,
          orderNo: order.orderNo,
          tag: "[DISPATCHED]",
          fromLabel: sourceWh.name,
          toLabel: destWh?.name,
          userId: user.id,
        });
      }

      const dispatchedUnitIds =
        input.unitIds && input.unitIds.length > 0 ? [...new Set(input.unitIds)] : [...new Set(pickedUnitIds)];
      if (dispatchedUnitIds.length > 0) {
        for (const unitId of dispatchedUnitIds) {
          await tx.transferOrderUnit.upsert({
            where: { transferOrderId_unitId: { transferOrderId: id, unitId } },
            update: { dispatchedAt: new Date(), takeInScannedAt: null, takeInScannedById: null },
            create: { transferOrderId: id, unitId, dispatchedAt: new Date() },
          });
        }
        await markUnitsInTransit(tx, dispatchedUnitIds);
      }

      // ── 5. Short send: cut lines down and open a balance request for the rest ──────────
      const balanceLines = order.items
        .map((item) => ({ item, left: item.quantity - (sentByItem.get(item.id) ?? 0) }))
        .filter((l) => l.left > 0);

      let balanceOrderNo: string | null = null;
      if (balanceLines.length > 0) {
        for (const { item } of balanceLines) {
          const sent = sentByItem.get(item.id) ?? 0;
          if (sent === 0) {
            await tx.transferOrderItem.delete({ where: { id: item.id } });
          } else {
            await tx.transferOrderItem.update({ where: { id: item.id }, data: { quantity: sent } });
          }
        }

        const ym = currentTransferYm();
        const prefix = `TRF-${ym}`;
        const seq = await nextSequence(tx, trfSequenceKey(ym), TRF_SEQUENCE_PAD, trfSeedSql(prefix));
        balanceOrderNo = `${prefix}-${seq}`;

        const balance = await tx.transferOrder.create({
          data: {
            orderNo: balanceOrderNo,
            status: "APPROVED",
            notes: `${BALANCE_NOTE_PREFIX}${order.orderNo}`,
            createdById: order.createdById,
            mode: order.mode,
            fromStoreId: order.fromStoreId,
            toStoreId: order.toStoreId,
            fromWarehouseId: order.fromWarehouseId,
            toWarehouseId: order.toWarehouseId,
            requiredDocType: order.requiredDocType,
            deliveryId: order.deliveryId,
            items: {
              create: balanceLines.map(({ item, left }) => ({
                productId: item.productId,
                quantity: left,
                fromBinId: item.fromBinId,
                toBinId: item.toBinId,
                fromWarehouseId: item.fromWarehouseId,
                toWarehouseId: item.toWarehouseId,
              })),
            },
          },
          select: { id: true, orderNo: true },
        });

        await logActivity(tx, {
          module: "transfers",
          action: "requested",
          entityType: "TransferOrder",
          entityId: balance.id,
          entityRef: balance.orderNo,
          toValue: "APPROVED",
          details: `Balance of ${order.orderNo}: ${balanceLines.reduce((s, l) => s + l.left, 0)} unit(s) still to send`,
          userId: user.id,
          userName: user.name,
        });
      }

      await tx.transferOrder.update({ where: { id }, data: { consignmentValue } });

      await logActivity(tx, {
        module: "transfers",
        action: "dispatched",
        entityType: "TransferOrder",
        entityId: order.id,
        entityRef: order.orderNo,
        fromValue: order.status,
        toValue: "IN_TRANSIT",
        details:
          [
            `${totalSent} unit(s) sent`,
            dispatchedUnitIds.length > 0 ? `${dispatchedUnitIds.length} cycle(s) scanned out` : null,
            balanceOrderNo ? `balance on ${balanceOrderNo}` : null,
            input.vehicleNo?.trim() ? `Vehicle ${input.vehicleNo.trim()}` : null,
            eWayBillNo ? `E-way ${eWayBillNo}` : null,
          ]
            .filter(Boolean)
            .join(" · ") || null,
        userId: user.id,
        userName: user.name,
      });

      return {
        claimed: true as const,
        consignmentValue,
        units: dispatchedUnitIds.length,
        totalSent,
        balanceOrderNo,
      };
    }, { timeout: 30_000 });

    if (!result.claimed) {
      return errorResponse("This transfer has already been sent.", 409);
    }

    if (destWh) {
      notifyTransferDispatched({
        orderId: order.id,
        orderNo: order.orderNo,
        actorId: user.id,
        actorName: user.name,
        fromName: sourceWh.name,
        toWarehouseId: destWh.id,
        toName: destWh.name,
        units: result.totalSent,
      });
    }

    const warnings: string[] = [];
    if (result.consignmentValue > EWAY_BILL_THRESHOLD && !eWayBillNo) {
      warnings.push(
        `Consignment value exceeds ₹${EWAY_BILL_THRESHOLD.toLocaleString("en-IN")} — add E-Way bill number if moving on road.`
      );
    }

    log.info("transfer dispatched", {
      orderId: order.id,
      orderNo: order.orderNo,
      lines: order.items.length,
      units: result.units,
      sent: result.totalSent,
      balanceOrderNo: result.balanceOrderNo,
      warnings: warnings.length,
    });

    return successResponse({
      message: `Sent ${result.totalSent} unit${result.totalSent === 1 ? "" : "s"}`,
      status: "IN_TRANSIT",
      consignmentValue: result.consignmentValue,
      unitsDispatched: result.units,
      totalSent: result.totalSent,
      balanceOrderNo: result.balanceOrderNo,
      warnings,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    if (error instanceof TransitionError) return errorResponse(error.message, error.status);
    if (error instanceof z.ZodError) {
      return errorResponse(error.issues[0]?.message ?? "Invalid dispatch details", 400);
    }
    const message = error instanceof Error ? error.message : "Failed to send stock";
    log.error("transfer dispatch failed", { message });
    return errorResponse(message, 400);
  }
}

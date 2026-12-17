export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { userCan } from "@/lib/rbac";
import { z } from "zod";
import { warehouseById } from "@/lib/warehouses";
import { assertTransition, TransitionError } from "@/lib/transfers/transitions";
import { moveIntoWarehouse, writeTransferLedgerRow } from "@/lib/transfers/stock";
import { logActivity } from "@/lib/activity-log";
import { moveUnits, retireUnits } from "@/lib/units";
import { requireWarehouseAssemblyBin } from "@/lib/units/assembly-bin";
import { recordApprovalEvent } from "@/lib/approvals/events";
import { holdDeliveryStock, isDummy, TERMINAL_STATUSES } from "@/lib/deliveries/floor-stock";
import { createLogger } from "@/lib/logger";

const log = createLogger("transfer-orders:receive");

const schema = z.object({
  confirmTakeIn: z.boolean().optional(),
  toBinId: z.string().trim().optional(),
  items: z
    .array(
      z.object({
        itemId: z.string().min(1),
        receivedQty: z.number().int().min(0),
      })
    )
    .optional(),
  note: z.string().max(1000).optional(),
});

/**
 * POST: Take In / receive an IN_TRANSIT transfer at the destination warehouse.
 *
 * Plan 0312 (R10 & R11):
 * - When serialized `TransferOrderUnit`s exist on the transfer:
 *   - Every Cycle ID scanned during Take In has `takeInScannedAt != null` (highlighted GREEN).
 *   - If all `N/N` dispatched cycles are scanned, any destination staff (`transfers.edit`) can
 *     confirm Take In directly.
 *   - If `1+` cycles are missing (`takeInScannedAt === null`), regular staff CANNOT finalize the
 *     missing transfer — ONLY a Manager (`transfers.approve`) can validate the missing cycle(s)
 *     and process the arrived (`takeInScannedAt != null`) cycles into Hub stock immediately!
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
        fromWarehouseId: true,
        toWarehouseId: true,
        reviewedById: true,
        deliveryId: true,
        missingEscalationNote: true,
        items: {
          select: {
            id: true,
            productId: true,
            quantity: true,
            toWarehouseId: true,
            toBinId: true,
            product: { select: { name: true, sku: true, binId: true } },
          },
        },
        units: {
          where: { receivedAt: null, unit: { status: "TRANSFERRED" } },
          select: {
            id: true,
            unitId: true,
            takeInScannedAt: true,
            receivedBinId: true,
            unit: {
              select: {
                unitCode: true,
                productId: true,
                reservedForDeliveryId: true,
                assembledAt: true,
                createdAt: true,
              },
            },
          },
        },
      },
    });

    if (!order) return errorResponse("Transfer order not found", 404);
    assertTransition(order.status, "RECEIVED");

    const destId = order.toWarehouseId ?? order.items[0]?.toWarehouseId ?? null;
    if (!destId) {
      return errorResponse("This transfer has no destination warehouse recorded, so it cannot be received.", 400);
    }

    if (user.warehouseIds.length > 0 && !user.warehouseIds.includes(destId)) {
      return errorResponse("You can only Take In transfers arriving at your own warehouse.", 403);
    }

    const destWh = await warehouseById(destId);
    if (!destWh) return errorResponse("This transfer's destination is no longer an active warehouse.", 400);
    const sourceWh = order.fromWarehouseId ? await warehouseById(order.fromWarehouseId) : null;

    const canApprove = await userCan(user.id, "transfers", "approve");

    // Compute per-line received quantities:
    // - In `confirmTakeIn` mode, serialized lines derive receivedQty directly from scanned `TransferOrderUnit`s!
    // - Non-serialized lines use submitted `items` or default to full dispatched quantity unless lowered.
    const submittedMap = new Map((input.items ?? []).map((i) => [i.itemId, i.receivedQty]));
    const byId = new Map(order.items.map((i) => [i.id, i]));
    for (const [itemId] of submittedMap) {
      if (!byId.has(itemId)) return errorResponse("That line is not on this transfer.", 400);
    }

    const unitsByProduct = new Map<string, typeof order.units>();
    for (const tu of order.units) {
      const list = unitsByProduct.get(tu.unit.productId) ?? [];
      list.push(tu);
      unitsByProduct.set(tu.unit.productId, list);
    }

    const resolvedQtyByItem = new Map<string, number>();

    if (input.confirmTakeIn || !input.items || input.items.length === 0) {
      // Derive from scanned TransferOrderUnits for serialized products, and submittedMap / full qty for non-serialized
      const remainingScannedByProduct = new Map<string, number>();
      for (const [productId, list] of unitsByProduct) {
        remainingScannedByProduct.set(
          productId,
          list.filter((u) => u.takeInScannedAt !== null).length
        );
      }

      for (const item of order.items) {
        const productDispatchedUnits = unitsByProduct.get(item.productId) ?? [];
        if (productDispatchedUnits.length > 0) {
          const availScanned = remainingScannedByProduct.get(item.productId) ?? 0;
          const lineReceived = Math.min(item.quantity, availScanned);
          resolvedQtyByItem.set(item.id, lineReceived);
          remainingScannedByProduct.set(item.productId, Math.max(0, availScanned - lineReceived));
        } else {
          const explicit = submittedMap.get(item.id);
          resolvedQtyByItem.set(item.id, explicit !== undefined ? explicit : item.quantity);
        }
      }
    } else {
      const missingLines = order.items.filter((i) => !submittedMap.has(i.id));
      if (missingLines.length > 0) {
        return errorResponse(
          `Record a received quantity for every line. Missing: ${missingLines.map((m) => m.product.name).join(", ")}`,
          400
        );
      }
      for (const item of order.items) {
        resolvedQtyByItem.set(item.id, submittedMap.get(item.id)!);
      }
    }

    for (const item of order.items) {
      const received = resolvedQtyByItem.get(item.id) ?? 0;
      if (received > item.quantity) {
        return errorResponse(
          `Cannot receive ${received} of ${item.product.name} — only ${item.quantity} were dispatched.`,
          400
        );
      }
    }

    // R11: Enforce barcode scan verification + Manager-only short/missing approval!
    const unScannedUnits = order.units.filter((u) => u.takeInScannedAt === null);
    const anyLineShort = order.items.some((i) => (resolvedQtyByItem.get(i.id) ?? 0) < i.quantity);

    if (order.units.length > 0 && unScannedUnits.length > 0) {
      const missingCodes = unScannedUnits.map((u) => u.unit.unitCode).join(", ");
      if (!canApprove) {
        return errorResponse(
          `${unScannedUnits.length} cycle(s) not scanned (${missingCodes}). Regular staff cannot validate a missing cycle — scan every arriving cycle or tap "Escalate Missing Cycle to Manager".`,
          403
        );
      }
      const effectiveNote = input.note?.trim() || order.missingEscalationNote?.trim() || "";
      if (!effectiveNote) {
        return errorResponse(
          `Enter a Manager discrepancy note before processing with ${unScannedUnits.length} missing cycle(s) (${missingCodes}).`,
          400
        );
      }
    } else if (anyLineShort && !canApprove) {
      return errorResponse(
        "Short / missing items on a transfer can only be validated by a Manager. Escalate this transfer to your Manager.",
        403
      );
    }

    const finalNote = input.note?.trim() || order.missingEscalationNote?.trim() || null;

    const result = await prisma.$transaction(async (tx) => {
      const claim = await tx.transferOrder.updateMany({
        where: { id, status: "IN_TRANSIT" },
        data: {
          status: "RECEIVED",
          receivedById: user.id,
          receivedAt: new Date(),
          receiveNote: finalNote,
        },
      });
      if (claim.count !== 1) return { claimed: false as const };

      let shortLines = 0;
      let totalShortfall = 0;

      for (const item of order.items) {
        const received = resolvedQtyByItem.get(item.id)!;
        const shortfall = item.quantity - received;

        await tx.transferOrderItem.update({
          where: { id: item.id },
          data: {
            receivedQty: received,
            ...(input.toBinId && !item.toBinId ? { toBinId: input.toBinId } : {}),
          },
        });

        if (received > 0) {
          const previousStock = await tx.product
            .findUnique({ where: { id: item.productId }, select: { currentStock: true } })
            .then((p) => p?.currentStock ?? 0);

          const newStock = await moveIntoWarehouse(tx, item.productId, destId, received);

          await writeTransferLedgerRow(tx, {
            type: "TRANSFER",
            productId: item.productId,
            quantity: received,
            previousStock,
            newStock,
            orderNo: order.orderNo,
            tag: "[RECEIVED]",
            fromLabel: sourceWh?.name,
            toLabel: destWh.name,
            userId: user.id,
          });
        }

        if (shortfall > 0) {
          shortLines += 1;
          totalShortfall += shortfall;
          const current = await tx.product
            .findUnique({ where: { id: item.productId }, select: { currentStock: true } })
            .then((p) => p?.currentStock ?? 0);

          await writeTransferLedgerRow(tx, {
            type: "ADJUSTMENT",
            productId: item.productId,
            quantity: shortfall,
            previousStock: current,
            newStock: current,
            orderNo: order.orderNo,
            tag: "[TRANSIT SHORTFALL]",
            fromLabel: sourceWh?.name,
            toLabel: destWh.name,
            userId: user.id,
          });
        }
      }

      // Move EXACT scanned units (`takeInScannedAt != null` first!) into Hub, and retire missing units as LOST
      const transferUnits = await tx.transferOrderUnit.findMany({
        where: { transferOrderId: id, receivedAt: null, unit: { status: "TRANSFERRED" } },
        select: {
          id: true,
          unitId: true,
          takeInScannedAt: true,
          receivedBinId: true,
          unit: { select: { productId: true, reservedForDeliveryId: true, assembledAt: true, createdAt: true } },
        },
      });

      const pool = new Map<string, typeof transferUnits>();
      for (const tu of transferUnits) {
        const list = pool.get(tu.unit.productId) ?? [];
        list.push(tu);
        pool.set(tu.unit.productId, list);
      }
      for (const list of pool.values()) {
        list.sort(
          (a, b) =>
            // Scanned green Cycle IDs ALWAYS win over un-scanned ones!
            Number(b.takeInScannedAt !== null) - Number(a.takeInScannedAt !== null) ||
            Number(b.unit.reservedForDeliveryId !== null) - Number(a.unit.reservedForDeliveryId !== null) ||
            Number(b.unit.assembledAt !== null) - Number(a.unit.assembledAt !== null) ||
            a.unit.createdAt.getTime() - b.unit.createdAt.getTime()
        );
      }

      const arrivedByItem: Array<{
        item: (typeof order.items)[number];
        tuList: typeof transferUnits;
        received: number;
      }> = [];
      let totalArrivedUnits = 0;

      for (const item of order.items) {
        const received = resolvedQtyByItem.get(item.id)!;
        const list = pool.get(item.productId) ?? [];
        const lineUnits = list.splice(0, received);
        arrivedByItem.push({ item, tuList: lineUnits, received });
        totalArrivedUnits += lineUnits.length;
      }
      const missing = [...pool.values()].flat();

      for (const { item, tuList, received } of arrivedByItem) {
        const targetBinId = input.toBinId || item.toBinId || null;
        if (tuList.length > 0) {
          await tx.transferOrderUnit.updateMany({
            where: { id: { in: tuList.map((tu) => tu.id) } },
            data: { receivedAt: new Date() },
          });
          // Boxed unassembled store transfers (FLOOR) MUST route into the configured Assembly Bin.
          const destWhRow = await tx.warehouse.findUnique({
            where: { id: destId },
            select: { kind: true, name: true, assemblyBinId: true },
          });
          const rawUnits = await tx.inventoryUnit.findMany({
            where: { id: { in: tuList.map((tu) => tu.unitId) } },
            select: { id: true, assembledAt: true, nonAssemblable: true, binId: true },
          });
          const unitMeta = new Map(rawUnits.map((u) => [u.id, u]));

          const anyBoxedAssemblable = rawUnits.some((u) => !u.assembledAt && !u.nonAssemblable);
          let resolvedAsmBinId: string | null = destWhRow?.assemblyBinId ?? null;
          if (anyBoxedAssemblable && destWhRow?.kind === "FLOOR") {
            const asmBin = await requireWarehouseAssemblyBin(tx, destId);
            resolvedAsmBinId = asmBin.id;
          }

          const byBin = new Map<string | null, string[]>();
          const binLogRows: Array<{ unitId: string; toBinId: string; reason: string }> = [];
          for (const tu of tuList) {
            const meta = unitMeta.get(tu.unitId);
            const isBoxedAssemblable = Boolean(meta && !meta.assembledAt && !meta.nonAssemblable);
            const explicitBin = tu.receivedBinId || targetBinId;
            if (isBoxedAssemblable && destWhRow?.kind === "FLOOR" && resolvedAsmBinId) {
              const arr = byBin.get(resolvedAsmBinId) ?? [];
              arr.push(tu.unitId);
              byBin.set(resolvedAsmBinId, arr);
              binLogRows.push({
                unitId: tu.unitId,
                toBinId: resolvedAsmBinId,
                reason: `Boxed Transfer In (${order.orderNo}) routed to Assembly Bin`,
              });
              continue;
            }
            const bId = explicitBin ?? (isBoxedAssemblable ? resolvedAsmBinId : null);
            const arr = byBin.get(bId) ?? [];
            arr.push(tu.unitId);
            byBin.set(bId, arr);
            if (bId) {
              binLogRows.push({
                unitId: tu.unitId,
                toBinId: bId,
                reason:
                  !explicitBin && bId === resolvedAsmBinId
                    ? `Boxed Transfer In (${order.orderNo}) routed to Assembly Bin`
                    : `Transfer In (${order.orderNo}) placed in destination bin`,
              });
            }
          }
          for (const [bId, uIds] of byBin) {
            await moveUnits(tx, uIds, destId, bId);
          }
          if (binLogRows.length > 0) {
            await tx.binMovementLog.createMany({
              data: binLogRows.map((row) => ({
                warehouseId: destId,
                unitId: row.unitId,
                productId: item.productId,
                quantity: 1,
                fromBinId: unitMeta.get(row.unitId)?.binId ?? null,
                toBinId: row.toBinId,
                reason: row.reason,
                movedById: user.id,
              })),
            });
          }
        }
        if (targetBinId && received > 0) {
          const validDestBin = await tx.bin.findFirst({
            where: { id: targetBinId, warehouseId: destId, isActive: true },
            select: { id: true },
          });
          if (validDestBin) {
            const uncodedArrived = received - tuList.length;
            if (uncodedArrived > 0) {
              await tx.binStock.upsert({
                where: { binId_productId: { binId: validDestBin.id, productId: item.productId } },
                create: { binId: validDestBin.id, productId: item.productId, quantity: uncodedArrived },
                update: { quantity: { increment: uncodedArrived } },
              });
            }
            if (!item.product.binId) {
              await tx.product.update({
                where: { id: item.productId },
                data: { binId: validDestBin.id },
              });
            }
          }
        }
      }
      if (missing.length > 0) {
        await retireUnits(tx, missing.map((tu) => tu.unitId), "LOST");
      }
      const unitMoves = { arrived: totalArrivedUnits, lost: missing.length };

      if (shortLines > 0) {
        await recordApprovalEvent(tx, {
          activity: "TRANSFER",
          event: "SHORT_RECEIVED",
          recordId: order.id,
          recordRef: order.orderNo,
          actorId: user.id,
          approverId: order.reviewedById ?? user.id,
          warehouseId: destId,
          quantity: totalShortfall,
          note: `${shortLines} line${shortLines === 1 ? "" : "s"} short by ${totalShortfall} in total${finalNote ? ` — ${finalNote}` : ""}`,
        });
      }

      // Immediately hold stock for linked Customer Outward (`deliveryId`) if ready!
      let deliveryHold: { deliveryId: string; held: boolean; shortLines: number } | null = null;
      if (order.deliveryId) {
        const delivery = await tx.delivery.findUnique({
          where: { id: order.deliveryId },
          select: { id: true, invoiceNo: true, warehouseId: true, status: true, lineItems: true, stockReservedAt: true },
        });
        if (delivery && !isDummy(delivery) && !(TERMINAL_STATUSES as readonly string[]).includes(delivery.status)) {
          const hold = await holdDeliveryStock(tx, delivery);
          deliveryHold = { deliveryId: delivery.id, held: hold.held, shortLines: hold.short.length };
        }
      }

      await logActivity(tx, {
        module: "transfers",
        action: "received",
        entityType: "TransferOrder",
        entityId: order.id,
        entityRef: order.orderNo,
        fromValue: "IN_TRANSIT",
        toValue: "RECEIVED",
        details:
          shortLines > 0
            ? `Manager Partial Take-In: ${unitMoves.arrived} cycle(s) taken in, ${totalShortfall} missing (${finalNote ?? "shortfall"})`
            : `All ${unitMoves.arrived || order.items.reduce((s, i) => s + i.quantity, 0)} item(s) verified & taken in`,
        userId: user.id,
        userName: user.name,
      });

      return { claimed: true as const, shortLines, totalShortfall, unitMoves, deliveryHold };
    }, { timeout: 30_000 });

    if (!result.claimed) {
      return errorResponse("This transfer has already been received.", 409);
    }

    log.info("transfer received", {
      orderId: order.id,
      orderNo: order.orderNo,
      shortLines: result.shortLines,
      unitsArrived: result.unitMoves.arrived,
      unitsLost: result.unitMoves.lost,
      deliveryId: result.deliveryHold?.deliveryId ?? null,
      deliveryHeld: result.deliveryHold?.held ?? null,
    });

    return successResponse({
      message:
        result.shortLines > 0
          ? `Processed ${result.unitMoves.arrived} arrived cycle(s) into stock; ${result.totalShortfall} missing cycle(s) logged.`
          : "All cycles verified & taken into stock!",
      status: "RECEIVED",
      shortLines: result.shortLines,
      unitsArrived: result.unitMoves.arrived,
      unitsLost: result.unitMoves.lost,
      deliveryHold: result.deliveryHold,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    if (error instanceof TransitionError) return errorResponse(error.message, error.status);
    if (error instanceof z.ZodError) {
      return errorResponse(error.issues[0]?.message ?? "Invalid receipt", 400);
    }
    const message = error instanceof Error ? error.message : "Failed to Take In this transfer";
    log.error("transfer receive failed", { message });
    return errorResponse(message, 400);
  }
}

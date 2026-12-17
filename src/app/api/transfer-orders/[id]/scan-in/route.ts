export const dynamic = "force-dynamic";
export const runtime = "nodejs";

import { NextRequest, after } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { usersWithPermission } from "@/lib/rbac";
import { notify } from "@/lib/notify";
import { logActivity } from "@/lib/activity-log";
import { createLogger } from "@/lib/logger";
import {
  doesScanMatchUnit,
  parseScannedUnitInput,
  resolveInventoryUnitByScan,
} from "@/lib/units/barcode-resolution";

const log = createLogger("transfer-orders:scan-in");

const scanBodySchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("scan_unit").default("scan_unit"),
    barcode: z.string().trim().min(1, "Scan or enter a cycle barcode"),
    binId: z.string().trim().optional(),
  }),
  z.object({
    action: z.literal("unscan_unit"),
    unitId: z.string().trim().min(1),
  }),
  z.object({
    action: z.literal("escalate_missing"),
    note: z.string().trim().min(3, "Describe which cycle is missing so the Manager can review").max(500),
  }),
]);

/**
 * POST /api/transfer-orders/[id]/scan-in
 *
 * Step 2 of two-step barcode transfer verification ("Take In"):
 * - `scan_unit`: Destination staff scan each arriving cycle barcode -> stamps `takeInScannedAt`
 *   so that Cycle ID highlights bright GREEN (`MATCHED ✓`).
 * - `escalate_missing`: When 1+ cycles did not arrive on the Tempo, destination staff cannot
 *   write off the missing cycle themselves (R11) — this flags the transfer for Manager review.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireFeature("transfers", "edit");
    const { id } = await params;
    const raw = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const normalized = raw.action ? raw : { ...raw, action: "scan_unit" };
    const input = scanBodySchema.parse(normalized);

    const order = await prisma.transferOrder.findUnique({
      where: { id },
      select: {
        id: true,
        orderNo: true,
        status: true,
        fromWarehouseId: true,
        toWarehouseId: true,
        fromWarehouse: { select: { name: true } },
        toWarehouse: { select: { name: true } },
        items: { select: { toWarehouseId: true } },
        units: {
          include: {
            unit: {
              select: {
                id: true,
                unitCode: true,
                frameNumber: true,
                publicQrToken: true,
                product: { select: { id: true, name: true, sku: true } },
              },
            },
          },
          orderBy: { dispatchedAt: "asc" },
        },
      },
    });

    if (!order) return errorResponse("Transfer order not found", 404);
    if (order.status !== "IN_TRANSIT") {
      return errorResponse(`This transfer is ${order.status.toLowerCase().replace(/_/g, " ")}, not waiting for Take In.`, 409);
    }

    const destId = order.toWarehouseId ?? order.items[0]?.toWarehouseId ?? null;
    if (!destId) return errorResponse("Destination warehouse missing on transfer.", 400);

    if (user.warehouseIds.length > 0 && !user.warehouseIds.includes(destId)) {
      return errorResponse("You can only Take In transfers arriving at your own warehouse.", 403);
    }

    if (input.action === "scan_unit") {
      const parsedScan = parseScannedUnitInput(
        input.barcode,
        order.units.map((tu) => tu.unit.product.sku)
      );
      if (parsedScan.kind === "EMPTY") {
        return errorResponse("Scan or enter an arriving cycle barcode.", 400);
      }
      if (parsedScan.kind === "PROMO_QR") {
        return errorResponse(parsedScan.reason, 400);
      }

      const matches = order.units.filter((tu) =>
        doesScanMatchUnit(input.barcode, {
          unitCode: tu.unit.unitCode,
          frameNumber: tu.unit.frameNumber,
          publicQrToken: tu.unit.publicQrToken,
          productSku: tu.unit.product.sku,
        }).matched
      );

      if (matches.length > 1) {
        return errorResponse(
          `Short barcode "${parsedScan.normalizedCode}" matches multiple arriving cycles (${matches.map((m) => m.unit.unitCode).join(", ")}). Type or scan the full SN code.`,
          409
        );
      }

      const match = matches[0] ?? null;

      if (!match) {
        const otherUnit = await resolveInventoryUnitByScan(prisma, input.barcode, {
          select: {
            unitCode: true,
            status: true,
            product: { select: { name: true, sku: true } },
            warehouse: { select: { id: true, name: true } },
            transferItems: {
              where: { transferOrder: { status: "IN_TRANSIT" } },
              select: {
                transferOrder: {
                  select: {
                    orderNo: true,
                    fromWarehouse: { select: { name: true } },
                    toWarehouse: { select: { name: true } },
                  },
                },
              },
              take: 1,
            },
          },
        });

        log.warn("take-in scan mismatch", {
          orderId: id,
          orderNo: order.orderNo,
          barcode: parsedScan.normalizedCode,
        });

        if (otherUnit.ok) {
          const u = otherUnit.unit;
          const otherTrf = u.transferItems[0]?.transferOrder;
          if (otherTrf) {
            return errorResponse(
              `Cycle ${u.unitCode} (${u.product.name}) was sent on Transfer ${otherTrf.orderNo} (${otherTrf.fromWarehouse?.name ?? "Source"} → ${otherTrf.toWarehouse?.name ?? "Dest"}), not ${order.orderNo}.`,
              409
            );
          }
          return errorResponse(
            `Cycle ${u.unitCode} (${u.product.name}) was NOT sent on ${order.orderNo} — it is currently ${u.status.toLowerCase()} at ${u.warehouse.name}. Check the Cycle IDs listed below.`,
            409
          );
        }

        return errorResponse(
          `Barcode "${parsedScan.normalizedCode}" was NOT sent on ${order.orderNo} and was not found in Inventory. Check the Cycle IDs listed below.`,
          409
        );
      }

      const alreadyScanned = Boolean(match.takeInScannedAt);
      if (!alreadyScanned) {
        await prisma.transferOrderUnit.update({
          where: { id: match.id },
          data: {
            takeInScannedAt: new Date(),
            takeInScannedById: user.id,
            ...(input.binId ? { receivedBinId: input.binId } : {}),
          },
        });
      }

      const refreshed = await prisma.transferOrderUnit.findMany({
        where: { transferOrderId: id },
        select: { id: true, unitId: true, takeInScannedAt: true },
      });
      const scannedCount = refreshed.filter((u) => u.takeInScannedAt !== null).length;

      log.info("take-in cycle scanned", {
        orderId: id,
        orderNo: order.orderNo,
        unitCode: match.unit.unitCode,
        alreadyScanned,
        scannedCount,
        totalUnits: refreshed.length,
      });

      return successResponse({
        matched: true,
        alreadyScanned,
        unitId: match.unitId,
        unitCode: match.unit.unitCode,
        productName: match.unit.product.name,
        sku: match.unit.product.sku,
        scannedCount,
        totalUnits: refreshed.length,
      });
    }

    if (input.action === "unscan_unit") {
      await prisma.transferOrderUnit.updateMany({
        where: { transferOrderId: id, unitId: input.unitId },
        data: { takeInScannedAt: null, takeInScannedById: null },
      });
      return successResponse({ ok: true });
    }

    // Escalate missing cycle(s) to Manager (`transfers.approve`)
    const scannedCount = order.units.filter((u) => u.takeInScannedAt !== null).length;
    const missingUnits = order.units.filter((u) => u.takeInScannedAt === null);
    if (order.units.length > 0 && missingUnits.length === 0) {
      return errorResponse("All dispatched cycles are already scanned green — tap Confirm Take In directly.", 400);
    }

    const missingCodes = missingUnits.map((u) => u.unit.unitCode).join(", ");
    const fullNote = missingCodes
      ? `Missing Cycle(s): ${missingCodes} — ${input.note}`
      : input.note;

    await prisma.$transaction(async (tx) => {
      await tx.transferOrder.update({
        where: { id },
        data: {
          missingEscalatedAt: new Date(),
          missingEscalatedById: user.id,
          missingEscalationNote: fullNote,
        },
      });

      await logActivity(tx, {
        module: "transfers",
        action: "missing_escalated",
        entityType: "TransferOrder",
        entityId: id,
        entityRef: order.orderNo,
        fromValue: `${scannedCount}/${order.units.length} scanned`,
        toValue: "ESCALATED_TO_MANAGER",
        details: fullNote,
        userId: user.id,
        userName: user.name,
      });
    });

    after(async () => {
      try {
        const managers = (await usersWithPermission("transfers", "approve")).filter((uid) => uid !== user.id);
        if (managers.length === 0) return;
        await notify("approval.requested", {
          recipients: managers,
          title: `Missing cycle on ${order.orderNo} — Manager needed`,
          body: `${order.fromWarehouse?.name ?? "Source"} → ${order.toWarehouse?.name ?? "Hub"}: ${scannedCount}/${order.units.length} arrived. ${fullNote}`,
          refId: order.id,
          link: `/transfers/${order.id}`,
          data: { transferOrderId: order.id, orderNo: order.orderNo },
        });
      } catch (err) {
        log.error("missing cycle escalation notification failed", {
          orderId: id,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    });

    log.info("missing cycle escalated to manager", {
      orderId: id,
      orderNo: order.orderNo,
      scannedCount,
      missingCount: missingUnits.length,
    });

    return successResponse({
      escalated: true,
      message: "Escalated to Manager. A Manager can now validate the missing cycle and process the arrived cycles into stock.",
      missingEscalationNote: fullNote,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    if (error instanceof z.ZodError) {
      return errorResponse(error.issues[0]?.message ?? "Invalid scan input", 400);
    }
    const message = error instanceof Error ? error.message : "Failed to verify transfer scan";
    log.error("transfer scan-in failed", { message });
    return errorResponse(message, 400);
  }
}

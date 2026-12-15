import type { Prisma } from "@prisma/client";
import { findDeliveryProduct, stockLines } from "@/lib/deliveries/floor-stock";
import { LIVE_UNIT_STATUSES } from "@/lib/units/constants";

export interface OutwardReadinessResult {
  ready: boolean;
  reason?: string;
}

/**
 * Shared outbound readiness gate used by both single and batch dispatch routes.
 * - Box-piece deliveries require Manager approval (`deliveries.approve` -> `boxPieceApprovedAt`)
 *   AND packing/serial verification (`serialVerifiedAt`).
 * - When serialized units are scanned for the delivery, every scanned unit must be non-DAMAGED
 *   and hold a valid Final QC passed for this delivery (`lastFinalQcDeliveryId`).
 * - If no units are scanned yet, checks whether the delivery's SKUs have serialized live units
 *   on the floor: if so, blocks zero-scan bypass; if not (non-serialized accessories/spares),
 *   allows legitimate non-serialized Walk-Outs.
 */
export async function assertDeliveryOutwardReady(
  tx: Prisma.TransactionClient,
  deliveryId: string
): Promise<OutwardReadinessResult> {
  const delivery = await tx.delivery.findUnique({
    where: { id: deliveryId },
    select: {
      id: true,
      invoiceNo: true,
      warehouseId: true,
      lineItems: true,
      hasBoxPiece: true,
      boxPieceApprovedAt: true,
      serialVerifiedAt: true,
      unitScans: {
        select: {
          id: true,
          unitId: true,
          unit: {
            select: {
              id: true,
              unitCode: true,
              status: true,
              unitCondition: true,
              reservedForDeliveryId: true,
              lastFinalQcAt: true,
              lastFinalQcDeliveryId: true,
            },
          },
        },
      },
    },
  });

  if (!delivery) {
    return { ready: false, reason: "Delivery not found" };
  }

  if (delivery.hasBoxPiece) {
    if (!delivery.serialVerifiedAt) {
      return {
        ready: false,
        reason: `Invoice ${delivery.invoiceNo} is marked Box-Piece and requires packing/serial verification first.`,
      };
    }
    if (!delivery.boxPieceApprovedAt) {
      return {
        ready: false,
        reason: `Invoice ${delivery.invoiceNo} is marked Box-Piece and requires Manager approval (deliveries.approve) before dispatch.`,
      };
    }
    return { ready: true };
  }

  if (delivery.unitScans.length === 0) {
    if (delivery.warehouseId && !delivery.serialVerifiedAt) {
      for (const line of stockLines(delivery.lineItems)) {
        const prod = await findDeliveryProduct(tx, line.sku);
        if (!prod) continue;
        const liveUnitCount = await tx.inventoryUnit.count({
          where: {
            productId: prod.id,
            warehouseId: delivery.warehouseId,
            status: { in: LIVE_UNIT_STATUSES },
          },
        });
        if (liveUnitCount > 0) {
          return {
            ready: false,
            reason: `Invoice ${delivery.invoiceNo} contains serialized bicycles (${line.sku}) — scan the unit barcode(s) and complete Final QC before dispatch.`,
          };
        }
      }
    }
    return { ready: true };
  }

  if (!delivery.serialVerifiedAt && delivery.unitScans.length > 0) {
    return {
      ready: false,
      reason: `Invoice ${delivery.invoiceNo} packing/serial verification is incomplete.`,
    };
  }

  for (const scan of delivery.unitScans) {
    const u = scan.unit;
    if (!u) continue;
    if (u.status === "DAMAGED" || u.unitCondition !== "SELL") {
      return {
        ready: false,
        reason: `Unit ${u.unitCode} is marked ${u.status === "DAMAGED" ? "DAMAGED" : u.unitCondition} and cannot be dispatched.`,
      };
    }
    if (!["ASSEMBLED", "PUT_AWAY", "RESERVED", "RECEIVED"].includes(u.status)) {
      return {
        ready: false,
        reason: `Unit ${u.unitCode} is in ${u.status} state and cannot be dispatched.`,
      };
    }
    if (u.reservedForDeliveryId && u.reservedForDeliveryId !== delivery.id) {
      return {
        ready: false,
        reason: `Unit ${u.unitCode} is reserved for another order.`,
      };
    }
    if (!u.lastFinalQcAt) {
      return {
        ready: false,
        reason: `Unit ${u.unitCode} has not passed Final QC (6-point check) required for customer delivery.`,
      };
    }
    if (u.lastFinalQcDeliveryId && u.lastFinalQcDeliveryId !== delivery.id) {
      return {
        ready: false,
        reason: `Unit ${u.unitCode} Final QC was completed for a different order and must be re-verified for ${delivery.invoiceNo}.`,
      };
    }
  }

  return { ready: true };
}

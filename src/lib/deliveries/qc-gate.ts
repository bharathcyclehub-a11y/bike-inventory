import type { Prisma } from "@prisma/client";
import { classifyInvoiceLine } from "@/lib/deliveries/item-class";
import { findDeliveryProduct, stockLines } from "@/lib/deliveries/floor-stock";
import { LIVE_UNIT_STATUSES } from "@/lib/units/constants";

export interface OutwardReadinessResult {
  ready: boolean;
  reason?: string;
}

const DISPATCHABLE_UNIT_STATUSES = [
  "ASSEMBLED",
  "PUT_AWAY",
  "RESERVED",
  "RECEIVED",
  "RETURNED",
] as const;

const STALE_RESERVATION_DELIVERY_STATUSES = ["DELIVERED", "WALK_OUT", "CANCELLED"] as const;

/**
 * Shared outbound readiness gate used by both single (`PUT /api/deliveries/[id]`)
 * and batch (`PUT /api/deliveries/batch`) dispatch/handover routes.
 *
 * - Box-piece scans require Manager approval (`deliveries.approve` -> `boxPieceApprovedAt`)
 *   AND packing/serial verification (`serialVerifiedAt`).
 * - Assembled scans (excluding `nonAssemblable` pre-built stock) require a passed 6-Point
 *   Final QC (`lastFinalQcAt`), bound either globally or to this delivery (`lastFinalQcDeliveryId`).
 * - Serialized bicycle lines (`BICYCLE` class or SKUs with live serialized units) can NEVER bypass
 *   unit barcode scanning via `QTY:` non-serial quantity checks or zero-scan handovers.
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
          productId: true,
          sku: true,
          quantity: true,
          scannedSerial: true,
          isBoxPiece: true,
          unit: {
            select: {
              id: true,
              unitCode: true,
              status: true,
              unitCondition: true,
              assembledAt: true,
              nonAssemblable: true,
              reservedForDeliveryId: true,
              reservedForDelivery: { select: { invoiceNo: true, status: true } },
              lastFinalQcAt: true,
              lastFinalQcDeliveryId: true,
              assemblyTasks: {
                where: { status: { in: ["IN_PROGRESS", "ON_HOLD"] } },
                select: { activityType: true, status: true },
                take: 1,
              },
              transferItems: {
                where: { transferOrder: { status: "IN_TRANSIT" } },
                select: { transferOrder: { select: { orderNo: true } } },
                take: 1,
              },
            },
          },
        },
      },
    },
  });

  if (!delivery) {
    return { ready: false, reason: "Delivery not found" };
  }

  const anyBoxPieceScan =
    delivery.hasBoxPiece || delivery.unitScans.some((s) => s.isBoxPiece);

  if (anyBoxPieceScan) {
    if (!delivery.serialVerifiedAt) {
      return {
        ready: false,
        reason: `Invoice ${delivery.invoiceNo} includes Box-Piece carton(s) and requires barcode verification first.`,
      };
    }
    if (!delivery.boxPieceApprovedAt) {
      return {
        ready: false,
        reason: `Invoice ${delivery.invoiceNo} is marked Box-Piece and requires Manager approval before dispatch or handover.`,
      };
    }
  }

  // Verify every serialized / bicycle line on the invoice has real physical unit scans (not QTY: bypasses)
  if (delivery.warehouseId) {
    for (const line of stockLines(delivery.lineItems)) {
      const cls = classifyInvoiceLine({ name: line.name, sku: line.sku });
      const prod = await findDeliveryProduct(tx, line.sku);
      if (!prod) continue;

      const liveUnitCount = await tx.inventoryUnit.count({
        where: {
          productId: prod.id,
          warehouseId: delivery.warehouseId,
          status: { in: LIVE_UNIT_STATUSES },
        },
      });
      const mustHaveUnitScan = cls.itemClass === "BICYCLE" || liveUnitCount > 0;
      if (!mustHaveUnitScan) continue;

      const realScannedUnitsForProd = delivery.unitScans.filter(
        (s) => s.productId === prod.id && s.unitId !== null && !s.scannedSerial.startsWith("QTY:")
      );
      if (realScannedUnitsForProd.length < line.quantity) {
        return {
          ready: false,
          reason: `Invoice ${delivery.invoiceNo} requires scanning ${line.quantity} physical bicycle barcode(s) for ${line.name} (${line.sku}) — ${realScannedUnitsForProd.length} scanned.`,
        };
      }
    }
  }

  if (delivery.unitScans.length === 0) {
    return { ready: true };
  }

  if (!delivery.serialVerifiedAt) {
    return {
      ready: false,
      reason: `Invoice ${delivery.invoiceNo} packing/serial barcode verification is incomplete.`,
    };
  }

  for (const scan of delivery.unitScans) {
    const u = scan.unit;
    if (!u) continue;

    const activeTransit = u.transferItems[0]?.transferOrder;
    if (activeTransit || u.status === "TRANSFERRED") {
      return {
        ready: false,
        reason: `Cycle ${u.unitCode} is currently in transit${
          activeTransit ? ` on ${activeTransit.orderNo}` : ""
        } and cannot be handed over until received.`,
      };
    }

    const openBenchTask = u.assemblyTasks[0];
    if (openBenchTask || u.status === "IN_ASSEMBLY") {
      return {
        ready: false,
        reason: `Cycle ${u.unitCode} still has an active workshop task (${
          openBenchTask?.activityType ?? "ASSEMBLY"
        }). Complete it in Assembly first.`,
      };
    }

    if (u.status === "DAMAGED" || u.unitCondition !== "SELL") {
      return {
        ready: false,
        reason: `Cycle ${u.unitCode} is marked ${
          u.status === "DAMAGED" ? "DAMAGED" : u.unitCondition
        } (non-sellable) and cannot be dispatched.`,
      };
    }

    if (!(DISPATCHABLE_UNIT_STATUSES as readonly string[]).includes(u.status)) {
      return {
        ready: false,
        reason: `Cycle ${u.unitCode} is in ${u.status} state and cannot be dispatched.`,
      };
    }

    if (u.reservedForDeliveryId && u.reservedForDeliveryId !== delivery.id) {
      const otherStatus = u.reservedForDelivery?.status;
      if (
        !otherStatus ||
        !(STALE_RESERVATION_DELIVERY_STATUSES as readonly string[]).includes(otherStatus)
      ) {
        return {
          ready: false,
          reason: `Cycle ${u.unitCode} is reserved for another order${
            u.reservedForDelivery?.invoiceNo ? ` (${u.reservedForDelivery.invoiceNo})` : ""
          }.`,
        };
      }
    }

    // Assembled handovers (unless Box-Piece or non-assemblable stock) MUST hold a passed 6-point Final QC
    if (!scan.isBoxPiece && !u.nonAssemblable) {
      if (!u.assembledAt && u.status !== "ASSEMBLED") {
        return {
          ready: false,
          reason: `Cycle ${u.unitCode} is still unassembled (in box). Complete Assembly & Final QC first, or mark it as a Box-Piece sale with Manager approval.`,
        };
      }
      if (!u.lastFinalQcAt) {
        return {
          ready: false,
          reason: `Cycle ${u.unitCode} has not passed Final QC (6-point safety check) required for customer delivery.`,
        };
      }
      if (u.lastFinalQcDeliveryId && u.lastFinalQcDeliveryId !== delivery.id) {
        return {
          ready: false,
          reason: `Cycle ${u.unitCode} Final QC was completed for a different order and must be re-verified for ${delivery.invoiceNo}.`,
        };
      }
    }
  }

  return { ready: true };
}

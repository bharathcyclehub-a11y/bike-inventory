export const dynamic = "force-dynamic";

export const runtime = "nodejs";
// nodejs, explicitly: this route reaches SMTP (a raw socket on 587) and the FCM JWT signer
// (node crypto) through notify(). Neither works on the edge runtime, and the failure there
// is not self-explanatory. Node is the default today; this stops a later change from
// silently breaking sends. See the notifications plan, Part C and D.1.
import { NextRequest, after } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { deliveryUpdateSchema } from "@/lib/validations";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { maybeNotifyBelowReorder, type ReorderCrossing } from "@/lib/notify/stock";
import {
  holdDeliveryStock,
  releaseDeliveryStock,
  deductDeliveryFromFloor,
  floorShortForDispatch,
  shortRefusalMessage,
  FloorShortError,
  isDummy,
  type ShortLine,
} from "@/lib/deliveries/floor-stock";
import { notifyTransferNeeded } from "@/lib/deliveries/transfer-needed";
import { assertDeliveryOutwardReady } from "@/lib/deliveries/qc-gate";
import {
  APPROVAL_GATED_STATUSES,
  approvalRefusal,
  isDeliveryApproved,
} from "@/lib/approvals/actions/delivery";
import {
  slotRefusal,
  SLOT_REFUSAL_MESSAGE,
  istDayBounds,
  isDateString,
  toISTDateString,
} from "@/lib/deliveries/slots";
import { toPlus91, samePhone } from "@/lib/phone";
import { zoneColumns, zoneFromOutstation } from "@/lib/deliveries/zone";
import { deliveryPayment } from "@/lib/deliveries/payment";
import { createLogger } from "@/lib/logger";
import { LIVE_UNIT_STATUSES, sellDeliveryUnits } from "@/lib/units";
import { stockLines, findDeliveryProduct } from "@/lib/deliveries/floor-stock";

const log = createLogger("deliveries:api");

const DUMMY_MESSAGE = "Dummy delivery: no warehouse matched this invoice number. No actions are allowed.";

/** Statuses whose `scheduledDate` does not take one of the day's slots (same rule as slots.ts). */
const SLOTLESS_STATUSES = ["PREBOOKED", "WALK_OUT"];

/** The IST calendar day ("YYYY-MM-DD") a staff date means, or null when it is not a date. */
function staffDateToISTDay(value: string): string | null {
  if (isDateString(value)) {
    const probe = new Date(`${value}T00:00:00+05:30`);
    return Number.isNaN(probe.getTime()) || toISTDateString(probe) !== value ? null : value;
  }
  const moment = new Date(value);
  return Number.isNaN(moment.getTime()) ? null : toISTDateString(moment);
}

const DELIVERY_INCLUDE = {
  verifiedBy: { select: { name: true } },
  warehouse: { select: { id: true, name: true, kind: true } },
  customer: { select: { id: true, name: true, phone: true } },
  unitScans: {
    include: { fromBin: { select: { code: true } } },
    orderBy: { scannedAt: "asc" as const },
  },
} as const;

/** `Delivery.zohoBalance` as a JSON number — a Prisma Decimal would otherwise serialise as a string. */
function decimalToNumber(v: { toString(): string } | null): number | null {
  if (v === null) return null;
  const n = Number(v.toString());
  return Number.isFinite(n) ? n : null;
}

/** The receivables row for an invoice, or null. A failed lookup is logged and treated as absent. */
async function receivableFor(deliveryId: string, invoiceNo: string) {
  try {
    return await prisma.customerInvoice.findFirst({
      where: { invoiceNo },
      select: { amount: true, paidAmount: true, status: true },
    });
  } catch (err) {
    log.warn("payment lookup failed", {
      deliveryId,
      invoiceNo,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/** A refusal thrown inside the transaction that carries its own HTTP status (404, 409). */
class DeliveryActionError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "DeliveryActionError";
    this.status = status;
  }
}

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  let deliveryId: string | undefined;
  try {
    await requireFeature("deliveries", "view");
    const { id } = await params;
    deliveryId = id;

    const delivery = await prisma.delivery.findUnique({
      where: { id },
      include: DELIVERY_INCLUDE,
    });

    if (!delivery) return errorResponse("Delivery not found", 404);

    // Check payment status from receivables. `paymentStatus` is the older shape
    // (handover-checklist.tsx still reads it); `payment` is the summary card's (A31): the
    // receivables row first, else Zoho's snapshot from import, else null ("not available").
    // One lookup feeds both. Payment is a nice-to-have on the detail screen: a failed lookup is
    // logged inside receivableFor, the delivery still loads, and `payment` falls back to the
    // Zoho snapshot rather than losing both.
    const invoice = await receivableFor(id, delivery.invoiceNo);
    let paymentStatus: { hasPending: boolean; balance: number; paidAmount: number; totalAmount: number } | null = null;
    if (invoice) {
      const balance = invoice.amount - invoice.paidAmount;
      paymentStatus = {
        hasPending: balance > 0,
        balance,
        paidAmount: invoice.paidAmount,
        totalAmount: invoice.amount,
      };
    }
    const payment = deliveryPayment(delivery, invoice);

    return successResponse({
      ...delivery,
      zohoBalance: decimalToNumber(delivery.zohoBalance),
      isDummy: isDummy(delivery),
      // Plan 1709, R26a: derived, never stored. A return after an approval revokes it, so the
      // screen must not read `approvedAt` on its own — the comparison lives in one place.
      approved: isDeliveryApproved(delivery),
      paymentStatus,
      payment,
    });
  } catch (error) {
    if (error instanceof AuthError) {
      log.warn("delivery fetch refused", { deliveryId, status: error.status });
      return errorResponse(error.message, error.status);
    }
    log.error("delivery fetch failed", {
      deliveryId,
      error: error instanceof Error ? error.message : String(error),
    });
    return errorResponse(error instanceof Error ? error.message : "Failed to fetch delivery", 500);
  }
}

export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  let deliveryId: string | undefined;

  // Plan 1709, R14: a shortage tells every holder of `transfers.create`. These three live OUTSIDE
  // the try because a REFUSED handover or dispatch rolls the transaction back and is reported
  // from the catch — and the shortage is a real fact whether the status change stood or not.
  let notifyShort: ShortLine[] = [];
  let userId: string | undefined;
  const deliveryRef = { id: "", invoiceNo: "", warehouse: null as { name: string } | null };

  try {
    const user = await requireFeature("deliveries", "edit");
    userId = user.id;
    const { id } = await params;
    deliveryId = id;
    const body = await req.json();
    const data = deliveryUpdateSchema.parse(body);

    const preCheck = await prisma.delivery.findUnique({ where: { id }, select: { id: true } });
    if (!preCheck) return errorResponse("Delivery not found", 404);

    // §F.0: filled INSIDE the transaction (only the DELIVERED / WALK_OUT deduction below moves
    // currentStock down), sent AFTER it commits. Hold and release touch reservedQuantity
    // only and cannot cross the reorder line.
    const crossings: ReorderCrossing[] = [];

    // Lines a SCHEDULED / PACKED move could not hold (A26, A37). The move is still accepted.
    let stockShort: ShortLine[] = [];
    deliveryRef.id = id;

    // Set when a staff phone edit dropped the saved customer; logged once the write commits.
    let unlinkedCustomerId: string | null = null;

    const result = await prisma.$transaction(async (tx) => {
      // Lock the delivery row so concurrent Walk-Out / BLR Van / Courier clicks cannot double-deduct.
      await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Delivery" WHERE "id" = ${id} FOR UPDATE`);
      // Re-read inside transaction to prevent race conditions
      const existing = await tx.delivery.findUnique({
        where: { id },
        include: { warehouse: { select: { name: true, kind: true } } },
      });
      if (!existing) throw new DeliveryActionError("Delivery not found", 404);
      deliveryRef.invoiceNo = existing.invoiceNo;
      deliveryRef.warehouse = existing.warehouse;

      // A Dummy (no floor warehouse matched the invoice prefix) takes no action at all (A41b,
      // A41c, T2). DELETE is the only exception and lives in its own handler.
      const changesSomething = Object.values(data).some((v) => v !== undefined);
      if (isDummy(existing) && changesSomething) {
        throw new DeliveryActionError(DUMMY_MESSAGE, 409);
      }

      const updateData: Record<string, unknown> = {};

      // Phones are written `+91-XXXXXXXXXX` (A12b, B3 — a row converts when it is touched);
      // an empty string clears the column.
      let customerId = existing.customerId;
      if (data.customerPhone !== undefined) {
        const phone = toPlus91(data.customerPhone);
        updateData.customerPhone = phone;
        // The saved customer is identified by this number. A different number means it no longer
        // matches, so the link is dropped and staff must Save the customer again (A6).
        if (existing.customerId && !samePhone(existing.customerPhone, phone)) {
          updateData.customerId = null;
          customerId = null;
          unlinkedCustomerId = existing.customerId;
        }
      }
      if (data.alternatePhone !== undefined) updateData.alternatePhone = toPlus91(data.alternatePhone);

      // Status transition guards (inside transaction for atomicity)
      if (data.status) {
        // Plan 0312 (R8): SCHEDULED -> DELIVERED removed so BLR Local cannot bypass
        // OUT_FOR_DELIVERY (`deliveries.approve` + floor stock + serial scan verification).
        const VALID: Record<string, string[]> = {
          PENDING: ["VERIFIED", "WALK_OUT", "SCHEDULED", "FLAGGED", "PREBOOKED"],
          VERIFIED: ["WALK_OUT", "SCHEDULED", "PACKED"],
          SCHEDULED: ["OUT_FOR_DELIVERY", "VERIFIED", "PACKED"],
          PACKED: ["SHIPPED", "VERIFIED"],
          SHIPPED: ["IN_TRANSIT"],
          IN_TRANSIT: ["DELIVERED"],
          OUT_FOR_DELIVERY: ["DELIVERED"],
          FLAGGED: ["PENDING"],
          PREBOOKED: ["VERIFIED"],
          DELIVERED: [],
          WALK_OUT: [],
        };
        const allowed = VALID[existing.status] || [];
        if (!allowed.includes(data.status)) {
          throw new Error(`Cannot change from ${existing.status} to ${data.status}`);
        }

        // Schedule and Walk-out require the saved customer (A5, A6) — Delivery.customerId, set by
        // Save Contact (`POST /api/deliveries/[id]/customer`), not merely a phone on the row.
        if ((data.status === "SCHEDULED" || data.status === "WALK_OUT") && !customerId) {
          throw new DeliveryActionError("Save the customer first.", 409);
        }

        // SHIPPED requires tracking number for outstation deliveries
        const outstation = existing.deliveryZone === "OUTSTATION" || existing.isOutstation;
        if (data.status === "SHIPPED" && outstation && !existing.courierTrackingNo && !data.courierTrackingNo) {
          throw new Error("Tracking number is required for outstation shipments before marking as Shipped");
        }

        // 0. STORE-ONLY DISPATCH (Q7): Godown stock must be transferred to a Floor store first.
        if (
          ["OUT_FOR_DELIVERY", "SHIPPED", "WALK_OUT"].includes(data.status) &&
          existing.warehouse?.kind === "GODOWN"
        ) {
          log.warn("direct godown dispatch refused", {
            deliveryId: existing.id,
            invoiceNo: existing.invoiceNo,
            warehouse: existing.warehouse.name,
            targetStatus: data.status,
          });
          throw new DeliveryActionError(
            `Direct godown dispatch is not allowed (${existing.warehouse.name}). Transfer stock to a store first.`,
            409
          );
        }

        // ─── Plan 1709: the two gates before an outward leaves the building ────────────────
        //
        // 1. APPROVAL (R26a, Q16). OUT_FOR_DELIVERY and SHIPPED need an approval that has not
        //    since been returned. A WALK_OUT needs none — the customer is standing there — and a
        //    Dummy never reaches here, having been refused above (Q37).
        if (APPROVAL_GATED_STATUSES.includes(data.status) && !isDeliveryApproved(existing)) {
          log.warn("dispatch refused: not approved", {
            deliveryId: existing.id,
            invoiceNo: existing.invoiceNo,
            status: data.status,
          });
          throw new DeliveryActionError(approvalRefusal(existing), 409);
        }

        // 2. STOCK (R13 + R8): Both OUT_FOR_DELIVERY and SHIPPED verify floor stock coverage.
        if (data.status === "OUT_FOR_DELIVERY" || data.status === "SHIPPED") {
          const short = await floorShortForDispatch(tx, existing);
          if (short.length > 0) {
            notifyShort = short;
            throw new DeliveryActionError(
              shortRefusalMessage(short, existing.warehouse?.name ?? "the floor warehouse"),
              409
            );
          }
        }

        // 3. BARCODE SCAN VERIFICATION (Plan 0312, R3–R5):
        // Before a cycle leaves the building (WALK_OUT, OUT_FOR_DELIVERY, or SHIPPED),
        // if live serialized InventoryUnits exist on the floor for this order's SKUs, require
        // scanning the physical cycle barcode(s) via ScanHandoverCard (`serialVerifiedAt`).
        if (
          ["PACKED", "WALK_OUT", "OUT_FOR_DELIVERY", "SHIPPED"].includes(data.status) &&
          !existing.serialVerifiedAt &&
          existing.warehouseId
        ) {
          let requiresScanCount = 0;
          for (const line of stockLines(existing.lineItems)) {
            const prod = await findDeliveryProduct(tx, line.sku);
            if (!prod) continue;
            const liveUnitCount = await tx.inventoryUnit.count({
              where: {
                productId: prod.id,
                warehouseId: existing.warehouseId,
                status: { in: LIVE_UNIT_STATUSES },
              },
            });
            if (liveUnitCount > 0) requiresScanCount += line.quantity;
          }
          if (requiresScanCount > 0) {
            throw new DeliveryActionError(
              "Scan the cycle barcode(s) in Pick & Handover Verification first to confirm serial number & Assembled / Box-Piece status.",
              409
            );
          }
        }

        if (["PACKED", "WALK_OUT", "OUT_FOR_DELIVERY", "SHIPPED"].includes(data.status)) {
          const qcGate = await assertDeliveryOutwardReady(tx, id);
          if (!qcGate.ready) {
            throw new DeliveryActionError(qcGate.reason ?? "Final QC or Manager Box-Piece approval required before packing/dispatch", 409);
          }
        }
      }

      // Copy simple fields (phones are handled above)
      if (data.customerAddress !== undefined) updateData.customerAddress = data.customerAddress;
      if (data.customerArea !== undefined) updateData.customerArea = data.customerArea;
      if (data.customerPincode !== undefined) updateData.customerPincode = data.customerPincode;
      if (data.deliveryNotes !== undefined) updateData.deliveryNotes = data.deliveryNotes;
      if (data.notes !== undefined) updateData.notes = data.notes;

      // Staff date (A28, A36, T9). null clears it — staff may schedule without a date. A date is
      // stored as the start of its IST day and must pass the same 10-per-day slot rule as the
      // customer's calendar. Keeping the delivery's current day is never refused (it already
      // holds that slot, and a past day would otherwise block every later edit). A delivery whose
      // status takes no slot (PREBOOKED, WALK_OUT) is not counted, so it is not checked either.
      if (data.scheduledDate === null) {
        updateData.scheduledDate = null;
      } else if (data.scheduledDate !== undefined) {
        const day = staffDateToISTDay(data.scheduledDate);
        if (!day) throw new DeliveryActionError("Enter a valid delivery date.", 400);
        const currentDay = existing.scheduledDate ? toISTDateString(existing.scheduledDate) : null;
        const effectiveStatus = data.status ?? existing.status;
        if (day !== currentDay && !SLOTLESS_STATUSES.includes(effectiveStatus)) {
          const refusal = await slotRefusal(tx, day, existing.id);
          if (refusal) {
            log.warn("staff date refused", {
              deliveryId: existing.id,
              invoiceNo: existing.invoiceNo,
              day,
              refusal,
            });
            throw new DeliveryActionError(SLOT_REFUSAL_MESSAGE[refusal], 409);
          }
        }
        updateData.scheduledDate = istDayBounds(day).start;
      }

      // Zone (A22, T6): `deliveryZone` and `isOutstation` are always written together. The
      // three-state `deliveryZone` wins; a body carrying only the legacy boolean still sets a zone.
      if (data.deliveryZone !== undefined) {
        Object.assign(updateData, zoneColumns(data.deliveryZone));
      } else if (data.isOutstation !== undefined) {
        Object.assign(updateData, zoneColumns(zoneFromOutstation(data.isOutstation)));
      }

      // Courier fields
      if (data.courierName !== undefined) updateData.courierName = data.courierName;
      if (data.courierTrackingNo !== undefined) updateData.courierTrackingNo = data.courierTrackingNo;
      if (data.courierTrackingLink !== undefined) updateData.courierTrackingLink = data.courierTrackingLink;
      if (data.courierCost !== undefined) updateData.courierCost = data.courierCost;
      if (data.vehicleNo !== undefined) updateData.vehicleNo = data.vehicleNo;
      if (data.reversePickup !== undefined) updateData.reversePickup = data.reversePickup;
      if (data.invoiceType !== undefined) updateData.invoiceType = data.invoiceType;
      if (data.mapsLink !== undefined) updateData.mapsLink = data.mapsLink;

      // WhatsApp tracking flags
      if (data.whatsAppScheduledSent !== undefined) updateData.whatsAppScheduledSent = data.whatsAppScheduledSent;
      if (data.whatsAppDispatchedSent !== undefined) updateData.whatsAppDispatchedSent = data.whatsAppDispatchedSent;
      if (data.whatsAppDeliveredSent !== undefined) updateData.whatsAppDeliveredSent = data.whatsAppDeliveredSent;

      if (data.status) {
        updateData.status = data.status;

        if (data.status === "VERIFIED") {
          updateData.verifiedAt = new Date();
          updateData.verifiedById = user.id;
        }

        if (data.status === "OUT_FOR_DELIVERY" || data.status === "SHIPPED") {
          updateData.dispatchedAt = new Date();
        }

        if (data.status === "FLAGGED") {
          updateData.flagReason = data.flagReason || "No reason provided";
          updateData.flaggedAt = new Date();
        }

        // Resolve flag
        if (data.status === "PENDING" && existing.status === "FLAGGED") {
          updateData.flagResolvedAt = new Date();
          updateData.flagResolvedBy = user.id;
        }

        // HOLD stock on SCHEDULED or PACKED, on the matched floor (A46). Never fails on a
        // shortage (A26, A37): all-or-nothing (T5), the move is accepted and the short lines go
        // back to the screen. holdDeliveryStock writes `stockReservedAt` itself when it holds,
        // so updateData must NOT carry that key here or it would overwrite the fresh value.
        if (data.status === "SCHEDULED" || data.status === "PACKED") {
          const hold = await holdDeliveryStock(tx, existing);
          if (!hold.held) {
            stockShort = hold.short;
            // R14: tell the people who can move stock. Sent after this transaction commits.
            notifyShort = hold.short;
            log.warn("hold short — status accepted without a hold", {
              deliveryId: existing.id,
              invoiceNo: existing.invoiceNo,
              warehouseId: existing.warehouseId,
              lines: hold.short.length,
            });
          }
        }

        // DEDUCT stock on DELIVERED or WALK_OUT (final handover), from the floor only (A40).
        if (data.status === "DELIVERED" || data.status === "WALK_OUT") {
          updateData.deliveredAt = new Date();
          updateData.stockReservedAt = null;

          // Idempotency: skip if already deducted
          const alreadyDeducted = await tx.inventoryTransaction.findFirst({
            where: { referenceNo: existing.invoiceNo, type: "OUTWARD" },
            select: { id: true },
          });

          if (alreadyDeducted) {
            // The stock already left; a hold still counted on the floor would never be given
            // back once stockReservedAt is cleared below. Also ensure any still-live scanned
            // units are retired as SOLD so retries never leave bikes stuck in inventory.
            await releaseDeliveryStock(tx, existing);
            const stillLiveScans = await tx.deliveryUnitScan.findMany({
              where: {
                deliveryId: existing.id,
                unitId: { not: null },
                unit: { status: { in: LIVE_UNIT_STATUSES } },
              },
              select: { productId: true, quantity: true },
            });
            if (stillLiveScans.length > 0) {
              const byProd = new Map<string, number>();
              for (const s of stillLiveScans) {
                byProd.set(s.productId, (byProd.get(s.productId) ?? 0) + s.quantity);
              }
              await sellDeliveryUnits(
                tx,
                existing,
                [...byProd.entries()].map(([productId, quantity]) => ({ productId, quantity })),
                user.id
              );
            }
            log.warn("handover: OUTWARD already recorded, deduction skipped", {
              deliveryId: existing.id,
              invoiceNo: existing.invoiceNo,
              reconciledLiveUnits: stillLiveScans.length,
            });
          } else {
            // Refuses (plain Error → 400) when the floor is short (A40b); the transaction rolls back.
            const moved = await deductDeliveryFromFloor(
              tx,
              existing,
              existing.warehouse?.name ?? "the floor warehouse"
            );
            for (const line of moved) {
              // Collect only (§F.0); sent after commit.
              crossings.push({
                productId: line.productId,
                previousStock: line.previousStock,
                newStock: line.newStock,
              });
              await tx.inventoryTransaction.create({
                data: {
                  type: "OUTWARD",
                  productId: line.productId,
                  quantity: line.quantity,
                  previousStock: line.previousStock,
                  newStock: line.newStock,
                  referenceNo: existing.invoiceNo,
                  notes: `[ZOHO][VERIFIED] Customer: ${existing.customerName} | Invoice: ${existing.invoiceNo} | ${line.name} x${line.quantity}`,
                  userId: user.id,
                },
              });
            }
            // Plan 0312 (R5, R6): retire exact scanned units, stamp soldAsBoxPiece & BinMovementLog.
            await sellDeliveryUnits(tx, existing, moved, user.id);
          }
        }

        // RELEASE the hold on rollback (SCHEDULED/PACKED → VERIFIED)
        if (data.status === "VERIFIED" && existing.stockReservedAt) {
          await releaseDeliveryStock(tx, existing);
          updateData.stockReservedAt = null;
        }
      }

      return tx.delivery.update({
        where: { id },
        data: updateData,
        include: DELIVERY_INCLUDE,
      });
    });

    // §F.0: committed. Sent after the response has gone out; empty unless this PUT deducted
    // stock, and nothing is sent if the transaction threw.
    after(() => maybeNotifyBelowReorder(crossings));

    // R14: the floor could not hold this outward, but the status change stood. Everyone holding
    // `transfers.create` is told, minus the person who just saw it on screen.
    if (notifyShort.length > 0) {
      const short = notifyShort;
      after(() => notifyTransferNeeded({ ...deliveryRef, invoiceNo: result.invoiceNo, warehouse: result.warehouse }, short, user.id));
    }

    if (unlinkedCustomerId) {
      log.warn("customer phone changed — saved customer unlinked", {
        deliveryId: result.id,
        invoiceNo: result.invoiceNo,
        customerId: unlinkedCustomerId,
      });
    }

    log.info("delivery updated", {
      deliveryId: result.id,
      invoiceNo: result.invoiceNo,
      status: data.status ?? null,
      zone: result.deliveryZone,
      stockShortLines: stockShort.length,
      outwardLines: crossings.length,
    });

    const payment = deliveryPayment(result, await receivableFor(result.id, result.invoiceNo));

    return successResponse({
      ...result,
      zohoBalance: decimalToNumber(result.zohoBalance),
      isDummy: isDummy(result),
      stockShort,
      payment,
    });
  } catch (error) {
    // R14: a REFUSED handover or dispatch rolled the transaction back, but the shortage it found
    // is real — the stock is not on the floor. Raise the transfer push from here, once the
    // rollback is done. `after()` is safe on the error path too: it runs after the response.
    const refusalShort = error instanceof FloorShortError ? error.short : notifyShort;
    if (refusalShort.length > 0 && deliveryRef.invoiceNo) {
      after(() => notifyTransferNeeded(deliveryRef, refusalShort, userId));
    }

    if (error instanceof AuthError) {
      log.warn("delivery update refused", { deliveryId, status: error.status });
      return errorResponse(error.message, error.status);
    }
    if (error instanceof DeliveryActionError) {
      log.warn("delivery update refused", { deliveryId, status: error.status, reason: error.message });
      return errorResponse(error.message, error.status);
    }
    log.warn("delivery update failed", {
      deliveryId,
      reason: error instanceof Error ? error.message : String(error),
    });
    return errorResponse(error instanceof Error ? error.message : "Failed to update delivery", 400);
  }
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  let deliveryId: string | undefined;
  try {
    await requireFeature("deliveries", "delete");
    const { id } = await params;
    deliveryId = id;

    const delivery = await prisma.delivery.findUnique({ where: { id }, select: { status: true } });
    if (!delivery) return errorResponse("Delivery not found", 404);

    const blockedStatuses = ["SHIPPED", "IN_TRANSIT", "OUT_FOR_DELIVERY", "DELIVERED", "WALK_OUT"];
    if (blockedStatuses.includes(delivery.status)) {
      return errorResponse(`Cannot delete a delivery in ${delivery.status} status`, 400);
    }

    // Allowed on a Dummy (T2) so duplicates such as INVOICE-003951 can be cleared.
    const deleted = await prisma.$transaction(async (tx) => {
      const existing = await tx.delivery.findUnique({ where: { id } });
      if (!existing) throw new DeliveryActionError("Delivery not found", 404);
      if (blockedStatuses.includes(existing.status)) {
        throw new DeliveryActionError(`Cannot delete a delivery in ${existing.status} status`, 400);
      }

      // Give back the floor hold, if any. No-op when nothing is held or on a Dummy.
      await releaseDeliveryStock(tx, existing);

      // Plan 1709, R16/R21: and the physical units a ★ held for it. `reservedForDeliveryId` is
      // SetNull, so the delete would clear the column anyway — but `reservedAt` would be left
      // behind, and a unit reading "held since Tuesday, for nobody" is a lie the Awaiting list
      // would show. Clearing both here keeps the pair honest.
      const { count: unheld } = await tx.inventoryUnit.updateMany({
        where: { reservedForDeliveryId: id },
        data: { reservedForDeliveryId: null, reservedAt: null },
      });

      await tx.delivery.delete({ where: { id } });
      return { invoiceNo: existing.invoiceNo, unheld };
    });

    log.info("delivery deleted", {
      deliveryId: id,
      invoiceNo: deleted.invoiceNo,
      unitsReleased: deleted.unheld,
    });
    return successResponse({ deleted: true });
  } catch (error) {
    if (error instanceof AuthError) {
      log.warn("delivery delete refused", { deliveryId, status: error.status });
      return errorResponse(error.message, error.status);
    }
    if (error instanceof DeliveryActionError) {
      log.warn("delivery delete refused", { deliveryId, status: error.status, reason: error.message });
      return errorResponse(error.message, error.status);
    }
    log.error("delivery delete failed", {
      deliveryId,
      error: error instanceof Error ? error.message : String(error),
    });
    return errorResponse(error instanceof Error ? error.message : "Failed to delete delivery", 400);
  }
}

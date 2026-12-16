export const dynamic = "force-dynamic";

export const runtime = "nodejs";
// nodejs, explicitly: receiving the last line finishes the shipment, which reaches SMTP and
// the FCM JWT signer through notify(), and Zoho Books through createBill(). None of that
// works on the edge runtime, and the failure there is not self-explanatory.

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { userCan } from "@/lib/rbac";
import { resolveWarehouse, primaryFloorWarehouse } from "@/lib/warehouses";
import { adjustWarehouseQty, deductAnywhere } from "@/lib/stock-location";
import { inboundReceiveLineSchema, inboundCategorySchema } from "@/lib/validations";
import { BinMoveRefused, createUnits, placeUnitsInBin, retireUnits, syncBinStock } from "@/lib/units";
import { reconcileWarehouseReservations } from "@/lib/deliveries/floor-stock";
import { assertRuleBin, RuleBinLocked } from "@/lib/inbound/rule-bin";
import { isProductBicycleCycle } from "@/lib/inward/serials";
import { recordApprovalEvent } from "@/lib/approvals/events";
import { getInboundApprovalPolicyView } from "@/lib/approvals/actions/inbound";
import { canAccessWarehouse, getUserSiteScope } from "@/lib/site-scope";
import { logActivity } from "@/lib/activity-log";
import { finaliseDelivered, scheduleDeliveredSideEffects } from "@/lib/inbound/complete-shipment";
import { createLogger } from "@/lib/logger";

const log = createLogger("inbound:detail");

// GET: Shipment detail
export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await requireFeature("inbound", "view");
    const { id } = await params;

    const shipment = await prisma.inboundShipment.findUnique({
      where: { id },
      include: {
        brand: { select: { name: true } },
        vendor: { select: { id: true, name: true } },
        warehouse: { select: { id: true, name: true, code: true, storeId: true } },
        // The receiving gate: no line can be received until this is set (R3). `parent` so the
        // picker and the header can show "Spare Parts › Tyres" rather than a bare leaf name.
        category: { select: { id: true, name: true, parent: { select: { name: true } } } },
        createdBy: { select: { id: true, name: true, role: { select: { name: true } } } },
        approvedBy: { select: { id: true, name: true, role: { select: { name: true } } } },
        rejectedBy: { select: { id: true, name: true } },
        deliveredBy: { select: { name: true } },
        putawayBy: { select: { name: true } },
        lineItems: {
          include: {
            product: {
              select: {
                id: true,
                name: true,
                sku: true,
                packingType: true,
                cyclesPerBox: true,
                brandId: true,
                brand: { select: { id: true, name: true } },
                categoryId: true,
                category: { select: { id: true, name: true } },
              },
            },
            bin: { select: { id: true, code: true, name: true, location: true } },
            preBooking: { select: { id: true, customerName: true, status: true } },
          },
          orderBy: { id: "asc" },
        },
        inventoryUnits: {
          where: { status: { notIn: ["LOST", "RESET"] } },
          select: {
            id: true,
            unitCode: true,
            status: true,
            binId: true,
            bin: { select: { id: true, code: true, name: true } },
            inboundLineItemId: true,
            productId: true,
            product: { select: { id: true, name: true, sku: true } },
            nonAssemblable: true,
          },
          orderBy: { unitCode: "asc" },
        },
        vendorBill: { select: { vendorId: true } },
        preBookings: {
          select: { id: true, customerName: true, customerPhone: true, status: true, productName: true },
        },
      },
    });

    if (!shipment) return errorResponse("Not found", 404);

    const approvalPolicy = await getInboundApprovalPolicyView({
      shipmentId: shipment.id,
      viewerId: user.id,
      createdById: shipment.createdById,
      createdByName: shipment.createdBy.name,
      createdByRoleName: shipment.createdBy.role?.name ?? null,
      approvedAt: shipment.approvedAt,
      rejectedAt: shipment.rejectedAt,
    });

    return successResponse({
      ...shipment,
      approvalPolicy,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed", 500);
  }
}

// PUT: Update shipment (mark line items delivered, update notes)
export async function PUT(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await requireFeature("inbound", "edit");
    const { id } = await params;
    const body = await req.json();

    const existing = await prisma.inboundShipment.findUnique({ where: { id } });
    if (!existing) return errorResponse("Not found", 404);

    // ─── AUTHORIZED INWARD PACKING OVERRIDE (THIS SHIPMENT ONLY, UNLESS MASTER OPTED) ────
    if (typeof body.confirmPackingLineId === "string" && body.confirmPackingLineId.trim()) {
      const canConfirmPacking = await userCan(user.id, "inbound", "approve");
      if (!canConfirmPacking) {
        return errorResponse(
          "Only authorized supervisors (inbound.approve) can confirm actual inward packaging overrides.",
          403
        );
      }

      const lineId = body.confirmPackingLineId.trim();
      const nextPackingType = body.packingType === "CKD" ? "CKD" : body.packingType === "SKD" ? "SKD" : null;
      const nextCyclesPerBox = body.cyclesPerBox === 2 ? 2 : body.cyclesPerBox === 1 ? 1 : null;
      const updateProductMaster = body.updateProductMaster === true;
      const note = typeof body.note === "string" ? body.note.trim().slice(0, 300) : null;

      if (!nextPackingType || !nextCyclesPerBox) {
        return errorResponse("packingType (SKD or CKD) and cyclesPerBox (1 or 2) are required.", 400);
      }

      const targetLine = await prisma.inboundLineItem.findFirst({
        where: { id: lineId, shipmentId: id },
        select: {
          id: true,
          productId: true,
          productName: true,
          sku: true,
          packingType: true,
          cyclesPerBox: true,
        },
      });
      if (!targetLine) {
        return errorResponse("Inbound line item not found in this shipment", 404);
      }

      if (updateProductMaster) {
        if (!targetLine.productId) {
          return errorResponse("Cannot update Product Master because this line is not linked to a catalog product.", 400);
        }
        const [canEditStock, canEditCatalog] = await Promise.all([
          userCan(user.id, "stock", "edit"),
          userCan(user.id, "product_catalog", "edit"),
        ]);
        if (!canEditStock && !canEditCatalog) {
          return errorResponse(
            "You are not authorized to update Product Master defaults (requires stock.edit or product_catalog.edit).",
            403
          );
        }
      }

      const result = await prisma.$transaction(async (tx) => {
        const updatedLine = await tx.inboundLineItem.update({
          where: { id: targetLine.id },
          data: {
            packingType: nextPackingType,
            cyclesPerBox: nextCyclesPerBox,
            packingConfirmedById: user.id,
            packingConfirmedByName: user.name,
            packingConfirmedAt: new Date(),
            packingOverrideNote: note || null,
          },
        });

        if (updateProductMaster && targetLine.productId) {
          await tx.product.update({
            where: { id: targetLine.productId },
            data: {
              packingType: nextPackingType,
              cyclesPerBox: nextCyclesPerBox,
            },
          });
        }

        await logActivity(tx, {
          module: "inbound",
          action: "packing_confirmed",
          entityType: "InboundShipment",
          entityId: id,
          entityRef: existing.shipmentNo,
          fromValue: targetLine.packingType ? `${targetLine.packingType} (${targetLine.cyclesPerBox ?? "?"}/box)` : "Product default",
          toValue: `${nextPackingType} (${nextCyclesPerBox}/box)`,
          details: `Confirmed inward packing for ${targetLine.productName}${updateProductMaster ? " + updated Product Master" : " (shipment only)"}${note ? ` — ${note}` : ""}`,
          userId: user.id,
          userName: user.name,
        });

        return updatedLine;
      });

      return successResponse({ lineItem: result, updatedProductMaster: updateProductMaster });
    }

    // ─── UPLOAD TRUCK / LOT ARRIVAL PHOTO ─────────────────────────────────────────────────
    if (typeof body.vehiclePhotoUrl === "string") {
      const updated = await prisma.$transaction(async (tx) => {
        const row = await tx.inboundShipment.update({
          where: { id },
          data: { vehiclePhotoUrl: body.vehiclePhotoUrl.trim() || null },
          select: { id: true, vehiclePhotoUrl: true },
        });
        await logActivity(tx, {
          module: "inbound",
          action: "updated",
          entityType: "InboundShipment",
          entityId: id,
          entityRef: existing.shipmentNo,
          details: body.vehiclePhotoUrl.trim() ? "truck/lot photo uploaded" : "truck/lot photo cleared",
          userId: user.id,
          userName: user.name,
        });
        return row;
      });
      return successResponse(updated);
    }

    // ─── SCAN ONE PRE-GENERATED BARCODE (`{CAT}-{SKU}-{N}`) ON PHYSICAL ARRIVAL ───────────
    if (typeof body.scanSerialCode === "string" && body.scanSerialCode.trim()) {
      const rawCode = body.scanSerialCode.trim();
      const binId = typeof body.binId === "string" && body.binId.trim() ? body.binId.trim() : null;

      if (existing.status === "DELIVERED") {
        return errorResponse("This shipment is already fully received", 400);
      }
      if (!existing.approvedAt) {
        return errorResponse("This shipment has not been approved yet — supervisor approval required first.", 403);
      }

      const unit = await prisma.inventoryUnit.findFirst({
        where: {
          inboundShipmentId: id,
          unitCode: { equals: rawCode, mode: "insensitive" },
        },
        include: {
          product: { select: { id: true, name: true, sku: true, currentStock: true } },
          bin: { select: { id: true, code: true, name: true } },
        },
      });
      if (!unit) {
        return errorResponse(
          `Barcode "${rawCode}" does not belong to shipment ${existing.shipmentNo}.`,
          404
        );
      }
      if (unit.status !== "EXPECTED") {
        return successResponse({
          alreadyScanned: true,
          unitCode: unit.unitCode,
          binCode: unit.bin?.code ?? null,
          shipmentDelivered: false,
        });
      }

      const lineItem =
        (unit.inboundLineItemId
          ? await prisma.inboundLineItem.findUnique({
              where: { id: unit.inboundLineItemId },
              include: {
                shipment: { include: { brand: { select: { name: true } } } },
                preBooking: true,
              },
            })
          : await prisma.inboundLineItem.findFirst({
              where: { shipmentId: id, productId: unit.productId },
              include: {
                shipment: { include: { brand: { select: { name: true } } } },
                preBooking: true,
              },
            }));

      if (!lineItem) {
        return errorResponse("Line item for that barcode could not be resolved.", 404);
      }
      if (lineItem.sku === "NON_STOCK") {
        return errorResponse("Non-stock Store Purchase Equipment items do not enter warehouse stock or bins.", 400);
      }
      if (!binId) {
        return errorResponse("Choose the destination bin before scanning.", 400);
      }

      const targetBin = await prisma.bin.findUnique({
        where: { id: binId },
        select: {
          id: true,
          code: true,
          isActive: true,
          nonAssemblable: true,
          warehouse: { select: { id: true, name: true, storeId: true, isActive: true } },
        },
      });
      if (!targetBin || !targetBin.isActive) {
        return errorResponse("That bin does not exist or is not active — pick another", 400);
      }
      if (!targetBin.warehouse.isActive) {
        return errorResponse(`${targetBin.warehouse.name} is not active — pick a bin in an active warehouse`, 400);
      }
      if (!canAccessWarehouse(getUserSiteScope(user), targetBin.warehouse)) {
        return errorResponse(
          `Cross-warehouse scan blocked: bin ${targetBin.code} belongs to ${targetBin.warehouse.name}, outside your assigned warehouse.`,
          403
        );
      }

      let ruleBinCode: string | null = null;
      const scanOutcome = await prisma.$transaction(
        async (tx) => {
          // Idempotent claim: only EXPECTED -> active transitions increment stock once
          const claim = await tx.inventoryUnit.updateMany({
            where: { id: unit.id, status: "EXPECTED" },
            data: {
              status: "RECEIVED",
              warehouseId: targetBin.warehouse.id,
              receivedAt: unit.receivedAt ?? new Date(),
            },
          });
          if (claim.count === 0) {
            return { scanned: false, alreadyScanned: true, lineCompleted: false, shipmentDelivered: false, snapshot: null };
          }

          const ruleMatch = await assertRuleBin(tx, {
            productId: unit.productId,
            warehouseId: targetBin.warehouse.id,
            shipmentBrandId: lineItem.shipment.brandId,
            shipmentCategoryId: lineItem.shipment.categoryId,
            lineItemId: lineItem.id,
            binId: targetBin.id,
          });
          if (ruleMatch) ruleBinCode = ruleMatch.bin.code;

          const currentProduct = await tx.product.findUnique({
            where: { id: unit.productId },
            select: { currentStock: true, sku: true },
          });
          const previousStock = currentProduct?.currentStock ?? 0;
          const newStock = await adjustWarehouseQty(tx, unit.productId, targetBin.warehouse.id, 1);
          await tx.product.update({ where: { id: unit.productId }, data: { binId: targetBin.id } });

          const inward = await tx.inventoryTransaction.create({
            data: {
              type: "INWARD",
              productId: unit.productId,
              quantity: 1,
              previousStock,
              newStock,
              referenceNo: lineItem.shipment.shipmentNo,
              notes: `[INWARD SCAN] ${unit.unitCode} | Bill: ${lineItem.shipment.billNo} | ${lineItem.productName} → Bin: ${targetBin.code}`,
              userId: user.id,
            },
            select: { id: true },
          });

          await placeUnitsInBin(tx, [unit.id], targetBin.id);
          await tx.inventoryUnit.update({
            where: { id: unit.id },
            data: { sourceTransactionId: inward.id },
          });

          await tx.binMovementLog.create({
            data: {
              warehouseId: targetBin.warehouse.id,
              unitId: unit.id,
              productId: unit.productId,
              quantity: 1,
              fromBinId: null,
              toBinId: targetBin.id,
              reason: ruleMatch
                ? `Inward scan — home bin rule (${ruleMatch.label})`
                : `Inward arrival scan (${unit.unitCode})`,
              movedById: user.id,
            },
          });

          const scannedCount = await tx.inventoryUnit.count({
            where: {
              inboundLineItemId: lineItem.id,
              status: { notIn: ["EXPECTED", "LOST", "RESET"] },
            },
          });
          const lineCompleted = scannedCount >= lineItem.quantity;

          await tx.inboundLineItem.update({
            where: { id: lineItem.id },
            data: {
              binId: targetBin.id,
              deliveredQty: Math.min(scannedCount, lineItem.quantity),
              isDelivered: lineCompleted,
            },
          });

          if (lineCompleted && lineItem.preBookedCustomerName) {
            const existingDelivery = await tx.delivery.findFirst({
              where: { invoiceNo: lineItem.preBookedInvoiceNo || `PB-${lineItem.id}` },
            });
            if (!existingDelivery) {
              const receiving = await tx.warehouse.findUnique({
                where: { id: targetBin.warehouse.id },
                select: { storeId: true },
              });
              const floor = receiving ? await primaryFloorWarehouse(tx, receiving.storeId) : null;
              await tx.delivery.create({
                data: {
                  invoiceNo: lineItem.preBookedInvoiceNo || `PB-${lineItem.id}`,
                  invoiceDate: new Date(),
                  invoiceAmount: 0,
                  customerName: lineItem.preBookedCustomerName,
                  customerPhone: lineItem.preBookedCustomerPhone || null,
                  warehouseId: floor?.id ?? null,
                  storeId: floor?.storeId ?? null,
                  status: "PENDING",
                  prebookNotes: `Pre-booked item arrived: ${lineItem.productName} x${lineItem.quantity} | ${lineItem.shipment.brand.name} | ${lineItem.shipment.shipmentNo}`,
                  lineItems: [{ name: lineItem.productName, sku: currentProduct?.sku || lineItem.sku || "", quantity: lineItem.quantity }],
                  verifiedById: user.id,
                },
              });
            }
            if (lineItem.preBooking) {
              await tx.preBooking.update({
                where: { id: lineItem.preBooking.id },
                data: { status: "FULFILLED", fulfilledAt: new Date() },
              });
            }
          }

          await logActivity(tx, {
            module: "inbound",
            action: "received",
            entityType: "InboundShipment",
            entityId: id,
            entityRef: existing.shipmentNo,
            details: `Scanned ${unit.unitCode} (${lineItem.productName}) → ${targetBin.code}`,
            userId: user.id,
            userName: user.name,
          });

          const remaining = await tx.inboundLineItem.count({
            where: { shipmentId: id, isDelivered: false },
          });

          if (remaining === 0) {
            const snapshot = await finaliseDelivered(tx, id, user.id, user.name, existing.status);
            return { scanned: true, alreadyScanned: false, lineCompleted, shipmentDelivered: Boolean(snapshot), snapshot };
          }

          if (existing.status === "IN_TRANSIT") {
            await tx.inboundShipment.update({
              where: { id },
              data: { status: "PARTIALLY_DELIVERED" },
            });
          }

          return { scanned: true, alreadyScanned: false, lineCompleted, shipmentDelivered: false, snapshot: null };
        },
        { timeout: 30_000 }
      );

      if (scanOutcome.snapshot) {
        scheduleDeliveredSideEffects(scanOutcome.snapshot, { id: user.id, name: user.name });
      }

      return successResponse({
        scanned: scanOutcome.scanned,
        alreadyScanned: scanOutcome.alreadyScanned,
        unitCode: unit.unitCode,
        binCode: targetBin.code,
        ruleBinCode,
        lineCompleted: scanOutcome.lineCompleted,
        shipmentDelivered: scanOutcome.shipmentDelivered,
      });
    }

    // ─── SET THE SHIPMENT CATEGORY (R3) ───────────────────────────────────────────────────
    //
    // Cycles / Spares / Accessories used to live in ONE phone's localStorage, so the shipment
    // read as uncategorised to everybody else and lost the value whenever that browser
    // cleared. It is a property of the shipment, so it is a column now (MIG-1a).
    if (body.categoryId !== undefined && body.lineItemId === undefined) {
      const parsed = inboundCategorySchema.safeParse(body);
      if (!parsed.success) return errorResponse(parsed.error.issues[0]?.message ?? "Invalid request", 400);

      const category = await prisma.category.findUnique({
        where: { id: parsed.data.categoryId },
        select: { id: true, name: true },
      });
      if (!category) return errorResponse("That category does not exist", 400);

      // Refused once anything has been received: the category decides how the lines are
      // handled, so changing it afterwards would re-interpret stock already in the building.
      const received = await prisma.inboundLineItem.count({
        where: { shipmentId: id, isDelivered: true },
      });
      if (received > 0) {
        return errorResponse(
          "Items have already been received on this shipment, so its category can no longer be changed.",
          400
        );
      }

      const previous = existing.categoryId
        ? await prisma.category.findUnique({ where: { id: existing.categoryId }, select: { name: true } })
        : null;

      const updated = await prisma.$transaction(async (tx) => {
        const row = await tx.inboundShipment.update({
          where: { id },
          data: { categoryId: category.id },
          include: { category: { select: { id: true, name: true } } },
        });
        await logActivity(tx, {
          module: "inbound",
          action: "updated",
          entityType: "InboundShipment",
          entityId: id,
          entityRef: existing.shipmentNo,
          fromValue: previous?.name ?? null,
          toValue: category.name,
          details: "category",
          userId: user.id,
          userName: user.name,
        });
        return row;
      });

      log.info("shipment category set", { shipmentId: id, categoryId: category.id });
      return successResponse(updated);
    }

    // ─── RECEIVE ONE LINE (R3) ────────────────────────────────────────────────────────────
    //
    // Per LINE, and the shipment finishes itself: when the last outstanding line is received
    // the transition into DELIVERED is claimed here, so the Mark All / Partial / Undo buttons
    // and the whole [id]/status route are gone.
    if (body.lineItemId !== undefined) {
      const parsed = inboundReceiveLineSchema.safeParse(body);
      if (!parsed.success) return errorResponse(parsed.error.issues[0]?.message ?? "Invalid request", 400);
      const { lineItemId, deliveredQty: qty, warehouseId } = parsed.data;

      // ── Gates, all before the transaction ──
      //
      // The per-line route had NO approval gate at all: stock could be received into a
      // shipment nobody had approved.
      if (existing.status === "DELIVERED") {
        return errorResponse("This shipment is already fully received", 400);
      }
      if (!existing.approvedAt) {
        return errorResponse("This shipment has not been approved yet", 403);
      }
      const lineItem = await prisma.inboundLineItem.findUnique({
        where: { id: lineItemId },
        include: {
          shipment: { include: { brand: { select: { name: true } } } },
          product: { select: { id: true } },
          preBooking: true,
        },
      });
      if (!lineItem) return errorResponse("Line item not found", 404);
      if (lineItem.shipmentId !== id) {
        return errorResponse("That line item belongs to a different shipment", 400);
      }
      // D6: the blue button receives the FULL bill quantity. A shortage is a vendor issue,
      // not a smaller receipt — otherwise the shortfall silently becomes the new truth.
      if (qty !== lineItem.quantity) {
        return errorResponse(
          `Receive the full billed quantity (${lineItem.quantity}). For a short delivery, use Report Issue.`,
          400
        );
      }

      const resolved = await resolveWarehouse(warehouseId);
      if ("error" in resolved) return errorResponse(resolved.error, 400);

      // ── ONE BIN PER LINE (plan 1509-assembly-queue-single-bin-and-product-assembly-level, D2) ──
      //
      // Replaces `binAllocations` — a per-UNIT list of bins. The screen let one line be split
      // across several bins, but only the first was ever honoured: Product.binId, every
      // InventoryUnit and the whole BinStock increment went to it, so the other bins got an
      // InventoryTransaction and nothing on the shelf. A line now names exactly one bin.
      //
      // Read off the raw body because `inboundReceiveLineSchema` (validations.ts) carries no
      // bin field; the string check below is its validation.
      //
      // ALWAYS required (plan 2109-inbound-bins-navigation-fixes, R34 + Q27). It used to be
      // required only while the bin-tracking switch was on; with it off the bin was ignored and
      // the line landed in "Unmatched Inbound" with no bin. The switch is gone and so is that
      // state: no inbound line is received without a bin.
      const binId = typeof body.binId === "string" && body.binId.trim() ? body.binId.trim() : null;
      if (!binId) {
        log.warn("receive refused: no bin", { shipmentId: id, lineItemId, binId: null });
        return errorResponse("Choose the bin this line goes into", 400);
      }

      // The bin decides the building. The screen has no warehouse picker and sends the default
      // godown, so a Floor bin would otherwise leave its units recorded in a warehouse that is
      // not the one they are shelved in.
      let warehouse: { id: string; name: string } = resolved.warehouse;
      {
        const bin = await prisma.bin.findUnique({
          where: { id: binId },
          select: {
            id: true,
            code: true,
            isActive: true,
            warehouse: { select: { id: true, name: true, isActive: true } },
          },
        });
        if (!bin || !bin.isActive) {
          return errorResponse("That bin does not exist or is not active — pick another", 400);
        }
        if (!bin.warehouse.isActive) {
          return errorResponse(`${bin.warehouse.name} is not active — pick a bin in an active warehouse`, 400);
        }
        if (bin.warehouse.id !== warehouse.id) {
          log.info("receive warehouse taken from bin", {
            shipmentId: id,
            lineItemId,
            binId,
            sentWarehouseId: warehouse.id,
            binWarehouseId: bin.warehouse.id,
          });
          warehouse = { id: bin.warehouse.id, name: bin.warehouse.name };
        }
      }

      // Set inside the transaction when a home-bin rule decided the bin (R34); read after it for
      // the log line and the response.
      let ruleBinCode: string | null = null;

      const outcome = await prisma.$transaction(async (tx) => {
        // ── THE IDEMPOTENT CLAIM ──
        //
        // `isDelivered` used to be read OUTSIDE the transaction (`wasDelivered`), so two taps
        // in quick succession both saw false and both added the stock — a double-tap on a
        // phone silently doubled the received quantity. Letting the database decide makes
        // that impossible: exactly one caller gets count === 1.
        const claim = await tx.inboundLineItem.updateMany({
          where: { id: lineItemId, isDelivered: false },
          data: { isDelivered: true, deliveredQty: qty, binId },
        });
        if (claim.count === 0) {
          return { updated: false, alreadyReceived: true, shipmentDelivered: false, snapshot: null };
        }

        {
          const searchName = lineItem.productName.substring(0, 20);
          const matchedProduct = lineItem.productId
            ? await tx.product.findUnique({ where: { id: lineItem.productId } })
            : await tx.product.findFirst({
                where: { name: { contains: searchName, mode: "insensitive" } },
              });

          if (!matchedProduct) {
            throw new Error(`Product not found for "${lineItem.productName}" — import it from Zoho Items first`);
          }

          // ── THE RULE LOCK (plan 2109-inbound-bins-navigation-fixes, R34) ──
          //
          // A product a home-bin rule matches goes into the rule's bin in this warehouse, and
          // nowhere else. The screen shows that bin locked; this is the lock itself, so a stale
          // screen or a hand-made request cannot put it elsewhere. Thrown inside the transaction
          // so the claim above rolls back; the catch below answers 409.
          const ruleMatch = await assertRuleBin(tx, {
            productId: matchedProduct.id,
            warehouseId: warehouse.id,
            shipmentBrandId: lineItem.shipment.brandId,
            shipmentCategoryId: lineItem.shipment.categoryId,
            lineItemId,
            binId,
          });
          if (ruleMatch) ruleBinCode = ruleMatch.bin.code;

          // ── Promote remaining pre-generated EXPECTED units (Bicycles) OR keep Spares qty-only ──
          // For lines already partially scanned, only adjust stock & units by `remainingQty`.
          const remainingExpected = await tx.inventoryUnit.findMany({
            where: {
              inboundShipmentId: id,
              OR: [{ inboundLineItemId: lineItemId }, { productId: matchedProduct.id, inboundLineItemId: null }],
              status: "EXPECTED",
            },
            select: { id: true },
          });
          const alreadyScannedCount = await tx.inventoryUnit.count({
            where: {
              inboundShipmentId: id,
              inboundLineItemId: lineItemId,
              status: { notIn: ["EXPECTED", "LOST", "RESET"] },
            },
          });
          const effectiveQty = Math.max(0, qty - alreadyScannedCount);

          if (effectiveQty > 0) {
            const previousStock = matchedProduct.currentStock;
            const newStock = await adjustWarehouseQty(tx, matchedProduct.id, warehouse.id, effectiveQty);
            await tx.product.update({ where: { id: matchedProduct.id }, data: { binId } });
            const inward = await tx.inventoryTransaction.create({
              data: {
                type: "INWARD",
                productId: matchedProduct.id,
                quantity: effectiveQty,
                previousStock,
                newStock,
                referenceNo: lineItem.shipment.shipmentNo,
                notes: `[INWARD] Brand: ${lineItem.shipment.brand.name} | Bill: ${lineItem.shipment.billNo} | ${lineItem.productName} x${effectiveQty} → Bin: ${binId.slice(-6)}`,
                userId: user.id,
              },
              select: { id: true },
            });

            if (remainingExpected.length > 0) {
              const targetUnitIds = remainingExpected.slice(0, effectiveQty).map((u) => u.id);
              await tx.inventoryUnit.updateMany({
                where: { id: { in: targetUnitIds }, status: "EXPECTED" },
                data: {
                  status: "RECEIVED",
                  warehouseId: warehouse.id,
                  sourceTransactionId: inward.id,
                  receivedAt: new Date(),
                },
              });
              await placeUnitsInBin(tx, targetUnitIds, binId);
            } else {
              const isBicycle = await isProductBicycleCycle(tx, matchedProduct.id, lineItem.shipment.categoryId);
              if (isBicycle) {
                await createUnits(tx, {
                  productId: matchedProduct.id,
                  warehouseId: warehouse.id,
                  qty: effectiveQty,
                  binId,
                  inboundShipmentId: id,
                  inboundLineItemId: lineItemId,
                  sourceTransactionId: inward.id,
                });
              } else {
                // Non-serialized Spares/Accessories track bin quantity directly without unit barcodes.
                await tx.binStock.upsert({
                  where: { binId_productId: { binId, productId: matchedProduct.id } },
                  update: { quantity: { increment: effectiveQty } },
                  create: { binId, productId: matchedProduct.id, quantity: effectiveQty },
                });
              }
            }

            await tx.binMovementLog.create({
              data: {
                warehouseId: warehouse.id,
                productId: matchedProduct.id,
                quantity: effectiveQty,
                fromBinId: null,
                toBinId: binId,
                reason: ruleMatch
                  ? `Inward receiving — home bin rule (${ruleMatch.label})`
                  : "Inward receiving put-away",
                movedById: user.id,
              },
            });
          }
          // The RULE-BASED INWARD branch that stood here (plan 1709, P4 (2)) is GONE — plan
          // 2109-inbound-bins-navigation-fixes, R34. It placed units by rule only when no bin was
          // sent, which the required-bin check above already made unreachable. The rule now acts
          // through the lock: the bin sent must BE the rule's bin, and `createUnits` stamps the
          // units non-assemblable from that bin exactly as `placeUnitsInBin` did (R42).

          // Auto-create delivery for pre-booked items so outwards clerk can see it
          if (lineItem.preBookedCustomerName) {
            const existingDelivery = await tx.delivery.findFirst({
              where: { invoiceNo: lineItem.preBookedInvoiceNo || `PB-${lineItem.id}` },
            });
            if (!existingDelivery) {
              // B1 (plan 1609-deliveries): the delivery sells from the PRIMARY FLOOR warehouse
              // of the store that received the cycle — not the receiving warehouse itself, which
              // is usually a godown. `warehouse` here carries no storeId (the bin branch above
              // narrows it to id + name), so read it. No floor → leave both null, a Dummy.
              const receiving = await tx.warehouse.findUnique({
                where: { id: warehouse.id },
                select: { storeId: true },
              });
              const floor = receiving ? await primaryFloorWarehouse(tx, receiving.storeId) : null;
              if (!floor) {
                log.warn("pre-booked delivery has no primary floor — created as Dummy", {
                  shipmentId: id,
                  lineItemId: lineItem.id,
                  receivingWarehouseId: warehouse.id,
                  storeId: receiving?.storeId ?? null,
                });
              }
              await tx.delivery.create({
                data: {
                  invoiceNo: lineItem.preBookedInvoiceNo || `PB-${lineItem.id}`,
                  invoiceDate: new Date(),
                  invoiceAmount: 0,
                  customerName: lineItem.preBookedCustomerName,
                  customerPhone: lineItem.preBookedCustomerPhone || null,
                  warehouseId: floor?.id ?? null,
                  storeId: floor?.storeId ?? null,
                  status: "PENDING",
                  prebookNotes: `Pre-booked item arrived: ${lineItem.productName} x${qty} | ${lineItem.shipment.brand.name} | ${lineItem.shipment.shipmentNo}`,
                  lineItems: [{ name: lineItem.productName, sku: matchedProduct.sku, quantity: qty }],
                  verifiedById: user.id,
                },
              });
            }
          }

          // Fulfill the pre-booking if matched
          if (lineItem.preBooking) {
            await tx.preBooking.update({
              where: { id: lineItem.preBooking.id },
              data: { status: "FULFILLED", fulfilledAt: new Date() },
            });
          }
        }

        await logActivity(tx, {
          module: "inbound",
          action: "received",
          entityType: "InboundShipment",
          entityId: id,
          entityRef: existing.shipmentNo,
          details: `${lineItem.productName} ×${qty} → ${warehouse.name}`,
          userId: user.id,
          userName: user.name,
        });

        // ── DOES THIS FINISH THE SHIPMENT? ──
        //
        // Asked here, inside the transaction, off the row the claim just wrote — so the
        // count cannot race with another line being received at the same moment.
        const remaining = await tx.inboundLineItem.count({
          where: { shipmentId: id, isDelivered: false },
        });

        if (remaining === 0) {
          const snapshot = await finaliseDelivered(tx, id, user.id, user.name, existing.status);
          return { updated: true, alreadyReceived: false, shipmentDelivered: Boolean(snapshot), snapshot };
        }

        // The FIRST receipt is a real state change and used to be invisible: a partially
        // received shipment showed N receipts and no transition, so nothing distinguished
        // "nobody has started" from "half of it is in".
        if (existing.status === "IN_TRANSIT") {
          await tx.inboundShipment.update({
            where: { id },
            data: { status: "PARTIALLY_DELIVERED" },
          });
          await logActivity(tx, {
            module: "inbound",
            action: "status_changed",
            entityType: "InboundShipment",
            entityId: id,
            entityRef: existing.shipmentNo,
            fromValue: "IN_TRANSIT",
            toValue: "PARTIALLY_DELIVERED",
            details: `${remaining} line(s) still to receive`,
            userId: user.id,
            userName: user.name,
          });
        }

        return { updated: true, alreadyReceived: false, shipmentDelivered: false, snapshot: null };
        // One code allocation per item (row-locked counter): a 40-cycle line is 80+ statements,
        // past Prisma's 5 s default.
      }, { timeout: 30_000 });

      // AFTER the transaction resolved, never inside it. `after()` fires even when the
      // response throws, so registering the Zoho push inside would bill a shipment that then
      // rolled back — and a rollback cannot recall a bill from someone else's books.
      if (outcome.snapshot) {
        scheduleDeliveredSideEffects(outcome.snapshot, { id: user.id, name: user.name });
      }

      log.info("line received", {
        shipmentId: id,
        lineItemId,
        qty,
        warehouseId: warehouse.id,
        binId,
        ruleBinCode,
        unitsCreated: outcome.updated ? qty : 0,
        alreadyReceived: outcome.alreadyReceived,
        shipmentDelivered: outcome.shipmentDelivered,
      });

      return successResponse({
        updated: outcome.updated,
        alreadyReceived: outcome.alreadyReceived,
        shipmentDelivered: outcome.shipmentDelivered,
        ruleBinCode,
      });
    }

    // Update notes
    if (body.notes !== undefined) {
      const updated = await prisma.inboundShipment.update({
        where: { id },
        data: { notes: body.notes },
      });
      return successResponse(updated);
    }

    // Pre-approval / Sent-Back correction (billNo / notes) so returned shipments can be corrected before resubmission
    if (body.updateCorrection && typeof body.updateCorrection === "object") {
      if (existing.approvedAt || existing.status === "DELIVERED") {
        return errorResponse("Approved or received shipments cannot be edited here.", 409);
      }
      const patch = body.updateCorrection as { billNo?: string; notes?: string };
      const nextBillNo = typeof patch.billNo === "string" && patch.billNo.trim() ? patch.billNo.trim() : existing.billNo;
      const nextNotes = typeof patch.notes === "string" ? patch.notes.trim() || null : existing.notes;

      const updated = await prisma.$transaction(async (tx) => {
        const row = await tx.inboundShipment.update({
          where: { id },
          data: { billNo: nextBillNo, notes: nextNotes },
          select: { id: true, billNo: true, notes: true },
        });
        await logActivity(tx, {
          module: "inbound",
          action: "updated",
          entityType: "InboundShipment",
          entityId: id,
          entityRef: existing.shipmentNo,
          details: `Invoice correction saved (Bill #${nextBillNo})`,
          userId: user.id,
          userName: user.name,
        });
        return row;
      });
      return successResponse(updated);
    }

    // Mark WhatsApp sent for a line item
    if (body.lineItemId && body.whatsAppSent) {
      await prisma.inboundLineItem.update({
        where: { id: body.lineItemId },
        data: { whatsAppSent: true },
      });
      return successResponse({ updated: true });
    }

    return errorResponse("No valid update fields", 400);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    if (error instanceof RuleBinLocked) {
      log.warn("receive refused: bin is set by rule", {
        shipmentId: (await params).id,
        lineItemId: error.context.lineItemId,
        binId: error.context.binId,
        ruleBinId: error.context.ruleBinId,
        ruleId: error.context.ruleId,
      });
      return errorResponse(error.message, 409);
    }
    if (error instanceof BinMoveRefused) {
      log.warn("receive refused by the bin rules", { shipmentId: (await params).id, message: error.message });
      return errorResponse(error.message, 409);
    }
    log.error("shipment update failed", {
      message: error instanceof Error ? error.message : String(error),
    });
    return errorResponse(error instanceof Error ? error.message : "Failed", 400);
  }
}

// DELETE: Remove shipment (admin only, only if no stock was added)
export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await requireFeature("inbound", "delete");
    const { id } = await params;

    const shipment = await prisma.inboundShipment.findUnique({
      where: { id },
      include: {
        lineItems: {
          include: {
            bin: { select: { id: true, code: true, warehouseId: true } },
          },
        },
      },
    });
    if (!shipment) return errorResponse("Not found", 404);

    // Refuse deleting a received shipment if any of its units have already been sold or put in transit:
    // reversing full receipt quantities after downstream sales would drain unrelated stock.
    const movedDownstream = await prisma.inventoryUnit.count({
      where: { inboundShipmentId: id, status: { in: ["SOLD", "TRANSFERRED"] } },
    });
    if (movedDownstream > 0) {
      return errorResponse(
        `Cannot delete shipment ${shipment.shipmentNo}: ${movedDownstream} received unit(s) have already been sold or dispatched on a transfer. Record a vendor return or credit note instead.`,
        409
      );
    }

    const retired = await prisma.$transaction(async (tx) => {
      // ── DELETING AN APPROVED SHIPMENT IS AN APPROVAL BEING UNDONE (R26) ──
      //
      // Written FIRST, while the row still exists, and against the person who APPROVED it, not
      // the person deleting it: that is what the approver-error rate counts. An unapproved
      // shipment being deleted is ordinary tidying and records nothing.
      //
      // `recordApprovalEvent` throws on failure, so a shipment is never deleted with its
      // evidence missing. `recordId` outlives the row it names — the trail is the point.
      if (shipment.approvedAt && shipment.approvedById) {
        await recordApprovalEvent(tx, {
          activity: "INBOUND",
          event: "REVERSED",
          recordId: id,
          recordRef: shipment.shipmentNo,
          actorId: user.id,
          approverId: shipment.approvedById,
          note: "Shipment deleted; received stock reversed",
        });
      }

      // Delete unarrived pre-generated EXPECTED labels cleanly (never arrived -> not LOST).
      await tx.inventoryUnit.deleteMany({
        where: { inboundShipmentId: id, status: "EXPECTED" },
      });

      // Capture the actual warehouse(s) and live count holding this shipment's still-live units BEFORE retiring them.
      // Any units already marked RESET (e.g. by Reset Warehouse Stock) have ALREADY been deducted from StockLevel,
      // so we must NOT double-deduct them or fail when onHand is 0 after a reset.
      const allNonExpectedCount = await tx.inventoryUnit.count({
        where: { inboundShipmentId: id, status: { not: "EXPECTED" } },
      });
      const liveShipmentUnits = await tx.inventoryUnit.findMany({
        where: { inboundShipmentId: id, status: { notIn: ["EXPECTED", "SOLD", "LOST", "RESET"] } },
        select: { id: true, productId: true, warehouseId: true, inboundLineItemId: true },
      });
      const unitWarehouseByProduct = new Map<string, string>();
      const liveCountByProduct = new Map<string, number>();
      const liveCountByLineItem = new Map<string, number>();
      for (const u of liveShipmentUnits) {
        if (!unitWarehouseByProduct.has(u.productId)) {
          unitWarehouseByProduct.set(u.productId, u.warehouseId);
        }
        liveCountByProduct.set(u.productId, (liveCountByProduct.get(u.productId) ?? 0) + 1);
        if (u.inboundLineItemId) {
          liveCountByLineItem.set(
            u.inboundLineItemId,
            (liveCountByLineItem.get(u.inboundLineItemId) ?? 0) + 1
          );
        }
      }

      const retiredUnits = await retireUnits(tx, liveShipmentUnits.map((u) => u.id), "LOST");

      // Unlink all remaining historical (LOST / RESET) units from this shipment & its line items
      // so deleting the InboundShipment never violates `InventoryUnit_inbound_shipment_id_fkey`.
      await tx.inventoryUnit.updateMany({
        where: { inboundShipmentId: id },
        data: { inboundShipmentId: null, inboundLineItemId: null },
      });

      // Reverse stock for delivered or partially scanned items from the exact warehouse that received them
      for (const li of shipment.lineItems) {
        const receivedQty = li.isDelivered ? (li.deliveredQty ?? li.quantity) : (li.deliveredQty ?? 0);
        if (receivedQty > 0 && li.productId) {
          // For serialized lines (or shipments that generated units), only reverse units that were STILL LIVE
          // prior to this delete (already-RESET units were already cleared from StockLevel).
          const desiredReverse =
            li.isSerialized || allNonExpectedCount > 0
              ? (liveCountByLineItem.get(li.id) ??
                Math.min(receivedQty, liveCountByProduct.get(li.productId) ?? 0))
              : receivedQty;

          const product = await tx.product.findUnique({ where: { id: li.productId } });
          if (product && desiredReverse > 0) {
            const targetWarehouseId = li.bin?.warehouseId ?? unitWarehouseByProduct.get(product.id) ?? null;
            if (targetWarehouseId) {
              const level = await tx.stockLevel.findUnique({
                where: { productId_warehouseId: { productId: product.id, warehouseId: targetWarehouseId } },
                select: { quantity: true },
              });
              const onHand = Math.max(0, level?.quantity ?? 0);
              const qtyToDeduct = Math.min(desiredReverse, onHand);
              if (qtyToDeduct > 0) {
                await adjustWarehouseQty(tx, product.id, targetWarehouseId, -qtyToDeduct);
                if (li.bin?.id) await syncBinStock(tx, [li.bin.id]);
                await reconcileWarehouseReservations(tx, product.id, targetWarehouseId);
              }
            } else {
              const safeQty = Math.min(desiredReverse, Math.max(0, product.currentStock));
              if (safeQty > 0) {
                await deductAnywhere(tx, product.id, safeQty, `${li.productName} (${product.sku})`);
              }
            }
          }
          // Delete inventory transactions for this shipment
          await tx.inventoryTransaction.deleteMany({
            where: { productId: li.productId, referenceNo: shipment.shipmentNo, type: "INWARD" },
          });
        }
      }

      // Reset pre-bookings BEFORE deleting line items / shipment
      await tx.preBooking.updateMany({
        where: { matchedShipmentId: id },
        data: { status: "WAITING", matchedShipmentId: null, matchedLineItemId: null },
      });

      const linkedVendorBillId = shipment.vendorBillId;

      // Delete line items, then delete the InboundShipment FIRST (so InboundShipment_vendorBillId_fkey is released)
      await tx.inboundLineItem.deleteMany({ where: { shipmentId: id } });
      await tx.inboundShipment.delete({ where: { id } });

      // Now safely delete the linked VendorBill if it has no recorded payments
      if (linkedVendorBillId) {
        const paymentCount = await tx.vendorPayment.count({ where: { billId: linkedVendorBillId } });
        if (paymentCount === 0) {
          await tx.vendorIssue.updateMany({
            where: { billId: linkedVendorBillId },
            data: { billId: null },
          });
          await tx.bankTransaction.updateMany({
            where: { suggestedBillId: linkedVendorBillId },
            data: { suggestedBillId: null },
          });
          await tx.brandLedgerEntry.updateMany({
            where: { billId: linkedVendorBillId },
            data: { billId: null },
          });
          await tx.vendorBill.deleteMany({ where: { id: linkedVendorBillId } });
        }
      }

      return retiredUnits;
    });

    log.info("shipment deleted", { shipmentId: id, shipmentNo: shipment.shipmentNo, unitsRetired: retired });
    return successResponse({ deleted: true, unitsRetired: retired });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("shipment delete failed", {
      shipmentId: (await params).id,
      message: error instanceof Error ? error.message : String(error),
    });
    return errorResponse(error instanceof Error ? error.message : "Failed to delete", 400);
  }
}

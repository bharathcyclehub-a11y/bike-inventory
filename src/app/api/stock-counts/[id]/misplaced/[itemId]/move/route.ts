export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { userCan } from "@/lib/rbac";
import { canParticipateInStockCount } from "@/lib/stock-counts/access";
import { stockCountMoveMisplacedSchema } from "@/lib/validations";
import { LIVE_UNIT_STATUSES, syncBinStock } from "@/lib/units";
import { getBinQtyMap } from "@/lib/units/bin-qty";
import {
  loadDetailedWarehouseBinRules,
  parseBinBarcode,
  validateScanAgainstBinRule,
  type BinLocationRef,
} from "@/lib/bins/audit-rule-check";
import { logActivity } from "@/lib/activity-log";
import { createLogger } from "@/lib/logger";

const log = createLogger("stock-counts:move-misplaced");

/**
 * Step 4 — Post-Audit Move Task Execution (plan 0212, R7, Q3):
 * Unlocks immediately after the worker submits the Whole Audit (`COMPLETED` or `APPROVED`).
 * Worker picks the misplaced item from `foundInBin` and scans the destination `Home Bin` barcode
 * (`BIN:B-04-L02` or `B-04-L02`) to confirm physical drop.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; itemId: string }> }
) {
  const { id, itemId } = await params;
  try {
    const user = await requireFeature("stock_audit", "edit");
    const raw = await req.json().catch(() => null);
    const parsed = stockCountMoveMisplacedSchema.safeParse(raw);
    if (!parsed.success) {
      return errorResponse(
        parsed.error.issues[0]?.message ?? "Scan the destination Home Bin barcode",
        400
      );
    }

    const scannedCode = parseBinBarcode(parsed.data.scannedBinCode);

    const sc = await prisma.stockCount.findUnique({
      where: { id },
      select: {
        id: true,
        countNo: true,
        title: true,
        status: true,
        assignedToId: true,
        storeId: true,
        warehouseId: true,
        stockCountBins: { select: { binId: true } },
      },
    });
    if (!sc) return errorResponse("Stock audit not found", 404);

    const canApprove = await userCan(user.id, "stock_audit", "approve");
    const canMove =
      canApprove ||
      canParticipateInStockCount(user, {
        assignedToId: sc.assignedToId,
        storeId: sc.storeId,
        warehouseId: sc.warehouseId,
        isMultiBin: sc.stockCountBins.length > 0,
      });
    if (!canMove) {
      return errorResponse(
        "Only team members in this warehouse or a stock-audit approver can confirm post-audit moves",
        403
      );
    }

    if (sc.status !== "COMPLETED" && sc.status !== "APPROVED") {
      return errorResponse(
        "Submit the Whole Audit first — Post-Audit Move Tasks unlock right after submission.",
        409
      );
    }
    if (!sc.warehouseId) {
      return errorResponse("This audit has no warehouse scope", 400);
    }

    const misplaced = await prisma.stockCountMisplacedItem.findFirst({
      where: { id: itemId, stockCountId: id },
      include: {
        product: {
          select: { id: true, name: true, sku: true, brandId: true, categoryId: true, binId: true },
        },
        unit: {
          select: {
            id: true,
            unitCode: true,
            status: true,
            warehouseId: true,
            binId: true,
            assembledAt: true,
            nonAssemblable: true,
          },
        },
        foundInBin: { select: { id: true, code: true, name: true } },
        homeBin: {
          select: {
            id: true,
            code: true,
            name: true,
            floor: true,
            zone: true,
            directions: true,
            nonAssemblable: true,
            warehouseId: true,
            isActive: true,
          },
        },
      },
    });

    if (!misplaced) return errorResponse("Misplaced item record not found", 404);
    if (misplaced.status === "MOVED") {
      return successResponse({ alreadyMoved: true, item: misplaced });
    }
    if (misplaced.status === "CANCELLED") {
      return errorResponse("This misplaced scan was undone", 409);
    }

    // Resolve and validate the scanned destination bin
    let destBin: BinLocationRef;
    if (misplaced.homeBin && misplaced.homeBin.isActive) {
      if (scannedCode !== misplaced.homeBin.code.toUpperCase()) {
        return errorResponse(
          `Wrong rack! Scan Home Bin ${misplaced.homeBin.code} (you scanned ${scannedCode}).`,
          400
        );
      }
      destBin = misplaced.homeBin;
    } else {
      const candidate = await prisma.bin.findFirst({
        where: {
          warehouseId: sc.warehouseId,
          code: { equals: scannedCode, mode: "insensitive" },
          isActive: true,
        },
        select: {
          id: true,
          code: true,
          name: true,
          floor: true,
          zone: true,
          directions: true,
          nonAssemblable: true,
          warehouseId: true,
        },
      });
      if (!candidate) {
        return errorResponse(`Active bin "${scannedCode}" was not found in this warehouse.`, 404);
      }
      if (candidate.id === misplaced.foundInBinId) {
        return errorResponse(
          `Item cannot be dropped back into ${misplaced.foundInBin.code} where it failed the bin rule. Scan its Home Bin instead.`,
          400
        );
      }

      // Ensure the chosen destination bin's rule allows this item
      const [whBins, whRules] = await Promise.all([
        prisma.bin.findMany({
          where: { warehouseId: sc.warehouseId, isActive: true },
          select: {
            id: true,
            code: true,
            name: true,
            floor: true,
            zone: true,
            directions: true,
            nonAssemblable: true,
            warehouseId: true,
          },
        }),
        loadDetailedWarehouseBinRules(prisma, sc.warehouseId),
      ]);
      const check = validateScanAgainstBinRule({
        activeBin: candidate,
        warehouseRules: whRules,
        warehouseBinsById: new Map(whBins.map((b) => [b.id, b])),
        product: misplaced.product,
        unit: misplaced.unit,
      });
      if (!check.allowed) {
        return errorResponse(check.mismatchReason, 400);
      }
      destBin = candidate;
    }

    const isDestInAudit = sc.stockCountBins.some((b) => b.binId === destBin.id);

    const updated = await prisma.$transaction(async (tx) => {
      // Idempotent claim on QUEUED status
      const claim = await tx.stockCountMisplacedItem.updateMany({
        where: { id: misplaced.id, status: "QUEUED" },
        data: {
          status: "MOVED",
          homeBinId: destBin.id,
          movedAt: new Date(),
          movedById: user.id,
        },
      });
      if (claim.count !== 1) return null;

      if (misplaced.unitId && misplaced.unit) {
        if ((LIVE_UNIT_STATUSES as readonly string[]).includes(misplaced.unit.status)) {
          await tx.inventoryUnit.update({
            where: { id: misplaced.unitId },
            data: {
              binId: destBin.id,
              warehouseId: destBin.warehouseId,
              ...(destBin.nonAssemblable ? { nonAssemblable: true } : {}),
            },
          });
          await syncBinStock(tx, [misplaced.foundInBinId, destBin.id]);
        }
        // RESET / LOST unit stickers keep 0 live stock until audit approval, where
        // `destLine.scannedUnitIds` below reactivates the exact sticker into `destBin`.
      } else {
        // Uncoded SKU move between bins inside the same warehouse
        const srcRow = await tx.binStock.findUnique({
          where: {
            binId_productId: {
              binId: misplaced.foundInBinId,
              productId: misplaced.productId,
            },
          },
          select: { quantity: true },
        });
        if (srcRow && srcRow.quantity > 0) {
          await tx.binStock.update({
            where: {
              binId_productId: {
                binId: misplaced.foundInBinId,
                productId: misplaced.productId,
              },
            },
            data: { quantity: Math.max(0, srcRow.quantity - misplaced.quantity) },
          });
        }
        await tx.binStock.upsert({
          where: {
            binId_productId: {
              binId: destBin.id,
              productId: misplaced.productId,
            },
          },
          create: {
            binId: destBin.id,
            productId: misplaced.productId,
            quantity: misplaced.quantity,
          },
          update: {
            quantity: { increment: misplaced.quantity },
          },
        });
      }

      await tx.binMovementLog.create({
        data: {
          warehouseId: destBin.warehouseId,
          unitId: misplaced.unitId,
          productId: misplaced.productId,
          quantity: misplaced.quantity,
          fromBinId: misplaced.foundInBinId,
          toBinId: destBin.id,
          reason: `Post-audit relocation (${sc.countNo ?? sc.title})`,
          movedById: user.id,
        },
      });

      // If the audit is COMPLETED (awaiting supervisor sign-off) and destBin is part of this audit,
      // credit destBin's counted line so supervisor approval sees the relocated unit in destBin!
      if (sc.status === "COMPLETED" && isDestInAudit) {
        let destLine = await tx.stockCountItem.findFirst({
          where: {
            stockCountId: id,
            binId: destBin.id,
            productId: misplaced.productId,
          },
        });

        const addAssembled =
          destBin.nonAssemblable || !misplaced.unit?.assembledAt ? 0 : misplaced.quantity;
        const addUnassembled = misplaced.quantity - addAssembled;

        if (!destLine) {
          const qtyMap = await getBinQtyMap(destBin.id, [misplaced.productId], tx);
          const sysQty = qtyMap.get(misplaced.productId) ?? 0;
          destLine = await tx.stockCountItem.create({
            data: {
              stockCountId: id,
              binId: destBin.id,
              productId: misplaced.productId,
              systemQty: sysQty,
              countedQty: misplaced.quantity,
              assembledQty: addAssembled,
              unassembledQty: addUnassembled,
              variance: misplaced.quantity - sysQty,
              countedAt: new Date(),
              scannedUnitIds: misplaced.unitId ? [misplaced.unitId] : [],
            },
          });
        } else if (!misplaced.unitId || !destLine.scannedUnitIds.includes(misplaced.unitId)) {
          const nextCounted = (destLine.countedQty ?? 0) + misplaced.quantity;
          await tx.stockCountItem.update({
            where: { id: destLine.id },
            data: {
              countedQty: nextCounted,
              assembledQty: (destLine.assembledQty ?? 0) + addAssembled,
              unassembledQty: (destLine.unassembledQty ?? 0) + addUnassembled,
              variance: nextCounted - destLine.systemQty,
              countedAt: new Date(),
              ...(misplaced.unitId
                ? { scannedUnitIds: [...destLine.scannedUnitIds, misplaced.unitId] }
                : {}),
            },
          });
        }
      }

      await logActivity(tx, {
        module: "stock_audit",
        action: "updated",
        entityType: "StockCount",
        entityId: id,
        entityRef: sc.countNo ?? sc.title,
        fromValue: misplaced.foundInBin.code,
        toValue: destBin.code,
        details: `Relocated ${misplaced.scannedCode} (${misplaced.product.name}) from ${misplaced.foundInBin.code} to ${destBin.code}`,
        userId: user.id,
        userName: user.name,
      });

      return tx.stockCountMisplacedItem.findUnique({
        where: { id: misplaced.id },
        include: {
          product: { select: { id: true, name: true, sku: true } },
          unit: { select: { id: true, unitCode: true } },
          foundInBin: { select: { id: true, code: true, name: true } },
          homeBin: { select: { id: true, code: true, name: true, floor: true, zone: true } },
          movedBy: { select: { name: true } },
        },
      });
    });

    if (!updated) {
      return successResponse({ alreadyMoved: true });
    }

    log.info("post-audit misplaced item moved to home bin", {
      stockCountId: id,
      misplacedItemId: itemId,
      fromBin: misplaced.foundInBin.code,
      toBin: destBin.code,
    });

    return successResponse({ alreadyMoved: false, item: updated });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("move misplaced item failed", {
      stockCountId: id,
      itemId,
      message: error instanceof Error ? error.message : String(error),
    });
    return errorResponse(error instanceof Error ? error.message : "Failed to move item", 500);
  }
}

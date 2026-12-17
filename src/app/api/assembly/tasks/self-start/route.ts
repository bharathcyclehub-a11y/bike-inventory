export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { z } from "zod";
import type { AssemblyLevel } from "@prisma/client";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { canAccessWarehouse, getUserSiteScope } from "@/lib/site-scope";
import { logActivity } from "@/lib/activity-log";
import { createLogger } from "@/lib/logger";
import { assemblyLevelLabel } from "@/lib/assembly-level";
import { requireWarehouseAssemblyBin } from "@/lib/units/assembly-bin";
import { placeUnitsInBin } from "@/lib/units/bins";
import { resolveInventoryUnitByScan } from "@/lib/units/barcode-resolution";
import { checkUnitActivityEligibility } from "@/lib/units/activity-eligibility";

const log = createLogger("assembly:self-start");

const selfStartSchema = z.object({
  scannedCode: z.string().trim().min(1, "Scan or enter a box barcode"),
  level: z.enum(["A50", "A85", "FULL"]).optional(),
  activityType: z.enum(["ASSEMBLY", "FINAL_QC"]).optional(),
});

/**
 * POST /api/assembly/tasks/self-start
 *
 * Backend-authoritative barcode scan handler for Mechanic `My Work`:
 * 1. Resolves any valid barcode / QR / frame / legacy sticker directly against Postgres.
 * 2. If the scanned unit matches the mechanic's own currently active job, returns `matchActiveBuild: true`
 *    so the UI can immediately complete Assembly or open the 6-Point Final QC modal.
 * 3. Claims & starts any open `PENDING` task (`ASSEMBLY`, `DISPLAY_PREP`, or `FINAL_QC`).
 * 4. Starts `ASSEMBLY` on any eligible unassembled box (`RECEIVED`, `PUT_AWAY`, `ASSIGNED`, `RESERVED`, `RETURNED`).
 * 5. Offers / starts `FINAL_QC` when a mechanic scans an already-assembled bicycle that needs 6-Point Final QC.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await requireFeature("assembly", "edit");
    const scope = getUserSiteScope(user);

    const parsed = selfStartSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
      return errorResponse(parsed.error.issues[0]?.message ?? "Scan or enter a box barcode", 400);
    }

    const preferWarehouseId = scope.warehouseIds.length === 1 ? scope.warehouseIds[0] : null;
    const resolved = await resolveInventoryUnitByScan(
      prisma,
      parsed.data.scannedCode,
      {
        include: {
          product: {
            select: {
              id: true,
              name: true,
              sku: true,
              assemblyLevel: true,
              packingType: true,
            },
          },
          warehouse: { select: { id: true, name: true, storeId: true } },
          bin: { select: { id: true, code: true, name: true } },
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
      },
      { preferWarehouseId }
    );

    if (!resolved.ok) {
      return errorResponse(resolved.reason, resolved.httpStatus);
    }

    const unit = resolved.unit;

    // Only a RUNNING build (IN_PROGRESS) occupies the mechanic's bench. An ON_HOLD job is parked:
    // it must never stop the mechanic from starting another urgent box.
    const activeMine = await prisma.assemblyTask.findFirst({
      where: {
        assignedToId: user.id,
        status: "IN_PROGRESS",
      },
      include: { unit: { select: { unitCode: true } } },
    });

    if (activeMine && activeMine.unitId === unit.id) {
      return successResponse({
        started: true,
        alreadyActive: true,
        matchActiveBuild: true,
        taskId: activeMine.id,
        activityType: activeMine.activityType,
        taskStatus: activeMine.status,
        unitCode: unit.unitCode,
        productName: unit.product.name,
      });
    }

    if (!canAccessWarehouse(scope, { id: unit.warehouseId, storeId: unit.warehouse.storeId })) {
      return errorResponse(
        `Cycle ${unit.unitCode} (${unit.product.name}) is recorded at ${unit.warehouse.name}, outside your assigned location. Receive a Stock Transfer at your location first.`,
        403
      );
    }

    if (activeMine) {
      return errorResponse(
        `You already have an active job (${activeMine.unit.unitCode}). Complete it or put it on hold before starting ${unit.unitCode}.`,
        409
      );
    }

    const activeTransit = unit.transferItems[0]?.transferOrder ?? null;
    const inTransitRouteLabel = activeTransit
      ? `${activeTransit.fromWarehouse?.name ?? "Source"} → ${activeTransit.toWarehouse?.name ?? "Destination"}`
      : null;

    // Check if the unit already has an open task
    const existingOpenTask = await prisma.assemblyTask.findFirst({
      where: {
        unitId: unit.id,
        status: { in: ["PENDING", "IN_PROGRESS", "ON_HOLD"] },
      },
      include: {
        assignedTo: { select: { id: true, name: true } },
      },
    });

    if (existingOpenTask && (existingOpenTask.status === "IN_PROGRESS" || existingOpenTask.status === "ON_HOLD")) {
      if (existingOpenTask.status === "ON_HOLD" && existingOpenTask.assignedToId === user.id) {
        return errorResponse(
          `Cycle ${unit.unitCode} is on hold in your queue. Tap Resume on it in My Work to continue building it.`,
          409
        );
      }
      return errorResponse(
        `Cycle ${unit.unitCode} (${unit.product.name}) is already ${
          existingOpenTask.status === "ON_HOLD" ? "on hold" : "in progress"
        } with ${existingOpenTask.assignedTo?.name ?? "another mechanic"}.`,
        409
      );
    }

    // Case A: Existing PENDING task (assigned to this mechanic, Team Pool, or unclaimed pending task)
    if (existingOpenTask && existingOpenTask.status === "PENDING") {
      const eligCheck = checkUnitActivityEligibility(
        {
          unitCode: unit.unitCode,
          productName: unit.product.name,
          status: unit.status,
          unitCondition: unit.unitCondition,
          nonAssemblable: unit.nonAssemblable,
          assembledAt: unit.assembledAt,
          lastFinalQcAt: unit.lastFinalQcAt,
          saleInvoiceNo: unit.saleInvoiceNo,
          inTransitOrderNo: activeTransit?.orderNo ?? null,
          inTransitRouteLabel,
        },
        existingOpenTask.activityType
      );
      if (!eligCheck.ok) {
        return errorResponse(eligCheck.reason, eligCheck.httpStatus);
      }

      const prevAssigneeName =
        existingOpenTask.assignedTo && existingOpenTask.assignedTo.id !== user.id
          ? existingOpenTask.assignedTo.name
          : null;

      const startedTask = await prisma.$transaction(async (tx) => {
        const claimed = await tx.assemblyTask.updateMany({
          where: { id: existingOpenTask.id, status: "PENDING" },
          data: {
            status: "IN_PROGRESS",
            assignedToId: user.id,
            startedAt: existingOpenTask.startedAt ?? new Date(),
          },
        });
        if (claimed.count !== 1) {
          throw new Error(`Cycle ${unit.unitCode} was just claimed by another mechanic.`);
        }

        if (existingOpenTask.activityType === "ASSEMBLY") {
          await tx.inventoryUnit.update({
            where: { id: unit.id },
            data: { status: "IN_ASSEMBLY" },
          });

          const asmBin = await requireWarehouseAssemblyBin(tx, existingOpenTask.warehouseId);
          if (unit.binId !== asmBin.id) {
            await placeUnitsInBin(tx, [unit.id], asmBin.id);
            await tx.binMovementLog.create({
              data: {
                warehouseId: existingOpenTask.warehouseId,
                unitId: unit.id,
                productId: unit.productId,
                quantity: 1,
                fromBinId: unit.binId,
                toBinId: asmBin.id,
                reason: "Moved to Assembly Bin via scan-to-start",
                movedById: user.id,
              },
            });
          }
        }

        await logActivity(tx, {
          module: "assembly",
          action: "status_changed",
          entityType: "AssemblyTask",
          entityId: existingOpenTask.id,
          entityRef: unit.unitCode,
          fromValue: "PENDING",
          toValue: "IN_PROGRESS",
          details: prevAssigneeName
            ? `${existingOpenTask.activityType} claimed & started via barcode scan (previously queued for ${prevAssigneeName})`
            : `${existingOpenTask.activityType} started via barcode scan`,
          userId: user.id,
          userName: user.name,
        });

        return existingOpenTask.id;
      });

      log.info("pending task started via scan", {
        taskId: startedTask,
        activityType: existingOpenTask.activityType,
        unitCode: unit.unitCode,
        userId: user.id,
      });
      return successResponse({
        started: true,
        selfAssigned: Boolean(prevAssigneeName),
        taskId: startedTask,
        activityType: existingOpenTask.activityType,
        unitCode: unit.unitCode,
        productName: unit.product.name,
      });
    }

    const unitSnapshot = {
      unitCode: unit.unitCode,
      productName: unit.product.name,
      status: unit.status,
      unitCondition: unit.unitCondition,
      nonAssemblable: unit.nonAssemblable,
      assembledAt: unit.assembledAt,
      lastFinalQcAt: unit.lastFinalQcAt,
      saleInvoiceNo: unit.saleInvoiceNo,
      inTransitOrderNo: activeTransit?.orderNo ?? null,
      inTransitRouteLabel,
    };

    // Case B: Mechanic explicitly confirmed starting 6-Point Final QC on an assembled bicycle
    if (parsed.data.activityType === "FINAL_QC") {
      const qcElig = checkUnitActivityEligibility(unitSnapshot, "FINAL_QC");
      if (!qcElig.ok) {
        return errorResponse(qcElig.reason, qcElig.httpStatus);
      }

      const qcLevel: AssemblyLevel =
        unit.assemblyLevel ?? unit.product.assemblyLevel ?? parsed.data.level ?? "A85";

      const qcTask = await prisma.$transaction(async (tx) => {
        const raceOpen = await tx.assemblyTask.findFirst({
          where: {
            unitId: unit.id,
            status: { in: ["PENDING", "IN_PROGRESS", "ON_HOLD"] },
          },
          select: { id: true },
        });
        if (raceOpen) {
          throw new Error(`Cycle ${unit.unitCode} already has an active workshop task.`);
        }

        const now = new Date();
        const task = await tx.assemblyTask.create({
          data: {
            unitId: unit.id,
            warehouseId: unit.warehouseId,
            deliveryId: unit.reservedForDeliveryId ?? null,
            level: qcLevel,
            activityType: "FINAL_QC",
            assignmentMode: "INDIVIDUAL",
            status: "IN_PROGRESS",
            assignedToId: user.id,
            assignedById: user.id,
            assignedAt: now,
            startedAt: now,
            notes: "Final QC self-started by mechanic via barcode scan",
          },
          select: { id: true },
        });

        await logActivity(tx, {
          module: "assembly",
          action: "self_started",
          entityType: "AssemblyTask",
          entityId: task.id,
          entityRef: unit.unitCode,
          fromValue: "ASSEMBLED",
          toValue: "IN_PROGRESS",
          details: `Mechanic self-started 6-Point Final QC (${unit.product.name})`,
          userId: user.id,
          userName: user.name,
        });

        return task;
      });

      log.info("final qc self-started by mechanic", {
        taskId: qcTask.id,
        unitId: unit.id,
        unitCode: unit.unitCode,
        userId: user.id,
      });

      return successResponse({
        started: true,
        selfAssigned: true,
        activityType: "FINAL_QC",
        taskId: qcTask.id,
        unitCode: unit.unitCode,
        productName: unit.product.name,
      });
    }

    // Case C: Already-assembled bicycle scanned without an open task -> offer 1-tap Final QC
    if (Boolean(unit.assembledAt) || unit.status === "ASSEMBLED") {
      const qcElig = checkUnitActivityEligibility(unitSnapshot, "FINAL_QC");
      if (qcElig.ok) {
        return successResponse({
          started: false,
          canStartFinalQc: true,
          alreadyQcPassed: Boolean(unit.lastFinalQcAt),
          scannedCode: unit.unitCode,
          unit: {
            id: unit.id,
            unitCode: unit.unitCode,
            productName: unit.product.name,
            sku: unit.product.sku,
            lastFinalQcAt: unit.lastFinalQcAt,
          },
        });
      }
      return errorResponse(qcElig.reason, qcElig.httpStatus);
    }

    // Case D: Unassigned unassembled box — validate unified ASSEMBLY eligibility (`RECEIVED`, `PUT_AWAY`, `ASSIGNED`, `RESERVED`, `RETURNED`)
    const asmElig = checkUnitActivityEligibility(unitSnapshot, "ASSEMBLY");
    if (!asmElig.ok) {
      return errorResponse(asmElig.reason, asmElig.httpStatus);
    }

    const resolvedLevel: AssemblyLevel | null = unit.product.assemblyLevel ?? parsed.data.level ?? null;
    if (!resolvedLevel) {
      return successResponse({
        started: false,
        needsLevel: true,
        scannedCode: unit.unitCode,
        suggestedLevel: unit.product.packingType === "CKD" ? "A50" : "A85",
        unit: {
          id: unit.id,
          unitCode: unit.unitCode,
          productName: unit.product.name,
          sku: unit.product.sku,
        },
      });
    }

    const createdTask = await prisma.$transaction(async (tx) => {
      const raceOpen = await tx.assemblyTask.findFirst({
        where: {
          unitId: unit.id,
          status: { in: ["PENDING", "IN_PROGRESS", "ON_HOLD"] },
        },
        select: { id: true },
      });
      if (raceOpen) {
        throw new Error(`Cycle ${unit.unitCode} already has an active assembly task.`);
      }

      if (!unit.product.assemblyLevel) {
        const saved = await tx.product.updateMany({
          where: { id: unit.product.id, assemblyLevel: null },
          data: { assemblyLevel: resolvedLevel },
        });
        if (saved.count === 1) {
          await logActivity(tx, {
            module: "assembly",
            action: "updated",
            entityType: "Product",
            entityId: unit.product.id,
            entityRef: unit.product.sku,
            fromValue: null,
            toValue: resolvedLevel,
            details: `Assembly condition level set to ${assemblyLevelLabel(resolvedLevel)} at mechanic self-start (${unit.unitCode})`,
            userId: user.id,
            userName: user.name,
          });
        }
      }

      const asmBin = await requireWarehouseAssemblyBin(tx, unit.warehouseId);
      const now = new Date();

      const task = await tx.assemblyTask.create({
        data: {
          unitId: unit.id,
          warehouseId: unit.warehouseId,
          level: resolvedLevel,
          activityType: "ASSEMBLY",
          assignmentMode: "INDIVIDUAL",
          status: "IN_PROGRESS",
          assignedToId: user.id,
          assignedById: user.id,
          assignedAt: now,
          startedAt: now,
          notes: "Self-started by mechanic via barcode scan",
        },
        select: { id: true },
      });

      await tx.inventoryUnit.update({
        where: { id: unit.id },
        data: { status: "IN_ASSEMBLY" },
      });

      if (unit.binId !== asmBin.id) {
        await placeUnitsInBin(tx, [unit.id], asmBin.id);
        await tx.binMovementLog.create({
          data: {
            warehouseId: unit.warehouseId,
            unitId: unit.id,
            productId: unit.productId,
            quantity: 1,
            fromBinId: unit.binId,
            toBinId: asmBin.id,
            reason: "Moved to Assembly Bin via mechanic self-start scan",
            movedById: user.id,
          },
        });
      }

      await logActivity(tx, {
        module: "assembly",
        action: "self_started",
        entityType: "AssemblyTask",
        entityId: task.id,
        entityRef: unit.unitCode,
        fromValue: unit.status,
        toValue: "IN_PROGRESS",
        details: `Mechanic self-started unassigned box (${unit.product.name}) at ${assemblyLevelLabel(resolvedLevel)}`,
        userId: user.id,
        userName: user.name,
      });

      return task;
    });

    log.info("unassigned box self-started by mechanic", {
      taskId: createdTask.id,
      unitId: unit.id,
      unitCode: unit.unitCode,
      previousStatus: unit.status,
      userId: user.id,
      level: resolvedLevel,
    });

    return successResponse({
      started: true,
      selfAssigned: true,
      activityType: "ASSEMBLY",
      taskId: createdTask.id,
      unitCode: unit.unitCode,
      productName: unit.product.name,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    const msg = error instanceof Error ? error.message : "Failed to self-start box";
    log.error("self-start failed", { message: msg });
    return errorResponse(msg, 400);
  }
}

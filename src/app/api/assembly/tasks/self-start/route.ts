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

const log = createLogger("assembly:self-start");

const selfStartSchema = z.object({
  scannedCode: z.string().trim().min(1, "Scan or enter a box barcode"),
  level: z.enum(["A50", "A85", "FULL"]).optional(),
});

/**
 * POST /api/assembly/tasks/self-start
 *
 * Allows an authorized mechanic (`assembly.edit`) to scan ANY unassigned (or pending) box barcode
 * in their assigned warehouse and immediately claim & start building it — without waiting for
 * a manager to manually assign urgent boxes first.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await requireFeature("assembly", "edit");
    const scope = getUserSiteScope(user);

    const parsed = selfStartSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
      return errorResponse(parsed.error.issues[0]?.message ?? "Scan or enter a box barcode", 400);
    }

    const cleanedCode = parsed.data.scannedCode.replace(/^UNIT:/i, "").trim();
    if (!cleanedCode) {
      return errorResponse("Scan or enter a box barcode", 400);
    }

    const unit = await prisma.inventoryUnit.findFirst({
      where: {
        OR: [
          { unitCode: { equals: cleanedCode, mode: "insensitive" } },
          { frameNumber: { equals: cleanedCode, mode: "insensitive" } },
        ],
      },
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
      },
    });

    if (!unit) {
      return errorResponse(`No bicycle box found matching barcode "${cleanedCode}".`, 404);
    }

    if (!canAccessWarehouse(scope, { id: unit.warehouseId, storeId: unit.warehouse.storeId })) {
      return errorResponse(
        `Unit ${unit.unitCode} belongs to ${unit.warehouse.name}, outside your assigned location.`,
        403
      );
    }

    // Check if this mechanic already has an active build
    const activeMine = await prisma.assemblyTask.findFirst({
      where: {
        assignedToId: user.id,
        status: { in: ["IN_PROGRESS", "ON_HOLD"] },
      },
      include: { unit: { select: { unitCode: true } } },
    });

    if (activeMine) {
      if (activeMine.unitId === unit.id) {
        return successResponse({
          started: true,
          alreadyActive: true,
          taskId: activeMine.id,
          unitCode: unit.unitCode,
          productName: unit.product.name,
        });
      }
      return errorResponse(
        `You already have an active build (${activeMine.unit.unitCode}). Complete or put it on hold before starting another box.`,
        409
      );
    }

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
      return errorResponse(
        `Unit ${unit.unitCode} is already ${existingOpenTask.status === "ON_HOLD" ? "on hold" : "in progress"} with ${existingOpenTask.assignedTo?.name ?? "another mechanic"}.`,
        409
      );
    }

    // Case A: Existing PENDING task (assigned to this mechanic, Team Pool, or unclaimed pending urgent box)
    if (existingOpenTask && existingOpenTask.status === "PENDING") {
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
          throw new Error(`Unit ${unit.unitCode} was just claimed by someone else.`);
        }

        await tx.inventoryUnit.update({
          where: { id: unit.id },
          data: { status: "IN_ASSEMBLY" },
        });

        if (existingOpenTask.activityType === "ASSEMBLY") {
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
            ? `Build claimed & started via barcode scan (previously queued for ${prevAssigneeName})`
            : "Build started via barcode scan",
          userId: user.id,
          userName: user.name,
        });

        return existingOpenTask.id;
      });

      log.info("pending task started via scan", { taskId: startedTask, unitCode: unit.unitCode, userId: user.id });
      return successResponse({
        started: true,
        selfAssigned: Boolean(prevAssigneeName),
        taskId: startedTask,
        unitCode: unit.unitCode,
        productName: unit.product.name,
      });
    }

    // Case B: Unassigned box — validate unit eligibility
    if (unit.assembledAt || unit.status === "ASSEMBLED") {
      return errorResponse(`Unit ${unit.unitCode} is already assembled.`, 400);
    }
    if (unit.nonAssemblable) {
      return errorResponse(`Unit ${unit.unitCode} is marked No Assembly (box-sale / non-assemblable).`, 400);
    }
    if (unit.status === "EXPECTED") {
      return errorResponse(
        `Unit ${unit.unitCode} has not been scanned in at Inward yet (status: EXPECTED). Receive it in Inward first.`,
        400
      );
    }
    if (unit.status !== "RECEIVED" && unit.status !== "ASSIGNED") {
      return errorResponse(`Unit ${unit.unitCode} cannot be started (current status: ${unit.status}).`, 400);
    }

    const resolvedLevel: AssemblyLevel | null = unit.product.assemblyLevel ?? parsed.data.level ?? null;
    if (!resolvedLevel) {
      return successResponse({
        started: false,
        needsLevel: true,
        scannedCode: cleanedCode,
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
        throw new Error(`Unit ${unit.unitCode} already has an active assembly task.`);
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
        fromValue: "UNASSIGNED",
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
      userId: user.id,
      level: resolvedLevel,
    });

    return successResponse({
      started: true,
      selfAssigned: true,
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

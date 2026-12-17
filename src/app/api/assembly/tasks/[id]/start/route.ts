export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { userCan } from "@/lib/rbac";
import { canAccessWarehouse, getUserSiteScope } from "@/lib/site-scope";
import { logActivity } from "@/lib/activity-log";
import { createLogger } from "@/lib/logger";
import { requireWarehouseAssemblyBin } from "@/lib/units/assembly-bin";
import { placeUnitsInBin } from "@/lib/units/bins";
import { doesScanMatchUnit } from "@/lib/units/barcode-resolution";

const log = createLogger("assembly:start");

const startBodySchema = z.object({
  scannedCode: z.string().trim().optional(),
});

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await requireFeature("assembly", "edit");
    const { id } = await params;
    const parsed = startBodySchema.safeParse(await req.json().catch(() => ({})));
    const body = parsed.success ? parsed.data : {};

    const task = await prisma.assemblyTask.findUnique({
      where: { id },
      include: {
        unit: {
          include: {
            product: { select: { sku: true, name: true } },
          },
        },
        warehouse: { select: { id: true, storeId: true } },
      },
    });

    if (!task) return errorResponse("Assembly task not found", 404);
    const scope = getUserSiteScope(user);
    if (!canAccessWarehouse(scope, task.warehouse)) {
      return errorResponse("Task belongs to a different store or warehouse location", 403);
    }

    const isSupervisor = await userCan(user.id, "assembly", "approve");
    const isTeamPool = task.assignmentMode === "TEAM" && !task.assignedToId;
    if (!isSupervisor && !isTeamPool && task.assignedToId !== user.id) {
      log.warn("start refused", { taskId: id, reason: "not assignee", userId: user.id });
      return errorResponse("You can only start tasks assigned to you", 403);
    }

    if (task.status === "COMPLETED") {
      return errorResponse("Task is already completed", 400);
    }

    const matchCheck = doesScanMatchUnit(body.scannedCode, {
      unitCode: task.unit.unitCode,
      frameNumber: task.unit.frameNumber,
      publicQrToken: task.unit.publicQrToken,
      productSku: task.unit.product.sku,
    });
    if (!matchCheck.matched) {
      return errorResponse(matchCheck.reason, 400);
    }

    // One RUNNING job per mechanic. An ON_HOLD job is parked and never blocks a new start.
    const activeOther = await prisma.assemblyTask.findFirst({
      where: {
        assignedToId: user.id,
        status: "IN_PROGRESS",
        id: { not: id },
      },
      include: { unit: { select: { unitCode: true } } },
    });
    if (activeOther) {
      return errorResponse(
        `You already have an active job (${activeOther.unit.unitCode}). Complete it or put it on hold before starting another.`,
        409
      );
    }

    const updated = await prisma.$transaction(async (tx) => {
      const t = await tx.assemblyTask.update({
        where: { id },
        data: {
          status: "IN_PROGRESS",
          assignedToId: task.assignedToId ?? user.id,
          startedAt: task.startedAt || new Date(),
        },
        select: {
          id: true,
          unitId: true,
          warehouseId: true,
          level: true,
          activityType: true,
          assignmentMode: true,
          status: true,
          assignedToId: true,
          assignedById: true,
          assignedAt: true,
        },
      });

      // Confirm physical movement into the Assembly Bin & IN_ASSEMBLY status on first build start.
      // For FINAL_QC and DISPLAY_PREP, keep the assembled unit's sellable status intact.
      if (task.activityType === "ASSEMBLY") {
        await tx.inventoryUnit.update({
          where: { id: task.unitId },
          data: { status: "IN_ASSEMBLY" },
        });

        const asmBin = await requireWarehouseAssemblyBin(tx, task.warehouseId);
        if (task.unit.binId !== asmBin.id) {
          await placeUnitsInBin(tx, [task.unitId], asmBin.id);
          await tx.binMovementLog.create({
            data: {
              warehouseId: task.warehouseId,
              unitId: task.unitId,
              productId: task.unit.productId,
              quantity: 1,
              fromBinId: task.unit.binId,
              toBinId: asmBin.id,
              reason: "Moved to Assembly Bin via scan-to-start",
              movedById: user.id,
            },
          });
        }
      }

      // Defect 5 (plan 1709): assembly wrote no activity log, so builds per day could not be
      // counted from history.
      await logActivity(tx, {
        module: "assembly",
        action: "status_changed",
        entityType: "AssemblyTask",
        entityId: id,
        entityRef: task.unit.unitCode,
        fromValue: task.status,
        toValue: "IN_PROGRESS",
        details: "Build started",
        userId: user.id,
        userName: user.name,
      });

      return t;
    });

    log.info("build started", { taskId: id, unitId: task.unitId });
    return successResponse(updated);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("start failed", { message: error instanceof Error ? error.message : String(error) });
    return errorResponse(error instanceof Error ? error.message : "Failed to start assembly task", 500);
  }
}

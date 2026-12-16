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
import { validateFinalQcChecklist } from "@/lib/units/qc-checklist";

const log = createLogger("assembly:complete");

const completeBodySchema = z.object({
  scannedCode: z.string().trim().optional(),
  photoUrl: z.string().optional(),
  evidencePending: z.boolean().optional(),
  destinationBinId: z.string().optional(),
  frameNumber: z.string().max(100).optional(),
  notes: z.string().max(1000).optional(),
  qcChecklist: z
    .record(z.string(), z.union([z.boolean(), z.literal("NA")]))
    .optional(),
  qcPassed: z.boolean().optional(),
  isEcycle: z.boolean().optional(),
});

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await requireFeature("assembly", "edit");
    const { id } = await params;
    const parsed = completeBodySchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      log.warn("complete refused", { taskId: id, field: issue?.path.join("."), code: issue?.code });
      return errorResponse(issue?.message ?? "Invalid completion", 400);
    }
    const { scannedCode, photoUrl, evidencePending, destinationBinId, frameNumber, notes, qcChecklist, qcPassed, isEcycle } = parsed.data;

    const task = await prisma.assemblyTask.findUnique({
      where: { id },
      include: {
        warehouse: { select: { id: true, storeId: true } },
        unit: {
          include: {
            product: {
              select: { id: true, name: true, sku: true, category: { select: { name: true } } },
            },
          },
        },
        assignedTo: { select: { id: true, name: true } },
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
      log.warn("complete refused", { taskId: id, reason: "not assignee", userId: user.id });
      return errorResponse("You can only complete tasks assigned to you", 403);
    }

    if (task.status === "COMPLETED") {
      return errorResponse("Task is already completed", 400);
    }
    if (task.status === "CANCELLED" || !["PENDING", "IN_PROGRESS", "ON_HOLD"].includes(task.status)) {
      log.warn("complete refused: task cancelled or not open", { taskId: id, status: task.status });
      return errorResponse("Cannot complete a cancelled assembly task", 400);
    }
    if (["SOLD", "LOST", "RESET", "TRANSFERRED"].includes(task.unit.status)) {
      log.warn("complete refused: unit no longer buildable", {
        taskId: id,
        unitId: task.unitId,
        unitStatus: task.unit.status,
      });
      return errorResponse(
        `Cannot complete ${task.activityType}: cycle ${task.unit.unitCode} is ${task.unit.status.toLowerCase()}`,
        409
      );
    }
    if (task.activityType === "ASSEMBLY" && task.unit.status === "ASSEMBLED" && task.unit.assembledAt) {
      return errorResponse(`Cycle ${task.unit.unitCode} is already assembled`, 409);
    }

    const cleanedScan = scannedCode?.trim().replace(/^UNIT:/i, "").trim().toUpperCase() ?? "";
    const unitMatches =
      cleanedScan.length > 0 &&
      (cleanedScan === task.unit.unitCode.toUpperCase() ||
        (task.unit.frameNumber ? cleanedScan === task.unit.frameNumber.trim().toUpperCase() : false));
    if (!unitMatches) {
      return errorResponse(
        `Scan the exact barcode for ${task.unit.unitCode} to confirm completion.`,
        400
      );
    }

    const finalPhotoUrl = photoUrl?.trim() || task.photoUrl?.trim() || null;
    const isQcFail = task.activityType === "FINAL_QC" && qcPassed === false;
    if (isQcFail && !finalPhotoUrl && !evidencePending) {
      return errorResponse("A defect photo (or Evidence Pending flag) is required when Final QC fails", 400);
    }

    let normalizedChecklist: Record<string, boolean | "NA"> | undefined;
    if (task.activityType === "FINAL_QC" && !isQcFail) {
      const catName = task.unit.product.category?.name?.toLowerCase() ?? "";
      const prodName = task.unit.product.name.toLowerCase();
      const inferEcycle = isEcycle ?? (catName.includes("e-cycle") || catName.includes("electric") || prodName.includes("emotorad"));
      const check = validateFinalQcChecklist(qcChecklist, inferEcycle);
      if (!check.valid) {
        return errorResponse(
          `Complete all required 6-point Final QC items: ${check.missingLabels.join(", ")}`,
          400
        );
      }
      normalizedChecklist = check.normalized;
    }

    const mechanicId = task.assignedToId ?? user.id;
    const mechanicName = task.assignedTo?.name ?? user.name;

    // Calculate final hold seconds if it was ON_HOLD
    let finalHoldAdd = 0;
    if (task.status === "ON_HOLD" && task.holdStartedAt) {
      finalHoldAdd = Math.max(0, Math.round((Date.now() - new Date(task.holdStartedAt).getTime()) / 1000));
    }

    const completedAt = new Date();

    const isFirstAssembly = task.activityType === "ASSEMBLY" && !task.unit.assembledAt;

    const result = await prisma.$transaction(async (tx) => {
      // 1. Claim AssemblyTask completion atomically
      const taskClaim = await tx.assemblyTask.updateMany({
        where: { id, status: { in: ["PENDING", "IN_PROGRESS", "ON_HOLD"] } },
        data: {
          status: isQcFail ? "ON_HOLD" : "COMPLETED",
          assignedToId: mechanicId,
          completedAt: isQcFail ? null : completedAt,
          photoUrl: finalPhotoUrl,
          evidencePending: Boolean(evidencePending),
          notes: notes?.trim() || task.notes,
          holdStartedAt: isQcFail ? completedAt : null,
          holdIssue: isQcFail ? "CYCLE" : task.holdIssue,
          totalHoldSeconds: { increment: finalHoldAdd },
          ...(normalizedChecklist ? { qcChecklistJson: normalizedChecklist } : {}),
          ...(task.activityType === "FINAL_QC" ? { qcPassed: !isQcFail } : {}),
          payrollEligible: isFirstAssembly,
        },
      });
      if (taskClaim.count !== 1) {
        throw new Error("Assembly task is no longer open for completion.");
      }

      // 2. Update InventoryUnit according to activityType (never auto-mark On Display on DISPLAY_PREP)
      if (isQcFail) {
        await tx.inventoryUnit.update({
          where: { id: task.unitId },
          data: {
            status: "DAMAGED",
            lastFinalQcAt: null,
            lastFinalQcById: null,
            lastFinalQcTaskId: null,
            lastFinalQcDeliveryId: null,
          },
        });
      } else if (task.activityType === "FINAL_QC") {
        await tx.inventoryUnit.update({
          where: { id: task.unitId },
          data: {
            lastFinalQcAt: completedAt,
            lastFinalQcById: mechanicId,
            lastFinalQcTaskId: id,
            lastFinalQcDeliveryId: task.deliveryId ?? task.unit.reservedForDeliveryId ?? null,
            status: task.unit.status === "IN_ASSEMBLY" ? "ASSEMBLED" : task.unit.status,
          },
        });
      } else if (task.activityType === "DISPLAY_PREP") {
        // Pedal fixing only — Store Staff scans into physical Display Bin separately.
        if (task.unit.status === "IN_ASSEMBLY" || task.unit.status === "ASSIGNED") {
          await tx.inventoryUnit.update({
            where: { id: task.unitId },
            data: { status: "ASSEMBLED" },
          });
        }
      } else {
        const unitClaim = await tx.inventoryUnit.updateMany({
          where: {
            id: task.unitId,
            status: { in: ["RECEIVED", "PUT_AWAY", "ASSIGNED", "IN_ASSEMBLY", "RESERVED", "RETURNED"] },
          },
          data: {
            status: "ASSEMBLED",
            assembledById: mechanicId,
            assembledAt: task.unit.assembledAt ?? completedAt,
            assemblyLevel: task.level,
            frameNumber: frameNumber?.trim() || task.unit.frameNumber || null,
          },
        });
        if (unitClaim.count !== 1) {
          throw new Error(`Cycle ${task.unit.unitCode} is no longer in a buildable state.`);
        }
      }

      // 3. Relocate via placeUnitsInBin so BinStock + nonAssemblable stay authoritative
      if (!isQcFail) {
        const targetBinId =
          destinationBinId ||
          (task.activityType === "ASSEMBLY"
            ? (await requireWarehouseAssemblyBin(tx, task.warehouseId)).id
            : undefined);
        if (targetBinId && targetBinId !== task.unit.binId) {
          await placeUnitsInBin(tx, [task.unitId], targetBinId);
          await tx.binMovementLog.create({
            data: {
              warehouseId: task.warehouseId,
              unitId: task.unitId,
              productId: task.unit.productId,
              quantity: 1,
              fromBinId: task.unit.binId,
              toBinId: targetBinId,
              reason: `${task.activityType} completed — moved to bin by ${mechanicName}`,
              movedById: user.id,
            },
          });
        }
      }

      // 4. Payroll earn-sync: ONLY first full ASSEMBLY writes AssemblyLog
      if (isFirstAssembly) {
        await tx.assemblyLog.create({
          data: {
            mechanicId,
            assemblyType: task.level,
            bikeModel: task.unit.product.name,
            notes: `Build completed on Assembly Line (${task.unit.unitCode})`,
            photos: finalPhotoUrl ? [finalPhotoUrl] : [],
            createdAt: completedAt,
          },
        });
      }

      // 5. Activity log (no duration/timing leaked)
      await logActivity(tx, {
        module: "assembly",
        action: "status_changed",
        entityType: "AssemblyTask",
        entityId: id,
        entityRef: task.unit.unitCode,
        fromValue: task.status,
        toValue: isQcFail ? "ON_HOLD" : "COMPLETED",
        details: `${task.activityType} ${isQcFail ? "failed QC" : "completed"} by ${mechanicName}`,
        userId: user.id,
        userName: user.name,
      });

      return tx.assemblyTask.findUniqueOrThrow({
        where: { id },
        select: {
          id: true,
          unitId: true,
          warehouseId: true,
          level: true,
          activityType: true,
          assignmentMode: true,
          status: true,
          assignedToId: true,
          qcPassed: true,
          evidencePending: true,
          payrollEligible: true,
        },
      });
    });

    log.info("activity completed", { taskId: id, unitId: task.unitId, activityType: task.activityType, mechanicId });
    return successResponse(result);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("complete failed", { message: error instanceof Error ? error.message : String(error) });
    return errorResponse(error instanceof Error ? error.message : "Failed to complete assembly task", 500);
  }
}

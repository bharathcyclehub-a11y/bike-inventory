export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { userCan } from "@/lib/rbac";
import { canAccessWarehouse, getUserSiteScope } from "@/lib/site-scope";
import { logActivity } from "@/lib/activity-log";
import { notifyAssemblyAssigned } from "@/lib/notify/stock-audit";
import { placeUnitsInBin } from "@/lib/units/bins";
import { createLogger } from "@/lib/logger";

const log = createLogger("assembly:task-manage");

const patchSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("REASSIGN"),
      assignmentMode: z.enum(["INDIVIDUAL", "TEAM"]).default("INDIVIDUAL"),
      assignedToId: z.string().min(1).nullable().optional(),
      notes: z.string().max(500).optional(),
    })
    .refine((d) => d.assignmentMode === "TEAM" || Boolean(d.assignedToId), {
      message: "Choose a mechanic or select Team Pool",
      path: ["assignedToId"],
    }),
  z.object({
    action: z.literal("CANCEL"),
    reason: z
      .string({ error: "Enter a cancellation reason" })
      .trim()
      .min(3, "Enter a cancellation reason (at least 3 characters)")
      .max(500),
    confirm: z.literal(true, { error: "Confirm the cancellation before submitting" }),
    /**
     * Physical state of the bicycle after an ASSEMBLY job that had started.
     * UNOPENED: box never opened — move back to the storage bin it came from (To Assign).
     * PARTIAL: partially built — keep it exactly where it physically is.
     */
    physicalCondition: z.enum(["UNOPENED", "PARTIAL"]).optional(),
  }),
]);

const CANCELLABLE_STATUSES = ["PENDING", "IN_PROGRESS", "ON_HOLD"] as const;

/**
 * PATCH /api/assembly/tasks/[id]
 * REASSIGN: an unstarted (PENDING) task.
 * CANCEL: a Waiting to Start, In Progress or On Hold task — releases the mechanic at once,
 * never credits completion or payroll, and keeps the unit's barcode and bin history intact.
 */
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await requireFeature("assembly", "approve").catch(async (err) => {
      if (err instanceof AuthError) {
        return requireFeature("custodian", "edit");
      }
      throw err;
    });
    const scope = getUserSiteScope(user);
    const { id } = await params;

    const parsed = patchSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
      return errorResponse(parsed.error.issues[0]?.message ?? "Invalid request", 400);
    }
    const body = parsed.data;

    const task = await prisma.assemblyTask.findUnique({
      where: { id },
      include: {
        warehouse: { select: { id: true, name: true, storeId: true } },
        assignedTo: { select: { id: true, name: true } },
        unit: {
          select: {
            id: true,
            unitCode: true,
            status: true,
            binId: true,
            productId: true,
            assembledAt: true,
            bin: { select: { id: true, code: true, name: true } },
            product: { select: { name: true } },
          },
        },
      },
    });
    if (!task) return errorResponse("Assembly task not found", 404);
    if (!canAccessWarehouse(scope, task.warehouse)) {
      return errorResponse(
        `Task ${task.unit.unitCode} is in ${task.warehouse.name}, outside your assigned location`,
        403
      );
    }
    if (body.action === "REASSIGN") {
      if (task.status !== "PENDING") {
        return errorResponse(
          `Only unstarted (Waiting to Start) tasks can be reassigned. This task is currently ${task.status}. Cancel it first, then assign again.`,
          409
        );
      }
      const assignmentMode = body.assignmentMode;
      const nextAssigneeId = assignmentMode === "TEAM" ? null : (body.assignedToId ?? null);
      let nextAssignee: { id: string; name: string } | null = null;

      if (nextAssigneeId) {
        const found = await prisma.user.findUnique({
          where: { id: nextAssigneeId },
          select: {
            id: true,
            name: true,
            isActive: true,
            storeAssignments: { select: { storeId: true } },
            warehouseAssignments: {
              select: { warehouseId: true, warehouse: { select: { id: true, name: true, storeId: true } } },
            },
          },
        });
        if (!found || !found.isActive) {
          return errorResponse("Selected mechanic is inactive or not found", 400);
        }
        const canAssemble = await userCan(found.id, "assembly", "edit");
        if (!canAssemble) {
          return errorResponse(`${found.name} does not have workshop assembly permission`, 400);
        }
        const assigneeScope = {
          storeIds: found.storeAssignments.map((s) => s.storeId),
          warehouseIds: found.warehouseAssignments.map((w) => w.warehouseId),
          warehouseStoreIds: found.warehouseAssignments.map((w) => w.warehouse.storeId),
        };
        if (!canAccessWarehouse(assigneeScope, task.warehouse)) {
          const assignedWh = found.warehouseAssignments.map((w) => w.warehouse.name).join(", ");
          return errorResponse(
            assignedWh
              ? `${found.name} is assigned to ${assignedWh} and cannot build in ${task.warehouse.name}`
              : `${found.name} is outside ${task.warehouse.name}'s location scope`,
            400
          );
        }
        nextAssignee = { id: found.id, name: found.name };
      }

      const claimed = await prisma.$transaction(async (tx) => {
        const upd = await tx.assemblyTask.updateMany({
          where: { id, status: "PENDING" },
          data: {
            assignmentMode,
            assignedToId: nextAssigneeId,
            assignedById: user.id,
            assignedAt: new Date(),
            ...(body.notes !== undefined ? { notes: body.notes.trim() || null } : {}),
          },
        });
        if (upd.count !== 1) return false;

        await logActivity(tx, {
          module: "assembly",
          action: "reassigned",
          entityType: "AssemblyTask",
          entityId: task.id,
          entityRef: task.unit.unitCode,
          fromValue: task.assignedTo?.name ?? "Team Pool",
          toValue: nextAssignee?.name ?? "Team Pool",
          details: `Reassigned ${task.activityType} task for ${task.unit.unitCode} (${task.warehouse.name})`,
          userId: user.id,
          userName: user.name,
        });
        return true;
      });

      if (!claimed) {
        return errorResponse("Task already started or changed before reassigning", 409);
      }

      if (nextAssigneeId && nextAssigneeId !== task.assignedToId) {
        notifyAssemblyAssigned({
          assignedToId: nextAssigneeId,
          actorId: user.id,
          actorName: user.name,
          unitCount: 1,
          productNames: [task.unit.product.name],
        });
      }

      log.info("assembly task reassigned", {
        taskId: id,
        unitCode: task.unit.unitCode,
        to: nextAssignee?.name ?? "TEAM",
      });

      return successResponse({
        reassigned: true,
        taskId: id,
        assignedTo: nextAssignee,
        assignmentMode,
      });
    }

    // ─── CANCEL: Waiting to Start, In Progress or On Hold ───────────────────────────────────
    if (!(CANCELLABLE_STATUSES as readonly string[]).includes(task.status)) {
      return errorResponse(
        `${task.unit.unitCode} is ${task.status === "COMPLETED" ? "already completed" : task.status.toLowerCase()} and cannot be cancelled.`,
        409
      );
    }

    const reason = body.reason.trim();
    const wasStarted = task.status === "IN_PROGRESS" || task.status === "ON_HOLD";
    const isBuild = task.activityType === "ASSEMBLY";
    if (isBuild && wasStarted && !body.physicalCondition) {
      return errorResponse(
        "Choose the bicycle's physical condition: box not opened, or partially assembled.",
        400
      );
    }
    const physicalCondition = isBuild && wasStarted ? body.physicalCondition! : null;

    const result = await prisma.$transaction(async (tx) => {
      const now = new Date();
      const heldSeconds =
        task.status === "ON_HOLD" && task.holdStartedAt
          ? Math.max(0, Math.round((now.getTime() - new Date(task.holdStartedAt).getTime()) / 1000))
          : 0;

      // Claim on the status we read, so a mechanic completing at the same moment cannot race us.
      const upd = await tx.assemblyTask.updateMany({
        where: { id, status: task.status },
        data: {
          status: "CANCELLED",
          holdStartedAt: null,
          totalHoldSeconds: { increment: heldSeconds },
          completedAt: null,
          payrollEligible: false,
          notes: `${task.notes ? `${task.notes} · ` : ""}Cancelled by ${user.name}: ${reason}${
            physicalCondition ? ` (${physicalCondition === "UNOPENED" ? "box not opened" : "partially assembled"})` : ""
          }`,
        },
      });
      if (upd.count !== 1) return null;

      let unitOutcome = "Unit unchanged";
      let movedToBin: { code: string; name: string } | null = null;

      if (isBuild) {
        const otherOpen = await tx.assemblyTask.count({
          where: { unitId: task.unitId, id: { not: id }, status: { in: [...CANCELLABLE_STATUSES] } },
        });

        if (otherOpen === 0) {
          const unit = await tx.inventoryUnit.findUniqueOrThrow({
            where: { id: task.unitId },
            select: { id: true, status: true, binId: true, productId: true, assembledAt: true, unitCode: true },
          });

          if (unit.status === "ASSIGNED") {
            // Never started: simply back to To Assign in the bin it is in.
            await tx.inventoryUnit.update({
              where: { id: unit.id },
              data: { status: unit.binId ? "PUT_AWAY" : "RECEIVED" },
            });
            unitOutcome = "Returned to To Assign";
          } else if (unit.status === "IN_ASSEMBLY" && !unit.assembledAt) {
            if (physicalCondition === "UNOPENED") {
              // Find the storage bin it came from (the move into the Assembly Bin at start).
              const lastMoveIn = unit.binId
                ? await tx.binMovementLog.findFirst({
                    where: { unitId: unit.id, toBinId: unit.binId, fromBinId: { not: null } },
                    orderBy: { createdAt: "desc" },
                    select: { fromBinId: true },
                  })
                : null;
              const backBinId = lastMoveIn?.fromBinId ?? null;
              const backBin = backBinId
                ? await tx.bin.findUnique({
                    where: { id: backBinId },
                    select: { id: true, code: true, name: true, isActive: true, warehouseId: true },
                  })
                : null;

              await tx.inventoryUnit.update({ where: { id: unit.id }, data: { status: "PUT_AWAY" } });

              if (backBin && backBin.isActive && backBin.warehouseId === task.warehouseId && backBin.id !== unit.binId) {
                await placeUnitsInBin(tx, [unit.id], backBin.id);
                await tx.binMovementLog.create({
                  data: {
                    warehouseId: task.warehouseId,
                    unitId: unit.id,
                    productId: unit.productId,
                    quantity: 1,
                    fromBinId: unit.binId,
                    toBinId: backBin.id,
                    reason: `Assembly cancelled (box not opened) — returned to ${backBin.code}`,
                    movedById: user.id,
                  },
                });
                movedToBin = { code: backBin.code, name: backBin.name };
                unitOutcome = `Box not opened — returned to ${backBin.code} (To Assign)`;
              } else {
                unitOutcome = "Box not opened — back in To Assign (kept in current bin)";
              }
            } else {
              // Partially built: keep its physical location; record the real condition.
              await tx.inventoryUnit.update({
                where: { id: unit.id },
                data: {
                  status: "PUT_AWAY",
                  conditionNote: `Partially assembled — assembly cancelled ${now.toISOString().slice(0, 10)}: ${reason}`.slice(0, 500),
                  conditionUpdatedAt: now,
                },
              });
              unitOutcome = `Partially assembled — kept in ${task.unit.bin?.code ?? "current location"}, ready to reassign`;
            }
          } else {
            // DAMAGED (marked on hold), already assembled, sold, etc. — physical status is the truth.
            unitOutcome = `Unit status ${unit.status} preserved`;
          }
        }
      }

      await logActivity(tx, {
        module: "assembly",
        action: "cancelled",
        entityType: "AssemblyTask",
        entityId: task.id,
        entityRef: task.unit.unitCode,
        fromValue: task.status,
        toValue: "CANCELLED",
        details: `${task.activityType} cancelled — ${reason}. ${unitOutcome}. Mechanic: ${
          task.assignedTo?.name ?? "Team Pool"
        }. No completion or payroll credit.`,
        userId: user.id,
        userName: user.name,
      });

      return { unitOutcome, movedToBin };
    });

    if (!result) {
      return errorResponse(`${task.unit.unitCode} changed meanwhile — reload and try again`, 409);
    }

    log.info("assembly task cancelled", {
      taskId: id,
      unitCode: task.unit.unitCode,
      fromStatus: task.status,
      physicalCondition,
    });
    return successResponse({
      cancelled: true,
      taskId: id,
      unitCode: task.unit.unitCode,
      fromStatus: task.status,
      releasedMechanic: task.assignedTo?.name ?? null,
      unitOutcome: result.unitOutcome,
      movedToBin: result.movedToBin,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("assembly task manage failed", {
      message: error instanceof Error ? error.message : String(error),
    });
    return errorResponse("Failed to update assembly task", 500);
  }
}

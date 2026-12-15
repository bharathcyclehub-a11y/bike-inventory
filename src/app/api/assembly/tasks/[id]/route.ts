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
    reason: z.string().max(500).optional(),
  }),
]);

/**
 * PATCH /api/assembly/tasks/[id]
 * Reassign or Cancel an unstarted (PENDING) assembly task while preserving unit & bin integrity.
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
    if (task.status !== "PENDING") {
      return errorResponse(
        `Only unstarted (Waiting to Start) tasks can be ${
          body.action === "CANCEL" ? "cancelled" : "reassigned"
        }. This task is currently ${task.status}.`,
        409
      );
    }

    if (body.action === "REASSIGN") {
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

    // CANCEL unstarted task cleanly
    const reason = body.reason?.trim() || "Cancelled before assembly started";
    const cancelled = await prisma.$transaction(async (tx) => {
      const upd = await tx.assemblyTask.updateMany({
        where: { id, status: "PENDING" },
        data: {
          status: "CANCELLED",
          notes: task.notes ? `${task.notes} · Cancelled: ${reason}` : reason,
        },
      });
      if (upd.count !== 1) return false;

      if (task.activityType === "ASSEMBLY" && task.unit.status === "ASSIGNED") {
        const otherOpen = await tx.assemblyTask.count({
          where: {
            unitId: task.unitId,
            id: { not: id },
            status: { in: ["PENDING", "IN_PROGRESS", "ON_HOLD"] },
          },
        });
        if (otherOpen === 0) {
          await tx.inventoryUnit.update({
            where: { id: task.unitId },
            data: { status: task.unit.binId ? "PUT_AWAY" : "RECEIVED" },
          });
        }
      }

      await logActivity(tx, {
        module: "assembly",
        action: "cancelled",
        entityType: "AssemblyTask",
        entityId: task.id,
        entityRef: task.unit.unitCode,
        fromValue: "PENDING",
        toValue: "CANCELLED",
        details: `${reason} (${task.unit.unitCode})`,
        userId: user.id,
        userName: user.name,
      });
      return true;
    });

    if (!cancelled) {
      return errorResponse("Task already started or changed before cancelling", 409);
    }

    log.info("assembly task cancelled", { taskId: id, unitCode: task.unit.unitCode });
    return successResponse({ cancelled: true, taskId: id });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("assembly task manage failed", {
      message: error instanceof Error ? error.message : String(error),
    });
    return errorResponse("Failed to update assembly task", 500);
  }
}

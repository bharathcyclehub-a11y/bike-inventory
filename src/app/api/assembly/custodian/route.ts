export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { canAccessWarehouse, getUserSiteScope, scopedStoreIds } from "@/lib/site-scope";
import { placeUnitsInBin } from "@/lib/units/bins";
import { logActivity } from "@/lib/activity-log";
import { createLogger } from "@/lib/logger";

const log = createLogger("assembly:custodian");

const custodianActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("ACCEPT_BUILD"), taskId: z.string().min(1) }),
  z.object({ action: z.literal("RETURN_CORRECTION"), taskId: z.string().min(1), note: z.string().max(500).optional() }),
  z.object({ action: z.literal("MOVE_TO_DISPLAY_BIN"), unitId: z.string().min(1), displayBinId: z.string().min(1) }),
]);

export async function GET(req: NextRequest) {
  try {
    const user = await requireFeature("custodian", "view");
    const scope = getUserSiteScope(user);
    const { searchParams } = new URL(req.url);
    const requestedWarehouseId = searchParams.get("warehouseId");

    const stores = scopedStoreIds(scope);
    const warehouseFilter =
      scope.warehouseIds.length > 0
        ? requestedWarehouseId
          ? scope.warehouseIds.includes(requestedWarehouseId)
            ? { id: requestedWarehouseId }
            : { id: "__none__" }
          : { id: { in: scope.warehouseIds } }
        : requestedWarehouseId
          ? { id: requestedWarehouseId, ...(stores.length > 0 ? { storeId: { in: stores } } : {}) }
          : stores.length > 0
            ? { storeId: { in: stores } }
            : {};

    const warehouses = await prisma.warehouse.findMany({
      where: { isActive: true, ...warehouseFilter },
      select: { id: true, name: true, code: true, storeId: true },
      orderBy: { name: "asc" },
    });
    const whIds = warehouses.map((w) => w.id);

    const [awaitingAcceptance, readyForRouting, displayPrepCompleted, displayBins, inDisplayBin] = await Promise.all([
      prisma.assemblyTask.findMany({
        where: {
          warehouseId: { in: whIds },
          activityType: "ASSEMBLY",
          status: "COMPLETED",
          custodianAcceptedAt: null,
        },
        select: {
          id: true,
          unitId: true,
          warehouseId: true,
          level: true,
          assignedTo: { select: { id: true, name: true } },
          unit: {
            select: {
              id: true,
              unitCode: true,
              status: true,
              binId: true,
              bin: { select: { id: true, code: true, name: true } },
              product: { select: { id: true, name: true, sku: true } },
            },
          },
        },
        orderBy: { updatedAt: "desc" },
        take: 100,
      }),
      prisma.inventoryUnit.findMany({
        where: {
          warehouseId: { in: whIds },
          status: { in: ["ASSEMBLED", "PUT_AWAY", "RESERVED"] },
          assembledAt: { not: null },
          assemblyTasks: { none: { status: { in: ["PENDING", "IN_PROGRESS", "ON_HOLD"] } } },
        },
        select: {
          id: true,
          unitCode: true,
          status: true,
          warehouseId: true,
          reservedForDeliveryId: true,
          lastFinalQcAt: true,
          bin: { select: { id: true, code: true, name: true, isDisplayBin: true } },
          product: { select: { id: true, name: true, sku: true } },
        },
        orderBy: [{ lastFinalQcAt: "asc" }, { updatedAt: "desc" }],
        take: 150,
      }),
      prisma.assemblyTask.findMany({
        where: {
          warehouseId: { in: whIds },
          activityType: "DISPLAY_PREP",
          status: "COMPLETED",
          unit: {
            status: { in: ["ASSEMBLED", "PUT_AWAY"] },
            OR: [{ binId: null }, { bin: { isDisplayBin: false } }],
          },
        },
        select: {
          id: true,
          unitId: true,
          warehouseId: true,
          assignedTo: { select: { id: true, name: true } },
          unit: {
            select: {
              id: true,
              unitCode: true,
              status: true,
              binId: true,
              bin: { select: { id: true, code: true, name: true } },
              product: { select: { id: true, name: true, sku: true } },
            },
          },
        },
        orderBy: { updatedAt: "desc" },
        take: 100,
      }),
      prisma.bin.findMany({
        where: { warehouseId: { in: whIds }, isActive: true, isDisplayBin: true },
        select: { id: true, code: true, name: true, warehouseId: true },
        orderBy: { code: "asc" },
      }),
      prisma.inventoryUnit.count({
        where: {
          warehouseId: { in: whIds },
          status: { in: ["ASSEMBLED", "PUT_AWAY", "RESERVED"] },
          bin: { isDisplayBin: true },
        },
      }),
    ]);

    return successResponse({
      warehouses,
      awaitingAcceptance,
      readyForRouting,
      awaitingDisplayBin: displayPrepCompleted,
      displayBins,
      inDisplayBinCount: inDisplayBin,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("custodian desk fetch failed", { message: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to load Store Staff desk", 500);
  }
}

export async function POST(req: NextRequest) {
  try {
    const user = await requireFeature("custodian", "edit");
    const scope = getUserSiteScope(user);
    const parsed = custodianActionSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
      return errorResponse(parsed.error.issues[0]?.message ?? "Invalid request", 400);
    }
    const body = parsed.data;

    if (body.action === "ACCEPT_BUILD" || body.action === "RETURN_CORRECTION") {
      const task = await prisma.assemblyTask.findUnique({
        where: { id: body.taskId },
        include: {
          warehouse: { select: { id: true, storeId: true } },
          unit: { select: { id: true, unitCode: true } },
        },
      });
      if (!task) return errorResponse("Assembly task not found", 404);
      if (!canAccessWarehouse(scope, task.warehouse)) {
        return errorResponse("Forbidden for this warehouse location", 403);
      }

      if (body.action === "ACCEPT_BUILD") {
        await prisma.$transaction(async (tx) => {
          await tx.assemblyTask.update({
            where: { id: task.id },
            data: { custodianAcceptedAt: new Date(), custodianAcceptedById: user.id },
          });
          await logActivity(tx, {
            module: "custodian",
            action: "approved",
            entityType: "AssemblyTask",
            entityId: task.id,
            entityRef: task.unit.unitCode,
            details: `Build accepted by Store Staff (${user.name})`,
            userId: user.id,
            userName: user.name,
          });
        });
        return successResponse({ accepted: true, taskId: task.id });
      }

      await prisma.$transaction(async (tx) => {
        await tx.assemblyTask.update({
          where: { id: task.id },
          data: {
            status: "PENDING",
            completedAt: null,
            custodianAcceptedAt: null,
            custodianAcceptedById: null,
            holdNote: body.note?.trim() || "Returned for correction by Store Staff",
          },
        });
        await tx.inventoryUnit.update({
          where: { id: task.unitId },
          data: {
            status: "ASSIGNED",
            assembledAt: null,
            assembledById: null,
            lastFinalQcAt: null,
            lastFinalQcById: null,
            lastFinalQcTaskId: null,
            lastFinalQcDeliveryId: null,
          },
        });
        await logActivity(tx, {
          module: "custodian",
          action: "status_changed",
          entityType: "AssemblyTask",
          entityId: task.id,
          entityRef: task.unit.unitCode,
          fromValue: "COMPLETED",
          toValue: "PENDING",
          details: `Returned for correction by Store Staff (${user.name})`,
          userId: user.id,
          userName: user.name,
        });
      });
      return successResponse({ returned: true, taskId: task.id });
    }

    // MOVE_TO_DISPLAY_BIN: physical placement into a customer-visible display bin
    const [unit, bin] = await Promise.all([
      prisma.inventoryUnit.findUnique({
        where: { id: body.unitId },
        include: { warehouse: { select: { id: true, storeId: true } } },
      }),
      prisma.bin.findUnique({
        where: { id: body.displayBinId },
        select: { id: true, code: true, name: true, warehouseId: true, isActive: true, isDisplayBin: true },
      }),
    ]);
    if (!unit) return errorResponse("Unit not found", 404);
    if (!canAccessWarehouse(scope, unit.warehouse)) {
      return errorResponse("Forbidden for this warehouse location", 403);
    }
    if (!bin || !bin.isActive) return errorResponse("Display bin not found or inactive", 404);
    if (!bin.isDisplayBin) {
      return errorResponse(`Bin ${bin.code} is not marked as a customer-visible Display Bin`, 400);
    }
    if (bin.warehouseId !== unit.warehouseId) {
      return errorResponse(`Display bin ${bin.code} belongs to a different warehouse`, 400);
    }

    await prisma.$transaction(async (tx) => {
      await placeUnitsInBin(tx, [unit.id], bin.id);
      await tx.binMovementLog.create({
        data: {
          warehouseId: unit.warehouseId,
          unitId: unit.id,
          productId: unit.productId,
          quantity: 1,
          fromBinId: unit.binId,
          toBinId: bin.id,
          reason: `Placed on Showroom Display (${bin.code}) by Store Staff (${user.name})`,
          movedById: user.id,
        },
      });
    });

    return successResponse({ moved: true, unitId: unit.id, displayBinCode: bin.code });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("custodian action failed", { message: error instanceof Error ? error.message : String(error) });
    return errorResponse(error instanceof Error ? error.message : "Store Staff action failed", 500);
  }
}

export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { userCan, usersWithPermission } from "@/lib/rbac";
import { listWarehouses } from "@/lib/warehouses";
import { getUserSiteScope, isSiteScoped, scopedStoreIds } from "@/lib/site-scope";
import { getWarehouseQtyMap } from "@/lib/stock-location";
import { createLogger } from "@/lib/logger";

const log = createLogger("transfer-orders:workspace");

/**
 * GET /api/transfer-orders/workspace?warehouseId=<optional>
 *
 * Powers the mobile Stock Transfers screen (request-only flow, Dec 2026):
 * - `toSend`      — requests other locations raised AGAINST this location, waiting to be scanned & sent
 * - `takeIn`      — transfers sent TO this location, waiting to be scanned in
 * - `myRequests`  — requests this location raised that are still open (not yet received)
 * - `history`     — recently completed transfers in or out of this location
 * - `managerOpen` / `managerAlerts` — only for holders of `transfers.approve`: every open request
 *   across all locations, and every missing-cycle escalation waiting for them. No approval step.
 *
 * Pinned staff (one `user.warehouseIds` entry) are always scoped to that location; staff
 * pinned to several locations (or none, e.g. Admin) pass `?warehouseId=` to choose which
 * of their locations they act for. `pinnedWarehouseId` in the response is that single
 * location, or null whenever a choice exists.
 */
export async function GET(req: NextRequest) {
  try {
    const user = await requireFeature("transfers", "view");
    const askedWarehouseId = req.nextUrl.searchParams.get("warehouseId") || null;

    const [canApprove, canEdit, canCreate, allWarehouses, editorIds] = await Promise.all([
      userCan(user.id, "transfers", "approve"),
      userCan(user.id, "transfers", "edit"),
      userCan(user.id, "transfers", "create"),
      listWarehouses(),
      usersWithPermission("transfers", "edit"),
    ]);

    const scope = getUserSiteScope(user);
    // Keep all active warehouses within the user's assigned stores (so a floor clerk can still
    // choose "Bring From: Warehouse" within the same store), while hiding other stores.
    const assignedStores = scopedStoreIds(scope);
    const warehouses =
      assignedStores.length > 0
        ? allWarehouses.filter((w) => assignedStores.includes(w.storeId))
        : allWarehouses;

    // Exactly one warehouse assignment pins the workspace; several (or none) leave the
    // choice to ?warehouseId=, validated against the visible list above.
    const effectiveWarehouseId =
      (scope.warehouseIds.length === 1 ? scope.warehouseIds[0] : null) ??
      (askedWarehouseId && warehouses.some((w) => w.id === askedWarehouseId)
        ? askedWarehouseId
        : (scope.warehouseIds.find((id) => warehouses.some((w) => w.id === id)) ??
          warehouses[0]?.id ??
          null));
    const activeWarehouse = effectiveWarehouseId
      ? warehouses.find((w) => w.id === effectiveWarehouseId) ?? null
      : null;

    const includeShape = {
      createdBy: { select: { name: true } },
      assignedTo: { select: { id: true, name: true } },
      delivery: { select: { id: true, invoiceNo: true, customerName: true } },
      fromWarehouse: { select: { id: true, name: true, kind: true } },
      toWarehouse: { select: { id: true, name: true, kind: true } },
      items: {
        select: {
          id: true,
          quantity: true,
          receivedQty: true,
          product: { select: { id: true, name: true, sku: true } },
        },
      },
      units: {
        select: {
          id: true,
          takeInScannedAt: true,
          unit: { select: { unitCode: true } },
        },
        orderBy: { dispatchedAt: "asc" as const },
      },
    };

    const OPEN = ["PENDING", "APPROVED", "RETURNED"] as const;
    const whereNone = { id: "__none__" };

    const [
      toSend,
      takeIn,
      outboundInTransit,
      myRequests,
      history,
      managerOpen,
      managerAlerts,
      rawSenderStaff,
      rawSourceUnits,
    ] = await Promise.all([
      prisma.transferOrder.findMany({
        where: effectiveWarehouseId
          ? { status: { in: [...OPEN] }, fromWarehouseId: effectiveWarehouseId }
          : whereNone,
        include: includeShape,
        orderBy: { createdAt: "asc" },
        take: 50,
      }),
      prisma.transferOrder.findMany({
        where: effectiveWarehouseId ? { status: "IN_TRANSIT", toWarehouseId: effectiveWarehouseId } : whereNone,
        include: includeShape,
        orderBy: [{ dispatchedAt: "desc" }],
        take: 50,
      }),
      prisma.transferOrder.findMany({
        where: effectiveWarehouseId ? { status: "IN_TRANSIT", fromWarehouseId: effectiveWarehouseId } : whereNone,
        include: includeShape,
        orderBy: [{ dispatchedAt: "desc" }],
        take: 30,
      }),
      prisma.transferOrder.findMany({
        where: effectiveWarehouseId
          ? { status: { in: [...OPEN, "IN_TRANSIT"] }, toWarehouseId: effectiveWarehouseId }
          : whereNone,
        include: includeShape,
        orderBy: { createdAt: "desc" },
        take: 50,
      }),
      prisma.transferOrder.findMany({
        where: effectiveWarehouseId
          ? {
              status: "RECEIVED",
              OR: [{ fromWarehouseId: effectiveWarehouseId }, { toWarehouseId: effectiveWarehouseId }],
            }
          : whereNone,
        include: includeShape,
        orderBy: { receivedAt: "desc" },
        take: 20,
      }),
      canApprove
        ? prisma.transferOrder.findMany({
            where: {
              status: { in: [...OPEN, "IN_TRANSIT"] },
              ...(scope.warehouseIds.length > 0
                ? {
                    OR: [
                      { fromWarehouseId: { in: scope.warehouseIds } },
                      { toWarehouseId: { in: scope.warehouseIds } },
                    ],
                  }
                : assignedStores.length > 0
                  ? {
                      OR: [
                        { fromStoreId: { in: assignedStores } },
                        { toStoreId: { in: assignedStores } },
                      ],
                    }
                  : {}),
            },
            include: includeShape,
            orderBy: { createdAt: "desc" },
            take: 50,
          })
        : Promise.resolve([]),
      canApprove
        ? prisma.transferOrder.findMany({
            where: {
              status: "IN_TRANSIT",
              missingEscalatedAt: { not: null },
              ...(scope.warehouseIds.length > 0
                ? {
                    OR: [
                      { fromWarehouseId: { in: scope.warehouseIds } },
                      { toWarehouseId: { in: scope.warehouseIds } },
                    ],
                  }
                : assignedStores.length > 0
                  ? {
                      OR: [
                        { fromStoreId: { in: assignedStores } },
                        { toStoreId: { in: assignedStores } },
                      ],
                    }
                  : {}),
            },
            include: includeShape,
            orderBy: { missingEscalatedAt: "desc" },
            take: 20,
          })
        : Promise.resolve([]),
      editorIds.length > 0
        ? prisma.user.findMany({
            where: {
              isActive: true,
              id: { in: editorIds },
              // Staff of the actor's stores, plus globally-unassigned staff (no store
              // assignments at all — the old `storeId: null` case, now an empty set).
              ...(isSiteScoped(scope)
                ? {
                    OR: [
                      { storeAssignments: { some: { storeId: { in: assignedStores } } } },
                      { storeAssignments: { none: {} } },
                    ],
                  }
                : {}),
            },
            select: {
              id: true,
              name: true,
              warehouseAssignments: { select: { warehouseId: true } },
              role: { select: { name: true } },
            },
            orderBy: { name: "asc" },
          })
        : Promise.resolve([]),
      effectiveWarehouseId
        ? prisma.inventoryUnit.findMany({
            where: {
              warehouseId: effectiveWarehouseId,
              status: {
                in: ["RECEIVED", "PUT_AWAY", "ASSIGNED", "IN_ASSEMBLY", "ASSEMBLED", "RESERVED", "RETURNED"],
              },
              reservedForDeliveryId: null,
            },
            orderBy: [{ unitCode: "asc" }],
            take: 300,
            select: {
              id: true,
              unitCode: true,
              productId: true,
              product: { select: { name: true, sku: true } },
              bin: { select: { code: true } },
            },
          })
        : Promise.resolve([]),
    ]);

    const senderStaff = rawSenderStaff.map((u) => ({
      id: u.id,
      name: u.name,
      warehouseIds: u.warehouseAssignments.map((a) => a.warehouseId),
      // Kept for older clients: first assignment, or null when unassigned/multi.
      warehouseId: u.warehouseAssignments.length === 1 ? u.warehouseAssignments[0].warehouseId : null,
      roleLabel: u.role.name,
    }));

    const availableSourceUnits = rawSourceUnits.map((u) => ({
      id: u.id,
      unitCode: u.unitCode,
      productId: u.productId,
      productName: u.product.name,
      productSku: u.product.sku,
      binCode: u.bin?.code ?? null,
    }));

    return successResponse({
      pinnedWarehouseId: user.warehouseIds.length === 1 ? user.warehouseIds[0] : null,
      pinnedWarehouseIds: user.warehouseIds,
      activeWarehouse: activeWarehouse
        ? { id: activeWarehouse.id, name: activeWarehouse.name, kind: activeWarehouse.kind }
        : null,
      warehouses: warehouses.map((w) => ({ id: w.id, name: w.name, kind: w.kind })),
      permissions: { canApprove, canEdit, canCreate },
      toSend,
      takeIn,
      outboundInTransit,
      myRequests,
      history,
      managerOpen,
      managerAlerts,
      senderStaff,
      availableSourceUnits,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    const message = error instanceof Error ? error.message : "Failed to load transfer workspace";
    log.error("transfer workspace GET failed", { message });
    return errorResponse(message, 500);
  }
}

const availabilitySchema = z.object({
  action: z.literal("availability"),
  fromWarehouseId: z.string().min(1),
  productIds: z.array(z.string().min(1)).max(50),
});

/**
 * POST /api/transfer-orders/workspace  { action: "availability", fromWarehouseId, productIds }
 *
 * How many of each product the chosen "Bring From" location holds — shown on the Request Stock
 * screen as "12 available at BCC Warehouse". Advice only: a request may ask for more, and the
 * sender sends what they actually have (the rest stays open).
 */
export async function POST(req: NextRequest) {
  try {
    await requireFeature("transfers", "view");
    const body = availabilitySchema.parse(await req.json());
    const qty = await getWarehouseQtyMap(body.productIds, body.fromWarehouseId);
    return successResponse(Object.fromEntries(body.productIds.map((id) => [id, qty.get(id) ?? 0])));
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    if (error instanceof z.ZodError) {
      return errorResponse(error.issues[0]?.message ?? "Invalid request", 400);
    }
    const message = error instanceof Error ? error.message : "Failed to check availability";
    log.error("transfer availability failed", { message });
    return errorResponse(message, 400);
  }
}

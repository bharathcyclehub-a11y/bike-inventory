export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { userCan, usersWithPermission } from "@/lib/rbac";
import { listWarehouses, warehouseById } from "@/lib/warehouses";
import { getUserSiteScope, isSiteScoped, scopedStoreIds } from "@/lib/site-scope";
import { getWarehouseQtyMap } from "@/lib/stock-location";
import {
  listPaginatedTransferableUnits,
  lookupTransferableUnitForWarehouse,
} from "@/lib/transfers/sendable-units";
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
        ? listPaginatedTransferableUnits(prisma, {
            warehouseId: effectiveWarehouseId,
            limit: 24,
            offset: 0,
          })
        : Promise.resolve({ units: [], total: 0, hasMore: false, limit: 24, offset: 0 }),
    ]);

    const senderStaff = rawSenderStaff.map((u) => ({
      id: u.id,
      name: u.name,
      warehouseIds: u.warehouseAssignments.map((a) => a.warehouseId),
      // Kept for older clients: first assignment, or null when unassigned/multi.
      warehouseId: u.warehouseAssignments.length === 1 ? u.warehouseAssignments[0].warehouseId : null,
      roleLabel: u.role.name,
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
      availableSourceUnits: rawSourceUnits.units,
      availableSourceUnitsTotal: rawSourceUnits.total,
      availableSourceUnitsHasMore: rawSourceUnits.hasMore,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    const message = error instanceof Error ? error.message : "Failed to load transfer workspace";
    log.error("transfer workspace GET failed", { message });
    return errorResponse(message, 500);
  }
}

const workspaceActionSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("availability"),
    fromWarehouseId: z.string().min(1),
    productIds: z.array(z.string().min(1)).max(50),
  }),
  z.object({
    action: z.literal("source-units"),
    warehouseId: z.string().min(1),
    query: z.string().max(120).optional(),
    offset: z.number().int().min(0).max(50000).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),
  z.object({
    action: z.literal("lookup-unit"),
    warehouseId: z.string().min(1),
    barcode: z.string().trim().min(1, "Scan or enter a cycle barcode"),
    allowReservedForDeliveryId: z.string().min(1).nullable().optional(),
    expectedProductIds: z.array(z.string().min(1)).max(100).optional(),
    expectedSkus: z.array(z.string().min(1)).max(100).optional(),
    orderNo: z.string().max(60).optional(),
  }),
]);

async function resolveAuthorizedSourceWarehouse(
  user: Awaited<ReturnType<typeof requireFeature>>,
  warehouseId: string,
  requireSendPermission: boolean
) {
  if (requireSendPermission) {
    const [canEdit, canCreate] = await Promise.all([
      userCan(user.id, "transfers", "edit"),
      userCan(user.id, "transfers", "create"),
    ]);
    if (!canEdit && !canCreate) {
      throw new AuthError("You do not have permission to send stock transfers", 403);
    }
  }
  const sourceWh = await warehouseById(warehouseId);
  if (!sourceWh) {
    return { ok: false as const, status: 400, error: "The selected location is not an active warehouse." };
  }
  const scope = getUserSiteScope(user);
  const assignedStores = scopedStoreIds(scope);
  if (user.warehouseIds.length > 0 && !user.warehouseIds.includes(sourceWh.id)) {
    return {
      ok: false as const,
      status: 403,
      error: "You can only access stock from your assigned warehouses.",
    };
  }
  if (assignedStores.length > 0 && !assignedStores.includes(sourceWh.storeId)) {
    return {
      ok: false as const,
      status: 403,
      error: "You can only access stock within your assigned stores.",
    };
  }
  return { ok: true as const, sourceWh, assignedStores };
}

/**
 * POST /api/transfer-orders/workspace
 *
 * Actions:
 * - `availability`: warehouse qty counts for "Bring From" product picker
 * - `source-units`: paginated & searchable live transferable units for a source warehouse
 * - `lookup-unit`: validate a single scanned barcode directly against the database
 */
export async function POST(req: NextRequest) {
  try {
    const user = await requireFeature("transfers", "view");
    const body = workspaceActionSchema.parse(await req.json());

    if (body.action === "availability") {
      const qty = await getWarehouseQtyMap(body.productIds, body.fromWarehouseId);
      return successResponse(Object.fromEntries(body.productIds.map((id) => [id, qty.get(id) ?? 0])));
    }

    if (body.action === "source-units") {
      const access = await resolveAuthorizedSourceWarehouse(user, body.warehouseId, false);
      if (!access.ok) return errorResponse(access.error, access.status);
      const page = await listPaginatedTransferableUnits(prisma, {
        warehouseId: access.sourceWh.id,
        query: body.query,
        offset: body.offset,
        limit: body.limit,
      });
      return successResponse(page);
    }

    const access = await resolveAuthorizedSourceWarehouse(user, body.warehouseId, true);
    if (!access.ok) return errorResponse(access.error, access.status);

    const lookup = await lookupTransferableUnitForWarehouse(prisma, {
      warehouseId: access.sourceWh.id,
      warehouseName: access.sourceWh.name,
      rawCode: body.barcode,
      allowedStoreIds: access.assignedStores,
      allowReservedForDeliveryId: body.allowReservedForDeliveryId ?? null,
      expectedProductIds: body.expectedProductIds,
      expectedSkus: body.expectedSkus,
      orderNo: body.orderNo ?? null,
    });
    if (!lookup.ok) {
      return errorResponse(lookup.reason, lookup.httpStatus);
    }
    return successResponse({ ok: true, unit: lookup.unit });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    if (error instanceof z.ZodError) {
      return errorResponse(error.issues[0]?.message ?? "Invalid request", 400);
    }
    const message = error instanceof Error ? error.message : "Failed transfer workspace request";
    log.error("transfer workspace POST failed", { message });
    return errorResponse(message, 400);
  }
}

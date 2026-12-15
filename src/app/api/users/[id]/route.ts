export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { getAccess, invalidateAccessCache } from "@/lib/rbac";
import { createLogger } from "@/lib/logger";
import { validateSiteAssignment } from "@/lib/site-assignment";
import {
  canAccessAnyStore,
  canAssignStores,
  getUserSiteScope,
  isSiteScoped,
} from "@/lib/site-scope";
import { MAX_NAV_TABS } from "@/lib/nav-tabs";

const log = createLogger("api:users:id");

// Bottom-nav hrefs an admin may pin. Validated against the real module table rather than a
// hardcoded list, so seeding a new module immediately makes it pinnable and a removed module
// stops being accepted — no second list to keep in sync.
async function validNavRoutes(): Promise<Set<string>> {
  const mods = await prisma.module.findMany({
    where: { isActive: true, route: { not: null } },
    select: { route: true },
  });
  return new Set(mods.map((m) => m.route as string).filter((r) => r !== "/"));
}

/**
 * Parse one assignment axis from a PUT body. Canonical keys are the plural arrays
 * (`storeIds`/`warehouseIds`); the legacy singulars still work for older clients.
 * Returns:
 *   undefined — neither key present: "leave the current assignment alone"
 *   string[]  — the new full set ([] = clear all, null legacy = clear all)
 *   "invalid" — a plural key arrived but is not an array of strings
 *
 * Duplicates collapse here so the validate/write paths never see them.
 */
function parseAssignmentList(
  body: Record<string, unknown>,
  plural: string,
  legacy: string
): string[] | "invalid" | undefined {
  if (body[plural] !== undefined) {
    const v = body[plural];
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || x.length === 0)) return "invalid";
    return [...new Set(v as string[])];
  }
  if (body[legacy] !== undefined) {
    const v = body[legacy];
    if (v === null) return [];
    if (typeof v !== "string" || v.length === 0) return "invalid";
    return [v];
  }
  return undefined;
}

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const actor = await requireFeature("team", "view");
    const scope = getUserSiteScope(actor);
    const { id } = await params;

    const user = await prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        name: true,
        email: true,
        roleId: true,
        role: { select: { id: true, key: true, name: true, isSystem: true } },
        storeAssignments: {
          select: { storeId: true, store: { select: { id: true, code: true, name: true } } },
          orderBy: { store: { sortOrder: "asc" } },
        },
        warehouseAssignments: {
          select: {
            warehouseId: true,
            warehouse: { select: { id: true, code: true, name: true, storeId: true } },
          },
          orderBy: { warehouse: { sortOrder: "asc" } },
        },
        navTabs: true,
        accessCode: true,
        isActive: true,
        createdAt: true,
        updatedAt: true,
        _count: { select: { transactions: true, stockCounts: true } },
      },
    });

    if (!user) return errorResponse("User not found", 404);
    if (
      isSiteScoped(scope) &&
      (!canAccessAnyStore(scope, user.storeAssignments.map((a) => a.storeId)) || user.role?.isSystem)
    ) {
      return errorResponse("You can only view staff within your assigned store", 403);
    }

    // The modules this person can actually open, so the admin UI offers only bottom-nav tabs
    // they are permitted to reach. Resolved from their role's grants, not from the user row.
    const access = await getAccess(user.id);
    const { storeAssignments, warehouseAssignments, ...rest } = user;
    return successResponse({
      ...rest,
      stores: storeAssignments.map((a) => a.store),
      warehouses: warehouseAssignments.map((a) => a.warehouse),
      grantedModules: access.modules,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed to fetch user", 500);
  }
}

export async function PUT(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const actor = await requireFeature("team", "edit");
    const scope = getUserSiteScope(actor);
    const { id } = await params;
    const body = await req.json();

    const existing = await prisma.user.findUnique({
      where: { id },
      include: {
        role: { select: { isSystem: true } },
        storeAssignments: { select: { storeId: true } },
        warehouseAssignments: { select: { warehouseId: true } },
      },
    });
    if (!existing) return errorResponse("User not found", 404);
    if (
      isSiteScoped(scope) &&
      (!canAccessAnyStore(scope, existing.storeAssignments.map((a) => a.storeId)) ||
        existing.role?.isSystem)
    ) {
      return errorResponse("You can only edit staff within your assigned store", 403);
    }

    const updateData: Record<string, unknown> = {};
    if (body.name && typeof body.name === "string") updateData.name = body.name.trim();
    if (body.email && typeof body.email === "string") updateData.email = body.email.trim().toLowerCase();

    // Roles are rows now: accept a roleId and verify it exists and is usable, rather than
    // validating against a hardcoded list of role names.
    if (body.roleId !== undefined) {
      const role = await prisma.role.findUnique({
        where: { id: String(body.roleId) },
        select: { id: true, isActive: true, isSystem: true },
      });
      if (!role) return errorResponse("Role not found", 400);
      if (!role.isActive) return errorResponse("That role is deactivated", 400);
      if (isSiteScoped(scope) && role.isSystem) {
        return errorResponse("Store managers cannot assign system administrator roles", 403);
      }
      updateData.roleId = role.id;
    }

    if (body.navTabs !== undefined) {
      // Sanitize: only real module routes, de-duplicated, order preserved, capped.
      const allowed = await validNavRoutes();
      const cleaned = Array.isArray(body.navTabs)
        ? [
            ...new Set(
              body.navTabs.filter(
                (h: unknown): h is string => typeof h === "string" && allowed.has(h)
              )
            ),
          ].slice(0, MAX_NAV_TABS)
        : [];
      updateData.navTabs = cleaned;
    }
    if (body.accessCode && typeof body.accessCode === "string") {
      updateData.accessCode = body.accessCode.toUpperCase().trim();
      // Access code IS the login credential — always sync password hash
      updateData.password = await bcrypt.hash(body.accessCode.toUpperCase().trim(), 10);
    }
    if (body.isActive !== undefined && typeof body.isActive === "boolean") updateData.isActive = body.isActive;

    // Store / warehouse assignments (MANY each). Absent key leaves an axis alone; an
    // empty array clears it — the two are different and the client relies on the
    // distinction. Legacy singular keys are normalised by parseAssignmentList.
    const parsedStores = parseAssignmentList(body as Record<string, unknown>, "storeIds", "storeId");
    const parsedWarehouses = parseAssignmentList(
      body as Record<string, unknown>,
      "warehouseIds",
      "warehouseId"
    );
    if (parsedStores === "invalid" || parsedWarehouses === "invalid") {
      return errorResponse("storeIds and warehouseIds must be arrays of ids", 400);
    }
    const storeTouched = parsedStores !== undefined;
    const warehouseTouched = parsedWarehouses !== undefined;
    if (storeTouched || warehouseTouched) {
      const nextStoreIds = storeTouched
        ? parsedStores
        : existing.storeAssignments.map((a) => a.storeId);
      const nextWarehouseIds = warehouseTouched
        ? parsedWarehouses
        : existing.warehouseAssignments.map((a) => a.warehouseId);

      if (isSiteScoped(scope) && !canAssignStores(scope, nextStoreIds)) {
        return errorResponse("You can only assign staff within your assigned store", 403);
      }

      // Validated as the assignment will LOOK AFTER the update, not as the body arrived.
      // Changing only the stores while old warehouses stay behind is exactly the case
      // that would otherwise slip through and leave a warehouse under an unassigned site.
      const siteError = await validateSiteAssignment({
        storeIds: nextStoreIds,
        warehouseIds: nextWarehouseIds,
      });
      if (siteError) return errorResponse(siteError, 400);

      if (storeTouched) {
        updateData.storeAssignments = {
          deleteMany: {},
          create: nextStoreIds.map((storeId) => ({ storeId })),
        };
      }
      if (warehouseTouched) {
        updateData.warehouseAssignments = {
          deleteMany: {},
          create: nextWarehouseIds.map((warehouseId) => ({ warehouseId })),
        };
      }
    }

    // Check uniqueness if email or accessCode changed
    if (body.email && body.email !== existing.email) {
      const dup = await prisma.user.findUnique({ where: { email: body.email } });
      if (dup) return errorResponse("Email already exists", 409);
    }
    if (body.accessCode && body.accessCode.toUpperCase() !== existing.accessCode) {
      const dup = await prisma.user.findUnique({ where: { accessCode: body.accessCode.toUpperCase() } });
      if (dup) return errorResponse("Access code already taken", 409);
    }

    const user = await prisma.user.update({
      where: { id },
      data: updateData,
      select: {
        id: true,
        name: true,
        email: true,
        role: { select: { id: true, key: true, name: true } },
        storeAssignments: {
          select: { store: { select: { id: true, code: true, name: true } } },
          orderBy: { store: { sortOrder: "asc" } },
        },
        warehouseAssignments: {
          select: { warehouse: { select: { id: true, code: true, name: true, storeId: true } } },
          orderBy: { warehouse: { sortOrder: "asc" } },
        },
        isActive: true,
        updatedAt: true,
      },
    });

    // Assignments feed getAccess's scope, which is cached for 15s — drop it now so the
    // new restriction (or release from one) applies on their very next request.
    if (storeTouched || warehouseTouched) invalidateAccessCache(id);

    const { storeAssignments, warehouseAssignments, ...rest } = user;
    return successResponse({
      ...rest,
      stores: storeAssignments.map((a) => a.store),
      warehouses: warehouseAssignments.map((a) => a.warehouse),
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed to update user", 400);
  }
}

export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const currentUser = await requireFeature("team", "delete");
    const scope = getUserSiteScope(currentUser);
    const { id } = await params;

    if (currentUser.id === id) {
      return errorResponse("Cannot delete your own account", 400);
    }

    const user = await prisma.user.findUnique({
      where: { id },
      select: {
        id: true, name: true, isActive: true,
        storeAssignments: { select: { storeId: true } },
        role: { select: { isSystem: true } },
        _count: {
          select: {
            transactions: true,
            stockCounts: true,
          },
        },
      },
    });
    if (!user) return errorResponse("User not found", 404);
    if (
      isSiteScoped(scope) &&
      (!canAccessAnyStore(scope, user.storeAssignments.map((a) => a.storeId)) || user.role?.isSystem)
    ) {
      return errorResponse("You can only delete staff within your assigned store", 403);
    }

    const hasHistory = user._count.transactions > 0 || user._count.stockCounts > 0;

    if (hasHistory) {
      // User has transaction history — can only soft-delete
      await prisma.user.update({
        where: { id },
        data: { isActive: false },
      });
      return successResponse({
        deleted: false,
        deactivated: true,
        name: user.name,
        message: `${user.name} has ${user._count.transactions} transaction(s) and ${user._count.stockCounts} stock count(s) linked. Deactivated instead of deleted to preserve records.`,
      });
    }

    // No history — safe to hard delete
    try {
      await prisma.user.delete({ where: { id } });
      return successResponse({ deleted: true, deactivated: false, name: user.name, message: `${user.name} permanently deleted.` });
    } catch (e) {
      // FK constraint still hit (other relations) — fallback to soft-delete.
      // Logged rather than swallowed: this branch is the ONLY signal that a relation exists
      // which the _count check above does not cover, and /team now shows the user a
      // "deactivated" result without ever saying which relation caused it.
      log.warn("hard delete blocked by a relation, deactivating instead", {
        userId: id,
        message: e instanceof Error ? e.message : "unknown",
      });
      await prisma.user.update({
        where: { id },
        data: { isActive: false },
      });
      return successResponse({
        deleted: false,
        deactivated: true,
        name: user.name,
        message: `${user.name} has linked records. Deactivated instead of deleted to preserve data integrity.`,
      });
    }
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed to delete user", 400);
  }
}

export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse, failure } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { roleCreateSchema } from "@/lib/validations";
import { reservedPermissionCount } from "@/lib/rbac";
import { createLogger } from "@/lib/logger";

const log = createLogger("roles:write");

// GET: every role, with how many permissions it holds and how many users it is assigned to.
export async function GET() {
  try {
    await requireFeature("roles", "view");

    const roles = await prisma.role.findMany({
      orderBy: [{ isSystem: "desc" }, { name: "asc" }],
      select: {
        id: true,
        key: true,
        name: true,
        description: true,
        isSystem: true,
        isActive: true,
        hierarchyLevel: true,
        createdAt: true,
        _count: { select: { permissions: true, users: true } },
      },
    });

    return successResponse({ roles });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return failure(error, { scope: "roles" });
  }
}

// POST: create a role, optionally with its initial grants.
export async function POST(req: NextRequest) {
  try {
    await requireFeature("roles", "create");
    const data = roleCreateSchema.parse(await req.json());

    const key = data.key.trim().toUpperCase().replace(/[^A-Z0-9_]/g, "_");

    const existing = await prisma.role.findUnique({ where: { key } });
    if (existing) return errorResponse(`A role with key "${key}" already exists`, 409);

    // A role created here is never a system role (below), so an admin-only module's
    // permissions can never be part of its initial grant set.
    const reserved = await reservedPermissionCount(data.permissionIds ?? []);
    if (reserved > 0) {
      log.warn("grant of admin-only permissions refused", { key, reserved });
      return errorResponse("These permissions are reserved for the system role", 400);
    }

    const defaultHierarchyLevel =
      /\b(MANAGER|SUPERVISOR|HEAD|LEAD)\b/i.test(data.name) ||
      /(MANAGER|SUPERVISOR|HEAD|LEAD)/i.test(key)
        ? 2
        : 3;

    const defaultPerms = await prisma.permission.findMany({
      where: {
        OR: [
          { module: { key: "stock_audit" }, action: { in: ["view", "create", "edit"] } },
          { module: { key: "barcode" }, action: { in: ["view", "create"] } },
        ],
      },
      select: { id: true },
    });

    const initialPermissionIds = Array.from(
      new Set([...(data.permissionIds ?? []), ...defaultPerms.map((p) => p.id)]),
    );

    const role = await prisma.role.create({
      data: {
        key,
        name: data.name.trim(),
        description: data.description?.trim() || null,
        // Roles created through the UI are never system roles — only the seed creates those,
        // so an admin cannot accidentally mint an undeletable role.
        isSystem: false,
        hierarchyLevel: data.hierarchyLevel ?? defaultHierarchyLevel,
        permissions: initialPermissionIds.length
          ? { create: initialPermissionIds.map((permissionId) => ({ permissionId })) }
          : undefined,
      },
      select: { id: true, key: true, name: true, description: true, isActive: true, hierarchyLevel: true },
    });

    return successResponse(role, 201);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return failure(error, { scope: "roles:write", status: 400 });
  }
}

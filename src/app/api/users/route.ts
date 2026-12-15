export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse, paginatedResponse, parseSearchParams } from "@/lib/api-utils";
import { userSchema } from "@/lib/validations";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { validateSiteAssignment } from "@/lib/site-assignment";
import { canAssignStores, getUserSiteScope, isSiteScoped, scopedStoreIds } from "@/lib/site-scope";

export async function GET(req: NextRequest) {
  try {
    const actor = await requireFeature("team", "view");
    const scope = getUserSiteScope(actor);
    const { page, limit, skip, search } = parseSearchParams(req.url);
    // Filtered here rather than in the browser: pagination is server-side, so a client-side
    // filter would leave the page claiming "Showing 1-20 of 47" while rendering three rows.
    const roleId = new URL(req.url).searchParams.get("roleId") || undefined;

    const where = {
      ...(roleId ? { roleId } : {}),
      // A site-scoped actor (e.g. a Store Manager) sees only members assigned to at
      // least one of their stores, and never system-role members. Warehouse-pinned
      // members carry their parent store in storeAssignments, so one check covers both.
      ...(isSiteScoped(scope)
        ? {
            storeAssignments: { some: { storeId: { in: scopedStoreIds(scope) } } },
            role: { isSystem: false },
          }
        : {}),
      ...(search && {
        OR: [
          { name: { contains: search, mode: "insensitive" as const } },
          { email: { contains: search, mode: "insensitive" as const } },
        ],
      }),
    };

    const [users, total] = await Promise.all([
      prisma.user.findMany({
        where,
        select: {
          id: true,
          name: true,
          email: true,
          roleId: true,
          role: { select: { id: true, key: true, name: true } },
          // Where this person works: MANY stores and MANY warehouses. Mapped to plain
          // `stores`/`warehouses` arrays below so the join rows never leak to the client.
          storeAssignments: {
            select: { store: { select: { id: true, code: true, name: true } } },
            orderBy: { store: { sortOrder: "asc" } },
          },
          warehouseAssignments: {
            select: { warehouse: { select: { id: true, code: true, name: true, storeId: true } } },
            orderBy: { warehouse: { sortOrder: "asc" } },
          },
          isActive: true,
          createdAt: true,
          updatedAt: true,
          _count: { select: { transactions: true } },
        },
        orderBy: { name: "asc" },
        skip,
        take: limit,
      }),
      prisma.user.count({ where }),
    ]);

    const shaped = users.map(({ storeAssignments, warehouseAssignments, ...u }) => ({
      ...u,
      stores: storeAssignments.map((a) => a.store),
      warehouses: warehouseAssignments.map((a) => a.warehouse),
    }));
    return paginatedResponse(shaped, total, page, limit);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed to fetch users", 500);
  }
}

export async function POST(req: NextRequest) {
  try {
    const actor = await requireFeature("team", "create");
    const scope = getUserSiteScope(actor);
    const body = await req.json();
    const data = userSchema.parse(body);

    // Check for duplicate email or access code
    const existing = await prisma.user.findFirst({
      where: {
        OR: [{ email: data.email }, { accessCode: data.accessCode.toUpperCase() }],
      },
    });
    if (existing) {
      return errorResponse(
        existing.email === data.email ? "Email already exists" : "Access code already taken",
        409
      );
    }

    // The role must exist and be usable. Permissions are never set on the user — they come
    // from whatever the role holds, which is what makes access editable after the fact.
    const role = await prisma.role.findUnique({
      where: { id: data.roleId },
      select: { id: true, isActive: true, isSystem: true },
    });
    if (!role) return errorResponse("Role not found", 400);
    if (!role.isActive) return errorResponse("That role is deactivated", 400);
    if (isSiteScoped(scope) && role.isSystem) {
      return errorResponse("Store managers cannot assign system administrator roles", 403);
    }

    // Normalise: the array fields are canonical; the legacy single fields (kept for older
    // clients) fold into one-element lists. Duplicates collapse here, once.
    const requestedStoreIds = [
      ...new Set(data.storeIds ?? (data.storeId ? [data.storeId] : [])),
    ];
    const requestedWarehouseIds = [
      ...new Set(data.warehouseIds ?? (data.warehouseId ? [data.warehouseId] : [])),
    ];

    // A site-scoped actor may only create members inside their own sites. Sending no
    // stores at all would mint a GLOBAL member from a scoped account, so — as before —
    // the actor's own stores are the default when none are named.
    if (isSiteScoped(scope) && !canAssignStores(scope, requestedStoreIds)) {
      return errorResponse("You can only create team members inside your assigned store", 403);
    }
    const effectiveStoreIds =
      requestedStoreIds.length > 0 ? requestedStoreIds : isSiteScoped(scope) ? scopedStoreIds(scope) : [];

    // Every warehouse's parent store must be among the assigned stores. The checkboxes
    // on /team/new enforce this cosmetically; this is the gate.
    const siteError = await validateSiteAssignment({
      storeIds: effectiveStoreIds,
      warehouseIds: requestedWarehouseIds,
    });
    if (siteError) return errorResponse(siteError, 400);

    // Access code IS the login credential — hash it as the password
    const hashedPassword = await bcrypt.hash(data.accessCode.toUpperCase(), 10);

    const user = await prisma.user.create({
      data: {
        name: data.name,
        email: data.email,
        password: hashedPassword,
        roleId: role.id,
        accessCode: data.accessCode.toUpperCase(),
        storeAssignments: { create: effectiveStoreIds.map((storeId) => ({ storeId })) },
        warehouseAssignments: {
          create: requestedWarehouseIds.map((warehouseId) => ({ warehouseId })),
        },
      },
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
        createdAt: true,
      },
    });

    const { storeAssignments, warehouseAssignments, ...rest } = user;
    return successResponse(
      {
        ...rest,
        stores: storeAssignments.map((a) => a.store),
        warehouses: warehouseAssignments.map((a) => a.warehouse),
      },
      201
    );
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed to create user", 400);
  }
}

// ─── Server-side RBAC resolver ───────────────────────────────────────────────
// The single source of truth for "what can this user do". Every answer comes from the
// database (modules / permissions / roles / role_permissions) — nothing is hardcoded here,
// so an admin changing a grant takes effect on the very next request with no redeploy.
//
// Replaces the former src/lib/permissions-server.ts, which held per-role permission maps
// in code and merged them with two JSON blobs (User.permissions, AlertConfig.rolePermissions).
// Those are all gone.
//
// Request-level memoisation
// -------------------------
// React's cache() dedupes by argument within a single server request. A route handler that
// checks two permissions therefore hits the database once, not twice, while two different
// requests never share a result. That is deliberate: a cross-request cache would keep a
// revoked permission alive, which is the bug this whole migration exists to remove.

import { cache } from "react";
import { prisma } from "@/lib/db";
import { serverCache } from "@/lib/server-cache";

const RBAC_TTL_MS = 15_000;

export function invalidateAccessCache(userId?: string): void {
  if (userId) {
    serverCache.invalidate(`rbac:access:${userId}`);
  } else {
    serverCache.invalidatePrefix("rbac:access:");
  }
}

export type PermAction = "view" | "create" | "edit" | "delete" | "approve" | "fetch";

// The action that governs whether a module appears in the navigation. Module-private:
// callers use userCan()/getAccess() rather than reimplementing the filter, and
// prisma/rbac-catalog.ts keeps its own copy for seed-time use.
const READ_ACTION: PermAction = "view";

/** A sub-module's parent, carried so the sidebar can render the heading. See below. */
export interface ModuleParent {
  key: string;
  label: string;
  icon: string | null;
  route: string | null;
  group: string | null;
  sortOrder: number;
}

export interface GrantedModule {
  key: string;
  label: string;
  icon: string | null;
  route: string | null;
  group: string | null;
  sortOrder: number;
  /**
   * Draw a divider line ABOVE this module among its siblings in the menu. Data, not a
   * hardcoded key (plan 1709, P5) — first set on `inbound` inside Stock management.
   */
  dividerBefore: boolean;
  /** Actions this user holds on this module, e.g. ["view", "edit"]. */
  actions: PermAction[];
  /**
   * The parent module's display fields, present on every child whether or not the parent
   * itself is granted. **`parent === null` means this is a root module** — that is the
   * only "am I a child" test callers need, and it is why there is no separate `parentId`
   * here: one fact, one field.
   *
   * This exists because of what getAccess actually returns. The query below walks
   * role_permissions -> permissions -> modules, so a module the user was NEVER GRANTED is
   * not in the result at all. A user holding `staff_lms_learning.view` but not
   * `staff_lms.view` therefore gets the child row and nothing else — and the sidebar would
   * have no label, icon or group to build the section heading from.
   *
   * Carrying the parent here costs one nested select and zero extra queries. It leaks no
   * access: a label and an icon are navigation chrome, and the child grant already tells
   * the user this area exists.
   */
  parent: ModuleParent | null;
}

export interface ResolvedAccess {
  userId: string;
  roleId: string;
  roleKey: string;
  roleName: string;
  roleHierarchyLevel: number;
  /**
   * The identity fields, so a caller does not need a SECOND read of the same User row.
   *
   * getCurrentUser() used to issue its own `user.findUnique` alongside this one, and the
   * next-auth jwt callback a third — three round trips to the same row on every guarded
   * request, across 190 route files. This query already touches that row; carrying four
   * more columns costs nothing and removed both of the others.
   *
   * `null` when the user does not exist, is deactivated, or sits on a deactivated role —
   * exactly the cases where getCurrentUser() returns null.
   */
  user: {
    id: string;
    name: string;
    email: string;
    isActive: boolean;
    /**
     * The sites this user is assigned to — MANY stores and MANY warehouses (UserStore /
     * UserWarehouse join rows). Empty arrays mean no assignment there; both empty is a
     * user who works across all sites (e.g. Administrator). Warehouse assignments NARROW
     * store assignments; `warehouseStoreIds` carries each assigned warehouse's parent
     * store so store-level checks answer for warehouse-pinned users too.
     *
     * Fetched in a SEPARATE query below, not joined into the permission SQL: joining two
     * one-to-many assignment tables into that LEFT JOIN walk would multiply every
     * permission row and duplicate modules. One extra indexed lookup inside the same
     * 15s cache is the cheap price for keeping the walk intact.
     */
    storeIds: string[];
    warehouseIds: string[];
    warehouseStoreIds: string[];
    navTabs: string[];
  } | null;
  /** module key -> { action -> true }. Absent action means "not granted". */
  permissions: Record<string, Partial<Record<PermAction, boolean>>>;
  /** Only modules the user can view, ordered for the sidebar. */
  modules: GrantedModule[];
}

const EMPTY_ACCESS = (userId: string): ResolvedAccess => ({
  userId,
  roleId: "",
  roleKey: "",
  roleName: "",
  roleHierarchyLevel: 3,
  // null, not a placeholder: an inactive user is not a user with an empty name. Callers
  // test this to decide "is there anybody here", so it must be honest.
  user: null,
  permissions: {},
  modules: [],
});

interface AccessJoinRow {
  user_id: string;
  user_name: string;
  user_email: string;
  user_is_active: boolean;
  user_nav_tabs: string[] | null;
  role_id: string;
  role_key: string;
  role_name: string;
  role_hierarchy_level: number;
  perm_action: string | null;
  mod_key: string | null;
  mod_label: string | null;
  mod_icon: string | null;
  mod_route: string | null;
  mod_group: string | null;
  mod_sort_order: number | null;
  mod_divider_before: boolean | null;
  parent_key: string | null;
  parent_label: string | null;
  parent_icon: string | null;
  parent_route: string | null;
  parent_group: string | null;
  parent_sort_order: number | null;
}

/**
 * Resolve everything the user is allowed to do, in ONE SQL round-trip.
 *
 * We collapse User -> Role -> RolePermission -> Permission -> Module (+ parent) into a single
 * LEFT JOIN query so guarded requests pay 1 round-trip instead of 6 nested Prisma queries.
 */
export const getAccess = cache(async (userId: string): Promise<ResolvedAccess> => {
  if (!userId) return EMPTY_ACCESS(userId);

  return serverCache.getOrSet(`rbac:access:${userId}`, RBAC_TTL_MS, async () => {
    const rows = await prisma.$queryRaw<AccessJoinRow[]>`
    SELECT
      u."id"                             AS "user_id",
      u."name"                           AS "user_name",
      u."email"                          AS "user_email",
      u."isActive"                       AS "user_is_active",
      u."navTabs"                        AS "user_nav_tabs",
      r."id"                             AS "role_id",
      r."key"                            AS "role_key",
      r."name"                           AS "role_name",
      r."hierarchyLevel"                 AS "role_hierarchy_level",
      p."action"                         AS "perm_action",
      m."key"                            AS "mod_key",
      m."label"                          AS "mod_label",
      m."icon"                           AS "mod_icon",
      m."route"                          AS "mod_route",
      m."group"                          AS "mod_group",
      m."sortOrder"                      AS "mod_sort_order",
      m."dividerBefore"                  AS "mod_divider_before",
      pm."key"                           AS "parent_key",
      pm."label"                         AS "parent_label",
      pm."icon"                          AS "parent_icon",
      pm."route"                         AS "parent_route",
      pm."group"                         AS "parent_group",
      pm."sortOrder"                     AS "parent_sort_order"
    FROM "User" u
    INNER JOIN "roles" r ON r."id" = u."roleId"
    LEFT JOIN "role_permissions" rp ON rp."roleId" = r."id"
    LEFT JOIN "permissions" p ON p."id" = rp."permissionId"
    LEFT JOIN "modules" m ON m."id" = p."moduleId" AND m."isActive" = true
    LEFT JOIN "modules" pm ON pm."id" = m."parent_id"
    WHERE u."id" = ${userId}
      AND u."isActive" = true
      AND r."isActive" = true
  `;

  if (rows.length === 0) {
    return EMPTY_ACCESS(userId);
  }

  // Site assignments ride along (see ResolvedAccess.user): two small indexed lookups,
  // still inside the cache, so a guarded request stays at a constant query count.
  const [storeRows, warehouseRows] = await Promise.all([
    prisma.userStore.findMany({
      where: { userId },
      select: { storeId: true },
      orderBy: { store: { sortOrder: "asc" } },
    }),
    prisma.userWarehouse.findMany({
      where: { userId },
      select: { warehouseId: true, warehouse: { select: { storeId: true } } },
      orderBy: { warehouse: { sortOrder: "asc" } },
    }),
  ]);

  const head = rows[0];
  const permissions: ResolvedAccess["permissions"] = {};
  const moduleMap = new Map<string, GrantedModule>();

  for (const row of rows) {
    if (!row.mod_key || !row.perm_action) continue;

    const action = row.perm_action as PermAction;
    (permissions[row.mod_key] ??= {})[action] = true;

    let entry = moduleMap.get(row.mod_key);
    if (!entry) {
      const parent: ModuleParent | null = row.parent_key
        ? {
            key: row.parent_key,
            label: row.parent_label ?? row.parent_key,
            icon: row.parent_icon,
            route: row.parent_route,
            group: row.parent_group,
            sortOrder: row.parent_sort_order ?? 0,
          }
        : null;

      entry = {
        key: row.mod_key,
        label: row.mod_label ?? row.mod_key,
        icon: row.mod_icon,
        route: row.mod_route,
        group: row.mod_group,
        sortOrder: row.mod_sort_order ?? 0,
        dividerBefore: row.mod_divider_before === true,
        actions: [],
        parent,
      };
      moduleMap.set(row.mod_key, entry);
    }
    entry.actions.push(action);
  }

  // The sidebar only ever renders modules the user can read.
  const modules = [...moduleMap.values()]
    .filter((m) => m.actions.includes(READ_ACTION))
    .sort((a, b) => a.sortOrder - b.sortOrder || a.label.localeCompare(b.label));

  return {
    userId,
    roleId: head.role_id,
    roleKey: head.role_key,
    roleName: head.role_name,
    roleHierarchyLevel: head.role_hierarchy_level,
    user: {
      id: head.user_id,
      name: head.user_name,
      email: head.user_email,
      isActive: head.user_is_active,
      storeIds: storeRows.map((r) => r.storeId),
      warehouseIds: warehouseRows.map((r) => r.warehouseId),
      warehouseStoreIds: [...new Set(warehouseRows.map((r) => r.warehouse.storeId))],
      navTabs: head.user_nav_tabs ?? [],
    },
    permissions,
    modules,
  };
  });
});

/**
 * Q3 3-tier approval hierarchy check:
 *   1 = Admin / System  -> may approve any other user's work
 *   2 = Manager         -> may approve Tier 3 Executor work only (not peer Tier 2 or Tier 1)
 *   3 = Executor        -> may not approve Tier 1/2/3 work
 */
export function canApproveByHierarchy(approverLevel: number, creatorLevel: number): boolean {
  return approverLevel <= 1 || approverLevel < creatorLevel;
}

export async function assertApprovalHierarchy(
  approverId: string,
  creatorId: string | null | undefined,
  opts?: { allowTier1Self?: boolean }
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!creatorId) return { ok: true };
  const access = await getAccess(approverId);
  if (access.roleHierarchyLevel <= 1 && (opts?.allowTier1Self || creatorId !== approverId)) {
    return { ok: true };
  }
  if (creatorId === approverId) {
    return {
      ok: false,
      error: "Self-approval is blocked: another manager or administrator must review and approve your submission.",
    };
  }

  const creator = await prisma.user.findUnique({
    where: { id: creatorId },
    select: { role: { select: { hierarchyLevel: true } } },
  });
  const creatorLevel = creator?.role?.hierarchyLevel ?? 3;
  if (!canApproveByHierarchy(access.roleHierarchyLevel, creatorLevel)) {
    return {
      ok: false,
      error:
        access.roleHierarchyLevel === 2
          ? "Hierarchy rule: managers can only approve executor submissions; manager or admin records require administrator approval."
          : "Hierarchy rule: your role tier cannot approve this submission.",
    };
  }
  return { ok: true };
}

/** True if the user holds `action` on `moduleKey`. The only authorisation primitive. */
export async function userCan(
  userId: string,
  moduleKey: string,
  action: PermAction = READ_ACTION
): Promise<boolean> {
  const access = await getAccess(userId);
  if (access.roleKey === "ADMIN") return true;
  return access.permissions[moduleKey]?.[action] === true;
}

/**
 * The reverse question: which ACTIVE users hold `action` on `moduleKey`?
 *
 * getAccess and userCan are forward-only — given a user, what can they do. Notifications need
 * the other direction ("everyone who can approve inbound", "everyone holding zoho.fetch") so a
 * recipient list follows the grant at send time instead of drifting in a stored list somewhere.
 * Same walk as getAccess, run from the other end: users -> role -> role_permissions ->
 * permission -> module.
 *
 * Deliberately NOT cache()-wrapped. React's cache dedupes per request, which is right for a
 * permission check made several times in one request and wrong for a recipient list read once,
 * after the response, when a notification is sent. Filtered to active users, active roles and
 * active modules — a deactivated account keeps its role row and would otherwise keep receiving.
 *
 * Callers remove the ACTOR themselves; this function does not know who triggered the event.
 */
export async function usersWithPermission(
  moduleKey: string,
  action: PermAction
): Promise<string[]> {
  const users = await prisma.user.findMany({
    where: {
      isActive: true,
      role: {
        isActive: true,
        permissions: {
          some: {
            permission: {
              action,
              module: { key: moduleKey, isActive: true },
            },
          },
        },
      },
    },
    select: { id: true },
  });
  return users.map((u) => u.id);
}

/**
 * How many of `permissionIds` belong to a module that is not assignable (admin-only).
 * Used by the role-write routes to refuse such a grant on any non-system role. Reads the
 * database each time — it runs only when an admin saves a role, never on a request path.
 */
export async function reservedPermissionCount(permissionIds: string[]): Promise<number> {
  if (permissionIds.length === 0) return 0;
  return prisma.permission.count({
    where: { id: { in: permissionIds }, module: { assignable: false } },
  });
}

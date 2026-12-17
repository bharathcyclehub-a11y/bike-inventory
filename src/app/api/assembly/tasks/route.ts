export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { userCan } from "@/lib/rbac";
import { canAccessWarehouse, getUserSiteScope, scopedStoreIds } from "@/lib/site-scope";
import { assemblyTaskCreateSchema } from "@/lib/validations";
import { assemblyLevelLabel } from "@/lib/assembly-level";
import { logActivity } from "@/lib/activity-log";
import { createLogger } from "@/lib/logger";
import { notifyAssemblyAssigned } from "@/lib/notify/stock-audit";
import { requireWarehouseAssemblyBin } from "@/lib/units/assembly-bin";
import { checkUnitActivityEligibility } from "@/lib/units/activity-eligibility";
import type { AssemblyActivityType, AssemblyAssignmentMode, AssemblyLevel, Prisma } from "@prisma/client";

const log = createLogger("assembly:tasks");

/** Rows per page of the "Awaiting Assignment" and "No assembly" lists (plan 1709, R8). */
const PENDING_PAGE_SIZE = 100;
/** Most units one Assign may carry (plan 1709, R9). */
const MAX_BULK_ASSIGN = 500;
/** Ceiling on `pendingIds=1`, so a runaway filter cannot return a million ids. */
const MAX_PENDING_IDS = 5000;

const OPEN_TASK_STATUSES = ["PENDING", "IN_PROGRESS", "ON_HOLD"] as const;
/** Units that no longer physically exist here — never listed on No assembly. */
const GONE_UNIT_STATUSES = ["SOLD", "LOST", "RESET", "TRANSFERRED", "RETURNED", "DAMAGED"] as const;

type SortKey = "delivery" | "received" | "model";

const productSelect = {
  id: true,
  name: true,
  sku: true,
  assemblyLevel: true,
  brand: {
    select: {
      id: true,
      name: true,
      vendors: { select: { vendorId: true }, orderBy: { isPrimary: "desc" }, take: 1 },
    },
  },
  category: { select: { id: true, name: true } },
} as const;

const reservedForSelect = {
  select: { id: true, invoiceNo: true, scheduledDate: true, priorityAt: true },
} as const;

const unitListInclude = {
  product: { select: productSelect },
  bin: { select: { id: true, code: true, name: true, directions: true } },
  warehouse: { select: { id: true, name: true, code: true, storeId: true } },
  reservedForDelivery: reservedForSelect,
} satisfies Prisma.InventoryUnitInclude;

type ReservedDelivery = { id: string; invoiceNo: string; scheduledDate: Date | null; priorityAt: Date | null };

/** `reservedForDelivery` → the flat `reservedFor` the screens read. */
function reservedFor(d: ReservedDelivery | null | undefined) {
  return d
    ? { deliveryId: d.id, invoiceNo: d.invoiceNo, scheduledDate: d.scheduledDate, priorityAt: d.priorityAt }
    : null;
}

/**
 * ★ order (Q20): delivery day earliest first, a ★ with no day after the dated ones, then the
 * earliest star. Returns 0 for two unstarred rows so a stable sort keeps their order.
 */
function compareStar(a: ReservedDelivery | null | undefined, b: ReservedDelivery | null | undefined): number {
  if (!a && !b) return 0;
  if (!a) return 1;
  if (!b) return -1;
  const ad = a.scheduledDate ? a.scheduledDate.getTime() : Number.POSITIVE_INFINITY;
  const bd = b.scheduledDate ? b.scheduledDate.getTime() : Number.POSITIVE_INFINITY;
  if (ad !== bd) return ad - bd;
  const ap = a.priorityAt ? a.priorityAt.getTime() : Number.POSITIVE_INFINITY;
  const bp = b.priorityAt ? b.priorityAt.getTime() : Number.POSITIVE_INFINITY;
  return ap - bp;
}

/**
 * GET — the /assembly screen's data.
 *
 * Response keys (kept stable — `my-assembly-tasks.tsx` reads `tasks`):
 *   tasks, pendingUnits, mechanics, isSupervisor,
 *   pendingTotal, pendingPage, pendingPageSize, pendingHasMore
 * plus, from plan 1709: `starredTotal`, `filterOptions` (with `?filters=1`), `selectedProduct`,
 * `pendingIds` (with `?pendingIds=1`). Every unit and every task's unit carries `reservedFor`.
 *
 * Modes:
 *   (none)             tasks + mechanics + page 1 of Awaiting
 *   ?mine=1            my own tasks only
 *   ?only=tasks        every task + mechanics + the Awaiting count (no rows)
 *   ?only=pending      the Awaiting list only
 *   ?only=no-assembly  units stamped non-assemblable (R42), read-only list
 *   ?pendingIds=1      every matching unit id of the chosen list, for "Select all N matching"
 *
 * List filters: productId, brandId, warehouseId, binId, q, reserved=0 (unstarred only).
 * Sort: delivery (default) | received | model. ★ units always come first (R20).
 */
export async function GET(req: NextRequest) {
  try {
    const user = await requireFeature("assembly", "view");
    const { searchParams } = new URL(req.url);
    const warehouseId = searchParams.get("warehouseId");
    const status = searchParams.get("status");
    const level = searchParams.get("level") as AssemblyLevel | null;
    const mine = searchParams.get("mine") === "1";
    const only = searchParams.get("only");
    const onlyPending = only === "pending";
    const onlyTasks = only === "tasks";
    const onlyNoAssembly = only === "no-assembly";
    const wantIds = searchParams.get("pendingIds") === "1";
    const wantFilters = searchParams.get("filters") === "1";
    const productId = searchParams.get("productId");
    const brandId = searchParams.get("brandId");
    const binId = searchParams.get("binId");
    const unreservedOnly = searchParams.get("reserved") === "0";
    const q = (searchParams.get("q") ?? "").trim();
    const sortParam = searchParams.get("sort");
    const sort: SortKey = sortParam === "received" || sortParam === "model" ? sortParam : "delivery";
    const pendingPage = Math.max(1, parseInt(searchParams.get("pendingPage") ?? "1", 10) || 1);

    const isSupervisor = await userCan(user.id, "assembly", "approve");
    const isCustodian = await userCan(user.id, "custodian", "view");
    const scope = getUserSiteScope(user);
    const stores = scopedStoreIds(scope);
    const scopeFilter: Prisma.InventoryUnitWhereInput =
      scope.warehouseIds.length > 0
        ? { warehouseId: { in: scope.warehouseIds } }
        : stores.length > 0
          ? { warehouse: { storeId: { in: stores } } }
          : {};
    const callerRole = await prisma.user.findUnique({
      where: { id: user.id },
      select: { role: { select: { hierarchyLevel: true } } },
    });
    const isAdmin = (callerRole?.role?.hierarchyLevel ?? 99) <= 1;
    const returnSupervisorData = (isSupervisor || isCustodian) && !mine;

    // The No assembly tab is `assembly.view` (R42) — anyone who can open the screen.
    if (onlyNoAssembly) {
      const base: Prisma.InventoryUnitWhereInput = {
        ...scopeFilter,
        nonAssemblable: true,
        status: { notIn: [...GONE_UNIT_STATUSES] },
      };
      const args: ListArgs = { base, q, productId, brandId, warehouseId, binId, unreservedOnly, sort, page: pendingPage, wantFilters, mode: "no-assembly" };
      return successResponse(wantIds ? await readUnitIds(args) : await readUnitList(args));
    }

    if (onlyPending || wantIds) {
      if (!isSupervisor) return errorResponse("You do not have permission to approve assembly", 403);
      const args: ListArgs = { base: { ...awaitingBase(), ...scopeFilter }, q, productId, brandId, warehouseId, binId, unreservedOnly, sort, page: pendingPage, wantFilters, mode: "awaiting" };
      return successResponse(wantIds ? await readUnitIds(args) : await readUnitList(args));
    }

    const where: Prisma.AssemblyTaskWhereInput = {};
    if (scope.warehouseIds.length > 0) where.warehouseId = { in: scope.warehouseIds };
    else if (stores.length > 0) where.warehouse = { storeId: { in: stores } };
    if (!isSupervisor || mine) {
      where.OR = [
        { assignedToId: user.id },
        { assignmentMode: "TEAM", assignedToId: null },
      ];
    }
    if (warehouseId) where.warehouseId = warehouseId;
    if (status) where.status = status as Prisma.AssemblyTaskWhereInput["status"];
    if (level) where.level = level;

    const [rawTasks, pendingRows, pendingCount, mechanics, serviceAssemblyLogs] = await Promise.all([
      prisma.assemblyTask.findMany({
        where,
        include: {
          unit: {
            include: {
              product: { select: productSelect },
              bin: { select: { id: true, code: true, name: true, directions: true } },
              reservedForDelivery: reservedForSelect,
              // Where the unit came from — the vendor for "Raise vendor issue" (Q5).
              inboundShipment: {
                select: {
                  vendorBill: { select: { vendorId: true } },
                  brand: { select: { vendors: { where: { isPrimary: true }, select: { vendorId: true }, take: 1 } } },
                },
              },
            },
          },
          warehouse: { select: { id: true, name: true, code: true, kind: true, storeId: true } },
          assignedTo: { select: { id: true, name: true, email: true } },
          assignedBy: { select: { id: true, name: true } },
        },
        orderBy: [{ status: "asc" }, { createdAt: "desc" }],
      }),
      returnSupervisorData && !onlyTasks
        ? readUnitList({ base: { ...awaitingBase(), ...scopeFilter }, q, productId, brandId, warehouseId, binId, unreservedOnly, sort, page: pendingPage, wantFilters: false, mode: "awaiting" })
        : Promise.resolve(null),
      // ?only=tasks: just the Awaiting count, for the tab badge.
      returnSupervisorData && onlyTasks ? prisma.inventoryUnit.count({ where: { ...awaitingBase(), ...scopeFilter } }) : Promise.resolve(0),
      // Active workshop staff with `assembly.edit` permission, carrying their site scope
      returnSupervisorData
        ? prisma.user.findMany({
            where: {
              isActive: true,
              role: {
                isActive: true,
                permissions: { some: { permission: { module: { key: "assembly" }, action: "edit" } } },
              },
            },
            select: {
              id: true,
              name: true,
              email: true,
              role: { select: { key: true, name: true } },
              storeAssignments: { select: { storeId: true } },
              warehouseAssignments: {
                select: { warehouseId: true, warehouse: { select: { id: true, name: true, storeId: true } } },
              },
            },
            orderBy: { name: "asc" },
          })
        : Promise.resolve([]),
      isAdmin
        ? prisma.assemblyLog.findMany({
            select: {
              id: true,
              mechanicId: true,
              assemblyType: true,
              bikeModel: true,
              notes: true,
              createdAt: true,
              mechanic: { select: { id: true, name: true, email: true } },
            },
            orderBy: { createdAt: "desc" },
          })
        : Promise.resolve([]),
    ]);

    // ★ builds first (R20). Strip all timing/duration fields for non-admin callers.
    const tasks = rawTasks
      .map((t) => {
        const { reservedForDelivery, inboundShipment, ...unit } = t.unit;
        const vendorId =
          inboundShipment?.vendorBill?.vendorId ??
          inboundShipment?.brand?.vendors[0]?.vendorId ??
          unit.product.brand.vendors[0]?.vendorId ??
          null;
        const { startedAt, holdStartedAt, totalHoldSeconds, ...safeTask } = t;
        void startedAt;
        void holdStartedAt;
        void totalHoldSeconds;
        const taskRow = isAdmin
          ? { ...t, unit: { ...unit, reservedFor: reservedFor(reservedForDelivery), vendorId } }
          : { ...safeTask, unit: { ...unit, reservedFor: reservedFor(reservedForDelivery), vendorId } };
        return { delivery: reservedForDelivery, row: taskRow };
      })
      .sort((a, b) => compareStar(a.delivery, b.delivery))
      .map((x) => x.row);

    const pendingTotal = pendingRows?.total ?? pendingCount;

    log.debug("assembly data read", {
      tasks: tasks.length,
      pending: pendingRows?.pendingUnits.length ?? 0,
      pendingTotal,
      pendingPage,
      searched: q.length > 0,
    });

    const visibleMechanics = mechanics.map((m) => {
      const mStoreIds = m.storeAssignments.map((s) => s.storeId);
      const mWarehouseIds = m.warehouseAssignments.map((w) => w.warehouseId);
      const mWhStoreIds = m.warehouseAssignments.map((w) => w.warehouse.storeId);
      return {
        id: m.id,
        name: m.name,
        email: m.email,
        roleKey: m.role?.key ?? null,
        roleName: m.role?.name ?? null,
        warehouseIds: mWarehouseIds,
        warehouseNames: m.warehouseAssignments.map((w) => w.warehouse.name),
        storeIds: [...new Set([...mStoreIds, ...mWhStoreIds])],
      };
    });

    return successResponse({
      tasks,
      pendingUnits: pendingRows?.pendingUnits ?? [],
      mechanics: visibleMechanics,
      serviceAssemblyLogs,
      isSupervisor,
      isAdmin,
      pendingTotal,
      starredTotal: pendingRows?.starredTotal ?? 0,
      pendingPage,
      pendingPageSize: PENDING_PAGE_SIZE,
      pendingHasMore: pendingPage * PENDING_PAGE_SIZE < pendingTotal,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("assembly data read failed", { message: error instanceof Error ? error.message : String(error) });
    return errorResponse(error instanceof Error ? error.message : "Failed to fetch assembly tasks", 500);
  }
}

/**
 * Unassembled bicycles nobody is building yet (R8). Non-assemblable units are ALWAYS left out
 * (R42) — they are listed on their own tab instead.
 */
function awaitingBase(): Prisma.InventoryUnitWhereInput {
  return {
    assembledAt: null,
    nonAssemblable: false,
    unitCondition: "SELL",
    status: { in: ["RECEIVED", "PUT_AWAY"] },
    assemblyTasks: { none: { status: { in: [...OPEN_TASK_STATUSES] } } },
    transferItems: { none: { transferOrder: { status: "IN_TRANSIT" } } },
  };
}

interface ListArgs {
  base: Prisma.InventoryUnitWhereInput;
  q: string;
  productId: string | null;
  brandId: string | null;
  warehouseId: string | null;
  binId: string | null;
  unreservedOnly: boolean;
  sort: SortKey;
  page: number;
  wantFilters: boolean;
  mode: "awaiting" | "no-assembly";
}

/**
 * One page of a unit list, ★ first.
 *
 * Two queries rather than one ORDER BY: Postgres cannot put "reserved" before "not reserved"
 * AND order the reserved ones by their delivery's day through Prisma's orderBy. So the ★ group
 * is read first, and the page window continues into the unstarred group once it runs out.
 */
function listWhere(a: ListArgs): Prisma.InventoryUnitWhereInput {
  const contains = (value: string) => ({ contains: value, mode: "insensitive" as const });
  return {
    ...a.base,
    ...(a.productId ? { productId: a.productId } : {}),
    ...(a.warehouseId ? { warehouseId: a.warehouseId } : {}),
    ...(a.binId ? { binId: a.binId } : {}),
    ...(a.brandId ? { product: { is: { brandId: a.brandId } } } : {}),
    ...(a.unreservedOnly ? { reservedForDeliveryId: null } : {}),
    // The search covers every identifier a person at the rack might read off a carton or a label.
    ...(a.q
      ? {
          OR: [
            { unitCode: contains(a.q) },
            { frameNumber: contains(a.q) },
            { product: { is: { name: contains(a.q) } } },
            { product: { is: { sku: contains(a.q) } } },
            { product: { is: { brand: { is: { name: contains(a.q) } } } } },
            { bin: { is: { code: contains(a.q) } } },
            { warehouse: { is: { name: contains(a.q) } } },
            { warehouse: { is: { code: contains(a.q) } } },
          ],
        }
      : {}),
  };
}

/** Every matching unit id (R8's "Select all N matching"), capped at MAX_PENDING_IDS. */
async function readUnitIds(a: ListArgs) {
  const rows = await prisma.inventoryUnit.findMany({
    where: listWhere(a),
    select: { id: true },
    orderBy: { createdAt: "asc" },
    take: MAX_PENDING_IDS,
  });
  log.debug("unit ids read", { mode: a.mode, count: rows.length });
  return { pendingIds: rows.map((r) => r.id), truncated: rows.length === MAX_PENDING_IDS };
}

async function readUnitList(a: ListArgs) {
  const where = listWhere(a);
  const starredWhere: Prisma.InventoryUnitWhereInput = { AND: [where, { reservedForDeliveryId: { not: null } }] };
  const plainWhere: Prisma.InventoryUnitWhereInput = { AND: [where, { reservedForDeliveryId: null }] };

  const plainOrder: Prisma.InventoryUnitOrderByWithRelationInput[] =
    a.sort === "model"
      ? [{ product: { name: "asc" } }, { unitCode: "asc" }]
      : // FIFO by verified physical inward date (`receivedAt`), Age Unknown (`null`) last
        [{ receivedAt: { sort: "asc", nulls: "last" } }, { createdAt: "asc" }, { unitCode: "asc" }];

  const [total, starredTotal] = await Promise.all([
    prisma.inventoryUnit.count({ where }),
    a.unreservedOnly ? Promise.resolve(0) : prisma.inventoryUnit.count({ where: starredWhere }),
  ]);

  const skip = (a.page - 1) * PENDING_PAGE_SIZE;
  let starred: Awaited<ReturnType<typeof readStarred>> = [];
  if (skip < starredTotal) starred = await readStarred(starredWhere, skip);

  const remaining = PENDING_PAGE_SIZE - starred.length;
  const plainSkip = Math.max(0, skip - starredTotal);
  const plain =
    remaining > 0
      ? await prisma.inventoryUnit.findMany({
          where: plainWhere,
          include: unitListInclude,
          orderBy: plainOrder,
          skip: plainSkip,
          take: remaining,
        })
      : [];

  const pendingUnits = [...starred, ...plain].map(({ reservedForDelivery, ...u }) => ({
    ...u,
    reservedFor: reservedFor(reservedForDelivery),
  }));

  const filterOptions = a.wantFilters ? await readFilterOptions(a.base) : undefined;
  const selectedProduct = a.productId
    ? await prisma.product.findUnique({ where: { id: a.productId }, select: { id: true, name: true, sku: true } })
    : undefined;

  log.debug("unit list read", { mode: a.mode, page: a.page, rows: pendingUnits.length, total, starredTotal, sort: a.sort });

  return {
    pendingUnits,
    total,
    pendingTotal: total,
    starredTotal,
    pendingPage: a.page,
    pendingPageSize: PENDING_PAGE_SIZE,
    pendingHasMore: a.page * PENDING_PAGE_SIZE < total,
    ...(filterOptions ? { filterOptions } : {}),
    ...(selectedProduct !== undefined ? { selectedProduct } : {}),
  };
}

/** The ★ group: delivery day (no day last), then the earliest star, then the oldest unit. */
function readStarred(where: Prisma.InventoryUnitWhereInput, skip: number) {
  return prisma.inventoryUnit.findMany({
    where,
    include: unitListInclude,
    orderBy: [
      { reservedForDelivery: { scheduledDate: { sort: "asc", nulls: "last" } } },
      { reservedForDelivery: { priorityAt: { sort: "asc", nulls: "last" } } },
      { createdAt: "asc" },
    ],
    skip,
    take: PENDING_PAGE_SIZE,
  });
}

/**
 * Brands, locations and bins that actually hold units of this list — so a filter never offers
 * an empty choice. Read from the unfiltered base, so choosing one does not hide the others.
 */
async function readFilterOptions(base: Prisma.InventoryUnitWhereInput) {
  const [groups, products] = await Promise.all([
    prisma.inventoryUnit.groupBy({ by: ["warehouseId", "binId"], where: base, _count: { _all: true } }),
    prisma.inventoryUnit.groupBy({ by: ["productId"], where: base }),
  ]);
  const warehouseIds = [...new Set(groups.map((g) => g.warehouseId))];
  const binIds = [...new Set(groups.map((g) => g.binId).filter((b): b is string => !!b))];
  const [warehouses, bins, brands] = await Promise.all([
    prisma.warehouse.findMany({ where: { id: { in: warehouseIds } }, select: { id: true, name: true, code: true }, orderBy: { name: "asc" } }),
    prisma.bin.findMany({ where: { id: { in: binIds } }, select: { id: true, code: true, name: true, warehouseId: true }, orderBy: { code: "asc" } }),
    prisma.brand.findMany({
      where: { products: { some: { id: { in: products.map((p) => p.productId) } } } },
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    }),
  ]);
  return { warehouses, bins, brands };
}

/**
 * The body: the original single-unit shape (`unitId`) or a bulk `unitIds[]` (R9, ≤ 500).
 * `level` applies only to products that have none yet — a product with a level is assigned at
 * it and anything sent is ignored (plan 1509, D3/D4).
 */
const assignBodySchema = assemblyTaskCreateSchema
  .omit({ unitId: true, assignedToId: true })
  .extend({
    unitId: z.string().min(1).optional(),
    unitIds: z
      .array(z.string().min(1))
      .min(1, "Choose at least one bicycle")
      .max(MAX_BULK_ASSIGN, `Assign at most ${MAX_BULK_ASSIGN} bicycles at a time`)
      .optional(),
    assignedToId: z.string().min(1).nullable().optional(),
    activityType: z.enum(["ASSEMBLY", "DISPLAY_PREP", "FINAL_QC"]).optional(),
    assignmentMode: z.enum(["INDIVIDUAL", "TEAM"]).optional(),
    deliveryId: z.string().min(1).nullable().optional(),
  })
  .refine((b) => !!b.unitId || (b.unitIds && b.unitIds.length > 0), { message: "Choose a bicycle", path: ["unitIds"] })
  .refine((b) => b.assignmentMode === "TEAM" || Boolean(b.assignedToId), {
    message: "Choose a mechanic or select Team Pool mode",
    path: ["assignedToId"],
  });

/**
 * POST — assign one or many bicycles to a mechanic, in ONE transaction.
 *
 * Per unit, as before plan 1709: the unit exists and is not assembled, it has no open task, it
 * is moved to its warehouse's assembly bin (found by `isAssemblyArea`, then code "ASM", else
 * created) with a `BinMovementLog`. The product's level is used; a product with none needs a
 * `level`, which is saved to the product in the same transaction.
 * New: a non-assemblable unit (R42) is refused. Any refusal refuses the whole batch.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await requireFeature("assembly", "approve").catch(async (err) => {
      if (err instanceof AuthError) {
        return requireFeature("custodian", "edit");
      }
      throw err;
    });
    const scope = getUserSiteScope(user);

    const parsed = assignBodySchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      log.warn("assignment refused", { field: issue?.path.join("."), code: issue?.code });
      return errorResponse(issue?.message ?? "Invalid assignment", 400);
    }
    const {
      unitId,
      unitIds: sentIds,
      assignedToId: rawAssignedToId,
      level: sentLevel,
      notes,
      activityType: rawActivityType,
      assignmentMode: rawAssignmentMode,
      deliveryId: sentDeliveryId,
    } = parsed.data;
    const activityType: AssemblyActivityType = rawActivityType ?? "ASSEMBLY";
    const assignmentMode: AssemblyAssignmentMode = rawAssignmentMode ?? "INDIVIDUAL";
    const assignedToId = assignmentMode === "TEAM" ? null : (rawAssignedToId ?? null);
    const unitIds = [...new Set(sentIds ?? [unitId!])];

    let assignee: { id: string; name: string; isActive: boolean; storeIds: string[]; warehouseIds: string[]; warehouseStoreIds: string[]; warehouseNames: string[] } | null = null;
    if (assignedToId) {
      const found = await prisma.user.findUnique({
        where: { id: assignedToId },
        select: {
          id: true,
          name: true,
          isActive: true,
          storeAssignments: { select: { storeId: true } },
          warehouseAssignments: {
            select: { warehouseId: true, warehouse: { select: { name: true, storeId: true } } },
          },
        },
      });
      if (!found || !found.isActive) {
        log.warn("assignment refused", { reason: "assignee not active", units: unitIds.length, assignedToId });
        return errorResponse("That mechanic is not an active user — pick another", 400);
      }
      if (!(await userCan(found.id, "assembly", "edit"))) {
        return errorResponse(`${found.name} does not have permission to perform workshop assembly`, 400);
      }
      assignee = {
        id: found.id,
        name: found.name,
        isActive: found.isActive,
        storeIds: found.storeAssignments.map((s) => s.storeId),
        warehouseIds: found.warehouseAssignments.map((w) => w.warehouseId),
        warehouseStoreIds: found.warehouseAssignments.map((w) => w.warehouse.storeId),
        warehouseNames: found.warehouseAssignments.map((w) => w.warehouse.name),
      };
    }

    // For the mechanic's push after the commit — kept out of the response shape.
    let productNames: string[] = [];

    const result = await prisma.$transaction(
      async (tx) => {
        const units = await tx.inventoryUnit.findMany({
          where: { id: { in: unitIds } },
          include: {
            product: { select: { id: true, name: true, sku: true, assemblyLevel: true } },
            warehouse: { select: { id: true, storeId: true, name: true } },
            transferItems: {
              where: { transferOrder: { status: "IN_TRANSIT" } },
              select: { transferOrder: { select: { orderNo: true } } },
              take: 1,
            },
          },
        });
        productNames = units.map((u) => u.product.name);
        if (units.length !== unitIds.length) {
          throw new Refusal(unitIds.length === 1 ? "Unit not found" : `${unitIds.length - units.length} of the chosen bicycles no longer exist — reload the list`, 404);
        }
        const outOfScope = units.find((u) => !canAccessWarehouse(scope, { id: u.warehouseId, storeId: u.warehouse.storeId }));
        if (outOfScope) {
          throw new Refusal(`Unit ${outOfScope.unitCode} is in ${outOfScope.warehouse.name}, outside your assigned location`, 403);
        }
        if (assignee) {
          const wrongSite = units.find(
            (u) => !canAccessWarehouse(assignee, { id: u.warehouseId, storeId: u.warehouse.storeId })
          );
          if (wrongSite) {
            const loc = assignee.warehouseNames.length > 0 ? assignee.warehouseNames.join(", ") : "another location";
            throw new Refusal(
              `${assignee.name} is assigned to ${loc} and cannot assemble ${wrongSite.unitCode} in ${wrongSite.warehouse.name}. Pick a mechanic at ${wrongSite.warehouse.name} or Team Pool.`
            );
          }
        }

        for (const u of units) {
          const elig = checkUnitActivityEligibility(
            {
              unitCode: u.unitCode,
              productName: u.product.name,
              status: u.status,
              unitCondition: u.unitCondition,
              nonAssemblable: u.nonAssemblable,
              assembledAt: u.assembledAt,
              lastFinalQcAt: u.lastFinalQcAt,
              saleInvoiceNo: u.saleInvoiceNo,
              inTransitOrderNo: u.transferItems[0]?.transferOrder.orderNo ?? null,
            },
            activityType
          );
          if (!elig.ok) {
            throw new Refusal(elig.reason, elig.httpStatus);
          }
        }

        // Level resolution happens before any write, so a refusal changes nothing.
        const needLevel = [...new Map(units.filter((u) => !u.product.assemblyLevel).map((u) => [u.product.id, u.product])).values()];
        if (needLevel.length > 0 && !sentLevel) {
          const names = needLevel.slice(0, 3).map((p) => p.name).join(", ") + (needLevel.length > 3 ? ` and ${needLevel.length - 3} more` : "");
          throw new Refusal(`Choose the assembly condition level for ${names} — it is saved to the product and not asked again`);
        }

        const openTask = await tx.assemblyTask.findFirst({
          where: { unitId: { in: unitIds }, status: { in: [...OPEN_TASK_STATUSES] } },
          include: { unit: { select: { unitCode: true } } },
        });
        if (openTask) throw new Refusal(`Unit ${openTask.unit.unitCode} already has an active task (${openTask.status})`);

        // 0. The product's one level (D3). `updateMany` on `assemblyLevel: null` so two people
        //    assigning the same unset product at once cannot overwrite each other: the second
        //    write matches nothing, and that assignment takes whatever the first one saved.
        const levelByProduct = new Map<string, { level: AssemblyLevel; source: "product" | "saved-now" }>();
        for (const u of units) {
          if (u.product.assemblyLevel) levelByProduct.set(u.product.id, { level: u.product.assemblyLevel, source: "product" });
        }
        for (const p of needLevel) {
          const saved = await tx.product.updateMany({ where: { id: p.id, assemblyLevel: null }, data: { assemblyLevel: sentLevel! } });
          if (saved.count === 1) {
            levelByProduct.set(p.id, { level: sentLevel!, source: "saved-now" });
            const firstUnit = units.find((u) => u.product.id === p.id)!;
            await logActivity(tx, {
              module: "assembly",
              action: "updated",
              entityType: "Product",
              entityId: p.id,
              entityRef: p.sku,
              fromValue: null,
              toValue: sentLevel!,
              details: `Assembly condition level set to ${assemblyLevelLabel(sentLevel!)} at the first assignment (${firstUnit.unitCode})`,
              userId: user.id,
              userName: user.name,
            });
          } else {
            const current = await tx.product.findUnique({ where: { id: p.id }, select: { assemblyLevel: true } });
            levelByProduct.set(p.id, { level: current?.assemblyLevel ?? sentLevel!, source: "product" });
          }
        }

        // 1. Validate that an Assembly Bin is configured for every warehouse involved (never auto-create).
        // Physical bin movement happens when the mechanic scans the bicycle to start, not at assignment time.
        if (activityType === "ASSEMBLY") {
          for (const warehouseId of new Set(units.map((u) => u.warehouseId))) {
            try {
              await requireWarehouseAssemblyBin(tx, warehouseId);
            } catch (err) {
              throw new Refusal(err instanceof Error ? err.message : "Assembly Bin not configured", 409);
            }
          }
        }

        // 2. Tasks and unit assignment status (no physical bin movement until scan-to-start)
        const now = new Date();
        const trimmedNotes = notes?.trim() || null;
        await tx.assemblyTask.createMany({
          data: units.map((u) => ({
            unitId: u.id,
            warehouseId: u.warehouseId,
            deliveryId:
              activityType === "FINAL_QC"
                ? (sentDeliveryId ?? u.reservedForDeliveryId ?? null)
                : null,
            level: levelByProduct.get(u.product.id)!.level,
            activityType,
            assignmentMode,
            status: "PENDING" as const,
            assignedToId,
            assignedById: user.id,
            assignedAt: now,
            notes: trimmedNotes,
          })),
        });
        if (activityType === "ASSEMBLY") {
          await tx.inventoryUnit.updateMany({
            where: { id: { in: units.map((u) => u.id) } },
            data: { status: "ASSIGNED" },
          });
        }

        const tasks = await tx.assemblyTask.findMany({
          where: { unitId: { in: unitIds }, status: "PENDING" },
          select: { id: true, unitId: true, level: true },
        });

        const levels = [...new Set([...levelByProduct.values()].map((l) => l.level))];
        const savedNow = needLevel.filter((p) => levelByProduct.get(p.id)?.source === "saved-now");
        return {
          assigned: units.length,
          assignedTo: assignee ? { id: assignee.id, name: assignee.name } : null,
          assignmentMode,
          activityType,
          // Kept for the single-unit message: "U-000481 assigned … at 85% · Semi-built".
          level: levels.length === 1 ? levels[0] : null,
          levelSource: savedNow.length > 0 ? ("saved-now" as const) : ("product" as const),
          levelsSaved: savedNow.map((p) => ({ productId: p.id, productName: p.name, level: sentLevel! })),
          tasks: tasks.map((t) => ({ taskId: t.id, unitId: t.unitId, level: t.level, unitCode: units.find((u) => u.id === t.unitId)?.unitCode })),
        };
      },
      { timeout: 60_000 }
    );

    log.info("assembly tasks assigned", {
      units: result.assigned,
      unitIds: unitIds.slice(0, 20),
      assignedToId,
      levelsSaved: result.levelsSaved.length,
    });

    if (assignedToId) {
      notifyAssemblyAssigned({
        assignedToId,
        actorId: user.id,
        actorName: user.name,
        unitCount: result.assigned,
        productNames,
      });
    }

    return successResponse(result, 201);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    if (error instanceof Refusal) {
      log.warn("assignment refused", { reason: error.message });
      return errorResponse(error.message, error.status);
    }
    log.error("assembly assignment failed", { message: error instanceof Error ? error.message : String(error) });
    return errorResponse(error instanceof Error ? error.message : "Failed to assign assembly task", 500);
  }
}

/** A refusal thrown inside the transaction, so nothing is written, and answered as a 4xx. */
class Refusal extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "Refusal";
    this.status = status;
  }
}

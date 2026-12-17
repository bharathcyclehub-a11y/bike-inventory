import type { DeliveryStatus, Prisma, PrismaClient, UnitStatus } from "@prisma/client";
import { parseScannedUnitInput, resolveInventoryUnitByScan } from "@/lib/units/barcode-resolution";

type DbClient = PrismaClient | Prisma.TransactionClient;

/**
 * Unit statuses eligible to be scanned & dispatched on a Stock Transfer.
 * `IN_ASSEMBLY` is intentionally excluded while an active build is on a mechanic's bench so a
 * transfer cannot silently pull a half-built bicycle off an active wrench.
 */
export const SENDABLE_UNIT_STATUSES: readonly UnitStatus[] = [
  "RECEIVED",
  "PUT_AWAY",
  "ASSIGNED",
  "ASSEMBLED",
  "RESERVED",
  "RETURNED",
];

const STALE_RESERVATION_DELIVERY_STATUSES: readonly DeliveryStatus[] = ["DELIVERED", "WALK_OUT"];

export interface TransferSourceUnit {
  id: string;
  unitCode: string;
  productId: string;
  productName: string;
  productSku: string;
  status: UnitStatus;
  assembled: boolean;
  binCode: string | null;
}

export type TransferUnitLookupResult =
  | { ok: true; unit: TransferSourceUnit; clearStaleReservation?: boolean }
  | { ok: false; httpStatus: 400 | 404 | 409; reason: string };

/** Strip optional `UNIT:` / `SN:` prefix case-insensitively and trim whitespace. */
export function normalizeTransferBarcode(raw: string): string {
  const parsed = parseScannedUnitInput(raw);
  if (parsed.kind === "CODE") return parsed.normalizedCode || parsed.frameCandidate;
  return raw.trim().replace(/^unit:/i, "").trim();
}

/**
 * Verify a single scanned bicycle barcode (including frameNumber, `/p/<token>`, zero-padded,
 * `U-XXXXXX`, and bare numeric legacy serials) directly against the live database for a source
 * warehouse, returning clear, actionable operational rejection reasons when unavailable.
 */
export async function lookupTransferableUnitForWarehouse(
  db: DbClient,
  opts: {
    warehouseId: string;
    warehouseName: string;
    rawCode: string;
    allowedStoreIds: string[];
    allowReservedForDeliveryId?: string | null;
    expectedProductIds?: readonly string[];
    expectedSkus?: readonly string[];
    orderNo?: string | null;
  }
): Promise<TransferUnitLookupResult> {
  const resolved = await resolveInventoryUnitByScan(
    db,
    opts.rawCode,
    {
      select: {
        id: true,
        unitCode: true,
        productId: true,
        warehouseId: true,
        status: true,
        unitCondition: true,
        assembledAt: true,
        nonAssemblable: true,
        saleInvoiceNo: true,
        reservedForDeliveryId: true,
        bin: { select: { code: true } },
        product: { select: { name: true, sku: true } },
        warehouse: { select: { id: true, name: true, storeId: true } },
        reservedForDelivery: {
          select: { id: true, invoiceNo: true, customerName: true, status: true },
        },
        assemblyTasks: {
          where: { status: { in: ["IN_PROGRESS", "ON_HOLD"] } },
          select: {
            id: true,
            activityType: true,
            status: true,
            assignedTo: { select: { name: true } },
          },
          take: 1,
        },
        transferItems: {
          where: { transferOrder: { status: "IN_TRANSIT" } },
          select: {
            transferOrder: {
              select: {
                orderNo: true,
                toWarehouse: { select: { name: true } },
              },
            },
          },
          take: 1,
        },
      },
    },
    {
      knownSkus: opts.expectedSkus,
      preferWarehouseId: opts.warehouseId,
    }
  );

  if (!resolved.ok) {
    return {
      ok: false,
      httpStatus: resolved.httpStatus,
      reason: resolved.reason,
    };
  }

  const unit = resolved.unit;

  const activeTransit = unit.transferItems[0]?.transferOrder ?? null;
  if (activeTransit || unit.status === "TRANSFERRED") {
    const ref = activeTransit
      ? ` on ${activeTransit.orderNo}${activeTransit.toWarehouse?.name ? ` (heading to ${activeTransit.toWarehouse.name})` : ""}`
      : "";
    return {
      ok: false,
      httpStatus: 409,
      reason: `Cycle ${unit.unitCode} (${unit.product.name}) is already in transit${ref}. Receive that transfer first.`,
    };
  }

  if (unit.status === "SOLD") {
    const inv = unit.saleInvoiceNo ? ` (Invoice ${unit.saleInvoiceNo})` : "";
    return {
      ok: false,
      httpStatus: 409,
      reason: `Cycle ${unit.unitCode} (${unit.product.name}) is already SOLD${inv} and cannot be transferred.`,
    };
  }

  if (unit.status === "EXPECTED") {
    return {
      ok: false,
      httpStatus: 409,
      reason: `Cycle ${unit.unitCode} (${unit.product.name}) has not arrived into stock yet (status: EXPECTED). Scan and receive it in Inward first.`,
    };
  }

  if (unit.status === "LOST" || unit.status === "RESET") {
    return {
      ok: false,
      httpStatus: 409,
      reason: `Cycle ${unit.unitCode} (${unit.product.name}) is marked ${unit.status} and is not in active physical stock. Re-induct via Stock Audit first.`,
    };
  }

  if (unit.status === "DAMAGED" || unit.unitCondition === "DAMAGED") {
    return {
      ok: false,
      httpStatus: 409,
      reason: `Cycle ${unit.unitCode} (${unit.product.name}) is marked DAMAGED (non-sellable). Resolve its condition in Stock Condition / Repair Queue before transferring.`,
    };
  }

  if (unit.warehouseId !== opts.warehouseId) {
    const canSeeOtherWh =
      opts.allowedStoreIds.length === 0 ||
      opts.allowedStoreIds.includes(unit.warehouse.storeId);
    const otherLoc = canSeeOtherWh ? unit.warehouse.name : "another store's location";
    return {
      ok: false,
      httpStatus: 409,
      reason: `Cycle ${unit.unitCode} (${unit.product.name}) is recorded at ${otherLoc}, not ${opts.warehouseName}.`,
    };
  }

  if (
    opts.expectedProductIds &&
    opts.expectedProductIds.length > 0 &&
    !opts.expectedProductIds.includes(unit.productId)
  ) {
    const ordRef = opts.orderNo ? `request ${opts.orderNo}` : "this transfer request";
    return {
      ok: false,
      httpStatus: 409,
      reason: `Wrong model scanned: ${unit.unitCode} is ${unit.product.name} (${unit.product.sku}), which is not on ${ordRef}.`,
    };
  }

  const activeBenchTask = unit.assemblyTasks[0] ?? null;
  if (activeBenchTask || unit.status === "IN_ASSEMBLY") {
    const mech = activeBenchTask?.assignedTo?.name
      ? ` with ${activeBenchTask.assignedTo.name}`
      : "";
    const stateLabel =
      activeBenchTask?.status === "ON_HOLD" ? "on hold" : "in progress";
    return {
      ok: false,
      httpStatus: 409,
      reason: `Cycle ${unit.unitCode} (${unit.product.name}) has an active workshop job (${stateLabel}${mech}). Complete or release the job before transferring.`,
    };
  }

  let clearStaleReservation = false;
  if (
    unit.reservedForDeliveryId !== null &&
    unit.reservedForDeliveryId !== (opts.allowReservedForDeliveryId ?? null)
  ) {
    const resStatus = unit.reservedForDelivery?.status;
    if (
      resStatus &&
      (STALE_RESERVATION_DELIVERY_STATUSES as readonly string[]).includes(resStatus)
    ) {
      clearStaleReservation = true;
    } else {
      const inv = unit.reservedForDelivery?.invoiceNo
        ? ` (${unit.reservedForDelivery.invoiceNo}${
            unit.reservedForDelivery.customerName
              ? ` · ${unit.reservedForDelivery.customerName}`
              : ""
          })`
        : "";
      return {
        ok: false,
        httpStatus: 409,
        reason: `Cycle ${unit.unitCode} (${unit.product.name}) is reserved for customer order${inv} and cannot be transferred away.`,
      };
    }
  }

  if (!SENDABLE_UNIT_STATUSES.includes(unit.status)) {
    return {
      ok: false,
      httpStatus: 409,
      reason: `Cycle ${unit.unitCode} (${unit.product.name}) is ${unit.status.toLowerCase()} and cannot be transferred.`,
    };
  }

  return {
    ok: true,
    clearStaleReservation,
    unit: {
      id: unit.id,
      unitCode: unit.unitCode,
      productId: unit.productId,
      productName: unit.product.name,
      productSku: unit.product.sku,
      status: unit.status,
      assembled: Boolean(unit.assembledAt) || unit.nonAssemblable,
      binCode: unit.bin?.code ?? null,
    },
  };
}

export function transferableUnitsWhere(opts: {
  warehouseId: string;
  productIds?: readonly string[];
  allowReservedForDeliveryId?: string | null;
  query?: string | null;
}): Prisma.InventoryUnitWhereInput {
  const q = normalizeTransferBarcode(opts.query ?? "");
  return {
    warehouseId: opts.warehouseId,
    ...(opts.productIds && opts.productIds.length > 0
      ? { productId: { in: [...opts.productIds] } }
      : {}),
    status: { in: [...SENDABLE_UNIT_STATUSES] },
    unitCondition: { not: "DAMAGED" },
    assemblyTasks: {
      none: { status: { in: ["IN_PROGRESS", "ON_HOLD"] } },
    },
    transferItems: {
      none: { transferOrder: { status: "IN_TRANSIT" } },
    },
    OR: [
      { reservedForDeliveryId: null },
      {
        reservedForDelivery: {
          status: { in: [...STALE_RESERVATION_DELIVERY_STATUSES] },
        },
      },
      ...(opts.allowReservedForDeliveryId
        ? [{ reservedForDeliveryId: opts.allowReservedForDeliveryId }]
        : []),
    ],
    ...(q
      ? {
          AND: [
            {
              OR: [
                { unitCode: { contains: q, mode: "insensitive" } },
                { frameNumber: { contains: q, mode: "insensitive" } },
                { product: { name: { contains: q, mode: "insensitive" } } },
                { product: { sku: { contains: q, mode: "insensitive" } } },
                { bin: { code: { contains: q, mode: "insensitive" } } },
              ],
            },
          ],
        }
      : {}),
  };
}

/**
 * Load a paginated, live-searchable slice of transferable units in a warehouse.
 * Ordered newest-assembled/updated first so freshly completed units surface immediately.
 */
export async function listPaginatedTransferableUnits(
  db: DbClient,
  opts: {
    warehouseId: string;
    query?: string | null;
    limit?: number;
    offset?: number;
  }
): Promise<{
  units: TransferSourceUnit[];
  total: number;
  hasMore: boolean;
  limit: number;
  offset: number;
}> {
  const limit = Math.min(Math.max(1, Math.trunc(opts.limit ?? 50)), 100);
  const offset = Math.max(0, Math.trunc(opts.offset ?? 0));
  const where = transferableUnitsWhere({
    warehouseId: opts.warehouseId,
    query: opts.query,
  });

  const [rows, total] = await Promise.all([
    db.inventoryUnit.findMany({
      where,
      orderBy: [
        { assembledAt: { sort: "desc", nulls: "last" } },
        { updatedAt: "desc" },
        { unitCode: "asc" },
      ],
      skip: offset,
      take: limit,
      select: {
        id: true,
        unitCode: true,
        productId: true,
        status: true,
        assembledAt: true,
        nonAssemblable: true,
        product: { select: { name: true, sku: true } },
        bin: { select: { code: true } },
      },
    }),
    db.inventoryUnit.count({ where }),
  ]);

  const units: TransferSourceUnit[] = rows.map((u) => ({
    id: u.id,
    unitCode: u.unitCode,
    productId: u.productId,
    productName: u.product.name,
    productSku: u.product.sku,
    status: u.status,
    assembled: Boolean(u.assembledAt) || u.nonAssemblable,
    binCode: u.bin?.code ?? null,
  }));

  return {
    units,
    total,
    hasMore: offset + units.length < total,
    limit,
    offset,
  };
}

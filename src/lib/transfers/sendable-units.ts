import type { Prisma, PrismaClient, UnitStatus } from "@prisma/client";

type DbClient = PrismaClient | Prisma.TransactionClient;

/**
 * Unit statuses eligible to be scanned & dispatched on a Stock Transfer.
 * Kept identical across direct-send, workspace lookup, and paginated list.
 */
export const SENDABLE_UNIT_STATUSES: readonly UnitStatus[] = [
  "RECEIVED",
  "PUT_AWAY",
  "ASSIGNED",
  "IN_ASSEMBLY",
  "ASSEMBLED",
  "RESERVED",
  "RETURNED",
];

export interface TransferSourceUnit {
  id: string;
  unitCode: string;
  productId: string;
  productName: string;
  productSku: string;
  binCode: string | null;
}

export type TransferUnitLookupResult =
  | { ok: true; unit: TransferSourceUnit }
  | { ok: false; httpStatus: 400 | 404 | 409; reason: string };

/** Strip optional `UNIT:` QR prefix case-insensitively and trim whitespace. */
export function normalizeTransferBarcode(raw: string): string {
  return raw.trim().replace(/^unit:/i, "").trim();
}

/**
 * Verify a single scanned bicycle barcode against the live database for a source warehouse,
 * returning accurate operational rejection reasons when unavailable.
 */
export async function lookupTransferableUnitForWarehouse(
  db: DbClient,
  opts: {
    warehouseId: string;
    warehouseName: string;
    rawCode: string;
    allowedStoreIds: string[];
    allowReservedForDeliveryId?: string | null;
  }
): Promise<TransferUnitLookupResult> {
  const clean = normalizeTransferBarcode(opts.rawCode);
  if (!clean) {
    return { ok: false, httpStatus: 400, reason: "Scan or enter a valid cycle barcode." };
  }

  const unit = await db.inventoryUnit.findFirst({
    where: { unitCode: { equals: clean, mode: "insensitive" } },
    select: {
      id: true,
      unitCode: true,
      productId: true,
      warehouseId: true,
      status: true,
      reservedForDeliveryId: true,
      bin: { select: { code: true } },
      product: { select: { name: true, sku: true } },
      warehouse: { select: { id: true, name: true, storeId: true } },
      reservedForDelivery: { select: { invoiceNo: true } },
    },
  });

  if (!unit) {
    return {
      ok: false,
      httpStatus: 404,
      reason: `Barcode "${clean}" was not found.`,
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
      reason: `Cycle ${unit.unitCode} (${unit.product.name}) is in ${otherLoc}, not ${opts.warehouseName}.`,
    };
  }

  if (
    unit.reservedForDeliveryId !== null &&
    unit.reservedForDeliveryId !== (opts.allowReservedForDeliveryId ?? null)
  ) {
    const inv = unit.reservedForDelivery?.invoiceNo
      ? ` (${unit.reservedForDelivery.invoiceNo})`
      : "";
    return {
      ok: false,
      httpStatus: 409,
      reason: `Cycle ${unit.unitCode} (${unit.product.name}) is reserved for customer delivery${inv} and cannot be transferred.`,
    };
  }

  if (unit.status === "EXPECTED") {
    return {
      ok: false,
      httpStatus: 409,
      reason: `Cycle ${unit.unitCode} (${unit.product.name}) is awaiting Inward arrival and cannot be transferred yet.`,
    };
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
    unit: {
      id: unit.id,
      unitCode: unit.unitCode,
      productId: unit.productId,
      productName: unit.product.name,
      productSku: unit.product.sku,
      binCode: unit.bin?.code ?? null,
    },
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
  const q = normalizeTransferBarcode(opts.query ?? "");

  const where: Prisma.InventoryUnitWhereInput = {
    warehouseId: opts.warehouseId,
    status: { in: [...SENDABLE_UNIT_STATUSES] },
    reservedForDeliveryId: null,
    ...(q
      ? {
          OR: [
            { unitCode: { contains: q, mode: "insensitive" } },
            { frameNumber: { contains: q, mode: "insensitive" } },
            { product: { name: { contains: q, mode: "insensitive" } } },
            { product: { sku: { contains: q, mode: "insensitive" } } },
            { bin: { code: { contains: q, mode: "insensitive" } } },
          ],
        }
      : {}),
  };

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

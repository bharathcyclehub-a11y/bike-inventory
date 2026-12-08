import { Prisma } from "@prisma/client";
import { nextSequenceBlock } from "@/lib/sequence";
import { createLogger } from "@/lib/logger";

const log = createLogger("inward:serials");

type Db = Prisma.TransactionClient | import("@prisma/client").PrismaClient;

/**
 * Which categories receive unit-level serial barcodes (`{CAT}-{SKU}-{N}`).
 *
 * Owner decision (4 Dec 2026):
 * - Serialized tracking starts ONLY with Bicycles ("Cycles" category tree).
 * - Spare parts, accessories, tyres/tubes, helmets, RC cars remain qty-only until explicitly
 *   enabled later.
 * - Retire BCH OPS internal `U-XXXXXX` codes completely — only Zoho/Zakya serial codes are used.
 */
const CYCLE_INCLUDE_TOKENS = [
  "cycle",
  "bicycle",
  "bike",
  "mtb",
  "e-bike",
  "ebike",
  "bmx",
  "hybrid",
  "roadster",
];

const NON_CYCLE_EXCLUDE_TOKENS = [
  "spare",
  "part",
  "accessor",
  "rc ",
  "rc-",
  "remote control",
  "car",
  "toy",
  "helmet",
  "tyre",
  "tire",
  "tube",
  "oil",
  "lubricant",
  "tool",
  "lock",
  "light",
  "bell",
  "pump",
  "seat",
  "saddle",
  "uncategorized",
  "service",
];

const NUMERIC_WHEEL_SIZE_REGEX = /^(10|12|14|16|18|20|22|24|26|27\.5|28|29|700c?)(t|"|'|-|\s|$)/i;
const CYCLE_SKU_REGEX = /^C(10|12|14|16|18|20|22|24|26|27\.5|275|28|29)/i;

export function isCycleHint(opts: { hsn?: string | null; sku?: string | null }): boolean {
  const hsn = (opts.hsn ?? "").trim();
  if (hsn.startsWith("8712")) return true;
  const sku = (opts.sku ?? "").trim();
  return Boolean(sku && CYCLE_SKU_REGEX.test(sku));
}

export function isBicycleCategoryName(name: string | null | undefined): boolean {
  const n = (name ?? "").trim().toLowerCase();
  if (!n) return false;
  if (NON_CYCLE_EXCLUDE_TOKENS.some((tok) => n.includes(tok))) return false;
  if (NUMERIC_WHEEL_SIZE_REGEX.test(n)) return true;
  return CYCLE_INCLUDE_TOKENS.some((tok) => n.includes(tok));
}

/**
 * Walk a category and its ancestors (up to 6 hops) to decide whether it is part of the
 * Bicycles / Cycles category tree.
 */
export async function isCycleCategoryId(
  db: Db,
  categoryId: string | null | undefined
): Promise<boolean> {
  let cursor = categoryId ?? null;
  for (let depth = 0; depth < 6 && cursor; depth++) {
    const cat = await db.category.findUnique({
      where: { id: cursor },
      select: { id: true, name: true, parentId: true },
    });
    if (!cat) return false;
    // Direct explicit exclusion (e.g. "Cycle Spare Parts" under Cycles) wins immediately.
    const lower = cat.name.trim().toLowerCase();
    if (NON_CYCLE_EXCLUDE_TOKENS.some((tok) => lower.includes(tok))) return false;
    if (isBicycleCategoryName(cat.name)) return true;
    cursor = cat.parentId;
  }
  return false;
}

export async function isProductBicycleCycle(
  db: Db,
  productId: string | null | undefined,
  fallbackCategoryId?: string | null
): Promise<boolean> {
  if (productId) {
    const product = await db.product.findUnique({
      where: { id: productId },
      select: { categoryId: true },
    });
    if (product?.categoryId) {
      return isCycleCategoryId(db, product.categoryId);
    }
  }
  if (fallbackCategoryId) {
    return isCycleCategoryId(db, fallbackCategoryId);
  }
  return false;
}

/**
 * Derive the serial base prefix for `{PREFIX}-{N}` from a product SKU (which matches `{CAT}-{SKU}`,
 * e.g. `C20-2282` -> `C20-2282-1`, `C20-2282-2`, ...).
 */
export function serialPrefixFromSku(sku: string | null | undefined, fallbackId?: string): string {
  const cleaned = (sku ?? "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, "-")
    .replace(/[^A-Z0-9._-]/g, "");
  if (cleaned) return cleaned;
  const suffix = (fallbackId ?? "ITEM").slice(-6).toUpperCase().replace(/[^A-Z0-9]/g, "X");
  return `BIKE-${suffix}`;
}

/**
 * Escape POSIX regex characters before interpolating `prefix` inside PostgreSQL `~`.
 */
function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Return the highest trailing integer `N` already used locally for `{prefix}-{N}`
 * across `inventory_units`, `InboundLineItem.serialNumbers`, and `counter`.
 */
export async function getLocalMaxSerialNumber(db: Db, prefix: string): Promise<number> {
  const likePattern = `${prefix}-%`;
  const trailingIntRegex = `^${escapeRegex(prefix)}-([0-9]+)$`;
  const key = `SERIAL:${prefix}`;

  const [rows, counter] = await Promise.all([
    db.$queryRaw<Array<{ max_num: number | null }>>(Prisma.sql`
      SELECT GREATEST(
        COALESCE((
          SELECT MAX((substring("unit_code" FROM ${trailingIntRegex}))::int)
          FROM "inventory_units"
          WHERE "unit_code" LIKE ${likePattern}
            AND "unit_code" ~ ${trailingIntRegex}
        ), 0),
        COALESCE((
          SELECT MAX((substring(sn FROM ${trailingIntRegex}))::int)
          FROM "InboundLineItem", LATERAL unnest("serialNumbers") AS sn
          WHERE sn LIKE ${likePattern}
            AND sn ~ ${trailingIntRegex}
        ), 0)
      )::int AS max_num
    `),
    db.counter.findUnique({ where: { key }, select: { current: true } }),
  ]);

  return Math.max(rows[0]?.max_num ?? 0, counter?.current ?? 0);
}

/**
 * Atomically allocate `count` sequential Zoho-format serial numbers (`{CAT}-{SKU}-{N}`, e.g.
 * `C20-2282-1`, `C20-2282-2`, ...) for a product.
 *
 * Uses `nextSequenceBlock` keyed per SKU prefix so two simultaneous invoices never mint the
 * same serial, and seeds from any pre-existing `{prefix}-{int}` rows in `inventory_units`,
 * `InboundLineItem.serialNumbers`, plus an optional `minSeed` (e.g. Zoho Inventory's max serial)
 * so manual/Zoho serials never collide.
 */
export async function allocateProductSerialCodes(
  tx: Db,
  productId: string,
  count: number,
  minSeed = 0
): Promise<string[]> {
  if (!Number.isInteger(count) || count < 1) return [];

  const product = await tx.product.findUnique({
    where: { id: productId },
    select: { id: true, sku: true, name: true },
  });
  if (!product) {
    throw new Error("Product not found when allocating serial numbers");
  }

  const prefix = serialPrefixFromSku(product.sku, product.id);
  const likePattern = `${prefix}-%`;
  const trailingIntRegex = `^${escapeRegex(prefix)}-([0-9]+)$`;
  const key = `SERIAL:${prefix}`;
  const floor = Number.isInteger(minSeed) && minSeed > 0 ? minSeed : 0;

  const seedSql = Prisma.sql`
    SELECT GREATEST(
      ${floor},
      COALESCE((
        SELECT MAX((substring("unit_code" FROM ${trailingIntRegex}))::int)
        FROM "inventory_units"
        WHERE "unit_code" LIKE ${likePattern}
          AND "unit_code" ~ ${trailingIntRegex}
      ), 0),
      COALESCE((
        SELECT MAX((substring(sn FROM ${trailingIntRegex}))::int)
        FROM "InboundLineItem", LATERAL unnest("serialNumbers") AS sn
        WHERE sn LIKE ${likePattern}
          AND sn ~ ${trailingIntRegex}
      ), 0)
    )::int
  `;

  // pad = 0 emits bare integers ("1", "2", ... "10") matching `{CAT}-{SKU}-{N}` (C20-2282-1).
  const nums = await nextSequenceBlock(tx, key, 0, seedSql, count);
  const codes = nums.map((n) => `${prefix}-${n}`);
  log.info("allocated Zoho-style serial numbers", { productId, prefix, count, first: codes[0], last: codes[codes.length - 1] });
  return codes;
}

export interface PreGenLineInput {
  id: string;
  productId: string | null;
  quantity: number;
  serialNumbers?: string[];
}

/**
 * Pre-generate `EXPECTED` InventoryUnit rows (`{CAT}-{SKU}-{N}`) when a vendor invoice is saved
 * on `1 Inward` BEFORE physical arrival. Stock counts remain 0 until arrival scan & bin putaway.
 *
 * Only Bicycle ("Cycles") lines generate serial barcodes; Spares/Accessories stay qty-only.
 */
export async function preGenerateShipmentSerialUnits(
  tx: Db,
  params: {
    shipmentId: string;
    warehouseId: string;
    fallbackCategoryId?: string | null;
    lines: PreGenLineInput[];
  }
): Promise<{ totalGenerated: number; serialsByLineId: Record<string, string[]> }> {
  let totalGenerated = 0;
  const serialsByLineId: Record<string, string[]> = {};

  for (const line of params.lines) {
    if (!line.productId || line.quantity <= 0) continue;
    const isCycle = await isProductBicycleCycle(tx, line.productId, params.fallbackCategoryId);
    if (!isCycle) continue;

    // Avoid duplicating units if pre-generation runs again for the same line.
    const existingCount = await tx.inventoryUnit.count({
      where: { inboundLineItemId: line.id },
    });
    if (existingCount > 0) {
      const existing = await tx.inventoryUnit.findMany({
        where: { inboundLineItemId: line.id },
        select: { unitCode: true },
        orderBy: { unitCode: "asc" },
      });
      serialsByLineId[line.id] = existing.map((u) => u.unitCode);
      continue;
    }

    const desiredCodes =
      line.serialNumbers && line.serialNumbers.length === line.quantity
        ? line.serialNumbers
        : await allocateProductSerialCodes(tx, line.productId, line.quantity);

    await tx.inventoryUnit.createMany({
      data: desiredCodes.map((unitCode) => ({
        unitCode,
        productId: line.productId!,
        warehouseId: params.warehouseId,
        binId: null,
        status: "EXPECTED" as const,
        nonAssemblable: false,
        inboundShipmentId: params.shipmentId,
        inboundLineItemId: line.id,
      })),
    });

    await tx.inboundLineItem.update({
      where: { id: line.id },
      data: {
        isSerialized: true,
        serialNumbers: desiredCodes,
      },
    });

    serialsByLineId[line.id] = desiredCodes;
    totalGenerated += desiredCodes.length;
  }

  return { totalGenerated, serialsByLineId };
}

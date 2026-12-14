import { Prisma } from "@prisma/client";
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
  "goggle",
  "packing",
];

const NUMERIC_WHEEL_SIZE_REGEX = /^(10|12|14|16|18|20|22|24|26|27\.5|28|29|700c?)(t|"|'|-|\s|$)/i;
const CYCLE_SKU_REGEX = /^C(10|12|14|16|18|20|22|24|26|27\.5|275|28|29)/i;
export const NON_CYCLE_SKU_PREFIX_REGEX = /^(SPR|ACC|SVC|TOY|GOG|PKG|PART|SPARE|LAB|SER)-/i;

export const STORE_PURCHASE_EQUIPMENT_CATEGORY_NAME = "Store Purchase Equipment";
export type TrackingType = "SERIALIZED" | "QUANTITY_ONLY" | "NON_STOCK";

export function isNonStockCategoryName(name: string | null | undefined): boolean {
  const n = (name ?? "").trim().toLowerCase();
  if (!n) return false;
  return n === STORE_PURCHASE_EQUIPMENT_CATEGORY_NAME.toLowerCase();
}

export function isNonCycleSkuPrefix(sku: string | null | undefined): boolean {
  const clean = (sku ?? "").trim();
  return Boolean(clean && NON_CYCLE_SKU_PREFIX_REGEX.test(clean));
}

export function isQuantityOnlyCategoryName(name: string | null | undefined): boolean {
  const n = (name ?? "").trim().toLowerCase();
  if (!n) return false;
  return NON_CYCLE_EXCLUDE_TOKENS.some((tok) => n.includes(tok));
}

export function isCycleHint(opts: { hsn?: string | null; sku?: string | null }): boolean {
  const sku = (opts.sku ?? "").trim();
  if (isNonCycleSkuPrefix(sku)) return false;
  const hsn = (opts.hsn ?? "").trim();
  if (hsn.startsWith("8712")) return true;
  return Boolean(sku && CYCLE_SKU_REGEX.test(sku));
}

export interface CategoryTreeNode {
  id: string;
  name: string;
  parentId: string | null;
}

/**
 * Build fast in-memory cycle & quantity-only classifiers from all `Category` rows fetched in
 * one query, avoiding per-line recursive `category.findUnique` loops on multi-line invoices.
 */
export function buildCategoryTrackingClassifier(categories: CategoryTreeNode[]) {
  const byId = new Map(categories.map((c) => [c.id, c]));

  const inspect = (
    categoryId: string | null | undefined
  ): { isCycle: boolean; isQuantityOnly: boolean; isNonStock: boolean } => {
    let cursor = categoryId ?? null;
    for (let depth = 0; depth < 6 && cursor; depth++) {
      const cat = byId.get(cursor);
      if (!cat) return { isCycle: false, isQuantityOnly: false, isNonStock: false };
      if (isNonStockCategoryName(cat.name)) {
        return { isCycle: false, isQuantityOnly: true, isNonStock: true };
      }
      if (isQuantityOnlyCategoryName(cat.name)) {
        return { isCycle: false, isQuantityOnly: true, isNonStock: false };
      }
      if (isBicycleCategoryName(cat.name)) {
        return { isCycle: true, isQuantityOnly: false, isNonStock: false };
      }
      cursor = cat.parentId;
    }
    return { isCycle: false, isQuantityOnly: false, isNonStock: false };
  };

  return {
    isCycleCategory: (categoryId: string | null | undefined) => inspect(categoryId).isCycle,
    isQuantityOnlyCategory: (categoryId: string | null | undefined) => inspect(categoryId).isQuantityOnly,
    isNonStockCategory: (categoryId: string | null | undefined) => inspect(categoryId).isNonStock,
    classifyLine: (opts: {
      sku?: string | null;
      hsn?: string | null;
      categoryId?: string | null;
    }): {
      trackingType: TrackingType;
      isNonStock: boolean;
      isQuantityOnly: boolean;
      isCycle: boolean;
    } => {
      const catState = inspect(opts.categoryId);
      if (catState.isNonStock) {
        return {
          trackingType: "NON_STOCK",
          isNonStock: true,
          isQuantityOnly: true,
          isCycle: false,
        };
      }
      if (isNonCycleSkuPrefix(opts.sku) || catState.isQuantityOnly) {
        return {
          trackingType: "QUANTITY_ONLY",
          isNonStock: false,
          isQuantityOnly: true,
          isCycle: false,
        };
      }
      const isCycle = catState.isCycle || isCycleHint({ hsn: opts.hsn, sku: opts.sku });
      return {
        trackingType: isCycle ? "SERIALIZED" : "QUANTITY_ONLY",
        isNonStock: false,
        isQuantityOnly: false,
        isCycle,
      };
    },
  };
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
 * Return the highest trailing integer `N` ACTUALLY persisted locally for `{prefix}-{N}`
 * across `inventory_units` and `InboundLineItem.serialNumbers`.
 *
 * Deliberately ignores `counter` here so an aborted remote Zoho `POST /bills` call can never
 * inflate serial previews or skip numbers (e.g. jumping from -1..-2 to -5..-6 on retry).
 */
export async function getActualUsedMaxSerialNumber(db: Db, prefix: string): Promise<number> {
  const likePattern = `${prefix}-%`;
  const trailingIntRegex = `^${escapeRegex(prefix)}-([0-9]+)$`;

  const rows = await db.$queryRaw<Array<{ max_num: number | null }>>(Prisma.sql`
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
  `);

  return rows[0]?.max_num ?? 0;
}

export async function getLocalMaxSerialNumber(db: Db, prefix: string): Promise<number> {
  return getActualUsedMaxSerialNumber(db, prefix);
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

  // Atomically advance the counter past BOTH its previous value and the live max in
  // `inventory_units` / `InboundLineItem.serialNumbers` so stale counters never collide.
  const rows = await tx.$queryRaw<{ current: number }[]>(Prisma.sql`
    WITH seed AS (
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
      )::int AS max_used
    )
    INSERT INTO "counter" ("key", "current")
    SELECT ${key}, seed.max_used + ${count} FROM seed
    ON CONFLICT ("key") DO UPDATE
      SET "current" = GREATEST("counter"."current", (SELECT max_used FROM seed)) + ${count}
    RETURNING "current"
  `);

  const endNum = rows[0].current;
  const startNum = endNum - count + 1;
  const codes: string[] = [];
  for (let n = startNum; n <= endNum; n++) {
    codes.push(`${prefix}-${n}`);
  }
  log.info("allocated Zoho-style serial numbers", { productId, prefix, count, first: codes[0], last: codes[codes.length - 1] });
  return codes;
}

/**
 * Extract the highest numeric suffix `N` from existing Zakya batch numbers matching `{prefix}-B{N}`.
 */
export function maxBatchSuffixFromZoho(
  prefix: string,
  zohoBatches: Array<{ batch_number?: string }> | undefined | null
): number {
  if (!Array.isArray(zohoBatches) || zohoBatches.length === 0) return 0;
  const re = new RegExp(`^${escapeRegex(prefix)}-B([0-9]+)$`, "i");
  let max = 0;
  for (const b of zohoBatches) {
    const raw = typeof b?.batch_number === "string" ? b.batch_number.trim() : "";
    const m = re.exec(raw);
    if (m) {
      const n = Number.parseInt(m[1], 10);
      if (n > max) max = n;
    }
  }
  return max;
}

/**
 * Atomically allocate a unique internal batch number (`{PREFIX}-B{N}`, e.g. `SPR-9104-B1`)
 * for a batch-tracked purchase line, advancing past both the local `counter` and any existing
 * Zakya batches on the item.
 */
export async function allocateProductBatchCode(
  tx: Db,
  prefix: string,
  zohoBatches?: Array<{ batch_number?: string }> | null
): Promise<string> {
  const cleanPrefix = prefix.trim().toUpperCase().replace(/[^A-Z0-9-]/g, "") || "BATCH";
  const zohoMax = maxBatchSuffixFromZoho(cleanPrefix, zohoBatches);
  const key = `BATCH:${cleanPrefix}`;

  const rows = await tx.$queryRaw<{ current: number }[]>(Prisma.sql`
    INSERT INTO "counter" ("key", "current")
    VALUES (${key}, ${zohoMax + 1})
    ON CONFLICT ("key") DO UPDATE
      SET "current" = GREATEST("counter"."current", ${zohoMax}) + 1
    RETURNING "current"
  `);

  const seq = rows[0].current;
  return `${cleanPrefix}-B${seq}`;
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

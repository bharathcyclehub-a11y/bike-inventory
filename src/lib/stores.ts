import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logger";
import { serverCache } from "@/lib/server-cache";

const log = createLogger("stores-lib");

export interface StoreRef {
  id: string;
  code: string;
  name: string;
  /** Null until somebody enters it on /stores. P14 refuses an inter-store transfer without it. */
  gstin: string | null;
  stateCode: string | null;
}

/**
 * Store lookups, cached for the life of the module — NOT "request-scoped", whatever the
 * original wording said. See the note in src/lib/warehouses.ts: this is one long-lived
 * process under `next start` and a warm lambda on Vercel. Every route that creates or edits
 * a store calls `clearStoreCache()`; without it a new store stayed unknown to
 * `resolveStoreParam()` until the process recycled, and /api/analytics/dashboard?store=NEW
 * answered "unknown store". The Store half of what the StockLocation enum used
 * to answer for free; src/lib/warehouses.ts is the other half.
 *
 * Stores matter to ANALYTICS, not to stock: footfall is counted at the shop door, so
 * CountEvent, AgentHeartbeat and AnalyticsDevice point here while StockLevel points at a
 * warehouse. Getting that backwards is the single easiest mistake to make in this area.
 */
let cache: StoreRef[] | null = null;
let bccSeeded = false;

async function ensureBccStoreAndWarehouses(): Promise<void> {
  if (bccSeeded) return;
  bccSeeded = true;
  try {
    const existingBcc = await prisma.store.findFirst({
      where: { OR: [{ code: "BCC_STORE" }, { code: "BCC" }] },
      select: { id: true },
    });
    const bccStore =
      existingBcc ??
      (await prisma.store.create({
        data: { code: "BCC_STORE", name: "BCC Store", sortOrder: 20 },
        select: { id: true },
      }));

    await prisma.warehouse.upsert({
      where: { code: "BCC_FLOOR" },
      update: { name: "BCC Floor", sortOrder: 5, storeId: bccStore.id },
      create: {
        code: "BCC_FLOOR",
        name: "BCC Floor",
        kind: "FLOOR",
        sortOrder: 5,
        storeId: bccStore.id,
      },
    });
    await prisma.warehouse.upsert({
      where: { code: "BCC_WAREHOUSE" },
      update: { name: "BCC Warehouse", sortOrder: 10, storeId: bccStore.id },
      create: {
        code: "BCC_WAREHOUSE",
        name: "BCC Warehouse",
        kind: "GODOWN",
        sortOrder: 10,
        storeId: bccStore.id,
      },
    });
  } catch (err) {
    log.warn("ensureBccStoreAndWarehouses skipped", {
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

export async function listStores(): Promise<StoreRef[]> {
  if (cache) return cache;
  await ensureBccStoreAndWarehouses();
  cache = await prisma.store.findMany({
    where: { isActive: true },
    // gstin/stateCode for P14's transfer-document derivation, same reason as warehouses.ts.
    select: { id: true, code: true, name: true, gstin: true, stateCode: true },
    orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
  });
  log.debug("store set loaded", { count: cache.length });
  return cache;
}

export async function storeByCode(code: string): Promise<StoreRef | null> {
  const all = await listStores();
  const upper = code.toUpperCase();
  return (
    all.find((s) => s.code === upper) ??
    (upper === "BCH_STORE" ? all.find((s) => s.code === "BCH") : null) ??
    (upper === "BCC_STORE" ? all.find((s) => s.code === "BCC") : null) ??
    null
  );
}

export async function storeById(id: string): Promise<StoreRef | null> {
  const all = await listStores();
  return all.find((s) => s.id === id) ?? null;
}

/**
 * Resolve a `?store=` query parameter to a store.
 *
 * Accepts a code OR an id. Codes are what the old enum values were, so a bookmarked
 * `?store=BCH_STORE` keeps working — and a code is what the dashboard payload emits, so
 * round-tripping its own output must resolve.
 */
export async function resolveStoreParam(value: string): Promise<StoreRef | null> {
  const raw = value.trim();
  if (!raw) return null;
  const all = await listStores();
  return all.find((s) => s.id === raw) ?? all.find((s) => s.code === raw.toUpperCase()) ?? null;
}

export function clearStoreCache() {
  cache = null;
  serverCache.invalidatePrefix("stores:");
}

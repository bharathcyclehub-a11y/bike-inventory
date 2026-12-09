/**
 * Lightweight process-local TTL cache for hot, slow-changing server reads
 * (RBAC permissions, stores, warehouses, brands, categories).
 *
 * Uses `globalThis` so cached entries survive Next.js module reloads in dev and
 * share across routes in a single Node process (`next start`). Every writer
 * invalidates its prefix immediately on mutation, and short TTLs act as a
 * safety net.
 */

interface CacheEntry {
  value: unknown;
  expiresAt: number;
}

const globalForCache = globalThis as unknown as {
  __bchServerCache?: Map<string, CacheEntry>;
  __bchServerInflight?: Map<string, Promise<unknown>>;
};

const store = (globalForCache.__bchServerCache ??= new Map<string, CacheEntry>());
const inflight = (globalForCache.__bchServerInflight ??= new Map<string, Promise<unknown>>());

export const serverCache = {
  get<T>(key: string): T | undefined {
    const entry = store.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
      store.delete(key);
      return undefined;
    }
    return entry.value as T;
  },

  set<T>(key: string, value: T, ttlMs: number): T {
    store.set(key, { value, expiresAt: Date.now() + ttlMs });
    return value;
  },

  async getOrSet<T>(key: string, ttlMs: number, loader: () => Promise<T>): Promise<T> {
    const hit = this.get<T>(key);
    if (hit !== undefined) return hit;

    const existing = inflight.get(key) as Promise<T> | undefined;
    if (existing) return existing;

    const promise = loader()
      .then((val) => {
        this.set(key, val, ttlMs);
        return val;
      })
      .finally(() => {
        inflight.delete(key);
      });

    inflight.set(key, promise);
    return promise;
  },

  invalidate(key: string): void {
    store.delete(key);
  },

  invalidatePrefix(prefix: string): void {
    for (const k of store.keys()) {
      if (k.startsWith(prefix)) store.delete(k);
    }
  },
};

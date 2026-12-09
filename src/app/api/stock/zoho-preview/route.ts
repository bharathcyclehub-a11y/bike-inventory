export const dynamic = "force-dynamic";
export const maxDuration = 60;

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { userCan } from "@/lib/rbac";
import { getInventory } from "@/lib/integrations";
import type { ZohoItem } from "@/lib/integrations/inventory";
import { getTodayIST } from "@/lib/services/timezone";
import { DEFAULT_BRAND, PLACEHOLDER_CATEGORY } from "@/lib/import-placeholders";
import { createLogger } from "@/lib/logger";

const log = createLogger("stock:zoho-preview");

const ZOHO_ITEMS_CACHE_KEY = "zoho_inventory_items_cache_v1";
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

interface CachedZohoCatalog {
  cachedAt: string;
  lastModifiedCursor: string | null;
  items: ZohoItem[];
}

export interface StockPreviewItem {
  zohoId: string;
  name: string;
  sku?: string;
  brandName: string;
  brandStatus: "existing" | "new";
  categoryName: string;
  categoryId?: string;
  categoryStatus: "existing" | "new";
  status: "new" | "update";
  zohoStatus: "active" | "inactive";
  costPrice?: number;
  sellingPrice: number;
  gstRate: number;
  hsnCode?: string;
  stockOnHand: number;
  modifiedDate?: string;
}

export interface ProductDateWindow {
  mode: "preset" | "custom" | "all";
  from: string;
  to: string;
  days?: number;
}

function parseIsoDateUtcMs(dateStr: string, label: string): number {
  if (!DATE_RE.test(dateStr)) {
    throw new Error(`${label} must be YYYY-MM-DD (received "${dateStr}")`);
  }
  const [y, m, d] = dateStr.split("-").map(Number);
  const ms = Date.UTC(y, m - 1, d);
  if (new Date(ms).toISOString().slice(0, 10) !== dateStr) {
    throw new Error(`${label} is not a valid calendar date ("${dateStr}")`);
  }
  return ms;
}

function formatUtcMsToDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Resolves a product sync date window WITHOUT the April-1st financial-year clamp
 * (unlike bills, product catalogs legitimately span 6 months, 1 year, or multi-year history).
 */
function resolveProductWindow(
  params: { mode?: string | null; days?: string | null; from?: string | null; to?: string | null },
  todayIST: string
): ProductDateWindow {
  const todayMs = parseIsoDateUtcMs(todayIST, "Today");

  if (params.mode === "all" || params.days === "all") {
    return { mode: "all", from: "ALL", to: todayIST };
  }

  if (params.mode === "custom" || params.from) {
    const fromStr = (params.from || "").trim();
    const toStr = (params.to || todayIST).trim();
    if (!fromStr) {
      throw new Error("Please select a From date for the custom range.");
    }
    const fromMs = parseIsoDateUtcMs(fromStr, "From date");
    const rawToMs = parseIsoDateUtcMs(toStr, "To date");
    const toMs = rawToMs > todayMs ? todayMs : rawToMs;

    if (fromMs > toMs) {
      throw new Error(
        `From date (${formatUtcMsToDate(fromMs)}) cannot be after To date (${formatUtcMsToDate(toMs)}).`
      );
    }

    return {
      mode: "custom",
      from: formatUtcMsToDate(fromMs),
      to: formatUtcMsToDate(toMs),
    };
  }

  const parsedDays = params.days ? parseInt(params.days, 10) : 7;
  const days = Number.isFinite(parsedDays) && parsedDays > 0 ? Math.min(parsedDays, 3650) : 7;
  const fromMs = todayMs - (days - 1) * DAY_MS;

  return {
    mode: "preset",
    from: formatUtcMsToDate(fromMs),
    to: todayIST,
    days,
  };
}

function computeMaxModifiedCursor(items: ZohoItem[]): string | null {
  let maxCursor: string | null = null;
  let maxEpoch = 0;

  for (const item of items) {
    const raw = item.last_modified_time || item.created_time;
    if (!raw) continue;
    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed) && parsed > maxEpoch) {
      maxEpoch = parsed;
      maxCursor = raw;
    } else if (Number.isNaN(parsed) && (!maxCursor || raw > maxCursor)) {
      maxCursor = raw;
    }
  }
  return maxCursor;
}

async function readCatalogCache(): Promise<CachedZohoCatalog | null> {
  const row = await prisma.appSetting.findUnique({
    where: { key: ZOHO_ITEMS_CACHE_KEY },
    select: { value: true },
  });
  if (!row?.value) return null;
  try {
    const parsed = JSON.parse(row.value) as CachedZohoCatalog;
    if (Array.isArray(parsed.items)) {
      return parsed;
    }
  } catch {
    log.warn("corrupted zoho_inventory_items_cache_v1 — ignoring");
  }
  return null;
}

async function writeCatalogCache(catalog: CachedZohoCatalog): Promise<void> {
  await prisma.appSetting.upsert({
    where: { key: ZOHO_ITEMS_CACHE_KEY },
    update: { value: JSON.stringify(catalog) },
    create: { key: ZOHO_ITEMS_CACHE_KEY, value: JSON.stringify(catalog) },
  });
}

/**
 * Loads Zoho active items using a 2-layer strategy to protect Zoho API quota:
 *  - "cache" (default): Serves directly from PostgreSQL cache (0 Zoho API calls) if available;
 *                       populates cache once if empty.
 *  - "delta": Fetches only items modified since `lastModifiedCursor` (typically 1 Zoho API call)
 *             and merges into the cached catalog.
 *  - "full": Re-fetches all active items from Zoho Inventory and refreshes the cache.
 */
async function getZohoActiveCatalog(requestedSyncMode: "cache" | "delta" | "full"): Promise<{
  items: ZohoItem[];
  source: "cache" | "delta" | "full";
  cachedAt: string;
  apiCallsMade: number;
  deltaUpdatedCount: number;
}> {
  const existingCache = await readCatalogCache();

  // 1. Default zero-API-load path when cache is populated
  if (requestedSyncMode === "cache" && existingCache && existingCache.items.length > 0) {
    return {
      items: existingCache.items,
      source: "cache",
      cachedAt: existingCache.cachedAt,
      apiCallsMade: 0,
      deltaUpdatedCount: 0,
    };
  }

  // Need to talk to Zoho Inventory (either initial populate, delta sync, or full rebuild)
  const zoho = await getInventory();
  if (!zoho) {
    // If Zoho is temporarily unavailable during delta check but we have cache, degrade gracefully only if not explicit full
    if (existingCache && existingCache.items.length > 0 && requestedSyncMode !== "full") {
      return {
        items: existingCache.items,
        source: "cache",
        cachedAt: existingCache.cachedAt,
        apiCallsMade: 0,
        deltaUpdatedCount: 0,
      };
    }
    throw new Error(
      "Zoho Inventory is not connected. Connect it in Settings > Integrations, then try again."
    );
  }

  // 2. Incremental Delta Sync (1 API call for recently modified items)
  if (
    requestedSyncMode === "delta" &&
    existingCache &&
    existingCache.items.length > 0 &&
    existingCache.lastModifiedCursor
  ) {
    try {
      const deltaItems = await zoho.listItems(1, "Status.All", existingCache.lastModifiedCursor);
      const changedRows = deltaItems.items || [];
      let apiCallsMade = 1;

      // If more than 200 items changed since cursor, paginate remaining delta pages sequentially
      let page = 2;
      let hasMore = Boolean(deltaItems.page_context?.has_more_page);
      while (hasMore && page <= 15) {
        const nextRes = await zoho.listItems(page, "Status.All", existingCache.lastModifiedCursor);
        changedRows.push(...(nextRes.items || []));
        apiCallsMade++;
        hasMore = Boolean(nextRes.page_context?.has_more_page);
        page++;
      }

      const byId = new Map<string, ZohoItem>();
      for (const item of existingCache.items) {
        if (item.item_id) byId.set(item.item_id, item);
      }

      for (const changed of changedRows) {
        if (!changed.item_id) continue;
        if (changed.status?.toLowerCase() === "active") {
          byId.set(changed.item_id, changed);
        } else {
          // Item was deactivated in Zoho -> remove from active cache
          byId.delete(changed.item_id);
        }
      }

      const mergedItems = Array.from(byId.values());
      const nowIso = new Date().toISOString();
      const nextCursor = computeMaxModifiedCursor(mergedItems) || existingCache.lastModifiedCursor;

      await writeCatalogCache({
        cachedAt: nowIso,
        lastModifiedCursor: nextCursor,
        items: mergedItems,
      });

      log.info("zoho stock catalog delta-synced", {
        changedRows: changedRows.length,
        totalActive: mergedItems.length,
        apiCallsMade,
      });

      return {
        items: mergedItems,
        source: "delta",
        cachedAt: nowIso,
        apiCallsMade,
        deltaUpdatedCount: changedRows.length,
      };
    } catch (deltaErr) {
      log.warn("delta sync with last_modified_time failed, falling back to full pull", {
        message: deltaErr instanceof Error ? deltaErr.message : String(deltaErr),
      });
    }
  }

  // 3. Initial Populate or Full Rebuild
  const freshItems = await zoho.listAllActiveItems();
  const approxPages = Math.max(1, Math.ceil(freshItems.length / 200));
  const nowIso = new Date().toISOString();
  const cursor = computeMaxModifiedCursor(freshItems);

  await writeCatalogCache({
    cachedAt: nowIso,
    lastModifiedCursor: cursor,
    items: freshItems,
  });

  log.info("zoho stock catalog full cache saved", {
    totalActive: freshItems.length,
    approxPages,
  });

  return {
    items: freshItems,
    source: "full",
    cachedAt: nowIso,
    apiCallsMade: approxPages,
    deltaUpdatedCount: freshItems.length,
  };
}

/**
 * GET /api/stock/zoho-preview — WRITES NO PRODUCT ROWS (only maintains catalog cache).
 *
 * Supports:
 * - `?metaOnly=1`: Returns current cache status with 0 Zoho API calls.
 * - `?days=3|7|30|180|365` or `?mode=all` or `?mode=custom&from=YYYY-MM-DD&to=YYYY-MM-DD`
 * - `?syncMode=cache|delta|full` (defaults to `cache` so switching date windows uses 0 Zoho API calls).
 */
export async function GET(req: NextRequest) {
  try {
    const authUser = await requireFeature("stock", "fetch");
    const canSeeCost = await userCan(authUser.id, "cost_price", "view");

    const { searchParams } = new URL(req.url);

    // Lightweight cache metadata check when modal opens (0 Zoho API calls)
    if (searchParams.get("metaOnly") === "1") {
      const existing = await readCatalogCache();
      return successResponse({
        cache: {
          hasCache: Boolean(existing && existing.items.length > 0),
          cachedCatalogTotal: existing?.items.length ?? 0,
          cachedAt: existing?.cachedAt ?? null,
        },
      });
    }

    const lookupQuery = (searchParams.get("lookup") || "").trim();

    // Direct Zoho Lookup across ALL statuses (Active + Inactive) for a specific SKU or item name
    if (lookupQuery) {
      const zoho = await getInventory();
      if (!zoho) {
        return errorResponse(
          "Zoho Inventory is not connected. Connect it in Settings > Integrations, then try again.",
          503
        );
      }

      const [searchRes, localProducts, localBrands, localCategories, existingCache] =
        await Promise.all([
          zoho.searchItems(lookupQuery),
          prisma.product.findMany({
            select: { id: true, sku: true, zohoItemId: true, name: true },
          }),
          prisma.brand.findMany({
            select: { id: true, name: true, zohoBrandId: true },
          }),
          prisma.category.findMany({
            select: { id: true, name: true, zohoCategoryId: true },
          }),
          readCatalogCache(),
        ]);

      // If any newly-created ACTIVE item came back that wasn't in our local cache yet, merge it in
      if (existingCache && searchRes.items.some((i) => i.status?.toLowerCase() === "active")) {
        const byId = new Map(existingCache.items.map((i) => [i.item_id, i]));
        let changed = false;
        for (const row of searchRes.items) {
          if (row.item_id && row.status?.toLowerCase() === "active" && !byId.has(row.item_id)) {
            byId.set(row.item_id, row);
            changed = true;
          }
        }
        if (changed) {
          const merged = Array.from(byId.values());
          await writeCatalogCache({
            cachedAt: new Date().toISOString(),
            lastModifiedCursor:
              computeMaxModifiedCursor(merged) || existingCache.lastModifiedCursor,
            items: merged,
          });
        }
      }

      const productByZohoId = new Map(
        localProducts.filter((p) => p.zohoItemId).map((p) => [p.zohoItemId!, p])
      );
      const productBySku = new Map(
        localProducts.filter((p) => p.sku).map((p) => [p.sku.trim().toLowerCase(), p])
      );
      const brandByName = new Map(localBrands.map((b) => [b.name.trim().toLowerCase(), b]));
      const categoryByName = new Map(
        localCategories.map((c) => [c.name.trim().toLowerCase(), c])
      );
      const categoryByZohoId = new Map(
        localCategories.filter((c) => c.zohoCategoryId).map((c) => [c.zohoCategoryId!, c])
      );

      let newCount = 0;
      let updateCount = 0;
      const brandsToCreate = new Set<string>();
      const categoriesToCreate = new Set<string>();
      const items: StockPreviewItem[] = [];

      for (const item of searchRes.items) {
        const zohoId = item.item_id;
        if (!zohoId) continue;
        // Never surface inactive Zoho items in the app — only active SKUs are shown.
        if (item.status?.toLowerCase() !== "active") continue;

        const zohoStatus = "active" as const;
        const modDate = item.last_modified_time ? item.last_modified_time.slice(0, 10) : "";
        const crDate = item.created_time ? item.created_time.slice(0, 10) : "";
        const itemDate =
          modDate && crDate ? (modDate >= crDate ? modDate : crDate) : modDate || crDate;

        const sku = item.sku?.trim() || "";
        const name = (item.name ?? "").trim();

        const existingProduct =
          productByZohoId.get(zohoId) || (sku ? productBySku.get(sku.toLowerCase()) : undefined);
        const status: "new" | "update" = existingProduct ? "update" : "new";
        if (status === "new") newCount++;
        else updateCount++;

        const rawBrand = item.brand?.trim();
        const brandName = rawBrand || DEFAULT_BRAND;
        const brandKey = brandName.toLowerCase();
        const brandStatus: "existing" | "new" = brandByName.has(brandKey) ? "existing" : "new";
        if (brandStatus === "new") brandsToCreate.add(brandKey);

        const rawCatName = item.category_name?.trim();
        const categoryName = rawCatName || PLACEHOLDER_CATEGORY;
        const categoryId = item.category_id?.trim() || undefined;
        const catKey = categoryName.toLowerCase();
        const isExistingCategory =
          Boolean(categoryId && categoryByZohoId.has(categoryId)) || categoryByName.has(catKey);
        const categoryStatus: "existing" | "new" = isExistingCategory ? "existing" : "new";
        if (categoryStatus === "new") categoriesToCreate.add(catKey);

        const taxPrefs = (
          item as { item_tax_preferences?: Array<{ tax_percentage?: number }> }
        ).item_tax_preferences;
        const prefGst = Array.isArray(taxPrefs)
          ? taxPrefs.find((t) => typeof t.tax_percentage === "number" && t.tax_percentage > 0)
              ?.tax_percentage
          : undefined;

        items.push({
          zohoId,
          name,
          sku: sku || undefined,
          brandName,
          brandStatus,
          categoryName,
          categoryId,
          categoryStatus,
          status,
          zohoStatus,
          ...(canSeeCost ? { costPrice: item.purchase_rate ?? 0 } : {}),
          sellingPrice: item.rate ?? 0,
          gstRate: (item.tax_percentage && item.tax_percentage > 0 ? item.tax_percentage : prefGst) ?? 18,
          hsnCode: item.hsn_or_sac?.trim() || undefined,
          stockOnHand: item.stock_on_hand ?? 0,
          modifiedDate: itemDate || undefined,
        });
      }

      return successResponse({
        lookupQuery,
        counts: {
          total: items.length,
          new: newCount,
          update: updateCount,
          brandsToCreate: brandsToCreate.size,
          categoriesToCreate: categoriesToCreate.size,
        },
        items,
      });
    }

    let window: ProductDateWindow;
    try {
      window = resolveProductWindow(
        {
          mode: searchParams.get("mode"),
          days: searchParams.get("days"),
          from: searchParams.get("from"),
          to: searchParams.get("to"),
        },
        getTodayIST()
      );
    } catch (validationErr) {
      return errorResponse(
        validationErr instanceof Error ? validationErr.message : "Invalid date range",
        400
      );
    }

    const rawSyncMode = searchParams.get("syncMode");
    const syncMode: "cache" | "delta" | "full" =
      rawSyncMode === "delta" || rawSyncMode === "full" ? rawSyncMode : "cache";

    let catalogResult: Awaited<ReturnType<typeof getZohoActiveCatalog>>;
    try {
      catalogResult = await getZohoActiveCatalog(syncMode);
    } catch (connErr) {
      const msg = connErr instanceof Error ? connErr.message : "Zoho Inventory unavailable";
      return errorResponse(msg, msg.includes("not connected") ? 503 : 502);
    }

    const [localProducts, localBrands, localCategories] = await Promise.all([
      prisma.product.findMany({
        select: { id: true, sku: true, zohoItemId: true, name: true },
      }),
      prisma.brand.findMany({
        select: { id: true, name: true, zohoBrandId: true },
      }),
      prisma.category.findMany({
        select: { id: true, name: true, zohoCategoryId: true },
      }),
    ]);

    const productByZohoId = new Map(
      localProducts.filter((p) => p.zohoItemId).map((p) => [p.zohoItemId!, p])
    );
    const productBySku = new Map(
      localProducts.filter((p) => p.sku).map((p) => [p.sku.trim().toLowerCase(), p])
    );
    const brandByName = new Map(localBrands.map((b) => [b.name.trim().toLowerCase(), b]));
    const categoryByName = new Map(localCategories.map((c) => [c.name.trim().toLowerCase(), c]));
    const categoryByZohoId = new Map(
      localCategories.filter((c) => c.zohoCategoryId).map((c) => [c.zohoCategoryId!, c])
    );

    let newCount = 0;
    let updateCount = 0;
    const brandsToCreate = new Set<string>();
    const categoriesToCreate = new Set<string>();
    const items: StockPreviewItem[] = [];

    for (const item of catalogResult.items) {
      if (item.status?.toLowerCase() !== "active") continue;

      const modDate = item.last_modified_time ? item.last_modified_time.slice(0, 10) : "";
      const crDate = item.created_time ? item.created_time.slice(0, 10) : "";
      const itemDate =
        modDate && crDate ? (modDate >= crDate ? modDate : crDate) : modDate || crDate;

      if (window.mode !== "all") {
        if (!itemDate) continue;
        if (itemDate < window.from || itemDate > window.to) continue;
      }

      const zohoId = item.item_id;
      if (!zohoId) continue;

      const sku = item.sku?.trim() || "";
      const name = (item.name ?? "").trim();

      const existingProduct =
        productByZohoId.get(zohoId) || (sku ? productBySku.get(sku.toLowerCase()) : undefined);
      const status: "new" | "update" = existingProduct ? "update" : "new";

      if (status === "new") newCount++;
      else updateCount++;

      const rawBrand = item.brand?.trim();
      const brandName = rawBrand || DEFAULT_BRAND;
      const brandKey = brandName.toLowerCase();
      const brandStatus: "existing" | "new" = brandByName.has(brandKey) ? "existing" : "new";
      if (brandStatus === "new") brandsToCreate.add(brandKey);

      const rawCatName = item.category_name?.trim();
      const categoryName = rawCatName || PLACEHOLDER_CATEGORY;
      const categoryId = item.category_id?.trim() || undefined;
      const catKey = categoryName.toLowerCase();
      const isExistingCategory =
        Boolean(categoryId && categoryByZohoId.has(categoryId)) || categoryByName.has(catKey);
      const categoryStatus: "existing" | "new" = isExistingCategory ? "existing" : "new";
      if (categoryStatus === "new") categoriesToCreate.add(catKey);

      const taxPrefs = (
        item as { item_tax_preferences?: Array<{ tax_percentage?: number }> }
      ).item_tax_preferences;
      const prefGst = Array.isArray(taxPrefs)
        ? taxPrefs.find((t) => typeof t.tax_percentage === "number" && t.tax_percentage > 0)
            ?.tax_percentage
        : undefined;

      items.push({
        zohoId,
        name,
        sku: sku || undefined,
        brandName,
        brandStatus,
        categoryName,
        categoryId,
        categoryStatus,
        status,
        zohoStatus: "active",
        ...(canSeeCost ? { costPrice: item.purchase_rate ?? 0 } : {}),
        sellingPrice: item.rate ?? 0,
        gstRate: (item.tax_percentage && item.tax_percentage > 0 ? item.tax_percentage : prefGst) ?? 18,
        hsnCode: item.hsn_or_sac?.trim() || undefined,
        stockOnHand: item.stock_on_hand ?? 0,
        modifiedDate: itemDate || undefined,
      });
    }

    log.info("stock preview built", {
      total: items.length,
      new: newCount,
      update: updateCount,
      cacheSource: catalogResult.source,
      apiCallsMade: catalogResult.apiCallsMade,
      window,
    });

    return successResponse({
      window,
      cache: {
        source: catalogResult.source,
        cachedCatalogTotal: catalogResult.items.length,
        cachedAt: catalogResult.cachedAt,
        apiCallsMade: catalogResult.apiCallsMade,
        deltaUpdatedCount: catalogResult.deltaUpdatedCount,
      },
      counts: {
        total: items.length,
        new: newCount,
        update: updateCount,
        brandsToCreate: brandsToCreate.size,
        categoriesToCreate: categoriesToCreate.size,
      },
      items,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("stock preview failed", {
      message: error instanceof Error ? error.message : String(error),
    });
    return errorResponse(
      error instanceof Error ? error.message : "Failed to preview Zoho stock items",
      500
    );
  }
}

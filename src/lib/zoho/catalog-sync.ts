import { ProductCondition, ProductStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { getZakya, getInventory } from "@/lib/integrations";
import type { ZohoItem } from "@/lib/integrations/inventory";
import { DEFAULT_BRAND, PLACEHOLDER_CATEGORY } from "@/lib/import-placeholders";
import { createLogger } from "@/lib/logger";
import { parseProductFingerprint } from "@/lib/invoice-extraction/product-fingerprint";

const log = createLogger("zoho:catalog-sync");

export const ZOHO_CATALOG_SYNC_STATE_KEY = "zoho_catalog_sync_state_v1";
const LEGACY_ZOHO_ITEMS_CACHE_KEY = "zoho_inventory_items_cache_v1";

export type ZohoSyncIssueKind =
  | "MISSING_SKU_IN_ZOHO"
  | "DUPLICATE_SKU_CONFLICT"
  | "INACTIVE_WITH_LOCAL_STOCK";

export interface ZohoCatalogSyncIssue {
  kind: ZohoSyncIssueKind;
  zohoItemId: string;
  zohoName: string;
  zohoSku: string | null;
  opsSku: string;
  detail: string;
}

export interface ZohoCatalogSyncState {
  lastSyncedAt: string | null;
  lastFullSyncedAt: string | null;
  lastModifiedCursor: string | null;
  provider: "ZAKYA_POS" | "ZOHO_INVENTORY" | null;
  zohoActiveCount: number;
  opsActiveCount: number;
  lastRunCreated: number;
  lastRunUpdated: number;
  lastRunDeactivated: number;
  issuesCount: number;
  issues: ZohoCatalogSyncIssue[];
}

const EMPTY_STATE: ZohoCatalogSyncState = {
  lastSyncedAt: null,
  lastFullSyncedAt: null,
  lastModifiedCursor: null,
  provider: null,
  zohoActiveCount: 0,
  opsActiveCount: 0,
  lastRunCreated: 0,
  lastRunUpdated: 0,
  lastRunDeactivated: 0,
  issuesCount: 0,
  issues: [],
};

let inFlightSync: Promise<ZohoCatalogSyncState> | null = null;

function computeMaxCursor(items: ZohoItem[], previous: string | null): string | null {
  let best = previous;
  let bestMs = previous ? Date.parse(previous) || 0 : 0;
  for (const item of items) {
    const raw = item.last_modified_time || item.created_time;
    if (!raw) continue;
    const ms = Date.parse(raw);
    if (!Number.isNaN(ms) && ms > bestMs) {
      bestMs = ms;
      best = raw;
    } else if (Number.isNaN(ms) && (!best || raw > best)) {
      best = raw;
    }
  }
  return best;
}

function inferWheelCategoryId(
  itemName: string,
  categoryMapByLowerName: Map<string, string>,
  allCategories: Array<{ id: string; name: string }>
): string | null {
  const fp = parseProductFingerprint(itemName);
  if (fp.wheelSize) {
    const size = fp.wheelSize.toLowerCase();
    const exact = categoryMapByLowerName.get(size);
    if (exact) return exact;
    const prefix = allCategories.find((c) =>
      new RegExp(`^${size.replace(".", "\\.")}(\\s|t|"|'|-|$)`, "i").test(c.name.trim())
    );
    if (prefix) return prefix.id;
  }
  return null;
}

export async function getZohoCatalogSyncState(): Promise<ZohoCatalogSyncState> {
  const [stateRow, opsActiveCount, unlinkedCount] = await Promise.all([
    prisma.appSetting.findUnique({
      where: { key: ZOHO_CATALOG_SYNC_STATE_KEY },
      select: { value: true },
    }),
    prisma.product.count({ where: { status: "ACTIVE" } }),
    prisma.product.count({ where: { status: "ACTIVE", zohoItemId: null } }),
  ]);

  if (!stateRow?.value) {
    return {
      ...EMPTY_STATE,
      opsActiveCount,
    };
  }

  try {
    const parsed = JSON.parse(stateRow.value) as Partial<ZohoCatalogSyncState>;
    const issues = Array.isArray(parsed.issues) ? parsed.issues : [];
    return {
      ...EMPTY_STATE,
      ...parsed,
      opsActiveCount,
      issuesCount: parsed.issuesCount ?? issues.length + unlinkedCount,
      issues,
    };
  } catch {
    return { ...EMPTY_STATE, opsActiveCount };
  }
}

/**
 * Syncs Zoho / Zakya catalog items directly into BCH OPS `Product` table so all invoice
 * matching and product searches run 100% locally in milliseconds without querying Zoho,
 * while surfacing any Zoho SKU/status discrepancies in `issues`.
 */
export async function syncZohoCatalogToOps(options?: {
  mode?: "delta" | "full";
}): Promise<ZohoCatalogSyncState> {
  if (inFlightSync) return inFlightSync;

  inFlightSync = (async () => {
    const prev = await getZohoCatalogSyncState();
    const zakya = await getZakya().catch(() => null);
    const inv = zakya ? null : await getInventory().catch(() => null);
    const client = zakya ?? inv;
    const provider: "ZAKYA_POS" | "ZOHO_INVENTORY" | null = zakya
      ? "ZAKYA_POS"
      : inv
        ? "ZOHO_INVENTORY"
        : null;

    if (!client || !provider) {
      throw new Error(
        "Neither Zakya POS nor Zoho Inventory is connected. Connect under Settings → Integrations."
      );
    }

    // Use full sync when requested, when never full-synced before, or when local OPS has very few products
    const localTotal = await prisma.product.count();
    const effectiveMode: "delta" | "full" =
      options?.mode === "full" || !prev.lastFullSyncedAt || !prev.lastModifiedCursor || localTotal < 100
        ? "full"
        : "delta";

    let zohoItems: ZohoItem[] = [];
    if (effectiveMode === "delta" && prev.lastModifiedCursor) {
      const firstPage = await client.listItems(1, "Status.All", prev.lastModifiedCursor);
      zohoItems.push(...(firstPage.items || []));
      let page = 2;
      let hasMore = Boolean(firstPage.page_context?.has_more_page);
      while (hasMore && page <= 25) {
        const nextPage = await client.listItems(page, "Status.All", prev.lastModifiedCursor);
        zohoItems.push(...(nextPage.items || []));
        hasMore = Boolean(nextPage.page_context?.has_more_page);
        page++;
      }
    } else {
      zohoItems = await client.listAllActiveItems();
    }

    const nowIso = new Date().toISOString();

    if (zohoItems.length === 0 && effectiveMode === "delta") {
      const opsActiveCount = await prisma.product.count({ where: { status: "ACTIVE" } });
      const unchanged: ZohoCatalogSyncState = {
        ...prev,
        lastSyncedAt: nowIso,
        provider,
        opsActiveCount,
        lastRunCreated: 0,
        lastRunUpdated: 0,
        lastRunDeactivated: 0,
      };
      await prisma.appSetting.upsert({
        where: { key: ZOHO_CATALOG_SYNC_STATE_KEY },
        create: { key: ZOHO_CATALOG_SYNC_STATE_KEY, value: JSON.stringify(unchanged) },
        update: { value: JSON.stringify(unchanged) },
      });
      return unchanged;
    }

    // Load local catalog, brands, and categories in parallel
    const [existingProducts, existingBrands, existingCategories] = await Promise.all([
      prisma.product.findMany({
        select: {
          id: true,
          sku: true,
          name: true,
          zohoItemId: true,
          status: true,
          currentStock: true,
          costPrice: true,
          sellingPrice: true,
          gstRate: true,
          hsnCode: true,
          brandId: true,
          categoryId: true,
        },
      }),
      prisma.brand.findMany({ select: { id: true, name: true, zohoBrandId: true } }),
      prisma.category.findMany({ select: { id: true, name: true, zohoCategoryId: true } }),
    ]);

    const brandByLower = new Map<string, string>();
    for (const b of existingBrands) brandByLower.set(b.name.trim().toLowerCase(), b.id);

    const categoryByLower = new Map<string, string>();
    const categoryByZohoId = new Map<string, string>();
    for (const c of existingCategories) {
      categoryByLower.set(c.name.trim().toLowerCase(), c.id);
      if (c.zohoCategoryId) categoryByZohoId.set(c.zohoCategoryId, c.id);
    }

    // Ensure any missing brands & categories exist first (typically 0–5 rows)
    const missingBrands = new Set<string>();
    for (const item of zohoItems) {
      if (effectiveMode === "full" && (item.status || "active").toLowerCase() !== "active") continue;
      const bName = (item.brand?.trim() || DEFAULT_BRAND).trim();
      if (!brandByLower.has(bName.toLowerCase())) missingBrands.add(bName);
    }
    for (const bName of missingBrands) {
      const created = await prisma.brand.create({
        data: { name: bName, isActive: true, leadDays: 7 },
        select: { id: true },
      });
      brandByLower.set(bName.toLowerCase(), created.id);
    }

    const missingCategories = new Map<string, { name: string; zohoCategoryId: string | null }>();
    for (const item of zohoItems) {
      if (effectiveMode === "full" && (item.status || "active").toLowerCase() !== "active") continue;
      const zCatId = item.category_id?.trim() || null;
      const cName = item.category_name?.trim() || "";
      if (zCatId && categoryByZohoId.has(zCatId)) continue;
      if (cName && categoryByLower.has(cName.toLowerCase())) continue;
      if (!cName) {
        const inferred = inferWheelCategoryId(item.name || "", categoryByLower, existingCategories);
        if (inferred) continue;
      }
      const finalCatName = cName || PLACEHOLDER_CATEGORY;
      const key = finalCatName.toLowerCase();
      if (!categoryByLower.has(key) && !missingCategories.has(key)) {
        missingCategories.set(key, { name: finalCatName, zohoCategoryId: zCatId });
      }
    }
    for (const [key, cat] of missingCategories.entries()) {
      const created = await prisma.category.create({
        data: {
          name: cat.name,
          zohoCategoryId: cat.zohoCategoryId && !categoryByZohoId.has(cat.zohoCategoryId) ? cat.zohoCategoryId : null,
          isActive: true,
        },
        select: { id: true },
      });
      categoryByLower.set(key, created.id);
      if (cat.zohoCategoryId) categoryByZohoId.set(cat.zohoCategoryId, created.id);
      existingCategories.push({ id: created.id, name: cat.name, zohoCategoryId: cat.zohoCategoryId });
    }

    const defaultBrandId = brandByLower.get(DEFAULT_BRAND.toLowerCase()) ?? Array.from(brandByLower.values())[0];
    const defaultCategoryId =
      categoryByLower.get(PLACEHOLDER_CATEGORY.toLowerCase()) ?? Array.from(categoryByLower.values())[0];

    const byZohoId = new Map(
      existingProducts.filter((p) => p.zohoItemId).map((p) => [p.zohoItemId!, p])
    );
    const bySkuLower = new Map(existingProducts.map((p) => [p.sku.trim().toLowerCase(), p]));

    const issues: ZohoCatalogSyncIssue[] =
      effectiveMode === "full" ? [] : [...prev.issues];
    const seenIssueKeys = new Set(issues.map((i) => `${i.kind}:${i.zohoItemId}`));
    const pushIssue = (issue: ZohoCatalogSyncIssue) => {
      const key = `${issue.kind}:${issue.zohoItemId}`;
      if (seenIssueKeys.has(key)) return;
      seenIssueKeys.add(key);
      issues.push(issue);
    };

    const toCreate: Array<{
      name: string;
      sku: string;
      zohoItemId: string;
      brandId: string;
      categoryId: string;
      status: ProductStatus;
      condition: ProductCondition;
      costPrice: number;
      sellingPrice: number;
      mrp: number;
      gstRate: number;
      hsnCode: string | null;
    }> = [];

    const toUpdate: Array<{
      id: string;
      data: {
        name?: string;
        sku?: string;
        zohoItemId?: string;
        status?: ProductStatus;
        costPrice?: number;
        sellingPrice?: number;
        mrp?: number;
        gstRate?: number;
        hsnCode?: string | null;
      };
    }> = [];

    let deactivatedCount = 0;

    for (const item of zohoItems) {
      const zohoId = item.item_id?.trim();
      const rawName = (item.name || "").trim();
      if (!zohoId || !rawName) continue;

      const isZohoActive = (item.status || "active").toLowerCase() === "active";
      const zohoSku = (item.sku || "").trim();
      const existing =
        byZohoId.get(zohoId) ?? (zohoSku ? bySkuLower.get(zohoSku.toLowerCase()) : undefined);

      if (!isZohoActive) {
        if (existing && existing.status === "ACTIVE") {
          if (existing.currentStock > 0) {
            pushIssue({
              kind: "INACTIVE_WITH_LOCAL_STOCK",
              zohoItemId: zohoId,
              zohoName: rawName,
              zohoSku: zohoSku || null,
              opsSku: existing.sku,
              detail: `Deactivated in Zoho while BCH OPS held ${existing.currentStock} in stock — hidden from active catalog.`,
            });
          }
          toUpdate.push({
            id: existing.id,
            data: {
              status: ProductStatus.INACTIVE,
              ...(existing.zohoItemId ? {} : { zohoItemId: zohoId }),
            },
          });
          deactivatedCount++;
        }
        continue;
      }

      const taxPrefs = (
        item as { item_tax_preferences?: Array<{ tax_percentage?: number }> }
      ).item_tax_preferences;
      const prefGst = Array.isArray(taxPrefs)
        ? taxPrefs.find((t) => typeof t.tax_percentage === "number" && t.tax_percentage > 0)
            ?.tax_percentage
        : undefined;
      const gstRate =
        (item.tax_percentage && item.tax_percentage > 0 ? item.tax_percentage : prefGst) ?? 12;
      const sellingPrice = typeof item.rate === "number" && Number.isFinite(item.rate) ? item.rate : 0;
      const costPrice =
        typeof item.purchase_rate === "number" && Number.isFinite(item.purchase_rate)
          ? item.purchase_rate
          : 0;
      const hsnCode = item.hsn_or_sac?.trim() || null;

      if (existing) {
        let nextSku: string | undefined = undefined;
        if (!zohoSku) {
          pushIssue({
            kind: "MISSING_SKU_IN_ZOHO",
            zohoItemId: zohoId,
            zohoName: rawName,
            zohoSku: null,
            opsSku: existing.sku,
            detail: `Zoho item has no SKU; BCH OPS uses "${existing.sku}".`,
          });
        } else if (zohoSku !== existing.sku) {
          const skuOwner = bySkuLower.get(zohoSku.toLowerCase());
          if (skuOwner && skuOwner.id !== existing.id) {
            pushIssue({
              kind: "DUPLICATE_SKU_CONFLICT",
              zohoItemId: zohoId,
              zohoName: rawName,
              zohoSku,
              opsSku: existing.sku,
              detail: `Zoho SKU "${zohoSku}" already belongs to OPS item "${skuOwner.name}" (${skuOwner.sku}).`,
            });
          } else {
            // Only adopt Zoho SKU if existing OPS SKU is bare/placeholder OR Zoho carries a newer prefixed SKU
            const existingHasCategoryPrefix = /^[A-Z]+[0-9A-Z]*-\d+$/i.test(existing.sku);
            const zohoHasCategoryPrefix = /^[A-Z]+[0-9A-Z]*-\d+$/i.test(zohoSku);
            if (!existingHasCategoryPrefix || zohoHasCategoryPrefix) {
              bySkuLower.delete(existing.sku.toLowerCase());
              bySkuLower.set(zohoSku.toLowerCase(), { ...existing, sku: zohoSku });
              nextSku = zohoSku;
            }
          }
        }

        const needsUpdate =
          existing.name !== rawName ||
          nextSku !== undefined ||
          !existing.zohoItemId ||
          existing.status !== ProductStatus.ACTIVE ||
          (sellingPrice > 0 && existing.sellingPrice !== sellingPrice) ||
          (costPrice > 0 && existing.costPrice !== costPrice) ||
          (hsnCode && existing.hsnCode !== hsnCode);

        if (needsUpdate) {
          toUpdate.push({
            id: existing.id,
            data: {
              name: rawName,
              status: ProductStatus.ACTIVE,
              ...(nextSku ? { sku: nextSku } : {}),
              ...(existing.zohoItemId ? {} : { zohoItemId: zohoId }),
              ...(sellingPrice > 0 ? { sellingPrice, mrp: sellingPrice } : {}),
              ...(costPrice > 0 ? { costPrice } : {}),
              ...(hsnCode ? { hsnCode } : {}),
              gstRate,
            },
          });
        }
      } else {
        const bKey = (item.brand?.trim() || DEFAULT_BRAND).toLowerCase();
        const brandId = brandByLower.get(bKey) ?? defaultBrandId;

        const zCatId = item.category_id?.trim() || null;
        const cName = item.category_name?.trim() || "";
        const categoryId =
          (zCatId ? categoryByZohoId.get(zCatId) : undefined) ??
          (cName ? categoryByLower.get(cName.toLowerCase()) : undefined) ??
          inferWheelCategoryId(rawName, categoryByLower, existingCategories) ??
          defaultCategoryId;

        let finalSku = zohoSku || `ZOHO-${zohoId.slice(-8)}`;
        if (!zohoSku) {
          pushIssue({
            kind: "MISSING_SKU_IN_ZOHO",
            zohoItemId: zohoId,
            zohoName: rawName,
            zohoSku: null,
            opsSku: finalSku,
            detail: `Active Zoho item has no SKU — imported into OPS as "${finalSku}".`,
          });
        } else if (bySkuLower.has(finalSku.toLowerCase())) {
          const conflictOwner = bySkuLower.get(finalSku.toLowerCase())!;
          const altSku = `${finalSku}-Z${zohoId.slice(-4)}`;
          pushIssue({
            kind: "DUPLICATE_SKU_CONFLICT",
            zohoItemId: zohoId,
            zohoName: rawName,
            zohoSku,
            opsSku: altSku,
            detail: `Zoho SKU "${zohoSku}" already belongs to "${conflictOwner.name}" — imported as "${altSku}".`,
          });
          finalSku = altSku;
        }

        const placeholderRow = {
          id: `new:${zohoId}`,
          sku: finalSku,
          name: rawName,
          zohoItemId: zohoId,
          status: ProductStatus.ACTIVE,
          currentStock: 0,
          costPrice,
          sellingPrice,
          gstRate,
          hsnCode,
          brandId,
          categoryId,
        };
        byZohoId.set(zohoId, placeholderRow);
        bySkuLower.set(finalSku.toLowerCase(), placeholderRow);

        toCreate.push({
          name: rawName,
          sku: finalSku,
          zohoItemId: zohoId,
          brandId,
          categoryId,
          status: ProductStatus.ACTIVE,
          condition: ProductCondition.NEW,
          costPrice,
          sellingPrice,
          mrp: sellingPrice,
          gstRate,
          hsnCode,
        });
      }
    }

    // Execute creates in fast batches of 500
    let createdCount = 0;
    for (let i = 0; i < toCreate.length; i += 500) {
      const chunk = toCreate.slice(i, i + 500);
      const res = await prisma.product.createMany({
        data: chunk,
        skipDuplicates: true,
      });
      createdCount += res.count;
    }

    // Execute updates in bounded parallel chunks of 40 so pooler connection_limit is respected
    let updatedCount = 0;
    for (let i = 0; i < toUpdate.length; i += 40) {
      const chunk = toUpdate.slice(i, i + 40);
      await Promise.all(
        chunk.map((u) =>
          prisma.product
            .update({ where: { id: u.id }, data: u.data })
            .then(() => {
              updatedCount++;
            })
            .catch((err) => {
              log.warn("catalog-sync product update skipped", {
                productId: u.id,
                error: err instanceof Error ? err.message : String(err),
              });
            })
        )
      );
    }

    // On full sync, retire every local Zoho-linked product whose zohoItemId is NOT in Zoho's
    // active item set (e.g. legacy retired SKUs like `1387` so only active Zoho SKUs ever appear).
    if (effectiveMode === "full" && zohoItems.length > 0) {
      const activeZohoIds = new Set(
        zohoItems
          .filter((i) => (i.status || "active").toLowerCase() === "active" && i.item_id)
          .map((i) => i.item_id.trim())
      );
      const staleLocalIds: string[] = [];
      for (const p of existingProducts) {
        if (p.status === "ACTIVE" && p.zohoItemId && !activeZohoIds.has(p.zohoItemId.trim())) {
          staleLocalIds.push(p.id);
          if (p.currentStock > 0) {
            pushIssue({
              kind: "INACTIVE_WITH_LOCAL_STOCK",
              zohoItemId: p.zohoItemId,
              zohoName: p.name,
              zohoSku: p.sku,
              opsSku: p.sku,
              detail: `Inactive in Zoho while BCH OPS held ${p.currentStock} in stock — hidden from active catalog.`,
            });
          }
        }
      }
      if (staleLocalIds.length > 0) {
        const deactRes = await prisma.product.updateMany({
          where: { id: { in: staleLocalIds } },
          data: { status: ProductStatus.INACTIVE },
        });
        deactivatedCount += deactRes.count;
      }
    }

    const nextCursor = computeMaxCursor(zohoItems, prev.lastModifiedCursor);
    const opsActiveCount = await prisma.product.count({ where: { status: "ACTIVE" } });
    const zohoActiveCount =
      effectiveMode === "full"
        ? zohoItems.filter((i) => (i.status || "active").toLowerCase() === "active").length
        : Math.max(prev.zohoActiveCount, opsActiveCount);

    // Keep legacy stock preview cache warm when doing a full pull so /stock preview also benefits
    if (effectiveMode === "full") {
      await prisma.appSetting
        .upsert({
          where: { key: LEGACY_ZOHO_ITEMS_CACHE_KEY },
          create: {
            key: LEGACY_ZOHO_ITEMS_CACHE_KEY,
            value: JSON.stringify({
              cachedAt: nowIso,
              lastModifiedCursor: nextCursor,
              items: zohoItems,
            }),
          },
          update: {
            value: JSON.stringify({
              cachedAt: nowIso,
              lastModifiedCursor: nextCursor,
              items: zohoItems,
            }),
          },
        })
        .catch(() => null);
    }

    const cappedIssues = issues.slice(0, 150);
    const nextState: ZohoCatalogSyncState = {
      lastSyncedAt: nowIso,
      lastFullSyncedAt: effectiveMode === "full" ? nowIso : prev.lastFullSyncedAt,
      lastModifiedCursor: nextCursor,
      provider,
      zohoActiveCount,
      opsActiveCount,
      lastRunCreated: createdCount,
      lastRunUpdated: updatedCount,
      lastRunDeactivated: deactivatedCount,
      issuesCount: issues.length,
      issues: cappedIssues,
    };

    await prisma.appSetting.upsert({
      where: { key: ZOHO_CATALOG_SYNC_STATE_KEY },
      create: { key: ZOHO_CATALOG_SYNC_STATE_KEY, value: JSON.stringify(nextState) },
      update: { value: JSON.stringify(nextState) },
    });

    log.info("zoho catalog synced into BCH OPS", {
      mode: effectiveMode,
      provider,
      createdCount,
      updatedCount,
      deactivatedCount,
      opsActiveCount,
      issuesCount: issues.length,
    });

    return nextState;
  })().finally(() => {
    inFlightSync = null;
  });

  return inFlightSync;
}

/**
 * Ensures BCH OPS `Product` catalog has synced recent Zoho changes within `maxAgeMinutes`
 * (a 1-page delta call taking ~150ms when already synced), so subsequent invoice matching
 * and manual searches run 100% locally against BCH OPS with zero per-item Zoho API calls.
 */
export async function ensureRecentZohoCatalogSync(maxAgeMinutes = 5): Promise<ZohoCatalogSyncState | null> {
  try {
    const state = await getZohoCatalogSyncState();
    const ageMs = state.lastSyncedAt ? Date.now() - (Date.parse(state.lastSyncedAt) || 0) : Infinity;
    if (state.opsActiveCount >= 100 && ageMs < maxAgeMinutes * 60 * 1000) {
      return state;
    }
    return await syncZohoCatalogToOps({ mode: "delta" });
  } catch (err) {
    log.warn("auto delta zoho catalog sync skipped", {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

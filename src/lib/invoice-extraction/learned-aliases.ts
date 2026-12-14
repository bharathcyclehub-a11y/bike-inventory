import { prisma } from "@/lib/db";

export const LEARNED_ALIASES_SETTING_KEY = "INVOICE_LEARNED_ITEM_ALIASES";

export interface LearnedAliasEntry {
  /** Exact key: `${vendorKey}::${normalizedLine}` */
  key: string;
  /** Vendor ID, or "*" when vendor was not selected yet */
  vendorId: string | null;
  vendorName?: string | null;
  /** Original supplier invoice line string for human readability in Settings / Prompt panel */
  rawLineName: string;
  /** Canonical normalized supplier line key */
  normalizedLine: string;
  /** Target Product ID, or null when user explicitly marked "Treat as new" */
  productId: string | null;
  productSku?: string | null;
  productName?: string | null;
  updatedAt: string;
}

/**
 * Normalizes a supplier invoice line description into a stable lookup key:
 * case-insensitive, trims punctuation/quotes/hyphens/extra spaces, preserves all digits, sizes, and colors.
 */
export function normalizeSupplierLineKey(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/['"`]+/g, "")
    .replace(/[^a-z0-9.]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function buildLearnedAliasKey(
  vendorId: string | null | undefined,
  rawLineName: string
): string {
  const vKey = vendorId?.trim() || "*";
  return `${vKey}::${normalizeSupplierLineKey(rawLineName)}`;
}

export async function loadLearnedAliases(): Promise<LearnedAliasEntry[]> {
  const row = await prisma.appSetting.findUnique({
    where: { key: LEARNED_ALIASES_SETTING_KEY },
    select: { value: true },
  });
  if (!row?.value) return [];
  try {
    const parsed = JSON.parse(row.value) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is LearnedAliasEntry =>
        Boolean(
          item &&
            typeof item === "object" &&
            typeof (item as LearnedAliasEntry).key === "string" &&
            typeof (item as LearnedAliasEntry).normalizedLine === "string"
        )
    );
  } catch {
    return [];
  }
}

export async function saveLearnedAliasesBatch(
  updates: Array<{
    vendorId?: string | null;
    vendorName?: string | null;
    rawLineName: string;
    productId: string | null;
    productSku?: string | null;
    productName?: string | null;
  }>
): Promise<LearnedAliasEntry[]> {
  const valid = updates
    .map((u) => ({
      ...u,
      rawLineName: (u.rawLineName || "").trim(),
      normalizedLine: normalizeSupplierLineKey(u.rawLineName || ""),
    }))
    .filter((u) => u.normalizedLine.length >= 2);

  if (valid.length === 0) {
    return loadLearnedAliases();
  }

  const existing = await loadLearnedAliases();
  const byKey = new Map<string, LearnedAliasEntry>(existing.map((e) => [e.key, e]));
  const now = new Date().toISOString();

  for (const u of valid) {
    const vendorId = u.vendorId?.trim() || null;
    const key = `${vendorId || "*"}::${u.normalizedLine}`;
    byKey.set(key, {
      key,
      vendorId,
      vendorName: u.vendorName ?? byKey.get(key)?.vendorName ?? null,
      rawLineName: u.rawLineName,
      normalizedLine: u.normalizedLine,
      productId: u.productId,
      productSku: u.productSku ?? null,
      productName: u.productName ?? null,
      updatedAt: now,
    });

    // If a vendor-specific mapping is saved and an older wildcard ("*::line") existed for the same
    // raw text, update or clean the wildcard too when it pointed to the old uncertain guess.
    if (vendorId) {
      const wildcardKey = `*::${u.normalizedLine}`;
      if (byKey.has(wildcardKey)) {
        byKey.set(wildcardKey, {
          ...byKey.get(wildcardKey)!,
          productId: u.productId,
          productSku: u.productSku ?? null,
          productName: u.productName ?? null,
          updatedAt: now,
        });
      }
    }
  }

  // Keep most recent 2,500 learned rules so AppSetting stays compact and sub-millisecond
  const merged = Array.from(byKey.values())
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, 2500);

  await prisma.appSetting.upsert({
    where: { key: LEARNED_ALIASES_SETTING_KEY },
    create: { key: LEARNED_ALIASES_SETTING_KEY, value: JSON.stringify(merged) },
    update: { value: JSON.stringify(merged) },
  });

  return merged;
}

export async function deleteLearnedAlias(key: string): Promise<LearnedAliasEntry[]> {
  const existing = await loadLearnedAliases();
  const filtered = existing.filter((e) => e.key !== key);
  await prisma.appSetting.upsert({
    where: { key: LEARNED_ALIASES_SETTING_KEY },
    create: { key: LEARNED_ALIASES_SETTING_KEY, value: JSON.stringify(filtered) },
    update: { value: JSON.stringify(filtered) },
  });
  return filtered;
}

/**
 * Resolves learned supplier line mappings from TWO sources (active products only):
 *   1. Explicit user confirmations / manual selections (`INVOICE_LEARNED_ITEM_ALIASES`)
 *   2. Historical submitted supplier bills (`InboundLineItem` joined to `Product` where `status = ACTIVE`)
 *
 * Returns a lookup result for each normalized line key:
 *   - `{ kind: "matched", productId }` -> auto-confirm to that active Product
 *   - `{ kind: "treat_as_new" }`       -> user explicitly clicked "Treat as new" on this line
 */
export async function resolveLearnedLineMap(
  lineNames: string[],
  vendorId?: string | null
): Promise<Map<string, { kind: "matched"; productId: string } | { kind: "treat_as_new" }>> {
  const result = new Map<
    string,
    { kind: "matched"; productId: string } | { kind: "treat_as_new" }
  >();
  const normalizedTargets = Array.from(
    new Set(lineNames.map((n) => normalizeSupplierLineKey(n)).filter((n) => n.length >= 2))
  );
  if (normalizedTargets.length === 0) return result;

  const targetSet = new Set(normalizedTargets);
  const cleanVendorId = vendorId?.trim() || null;

  const [savedAliases, pastInboundLines] = await Promise.all([
    loadLearnedAliases(),
    prisma.inboundLineItem.findMany({
      where: {
        productId: { not: null },
        product: { status: "ACTIVE" },
        ...(cleanVendorId ? { shipment: { vendorId: cleanVendorId } } : {}),
      },
      select: {
        productName: true,
        productId: true,
      },
      orderBy: { id: "desc" },
      take: 800,
    }),
  ]);

  // 1. Seed from past submitted vendor bills first (oldest priority, overridden by explicit savedAliases)
  for (const row of pastInboundLines) {
    if (!row.productId) continue;
    const norm = normalizeSupplierLineKey(row.productName);
    if (targetSet.has(norm) && !result.has(norm)) {
      result.set(norm, { kind: "matched", productId: row.productId });
    }
  }

  // 2. Overlay explicit saved aliases (wildcard first, then exact vendorId wins)
  const matchingWildcards = savedAliases.filter(
    (a) => !a.vendorId && targetSet.has(a.normalizedLine)
  );
  const matchingVendor = cleanVendorId
    ? savedAliases.filter(
        (a) => a.vendorId === cleanVendorId && targetSet.has(a.normalizedLine)
      )
    : savedAliases.filter((a) => Boolean(a.vendorId) && targetSet.has(a.normalizedLine));

  for (const entry of [...matchingWildcards.reverse(), ...matchingVendor.reverse()]) {
    if (entry.productId === null) {
      result.set(entry.normalizedLine, { kind: "treat_as_new" });
    } else {
      result.set(entry.normalizedLine, { kind: "matched", productId: entry.productId });
    }
  }

  return result;
}

/**
 * Verified official brand website domains for Bharath Cycle Hub catalog brands.
 * Used for permitted deterministic official-site discovery when no explicit product URL is set.
 * Never fabricates URLs — any candidate page must still match the product's model tokens.
 */
export interface OfficialBrandSite {
  baseUrl: string;
  platform: "shopify" | "generic";
}

const BRAND_SITES: Array<{ pattern: RegExp; site: OfficialBrandSite }> = [
  { pattern: /^e.?motorad$|^em$/i, site: { baseUrl: "https://www.emotorad.com", platform: "shopify" } },
  { pattern: /^hero(\s+cycles)?$/i, site: { baseUrl: "https://www.herocycles.com", platform: "shopify" } },
  { pattern: /^lectro$/i, site: { baseUrl: "https://www.herolectro.com", platform: "shopify" } },
  { pattern: /^fire\s*fox/i, site: { baseUrl: "https://www.firefoxbikes.com", platform: "shopify" } },
  { pattern: /^n+e?t?y\s*one$/i, site: { baseUrl: "https://www.outdoors91.com", platform: "shopify" } },
  { pattern: /^stryder$/i, site: { baseUrl: "https://www.stryderbikes.com", platform: "shopify" } },
  { pattern: /^cradiac$/i, site: { baseUrl: "https://www.cradiac.com", platform: "shopify" } },
  { pattern: /^hornback$/i, site: { baseUrl: "https://www.hornback.in", platform: "shopify" } },
  { pattern: /^montra$/i, site: { baseUrl: "https://montra.in", platform: "generic" } },
  { pattern: /^hercules$/i, site: { baseUrl: "https://hercules.in", platform: "generic" } },
  { pattern: /^bsa$/i, site: { baseUrl: "https://bsacycles.in", platform: "generic" } },
  { pattern: /^polygon$/i, site: { baseUrl: "https://www.polygonbikes.com", platform: "generic" } },
  { pattern: /^schnell$/i, site: { baseUrl: "https://www.schnellbikes.com", platform: "generic" } },
  { pattern: /^raleigh|raliegh|raleigy$/i, site: { baseUrl: "https://www.raleigh.co.uk", platform: "generic" } },
  { pattern: /^shimano$/i, site: { baseUrl: "https://bike.shimano.com", platform: "generic" } },
  { pattern: /^cultsport$/i, site: { baseUrl: "https://www.cult.fit", platform: "generic" } },
  { pattern: /^kross$/i, site: { baseUrl: "https://www.krossbikes.in", platform: "generic" } },
  { pattern: /^avon$/i, site: { baseUrl: "https://www.avoncycles.com", platform: "generic" } },
];

export function resolveOfficialBrandSite(brandName?: string | null): OfficialBrandSite | null {
  const clean = (brandName || "").trim();
  if (!clean) return null;
  for (const entry of BRAND_SITES) {
    if (entry.pattern.test(clean)) return entry.site;
  }
  return null;
}

function tokenizeModel(name: string, brandName?: string | null): string[] {
  const stop = new Set([
    "cycle", "cycles", "bicycle", "bike", "mtb", "with", "without", "charger",
    "speed", "disc", "ss", "ms", "rf", "alloy", "steel", "black", "blue", "red",
    "white", "green", "yellow", "grey", "orange", "pink", "silver", "matt",
    ...(brandName ? brandName.toLowerCase().split(/\s+/) : []),
  ]);
  return name
    .toLowerCase()
    .replace(/[^a-z0-9.\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !stop.has(t))
    .slice(0, 5);
}

/**
 * Attempts to locate an exact official product page URL on the brand's own website.
 * Returns null if no confident match is found (never guesses or fabricates).
 */
export async function discoverOfficialProductUrl(
  productName: string,
  brandName?: string | null
): Promise<{ url: string; confidence: "HIGH" | "MEDIUM" } | null> {
  const site = resolveOfficialBrandSite(brandName);
  if (!site) return null;

  const tokens = tokenizeModel(productName, brandName);
  if (tokens.length === 0) return null;
  const query = tokens.slice(0, 3).join(" ");

  if (site.platform === "shopify") {
    try {
      const suggestUrl = `${site.baseUrl}/search/suggest.json?q=${encodeURIComponent(query)}&resources[type]=product&resources[limit]=5`;
      const res = await fetch(suggestUrl, {
        headers: { "User-Agent": "Mozilla/5.0 (compatible; BCH-Catalog-Bot/1.0)", Accept: "application/json" },
        signal: AbortSignal.timeout(7000),
      });
      if (res.ok) {
        const json = (await res.json()) as {
          resources?: { results?: { products?: Array<{ title?: string; url?: string }> } };
        };
        const products = json?.resources?.results?.products ?? [];
        for (const p of products) {
          const titleLower = (p.title || "").toLowerCase();
          const matchedTokens = tokens.filter((t) => titleLower.includes(t));
          if (matchedTokens.length >= Math.min(2, tokens.length) && p.url) {
            const full = new URL(p.url, site.baseUrl).toString();
            return {
              url: full,
              confidence: matchedTokens.length >= 2 ? "HIGH" : "MEDIUM",
            };
          }
        }
      }
    } catch {
      /* fallback below */
    }
  }

  return null;
}

import { prisma } from "@/lib/db";
import { runAi, aiErrorKind } from "@/lib/ai";
import { createLogger } from "@/lib/logger";

const log = createLogger("invoice-extraction:match-products");

export interface ProductCandidate {
  id: string;
  name: string;
  sku: string;
}

export interface MatchedItemResult {
  matchedProductId: string | null;
  matchedProductName: string | null;
  matchedProductSku: string | null;
  matchStatus: "confirmed" | "uncertain" | "new";
}

const COLOR_AND_SPEC_SPLIT =
  /(silver|black|yellow|blue|red|green|white|orange|grey|gray|pink|purple|matte|gloss)/gi;

export const MATCH_PROMPT_SETTING_KEY = "INVOICE_PRODUCT_MATCH_PROMPT";

export const DEFAULT_PRODUCT_MATCH_PROMPT = `You are an inventory matching expert for a bicycle retail & service business.
Match each invoice item from the supplier with the best matching product from our existing catalog.
Suppliers often abbreviate or format names differently (e.g., "DTR LITHIUM - RED (10190)" vs "EMotorad Doodle Red 10190", "DAUNTLESS21S29TYELLOWBLUE" vs "DAUNTLESS 29T MS YELLOW BLU").

Rules:
1. Only match if you are confident it represents the SAME underlying product (model, wheel size, speed type, color/specification).
2. Common equivalences: 21S/24S/27S/7S/8S = MS (Multi-Speed), Single Speed = SS, SLR = SILVER, BLK = BLACK, YLW = YELLOW, BLU = BLUE, GRY = GREY.
3. Never match "OLD/..." second-hand products to new supplier invoice lines.
4. If an invoice item has no true match in the catalog, set "matchedProductId": null.`;

/**
 * Split product/invoice text into searchable tokens, handling concatenated supplier names
 * such as `DAUNTLESS27.5TSILVERBLACK` -> `["dauntless", "27.5", "silver", "black"]`.
 */
export function tokenizeProductText(text: string): string[] {
  const expanded = text
    .replace(/([a-zA-Z])(\d)/g, "$1 $2")
    .replace(/(\d)([a-zA-Z])/g, "$1 $2")
    .replace(COLOR_AND_SPEC_SPLIT, " $1 ");
  return expanded
    .split(/[\s\-_/]+/)
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length >= 2);
}

function normalizeAlnum(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]/g, "");
}

const ABBREV_MAP: Array<[RegExp, string]> = [
  [/\b(?:7|8|18|21|24|27)\s*s\b/gi, "ms"],
  [/\bslr\b/gi, "silver"],
  [/\bblk\b/gi, "black"],
  [/\bylw\b/gi, "yellow"],
  [/\bblu\b/gi, "blue"],
  [/\bgrn\b/gi, "green"],
  [/\bwht\b/gi, "white"],
  [/\borg\b/gi, "orange"],
  [/\bgry\b/gi, "grey"],
  [/\bgray\b/gi, "grey"],
];

function normalizeWithAbbreviations(text: string): string {
  let out = tokenizeProductText(text).join(" ");
  for (const [re, full] of ABBREV_MAP) {
    out = out.replace(re, full);
  }
  return out.replace(/[^a-z0-9]/g, "");
}

/**
 * Matches extracted invoice line item names to existing products in DB
 * using exact SKU/name/space-stripped rules first, then semantic AI matching across top candidates.
 */
export async function matchLineItemsToProducts(
  lineItemNames: string[],
  vendorId?: string | null
): Promise<MatchedItemResult[]> {
  if (lineItemNames.length === 0) return [];

  try {
    let vendorBrandIds: string[] = [];
    if (vendorId) {
      const brandVendors = await prisma.brandVendor.findMany({
        where: { vendorId },
        select: { brandId: true },
      });
      vendorBrandIds = brandVendors.map((bv) => bv.brandId);
    }

    // Load all active products (3 short columns) so generic tokens like "16" or "black"
    // on large invoices never push exact matches out of a `take: 200` window.
    // Exclude "OLD/..." second-hand items unless explicitly matched by SKU.
    const [allActive, customPromptSetting] = await Promise.all([
      prisma.product.findMany({
        where: { status: "ACTIVE", NOT: { name: { startsWith: "OLD/", mode: "insensitive" } } },
        select: { id: true, name: true, sku: true, reorderVendorId: true, brandId: true },
      }),
      prisma.appSetting.findUnique({
        where: { key: MATCH_PROMPT_SETTING_KEY },
        select: { value: true },
      }),
    ]);
    const additionalPrompt = customPromptSetting?.value?.trim() || "";

    const candidates: Array<ProductCandidate & { isVendorMatch: boolean; alnum: string; expandedAlnum: string }> =
      allActive.map((p) => ({
        id: p.id,
        name: p.name,
        sku: p.sku,
        isVendorMatch:
          Boolean(vendorId && p.reorderVendorId === vendorId) ||
          vendorBrandIds.includes(p.brandId),
        alnum: normalizeAlnum(p.name),
        expandedAlnum: normalizeWithAbbreviations(p.name),
      }));

    // Also check any exact 4-10 char SKU/code matches in line item names
    const skuCandidates = lineItemNames
      .map((name) => {
        const match = name.match(/\b(10\d{3})\b/) || name.match(/\b([A-Z0-9]{4,10})\b/);
        return match ? match[1] : null;
      })
      .filter((s): s is string => Boolean(s));

    // 2. Pre-process rule-based exact / space-stripped matches
    const results: MatchedItemResult[] = lineItemNames.map(() => ({
      matchedProductId: null,
      matchedProductName: null,
      matchedProductSku: null,
      matchStatus: "new",
    }));

    const unmatchedIndices: number[] = [];

    lineItemNames.forEach((lineName, idx) => {
      const lowerLine = lineName.toLowerCase().trim();

      // Check exact SKU match in name
      const skuMatch = skuCandidates.find((sku) =>
        new RegExp(`\\b${sku}\\b`, "i").test(lineName)
      );
      if (skuMatch) {
        const found = candidates.find((c) => c.sku.toLowerCase() === skuMatch.toLowerCase());
        if (found) {
          results[idx] = {
            matchedProductId: found.id,
            matchedProductName: found.name,
            matchedProductSku: found.sku,
            matchStatus: "confirmed",
          };
          return;
        }
      }

      // Check exact name match, space-stripped alnum match, or abbreviation-expanded match
      const lineAlnum = normalizeAlnum(lineName);
      const lineExpanded = normalizeWithAbbreviations(lineName);

      const exact =
        candidates.find((c) => c.name.toLowerCase().trim() === lowerLine || c.alnum === lineAlnum) ||
        candidates.find((c) => c.expandedAlnum === lineExpanded);

      if (exact) {
        results[idx] = {
          matchedProductId: exact.id,
          matchedProductName: exact.name,
          matchedProductSku: exact.sku,
          matchStatus: "confirmed",
        };
        return;
      }

      const prefixMatch = candidates.find((c) => {
        const cLower = c.name.toLowerCase().trim();
        return (cLower.length >= 5 && lowerLine.startsWith(cLower)) || (lowerLine.length >= 5 && cLower.startsWith(lowerLine));
      });

      if (prefixMatch) {
        results[idx] = {
          matchedProductId: prefixMatch.id,
          matchedProductName: prefixMatch.name,
          matchedProductSku: prefixMatch.sku,
          matchStatus: "uncertain",
        };
        return;
      }

      unmatchedIndices.push(idx);
    });

    // If all matched or no candidates available, return early
    if (unmatchedIndices.length === 0 || candidates.length === 0) {
      return results;
    }

    // 3. AI Semantic Matching for remaining unmatched items — rank candidates by token overlap
    const unmatchedTokens = new Set(
      unmatchedIndices.flatMap((idx) => tokenizeProductText(lineItemNames[idx]))
    );
    const rankedCandidates = [...candidates]
      .map((c) => {
        const cTokens = tokenizeProductText(c.name);
        let score = c.isVendorMatch ? 2 : 0;
        for (const tok of cTokens) {
          if (unmatchedTokens.has(tok)) score += 3;
        }
        return { c, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 100)
      .map((x) => x.c);

    if (rankedCandidates.length === 0) {
      return results;
    }

    const unmatchedItems = unmatchedIndices.map((idx) => ({
      index: idx,
      name: lineItemNames[idx],
    }));

    const candidateList = rankedCandidates.map((c) => ({
      id: c.id,
      name: c.name,
      sku: c.sku,
    }));

    const prompt = `${DEFAULT_PRODUCT_MATCH_PROMPT}
${additionalPrompt ? `\nAdditional Store / Supplier Matching Rules:\n${additionalPrompt}\n` : ""}
Invoice Items to Match:
${JSON.stringify(unmatchedItems, null, 2)}

Our Existing Products Catalog:
${JSON.stringify(candidateList, null, 2)}

Output format:
Return a JSON array of matches adhering to this schema:
[
  {
    "index": number,
    "matchedProductId": string | null
  }
]
Return ONLY valid JSON.`;

    try {
      const aiResponse = await runAi({
        purpose: "purchase_orders.invoice_extract",
        prompt,
        json: true,
      });

      const parsedMatches: Array<{ index: number; matchedProductId: string | null }> =
        (aiResponse.json as any) || JSON.parse(aiResponse.text);

      if (Array.isArray(parsedMatches)) {
        for (const m of parsedMatches) {
          if (m.matchedProductId && typeof m.index === "number" && results[m.index]) {
            const matchedProd = candidates.find((c) => c.id === m.matchedProductId);
            if (matchedProd) {
              results[m.index] = {
                matchedProductId: matchedProd.id,
                matchedProductName: matchedProd.name,
                matchedProductSku: matchedProd.sku,
                matchStatus: "uncertain",
              };
            }
          }
        }
      }
    } catch (aiErr) {
      log.warn("AI product matching skipped or failed", {
        kind: aiErrorKind(aiErr),
        error: aiErr instanceof Error ? aiErr.message : String(aiErr),
      });
    }

    return results;
  } catch (error) {
    log.error("matchLineItemsToProducts error", {
      error: error instanceof Error ? error.message : String(error),
    });
    return lineItemNames.map(() => ({
      matchedProductId: null,
      matchedProductName: null,
      matchedProductSku: null,
      matchStatus: "new",
    }));
  }
}

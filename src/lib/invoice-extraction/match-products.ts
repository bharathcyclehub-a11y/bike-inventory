import { prisma } from "@/lib/db";
import { runAi, aiErrorKind } from "@/lib/ai";
import { createLogger } from "@/lib/logger";
import {
  parseProductFingerprint,
  compareProductFingerprints,
  type ProductFingerprint,
} from "./product-fingerprint";

const log = createLogger("invoice-extraction:match-products");

export {
  parseProductFingerprint,
  compareProductFingerprints,
  formatCleanProductQuery,
  expandSearchTokenSynonyms,
} from "./product-fingerprint";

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

export const MATCH_PROMPT_SETTING_KEY = "INVOICE_PRODUCT_MATCH_PROMPT";

export const DEFAULT_PRODUCT_MATCH_PROMPT = `You are an inventory matching expert for a bicycle retail & service business.
Match each invoice item from the supplier with the best matching product from our existing catalog.
Suppliers often abbreviate or format names differently (e.g., "DTR LITHIUM - RED (10190)" vs "EMotorad Doodle Red 10190", "DAUNTLESS21S29TYELLOW BLUE" vs "DAUNTLESS 29T MS YELLOW BLU").

Rules:
1. Only match if you are confident it represents the SAME underlying product (model, wheel size, speed type, color/specification).
2. Common equivalences: 21S/24S/27S/18S/7S/8S = MS (Multi-Speed), Single Speed / 1S = SS, SLR/SLV = SILVER, BLK = BLACK, YLW/YEL = YELLOW, BLU/BLE = BLUE, GRN = GREEN, GRY/GRAY = GREY, ORG = ORANGE, WHT = WHITE.
3. Never match "OLD/..." second-hand products to new supplier invoice lines.
4. If an invoice item has no true match in the catalog, set "matchedProductId": null.`;

/**
 * Split product/invoice text into normalized searchable tokens (preserving 21S->ms, 29T->29, BLU->blue).
 */
export function tokenizeProductText(text: string): string[] {
  return parseProductFingerprint(text).allTokens;
}

function normalizeAlnum(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]/g, "");
}

interface IndexedCandidate extends ProductCandidate {
  isVendorMatch: boolean;
  alnum: string;
  fp: ProductFingerprint;
}

/**
 * Fast, 100% local matching against the Zoho-synced BCH OPS `Product` catalog (zero Zoho API calls):
 *   1. Exact SKU / exact normalized name / Structured Bicycle Fingerprint (`model + wheelSize + speed + colors`)
 *   2. Per-line model-weighted candidate shortlist (top 12 per unmatched line) + AI semantic verification
 */
export async function matchLineItemsToProducts(
  lineItemNames: string[],
  vendorId?: string | null
): Promise<MatchedItemResult[]> {
  if (lineItemNames.length === 0) return [];

  try {
    const [brandVendors, allActive, brands, customPromptSetting] = await Promise.all([
      vendorId
        ? prisma.brandVendor.findMany({ where: { vendorId }, select: { brandId: true } })
        : Promise.resolve([]),
      prisma.product.findMany({
        where: { status: "ACTIVE", NOT: { name: { startsWith: "OLD/", mode: "insensitive" } } },
        select: {
          id: true,
          name: true,
          sku: true,
          reorderVendorId: true,
          brandId: true,
          brand: { select: { name: true } },
        },
      }),
      prisma.brand.findMany({ where: { isActive: true }, select: { id: true, name: true } }),
      prisma.appSetting.findUnique({
        where: { key: MATCH_PROMPT_SETTING_KEY },
        select: { value: true },
      }),
    ]);

    const vendorBrandIds = brandVendors.map((bv) => bv.brandId);
    const vendorBrandNames = brands
      .filter((b) => vendorBrandIds.includes(b.id))
      .map((b) => b.name);
    const additionalPrompt = customPromptSetting?.value?.trim() || "";

    const candidateMap = new Map<string, IndexedCandidate>();
    for (const p of allActive) {
      candidateMap.set(p.id, {
        id: p.id,
        name: p.name,
        sku: p.sku,
        isVendorMatch:
          Boolean(vendorId && p.reorderVendorId === vendorId) ||
          vendorBrandIds.includes(p.brandId),
        alnum: normalizeAlnum(p.name),
        fp: parseProductFingerprint(p.name, [p.brand.name, ...vendorBrandNames]),
      });
    }

    const candidates = Array.from(candidateMap.values());
    const lineFps = lineItemNames.map((name) =>
      parseProductFingerprint(name, vendorBrandNames)
    );

    const results: MatchedItemResult[] = lineItemNames.map(() => ({
      matchedProductId: null,
      matchedProductName: null,
      matchedProductSku: null,
      matchStatus: "new",
    }));

    const unmatchedIndices: number[] = [];

    for (let idx = 0; idx < lineItemNames.length; idx++) {
      const lineName = lineItemNames[idx];
      const lowerLine = lineName.toLowerCase().trim();
      if (!lowerLine) continue;

      // 1a. Exact SKU code embedded in the invoice line name
      const skuTokenMatch =
        lineName.match(/\b([A-Z]{1,6}[0-9A-Z]*-\d{3,8})\b/i) ||
        lineName.match(/\b(10\d{3})\b/);
      if (skuTokenMatch) {
        const targetSku = skuTokenMatch[1].toLowerCase();
        const bySku = candidates.find((c) => c.sku.toLowerCase() === targetSku);
        if (bySku) {
          results[idx] = {
            matchedProductId: bySku.id,
            matchedProductName: bySku.name,
            matchedProductSku: bySku.sku,
            matchStatus: "confirmed",
          };
          continue;
        }
      }

      // 1b. Exact name or space-stripped alphanumeric match
      const lineAlnum = normalizeAlnum(lineName);
      const exactAlnum = candidates.find(
        (c) => c.name.toLowerCase().trim() === lowerLine || c.alnum === lineAlnum
      );
      if (exactAlnum) {
        results[idx] = {
          matchedProductId: exactAlnum.id,
          matchedProductName: exactAlnum.name,
          matchedProductSku: exactAlnum.sku,
          matchStatus: "confirmed",
        };
        continue;
      }

      // 1c. Order-independent Structured Bicycle Fingerprint match
      //     (e.g. "DAUNTLESS21S29TYELLOW BLUE" === "DAUNTLESS 29T MS YELLOW BLU")
      const qFp = lineFps[idx];
      const exactFpHits: Array<{ c: IndexedCandidate; score: number }> = [];
      for (const c of candidates) {
        const cmp = compareProductFingerprints(qFp, c.fp, {
          candidateSku: c.sku,
          isVendorMatch: c.isVendorMatch,
        });
        if (cmp.exact) {
          exactFpHits.push({ c, score: cmp.score });
        }
      }

      if (exactFpHits.length > 0) {
        exactFpHits.sort((a, b) => b.score - a.score);
        const best = exactFpHits[0];
        const tiedSecond =
          exactFpHits.length > 1 && best.score - exactFpHits[1].score <= 1;
        results[idx] = {
          matchedProductId: best.c.id,
          matchedProductName: best.c.name,
          matchedProductSku: best.c.sku,
          matchStatus: tiedSecond ? "uncertain" : "confirmed",
        };
        continue;
      }

      unmatchedIndices.push(idx);
    }

    if (unmatchedIndices.length === 0 || candidates.length === 0) {
      return results;
    }

    // 2. Per-line model-weighted candidate shortlist + AI Semantic Matching
    // Each unmatched line contributes its OWN top 12 candidates so common color/size words on
    // a 25-line invoice can NEVER push a line's real model out of the candidate window.
    const perLineShortlist = new Map<string, ProductCandidate>();
    for (const idx of unmatchedIndices) {
      const qFp = lineFps[idx];
      const topForLine = candidates
        .map((c) => ({
          c,
          score: compareProductFingerprints(qFp, c.fp, {
            candidateSku: c.sku,
            isVendorMatch: c.isVendorMatch,
          }).score,
        }))
        .filter((x) => x.score >= 12)
        .sort((a, b) => b.score - a.score)
        .slice(0, 12);

      for (const { c } of topForLine) {
        if (!perLineShortlist.has(c.id)) {
          perLineShortlist.set(c.id, { id: c.id, name: c.name, sku: c.sku });
        }
      }
    }

    if (perLineShortlist.size === 0) {
      return results;
    }

    const unmatchedItems = unmatchedIndices.map((idx) => ({
      index: idx,
      name: lineItemNames[idx],
      parsed: {
        model: lineFps[idx].modelTokens.join(" "),
        wheelSize: lineFps[idx].wheelSize,
        speed: lineFps[idx].speed,
        colors: lineFps[idx].colors,
      },
    }));

    const candidateList = Array.from(perLineShortlist.values()).slice(0, 160);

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
        (aiResponse.json as Array<{ index: number; matchedProductId: string | null }>) ||
        JSON.parse(aiResponse.text);

      if (Array.isArray(parsedMatches)) {
        for (const m of parsedMatches) {
          if (m.matchedProductId && typeof m.index === "number" && results[m.index]) {
            const matchedProd = candidateMap.get(m.matchedProductId);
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

import { prisma } from "@/lib/db";
import { runAi, aiErrorKind } from "@/lib/ai";
import { createLogger } from "@/lib/logger";
import {
  parseProductFingerprint,
  compareProductFingerprints,
  effectiveCandidateSpeed,
  type ProductFingerprint,
} from "./product-fingerprint";
import {
  normalizeSupplierLineKey,
  resolveLearnedLineMap,
} from "./learned-aliases";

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
  remembered?: boolean;
}

export const MATCH_PROMPT_SETTING_KEY = "INVOICE_PRODUCT_MATCH_PROMPT";

export const DEFAULT_PRODUCT_MATCH_PROMPT = `You are an inventory matching expert for a bicycle retail & service business.
Match each invoice item from the supplier with the best matching product from our existing catalog.
Suppliers often abbreviate or format names differently (e.g., "DTR LITHIUM - RED (10190)" vs "EMotorad Doodle Red 10190", "DAUNTLESS21S29TYELLOW BLUE" vs "DAUNTLESS 29T MS YELLOW BLU").

Rules:
1. Only match if you are confident it represents the SAME underlying product (model, wheel size, speed type, color/specification).
2. Common equivalences: 21S/24S/27S/18S/7S/8S = MS (Multi-Speed), Single Speed / 1S = SS, SLR/SLV = SILVER, BLK = BLACK, YLW/YEL = YELLOW, BLU/BLE = BLUE, GRN = GREEN, GRY/GRAY = GREY, ORG = ORANGE, WHT = WHITE.
3. CRITICAL SPEED RULE: On supplier bicycle invoices, Multi-Speed bicycles ALWAYS specify 21S/24S/27S/18S/7S/8S/MS. A bicycle with a wheel size (e.g. 24T/26T/27.5T/29T) and NO speed marker (e.g. "DAUNTLESS29TGREYBLACK", "DAUNTLESS27.5TSILVERBLACK", "Dauntless27.5Black") is Single Speed (SS) — NEVER match it to an MS (Multi-Speed) catalog product!
4. Never match "OLD/..." second-hand products to new supplier invoice lines.
5. If an invoice item has no true match in the catalog (for example only an MS variant exists in catalog when the invoice item is SS), set "matchedProductId": null.`;

/**
 * Split product/invoice text into normalized searchable tokens (preserving 21S->ms, 29T->29, BLU->blue).
 */
export function tokenizeProductText(text: string): string[] {
  return parseProductFingerprint(text).allTokens;
}

function normalizeAlnum(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * Extract ordered supplier/manufacturer part-code tokens (e.g. `ECSHG318130`, `ST-EF500-7R2A`)
 * from an invoice description, prioritizing leading prefix codes while ignoring pure quantity/spec
 * units like `8-SPEED`, `20T`, or `700C`.
 */
function extractPartCodeTokens(lineName: string): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  const push = (raw: string) => {
    const norm = normalizeAlnum(raw);
    if (norm.length < 6) return;
    if (!/[a-z]/.test(norm) || !/[0-9]/.test(norm)) return;
    if (/^\d+(?:s|sp|speed|t|inch|in|mm|cm|kg|gm|g|l|ml|pcs|pc|c)$/i.test(norm)) return;
    if (!seen.has(norm)) {
      seen.add(norm);
      ordered.push(norm);
    }
  };

  // Highest priority: leading part code before ` - ` or comma (e.g. "ECSHG318130 - CASSETTE...")
  const leading = lineName.trim().match(/^([A-Z0-9][A-Z0-9._-]{4,})\s*(?:-|–|,|:|\s)/i);
  if (leading) push(leading[1]);

  for (const part of lineName.split(/[\s,;()[\]{}]+/)) {
    push(part);
  }
  return ordered;
}

interface IndexedCandidate extends ProductCandidate {
  isVendorMatch: boolean;
  alnum: string;
  fp: ProductFingerprint;
  effectiveSpeed: "ms" | "ss" | null;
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
    const [brandVendors, allActive, brands, customPromptSetting, learnedMap] = await Promise.all([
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
      resolveLearnedLineMap(lineItemNames, vendorId),
    ]);

    const vendorBrandIds = brandVendors.map((bv) => bv.brandId);
    const vendorBrandNames = brands
      .filter((b) => vendorBrandIds.includes(b.id))
      .map((b) => b.name);
    const additionalPrompt = customPromptSetting?.value?.trim() || "";

    const candidateMap = new Map<string, IndexedCandidate>();
    for (const p of allActive) {
      const fp = parseProductFingerprint(p.name, [p.brand.name, ...vendorBrandNames]);
      candidateMap.set(p.id, {
        id: p.id,
        name: p.name,
        sku: p.sku,
        isVendorMatch:
          Boolean(vendorId && p.reorderVendorId === vendorId) ||
          vendorBrandIds.includes(p.brandId),
        alnum: normalizeAlnum(p.name),
        fp,
        effectiveSpeed: effectiveCandidateSpeed(fp, p.sku),
      });
    }

    const candidates = Array.from(candidateMap.values());
    const candidatesByCode = new Map<string, IndexedCandidate[]>();
    for (const c of candidates) {
      for (const code of [c.alnum, normalizeAlnum(c.sku)]) {
        if (!code || code.length < 4) continue;
        const list = candidatesByCode.get(code) ?? [];
        if (!list.some((x) => x.id === c.id)) {
          list.push(c);
          candidatesByCode.set(code, list);
        }
      }
    }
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

      // 0. Self-Learning Memory (explicit Confirm / Change Match / Treat as New + past Vendor Bills)
      const normKey = normalizeSupplierLineKey(lineName);
      const learned = normKey ? learnedMap.get(normKey) : undefined;
      if (learned?.kind === "treat_as_new") {
        results[idx] = {
          matchedProductId: null,
          matchedProductName: null,
          matchedProductSku: null,
          matchStatus: "new",
          remembered: true,
        };
        continue;
      }
      if (learned?.kind === "matched") {
        const learnedProd = candidateMap.get(learned.productId);
        if (learnedProd) {
          results[idx] = {
            matchedProductId: learnedProd.id,
            matchedProductName: learnedProd.name,
            matchedProductSku: learnedProd.sku,
            matchStatus: "confirmed",
            remembered: true,
          };
          continue;
        }
      }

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

      // 1b-bis. Embedded supplier/manufacturer part code matching exact catalog name or SKU
      // (e.g., "ECSHG318130 - CASSETTE SPROCKET, CS-HG31..." -> catalog name "ECSHG318130").
      let partMatched: IndexedCandidate | null = null;
      for (const tok of extractPartCodeTokens(lineName)) {
        const hits = candidatesByCode.get(tok);
        if (!hits || hits.length === 0) continue;
        if (hits.length === 1) {
          partMatched = hits[0];
          break;
        }
        const vendorHits = hits.filter((c) => c.isVendorMatch);
        if (vendorHits.length === 1) {
          partMatched = vendorHits[0];
          break;
        }
      }
      if (partMatched) {
        results[idx] = {
          matchedProductId: partMatched.id,
          matchedProductName: partMatched.name,
          matchedProductSku: partMatched.sku,
          matchStatus: "confirmed",
        };
        continue;
      }

      // 1c. Order-independent Structured Bicycle Fingerprint match
      //     (e.g. "DAUNTLESS21S29TYELLOW BLUE" === "DAUNTLESS 29T MS YELLOW BLU",
      //      and "DAUNTLESS29TGREYBLACK" [no 21S => SS] === "DAUNTLESS 29T SS GRY BLACK")
      const qFp = lineFps[idx];
      const exactFpHits: Array<{ c: IndexedCandidate; score: number }> = [];
      for (const c of candidates) {
        const cmp = compareProductFingerprints(qFp, c.fp, {
          candidateSku: c.sku,
          isVendorMatch: c.isVendorMatch,
          unlabeledBicycleIsSingleSpeed: true,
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
      const lineSpeed: "ms" | "ss" | null = qFp.speed ?? (qFp.wheelSize ? "ss" : null);
      const topForLine = candidates
        .filter((c) => {
          if (qFp.wheelSize && c.fp.wheelSize && qFp.wheelSize !== c.fp.wheelSize) return false;
          if (lineSpeed && c.effectiveSpeed && lineSpeed !== c.effectiveSpeed) return false;
          return true;
        })
        .map((c) => ({
          c,
          score: compareProductFingerprints(qFp, c.fp, {
            candidateSku: c.sku,
            isVendorMatch: c.isVendorMatch,
            unlabeledBicycleIsSingleSpeed: true,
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
        speed: lineFps[idx].speed ?? (lineFps[idx].wheelSize ? "ss" : null),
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
            const qFp = lineFps[m.index];
            const lineSpeed: "ms" | "ss" | null = qFp ? (qFp.speed ?? (qFp.wheelSize ? "ss" : null)) : null;
            const sizeConflict =
              Boolean(qFp?.wheelSize && matchedProd?.fp.wheelSize && qFp.wheelSize !== matchedProd.fp.wheelSize);
            const speedConflict =
              Boolean(lineSpeed && matchedProd?.effectiveSpeed && lineSpeed !== matchedProd.effectiveSpeed);
            if (matchedProd && !sizeConflict && !speedConflict) {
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

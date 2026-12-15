import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logger";
import { discoverOfficialProductUrl } from "./brand-websites";

const log = createLogger("products:brand-enrichment");

export type CategorySpecType =
  | "BICYCLE"
  | "ECYCLE"
  | "SCOOTER"
  | "RC_CAR"
  | "ACCESSORY"
  | "SPARE"
  | "OTHER";

export const CATEGORY_SPEC_TEMPLATES: Record<CategorySpecType, string[]> = {
  BICYCLE: ["Frame Material", "Wheel Size", "Gears / Speed", "Brakes", "Suspension", "Weight", "Recommended Rider Height"],
  ECYCLE: ["Motor Power", "Battery Capacity", "Range Per Charge", "Charging Time", "Top Speed", "Frame Material", "Wheel Size", "Brakes"],
  SCOOTER: ["Deck Material", "Wheel Size", "Max Load", "Foldable", "Brake Type", "Recommended Age"],
  RC_CAR: ["Scale", "Drive Type", "Battery / Voltage", "Control Range", "Run Time", "Top Speed"],
  ACCESSORY: ["Material", "Dimensions", "Weight", "Mounting / Fitment", "Water Resistance"],
  SPARE: ["Part Type", "Material", "Thread / Size", "Compatible Wheel Sizes", "Compatible Models"],
  OTHER: ["Material", "Dimensions", "Weight", "Key Feature"],
};

export function inferCategorySpecType(categoryName?: string | null): CategorySpecType {
  const n = (categoryName || "").toLowerCase();
  if (/e.?cycle|electric/i.test(n)) return "ECYCLE";
  if (/scooter/i.test(n)) return "SCOOTER";
  if (/rc\s*car|remote/i.test(n)) return "RC_CAR";
  if (/spare|part|tyre|tube|brake|chain|pedal|saddle/i.test(n)) return "SPARE";
  if (/accessor|helmet|lock|light|bell|bottle|stand|pump/i.test(n)) return "ACCESSORY";
  if (/cycle|mtb|hybrid|road|kids|bmx|26|27\.5|29|24|20|16|14|12|700c/i.test(n)) return "BICYCLE";
  return "OTHER";
}

interface ScrapedPageData {
  url: string;
  title: string | null;
  description: string | null;
  images: string[];
  modelNumber: string | null;
  partNumber: string | null;
  specifications: Record<string, string>;
  manuals: Array<{ title: string; url: string }>;
  certificates: Array<{ name: string; issuer: string; url: string }>;
  warrantyTerms: string | null;
  warrantyMonths: number | null;
  textSnippet: string;
}

function stripTags(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function resolveUrl(href: string, baseUrl: string): string | null {
  try {
    const u = new URL(href, baseUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.toString();
  } catch {
    return null;
  }
}

/**
 * Deterministic official-website parser (JSON-LD Product, OpenGraph, spec tables/dl, PDF manuals/certs, warranty text).
 * Works with zero AI configuration and never fabricates missing fields.
 */
async function fetchAndParseOfficialPage(url: string): Promise<ScrapedPageData> {
  const res = await fetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 (compatible; BCH-Catalog-Bot/1.0)",
      Accept: "text/html,application/xhtml+xml",
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    throw new Error(`Official site returned HTTP ${res.status}`);
  }
  const html = await res.text();

  const images: string[] = [];
  const specifications: Record<string, string> = {};
  const manuals: Array<{ title: string; url: string }> = [];
  const certificates: Array<{ name: string; issuer: string; url: string }> = [];
  let title: string | null = null;
  let description: string | null = null;
  let modelNumber: string | null = null;
  let partNumber: string | null = null;

  const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  if (titleMatch) title = stripTags(titleMatch[1]);

  const ogImgRe = /<meta[^>]+(?:property|name)=["'](?:og:image|twitter:image)["'][^>]+content=["']([^"']+)["']/gi;
  let m: RegExpExecArray | null;
  while ((m = ogImgRe.exec(html)) !== null) {
    const resolved = resolveUrl(m[1], url);
    if (resolved && !images.includes(resolved)) images.push(resolved);
  }

  const descMatch = html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i);
  if (descMatch) description = stripTags(descMatch[1]);

  // 1. Parse JSON-LD Product blocks
  const jsonLdRe = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  while ((m = jsonLdRe.exec(html)) !== null) {
    try {
      const parsed = JSON.parse(m[1].trim()) as unknown;
      const nodes = Array.isArray(parsed)
        ? parsed
        : typeof parsed === "object" && parsed && "@graph" in parsed && Array.isArray((parsed as { "@graph": unknown[] })["@graph"])
          ? (parsed as { "@graph": unknown[] })["@graph"]
          : [parsed];
      for (const node of nodes) {
        if (!node || typeof node !== "object") continue;
        const rec = node as Record<string, unknown>;
        const typ = String(rec["@type"] ?? "").toLowerCase();
        if (!typ.includes("product")) continue;
        if (typeof rec.name === "string" && !title) title = rec.name.trim();
        if (typeof rec.description === "string" && !description) description = stripTags(rec.description);
        if (typeof rec.model === "string" && !modelNumber) modelNumber = rec.model.trim();
        if (typeof rec.mpn === "string" && !partNumber) partNumber = rec.mpn.trim();
        const rawImgs = Array.isArray(rec.image) ? rec.image : typeof rec.image === "string" ? [rec.image] : [];
        for (const ri of rawImgs) {
          if (typeof ri === "string") {
            const resolved = resolveUrl(ri, url);
            if (resolved && !images.includes(resolved)) images.push(resolved);
          }
        }
        if (Array.isArray(rec.additionalProperty)) {
          for (const prop of rec.additionalProperty) {
            if (prop && typeof prop === "object") {
              const pRec = prop as { name?: unknown; value?: unknown };
              if (typeof pRec.name === "string" && (typeof pRec.value === "string" || typeof pRec.value === "number")) {
                specifications[pRec.name.trim()] = String(pRec.value).trim();
              }
            }
          }
        }
      }
    } catch {
      /* ignore malformed JSON-LD */
    }
  }

  // 2. Parse HTML <tr><th>/<td> pairs for spec tables
  const trRe = /<tr[^>]*>\s*<t[hd][^>]*>([\s\S]*?)<\/t[hd]>\s*<td[^>]*>([\s\S]*?)<\/td>\s*<\/tr>/gi;
  while ((m = trRe.exec(html)) !== null) {
    const k = stripTags(m[1]);
    const v = stripTags(m[2]);
    if (k && v && k.length <= 60 && v.length <= 240 && !specifications[k]) {
      specifications[k] = v;
    }
  }

  // 3. Parse PDF / Manual / Certificate links
  const linkRe = /<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  while ((m = linkRe.exec(html)) !== null) {
    const href = m[1];
    const label = stripTags(m[2]);
    if (!/\.pdf(\?|$)|manual|user.?guide|warranty|certificate|bis|iso|en.?15194/i.test(`${href} ${label}`)) {
      continue;
    }
    const resolved = resolveUrl(href, url);
    if (!resolved) continue;
    if (/cert|bis|iso|rohs|ce\b|en.?15194/i.test(`${href} ${label}`)) {
      if (!certificates.some((c) => c.url === resolved)) {
        certificates.push({ name: label || "Official Certificate", issuer: "", url: resolved });
      }
    } else if (/manual|guide|spec.?sheet|\.pdf/i.test(`${href} ${label}`)) {
      if (!manuals.some((x) => x.url === resolved)) {
        manuals.push({ title: label || "Product Manual", url: resolved });
      }
    }
  }

  // 4. Extract warranty sentence if present in page text
  const textSnippet = stripTags(html).slice(0, 12_000);
  let warrantyTerms: string | null = null;
  let warrantyMonths: number | null = null;
  const warrantyMatch = textSnippet.match(/([^.]{0,80}\bwarranty\b[^.]{0,180}\.)/i);
  if (warrantyMatch) {
    warrantyTerms = warrantyMatch[1].trim();
    const yrMatch = warrantyTerms.match(/(\d+)\s*(?:year|yr)s?/i);
    const moMatch = warrantyTerms.match(/(\d+)\s*(?:month|mo)s?/i);
    if (yrMatch) warrantyMonths = Number.parseInt(yrMatch[1], 10) * 12;
    else if (moMatch) warrantyMonths = Number.parseInt(moMatch[1], 10);
  }

  return {
    url,
    title,
    description,
    images: images.slice(0, 8),
    modelNumber,
    partNumber,
    specifications,
    manuals: manuals.slice(0, 8),
    certificates: certificates.slice(0, 8),
    warrantyTerms,
    warrantyMonths,
    textSnippet,
  };
}

const ENRICHMENT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    "matchConfidence",
    "modelNumber",
    "partNumber",
    "sizeLabel",
    "specifications",
    "compatibility",
    "warrantyMonths",
    "warrantyTerms",
    "componentWarranties",
    "manuals",
    "certificates",
    "sourceUrls",
    "conflictNotes",
  ],
  properties: {
    matchConfidence: { type: "string", enum: ["HIGH", "MEDIUM", "LOW"] },
    modelNumber: { type: "string" },
    partNumber: { type: "string" },
    sizeLabel: { type: "string" },
    specifications: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["key", "value"],
        properties: {
          key: { type: "string" },
          value: { type: "string" },
        },
      },
    },
    compatibility: { type: "array", items: { type: "string" } },
    warrantyMonths: { type: "integer" },
    warrantyTerms: { type: "string" },
    componentWarranties: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["component", "months", "terms"],
        properties: {
          component: { type: "string" },
          months: { type: "integer" },
          terms: { type: "string" },
        },
      },
    },
    manuals: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["title", "url"],
        properties: {
          title: { type: "string" },
          url: { type: "string" },
        },
      },
    },
    certificates: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "issuer", "url"],
        properties: {
          name: { type: "string" },
          issuer: { type: "string" },
          url: { type: "string" },
        },
      },
    },
    sourceUrls: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["label", "url"],
        properties: {
          label: { type: "string" },
          url: { type: "string" },
        },
      },
    },
    conflictNotes: { type: "string" },
  },
} as const;

interface RawEnrichmentPayload {
  matchConfidence: "HIGH" | "MEDIUM" | "LOW";
  modelNumber: string;
  partNumber: string;
  sizeLabel: string;
  specifications: Array<{ key: string; value: string }>;
  compatibility: string[];
  warrantyMonths: number;
  warrantyTerms: string;
  componentWarranties: Array<{ component: string; months: number; terms: string }>;
  manuals: Array<{ title: string; url: string }>;
  certificates: Array<{ name: string; issuer: string; url: string }>;
  sourceUrls: Array<{ label: string; url: string }>;
  conflictNotes: string;
}

/**
 * Non-blocking official brand information retrieval.
 * 1. Resolves official source URL (explicit parameter, catalogProfile.sourceUrls, or linked LmsProduct.sources).
 * 2. Deterministically parses JSON-LD, OpenGraph, HTML spec tables, PDF manuals/certificates, and warranty text (works without AI).
 * 3. If an AI provider is configured, enhances extraction from the retrieved page; if AI is unavailable, stages the deterministic parse.
 * 4. NEVER auto-publishes; always stages in ProductEnrichmentReview for human verification.
 */
export async function runProductBrandEnrichment(
  productId: string,
  explicitSourceUrl?: string
): Promise<{ ok: boolean; status: string; mode?: "DETERMINISTIC" | "AI_AND_WEB" | "AI_ONLY" }> {
  const product = await prisma.product.findUnique({
    where: { id: productId },
    include: {
      brand: { select: { name: true } },
      category: { select: { name: true } },
      catalogProfile: true,
      lmsProducts: { select: { sources: true, specs: true, imageUrl: true }, take: 1 },
    },
  });

  if (!product) {
    return { ok: false, status: "NOT_FOUND" };
  }

  const specType = inferCategorySpecType(product.category?.name);
  const templateKeys = CATEGORY_SPEC_TEMPLATES[specType];

  await prisma.productCatalogProfile.upsert({
    where: { productId },
    create: {
      productId,
      categorySpecType: specType,
      enrichmentStatus: "RUNNING",
    },
    update: {
      enrichmentStatus: "RUNNING",
      lastEnrichError: null,
    },
  });

  // Discover official source URL (explicit -> saved -> LMS -> official brand site search)
  const existingSources = Array.isArray(product.catalogProfile?.sourceUrls)
    ? (product.catalogProfile!.sourceUrls as Array<{ url?: string }>)
    : [];
  const lmsSources = Array.isArray(product.lmsProducts[0]?.sources)
    ? (product.lmsProducts[0].sources as Array<{ url?: string }>)
    : [];
  let candidateUrl =
    explicitSourceUrl?.trim() ||
    existingSources.find((s) => typeof s.url === "string" && s.url.startsWith("http"))?.url ||
    lmsSources.find((s) => typeof s.url === "string" && s.url.startsWith("http"))?.url ||
    null;

  if (!candidateUrl) {
    const discovered = await discoverOfficialProductUrl(product.name, product.brand?.name);
    if (discovered) {
      candidateUrl = discovered.url;
    }
  }

  let scraped: ScrapedPageData | null = null;
  let scrapeError: string | null = null;
  if (candidateUrl) {
    try {
      scraped = await fetchAndParseOfficialPage(candidateUrl);
    } catch (err) {
      scrapeError = err instanceof Error ? err.message : String(err);
      log.warn("official website fetch failed", { productId, url: candidateUrl, message: scrapeError });
    }
  }

  const nowIso = new Date().toISOString();

  // Deterministic official-website extraction only (zero AI/LLM calls)
  if (scraped) {
    const hasContent =
      Object.keys(scraped.specifications).length > 0 ||
      scraped.images.length > 0 ||
      scraped.manuals.length > 0 ||
      scraped.certificates.length > 0 ||
      Boolean(scraped.warrantyTerms);

    const proposedData = {
      categorySpecType: specType,
      modelNumber: scraped.modelNumber,
      partNumber: scraped.partNumber,
      sizeLabel: null,
      imageUrls: scraped.images,
      specifications: scraped.specifications,
      compatibility: [],
      warrantyMonths: scraped.warrantyMonths,
      warrantyTerms: scraped.warrantyTerms,
      componentWarranties: [],
      manuals: scraped.manuals.map((m) => ({ ...m, verifiedAt: nowIso })),
      certificates: scraped.certificates.map((c) => ({ ...c, verifiedAt: nowIso })),
    };

    await stageEnrichmentReview(productId, {
      matchConfidence: hasContent ? "MEDIUM" : "LOW",
      proposedData,
      sourceUrls: [{ label: scraped.title || "Official Product Page", url: scraped.url, fetchedAt: nowIso }],
      conflictNotes: "Retrieved deterministically from official URL.",
    });

    log.info("deterministic web enrichment staged for review", {
      productId,
      url: scraped.url,
      specsCount: Object.keys(scraped.specifications).length,
    });
    return { ok: true, status: "NEEDS_REVIEW", mode: "DETERMINISTIC" };
  }

  const msg = scrapeError
    ? `Official website fetch failed (${scrapeError})`
    : "No official brand URL matched this product yet — run the Standalone Scraper or paste an Official URL.";

  log.warn("brand enrichment could not retrieve data", { productId, message: msg });
  await prisma.productCatalogProfile.update({
    where: { productId },
    data: {
      enrichmentStatus: "FAILED",
      lastEnrichError: msg.slice(0, 300),
    },
  });
  return { ok: false, status: "FAILED" };
}

async function stageEnrichmentReview(
  productId: string,
  payload: {
    matchConfidence: string;
    proposedData: Record<string, unknown>;
    sourceUrls: Array<{ label: string; url: string; fetchedAt: string }>;
    conflictNotes: string | null;
  }
) {
  await prisma.$transaction(async (tx) => {
    await tx.productEnrichmentReview.updateMany({
      where: { productId, status: "PENDING" },
      data: { status: "REJECTED", conflictNotes: "Superseded by newer enrichment run" },
    });

    await tx.productEnrichmentReview.create({
      data: {
        productId,
        status: "PENDING",
        matchConfidence: payload.matchConfidence,
        proposedData: payload.proposedData as Prisma.InputJsonValue,
        sourceUrls: payload.sourceUrls as Prisma.InputJsonValue,
        conflictNotes: payload.conflictNotes,
      },
    });

    await tx.productCatalogProfile.update({
      where: { productId },
      data: {
        enrichmentStatus: "NEEDS_REVIEW",
        lastEnrichedAt: new Date(),
        lastEnrichError: null,
      },
    });
  });
}

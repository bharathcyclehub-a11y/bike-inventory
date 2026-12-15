export const dynamic = "force-dynamic";

import { NextRequest, after } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { runProductBrandEnrichment } from "@/lib/products/brand-enrichment";
import { createLogger } from "@/lib/logger";

const log = createLogger("api:catalog:enrich");

const enrichSchema = z.object({
  productIds: z.array(z.string().min(1)).min(1).max(25),
  sourceUrl: z.string().trim().url().max(500).optional(),
});

/**
 * POST /api/catalog/products/enrich
 * Queues non-blocking official brand retrieval via Next.js `after()` (no cron/setInterval).
 * Results are always staged in ProductEnrichmentReview for human verification.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await requireFeature("product_catalog", "fetch");
    const body = await req.json().catch(() => null);
    const parsed = enrichSchema.safeParse(body);
    if (!parsed.success) {
      return errorResponse(parsed.error.issues[0]?.message ?? "Invalid enrich payload", 400);
    }

    const ids = [...new Set(parsed.data.productIds)];
    const sourceUrl = parsed.data.sourceUrl;

    await Promise.all(
      ids.map((productId) =>
        prisma.productCatalogProfile.upsert({
          where: { productId },
          create: { productId, enrichmentStatus: "QUEUED" },
          update: { enrichmentStatus: "QUEUED", lastEnrichError: null },
        })
      )
    );

    after(async () => {
      for (const productId of ids) {
        await runProductBrandEnrichment(productId, ids.length === 1 ? sourceUrl : undefined).catch((err) => {
          log.error("background enrichment error", {
            productId,
            message: err instanceof Error ? err.message : String(err),
          });
        });
      }
    });

    log.info("queued product brand enrichment", { count: ids.length, userId: user.id });
    return successResponse({ queued: ids.length, productIds: ids });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("enrich POST failed", { message: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to queue brand enrichment", 500);
  }
}

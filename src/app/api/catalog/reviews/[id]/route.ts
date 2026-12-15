export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { createLogger } from "@/lib/logger";

const log = createLogger("api:catalog:reviews");

const reviewDecisionSchema = z.object({
  decision: z.enum(["APPROVE", "REJECT"]),
  note: z.string().trim().max(500).optional(),
});

/**
 * POST /api/catalog/reviews/[id]
 * Approves or rejects an AI-fetched official brand enrichment proposal.
 * On APPROVE, merges only fields NOT marked in `manualOverrides`, preserving all manual corrections.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await requireFeature("product_catalog", "approve");
    const { id } = await params;

    const body = await req.json().catch(() => null);
    const parsed = reviewDecisionSchema.safeParse(body);
    if (!parsed.success) {
      return errorResponse(parsed.error.issues[0]?.message ?? "Invalid review decision", 400);
    }

    const review = await prisma.productEnrichmentReview.findUnique({
      where: { id },
      include: {
        product: {
          include: { catalogProfile: true },
        },
      },
    });

    if (!review) return errorResponse("Enrichment review not found", 404);
    if (review.status !== "PENDING") {
      return errorResponse(`Review is already ${review.status}`, 409);
    }

    if (parsed.data.decision === "REJECT") {
      await prisma.$transaction(async (tx) => {
        await tx.productEnrichmentReview.update({
          where: { id },
          data: {
            status: "REJECTED",
            conflictNotes: parsed.data.note ?? review.conflictNotes,
            reviewedAt: new Date(),
            reviewedById: user.id,
          },
        });
        await tx.productCatalogProfile.upsert({
          where: { productId: review.productId },
          create: { productId: review.productId, enrichmentStatus: "IDLE" },
          update: { enrichmentStatus: "IDLE" },
        });
      });
      log.info("enrichment review rejected", { reviewId: id, productId: review.productId, userId: user.id });
      return successResponse({ status: "REJECTED" });
    }

    // APPROVE: merge only non-manually-overridden fields
    const proposed = (review.proposedData ?? {}) as Record<string, unknown>;
    const existingProfile = review.product.catalogProfile;
    const overrides = (existingProfile?.manualOverrides as Record<string, boolean> | null) ?? {};

    await prisma.$transaction(async (tx) => {
      await tx.product.update({
        where: { id: review.productId },
        data: {
          ...(!overrides.modelNumber && typeof proposed.modelNumber === "string" && proposed.modelNumber
            ? { modelNumber: proposed.modelNumber }
            : {}),
          ...(!overrides.partNumber && typeof proposed.partNumber === "string" && proposed.partNumber
            ? { partNumber: proposed.partNumber }
            : {}),
          ...(!overrides.sizeLabel && typeof proposed.sizeLabel === "string" && proposed.sizeLabel
            ? { sizeLabel: proposed.sizeLabel }
            : {}),
          ...(Array.isArray(proposed.imageUrls) &&
          proposed.imageUrls.length > 0 &&
          review.product.imageUrls.length === 0
            ? {
                imageUrls: (proposed.imageUrls as unknown[]).filter(
                  (u): u is string => typeof u === "string" && u.startsWith("http")
                ),
              }
            : {}),
        },
      });

      const mergedSpecs = overrides.specifications
        ? existingProfile?.specifications ?? {}
        : {
            ...((proposed.specifications as Record<string, string>) ?? {}),
            ...((existingProfile?.specifications as Record<string, string>) ?? {}),
          };

      await tx.productCatalogProfile.upsert({
        where: { productId: review.productId },
        create: {
          productId: review.productId,
          categorySpecType: (proposed.categorySpecType as string) ?? null,
          specifications: mergedSpecs as Prisma.InputJsonValue,
          compatibility: Array.isArray(proposed.compatibility) ? (proposed.compatibility as string[]) : [],
          manuals: (proposed.manuals ?? []) as Prisma.InputJsonValue,
          certificates: (proposed.certificates ?? []) as Prisma.InputJsonValue,
          warrantyTerms: typeof proposed.warrantyTerms === "string" ? proposed.warrantyTerms : null,
          warrantyMonths: typeof proposed.warrantyMonths === "number" ? proposed.warrantyMonths : null,
          componentWarranties: (proposed.componentWarranties ?? []) as Prisma.InputJsonValue,
          sourceUrls: (review.sourceUrls ?? []) as Prisma.InputJsonValue,
          verifiedAt: new Date(),
          verifiedById: user.id,
          enrichmentStatus: "VERIFIED",
        },
        update: {
          ...(!overrides.specifications ? { specifications: mergedSpecs as Prisma.InputJsonValue } : {}),
          ...(!overrides.compatibility && Array.isArray(proposed.compatibility)
            ? { compatibility: proposed.compatibility as string[] }
            : {}),
          ...(!overrides.manuals && Array.isArray(proposed.manuals)
            ? { manuals: proposed.manuals as Prisma.InputJsonValue }
            : {}),
          ...(!overrides.certificates && Array.isArray(proposed.certificates)
            ? { certificates: proposed.certificates as Prisma.InputJsonValue }
            : {}),
          ...(!overrides.warrantyTerms && typeof proposed.warrantyTerms === "string"
            ? { warrantyTerms: proposed.warrantyTerms }
            : {}),
          ...(!overrides.warrantyMonths && typeof proposed.warrantyMonths === "number"
            ? { warrantyMonths: proposed.warrantyMonths }
            : {}),
          ...(!overrides.componentWarranties && Array.isArray(proposed.componentWarranties)
            ? { componentWarranties: proposed.componentWarranties as Prisma.InputJsonValue }
            : {}),
          ...(!overrides.sourceUrls ? { sourceUrls: (review.sourceUrls ?? []) as Prisma.InputJsonValue } : {}),
          verifiedAt: new Date(),
          verifiedById: user.id,
          enrichmentStatus: "VERIFIED",
        },
      });

      await tx.productEnrichmentReview.update({
        where: { id },
        data: {
          status: "APPROVED",
          reviewedAt: new Date(),
          reviewedById: user.id,
        },
      });
    });

    log.info("enrichment review approved", { reviewId: id, productId: review.productId, userId: user.id });
    return successResponse({ status: "APPROVED" });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("enrichment review POST failed", { message: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to process enrichment review", 500);
  }
}

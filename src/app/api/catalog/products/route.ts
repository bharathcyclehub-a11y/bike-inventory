export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse, parseSearchParams } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { userCan } from "@/lib/rbac";
import { createLogger } from "@/lib/logger";

const log = createLogger("api:catalog:products");

function categoryFilterForSpecType(specType?: string): Prisma.ProductWhereInput | undefined {
  switch (specType) {
    case "ECYCLE":
      return {
        OR: [
          { category: { name: { contains: "E-BIKE", mode: "insensitive" } } },
          { category: { name: { contains: "E-CYCLE", mode: "insensitive" } } },
          { category: { name: { contains: "E-BICYCLE", mode: "insensitive" } } },
          { category: { name: { contains: "ELECTRIC", mode: "insensitive" } } },
          { category: { name: { contains: "E BIKE", mode: "insensitive" } } },
          { category: { name: { contains: "E CYCLE", mode: "insensitive" } } },
        ],
      };
    case "SCOOTER":
      return { OR: [{ category: { name: { contains: "SCOOTER", mode: "insensitive" } } }, { category: { name: { contains: "TRI CYCLE", mode: "insensitive" } } }] };
    case "RC_CAR":
      return { OR: [{ category: { name: { contains: "MINI CAR", mode: "insensitive" } } }, { category: { name: { contains: "TOYS", mode: "insensitive" } } }] };
    case "ACCESSORY":
      return { OR: [{ category: { name: { contains: "ACCESSOR", mode: "insensitive" } } }, { category: { name: { contains: "GOGGLES", mode: "insensitive" } } }] };
    case "SPARE":
      return { category: { name: { contains: "SPARE", mode: "insensitive" } } };
    case "BICYCLE":
      return {
        category: {
          name: {
            in: [
              "12", "14", "16", "20", "24", "24 SS", "24 MS", "26", "26 SS", "26 MS",
              "27.5", "27.5 SS", "27.5MS", "28 MS", "29", "29 SS", "29 MS",
              "700C", "700C SS", "700C MS", "Mountain Bikes (MTB)", "BIKE",
            ],
          },
        },
      };
    default:
      return undefined;
  }
}

/**
 * GET /api/catalog/products
 * Centralised Product Master listing across all categories.
 * Financial fields (costPrice) are strictly gated by `cost_price.view`.
 */
export async function GET(req: NextRequest) {
  try {
    const user = await requireFeature("product_catalog", "view");
    const canCostPrice = await userCan(user.id, "cost_price", "view");
    const { page, limit, skip, search, searchParams } = parseSearchParams(req.url);

    const categoryId = searchParams.get("categoryId") || undefined;
    const brandId = searchParams.get("brandId") || undefined;
    const specType = searchParams.get("specType") || undefined;
    const statusFilter = searchParams.get("statusFilter") || undefined;
    const needsReviewOnly = searchParams.get("needsReview") === "1" || statusFilter === "NEEDS_REVIEW";

    const specClause = categoryFilterForSpecType(specType);

    const statusClause: Prisma.ProductWhereInput | undefined = needsReviewOnly
      ? {
          OR: [
            { enrichmentReviews: { some: { status: "PENDING" } } },
            { catalogProfile: { enrichmentStatus: "NEEDS_REVIEW" } },
          ],
        }
      : statusFilter === "VERIFIED"
        ? { catalogProfile: { enrichmentStatus: "VERIFIED" } }
        : statusFilter === "FAILED"
          ? { catalogProfile: { enrichmentStatus: "FAILED" } }
          : statusFilter === "MISSING"
            ? {
                OR: [
                  { catalogProfile: { is: null } },
                  { catalogProfile: { enrichmentStatus: "IDLE" } },
                ],
              }
            : undefined;

    const andClauses: Prisma.ProductWhereInput[] = [];
    if (specClause) andClauses.push(specClause);
    if (statusClause) andClauses.push(statusClause);
    if (search) {
      andClauses.push({
        OR: [
          { name: { contains: search, mode: "insensitive" } },
          { sku: { contains: search, mode: "insensitive" } },
          { modelNumber: { contains: search, mode: "insensitive" } },
          { partNumber: { contains: search, mode: "insensitive" } },
          { brand: { name: { contains: search, mode: "insensitive" } } },
        ],
      });
    }

    const where: Prisma.ProductWhereInput = {
      status: "ACTIVE",
      ...(categoryId ? { categoryId } : {}),
      ...(brandId ? { brandId } : {}),
      ...(andClauses.length > 0 ? { AND: andClauses } : {}),
    };

    const [
      items,
      total,
      totalActive,
      verifiedCount,
      pendingReviewCount,
      failedCount,
      idleCount,
    ] = await Promise.all([
      prisma.product.findMany({
        where,
        select: {
          id: true,
          sku: true,
          name: true,
          color: true,
          modelNumber: true,
          partNumber: true,
          sizeLabel: true,
          variantGroup: true,
          imageUrls: true,
          mrp: true,
          sellingPrice: true,
          costPrice: canCostPrice,
          publicQrEnabled: true,
          publicQrToken: true,
          trackingMode: true,
          brand: { select: { id: true, name: true } },
          category: { select: { id: true, name: true } },
          catalogProfile: {
            select: {
              categorySpecType: true,
              enrichmentStatus: true,
              verifiedAt: true,
              lastEnrichedAt: true,
              warrantyMonths: true,
              specifications: true,
            },
          },
          _count: {
            select: {
              enrichmentReviews: { where: { status: "PENDING" } },
            },
          },
        },
        orderBy: [{ name: "asc" }],
        skip,
        take: limit,
      }),
      prisma.product.count({ where }),
      prisma.product.count({ where: { status: "ACTIVE" } }),
      prisma.productCatalogProfile.count({ where: { enrichmentStatus: "VERIFIED", product: { status: "ACTIVE" } } }),
      prisma.productEnrichmentReview.count({ where: { status: "PENDING", product: { status: "ACTIVE" } } }),
      prisma.productCatalogProfile.count({ where: { enrichmentStatus: "FAILED", product: { status: "ACTIVE" } } }),
      prisma.productCatalogProfile.count({ where: { enrichmentStatus: "IDLE", product: { status: "ACTIVE" } } }),
    ]);

    const profiledCount = await prisma.productCatalogProfile.count({ where: { product: { status: "ACTIVE" } } });
    const missingCount = Math.max(0, totalActive - profiledCount + idleCount);

    log.debug("catalog products listed", { count: items.length, total });

    return successResponse({
      items,
      total,
      page,
      limit,
      summary: {
        totalActive,
        verifiedCount,
        pendingReviewCount,
        failedCount,
        missingCount,
      },
      pendingReviewCount,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("catalog products GET failed", { message: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to load Product Master", 500);
  }
}

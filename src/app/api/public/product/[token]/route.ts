export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { createLogger } from "@/lib/logger";

const log = createLogger("api:public:product");

const NOT_FOUND_MSG = "Product information is not available or link has been revoked.";

/**
 * GET /api/public/product/[token]
 * PUBLIC — no authentication required.
 * Resolves an opaque `publicQrToken` on Product or InventoryUnit and returns ONLY
 * approved public product & warranty information (never prices, stock, costs, or PII).
 */
export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ token: string }> }
) {
  try {
    const { token } = await params;
    const clean = decodeURIComponent(token || "").trim();
    if (!clean || clean.length < 8 || clean.length > 64) {
      return errorResponse(NOT_FOUND_MSG, 404);
    }

    const selectProduct = {
      name: true,
      description: true,
      color: true,
      modelNumber: true,
      partNumber: true,
      sizeLabel: true,
      imageUrls: true,
      status: true,
      publicQrEnabled: true,
      brand: { select: { name: true } },
      category: { select: { name: true } },
      catalogProfile: {
        select: {
          specifications: true,
          compatibility: true,
          manuals: true,
          certificates: true,
          warrantyTerms: true,
          warrantyMonths: true,
          componentWarranties: true,
          verifiedAt: true,
        },
      },
    } as const;

    let product = await prisma.product.findUnique({
      where: { publicQrToken: clean },
      select: selectProduct,
    });

    if (!product) {
      const unit = await prisma.inventoryUnit.findUnique({
        where: { publicQrToken: clean },
        select: { product: { select: selectProduct } },
      });
      product = unit?.product ?? null;
    }

    if (!product || product.status !== "ACTIVE" || !product.publicQrEnabled) {
      return errorResponse(NOT_FOUND_MSG, 404);
    }

    const prof = product.catalogProfile;

    return successResponse({
      name: product.name,
      brand: product.brand?.name ?? null,
      category: product.category?.name ?? null,
      color: product.color,
      modelNumber: product.modelNumber,
      partNumber: product.partNumber,
      sizeLabel: product.sizeLabel,
      description: product.description,
      imageUrls: product.imageUrls,
      specifications: prof?.specifications ?? {},
      compatibility: prof?.compatibility ?? [],
      manuals: prof?.manuals ?? [],
      certificates: prof?.certificates ?? [],
      warrantyMonths: prof?.warrantyMonths ?? null,
      warrantyTerms: prof?.warrantyTerms ?? null,
      componentWarranties: prof?.componentWarranties ?? [],
      verifiedAt: prof?.verifiedAt ?? null,
    });
  } catch (error) {
    log.error("public product QR lookup failed", {
      message: error instanceof Error ? error.message : String(error),
    });
    return errorResponse("Unable to load product information", 500);
  }
}

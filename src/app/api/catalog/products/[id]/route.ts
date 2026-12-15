export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { userCan } from "@/lib/rbac";
import { generateOpaqueQrToken } from "@/lib/barcode/qr-token";
import { inferCategorySpecType } from "@/lib/products/brand-enrichment";
import { createLogger } from "@/lib/logger";

const log = createLogger("api:catalog:products:id");

const updateCatalogSchema = z.object({
  modelNumber: z.string().trim().max(120).nullable().optional(),
  partNumber: z.string().trim().max(120).nullable().optional(),
  sizeLabel: z.string().trim().max(80).nullable().optional(),
  variantGroup: z.string().trim().max(120).nullable().optional(),
  description: z.string().trim().max(4000).nullable().optional(),
  imageUrls: z.array(z.string().trim().url().max(500)).max(20).optional(),
  categorySpecType: z.string().trim().max(40).nullable().optional(),
  specifications: z.record(z.string(), z.string()).optional(),
  compatibility: z.array(z.string().trim().min(1).max(160)).max(50).optional(),
  manuals: z
    .array(
      z.object({
        title: z.string().trim().min(1).max(160),
        url: z.string().trim().url().max(500),
        verifiedAt: z.string().optional(),
      })
    )
    .max(20)
    .optional(),
  certificates: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(160),
        issuer: z.string().trim().max(160).optional().default(""),
        url: z.string().trim().max(500).optional().default(""),
        verifiedAt: z.string().optional(),
      })
    )
    .max(20)
    .optional(),
  warrantyTerms: z.string().trim().max(4000).nullable().optional(),
  warrantyMonths: z.number().int().min(0).max(240).nullable().optional(),
  componentWarranties: z
    .array(
      z.object({
        component: z.string().trim().min(1).max(120),
        months: z.number().int().min(0).max(240),
        terms: z.string().trim().max(500).optional().default(""),
      })
    )
    .max(20)
    .optional(),
  sourceUrls: z
    .array(
      z.object({
        label: z.string().trim().min(1).max(120),
        url: z.string().trim().url().max(500),
        fetchedAt: z.string().optional(),
      })
    )
    .max(20)
    .optional(),
  publicQrEnabled: z.boolean().optional(),
  qrAction: z.enum(["ENSURE_TOKEN", "ROTATE_TOKEN", "REVOKE_TOKEN"]).optional(),
  packingType: z.enum(["SKD", "CKD"]).optional(),
  cyclesPerBox: z.number().int().min(1).max(2).optional(),
});

/**
 * GET /api/catalog/products/[id]
 * Returns full Product Master record + sibling variants + pending enrichment reviews.
 * Financial data (costPrice, margin, supplier invoices) strictly gated by `cost_price.view` and `bills.view`.
 */
export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await requireFeature("product_catalog", "view");
    const { id } = await params;

    const [canCostPrice, canBills, canEditCatalog, canApproveCatalog] = await Promise.all([
      userCan(user.id, "cost_price", "view"),
      userCan(user.id, "bills", "view"),
      userCan(user.id, "product_catalog", "edit"),
      userCan(user.id, "product_catalog", "approve"),
    ]);

    const product = await prisma.product.findUnique({
      where: { id },
      select: {
        id: true,
        sku: true,
        name: true,
        description: true,
        status: true,
        color: true,
        modelNumber: true,
        partNumber: true,
        sizeLabel: true,
        variantGroup: true,
        imageUrls: true,
        tags: true,
        mrp: true,
        sellingPrice: true,
        costPrice: canCostPrice,
        gstRate: true,
        hsnCode: true,
        currentStock: true,
        publicQrToken: true,
        publicQrEnabled: true,
        assemblyLevel: true,
        packingType: true,
        cyclesPerBox: true,
        brand: { select: { id: true, name: true } },
        category: { select: { id: true, name: true } },
        catalogProfile: true,
        enrichmentReviews: {
          where: { status: "PENDING" },
          orderBy: { createdAt: "desc" },
          take: 5,
        },
      },
    });

    if (!product) {
      return errorResponse("Product not found", 404);
    }

    // Sibling variants sharing variantGroup or modelNumber
    const variantWhere = product.variantGroup
      ? { variantGroup: product.variantGroup, id: { not: product.id }, status: "ACTIVE" as const }
      : product.modelNumber
        ? { modelNumber: product.modelNumber, id: { not: product.id }, status: "ACTIVE" as const }
        : null;

    const [variants, supplierInvoices] = await Promise.all([
      variantWhere
        ? prisma.product.findMany({
            where: variantWhere,
            select: {
              id: true,
              sku: true,
              name: true,
              color: true,
              sizeLabel: true,
              mrp: true,
              sellingPrice: true,
            },
            take: 25,
            orderBy: { sku: "asc" },
          })
        : Promise.resolve([]),
      canBills
        ? prisma.inboundLineItem.findMany({
            where: { productId: product.id },
            select: {
              id: true,
              quantity: true,
              rate: true,
              amount: true,
              shipment: {
                select: {
                  id: true,
                  shipmentNo: true,
                  billNo: true,
                  billDate: true,
                  vendor: { select: { name: true } },
                },
              },
            },
            orderBy: { shipment: { billDate: "desc" } },
            take: 10,
          })
        : Promise.resolve(undefined),
    ]);

    const margin =
      canCostPrice && product.costPrice !== undefined && product.sellingPrice > 0
        ? Math.round(((product.sellingPrice - product.costPrice) / product.sellingPrice) * 1000) / 10
        : undefined;

    return successResponse({
      product: {
        ...product,
        marginPercent: margin,
      },
      variants,
      supplierInvoices,
      permissions: {
        canEditCatalog,
        canApproveCatalog,
        canCostPrice,
        canBills,
      },
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("catalog product GET failed", { message: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to load Product Master record", 500);
  }
}

/**
 * PUT /api/catalog/products/[id]
 * Updates Product Master content and marks manually edited fields in `manualOverrides`
 * so automated brand retrieval never overwrites manual corrections.
 * Never alters prices, tracking settings, or stock.
 */
export async function PUT(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await requireFeature("product_catalog", "edit");
    const { id } = await params;

    const raw = await req.json().catch(() => null);
    const parsed = updateCatalogSchema.safeParse(raw);
    if (!parsed.success) {
      return errorResponse(parsed.error.issues[0]?.message ?? "Invalid Product Master update", 400);
    }
    const d = parsed.data;

    const existing = await prisma.product.findUnique({
      where: { id },
      select: {
        id: true,
        publicQrToken: true,
        publicQrEnabled: true,
        category: { select: { name: true } },
        catalogProfile: true,
      },
    });
    if (!existing) return errorResponse("Product not found", 404);

    // Handle public QR token lifecycle (ensure / rotate / revoke)
    let nextQrToken = existing.publicQrToken;
    let nextQrEnabled = d.publicQrEnabled ?? existing.publicQrEnabled;
    if (d.qrAction === "REVOKE_TOKEN") {
      nextQrToken = null;
      nextQrEnabled = false;
    } else if (d.qrAction === "ROTATE_TOKEN") {
      nextQrToken = generateOpaqueQrToken();
    } else if (d.qrAction === "ENSURE_TOKEN" || (nextQrEnabled && !nextQrToken)) {
      nextQrToken = nextQrToken || generateOpaqueQrToken();
    }

    const prevOverrides =
      (existing.catalogProfile?.manualOverrides as Record<string, boolean> | null) ?? {};
    const nextOverrides: Record<string, boolean> = { ...prevOverrides };
    for (const key of [
      "specifications",
      "compatibility",
      "manuals",
      "certificates",
      "warrantyTerms",
      "warrantyMonths",
      "componentWarranties",
      "sourceUrls",
      "modelNumber",
      "partNumber",
      "sizeLabel",
    ] as const) {
      if (d[key] !== undefined) nextOverrides[key] = true;
    }

    const specType = d.categorySpecType ?? existing.catalogProfile?.categorySpecType ?? inferCategorySpecType(existing.category?.name);

    const updated = await prisma.$transaction(async (tx) => {
      const prod = await tx.product.update({
        where: { id },
        data: {
          ...(d.modelNumber !== undefined ? { modelNumber: d.modelNumber } : {}),
          ...(d.partNumber !== undefined ? { partNumber: d.partNumber } : {}),
          ...(d.sizeLabel !== undefined ? { sizeLabel: d.sizeLabel } : {}),
          ...(d.variantGroup !== undefined ? { variantGroup: d.variantGroup } : {}),
          ...(d.description !== undefined ? { description: d.description } : {}),
          ...(d.imageUrls !== undefined ? { imageUrls: d.imageUrls } : {}),
          ...(d.packingType !== undefined ? { packingType: d.packingType } : {}),
          ...(d.cyclesPerBox !== undefined ? { cyclesPerBox: d.cyclesPerBox } : {}),
          publicQrToken: nextQrToken,
          publicQrEnabled: nextQrEnabled,
        },
        select: { id: true, sku: true, name: true, publicQrToken: true, publicQrEnabled: true },
      });

      const profile = await tx.productCatalogProfile.upsert({
        where: { productId: id },
        create: {
          productId: id,
          categorySpecType: specType,
          specifications: (d.specifications ?? {}) as Prisma.InputJsonValue,
          compatibility: d.compatibility ?? [],
          manuals: (d.manuals ?? []) as Prisma.InputJsonValue,
          certificates: (d.certificates ?? []) as Prisma.InputJsonValue,
          warrantyTerms: d.warrantyTerms ?? null,
          warrantyMonths: d.warrantyMonths ?? null,
          componentWarranties: (d.componentWarranties ?? []) as Prisma.InputJsonValue,
          sourceUrls: (d.sourceUrls ?? []) as Prisma.InputJsonValue,
          manualOverrides: nextOverrides as Prisma.InputJsonValue,
          verifiedAt: new Date(),
          verifiedById: user.id,
          enrichmentStatus: "VERIFIED",
        },
        update: {
          categorySpecType: specType,
          ...(d.specifications !== undefined ? { specifications: d.specifications as Prisma.InputJsonValue } : {}),
          ...(d.compatibility !== undefined ? { compatibility: d.compatibility } : {}),
          ...(d.manuals !== undefined ? { manuals: d.manuals as Prisma.InputJsonValue } : {}),
          ...(d.certificates !== undefined ? { certificates: d.certificates as Prisma.InputJsonValue } : {}),
          ...(d.warrantyTerms !== undefined ? { warrantyTerms: d.warrantyTerms } : {}),
          ...(d.warrantyMonths !== undefined ? { warrantyMonths: d.warrantyMonths } : {}),
          ...(d.componentWarranties !== undefined
            ? { componentWarranties: d.componentWarranties as Prisma.InputJsonValue }
            : {}),
          ...(d.sourceUrls !== undefined ? { sourceUrls: d.sourceUrls as Prisma.InputJsonValue } : {}),
          manualOverrides: nextOverrides as Prisma.InputJsonValue,
          verifiedAt: new Date(),
          verifiedById: user.id,
        },
      });

      return { prod, profile };
    });

    log.info("product catalog updated", { productId: id, userId: user.id, qrAction: d.qrAction ?? null });
    return successResponse(updated);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("catalog product PUT failed", { message: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to update Product Master", 500);
  }
}

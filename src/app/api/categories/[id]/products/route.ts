export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { errorResponse, successResponse } from "@/lib/api-utils";
import { AuthError, requireFeature } from "@/lib/auth-helpers";
import { categorySubtreeIds } from "@/lib/categories/tree";

/**
 * GET /api/categories/[id]/products
 * Lists products filed under a category (or its subtree) so managers can inspect what sits
 * inside each category and spot inactive/mis-filed items.
 */
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    await requireFeature("categories", "view");
    const { id } = await params;
    const sp = req.nextUrl.searchParams;
    const q = (sp.get("q") || "").trim();
    const includeSubtree = sp.get("includeSubtree") === "1";
    const limit = Math.min(100, Math.max(10, parseInt(sp.get("limit") || "50", 10) || 50));
    const offset = Math.max(0, parseInt(sp.get("offset") || "0", 10) || 0);

    const catIds = includeSubtree ? await categorySubtreeIds(prisma, id) : [id];

    // Never surface inactive products anywhere in the app — only active SKUs are listed.
    const baseWhere = {
      categoryId: { in: catIds },
      status: "ACTIVE" as const,
      ...(q
        ? {
            OR: [
              { name: { contains: q, mode: "insensitive" as const } },
              { sku: { contains: q, mode: "insensitive" as const } },
              { brand: { name: { contains: q, mode: "insensitive" as const } } },
            ],
          }
        : {}),
    };

    const [products, total, activeCount] = await Promise.all([
      prisma.product.findMany({
        where: baseWhere,
        select: {
          id: true,
          sku: true,
          name: true,
          status: true,
          currentStock: true,
          hsnCode: true,
          categoryId: true,
          category: { select: { id: true, name: true } },
          brand: { select: { id: true, name: true } },
        },
        orderBy: [{ name: "asc" }],
        take: limit,
        skip: offset,
      }),
      prisma.product.count({ where: baseWhere }),
      prisma.product.count({ where: { categoryId: { in: catIds }, status: "ACTIVE" } }),
    ]);

    return successResponse({
      products,
      total,
      activeCount,
      inactiveCount: 0,
      limit,
      offset,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed to load category products", 500);
  }
}

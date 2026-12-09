// `revalidate = 300` used to sit here and did nothing: both handlers call requireFeature,
// which reads cookies, so the route is dynamic and was never cached. It read as a promise
// of caching that no request ever got.
export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { categorySchema } from "@/lib/validations";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { serverCache } from "@/lib/server-cache";
import { createLogger } from "@/lib/logger";

const log = createLogger("api:categories");

// `stock.view`, NOT `categories.view`, and deliberately so: every product form reads this
// for its category dropdown. Re-guarding it on the taxonomy module would empty those
// dropdowns for anyone who is not a taxonomy admin — a silent empty list rather than an
// honest 403, which is a worse failure than the one it would prevent.
//
// Active rows by default (plan 0809-brand-category-inactive). Every picker reads this list,
// so filtering HERE is what makes "inactive" mean anything. `/categories` passes
// `includeInactive` (`1` or `true` — the vendor list spells it the second way) to show the
// retired rows with a badge.
export async function GET(req: NextRequest) {
  try {
    await requireFeature("stock", "view");
    const flag = req.nextUrl.searchParams.get("includeInactive");
    const includeInactive = flag === "1" || flag === "true";
    const enriched = await serverCache.getOrSet(
      `categories:${includeInactive ? "all" : "active"}`,
      30_000,
      async () => {
        const [categories, activeGrouped] = await Promise.all([
          prisma.category.findMany({
            where: includeInactive ? {} : { isActive: true },
            include: {
              children: { select: { id: true, name: true, isActive: true } },
              parent: { select: { id: true, name: true } },
              _count: { select: { products: true, children: true } },
            },
            orderBy: { name: "asc" },
          }),
          prisma.product.groupBy({
            by: ["categoryId"],
            where: { status: "ACTIVE" },
            _count: { id: true },
          }),
        ]);
        const activeCountByCategory = new Map<string, number>();
        for (const row of activeGrouped) {
          if (row.categoryId) {
            activeCountByCategory.set(row.categoryId, row._count.id);
          }
        }
        return categories.map((cat) => ({
          ...cat,
          activeProductsCount: activeCountByCategory.get(cat.id) ?? 0,
        }));
      }
    );
    return successResponse(enriched);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("category list failed", { message: error instanceof Error ? error.message : String(error) });
    return errorResponse(error instanceof Error ? error.message : "Failed to fetch categories", 500);
  }
}

// Creating a category IS a taxonomy change, so unlike GET this moves to the new module.
// Nothing in the UI called this before /more/categories existed.
export async function POST(req: NextRequest) {
  try {
    await requireFeature("categories", "create");
    const body = await req.json();
    const data = categorySchema.parse(body);

    // Category.name is @unique — answer with the name that already holds it rather than a
    // raw constraint violation.
    const clash = await prisma.category.findFirst({
      where: { name: { equals: data.name.trim(), mode: "insensitive" } },
      select: { name: true },
    });
    if (clash) return errorResponse(`"${clash.name}" already exists`, 409);

    // The /categories create form sends a parent (plan 1709, R43). A new row has no subtree,
    // so the only check is that the parent exists — otherwise the FK error is the answer.
    if (data.parentId) {
      const parent = await prisma.category.findUnique({ where: { id: data.parentId }, select: { id: true } });
      if (!parent) return errorResponse("The chosen parent category does not exist", 404);
    }

    const category = await prisma.category.create({
      data: { ...data, name: data.name.trim(), parentId: data.parentId || null },
    });
    serverCache.invalidatePrefix("categories:");
    log.info("category created", { categoryId: category.id, parentId: category.parentId });
    return successResponse(category, 201);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("category create failed", { message: error instanceof Error ? error.message : String(error) });
    return errorResponse(error instanceof Error ? error.message : "Failed to create category", 400);
  }
}

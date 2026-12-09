export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireAnyFeature, AuthError } from "@/lib/auth-helpers";
import { userCan } from "@/lib/rbac";
import { categorySubtreeIds } from "@/lib/categories/tree";
import { tokenizeProductText } from "@/lib/invoice-extraction/match-products";

/**
 * Product typeahead, used by /purchase-orders/new and /stock-audit/brand-count.
 *
 * P8 widened the select, and that was a BUG FIX, not a convenience. `/purchase-orders/new`
 * declares its rows as `{ id, name, sku, costPrice: number, gstRate: number }` — both
 * non-optional, so TypeScript never complained — while this route returned neither. The two
 * fields arrived `undefined` and rendered as **₹NaN in five places**: the dropdown row before
 * the item is even added, the line total, and all three of subtotal, GST and grand total.
 * They also flowed into the line item as `unitPrice`/`gstRate`, so the PO was built on them.
 *
 * `costPrice` is gated behind the `cost_price` module, the same way `api/products/route.ts`
 * does it: a boolean in the Prisma select, so an ungranted caller never has the number in the
 * response at all rather than having it stripped afterwards. Callers must therefore treat it
 * as possibly absent — see the ₹0 handling on the PO screen.
 */
export async function GET(req: NextRequest) {
  try {
    const user = await requireAnyFeature([
      { module: "stock", action: "view" },
      { module: "purchase_orders", action: "view" },
      { module: "inbound", action: "view" },
    ]);
    // The route used to discard requireFeature's return, so there was no user to check with.
    const canSeeCost = await userCan(user.id, "cost_price", "view");
    const params = new URL(req.url).searchParams;
    const q = (params.get("q") || "").trim();
    const vendorId = params.get("vendorId") || undefined;
    const categoryId = params.get("categoryId") || undefined;
    const activeCategoryOnly = params.get("activeCategoryOnly") === "1";

    // Allow browsing active products by Category (or Vendor) without typing 2 characters.
    if (!categoryId && q.length < 2) {
      return successResponse([]);
    }

    const catIds = categoryId ? await categorySubtreeIds(prisma, categoryId) : null;
    const qTokens = q.length >= 2 ? tokenizeProductText(q).slice(0, 5) : [];

    const products = await prisma.product.findMany({
      where: {
        status: "ACTIVE",
        ...(activeCategoryOnly ? { category: { isActive: true } } : {}),
        ...(catIds ? { categoryId: { in: catIds } } : {}),
        AND: [
          ...(q.length >= 2
            ? [
                {
                  OR: [
                    { name: { contains: q, mode: "insensitive" as const } },
                    { sku: { contains: q, mode: "insensitive" as const } },
                    { brand: { name: { contains: q, mode: "insensitive" as const } } },
                    { category: { name: { contains: q, mode: "insensitive" as const } } },
                    { bin: { code: { contains: q, mode: "insensitive" as const } } },
                    ...(qTokens.length >= 2
                      ? [
                          {
                            AND: qTokens.map((tok) => ({
                              name: { contains: tok, mode: "insensitive" as const },
                            })),
                          },
                        ]
                      : []),
                  ],
                },
              ]
            : []),
          ...(vendorId
            ? [
                {
                  OR: [
                    { reorderVendorId: vendorId },
                    { brand: { vendors: { some: { vendorId } } } },
                  ],
                },
              ]
            : []),
        ],
      },
      select: {
        id: true,
        sku: true,
        name: true,
        currentStock: true,
        reorderLevel: true,
        costPrice: canSeeCost,
        gstRate: true,
        brandId: true,
        categoryId: true,
        reorderQty: true,
        reorderVendorId: true,
        bin: { select: { code: true, location: true } },
        category: { select: { id: true, name: true } },
        brand: { select: { name: true } },
      },
      take: categoryId ? 50 : 20,
      orderBy: { name: "asc" },
    });

    return successResponse(products);
  } catch (error) {
    if (error instanceof AuthError) {
      return errorResponse(error.message, error.status);
    }
    return errorResponse(
      error instanceof Error ? error.message : "Search failed",
      500
    );
  }
}

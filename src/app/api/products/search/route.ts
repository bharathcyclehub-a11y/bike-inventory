export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireAnyFeature, AuthError } from "@/lib/auth-helpers";
import { userCan } from "@/lib/rbac";
import { categorySubtreeIds } from "@/lib/categories/tree";
import {
  parseProductFingerprint,
  compareProductFingerprints,
  expandSearchTokenSynonyms,
} from "@/lib/invoice-extraction/match-products";
import { ensureRecentZohoCatalogSync } from "@/lib/zoho/catalog-sync";

/**
 * Product typeahead, used by /inbound (InvoiceReviewModal), /purchase-orders/new, and /stock-audit.
 *
 * Understands Indian bicycle supplier abbreviations & word-order differences:
 *   - `21S / 24S / 27S / 7S` <-> `MS`
 *   - `BLU / BLE` <-> `BLUE`, `YLW` <-> `YELLOW`, `BLK` <-> `BLACK`, `SLR` <-> `SILVER`, `GRN` <-> `GREEN`
 *   - Concatenated supplier strings (`DAUNTLESS21S29TYELLOW BLUE` -> `DAUNTLESS 29T MS YELLOW BLU`)
 *   - Optional `includeZoho=1`: live Zakya/Zoho fallback auto-sync when an active item exists in Zoho
 *     but has not yet been pulled into the local `Product` table.
 */
export async function GET(req: NextRequest) {
  try {
    const user = await requireAnyFeature([
      { module: "stock", action: "view" },
      { module: "purchase_orders", action: "view" },
      { module: "inbound", action: "view" },
    ]);
    const canSeeCost = await userCan(user.id, "cost_price", "view");
    const params = new URL(req.url).searchParams;
    const q = (params.get("q") || "").trim();
    const vendorId = params.get("vendorId") || undefined;
    const preferVendorId = params.get("preferVendorId") || vendorId || undefined;
    const strictVendor = params.get("strictVendor") === "1";
    const includeZoho = params.get("includeZoho") === "1";
    const categoryId = params.get("categoryId") || undefined;
    const activeCategoryOnly = params.get("activeCategoryOnly") === "1";

    if (!categoryId && q.length < 2) {
      return successResponse([]);
    }

    const [catIds, preferredBrandIds] = await Promise.all([
      categoryId ? categorySubtreeIds(prisma, categoryId) : Promise.resolve(null),
      preferVendorId
        ? prisma.brandVendor
            .findMany({ where: { vendorId: preferVendorId }, select: { brandId: true } })
            .then((rows) => new Set(rows.map((r) => r.brandId)))
        : Promise.resolve(new Set<string>()),
    ]);
    const qFp = q.length >= 2 ? parseProductFingerprint(q) : null;
    const allTokens = qFp ? qFp.allTokens.slice(0, 6) : [];
    const modelTokens = qFp ? qFp.modelTokens.slice(0, 4) : [];

    const buildWhere = () => ({
      status: "ACTIVE" as const,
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
                  // All tokens matched across name OR sku with synonym expansion (BLUE -> BLUE|BLU|BLE, 21S -> MS|21S)
                  ...(allTokens.length >= 2
                    ? [
                        {
                          AND: allTokens.map((tok) => {
                            const syns = expandSearchTokenSynonyms(tok);
                            return {
                              OR: syns.flatMap((s) => [
                                { name: { contains: s, mode: "insensitive" as const } },
                                { sku: { contains: s, mode: "insensitive" as const } },
                              ]),
                            };
                          }),
                        },
                      ]
                    : []),
                  // Model-first recall so all variants of e.g. "DAUNTLESS" are fetched and scored
                  // even if one color/speed abbreviation differs on the supplier invoice
                  ...(modelTokens.length >= 1 && modelTokens[0].length >= 3
                    ? [
                        {
                          AND: modelTokens.map((mt) => ({
                            OR: [
                              { name: { contains: mt, mode: "insensitive" as const } },
                              { sku: { contains: mt, mode: "insensitive" as const } },
                            ],
                          })),
                        },
                      ]
                    : []),
                ],
              },
            ]
          : []),
        ...(strictVendor && vendorId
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
    });

    const selectShape = {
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
    } as const;

    let products = await prisma.product.findMany({
      where: buildWhere(),
      select: selectShape,
      take: q.length >= 2 ? 80 : 50,
      orderBy: { name: "asc" },
    });

    // If user typed a brand-new item just created in Zoho and 0 local hits matched, pull a quick
    // 1-page Zoho delta sync and re-check local catalog once.
    if (products.length === 0 && includeZoho && q.length >= 2) {
      await ensureRecentZohoCatalogSync(0).catch(() => null);
      products = await prisma.product.findMany({
        where: buildWhere(),
        select: selectShape,
        take: 80,
        orderBy: { name: "asc" },
      });
    }

    if (q.length >= 2 && qFp && products.length > 1) {
      const qLower = q.toLowerCase();
      const queryMentionsOld = /\bold\b/i.test(q);
      const scored = products.map((p) => {
        const skuLower = p.sku.toLowerCase();
        const nameLower = p.name.toLowerCase();
        const isVendorLinked =
          Boolean(preferVendorId && p.reorderVendorId === preferVendorId) ||
          preferredBrandIds.has(p.brandId);
        let rank = isVendorLinked ? 18 : 0;

        if (skuLower === qLower) rank += 250;
        else if (skuLower.startsWith(qLower) || skuLower.endsWith(`-${qLower}`)) rank += 160;
        else if (skuLower.includes(qLower)) rank += 80;

        if (nameLower === qLower) rank += 200;
        else if (nameLower.includes(qLower)) rank += 45;

        const pFp = parseProductFingerprint(p.name, p.brand?.name ? [p.brand.name] : undefined);
        const cmp = compareProductFingerprints(qFp, pFp, {
          candidateSku: p.sku,
          isVendorMatch: isVendorLinked,
        });
        if (cmp.exact) rank += 120;
        rank += cmp.score;

        if (!queryMentionsOld && /^old\//i.test(p.name)) {
          rank -= 30;
        }

        return { p, rank };
      });

      scored.sort((a, b) => b.rank - a.rank || a.p.name.localeCompare(b.p.name));
      return successResponse(scored.slice(0, categoryId ? 50 : 25).map((s) => s.p));
    }

    return successResponse(products.slice(0, categoryId ? 50 : 25));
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

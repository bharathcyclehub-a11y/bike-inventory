export const dynamic = "force-dynamic";

import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { errorResponse, successResponse } from "@/lib/api-utils";
import { getBooks } from "@/lib/integrations";
import {
  buildCategoryTrackingClassifier,
  STORE_PURCHASE_EQUIPMENT_CATEGORY_NAME,
} from "@/lib/inward/serials";

async function numericProductMaximum(): Promise<number> {
  const rows = await prisma.$queryRaw<Array<{ maximum: string | null }>>(Prisma.sql`
    SELECT MAX(
      CASE
        WHEN "sku" ~ '^[0-9]{1,9}$' THEN "sku"::numeric
        WHEN "sku" ~ '^[A-Za-z0-9]+-[0-9]{1,9}$' THEN (substring("sku" FROM '-([0-9]+)$'))::numeric
        ELSE 0
      END
    )::text AS maximum
    FROM "Product"
  `);
  return Number(rows[0]?.maximum ?? 0);
}

function fallbackCategoryPrefix(name: string): string | null {
  const m = name.trim().match(/^(10|12|14|16|18|20|22|24|26|27\.5|28|29|700c?)(t|"|'|-|\s|$)/i);
  if (!m) return null;
  const size = m[1].toUpperCase().replace(".", "");
  return `C${size}`;
}

export async function GET() {
  try {
    await requireFeature("inbound", "create");
    const books = await getBooks();
    // Ensure "Store Purchase Equipment" (NON_STOCK) category always exists and is active.
    await prisma.category.upsert({
      where: { name: STORE_PURCHASE_EQUIPMENT_CATEGORY_NAME },
      update: { isActive: true },
      create: {
        name: STORE_PURCHASE_EQUIPMENT_CATEGORY_NAME,
        description: "Non-stock store equipment, tools, furniture, and operational purchases",
        isActive: true,
      },
    });

    const [accountsResult, brands, categories, counter, productMaximum, categoryPrefixes] = await Promise.all([
      books
        ? books.listItemAccounts().then(
            (list) => ({ ok: true as const, list }),
            (err: unknown) => ({ ok: false as const, message: err instanceof Error ? err.message : String(err) })
          )
        : Promise.resolve({
            ok: false as const,
            message: "Zoho Books is not connected. Connect it in Settings → Integrations before submitting.",
          }),
      prisma.brand.findMany({ where: { isActive: true }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
      prisma.category.findMany({ where: { isActive: true }, select: { id: true, name: true, parentId: true }, orderBy: { name: "asc" } }),
      prisma.counter.findUnique({ where: { key: "PRODUCT_SKU_NUMBER" }, select: { current: true } }),
      numericProductMaximum(),
      prisma.$queryRaw<Array<{ categoryId: string; prefix: string; cnt: bigint }>>(Prisma.sql`
        SELECT "categoryId", upper(substring("sku" FROM '^([A-Za-z0-9]+)-[0-9]+$')) AS prefix, COUNT(*) AS cnt
        FROM "Product"
        WHERE "sku" ~ '^[A-Za-z0-9]+-[0-9]+$'
        GROUP BY "categoryId", prefix
        ORDER BY "categoryId", cnt DESC
      `),
    ]);

    const prefixByCategoryId = new Map<string, string>();
    for (const row of categoryPrefixes) {
      if (row.categoryId && row.prefix && !prefixByCategoryId.has(row.categoryId)) {
        prefixByCategoryId.set(row.categoryId, row.prefix);
      }
    }

    const nextNumber = Math.max(counter?.current ?? 0, productMaximum) + 1;
    let accountsError: string | null = null;
    if (!accountsResult.ok) {
      const msg = accountsResult.message;
      const isScopeError = /not authorized|unauthorized|permission|scope/i.test(msg);
      accountsError = isScopeError
        ? `Zoho Books token lacks permission to read Chart of Accounts (${msg}). Reconnect Zoho Books in Settings → Integrations with scope ZohoBooks.fullaccess.all.`
        : msg;
    }

    const classifier = buildCategoryTrackingClassifier(categories);

    return successResponse({
      accounts: accountsResult.ok
        ? accountsResult.list.map((a) => ({ id: a.account_id, name: a.account_name, type: a.account_type }))
        : [],
      accountsError,
      brands,
      categories: categories.map((c) => {
        const isNonStock = classifier.isNonStockCategory(c.id);
        const isQuantityOnly = classifier.isQuantityOnlyCategory(c.id);
        return {
          id: c.id,
          name: c.name,
          isNonStock,
          isQuantityOnly,
          trackingType: isNonStock ? "NON_STOCK" : isQuantityOnly ? "QUANTITY_ONLY" : "SERIALIZED",
          skuPrefix: isNonStock ? null : prefixByCategoryId.get(c.id) ?? fallbackCategoryPrefix(c.name),
        };
      }),
      nextSku: String(nextNumber),
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Could not load Zoho item settings", 502);
  }
}

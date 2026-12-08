import { NextRequest } from "next/server";
import { Prisma } from "@prisma/client";
import prisma from "@/lib/db";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { successResponse, errorResponse, failure } from "@/lib/api-utils";
import { getBooks } from "@/lib/integrations";

export const dynamic = "force-dynamic";

const KEY = "PRODUCT_SKU_NUMBER";
const MAX_NUMBER = 2147483647; // counter.current is a PostgreSQL int

async function numericProductMaximum(db: Pick<typeof prisma, "$queryRaw">): Promise<number> {
  // Check both bare numeric SKUs ("40005") and category-prefixed SKUs ("C29MS-5082"), capped at 9 digits.
  const rows = await db.$queryRaw<Array<{ maximum: string | null }>>(Prisma.sql`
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

export async function GET() {
  try {
    await requireFeature("settings", "view");
    const [counter, productMaximum] = await Promise.all([
      prisma.counter.findUnique({ where: { key: KEY } }),
      numericProductMaximum(prisma),
    ]);
    const nextNumber = Math.max(counter?.current ?? 0, productMaximum) + 1;
    return successResponse({ nextNumber, minimumNext: nextNumber, configured: Boolean(counter) });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return failure(error, { scope: "settings:product-sku:get" });
  }
}

export async function PUT(request: NextRequest) {
  try {
    await requireFeature("settings", "edit");
    const body: unknown = await request.json();
    const nextNumber = (body as { nextNumber?: unknown } | null)?.nextNumber;
    if (typeof nextNumber !== "number" || !Number.isSafeInteger(nextNumber) || nextNumber < 1 || nextNumber > MAX_NUMBER) {
      return errorResponse(`Next SKU must be a whole number from 1 to ${MAX_NUMBER}`, 400);
    }

    const books = await getBooks();
    if (books) {
      const zohoMatches = await books.findItemsByExactSku(String(nextNumber));
      if (zohoMatches.length > 0) {
        const hit = zohoMatches[0];
        const statusLabel = hit.status ? ` (${hit.status})` : "";
        return errorResponse(
          `SKU ${nextNumber} already belongs to Zoho Books item "${hit.name}"${statusLabel}. Choose a higher number.`,
          409
        );
      }
    }

    const result = await prisma.$transaction(async (db) => {
      const productMaximum = await numericProductMaximum(db);
      if (productMaximum >= nextNumber) {
        return { conflict: `SKU ${nextNumber} is not above the highest numeric product SKU (${productMaximum}). Choose ${productMaximum + 1} or higher.` };
      }

      // Atomic upsert keeps a concurrent allocator's advance from being overwritten.
      const rows = await db.$queryRaw<Array<{ current: number }>>(Prisma.sql`
        INSERT INTO counter (key, current) VALUES (${KEY}, ${nextNumber - 1})
        ON CONFLICT (key) DO UPDATE SET current = GREATEST(counter.current, EXCLUDED.current)
        RETURNING current
      `);
      const current = rows[0].current;
      if (current >= nextNumber) {
        return { conflict: `The next SKU has already advanced to ${current + 1}. Reload the setting before saving.` };
      }
      return { nextNumber: current + 1, minimumNext: current + 1, configured: true };
    });

    if ("conflict" in result && result.conflict) return errorResponse(result.conflict, 409);
    return successResponse(result);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    if (error instanceof SyntaxError) return errorResponse("Invalid JSON body", 400);
    return failure(error, { scope: "settings:product-sku:put" });
  }
}

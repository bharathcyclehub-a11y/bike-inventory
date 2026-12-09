export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { errorResponse, successResponse } from "@/lib/api-utils";
import { getZakya, getInventory } from "@/lib/integrations";
import {
  getLocalMaxSerialNumber,
  isCycleHint,
  isProductBicycleCycle,
  serialPrefixFromSku,
} from "@/lib/inward/serials";

interface LineInput {
  lineId: string;
  productId?: string | null;
  sku?: string | null;
  hsn?: string | null;
  categoryId?: string | null;
  quantity: number;
  generateSerials?: boolean;
  customSerialNumbers?: string[] | null;
}

/**
 * Sequential, collision-free serial preview across all lines of an invoice.
 *
 * When an invoice carries two or more lines for the same bicycle SKU (e.g. Qty 2 on Line A
 * and Qty 8 on Line B), Line A receives `{PREFIX}-1 … {PREFIX}-2` and Line B continues at
 * `{PREFIX}-3 … {PREFIX}-10` — never repeating `{PREFIX}-1`.
 */
export async function POST(req: NextRequest) {
  try {
    await requireFeature("inbound", "create");
    const body = (await req.json()) as { lines?: LineInput[] };
    const lines = Array.isArray(body?.lines) ? body.lines : [];
    if (lines.length === 0) return successResponse({ previews: [] });

    const serialClient =
      (await getZakya().catch(() => null)) ?? (await getInventory().catch(() => null));

    const productIds = Array.from(
      new Set(lines.map((l) => l.productId).filter((id): id is string => Boolean(id)))
    );
    const activeProducts =
      productIds.length > 0
        ? await prisma.product.findMany({
            where: { id: { in: productIds }, status: "ACTIVE" },
            select: { id: true, sku: true, categoryId: true, zohoItemId: true },
          })
        : [];
    const productById = new Map(activeProducts.map((p) => [p.id, p]));

    // Pre-resolve cycle detection + effective SKU prefix per line
    const prepared = await Promise.all(
      lines.map(async (line) => {
        const qty = Number.isInteger(line.quantity) && line.quantity > 0 ? line.quantity : 1;
        const product = line.productId ? (productById.get(line.productId) ?? null) : null;
        const effectiveSku = product?.sku || (!line.productId ? line.sku?.trim() || "" : "");
        const isCycle =
          (await isProductBicycleCycle(
            prisma,
            product?.id ?? null,
            line.categoryId ?? product?.categoryId ?? null
          )) || isCycleHint({ hsn: line.hsn, sku: effectiveSku });
        const generateSerials = line.generateSerials ?? isCycle;
        const prefix = effectiveSku
          ? serialPrefixFromSku(effectiveSku, product?.id ?? line.lineId)
          : null;
        return {
          line,
          qty,
          product,
          isCycle,
          generateSerials,
          prefix,
        };
      })
    );

    // Query (lastLocalSerial, lastZohoSerial) ONCE per unique prefix
    const prefixInfoMap = new Map<
      string,
      { lastLocalSerial: number; lastZohoSerial: number }
    >();
    const uniquePrefixEntries = new Map<string, string | null>();
    for (const item of prepared) {
      if (!item.prefix) continue;
      const prevZohoId = uniquePrefixEntries.get(item.prefix);
      if (!uniquePrefixEntries.has(item.prefix) || (!prevZohoId && item.product?.zohoItemId)) {
        uniquePrefixEntries.set(item.prefix, item.product?.zohoItemId ?? null);
      }
    }

    await Promise.all(
      Array.from(uniquePrefixEntries.entries()).map(async ([prefix, zohoItemId]) => {
        const [lastLocalSerial, lastZohoSerial] = await Promise.all([
          getLocalMaxSerialNumber(prisma, prefix),
          serialClient && zohoItemId
            ? serialClient.getLastSerialNumberForPrefix(zohoItemId, prefix)
            : Promise.resolve(0),
        ]);
        prefixInfoMap.set(prefix, { lastLocalSerial, lastZohoSerial });
      })
    );

    // Reserve any custom user-edited serial codes first so auto lines never collide with them
    const usedCodes = new Set<string>();
    for (const item of prepared) {
      if (
        item.generateSerials &&
        Array.isArray(item.line.customSerialNumbers) &&
        item.line.customSerialNumbers.length === item.qty
      ) {
        for (const sn of item.line.customSerialNumbers) {
          const clean = sn.trim().toUpperCase();
          if (clean) usedCodes.add(clean);
        }
      }
    }

    // Allocate sequentially top-to-bottom across all lines sharing a prefix
    const nextCursorByPrefix = new Map<string, number>();
    const previews = prepared.map((item) => {
      if (!item.prefix) {
        return {
          lineId: item.line.lineId,
          isCycle: item.isCycle,
          generateSerials: item.generateSerials,
          prefix: null,
          lastZohoSerial: 0,
          lastLocalSerial: 0,
          serialNumbers: [] as string[],
        };
      }

      const base = prefixInfoMap.get(item.prefix) ?? {
        lastLocalSerial: 0,
        lastZohoSerial: 0,
      };

      if (!item.generateSerials) {
        return {
          lineId: item.line.lineId,
          isCycle: item.isCycle,
          generateSerials: false,
          prefix: item.prefix,
          lastZohoSerial: base.lastZohoSerial,
          lastLocalSerial: base.lastLocalSerial,
          serialNumbers: [] as string[],
        };
      }

      if (
        Array.isArray(item.line.customSerialNumbers) &&
        item.line.customSerialNumbers.length === item.qty
      ) {
        return {
          lineId: item.line.lineId,
          isCycle: item.isCycle,
          generateSerials: true,
          prefix: item.prefix,
          lastZohoSerial: base.lastZohoSerial,
          lastLocalSerial: base.lastLocalSerial,
          serialNumbers: item.line.customSerialNumbers.map((s) => s.trim()).filter(Boolean),
        };
      }

      let cursor =
        nextCursorByPrefix.get(item.prefix) ??
        Math.max(base.lastLocalSerial, base.lastZohoSerial) + 1;

      const serialNumbers: string[] = [];
      while (serialNumbers.length < item.qty) {
        const candidate = `${item.prefix}-${cursor}`;
        cursor++;
        if (!usedCodes.has(candidate.toUpperCase())) {
          usedCodes.add(candidate.toUpperCase());
          serialNumbers.push(candidate);
        }
      }
      nextCursorByPrefix.set(item.prefix, cursor);

      return {
        lineId: item.line.lineId,
        isCycle: item.isCycle,
        generateSerials: true,
        prefix: item.prefix,
        lastZohoSerial: base.lastZohoSerial,
        lastLocalSerial: base.lastLocalSerial,
        serialNumbers,
      };
    });

    return successResponse({
      previews,
      inventoryConnected: Boolean(serialClient),
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(
      error instanceof Error ? error.message : "Could not preview serial numbers",
      500
    );
  }
}

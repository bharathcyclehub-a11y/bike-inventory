export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { errorResponse, successResponse } from "@/lib/api-utils";
import { getZakya, getInventory } from "@/lib/integrations";
import { IntegrationRateLimitError } from "@/lib/integrations/base";
import {
  buildCategoryTrackingClassifier,
  getLocalMaxSerialNumber,
  maxBatchSuffixFromZoho,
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
    if (lines.length === 0) return successResponse({ previews: [], warning: null });

    const productIds = Array.from(
      new Set(lines.map((l) => l.productId).filter((id): id is string => Boolean(id)))
    );
    const [activeProducts, allCategories] = await Promise.all([
      productIds.length > 0
        ? prisma.product.findMany({
            where: { id: { in: productIds }, status: "ACTIVE" },
            select: { id: true, sku: true, categoryId: true, zohoItemId: true },
          })
        : Promise.resolve([]),
      prisma.category.findMany({
        select: { id: true, name: true, parentId: true },
      }),
    ]);
    const productById = new Map(activeProducts.map((p) => [p.id, p]));
    const classifier = buildCategoryTrackingClassifier(allCategories);

    // Pre-resolve cycle detection + quantity-only enforcement purely in memory.
    const prepared = lines.map((line) => {
      const qty = Number.isInteger(line.quantity) && line.quantity > 0 ? line.quantity : 1;
      const product = line.productId ? (productById.get(line.productId) ?? null) : null;
      const effectiveSku = product?.sku || (!line.productId ? line.sku?.trim() || "" : "");
      const effectiveCategoryId = product ? product.categoryId : line.categoryId ?? null;
      const { trackingType, isNonStock, isQuantityOnly, isCycle } = classifier.classifyLine({
        sku: effectiveSku,
        hsn: line.hsn,
        categoryId: effectiveCategoryId,
      });
      // Non-stock and Quantity-only Spares/Accessories are unconditionally non-serialized.
      const generateSerials = isNonStock || isQuantityOnly ? false : (line.generateSerials ?? isCycle);
      const prefix =
        !isNonStock && effectiveSku
          ? serialPrefixFromSku(effectiveSku, product?.id ?? line.lineId)
          : null;
      return {
        line,
        qty,
        product,
        trackingType,
        isNonStock,
        isQuantityOnly,
        isCycle,
        generateSerials,
        prefix,
      };
    });

    // Query (lastLocalSerial, lastZohoSerial) ONLY for unique prefixes that actually need serials.
    const prefixInfoMap = new Map<
      string,
      { lastLocalSerial: number; lastZohoSerial: number }
    >();
    const uniquePrefixEntries = new Map<string, string | null>();
    for (const item of prepared) {
      if (!item.generateSerials || !item.prefix) continue;
      const prevZohoId = uniquePrefixEntries.get(item.prefix);
      if (!uniquePrefixEntries.has(item.prefix) || (!prevZohoId && item.product?.zohoItemId)) {
        uniquePrefixEntries.set(item.prefix, item.product?.zohoItemId ?? null);
      }
    }

    const prefixEntries = Array.from(uniquePrefixEntries.entries());
    const matchedZohoIds = Array.from(
      new Set(
        prepared
          .filter((item) => !item.isNonStock)
          .map((item) => item.product?.zohoItemId)
          .filter((id): id is string => Boolean(id))
      )
    );
    const serialClient =
      prefixEntries.some(([, zohoItemId]) => Boolean(zohoItemId)) || matchedZohoIds.length > 0
        ? ((await getZakya().catch(() => null)) ?? (await getInventory().catch(() => null)))
        : null;

    let rateLimitWarning: string | null = null;
    const BATCH_SIZE = 4;

    // Inspect Zakya/Inventory item metadata once per unique zohoItemId to detect batch-tracked items
    // (such as legacy spares/accessories with track_batch_number=true) before bill submission.
    const zohoBatchMetaByItemId = new Map<
      string,
      { isBatch: boolean; zohoMax: number }
    >();
    const batchPrefixesToRead = new Set<string>();
    if (serialClient && matchedZohoIds.length > 0) {
      for (let i = 0; i < matchedZohoIds.length; i += BATCH_SIZE) {
        if (req.signal.aborted || rateLimitWarning) break;
        const slice = matchedZohoIds.slice(i, i + BATCH_SIZE);
        await Promise.all(
          slice.map(async (zohoItemId) => {
            try {
              const detail = await serialClient.getItem(zohoItemId);
              const raw = detail?.item as Record<string, unknown> | undefined;
              const isBatch = raw?.track_batch_number === true || raw?.track_batch === true;
              const zohoBatches = Array.isArray(raw?.batches)
                ? (raw.batches as Array<{ batch_number?: string }>)
                : [];
              const matchedItem = prepared.find((p) => p.product?.zohoItemId === zohoItemId);
              const bPrefix = (matchedItem?.product?.sku || "BATCH").trim().toUpperCase().replace(/[^A-Z0-9-]/g, "");
              if (isBatch) batchPrefixesToRead.add(bPrefix);
              zohoBatchMetaByItemId.set(zohoItemId, {
                isBatch,
                zohoMax: isBatch ? maxBatchSuffixFromZoho(bPrefix, zohoBatches) : 0,
              });
            } catch (err) {
              if (err instanceof IntegrationRateLimitError) {
                rateLimitWarning = err.message;
              }
            }
          })
        );
      }
    }

    const batchCounterByPrefix = new Map<string, number>();
    if (batchPrefixesToRead.size > 0) {
      const keys = Array.from(batchPrefixesToRead).map((p) => `BATCH:${p}`);
      const ctrs = await prisma.counter.findMany({ where: { key: { in: keys } } });
      for (const c of ctrs) {
        batchCounterByPrefix.set(c.key.replace(/^BATCH:/, ""), c.current);
      }
    }
    const nextBatchSeqByPrefix = new Map<string, number>();

    for (let i = 0; i < prefixEntries.length; i += BATCH_SIZE) {
      if (req.signal.aborted) break;
      const slice = prefixEntries.slice(i, i + BATCH_SIZE);
      await Promise.all(
        slice.map(async ([prefix, zohoItemId]) => {
          const localMax = await getLocalMaxSerialNumber(prisma, prefix);
          let zohoMax = 0;
          if (serialClient && zohoItemId && !rateLimitWarning) {
            try {
              zohoMax = await serialClient.getLastSerialNumberForPrefix(zohoItemId, prefix, {
                throwOnRateLimit: true,
                signal: req.signal,
              });
            } catch (err) {
              if (err instanceof IntegrationRateLimitError) {
                rateLimitWarning = err.message;
              }
            }
          }
          prefixInfoMap.set(prefix, { lastLocalSerial: localMax, lastZohoSerial: zohoMax });
        })
      );
    }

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
      const batchMeta =
        !item.isNonStock && item.product?.zohoItemId
          ? zohoBatchMetaByItemId.get(item.product.zohoItemId)
          : undefined;
      const zohoBatchTracked = Boolean(batchMeta?.isBatch);
      let previewBatchNumber: string | null = null;
      if (zohoBatchTracked) {
        const bPrefix = (item.product?.sku || "BATCH").trim().toUpperCase().replace(/[^A-Z0-9-]/g, "");
        const seq =
          nextBatchSeqByPrefix.get(bPrefix) ??
          Math.max(batchCounterByPrefix.get(bPrefix) ?? 0, batchMeta?.zohoMax ?? 0) + 1;
        nextBatchSeqByPrefix.set(bPrefix, seq + 1);
        previewBatchNumber = `${bPrefix}-B${seq}`;
      }
      const effectiveGenerateSerials = zohoBatchTracked ? false : item.generateSerials;
      if (!item.prefix) {
        return {
          lineId: item.line.lineId,
          trackingType: item.trackingType,
          isNonStock: item.isNonStock,
          isQuantityOnly: item.isQuantityOnly,
          isCycle: item.isCycle,
          generateSerials: effectiveGenerateSerials,
          zohoBatchTracked,
          previewBatchNumber,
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

      if (!effectiveGenerateSerials) {
        return {
          lineId: item.line.lineId,
          isQuantityOnly: item.isQuantityOnly,
          isCycle: item.isCycle,
          generateSerials: false,
          zohoBatchTracked,
          previewBatchNumber,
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
          isQuantityOnly: item.isQuantityOnly,
          isCycle: item.isCycle,
          generateSerials: true,
          zohoBatchTracked,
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
        isQuantityOnly: item.isQuantityOnly,
        isCycle: item.isCycle,
        generateSerials: true,
        zohoBatchTracked,
        prefix: item.prefix,
        lastZohoSerial: base.lastZohoSerial,
        lastLocalSerial: base.lastLocalSerial,
        serialNumbers,
      };
    });

    return successResponse({
      previews,
      inventoryConnected: Boolean(serialClient),
      warning: rateLimitWarning,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(
      error instanceof Error ? error.message : "Could not preview serial numbers",
      500
    );
  }
}

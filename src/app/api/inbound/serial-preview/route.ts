export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { errorResponse, successResponse } from "@/lib/api-utils";
import { getInventory } from "@/lib/integrations";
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
}

export async function POST(req: NextRequest) {
  try {
    await requireFeature("inbound", "create");
    const body = (await req.json()) as { lines?: LineInput[] };
    const lines = Array.isArray(body?.lines) ? body.lines : [];
    if (lines.length === 0) return successResponse({ previews: [] });

    const inventory = await getInventory().catch(() => null);
    const previews = await Promise.all(
      lines.map(async (line) => {
        const qty = Number.isInteger(line.quantity) && line.quantity > 0 ? line.quantity : 1;
        const product = line.productId
          ? await prisma.product.findUnique({
              where: { id: line.productId },
              select: { id: true, sku: true, categoryId: true, zohoItemId: true },
            })
          : null;

        const effectiveSku = product?.sku || line.sku?.trim() || "";
        const isCycle =
          (await isProductBicycleCycle(
            prisma,
            product?.id ?? null,
            line.categoryId ?? product?.categoryId ?? null
          )) || isCycleHint({ hsn: line.hsn, sku: effectiveSku });
        const generateSerials = line.generateSerials ?? isCycle;
        if (!effectiveSku) {
          return {
            lineId: line.lineId,
            isCycle,
            generateSerials,
            prefix: null,
            lastZohoSerial: 0,
            lastLocalSerial: 0,
            serialNumbers: [] as string[],
          };
        }

        const prefix = serialPrefixFromSku(effectiveSku, product?.id ?? line.lineId);
        const [lastLocalSerial, lastZohoSerial] = await Promise.all([
          getLocalMaxSerialNumber(prisma, prefix),
          generateSerials && inventory && product?.zohoItemId
            ? inventory.getLastSerialNumberForPrefix(product.zohoItemId, prefix)
            : Promise.resolve(0),
        ]);

        const start = Math.max(lastLocalSerial, lastZohoSerial) + 1;
        const serialNumbers = generateSerials
          ? Array.from({ length: qty }, (_, idx) => `${prefix}-${start + idx}`)
          : [];

        return {
          lineId: line.lineId,
          isCycle,
          generateSerials,
          prefix,
          lastZohoSerial,
          lastLocalSerial,
          serialNumbers,
        };
      })
    );

    return successResponse({ previews, inventoryConnected: Boolean(inventory) });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Could not preview serial numbers", 500);
  }
}

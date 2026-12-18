export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireAnyFeature, AuthError } from "@/lib/auth-helpers";
import { canAccessWarehouse, getUserSiteScope, scopedStoreIds } from "@/lib/site-scope";
import { buildCategoryTrackingClassifier } from "@/lib/inward/serials";
import { LIVE_UNIT_STATUSES } from "@/lib/units/constants";
import { extractPublicQrToken } from "@/lib/barcode/qr-token";
import { resolveProductPacking, type PackingAssemblyType, type CyclesPerBox } from "@/lib/packing";
import { createLogger } from "@/lib/logger";

const log = createLogger("api:barcode:resolve");

const resolveSchema = z.object({
  codes: z.array(z.string().trim().min(1).max(160)).min(1).max(200),
  warehouseId: z.string().trim().optional(),
});

export interface ResolvedPrintCandidate {
  inputCode: string;
  status: "UNIT" | "SKU" | "BATCH" | "NON_STOCK" | "UNAUTHORIZED" | "AMBIGUOUS" | "UNKNOWN";
  message?: string;
  trackingType?: "SERIALIZED" | "BATCH" | "QUANTITY_ONLY" | "NON_STOCK";
  unit?: {
    id: string;
    unitCode: string;
    frameNumber: string | null;
    status: string;
    unitCondition: string;
    nonAssemblable: boolean;
    warehouseId: string;
    warehouseName: string;
    binCode: string | null;
  };
  product?: {
    id: string;
    sku: string;
    name: string;
    status: string;
    color: string | null;
    brandName: string | null;
    categoryName: string | null;
    mrp: number;
    sellingPrice: number;
    imageUrl: string | null;
    packingType?: PackingAssemblyType;
    cyclesPerBox?: CyclesPerBox;
    isSpecialPacking?: boolean;
    packingLabel?: string;
  };
  batch?: {
    batchNo: string;
    count: number;
    serialCodes: string[];
  };
  /** For a serialized SKU, available live units in the caller's scope so staff can pick N distinct units. */
  availableUnits?: Array<{
    id: string;
    unitCode: string;
    frameNumber: string | null;
    status: string;
    warehouseId: string;
    warehouseName: string;
    binCode: string | null;
  }>;
}

/**
 * POST /api/barcode/resolve
 * Resolves one or more scanned/pasted codes for the Barcode Print queue.
 * Read-only: never creates stock, serials, or movements.
 * Excludes explicitly classified non-stock equipment (e.g. Store Purchase Equipment),
 * while keeping INACTIVE products printable when they are real stock items.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await requireAnyFeature([
      { module: "barcode", action: "view" },
      { module: "barcode", action: "create" },
    ]);
    const scope = getUserSiteScope(user);
    const stores = scopedStoreIds(scope);

    const body = await req.json().catch(() => null);
    const parsed = resolveSchema.safeParse(body);
    if (!parsed.success) {
      return errorResponse(parsed.error.issues[0]?.message ?? "Invalid resolve payload", 400);
    }

    const categories = await prisma.category.findMany({
      select: { id: true, name: true, parentId: true },
    });
    const classifier = buildCategoryTrackingClassifier(categories);

    const results: ResolvedPrintCandidate[] = [];

    for (const rawInput of parsed.data.codes) {
      let code = rawInput.trim();
      if (code.toUpperCase().startsWith("UNIT:")) {
        code = code.slice(5).trim();
      }
      const qrToken = extractPublicQrToken(code);

      // 1. Try exact InventoryUnit match (unitCode, frameNumber, or publicQrToken)
      const unitMatches = await prisma.inventoryUnit.findMany({
        where: qrToken
          ? { publicQrToken: qrToken }
          : {
              OR: [
                { unitCode: { equals: code, mode: "insensitive" } },
                { frameNumber: { equals: code, mode: "insensitive" } },
              ],
            },
        include: {
          warehouse: { select: { id: true, storeId: true, name: true } },
          bin: { select: { code: true } },
          inboundLineItem: { select: { packingType: true, cyclesPerBox: true } },
          product: {
            select: {
              id: true,
              sku: true,
              name: true,
              status: true,
              color: true,
              packingType: true,
              cyclesPerBox: true,
              mrp: true,
              sellingPrice: true,
              imageUrls: true,
              categoryId: true,
              brand: { select: { name: true } },
              category: { select: { name: true } },
            },
          },
        },
        take: 5,
      });

      if (unitMatches.length > 1) {
        results.push({
          inputCode: rawInput,
          status: "AMBIGUOUS",
          message: `Multiple units match "${code}" (${unitMatches.map((u) => u.unitCode).join(", ")}). Scan the exact unit barcode.`,
        });
        continue;
      }

      if (unitMatches.length === 1) {
        const u = unitMatches[0];
        if (!canAccessWarehouse(scope, u.warehouse)) {
          results.push({
            inputCode: rawInput,
            status: "UNAUTHORIZED",
            message: `Unit ${u.unitCode} is in ${u.warehouse.name}, outside your assigned location.`,
          });
          continue;
        }
        const isNonStock =
          u.product.sku.trim().toUpperCase() === "NON_STOCK" ||
          classifier.isNonStockCategory(u.product.categoryId);
        if (isNonStock) {
          results.push({
            inputCode: rawInput,
            status: "NON_STOCK",
            trackingType: "NON_STOCK",
            message: `${u.product.name} is classified as non-stock equipment and cannot be queued for stock barcode printing.`,
          });
          continue;
        }

        results.push({
          inputCode: rawInput,
          status: "UNIT",
          trackingType: "SERIALIZED",
          unit: {
            id: u.id,
            unitCode: u.unitCode,
            frameNumber: u.frameNumber,
            status: u.status,
            unitCondition: u.unitCondition,
            nonAssemblable: u.nonAssemblable,
            warehouseId: u.warehouseId,
            warehouseName: u.warehouse.name,
            binCode: u.bin?.code ?? null,
          },
          product: (() => {
            const packing = resolveProductPacking(
              {
                packingType: u.product.packingType,
                cyclesPerBox: u.product.cyclesPerBox,
                name: u.product.name,
                sku: u.product.sku,
                brandName: u.product.brand?.name ?? null,
              },
              u.inboundLineItem
            );
            return {
              id: u.product.id,
              sku: u.product.sku,
              name: u.product.name,
              status: u.product.status,
              color: u.product.color,
              brandName: u.product.brand?.name ?? null,
              categoryName: u.product.category?.name ?? null,
              mrp: u.product.mrp,
              sellingPrice: u.product.sellingPrice,
              imageUrl: u.product.imageUrls[0] ?? null,
              packingType: packing.packingType,
              cyclesPerBox: packing.cyclesPerBox,
              isSpecialPacking: packing.isSpecialPacking,
              packingLabel: packing.shortLabel,
            };
          })(),
        });
        continue;
      }

      // 2. Try Product match by SKU or Product.publicQrToken (including INACTIVE products)
      const product = await prisma.product.findFirst({
        where: qrToken
          ? { publicQrToken: qrToken }
          : { sku: { equals: code, mode: "insensitive" } },
        select: {
          id: true,
          sku: true,
          name: true,
          status: true,
          color: true,
          packingType: true,
          cyclesPerBox: true,
          mrp: true,
          sellingPrice: true,
          imageUrls: true,
          categoryId: true,
          trackingMode: true,
          brand: { select: { name: true } },
          category: { select: { name: true } },
        },
      });

      if (product) {
        const isNonStock =
          product.sku.trim().toUpperCase() === "NON_STOCK" ||
          classifier.isNonStockCategory(product.categoryId);
        if (isNonStock) {
          results.push({
            inputCode: rawInput,
            status: "NON_STOCK",
            trackingType: "NON_STOCK",
            message: `${product.name} (${product.sku}) is non-stock equipment and excluded from barcode printing.`,
          });
          continue;
        }

        const isQtyOnly = classifier.isQuantityOnlyCategory(product.categoryId);
        const trackingType =
          product.trackingMode === "BATCH"
            ? "BATCH"
            : product.trackingMode === "SERIAL"
              ? "SERIALIZED"
              : isQtyOnly
                ? "QUANTITY_ONLY"
                : "SERIALIZED";

        const siteUnitWhere =
          parsed.data.warehouseId
            ? { warehouseId: parsed.data.warehouseId }
            : scope.warehouseIds.length > 0
              ? { warehouseId: { in: scope.warehouseIds } }
              : stores.length > 0
                ? { warehouse: { storeId: { in: stores } } }
                : {};

        const liveUnits = await prisma.inventoryUnit.findMany({
          where: {
            productId: product.id,
            status: { in: LIVE_UNIT_STATUSES },
            ...siteUnitWhere,
          },
          select: {
            id: true,
            unitCode: true,
            frameNumber: true,
            status: true,
            warehouseId: true,
            warehouse: { select: { name: true } },
            bin: { select: { code: true } },
          },
          orderBy: { unitCode: "asc" },
          take: 100,
        });

        results.push({
          inputCode: rawInput,
          status: "SKU",
          trackingType,
          product: (() => {
            const packing = resolveProductPacking({
              packingType: product.packingType,
              cyclesPerBox: product.cyclesPerBox,
              name: product.name,
              sku: product.sku,
              brandName: product.brand?.name ?? null,
            });
            return {
              id: product.id,
              sku: product.sku,
              name: product.name,
              status: product.status,
              color: product.color,
              brandName: product.brand?.name ?? null,
              categoryName: product.category?.name ?? null,
              mrp: product.mrp,
              sellingPrice: product.sellingPrice,
              imageUrl: product.imageUrls[0] ?? null,
              packingType: packing.packingType,
              cyclesPerBox: packing.cyclesPerBox,
              isSpecialPacking: packing.isSpecialPacking,
              packingLabel: packing.shortLabel,
            };
          })(),
          availableUnits: liveUnits.map((lu) => ({
            id: lu.id,
            unitCode: lu.unitCode,
            frameNumber: lu.frameNumber,
            status: lu.status,
            warehouseId: lu.warehouseId,
            warehouseName: lu.warehouse.name,
            binCode: lu.bin?.code ?? null,
          })),
        });
        continue;
      }

      // 3. Try BatchLot (`B-*`) or genuine SerialItem.batchNo
      const batchLot = await prisma.batchLot.findFirst({
        where: { batchCode: { equals: code, mode: "insensitive" } },
        include: {
          product: {
            select: {
              id: true,
              sku: true,
              name: true,
              status: true,
              color: true,
              mrp: true,
              sellingPrice: true,
              imageUrls: true,
              categoryId: true,
              brand: { select: { name: true } },
              category: { select: { name: true } },
            },
          },
        },
      });

      if (batchLot) {
        const p = batchLot.product;
        results.push({
          inputCode: rawInput,
          status: "BATCH",
          trackingType: "BATCH",
          batch: {
            batchNo: batchLot.batchCode,
            count: batchLot.remainingQty,
            serialCodes: [],
          },
          product: {
            id: p.id,
            sku: p.sku,
            name: p.name,
            status: p.status,
            brandName: p.brand?.name ?? null,
            categoryName: p.category?.name ?? null,
            color: p.color,
            mrp: p.mrp,
            sellingPrice: p.sellingPrice,
            imageUrl: p.imageUrls[0] ?? null,
          },
        });
        continue;
      }

      const batchSerials = await prisma.serialItem.findMany({
        where: { batchNo: { equals: code, mode: "insensitive" } },
        include: {
          product: {
            select: {
              id: true,
              sku: true,
              name: true,
              status: true,
              color: true,
              mrp: true,
              sellingPrice: true,
              imageUrls: true,
              categoryId: true,
              brand: { select: { name: true } },
              category: { select: { name: true } },
            },
          },
        },
        take: 100,
      });

      if (batchSerials.length > 0) {
        const firstProduct = batchSerials[0].product;
        const isNonStock =
          firstProduct.sku.trim().toUpperCase() === "NON_STOCK" ||
          classifier.isNonStockCategory(firstProduct.categoryId);
        if (isNonStock) {
          results.push({
            inputCode: rawInput,
            status: "NON_STOCK",
            trackingType: "NON_STOCK",
            message: `Batch ${code} belongs to non-stock equipment.`,
          });
          continue;
        }
        results.push({
          inputCode: rawInput,
          status: "BATCH",
          trackingType: "QUANTITY_ONLY",
          product: {
            id: firstProduct.id,
            sku: firstProduct.sku,
            name: firstProduct.name,
            status: firstProduct.status,
            color: firstProduct.color,
            brandName: firstProduct.brand?.name ?? null,
            categoryName: firstProduct.category?.name ?? null,
            mrp: firstProduct.mrp,
            sellingPrice: firstProduct.sellingPrice,
            imageUrl: firstProduct.imageUrls[0] ?? null,
          },
          batch: {
            batchNo: batchSerials[0].batchNo || code,
            count: batchSerials.length,
            serialCodes: batchSerials.map((s) => s.serialCode),
          },
        });
        continue;
      }

      results.push({
        inputCode: rawInput,
        status: "UNKNOWN",
        message: `Code "${code}" did not match any unit, frame, SKU, or batch.`,
      });
    }

    log.info("resolved print codes", {
      userId: user.id,
      count: results.length,
      unknown: results.filter((r) => r.status === "UNKNOWN").length,
    });

    return successResponse({ results });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("barcode resolve failed", { message: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to resolve barcode(s)", 500);
  }
}

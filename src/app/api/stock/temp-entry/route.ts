export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireAuth, AuthError } from "@/lib/auth-helpers";
import { userCan } from "@/lib/rbac";
import { reviewTempStockEntry, userCanReviewTempStock } from "@/lib/stock/temp-entry";
import { resolveProductPacking } from "@/lib/packing";
import { canAccessWarehouse, getUserSiteScope, scopedStoreIds, type SiteScopeSource } from "@/lib/site-scope";

const createSchema = z.object({
  binId: z.string().min(1),
  productId: z.string().min(1).optional(),
  barcode: z.string().trim().optional(),
  quantity: z.number().int().min(1).max(200).default(1),
  entryUnit: z.enum(["CYCLES", "BOXES"]).default("CYCLES"),
  entryMethod: z.enum(["SCANNED", "TYPED"]),
  notes: z.string().trim().max(300).optional(),
});

const bulkReviewSchema = z.object({
  ids: z.array(z.string().min(1)).min(1).max(500),
  action: z.enum(["approve", "reject"]),
});

async function resolveAccessibleWarehouses(
  user: SiteScopeSource,
  requestedWarehouseId?: string | null
) {
  const scope = getUserSiteScope(user);

  const stores = scopedStoreIds(scope);
  const warehouses = await prisma.warehouse.findMany({
    where: {
      isActive: true,
      ...(scope.warehouseIds.length > 0
        ? { id: { in: scope.warehouseIds } }
        : stores.length > 0
          ? { storeId: { in: stores } }
          : {}),
    },
    orderBy: [{ isPrimary: "desc" }, { sortOrder: "asc" }, { createdAt: "asc" }],
    select: { id: true, code: true, name: true, kind: true },
  });

  if (warehouses.length === 0) return { warehouses, activeWarehouseId: null };
  const matched =
    requestedWarehouseId && warehouses.some((w) => w.id === requestedWarehouseId)
      ? requestedWarehouseId
      : warehouses[0].id;
  return { warehouses, activeWarehouseId: matched };
}

/**
 * GET /api/stock/temp-entry
 *
 * - `?search=...`: searches active products by SKU / name / barcode for manual entry
 * - otherwise: returns active bins, pending/recent temp entries, and manager approval flag
 */
export async function GET(req: NextRequest) {
  try {
    const user = await requireAuth();
    const [canViewTemp, canEditTemp, canViewStock, canAudit, canEditStock, canApproveAudit] = await Promise.all([
      userCan(user.id, "temp_stock", "view"),
      userCan(user.id, "temp_stock", "edit"),
      userCan(user.id, "stock", "view"),
      userCan(user.id, "stock_audit", "view"),
      userCan(user.id, "stock", "edit"),
      userCan(user.id, "stock_audit", "approve"),
    ]);
    if (!canViewTemp && !canViewStock && !canAudit) {
      return errorResponse("Permission denied", 403);
    }

    const search = req.nextUrl.searchParams.get("search")?.trim();
    if (search !== undefined && req.nextUrl.searchParams.has("search")) {
      if (search.length < 2) return successResponse({ products: [] });
      const words = search.split(/\s+/).filter(Boolean);
      const products = await prisma.product.findMany({
        where: {
          status: "ACTIVE",
          AND: words.map((w) => ({
            OR: [
              { sku: { contains: w, mode: "insensitive" } },
              { name: { contains: w, mode: "insensitive" } },
              { color: { contains: w, mode: "insensitive" } },
              { brand: { name: { contains: w, mode: "insensitive" } } },
              { category: { name: { contains: w, mode: "insensitive" } } },
            ],
          })),
        },
        select: {
          id: true,
          sku: true,
          name: true,
          color: true,
          packingType: true,
          cyclesPerBox: true,
          brand: { select: { name: true } },
          category: { select: { name: true } },
        },
        take: 40,
        orderBy: { name: "asc" },
      });
      return successResponse({
        products: products.map((p) => {
          const packing = resolveProductPacking({
            packingType: p.packingType,
            cyclesPerBox: p.cyclesPerBox,
            name: p.name,
            sku: p.sku,
            brandName: p.brand?.name ?? null,
          });
          return {
            ...p,
            packingType: packing.packingType,
            cyclesPerBox: packing.cyclesPerBox,
            isSpecialPacking: packing.isSpecialPacking,
            packingLabel: packing.shortLabel,
          };
        }),
      });
    }

    const requestedWarehouseId = req.nextUrl.searchParams.get("warehouseId")?.trim() || null;
    const { warehouses, activeWarehouseId: warehouseId } = await resolveAccessibleWarehouses(
      user,
      requestedWarehouseId
    );
    if (!warehouseId) {
      return errorResponse("No active warehouse found for your account", 404);
    }

    const [warehouse, bins, entries] = await Promise.all([
      prisma.warehouse.findUnique({
        where: { id: warehouseId },
        select: { id: true, name: true },
      }),
      prisma.bin.findMany({
        where: { warehouseId, isActive: true },
        select: { id: true, code: true, name: true, floor: true },
        orderBy: { code: "asc" },
      }),
      prisma.tempStockEntry.findMany({
        where: { warehouseId },
        include: {
          bin: { select: { id: true, code: true } },
          product: {
            select: {
              id: true,
              sku: true,
              name: true,
              color: true,
              packingType: true,
              cyclesPerBox: true,
              brand: { select: { name: true } },
            },
          },
          enteredBy: { select: { id: true, name: true } },
          reviewedBy: { select: { id: true, name: true } },
        },
        orderBy: [{ status: "asc" }, { createdAt: "desc" }],
        take: 400,
      }),
    ]);

    // Return exact persisted approvedUnitIds so printing never pulls unrelated units from the same bin.
    const enrichedEntries = entries.map((e) => {
      const packing = resolveProductPacking({
        packingType: e.product.packingType,
        cyclesPerBox: e.product.cyclesPerBox,
        name: e.product.name,
        sku: e.product.sku,
        brandName: e.product.brand?.name ?? null,
      });
      return {
        ...e,
        product: {
          ...e.product,
          packingType: packing.packingType,
          cyclesPerBox: packing.cyclesPerBox,
          isSpecialPacking: packing.isSpecialPacking,
          packingLabel: packing.shortLabel,
        },
        unitIds: e.status === "APPROVED" ? e.approvedUnitIds : [],
      };
    });

    const canApprove = canEditTemp || canEditStock || canApproveAudit;
    return successResponse({
      warehouse,
      warehouses,
      bins,
      entries: enrichedEntries,
      canApprove,
      currentUserId: user.id,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed to load temp stock", 500);
  }
}

/**
 * POST /api/stock/temp-entry
 *
 * Stages a cycle into `TempStockEntry` (tagged SCANNED vs TYPED) without changing live stock.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await requireAuth();
    const [canCreateTemp, canEditTemp, canViewStock, canAudit] = await Promise.all([
      userCan(user.id, "temp_stock", "create"),
      userCan(user.id, "temp_stock", "edit"),
      userCan(user.id, "stock", "view"),
      userCan(user.id, "stock_audit", "edit"),
    ]);
    if (!canCreateTemp && !canEditTemp && !canViewStock && !canAudit) {
      return errorResponse("Permission denied", 403);
    }

    const input = createSchema.parse(await req.json());
    const bin = await prisma.bin.findUnique({
      where: { id: input.binId },
      select: {
        id: true,
        warehouseId: true,
        code: true,
        warehouse: { select: { id: true, storeId: true } },
      },
    });
    if (!bin) return errorResponse("Selected bin not found", 404);
    if (
      !canAccessWarehouse(getUserSiteScope(user), {
        id: bin.warehouse.id,
        storeId: bin.warehouse.storeId,
      })
    ) {
      return errorResponse("Selected bin is outside your warehouse access scope", 403);
    }

    let productId = input.productId ?? null;
    let scannedCode: string | null = null;

    if (input.barcode) {
      let clean = input.barcode.trim();
      if (clean.toUpperCase().startsWith("UNIT:")) clean = clean.slice(5).trim();
      scannedCode = clean;

      // Try unitCode -> active product, else exact active SKU, else -code suffix
      const unit = await prisma.inventoryUnit.findFirst({
        where: {
          product: { status: "ACTIVE" },
          OR: [
            { unitCode: { equals: clean, mode: "insensitive" } },
            { frameNumber: { equals: clean, mode: "insensitive" } },
          ],
        },
        select: { productId: true },
      });
      if (unit) {
        productId = unit.productId;
      } else {
        const prod = await prisma.product.findFirst({
          where: {
            status: "ACTIVE",
            OR: [
              { sku: { equals: clean, mode: "insensitive" } },
              { sku: { endsWith: `-${clean}`, mode: "insensitive" } },
            ],
          },
          select: { id: true },
        });
        if (prod) productId = prod.id;
      }
    } else if (productId) {
      const activeProd = await prisma.product.findFirst({
        where: { id: productId, status: "ACTIVE" },
        select: { id: true },
      });
      if (!activeProd) productId = null;
    }

    const targetProduct = productId
      ? await prisma.product.findFirst({
          where: { id: productId, status: "ACTIVE" },
          select: {
            id: true,
            sku: true,
            name: true,
            packingType: true,
            cyclesPerBox: true,
            brand: { select: { name: true } },
          },
        })
      : null;

    if (!targetProduct) {
      return errorResponse(
        scannedCode
          ? `Barcode "${scannedCode}" did not match any product in catalog. Use Search to pick it.`
          : "Select a product first.",
        404
      );
    }

    const packing = resolveProductPacking({
      packingType: targetProduct.packingType,
      cyclesPerBox: targetProduct.cyclesPerBox,
      name: targetProduct.name,
      sku: targetProduct.sku,
      brandName: targetProduct.brand?.name ?? null,
    });
    const finalQuantity =
      input.entryUnit === "BOXES" ? input.quantity * packing.cyclesPerBox : input.quantity;
    if (finalQuantity > 400) {
      return errorResponse("Quantity exceeds per-entry limit (400 cycles)", 400);
    }
    const autoBoxNote =
      input.entryUnit === "BOXES" && packing.cyclesPerBox > 1
        ? `${input.quantity} box${input.quantity === 1 ? "" : "es"} (${packing.shortLabel})`
        : "";
    const mergedNotes = [autoBoxNote, input.notes].filter(Boolean).join(" · ") || null;

    const created = await prisma.tempStockEntry.create({
      data: {
        warehouseId: bin.warehouseId,
        binId: bin.id,
        productId: targetProduct.id,
        quantity: finalQuantity,
        entryMethod: input.entryMethod,
        scannedCode,
        notes: mergedNotes,
        enteredById: user.id,
      },
      include: {
        bin: { select: { id: true, code: true } },
        product: {
          select: {
            id: true,
            sku: true,
            name: true,
            color: true,
            packingType: true,
            cyclesPerBox: true,
            brand: { select: { name: true } },
          },
        },
        enteredBy: { select: { id: true, name: true } },
      },
    });

    return successResponse(
      {
        ...created,
        product: {
          ...created.product,
          packingType: packing.packingType,
          cyclesPerBox: packing.cyclesPerBox,
          isSpecialPacking: packing.isSpecialPacking,
          packingLabel: packing.shortLabel,
        },
      },
      201
    );
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed to save temp entry", 400);
  }
}

/**
 * PATCH /api/stock/temp-entry
 *
 * Bulk approve or reject multiple PENDING entries (e.g. an entire Bin or User group).
 */
export async function PATCH(req: NextRequest) {
  try {
    const user = await requireAuth();
    if (!(await userCanReviewTempStock(user.id))) {
      return errorResponse("Only managers/approvers can approve temp stock", 403);
    }

    const input = bulkReviewSchema.parse(await req.json());
    const uniqueIds = [...new Set(input.ids)];

    const result = await prisma.$transaction(
      async (tx) => {
        const rows = await tx.tempStockEntry.findMany({
          where: { id: { in: uniqueIds }, status: "PENDING" },
          select: { id: true },
          orderBy: { createdAt: "asc" },
        });
        let updatedCount = 0;
        const createdUnitIds: string[] = [];
        for (const r of rows) {
          const res = await reviewTempStockEntry(tx, {
            id: r.id,
            action: input.action,
            reviewerId: user.id,
          });
          updatedCount += 1;
          createdUnitIds.push(...res.createdUnitIds);
        }
        return {
          updatedCount,
          skippedCount: uniqueIds.length - updatedCount,
          createdUnits: createdUnitIds.length,
          createdUnitIds,
        };
      },
      { timeout: 120_000, maxWait: 10_000 }
    );

    return successResponse(result);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Bulk review failed", 400);
  }
}

export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireAnyFeature, AuthError } from "@/lib/auth-helpers";
import { getUserSiteScope, scopedStoreIds } from "@/lib/site-scope";
import { LIVE_UNIT_STATUSES } from "@/lib/units/constants";

/**
 * GET /api/units/repair-queue?condition=ALL|REPAIR|DAMAGED&warehouseId=&search=
 * Functional Repair & Damaged exception queue scoped by the caller's assigned sites.
 */
export async function GET(req: NextRequest) {
  try {
    const user = await requireAnyFeature([
      { module: "stock", action: "view" },
      { module: "assembly", action: "view" },
    ]);
    const scope = getUserSiteScope(user);

    const sp = new URL(req.url).searchParams;
    const conditionFilter = sp.get("condition") || "ALL";
    const warehouseId = sp.get("warehouseId") || null;
    const search = (sp.get("search") || "").trim();

    const stores = scopedStoreIds(scope);
    const siteFilter =
      scope.warehouseIds.length > 0
        ? { warehouseId: { in: scope.warehouseIds } }
        : stores.length > 0
          ? { warehouse: { storeId: { in: stores } } }
          : {};

    const exceptionWhere =
      conditionFilter === "REPAIR"
        ? { unitCondition: "REPAIR" as const, status: { not: "DAMAGED" as const } }
        : conditionFilter === "DAMAGED"
          ? { OR: [{ unitCondition: "DAMAGED" as const }, { status: "DAMAGED" as const }] }
          : {
              OR: [
                { unitCondition: { in: ["REPAIR", "DAMAGED"] as ("REPAIR" | "DAMAGED")[] } },
                { status: "DAMAGED" as const },
              ],
            };

    const units = await prisma.inventoryUnit.findMany({
      where: {
        status: { in: LIVE_UNIT_STATUSES },
        ...siteFilter,
        ...(warehouseId ? { warehouseId } : {}),
        ...exceptionWhere,
        ...(search
          ? {
              OR: [
                { unitCode: { contains: search, mode: "insensitive" } },
                { frameNumber: { contains: search, mode: "insensitive" } },
                { product: { sku: { contains: search, mode: "insensitive" } } },
                { product: { name: { contains: search, mode: "insensitive" } } },
              ],
            }
          : {}),
      },
      orderBy: [{ conditionUpdatedAt: "desc" }, { updatedAt: "desc" }],
      take: 200,
      select: {
        id: true,
        unitCode: true,
        frameNumber: true,
        status: true,
        unitCondition: true,
        conditionNote: true,
        conditionUpdatedAt: true,
        updatedAt: true,
        product: { select: { id: true, name: true, sku: true, status: true } },
        warehouse: { select: { id: true, name: true, store: { select: { id: true, name: true } } } },
        bin: { select: { id: true, code: true } },
      },
    });

    const rows = units.map((u) => {
      const effectiveCondition = u.status === "DAMAGED" ? "DAMAGED" : u.unitCondition;
      return {
        id: u.id,
        unitCode: u.unitCode,
        frameNumber: u.frameNumber,
        status: u.status,
        unitCondition: effectiveCondition,
        conditionNote: u.conditionNote,
        conditionUpdatedAt: (u.conditionUpdatedAt ?? u.updatedAt).toISOString(),
        productId: u.product.id,
        productName: u.product.name,
        sku: u.product.sku,
        productStatus: u.product.status,
        warehouseId: u.warehouse.id,
        warehouseName: u.warehouse.name,
        storeName: u.warehouse.store.name,
        binCode: u.bin?.code ?? null,
      };
    });

    const repairCount = rows.filter((r) => r.unitCondition === "REPAIR").length;
    const damagedCount = rows.filter((r) => r.unitCondition === "DAMAGED").length;

    return successResponse({
      rows,
      summary: { total: rows.length, repairCount, damagedCount },
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed to load repair queue", 500);
  }
}

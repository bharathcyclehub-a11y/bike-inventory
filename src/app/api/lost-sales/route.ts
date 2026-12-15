export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, requireAnyFeature, AuthError } from "@/lib/auth-helpers";
import { getUserSiteScope, scopedStoreIds } from "@/lib/site-scope";

const createLostSaleSchema = z.object({
  storeId: z.string().optional(),
  warehouseId: z.string().optional(),
  productId: z.string().optional(),
  modelName: z.string().trim().min(1, "Model name is required").max(200),
  size: z.string().trim().max(60).optional(),
  color: z.string().trim().max(60).optional(),
  quantity: z.number().int().min(1).max(100).default(1),
  outcome: z.enum(["WALKED_OUT", "PREBOOKED", "TRANSFERRED", "ALTERNATE_SOLD"]).default("WALKED_OUT"),
  notes: z.string().trim().max(500).optional(),
});

/**
 * GET /api/lost-sales
 * #10 Lost Sales capture list, scoped by store/warehouse when assigned.
 */
export async function GET(req: NextRequest) {
  try {
    const user = await requireAnyFeature([
      { module: "reports", action: "view" },
      { module: "deliveries", action: "view" },
    ]);
    const scope = getUserSiteScope(user);

    const sp = new URL(req.url).searchParams;
    const storeId = sp.get("storeId") || null;
    const warehouseId = sp.get("warehouseId") || null;
    const outcome = sp.get("outcome") || null;
    const dateFrom = sp.get("dateFrom") ? new Date(sp.get("dateFrom")!) : null;
    const dateTo = sp.get("dateTo") ? new Date(`${sp.get("dateTo")!}T23:59:59.999`) : null;

    const stores = scopedStoreIds(scope);
    const siteWhere =
      scope.warehouseIds.length > 0
        ? { warehouseId: { in: scope.warehouseIds } }
        : stores.length > 0
          ? { storeId: { in: stores } }
          : {};

    const where = {
      ...siteWhere,
      ...(storeId ? { storeId } : {}),
      ...(warehouseId ? { warehouseId } : {}),
      ...(outcome && ["WALKED_OUT", "PREBOOKED", "TRANSFERRED", "ALTERNATE_SOLD"].includes(outcome)
        ? { outcome: outcome as "WALKED_OUT" | "PREBOOKED" | "TRANSFERRED" | "ALTERNATE_SOLD" }
        : {}),
      ...(dateFrom || dateTo
        ? {
            createdAt: {
              ...(dateFrom && Number.isFinite(dateFrom.getTime()) ? { gte: dateFrom } : {}),
              ...(dateTo && Number.isFinite(dateTo.getTime()) ? { lte: dateTo } : {}),
            },
          }
        : {}),
    };

    const rows = await prisma.lostSale.findMany({
      where,
      orderBy: { createdAt: "desc" },
      take: 300,
    });

    const totalUnits = rows.reduce((s, r) => s + r.quantity, 0);
    const walkedOutUnits = rows
      .filter((r) => r.outcome === "WALKED_OUT")
      .reduce((s, r) => s + r.quantity, 0);
    const prebookedUnits = rows
      .filter((r) => r.outcome === "PREBOOKED")
      .reduce((s, r) => s + r.quantity, 0);
    const transferredUnits = rows
      .filter((r) => r.outcome === "TRANSFERRED")
      .reduce((s, r) => s + r.quantity, 0);

    return successResponse({
      summary: { totalEntries: rows.length, totalUnits, walkedOutUnits, prebookedUnits, transferredUnits },
      rows,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed to load lost sales", 500);
  }
}

/**
 * POST /api/lost-sales
 * Capture unavailable model, size, colour, quantity, and outcome.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await requireFeature("deliveries", "view");
    const scope = getUserSiteScope(user);

    const raw = await req.json();
    const parsed = createLostSaleSchema.safeParse(raw);
    if (!parsed.success) {
      return errorResponse(parsed.error.issues[0]?.message || "Invalid lost sale entry", 400);
    }

    const d = parsed.data;
    const entry = await prisma.lostSale.create({
      data: {
        storeId: d.storeId ?? scope.storeIds[0] ?? null,
        warehouseId: d.warehouseId ?? scope.warehouseIds[0] ?? null,
        productId: d.productId ?? null,
        modelName: d.modelName,
        size: d.size || null,
        color: d.color || null,
        quantity: d.quantity,
        outcome: d.outcome,
        notes: d.notes || null,
        recordedById: user.id,
        recordedByName: user.name,
      },
    });

    return successResponse(entry, 201);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed to record lost sale", 500);
  }
}

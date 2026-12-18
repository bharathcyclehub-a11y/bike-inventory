export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { executeTrackedLifecycleTx } from "@/lib/tracking/lifecycle";

const lifecycleSchema = z.object({
  productId: z.string().min(1),
  warehouseId: z.string().min(1),
  binId: z.string().optional().nullable(),
  movementType: z.enum([
    "INWARD",
    "TRANSFER_OUT",
    "SALE_BILLING",
    "OUTWARD_DELIVERY",
    "ZOHO_POS_SALE",
    "SERVICE_CONSUMPTION",
    "WARRANTY_REPLACEMENT",
    "FREE_ACCESSORY",
    "INTERNAL_CONSUMPTION",
    "RETURN_RESTOCK",
    "DAMAGED",
    "ADJUSTMENT",
  ]),
  quantity: z.number().int().min(1).max(5000),
  adjustmentSign: z.union([z.literal(1), z.literal(-1)]).optional(),
  batchLotId: z.string().optional().nullable(),
  batchCode: z.string().optional().nullable(),
  unitIds: z.array(z.string().min(1)).optional(),
  toWarehouseId: z.string().optional().nullable(),
  toBinId: z.string().optional().nullable(),
  referenceType: z.string().max(60).optional().nullable(),
  referenceId: z.string().max(120).optional().nullable(),
  dedupKey: z.string().max(160).optional().nullable(),
  notes: z.string().max(400).optional().nullable(),
});

/**
 * POST /api/catalog/tracking/lifecycle
 * Enforces Batch / Serial rules across inward, transfer, billing, service consumption,
 * outward, returns, replacements, damaged stock, warranty, free accessories, and internal consumption.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await requireFeature("stock", "edit");
    const body = await req.json().catch(() => ({}));
    const parsed = lifecycleSchema.safeParse(body);
    if (!parsed.success) {
      return errorResponse(parsed.error.issues[0]?.message || "Invalid lifecycle payload", 400);
    }

    const result = await prisma.$transaction((tx) =>
      executeTrackedLifecycleTx(tx, {
        ...parsed.data,
        actorId: user.id,
      })
    );

    return successResponse(result);
  } catch (err) {
    if (err instanceof AuthError) return errorResponse(err.message, err.status);
    const msg = err instanceof Error ? err.message : "Lifecycle operation failed";
    return errorResponse(msg, 400);
  }
}

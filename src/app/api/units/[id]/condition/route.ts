export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireAnyFeature, AuthError } from "@/lib/auth-helpers";
import { getUserSiteScope, canAccessWarehouse } from "@/lib/site-scope";
import { logActivity } from "@/lib/activity-log";
import { LIVE_UNIT_STATUSES } from "@/lib/units/constants";

const conditionSchema = z.object({
  condition: z.enum(["SELL", "REPAIR", "DAMAGED"]),
  note: z.string().trim().max(500).optional(),
});

/**
 * PATCH /api/units/[id]/condition
 * Mark a live unit as Sellable (SELL), Repair (REPAIR), or Damaged (DAMAGED).
 * Preserves physical bin presence for stock audits while excluding REPAIR and DAMAGED
 * from sellable/reservation/walk-out availability.
 */
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await requireAnyFeature([
      { module: "stock", action: "edit" },
      { module: "assembly", action: "edit" },
      { module: "assembly", action: "approve" },
    ]);

    const { id } = await params;
    const raw = await req.json();
    const parsed = conditionSchema.safeParse(raw);
    if (!parsed.success) {
      return errorResponse(parsed.error.issues[0]?.message || "Invalid condition payload", 400);
    }

    const unit = await prisma.inventoryUnit.findUnique({
      where: { id },
      select: {
        id: true,
        unitCode: true,
        status: true,
        unitCondition: true,
        warehouseId: true,
        warehouse: { select: { id: true, storeId: true } },
        binId: true,
        assembledAt: true,
      },
    });
    if (!unit) return errorResponse("Unit not found", 404);

    if (!canAccessWarehouse(getUserSiteScope(user), unit.warehouse)) {
      return errorResponse("You can only update unit conditions in your assigned locations.", 403);
    }

    if (!(LIVE_UNIT_STATUSES as readonly string[]).includes(unit.status)) {
      return errorResponse(
        `Unit ${unit.unitCode} is ${unit.status} and cannot change condition.`,
        409
      );
    }

    const { condition, note } = parsed.data;
    const nextStatus =
      condition === "DAMAGED"
        ? "DAMAGED"
        : unit.status === "DAMAGED"
          ? unit.assembledAt
            ? "ASSEMBLED"
            : unit.binId
              ? "PUT_AWAY"
              : "RECEIVED"
          : unit.status;

    const updated = await prisma.$transaction(async (tx) => {
      const u = await tx.inventoryUnit.update({
        where: { id: unit.id },
        data: {
          unitCondition: condition,
          conditionNote:
            note !== undefined ? (note || null) : condition === "SELL" ? null : undefined,
          conditionUpdatedAt: new Date(),
          status: nextStatus,
          ...(condition !== "SELL"
            ? {
                lastFinalQcAt: null,
                lastFinalQcById: null,
                lastFinalQcTaskId: null,
                lastFinalQcDeliveryId: null,
              }
            : {}),
        },
        select: {
          id: true,
          unitCode: true,
          status: true,
          unitCondition: true,
          conditionNote: true,
          conditionUpdatedAt: true,
        },
      });

      await logActivity(tx, {
        module: "stock",
        action: "condition_changed",
        entityType: "InventoryUnit",
        entityId: unit.id,
        entityRef: unit.unitCode,
        fromValue: unit.unitCondition,
        toValue: condition,
        details: note ? `${condition}: ${note}` : `Marked ${condition}`,
        userId: user.id,
        userName: user.name,
      });

      return u;
    });

    return successResponse(updated);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed to update unit condition", 500);
  }
}

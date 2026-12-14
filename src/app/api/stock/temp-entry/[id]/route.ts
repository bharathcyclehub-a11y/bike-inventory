export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireAuth, AuthError } from "@/lib/auth-helpers";
import { reviewTempStockEntry, userCanReviewTempStock } from "@/lib/stock/temp-entry";

const actionSchema = z.object({
  action: z.enum(["approve", "reject", "edit"]),
  binId: z.string().min(1).optional(),
  quantity: z.number().int().min(1).max(100).optional(),
  notes: z.string().trim().max(300).optional(),
});

/**
 * PATCH /api/stock/temp-entry/[id]
 *
 * - action: "edit" -> creator or manager updates binId / quantity / notes on a PENDING entry.
 * - action: "approve" | "reject" -> manager approves into live stock or rejects.
 */
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await requireAuth();
    const { id } = await params;
    const input = actionSchema.parse(await req.json());

    if (input.action === "edit") {
      const entry = await prisma.tempStockEntry.findUnique({
        where: { id },
        select: { id: true, status: true, enteredById: true, warehouseId: true },
      });
      if (!entry) return errorResponse("Entry not found", 404);
      if (entry.status !== "PENDING") {
        return errorResponse("Only pending entries can be edited", 409);
      }
      const canManage =
        entry.enteredById === user.id || (await userCanReviewTempStock(user.id));
      if (!canManage) return errorResponse("Permission denied", 403);

      if (input.binId) {
        const bin = await prisma.bin.findFirst({
          where: { id: input.binId, warehouseId: entry.warehouseId, isActive: true },
          select: { id: true },
        });
        if (!bin) return errorResponse("Selected bin not found in this warehouse", 404);
      }

      const updated = await prisma.tempStockEntry.update({
        where: { id },
        data: {
          ...(input.binId ? { binId: input.binId } : {}),
          ...(input.quantity !== undefined ? { quantity: input.quantity } : {}),
          ...(input.notes !== undefined ? { notes: input.notes || null } : {}),
        },
        include: {
          bin: { select: { id: true, code: true } },
          product: { select: { id: true, sku: true, name: true } },
        },
      });
      return successResponse({ updated });
    }

    const canReview = await userCanReviewTempStock(user.id);
    if (!canReview) {
      return errorResponse("Only managers/approvers can approve temp stock", 403);
    }

    const reviewAction: "approve" | "reject" = input.action;
    const result = await prisma.$transaction((tx) =>
      reviewTempStockEntry(tx, {
        id,
        action: reviewAction,
        quantity: input.quantity,
        reviewerId: user.id,
      })
    );

    return successResponse(result);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed to update entry", 400);
  }
}

/**
 * DELETE /api/stock/temp-entry/[id]
 * Removes a PENDING temp stock entry (by its creator or a manager).
 */
export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await requireAuth();
    const { id } = await params;

    const entry = await prisma.tempStockEntry.findUnique({
      where: { id },
      select: { id: true, status: true, enteredById: true },
    });
    if (!entry) return errorResponse("Entry not found", 404);
    if (entry.status !== "PENDING") {
      return errorResponse("Only pending entries can be deleted", 409);
    }

    const canManage =
      entry.enteredById === user.id || (await userCanReviewTempStock(user.id));
    if (!canManage) return errorResponse("Permission denied", 403);

    await prisma.tempStockEntry.delete({ where: { id } });
    return successResponse({ deleted: true });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Delete failed", 500);
  }
}

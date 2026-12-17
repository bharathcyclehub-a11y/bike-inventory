export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireAnyFeature, AuthError } from "@/lib/auth-helpers";
import { reverseVendorPaymentTx } from "@/lib/accounts/payment-allocation";

const reverseSchema = z.object({
  reason: z.string().trim().min(3, "Provide a clear reversal reason (at least 3 characters)"),
});

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await requireAnyFeature([
      { module: "bills", action: "edit" },
      { module: "bank_reconciliation", action: "edit" },
    ]);
    const { id } = await params;
    const body = reverseSchema.parse(await req.json());

    const result = await prisma.$transaction((tx) =>
      reverseVendorPaymentTx(tx, {
        paymentId: id,
        reason: body.reason,
        userId: user.id,
        userName: user.name,
      })
    );

    return successResponse(result);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    if (error instanceof z.ZodError) {
      return errorResponse(error.issues[0]?.message || "Invalid reversal request", 400);
    }
    return errorResponse(error instanceof Error ? error.message : "Failed to reverse payment", 400);
  }
}

export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireAnyFeature, AuthError } from "@/lib/auth-helpers";
import { allocateExistingPaymentTx } from "@/lib/accounts/payment-allocation";

const allocationItemSchema = z.object({
  billId: z.string().min(1),
  amount: z.number().min(0.01),
  cdDiscountAmount: z.number().min(0).optional(),
});

const allocateSchema = z
  .object({
    allocations: z.array(allocationItemSchema).optional(),
    billAllocations: z.array(allocationItemSchema).optional(),
  })
  .refine(
    (v) => (v.allocations?.length || 0) > 0 || (v.billAllocations?.length || 0) > 0,
    "Select at least one bill to allocate against"
  );

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await requireAnyFeature([
      { module: "bills", action: "edit" },
      { module: "bills", action: "create" },
    ]);
    const { id } = await params;
    const parsed = allocateSchema.parse(await req.json());
    const allocations = (parsed.allocations?.length ? parsed.allocations : parsed.billAllocations)!;

    const updated = await prisma.$transaction((tx) =>
      allocateExistingPaymentTx(tx, {
        paymentId: id,
        allocations,
        userId: user.id,
        userName: user.name,
      })
    );

    return successResponse(updated);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    if (error instanceof z.ZodError) {
      return errorResponse(error.issues[0]?.message || "Invalid allocation payload", 400);
    }
    return errorResponse(error instanceof Error ? error.message : "Failed to allocate payment", 400);
  }
}

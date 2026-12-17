export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireAnyFeature, AuthError } from "@/lib/auth-helpers";
import { recordVendorCreditOrReturnTx } from "@/lib/accounts/payment-allocation";

const createCreditOrReturnSchema = z.object({
  docType: z.enum(["CREDIT_NOTE", "DEBIT_NOTE", "PURCHASE_RETURN"]).default("CREDIT_NOTE"),
  creditNoteNo: z.string().trim().min(1, "Document number is required"),
  amount: z.number().min(0.01, "Amount must be positive"),
  creditDate: z.string().min(1, "Document date is required"),
  billId: z.string().optional().nullable(),
  reason: z.string().optional().nullable(),
  notes: z.string().optional().nullable(),
});

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    await requireAnyFeature([
      { module: "vendors", action: "view" },
      { module: "vendor_ledgers", action: "view" },
      { module: "bills", action: "view" },
    ]);
    const { id } = await params;
    const credits = await prisma.vendorCredit.findMany({
      where: { vendorId: id },
      orderBy: { creditDate: "desc" },
      include: { bill: { select: { id: true, billNo: true } } },
    });
    return successResponse(credits);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse("Failed to load credits and returns", 500);
  }
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await requireAnyFeature([
      { module: "bills", action: "create" },
      { module: "bills", action: "edit" },
      { module: "vendors", action: "edit" },
    ]);
    const { id } = await params;
    const body = createCreditOrReturnSchema.parse(await req.json());

    const created = await prisma.$transaction((tx) =>
      recordVendorCreditOrReturnTx(tx, {
        vendorId: id,
        docType: body.docType,
        creditNoteNo: body.creditNoteNo,
        amount: body.amount,
        creditDate: body.creditDate,
        billId: body.billId || null,
        reason: body.reason || null,
        notes: body.notes || null,
        userId: user.id,
        userName: user.name,
      })
    );

    return successResponse(created, 201);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    if (error instanceof z.ZodError) {
      return errorResponse(error.issues[0]?.message || "Invalid input", 400);
    }
    return errorResponse(
      error instanceof Error ? error.message : "Failed to record credit note / return",
      400
    );
  }
}

export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse, paginatedResponse, parseSearchParams } from "@/lib/api-utils";
import { vendorPaymentSchema } from "@/lib/validations";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { recordVendorPaymentTx } from "@/lib/accounts/payment-allocation";

export async function GET(req: NextRequest) {
  try {
    await requireFeature("bills", "view");
    const { page, limit, skip, searchParams } = parseSearchParams(req.url);
    const vendorId = searchParams.get("vendorId") || undefined;
    const onlyUnallocated = searchParams.get("unallocated") === "true";
    const onlyAdvances = searchParams.get("advances") === "true";
    const includeReversed = searchParams.get("includeReversed") === "true";

    const where = {
      ...(vendorId && { vendorId }),
      ...(!includeReversed && { reversedAt: null }),
      ...(onlyUnallocated && { unallocatedAmount: { gt: 0 } }),
      ...(onlyAdvances && { isAdvance: true, unallocatedAmount: { gt: 0 } }),
    };

    const [payments, total] = await Promise.all([
      prisma.vendorPayment.findMany({
        where,
        include: {
          vendor: { select: { id: true, name: true, code: true } },
          bill: { select: { id: true, billNo: true, amount: true } },
          allocations: {
            where: { reversedAt: null },
            include: { bill: { select: { id: true, billNo: true, amount: true } } },
          },
          recordedBy: { select: { name: true } },
        },
        orderBy: { paymentDate: "desc" },
        skip,
        take: limit,
      }),
      prisma.vendorPayment.count({ where }),
    ]);

    return paginatedResponse(payments, total, page, limit);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed to fetch payments", 500);
  }
}

export async function POST(req: NextRequest) {
  try {
    const user = await requireFeature("bills", "create");
    const body = await req.json();
    const data = vendorPaymentSchema.parse(body);

    const allocations =
      data.billAllocations && data.billAllocations.length > 0
        ? data.billAllocations
        : data.billId
          ? [{ billId: data.billId, amount: data.amount, cdDiscountAmount: data.cdDiscountAmount || 0 }]
          : [];

    const result = await prisma.$transaction((tx) =>
      recordVendorPaymentTx(tx, {
        vendorId: data.vendorId,
        amount: data.amount,
        cdDiscountAmount: data.cdDiscountAmount || 0,
        paymentMode: data.paymentMode,
        paymentDate: data.paymentDate,
        referenceNo: data.referenceNo,
        notes: data.notes,
        creditId: data.creditId || null,
        isAdvance: Boolean(data.isAdvance || allocations.length === 0),
        autoAllocateFifo: Boolean(data.autoAllocateFifo),
        billAllocations: allocations,
        recordedById: user.id,
        recordedByName: user.name,
      })
    );

    return successResponse(result, 201);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed to record payment", 400);
  }
}

export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import {
  computeEffectiveBillBalance,
  computeIstDaysOverdue,
  computeVendorCanonicalLedger,
} from "@/lib/accounts/payables-engine";

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await requireFeature("bills", "view");
    const { id } = await params;
    const bill = await prisma.vendorBill.findUnique({
      where: { id },
      include: {
        vendor: true,
        purchaseOrder: {
          include: { items: { include: { product: { select: { name: true, sku: true } } } } },
        },
        inboundShipment: {
          select: { id: true, shipmentNo: true, status: true, deliveredAt: true },
        },
        payments: { where: { reversedAt: null }, orderBy: { paymentDate: "desc" } },
        paymentAllocations: {
          where: { reversedAt: null },
          include: {
            payment: {
              select: {
                id: true,
                paymentDate: true,
                paymentMode: true,
                referenceNo: true,
                amount: true,
              },
            },
          },
          orderBy: { createdAt: "desc" },
        },
        appliedCredits: { orderBy: { creditDate: "desc" } },
      },
    });

    if (!bill) return errorResponse("Bill not found", 404);

    const ledgerSummary = await computeVendorCanonicalLedger(prisma, bill.vendorId, { limit: 10 });
    const effectiveBalance = computeEffectiveBillBalance(bill);
    const daysOverdue = computeIstDaysOverdue(bill.dueDate);

    return successResponse({
      ...bill,
      effectiveBalance,
      daysOverdue,
      vendorBalance: ledgerSummary?.currentBalance ?? 0,
      vendorVerifiedOutstanding: ledgerSummary?.verifiedOutstanding ?? 0,
      vendorReconciliationPending: ledgerSummary?.reconciliationPending ?? true,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed to fetch bill", 500);
  }
}

export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await requireFeature("bills", "edit");
    const { id } = await params;
    const body = await req.json();

    const VALID_BILL_STATUS = ["PENDING", "PARTIALLY_PAID", "PAID", "OVERDUE", "DISPUTED", "VOID"];
    if (body.status && !VALID_BILL_STATUS.includes(body.status)) {
      return errorResponse("Invalid bill status", 400);
    }

    const bill = await prisma.vendorBill.update({
      where: { id },
      data: {
        ...(body.status && { status: body.status }),
        ...(body.isVerified !== undefined && { isVerified: Boolean(body.isVerified) }),
        ...(body.notes !== undefined && { notes: body.notes }),
      },
      include: { vendor: { select: { name: true } } },
    });

    return successResponse(bill);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed to update bill", 400);
  }
}

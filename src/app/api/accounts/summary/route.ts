export const dynamic = "force-dynamic";

import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireAnyFeature, AuthError } from "@/lib/auth-helpers";
import type { POStatus, InvoiceStatus } from "@prisma/client";
import {
  computeEffectiveBillBalance,
  computeIstDaysOverdue,
  computePayablesSnapshot,
} from "@/lib/accounts/payables-engine";
import { computeVendorReconciliationMatrix } from "@/lib/accounts/vendor-reconciliation";

export async function GET() {
  try {
    await requireAnyFeature([
      { module: "accounts", action: "view" },
      { module: "payables", action: "view" },
      { module: "bills", action: "view" },
    ]);

    const now = new Date();
    const poPendingStatuses: POStatus[] = ["DRAFT", "PENDING_APPROVAL", "APPROVED"];
    const invoicePendingStatuses: InvoiceStatus[] = ["PENDING", "PARTIALLY_PAID", "OVERDUE"];

    const [
      snapshot,
      totalVendors,
      activeVendors,
      pendingPOs,
      recentPayments,
      candidateUnpaidBills,
      pendingReceivables,
      totalReceivable,
      reconMatrix,
    ] = await Promise.all([
      computePayablesSnapshot(prisma, { now }),
      prisma.vendor.count(),
      prisma.vendor.count({ where: { isActive: true } }),
      prisma.purchaseOrder.count({ where: { status: { in: poPendingStatuses } } }),
      prisma.vendorPayment.findMany({
        where: { reversedAt: null },
        take: 8,
        orderBy: { paymentDate: "desc" },
        include: {
          vendor: { select: { id: true, name: true } },
          bill: { select: { id: true, billNo: true } },
          allocations: {
            where: { reversedAt: null },
            include: { bill: { select: { id: true, billNo: true } } },
          },
        },
      }),
      prisma.vendorBill.findMany({
        where: { status: { in: ["PENDING", "PARTIALLY_PAID", "OVERDUE"] } },
        orderBy: { dueDate: "asc" },
        take: 40,
        include: {
          vendor: { select: { id: true, name: true } },
          inboundShipment: { select: { id: true, shipmentNo: true, status: true } },
        },
      }),
      prisma.customerInvoice.count({ where: { status: { in: invoicePendingStatuses } } }),
      prisma.customerInvoice.aggregate({
        where: { status: { in: invoicePendingStatuses } },
        _sum: { amount: true, paidAmount: true },
      }),
      computeVendorReconciliationMatrix(prisma),
    ]);

    const overdueBillsList = candidateUnpaidBills
      .filter((b) => computeEffectiveBillBalance(b) > 0 && computeIstDaysOverdue(b.dueDate, now) > 0)
      .slice(0, 8)
      .map((b) => ({
        id: b.id,
        billNo: b.billNo,
        amount: b.amount,
        paidAmount: b.paidAmount,
        creditApplied: b.creditApplied,
        returnApplied: b.returnApplied,
        effectiveBalance: computeEffectiveBillBalance(b),
        dueDate: b.dueDate,
        daysOverdue: computeIstDaysOverdue(b.dueDate, now),
        isVerified: Boolean(b.isVerified || b.inboundShipment?.status === "DELIVERED"),
        vendor: b.vendor,
      }));

    const outstandingReceivable =
      (totalReceivable._sum.amount || 0) - (totalReceivable._sum.paidAmount || 0);

    return successResponse({
      stats: {
        totalVendors,
        activeVendors,
        pendingBills: snapshot.pendingBillsCount,
        overdueBills: snapshot.overdueBillsCount,
        overdueAmount: snapshot.overdueAmount,
        // IMPORTANT: Verified Outstanding only — never present unverified balance as confirmed payable!
        verifiedOutstanding: snapshot.verifiedOutstanding,
        unverifiedOutstanding: snapshot.unverifiedOutstanding,
        disputedOutstanding: snapshot.disputedOutstanding,
        unreconciledBalances: snapshot.unreconciledTotal,
        outstandingPayable: snapshot.verifiedOutstanding,
        netBookPayable: snapshot.netBookPayable,
        dueTodayCount: snapshot.dueTodayCount,
        dueTodayAmount: snapshot.dueTodayAmount,
        upcomingPaymentsCount: snapshot.upcoming7dCount,
        upcomingPaymentsAmount: snapshot.upcoming7dAmount,
        unallocatedPayments: snapshot.unallocatedPaymentsTotal,
        vendorAdvances: snapshot.vendorAdvancesTotal,
        pendingBankReconCount: snapshot.pendingBankReconCount,
        pendingBankReconAmount: snapshot.pendingBankReconAmount,
        monthlyExpenses: snapshot.monthlyExpensesTotal,
        totalPaid30d: snapshot.paidLast30dTotal,
        totalExpenses30d: snapshot.monthlyExpensesTotal,
        pendingPOs,
        outstandingReceivable,
        pendingReceivables,
        reconciliationPending: snapshot.reconciliationPending,
        reconciliationReasons: snapshot.reconciliationReasons,
      },
      snapshot,
      reconOverview: {
        totals: reconMatrix.totals,
        entitySummary: reconMatrix.entitySummary,
      },
      recentPayments,
      overdueBillsList,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(
      error instanceof Error ? error.message : "Failed to fetch accounts summary",
      500
    );
  }
}

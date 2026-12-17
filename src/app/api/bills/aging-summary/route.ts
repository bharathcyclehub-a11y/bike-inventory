export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireAnyFeature, AuthError } from "@/lib/auth-helpers";
import {
  computeEffectiveBillBalance,
  computePayablesSnapshot,
} from "@/lib/accounts/payables-engine";

export async function GET(req: NextRequest) {
  try {
    await requireAnyFeature([
      { module: "bills", action: "view" },
      { module: "payables", action: "view" },
    ]);

    const now = new Date();
    const billedToParam = req.nextUrl.searchParams.get("billedTo");
    const billedTo =
      billedToParam === "HUB" || billedToParam === "CENTRE" ? billedToParam : null;

    const [snapshot, unpaidBills, vendorsWithCD] = await Promise.all([
      computePayablesSnapshot(prisma, { billedTo, now }),
      prisma.vendorBill.findMany({
        where: {
          status: { in: ["PENDING", "PARTIALLY_PAID", "OVERDUE"] },
          ...(billedTo ? { billedTo } : {}),
        },
        select: {
          id: true,
          amount: true,
          paidAmount: true,
          creditApplied: true,
          returnApplied: true,
          status: true,
          dueDate: true,
          billDate: true,
          vendorId: true,
        },
      }),
      prisma.vendor.findMany({
        where: { cdTermsDays: { not: null }, cdPercentage: { gt: 0 } },
        select: { id: true, name: true, cdTermsDays: true, cdPercentage: true },
      }),
    ]);

    const cdVendorMap = new Map(vendorsWithCD.map((v) => [v.id, v]));
    const cdWarnings: Array<{
      billId: string;
      vendorName: string;
      cdDeadline: string;
      cdPercentage: number;
      balance: number;
      daysLeft: number;
    }> = [];

    for (const bill of unpaidBills) {
      const vendor = cdVendorMap.get(bill.vendorId);
      if (!vendor || !vendor.cdTermsDays) continue;

      const balance = computeEffectiveBillBalance(bill);
      if (balance <= 0) continue;

      const cdDeadline = new Date(bill.billDate);
      cdDeadline.setDate(cdDeadline.getDate() + vendor.cdTermsDays);
      const daysLeft = Math.floor((cdDeadline.getTime() - now.getTime()) / (1000 * 60 * 60 * 24));

      if (daysLeft >= -3 && daysLeft <= 7) {
        cdWarnings.push({
          billId: bill.id,
          vendorName: vendor.name,
          cdDeadline: cdDeadline.toISOString(),
          cdPercentage: vendor.cdPercentage!,
          balance,
          daysLeft,
        });
      }
    }

    cdWarnings.sort((a, b) => a.daysLeft - b.daysLeft);

    return successResponse({
      buckets: snapshot.agingBuckets,
      totalOutstanding: snapshot.openBillsBalance,
      verifiedOutstanding: snapshot.verifiedOutstanding,
      unverifiedOutstanding: snapshot.unverifiedOutstanding,
      disputedOutstanding: snapshot.disputedOutstanding,
      reconciliationPending: snapshot.reconciliationPending,
      reconciliationReasons: snapshot.reconciliationReasons,
      duplicateOpeningFlags: snapshot.duplicateOpeningFlags,
      totalCount: snapshot.pendingBillsCount,
      overdueCount: snapshot.overdueBillsCount,
      overdueAmount: snapshot.overdueAmount,
      dueTodayCount: snapshot.dueTodayCount,
      dueTodayAmount: snapshot.dueTodayAmount,
      upcoming7dCount: snapshot.upcoming7dCount,
      upcoming7dAmount: snapshot.upcoming7dAmount,
      vendorAdvancesTotal: snapshot.vendorAdvancesTotal,
      unallocatedPaymentsTotal: snapshot.unallocatedPaymentsTotal,
      cdWarnings,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed to compute aging", 500);
  }
}

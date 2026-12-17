export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse, parseSearchParams } from "@/lib/api-utils";
import { vendorBillSchema } from "@/lib/validations";
import { requireAnyFeature, requireFeature, AuthError } from "@/lib/auth-helpers";
import type { BillStatus } from "@prisma/client";
import {
  computeEffectiveBillBalance,
  computeIstDaysOverdue,
  normalizeInvoiceKey,
} from "@/lib/accounts/payables-engine";

export async function GET(req: NextRequest) {
  try {
    await requireAnyFeature([
      { module: "bills", action: "view" },
      { module: "payables", action: "view" },
    ]);
    const { page, limit, skip, search, searchParams } = parseSearchParams(req.url);
    const status = searchParams.get("status") || undefined;
    const vendorId = searchParams.get("vendorId") || undefined;
    const overdue = searchParams.get("overdue") === "true" || status === "OVERDUE";
    const aging = searchParams.get("aging") || undefined; // "current" | "0-30" | "30-60" | "60+"
    const dueWindow = searchParams.get("due") || undefined; // "today" | "upcoming"
    const verifiedFilter = searchParams.get("verified"); // "true" | "false"
    const dateFrom = searchParams.get("dateFrom") || undefined;
    const dateTo = searchParams.get("dateTo") || undefined;
    const billedTo = searchParams.get("billedTo") || undefined;

    const baseWhere = {
      ...(search && {
        OR: [
          { billNo: { contains: search, mode: "insensitive" as const } },
          { vendor: { name: { contains: search, mode: "insensitive" as const } } },
        ],
      }),
      ...(vendorId && { vendorId }),
      ...(billedTo && billedTo !== "ALL" && { billedTo }),
      ...((dateFrom || dateTo) && {
        billDate: {
          ...(dateFrom && { gte: new Date(dateFrom) }),
          ...(dateTo && { lte: new Date(dateTo + "T23:59:59.999Z") }),
        },
      }),
      ...(status &&
        status !== "ALL" &&
        status !== "OVERDUE" && { status: status as BillStatus }),
      ...(!status || status === "ALL" ? { status: { not: "VOID" as BillStatus } } : {}),
    };

    const allCandidateBills = await prisma.vendorBill.findMany({
      where: baseWhere,
      select: {
        id: true,
        vendorId: true,
        billNo: true,
        zohoBillId: true,
        amount: true,
        paidAmount: true,
        creditApplied: true,
        returnApplied: true,
        isVerified: true,
        status: true,
        dueDate: true,
        billDate: true,
        billedTo: true,
        createdAt: true,
        vendor: { select: { id: true, name: true, code: true, paymentTermDays: true } },
        inboundShipment: { select: { id: true, shipmentNo: true, status: true } },
        _count: { select: { payments: true, paymentAllocations: true } },
      },
      orderBy: [{ dueDate: "asc" }, { billDate: "desc" }],
    });

    const now = new Date();
    const enriched = allCandidateBills.map((b) => {
      const effectiveBalance = computeEffectiveBillBalance(b);
      const daysOverdue = computeIstDaysOverdue(b.dueDate, now);
      const isVerified = Boolean(b.isVerified || b.inboundShipment?.status === "DELIVERED");
      const computedStatus =
        b.status === "VOID"
          ? "VOID"
          : b.status === "DISPUTED"
            ? "DISPUTED"
            : effectiveBalance <= 0.009 || b.status === "PAID"
              ? "PAID"
              : daysOverdue > 0
                ? "OVERDUE"
                : b.paidAmount + (b.creditApplied || 0) + (b.returnApplied || 0) > 0.009
                  ? "PARTIALLY_PAID"
                  : "PENDING";

      return {
        ...b,
        effectiveBalance,
        daysOverdue,
        isVerified,
        computedStatus,
      };
    });

    const filtered = enriched.filter((b) => {
      if (verifiedFilter === "true" && (!b.isVerified || b.effectiveBalance <= 0)) return false;
      if (verifiedFilter === "false" && (b.isVerified || b.effectiveBalance <= 0)) return false;

      if (overdue) {
        return b.effectiveBalance > 0 && b.status !== "DISPUTED" && b.status !== "VOID" && b.daysOverdue > 0;
      }
      if (dueWindow === "today") {
        return b.effectiveBalance > 0 && b.status !== "DISPUTED" && b.status !== "VOID" && b.daysOverdue === 0;
      }
      if (dueWindow === "upcoming") {
        return (
          b.effectiveBalance > 0 &&
          b.status !== "DISPUTED" &&
          b.status !== "VOID" &&
          b.daysOverdue < 0 &&
          b.daysOverdue >= -7
        );
      }
      if (aging) {
        if (b.effectiveBalance <= 0 || b.status === "DISPUTED" || b.status === "VOID") return false;
        if (aging === "current") return b.daysOverdue <= 0;
        if (aging === "0-30") return b.daysOverdue >= 1 && b.daysOverdue <= 30;
        if (aging === "30-60") return b.daysOverdue >= 31 && b.daysOverdue <= 60;
        if (aging === "60+") return b.daysOverdue > 60;
      }
      if (status === "PENDING") {
        return b.effectiveBalance > 0 && b.computedStatus === "PENDING";
      }
      if (status === "PARTIALLY_PAID") {
        return b.effectiveBalance > 0 && (b.status === "PARTIALLY_PAID" || b.computedStatus === "PARTIALLY_PAID");
      }
      return true;
    });

    const total = filtered.length;
    const totalFilteredBalance = filtered.reduce((s, b) => s + b.effectiveBalance, 0);
    const totalFilteredAmount = filtered.reduce((s, b) => s + b.amount, 0);
    const paged = filtered.slice(skip, skip + limit);

    return Response.json({
      success: true,
      data: paged,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
      totals: {
        count: total,
        amount: Math.round(totalFilteredAmount * 100) / 100,
        balance: Math.round(totalFilteredBalance * 100) / 100,
      },
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed to fetch bills", 500);
  }
}

export async function POST(req: NextRequest) {
  try {
    await requireFeature("bills", "create");
    const body = await req.json();
    const data = vendorBillSchema.parse(body);

    const targetNorm = normalizeInvoiceKey(data.billNo);
    const vendorBills = await prisma.vendorBill.findMany({
      where: { vendorId: data.vendorId, status: { not: "VOID" } },
      select: { id: true, billNo: true },
    });
    const dup = vendorBills.find((b) => normalizeInvoiceKey(b.billNo) === targetNorm);
    if (dup) {
      return errorResponse(
        `Duplicate invoice detected for this vendor: "${data.billNo}" matches existing bill "${dup.billNo}"`,
        409
      );
    }

    let dueDate: Date;
    if (data.dueDate) {
      dueDate = new Date(data.dueDate);
    } else {
      const vendor = await prisma.vendor.findUnique({
        where: { id: data.vendorId },
        select: { paymentTermDays: true },
      });
      const billDate = new Date(data.billDate);
      dueDate = new Date(billDate);
      dueDate.setDate(dueDate.getDate() + (vendor?.paymentTermDays || 30));
    }

    const bill = await prisma.vendorBill.create({
      data: {
        vendorId: data.vendorId,
        purchaseOrderId: data.purchaseOrderId || null,
        billNo: data.billNo.trim(),
        billDate: new Date(data.billDate),
        dueDate,
        amount: data.amount,
        billedTo: data.billedTo || "HUB",
        isVerified: Boolean(data.isVerified),
        notes: data.notes,
      },
      include: { vendor: { select: { name: true } } },
    });

    return successResponse(bill, 201);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed to create bill", 400);
  }
}

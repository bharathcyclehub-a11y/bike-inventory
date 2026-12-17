import type { PaymentMode, Prisma } from "@prisma/client";
import { computeEffectiveBillBalance, round2 } from "./payables-engine";
import { logActivity } from "@/lib/activity-log";
import { createLogger } from "@/lib/logger";

const log = createLogger("accounts:payment-allocation");

export interface BillAllocationInput {
  billId: string;
  amount: number;
  cdDiscountAmount?: number;
}

export interface RecordVendorPaymentInput {
  vendorId: string;
  amount: number;
  paymentMode: PaymentMode;
  paymentDate: Date | string;
  referenceNo?: string | null;
  notes?: string | null;
  cdDiscountAmount?: number;
  creditId?: string | null;
  isAdvance?: boolean;
  autoAllocateFifo?: boolean;
  billAllocations?: BillAllocationInput[];
  bankTransactionId?: string | null;
  zohoPaymentId?: string | null;
  recordedById: string;
  recordedByName?: string;
}

/**
 * Atomic, transactional Vendor Payment & Multi-Bill / Partial / Advance allocation engine.
 *
 * Covers all required topologies:
 *  - 1 payment -> 1 invoice (full or partial)
 *  - 1 payment -> N invoices (full or partial across multiple bills)
 *  - N payments -> 1 invoice (cumulative partial allocations)
 *  - Vendor advance (`isAdvance: true` or excess `unallocatedAmount > 0`)
 *  - Unallocated payment (`billAllocations: []`, `unallocatedAmount = amount`)
 */
export async function recordVendorPaymentTx(
  tx: Prisma.TransactionClient,
  input: RecordVendorPaymentInput
) {
  const totalAmount = round2(input.amount);
  if (totalAmount <= 0) {
    throw new Error("Payment amount must be greater than ₹0");
  }

  const vendor = await tx.vendor.findUnique({
    where: { id: input.vendorId },
    select: { id: true, name: true },
  });
  if (!vendor) {
    throw new Error("Vendor not found");
  }

  // Prevent duplicate Zoho payment import
  if (input.zohoPaymentId) {
    const existingZoho = await tx.vendorPayment.findFirst({
      where: { zohoPaymentId: input.zohoPaymentId, reversedAt: null },
    });
    if (existingZoho) {
      return { payment: existingZoho, allocations: [], duplicateSkipped: true };
    }
  }

  let requestedAllocations: BillAllocationInput[] = (input.billAllocations || [])
    .filter((a) => a.billId && round2(a.amount) > 0)
    .map((a) => ({
      billId: a.billId,
      amount: round2(a.amount),
      cdDiscountAmount: round2(a.cdDiscountAmount || 0),
    }));

  // Optional deterministic FIFO auto-allocation when explicitly requested (e.g. bulk bank confirm with FIFO opted-in)
  if (requestedAllocations.length === 0 && input.autoAllocateFifo && !input.isAdvance) {
    const openBills = await tx.vendorBill.findMany({
      where: {
        vendorId: input.vendorId,
        status: { in: ["PENDING", "PARTIALLY_PAID", "OVERDUE"] },
      },
      orderBy: [{ dueDate: "asc" }, { billDate: "asc" }],
    });
    let remainingToAllocate = totalAmount;
    for (const bill of openBills) {
      if (remainingToAllocate <= 0.009) break;
      const billOpen = computeEffectiveBillBalance(bill);
      if (billOpen <= 0.009) continue;
      const take = round2(Math.min(remainingToAllocate, billOpen));
      requestedAllocations.push({ billId: bill.id, amount: take, cdDiscountAmount: 0 });
      remainingToAllocate = round2(remainingToAllocate - take);
    }
  }

  // Apply header-level CD to single allocation if not already distributed
  const topLevelCd = round2(input.cdDiscountAmount || 0);
  if (requestedAllocations.length === 1 && topLevelCd > 0 && !requestedAllocations[0].cdDiscountAmount) {
    requestedAllocations = [
      { ...requestedAllocations[0], cdDiscountAmount: topLevelCd },
    ];
  }

  const allocatedSum = round2(requestedAllocations.reduce((s, a) => s + a.amount, 0));
  if (allocatedSum > totalAmount + 0.01) {
    throw new Error(
      `Allocated total (₹${allocatedSum.toFixed(2)}) cannot exceed payment amount (₹${totalAmount.toFixed(2)})`
    );
  }

  // Validate every target bill BEFORE mutating anything
  const billMap = new Map<string, Awaited<ReturnType<typeof tx.vendorBill.findUnique>>>();
  for (const alloc of requestedAllocations) {
    if (billMap.has(alloc.billId)) {
      throw new Error(`Duplicate allocation entry for the same bill (${alloc.billId})`);
    }
    const bill = await tx.vendorBill.findUnique({ where: { id: alloc.billId } });
    if (!bill) throw new Error(`Bill not found: ${alloc.billId}`);
    if (bill.vendorId !== input.vendorId) {
      throw new Error(`Bill ${bill.billNo} belongs to a different vendor`);
    }
    if (bill.status === "VOID") {
      throw new Error(`Cannot allocate payment to VOID bill ${bill.billNo}`);
    }
    const remaining = computeEffectiveBillBalance(bill);
    const cd = round2(alloc.cdDiscountAmount || 0);
    if (alloc.amount + cd > remaining + 0.01) {
      throw new Error(
        `Allocation + CD (₹${round2(alloc.amount + cd).toFixed(2)}) exceeds remaining balance ₹${remaining.toFixed(2)} on bill ${bill.billNo}`
      );
    }
    billMap.set(alloc.billId, bill);
  }

  // Validate optional credit note usage
  if (input.creditId) {
    const credit = await tx.vendorCredit.findUnique({ where: { id: input.creditId } });
    if (!credit) throw new Error("Credit note not found");
    if (credit.vendorId !== input.vendorId) {
      throw new Error("Credit note does not belong to the selected vendor");
    }
    const creditAvail = round2(credit.amount - credit.usedAmount);
    if (totalAmount > creditAvail + 0.01) {
      throw new Error(`Payment exceeds available credit note balance (₹${creditAvail.toFixed(2)})`);
    }
  }

  const unallocatedAmount = Math.max(0, round2(totalAmount - allocatedSum));
  const totalCdApplied = round2(
    requestedAllocations.length > 0
      ? requestedAllocations.reduce((s, a) => s + (a.cdDiscountAmount || 0), 0)
      : topLevelCd
  );
  const isAdvance = Boolean(input.isAdvance || (requestedAllocations.length === 0 && unallocatedAmount > 0));
  const primaryBillId = requestedAllocations.length === 1 ? requestedAllocations[0].billId : null;

  const payment = await tx.vendorPayment.create({
    data: {
      vendorId: input.vendorId,
      billId: primaryBillId,
      zohoPaymentId: input.zohoPaymentId || null,
      amount: totalAmount,
      unallocatedAmount,
      isAdvance,
      cdDiscountAmount: totalCdApplied,
      paymentMode: input.paymentMode,
      paymentDate: input.paymentDate instanceof Date ? input.paymentDate : new Date(input.paymentDate),
      referenceNo: input.referenceNo || null,
      notes: input.notes || null,
      creditId: input.creditId || null,
      bankTransactionId: input.bankTransactionId || null,
      recordedById: input.recordedById,
    },
    include: {
      vendor: { select: { id: true, name: true } },
      bill: { select: { id: true, billNo: true } },
    },
  });

  const createdAllocations = [];
  for (const alloc of requestedAllocations) {
    const bill = billMap.get(alloc.billId)!;
    const cd = round2(alloc.cdDiscountAmount || 0);
    const createdAlloc = await tx.vendorPaymentAllocation.create({
      data: {
        paymentId: payment.id,
        billId: alloc.billId,
        amount: alloc.amount,
        cdDiscountAmount: cd,
      },
    });
    createdAllocations.push(createdAlloc);

    const newPaidAmount = round2(bill.paidAmount + alloc.amount + cd);
    const totalCovered = round2(newPaidAmount + (bill.creditApplied || 0) + (bill.returnApplied || 0));
    const newStatus = totalCovered >= round2(bill.amount) - 0.01 ? "PAID" : "PARTIALLY_PAID";

    await tx.vendorBill.update({
      where: { id: bill.id },
      data: {
        paidAmount: newPaidAmount,
        status: newStatus,
      },
    });
  }

  if (input.creditId) {
    const credit = await tx.vendorCredit.findUnique({ where: { id: input.creditId } });
    if (credit) {
      await tx.vendorCredit.update({
        where: { id: credit.id },
        data: { usedAmount: round2(credit.usedAmount + totalAmount) },
      });
    }
  }

  await logActivity(tx, {
    module: "bills",
    action: isAdvance ? "advance_recorded" : "payment_recorded",
    entityType: "VendorPayment",
    entityId: payment.id,
    entityRef: payment.referenceNo || payment.id,
    details: `₹${totalAmount.toLocaleString("en-IN")} to ${vendor.name} (${requestedAllocations.length} bill(s) allocated, ₹${unallocatedAmount.toLocaleString("en-IN")} unallocated)`,
    userId: input.recordedById,
    userName: input.recordedByName || "Operator",
  });

  log.info("vendor payment recorded", {
    paymentId: payment.id,
    vendorId: input.vendorId,
    amount: totalAmount,
    allocationsCount: createdAllocations.length,
    unallocatedAmount,
    isAdvance,
  });

  return { payment, allocations: createdAllocations, duplicateSkipped: false };
}

/**
 * Allocates remaining `unallocatedAmount` from an existing Vendor Advance or Unallocated Payment
 * against one or more unpaid VendorBills.
 */
export async function allocateExistingPaymentTx(
  tx: Prisma.TransactionClient,
  opts: {
    paymentId: string;
    allocations: BillAllocationInput[];
    userId: string;
    userName?: string;
  }
) {
  const payment = await tx.vendorPayment.findUnique({
    where: { id: opts.paymentId },
    include: { vendor: { select: { name: true } } },
  });
  if (!payment) throw new Error("Payment not found");
  if (payment.reversedAt) throw new Error("Cannot allocate a reversed payment");

  const available = round2(payment.unallocatedAmount);
  if (available <= 0.009) {
    throw new Error("This payment has no unallocated balance remaining");
  }

  const cleanAllocs = opts.allocations
    .filter((a) => a.billId && round2(a.amount) > 0)
    .map((a) => ({
      billId: a.billId,
      amount: round2(a.amount),
      cdDiscountAmount: round2(a.cdDiscountAmount || 0),
    }));

  if (cleanAllocs.length === 0) {
    throw new Error("Provide at least one bill allocation with amount > ₹0");
  }

  const sumToApply = round2(cleanAllocs.reduce((s, a) => s + a.amount, 0));
  if (sumToApply > available + 0.01) {
    throw new Error(
      `Requested allocation ₹${sumToApply.toFixed(2)} exceeds available unallocated balance ₹${available.toFixed(2)}`
    );
  }

  for (const alloc of cleanAllocs) {
    const bill = await tx.vendorBill.findUnique({ where: { id: alloc.billId } });
    if (!bill) throw new Error(`Bill not found: ${alloc.billId}`);
    if (bill.vendorId !== payment.vendorId) {
      throw new Error(`Bill ${bill.billNo} belongs to another vendor`);
    }
    if (bill.status === "VOID") {
      throw new Error(`Cannot allocate to VOID bill ${bill.billNo}`);
    }
    const rem = computeEffectiveBillBalance(bill);
    if (alloc.amount + alloc.cdDiscountAmount > rem + 0.01) {
      throw new Error(
        `Allocation ₹${(alloc.amount + alloc.cdDiscountAmount).toFixed(2)} exceeds bill ${bill.billNo} open balance ₹${rem.toFixed(2)}`
      );
    }

    await tx.vendorPaymentAllocation.create({
      data: {
        paymentId: payment.id,
        billId: bill.id,
        amount: alloc.amount,
        cdDiscountAmount: alloc.cdDiscountAmount,
      },
    });

    const newPaid = round2(bill.paidAmount + alloc.amount + alloc.cdDiscountAmount);
    const covered = round2(newPaid + (bill.creditApplied || 0) + (bill.returnApplied || 0));
    await tx.vendorBill.update({
      where: { id: bill.id },
      data: {
        paidAmount: newPaid,
        status: covered >= round2(bill.amount) - 0.01 ? "PAID" : "PARTIALLY_PAID",
      },
    });
  }

  const newUnallocated = Math.max(0, round2(available - sumToApply));
  const addCd = round2(cleanAllocs.reduce((s, a) => s + a.cdDiscountAmount, 0));

  const updatedPayment = await tx.vendorPayment.update({
    where: { id: payment.id },
    data: {
      unallocatedAmount: newUnallocated,
      cdDiscountAmount: round2(payment.cdDiscountAmount + addCd),
      ...(cleanAllocs.length === 1 && !payment.billId && newUnallocated === 0
        ? { billId: cleanAllocs[0].billId }
        : {}),
    },
  });

  await logActivity(tx, {
    module: "bills",
    action: "advance_allocated",
    entityType: "VendorPayment",
    entityId: payment.id,
    entityRef: payment.referenceNo || payment.id,
    details: `Allocated ₹${sumToApply.toLocaleString("en-IN")} of advance/unallocated payment for ${payment.vendor.name}; remaining unallocated ₹${newUnallocated.toLocaleString("en-IN")}`,
    userId: opts.userId,
    userName: opts.userName || "Operator",
  });

  log.info("advance/unallocated payment applied", {
    paymentId: payment.id,
    applied: sumToApply,
    newUnallocated,
  });

  return updatedPayment;
}

/**
 * Atomic payment reversal & correction.
 * Restores every affected VendorBill's `paidAmount` & `status`, restores VendorCredit if used,
 * and re-opens any linked BankTransaction for re-matching.
 */
export async function reverseVendorPaymentTx(
  tx: Prisma.TransactionClient,
  opts: { paymentId: string; reason: string; userId: string; userName?: string }
) {
  const reason = opts.reason.trim();
  if (!reason) throw new Error("Reversal reason is required for audit compliance");

  const payment = await tx.vendorPayment.findUnique({
    where: { id: opts.paymentId },
    include: {
      allocations: { where: { reversedAt: null } },
      vendor: { select: { name: true } },
    },
  });
  if (!payment) throw new Error("Payment not found");
  if (payment.reversedAt) throw new Error("Payment has already been reversed");

  const now = new Date();

  if (payment.allocations.length > 0) {
    for (const alloc of payment.allocations) {
      const bill = await tx.vendorBill.findUnique({ where: { id: alloc.billId } });
      if (bill) {
        const deduct = round2(alloc.amount + (alloc.cdDiscountAmount || 0));
        const restoredPaid = Math.max(0, round2(bill.paidAmount - deduct));
        const totalCovered = round2(restoredPaid + (bill.creditApplied || 0) + (bill.returnApplied || 0));
        const nextStatus =
          bill.status === "VOID" || bill.status === "DISPUTED"
            ? bill.status
            : totalCovered >= round2(bill.amount) - 0.01
              ? "PAID"
              : totalCovered > 0.01
                ? "PARTIALLY_PAID"
                : "PENDING";

        await tx.vendorBill.update({
          where: { id: bill.id },
          data: { paidAmount: restoredPaid, status: nextStatus },
        });
      }
    }

    await tx.vendorPaymentAllocation.updateMany({
      where: { paymentId: payment.id, reversedAt: null },
      data: { reversedAt: now },
    });
  } else if (payment.billId) {
    // Legacy single-bill payment without allocation row
    const bill = await tx.vendorBill.findUnique({ where: { id: payment.billId } });
    if (bill) {
      const deduct = round2(payment.amount + (payment.cdDiscountAmount || 0));
      const restoredPaid = Math.max(0, round2(bill.paidAmount - deduct));
      const totalCovered = round2(restoredPaid + (bill.creditApplied || 0) + (bill.returnApplied || 0));
      const nextStatus =
        bill.status === "VOID" || bill.status === "DISPUTED"
          ? bill.status
          : totalCovered >= round2(bill.amount) - 0.01
            ? "PAID"
            : totalCovered > 0.01
              ? "PARTIALLY_PAID"
              : "PENDING";

      await tx.vendorBill.update({
        where: { id: bill.id },
        data: { paidAmount: restoredPaid, status: nextStatus },
      });
    }
  }

  if (payment.creditId) {
    const credit = await tx.vendorCredit.findUnique({ where: { id: payment.creditId } });
    if (credit) {
      await tx.vendorCredit.update({
        where: { id: credit.id },
        data: { usedAmount: Math.max(0, round2(credit.usedAmount - payment.amount)) },
      });
    }
  }

  // Reopen any linked BankTransaction(s)
  const linkedBankTxns = await tx.bankTransaction.findMany({
    where: {
      OR: [
        { confirmedPaymentId: payment.id },
        ...(payment.bankTransactionId ? [{ id: payment.bankTransactionId }] : []),
      ],
    },
  });

  for (const bt of linkedBankTxns) {
    await tx.bankTransaction.update({
      where: { id: bt.id },
      data: {
        matchStatus: "REQUIRES_REVIEW",
        confirmedPaymentId: null,
        confirmedVendorId: null,
        allocatedAmount: 0,
        processedAt: null,
        flagReason: `Payment reversed (${now.toISOString().slice(0, 10)}): ${reason}`,
      },
    });
  }

  const reversed = await tx.vendorPayment.update({
    where: { id: payment.id },
    data: {
      reversedAt: now,
      reversedById: opts.userId,
      reversalReason: reason,
      unallocatedAmount: 0,
    },
  });

  await logActivity(tx, {
    module: "bills",
    action: "payment_reversed",
    entityType: "VendorPayment",
    entityId: payment.id,
    entityRef: payment.referenceNo || payment.id,
    details: `Reversed ₹${round2(payment.amount).toLocaleString("en-IN")} payment to ${payment.vendor.name}. Reason: ${reason}`,
    userId: opts.userId,
    userName: opts.userName || "Operator",
  });

  log.info("vendor payment reversed", {
    paymentId: payment.id,
    vendorId: payment.vendorId,
    amount: payment.amount,
    reopenedBankTxns: linkedBankTxns.length,
  });

  return { payment: reversed, reopenedBankTxns: linkedBankTxns.length };
}

/**
 * Records a Vendor Credit Note, Debit Note, or Purchase Return and optionally applies
 * Credit Note / Purchase Return directly against an open VendorBill.
 */
export async function recordVendorCreditOrReturnTx(
  tx: Prisma.TransactionClient,
  opts: {
    vendorId: string;
    docType: "CREDIT_NOTE" | "DEBIT_NOTE" | "PURCHASE_RETURN";
    creditNoteNo: string;
    amount: number;
    creditDate: Date | string;
    billId?: string | null;
    reason?: string | null;
    notes?: string | null;
    zohoCreditId?: string | null;
    userId: string;
    userName?: string;
  }
) {
  const amt = round2(opts.amount);
  if (amt <= 0) throw new Error("Amount must be greater than ₹0");

  const dup = await tx.vendorCredit.findFirst({
    where: {
      OR: [
        { vendorId: opts.vendorId, creditNoteNo: opts.creditNoteNo.trim() },
        ...(opts.zohoCreditId ? [{ zohoCreditId: opts.zohoCreditId }] : []),
      ],
    },
  });
  if (dup) {
    throw new Error(`Document number ${opts.creditNoteNo} already exists for this vendor`);
  }

  let usedAmount = 0;
  if (opts.billId && (opts.docType === "CREDIT_NOTE" || opts.docType === "PURCHASE_RETURN")) {
    const bill = await tx.vendorBill.findUnique({ where: { id: opts.billId } });
    if (!bill) throw new Error("Linked bill not found");
    if (bill.vendorId !== opts.vendorId) throw new Error("Linked bill belongs to another vendor");
    if (bill.status === "VOID") throw new Error("Cannot apply credit/return to a VOID bill");

    const rem = computeEffectiveBillBalance(bill);
    if (amt > rem + 0.01) {
      throw new Error(
        `${opts.docType.replace("_", " ")} ₹${amt.toFixed(2)} exceeds bill ${bill.billNo} remaining balance ₹${rem.toFixed(2)}`
      );
    }
    usedAmount = amt;

    const nextCredit = opts.docType === "CREDIT_NOTE" ? round2((bill.creditApplied || 0) + amt) : bill.creditApplied || 0;
    const nextReturn = opts.docType === "PURCHASE_RETURN" ? round2((bill.returnApplied || 0) + amt) : bill.returnApplied || 0;
    const totalCovered = round2(bill.paidAmount + nextCredit + nextReturn);

    await tx.vendorBill.update({
      where: { id: bill.id },
      data: {
        creditApplied: nextCredit,
        returnApplied: nextReturn,
        status: totalCovered >= round2(bill.amount) - 0.01 ? "PAID" : "PARTIALLY_PAID",
      },
    });
  }

  const created = await tx.vendorCredit.create({
    data: {
      vendorId: opts.vendorId,
      billId: opts.billId || null,
      zohoCreditId: opts.zohoCreditId || null,
      docType: opts.docType,
      creditNoteNo: opts.creditNoteNo.trim(),
      amount: amt,
      usedAmount,
      reason: opts.reason || null,
      creditDate: opts.creditDate instanceof Date ? opts.creditDate : new Date(opts.creditDate),
      notes: opts.notes || null,
    },
  });

  await logActivity(tx, {
    module: "bills",
    action: `${opts.docType.toLowerCase()}_recorded`,
    entityType: "VendorCredit",
    entityId: created.id,
    entityRef: created.creditNoteNo,
    details: `${opts.docType} ${created.creditNoteNo} for ₹${amt.toLocaleString("en-IN")}`,
    userId: opts.userId,
    userName: opts.userName || "Operator",
  });

  return created;
}

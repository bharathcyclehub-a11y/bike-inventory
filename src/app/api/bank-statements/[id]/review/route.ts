export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { z, ZodError } from "zod";
import type { BankTransaction, ExpenseCategory, PaymentMode, Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireAnyFeature, AuthError } from "@/lib/auth-helpers";
import { createLogger } from "@/lib/logger";
import { listStores } from "@/lib/stores";
import { resolveStore, ExpenseAssignmentError } from "@/lib/expenses/assignment";
import {
  recordVendorPaymentTx,
  reverseVendorPaymentTx,
  type BillAllocationInput,
} from "@/lib/accounts/payment-allocation";
import { resolveBankEntity } from "@/lib/accounts/entity-scope";
import { round2 } from "@/lib/accounts/payables-engine";

const log = createLogger("bank-statements:review");

const EXPENSE_CATEGORY_MAP: Record<string, ExpenseCategory> = {
  EXPENSE_SALARY: "SALARY_ADVANCE",
  EXPENSE_RENT: "SHOP_MAINTENANCE",
  EXPENSE_UTILITY: "UTILITIES",
  EXPENSE_DELIVERY: "DELIVERY",
  EXPENSE_TRANSPORT: "TRANSPORT",
  EXPENSE_OTHER: "MISCELLANEOUS",
};

const confirmExpenseSchema = z.object({
  storeId: z
    .string({ error: "Pick the store this expense belongs to." })
    .trim()
    .min(1, "Pick the store this expense belongs to."),
  category: z.string().optional(),
});

function paymentModeFromReference(reference: string | null, description = ""): PaymentMode {
  const combined = `${reference || ""} ${description}`.toUpperCase();
  if (combined.includes("UPI")) return "UPI";
  if (combined.includes("RTGS")) return "RTGS";
  if (combined.includes("NEFT") || combined.includes("IMPS")) return "NEFT";
  return "CHEQUE";
}

class LineAlreadyProcessedError extends Error {
  readonly status = 409;
}

function expenseFromLine(
  line: BankTransaction,
  opts: { category: ExpenseCategory; storeId: string; recordedById: string }
): Prisma.ExpenseUncheckedCreateInput {
  return {
    date: line.date,
    amount: line.amount,
    category: opts.category,
    description: line.description,
    paidBy: "Bank Transfer",
    paidById: null,
    storeId: opts.storeId,
    paymentMode: paymentModeFromReference(line.reference, line.description),
    referenceNo: line.reference,
    notes: "Auto-recorded from bank statement",
    recordedById: opts.recordedById,
  };
}

// GET — Fetch statement transactions for review
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  let statementId = "";
  try {
    await requireAnyFeature([
      { module: "bank_reconciliation", action: "view" },
      { module: "bills", action: "view" },
    ]);
    const { id } = await params;
    statementId = id;

    const [statement, stores] = await Promise.all([
      prisma.bankStatement.findUnique({
        where: { id },
        include: {
          uploadedBy: { select: { name: true } },
          transactions: {
            orderBy: { date: "desc" },
            include: {
              suggestedVendor: { select: { id: true, name: true } },
              suggestedBill: {
                select: {
                  id: true,
                  billNo: true,
                  amount: true,
                  paidAmount: true,
                  creditApplied: true,
                  returnApplied: true,
                },
              },
            },
          },
        },
      }),
      listStores(),
    ]);

    if (!statement) return errorResponse("Statement not found", 404);
    const expenseStores = stores.map((s) => ({ id: s.id, name: s.name }));
    const ent = resolveBankEntity(statement.bank);

    // Derive opening, closing, raw variance, and intra-file deduplicated variance from original file order (`id` asc)
    const ordered = [...statement.transactions].sort((a, b) => a.id.localeCompare(b.id));
    const withBal = ordered.filter((t) => t.balance !== null && t.balance !== undefined);
    const firstBal = withBal[0];
    const lastBal = withBal[withBal.length - 1];
    const impliedOpeningBalance = firstBal
      ? round2(Number(firstBal.balance) - (firstBal.type === "CREDIT" ? firstBal.amount : -firstBal.amount))
      : null;
    const closingBalance = lastBal ? round2(Number(lastBal.balance)) : null;
    const rawCr = round2(ordered.filter((t) => t.type === "CREDIT").reduce((s, t) => s + t.amount, 0));
    const rawDr = round2(ordered.filter((t) => t.type === "DEBIT").reduce((s, t) => s + t.amount, 0));
    const nonIntraCr = round2(
      ordered
        .filter((t) => t.type === "CREDIT" && !(t.matchStatus === "DUPLICATE" && t.flagReason?.startsWith("Intra-statement")))
        .reduce((s, t) => s + t.amount, 0)
    );
    const nonIntraDr = round2(
      ordered
        .filter((t) => t.type === "DEBIT" && !(t.matchStatus === "DUPLICATE" && t.flagReason?.startsWith("Intra-statement")))
        .reduce((s, t) => s + t.amount, 0)
    );
    const rawBalanceVariance =
      impliedOpeningBalance !== null && closingBalance !== null
        ? round2(closingBalance - (impliedOpeningBalance + rawCr - rawDr))
        : null;
    const deduplicatedBalanceVariance =
      impliedOpeningBalance !== null && closingBalance !== null
        ? round2(closingBalance - (impliedOpeningBalance + nonIntraCr - nonIntraDr))
        : null;

    return successResponse({
      ...statement,
      legalEntity: ent.code,
      legalEntityLabel: ent.shortLabel,
      legalEntityName: ent.legalName,
      maskedAccountHint: ent.maskedAccountHint,
      impliedOpeningBalance,
      closingBalance,
      rawBalanceVariance,
      deduplicatedBalanceVariance,
      expenseStores,
    });
  } catch (error) {
    if (error instanceof AuthError) {
      log.warn("statement load refused", { statementId, status: error.status });
      return errorResponse(error.message, error.status);
    }
    log.error("statement load failed", {
      statementId,
      reason: error instanceof Error ? error.message : String(error),
    });
    return errorResponse(error instanceof Error ? error.message : "Failed to fetch statement", 500);
  }
}

// POST — Confirm/process transaction match (1:1, 1:N, N:1 partial, advance, unallocated, reversal, expense)
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  let statementId = "";
  let actionName = "";
  try {
    const user = await requireAnyFeature([
      { module: "bank_reconciliation", action: "create" },
      { module: "bank_reconciliation", action: "edit" },
      { module: "bills", action: "create" },
    ]);
    const userId = user.id;
    const { id } = await params;
    statementId = id;

    const body = await req.json();
    const {
      txnId,
      txnIds,
      action,
      vendorId,
      billId,
      billAllocations,
      isAdvance,
      autoAllocateFifo,
      cdDiscountAmount,
      reversalReason,
      reason,
    } = body as {
      txnId?: string;
      txnIds?: string[];
      action: "confirm_payment" | "confirm_expense" | "ignore" | "flag" | "reverse_payment";
      vendorId?: string;
      billId?: string;
      billAllocations?: BillAllocationInput[];
      isAdvance?: boolean;
      autoAllocateFifo?: boolean;
      cdDiscountAmount?: number;
      reversalReason?: string;
      reason?: string;
      flagReason?: string;
      storeId?: string;
      category?: string;
    };
    actionName = typeof action === "string" ? action : "";

    const ids = txnIds || (txnId ? [txnId] : []);
    if (ids.length === 0) return errorResponse("No transaction IDs provided", 400);

    // ── Payment Reversal from Bank Reconciliation Screen ─────────────────────
    if (action === "reverse_payment") {
      const targetId = ids[0];
      const line = await prisma.bankTransaction.findFirst({
        where: { id: targetId, statementId: id },
      });
      if (!line || !line.confirmedPaymentId) {
        return errorResponse("No confirmed vendor payment linked to this bank line", 400);
      }
      const reversed = await prisma.$transaction(async (tx) => {
        const res = await reverseVendorPaymentTx(tx, {
          paymentId: line.confirmedPaymentId!,
          reason: reversalReason || reason || "Reversed from Bank Reconciliation",
          userId,
          userName: user.name,
        });
        const matchedLeft = await tx.bankTransaction.count({
          where: { statementId: id, matchStatus: "MATCHED" },
        });
        await tx.bankStatement.update({
          where: { id },
          data: { matchedCount: matchedLeft },
        });
        return res;
      });
      return successResponse({ action: "payment_reversed", ...reversed });
    }

    // ── Bulk Expense ─────────────────────────────────────────────────────────
    if (ids.length > 1 && action === "confirm_expense") {
      const input = confirmExpenseSchema.parse(body);
      const store = await resolveStore(input.storeId, userId);
      const category = EXPENSE_CATEGORY_MAP[input.category ?? ""] ?? "MISCELLANEOUS";

      const recorded = await prisma.$transaction(
        async (tx) => {
          const lines = await tx.bankTransaction.findMany({
            where: {
              id: { in: ids },
              statementId: id,
              processedAt: null,
              type: "DEBIT",
              matchStatus: { not: "DUPLICATE" },
            },
          });
          if (lines.length === 0) {
            throw new LineAlreadyProcessedError("These lines have already been processed or are duplicates.");
          }

          const done: { txnId: string; expenseId: string }[] = [];
          for (const line of lines) {
            const expense = await tx.expense.create({
              data: expenseFromLine(line, { category, storeId: store.id, recordedById: userId }),
            });
            const claimed = await tx.bankTransaction.updateMany({
              where: { id: line.id, statementId: id, processedAt: null },
              data: {
                matchStatus: "EXPENSE",
                confirmedExpenseId: expense.id,
                allocatedAmount: line.amount,
                processedAt: new Date(),
              },
            });
            if (claimed.count !== 1) {
              throw new LineAlreadyProcessedError(
                "Some of these lines were processed concurrently. Refresh and try again."
              );
            }
            done.push({ txnId: line.id, expenseId: expense.id });
          }
          return done;
        },
        { timeout: 30_000 }
      );

      return successResponse({ action, processed: recorded.length });
    }

    // ── Bulk Ignore or Bulk Confirm Payment (FIXED P0.4: atomic FIFO/Advance allocation, updates VendorBill.paidAmount!) ──
    if (ids.length > 1 && (action === "ignore" || action === "confirm_payment")) {
      if (action === "confirm_payment" && !vendorId) {
        return errorResponse("vendorId is required for bulk payment confirmation", 400);
      }

      const bulkRes = await prisma.$transaction(
        async (tx) => {
          const txns = await tx.bankTransaction.findMany({
            where: { id: { in: ids }, statementId: id, processedAt: null },
            orderBy: { date: "asc" },
          });
          if (txns.length === 0) {
            throw new LineAlreadyProcessedError("No unprocessed transactions found");
          }

          let processed = 0;
          const paymentIds: string[] = [];

          for (const t of txns) {
            if (t.matchStatus === "DUPLICATE" && action === "confirm_payment") {
              throw new Error(
                `Bank line "${t.description}" (₹${t.amount}) is flagged DUPLICATE and cannot be confirmed as a payment`
              );
            }
            if (action === "ignore") {
              await tx.bankTransaction.update({
                where: { id: t.id },
                data: { matchStatus: "IGNORED", processedAt: new Date() },
              });
              processed++;
            } else if (action === "confirm_payment" && vendorId) {
              if (t.type !== "DEBIT") {
                throw new Error(`Only DEBIT lines can be confirmed as vendor payments (${t.description})`);
              }
              // Default bulk vendor confirmation to deterministic FIFO bill settlement unless marked as pure advance!
              const { payment, allocations } = await recordVendorPaymentTx(tx, {
                vendorId,
                amount: t.amount,
                paymentMode: paymentModeFromReference(t.reference, t.description),
                paymentDate: t.date,
                referenceNo: t.reference || t.description.slice(0, 50),
                notes: `Bank statement reconciliation (${id}): ${t.description}`,
                isAdvance: Boolean(isAdvance),
                autoAllocateFifo: isAdvance ? false : autoAllocateFifo !== false,
                bankTransactionId: t.id,
                recordedById: userId,
                recordedByName: user.name,
              });

              const allocatedAmt = allocations.reduce((s, a) => s + a.amount, 0);
              const claimed = await tx.bankTransaction.updateMany({
                where: { id: t.id, statementId: id, processedAt: null },
                data: {
                  matchStatus:
                    allocatedAmt > 0 && allocatedAmt < t.amount - 0.01
                      ? "PARTIALLY_MATCHED"
                      : "MATCHED",
                  confirmedVendorId: vendorId,
                  confirmedPaymentId: payment.id,
                  allocatedAmount: allocatedAmt,
                  processedAt: new Date(),
                },
              });
              if (claimed.count !== 1) {
                throw new LineAlreadyProcessedError("Concurrent update detected on bank line");
              }
              paymentIds.push(payment.id);
              processed++;
            }
          }

          const matchedTotal = await tx.bankTransaction.count({
            where: { statementId: id, matchStatus: { in: ["MATCHED", "PARTIALLY_MATCHED"] } },
          });
          await tx.bankStatement.update({
            where: { id },
            data: { matchedCount: matchedTotal },
          });

          return { processed, paymentIds };
        },
        { timeout: 30_000 }
      );

      return successResponse({ action, ...bulkRes });
    }

    // ── Single Transaction Flow ──────────────────────────────────────────────
    const singleId = ids[0];
    const txn = await prisma.bankTransaction.findFirst({
      where: { id: singleId, statementId: id },
    });
    if (!txn) return errorResponse("Transaction not found", 404);

    if (action === "confirm_payment" && vendorId) {
      if (txn.matchStatus === "DUPLICATE") {
        return errorResponse(
          "This bank transaction is flagged as a DUPLICATE and cannot be posted as a payment.",
          409
        );
      }
      if (txn.type !== "DEBIT") {
        return errorResponse("Only a DEBIT bank transaction can be posted as a vendor payment.", 400);
      }

      const explicitAllocs: BillAllocationInput[] =
        billAllocations && billAllocations.length > 0
          ? billAllocations
          : billId
            ? [{ billId, amount: txn.amount, cdDiscountAmount: cdDiscountAmount || 0 }]
            : [];

      const result = await prisma.$transaction(async (tx) => {
        const line = await tx.bankTransaction.findFirst({
          where: { id: singleId, statementId: id, processedAt: null },
        });
        if (!line) throw new LineAlreadyProcessedError("This line has already been processed.");

        const { payment, allocations } = await recordVendorPaymentTx(tx, {
          vendorId,
          amount: line.amount,
          cdDiscountAmount: cdDiscountAmount || 0,
          paymentMode: paymentModeFromReference(line.reference, line.description),
          paymentDate: line.date,
          referenceNo: line.reference || line.description.slice(0, 50),
          notes: `Auto-recorded from bank statement: ${line.description}`,
          isAdvance: Boolean(isAdvance),
          autoAllocateFifo: !isAdvance && explicitAllocs.length === 0 && autoAllocateFifo !== false,
          billAllocations: explicitAllocs,
          bankTransactionId: singleId,
          recordedById: userId,
          recordedByName: user.name,
        });

        const allocatedAmt = allocations.reduce((s, a) => s + a.amount, 0);
        const claimed = await tx.bankTransaction.updateMany({
          where: { id: singleId, statementId: id, processedAt: null },
          data: {
            matchStatus:
              allocatedAmt > 0 && allocatedAmt < line.amount - 0.01
                ? "PARTIALLY_MATCHED"
                : "MATCHED",
            confirmedVendorId: vendorId,
            confirmedPaymentId: payment.id,
            allocatedAmount: allocatedAmt,
            processedAt: new Date(),
          },
        });
        if (claimed.count !== 1) {
          throw new LineAlreadyProcessedError("This line has already been processed.");
        }

        const matchedTotal = await tx.bankTransaction.count({
          where: { statementId: id, matchStatus: { in: ["MATCHED", "PARTIALLY_MATCHED"] } },
        });
        await tx.bankStatement.update({
          where: { id },
          data: { matchedCount: matchedTotal },
        });

        return { payment, allocations };
      });

      log.info("bank match confirmed as payment", {
        statementId: id,
        txnId: singleId,
        paymentId: result.payment.id,
        vendorId,
        allocationsCount: result.allocations.length,
      });
      return successResponse({
        action: "payment_recorded",
        paymentId: result.payment.id,
        unallocatedAmount: result.payment.unallocatedAmount,
      });
    }

    if (action === "confirm_expense") {
      if (txn.type !== "DEBIT") {
        return errorResponse("Only a debit line can be recorded as an expense.", 400);
      }
      if (txn.matchStatus === "DUPLICATE") {
        return errorResponse("Duplicate bank transaction cannot be recorded as an expense.", 409);
      }
      const input = confirmExpenseSchema.parse(body);
      const store = await resolveStore(input.storeId, userId);
      const category = EXPENSE_CATEGORY_MAP[input.category ?? ""] ?? "MISCELLANEOUS";

      const expense = await prisma.$transaction(async (tx) => {
        const line = await tx.bankTransaction.findFirst({
          where: { id: singleId, statementId: id, processedAt: null, type: "DEBIT" },
        });
        if (!line) throw new LineAlreadyProcessedError("This line has already been processed.");

        const created = await tx.expense.create({
          data: expenseFromLine(line, { category, storeId: store.id, recordedById: userId }),
        });
        const claimed = await tx.bankTransaction.updateMany({
          where: { id: singleId, statementId: id, processedAt: null },
          data: {
            matchStatus: "EXPENSE",
            confirmedExpenseId: created.id,
            allocatedAmount: line.amount,
            processedAt: new Date(),
          },
        });
        if (claimed.count !== 1) {
          throw new LineAlreadyProcessedError("This line has already been processed.");
        }
        return created;
      });

      return successResponse({ action: "expense_recorded", expenseId: expense.id });
    }

    if (action === "ignore") {
      await prisma.bankTransaction.update({
        where: { id: singleId },
        data: { matchStatus: "IGNORED", processedAt: new Date() },
      });
      return successResponse({ action: "ignored" });
    }

    if (action === "flag") {
      await prisma.bankTransaction.update({
        where: { id: singleId },
        data: {
          matchStatus: "FLAGGED",
          flagReason: body.flagReason || "Manually flagged",
          processedAt: new Date(),
        },
      });
      return successResponse({ action: "flagged" });
    }

    return errorResponse("Invalid action", 400);
  } catch (error) {
    if (error instanceof AuthError) {
      return errorResponse(error.message, error.status);
    }
    if (error instanceof ZodError) {
      return errorResponse(error.issues[0]?.message ?? "Invalid request", 400);
    }
    if (error instanceof ExpenseAssignmentError || error instanceof LineAlreadyProcessedError) {
      return errorResponse(error.message, error.status);
    }
    log.error("review action failed", {
      statementId,
      action: actionName,
      reason: error instanceof Error ? error.message : String(error),
    });
    return errorResponse(error instanceof Error ? error.message : "Failed to process transaction", 400);
  }
}

export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { z } from "zod";
import type { ExpenseCategory, PaymentMode } from "@prisma/client";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireAnyFeature, AuthError } from "@/lib/auth-helpers";
import { createLogger } from "@/lib/logger";
import { logActivity } from "@/lib/activity-log";
import { listStores } from "@/lib/stores";
import { resolveStore } from "@/lib/expenses/assignment";
import { resolveBankEntity, type LegalEntityCode } from "@/lib/accounts/entity-scope";
import {
  computeEffectiveBillBalance,
  computePayablesSnapshot,
  round2,
} from "@/lib/accounts/payables-engine";
import { recordVendorPaymentTx } from "@/lib/accounts/payment-allocation";
import {
  classifyUnmatchedCounterparty,
  computeVendorReconciliationMatrix,
  detectManualVerificationVendorPayment,
} from "@/lib/accounts/vendor-reconciliation";

const log = createLogger("accounts:pending-review");

function paymentModeFromRef(reference: string | null, description = ""): PaymentMode {
  const combined = `${reference || ""} ${description}`.toUpperCase();
  if (combined.includes("UPI")) return "UPI";
  if (combined.includes("RTGS")) return "RTGS";
  if (combined.includes("NEFT") || combined.includes("IMPS") || combined.includes("INFT")) {
    return "NEFT";
  }
  return "CHEQUE";
}

const EXPENSE_CATEGORIES: ExpenseCategory[] = [
  "DELIVERY",
  "TRANSPORT",
  "SHOP_MAINTENANCE",
  "UTILITIES",
  "SALARY_ADVANCE",
  "FOOD_TEA",
  "STATIONERY",
  "MISCELLANEOUS",
];

const actionSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("verify_vendor_payment"),
    txnId: z.string().min(1),
    vendorId: z.string().min(1),
    allocationMode: z.enum(["BILL", "FIFO", "ADVANCE"]),
    billId: z.string().optional(),
    reviewNote: z.string().trim().max(500).optional(),
  }),
  z.object({
    action: z.literal("classify_bank_expense"),
    txnId: z.string().min(1),
    storeId: z.string().min(1),
    expenseCategory: z.enum([
      "DELIVERY",
      "TRANSPORT",
      "SHOP_MAINTENANCE",
      "UTILITIES",
      "SALARY_ADVANCE",
      "FOOD_TEA",
      "STATIONERY",
      "MISCELLANEOUS",
    ]),
    reviewNote: z.string().trim().max(500).optional(),
  }),
  z.object({
    action: z.literal("classify_bank_non_pnl"),
    txnId: z.string().min(1),
    classification: z.enum([
      "OWNER_DRAWINGS",
      "INTERNAL_TRANSFER",
      "STATUTORY_TAX_GST_TDS",
      "POS_REVERSAL_OR_REFUND",
      "HOLD_SUSPENSE_VOUCHER_NEEDED",
      "LINK_SUGGESTED_VENDOR",
      "VALID_SPLIT_TRANCHE",
      "FLAG_DUPLICATE_OVERPAYMENT",
      "IGNORE_NON_ACCOUNTING",
    ]),
    vendorId: z.string().optional(),
    reviewNote: z.string().trim().min(2, "Enter a short verification note").max(500),
  }),
  z.object({
    action: z.literal("correct_ledger_entry"),
    entryId: z.string().min(1),
    amount: z.number().positive().optional(),
    entryDate: z.string().optional(),
    direction: z.union([z.literal(1), z.literal(-1)]).optional(),
    ref: z.string().max(120).optional(),
    matchStatus: z
      .enum([
        "UNMATCHED",
        "MATCHED",
        "NEEDS_REVIEW",
        "THEY_MISSING",
        "WE_MISSING",
        "DISPUTED",
        "IGNORED",
      ])
      .optional(),
    reviewNote: z.string().trim().min(2, "Enter a short correction note").max(500),
  }),
  z.object({
    action: z.literal("resolve_sheet_formula"),
    statementId: z.string().min(1),
    mode: z.enum(["ACCEPT_COMPUTED_CLOSING", "ADD_AUDIT_NOTE"]),
    reviewNote: z.string().trim().min(3, "Enter a short audit note").max(500),
  }),
]);

export async function GET() {
  try {
    await requireAnyFeature([
      { module: "accounts", action: "view" },
      { module: "bank_reconciliation", action: "view" },
      { module: "payables", action: "view" },
      { module: "bills", action: "view" },
    ]);

    const [snapshot, matrix, stores, vendors, openBills, bankStatements, brandStatements] =
      await Promise.all([
        computePayablesSnapshot(prisma),
        computeVendorReconciliationMatrix(prisma),
        listStores(),
        prisma.vendor.findMany({
          where: { isActive: true },
          select: { id: true, name: true, code: true },
          orderBy: { name: "asc" },
        }),
        prisma.vendorBill.findMany({
          where: { status: { in: ["PENDING", "PARTIALLY_PAID", "OVERDUE"] } },
          select: {
            id: true,
            vendorId: true,
            billNo: true,
            amount: true,
            paidAmount: true,
            creditApplied: true,
            returnApplied: true,
            status: true,
            dueDate: true,
            isVerified: true,
          },
          orderBy: { dueDate: "asc" },
        }),
        prisma.bankStatement.findMany({
          where: { fileName: { not: "HDFC_Hub_Week45_Nov2026.csv" } },
          include: {
            transactions: {
              include: {
                suggestedVendor: { select: { id: true, name: true, code: true } },
              },
              orderBy: { date: "desc" },
            },
          },
          orderBy: { createdAt: "asc" },
        }),
        prisma.brandStatement.findMany({
          include: {
            vendor: {
              select: {
                id: true,
                name: true,
                code: true,
                ledgerProfile: { select: { ledgerOpeningAmount: true } },
              },
            },
            entries: { orderBy: { entryDate: "asc" } },
          },
          orderBy: { createdAt: "desc" },
        }),
      ]);

    const latestStmtByVendor = new Map<string, (typeof brandStatements)[number]>();
    for (const bs of brandStatements) {
      if (!latestStmtByVendor.has(bs.vendorId)) latestStmtByVendor.set(bs.vendorId, bs);
    }

    const unrecordedByTxn = new Map(matrix.unrecordedBankPayments.map((u) => [u.txnId, u]));
    const varianceByTxn = new Map(matrix.varianceMatchedBankPayments.map((u) => [u.txnId, u]));
    const vendorRowById = new Map(matrix.vendors.map((v) => [v.vendorId, v]));

    // 1. Payments Queue (Unconfirmed Suggested Vendor Bank Outflows)
    const paymentsQueue: Array<{
      txnId: string;
      statementId: string;
      entity: LegalEntityCode;
      bank: string;
      date: string;
      amount: number;
      reference: string;
      description: string;
      matchStatus: string;
      flagReason: string | null;
      vendorId: string;
      vendorName: string;
      vendorCode: string;
      sheetName: string | null;
      ledgerStatus:
        | "GENUINELY_UNRECORDED"
        | "IN_SHEET_WITH_VARIANCE"
        | "IN_UPLOADED_SHEET"
        | "NO_UPLOADED_SHEET";
      ledgerExplanation: string;
      manualVerificationFlag: boolean;
      manualVerificationReason: string | null;
      defaultRejectMode:
        | "IGNORE_NON_ACCOUNTING"
        | "OWNER_DRAWINGS"
        | "HOLD_SUSPENSE_VOUCHER_NEEDED";
    }> = [];

    // 4. Suspense & Unmatched Queue (Individual classification)
    const suspenseQueue: Array<{
      txnId: string;
      statementId: string;
      entity: LegalEntityCode;
      bank: string;
      date: string;
      amount: number;
      reference: string;
      description: string;
      matchStatus: string;
      suggestedCategory: string | null;
      flagReason: string | null;
      subBucket:
        | "SUSPENSE_DRAWINGS"
        | "MISSING_VENDOR_LEDGER"
        | "CREDIT_CARD_OR_REPEATED_UPI"
        | "CONTRA_OR_STATUTORY"
        | "SMALL_STORE_UPI";
      payeeLabel: string;
      actionHint: string;
    }> = [];

    // Collect non-duplicate debits for same-day equal-amount duplicate pair detection
    const allNonDupDebits: Array<{
      txnId: string;
      statementId: string;
      entity: LegalEntityCode;
      bank: string;
      dateStr: string;
      ts: number;
      amount: number;
      reference: string;
      description: string;
      payeeKey: string;
      payeeDisplay: string;
      flagReason: string | null;
      matchStatus: string;
    }> = [];

    const blockedDuplicatesSample: Array<{
      txnId: string;
      entity: LegalEntityCode;
      bank: string;
      fileName: string;
      date: string;
      type: string;
      amount: number;
      reference: string;
      description: string;
      flagReason: string | null;
    }> = [];

    for (const s of bankStatements) {
      const ent = resolveBankEntity(s.bank).code;

      for (const t of s.transactions) {
        const dStr = t.date.toISOString().slice(0, 10);
        const amt = round2(t.amount);

        if (t.matchStatus === "DUPLICATE") {
          if (blockedDuplicatesSample.length < 50) {
            blockedDuplicatesSample.push({
              txnId: t.id,
              entity: ent,
              bank: s.bank,
              fileName: s.fileName,
              date: dStr,
              type: t.type,
              amount: amt,
              reference: t.reference || "",
              description: t.description,
              flagReason: t.flagReason,
            });
          }
          continue;
        }

        if (t.type !== "DEBIT") continue;

        // Track for same-day equal-amount pair inspection (>= ₹25,000)
        if (amt >= 25000) {
          const upiKeyMatch = t.description.match(/([A-Z0-9.*_-]+@[A-Z0-9]+)/i);
          const maskedMatch = t.description.match(/^(UPI-X{4,}[0-9]+)/i);
          const payeeKey = t.suggestedVendorId
            ? `VENDOR:${t.suggestedVendorId}`
            : upiKeyMatch
            ? `VPA:${upiKeyMatch[1].toUpperCase()}`
            : maskedMatch
            ? `MASK:${maskedMatch[1].toUpperCase()}`
            : "";
          if (payeeKey) {
            allNonDupDebits.push({
              txnId: t.id,
              statementId: s.id,
              entity: ent,
              bank: s.bank,
              dateStr: dStr,
              ts: t.date.getTime(),
              amount: amt,
              reference: t.reference || "",
              description: t.description,
              payeeKey,
              payeeDisplay:
                t.suggestedVendor?.name ||
                (upiKeyMatch ? upiKeyMatch[1] : maskedMatch ? maskedMatch[1] : "Payee"),
              flagReason: t.flagReason,
              matchStatus: t.matchStatus,
            });
          }
        }

        // Skip already-confirmed bank lines
        if (
          t.matchStatus === "MATCHED" ||
          t.matchStatus === "EXPENSE" ||
          t.matchStatus === "IGNORED"
        ) {
          continue;
        }

        if (t.suggestedVendorId && t.suggestedVendor) {
          const unrec = unrecordedByTxn.get(t.id);
          const vari = varianceByTxn.get(t.id);
          const vRow = vendorRowById.get(t.suggestedVendorId);
          const hasSheet = Boolean(vRow?.hasImportedLedger);

          const ledgerStatus = unrec
            ? "GENUINELY_UNRECORDED"
            : vari
            ? "IN_SHEET_WITH_VARIANCE"
            : hasSheet
            ? "IN_UPLOADED_SHEET"
            : "NO_UPLOADED_SHEET";

          const ledgerExplanation = unrec
            ? unrec.explanation
            : vari
            ? vari.explanation
            : hasSheet
            ? `Matches payment entry in LEDGER.xlsx [${vRow?.sheetName || "Sheet"}] — awaiting Srinu Bhai confirmation to post in BCH Ops`
            : "No supplier sheet uploaded in LEDGER.xlsx — verify supplier invoice before posting";

          const manualCheck = detectManualVerificationVendorPayment(
            t.description,
            amt,
            t.suggestedVendor.name
          );

          paymentsQueue.push({
            txnId: t.id,
            statementId: s.id,
            entity: ent,
            bank: s.bank,
            date: dStr,
            amount: amt,
            reference: t.reference || "",
            description: t.description,
            matchStatus: t.matchStatus,
            flagReason: t.flagReason,
            vendorId: t.suggestedVendor.id,
            vendorName: t.suggestedVendor.name,
            vendorCode: t.suggestedVendor.code,
            sheetName: vRow?.sheetName || null,
            ledgerStatus,
            ledgerExplanation,
            manualVerificationFlag: manualCheck.flag,
            manualVerificationReason: manualCheck.reason,
            defaultRejectMode: manualCheck.defaultRejectMode,
          });
        } else if (
          t.suggestedCategory === "OWNER_DRAWINGS_OR_SUSPENSE" ||
          !t.suggestedCategory ||
          t.matchStatus === "REQUIRES_REVIEW" ||
          t.matchStatus === "FLAGGED"
        ) {
          let subBucket: (typeof suspenseQueue)[number]["subBucket"] = "SMALL_STORE_UPI";
          let payeeLabel = "Untagged Store / Phone UPI";
          let actionHint = "Verify supporting voucher and classify individually";

          if (t.suggestedCategory === "OWNER_DRAWINGS_OR_SUSPENSE") {
            subBucket = "SUSPENSE_DRAWINGS";
            const tagM = t.description.match(/\[Tag:\s*([^\]]+)\]/i);
            payeeLabel = tagM ? `Tagged [${tagM[1].trim()}]` : "Owner Drawings / Suspense";
            actionHint =
              "Confirm with Srinu Bhai / Owner whether personal drawing, supplier payout, or store expense";
          } else if (
            t.suggestedCategory === "INTERNAL_TRANSFER" ||
            t.suggestedCategory === "STATUTORY_TAX_GST_TDS" ||
            t.suggestedCategory === "POS_REVERSAL_OR_REFUND"
          ) {
            subBucket = "CONTRA_OR_STATUTORY";
            payeeLabel = t.suggestedCategory.replace(/_/g, " ");
            actionHint = t.flagReason || "Verify contra / challan / settlement batch";
          } else {
            const c = classifyUnmatchedCounterparty(t.description);
            payeeLabel = c.payee;
            actionHint = c.actionRequired;
            if (c.category === "Missing Vendor Ledger" || c.category === "Marketing Agency (No Bill)") {
              subBucket = "MISSING_VENDOR_LEDGER";
            } else if (
              c.category === "Credit Card Settlement" ||
              c.category === "Repeated Individual UPI" ||
              c.category === "Landlord / Missing Vendor" ||
              c.category === "Masked Beneficiary UPI"
            ) {
              subBucket = "CREDIT_CARD_OR_REPEATED_UPI";
            } else {
              subBucket = "SMALL_STORE_UPI";
            }
          }

          suspenseQueue.push({
            txnId: t.id,
            statementId: s.id,
            entity: ent,
            bank: s.bank,
            date: dStr,
            amount: amt,
            reference: t.reference || "",
            description: t.description,
            matchStatus: t.matchStatus,
            suggestedCategory: t.suggestedCategory,
            flagReason: t.flagReason,
            subBucket,
            payeeLabel,
            actionHint,
          });
        }
      }
    }

    const rankLedgerStatus = (st: (typeof paymentsQueue)[number]["ledgerStatus"]) =>
      st === "GENUINELY_UNRECORDED"
        ? 0
        : st === "IN_SHEET_WITH_VARIANCE"
        ? 1
        : st === "NO_UPLOADED_SHEET"
        ? 2
        : 3;

    paymentsQueue.sort(
      (a, b) =>
        rankLedgerStatus(a.ledgerStatus) - rankLedgerStatus(b.ledgerStatus) ||
        b.amount - a.amount
    );

    suspenseQueue.sort((a, b) => b.amount - a.amount);

    // 2A. Suspected Same-Day / Next-Day Equal-Amount Bank Payout Pairs
    allNonDupDebits.sort((a, b) => a.ts - b.ts || b.amount - a.amount);
    const suspectedBankPairs: Array<{
      pairKey: string;
      entity: LegalEntityCode;
      payeeDisplay: string;
      amount: number;
      first: {
        txnId: string;
        bank: string;
        date: string;
        reference: string;
        description: string;
        flagReason: string | null;
      };
      second: {
        txnId: string;
        bank: string;
        date: string;
        reference: string;
        description: string;
        flagReason: string | null;
      };
    }> = [];

    for (let i = 0; i < allNonDupDebits.length; i++) {
      const a = allNonDupDebits[i];
      for (let j = i + 1; j < allNonDupDebits.length; j++) {
        const b = allNonDupDebits[j];
        if (Math.abs(b.ts - a.ts) > 86400000) break;
        if (a.payeeKey === b.payeeKey && Math.abs(a.amount - b.amount) < 0.01) {
          suspectedBankPairs.push({
            pairKey: `${a.txnId}_${b.txnId}`,
            entity: a.entity === "BCC" || b.entity === "BCC" ? "BCC" : "BCH",
            payeeDisplay: a.payeeDisplay,
            amount: a.amount,
            first: {
              txnId: a.txnId,
              bank: a.bank,
              date: a.dateStr,
              reference: a.reference,
              description: a.description,
              flagReason: a.flagReason,
            },
            second: {
              txnId: b.txnId,
              bank: b.bank,
              date: b.dateStr,
              reference: b.reference,
              description: b.description,
              flagReason: b.flagReason,
            },
          });
        }
      }
    }
    suspectedBankPairs.sort((a, b) => b.amount - a.amount);

    // 2B & 3. Intra-Sheet Duplicates & Broken / Variance Ledger Discrepancies
    const intraSheetDuplicates: Array<{
      entryId: string;
      statementId: string;
      vendorId: string;
      vendorName: string;
      sheetName: string;
      entity: LegalEntityCode;
      entryDate: string;
      amount: number;
      direction: number;
      ref: string;
      note: string;
      matchStatus: string;
      reviewNote: string | null;
    }> = [];

    const ledgerDiscrepanciesQueue: Array<{
      statementId: string;
      vendorId: string;
      vendorName: string;
      sheetName: string;
      entity: LegalEntityCode;
      openingBalance: number;
      computedClosing: number;
      claimedClosing: number;
      sheetFormulaDiff: number;
      tiesOut: boolean;
      unrecordedBankCount: number;
      unrecordedBankAmount: number;
      varianceBankCount: number;
      intraSheetDupCount: number;
      extractionNote: string | null;
      issueSummary: string[];
      entries: Array<{
        id: string;
        entryDate: string;
        type: string;
        direction: number;
        amount: number;
        ref: string;
        note: string;
        matchStatus: string;
        reviewNote: string | null;
        isDuplicateFlagged: boolean;
      }>;
    }> = [];

    for (const [, bs] of latestStmtByVendor) {
      const vRow = vendorRowById.get(bs.vendorId);
      const m = (bs.fileName || "").match(/\[([^\]]+)\]/);
      const sheetName = m ? m[1].trim() : bs.fileName || "Sheet";
      const entity: LegalEntityCode =
        sheetName.toUpperCase() === "LITTELE" ||
        ((vRow?.bccBankCount || 0) > 0 && (vRow?.bchBankCount || 0) === 0)
          ? "BCC"
          : "BCH";

      const seenRows = new Set<string>();
      const dupIds = new Set<string>();
      for (const e of bs.entries) {
        const dStr = e.entryDate.toISOString().slice(0, 10);
        const dupKey = `${dStr}|${e.direction}|${round2(e.amount)}|${(e.ref || "").trim().toUpperCase()}`;
        const isDup = seenRows.has(dupKey) || (e.note || "").includes("[DUPLICATE IN SHEET]");
        seenRows.add(dupKey);
        if (isDup) {
          dupIds.add(e.id);
          intraSheetDuplicates.push({
            entryId: e.id,
            statementId: bs.id,
            vendorId: bs.vendorId,
            vendorName: bs.vendor.name,
            sheetName,
            entity,
            entryDate: dStr,
            amount: round2(e.amount),
            direction: e.direction,
            ref: e.ref || "",
            note: e.note || "",
            matchStatus: e.matchStatus,
            reviewNote: e.reviewNote,
          });
        }
      }

      const openingBalance = round2(bs.vendor.ledgerProfile?.ledgerOpeningAmount ?? 0);
      const activeEntries = bs.entries.filter((e) => e.matchStatus !== "IGNORED");
      let purchases = 0;
      let credits = 0;
      for (const e of activeEntries) {
        if (e.direction > 0) purchases = round2(purchases + e.amount);
        else if (e.direction < 0) credits = round2(credits + e.amount);
      }
      const computedClosing = round2(openingBalance + purchases - credits);
      const claimedClosing = round2(bs.claimedClosing ?? computedClosing);
      const sheetFormulaDiff = round2(computedClosing - claimedClosing);
      const tiesOut = Boolean(bs.tiesOut && Math.abs(sheetFormulaDiff) <= 1);

      const hasFormulaIssue = !tiesOut;
      const hasVariance = (vRow?.varianceMatchedBankCount || 0) > 0;
      const hasDup = dupIds.size > 0;

      if (hasFormulaIssue || hasVariance || hasDup) {
        const issueSummary: string[] = [];
        if (hasFormulaIssue) {
          issueSummary.push(
            `Running balance formula mismatch: Sheet claims ₹${claimedClosing.toLocaleString("en-IN")} vs true computed ₹${computedClosing.toLocaleString("en-IN")} (Δ ${sheetFormulaDiff > 0 ? "+" : ""}₹${sheetFormulaDiff.toLocaleString("en-IN")})`
          );
        }
        if (hasDup) {
          issueSummary.push(`${dupIds.size} repeated payment row(s) inside [${sheetName}]`);
        }
        if (hasVariance && vRow) {
          for (const d of vRow.unrecordedBankDetails.filter(
            (x) => x.status === "IN_SHEET_WITH_VARIANCE"
          )) {
            issueSummary.push(d.explanation);
          }
        }

        // Include duplicate rows + tail 14 rows so Srinu Bhai sees the exact broken lines immediately
        const tailSet = new Set(bs.entries.slice(-14).map((e) => e.id));
        const relevantEntries = bs.entries
          .filter(
            (e) =>
              dupIds.has(e.id) ||
              tailSet.has(e.id) ||
              e.reviewedAt !== null ||
              (vRow?.unrecordedBankDetails || []).some(
                (d) => Math.abs(d.amount - e.amount) <= 50
              )
          )
          .map((e) => ({
            id: e.id,
            entryDate: e.entryDate.toISOString().slice(0, 10),
            type: e.type,
            direction: e.direction,
            amount: round2(e.amount),
            ref: e.ref || "",
            note: e.note || "",
            matchStatus: e.matchStatus,
            reviewNote: e.reviewNote,
            isDuplicateFlagged: dupIds.has(e.id),
          }));

        ledgerDiscrepanciesQueue.push({
          statementId: bs.id,
          vendorId: bs.vendorId,
          vendorName: bs.vendor.name,
          sheetName,
          entity,
          openingBalance,
          computedClosing,
          claimedClosing,
          sheetFormulaDiff,
          tiesOut,
          unrecordedBankCount: vRow?.unrecordedBankCount || 0,
          unrecordedBankAmount: vRow?.unrecordedBankAmount || 0,
          varianceBankCount: vRow?.varianceMatchedBankCount || 0,
          intraSheetDupCount: dupIds.size,
          extractionNote: bs.extractionNote,
          issueSummary,
          entries: relevantEntries,
        });
      }
    }

    ledgerDiscrepanciesQueue.sort(
      (a, b) => Math.abs(b.sheetFormulaDiff) - Math.abs(a.sheetFormulaDiff)
    );

    const openBillsByVendor: Record<
      string,
      Array<{ id: string; billNo: string; effectiveBalance: number; dueDate: string }>
    > = {};
    for (const b of openBills) {
      const bal = computeEffectiveBillBalance(b);
      if (bal <= 0) continue;
      const arr = openBillsByVendor[b.vendorId] || [];
      arr.push({
        id: b.id,
        billNo: b.billNo,
        effectiveBalance: bal,
        dueDate: b.dueDate.toISOString().slice(0, 10),
      });
      openBillsByVendor[b.vendorId] = arr;
    }

    return successResponse({
      summary: {
        confirmedVerifiedPayable: snapshot.verifiedOutstanding,
        unverifiedBchBooks: snapshot.unreconciledTotal,
        unverifiedImportedLedgerNet: matrix.totals.netLedgerClosing,
        unverifiedImportedLedgerGross: matrix.totals.payableVendorsAmount,
        unrecordedBankCount: matrix.totals.unrecordedBankTxnsCount,
        unrecordedBankAmount: matrix.totals.unrecordedBankAmount,
        standardUnrecordedBankCount: matrix.totals.standardUnrecordedBankCount,
        standardUnrecordedBankAmount: matrix.totals.standardUnrecordedBankAmount,
        flaggedManualVerifyCount: matrix.totals.flaggedManualVerifyCount,
        flaggedManualVerifyAmount: matrix.totals.flaggedManualVerifyAmount,
        varianceMatchedBankCount: matrix.totals.varianceMatchedBankCount,
        varianceMatchedBankAmount: matrix.totals.varianceMatchedBankAmount,
        uniqueTransactionsTotal: matrix.totals.uniqueTransactionsTotal,
        uniqueDebitsCount: matrix.totals.uniqueCategorizedDebitsCount,
        uniqueCreditsCount: matrix.totals.uniqueCategorizedCreditsCount,
        counts: {
          paymentsTotal: paymentsQueue.length,
          paymentsBch: paymentsQueue.filter((x) => x.entity === "BCH").length,
          paymentsBcc: paymentsQueue.filter((x) => x.entity === "BCC").length,
          duplicatesTotal:
            suspectedBankPairs.length +
            intraSheetDuplicates.filter((d) => d.matchStatus !== "IGNORED").length,
          ledgerIssuesTotal: ledgerDiscrepanciesQueue.length,
          suspenseTotal: suspenseQueue.length,
          suspenseBch: suspenseQueue.filter((x) => x.entity === "BCH").length,
          suspenseBcc: suspenseQueue.filter((x) => x.entity === "BCC").length,
        },
      },
      stores: stores.map((s) => ({ id: s.id, name: s.name })),
      vendors,
      openBillsByVendor,
      expenseCategories: EXPENSE_CATEGORIES,
      paymentsQueue,
      duplicatesQueue: {
        suspectedBankPairs,
        intraSheetDuplicates,
        blockedDuplicatesCount: matrix.totals.duplicateBlockedTotal,
        blockedDuplicatesDebits: matrix.totals.duplicateBlockedDebitsCount,
        blockedDuplicatesCredits: matrix.totals.duplicateBlockedCreditsCount,
        blockedDuplicatesSample,
      },
      ledgerDiscrepanciesQueue,
      suspenseQueue,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("pending-review GET failed", {
      message: error instanceof Error ? error.message : String(error),
    });
    return errorResponse("Failed to load Pending Review queues", 500);
  }
}

async function recomputeBrandStatementTotalsTx(
  tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0],
  statementId: string
) {
  const bs = await tx.brandStatement.findUnique({
    where: { id: statementId },
    include: {
      vendor: { select: { ledgerProfile: { select: { ledgerOpeningAmount: true } } } },
      entries: true,
    },
  });
  if (!bs) return null;
  const opening = round2(bs.vendor.ledgerProfile?.ledgerOpeningAmount ?? 0);
  let purchases = 0;
  let credits = 0;
  for (const e of bs.entries) {
    if (e.matchStatus === "IGNORED") continue;
    if (e.direction > 0) purchases = round2(purchases + e.amount);
    else if (e.direction < 0) credits = round2(credits + e.amount);
  }
  const computedClosing = round2(opening + purchases - credits);
  const claimed = round2(bs.claimedClosing ?? computedClosing);
  const tiesOut = Math.abs(computedClosing - claimed) <= 1;

  return tx.brandStatement.update({
    where: { id: statementId },
    data: { computedClosing, tiesOut },
  });
}

export async function POST(req: NextRequest) {
  try {
    const user = await requireAnyFeature([
      { module: "accounts", action: "edit" },
      { module: "bank_reconciliation", action: "edit" },
      { module: "bank_reconciliation", action: "create" },
      { module: "bills", action: "edit" },
      { module: "brand_ledger", action: "edit" },
    ]);

    const parsed = actionSchema.parse(await req.json());

    if (parsed.action === "verify_vendor_payment") {
      const result = await prisma.$transaction(async (tx) => {
        const line = await tx.bankTransaction.findUnique({
          where: { id: parsed.txnId },
          include: { statement: { select: { id: true, bank: true } } },
        });
        if (!line) throw new Error("Bank transaction not found");
        if (line.matchStatus === "MATCHED" || line.confirmedPaymentId) {
          throw new Error("This bank transaction has already been confirmed");
        }

        const allocations =
          parsed.allocationMode === "BILL" && parsed.billId
            ? [{ billId: parsed.billId, amount: round2(line.amount) }]
            : [];

        const recorded = await recordVendorPaymentTx(tx, {
          vendorId: parsed.vendorId,
          amount: round2(line.amount),
          paymentMode: paymentModeFromRef(line.reference, line.description),
          paymentDate: line.date,
          referenceNo: line.reference,
          notes: parsed.reviewNote
            ? `[Pending Review Verified by ${user.name}] ${parsed.reviewNote}`
            : `[Pending Review Verified by ${user.name}] ${line.description.slice(0, 140)}`,
          isAdvance: parsed.allocationMode === "ADVANCE",
          autoAllocateFifo: parsed.allocationMode === "FIFO",
          billAllocations: allocations,
          bankTransactionId: line.id,
          recordedById: user.id,
          recordedByName: user.name,
        });

        await tx.bankTransaction.update({
          where: { id: line.id },
          data: {
            matchStatus: "MATCHED",
            confirmedVendorId: parsed.vendorId,
            confirmedPaymentId: recorded.payment.id,
            processedAt: new Date(),
            flagReason: parsed.reviewNote
              ? `Verified by ${user.name}: ${parsed.reviewNote}`
              : `Verified by ${user.name}`,
          },
        });

        const matchedCount = await tx.bankTransaction.count({
          where: { statementId: line.statementId, matchStatus: "MATCHED" },
        });
        await tx.bankStatement.update({
          where: { id: line.statementId },
          data: { matchedCount },
        });

        await logActivity(tx, {
          module: "accounts",
          userId: user.id,
          userName: user.name,
          action: "pending_review_payment_verified",
          entityType: "VendorPayment",
          entityId: recorded.payment.id,
          details: JSON.stringify({
            txnId: line.id,
            vendorId: parsed.vendorId,
            amount: line.amount,
            allocationMode: parsed.allocationMode,
          }),
        });

        return recorded.payment;
      });

      log.info("individual vendor payment verified", {
        txnId: parsed.txnId,
        vendorId: parsed.vendorId,
        paymentId: result.id,
      });
      return successResponse({ message: "Vendor payment verified and posted.", paymentId: result.id });
    }

    if (parsed.action === "classify_bank_expense") {
      const store = await resolveStore(parsed.storeId, user.id);
      const expense = await prisma.$transaction(async (tx) => {
        const line = await tx.bankTransaction.findUnique({ where: { id: parsed.txnId } });
        if (!line) throw new Error("Bank transaction not found");
        if (line.matchStatus === "EXPENSE" || line.confirmedExpenseId || line.matchStatus === "MATCHED") {
          throw new Error("This bank transaction has already been processed");
        }

        const created = await tx.expense.create({
          data: {
            date: line.date,
            amount: round2(line.amount),
            category: parsed.expenseCategory,
            description: line.description,
            paidBy: "Bank Transfer",
            storeId: store.id,
            paymentMode: paymentModeFromRef(line.reference, line.description),
            referenceNo: line.reference,
            notes: parsed.reviewNote
              ? `[Verified by ${user.name}] ${parsed.reviewNote}`
              : `[Verified by ${user.name} from Pending Review]`,
            recordedById: user.id,
          },
        });

        await tx.bankTransaction.update({
          where: { id: line.id },
          data: {
            matchStatus: "EXPENSE",
            confirmedExpenseId: created.id,
            suggestedVendorId: null,
            suggestedBillId: null,
            processedAt: new Date(),
            flagReason: parsed.reviewNote
              ? `Classified as ${parsed.expenseCategory} (${store.name}) by ${user.name}: ${parsed.reviewNote}`
              : `Classified as ${parsed.expenseCategory} (${store.name}) by ${user.name}`,
          },
        });

        await logActivity(tx, {
          module: "accounts",
          userId: user.id,
          userName: user.name,
          action: "pending_review_expense_classified",
          entityType: "Expense",
          entityId: created.id,
          details: JSON.stringify({
            txnId: line.id,
            storeId: store.id,
            category: parsed.expenseCategory,
            amount: line.amount,
          }),
        });

        return created;
      });

      log.info("individual bank expense classified", { txnId: parsed.txnId, expenseId: expense.id });
      return successResponse({ message: "Classified and recorded as store expense.", expenseId: expense.id });
    }

    if (parsed.action === "classify_bank_non_pnl") {
      const line = await prisma.bankTransaction.findUnique({ where: { id: parsed.txnId } });
      if (!line) return errorResponse("Bank transaction not found", 404);
      if (line.matchStatus === "MATCHED" || line.matchStatus === "EXPENSE") {
        return errorResponse("Cannot reclassify an already posted transaction without reversing first", 409);
      }

      const stamp = `[Reviewed by ${user.name}] ${parsed.reviewNote}`;
      let nextStatus = line.matchStatus;
      let nextCat = line.suggestedCategory;
      let nextVendorId = line.suggestedVendorId;

      switch (parsed.classification) {
        case "OWNER_DRAWINGS":
          nextCat = "OWNER_DRAWINGS_OR_SUSPENSE";
          nextVendorId = null;
          nextStatus = "FLAGGED";
          break;
        case "INTERNAL_TRANSFER":
          nextCat = "INTERNAL_TRANSFER";
          nextVendorId = null;
          nextStatus = "FLAGGED";
          break;
        case "STATUTORY_TAX_GST_TDS":
          nextCat = "STATUTORY_TAX_GST_TDS";
          nextVendorId = null;
          nextStatus = "FLAGGED";
          break;
        case "POS_REVERSAL_OR_REFUND":
          nextCat = "POS_REVERSAL_OR_REFUND";
          nextVendorId = null;
          nextStatus = "FLAGGED";
          break;
        case "HOLD_SUSPENSE_VOUCHER_NEEDED":
          nextCat = "OWNER_DRAWINGS_OR_SUSPENSE";
          nextStatus = "FLAGGED";
          break;
        case "LINK_SUGGESTED_VENDOR":
          if (!parsed.vendorId) return errorResponse("Select a vendor to link", 400);
          nextVendorId = parsed.vendorId;
          nextCat = "VENDOR_PAYMENT";
          nextStatus = "SUGGESTED_MATCH";
          break;
        case "VALID_SPLIT_TRANCHE":
          nextStatus = line.suggestedVendorId ? "SUGGESTED_MATCH" : "REQUIRES_REVIEW";
          break;
        case "FLAG_DUPLICATE_OVERPAYMENT":
          nextStatus = "FLAGGED";
          break;
        case "IGNORE_NON_ACCOUNTING":
          nextStatus = "IGNORED";
          break;
      }

      const updated = await prisma.bankTransaction.update({
        where: { id: line.id },
        data: {
          matchStatus: nextStatus,
          suggestedCategory: nextCat,
          suggestedVendorId: nextVendorId,
          ...(nextVendorId === null ? { suggestedBillId: null } : {}),
          flagReason: `${parsed.classification}: ${stamp}`,
        },
      });

      await logActivity(prisma, {
        module: "accounts",
        userId: user.id,
        userName: user.name,
        action: "pending_review_txn_classified",
        entityType: "BankTransaction",
        entityId: line.id,
        details: JSON.stringify({
          classification: parsed.classification,
          vendorId: nextVendorId,
          reviewNote: parsed.reviewNote,
        }),
      });

      log.info("individual bank transaction classified", {
        txnId: line.id,
        classification: parsed.classification,
      });
      return successResponse({ message: "Transaction classification saved.", txnId: updated.id });
    }

    if (parsed.action === "correct_ledger_entry") {
      const updated = await prisma.$transaction(async (tx) => {
        const entry = await tx.brandLedgerEntry.findUnique({ where: { id: parsed.entryId } });
        if (!entry) throw new Error("Ledger entry not found");

        const saved = await tx.brandLedgerEntry.update({
          where: { id: entry.id },
          data: {
            ...(parsed.amount !== undefined ? { amount: round2(parsed.amount) } : {}),
            ...(parsed.entryDate ? { entryDate: new Date(`${parsed.entryDate}T00:00:00.000Z`) } : {}),
            ...(parsed.direction !== undefined ? { direction: parsed.direction } : {}),
            ...(parsed.ref !== undefined ? { ref: parsed.ref.trim() || null } : {}),
            ...(parsed.matchStatus !== undefined ? { matchStatus: parsed.matchStatus } : {}),
            reviewNote: `[${user.name}] ${parsed.reviewNote}`,
            reviewedAt: new Date(),
          },
        });

        if (entry.statementId) {
          await recomputeBrandStatementTotalsTx(tx, entry.statementId);
        }

        await logActivity(tx, {
          module: "accounts",
          userId: user.id,
          userName: user.name,
          action: "pending_review_ledger_entry_corrected",
          entityType: "BrandLedgerEntry",
          entityId: entry.id,
          details: JSON.stringify({
            vendorId: entry.vendorId,
            amount: saved.amount,
            direction: saved.direction,
            matchStatus: saved.matchStatus,
            reviewNote: parsed.reviewNote,
          }),
        });

        return saved;
      });

      log.info("ledger entry corrected", { entryId: updated.id });
      return successResponse({
        message: "Ledger entry updated and sheet closing balance recalculated (remains Unverified until full reconciliation).",
        entryId: updated.id,
      });
    }

    if (parsed.action === "resolve_sheet_formula") {
      const updated = await prisma.$transaction(async (tx) => {
        const recomputed = await recomputeBrandStatementTotalsTx(tx, parsed.statementId);
        if (!recomputed) throw new Error("Imported statement not found");

        const noteLine = `[${new Date().toISOString().slice(0, 10)} · ${user.name}] ${parsed.reviewNote}`;
        const mergedNote = recomputed.extractionNote
          ? `${recomputed.extractionNote} | ${noteLine}`
          : noteLine;

        const saved = await tx.brandStatement.update({
          where: { id: parsed.statementId },
          data:
            parsed.mode === "ACCEPT_COMPUTED_CLOSING"
              ? {
                  claimedClosing: recomputed.computedClosing,
                  tiesOut: true,
                  extractionNote: mergedNote,
                }
              : {
                  extractionNote: mergedNote,
                },
        });

        await logActivity(tx, {
          module: "accounts",
          userId: user.id,
          userName: user.name,
          action: "pending_review_sheet_formula_resolved",
          entityType: "BrandStatement",
          entityId: saved.id,
          details: JSON.stringify({
            mode: parsed.mode,
            computedClosing: saved.computedClosing,
            claimedClosing: saved.claimedClosing,
            reviewNote: parsed.reviewNote,
          }),
        });

        return saved;
      });

      log.info("sheet formula discrepancy updated", {
        statementId: updated.id,
        mode: parsed.mode,
      });
      return successResponse({
        message:
          parsed.mode === "ACCEPT_COMPUTED_CLOSING"
            ? "Sheet formula discrepancy resolved to true computed closing (balance remains segregated as Unverified)."
            : "Audit note saved on supplier statement.",
      });
    }

    return errorResponse("Unsupported action", 400);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    if (error instanceof z.ZodError) {
      return errorResponse(error.issues[0]?.message || "Invalid input", 400);
    }
    log.error("pending-review POST failed", {
      message: error instanceof Error ? error.message : String(error),
    });
    return errorResponse(
      error instanceof Error ? error.message : "Failed to save review action",
      400
    );
  }
}

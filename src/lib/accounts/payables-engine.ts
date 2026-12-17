import type { BillStatus, PrismaClient } from "@prisma/client";
import { createLogger } from "@/lib/logger";

const log = createLogger("accounts:payables-engine");

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export function round2(n: number): number {
  return Math.round((Number(n) || 0) * 100) / 100;
}

/**
 * Converts any Date or ISO timestamp into an IST calendar date key `YYYY-MM-DD`
 * and its UTC epoch midnight representation for deterministic calendar-day math.
 */
export function toIstCalendarDay(dateInput: Date | string, fallbackNow = new Date()): {
  key: string;
  dayIndex: number;
} {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  const ts = Number.isNaN(d.getTime()) ? fallbackNow.getTime() : d.getTime();
  const istShifted = new Date(ts + IST_OFFSET_MS);
  const y = istShifted.getUTCFullYear();
  const m = istShifted.getUTCMonth();
  const day = istShifted.getUTCDate();
  const key = `${y}-${String(m + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const dayIndex = Math.floor(Date.UTC(y, m, day) / DAY_MS);
  return { key, dayIndex };
}

/**
 * Positive => overdue by N IST calendar days (`dueDate < today IST`).
 * Zero     => due TODAY in IST.
 * Negative => due in `|N|` future IST calendar days.
 */
export function computeIstDaysOverdue(dueDate: Date | string, now = new Date()): number {
  const todayIst = toIstCalendarDay(now, now);
  const dueIst = toIstCalendarDay(dueDate, now);
  return todayIst.dayIndex - dueIst.dayIndex;
}

export function getIstMonthBounds(now = new Date()): { start: Date; end: Date; label: string } {
  const istShifted = new Date(now.getTime() + IST_OFFSET_MS);
  const y = istShifted.getUTCFullYear();
  const m = istShifted.getUTCMonth();
  const start = new Date(Date.UTC(y, m, 1) - IST_OFFSET_MS);
  const end = new Date(Date.UTC(y, m + 1, 1) - IST_OFFSET_MS - 1);
  const label = `${y}-${String(m + 1).padStart(2, "0")}`;
  return { start, end, label };
}

/**
 * Normalizes an invoice/bill reference for deterministic duplicate detection
 * without collapsing distinct financial year or series identifiers.
 */
export function normalizeInvoiceKey(raw: string | null | undefined): string {
  if (!raw) return "";
  return String(raw)
    .trim()
    .toUpperCase()
    .replace(/[\s/\\–—_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function extractPanFromGstinOrPan(gstin?: string | null, pan?: string | null): string | null {
  const cleanPan = (pan || "").trim().toUpperCase();
  if (/^[A-Z]{5}\d{4}[A-Z]$/.test(cleanPan)) return cleanPan;
  const cleanGstin = (gstin || "").trim().toUpperCase();
  if (cleanGstin.length === 15) {
    const candidate = cleanGstin.slice(2, 12);
    if (/^[A-Z]{5}\d{4}[A-Z]$/.test(candidate)) return candidate;
  }
  return null;
}

export interface BillBalanceLike {
  amount: number;
  paidAmount: number;
  creditApplied?: number | null;
  returnApplied?: number | null;
  status: BillStatus | string;
}

/**
 * Single authoritative formula for remaining unpaid balance on a VendorBill.
 * VOID and PAID bills always carry 0 payable balance.
 */
export function computeEffectiveBillBalance(bill: BillBalanceLike): number {
  if (bill.status === "VOID" || bill.status === "PAID") return 0;
  const settled =
    (Number(bill.paidAmount) || 0) +
    (Number(bill.creditApplied) || 0) +
    (Number(bill.returnApplied) || 0);
  return Math.max(0, round2((Number(bill.amount) || 0) - settled));
}

export interface DuplicateOpeningFlag {
  key: string;
  reason: string;
  amount: number;
  pan: string | null;
  vendors: Array<{ id: string; name: string; code: string; gstin: string | null; openingBalance: number }>;
}

/**
 * Detects suspected duplicate opening balances across vendor records (such as
 * ALPHA INDIA PVT. LTD `24AADCA2897D2Z7` & ALPHAVECTOR INDIA PRIVATE LIMITED `24AADCA2897D2ZT`
 * both carrying ₹2,44,356) WITHOUT auto-merging vendors or mutating balances.
 */
export function detectSuspectedDuplicateOpeningBalances(
  vendors: Array<{
    id: string;
    name: string;
    code: string;
    gstin: string | null;
    pan?: string | null;
    openingBalance: number;
    openingBalanceFlag?: string | null;
  }>
): DuplicateOpeningFlag[] {
  const nonZero = vendors.filter((v) => round2(v.openingBalance) > 0);
  const flags: DuplicateOpeningFlag[] = [];
  const flaggedPairKeys = new Set<string>();

  // 1. Same 10-char PAN across 2+ vendors with non-zero opening balance
  const byPan = new Map<string, typeof nonZero>();
  for (const v of nonZero) {
    const pan = extractPanFromGstinOrPan(v.gstin, v.pan);
    if (!pan) continue;
    const list = byPan.get(pan) || [];
    list.push(v);
    byPan.set(pan, list);
  }

  for (const [pan, group] of byPan.entries()) {
    if (group.length < 2) continue;
    const idsKey = group.map((g) => g.id).sort().join("|");
    flaggedPairKeys.add(idsKey);
    const total = round2(group.reduce((s, g) => s + g.openingBalance, 0));
    const exactSameAmount = group.every((g) => Math.abs(g.openingBalance - group[0].openingBalance) < 0.01);
    flags.push({
      key: `PAN:${pan}`,
      pan,
      amount: exactSameAmount ? round2(group[0].openingBalance) : total,
      reason: exactSameAmount
        ? `Same PAN (${pan}) and identical ₹${round2(group[0].openingBalance).toLocaleString("en-IN")} opening balance across ${group.length} vendor masters (${group.map((g) => g.name).join(" vs ")}). Verify before counting twice.`
        : `Same PAN (${pan}) carries multiple non-zero opening balances across ${group.map((g) => g.name).join(", ")}.`,
      vendors: group.map((g) => ({
        id: g.id,
        name: g.name,
        code: g.code,
        gstin: g.gstin,
        openingBalance: round2(g.openingBalance),
      })),
    });
  }

  // 2. Identical non-zero opening balance (>= ₹1,000) + matching normalized name prefix (5+ chars)
  const byAmount = new Map<string, typeof nonZero>();
  for (const v of nonZero) {
    if (v.openingBalance < 1000) continue;
    const amtKey = round2(v.openingBalance).toFixed(2);
    const list = byAmount.get(amtKey) || [];
    list.push(v);
    byAmount.set(amtKey, list);
  }

  for (const [amtKey, group] of byAmount.entries()) {
    if (group.length < 2) continue;
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const a = group[i];
        const b = group[j];
        const pairKey = [a.id, b.id].sort().join("|");
        if (flaggedPairKeys.has(pairKey)) continue;
        const prefixA = a.name.replace(/[^A-Za-z0-9]/g, "").toUpperCase().slice(0, 5);
        const prefixB = b.name.replace(/[^A-Za-z0-9]/g, "").toUpperCase().slice(0, 5);
        if (prefixA.length >= 5 && prefixA === prefixB) {
          flaggedPairKeys.add(pairKey);
          flags.push({
            key: `AMT:${amtKey}:${pairKey}`,
            pan: null,
            amount: Number(amtKey),
            reason: `Identical ₹${Number(amtKey).toLocaleString("en-IN")} opening balance and matching name prefix "${prefixA}" on ${a.name} and ${b.name}. Manual verification required.`,
            vendors: [a, b].map((g) => ({
              id: g.id,
              name: g.name,
              code: g.code,
              gstin: g.gstin,
              openingBalance: round2(g.openingBalance),
            })),
          });
        }
      }
    }
  }

  return flags;
}

export interface AgingBucketsSummary {
  current: { count: number; amount: number };
  dueToday: { count: number; amount: number };
  upcoming7d: { count: number; amount: number };
  days30: { count: number; amount: number };     // 1-30 days overdue (IST)
  days60: { count: number; amount: number };     // 31-60 days overdue (IST)
  days61to90: { count: number; amount: number }; // 61-90 days overdue (IST)
  days90plus: { count: number; amount: number }; // > 60 days combined for legacy UI compatibility
  over90: { count: number; amount: number };     // > 90 days overdue
}

export interface PayablesSnapshot {
  asOfIso: string;
  asOfIstDate: string;
  reconciliationPending: boolean;
  reconciliationReasons: string[];

  // Separated balances — NEVER mix unverified into verified!
  verifiedOutstanding: number;
  unverifiedOutstanding: number;
  disputedOutstanding: number;
  unreconciledTotal: number;

  // Component breakdown
  verifiedOpeningBalances: number;
  unverifiedOpeningBalances: number;
  totalOpeningBalances: number;
  openBillsBalance: number;
  verifiedBillsBalance: number;
  unverifiedBillsBalance: number;
  unappliedCreditsTotal: number;
  purchaseReturnsTotal: number;
  debitNotesTotal: number;
  vendorAdvancesTotal: number;
  unallocatedPaymentsTotal: number;
  netBookPayable: number;

  // Counts & Due windows (strictly IST calendar dueDate)
  totalActiveBillsCount: number;
  pendingBillsCount: number;
  overdueBillsCount: number;
  overdueAmount: number;
  dueTodayCount: number;
  dueTodayAmount: number;
  upcoming7dCount: number;
  upcoming7dAmount: number;
  currentBillsCount: number;
  currentAmount: number;
  disputedBillsCount: number;
  voidBillsCount: number;

  // Banking & Expenses
  pendingBankReconCount: number;
  pendingBankReconAmount: number;
  monthlyExpensesTotal: number;
  paidLast30dTotal: number;

  agingBuckets: AgingBucketsSummary;
  duplicateOpeningFlags: DuplicateOpeningFlag[];
  duplicateBillWarnings: Array<{ vendorId: string; vendorName: string; normalizedKey: string; billNos: string[] }>;
}

export async function computePayablesSnapshot(
  prisma: PrismaClient,
  opts?: { billedTo?: "HUB" | "CENTRE" | null; vendorId?: string; now?: Date }
): Promise<PayablesSnapshot> {
  const now = opts?.now ?? new Date();
  const billedTo = opts?.billedTo ?? null;
  const vendorId = opts?.vendorId;
  const thirtyDaysAgo = new Date(now.getTime() - 30 * DAY_MS);
  const monthBounds = getIstMonthBounds(now);

  const [
    vendors,
    bills,
    payments,
    credits,
    pendingBankTxns,
    monthlyExpensesAgg,
    paid30dAgg,
    unmatchedBrandEntriesCount,
  ] = await Promise.all([
    prisma.vendor.findMany({
      where: { isActive: true, ...(vendorId ? { id: vendorId } : {}) },
      select: {
        id: true,
        name: true,
        code: true,
        gstin: true,
        pan: true,
        openingBalance: true,
        openingBalanceVerified: true,
        openingBalanceFlag: true,
      },
    }),
    prisma.vendorBill.findMany({
      where: {
        ...(vendorId ? { vendorId } : {}),
        ...(billedTo ? { billedTo } : {}),
      },
      select: {
        id: true,
        vendorId: true,
        billNo: true,
        billDate: true,
        dueDate: true,
        amount: true,
        paidAmount: true,
        creditApplied: true,
        returnApplied: true,
        isVerified: true,
        status: true,
        billedTo: true,
        inboundShipment: { select: { id: true, status: true } },
        vendor: { select: { name: true } },
      },
    }),
    prisma.vendorPayment.findMany({
      where: {
        reversedAt: null,
        ...(vendorId ? { vendorId } : {}),
        ...(billedTo ? { bill: { billedTo } } : {}),
      },
      select: {
        id: true,
        vendorId: true,
        billId: true,
        amount: true,
        unallocatedAmount: true,
        isAdvance: true,
        cdDiscountAmount: true,
        paymentDate: true,
        allocations: {
          where: { reversedAt: null },
          select: { id: true },
        },
      },
    }),
    prisma.vendorCredit.findMany({
      where: {
        ...(vendorId ? { vendorId } : {}),
      },
      select: {
        id: true,
        vendorId: true,
        billId: true,
        docType: true,
        creditNoteNo: true,
        amount: true,
        usedAmount: true,
      },
    }),
    prisma.bankTransaction.findMany({
      where: {
        processedAt: null,
        type: "DEBIT",
        matchStatus: { notIn: ["IGNORED", "DUPLICATE", "MATCHED", "EXPENSE"] },
      },
      select: { id: true, amount: true },
    }),
    prisma.expense.aggregate({
      where: { date: { gte: monthBounds.start, lte: monthBounds.end } },
      _sum: { amount: true },
    }),
    prisma.vendorPayment.aggregate({
      where: { reversedAt: null, paymentDate: { gte: thirtyDaysAgo }, ...(vendorId ? { vendorId } : {}) },
      _sum: { amount: true },
    }),
    prisma.brandLedgerEntry.count({
      where: {
        matchStatus: "UNMATCHED",
        ...(vendorId ? { vendorId } : {}),
      },
    }),
  ]);

  const duplicateOpeningFlags = billedTo ? [] : detectSuspectedDuplicateOpeningBalances(vendors);
  const duplicateFlaggedVendorIds = new Set(
    duplicateOpeningFlags.flatMap((f) => f.vendors.map((v) => v.id))
  );

  let verifiedOpeningBalances = 0;
  let unverifiedOpeningBalances = 0;
  if (!billedTo) {
    for (const v of vendors) {
      const ob = round2(v.openingBalance || 0);
      if (ob <= 0) continue;
      if (v.openingBalanceVerified && !duplicateFlaggedVendorIds.has(v.id) && !v.openingBalanceFlag) {
        verifiedOpeningBalances += ob;
      } else {
        unverifiedOpeningBalances += ob;
      }
    }
  }

  const agingBuckets: AgingBucketsSummary = {
    current: { count: 0, amount: 0 },
    dueToday: { count: 0, amount: 0 },
    upcoming7d: { count: 0, amount: 0 },
    days30: { count: 0, amount: 0 },
    days60: { count: 0, amount: 0 },
    days61to90: { count: 0, amount: 0 },
    days90plus: { count: 0, amount: 0 },
    over90: { count: 0, amount: 0 },
  };

  let verifiedBillsBalance = 0;
  let unverifiedBillsBalance = 0;
  let disputedOutstanding = 0;
  let totalActiveBillsCount = 0;
  let pendingBillsCount = 0;
  let overdueBillsCount = 0;
  let overdueAmount = 0;
  let dueTodayCount = 0;
  let dueTodayAmount = 0;
  let upcoming7dCount = 0;
  let upcoming7dAmount = 0;
  let currentBillsCount = 0;
  let currentAmount = 0;
  let disputedBillsCount = 0;
  let voidBillsCount = 0;

  // Duplicate normalized invoice key scan per vendor (excluding VOID)
  const normBillMap = new Map<string, { vendorId: string; vendorName: string; normalizedKey: string; billNos: string[] }>();

  for (const bill of bills) {
    if (bill.status === "VOID") {
      voidBillsCount++;
      continue;
    }
    totalActiveBillsCount++;

    const normKey = normalizeInvoiceKey(bill.billNo);
    if (normKey) {
      const composite = `${bill.vendorId}::${normKey}`;
      const entry = normBillMap.get(composite) || {
        vendorId: bill.vendorId,
        vendorName: bill.vendor.name,
        normalizedKey: normKey,
        billNos: [],
      };
      entry.billNos.push(bill.billNo);
      normBillMap.set(composite, entry);
    }

    const bal = computeEffectiveBillBalance(bill);
    if (bal <= 0) continue;

    if (bill.status === "DISPUTED") {
      disputedBillsCount++;
      disputedOutstanding += bal;
      continue;
    }

    pendingBillsCount++;
    const hasDeliveredGrn = bill.inboundShipment?.status === "DELIVERED";
    const billVerified = Boolean(bill.isVerified || hasDeliveredGrn);

    if (billVerified) {
      verifiedBillsBalance += bal;
    } else {
      unverifiedBillsBalance += bal;
    }

    const daysOverdue = computeIstDaysOverdue(bill.dueDate, now);

    if (daysOverdue <= 0) {
      currentBillsCount++;
      currentAmount += bal;
      agingBuckets.current.count++;
      agingBuckets.current.amount = round2(agingBuckets.current.amount + bal);

      if (daysOverdue === 0) {
        dueTodayCount++;
        dueTodayAmount += bal;
        agingBuckets.dueToday.count++;
        agingBuckets.dueToday.amount = round2(agingBuckets.dueToday.amount + bal);
      } else if (daysOverdue >= -7) {
        upcoming7dCount++;
        upcoming7dAmount += bal;
        agingBuckets.upcoming7d.count++;
        agingBuckets.upcoming7d.amount = round2(agingBuckets.upcoming7d.amount + bal);
      }
    } else {
      overdueBillsCount++;
      overdueAmount += bal;
      if (daysOverdue <= 30) {
        agingBuckets.days30.count++;
        agingBuckets.days30.amount = round2(agingBuckets.days30.amount + bal);
      } else if (daysOverdue <= 60) {
        agingBuckets.days60.count++;
        agingBuckets.days60.amount = round2(agingBuckets.days60.amount + bal);
      } else {
        agingBuckets.days90plus.count++;
        agingBuckets.days90plus.amount = round2(agingBuckets.days90plus.amount + bal);
        if (daysOverdue <= 90) {
          agingBuckets.days61to90.count++;
          agingBuckets.days61to90.amount = round2(agingBuckets.days61to90.amount + bal);
        } else {
          agingBuckets.over90.count++;
          agingBuckets.over90.amount = round2(agingBuckets.over90.amount + bal);
        }
      }
    }
  }

  const duplicateBillWarnings = Array.from(normBillMap.values()).filter((x) => x.billNos.length > 1);

  let vendorAdvancesTotal = 0;
  let unallocatedPaymentsTotal = 0;
  for (const p of payments) {
    // Legacy rows created with billId === null AND zero allocation rows before unallocatedAmount column existed
    const hasAllocs = p.allocations.length > 0;
    const unalloc =
      p.unallocatedAmount > 0
        ? p.unallocatedAmount
        : p.billId === null && !hasAllocs
          ? p.amount
          : 0;
    if (unalloc > 0) {
      unallocatedPaymentsTotal += unalloc;
      if (p.isAdvance || (p.billId === null && !hasAllocs)) {
        vendorAdvancesTotal += unalloc;
      }
    }
  }

  let unappliedCreditsTotal = 0;
  let purchaseReturnsTotal = 0;
  let debitNotesTotal = 0;

  if (!billedTo) {
    for (const c of credits) {
      const docType = (c.docType || "CREDIT_NOTE").toUpperCase();
      if (docType === "DEBIT_NOTE") {
        debitNotesTotal += Math.max(0, round2(c.amount - c.usedAmount));
      } else if (docType === "PURCHASE_RETURN") {
        purchaseReturnsTotal += round2(c.amount);
        if (!c.billId) {
          unappliedCreditsTotal += Math.max(0, round2(c.amount - c.usedAmount));
        }
      } else {
        if (!c.billId) {
          unappliedCreditsTotal += Math.max(0, round2(c.amount - c.usedAmount));
        }
      }
    }
  }

  verifiedOpeningBalances = round2(verifiedOpeningBalances);
  unverifiedOpeningBalances = round2(unverifiedOpeningBalances);
  verifiedBillsBalance = round2(verifiedBillsBalance);
  unverifiedBillsBalance = round2(unverifiedBillsBalance);
  disputedOutstanding = round2(disputedOutstanding);
  vendorAdvancesTotal = round2(vendorAdvancesTotal);
  unallocatedPaymentsTotal = round2(unallocatedPaymentsTotal);
  unappliedCreditsTotal = round2(unappliedCreditsTotal);
  purchaseReturnsTotal = round2(purchaseReturnsTotal);
  debitNotesTotal = round2(debitNotesTotal);

  const verifiedOutstanding = round2(verifiedOpeningBalances + verifiedBillsBalance);
  const unverifiedOutstanding = round2(unverifiedOpeningBalances + unverifiedBillsBalance);
  const openBillsBalance = round2(verifiedBillsBalance + unverifiedBillsBalance);
  const totalOpeningBalances = round2(verifiedOpeningBalances + unverifiedOpeningBalances);

  const pendingBankReconCount = pendingBankTxns.length;
  const pendingBankReconAmount = round2(pendingBankTxns.reduce((s, t) => s + (t.amount || 0), 0));

  const netBookPayable = round2(
    verifiedOutstanding +
      unverifiedOutstanding +
      disputedOutstanding +
      debitNotesTotal -
      unappliedCreditsTotal -
      unallocatedPaymentsTotal
  );

  const unreconciledTotal = round2(unverifiedOutstanding + disputedOutstanding);

  const reconciliationReasons: string[] = [];
  if (unverifiedOpeningBalances > 0) {
    reconciliationReasons.push(
      `₹${unverifiedOpeningBalances.toLocaleString("en-IN")} in Apr-1 vendor opening balances pending CA/Tally verification`
    );
  }
  if (duplicateOpeningFlags.length > 0) {
    reconciliationReasons.push(
      `${duplicateOpeningFlags.length} suspected duplicate vendor opening balance(s) flagged for manual review`
    );
  }
  if (unverifiedBillsBalance > 0) {
    reconciliationReasons.push(
      `₹${unverifiedBillsBalance.toLocaleString("en-IN")} across supplier bills pending GRN / statement reconciliation`
    );
  }
  if (unmatchedBrandEntriesCount > 0) {
    reconciliationReasons.push(
      `${unmatchedBrandEntriesCount.toLocaleString("en-IN")} imported brand statement entries not yet matched to BCH bills/payments`
    );
  }
  if (pendingBankReconCount > 0) {
    reconciliationReasons.push(
      `${pendingBankReconCount} bank statement transaction(s) (₹${pendingBankReconAmount.toLocaleString("en-IN")}) awaiting reconciliation`
    );
  }
  if (duplicateBillWarnings.length > 0) {
    reconciliationReasons.push(
      `${duplicateBillWarnings.length} potential duplicate invoice number group(s) detected`
    );
  }

  const reconciliationPending = reconciliationReasons.length > 0;

  log.debug("payables snapshot computed", {
    vendorId: vendorId ?? "ALL",
    billedTo: billedTo ?? "ALL",
    verifiedOutstanding,
    unverifiedOutstanding,
    overdueBillsCount,
    reconciliationPending,
  });

  return {
    asOfIso: now.toISOString(),
    asOfIstDate: toIstCalendarDay(now, now).key,
    reconciliationPending,
    reconciliationReasons,
    verifiedOutstanding,
    unverifiedOutstanding,
    disputedOutstanding,
    unreconciledTotal,
    verifiedOpeningBalances,
    unverifiedOpeningBalances,
    totalOpeningBalances,
    openBillsBalance,
    verifiedBillsBalance,
    unverifiedBillsBalance,
    unappliedCreditsTotal,
    purchaseReturnsTotal,
    debitNotesTotal,
    vendorAdvancesTotal,
    unallocatedPaymentsTotal,
    netBookPayable,
    totalActiveBillsCount,
    pendingBillsCount,
    overdueBillsCount,
    overdueAmount: round2(overdueAmount),
    dueTodayCount,
    dueTodayAmount: round2(dueTodayAmount),
    upcoming7dCount,
    upcoming7dAmount: round2(upcoming7dAmount),
    currentBillsCount,
    currentAmount: round2(currentAmount),
    disputedBillsCount,
    voidBillsCount,
    pendingBankReconCount,
    pendingBankReconAmount,
    monthlyExpensesTotal: round2(monthlyExpensesAgg._sum.amount || 0),
    paidLast30dTotal: round2(paid30dAgg._sum.amount || 0),
    agingBuckets,
    duplicateOpeningFlags,
    duplicateBillWarnings,
  };
}

export interface CanonicalLedgerLine {
  id: string;
  date: string;
  type:
    | "OPENING"
    | "BILL"
    | "DEBIT_NOTE"
    | "PAYMENT"
    | "VENDOR_ADVANCE"
    | "CREDIT_NOTE"
    | "PURCHASE_RETURN";
  description: string;
  debit: number;
  credit: number;
  balance: number;
  reference: string;
  status?: string;
  isVerified: boolean;
  sourceEntity: "Vendor" | "VendorBill" | "VendorPayment" | "VendorCredit";
  sourceId: string;
}

/**
 * Canonical Single-Vendor Running Ledger.
 *
 * CRITICAL ANTI-DOUBLE-COUNTING INVARIANT:
 * `entries` comes STRICTLY from BCH's canonical book tables (`Vendor.openingBalance`, `VendorBill`,
 * `VendorPayment`, `VendorCredit`). Imported `BrandLedgerEntry` rows represent the supplier's
 * external statement ("Their Books") and are returned separately in `statementReconciliation` —
 * NEVER summed onto `VendorBill` liabilities!
 */
export async function computeVendorCanonicalLedger(
  prisma: PrismaClient,
  vendorId: string,
  opts?: { billedTo?: "HUB" | "CENTRE" | null; limit?: number; now?: Date }
) {
  const now = opts?.now ?? new Date();
  const billedTo = opts?.billedTo ?? null;

  const [vendor, allActiveVendors, bills, payments, credits, ledgerProfile, brandEntries, statements, openGaps] =
    await Promise.all([
      prisma.vendor.findUnique({
        where: { id: vendorId },
        select: {
          id: true,
          name: true,
          code: true,
          gstin: true,
          pan: true,
          openingBalance: true,
          openingBalanceVerified: true,
          openingBalanceFlag: true,
          paymentTermDays: true,
          zohoVendorId: true,
        },
      }),
      prisma.vendor.findMany({
        where: { isActive: true, openingBalance: { gt: 0 } },
        select: {
          id: true,
          name: true,
          code: true,
          gstin: true,
          pan: true,
          openingBalance: true,
          openingBalanceFlag: true,
        },
      }),
      prisma.vendorBill.findMany({
        where: { vendorId, ...(billedTo ? { billedTo } : {}) },
        orderBy: [{ billDate: "asc" }, { createdAt: "asc" }],
        include: {
          inboundShipment: { select: { id: true, shipmentNo: true, status: true } },
          paymentAllocations: { where: { reversedAt: null } },
        },
      }),
      prisma.vendorPayment.findMany({
        where: {
          vendorId,
          reversedAt: null,
          ...(billedTo ? { OR: [{ bill: { billedTo } }, { allocations: { some: { bill: { billedTo } } } }] } : {}),
        },
        orderBy: [{ paymentDate: "asc" }, { createdAt: "asc" }],
        include: {
          bill: { select: { id: true, billNo: true, billedTo: true } },
          allocations: {
            where: { reversedAt: null },
            include: { bill: { select: { id: true, billNo: true, billedTo: true } } },
          },
        },
      }),
      prisma.vendorCredit.findMany({
        where: { vendorId },
        orderBy: [{ creditDate: "asc" }, { createdAt: "asc" }],
        include: { bill: { select: { id: true, billNo: true } } },
      }),
      prisma.vendorLedgerProfile.findUnique({ where: { vendorId } }),
      prisma.brandLedgerEntry.findMany({
        where: { vendorId },
        orderBy: { entryDate: "asc" },
        select: {
          id: true,
          entryDate: true,
          type: true,
          ref: true,
          amount: true,
          direction: true,
          matchStatus: true,
          billId: true,
          paymentId: true,
          creditId: true,
          note: true,
        },
      }),
      prisma.brandStatement.findMany({
        where: { vendorId },
        orderBy: { statementDate: "desc" },
        take: 20,
      }),
      prisma.ledgerGap.findMany({
        where: { vendorId, status: "OPEN" },
        select: { id: true, number: true, title: true, amount: true, gapType: true },
      }),
    ]);

  if (!vendor) return null;

  const duplicateFlags = detectSuspectedDuplicateOpeningBalances(allActiveVendors).filter((f) =>
    f.vendors.some((v) => v.id === vendor.id)
  );

  const rawLines: Omit<CanonicalLedgerLine, "balance">[] = [];

  for (const bill of bills) {
    if (bill.status === "VOID") continue;
    const isVerified = Boolean(bill.isVerified || bill.inboundShipment?.status === "DELIVERED");
    const daysOverdue = computeIstDaysOverdue(bill.dueDate, now);
    const effectiveStatus =
      bill.status === "PAID" || computeEffectiveBillBalance(bill) <= 0
        ? "PAID"
        : bill.status === "DISPUTED"
          ? "DISPUTED"
          : daysOverdue > 0
            ? "OVERDUE"
            : bill.status;

    rawLines.push({
      id: `bill:${bill.id}`,
      date: bill.billDate.toISOString(),
      type: "BILL",
      description: `Purchase Bill ${bill.billNo} (${bill.billedTo === "CENTRE" ? "BCC" : "BCH"})${
        bill.inboundShipment ? ` · GRN ${bill.inboundShipment.shipmentNo} (${bill.inboundShipment.status})` : ""
      }`,
      debit: round2(bill.amount),
      credit: 0,
      reference: bill.billNo,
      status: effectiveStatus,
      isVerified,
      sourceEntity: "VendorBill",
      sourceId: bill.id,
    });
  }

  for (const p of payments) {
    const allocBills =
      p.allocations.length > 0
        ? p.allocations.map((a) => a.bill.billNo).join(", ")
        : p.bill?.billNo || "";
    const isAdv = Boolean(p.isAdvance || (!allocBills && p.unallocatedAmount > 0));
    const totalCreditImpact = round2(p.amount + (p.cdDiscountAmount || 0));

    rawLines.push({
      id: `pay:${p.id}`,
      date: p.paymentDate.toISOString(),
      type: isAdv ? "VENDOR_ADVANCE" : "PAYMENT",
      description: isAdv
        ? `Vendor Advance via ${p.paymentMode}${p.unallocatedAmount > 0 ? ` (Unallocated: ₹${round2(p.unallocatedAmount).toLocaleString("en-IN")})` : ""}`
        : `Payment${allocBills ? ` against ${allocBills}` : ""} via ${p.paymentMode}${
            p.cdDiscountAmount > 0 ? ` (incl. CD ₹${round2(p.cdDiscountAmount).toLocaleString("en-IN")})` : ""
          }`,
      debit: 0,
      credit: totalCreditImpact,
      reference: p.referenceNo || p.paymentMode,
      status: p.unallocatedAmount > 0 ? "UNALLOCATED" : "APPLIED",
      isVerified: true,
      sourceEntity: "VendorPayment",
      sourceId: p.id,
    });
  }

  if (!billedTo) {
    for (const c of credits) {
      const docType = (c.docType || "CREDIT_NOTE").toUpperCase();
      if (docType === "DEBIT_NOTE") {
        rawLines.push({
          id: `dn:${c.id}`,
          date: c.creditDate.toISOString(),
          type: "DEBIT_NOTE",
          description: `Debit Note ${c.creditNoteNo}${c.reason ? ` — ${c.reason}` : ""}`,
          debit: round2(c.amount),
          credit: 0,
          reference: c.creditNoteNo,
          status: "ACTIVE",
          isVerified: true,
          sourceEntity: "VendorCredit",
          sourceId: c.id,
        });
      } else if (docType === "PURCHASE_RETURN") {
        rawLines.push({
          id: `ret:${c.id}`,
          date: c.creditDate.toISOString(),
          type: "PURCHASE_RETURN",
          description: `Purchase Return ${c.creditNoteNo}${c.bill ? ` (Bill ${c.bill.billNo})` : ""}${
            c.reason ? ` — ${c.reason}` : ""
          }`,
          debit: 0,
          credit: round2(c.amount),
          reference: c.creditNoteNo,
          status: "APPLIED",
          isVerified: true,
          sourceEntity: "VendorCredit",
          sourceId: c.id,
        });
      } else {
        rawLines.push({
          id: `cn:${c.id}`,
          date: c.creditDate.toISOString(),
          type: "CREDIT_NOTE",
          description: `Credit Note ${c.creditNoteNo}${c.bill ? ` (Bill ${c.bill.billNo})` : ""}${
            c.reason ? ` — ${c.reason}` : ""
          }`,
          debit: 0,
          credit: round2(c.amount),
          reference: c.creditNoteNo,
          status: c.usedAmount >= c.amount ? "APPLIED" : "AVAILABLE",
          isVerified: true,
          sourceEntity: "VendorCredit",
          sourceId: c.id,
        });
      }
    }
  }

  rawLines.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());

  const effectiveOpening = billedTo ? 0 : round2(vendor.openingBalance || 0);
  const openingVerified = Boolean(
    vendor.openingBalanceVerified && duplicateFlags.length === 0 && !vendor.openingBalanceFlag
  );

  let running = effectiveOpening;
  const entries: CanonicalLedgerLine[] = rawLines.map((line) => {
    running = round2(running + line.debit - line.credit);
    return { ...line, balance: running };
  });

  const totalBills = round2(
    rawLines.filter((l) => l.type === "BILL" || l.type === "DEBIT_NOTE").reduce((s, l) => s + l.debit, 0)
  );
  const totalPayments = round2(
    rawLines
      .filter((l) => l.type === "PAYMENT" || l.type === "VENDOR_ADVANCE")
      .reduce((s, l) => s + l.credit, 0)
  );
  const totalCreditsAndReturns = round2(
    rawLines
      .filter((l) => l.type === "CREDIT_NOTE" || l.type === "PURCHASE_RETURN")
      .reduce((s, l) => s + l.credit, 0)
  );

  const currentBalance = round2(effectiveOpening + totalBills - totalPayments - totalCreditsAndReturns);

  const snapshot = await computePayablesSnapshot(prisma, { vendorId, billedTo, now });

  // External Statement ("Their Books") side-by-side summary — NEVER added into currentBalance!
  const unmatchedStatementRows = brandEntries.filter((e) => e.matchStatus === "UNMATCHED");
  const theirClaimedClosing =
    ledgerProfile?.theirBalAmount ??
    statements[0]?.claimedClosing ??
    null;
  const varianceVsVendorStatement =
    theirClaimedClosing !== null ? round2(theirClaimedClosing - currentBalance) : null;

  const limit = opts?.limit;
  const slicedEntries = limit && limit > 0 ? entries.slice(-limit) : entries;

  return {
    vendor: {
      id: vendor.id,
      name: vendor.name,
      code: vendor.code,
      gstin: vendor.gstin,
      openingBalanceVerified: openingVerified,
      openingBalanceFlag:
        vendor.openingBalanceFlag || (duplicateFlags[0]?.reason ?? null),
    },
    openingBalance: effectiveOpening,
    openingBalanceVerified: openingVerified,
    totalBills,
    totalPayments: round2(totalPayments + totalCreditsAndReturns),
    cashPaymentsOnly: totalPayments,
    totalCreditsAndReturns,
    currentBalance,
    verifiedOutstanding: snapshot.verifiedOutstanding,
    unverifiedOutstanding: snapshot.unverifiedOutstanding,
    disputedOutstanding: snapshot.disputedOutstanding,
    overdueAmount: snapshot.overdueAmount,
    overdueBillsCount: snapshot.overdueBillsCount,
    vendorAdvances: snapshot.vendorAdvancesTotal,
    unallocatedPayments: snapshot.unallocatedPaymentsTotal,
    reconciliationPending: snapshot.reconciliationPending || varianceVsVendorStatement !== null && Math.abs(varianceVsVendorStatement) > 1,
    reconciliationReasons: snapshot.reconciliationReasons,
    duplicateOpeningFlags: duplicateFlags,
    statementReconciliation: {
      theirClaimedClosing,
      theirBalLabel: ledgerProfile?.theirBalLabel ?? null,
      ourProfileBal: ledgerProfile?.ourBalAmount ?? null,
      varianceVsVendorStatement,
      totalStatementEntries: brandEntries.length,
      unmatchedStatementEntries: unmatchedStatementRows.length,
      recoverableClaimsCount: openGaps.length,
      recoverableClaimsAmount: round2(openGaps.reduce((s, g) => s + (g.amount || 0), 0)),
      statementsCount: statements.length,
    },
    entries: slicedEntries,
    totalEntries: entries.length,
  };
}

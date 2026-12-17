import type { PrismaClient } from "@prisma/client";
import { computeEffectiveBillBalance, round2 } from "@/lib/accounts/payables-engine";
import { resolveBankEntity, type LegalEntityCode } from "@/lib/accounts/entity-scope";

export type VendorPositionStatus = "PAYABLE" | "ADVANCE" | "SETTLED" | "NO_LEDGER";

export interface UnrecordedBankPaymentDetail {
  txnId: string;
  vendorId: string;
  vendorName: string;
  sheetName: string | null;
  entity: LegalEntityCode;
  bank: string;
  date: string;
  amount: number;
  reference: string;
  description: string;
  status: "GENUINELY_UNRECORDED" | "IN_SHEET_WITH_VARIANCE";
  reasonCode:
    | "POST_SHEET_CUTOFF"
    | "BCC_ENTITY_OMITTED"
    | "MID_PERIOD_OMITTED"
    | "COMBINED_LUMP_SUM_IN_SHEET"
    | "DIGIT_TYPO_IN_SHEET"
    | "DATE_TYPO_IN_SHEET";
  explanation: string;
  manualVerificationFlag: boolean;
  manualVerificationReason: string | null;
}

export function detectManualVerificationVendorPayment(
  description: string,
  amount: number,
  _vendorName?: string
): { flag: boolean; reason: string | null; defaultRejectMode: "IGNORE_NON_ACCOUNTING" | "OWNER_DRAWINGS" | "HOLD_SUSPENSE_VOUCHER_NEEDED" } {
  const upper = description.toUpperCase();
  if (amount <= 10) {
    return {
      flag: true,
      reason: `Separately Flagged Manual Check: ₹${amount.toLocaleString("en-IN")} penny-drop / VPA test transaction — Srinu Bhai must individually Approve (if valid advance) or Reject (ignore test transaction).`,
      defaultRejectMode: "IGNORE_NON_ACCOUNTING",
    };
  }
  if (/\bFARHAN\s+ALI\b/.test(upper) || upper.includes("Q087399627@YBL")) {
    return {
      flag: true,
      reason:
        "Separately Flagged Manual Check: Phone UPI to individual 'FARHAN ALI' (Q087399627@YBL — same VPA tagged [drawings] on 16-Jun) vs corporate supplier FARHAN TEXTILES — Srinu Bhai must individually Approve or Reject.",
      defaultRejectMode: "OWNER_DRAWINGS",
    };
  }
  return {
    flag: false,
    reason: null,
    defaultRejectMode: "HOLD_SUSPENSE_VOUCHER_NEEDED",
  };
}

export interface VendorReconciliationRow {
  vendorId: string;
  vendorName: string;
  vendorCode: string;
  sheetName: string | null;
  hasImportedLedger: boolean;
  positionStatus: VendorPositionStatus;

  // BCH Ops Books ("Our Books") — ONLY verifiedPayable is confirmed outstanding!
  verifiedPayable: number;
  unverifiedBillsBalance: number;
  unverifiedOpeningBalance: number;
  recordedAdvances: number;
  bchBookNetPayable: number;

  // Imported Supplier / Spreadsheet Ledger ("Unverified Until Reconciled")
  isLedgerVerified: false;
  ledgerEntriesCount: number;
  ledgerOpening: number;
  ledgerPurchases: number;
  ledgerPaymentsAndCredits: number;
  computedClosing: number;
  claimedClosing: number;
  sheetFormulaDiff: number;
  tiesOut: boolean;
  statementPayable: number;
  statementAdvance: number;
  intraSheetDupCount: number;
  intraSheetDupAmount: number;

  // Bank Reconciliation Suggested Matches (Split BCH vs BCC)
  suggestedBankCount: number;
  suggestedBankAmount: number;
  bchBankCount: number;
  bchBankAmount: number;
  bccBankCount: number;
  bccBankAmount: number;
  unrecordedBankCount: number;
  unrecordedBankAmount: number;
  varianceMatchedBankCount: number;
  varianceMatchedBankAmount: number;
  unrecordedBankDetails: UnrecordedBankPaymentDetail[];
  suspectedBankDupCount: number;

  // Unresolved Differences & Flags
  unresolvedBookGap: number;
  flags: string[];
}

export interface MissingLedgerCounterparty {
  key: string;
  entity: LegalEntityCode;
  bank: string;
  payee: string;
  category: string;
  txnCount: number;
  totalAmount: number;
  actionRequired: string;
}

export interface EntityBankRollup {
  entity: LegalEntityCode;
  legalName: string;
  statementsCount: number;
  rawTransactionsCount: number;
  uniqueTransactionsCount: number;
  uniqueDebitsCount: number;
  uniqueDebitsAmount: number;
  uniqueCreditsCount: number;
  uniqueCreditsAmount: number;
  duplicateBlockedCount: number;
  duplicateBlockedDebitsCount: number;
  duplicateBlockedCreditsCount: number;
  suggestedVendorCount: number;
  suggestedVendorAmount: number;
  contraTransfersCount: number;
  contraTransfersAmount: number;
  suspenseAndDrawingsCount: number;
  suspenseAndDrawingsAmount: number;
  unmatchedDebitsCount: number;
  unmatchedDebitsAmount: number;
}

export interface CategoryRollupItem {
  category: string;
  count: number;
  amount: number;
  bchCount: number;
  bchAmount: number;
  bccCount: number;
  bccAmount: number;
}

export interface VendorReconciliationMatrix {
  asOfIso: string;
  ledgerVerificationStatus: "UNVERIFIED_PENDING_RECONCILIATION";
  totals: {
    activeVendorsCount: number;
    ledgerVendorsCount: number;
    payableVendorsCount: number;
    // Unverified imported ledger balances — NEVER treat as confirmed outstanding!
    payableVendorsAmount: number;
    settledVendorsCount: number;
    advanceVendorsCount: number;
    advanceVendorsAmount: number;
    netLedgerClosing: number;
    claimedLedgerClosing: number;
    brokenSheetsCount: number;
    brokenSheetsNetDiff: number;
    intraSheetDuplicatesCount: number;
    intraSheetDuplicatesAmount: number;
    // Confirmed vs Unverified BCH Books
    verifiedPayableTotal: number;
    unverifiedBooksTotal: number;
    recordedAdvancesTotal: number;
    // Bank Transaction Complete Tie-Out (4,799 raw - 135 dups = 4,664 unique = 2,479 Dr + 2,185 Cr)
    rawTransactionsTotal: number;
    duplicateBlockedTotal: number;
    duplicateBlockedDebitsCount: number;
    duplicateBlockedCreditsCount: number;
    uniqueTransactionsTotal: number;
    uniqueCategorizedDebitsCount: number;
    uniqueCategorizedDebitsAmount: number;
    uniqueCategorizedCreditsCount: number;
    uniqueCategorizedCreditsAmount: number;
    // Vendor bank matches & individual ref verification
    suggestedBankCount: number;
    suggestedBankAmount: number;
    bchSuggestedCount: number;
    bchSuggestedAmount: number;
    bccSuggestedCount: number;
    bccSuggestedAmount: number;
    unrecordedBankVendorsCount: number;
    unrecordedBankTxnsCount: number;
    unrecordedBankAmount: number;
    standardUnrecordedBankCount: number;
    standardUnrecordedBankAmount: number;
    flaggedManualVerifyCount: number;
    flaggedManualVerifyAmount: number;
    bchUnrecordedBankCount: number;
    bchUnrecordedBankAmount: number;
    bccUnrecordedBankCount: number;
    bccUnrecordedBankAmount: number;
    varianceMatchedBankCount: number;
    varianceMatchedBankAmount: number;
    suspenseAndDrawingsCount: number;
    suspenseAndDrawingsAmount: number;
    unmatchedDebitsCount: number;
    unmatchedDebitsAmount: number;
  };
  entitySummary: {
    BCH: EntityBankRollup;
    BCC: EntityBankRollup;
    interEntityContraBccToBch: number;
  };
  debitCategoryBreakdown: CategoryRollupItem[];
  creditCategoryBreakdown: CategoryRollupItem[];
  vendors: VendorReconciliationRow[];
  unrecordedBankPayments: UnrecordedBankPaymentDetail[];
  varianceMatchedBankPayments: UnrecordedBankPaymentDetail[];
  missingLedgerCounterparties: MissingLedgerCounterparty[];
}

export function classifyUnmatchedCounterparty(desc: string): {
  payee: string;
  category: string;
  actionRequired: string;
} {
  const upper = desc.toUpperCase();
  const tagMatch = desc.match(/\[Tag:\s*([^\]]+)\]/i);
  const tag = tagMatch ? tagMatch[1].trim() : "";
  const tagUpper = tag.toUpperCase();

  if (upper.includes("SPINN BICYCLE")) {
    return {
      payee: "SPINN BICYCLE",
      category: "Missing Vendor Ledger",
      actionRequired: "Collect SPINN BICYCLE vendor ledger from Srinu Bhai (paid via BCC Dhanlaxmi NEFTs)",
    };
  }
  if (tagUpper.includes("COMPRESSOR") || upper.includes("Q390565080@YBL")) {
    return {
      payee: "COMPRESSOR / DOODLE VENDOR",
      category: "Missing Vendor Ledger",
      actionRequired: "Collect supplier invoice/ledger for COMPRESSOR / Doodle UPI payouts (incl. 2×₹1L same-day check)",
    };
  }
  if (tagUpper.includes("KIDZAUTO") || upper.includes("KIDZAUTO")) {
    return {
      payee: "KIDZAUTO",
      category: "Missing Vendor Ledger",
      actionRequired: "Collect KIDZAUTO supplier ledger & tax invoice for ₹2.79L IMPS payment",
    };
  }
  if (upper.includes("CC1XX5444") || tagUpper.includes("CREDIT CARD")) {
    return {
      payee: "ICICI Credit Card Auto-Debit (CC1xx5444)",
      category: "Credit Card Settlement",
      actionRequired: "Obtain monthly ICICI Credit Card statements to split business expenses vs owner drawings",
    };
  }
  if (/^UPI-IQBAL PASHA-/i.test(desc)) {
    return {
      payee: "IQBAL PASHA",
      category: "Repeated Individual UPI",
      actionRequired: "Clarify purpose of 25 untagged HDFC phone UPI transfers to IQBAL PASHA (staff/contractor/supplier)",
    };
  }
  if (upper.includes("SV THYAGARAJU")) {
    return {
      payee: "SV THYAGARAJU",
      category: "Landlord / Missing Vendor",
      actionRequired: "Confirm whether ₹1,94,400 NEFT is showroom/godown rent (net of 10% TDS) or supplier payment",
    };
  }
  if (upper.includes("MSVICTORIAEPAYS") || tagUpper === "MVS") {
    return {
      payee: "MVS / VICTORIA EPAYS",
      category: "Missing Vendor Ledger",
      actionRequired: "Collect MVS / Victoria supplier ledger for Aug-07 ICICI UPI payments",
    };
  }
  if (upper.includes("REFUND") || tagUpper.includes("SALES RTURN") || tagUpper.includes("RETURN")) {
    return {
      payee: "Customer Sales Returns & UPI Refunds",
      category: "Customer Refunds",
      actionRequired: "Match against Zoho / POS sales return credit notes before posting",
    };
  }
  if (tagUpper.includes("AURA DIGITAL") || upper.includes("AURA DIGITAL")) {
    return {
      payee: "AURA DIGITAL",
      category: "Marketing Agency (No Bill)",
      actionRequired: "Collect Aura Digital marketing invoices (Oct-26 ₹50,000 + ₹50,890)",
    };
  }
  if (/^UPI-X{4,}/i.test(desc)) {
    return {
      payee: "Masked HDFC Phone/Account UPI (UPI-XXXX...)",
      category: "Masked Beneficiary UPI",
      actionRequired: "Identify masked beneficiary on ₹70,000 (11-Dec) & ₹18,880 (23-Nov) HDFC UPI payouts",
    };
  }
  if (
    upper.includes("SHREE SHYAM") ||
    upper.includes("VRL") ||
    tagUpper === "VRL" ||
    upper.includes("AMRITA LOGISTICS") ||
    upper.includes("DILIVARY") ||
    upper.includes("DELIVERYEXPENSE")
  ) {
    return {
      payee: "VRL / Amrita / Shree Shyam Logistics",
      category: "Freight & Logistics",
      actionRequired: "Verify LR / freight receipts and map to inward freight or EXPENSE_DELIVERY",
    };
  }
  if (/^UPI-(MUJAHID PASHA|MOHAMMED ISMAIL ABDU)-/i.test(desc)) {
    return {
      payee: "MUJAHID PASHA & MOHAMMED ISMAIL ABDU",
      category: "Repeated Individual UPI",
      actionRequired: "Verify untagged wage/gift HDFC phone UPI payouts with Srinu Bhai before booking",
    };
  }
  if (upper.includes("GOLDEN ENTER") || upper.includes("PRUDHVIS CYCLING")) {
    return {
      payee: "GOLDEN ENTERPRISES & PRUDHVIS CYCLING",
      category: "Missing Vendor Ledger",
      actionRequired: "Collect Golden Enterprises (₹40,144) & Prudhvis Cycling Studio (₹17,999) supplier bills",
    };
  }
  if (
    /AUTOPAY|SOFTWARE|GOOGLE CLOUD|PLIVO|ACT FIBERNET|ATRIA CONVERGENCE|WORKINDIA|PETPOOJA|LABOUR|PRINTER|ANKITH COMPUTER|SARVAM|HEXITE|HOSTINGER|WISPR/i.test(
      desc
    )
  ) {
    return {
      payee: "SaaS, Telecom, Recruitment & Licences",
      category: "Operating Subscriptions & Licences",
      actionRequired: "Verify GST tax invoices (Google Cloud, Plivo, ACT, WorkIndia, Petpooja, Labour Licence, Printer) & post to store expense",
    };
  }
  return {
    payee: "Remaining Small Store / Phone UPI Outflows (<₹30k)",
    category: "Untagged Store UPI",
    actionRequired: "Classify individually in Pending Review with Srinu Bhai (store petty expense vs staff advance vs drawings)",
  };
}

export async function computeVendorReconciliationMatrix(
  prisma: PrismaClient
): Promise<VendorReconciliationMatrix> {
  const [vendors, bills, payments, brandStatements, bankStatements] = await Promise.all([
    prisma.vendor.findMany({
      where: { isActive: true },
      select: {
        id: true,
        name: true,
        code: true,
        openingBalance: true,
        openingBalanceVerified: true,
        openingBalanceFlag: true,
        ledgerProfile: {
          select: {
            ledgerOpeningAmount: true,
            theirBalAmount: true,
          },
        },
      },
      orderBy: { name: "asc" },
    }),
    prisma.vendorBill.findMany({
      where: { status: { not: "VOID" } },
      select: {
        id: true,
        vendorId: true,
        amount: true,
        paidAmount: true,
        creditApplied: true,
        returnApplied: true,
        status: true,
        isVerified: true,
        inboundShipment: { select: { status: true } },
      },
    }),
    prisma.vendorPayment.findMany({
      where: { reversedAt: null },
      select: {
        id: true,
        vendorId: true,
        amount: true,
        unallocatedAmount: true,
        isAdvance: true,
      },
    }),
    prisma.brandStatement.findMany({
      include: { entries: true },
      orderBy: { createdAt: "desc" },
    }),
    prisma.bankStatement.findMany({
      where: { fileName: { not: "HDFC_Hub_Week45_Nov2026.csv" } },
      include: { transactions: true },
      orderBy: { createdAt: "asc" },
    }),
  ]);

  const latestStmtByVendor = new Map<string, (typeof brandStatements)[number]>();
  for (const bs of brandStatements) {
    if (!latestStmtByVendor.has(bs.vendorId)) {
      latestStmtByVendor.set(bs.vendorId, bs);
    }
  }

  const billsByVendor = new Map<string, typeof bills>();
  for (const b of bills) {
    const list = billsByVendor.get(b.vendorId) || [];
    list.push(b);
    billsByVendor.set(b.vendorId, list);
  }
  const paysByVendor = new Map<string, typeof payments>();
  for (const p of payments) {
    const list = paysByVendor.get(p.vendorId) || [];
    list.push(p);
    paysByVendor.set(p.vendorId, list);
  }

  const makeEmptyEntity = (code: LegalEntityCode, legalName: string): EntityBankRollup => ({
    entity: code,
    legalName,
    statementsCount: 0,
    rawTransactionsCount: 0,
    uniqueTransactionsCount: 0,
    uniqueDebitsCount: 0,
    uniqueDebitsAmount: 0,
    uniqueCreditsCount: 0,
    uniqueCreditsAmount: 0,
    duplicateBlockedCount: 0,
    duplicateBlockedDebitsCount: 0,
    duplicateBlockedCreditsCount: 0,
    suggestedVendorCount: 0,
    suggestedVendorAmount: 0,
    contraTransfersCount: 0,
    contraTransfersAmount: 0,
    suspenseAndDrawingsCount: 0,
    suspenseAndDrawingsAmount: 0,
    unmatchedDebitsCount: 0,
    unmatchedDebitsAmount: 0,
  });

  const entitySummary = {
    BCH: makeEmptyEntity("BCH", "BHARATH CYCLE HUB"),
    BCC: makeEmptyEntity("BCC", "BHARATH CYCLE CENTRE"),
    interEntityContraBccToBch: 0,
  };

  interface VendorBankTxnItem {
    id: string;
    entity: LegalEntityCode;
    bank: string;
    date: Date;
    amount: number;
    reference: string;
    description: string;
  }

  const bankTxnsByVendor = new Map<string, VendorBankTxnItem[]>();
  const missingCounterpartyMap = new Map<string, MissingLedgerCounterparty>();
  const debitCatMap = new Map<string, CategoryRollupItem>();
  const creditCatMap = new Map<string, CategoryRollupItem>();

  const bumpCat = (
    map: Map<string, CategoryRollupItem>,
    cat: string,
    entity: LegalEntityCode,
    amt: number
  ) => {
    const cur = map.get(cat) || {
      category: cat,
      count: 0,
      amount: 0,
      bchCount: 0,
      bchAmount: 0,
      bccCount: 0,
      bccAmount: 0,
    };
    cur.count++;
    cur.amount = round2(cur.amount + amt);
    if (entity === "BCH") {
      cur.bchCount++;
      cur.bchAmount = round2(cur.bchAmount + amt);
    } else {
      cur.bccCount++;
      cur.bccAmount = round2(cur.bccAmount + amt);
    }
    map.set(cat, cur);
  };

  let rawTransactionsTotal = 0;
  let duplicateBlockedDebitsCount = 0;
  let duplicateBlockedCreditsCount = 0;
  let uniqueCategorizedDebitsCount = 0;
  let uniqueCategorizedDebitsAmount = 0;
  let uniqueCategorizedCreditsCount = 0;
  let uniqueCategorizedCreditsAmount = 0;
  let suspenseAndDrawingsCount = 0;
  let suspenseAndDrawingsAmount = 0;
  let unmatchedDebitsCount = 0;
  let unmatchedDebitsAmount = 0;

  for (const s of bankStatements) {
    const entInfo = resolveBankEntity(s.bank);
    const rollup = entitySummary[entInfo.code];
    rollup.statementsCount++;

    for (const t of s.transactions) {
      rawTransactionsTotal++;
      rollup.rawTransactionsCount++;
      const amt = round2(t.amount);

      if (t.matchStatus === "DUPLICATE") {
        rollup.duplicateBlockedCount++;
        if (t.type === "DEBIT") {
          duplicateBlockedDebitsCount++;
          rollup.duplicateBlockedDebitsCount++;
        } else {
          duplicateBlockedCreditsCount++;
          rollup.duplicateBlockedCreditsCount++;
        }
        continue;
      }

      rollup.uniqueTransactionsCount++;

      if (t.type === "DEBIT") {
        uniqueCategorizedDebitsCount++;
        uniqueCategorizedDebitsAmount = round2(uniqueCategorizedDebitsAmount + amt);
        rollup.uniqueDebitsCount++;
        rollup.uniqueDebitsAmount = round2(rollup.uniqueDebitsAmount + amt);

        const dCat = t.suggestedVendorId
          ? "VENDOR_PAYMENT"
          : t.suggestedCategory || "UNMATCHED_DEBIT";
        bumpCat(debitCatMap, dCat, entInfo.code, amt);

        if (t.suggestedCategory === "INTERNAL_TRANSFER") {
          rollup.contraTransfersCount++;
          rollup.contraTransfersAmount = round2(rollup.contraTransfersAmount + amt);
          if (entInfo.code === "BCC" && t.description.toUpperCase().includes("BHARATH CYCLE HUB")) {
            entitySummary.interEntityContraBccToBch = round2(
              entitySummary.interEntityContraBccToBch + amt
            );
          }
        } else if (t.suggestedCategory === "OWNER_DRAWINGS_OR_SUSPENSE") {
          suspenseAndDrawingsCount++;
          suspenseAndDrawingsAmount = round2(suspenseAndDrawingsAmount + amt);
          rollup.suspenseAndDrawingsCount++;
          rollup.suspenseAndDrawingsAmount = round2(rollup.suspenseAndDrawingsAmount + amt);
        }

        if (t.suggestedVendorId) {
          rollup.suggestedVendorCount++;
          rollup.suggestedVendorAmount = round2(rollup.suggestedVendorAmount + amt);
          const arr = bankTxnsByVendor.get(t.suggestedVendorId) || [];
          arr.push({
            id: t.id,
            entity: entInfo.code,
            bank: s.bank,
            date: t.date,
            amount: amt,
            reference: t.reference || "",
            description: t.description,
          });
          bankTxnsByVendor.set(t.suggestedVendorId, arr);
        } else if (!t.suggestedCategory) {
          unmatchedDebitsCount++;
          unmatchedDebitsAmount = round2(unmatchedDebitsAmount + amt);
          rollup.unmatchedDebitsCount++;
          rollup.unmatchedDebitsAmount = round2(rollup.unmatchedDebitsAmount + amt);

          const c = classifyUnmatchedCounterparty(t.description);
          const mk = `${entInfo.code}|${c.payee}`;
          const cur = missingCounterpartyMap.get(mk) || {
            key: mk,
            entity: entInfo.code,
            bank: s.bank,
            payee: c.payee,
            category: c.category,
            txnCount: 0,
            totalAmount: 0,
            actionRequired: c.actionRequired,
          };
          cur.txnCount++;
          cur.totalAmount = round2(cur.totalAmount + amt);
          if (!cur.bank.includes(s.bank)) cur.bank = `${cur.bank}, ${s.bank}`;
          missingCounterpartyMap.set(mk, cur);
        }
      } else {
        uniqueCategorizedCreditsCount++;
        uniqueCategorizedCreditsAmount = round2(uniqueCategorizedCreditsAmount + amt);
        rollup.uniqueCreditsCount++;
        rollup.uniqueCreditsAmount = round2(rollup.uniqueCreditsAmount + amt);

        const cCat = t.suggestedCategory || "CUSTOMER_RECEIPT";
        bumpCat(creditCatMap, cCat, entInfo.code, amt);
      }
    }
  }

  const rows: VendorReconciliationRow[] = [];
  const allUnrecordedBankPayments: UnrecordedBankPaymentDetail[] = [];
  const allVarianceMatchedBankPayments: UnrecordedBankPaymentDetail[] = [];

  let ledgerVendorsCount = 0;
  let payableVendorsCount = 0;
  let payableVendorsAmount = 0;
  let settledVendorsCount = 0;
  let advanceVendorsCount = 0;
  let advanceVendorsAmount = 0;
  let netLedgerClosing = 0;
  let claimedLedgerClosing = 0;
  let brokenSheetsCount = 0;
  let brokenSheetsNetDiff = 0;
  let intraSheetDuplicatesCount = 0;
  let intraSheetDuplicatesAmount = 0;
  let verifiedPayableTotal = 0;
  let unverifiedBooksTotal = 0;
  let recordedAdvancesTotal = 0;
  let suggestedBankCount = 0;
  let suggestedBankAmount = 0;
  let bchSuggestedCount = 0;
  let bchSuggestedAmount = 0;
  let bccSuggestedCount = 0;
  let bccSuggestedAmount = 0;
  let unrecordedBankVendorsCount = 0;
  let unrecordedBankTxnsCount = 0;
  let unrecordedBankAmount = 0;
  let bchUnrecordedBankCount = 0;
  let bchUnrecordedBankAmount = 0;
  let bccUnrecordedBankCount = 0;
  let bccUnrecordedBankAmount = 0;
  let varianceMatchedBankCount = 0;
  let varianceMatchedBankAmount = 0;

  for (const v of vendors) {
    const vBills = billsByVendor.get(v.id) || [];
    const vPays = paysByVendor.get(v.id) || [];
    const bs = latestStmtByVendor.get(v.id) || null;
    const vBankTxns = bankTxnsByVendor.get(v.id) || [];

    let vVerifiedBills = 0;
    let vUnverifiedBills = 0;
    for (const b of vBills) {
      const bal = computeEffectiveBillBalance(b);
      if (bal <= 0) continue;
      const isVer = Boolean(b.isVerified || b.inboundShipment?.status === "DELIVERED");
      if (isVer) vVerifiedBills = round2(vVerifiedBills + bal);
      else vUnverifiedBills = round2(vUnverifiedBills + bal);
    }

    const ob = round2(v.openingBalance || 0);
    const vVerifiedOb = ob > 0 && v.openingBalanceVerified && !v.openingBalanceFlag ? ob : 0;
    const vUnverifiedOb = ob > 0 && !vVerifiedOb ? ob : 0;
    const verifiedPayable = round2(vVerifiedBills + vVerifiedOb);
    const unverifiedBooks = round2(vUnverifiedBills + vUnverifiedOb);
    const recordedAdvances = round2(
      vPays.reduce((s, p) => s + (Number(p.unallocatedAmount) || 0), 0)
    );
    const bchBookNetPayable = round2(verifiedPayable + unverifiedBooks - recordedAdvances);

    verifiedPayableTotal = round2(verifiedPayableTotal + verifiedPayable);
    unverifiedBooksTotal = round2(unverifiedBooksTotal + unverifiedBooks);
    recordedAdvancesTotal = round2(recordedAdvancesTotal + recordedAdvances);

    let sheetName: string | null = null;
    let ledgerEntriesCount = 0;
    let ledgerOpening = 0;
    let ledgerPurchases = 0;
    let ledgerPaymentsAndCredits = 0;
    let computedClosing = 0;
    let claimedClosing = 0;
    let sheetFormulaDiff = 0;
    let tiesOut = true;
    let intraSheetDupCount = 0;
    let intraSheetDupAmount = 0;
    let maxLedgerPayTs: number | null = null;

    const ledgerPaymentsList: Array<{
      idx: number;
      amount: number;
      ts: number;
      dateStr: string;
      ref: string;
      tokens: Set<string>;
    }> = [];

    if (bs) {
      ledgerVendorsCount++;
      const m = (bs.fileName || "").match(/\[([^\]]+)\]/);
      sheetName = m ? m[1].trim() : bs.fileName || "Statement";
      const activeEntries = bs.entries.filter((e) => e.matchStatus !== "IGNORED");
      ledgerEntriesCount = activeEntries.length;
      ledgerOpening = round2(v.ledgerProfile?.ledgerOpeningAmount ?? 0);

      const seenRows = new Set<string>();
      for (const e of activeEntries) {
        const amt = round2(e.amount);
        const dStr = e.entryDate.toISOString().slice(0, 10);
        if (e.direction > 0) {
          ledgerPurchases = round2(ledgerPurchases + amt);
        } else if (e.direction < 0) {
          ledgerPaymentsAndCredits = round2(ledgerPaymentsAndCredits + amt);
          if (maxLedgerPayTs === null || e.entryDate.getTime() > maxLedgerPayTs) {
            maxLedgerPayTs = e.entryDate.getTime();
          }
          const rowTokens = new Set<string>();
          const tokens = `${e.ref || ""} ${e.note || ""}`.toUpperCase().match(/[A-Z0-9]{6,}/g) || [];
          for (const tk of tokens) {
            rowTokens.add(tk);
            rowTokens.add(tk.replace(/^0+(?=\d)/, ""));
          }
          ledgerPaymentsList.push({
            idx: ledgerPaymentsList.length,
            amount: amt,
            ts: e.entryDate.getTime(),
            dateStr: dStr,
            ref: e.ref || "",
            tokens: rowTokens,
          });
        }
        const dupKey = `${dStr}|${e.direction}|${amt}|${(e.ref || "").trim().toUpperCase()}`;
        if (seenRows.has(dupKey) || (e.note || "").includes("[DUPLICATE IN SHEET]")) {
          intraSheetDupCount++;
          intraSheetDupAmount = round2(intraSheetDupAmount + amt);
        }
        seenRows.add(dupKey);
      }

      intraSheetDuplicatesCount += intraSheetDupCount;
      intraSheetDuplicatesAmount = round2(intraSheetDuplicatesAmount + intraSheetDupAmount);

      computedClosing = round2(ledgerOpening + ledgerPurchases - ledgerPaymentsAndCredits);
      claimedClosing = round2(bs.claimedClosing ?? computedClosing);
      sheetFormulaDiff = round2(computedClosing - claimedClosing);
      tiesOut = Boolean(bs.tiesOut && Math.abs(sheetFormulaDiff) <= 1);

      netLedgerClosing = round2(netLedgerClosing + computedClosing);
      claimedLedgerClosing = round2(claimedLedgerClosing + claimedClosing);
      if (!tiesOut) {
        brokenSheetsCount++;
        brokenSheetsNetDiff = round2(brokenSheetsNetDiff + sheetFormulaDiff);
      }
      if (computedClosing > 0) {
        payableVendorsCount++;
        payableVendorsAmount = round2(payableVendorsAmount + computedClosing);
      } else if (computedClosing === 0) {
        settledVendorsCount++;
      } else {
        advanceVendorsCount++;
        advanceVendorsAmount = round2(advanceVendorsAmount + Math.abs(computedClosing));
      }
    }

    const statementPayable = bs && computedClosing > 0 ? computedClosing : 0;
    const statementAdvance = bs && computedClosing < 0 ? round2(Math.abs(computedClosing)) : 0;

    let vBchCount = 0,
      vBchAmt = 0,
      vBccCount = 0,
      vBccAmt = 0;
    let vUnrecordedCount = 0,
      vUnrecordedAmt = 0;
    let vVarianceCount = 0,
      vVarianceAmt = 0;
    const vUnrecordedDetails: UnrecordedBankPaymentDetail[] = [];

    const sortedBankTxns = [...vBankTxns].sort((a, b) => a.date.getTime() - b.date.getTime());
    const usedLpIdx = new Set<number>();
    const pass1MatchedTxnIds = new Set<string>();

    // Pass 1: 1-to-1 greedy exact reference match or exact amount within ±5 days
    if (bs) {
      for (const bt of sortedBankTxns) {
        const refClean = bt.reference.trim().toUpperCase();
        const refNoZero = refClean.replace(/^0+(?=\d)/, "");
        let matchedLp =
          refClean.length >= 6 || refNoZero.length >= 6
            ? ledgerPaymentsList.find(
                (lp) =>
                  !usedLpIdx.has(lp.idx) &&
                  ((refClean.length >= 6 && lp.tokens.has(refClean)) ||
                    (refNoZero.length >= 6 && lp.tokens.has(refNoZero)))
              )
            : undefined;

        if (!matchedLp) {
          let bestDiff = Infinity;
          for (const lp of ledgerPaymentsList) {
            if (usedLpIdx.has(lp.idx)) continue;
            const dt = Math.abs(lp.ts - bt.date.getTime());
            if (Math.abs(lp.amount - bt.amount) <= 1 && dt <= 5 * 86400000 && dt < bestDiff) {
              bestDiff = dt;
              matchedLp = lp;
            }
          }
        }

        if (matchedLp) {
          usedLpIdx.add(matchedLp.idx);
          pass1MatchedTxnIds.add(bt.id);
        }
      }
    }

    // Pass 2a: Pre-detect 2-tranche combined lump-sum matches among unconsumed bank txns & unconsumed ledger rows
    const lumpSumMatchedIds = new Map<string, { ledgerDate: string; ledgerAmount: number }>();
    if (bs && sortedBankTxns.length >= 2) {
      for (let i = 0; i < sortedBankTxns.length; i++) {
        const a = sortedBankTxns[i];
        if (pass1MatchedTxnIds.has(a.id) || lumpSumMatchedIds.has(a.id)) continue;
        for (let j = i + 1; j < sortedBankTxns.length; j++) {
          const b = sortedBankTxns[j];
          if (pass1MatchedTxnIds.has(b.id) || lumpSumMatchedIds.has(b.id)) continue;
          if (Math.abs(a.date.getTime() - b.date.getTime()) > 10 * 86400000) continue;
          const pairSum = round2(a.amount + b.amount);
          const hit = ledgerPaymentsList.find(
            (lp) =>
              !usedLpIdx.has(lp.idx) &&
              Math.abs(lp.amount - pairSum) <= 1 &&
              Math.min(
                Math.abs(lp.ts - a.date.getTime()),
                Math.abs(lp.ts - b.date.getTime())
              ) <= 7 * 86400000
          );
          if (hit) {
            usedLpIdx.add(hit.idx);
            lumpSumMatchedIds.set(a.id, { ledgerDate: hit.dateStr, ledgerAmount: hit.amount });
            lumpSumMatchedIds.set(b.id, { ledgerDate: hit.dateStr, ledgerAmount: hit.amount });
            break;
          }
        }
      }
    }

    for (const bt of sortedBankTxns) {
      if (bt.entity === "BCH") {
        vBchCount++;
        vBchAmt = round2(vBchAmt + bt.amount);
      } else {
        vBccCount++;
        vBccAmt = round2(vBccAmt + bt.amount);
      }

      if (bs && !pass1MatchedTxnIds.has(bt.id)) {
        const dStr = bt.date.toISOString().slice(0, 10);
        const lumpHit = lumpSumMatchedIds.get(bt.id);
        const sameDayDigitTypo = !lumpHit
          ? ledgerPaymentsList.find(
              (lp) =>
                !usedLpIdx.has(lp.idx) &&
                Math.abs(lp.ts - bt.date.getTime()) <= 2 * 86400000 &&
                Math.abs(lp.amount - bt.amount) > 1 &&
                Math.abs(lp.amount - bt.amount) <= 50
            )
          : undefined;
        if (sameDayDigitTypo) usedLpIdx.add(sameDayDigitTypo.idx);

        const exactAmtDateTypo =
          !lumpHit && !sameDayDigitTypo
            ? ledgerPaymentsList.find(
                (lp) =>
                  !usedLpIdx.has(lp.idx) &&
                  Math.abs(lp.amount - bt.amount) <= 1 &&
                  Math.abs(lp.ts - bt.date.getTime()) > 5 * 86400000 &&
                  Math.abs(lp.ts - bt.date.getTime()) <= 35 * 86400000
              )
            : undefined;
        if (exactAmtDateTypo) usedLpIdx.add(exactAmtDateTypo.idx);

        if (lumpHit || sameDayDigitTypo || exactAmtDateTypo) {
          const manualCheck = detectManualVerificationVendorPayment(
            bt.description,
            bt.amount,
            v.name
          );
          vVarianceCount++;
          vVarianceAmt = round2(vVarianceAmt + bt.amount);
          const detail: UnrecordedBankPaymentDetail = lumpHit
            ? {
                txnId: bt.id,
                vendorId: v.id,
                vendorName: v.name,
                sheetName,
                entity: bt.entity,
                bank: bt.bank,
                date: dStr,
                amount: bt.amount,
                reference: bt.reference,
                description: bt.description,
                status: "IN_SHEET_WITH_VARIANCE",
                reasonCode: "COMBINED_LUMP_SUM_IN_SHEET",
                explanation: `Included in combined lump-sum payment of ₹${lumpHit.ledgerAmount.toLocaleString("en-IN")} recorded in LEDGER.xlsx on ${lumpHit.ledgerDate}`,
                manualVerificationFlag: manualCheck.flag,
                manualVerificationReason: manualCheck.reason,
              }
            : sameDayDigitTypo
            ? {
                txnId: bt.id,
                vendorId: v.id,
                vendorName: v.name,
                sheetName,
                entity: bt.entity,
                bank: bt.bank,
                date: dStr,
                amount: bt.amount,
                reference: bt.reference,
                description: bt.description,
                status: "IN_SHEET_WITH_VARIANCE",
                reasonCode: "DIGIT_TYPO_IN_SHEET",
                explanation: `Recorded in LEDGER.xlsx on ${sameDayDigitTypo.dateStr} as ₹${sameDayDigitTypo.amount.toLocaleString("en-IN")} (₹${round2(Math.abs(sameDayDigitTypo.amount - bt.amount))} data-entry digit typo)`,
                manualVerificationFlag: manualCheck.flag,
                manualVerificationReason: manualCheck.reason,
              }
            : {
                txnId: bt.id,
                vendorId: v.id,
                vendorName: v.name,
                sheetName,
                entity: bt.entity,
                bank: bt.bank,
                date: dStr,
                amount: bt.amount,
                reference: bt.reference,
                description: bt.description,
                status: "IN_SHEET_WITH_VARIANCE",
                reasonCode: "DATE_TYPO_IN_SHEET",
                explanation: `Exact ₹${bt.amount.toLocaleString("en-IN")} recorded in LEDGER.xlsx under date ${exactAmtDateTypo!.dateStr} (ref: ${exactAmtDateTypo!.ref || "none"}) instead of bank date ${dStr}`,
                manualVerificationFlag: manualCheck.flag,
                manualVerificationReason: manualCheck.reason,
              };
          allVarianceMatchedBankPayments.push(detail);
          vUnrecordedDetails.push(detail);
        } else {
          const manualCheck = detectManualVerificationVendorPayment(
            bt.description,
            bt.amount,
            v.name
          );
          vUnrecordedCount++;
          vUnrecordedAmt = round2(vUnrecordedAmt + bt.amount);
          if (bt.entity === "BCH") {
            bchUnrecordedBankCount++;
            bchUnrecordedBankAmount = round2(bchUnrecordedBankAmount + bt.amount);
          } else {
            bccUnrecordedBankCount++;
            bccUnrecordedBankAmount = round2(bccUnrecordedBankAmount + bt.amount);
          }

          const isBcc = bt.entity === "BCC";
          const isAfterCutoff =
            maxLedgerPayTs !== null && bt.date.getTime() > maxLedgerPayTs;
          const reasonCode = isBcc
            ? "BCC_ENTITY_OMITTED"
            : isAfterCutoff
            ? "POST_SHEET_CUTOFF"
            : "MID_PERIOD_OMITTED";
          const explanation = isBcc
            ? `Paid from BCC (${bt.bank}) Ref ${bt.reference || "N/A"} — omitted from LEDGER.xlsx [${sheetName}]`
            : isAfterCutoff
            ? `Paid from BCH (${bt.bank}) Ref ${bt.reference || "N/A"} on ${dStr} after last recorded payment in [${sheetName}]`
            : `Paid from BCH (${bt.bank}) Ref ${bt.reference || "N/A"} on ${dStr} — missing payment entry in [${sheetName}]`;

          const detail: UnrecordedBankPaymentDetail = {
            txnId: bt.id,
            vendorId: v.id,
            vendorName: v.name,
            sheetName,
            entity: bt.entity,
            bank: bt.bank,
            date: dStr,
            amount: bt.amount,
            reference: bt.reference,
            description: bt.description,
            status: "GENUINELY_UNRECORDED",
            reasonCode,
            explanation,
            manualVerificationFlag: manualCheck.flag,
            manualVerificationReason: manualCheck.reason,
          };
          allUnrecordedBankPayments.push(detail);
          vUnrecordedDetails.push(detail);
        }
      }
    }

    let suspectedBankDupCount = 0;
    const sortedBt = [...vBankTxns].sort((a, b) => a.date.getTime() - b.date.getTime());
    for (let i = 0; i < sortedBt.length; i++) {
      if (sortedBt[i].amount < 10000) continue;
      for (let j = i + 1; j < sortedBt.length; j++) {
        if (Math.abs(sortedBt[j].date.getTime() - sortedBt[i].date.getTime()) > 86400000) break;
        if (Math.abs(sortedBt[j].amount - sortedBt[i].amount) < 0.01) {
          suspectedBankDupCount++;
        }
      }
    }

    const vSugCount = vBchCount + vBccCount;
    const vSugAmt = round2(vBchAmt + vBccAmt);
    suggestedBankCount += vSugCount;
    suggestedBankAmount = round2(suggestedBankAmount + vSugAmt);
    bchSuggestedCount += vBchCount;
    bchSuggestedAmount = round2(bchSuggestedAmount + vBchAmt);
    bccSuggestedCount += vBccCount;
    bccSuggestedAmount = round2(bccSuggestedAmount + vBccAmt);

    if (vUnrecordedCount > 0) {
      unrecordedBankVendorsCount++;
      unrecordedBankTxnsCount += vUnrecordedCount;
      unrecordedBankAmount = round2(unrecordedBankAmount + vUnrecordedAmt);
    }
    if (vVarianceCount > 0) {
      varianceMatchedBankCount += vVarianceCount;
      varianceMatchedBankAmount = round2(varianceMatchedBankAmount + vVarianceAmt);
    }

    const positionStatus: VendorPositionStatus = !bs
      ? "NO_LEDGER"
      : computedClosing > 0
      ? "PAYABLE"
      : computedClosing < 0
      ? "ADVANCE"
      : "SETTLED";

    const unresolvedBookGap = bs ? round2(computedClosing - bchBookNetPayable) : 0;

    const flags: string[] = [];
    if (bs && !tiesOut) flags.push("SHEET_FORMULA_ERROR");
    if (vUnrecordedCount > 0) flags.push("UNRECORDED_BANK_PAYMENTS");
    if (vVarianceCount > 0) flags.push("SHEET_ENTRY_TYPO_OR_LUMPSUM");
    if (intraSheetDupCount > 0) flags.push("INTRA_SHEET_DUPLICATES");
    if (suspectedBankDupCount > 0) flags.push("SUSPECTED_DUP_BANK_PAYMENT");
    if (vBccCount > 0) flags.push("PAID_VIA_BCC");
    if (bs && Math.abs(unresolvedBookGap) > 100) flags.push("MISSING_BCH_BILLS");

    rows.push({
      vendorId: v.id,
      vendorName: v.name,
      vendorCode: v.code,
      sheetName,
      hasImportedLedger: Boolean(bs),
      positionStatus,
      verifiedPayable,
      unverifiedBillsBalance: vUnverifiedBills,
      unverifiedOpeningBalance: vUnverifiedOb,
      recordedAdvances,
      bchBookNetPayable,
      isLedgerVerified: false,
      ledgerEntriesCount,
      ledgerOpening,
      ledgerPurchases,
      ledgerPaymentsAndCredits,
      computedClosing,
      claimedClosing,
      sheetFormulaDiff,
      tiesOut,
      statementPayable,
      statementAdvance,
      intraSheetDupCount,
      intraSheetDupAmount,
      suggestedBankCount: vSugCount,
      suggestedBankAmount: vSugAmt,
      bchBankCount: vBchCount,
      bchBankAmount: vBchAmt,
      bccBankCount: vBccCount,
      bccBankAmount: vBccAmt,
      unrecordedBankCount: vUnrecordedCount,
      unrecordedBankAmount: vUnrecordedAmt,
      varianceMatchedBankCount: vVarianceCount,
      varianceMatchedBankAmount: vVarianceAmt,
      unrecordedBankDetails: vUnrecordedDetails,
      suspectedBankDupCount,
      unresolvedBookGap,
      flags,
    });
  }

  rows.sort((a, b) => {
    if (a.hasImportedLedger !== b.hasImportedLedger) return a.hasImportedLedger ? -1 : 1;
    if (a.statementPayable !== b.statementPayable) return b.statementPayable - a.statementPayable;
    if (a.statementAdvance !== b.statementAdvance) return b.statementAdvance - a.statementAdvance;
    return b.bchBookNetPayable - a.bchBookNetPayable || a.vendorName.localeCompare(b.vendorName);
  });

  const missingLedgerCounterparties = Array.from(missingCounterpartyMap.values()).sort(
    (a, b) => b.totalAmount - a.totalAmount
  );

  const debitCategoryBreakdown = Array.from(debitCatMap.values()).sort((a, b) => b.amount - a.amount);
  const creditCategoryBreakdown = Array.from(creditCatMap.values()).sort((a, b) => b.amount - a.amount);
  const duplicateBlockedTotal = duplicateBlockedDebitsCount + duplicateBlockedCreditsCount;
  const uniqueTransactionsTotal = uniqueCategorizedDebitsCount + uniqueCategorizedCreditsCount;
  const flaggedManualItems = allUnrecordedBankPayments.filter((u) => u.manualVerificationFlag);
  const flaggedManualVerifyCount = flaggedManualItems.length;
  const flaggedManualVerifyAmount = round2(
    flaggedManualItems.reduce((s, u) => s + u.amount, 0)
  );
  const standardUnrecordedBankCount = unrecordedBankTxnsCount - flaggedManualVerifyCount;
  const standardUnrecordedBankAmount = round2(unrecordedBankAmount - flaggedManualVerifyAmount);

  return {
    asOfIso: new Date().toISOString(),
    ledgerVerificationStatus: "UNVERIFIED_PENDING_RECONCILIATION",
    totals: {
      activeVendorsCount: vendors.length,
      ledgerVendorsCount,
      payableVendorsCount,
      payableVendorsAmount,
      settledVendorsCount,
      advanceVendorsCount,
      advanceVendorsAmount,
      netLedgerClosing,
      claimedLedgerClosing,
      brokenSheetsCount,
      brokenSheetsNetDiff,
      intraSheetDuplicatesCount,
      intraSheetDuplicatesAmount,
      verifiedPayableTotal,
      unverifiedBooksTotal,
      recordedAdvancesTotal,
      rawTransactionsTotal,
      duplicateBlockedTotal,
      duplicateBlockedDebitsCount,
      duplicateBlockedCreditsCount,
      uniqueTransactionsTotal,
      uniqueCategorizedDebitsCount,
      uniqueCategorizedDebitsAmount,
      uniqueCategorizedCreditsCount,
      uniqueCategorizedCreditsAmount,
      suggestedBankCount,
      suggestedBankAmount,
      bchSuggestedCount,
      bchSuggestedAmount,
      bccSuggestedCount,
      bccSuggestedAmount,
      unrecordedBankVendorsCount,
      unrecordedBankTxnsCount,
      unrecordedBankAmount,
      standardUnrecordedBankCount,
      standardUnrecordedBankAmount,
      flaggedManualVerifyCount,
      flaggedManualVerifyAmount,
      bchUnrecordedBankCount,
      bchUnrecordedBankAmount,
      bccUnrecordedBankCount,
      bccUnrecordedBankAmount,
      varianceMatchedBankCount,
      varianceMatchedBankAmount,
      suspenseAndDrawingsCount,
      suspenseAndDrawingsAmount,
      unmatchedDebitsCount,
      unmatchedDebitsAmount,
    },
    entitySummary,
    debitCategoryBreakdown,
    creditCategoryBreakdown,
    vendors: rows,
    unrecordedBankPayments: allUnrecordedBankPayments.sort((a, b) => b.amount - a.amount),
    varianceMatchedBankPayments: allVarianceMatchedBankPayments.sort((a, b) => b.amount - a.amount),
    missingLedgerCounterparties,
  };
}

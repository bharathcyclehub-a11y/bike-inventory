export const dynamic = "force-dynamic";

import crypto from "crypto";
import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireAnyFeature, AuthError } from "@/lib/auth-helpers";
import { createLogger } from "@/lib/logger";
import { runAi, toAiErrorResponse, aiErrorKind } from "@/lib/ai";
import { parseTabularBankStatement } from "@/lib/bank-statement-parser";
import { computeEffectiveBillBalance, normalizeInvoiceKey, round2 } from "@/lib/accounts/payables-engine";
import { resolveBankEntity } from "@/lib/accounts/entity-scope";
import { detectManualVerificationVendorPayment } from "@/lib/accounts/vendor-reconciliation";

const log = createLogger("bank-statements");

const BANK_VENDOR_ALIASES: Array<[string, string[]]> = [
  ["EMOTORAD", ["INKODOP", "EMOTORAD", "[TAG: INK]"]],
  ["HERO", ["HEROCYCLES", "HERO CYCLE", "[TAG: HERO]"]],
  ["HORNBACK", ["HRONBACK", "HORNBACK", "[TAG: HORN]"]],
  ["ALPHAVECTOR", ["ALPHAVECTOR", "NINETY ONE", "[TAG: ALPHA]"]],
  ["EXELMOTO", ["EXCELMOTO", "EXELMOTO"]],
  ["CULTSPORT", ["CULTSPORT", "CULTGEAR", "[TAG: CULT]"]],
  ["TUBE INVESTMENTS", ["TUBE INVESTMENTS", "TICYCLES", "TI CYCLES"]],
  ["GULSHAN", ["GULSHAN", "GULASHNA"]],
  ["STRYDER", ["STRYDER"]],
  ["UNISTAR", ["UNISTAR"]],
  ["SHIMANO", ["SHIMANO", "SHIMANI"]],
  ["RALSON", ["RALSON"]],
  ["FARHAN", ["FARHAN TEXTILES"]],
  ["LUCIFER", ["LUCIFER BIKES", "LUCIFIRE"]],
  ["EOX", ["EOX ELECTRIC", "EOXELECTRIC", "EOXESCOOTER", "[TAG: EOX]"]],
  ["TRINITY", ["TRINITY CYCLES"]],
  ["NAREN", ["NAREN INTERNATIONAL", "NAREN INT", "[TAG: NAREN]"]],
  ["NP GREEN", ["NP GREEN", "NPGREENEV", "PAYMENTGREENEV", "[TAG: GREEN EV]"]],
  ["RASHI", ["RASHI DISTRIBUTORS", "/RASHI/", "[TAG: RASHI]"]],
  ["S S P", ["S S P ENTERPRISES", "SANJAYRGS@", "[TAG: SSP]"]],
  ["SRI SAI", ["SRI SAI MARKETING", "SRI SAI MARKTING"]],
  ["AOKI", ["AOKI MOBILITY"]],
  ["FIRE FOX", ["FIRE FOX", "FIREFOX"]],
  ["LITTLE RIDES", ["LITTLE RIDES"]],
  ["GURU MAHIMA", ["GURU MAHIMA"]],
  ["DHANUSHREE", ["DHANUSHREE"]],
];

export function computeBankTxnFingerprint(opts: {
  bank: string;
  date: string;
  type: "CREDIT" | "DEBIT";
  amount: number;
  reference: string | null | undefined;
  description: string;
  balance: number | null | undefined;
}): string {
  // Normalize leading zeros on numeric UTR/Chq refs so "0000992783171406" (.xls) == "992783171406" (.xlsx)!
  const normRef = String(opts.reference || "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, "")
    .replace(/^0+(?=\d)/, "");
  // Strip any trailing `[Tag: ...]` or `[TxnID: ...]` before hashing so cross-file statements with/without user tags match 100%!
  const cleanBankDesc = String(opts.description || "")
    .replace(/\s*\[(?:Tag|TxnID):[^\]]*\]/gi, "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, " ")
    .slice(0, 80);
  const balPart =
    opts.balance !== null && opts.balance !== undefined
      ? round2(opts.balance).toFixed(2)
      : "NOBAL";
  const raw = `${opts.bank.trim().toUpperCase()}|${opts.date.slice(0, 10)}|${opts.type}|${round2(opts.amount).toFixed(2)}|${normRef || cleanBankDesc}|${balPart}`;
  return crypto.createHash("sha256").update(raw).digest("hex").slice(0, 32);
}

// GET — List uploaded statements
export async function GET() {
  try {
    await requireAnyFeature([
      { module: "bank_reconciliation", action: "view" },
      { module: "bills", action: "view" },
    ]);

    const statements = await prisma.bankStatement.findMany({
      orderBy: { createdAt: "desc" },
      take: 30,
      include: { uploadedBy: { select: { name: true } } },
    });

    return successResponse(
      statements.map((s) => {
        const ent = resolveBankEntity(s.bank);
        return {
          ...s,
          legalEntity: ent.code,
          legalEntityLabel: ent.shortLabel,
          legalEntityName: ent.legalName,
        };
      })
    );
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed to fetch statements", 500);
  }
}

// POST — Upload and parse a bank statement with deterministic duplicate detection & deterministic matching first
export async function POST(req: NextRequest) {
  try {
    const user = await requireAnyFeature([
      { module: "bank_reconciliation", action: "create" },
      { module: "bills", action: "create" },
    ]);
    const userId = user.id;

    const formData = await req.formData();
    const file = formData.get("file") as File | null;
    const bank = (formData.get("bank") as string) || "HDFC Hub";

    if (!file) return errorResponse("No file uploaded", 400);

    const rawArrayBuffer = await file.arrayBuffer();
    const rawBuffer = Buffer.from(rawArrayBuffer);
    const fileHash = crypto.createHash("sha256").update(rawBuffer).digest("hex");

    const existingSameFile = await prisma.bankStatement.findFirst({
      where: { fileHash, bank },
      select: { id: true, fileName: true, createdAt: true },
    });
    if (existingSameFile) {
      return errorResponse(
        `Duplicate bank statement blocked: "${file.name}" matches an already uploaded ${bank} statement (${existingSameFile.fileName}).`,
        409
      );
    }

    let text = "";
    const fileName = file.name.toLowerCase();
    const XLSX = await import("xlsx");
    let workbook: import("xlsx").WorkBook | null = null;

    if (fileName.endsWith(".xls") || fileName.endsWith(".xlsx")) {
      workbook = XLSX.read(rawArrayBuffer, { type: "array" });
      const sheetName = workbook.SheetNames[0];
      if (sheetName && workbook.Sheets[sheetName]) {
        text = XLSX.utils.sheet_to_csv(workbook.Sheets[sheetName]);
      }
    } else {
      text = rawBuffer.toString("utf8");
      try {
        workbook = XLSX.read(text, { type: "string" });
      } catch {
        workbook = null;
      }
    }

    if (!text || text.trim().length < 20) {
      return errorResponse(
        `File appears empty or unreadable (${text?.length || 0} chars). Ensure it is a valid CSV/XLS bank statement.`,
        400
      );
    }

    const filePreview = text.split("\n").slice(0, 10).join("\n");
    const fileStats = {
      name: file.name,
      size: `${Math.round(file.size / 1024)}KB`,
      lines: text.split("\n").length,
      chars: text.length,
    };

    let transactions: Array<{
      date: string;
      rawBankDescription?: string;
      description: string;
      userTag?: string | null;
      reference: string;
      amount: number;
      type: "CREDIT" | "DEBIT";
      balance: number | null;
    }> = [];
    let impliedOpeningBalance: number | null = null;
    let closingBalance: number | null = null;
    let computedClosingBalance: number | null = null;
    let balanceVariance: number | null = null;
    let responseText = "";

    if (workbook) {
      const tabularResult = parseTabularBankStatement(workbook);
      if (tabularResult && tabularResult.transactions.length > 0) {
        transactions = tabularResult.transactions;
        impliedOpeningBalance = tabularResult.impliedOpeningBalance;
        closingBalance = tabularResult.closingBalance;
        computedClosingBalance = tabularResult.computedClosingBalance;
        balanceVariance = tabularResult.balanceVariance;
        log.info("statement parsed via deterministic parser", {
          file: file.name,
          bank,
          transactions: transactions.length,
          impliedOpeningBalance,
          closingBalance,
          balanceVariance,
        });
      }
    }

    if (transactions.length === 0) {
      log.info("tabular parser did not match; falling back to AI parse", { file: file.name, bank });
      const promptTemplate = (dataChunk: string) =>
        `Parse the following ${bank} bank statement and return ONLY a JSON array of objects: [{"date":"YYYY-MM-DD","description":"...","reference":"...","amount":123.45,"type":"CREDIT"|"DEBIT","balance":567.89}].\n\n${dataChunk}`;
      const lines = text.split("\n");
      const CHUNK_LINES = 50;
      const chunks: string[] = [];
      if (lines.length <= CHUNK_LINES) {
        chunks.push(text.slice(0, 50000));
      } else {
        const headerContext = lines.slice(0, 5).join("\n");
        for (let i = 0; i < lines.length; i += CHUNK_LINES) {
          chunks.push(`${headerContext}\n${lines.slice(i, i + CHUNK_LINES).join("\n")}`);
        }
      }

      try {
        for (let idx = 0; idx < chunks.length; idx++) {
          const parseResult = await runAi({
            purpose: "bank.statement_parse",
            prompt: promptTemplate(chunks[idx]),
            maxTokens: 16384,
            json: true,
          });
          responseText = parseResult.text;
          if (Array.isArray(parseResult.json)) {
            transactions.push(...(parseResult.json as typeof transactions));
          }
        }
      } catch (error) {
        const aiRes = toAiErrorResponse(error);
        if (!aiRes) throw error;
        log.error("statement parse failed at AI step", {
          file: file.name,
          status: aiRes.status,
          kind: aiErrorKind(error),
        });
        const diag = { step: "ai_call", fileStats, filePreview };
        return Response.json(
          { success: false, error: "AI parsing failed", diagnostics: diag, data: { diagnostics: diag } },
          { status: aiRes.status }
        );
      }
    }

    if (transactions.length === 0) {
      const diag = {
        step: "no_transactions",
        fileStats,
        filePreview,
        aiResponse: responseText.slice(0, 500),
      };
      return Response.json(
        {
          success: false,
          error: "No transactions found in the uploaded file.",
          diagnostics: diag,
          data: { diagnostics: diag },
        },
        { status: 400 }
      );
    }

    // Cross-upload & intra-file duplicate transaction fingerprint detection (hashes pure bank fields!)
    const withFingerprints = transactions.map((t) => ({
      ...t,
      fingerprint: computeBankTxnFingerprint({
        bank,
        date: t.date,
        type: t.type,
        amount: t.amount,
        reference: t.reference,
        description: t.rawBankDescription || t.description,
        balance: t.balance,
      }),
    }));

    // Batch fingerprint lookup in chunks of 1000 to avoid Postgres bind parameter limits
    const allFps = Array.from(new Set(withFingerprints.map((t) => t.fingerprint)));
    const existingFingerprints = new Set<string>();
    for (let i = 0; i < allFps.length; i += 1000) {
      const slice = allFps.slice(i, i + 1000);
      const found = await prisma.bankTransaction.findMany({
        where: { fingerprint: { in: slice } },
        select: { fingerprint: true },
      });
      for (const r of found) {
        if (r.fingerprint) existingFingerprints.add(r.fingerprint);
      }
    }

    const [vendors, pendingBills, existingPayments, statementLedgerPayments] = await Promise.all([
      prisma.vendor.findMany({
        where: { isActive: true },
        select: { id: true, name: true, code: true },
      }),
      prisma.vendorBill.findMany({
        where: { status: { in: ["PENDING", "PARTIALLY_PAID", "OVERDUE"] } },
        select: {
          id: true,
          billNo: true,
          amount: true,
          paidAmount: true,
          creditApplied: true,
          returnApplied: true,
          status: true,
          vendorId: true,
          vendor: { select: { id: true, name: true } },
        },
      }),
      prisma.vendorPayment.findMany({
        where: { reversedAt: null, referenceNo: { not: null } },
        select: { id: true, vendorId: true, billId: true, referenceNo: true, amount: true },
      }),
      prisma.brandLedgerEntry.findMany({
        where: { direction: -1, ref: { not: null } },
        select: { vendorId: true, ref: true, amount: true, entryDate: true },
      }),
    ]);

    // Index imported BrandLedgerEntry payment refs (e.g. ICICI Tran.Id S31195455 or Dhanlaxmi DLXBH00017374545) for O(1) deterministic matching!
    const ledgerPayByRef = new Map<string, Array<{ vendorId: string; amount: number; entryDate: Date }>>();
    for (const lp of statementLedgerPayments) {
      const key = normalizeInvoiceKey(lp.ref);
      if (!key || key === "ICICI" || key === "HDFC" || key === "PAYMENT") continue;
      const arr = ledgerPayByRef.get(key) || [];
      arr.push({ vendorId: lp.vendorId, amount: lp.amount, entryDate: lp.entryDate });
      ledgerPayByRef.set(key, arr);
    }

    const GENERIC_VENDOR_WORDS = new Set([
      "PRIVATE",
      "PVT",
      "LIMITED",
      "LTD",
      "LMT",
      "INDIA",
      "COMPANY",
      "CYCLE",
      "CYCLES",
      "MOBILITY",
      "TECHNOLOGIES",
      "TECHNOLOGY",
      "ENTERPRISE",
      "ENTERPRISES",
      "TRADING",
      "TRADERS",
      "ELECTRIC",
      "ELECTRICAL",
      "ELECTRICALS",
      "SOLUTIONS",
      "SOLUTION",
      "TEXTILES",
      "MARKETING",
      "MARKTING",
      "DISTRIBUTORS",
      "INTERNATIONAL",
      "HOBBY",
      "CENTER",
      "CENTRE",
      "STUDIO",
      "AGRO",
      "UDYOG",
      "MOTORS",
      "VEHICLES",
      "BIKES",
      "DIGITAL",
      "SPORTS",
      "HARDWARE",
      "INDUSTRIES",
    ]);

    const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const hasWordToken = (haystack: string, tok: string) =>
      new RegExp(`\\b${escapeRegex(tok)}\\b`).test(haystack);

    const hasExplicitNonVendorTag = (tagUpper: string, upperDesc: string) =>
      tagUpper.includes("DRAWING") ||
      tagUpper.includes("SUSPENSE") ||
      tagUpper.includes("ELETRIC") ||
      tagUpper.includes("ELECTRIC") ||
      tagUpper.includes("UTILITY") ||
      tagUpper.includes("OFFICE EXP") ||
      tagUpper.includes("BANK CHARG") ||
      tagUpper.includes("BANK -CHARG") ||
      tagUpper === "GST" ||
      tagUpper === "TDS" ||
      tagUpper === "SSR" ||
      upperDesc.includes("PPAUTOPAYELECTRICITY");

    const resolveVendorFromDescription = (upperDesc: string, tagUpper: string) => {
      if (hasExplicitNonVendorTag(tagUpper, upperDesc)) return null;

      // 1. Check explicit alias rules first (e.g. INKODOP / [TAG: INK] -> EMotorad, HRONBACK / [TAG: HORN] -> Hornback)
      for (const [canonical, triggers] of BANK_VENDOR_ALIASES) {
        if (triggers.some((tr) => upperDesc.includes(tr))) {
          const hit = vendors.find((v) => {
            const vu = v.name.toUpperCase();
            return vu.includes(canonical) || triggers.some((tr) => !tr.startsWith("[") && vu.includes(tr));
          });
          if (hit) return hit;
        }
      }
      // 2. Word-boundary token match against active vendors, excluding generic industry nouns as sole triggers
      return (
        vendors.find((v) => {
          const rawTokens = v.name
            .toUpperCase()
            .replace(/[^A-Z0-9\s]/g, " ")
            .trim()
            .split(/\s+/)
            .filter(Boolean);
          const distinctive = rawTokens.filter(
            (tok) => tok.length >= 3 && !GENERIC_VENDOR_WORDS.has(tok)
          );
          if (distinctive.length === 0) return false;
          if (distinctive.length === 1) {
            const only = distinctive[0];
            if (only.length < 4) return false;
            return hasWordToken(upperDesc, only);
          }
          return distinctive.slice(0, 2).every((tok) => hasWordToken(upperDesc, tok));
        }) || null
      );
    };

    const seenInSameFile = new Set<string>();
    let suggestedCount = 0;
    let flaggedCount = 0;
    let duplicateCount = 0;
    const categoryBreakdown: Record<string, { count: number; amount: number }> = {};
    const addCat = (cat: string, amt: number) => {
      const cur = categoryBreakdown[cat] || { count: 0, amount: 0 };
      cur.count++;
      cur.amount = round2(cur.amount + amt);
      categoryBreakdown[cat] = cur;
    };

    // Deterministic matching & classification pass (NEVER auto-approves uncertain matches as MATCHED!)
    const preparedRows = withFingerprints.map((t) => {
      const isCrossDup = existingFingerprints.has(t.fingerprint);
      const isIntraDup = seenInSameFile.has(t.fingerprint);
      seenInSameFile.add(t.fingerprint);

      if (isCrossDup || isIntraDup) {
        duplicateCount++;
        flaggedCount++;
        addCat("DUPLICATE", t.amount);
        return {
          date: new Date(t.date),
          description: t.description,
          reference: t.reference || null,
          fingerprint: t.fingerprint,
          amount: round2(t.amount),
          type: t.type,
          balance: t.balance,
          matchStatus: "DUPLICATE" as const,
          flagReason: isCrossDup
            ? "Cross-statement duplicate: identical transaction already imported in an earlier statement"
            : "Intra-statement duplicate: identical transaction row repeated inside this Excel file",
          suggestedVendorId: null,
          suggestedBillId: null,
          suggestedCategory: "DUPLICATE",
          confidence: 1,
        };
      }

      const upperDesc = `${t.description} ${t.reference || ""}`.toUpperCase();
      const tagUpper = String(t.userTag || "").trim().toUpperCase();

      // 0. Internal Inter-Bank / Inter-Entity Contra Transfers (BCH Hub <-> BCC Centre / ICICI <-> HDFC <-> Dhanlaxmi)
      const isContraTransfer =
        upperDesc.includes("BHARATH CYCLE HUB") ||
        upperDesc.includes("BHARATH CYCLE CENTRE") ||
        upperDesc.includes("BHARAT CYCLE") ||
        upperDesc.includes("469905000037") ||
        upperDesc.includes("50200078092592") ||
        upperDesc.includes("022805300001214") ||
        tagUpper === "CENTER" ||
        tagUpper === "CENTRE" ||
        tagUpper === "CONTRA";

      if (isContraTransfer) {
        flaggedCount++;
        addCat("INTERNAL_TRANSFER", t.amount);
        return {
          date: new Date(t.date),
          description: t.description,
          reference: t.reference || null,
          fingerprint: t.fingerprint,
          amount: round2(t.amount),
          type: t.type,
          balance: t.balance,
          matchStatus: "REQUIRES_REVIEW" as const,
          flagReason:
            "Internal inter-account / inter-entity transfer (BCH ↔ BCC contra) — verify contra entry; do not post as expense or revenue",
          suggestedVendorId: null,
          suggestedBillId: null,
          suggestedCategory: "INTERNAL_TRANSFER",
          confidence: 0.97,
        };
      }

      // CREDIT lines: Customer POS Settlements, Bajaj Finance Disbursals, Razorpay, UPI Sales
      if (t.type === "CREDIT") {
        const isPosOrSales =
          upperDesc.includes("MESPOS_SET") ||
          upperDesc.includes("ICICIPOS_SET") ||
          upperDesc.includes("RAZORPAY") ||
          upperDesc.includes("BAJAJ FINANCE") ||
          upperDesc.includes("PINELABS") ||
          upperDesc.includes("UPI TXN") ||
          upperDesc.includes("UPI-") ||
          upperDesc.includes("UPI/") ||
          tagUpper.includes("SALES") ||
          tagUpper.includes("BAJAJ");

        const cat = isPosOrSales ? "CUSTOMER_RECEIPT" : "OTHER_CREDIT";
        addCat(cat, t.amount);
        return {
          date: new Date(t.date),
          description: t.description,
          reference: t.reference || null,
          fingerprint: t.fingerprint,
          amount: round2(t.amount),
          type: t.type,
          balance: t.balance,
          matchStatus: "UNMATCHED" as const,
          flagReason: null,
          suggestedVendorId: null,
          suggestedBillId: null,
          suggestedCategory: cat,
          confidence: isPosOrSales ? 0.92 : null,
        };
      }

      // DEBIT lines:
      // 1. Deterministic UTR / payment reference check against already-recorded BCH VendorPayments
      const refClean = (t.reference || "").trim().toUpperCase();
      if (refClean.length >= 6) {
        const alreadyRecorded = existingPayments.find(
          (p) =>
            p.referenceNo &&
            p.referenceNo.trim().toUpperCase() === refClean &&
            Math.abs(p.amount - t.amount) <= 1
        );
        if (alreadyRecorded) {
          flaggedCount++;
          addCat("VENDOR_PAYMENT", t.amount);
          return {
            date: new Date(t.date),
            description: t.description,
            reference: t.reference || null,
            fingerprint: t.fingerprint,
            amount: round2(t.amount),
            type: t.type,
            balance: t.balance,
            matchStatus: "REQUIRES_REVIEW" as const,
            flagReason: `UTR ${refClean} matches an already-recorded VendorPayment — verify before posting`,
            suggestedVendorId: alreadyRecorded.vendorId,
            suggestedBillId: alreadyRecorded.billId,
            suggestedCategory: "VENDOR_PAYMENT",
            confidence: 0.99,
          };
        }
      }

      // 2. Deterministic UTR / Tran.Id match against imported Supplier Ledger Statements (`BrandLedgerEntry`)!
      const refNorm = normalizeInvoiceKey(t.reference);
      const ledgerMatches =
        refNorm && ledgerPayByRef.has(refNorm)
          ? (ledgerPayByRef.get(refNorm) || []).filter((lp) => Math.abs(lp.amount - t.amount) <= 2)
          : [];

      const matchedVendor =
        ledgerMatches.length === 1
          ? vendors.find((v) => v.id === ledgerMatches[0].vendorId) || resolveVendorFromDescription(upperDesc, tagUpper)
          : resolveVendorFromDescription(upperDesc, tagUpper);

      if (matchedVendor) {
        const vBills = pendingBills.filter((b) => b.vendorId === matchedVendor.id);
        const exactBills = vBills.filter(
          (b) => Math.abs(computeEffectiveBillBalance(b) - t.amount) <= 1.0
        );
        suggestedCount++;
        addCat("VENDOR_PAYMENT", t.amount);

        if (exactBills.length === 1) {
          return {
            date: new Date(t.date),
            description: t.description,
            reference: t.reference || null,
            fingerprint: t.fingerprint,
            amount: round2(t.amount),
            type: t.type,
            balance: t.balance,
            matchStatus: "SUGGESTED_MATCH" as const,
            flagReason:
              ledgerMatches.length === 1
                ? `Verified in uploaded Vendor Ledger (Ref ${t.reference}) & matches open Bill ${exactBills[0].billNo}`
                : null,
            suggestedVendorId: matchedVendor.id,
            suggestedBillId: exactBills[0].id,
            suggestedCategory: "VENDOR_PAYMENT",
            confidence: ledgerMatches.length === 1 ? 0.99 : 0.96,
          };
        }

        const manualCheck = detectManualVerificationVendorPayment(
          t.description,
          round2(t.amount),
          matchedVendor.name
        );
        if (manualCheck.flag) flaggedCount++;

        return {
          date: new Date(t.date),
          description: t.description,
          reference: t.reference || null,
          fingerprint: t.fingerprint,
          amount: round2(t.amount),
          type: t.type,
          balance: t.balance,
          matchStatus:
            manualCheck.flag || exactBills.length > 1
              ? ("REQUIRES_REVIEW" as const)
              : ("SUGGESTED_MATCH" as const),
          flagReason: manualCheck.flag
            ? manualCheck.reason
            : exactBills.length > 1
              ? `${exactBills.length} open bills for ${matchedVendor.name} share amount ₹${t.amount.toLocaleString("en-IN")} — pick exact bill`
              : ledgerMatches.length === 1
                ? `Matches payment Ref ${t.reference} in ${matchedVendor.name}'s uploaded ledger${vBills.length === 0 ? " (no open bill in BCH Ops yet — advance or unimported bill)" : ""}`
                : vBills.length === 0
                  ? `No open bill in BCH Ops for ${matchedVendor.name} — verify vendor bill sync or record as Vendor Advance`
                  : null,
          suggestedVendorId: matchedVendor.id,
          suggestedBillId: null,
          suggestedCategory: "VENDOR_PAYMENT",
          confidence: manualCheck.flag ? 0.55 : ledgerMatches.length === 1 ? 0.97 : 0.86,
        };
      }

      // 3. Deterministic Statutory, Reversal, Operational Expense, Charge & Drawings Classification (never auto-posted!)
      let suggestedCat: string | null = null;
      let flagMsg: string | null = null;
      let status: "UNMATCHED" | "REQUIRES_REVIEW" = "UNMATCHED";

      if (
        tagUpper === "GST" ||
        tagUpper === "TDS" ||
        tagUpper.includes("GST PAY") ||
        /\b(GSTPAYPG|GST\s*PAYMENT|GST\s*PAYEMNT|DTAX)\b/.test(upperDesc)
      ) {
        suggestedCat = "STATUTORY_TAX_GST_TDS";
        status = "REQUIRES_REVIEW";
        flagMsg = "Statutory GST / TDS government challan payment — reconcile against GSTR-3B / Form 26Q; do not book as store expense";
        flaggedCount++;
      } else if (
        tagUpper === "RVSL" ||
        tagUpper === "RSVL" ||
        tagUpper.includes("SALESRETURN") ||
        tagUpper.includes("SALES RETURN") ||
        /\b(FT\-REV|REFUNDBAJA)\b/.test(upperDesc) ||
        /\-REFUND\b/.test(upperDesc)
      ) {
        suggestedCat = "POS_REVERSAL_OR_REFUND";
        status = "REQUIRES_REVIEW";
        flagMsg = "POS settlement reversal or customer refund — verify against sales return / POS settlement batch";
        flaggedCount++;
      } else if (
        tagUpper.includes("SALARY") ||
        tagUpper.includes("WAGE") ||
        tagUpper.includes("INCENT") ||
        /\b(SALARY|WAGES|STAFF\s*ADV)\b/.test(upperDesc)
      ) {
        suggestedCat = "EXPENSE_SALARY";
      } else if (
        tagUpper.includes("BANK CHARG") ||
        tagUpper.includes("BANK -CHARG") ||
        /\b(EDC\s*RENTAL|SOUND\s*BOX\s*RENTAL|CONSOLIDATED\s*CHARGES|IMPS\s*CHG|NEFT\s*CHG|POS\s*CHG|MIN\s*BAL|SMS\s*CHG|SMS\s*CHARGES|MDR\s*CHGS|BANK\s*CHARG)\b/.test(
          upperDesc
        )
      ) {
        suggestedCat = "EXPENSE_BANK_CHARGES";
      } else if (
        tagUpper.includes("TRANSPORT") ||
        tagUpper.includes("DELIVERY") ||
        /\b(VRLLOLTD|VRL\s*LOGISTICS|PORTER|DELHIVERY|BLUE\s*DART|GATI|TRANSPORT|FREIGHT)\b/.test(upperDesc)
      ) {
        suggestedCat = "EXPENSE_DELIVERY";
      } else if (
        tagUpper.includes("RENT") ||
        /\b(SHOP\s*RENT|GODOWN\s*RENT|RENTAL)\b/.test(upperDesc) ||
        /\-RENT\b/.test(upperDesc)
      ) {
        suggestedCat = "EXPENSE_RENT";
      } else if (
        tagUpper.includes("UTILITY") ||
        tagUpper.includes("ELEC") ||
        tagUpper.includes("ELETRIC") ||
        /\b(BESCOM|BWSSB|AIRTEL|JIO|ACT\s*FIBERNET|BROADBAND|ELECTRICITY|BANGALORE\s*ELECTRI)\b/.test(upperDesc)
      ) {
        suggestedCat = "EXPENSE_UTILITY";
      } else if (
        tagUpper.includes("PROMOTION") ||
        tagUpper.includes("FOOD") ||
        tagUpper.includes("PATTY-CASH") ||
        tagUpper.includes("PETTY") ||
        tagUpper.includes("OFFICE EXP") ||
        tagUpper.includes("HALWA") ||
        /\b(FACEBK|FACEBOOK|GOOGLE\s*ADS|META\s*PLATFORMS|CREATOR\s*PAYOUT|CREATOR\s*PAYMENT|OPENAI\s*LLC)\b/.test(
          upperDesc
        )
      ) {
        suggestedCat = "EXPENSE_OTHER";
      } else if (
        tagUpper.includes("DRAWING") ||
        tagUpper.includes("SUSPENSE") ||
        /\b(SWIGGY|ZOMATO|DRAWINGS|REFUNDT)\b/.test(upperDesc)
      ) {
        suggestedCat = "OWNER_DRAWINGS_OR_SUSPENSE";
        status = "REQUIRES_REVIEW";
        flagMsg = tagUpper.includes("SUSPENSE")
          ? "Tagged SUSPENSE in bank sheet — verify supporting voucher before posting"
          : "Tagged Owner Drawings / personal spend — do not book as store P&L expense without approval";
        flaggedCount++;
      }

      addCat(suggestedCat || "UNMATCHED_DEBIT", t.amount);
      return {
        date: new Date(t.date),
        description: t.description,
        reference: t.reference || null,
        fingerprint: t.fingerprint,
        amount: round2(t.amount),
        type: t.type,
        balance: t.balance,
        matchStatus: status,
        flagReason: flagMsg,
        suggestedVendorId: null,
        suggestedBillId: null,
        suggestedCategory: suggestedCat,
        confidence: suggestedCat ? 0.8 : null,
      };
    });

    // Exclude DUPLICATE rows from effective statement totals check while reporting both raw & unique totals
    const totalCredits = round2(
      withFingerprints.filter((t) => t.type === "CREDIT").reduce((s, t) => s + t.amount, 0)
    );
    const totalDebits = round2(
      withFingerprints.filter((t) => t.type === "DEBIT").reduce((s, t) => s + t.amount, 0)
    );
    const uniqueCredits = round2(
      preparedRows
        .filter((t) => t.type === "CREDIT" && t.matchStatus !== "DUPLICATE")
        .reduce((s, t) => s + t.amount, 0)
    );
    const uniqueDebits = round2(
      preparedRows
        .filter((t) => t.type === "DEBIT" && t.matchStatus !== "DUPLICATE")
        .reduce((s, t) => s + t.amount, 0)
    );
    // Compute intra-file deduplicated closing balance (excludes intra-statement copy-paste duplicates, keeps cross-statement rows so partial window exports still reconcile to their own closing balance)
    const nonIntraDupCr = round2(
      preparedRows
        .filter(
          (t) =>
            t.type === "CREDIT" &&
            !(t.matchStatus === "DUPLICATE" && t.flagReason?.startsWith("Intra-statement"))
        )
        .reduce((s, t) => s + t.amount, 0)
    );
    const nonIntraDupDr = round2(
      preparedRows
        .filter(
          (t) =>
            t.type === "DEBIT" &&
            !(t.matchStatus === "DUPLICATE" && t.flagReason?.startsWith("Intra-statement"))
        )
        .reduce((s, t) => s + t.amount, 0)
    );
    const deduplicatedClosingBalance =
      impliedOpeningBalance !== null
        ? round2(impliedOpeningBalance + nonIntraDupCr - nonIntraDupDr)
        : null;
    const deduplicatedBalanceVariance =
      closingBalance !== null && deduplicatedClosingBalance !== null
        ? round2(closingBalance - deduplicatedClosingBalance)
        : null;
    const entityInfo = resolveBankEntity(bank);

    const dates = withFingerprints.map((t) => new Date(t.date)).filter((d) => !isNaN(d.getTime()));
    const fromDate = dates.length > 0 ? new Date(Math.min(...dates.map((d) => d.getTime()))) : undefined;
    const toDate = dates.length > 0 ? new Date(Math.max(...dates.map((d) => d.getTime()))) : undefined;

    // Fast bulk insert via createMany (handles 2,500+ rows in < 200ms over TCP!)
    const statement = await prisma.$transaction(
      async (tx) => {
        const created = await tx.bankStatement.create({
          data: {
            bank,
            fileName: file.name,
            fileHash,
            fromDate,
            toDate,
            totalCredits,
            totalDebits,
            txnCount: preparedRows.length,
            matchedCount: 0, // Zero auto-approved! Only confirmed transactions become MATCHED.
            flaggedCount,
            uploadedById: userId,
          },
        });
        await tx.bankTransaction.createMany({
          data: preparedRows.map((r) => ({
            ...r,
            statementId: created.id,
          })),
        });
        return created;
      },
      { timeout: 60_000 }
    );

    return successResponse({
      id: statement.id,
      legalEntity: entityInfo.code,
      legalEntityLabel: entityInfo.shortLabel,
      legalEntityName: entityInfo.legalName,
      txnCount: preparedRows.length,
      matchedCount: 0,
      suggestedCount,
      duplicateCount,
      flaggedCount,
      totalCredits,
      totalDebits,
      uniqueCredits,
      uniqueDebits,
      impliedOpeningBalance,
      closingBalance,
      computedClosingBalance,
      balanceVariance,
      deduplicatedClosingBalance,
      deduplicatedBalanceVariance,
      categoryBreakdown,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("bank statement upload failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return errorResponse(error instanceof Error ? error.message : "Failed to process statement", 500);
  }
}

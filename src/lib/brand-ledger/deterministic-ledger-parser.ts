import * as XLSX from "xlsx";
import crypto from "crypto";
import type { LedgerEntryType, PrismaClient } from "@prisma/client";
import { formatExactCellId, normalizeBankAmount, normalizeBankDate } from "@/lib/bank-statement-parser";
import { normalizeInvoiceKey, round2 } from "@/lib/accounts/payables-engine";
import { logActivity } from "@/lib/activity-log";
import { createLogger } from "@/lib/logger";

const log = createLogger("brand-ledger:bulk-import");

// BCH Hub & BCC Centre own GSTINs — never assign these as a supplier's GSTIN!
const OWN_ENTITY_GSTINS = new Set(["29AMVPI3949R1ZQ", "29DDZPS7231C1ZW"]);

// Known legal-name <-> trade-name aliases across BCH/BCC supplier ledgers
const VENDOR_NAME_ALIASES: Array<[string, string[]]> = [
  ["EMOTORAD", ["INKODOP", "INKODOP TECHNOLOGIES", "EMOTORAD MOBILITY"]],
  ["HERO", ["HERO CYCLES", "HERO CYCLE INDIA"]],
  ["ALPHAVECTOR", ["NINETY ONE", "ALPHA INDIA", "ALPHAVECTOR INDIA"]],
  ["TUBE INVESTMENTS", ["TI CYCLES", "BSA HERCULES", "TRACK AND TRAIL"]],
  ["HORNBACK", ["HRONBACK", "HORNBACK E MOBILITY"]],
  ["GULSHAN", ["GULASHNA", "GULSHAN TRADING"]],
  ["CULTSPORT", ["CULTGEAR", "CULT SPORT"]],
  ["SHIMANO", ["SHIMANI", "SHIMANO SOUTH ASIA"]],
  ["LUCIFER", ["LUCIFIRE", "LUCIFER BIKES"]],
  ["LITTLE RIDES", ["LITTELE", "LITTLE RIDES INDIA"]],
  ["NAVEEN TOYS", ["NAVEN TOYS"]],
  ["NP GREEN", ["NP GRREN"]],
  ["NUTMEG", ["NUTMUG"]],
  ["VINSUN", ["VISUN", "VINSUN ENTERPRISES"]],
  ["SHRI TAJ", ["SHRI TEJA", "SHRI TAJ INDUSTRIES"]],
  ["EXELMOTO", ["EXCELMOTO", "EXELMOTO MOBILITY"]],
];

export interface ParsedVendorLedgerRow {
  rowNumber: number;
  entryDate: string; // YYYY-MM-DD
  entryType: LedgerEntryType;
  invoiceOrRefNo: string;
  normalizedRef: string;
  dueDate: string | null;
  debit: number;  // Increases payable to vendor (Purchase Bill / Supplier Debit Note)
  credit: number; // Decreases payable to vendor (Payment / Credit Note / Purchase Return / Buyer Debit Note / Discount)
  paymentRef: string | null;
  notes: string | null;
  isIntraSheetDuplicate?: boolean;
}

export interface ParsedVendorSheetPreview {
  sheetName: string;
  rawVendorName: string;
  rawGstin: string | null;
  financialYear: string;
  matchedVendor: {
    id: string;
    name: string;
    code: string;
    gstin: string | null;
    matchMethod: "GSTIN" | "CODE" | "EXACT_NAME" | "FUZZY_NAME" | "ALIAS";
  } | null;
  openingBalance: number;
  totalDebits: number;
  totalCredits: number;
  declaredClosingBalance: number | null;
  computedClosingBalance: number;
  balanceTiesOut: boolean;
  balanceDelta: number;
  signInvertedInSheet?: boolean;
  rows: Array<
    ParsedVendorLedgerRow & {
      isDuplicateInStatement: boolean;
      matchedBookRecord: { kind: "BILL" | "PAYMENT" | "CREDIT"; id: string; ref: string; amount: number } | null;
      status: "NEW_STATEMENT_ROW" | "MATCHED_EXISTING_BOOK" | "DUPLICATE_ALREADY_IMPORTED" | "UNMATCHED_REVIEW";
    }
  >;
  warnings: string[];
}

function parseSignedAmount(val: unknown): number | null {
  if (val === undefined || val === null || val === "") return null;
  if (typeof val === "number") return isNaN(val) ? null : round2(val);
  let s = String(val).trim();
  if (!s || s === "—" || s === "-") return null;
  s = s.replace(/Rs\.?/gi, "").replace(/[₹$€£\s,\u00a0]/g, "");
  let sign = 1;
  if (/^\(.*\)$/.test(s)) {
    sign = -1;
    s = s.slice(1, -1);
  }
  s = s.replace(/(Cr|Dr)$/i, "");
  const m = s.match(/^[-+]?\d+(?:\.\d+)?$/);
  if (!m) return null;
  return round2(parseFloat(m[0]) * sign);
}

function stripHtmlTags(raw: string): string {
  return raw
    .replace(/<[^>]+>/g, " ")
    .replace(/\r?\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function generateStandardVendorLedgerTemplateBuffer(): Buffer {
  const wb = XLSX.utils.book_new();

  const instructions = [
    ["BCH Ops — Standard Vendor Ledger Bulk Import Template (FY 2026-27)"],
    [""],
    ["Rules:"],
    ["1. One sheet per vendor OR use the 'Vendor Name' and 'GSTIN' columns for multi-vendor CSV/Excel uploads."],
    ["2. Also natively supports BCH multi-tab LEDGER.xlsx workbooks (AMOUNT / PAYMENT / BALANCE) and Zoho Books Vendor Statement sheets."],
    ["3. Debit / Amount = Purchase Bill (increases payable to vendor)."],
    ["4. Credit / Payment = Payment / Credit Note / Purchase Return / Cash Discount (reduces payable to vendor)."],
    ["5. Opening Balance + Total Debits - Total Credits is validated deterministically against Closing Balance before import."],
    ["6. Existing BCH Purchase Bills & Payments are matched automatically and NEVER double-counted as separate liabilities."],
  ];
  const wsInfo = XLSX.utils.aoa_to_sheet(instructions);
  XLSX.utils.book_append_sheet(wb, wsInfo, "Instructions");

  const headers = [
    "Vendor Name",
    "GSTIN",
    "Financial Year",
    "Opening Balance",
    "Date",
    "Entry Type",
    "Invoice / Ref No",
    "Due Date",
    "Debit (Bill / DN)",
    "Credit (Payment / CN / Return)",
    "UTR / Payment Reference",
    "Closing Balance",
    "Notes",
  ];

  const sampleRows = [
    headers,
    [
      "HERO CYCLES",
      "03AAACH4073P1ZH",
      "2026-27",
      320825,
      "2026-04-10",
      "INVOICE",
      "HC/26-27/1001",
      "2026-05-10",
      150000,
      0,
      "",
      "",
      "Sample purchase invoice",
    ],
    [
      "HERO CYCLES",
      "03AAACH4073P1ZH",
      "2026-27",
      "",
      "2026-04-25",
      "PAYMENT",
      "UTR-HDFC-112233",
      "",
      0,
      100000,
      "HDFCR520260425112233",
      "",
      "NEFT partial settlement",
    ],
    [
      "HERO CYCLES",
      "03AAACH4073P1ZH",
      "2026-27",
      "",
      "2026-04-28",
      "CREDIT_NOTE",
      "CN-HC-09",
      "",
      0,
      10000,
      "",
      360825,
      "Cash discount credit note",
    ],
  ];

  const wsTemplate = XLSX.utils.aoa_to_sheet(sampleRows);
  XLSX.utils.book_append_sheet(wb, wsTemplate, "Vendor_Ledger");

  return Buffer.from(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }));
}

function classifyLedgerEntryType(rawType: string, desc: string, debit: number, credit: number): LedgerEntryType {
  const t = `${rawType} ${desc}`.toUpperCase();
  if (
    t.includes("CREDIT NOTE") ||
    t.includes("CREDITNOTE") ||
    t.includes("CREDIT_NOTE") ||
    t.includes("BRAND CREDIT") ||
    t.includes("VENDOR CREDIT") ||
    t.includes("RETURN") ||
    /\bCN[\-\s\/]/.test(t)
  ) {
    return "CREDIT_NOTE";
  }
  // In buyer-maintained spreadsheets (like Srinu's LEDGER.xlsx), "DEBIT NOTE" placed in the PAYMENT/Credit column
  // is a buyer debit note reducing payable to supplier (equivalent to Vendor Credit / Return).
  if (t.includes("DEBIT NOTE") || t.includes("DIBIT NOTE") || t.includes("DEBIT_NOTE") || /\bDN[\-\s\/]/.test(t)) {
    return credit > 0 && debit === 0 ? "CREDIT_NOTE" : "DEBIT_NOTE";
  }
  if (t.includes("DISCOUNT") || t.includes("DISOUNT") || /\bCD\b/.test(t)) {
    return "DISCOUNT";
  }
  if (
    t.includes("PAYMENT") ||
    t.includes("RECEIPT") ||
    t.includes("NEFT") ||
    t.includes("RTGS") ||
    t.includes("IMPS") ||
    t.includes("UPI") ||
    t.includes("ICICI") ||
    t.includes("HDFC") ||
    t.includes("DLXBH")
  ) {
    if (credit > 0 && debit === 0) return "PAYMENT";
  }
  if (t.includes("INVOICE") || t.includes("PURCHASE") || t.includes("BILL")) {
    if (debit > 0 && credit === 0) return "INVOICE";
  }
  if (debit > 0 && credit === 0) return "INVOICE";
  if (credit > 0 && debit === 0) return "PAYMENT";
  return "ADJUSTMENT";
}

function parseTallyXmlToGroups(xmlText: string): Array<{
  sheetName: string;
  vendorName: string;
  gstin: string | null;
  openingBalance: number;
  closingBalance: number | null;
  rows: ParsedVendorLedgerRow[];
  extraWarnings: string[];
}> {
  const groups = new Map<
    string,
    {
      sheetName: string;
      vendorName: string;
      gstin: string | null;
      openingBalance: number;
      closingBalance: number | null;
      rows: ParsedVendorLedgerRow[];
      extraWarnings: string[];
    }
  >();

  const voucherBlocks = xmlText.match(/<VOUCHER\b[\s\S]*?<\/VOUCHER>/gi) || [];
  let rowIdx = 1;
  for (const block of voucherBlocks) {
    const getTag = (tag: string) => {
      const m = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i"));
      return m ? m[1].trim() : "";
    };
    const party = getTag("PARTYLEDGERNAME") || getTag("PARTYNAME") || "Tally Party";
    const gstin = getTag("PARTYGSTIN") || null;
    const rawDate = getTag("DATE");
    const entryDate =
      /^\d{8}$/.test(rawDate)
        ? `${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6, 8)}`
        : normalizeBankDate(rawDate) || new Date().toISOString().slice(0, 10);
    const vchType = getTag("VOUCHERTYPENAME");
    const vchNo = getTag("REFERENCE") || getTag("VOUCHERNUMBER") || `TALLY-${rowIdx}`;
    const narration = getTag("NARRATION");
    const rawAmt = parseFloat(getTag("AMOUNT").replace(/,/g, "")) || 0;
    const absAmt = round2(Math.abs(rawAmt));
    if (absAmt <= 0) continue;

    const upperType = vchType.toUpperCase();
    const debit = upperType.includes("PURCHASE") ? absAmt : 0;
    const credit = debit === 0 ? absAmt : 0;

    const entryType = classifyLedgerEntryType(vchType, narration, debit, credit);
    const g = groups.get(party) || {
      sheetName: "TallyXML",
      vendorName: party,
      gstin,
      openingBalance: 0,
      closingBalance: null,
      rows: [],
      extraWarnings: [],
    };
    g.rows.push({
      rowNumber: rowIdx++,
      entryDate,
      entryType,
      invoiceOrRefNo: vchNo,
      normalizedRef: normalizeInvoiceKey(vchNo),
      dueDate: null,
      debit,
      credit,
      paymentRef: entryType === "PAYMENT" ? vchNo : null,
      notes: narration || null,
    });
    groups.set(party, g);
  }
  return Array.from(groups.values());
}

/**
 * Deterministic multi-vendor Excel / CSV / Tally XML parser & preview builder (0 AI tokens).
 * Supports:
 * - Standard BCH Vendor Ledger Template
 * - Multi-tab manual Excel ledgers (e.g. Srinu's 46-sheet LEDGER.xlsx with AMOUNT / PAYMENT / BALANCE)
 * - Zoho Books Vendor Statement sheets (multi-line A1 header, Account Summary, HTML Details)
 * - TallyPrime XML exports
 */
export async function buildBulkVendorLedgerPreview(
  prisma: PrismaClient,
  files: Array<{ fileName: string; buffer: Buffer }>,
  defaultFy = "2026-27"
): Promise<{
  fileHash: string;
  sourceFormat: "EXCEL" | "CSV" | "TALLY_XML";
  vendors: ParsedVendorSheetPreview[];
}> {
  const hash = crypto.createHash("sha256");
  for (const f of files) hash.update(f.buffer);
  const fileHash = hash.digest("hex");

  const dbVendors = await prisma.vendor.findMany({
    where: { isActive: true },
    select: { id: true, name: true, code: true, gstin: true },
  });

  const normVendorToken = (s: string) =>
    s
      .toUpperCase()
      .replace(/\b(PRIVATE|PVT|LIMITED|LTD|LMT|INDIA|CYCLES?|MOBILITY|TECHNOLOGIES|ENTERPRISES?|TRADING|COMPANY|CO|SOLUTIONS|DISTRIBUTORS?|MARKETING|MARKTING|LUDHIANA)\b/g, "")
      .replace(/[^A-Z0-9]/g, "");

  const matchVendor = (rawName: string, rawGstin: string | null, sheetName?: string) => {
    const cleanGstin = (rawGstin || "").trim().toUpperCase();
    if (cleanGstin.length === 15 && !OWN_ENTITY_GSTINS.has(cleanGstin)) {
      const byGstin = dbVendors.filter((v) => (v.gstin || "").trim().toUpperCase() === cleanGstin);
      if (byGstin.length === 1) {
        return { ...byGstin[0], matchMethod: "GSTIN" as const };
      }
    }
    const cleanName = rawName.trim().toUpperCase();
    if (!cleanName) return null;

    const byCode = dbVendors.find((v) => v.code.toUpperCase() === cleanName);
    if (byCode) return { ...byCode, matchMethod: "CODE" as const };

    const byExact = dbVendors.find((v) => v.name.trim().toUpperCase() === cleanName);
    if (byExact) return { ...byExact, matchMethod: "EXACT_NAME" as const };

    // Known corporate <-> brand alias check (e.g. INKODOP <-> EMotorad)
    const combinedUpper = `${cleanName} ${(sheetName || "").toUpperCase()}`;
    for (const [canonicalKey, synonyms] of VENDOR_NAME_ALIASES) {
      const allTerms = [canonicalKey, ...synonyms];
      if (allTerms.some((term) => combinedUpper.includes(term))) {
        const aliasHits = dbVendors.filter((v) => {
          const vu = v.name.toUpperCase();
          return allTerms.some((term) => vu.includes(term));
        });
        if (aliasHits.length === 1) {
          return { ...aliasHits[0], matchMethod: "ALIAS" as const };
        }
      }
    }

    const targetNorm = normVendorToken(cleanName);
    if (targetNorm.length >= 4) {
      const candidates = dbVendors.filter((v) => {
        const vn = normVendorToken(v.name);
        return vn.length >= 4 && (vn === targetNorm || vn.includes(targetNorm) || targetNorm.includes(vn));
      });
      if (candidates.length === 1) {
        return { ...candidates[0], matchMethod: "FUZZY_NAME" as const };
      }
    }
    return null;
  };

  let sourceFormat: "EXCEL" | "CSV" | "TALLY_XML" = "EXCEL";
  const rawGroups: Array<{
    sheetName: string;
    vendorName: string;
    gstin: string | null;
    fy: string;
    openingBalance: number;
    closingBalance: number | null;
    rows: ParsedVendorLedgerRow[];
    extraWarnings: string[];
    signInvertedInSheet?: boolean;
  }> = [];

  for (const file of files) {
    const lower = file.fileName.toLowerCase();
    if (lower.endsWith(".xml")) {
      sourceFormat = "TALLY_XML";
      const xmlGroups = parseTallyXmlToGroups(file.buffer.toString("utf8"));
      for (const xg of xmlGroups) {
        rawGroups.push({ ...xg, fy: defaultFy });
      }
      continue;
    }
    if (lower.endsWith(".csv")) sourceFormat = "CSV";

    const wb = XLSX.read(file.buffer, { type: "buffer" });
    for (const sheetName of wb.SheetNames) {
      if (sheetName.trim().toLowerCase() === "instructions") continue;
      const sheet = wb.Sheets[sheetName];
      if (!sheet) continue;

      const aoa = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false, defval: "" }) as unknown[][];
      const rawAoa = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: "" }) as unknown[][];
      if (aoa.length < 2) continue;

      let headerIdx = -1;
      let metaVendorName = "";
      let metaGstin: string | null = null;
      let summaryOpen: number | null = null;
      let summaryClose: number | null = null;
      let isZohoStatementSheet = false;

      for (let r = 0; r < Math.min(22, aoa.length); r++) {
        const cells = (aoa[r] || []).map((c) => String(c || "").trim());
        const joinedUpper = cells.join(" ").toUpperCase();

        // Extract supplier GSTIN while ignoring BCH Hub & BCC Centre GSTINs
        const gstMatches = joinedUpper.match(/\b\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]\b/g) || [];
        for (const gm of gstMatches) {
          if (!OWN_ENTITY_GSTINS.has(gm) && !metaGstin) {
            metaGstin = gm;
          }
        }

        // Detect Zoho Books multi-line Vendor Statement header in A1
        if (cells[0] && /Vendor\s+Statement/i.test(cells[0])) {
          isZohoStatementSheet = true;
          const lines = cells[0]
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean);
          if (lines.length >= 2 && /BHARAT[H]?\s+CYCLE/i.test(lines[0])) {
            metaVendorName = lines[1];
          }
        }

        // Capture Zoho Account Summary Opening Balance & Balance Due if present above table
        if (/^opening\s+balance$/i.test(cells[0])) {
          const ob = parseSignedAmount(cells[1]);
          if (ob !== null) summaryOpen = ob;
        }
        if (/^balance\s+due$/i.test(cells[0])) {
          const cb = parseSignedAmount(cells[1]);
          if (cb !== null) summaryClose = cb;
        }

        const lowerCells = cells.map((c) => c.toLowerCase());
        const hasDate = lowerCells.some(
          (c) => c === "date" || c.startsWith("date") || c.includes("entry date") || c.includes("txn date") || c.includes("bill date")
        );
        const hasAmt = lowerCells.some(
          (c) => c.includes("debit") || c.includes("credit") || c.includes("amount") || c.startsWith("payment")
        );
        if (hasDate && hasAmt) {
          headerIdx = r;
          break;
        }
      }

      if (headerIdx === -1) continue;

      // Extract clean vendor name from metadata rows above headerIdx if not already found
      if (!metaVendorName && headerIdx > 0) {
        for (let r = 0; r < headerIdx; r++) {
          const cells = (aoa[r] || []).map((c) => String(c || "").trim()).filter(Boolean);
          for (const c of cells) {
            const firstLine = c.split(/\r?\n/)[0].trim();
            if (
              firstLine.length >= 3 &&
              !normalizeBankDate(firstLine) &&
              !/^BHARAT[H]?\s+CYCLE/i.test(firstLine) &&
              !/^C\/O\s+BHARAT/i.test(firstLine) &&
              !/^No[\.\s]+303/i.test(firstLine) &&
              !/^Bengaluru/i.test(firstLine) &&
              !/^LEDGER$/i.test(firstLine) &&
              !/^DATE$/i.test(firstLine) &&
              !/^TO$/i.test(firstLine) &&
              !/^GST\s*IN/i.test(firstLine) &&
              !/^GSTIN/i.test(firstLine) &&
              !/^TOTAL\s+PURCHASE/i.test(firstLine) &&
              !/^Account\s+Summary/i.test(firstLine) &&
              !/^\d+(?:\.\d+)?$/.test(firstLine) &&
              !/^\d+\s*DAYS$/i.test(firstLine)
            ) {
              metaVendorName = firstLine
                .replace(/^LEDGER\s*[—\-:]+\s*/i, "")
                .replace(/\s*\(CORRECTED\)\s*/i, "")
                .replace(/\s*\|\s*Customer.*$/i, "")
                .trim();
              break;
            }
          }
          if (metaVendorName) break;
        }
      }

      if (!metaVendorName) {
        metaVendorName =
          sheetName !== "Vendor_Ledger" && !/^sheet\s*\d+$/i.test(sheetName)
            ? sheetName.trim()
            : file.fileName.replace(/\.[^.]+$/, "");
      }

      const cols = (aoa[headerIdx] || []).map((c) => String(c || "").toLowerCase().trim());
      const findCol = (...terms: string[]) =>
        cols.findIndex((c) => terms.some((t) => c === t || c.includes(t)));

      const vendorCol = cols.findIndex((c) => ["vendor name", "vendor", "party name", "supplier"].includes(c));
      const gstinCol = cols.findIndex((c) => c === "gstin" || c === "gst no");
      const fyCol = cols.findIndex((c) => c === "financial year" || c === "fy");
      const openCol = cols.findIndex((c) => c === "opening balance" || c === "opening");
      const dateCol = findCol("date", "entry date", "bill date", "vch date");

      // Support both Standard Template (Entry Type / Invoice Ref / Debit / Credit / Closing Balance)
      // AND BCH Multi-Tab LEDGER.xlsx (Transactions / Details / AMOUNT / PAYMENT / BALANCE, INKODOP's INVOICE BALANCE / PURCHASE / CLOSIN BALNACE, TUBE's Bill / Ref / Payment / Cr)
      let debitCol = cols.findIndex((c) => c.includes("debit") || c === "dr");
      if (debitCol === -1) {
        debitCol = cols.findIndex((c) => c === "amount" || c.startsWith("amount ") || c.startsWith("amount("));
      }

      let creditCol = cols.findIndex((c) => c.includes("credit") || c === "cr");
      if (creditCol === -1) {
        creditCol = cols.findIndex((c) => c === "payment" || c === "payments" || c.startsWith("payment ") || c.startsWith("payment(") || c.includes("payment / cr"));
      }

      // Running balance column (exclude INKODOP's "invoice balance" column which holds invoice numbers!)
      const runningBalCol = cols.findIndex(
        (c, idx) =>
          idx !== openCol &&
          !c.includes("invoice balance") &&
          (c.includes("closing") || c.includes("closin") || c === "balance" || c.startsWith("balance ") || c.startsWith("balance(") || c.includes("balnace"))
      );
      const explicitCloseCol = cols.findIndex((c) => c === "closing balance");

      let refCol = findCol("invoice / ref", "bill / ref", "invoice balance", "ref no", "vch no", "bill no");
      let typeCol = findCol("entry type", "vch type", "voucher type");
      const transactionsCol = cols.findIndex((c) => c === "transactions" || c === "transaction");
      const detailsCol = cols.findIndex((c) => c === "details" || c === "purchase");

      if (isZohoStatementSheet) {
        // In Zoho Vendor Statement: Transactions = "Bill" / "Payment Made", Details = "1382<div>1382 - due...</div>"
        if (typeCol === -1) typeCol = transactionsCol;
        if (refCol === -1) refCol = detailsCol;
      } else {
        // In Srinu's LEDGER.xlsx: Transactions = Bill No / Bank Txn ID ("EB/10312/FY27", "S31195455"), Details = "PURCHASE" / "PAYMENT" / "DEBIT NOTE"
        if (refCol === -1) refCol = transactionsCol >= 0 ? transactionsCol : detailsCol;
        if (typeCol === -1) typeCol = detailsCol >= 0 ? detailsCol : transactionsCol;
      }

      const dueCol = findCol("due date");
      const utrCol = findCol("utr", "payment reference", "cheque");
      const notesCol = cols.findIndex(
        (c, idx) =>
          idx !== refCol &&
          idx !== typeCol &&
          (c.includes("notes") || c.includes("narration") || c.includes("remarks") || c.includes("source") || c.includes("check") || c.includes("change note"))
      );

      const perVendor = new Map<
        string,
        {
          vendorName: string;
          gstin: string | null;
          fy: string;
          openingBalance: number;
          openingSet: boolean;
          closingBalance: number | null;
          lastRunningBal: number | null;
          trailingBlankBalRows: number;
          rows: ParsedVendorLedgerRow[];
          extraWarnings: string[];
        }
      >();

      let lastValidDate: string | null = null;
      const seenIntraSheet = new Map<string, number>();

      for (let r = headerIdx + 1; r < aoa.length; r++) {
        const row = aoa[r] || [];
        const rawRow = rawAoa[r] || row;
        const nonEmptyCells = row.filter((c) => String(c || "").trim() !== "");
        if (nonEmptyCells.length === 0) continue;

        const rowText = row.map((c) => String(c || "").trim()).join(" ");
        const upperRow = rowText.toUpperCase();

        const rowVendor =
          (vendorCol >= 0 ? String(row[vendorCol] || "").trim() : "") || metaVendorName;
        const rowGstin = (gstinCol >= 0 ? String(row[gstinCol] || "").trim() : "") || metaGstin;
        const rowFy = (fyCol >= 0 ? String(row[fyCol] || "").trim() : "") || defaultFy;

        const group = perVendor.get(rowVendor) || {
          vendorName: rowVendor,
          gstin: rowGstin || null,
          fy: rowFy,
          openingBalance: summaryOpen ?? 0,
          openingSet: summaryOpen !== null,
          closingBalance: summaryClose,
          lastRunningBal: summaryOpen,
          trailingBlankBalRows: 0,
          rows: [],
          extraWarnings: [],
        };
        if (rowGstin && !group.gstin && !OWN_ENTITY_GSTINS.has(rowGstin)) group.gstin = rowGstin;

        if (openCol >= 0 && String(row[openCol] || "").trim() !== "") {
          const ob = parseSignedAmount(rawRow[openCol] ?? row[openCol]);
          if (ob !== null) {
            group.openingBalance = ob;
            group.openingSet = true;
          }
        }
        if (explicitCloseCol >= 0 && String(row[explicitCloseCol] || "").trim() !== "") {
          const cb = parseSignedAmount(rawRow[explicitCloseCol] ?? row[explicitCloseCol]);
          if (cb !== null) group.closingBalance = cb;
        }

        // Opening Balance row (handles typos like "OPENING BALANACE" or "OPENING")
        if (
          upperRow.includes("OPENING BAL") ||
          (/\bOPENING\b/.test(upperRow) && !upperRow.includes("STOCK"))
        ) {
          const bVal = runningBalCol >= 0 ? parseSignedAmount(rawRow[runningBalCol] ?? row[runningBalCol]) : null;
          const drVal = debitCol >= 0 ? parseSignedAmount(rawRow[debitCol] ?? row[debitCol]) : null;
          const crVal = creditCol >= 0 ? parseSignedAmount(rawRow[creditCol] ?? row[creditCol]) : null;
          if (!group.openingSet) {
            group.openingBalance =
              bVal !== null && bVal !== 0
                ? bVal
                : drVal !== null && drVal !== 0
                  ? drVal
                  : crVal !== null && crVal !== 0
                    ? -Math.abs(crVal)
                    : bVal ?? 0;
            group.openingSet = true;
          }
          if (bVal !== null) group.lastRunningBal = bVal;
          const dtCandidate = dateCol >= 0 ? normalizeBankDate(row[dateCol]) ?? normalizeBankDate(rawRow[dateCol]) : null;
          if (dtCandidate) lastValidDate = dtCandidate;
          perVendor.set(rowVendor, group);
          continue;
        }

        // Closing Balance / Balance Due footer row
        if (upperRow.includes("CLOSING BALANCE") || upperRow.includes("BALANCE DUE")) {
          const bVal = runningBalCol >= 0 ? parseSignedAmount(rawRow[runningBalCol] ?? row[runningBalCol]) : null;
          if (bVal !== null) {
            group.closingBalance = bVal;
          } else {
            const nums = row.map(parseSignedAmount).filter((n): n is number => n !== null);
            if (nums.length > 0) group.closingBalance = nums[nums.length - 1];
          }
          perVendor.set(rowVendor, group);
          continue;
        }

        let dateStr =
          dateCol >= 0
            ? normalizeBankDate(row[dateCol]) ?? normalizeBankDate(rawRow[dateCol])
            : null;

        const debit = round2(
          debitCol >= 0 ? normalizeBankAmount(rawRow[debitCol] ?? row[debitCol]) || 0 : 0
        );
        const credit = round2(
          creditCol >= 0 ? normalizeBankAmount(rawRow[creditCol] ?? row[creditCol]) || 0 : 0
        );
        const rowBal =
          runningBalCol >= 0 && String(row[runningBalCol] || "").trim() !== ""
            ? parseSignedAmount(rawRow[runningBalCol] ?? row[runningBalCol])
            : null;

        // Pure trailing balance cell row (e.g. ["", "", "", "", "", "1514062"])
        if (!dateStr && debit === 0 && credit === 0) {
          if (rowBal !== null && nonEmptyCells.length <= 2) {
            // Only overwrite closingBalance if non-zero or if no running balance was seen yet
            if (rowBal !== 0 || group.lastRunningBal === null || group.lastRunningBal === 0) {
              group.closingBalance = rowBal;
            }
          }
          perVendor.set(rowVendor, group);
          continue;
        }

        // Undated adjustment/discount row (e.g. row[29] on `alpha`: ["", "", "DISCOUNT", "", 564, 164494])
        if (!dateStr && (debit > 0 || credit > 0) && lastValidDate) {
          dateStr = lastValidDate;
        }

        if (!dateStr || (debit === 0 && credit === 0)) {
          perVendor.set(rowVendor, group);
          continue;
        }

        lastValidDate = dateStr;

        // Special case: in LUCIFIRE row 5 ("1/4/25 | | PURCHASE | 253142 | | 253142") where ref is blank on Apr-1
        const rawType = typeCol >= 0 ? stripHtmlTags(String(row[typeCol] || "")) : "";
        let refVal =
          refCol >= 0 ? stripHtmlTags(formatExactCellId(row[refCol], rawRow[refCol])) : "";
        if (isZohoStatementSheet && refVal) {
          // Extract first invoice/payment token before " - due on" or " Rs."
          const cleanToken = refVal.split(/\s+-\s+due\s+on|\s+Rs\./i)[0]?.trim();
          if (cleanToken) refVal = cleanToken.split(/\s+/)[0] || cleanToken;
        }
        // In UNISTAR 2 last row ("29/6/2026 | PAYMENT | DLXBH00018101587"), Transactions & Details were swapped
        if (
          /^(PAYMENT|PURCHASE|PURCHASES|DEBIT\s*NOTE|CREDIT\s*NOTE|DISCOUNT)$/i.test(refVal) &&
          rawType &&
          !/^(PAYMENT|PURCHASE|PURCHASES|DEBIT\s*NOTE|CREDIT\s*NOTE|DISCOUNT)$/i.test(rawType)
        ) {
          refVal = rawType;
        }
        if (!refVal) refVal = `${rawType || "ENTRY"}-R${r + 1}`;

        const notesVal = notesCol >= 0 ? stripHtmlTags(String(row[notesCol] || "")) : "";
        const utrVal =
          utrCol >= 0 ? cleanUtr(formatExactCellId(row[utrCol], rawRow[utrCol])) : "";
        const dueStr =
          dueCol >= 0 ? normalizeBankDate(row[dueCol]) ?? normalizeBankDate(rawRow[dueCol]) : null;

        if (rowBal !== null) {
          group.lastRunningBal = rowBal;
          group.trailingBlankBalRows = 0;
        } else {
          group.trailingBlankBalRows++;
        }

        // If a single Excel row carries BOTH debit > 0 and credit > 0 (e.g. immediate cash purchase + settlement on same line),
        // emit two ledger entries so both the purchase bill and payment are preserved and math ties out 100%!
        const pairs: Array<{ dr: number; cr: number; suffix: string; forceType?: LedgerEntryType }> =
          debit > 0 && credit > 0
            ? [
                { dr: debit, cr: 0, suffix: "", forceType: "INVOICE" },
                { dr: 0, cr: credit, suffix: "-PAY", forceType: "PAYMENT" },
              ]
            : [{ dr: debit, cr: credit, suffix: "" }];

        for (const p of pairs) {
          const entryType =
            p.forceType || classifyLedgerEntryType(rawType, `${refVal} ${notesVal}`, p.dr, p.cr);
          const finalRef = `${refVal}${p.suffix}`;
          const normRef = normalizeInvoiceKey(finalRef);
          const intraKey = `${dateStr}|${entryType}|${normRef}|${p.dr.toFixed(2)}|${p.cr.toFixed(2)}`;
          const prevRow = seenIntraSheet.get(intraKey);
          const isIntraDup = prevRow !== undefined;
          if (isIntraDup) {
            group.extraWarnings.push(
              `Duplicate entry inside sheet "${sheetName.trim()}": ${finalRef} on ${dateStr} for ₹${(p.dr || p.cr).toLocaleString("en-IN")} (rows ${prevRow} & ${r + 1})`
            );
          } else {
            seenIntraSheet.set(intraKey, r + 1);
          }

          group.rows.push({
            rowNumber: group.rows.length + 1,
            entryDate: dateStr,
            entryType,
            invoiceOrRefNo: finalRef,
            normalizedRef: normRef,
            dueDate: dueStr,
            debit: p.dr,
            credit: p.cr,
            paymentRef: utrVal || (entryType === "PAYMENT" ? finalRef : null),
            notes: notesVal || rawType || null,
            isIntraSheetDuplicate: isIntraDup,
          });
        }

        perVendor.set(rowVendor, group);
      }

      for (const g of perVendor.values()) {
        if (g.rows.length > 0 || g.openingBalance !== 0) {
          let effectiveClosing = g.closingBalance !== null ? g.closingBalance : g.lastRunningBal;
          const totalDr = round2(g.rows.reduce((s, r) => s + r.debit, 0));
          const totalCr = round2(g.rows.reduce((s, r) => s + r.credit, 0));
          const stdComputed = round2(g.openingBalance + totalDr - totalCr);
          const invComputed = round2(g.openingBalance + totalCr - totalDr);
          let signInverted = false;

          if (g.trailingBlankBalRows > 0 && g.closingBalance === null) {
            g.extraWarnings.push(
              `${g.trailingBlankBalRows} trailing row(s) at the bottom of sheet "${sheetName.trim()}" have blank BALANCE formulas in Excel (last calculated cell showed ₹${(g.lastRunningBal ?? 0).toLocaleString("en-IN")} vs true closing ₹${stdComputed.toLocaleString("en-IN")})`
            );
          }

          if (
            effectiveClosing !== null &&
            Math.abs(stdComputed - effectiveClosing) > 2 &&
            Math.abs(invComputed - effectiveClosing) <= 2
          ) {
            signInverted = true;
            effectiveClosing = -effectiveClosing;
            g.extraWarnings.push(
              `Sheet "${sheetName.trim()}" uses sign-inverted running balance (Payments − Purchases); normalized sign to standard Payable convention (₹${stdComputed.toLocaleString("en-IN")})`
            );
          }

          rawGroups.push({
            sheetName: sheetName.trim(),
            vendorName: g.vendorName,
            gstin: g.gstin,
            fy: g.fy,
            openingBalance: g.openingBalance,
            closingBalance: effectiveClosing,
            rows: g.rows,
            extraWarnings: g.extraWarnings,
            signInvertedInSheet: signInverted,
          });
        }
      }
    }
  }

  // Enrich each vendor group with deterministic reconciliation against existing DB records
  const previews: ParsedVendorSheetPreview[] = [];

  for (const grp of rawGroups) {
    const matched = matchVendor(grp.vendorName, grp.gstin, grp.sheetName);
    const warnings: string[] = [...grp.extraWarnings];
    if (!matched) {
      warnings.push(
        `Vendor "${grp.vendorName}" is not yet in BCH vendor master — select an existing vendor or keep "Auto-create missing vendor master records" checked`
      );
    }

    const totalDebits = round2(grp.rows.reduce((s, r) => s + r.debit, 0));
    const totalCredits = round2(grp.rows.reduce((s, r) => s + r.credit, 0));
    const computedClosingBalance = round2(grp.openingBalance + totalDebits - totalCredits);
    const balanceDelta =
      grp.closingBalance !== null ? round2(computedClosingBalance - grp.closingBalance) : 0;
    const balanceTiesOut = grp.closingBalance === null || Math.abs(balanceDelta) <= 2.0;

    if (!balanceTiesOut) {
      warnings.push(
        `Spreadsheet arithmetic variance: Opening (₹${grp.openingBalance.toLocaleString("en-IN")}) + Purchases (₹${totalDebits.toLocaleString("en-IN")}) − Payments/Credits (₹${totalCredits.toLocaleString("en-IN")}) = ₹${computedClosingBalance.toLocaleString("en-IN")}, vs sheet's last Balance cell ₹${grp.closingBalance?.toLocaleString("en-IN")} (Δ ₹${balanceDelta.toLocaleString("en-IN")})`
      );
    }

    let existingBills: Array<{ id: string; billNo: string; amount: number }> = [];
    let existingPayments: Array<{ id: string; referenceNo: string | null; amount: number; paymentDate: Date }> = [];
    let existingCredits: Array<{ id: string; creditNoteNo: string; amount: number }> = [];
    let existingStatementEntries: Array<{ entryDate: Date; type: LedgerEntryType; ref: string | null; amount: number }> = [];

    if (matched) {
      [existingBills, existingPayments, existingCredits, existingStatementEntries] = await Promise.all([
        prisma.vendorBill.findMany({
          where: { vendorId: matched.id, status: { not: "VOID" } },
          select: { id: true, billNo: true, amount: true },
        }),
        prisma.vendorPayment.findMany({
          where: { vendorId: matched.id, reversedAt: null },
          select: { id: true, referenceNo: true, amount: true, paymentDate: true },
        }),
        prisma.vendorCredit.findMany({
          where: { vendorId: matched.id },
          select: { id: true, creditNoteNo: true, amount: true },
        }),
        prisma.brandLedgerEntry.findMany({
          where: { vendorId: matched.id },
          select: { entryDate: true, type: true, ref: true, amount: true },
        }),
      ]);
    }

    const billByNorm = new Map(existingBills.map((b) => [normalizeInvoiceKey(b.billNo), b]));
    const cnByNorm = new Map(existingCredits.map((c) => [normalizeInvoiceKey(c.creditNoteNo), c]));
    const stmtKeys = new Set(
      existingStatementEntries.map(
        (e) =>
          `${e.entryDate.toISOString().slice(0, 10)}|${e.type}|${normalizeInvoiceKey(e.ref)}|${round2(e.amount).toFixed(2)}`
      )
    );

    const enrichedRows = grp.rows.map((row) => {
      const amount = row.debit > 0 ? row.debit : row.credit;
      const dupKey = `${row.entryDate}|${row.entryType}|${row.normalizedRef}|${round2(amount).toFixed(2)}`;
      const isDuplicateInStatement = stmtKeys.has(dupKey);

      let matchedBookRecord: { kind: "BILL" | "PAYMENT" | "CREDIT"; id: string; ref: string; amount: number } | null = null;
      if (row.entryType === "INVOICE" && row.normalizedRef) {
        const mb = billByNorm.get(row.normalizedRef);
        if (mb && Math.abs(mb.amount - amount) <= 1.0) {
          matchedBookRecord = { kind: "BILL", id: mb.id, ref: mb.billNo, amount: mb.amount };
        }
      } else if (row.entryType === "CREDIT_NOTE" && row.normalizedRef) {
        const mc = cnByNorm.get(row.normalizedRef);
        if (mc && Math.abs(mc.amount - amount) <= 1.0) {
          matchedBookRecord = { kind: "CREDIT", id: mc.id, ref: mc.creditNoteNo, amount: mc.amount };
        }
      } else if (row.entryType === "PAYMENT") {
        const refNorm = normalizeInvoiceKey(row.paymentRef || row.invoiceOrRefNo);
        const mp = existingPayments.find((p) => {
          const pNorm = normalizeInvoiceKey(p.referenceNo);
          if (refNorm && pNorm && (pNorm === refNorm || pNorm.includes(refNorm) || refNorm.includes(pNorm))) {
            return Math.abs(p.amount - amount) <= 1.0;
          }
          const dayDiff = Math.abs(p.paymentDate.getTime() - new Date(row.entryDate).getTime()) / 86400000;
          return dayDiff <= 3 && Math.abs(p.amount - amount) <= 1.0;
        });
        if (mp) {
          matchedBookRecord = {
            kind: "PAYMENT",
            id: mp.id,
            ref: mp.referenceNo || mp.id,
            amount: mp.amount,
          };
        }
      }

      const status = isDuplicateInStatement
        ? ("DUPLICATE_ALREADY_IMPORTED" as const)
        : matchedBookRecord
          ? ("MATCHED_EXISTING_BOOK" as const)
          : matched
            ? ("NEW_STATEMENT_ROW" as const)
            : ("UNMATCHED_REVIEW" as const);

      return { ...row, isDuplicateInStatement, matchedBookRecord, status };
    });

    previews.push({
      sheetName: grp.sheetName,
      rawVendorName: grp.vendorName,
      rawGstin: grp.gstin,
      financialYear: grp.fy,
      matchedVendor: matched,
      openingBalance: grp.openingBalance,
      totalDebits,
      totalCredits,
      declaredClosingBalance: grp.closingBalance,
      computedClosingBalance,
      balanceTiesOut,
      balanceDelta,
      signInvertedInSheet: grp.signInvertedInSheet,
      rows: enrichedRows,
      warnings,
    });
  }

  log.info("bulk vendor ledger preview generated", {
    filesCount: files.length,
    vendorGroups: previews.length,
    sourceFormat,
  });

  return { fileHash, sourceFormat, vendors: previews };
}

function cleanUtr(s: string): string {
  const t = s.trim();
  return !t || /^0+$/.test(t) ? "" : t;
}

/**
 * Safely rolls back an entire `LedgerImportBatch` atomically without touching
 * pre-existing `VendorBill`, `VendorPayment`, or `VendorCredit` rows.
 */
export async function rollbackLedgerImportBatch(
  prisma: PrismaClient,
  opts: { batchId: string; reason: string; userId: string; userName?: string }
) {
  const batch = await prisma.ledgerImportBatch.findUnique({
    where: { id: opts.batchId },
    include: { _count: { select: { entries: true, statements: true } } },
  });
  if (!batch) throw new Error("Import batch not found");
  if (batch.status === "ROLLED_BACK") throw new Error("This import batch was already rolled back");

  const result = await prisma.$transaction(async (tx) => {
    const deletedEntries = await tx.brandLedgerEntry.deleteMany({
      where: { importBatchId: batch.id },
    });
    const deletedStatements = await tx.brandStatement.deleteMany({
      where: { importBatchId: batch.id },
    });
    const updated = await tx.ledgerImportBatch.update({
      where: { id: batch.id },
      data: {
        status: "ROLLED_BACK",
        rolledBackAt: new Date(),
        rolledBackById: opts.userId,
        rollbackReason: opts.reason.trim() || "Manual batch rollback",
      },
    });

    await logActivity(tx, {
      module: "vendor_ledgers",
      action: "batch_rolled_back",
      entityType: "LedgerImportBatch",
      entityId: batch.id,
      entityRef: batch.batchNo,
      details: `Rolled back batch ${batch.batchNo} (${deletedEntries.count} statement entries, ${deletedStatements.count} statements removed). Reason: ${opts.reason}`,
      userId: opts.userId,
      userName: opts.userName || "Operator",
    });

    return { batch: updated, deletedEntries: deletedEntries.count, deletedStatements: deletedStatements.count };
  });

  log.info("ledger import batch rolled back", {
    batchId: batch.id,
    batchNo: batch.batchNo,
    deletedEntries: result.deletedEntries,
  });

  return result;
}

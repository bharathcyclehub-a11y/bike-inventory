import * as XLSX from "xlsx";
import { createLogger } from "@/lib/logger";

const log = createLogger("bank-statement-parser");

export interface ParsedBankTransaction {
  date: string; // YYYY-MM-DD
  /** Pure bank narration/remarks BEFORE appending any user spreadsheet tag — used for cross-file fingerprinting! */
  rawBankDescription: string;
  /** Enriched description including `[Tag: ...]` if the spreadsheet had a trailing manual tag column. */
  description: string;
  userTag?: string | null;
  reference: string;
  amount: number;
  type: "CREDIT" | "DEBIT";
  balance: number | null;
}

export interface ParseResult {
  transactions: ParsedBankTransaction[];
  headerRowIndex: number;
  detectedColumns: Record<string, number>;
  impliedOpeningBalance: number | null;
  closingBalance: number | null;
  computedClosingBalance: number | null;
  balanceVariance: number | null;
}

const MONTH_MAP: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  sept: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

/**
 * Normalizes an Indian/international date string or Excel date serial to YYYY-MM-DD.
 * Handles DD/MM/YYYY, DD-MM-YY, DD-MMM-YY, leading backticks (`13/4/2026), double slashes (2//9/2026),
 * and common 3-digit year typos (206 -> 2026).
 */
export function normalizeBankDate(val: unknown): string | null {
  if (val === undefined || val === null || val === "") return null;

  if (typeof val === "number" && !isNaN(val) && val > 20000 && val < 70000) {
    try {
      const d = XLSX.SSF.parse_date_code(val);
      if (d && d.y && d.m && d.d) {
        return `${d.y}-${String(d.m).padStart(2, "0")}-${String(d.d).padStart(2, "0")}`;
      }
    } catch {
      // Fall through to string parsing
    }
  }

  let str = String(val)
    .trim()
    .replace(/^[`']+/, "")
    .replace(/\/+/g, "/")
    .replace(/\-+/g, "-");
  str = str.split(/[T\s]+/)[0];

  // DD/MM/YYYY, DD-MM-YYYY, DD/MM/YY, or 3-digit typo year like 19/10/206
  let match = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
  if (match) {
    let [, d, mo, y] = match;
    if (y.length === 2) {
      y = parseInt(y, 10) > 50 ? `19${y}` : `20${y}`;
    } else if (y === "206") {
      y = "2026";
    } else if (y === "205") {
      y = "2025";
    }
    const day = parseInt(d, 10);
    const month = parseInt(mo, 10);
    const yearNum = parseInt(y, 10);
    if (day >= 1 && day <= 31 && month >= 1 && month <= 12 && yearNum >= 1990 && yearNum <= 2100) {
      return `${y}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    }
  }

  // DD-MMM-YY or DD-MMM-YYYY (e.g. 27-Nov-26, 16-Dec-2026)
  match = str.match(/^(\d{1,2})[\/\-]([A-Za-z]{3,4})[\/\-](\d{2,4})$/);
  if (match) {
    let [, d, monStr, y] = match;
    const month = MONTH_MAP[monStr.toLowerCase()];
    if (month) {
      if (y.length === 2) y = parseInt(y, 10) > 50 ? `19${y}` : `20${y}`;
      const day = parseInt(d, 10);
      if (day >= 1 && day <= 31) {
        return `${y}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      }
    }
  }

  // YYYY-MM-DD
  match = str.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})$/);
  if (match) {
    const [, y, mo, d] = match;
    const day = parseInt(d, 10);
    const month = parseInt(mo, 10);
    if (day >= 1 && day <= 31 && month >= 1 && month <= 12) {
      return `${y}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    }
  }

  return null;
}

/**
 * Strips currency marks (₹, Rs., $, €, £), whitespace (including non-breaking \u00a0), and commas,
 * returning a positive float.
 */
export function normalizeBankAmount(val: unknown): number | null {
  const signed = parseSignedBankAmount(val);
  return signed === null ? null : Math.abs(signed);
}

/**
 * Parses a numeric cell preserving its sign (`-47.28` stays `-47.28`).
 * HDFC exports POS authorization reversals as negative values in `Withdrawal Amt.` (`-47.28`),
 * which increase the running balance and must be treated as `CREDIT` inflows rather than `DEBIT` outflows.
 */
export function parseSignedBankAmount(val: unknown): number | null {
  if (val === undefined || val === null || val === "") return null;
  if (typeof val === "number") return isNaN(val) ? null : val;

  const clean = String(val)
    .replace(/Rs\.?/gi, "")
    .replace(/[₹$€£\s,\u00a0]/g, "");
  const isParenNeg = /^\(\d+(?:\.\d+)?\)$/.test(clean);
  const numMatch = clean.match(/[-+]?\d+(?:\.\d+)?/);
  if (!numMatch) return null;

  const num = parseFloat(numMatch[0]);
  if (isNaN(num)) return null;
  return isParenNeg ? -Math.abs(num) : num;
}

/**
 * Preserves exact integer digits when Excel formatted a 12-digit UTR/Invoice as scientific notation ("6.5448E+11").
 */
export function formatExactCellId(formattedVal: unknown, rawVal?: unknown): string {
  if (typeof rawVal === "number" && Number.isFinite(rawVal) && rawVal > 0) {
    if (Number.isInteger(rawVal)) return String(rawVal);
    return String(rawVal);
  }
  const s = String(formattedVal ?? "").trim();
  if (/^\d+(?:\.\d+)?e\+\d+$/i.test(s)) {
    const n = Number(s);
    if (Number.isFinite(n)) return Math.round(n).toString();
  }
  return s;
}

/**
 * Determines whether a transaction is CREDIT or DEBIT.
 */
export function resolveTransactionType(opts: {
  amountVal?: unknown;
  withdrawalVal?: unknown;
  depositVal?: unknown;
  typeColVal?: unknown;
}): "CREDIT" | "DEBIT" {
  const { amountVal, withdrawalVal, depositVal, typeColVal } = opts;

  if (withdrawalVal !== undefined && withdrawalVal !== null && withdrawalVal !== "") {
    const w = normalizeBankAmount(withdrawalVal);
    if (w !== null && w > 0) return "DEBIT";
  }
  if (depositVal !== undefined && depositVal !== null && depositVal !== "") {
    const d = normalizeBankAmount(depositVal);
    if (d !== null && d > 0) return "CREDIT";
  }

  if (typeColVal !== undefined && typeColVal !== null) {
    const t = String(typeColVal).toUpperCase().trim();
    if (t.includes("CR") || t === "CREDIT" || t === "C") return "CREDIT";
    if (t.includes("DR") || t === "DEBIT" || t === "D") return "DEBIT";
  }

  if (amountVal !== undefined && amountVal !== null) {
    const s = String(amountVal).toUpperCase().trim();
    if (s.includes("CR")) return "CREDIT";
    if (s.includes("DR")) return "DEBIT";
    if (s.startsWith("-")) return "DEBIT";
    if (s.startsWith("+")) return "CREDIT";
  }

  return "DEBIT";
}

interface ColumnMapping {
  dateCol: number;
  descCol: number;
  refCol?: number;
  tranIdCol?: number;
  withdrawalCol?: number;
  depositCol?: number;
  amountCol?: number;
  typeCol?: number;
  balanceCol?: number;
  noteCol?: number;
}

function cleanRefCandidate(raw: string): string {
  const t = raw.trim();
  if (!t || /^0+$/.test(t) || t === "-") return "";
  return t;
}

function extractEmbeddedUtr(desc: string): string {
  // Match common Indian UTR / bank reference tokens inside ICICI/HDFC/Dhanlaxmi narrations
  const patterns = [
    /\b(DLXBH\d{8,16})\b/i,
    /\b(HDFCH\d{8,16})\b/i,
    /\b(AXISCN\d{8,16})\b/i,
    /\b(SBIN[A-Z0-9]{8,18})\b/i,
    /\b(KKBKH\d{8,16})\b/i,
    /\b(?:IMPS|INFT|UPI|NEFT|RTGS)[\/\-](\d{10,16})\b/i,
  ];
  for (const re of patterns) {
    const m = desc.match(re);
    if (m && m[1]) return m[1].toUpperCase();
  }
  return "";
}

/**
 * Scans rows to locate the header row and maps each recognized column.
 * Protects primary bank description column from being overwritten by trailing spreadsheet tag columns.
 */
function findHeaderRow(rows: unknown[][]): { headerIndex: number; mapping: ColumnMapping } | null {
  const maxSearchRows = Math.min(45, rows.length);

  for (let r = 0; r < maxSearchRows; r++) {
    const row = rows[r];
    if (!Array.isArray(row) || row.length < 3) continue;

    const rowStrings = row.map((cell) => String(cell || "").toLowerCase().trim());

    const hasDate = rowStrings.some(
      (c) =>
        c.includes("txn date") ||
        c.includes("transaction date") ||
        c === "date" ||
        c.includes("value dt") ||
        c.includes("booking date")
    );

    const hasDesc = rowStrings.some(
      (c) =>
        c.includes("narration") ||
        c.includes("description") ||
        c.includes("particulars") ||
        c.includes("remarks") ||
        c.includes("transaction details")
    );

    const hasAmount = rowStrings.some(
      (c) =>
        c.includes("amount") ||
        c.includes("withdrawal") ||
        c.includes("deposit") ||
        c.includes("debit") ||
        c.includes("credit") ||
        c.includes("balance")
    );

    if (hasDate && hasDesc && hasAmount) {
      const mapping: Partial<ColumnMapping> = {};

      // Locate balance column first so trailing manual columns after Balance (like NARRATION in ICICI or ERROR in HDFC) are treated as noteCol!
      rowStrings.forEach((col, idx) => {
        if (!col) return;
        if (mapping.balanceCol === undefined && (col.includes("closing") || col.includes("balance") || col === "bal")) {
          mapping.balanceCol = idx;
        }
      });

      rowStrings.forEach((col, idx) => {
        if (!col) return;

        // Date (prefer "Txn Date" or "Transaction Date" over "Value Date" and ignore "Posted Date and time")
        if (!col.includes("posted")) {
          if (col.includes("txn date") || col.includes("transaction date") || col === "date") {
            mapping.dateCol = idx;
          } else if (
            mapping.dateCol === undefined &&
            (col.includes("value dt") || col.includes("value date") || col.includes("post date"))
          ) {
            mapping.dateCol = idx;
          }
        }

        // Description vs trailing user tag/notes column
        const isAfterBalance = mapping.balanceCol !== undefined && idx > mapping.balanceCol;
        if (
          col.includes("transaction remarks") ||
          col.includes("description") ||
          col.includes("particulars") ||
          col.includes("transaction details") ||
          col.includes("narration") ||
          col.includes("remarks")
        ) {
          if (!isAfterBalance && mapping.descCol === undefined) {
            mapping.descCol = idx;
          } else if (idx !== mapping.descCol) {
            mapping.noteCol = idx;
          }
        } else if (isAfterBalance && (col === "error" || col.includes("tag") || col.includes("note") || col.includes("category"))) {
          mapping.noteCol = idx;
        }

        // Transaction ID column (e.g. ICICI "Tran. Id": S31195455)
        if (
          col === "tran. id" ||
          col === "tran id" ||
          col.includes("txn id") ||
          col.includes("transaction id")
        ) {
          mapping.tranIdCol = idx;
        } else if (
          col.includes("chq") ||
          col.includes("cheque") ||
          col.includes("ref") ||
          col.includes("utr")
        ) {
          if (mapping.refCol === undefined) mapping.refCol = idx;
        }

        // Withdrawal / Debit
        if (
          col.includes("withdrawal") ||
          col.includes("dr amt") ||
          col.includes("debit amt") ||
          col === "debit" ||
          col === "dr"
        ) {
          mapping.withdrawalCol = idx;
        }

        // Deposit / Credit
        if (
          col.includes("deposit") ||
          col.includes("cr amt") ||
          col.includes("credit amt") ||
          col === "credit" ||
          col === "cr"
        ) {
          mapping.depositCol = idx;
        }

        // Single Amount column
        if (
          col.includes("txn amount") ||
          col.includes("transaction amount") ||
          col === "amount" ||
          col.includes("net amount")
        ) {
          mapping.amountCol = idx;
        }

        // Dr / Cr indicator column
        if (col === "type" || col === "cr/dr" || col === "dr/cr" || col === "indicator") {
          mapping.typeCol = idx;
        }
      });

      // Also detect unlabeled or "ERROR" trailing user-tag column right after balanceCol (common in HDFC/Dhanlaxmi spreadsheets)
      if (mapping.noteCol === undefined && mapping.balanceCol !== undefined) {
        const nextIdx = mapping.balanceCol + 1;
        if (nextIdx < row.length) {
          mapping.noteCol = nextIdx;
        }
      }

      if (
        mapping.dateCol !== undefined &&
        mapping.descCol !== undefined &&
        (mapping.withdrawalCol !== undefined ||
          mapping.depositCol !== undefined ||
          mapping.amountCol !== undefined)
      ) {
        return {
          headerIndex: r,
          mapping: mapping as ColumnMapping,
        };
      }
    }
  }

  return null;
}

/**
 * Deterministically parses a bank statement workbook (ICICI, HDFC, Dhanlaxmi, etc.).
 */
export function parseTabularBankStatement(workbook: XLSX.WorkBook): ParseResult | null {
  try {
    const sheetName = workbook.SheetNames[0];
    if (!sheetName) return null;

    const sheet = workbook.Sheets[sheetName];
    if (!sheet) return null;

    // Read formatted strings (`raw: false`) for locale-formatted dates AND raw values (`raw: true`) to avoid 1.23E+11 scientific notation on UTRs!
    const fmtRows = XLSX.utils.sheet_to_json(sheet, {
      header: 1,
      raw: false,
      defval: "",
    }) as unknown[][];
    const rawRows = XLSX.utils.sheet_to_json(sheet, {
      header: 1,
      raw: true,
      defval: "",
    }) as unknown[][];

    if (!fmtRows || fmtRows.length < 2) return null;

    const detected = findHeaderRow(fmtRows);
    if (!detected) {
      log.debug("no standard bank statement header row detected");
      return null;
    }

    const { headerIndex, mapping } = detected;
    const transactions: ParsedBankTransaction[] = [];

    for (let r = headerIndex + 1; r < fmtRows.length; r++) {
      const row = fmtRows[r];
      const rawRow = rawRows[r] || row;
      if (!Array.isArray(row) || row.length === 0) continue;

      // Prefer formatted date cell (`raw: false`) first so Excel cells stored under US MM/DD format with DD-MM display mask parse cleanly as Indian DD-MM-YYYY!
      const date = normalizeBankDate(row[mapping.dateCol]) ?? normalizeBankDate(rawRow[mapping.dateCol]);
      if (!date) continue;

      const rawBankDescription = String(row[mapping.descCol] || "").trim();
      if (
        !rawBankDescription ||
        rawBankDescription === "********" ||
        rawBankDescription.startsWith("---") ||
        rawBankDescription.toLowerCase() === "narration" ||
        rawBankDescription.toLowerCase() === "description" ||
        rawBankDescription.toLowerCase() === "transaction remarks"
      ) {
        continue;
      }

      // Extract primary reference: prefer Chq/Ref No (un-truncated via rawRow), else Tran. Id (e.g. ICICI S31195455), else embedded UTR
      const chqRef =
        mapping.refCol !== undefined
          ? cleanRefCandidate(formatExactCellId(row[mapping.refCol], rawRow[mapping.refCol]))
          : "";
      const tranId =
        mapping.tranIdCol !== undefined
          ? cleanRefCandidate(formatExactCellId(row[mapping.tranIdCol], rawRow[mapping.tranIdCol]))
          : "";
      const embeddedUtr = extractEmbeddedUtr(rawBankDescription);
      const reference = chqRef || tranId || embeddedUtr;

      // Extract amount & type
      let amount = 0;
      let type: "CREDIT" | "DEBIT" = "DEBIT";

      const withdrawalVal = mapping.withdrawalCol !== undefined ? rawRow[mapping.withdrawalCol] ?? row[mapping.withdrawalCol] : undefined;
      const depositVal = mapping.depositCol !== undefined ? rawRow[mapping.depositCol] ?? row[mapping.depositCol] : undefined;
      const amountVal = mapping.amountCol !== undefined ? row[mapping.amountCol] : undefined;
      const typeColVal = mapping.typeCol !== undefined ? row[mapping.typeCol] : undefined;

      if (mapping.withdrawalCol !== undefined || mapping.depositCol !== undefined) {
        const wSigned = parseSignedBankAmount(withdrawalVal);
        const dSigned = parseSignedBankAmount(depositVal);
        if (dSigned !== null && Math.abs(dSigned) > 0) {
          amount = Math.abs(dSigned);
          type = dSigned < 0 ? "DEBIT" : "CREDIT";
        } else if (wSigned !== null && Math.abs(wSigned) > 0) {
          amount = Math.abs(wSigned);
          type = wSigned < 0 ? "CREDIT" : "DEBIT";
        }
      } else if (mapping.amountCol !== undefined) {
        const a = normalizeBankAmount(amountVal);
        if (a !== null && a > 0) {
          amount = a;
          type = resolveTransactionType({ amountVal, typeColVal });
        }
      }

      let balance: number | null = null;
      if (mapping.balanceCol !== undefined && row[mapping.balanceCol] !== undefined && String(row[mapping.balanceCol]).trim() !== "") {
        // Check sign on balance too (e.g. overdraft -1234.50)
        const rawBal = rawRow[mapping.balanceCol];
        if (typeof rawBal === "number" && !isNaN(rawBal)) {
          balance = Math.round(rawBal * 100) / 100;
        } else {
          const bStr = String(row[mapping.balanceCol]).trim();
          const bAbs = normalizeBankAmount(bStr);
          balance = bAbs !== null ? (bStr.startsWith("-") ? -bAbs : bAbs) : null;
        }
      }

      const rawTag =
        mapping.noteCol !== undefined && row[mapping.noteCol] !== undefined
          ? String(row[mapping.noteCol] || "").trim()
          : "";
      const userTag =
        rawTag && !/^\*+$/.test(rawTag) && rawTag.toLowerCase() !== "narration" && rawTag.toLowerCase() !== "error"
          ? rawTag
          : null;

      let enrichedDesc = rawBankDescription;
      if (tranId && chqRef && tranId !== chqRef) {
        enrichedDesc = `${enrichedDesc} [TxnID: ${tranId}]`;
      }
      if (userTag) {
        enrichedDesc = `${enrichedDesc} [Tag: ${userTag}]`;
      }

      if (amount > 0) {
        transactions.push({
          date,
          rawBankDescription,
          description: enrichedDesc,
          userTag,
          reference,
          amount: Math.round(amount * 100) / 100,
          type,
          balance,
        });
      }
    }

    if (transactions.length === 0) {
      log.debug("header row found but 0 transactions extracted", { headerIndex });
      return null;
    }

    const first = transactions[0];
    const last = transactions[transactions.length - 1];
    const impliedOpeningBalance =
      first.balance !== null
        ? Math.round((first.balance - (first.type === "CREDIT" ? first.amount : -first.amount)) * 100) / 100
        : null;
    const closingBalance = last.balance;
    const totalCr = transactions.filter((t) => t.type === "CREDIT").reduce((s, t) => s + t.amount, 0);
    const totalDr = transactions.filter((t) => t.type === "DEBIT").reduce((s, t) => s + t.amount, 0);
    const computedClosingBalance =
      impliedOpeningBalance !== null
        ? Math.round((impliedOpeningBalance + totalCr - totalDr) * 100) / 100
        : null;
    const balanceVariance =
      closingBalance !== null && computedClosingBalance !== null
        ? Math.round((closingBalance - computedClosingBalance) * 100) / 100
        : null;

    log.info("bank statement parsed deterministically", {
      sheetName,
      headerRow: headerIndex + 1,
      transactions: transactions.length,
      impliedOpeningBalance,
      closingBalance,
      balanceVariance,
    });

    const detectedColumns: Record<string, number> = {};
    for (const [k, v] of Object.entries(mapping)) {
      if (v !== undefined) detectedColumns[k] = v;
    }

    return {
      transactions,
      headerRowIndex: headerIndex,
      detectedColumns,
      impliedOpeningBalance,
      closingBalance,
      computedClosingBalance,
      balanceVariance,
    };
  } catch (err) {
    log.warn("deterministic bank statement parsing failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

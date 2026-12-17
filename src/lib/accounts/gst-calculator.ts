import { round2 } from "./payables-engine";

export const VALID_GST_SLABS = [0, 3, 5, 12, 18, 28] as const;
export type GstSlabPercent = (typeof VALID_GST_SLABS)[number];

export const KARNATAKA_STATE_CODE = "29";

export interface RawTaxableInvoiceLine {
  name?: string | null;
  sku?: string | null;
  hsnOrSac?: string | null;
  quantity?: number | null;
  rate?: number | null;
  itemTotal?: number | null; // Line taxable value (or gross if taxInclusive === true)
  taxPercentage?: number | null;
  taxAmount?: number | null;
  taxName?: string | null;
  taxInclusive?: boolean;
}

export interface SlabBreakupRow {
  slabPercent: number;
  taxableAmount: number;
  cgstAmount: number;
  sgstAmount: number;
  igstAmount: number;
  totalTaxAmount: number;
  grossAmount: number;
  lineCount: number;
}

export interface ComputedInvoiceGst {
  supplyType: "INTRA_STATE" | "INTER_STATE";
  isMixedRate: boolean;
  taxableTotal: number;
  cgstTotal: number;
  sgstTotal: number;
  igstTotal: number;
  taxTotal: number;
  roundOff: number;
  invoiceTotal: number;
  dominantSlabPercent: number;
  slabs: SlabBreakupRow[];
  warnings: string[];
}

/**
 * Determines whether supply is Intra-State (CGST + SGST) or Inter-State (IGST)
 * using explicit tax name hints, party GSTIN state code, or place of supply.
 */
export function resolveGstSupplyType(opts: {
  storeStateCode?: string;
  partyGstin?: string | null;
  placeOfSupply?: string | null;
  explicitTaxNames?: Array<string | null | undefined>;
}): { supplyType: "INTRA_STATE" | "INTER_STATE"; warning?: string } {
  const homeCode = (opts.storeStateCode || KARNATAKA_STATE_CODE).trim();

  for (const tn of opts.explicitTaxNames || []) {
    const upper = String(tn || "").toUpperCase();
    if (upper.includes("IGST")) return { supplyType: "INTER_STATE" };
    if (upper.includes("CGST") || upper.includes("SGST")) return { supplyType: "INTRA_STATE" };
  }

  const gstin = String(opts.partyGstin || "").trim().toUpperCase();
  if (/^\d{2}[A-Z0-9]{13}$/.test(gstin)) {
    const partyState = gstin.slice(0, 2);
    return {
      supplyType: partyState === homeCode ? "INTRA_STATE" : "INTER_STATE",
    };
  }

  const pos = String(opts.placeOfSupply || "").trim().toUpperCase();
  if (pos) {
    if (pos === homeCode || pos.includes("KARNATAKA") || pos === "KA") {
      return { supplyType: "INTRA_STATE" };
    }
    return { supplyType: "INTER_STATE" };
  }

  return {
    supplyType: "INTRA_STATE",
    warning: opts.partyGstin
      ? `Invalid or partial party GSTIN "${opts.partyGstin}" — defaulted to Intra-State (KA-29)`
      : undefined,
  };
}

/**
 * Infers or validates a line's GST slab percentage without EVER hardcoding 5%.
 * Flags missing or non-standard rates explicitly in `warnings`.
 */
export function resolveLineGstPercent(line: RawTaxableInvoiceLine): {
  slabPercent: number;
  ambiguousWarning?: string;
} {
  if (line.taxPercentage !== undefined && line.taxPercentage !== null && !Number.isNaN(Number(line.taxPercentage))) {
    const rawPct = round2(Number(line.taxPercentage));
    const exact = VALID_GST_SLABS.find((s) => Math.abs(s - rawPct) < 0.05);
    if (exact !== undefined) return { slabPercent: exact };
    return {
      slabPercent: rawPct,
      ambiguousWarning: `Non-standard GST rate ${rawPct}% on item "${line.name || line.sku || "Line"}"`,
    };
  }

  // Parse from explicit Zoho tax_name (e.g. "GST12", "IGST18", "GST5 [5%]")
  if (line.taxName) {
    const m = String(line.taxName).match(/(\d+(?:\.\d+)?)\s*%?/);
    if (m) {
      const parsed = Number(m[1]);
      const exact = VALID_GST_SLABS.find((s) => Math.abs(s - parsed) < 0.05);
      if (exact !== undefined) return { slabPercent: exact };
    }
  }

  // Derive from explicit line taxAmount / itemTotal when both are provided
  const base = Number(line.itemTotal ?? ((Number(line.quantity) || 0) * (Number(line.rate) || 0)));
  const tax = Number(line.taxAmount ?? NaN);
  if (base > 0 && Number.isFinite(tax) && tax >= 0) {
    const implied = (tax / base) * 100;
    const nearest = VALID_GST_SLABS.find((s) => Math.abs(s - implied) <= 0.6);
    if (nearest !== undefined) return { slabPercent: nearest };
    return {
      slabPercent: round2(implied),
      ambiguousWarning: `Ambiguous implied tax rate ${round2(implied)}% on "${line.name || line.sku || "Line"}" (tax ₹${tax} on ₹${base})`,
    };
  }

  return {
    slabPercent: 0,
    ambiguousWarning: `Missing GST rate on line "${line.name || line.sku || "Line"}" — flagged as unconfigured (0% applied until verified)`,
  };
}

/**
 * Calculates exact CGST, SGST, IGST, mixed-rate slab breakup, and rounding variance
 * from actual invoice line items or authoritative header subTotal + taxTotal.
 * Never assumes a flat 5% rate.
 */
export function calculateInvoiceGst(opts: {
  lines?: RawTaxableInvoiceLine[];
  headerSubTotal?: number | null;
  headerTaxTotal?: number | null;
  headerInvoiceTotal?: number | null;
  partyGstin?: string | null;
  placeOfSupply?: string | null;
  storeStateCode?: string;
}): ComputedInvoiceGst {
  const warnings: string[] = [];
  const lines = opts.lines || [];

  const { supplyType, warning: supplyWarn } = resolveGstSupplyType({
    storeStateCode: opts.storeStateCode,
    partyGstin: opts.partyGstin,
    placeOfSupply: opts.placeOfSupply,
    explicitTaxNames: lines.map((l) => l.taxName),
  });
  if (supplyWarn) warnings.push(supplyWarn);

  const slabMap = new Map<number, SlabBreakupRow>();

  if (lines.length > 0) {
    for (const line of lines) {
      const { slabPercent, ambiguousWarning } = resolveLineGstPercent(line);
      if (ambiguousWarning) warnings.push(ambiguousWarning);

      const qty = Number(line.quantity ?? 1);
      const rate = Number(line.rate ?? 0);
      const rawLineAmount =
        line.itemTotal !== undefined && line.itemTotal !== null
          ? Number(line.itemTotal)
          : round2(qty * rate);

      let taxable: number;
      let lineTax: number;

      if (line.taxInclusive && slabPercent > 0) {
        taxable = round2(rawLineAmount / (1 + slabPercent / 100));
        lineTax =
          line.taxAmount !== undefined && line.taxAmount !== null
            ? round2(Number(line.taxAmount))
            : round2(rawLineAmount - taxable);
      } else {
        taxable = round2(rawLineAmount);
        lineTax =
          line.taxAmount !== undefined && line.taxAmount !== null
            ? round2(Number(line.taxAmount))
            : round2((taxable * slabPercent) / 100);
      }

      let cgst = 0;
      let sgst = 0;
      let igst = 0;
      if (supplyType === "INTER_STATE") {
        igst = lineTax;
      } else {
        cgst = round2(lineTax / 2);
        sgst = round2(lineTax - cgst); // Ensures cgst + sgst === lineTax to the exact paisa!
      }

      const existing = slabMap.get(slabPercent) || {
        slabPercent,
        taxableAmount: 0,
        cgstAmount: 0,
        sgstAmount: 0,
        igstAmount: 0,
        totalTaxAmount: 0,
        grossAmount: 0,
        lineCount: 0,
      };
      existing.taxableAmount = round2(existing.taxableAmount + taxable);
      existing.cgstAmount = round2(existing.cgstAmount + cgst);
      existing.sgstAmount = round2(existing.sgstAmount + sgst);
      existing.igstAmount = round2(existing.igstAmount + igst);
      existing.totalTaxAmount = round2(existing.totalTaxAmount + lineTax);
      existing.grossAmount = round2(existing.grossAmount + taxable + lineTax);
      existing.lineCount += 1;
      slabMap.set(slabPercent, existing);
    }
  } else {
    // Header-only fallback when Zoho list summary carries sub_total & tax_total (never divides by 1.05!)
    const total = round2(Number(opts.headerInvoiceTotal || 0));
    const hasSubAndTax =
      opts.headerSubTotal !== undefined &&
      opts.headerSubTotal !== null &&
      opts.headerTaxTotal !== undefined &&
      opts.headerTaxTotal !== null;

    if (hasSubAndTax) {
      const taxable = round2(Number(opts.headerSubTotal));
      const tax = round2(Number(opts.headerTaxTotal));
      const implied = taxable > 0 ? (tax / taxable) * 100 : 0;
      const matchedSlab = VALID_GST_SLABS.find((s) => Math.abs(s - implied) <= 0.6);
      const slabPercent = matchedSlab !== undefined ? matchedSlab : round2(implied);
      if (matchedSlab === undefined && tax > 0) {
        warnings.push(
          `Header implied rate ${round2(implied)}% indicates mixed-rate lines or custom cess; fetch line items for exact slab split`
        );
      }
      const cgst = supplyType === "INTRA_STATE" ? round2(tax / 2) : 0;
      const sgst = supplyType === "INTRA_STATE" ? round2(tax - cgst) : 0;
      const igst = supplyType === "INTER_STATE" ? tax : 0;
      slabMap.set(slabPercent, {
        slabPercent,
        taxableAmount: taxable,
        cgstAmount: cgst,
        sgstAmount: sgst,
        igstAmount: igst,
        totalTaxAmount: tax,
        grossAmount: round2(taxable + tax),
        lineCount: 1,
      });
    } else if (total > 0) {
      warnings.push(
        "Invoice summary has gross total only (missing line items & tax_total) — flagged for tax breakup sync instead of assuming 5% GST"
      );
      slabMap.set(0, {
        slabPercent: 0,
        taxableAmount: total,
        cgstAmount: 0,
        sgstAmount: 0,
        igstAmount: 0,
        totalTaxAmount: 0,
        grossAmount: total,
        lineCount: 1,
      });
    }
  }

  const slabs = Array.from(slabMap.values()).sort((a, b) => a.slabPercent - b.slabPercent);
  const taxableTotal = round2(slabs.reduce((s, r) => s + r.taxableAmount, 0));
  const cgstTotal = round2(slabs.reduce((s, r) => s + r.cgstAmount, 0));
  const sgstTotal = round2(slabs.reduce((s, r) => s + r.sgstAmount, 0));
  const igstTotal = round2(slabs.reduce((s, r) => s + r.igstAmount, 0));
  const taxTotal = round2(cgstTotal + sgstTotal + igstTotal);
  const computedGross = round2(taxableTotal + taxTotal);

  const declaredTotal =
    opts.headerInvoiceTotal !== undefined && opts.headerInvoiceTotal !== null && Number(opts.headerInvoiceTotal) > 0
      ? round2(Number(opts.headerInvoiceTotal))
      : computedGross;

  const roundOff = round2(declaredTotal - computedGross);
  if (Math.abs(roundOff) > 2) {
    warnings.push(
      `Difference of ₹${roundOff.toFixed(2)} between computed line gross (₹${computedGross.toFixed(2)}) and declared invoice total (₹${declaredTotal.toFixed(2)})`
    );
  }

  const nonZeroSlabs = slabs.filter((s) => s.grossAmount > 0);
  const dominantSlabPercent =
    nonZeroSlabs.length > 0
      ? nonZeroSlabs.reduce((best, cur) => (cur.taxableAmount > best.taxableAmount ? cur : best)).slabPercent
      : 0;

  return {
    supplyType,
    isMixedRate: slabs.length > 1,
    taxableTotal,
    cgstTotal,
    sgstTotal,
    igstTotal,
    taxTotal,
    roundOff,
    invoiceTotal: declaredTotal,
    dominantSlabPercent,
    slabs,
    warnings,
  };
}

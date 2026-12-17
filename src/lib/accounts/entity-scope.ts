export type LegalEntityCode = "BCH" | "BCC";

export interface BankEntityInfo {
  code: LegalEntityCode;
  shortLabel: string;
  legalName: string;
  maskedAccountHint: string;
}

/**
 * Canonical mapping from BCH Ops bank slot name to legal entity (Bharath Cycle Hub vs Bharath Cycle Centre).
 */
export function resolveBankEntity(bankName: string | null | undefined): BankEntityInfo {
  const b = (bankName || "").trim().toUpperCase();
  if (b.includes("DHANLAXMI") || b.includes("DANA") || b.includes("CENTRE")) {
    return {
      code: "BCC",
      shortLabel: "BCC (Centre)",
      legalName: "BHARATH CYCLE CENTRE",
      maskedAccountHint: b.includes("CENTRE") ? "Centre HDFC" : "A/c XXXXXXXXXXX1214",
    };
  }
  if (b.includes("ICICI")) {
    return {
      code: "BCH",
      shortLabel: "BCH (Hub)",
      legalName: "BHARATH CYCLE HUB",
      maskedAccountHint: "A/c XXXXXXXX0037",
    };
  }
  return {
    code: "BCH",
    shortLabel: "BCH (Hub)",
    legalName: "BHARATH CYCLE HUB",
    maskedAccountHint: "A/c XXXXXXXXXX2592",
  };
}

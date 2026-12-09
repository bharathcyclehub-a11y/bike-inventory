import type { Prisma, PrismaClient } from "@prisma/client";
import { pickHomeBin, type HomeBinRuleRow } from "@/lib/bins/rule-match";
import { createLogger } from "@/lib/logger";

const log = createLogger("bins:audit-rule-check");

export type Db = PrismaClient | Prisma.TransactionClient;

export interface DetailedBinRuleRow extends HomeBinRuleRow {
  brand: { id: string; name: string } | null;
  category: { id: string; name: string } | null;
  product: { id: string; name: string; sku: string } | null;
}

export interface BinLocationRef {
  id: string;
  code: string;
  name: string;
  floor: string | null;
  zone: string | null;
  directions: string | null;
  nonAssemblable: boolean;
  warehouseId: string;
}

/**
 * Strip optional `BIN:` / `BIN-` prefix from a physical rack sticker and normalise to upper-case.
 */
export function parseBinBarcode(raw: string): string {
  const trimmed = raw.trim();
  const stripped = trimmed.replace(/^bin\s*[:\-]\s*/i, "");
  return stripped.trim().toUpperCase();
}

/**
 * Canonical barcode text printed on physical Bin rack labels (`A-MID` — no `BIN:` prefix).
 */
export function formatBinBarcode(code: string): string {
  return code.trim().toUpperCase();
}

/**
 * Load all active HomeBinRules for a warehouse WITH brand/category/product names so we can
 * both validate scans (`pickHomeBin`) and print human-readable rule badges in one query.
 */
export async function loadDetailedWarehouseBinRules(
  db: Db,
  warehouseId: string
): Promise<DetailedBinRuleRow[]> {
  const rows = await db.homeBinRule.findMany({
    where: {
      warehouseId,
      warehouse: { isActive: true },
      bin: { isActive: true },
    },
    select: {
      id: true,
      brandId: true,
      categoryId: true,
      productId: true,
      binId: true,
      brand: { select: { id: true, name: true } },
      category: { select: { id: true, name: true } },
      product: { select: { id: true, name: true, sku: true } },
      bin: {
        select: {
          id: true,
          code: true,
          name: true,
          directions: true,
          isAssemblyArea: true,
          nonAssemblable: true,
          warehouseId: true,
        },
      },
    },
  });
  log.debug("detailed warehouse bin rules loaded", { warehouseId, count: rows.length });
  return rows;
}

/**
 * Human-readable summary of the rules configured on a specific bin at settings level (`/bins`).
 */
export function summarizeBinRules(
  allWarehouseRules: DetailedBinRuleRow[],
  binId: string,
  nonAssemblable: boolean
): string {
  const mine = allWarehouseRules.filter((r) => r.binId === binId);
  const parts: string[] = [];

  for (const r of mine) {
    if (r.product) {
      parts.push(`${r.product.name} (${r.product.sku})`);
    } else if (r.brand && r.category) {
      parts.push(`${r.brand.name} · ${r.category.name}`);
    } else if (r.category) {
      parts.push(`All ${r.category.name}`);
    } else if (r.brand) {
      parts.push(`All ${r.brand.name}`);
    }
  }

  const deduped = [...new Set(parts)];
  const base =
    deduped.length === 0
      ? "General Bin (No Fixed Brand/Category Rule)"
      : deduped.length <= 2
        ? deduped.join(" + ")
        : `${deduped.slice(0, 2).join(" + ")} +${deduped.length - 2} more`;

  return nonAssemblable ? `${base} · No-Assembly` : base;
}

export interface AuditRuleValidationInput {
  activeBin: BinLocationRef;
  warehouseRules: DetailedBinRuleRow[];
  warehouseBinsById: Map<string, BinLocationRef>;
  product: {
    id: string;
    name: string;
    sku: string;
    brandId: string;
    categoryId: string;
    binId: string | null;
  };
  unit?: {
    id: string;
    unitCode: string;
    status?: string;
    warehouseId: string;
    warehouseName?: string | null;
    binId: string | null;
    assembledAt: Date | null;
    nonAssemblable: boolean;
  } | null;
}

export type AuditRuleValidationResult =
  | { allowed: true }
  | {
      allowed: false;
      mismatchReason: string;
      homeBin: BinLocationRef | null;
      homeBinRuleSummary: string | null;
    };

/**
 * Validate a scanned box/product barcode strictly against the Bin Rules configured on `/bins`
 * (`HomeBinRule` + `Bin.nonAssemblable`) — plan 0212, R4, Q1.
 */
export function validateScanAgainstBinRule(
  input: AuditRuleValidationInput
): AuditRuleValidationResult {
  const { activeBin, warehouseRules, warehouseBinsById, product, unit } = input;

  // 1. Check Warehouse HomeBinRule precedence (product > brand+category > category > brand)
  const matched = pickHomeBin(warehouseRules, {
    productId: product.id,
    brandId: product.brandId,
    categoryId: product.categoryId,
  });

  // Fallback home bin in THIS warehouse when no rule matched
  const fallbackBinId =
    (unit?.binId && warehouseBinsById.has(unit.binId) ? unit.binId : null) ??
    (product.binId && warehouseBinsById.has(product.binId) ? product.binId : null);
  const fallbackHomeBin = fallbackBinId ? warehouseBinsById.get(fallbackBinId) ?? null : null;

  // Case A: A HomeBinRule in this warehouse explicitly assigns this product to a DIFFERENT bin
  if (matched && matched.bin.id !== activeBin.id) {
    const targetBin = warehouseBinsById.get(matched.bin.id) ?? {
      id: matched.bin.id,
      code: matched.bin.code,
      name: matched.bin.name,
      floor: null,
      zone: null,
      directions: matched.bin.directions,
      nonAssemblable: matched.bin.nonAssemblable,
      warehouseId: matched.bin.warehouseId,
    };
    const targetRuleSummary = summarizeBinRules(warehouseRules, targetBin.id, targetBin.nonAssemblable);
    return {
      allowed: false,
      mismatchReason: `Bin rule (${matched.label}) assigns ${product.name} to Bin ${targetBin.code}, not ${activeBin.code}.`,
      homeBin: targetBin,
      homeBinRuleSummary: targetRuleSummary,
    };
  }

  // Case B: Active bin has HomeBinRules configured, and this product did NOT match activeBin
  const activeBinHasRules = warehouseRules.some((r) => r.binId === activeBin.id);
  if (activeBinHasRules && (!matched || matched.bin.id !== activeBin.id)) {
    const activeRuleSummary = summarizeBinRules(warehouseRules, activeBin.id, activeBin.nonAssemblable);
    const homeBin = fallbackHomeBin && fallbackHomeBin.id !== activeBin.id ? fallbackHomeBin : null;
    return {
      allowed: false,
      mismatchReason: `Bin ${activeBin.code} is rule-locked (${activeRuleSummary}); ${product.name} does not match this bin's rule.`,
      homeBin,
      homeBinRuleSummary: homeBin
        ? summarizeBinRules(warehouseRules, homeBin.id, homeBin.nonAssemblable)
        : null,
    };
  }

  // Case C: Active bin is configured as nonAssemblable on /bins, but scanned unit is already assembled
  if (activeBin.nonAssemblable && unit && unit.assembledAt !== null && !unit.nonAssemblable) {
    const homeBin = fallbackHomeBin && fallbackHomeBin.id !== activeBin.id ? fallbackHomeBin : null;
    return {
      allowed: false,
      mismatchReason: `Bin ${activeBin.code} is set to No-Assembly in settings, but ${unit.unitCode} is an assembled bicycle.`,
      homeBin,
      homeBinRuleSummary: homeBin
        ? summarizeBinRules(warehouseRules, homeBin.id, homeBin.nonAssemblable)
        : null,
    };
  }

  // Case D: Live unit is recorded in a DIFFERENT warehouse (RESET / LOST stickers hold 0 live
  // stock anywhere and are re-inducted wherever physically found during an audit).
  if (
    unit &&
    unit.status !== "RESET" &&
    unit.status !== "LOST" &&
    unit.warehouseId !== activeBin.warehouseId
  ) {
    const targetInThisWh = matched ? warehouseBinsById.get(matched.bin.id) ?? null : fallbackHomeBin;
    return {
      allowed: false,
      mismatchReason: `Unit ${unit.unitCode} is recorded under ${unit.warehouseName || "another warehouse"}, not this warehouse.`,
      homeBin: targetInThisWh && targetInThisWh.id !== activeBin.id ? targetInThisWh : null,
      homeBinRuleSummary:
        targetInThisWh && targetInThisWh.id !== activeBin.id
          ? summarizeBinRules(warehouseRules, targetInThisWh.id, targetInThisWh.nonAssemblable)
          : null,
    };
  }

  // Case E: Neither bin has a HomeBinRule, but product/unit has a different active Home Bin in this warehouse
  if (!matched && fallbackHomeBin && fallbackHomeBin.id !== activeBin.id) {
    return {
      allowed: false,
      mismatchReason: `${product.name} is assigned to Home Bin ${fallbackHomeBin.code}, not ${activeBin.code}.`,
      homeBin: fallbackHomeBin,
      homeBinRuleSummary: summarizeBinRules(
        warehouseRules,
        fallbackHomeBin.id,
        fallbackHomeBin.nonAssemblable
      ),
    };
  }

  return { allowed: true };
}

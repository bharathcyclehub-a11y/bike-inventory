// Shared contract between the /stock desktop workbench table, 393px mobile list, and quick-inspect panel.
// All three layouts render the SAME product with the SAME status, location, and condition semantics.

import { isLowStock } from "@/lib/reorder";
import type { AssemblyLevelValue } from "@/lib/assembly-level";

export interface StockProduct {
  id: string;
  sku: string;
  name: string;
  status: string;
  currentStock: number;
  reorderLevel: number;
  sellingPrice: number;
  mrp: number;
  /** Omitted by the API for anyone without `cost_price.view`. */
  costPrice?: number;
  category: { id?: string; name: string } | null;
  brand: { id: string; name: string } | null;
  bin: {
    id?: string;
    code: string;
    location: string;
    warehouse?: { id: string; name: string } | null;
  } | null;
  reorderQty: number;
  reorderVendorId: string | null;
  assemblyLevel: AssemblyLevelValue | null;
  assembledUnits: number;
  unassembledUnits: number;
  noAssemblyUnits: number;
}

export function stockColor(p: StockProduct) {
  if (p.currentStock <= 0) return "text-red-600";
  if (isLowStock(p)) return "text-amber-600";
  return "text-emerald-700";
}

export function stockBadge(p: StockProduct) {
  if (p.currentStock <= 0) return { variant: "danger" as const, label: "Out", textLabel: "0 Out" };
  if (isLowStock(p)) return { variant: "warning" as const, label: "Low", textLabel: `${p.currentStock.toLocaleString("en-IN")} Low` };
  return { variant: "success" as const, label: "In stock", textLabel: `${p.currentStock.toLocaleString("en-IN")} In stock` };
}

/** Left status accent edge on selected/critical rows. */
export function stockAccent(p: StockProduct) {
  if (p.status === "INACTIVE") return "border-l-slate-200";
  if (p.currentStock <= 0) return "border-l-red-500";
  if (isLowStock(p)) return "border-l-amber-400";
  return "border-l-emerald-500";
}

export function formatInr(amount: number) {
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 0,
  }).format(amount);
}

/** Total live units recorded across assembled, unassembled, and non-assemblable bins. */
export function liveUnitsCount(p: StockProduct) {
  return (p.assembledUnits ?? 0) + (p.unassembledUnits ?? 0) + (p.noAssemblyUnits ?? 0);
}

export function hasUnits(p: StockProduct) {
  return liveUnitsCount(p) > 0;
}

/** Stock quantity beyond recorded unit codes (`U-...`). */
export function withoutCodes(p: StockProduct) {
  return Math.max(0, p.currentStock - liveUnitsCount(p));
}

/** Structured location display matching Stitch ("Central Whse · Bin A-14" vs "Location not assigned"). */
export function formatLocationParts(p: StockProduct): {
  assigned: boolean;
  warehouseLabel: string;
  binLabel: string;
  compact: string;
} {
  if (!p.bin) {
    return {
      assigned: false,
      warehouseLabel: "",
      binLabel: "Location not assigned",
      compact: "Location not assigned",
    };
  }
  const wh = p.bin.warehouse?.name?.trim() || p.bin.location?.trim() || "";
  const binCode = p.bin.code.trim();
  const binDisplay = /^bin\b/i.test(binCode) ? binCode : `Bin ${binCode}`;
  return {
    assigned: true,
    warehouseLabel: wh,
    binLabel: binDisplay,
    compact: wh ? `${wh} · ${binDisplay}` : binDisplay,
  };
}

export type ConditionSummary =
  | { kind: "zero" }
  | { kind: "no-assembly"; noAssembly: number; uncoded: number }
  | { kind: "split"; assembled: number; unassembled: number; noAssembly: number; uncoded: number }
  | { kind: "unrecorded"; uncoded: number };

/**
 * Explicit condition classification (resolving the "A / U" dash ambiguity from the UI audit):
 * - `no-assembly`: all recorded units sit in non-assemblable bins ("No assembly required")
 * - `split`: explicit "N Assembled · M Unassembled"
 * - `unrecorded`: positive stock with zero unit codes ("Unit codes not recorded")
 * - `zero`: 0 stock and 0 live units ("0 Assembled · 0 Unassembled")
 */
export function describeCondition(p: StockProduct): ConditionSummary {
  const uncoded = withoutCodes(p);
  if (hasUnits(p)) {
    if (p.noAssemblyUnits > 0 && p.assembledUnits === 0 && p.unassembledUnits === 0) {
      return { kind: "no-assembly", noAssembly: p.noAssemblyUnits, uncoded };
    }
    return {
      kind: "split",
      assembled: p.assembledUnits,
      unassembled: p.unassembledUnits,
      noAssembly: p.noAssemblyUnits,
      uncoded,
    };
  }
  if (p.currentStock > 0) {
    return { kind: "unrecorded", uncoded: p.currentStock };
  }
  return { kind: "zero" };
}

export type StockSortKey = "name" | "sellingPrice" | "costPrice" | "currentStock";
export interface StockSort {
  sortBy: StockSortKey;
  sortOrder: "asc" | "desc";
}
export const DEFAULT_STOCK_SORT: StockSort = { sortBy: "currentStock", sortOrder: "desc" };

export interface StockRowContext {
  showCost: boolean;
  selectMode: boolean;
  selectedIds: Set<string>;
  onToggleSelect: (id: string) => void;
  /** Inspected product ID for the desktop Right Docked Quick-Inspect Panel. */
  inspectedId?: string | null;
  onInspect?: (p: StockProduct) => void;
  /** Where "View full product details" navigates (`/stock/[id]?returnTo=...`). */
  hrefFor: (p: StockProduct) => string;
  busyId: string | null;
  mayReorder: boolean;
  mayAssemblyLevel: boolean;
  mayDeactivate: boolean;
  mayAddStock: boolean;
  onAddStock: (p: StockProduct) => void;
  onReorder: (p: StockProduct) => void;
  onAssemblyLevel: (p: StockProduct) => void;
  onSetStatus: (p: StockProduct, status: "ACTIVE" | "INACTIVE") => void;
  onPrintLabels?: (p: StockProduct) => void;
}

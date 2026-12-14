"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  ArrowRightLeft,
  ArrowUpRight,
  Check,
  Copy,
  Loader2,
  PackagePlus,
  Printer,
  QrCode,
  Store,
  Warehouse as WarehouseIcon,
  Wrench,
  X,
} from "lucide-react";
import { apiTry } from "@/lib/api-client";
import { isPlaceholderBrand, isPlaceholderCategory } from "@/lib/import-placeholders";
import { isLowStock } from "@/lib/reorder";
import { assemblyLevelLabel } from "@/lib/assembly-level";
import {
  describeCondition,
  formatInr,
  hasUnits,
  liveUnitsCount,
  type StockProduct,
} from "./stock-row";

interface LocationNode {
  warehouseId: string;
  warehouseName: string;
  warehouseKind: "FLOOR" | "GODOWN";
  storeName: string;
  quantity: number;
  reservedQuantity: number;
  assembled: number;
  unassembled: number;
  noAssembly: number;
  binCodes: string[];
}

interface ProductInspectDetail {
  id: string;
  reservedStock: number;
  locationBreakdown?: LocationNode[];
}

/**
 * Desktop 350px Right Docked Quick-Inspect Panel (`a_inventory_workbench` Stitch design).
 * Displays scoped quantity, live per-warehouse/bin location breakdown, explicit assembly/condition
 * state, and quick operational actions without losing the user's table scroll or filters.
 */
export function StockInspectPanel({
  product,
  scopeActive,
  detailHref,
  canCreateTransfer,
  mayAddStock,
  onAddStock,
  onPrintLabels,
  onClose,
}: {
  product: StockProduct;
  scopeActive: boolean;
  detailHref: string;
  canCreateTransfer: boolean;
  mayAddStock: boolean;
  onAddStock: (p: StockProduct) => void;
  onPrintLabels?: (p: StockProduct) => void;
  onClose: () => void;
}) {
  const cacheRef = useRef<Map<string, ProductInspectDetail>>(new Map());
  const [detail, setDetail] = useState<ProductInspectDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const cached = cacheRef.current.get(product.id);
    if (cached) {
      setDetail(cached);
      setLoading(false);
      return;
    }
    setLoading(true);
    apiTry<ProductInspectDetail>(`/api/products/${product.id}`).then(({ data }) => {
      if (cancelled) return;
      if (data) {
        cacheRef.current.set(product.id, data);
        setDetail(data);
      }
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [product.id]);

  const cond = describeCondition(product);
  const low = product.currentStock > 0 && isLowStock(product);
  const out = product.currentStock <= 0;

  const brandValid =
    product.brand && !isPlaceholderBrand(product.brand.name) ? product.brand.name : null;
  const catValid =
    product.category && !isPlaceholderCategory(product.category.name) ? product.category.name : null;

  const nodes = detail?.locationBreakdown ?? [];

  async function copySku() {
    try {
      await navigator.clipboard.writeText(product.sku);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard blocked in non-secure context; ignore silently
    }
  }

  return (
    <aside
      aria-label={`Quick details for ${product.name}`}
      className="w-[350px] shrink-0 bg-white rounded-xl border border-slate-200 shadow-xs flex flex-col p-4 sticky top-4 max-h-[calc(100vh-2rem)] overflow-y-auto"
    >
      {/* Panel Header */}
      <div className="flex items-start justify-between gap-2 pb-3 border-b border-slate-200">
        <div className="flex flex-col min-w-0">
          <div className="flex flex-wrap items-center gap-1.5 mb-1">
            {catValid && (
              <span className="px-1.5 py-0.5 rounded bg-slate-100 text-[10px] font-semibold uppercase tracking-wider text-slate-800">
                {catValid}
              </span>
            )}
            {brandValid && <span className="text-xs font-medium text-slate-500">{brandValid}</span>}
          </div>
          <h2 className="text-base font-bold text-slate-900 leading-snug break-words">
            {product.name}
          </h2>
          <div className="flex items-center gap-2 mt-1">
            <span className="font-mono text-xs font-medium text-slate-600 tabular-nums">
              {product.sku}
            </span>
            <button
              type="button"
              onClick={() => void copySku()}
              aria-label="Copy SKU"
              title="Copy SKU"
              className="p-1 rounded text-slate-400 hover:text-slate-800 hover:bg-slate-100 transition-colors cursor-pointer"
            >
              {copied ? (
                <Check className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
              ) : (
                <Copy className="h-3.5 w-3.5" aria-hidden="true" />
              )}
            </button>
            {onPrintLabels && hasUnits(product) ? (
              <button
                type="button"
                onClick={() => onPrintLabels(product)}
                aria-label="Print cycle barcode labels"
                title="Print cycle barcode labels"
                className="p-1 rounded text-[#185ad8] hover:bg-blue-50 transition-colors cursor-pointer"
              >
                <Printer className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            ) : (
              <Link
                href={`/stock/${product.id}/barcode`}
                aria-label="Open barcode label"
                title="Open barcode label"
                className="p-1 rounded text-slate-400 hover:text-slate-800 hover:bg-slate-100 transition-colors"
              >
                <QrCode className="h-3.5 w-3.5" aria-hidden="true" />
              </Link>
            )}
            <span className="ml-auto text-xs font-semibold text-slate-700 tabular-nums">
              {formatInr(product.sellingPrice)}
            </span>
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close quick inspect panel"
          className="p-1.5 -mr-1 -mt-1 rounded-lg text-slate-400 hover:text-slate-900 hover:bg-slate-100 transition-colors cursor-pointer shrink-0"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>

      {/* Scoped / Total Quantity Strip */}
      <div className="py-3 border-b border-slate-200">
        <div className="p-3 rounded-lg bg-slate-50 border border-slate-200/70 flex items-center justify-between tabular-nums">
          <div className="flex flex-col">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
              {scopeActive ? "Scoped Quantity" : "Total Quantity"}
            </span>
            <span className="text-3xl font-bold text-slate-900 leading-none mt-1">
              {product.currentStock.toLocaleString("en-IN")}
            </span>
          </div>
          <div className="text-right">
            <span className="text-[11px] font-medium text-slate-500">
              {scopeActive ? "total units in scope" : "total units across stores"}
            </span>
            <div className="flex items-center justify-end gap-1.5 mt-1 text-xs font-semibold">
              {out ? (
                <>
                  <span className="w-2 h-2 rounded-full bg-red-600" aria-hidden="true" />
                  <span className="text-red-700">Out of stock</span>
                </>
              ) : low ? (
                <>
                  <span className="w-2 h-2 rounded-full bg-amber-500" aria-hidden="true" />
                  <span className="text-amber-800">Low stock (@{product.reorderLevel})</span>
                </>
              ) : (
                <>
                  <span className="w-2 h-2 rounded-full bg-emerald-600" aria-hidden="true" />
                  <span className="text-slate-900">Healthy level</span>
                </>
              )}
            </div>
            {(detail?.reservedStock ?? 0) > 0 && (
              <p className="text-[11px] text-amber-700 mt-0.5">
                {detail!.reservedStock} reserved for deliveries
              </p>
            )}
          </div>
        </div>
      </div>

      {/* Location Breakdown */}
      <div className="py-3 border-b border-slate-200 flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
            Location Breakdown
          </span>
          <span className="text-[11px] text-slate-400 tabular-nums">
            {loading ? "Loading…" : `${nodes.length} active ${nodes.length === 1 ? "node" : "nodes"}`}
          </span>
        </div>

        {loading ? (
          <div className="py-4 flex items-center justify-center text-xs text-slate-400 gap-1.5">
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            <span>Loading warehouse holdings…</span>
          </div>
        ) : nodes.length === 0 ? (
          <div className="p-2.5 rounded-lg bg-slate-50 text-xs text-slate-500">
            {product.bin
              ? `Assigned home bin: ${product.bin.code} (${product.bin.location || "0 units on hand"})`
              : "No active warehouse stock or home bin assigned."}
          </div>
        ) : (
          <div className="flex flex-col gap-1.5">
            {nodes.map((node) => {
              const Icon = node.warehouseKind === "FLOOR" ? Store : WarehouseIcon;
              const binSuffix =
                node.binCodes.length > 0
                  ? ` · Bin ${node.binCodes.slice(0, 2).join(", ")}${node.binCodes.length > 2 ? ` +${node.binCodes.length - 2}` : ""}`
                  : product.bin?.warehouse?.id === node.warehouseId
                    ? ` · Bin ${product.bin.code}`
                    : "";
              const hasNodeUnits = node.assembled + node.unassembled + node.noAssembly > 0;
              return (
                <div
                  key={node.warehouseId}
                  className="p-2.5 rounded-lg bg-slate-50 border border-slate-200/60 flex flex-col gap-1 tabular-nums"
                >
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <Icon className="h-3.5 w-3.5 text-slate-500 shrink-0" aria-hidden="true" />
                      <span className="font-semibold text-slate-900 truncate" title={`${node.warehouseName}${binSuffix}`}>
                        {node.warehouseName}
                        {binSuffix}
                      </span>
                    </div>
                    <span className="font-mono font-semibold text-slate-900 shrink-0">
                      {node.quantity.toLocaleString("en-IN")} {node.quantity === 1 ? "unit" : "units"}
                    </span>
                  </div>
                  <div className="flex items-center justify-between text-[11px] text-slate-500 pl-5">
                    {hasNodeUnits ? (
                      node.noAssembly > 0 && node.assembled === 0 && node.unassembled === 0 ? (
                        <span>No assembly required</span>
                      ) : (
                        <>
                          <span>{node.assembled} Assembled</span>
                          <span>{node.unassembled} Unassembled</span>
                        </>
                      )
                    ) : (
                      <span>Unit codes not recorded</span>
                    )}
                    {node.reservedQuantity > 0 && (
                      <span className="text-amber-700 font-medium">{node.reservedQuantity} reserved</span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Condition & Assembly State */}
      <div className="py-3 border-b border-slate-200 flex flex-col gap-2">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
          Condition &amp; Assembly State
        </span>
        <div className="p-2.5 rounded-lg bg-blue-50/50 border border-blue-100 flex flex-col gap-1.5">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-900 tabular-nums">
            <Wrench className="h-3.5 w-3.5 text-slate-600 shrink-0" aria-hidden="true" />
            <span>
              {cond.kind === "split"
                ? `${cond.assembled} Assembled · ${cond.unassembled} In Box (Unassembled)`
                : cond.kind === "no-assembly"
                  ? "No assembly required (non-assemblable bin)"
                  : cond.kind === "unrecorded"
                    ? "Unit codes not recorded"
                    : "0 Assembled · 0 Unassembled"}
            </span>
          </div>
          <p className="text-xs text-slate-600 leading-relaxed">
            {cond.kind === "unrecorded"
              ? "Stock without unit codes is excluded from the Condition view until a bin stock audit generates unit codes."
              : product.assemblyLevel
                ? `Configured build standard: ${assemblyLevelLabel(product.assemblyLevel)}.`
                : "Build standard not set yet — next assignment on Assembly Line will ask."}
          </p>
        </div>
      </div>

      {/* Contextual Action Buttons */}
      <div className="pt-3 flex flex-col gap-2 mt-auto">
        {onPrintLabels && hasUnits(product) && (
          <button
            type="button"
            onClick={() => onPrintLabels(product)}
            className="w-full h-10 px-4 rounded-lg border border-blue-200 bg-blue-50/80 hover:bg-blue-100 text-[#185ad8] text-xs font-bold inline-flex items-center justify-center gap-2 transition-colors cursor-pointer"
          >
            <Printer className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Print Cycle Labels ({liveUnitsCount(product)})</span>
          </button>
        )}
        <Link
          href={detailHref}
          className="w-full h-11 px-4 rounded-lg bg-[#185ad8] hover:bg-[#1047b3] text-white text-sm font-semibold inline-flex items-center justify-center gap-2 shadow-xs transition-colors focus-visible:outline-2 focus-visible:outline-blue-600"
        >
          <span>View full product details</span>
          <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
        </Link>
        {(canCreateTransfer || (mayAddStock && product.status === "ACTIVE")) && (
          <div
            className={`grid gap-2 ${
              canCreateTransfer && mayAddStock && product.status === "ACTIVE" ? "grid-cols-2" : "grid-cols-1"
            }`}
          >
            {canCreateTransfer && (
              <Link
                href="/transfers/new"
                className="h-10 px-3 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 text-xs font-semibold text-slate-800 inline-flex items-center justify-center gap-1.5 transition-colors"
              >
                <ArrowRightLeft className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Log transfer</span>
              </Link>
            )}
            {mayAddStock && product.status === "ACTIVE" && (
              <button
                type="button"
                onClick={() => onAddStock(product)}
                className="h-10 px-3 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 text-xs font-semibold text-slate-800 inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
              >
                <PackagePlus className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Adjust stock</span>
              </button>
            )}
          </div>
        )}
      </div>
    </aside>
  );
}

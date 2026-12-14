"use client";

import { useState } from "react";
import Link from "next/link";
import {
  AlertTriangle,
  ArrowUpRight,
  CheckSquare,
  ChevronRight,
  ChevronUp,
  QrCode,
  Square,
  Wrench,
} from "lucide-react";
import { isPlaceholderBrand, isPlaceholderCategory } from "@/lib/import-placeholders";
import { isLowStock } from "@/lib/reorder";
import { assemblyLevelLabel } from "@/lib/assembly-level";
import {
  describeCondition,
  formatInr,
  formatLocationParts,
  type StockProduct,
  type StockRowContext,
} from "./stock-row";
import { rowActions } from "./stock-table";

/**
 * 393px Quantity-First Mobile Inventory List (`b_phone_inventory_quantity_first_2` Stitch design).
 * Keeps Product & SKU (50%), Stock (18%), and Location (32%) visible together with ZERO
 * horizontal scrolling, and expands pricing + explicit condition + actions inline on tap.
 */
export function StockMobileList({
  products,
  ctx,
}: {
  products: StockProduct[];
  ctx: StockRowContext;
}) {
  const [expandedId, setExpandedId] = useState<string | null>(null);

  return (
    <section aria-label="Products list" className="flex flex-col gap-2">
      {/* 3-Column Header Strip (50% | 18% | 32%) */}
      <div className="flex items-center px-3 py-2 rounded-lg bg-slate-100 border border-slate-200/80 text-[11px] font-semibold uppercase tracking-[0.04em] text-slate-600">
        <div className="w-[50%] min-w-0 pr-1">Product &amp; SKU</div>
        <div className="w-[18%] text-right pr-2">Stock</div>
        <div className="w-[32%] text-right">Location</div>
      </div>

      <div className="flex flex-col gap-2">
        {products.map((p) => {
          const isExpanded = !ctx.selectMode && expandedId === p.id;
          const selected = ctx.selectedIds.has(p.id);
          const loc = formatLocationParts(p);
          const cond = describeCondition(p);
          const low = p.currentStock > 0 && isLowStock(p);
          const out = p.currentStock <= 0;
          const actions = rowActions(p, ctx);

          const brandValid = p.brand && !isPlaceholderBrand(p.brand.name) ? p.brand.name : null;
          const catValid = p.category && !isPlaceholderCategory(p.category.name) ? p.category.name : null;

          return (
            <article
              key={p.id}
              className={`rounded-xl border bg-white shadow-xs overflow-hidden transition-colors ${
                ctx.selectMode && selected
                  ? "border-blue-600 ring-1 ring-blue-600"
                  : isExpanded
                    ? "border-slate-300"
                    : "border-slate-200"
              }`}
            >
              {/* Primary 3-Column Row Button */}
              <button
                type="button"
                aria-expanded={ctx.selectMode ? undefined : isExpanded}
                onClick={() => {
                  if (ctx.selectMode) {
                    ctx.onToggleSelect(p.id);
                    return;
                  }
                  setExpandedId((prev) => (prev === p.id ? null : p.id));
                }}
                className={`w-full min-h-[74px] p-3 flex items-center text-left transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-blue-600 focus-visible:-outline-offset-2 ${
                  isExpanded ? "bg-slate-50" : "active:bg-slate-50"
                }`}
              >
                {/* 50% Product & SKU */}
                <div className="w-[50%] min-w-0 pr-2 flex items-start gap-2">
                  {ctx.selectMode && (
                    <span className="mt-0.5 shrink-0">
                      {selected ? (
                        <CheckSquare className="h-4.5 w-4.5 text-blue-600" aria-hidden="true" />
                      ) : (
                        <Square className="h-4.5 w-4.5 text-slate-300" aria-hidden="true" />
                      )}
                    </span>
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      {isExpanded && (
                        <span className="w-1.5 h-1.5 rounded-full bg-slate-900 shrink-0" aria-hidden="true" />
                      )}
                      <h2 className="text-sm font-bold text-slate-900 leading-snug line-clamp-2 break-words">
                        {p.name}
                      </h2>
                    </div>
                    <span className="block font-mono text-xs text-slate-500 mt-0.5 truncate tabular-nums">
                      {p.sku}
                    </span>
                  </div>
                </div>

                {/* 18% Stock */}
                <div className="w-[18%] flex flex-col items-end justify-center pr-2 tabular-nums">
                  {out ? (
                    <>
                      <span className="text-base font-bold text-slate-400 leading-tight">0</span>
                      <span className="mt-0.5 px-1.5 py-0.5 rounded bg-red-600 text-white text-[10px] font-bold uppercase tracking-wider">
                        Out
                      </span>
                    </>
                  ) : low ? (
                    <>
                      <span className="text-base font-bold text-red-600 leading-tight">
                        {p.currentStock.toLocaleString("en-IN")}
                      </span>
                      <span className="mt-0.5 px-1.5 py-0.5 rounded bg-red-100 text-red-800 text-[10px] font-bold uppercase tracking-wider">
                        Low
                      </span>
                    </>
                  ) : (
                    <>
                      <span className="text-base font-bold text-slate-900 leading-tight">
                        {p.currentStock.toLocaleString("en-IN")}
                      </span>
                      <span className="text-[11px] text-slate-500">units</span>
                    </>
                  )}
                </div>

                {/* 32% Location + Expand Affordance */}
                <div className="w-[32%] flex items-center justify-end gap-1 text-right min-w-0">
                  {loc.assigned ? (
                    <div className="flex flex-col items-end min-w-0">
                      {loc.warehouseLabel && (
                        <span className="text-xs font-semibold text-slate-900 truncate max-w-full">
                          {loc.warehouseLabel}
                        </span>
                      )}
                      <span className="font-mono text-[11px] text-slate-500 truncate max-w-full tabular-nums">
                        {loc.binLabel}
                      </span>
                    </div>
                  ) : (
                    <div className="flex items-center justify-end gap-1 min-w-0">
                      <span className="text-[11px] font-medium text-red-700 leading-tight text-right">
                        Location not assigned
                      </span>
                      <AlertTriangle className="h-4 w-4 text-red-600 shrink-0" aria-hidden="true" />
                    </div>
                  )}
                  {!ctx.selectMode &&
                    (isExpanded ? (
                      <ChevronUp className="h-4 w-4 text-slate-900 shrink-0" aria-hidden="true" />
                    ) : (
                      <ChevronRight className="h-4 w-4 text-slate-400 shrink-0" aria-hidden="true" />
                    ))}
                </div>
              </button>

              {/* Inline Expanded Details */}
              {isExpanded && (
                <div className="p-3.5 border-t border-slate-100 bg-white flex flex-col gap-3">
                  {/* Selling Price (+ optional Cost & Brand/Category) */}
                  <div className="flex items-center justify-between gap-2 p-2.5 rounded-lg bg-slate-50 border border-slate-200/70 tabular-nums">
                    <div>
                      <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 block">
                        Selling Price
                      </span>
                      {(brandValid || catValid) && (
                        <span className="text-xs text-slate-600 mt-0.5 block">
                          {[brandValid, catValid].filter(Boolean).join(" · ")}
                        </span>
                      )}
                    </div>
                    <div className="text-right">
                      <span className="text-lg font-bold text-slate-900">{formatInr(p.sellingPrice)}</span>
                      {p.mrp > 0 && p.mrp !== p.sellingPrice && (
                        <span className="block text-[11px] text-slate-400 line-through">
                          MRP {formatInr(p.mrp)}
                        </span>
                      )}
                      {ctx.showCost && (p.costPrice ?? 0) > 0 && (
                        <span className="block text-[11px] text-slate-500">
                          Cost {formatInr(p.costPrice ?? 0)}
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Explicit Condition Block */}
                  <div className="flex flex-col gap-1.5">
                    <div className="flex items-center gap-1.5 text-slate-900">
                      <QrCode className="h-4 w-4 text-slate-500 shrink-0" aria-hidden="true" />
                      <span className="text-xs font-semibold">
                        {cond.kind === "unrecorded"
                          ? "Condition: Unit codes not recorded"
                          : cond.kind === "no-assembly"
                            ? "Condition: No assembly required"
                            : cond.kind === "split"
                              ? `Condition: ${cond.assembled} Assembled · ${cond.unassembled} Unassembled`
                              : "Condition: 0 in stock"}
                      </span>
                    </div>
                    {cond.kind === "unrecorded" && (
                      <p className="text-[11px] text-slate-500 pl-5">
                        Stock is counted, but individual unit codes are not recorded yet. A bin stock audit creates unit codes.
                      </p>
                    )}
                    <div className="flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg bg-slate-50 text-xs text-slate-600 tabular-nums">
                      <span className="inline-flex items-center gap-1.5">
                        <Wrench className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
                        <span>
                          Known assembled: {cond.kind === "split" ? cond.assembled : "—"} · Unassembled:{" "}
                          {cond.kind === "split" ? cond.unassembled : "—"}
                        </span>
                      </span>
                      {p.assemblyLevel && (
                        <span className="text-[11px] font-medium text-slate-700">
                          {assemblyLevelLabel(p.assemblyLevel)}
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Primary Action: View Full Product Details (min 44px touch target) */}
                  <Link
                    href={ctx.hrefFor(p)}
                    className="min-h-[44px] w-full px-4 rounded-lg bg-[#185ad8] hover:bg-[#1047b3] text-white text-sm font-semibold inline-flex items-center justify-center gap-2 shadow-xs transition-colors focus-visible:outline-2 focus-visible:outline-blue-600"
                  >
                    <span>View full product details</span>
                    <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
                  </Link>

                  {/* Quick Row Actions (when permitted) */}
                  {actions.length > 0 && (
                    <div className={`grid gap-2 pt-0.5 ${actions.length === 1 ? "grid-cols-1" : "grid-cols-2"}`}>
                      {actions.map((act) => (
                        <button
                          key={act.key}
                          type="button"
                          disabled={ctx.busyId === p.id}
                          onClick={() => act.onSelect()}
                          className={`min-h-[44px] px-3 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold inline-flex items-center justify-center gap-1.5 transition-colors disabled:opacity-50 ${act.tone ?? "text-slate-700"}`}
                        >
                          {act.icon}
                          <span>{act.label}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </article>
          );
        })}
      </div>
    </section>
  );
}

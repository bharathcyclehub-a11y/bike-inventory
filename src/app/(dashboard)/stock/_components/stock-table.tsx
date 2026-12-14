"use client";

import { useId } from "react";
import Link from "next/link";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  CheckSquare,
  EyeOff,
  HelpCircle,
  PackagePlus,
  Printer,
  RefreshCw,
  RotateCcw,
  Square,
  Wrench,
} from "lucide-react";
import { isPlaceholderBrand, isPlaceholderCategory } from "@/lib/import-placeholders";
import { isLowStock } from "@/lib/reorder";
import { assemblyLevelLabel } from "@/lib/assembly-level";
import { createLogger } from "@/lib/logger";
import {
  describeCondition,
  formatInr,
  formatLocationParts,
  hasUnits,
  liveUnitsCount,
  type StockProduct,
  type StockRowContext,
  type StockSort,
  type StockSortKey,
} from "./stock-row";
import { StockRowMenu, type StockRowMenuItem } from "./stock-row-menu";

const log = createLogger("stock:table");

export function rowActions(p: StockProduct, ctx: StockRowContext): StockRowMenuItem[] {
  const items: StockRowMenuItem[] = [];
  if (ctx.onPrintLabels && hasUnits(p)) {
    items.push({
      key: "print-labels",
      label: `Print cycle labels (${liveUnitsCount(p)})`,
      tone: "text-[#185ad8]",
      icon: <Printer className="h-4 w-4" />,
      onSelect: () => ctx.onPrintLabels!(p),
    });
  }
  if (ctx.mayAddStock && p.status === "ACTIVE") {
    items.push({
      key: "add-stock",
      label: "Adjust stock (+/-)",
      tone: "text-emerald-700",
      icon: <PackagePlus className="h-4 w-4" />,
      onSelect: () => ctx.onAddStock(p),
    });
  }
  if (ctx.mayReorder) {
    items.push({
      key: "reorder",
      label: "Reorder settings",
      tone: "text-blue-700",
      icon: <RefreshCw className="h-4 w-4" />,
      onSelect: () => ctx.onReorder(p),
    });
  }
  if (ctx.mayAssemblyLevel) {
    items.push({
      key: "assembly-level",
      label: p.assemblyLevel ? "Assembly level" : "Set assembly level",
      tone: p.assemblyLevel ? "text-slate-700" : "text-amber-700",
      icon: <Wrench className="h-4 w-4" />,
      onSelect: () => ctx.onAssemblyLevel(p),
    });
  }
  if (ctx.mayDeactivate && p.status === "ACTIVE") {
    items.push({
      key: "deactivate",
      label: "Deactivate",
      tone: "text-slate-700",
      icon: <EyeOff className="h-4 w-4" />,
      onSelect: () => ctx.onSetStatus(p, "INACTIVE"),
    });
  }
  if (ctx.mayDeactivate && p.status === "INACTIVE") {
    items.push({
      key: "restore",
      label: "Restore",
      tone: "text-green-700",
      icon: <RotateCcw className="h-4 w-4" />,
      onSelect: () => ctx.onSetStatus(p, "ACTIVE"),
    });
  }
  return items;
}

function SortHeader({
  label,
  sortKey,
  sort,
  onSort,
  align = "left",
  className = "",
}: {
  label: string;
  sortKey: StockSortKey;
  sort: StockSort;
  onSort: (key: StockSortKey) => void;
  align?: "left" | "right";
  className?: string;
}) {
  const active = sort.sortBy === sortKey;
  // Per sortable-table guidance: set aria-sort ONLY on the actively sorted <th>; omit on others.
  const ariaSort = active ? (sort.sortOrder === "asc" ? "ascending" : "descending") : undefined;

  return (
    <th
      scope="col"
      aria-sort={ariaSort}
      className={`p-0 font-semibold ${align === "right" ? "text-right" : "text-left"} ${className}`}
    >
      <button
        type="button"
        onClick={() => {
          log.debug("sort header clicked", { sortKey, wasActive: active, sortOrder: sort.sortOrder });
          onSort(sortKey);
        }}
        className={`w-full min-h-[36px] py-2.5 px-3 inline-flex items-center gap-1 text-[11px] font-semibold uppercase tracking-[0.04em] transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-blue-600 focus-visible:-outline-offset-2 ${
          align === "right" ? "justify-end flex-row-reverse" : "justify-start"
        } ${active ? "text-slate-900" : "text-slate-600 hover:text-slate-900"}`}
      >
        <span>{label}</span>
        {active &&
          (sort.sortOrder === "asc" ? (
            <ArrowUp className="h-3 w-3 shrink-0" aria-hidden="true" />
          ) : (
            <ArrowDown className="h-3 w-3 shrink-0" aria-hidden="true" />
          ))}
      </button>
    </th>
  );
}

export function StockTable({
  products,
  ctx,
  sort,
  onSort,
}: {
  products: StockProduct[];
  ctx: StockRowContext;
  sort: StockSort;
  onSort: (key: StockSortKey) => void;
}) {
  const captionId = useId();
  const showActions =
    !ctx.selectMode &&
    (Boolean(ctx.onPrintLabels) || ctx.mayAddStock || ctx.mayReorder || ctx.mayAssemblyLevel || ctx.mayDeactivate);

  function handleRowClick(p: StockProduct) {
    if (ctx.selectMode) {
      ctx.onToggleSelect(p.id);
      return;
    }
    if (ctx.onInspect) {
      ctx.onInspect(p);
    }
  }

  return (
    <div
      role="region"
      aria-labelledby={captionId}
      tabIndex={0}
      className="w-full max-w-full overflow-x-auto max-h-[70vh] overscroll-contain focus-visible:outline-2 focus-visible:outline-blue-600"
    >
      <table className="w-full min-w-[52rem] border-collapse text-left text-sm">
        <caption id={captionId} className="sr-only">
          Stock and inventory catalogue products
        </caption>
        <thead className="sticky top-0 z-10 bg-slate-50 border-b border-slate-300">
          <tr>
            {ctx.selectMode && (
              <th scope="col" className="py-2.5 px-3 w-10 text-center">
                <span className="sr-only">Select</span>
              </th>
            )}
            <SortHeader label="Product & SKU" sortKey="name" sort={sort} onSort={onSort} className="w-[30%]" />
            <SortHeader label="Stock units" sortKey="currentStock" sort={sort} onSort={onSort} className="w-[14%]" />
            <th
              scope="col"
              className="py-2.5 px-3 text-[11px] font-semibold uppercase tracking-[0.04em] text-slate-600 w-[21%]"
            >
              Location
            </th>
            <SortHeader
              label="Selling price"
              sortKey="sellingPrice"
              sort={sort}
              onSort={onSort}
              align="right"
              className="w-[12%]"
            />
            {ctx.showCost && (
              <SortHeader
                label="Cost"
                sortKey="costPrice"
                sort={sort}
                onSort={onSort}
                align="right"
                className="w-[10%]"
              />
            )}
            <th
              scope="col"
              className="py-2.5 px-3 text-[11px] font-semibold uppercase tracking-[0.04em] text-slate-600 w-[18%]"
            >
              Condition
            </th>
            {showActions && (
              <th scope="col" className="py-2.5 px-2 w-11 text-center">
                <span className="sr-only">Actions</span>
              </th>
            )}
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-200 bg-white text-slate-900">
          {products.map((p) => {
            const selected = ctx.selectedIds.has(p.id);
            const inspected = !ctx.selectMode && ctx.inspectedId === p.id;
            const busy = ctx.busyId === p.id;
            const loc = formatLocationParts(p);
            const cond = describeCondition(p);
            const low = p.currentStock > 0 && isLowStock(p);
            const out = p.currentStock <= 0;

            const brandValid = p.brand && !isPlaceholderBrand(p.brand.name) ? p.brand.name : null;
            const catValid = p.category && !isPlaceholderCategory(p.category.name) ? p.category.name : null;
            const metaLine = [brandValid, catValid].filter(Boolean).join(" / ");

            return (
              <tr
                key={p.id}
                onClick={() => handleRowClick(p)}
                aria-selected={ctx.selectMode ? selected : inspected ? true : undefined}
                className={`cursor-pointer transition-colors ${
                  ctx.selectMode && selected
                    ? "bg-blue-50/70 border-l-[3px] border-l-blue-600"
                    : inspected
                      ? "bg-blue-50/60 border-l-[3px] border-l-slate-900"
                      : "hover:bg-slate-50/90"
                }`}
              >
                {ctx.selectMode && (
                  <td className="py-2.5 px-3 text-center">
                    {selected ? (
                      <CheckSquare className="h-4.5 w-4.5 text-slate-900 inline-block" aria-label="Selected" />
                    ) : (
                      <Square className="h-4.5 w-4.5 text-slate-300 inline-block" aria-label="Not selected" />
                    )}
                  </td>
                )}

                {/* 1. Product & SKU */}
                <td className="py-2.5 px-3 min-w-[14rem] max-w-[22rem]">
                  <div className="flex items-start gap-2 min-w-0">
                    {inspected && (
                      <span className="mt-1 w-1 h-5 rounded-full bg-slate-900 shrink-0" aria-hidden="true" />
                    )}
                    <div className="min-w-0 flex-1">
                      {ctx.selectMode ? (
                        <p className="text-sm font-semibold text-slate-900 line-clamp-1" title={p.name}>
                          {p.name}
                        </p>
                      ) : (
                        <Link
                          href={ctx.hrefFor(p)}
                          onClick={(e) => e.stopPropagation()}
                          className="text-sm font-semibold text-slate-900 hover:underline line-clamp-1 focus-visible:outline-2 focus-visible:outline-blue-600 rounded"
                          title={`Open full details for ${p.name}`}
                        >
                          {p.name}
                        </Link>
                      )}
                      <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-500 tabular-nums">
                        <span className="font-mono font-medium text-slate-600">{p.sku}</span>
                        {metaLine && (
                          <>
                            <span className="text-slate-300" aria-hidden="true">·</span>
                            <span className="truncate max-w-[12rem] text-slate-500">{metaLine}</span>
                          </>
                        )}
                        {p.reorderLevel > 0 && (
                          <span className="text-[11px] text-slate-400">
                            Reorder @{p.reorderLevel}
                          </span>
                        )}
                        {p.assemblyLevel && (
                          <span className="inline-flex items-center gap-0.5 text-[11px] text-slate-500">
                            <Wrench className="h-2.5 w-2.5" aria-hidden="true" />
                            {assemblyLevelLabel(p.assemblyLevel)}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                </td>

                {/* 2. Stock units (Quantity-first beside Product per Stitch) */}
                <td className="py-2.5 px-3 whitespace-nowrap tabular-nums">
                  {out ? (
                    <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-slate-100 border border-slate-200 text-[11px] font-semibold text-slate-500">
                      <span className="w-1.5 h-1.5 rounded-full bg-slate-400" aria-hidden="true" />
                      <span>0 Out</span>
                    </span>
                  ) : low ? (
                    <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-red-50 border border-red-200 text-[11px] font-semibold text-red-700">
                      <span className="w-1.5 h-1.5 rounded-full bg-red-600" aria-hidden="true" />
                      <span>{p.currentStock.toLocaleString("en-IN")} Low</span>
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-emerald-50/80 border border-emerald-200 text-[11px] font-semibold text-slate-900">
                      <span className="w-1.5 h-1.5 rounded-full bg-emerald-600" aria-hidden="true" />
                      <span>{p.currentStock.toLocaleString("en-IN")} In stock</span>
                    </span>
                  )}
                </td>

                {/* 3. Location */}
                <td className="py-2.5 px-3 whitespace-nowrap">
                  {loc.assigned ? (
                    <span
                      className="inline-block max-w-[13rem] truncate px-2 py-0.5 rounded bg-slate-100 text-xs font-medium text-slate-800 tabular-nums"
                      title={loc.compact}
                    >
                      {loc.compact}
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-red-50 border border-red-200/80 text-[11px] font-semibold text-red-800">
                      <AlertTriangle className="h-3 w-3 shrink-0 text-red-600" aria-hidden="true" />
                      <span>Location not assigned</span>
                    </span>
                  )}
                </td>

                {/* 4. Selling price */}
                <td className="py-2.5 px-3 text-right whitespace-nowrap tabular-nums">
                  <div className="text-sm font-semibold text-slate-900">{formatInr(p.sellingPrice)}</div>
                  {p.mrp > 0 && p.mrp !== p.sellingPrice && (
                    <div className="text-[11px] text-slate-400 line-through">{formatInr(p.mrp)}</div>
                  )}
                </td>

                {/* 5. Cost (only when permitted) */}
                {ctx.showCost && (
                  <td className="py-2.5 px-3 text-right whitespace-nowrap tabular-nums text-xs text-slate-500">
                    {(p.costPrice ?? 0) > 0 ? formatInr(p.costPrice ?? 0) : <span className="text-slate-300">—</span>}
                  </td>
                )}

                {/* 6. Explicit Condition */}
                <td className="py-2.5 px-3 whitespace-nowrap text-xs tabular-nums">
                  {cond.kind === "no-assembly" ? (
                    <span className="inline-block px-2 py-0.5 rounded bg-slate-100 text-[11px] font-medium text-slate-600">
                      No assembly required
                    </span>
                  ) : cond.kind === "unrecorded" ? (
                    <span
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-50 border border-amber-200/80 text-[11px] font-semibold text-amber-900"
                      title="Stock is counted, but individual unit codes have not been recorded yet. A bin stock audit generates unit codes."
                    >
                      <HelpCircle className="h-3 w-3 shrink-0 text-amber-600" aria-hidden="true" />
                      <span>Unit codes not recorded</span>
                    </span>
                  ) : cond.kind === "split" ? (
                    <div>
                      <span className={cond.assembled > 0 ? "font-semibold text-slate-900" : "text-slate-500"}>
                        {cond.assembled} Assembled
                      </span>
                      <span className="mx-1 text-slate-300" aria-hidden="true">·</span>
                      <span className={cond.unassembled > 0 ? "font-semibold text-slate-800" : "text-slate-500"}>
                        {cond.unassembled} Unassembled
                      </span>
                      {cond.uncoded > 0 && (
                        <div className="text-[11px] text-amber-700 mt-0.5">
                          +{cond.uncoded.toLocaleString("en-IN")} without codes
                        </div>
                      )}
                    </div>
                  ) : (
                    <span className="text-slate-400">0 Assembled · 0 Unassembled</span>
                  )}
                </td>

                  {/* 7. Row Actions Menu + Direct 1-Click Print */}
                {showActions && (
                  <td
                    className="py-2 px-2 text-right whitespace-nowrap"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <div className="inline-flex items-center justify-end gap-1">
                      {ctx.onPrintLabels && hasUnits(p) && (
                        <button
                          type="button"
                          onClick={() => ctx.onPrintLabels!(p)}
                          title={`Print cycle labels for ${p.name}`}
                          aria-label={`Print cycle labels for ${p.name}`}
                          className="h-8 px-2 rounded-lg border border-slate-200 bg-white hover:border-[#185ad8] hover:bg-blue-50/70 hover:text-[#185ad8] text-[11px] font-semibold text-slate-700 inline-flex items-center gap-1 transition-colors cursor-pointer"
                        >
                          <Printer className="h-3.5 w-3.5 text-[#185ad8]" aria-hidden="true" />
                          <span className="hidden xl:inline">Print</span>
                        </button>
                      )}
                      <StockRowMenu
                        productId={p.id}
                        productName={p.name}
                        items={rowActions(p, ctx)}
                        disabled={busy}
                      />
                    </div>
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

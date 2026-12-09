"use client";

import { useState, useEffect, useCallback } from "react";
import { usePermissions } from "@/lib/use-permissions";
import { useRouter } from "next/navigation";
import { Loader2, AlertTriangle, Check, Search, IndianRupee, Package, X } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { WorkbenchHeader, KpiTile } from "@/components/ui/workbench";

interface PriceCheckItem {
  productId: string;
  productName: string;
  sku: string;
  binName: string | null;
  currentStock: number;
  appCostPrice: number;
  lastBillPrice: number | null;
  lastBillNo: string | null;
  lastBillDate: string | null;
  difference: number | null;
  totalImpact: number | null;
  isMismatch: boolean;
}

interface Summary {
  totalChecked: number;
  mismatchCount: number;
  totalImpact: number;
}

export default function PriceCorrectionPage() {
  const router = useRouter();
  const { canView, canEdit, loading: permsLoading } = usePermissions();

  const [items, setItems] = useState<PriceCheckItem[]>([]);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [loading, setLoading] = useState(true);
  const [mismatchOnly, setMismatchOnly] = useState(true);
  const [search, setSearch] = useState("");

  // Inline editing state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editValue, setEditValue] = useState("");
  const [saving, setSaving] = useState<string | null>(null);

  const fetchData = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (mismatchOnly) params.set("mismatchOnly", "true");
      const res = await fetch(`/api/stock/price-check?${params}`);
      const json = await res.json();
      if (json.success) {
        setItems(json.data.items);
        setSummary(json.data.summary);
      }
    } catch {
      // Silently handle fetch errors
    } finally {
      setLoading(false);
    }
  }, [mismatchOnly]);

  useEffect(() => {
    // Wait for the grants before deciding. Redirecting while permsLoading is true bounces
    // every user off the page on first paint, including those who may open it.
    if (permsLoading) return;
    if (!canView("stock") || !canView("cost_price")) {
      router.replace("/stock");
      return;
    }
    fetchData();
  }, [permsLoading, canView, router, fetchData]);

  const handleSave = async (productId: string) => {
    const newPrice = parseFloat(editValue);
    if (isNaN(newPrice) || newPrice < 0) return;

    setSaving(productId);
    try {
      const res = await fetch(`/api/stock/price-check/${productId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ newCostPrice: newPrice }),
      });
      const json = await res.json();
      if (json.success) {
        // Update local state
        setItems((prev) =>
          prev.map((item) =>
            item.productId === productId
              ? {
                  ...item,
                  appCostPrice: newPrice,
                  difference:
                    item.lastBillPrice !== null
                      ? Math.round((newPrice - item.lastBillPrice) * 100) / 100
                      : null,
                  totalImpact:
                    item.lastBillPrice !== null
                      ? Math.round(
                          (newPrice - item.lastBillPrice) *
                            item.currentStock *
                            100
                        ) / 100
                      : null,
                  isMismatch:
                    item.lastBillPrice !== null &&
                    Math.abs(newPrice - item.lastBillPrice) >= 0.01,
                }
              : item
          )
        );
        setEditingId(null);
        setEditValue("");
        // Refresh summary
        fetchData();
      }
    } catch {
      // Silently handle save errors
    } finally {
      setSaving(null);
    }
  };

  const filteredItems = search
    ? items.filter(
        (item) =>
          item.productName.toLowerCase().includes(search.toLowerCase()) ||
          item.sku.toLowerCase().includes(search.toLowerCase())
      )
    : items;

  if (permsLoading) return null;
  if (!canView("stock") || !canView("cost_price")) return null;

  return (
    <div className="space-y-4 pb-8">
      <WorkbenchHeader
        eyebrow="Stock & Inventory · Cost Reconciliation"
        title="Price Correction"
        backHref="/stock"
        backLabel="Stock & inventory"
        subtitle="Compare live catalog cost prices against the latest vendor bill rates."
      />

      {/* KPI Strip */}
      {summary && (
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
          <KpiTile
            label="Items Checked"
            value={summary.totalChecked.toLocaleString("en-IN")}
            hint="Active SKUs with stock"
            icon={<Package className="h-4 w-4" />}
          />
          <KpiTile
            label="Price Mismatches"
            value={summary.mismatchCount.toLocaleString("en-IN")}
            hint={summary.mismatchCount > 0 ? "App vs last bill rate" : "All prices match"}
            tone={summary.mismatchCount > 0 ? "danger" : "success"}
            icon={summary.mismatchCount > 0 ? <AlertTriangle className="h-4 w-4" /> : <Check className="h-4 w-4" />}
          />
          <KpiTile
            label="Total Impact"
            value={`₹${summary.totalImpact.toLocaleString("en-IN")}`}
            hint="Valuation delta"
            tone={summary.mismatchCount > 0 ? "warning" : "neutral"}
            icon={<IndianRupee className="h-4 w-4" />}
            className="col-span-2 sm:col-span-1"
          />
        </div>
      )}

      {/* Search & Filter Controls */}
      <search aria-label="Search and filter price mismatches" className="flex flex-col sm:flex-row sm:items-center gap-2.5">
        <div className="relative flex-1">
          <label htmlFor="price-check-search" className="sr-only">
            Search by product name or SKU
          </label>
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400 pointer-events-none" aria-hidden="true" />
          <Input
            id="price-check-search"
            name="search"
            type="search"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            placeholder="Search by name or SKU…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="pl-9 pr-9 min-h-[44px] lg:min-h-[40px] bg-white border-slate-200 rounded-lg text-sm"
          />
          {search && (
            <button
              type="button"
              onClick={() => setSearch("")}
              aria-label="Clear search"
              className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1.5 text-slate-400 hover:text-slate-700 focus-ring rounded"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}
        </div>

        <label className="inline-flex items-center gap-2.5 min-h-[44px] lg:min-h-[40px] px-3 rounded-lg border border-slate-200 bg-white text-xs font-semibold text-slate-800 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={mismatchOnly}
            onChange={(e) => setMismatchOnly(e.target.checked)}
            className="h-4 w-4 rounded border-slate-300 accent-slate-900"
          />
          <span>Show mismatches only</span>
        </label>
      </search>

      {/* Loading */}
      {loading && (
        <div className="flex justify-center py-12 rounded-lg border border-slate-200 bg-white">
          <Loader2 className="h-6 w-6 animate-spin text-slate-400" aria-hidden="true" />
        </div>
      )}

      {/* Empty state */}
      {!loading && filteredItems.length === 0 && (
        <div className="rounded-lg border border-slate-200 bg-white text-center py-12 px-4">
          <IndianRupee className="h-10 w-10 text-slate-300 mx-auto mb-2" aria-hidden="true" />
          <p className="text-sm font-medium text-slate-600">
            {mismatchOnly ? "No price mismatches found" : "No products with stock"}
          </p>
        </div>
      )}

      {/* Product List */}
      {!loading && filteredItems.length > 0 && (
        <div className="space-y-2">
          {filteredItems.map((item) => {
            const isEditing = editingId === item.productId;
            const isSaving = saving === item.productId;

            return (
              <Card
                key={item.productId}
                className={`rounded-lg shadow-none bg-white border-slate-200 border-l-4 ${
                  item.isMismatch ? "border-l-red-600" : "border-l-green-600"
                }`}
              >
                <CardContent className="p-3.5 space-y-2.5">
                  {/* Row 1: Name + SKU */}
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-slate-900 truncate">
                        {item.productName}
                      </p>
                      <div className="flex items-center gap-2 mt-0.5 flex-wrap">
                        <span className="font-mono text-xs text-slate-600">{item.sku}</span>
                        {item.binName && (
                          <span className="rounded bg-slate-900 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-white">
                            {item.binName}
                          </span>
                        )}
                      </div>
                    </div>
                    <Badge variant="default" className="shrink-0 text-xs tabular-nums">
                      Qty: {item.currentStock}
                    </Badge>
                  </div>

                  {/* Row 2: Prices */}
                  <div className="grid grid-cols-3 gap-2 rounded-lg bg-slate-50 border border-slate-100 p-2.5 text-xs tabular-nums">
                    <div>
                      <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">App Price</p>
                      <button
                        type="button"
                        onClick={() => {
                          if (!isEditing) {
                            setEditingId(item.productId);
                            setEditValue(item.appCostPrice.toString());
                          }
                        }}
                        className="mt-0.5 min-h-[32px] inline-flex items-center font-bold text-slate-900 underline decoration-slate-300 underline-offset-2 hover:text-blue-700 hover:decoration-blue-600 transition-colors cursor-pointer"
                      >
                        ₹{item.appCostPrice.toLocaleString("en-IN")}
                      </button>
                    </div>
                    <div>
                      <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">Bill Price</p>
                      <p className="mt-0.5 min-h-[32px] inline-flex items-center font-semibold text-slate-900">
                        {item.lastBillPrice !== null
                          ? `₹${item.lastBillPrice.toLocaleString("en-IN")}`
                          : "—"}
                      </p>
                    </div>
                    <div className="text-right">
                      <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">Difference</p>
                      <p
                        className={`mt-0.5 min-h-[32px] inline-flex items-center justify-end font-bold ${
                          item.isMismatch
                            ? item.difference! > 0
                              ? "text-red-700"
                              : "text-amber-700"
                            : "text-green-700"
                        }`}
                      >
                        {item.difference !== null
                          ? `${item.difference > 0 ? "+" : ""}₹${item.difference.toLocaleString("en-IN")}`
                          : "—"}
                      </p>
                    </div>
                  </div>

                  {/* Row 3: Impact + Bill ref */}
                  {item.isMismatch && (
                    <div className="flex items-center justify-between text-xs tabular-nums">
                      <span className="text-slate-600">
                        Impact:{" "}
                        <span className="font-bold text-red-700">
                          ₹{Math.abs(item.totalImpact || 0).toLocaleString("en-IN")}
                        </span>
                      </span>
                      {item.lastBillNo && (
                        <span className="text-slate-500 truncate ml-2 font-mono text-[11px]">
                          Bill: {item.lastBillNo}
                          {item.lastBillDate && ` (${item.lastBillDate})`}
                        </span>
                      )}
                    </div>
                  )}

                  {/* Inline Edit */}
                  {isEditing && (
                    <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-200">
                      <label htmlFor={`edit-price-${item.productId}`} className="text-xs font-semibold text-slate-700 shrink-0">
                        New cost price:
                      </label>
                      <Input
                        id={`edit-price-${item.productId}`}
                        type="number"
                        step="0.01"
                        min="0"
                        inputMode="decimal"
                        value={editValue}
                        onChange={(e) => setEditValue(e.target.value)}
                        className="min-h-[44px] sm:min-h-[36px] text-sm w-32 tabular-nums"
                        autoFocus
                        onKeyDown={(e) => {
                          if (e.key === "Enter") void handleSave(item.productId);
                          if (e.key === "Escape") {
                            setEditingId(null);
                            setEditValue("");
                          }
                        }}
                      />
                      {/* Save is gated on stock.edit, matching
                          api/stock/price-check/[productId] which guards on
                          requireFeature("stock", "edit"). Seeing the mismatch list and
                          correcting a price are separate permissions. */}
                      <Button
                        type="button"
                        size="sm"
                        variant="success"
                        className="min-h-[44px] sm:min-h-[36px] px-3.5 text-xs"
                        onClick={() => void handleSave(item.productId)}
                        disabled={isSaving || !editValue || !canEdit("stock")}
                      >
                        {isSaving ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          "Save"
                        )}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="min-h-[44px] sm:min-h-[36px] px-3 text-xs"
                        onClick={() => {
                          setEditingId(null);
                          setEditValue("");
                        }}
                      >
                        Cancel
                      </Button>
                    </div>
                  )}
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}

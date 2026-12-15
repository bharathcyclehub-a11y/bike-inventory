"use client";

import { useState, useEffect } from "react";
import { Download } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { SkeletonList } from "@/components/ui/skeleton";
import { WorkbenchHeader, KpiTile } from "@/components/ui/workbench";
import { useStores } from "@/hooks/use-sites";
import { exportToExcel, exportToPDF, type ExportColumn } from "@/lib/export";

interface MovementProduct {
  id: string;
  name: string;
  sku: string;
  currentStock: number;
  stockValue: number | null;
  brand: string;
  category: string;
  inward: number;
  outward: number;
  monthlyOutward: number;
  classification: "FAST" | "SLOW" | "DEAD" | "UNKNOWN_HISTORY" | "ZERO_STOCK" | "NEGATIVE_STOCK";
  lastSaleAt: string | null;
  lastReceiptAt: string | null;
}

interface MovementData {
  canSeeCost: boolean;
  summary: {
    fast: number;
    slow: number;
    dead: number;
    unknownHistory: number;
    zeroStock: number;
    negativeStock: number;
    totalInward: number;
    totalOutward: number;
  };
  products: MovementProduct[];
}

const CLASSIFICATION_STYLE: Record<string, "success" | "warning" | "danger" | "info" | "default"> = {
  FAST: "success",
  SLOW: "warning",
  DEAD: "danger",
  UNKNOWN_HISTORY: "info",
  ZERO_STOCK: "default",
  NEGATIVE_STOCK: "danger",
};

const CLASSIFICATION_BORDER: Record<string, string> = {
  FAST: "border-l-green-600",
  SLOW: "border-l-amber-500",
  DEAD: "border-l-red-600",
  UNKNOWN_HISTORY: "border-l-blue-500",
  ZERO_STOCK: "border-l-slate-300",
  NEGATIVE_STOCK: "border-l-red-700",
};

export default function MovementPage() {
  const { stores } = useStores();
  const [brands, setBrands] = useState<Array<{ id: string; name: string }>>([]);
  const [categories, setCategories] = useState<Array<{ id: string; name: string }>>([]);
  const [storeId, setStoreId] = useState("");
  const [warehouseId, setWarehouseId] = useState("");
  const [brandId, setBrandId] = useState("");
  const [categoryId, setCategoryId] = useState("");
  const [condition, setCondition] = useState("ALL");

  const [data, setData] = useState<MovementData | null>(null);
  const [loading, setLoading] = useState(true);
  const thirtyDaysAgo = new Date(Date.now() - 30 * 86400000).toISOString().split("T")[0];
  const today = new Date().toISOString().split("T")[0];
  const [dateFrom, setDateFrom] = useState(thirtyDaysAgo);
  const [dateTo, setDateTo] = useState(today);
  const [filter, setFilter] = useState("ALL");

  const warehouses = stores.find((s) => s.id === storeId)?.warehouses ?? [];

  useEffect(() => {
    fetch("/api/brands").then((r) => r.json()).then((res) => { if (res.success) setBrands(res.data ?? []); }).catch(() => {});
    fetch("/api/categories").then((r) => r.json()).then((res) => { if (res.success) setCategories(res.data ?? []); }).catch(() => {});
  }, []);

  useEffect(() => {
    setLoading(true);
    const params = new URLSearchParams({ dateFrom, dateTo });
    if (storeId) params.set("storeId", storeId);
    if (warehouseId) params.set("warehouseId", warehouseId);
    if (brandId) params.set("brandId", brandId);
    if (categoryId) params.set("categoryId", categoryId);
    if (condition !== "ALL") params.set("condition", condition);
    fetch(`/api/reports/movement?${params.toString()}`)
      .then((r) => r.json())
      .then((res) => {
        if (res.success) setData(res.data);
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [dateFrom, dateTo, storeId, warehouseId, brandId, categoryId, condition]);

  const filtered =
    data?.products.filter((p) => filter === "ALL" || p.classification === filter) || [];

  const exportCols: ExportColumn[] = [
    { header: "SKU", key: "sku" },
    { header: "Product", key: "name" },
    { header: "Brand", key: "brand" },
    { header: "Category", key: "category" },
    { header: "Stock", key: "currentStock" },
    ...(data?.canSeeCost ? [{ header: "Stock Value", key: "stockValue" }] : []),
    { header: "In", key: "inward" },
    { header: "Out", key: "outward" },
    { header: "Monthly Rate", key: "monthlyOutward" },
    { header: "Status", key: "classification" },
  ];

  const chips = [
    { key: "ALL", label: "All Products" },
    { key: "FAST", label: "Fast" },
    { key: "SLOW", label: "Slow" },
    { key: "DEAD", label: `Dead Stock (${data?.summary.dead ?? 0})` },
    { key: "UNKNOWN_HISTORY", label: `No History (${data?.summary.unknownHistory ?? 0})` },
    { key: "ZERO_STOCK", label: `Zero Stock (${data?.summary.zeroStock ?? 0})` },
    ...(data && data.summary.negativeStock > 0
      ? [{ key: "NEGATIVE_STOCK", label: `Negative (${data.summary.negativeStock})` }]
      : []),
  ];

  return (
    <div className="space-y-4">
      <WorkbenchHeader
        backHref="/reports"
        backLabel="Reports"
        eyebrow="Inventory Velocity"
        title="Movement & Dead Stock"
        subtitle="Fast, slow, verified dead stock (>0 stock), unknown history, and zero-stock separation"
        actions={
          filtered.length > 0 ? (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void exportToExcel(filtered as unknown as Record<string, unknown>[], exportCols, "movement-analysis")}
                className="min-h-[36px] inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                <Download className="h-3.5 w-3.5" /> Excel
              </button>
              <button
                type="button"
                onClick={() => void exportToPDF("Movement & Dead Stock Report", filtered as unknown as Record<string, unknown>[], exportCols, "movement-analysis")}
                className="min-h-[36px] inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                <Download className="h-3.5 w-3.5" /> PDF
              </button>
            </div>
          ) : undefined
        }
      />

      <search className="rounded-lg border border-slate-200 bg-white p-3.5 space-y-3">
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-7 gap-2.5">
          <div>
            <label htmlFor="movement-from" className="block text-[11px] font-semibold uppercase text-slate-500 mb-1">From</label>
            <Input id="movement-from" type="date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} className="tabular-nums min-h-[38px]" />
          </div>
          <div>
            <label htmlFor="movement-to" className="block text-[11px] font-semibold uppercase text-slate-500 mb-1">To</label>
            <Input id="movement-to" type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} className="tabular-nums min-h-[38px]" />
          </div>
          <div>
            <label htmlFor="mv-store" className="block text-[11px] font-semibold uppercase text-slate-500 mb-1">Store</label>
            <select id="mv-store" value={storeId} onChange={(e) => { setStoreId(e.target.value); setWarehouseId(""); }} className="w-full min-h-[38px] rounded-md border border-slate-200 bg-white px-2.5 text-xs text-slate-800">
              <option value="">All Stores</option>
              {stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </div>
          <div>
            <label htmlFor="mv-wh" className="block text-[11px] font-semibold uppercase text-slate-500 mb-1">Warehouse</label>
            <select id="mv-wh" value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)} disabled={!storeId} className="w-full min-h-[38px] rounded-md border border-slate-200 bg-white px-2.5 text-xs text-slate-800 disabled:bg-slate-50">
              <option value="">All Warehouses</option>
              {warehouses.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
            </select>
          </div>
          <div>
            <label htmlFor="mv-brand" className="block text-[11px] font-semibold uppercase text-slate-500 mb-1">Brand</label>
            <select id="mv-brand" value={brandId} onChange={(e) => setBrandId(e.target.value)} className="w-full min-h-[38px] rounded-md border border-slate-200 bg-white px-2.5 text-xs text-slate-800">
              <option value="">All Brands</option>
              {brands.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          </div>
          <div>
            <label htmlFor="mv-cat" className="block text-[11px] font-semibold uppercase text-slate-500 mb-1">Category</label>
            <select id="mv-cat" value={categoryId} onChange={(e) => setCategoryId(e.target.value)} className="w-full min-h-[38px] rounded-md border border-slate-200 bg-white px-2.5 text-xs text-slate-800">
              <option value="">All Categories</option>
              {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </div>
          <div>
            <label htmlFor="mv-cond" className="block text-[11px] font-semibold uppercase text-slate-500 mb-1">Condition</label>
            <select id="mv-cond" value={condition} onChange={(e) => setCondition(e.target.value)} className="w-full min-h-[38px] rounded-md border border-slate-200 bg-white px-2.5 text-xs text-slate-800">
              <option value="ALL">All Conditions</option>
              <option value="SELL">Sellable</option>
              <option value="REPAIR">Repair</option>
              <option value="DAMAGED">Damaged</option>
            </select>
          </div>
        </div>

        <div className="flex gap-2 overflow-x-auto scrollbar-hide pt-0.5" role="group" aria-label="Velocity classification filter">
          {chips.map((f) => (
            <button
              key={f.key}
              type="button"
              onClick={() => setFilter(f.key)}
              className={`shrink-0 min-h-[36px] px-3.5 rounded-full text-xs font-semibold transition-colors focus-ring cursor-pointer ${
                filter === f.key ? "bg-[#185ad8] text-white" : "bg-slate-100 text-slate-600 hover:bg-slate-200/70 hover:text-slate-900"
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>
      </search>

      {data && (
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
          <KpiTile label="Fast Moving" value={data.summary.fast} tone="success" active={filter === "FAST"} onClick={() => setFilter(filter === "FAST" ? "ALL" : "FAST")} />
          <KpiTile label="Slow Moving" value={data.summary.slow} tone="warning" active={filter === "SLOW"} onClick={() => setFilter(filter === "SLOW" ? "ALL" : "SLOW")} />
          <KpiTile label="Dead Stock (>0)" value={data.summary.dead} tone="danger" active={filter === "DEAD"} onClick={() => setFilter(filter === "DEAD" ? "ALL" : "DEAD")} />
          <KpiTile label="Unknown History" value={data.summary.unknownHistory} tone="info" active={filter === "UNKNOWN_HISTORY"} onClick={() => setFilter(filter === "UNKNOWN_HISTORY" ? "ALL" : "UNKNOWN_HISTORY")} />
          <KpiTile label="Zero Stock" value={data.summary.zeroStock} tone="neutral" active={filter === "ZERO_STOCK"} onClick={() => setFilter(filter === "ZERO_STOCK" ? "ALL" : "ZERO_STOCK")} />
        </div>
      )}

      {loading ? (
        <SkeletonList count={6} type="card" />
      ) : (
        <div className="space-y-2">
          {filtered.slice(0, 300).map((p) => (
            <div
              key={p.id}
              className={`rounded-lg border border-slate-200 border-l-4 bg-white p-3.5 ${
                CLASSIFICATION_BORDER[p.classification] || "border-l-slate-300"
              }`}
            >
              <div className="flex items-start justify-between gap-3">
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-semibold text-slate-900">{p.name}</p>
                  <p className="text-xs text-slate-500 tabular-nums mt-0.5">
                    <span className="font-mono">{p.sku}</span> · {p.brand} · {p.category} · Stock:{" "}
                    <strong className="text-slate-800">{p.currentStock}</strong>
                  </p>
                </div>
                <Badge variant={CLASSIFICATION_STYLE[p.classification] ?? "default"}>
                  {p.classification.replace(/_/g, " ")}
                </Badge>
              </div>
              <div className="flex flex-wrap gap-4 mt-2 pt-2 border-t border-slate-100 text-xs font-medium tabular-nums">
                <span className="text-blue-700">In: {p.inward}</span>
                <span className="text-amber-700">Out: {p.outward}</span>
                <span className="text-slate-600">{p.monthlyOutward}/mo</span>
                {p.lastSaleAt && <span className="text-slate-500">Last Sale: {new Date(p.lastSaleAt).toLocaleDateString("en-IN")}</span>}
              </div>
            </div>
          ))}
          {filtered.length === 0 && (
            <div className="rounded-lg border border-slate-200 bg-white py-10 text-center">
              <p className="text-sm text-slate-500">No products found</p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

"use client";

import { useEffect, useState } from "react";
import { Clock, Download } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { SkeletonList } from "@/components/ui/skeleton";
import { WorkbenchHeader, KpiTile } from "@/components/ui/workbench";
import { useStores } from "@/hooks/use-sites";
import { exportToExcel, exportToPDF, type ExportColumn } from "@/lib/export";

type AgeBandKey = "0-30" | "31-60" | "61-90" | "91-180" | "180+" | "UNKNOWN";

interface AgeingBand {
  key: AgeBandKey;
  label: string;
  unitCount: number;
  trackedUnits: number;
  quantityOnlyUnits: number;
  costValue: number | null;
}

interface AgeingProduct {
  productId: string;
  sku: string;
  name: string;
  productStatus: string;
  totalUnits: number;
  unknownUnits: number;
  quantityOnlyUnits: number;
  oldestDays: number | null;
  bands: Record<AgeBandKey, number>;
  costValue: number | null;
}

interface AgeingResponse {
  canSeeCost: boolean;
  bands: AgeingBand[];
  totals: {
    totalUnits: number;
    trackedUnits: number;
    quantityOnlyUnits: number;
    unknownUnits: number;
    totalCostValue: number | null;
    unreconciledNetVariance?: number;
    unreconciledAbsVariance?: number;
    ledgerStock?: { units: number; costValue: number | null };
    verifiedSerialized?: { units: number; costValue: number | null };
    quantityOnly?: { units: number; costValue: number | null };
    unreconciled?: { netUnits: number; absUnits: number; netCostValue: number | null; absCostValue: number | null };
  };
  unreconciledWarehouses?: Array<{
    productId: string;
    sku: string;
    name: string;
    warehouseId: string;
    warehouseName: string;
    storeName: string;
    stockLevelQty: number;
    liveUnitCount: number;
    variance: number;
    costImpact: number | null;
  }>;
  quantityOnlyNote: string;
  products: AgeingProduct[];
}

function fmtInr(val: number): string {
  return `₹${val.toLocaleString("en-IN", { maximumFractionDigits: 0 })}`;
}

export default function InventoryAgeingPage() {
  const { stores } = useStores();
  const [brands, setBrands] = useState<Array<{ id: string; name: string }>>([]);
  const [categories, setCategories] = useState<Array<{ id: string; name: string }>>([]);
  const [storeId, setStoreId] = useState("");
  const [warehouseId, setWarehouseId] = useState("");
  const [brandId, setBrandId] = useState("");
  const [categoryId, setCategoryId] = useState("");
  const [condition, setCondition] = useState("ALL");
  const [selectedBand, setSelectedBand] = useState<AgeBandKey | "ALL">("ALL");
  const [data, setData] = useState<AgeingResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const selectedStore = stores.find((s) => s.id === storeId);
  const warehouses = selectedStore?.warehouses ?? [];

  useEffect(() => {
    fetch("/api/brands").then((r) => r.json()).then((res) => { if (res.success) setBrands(res.data ?? []); }).catch(() => {});
    fetch("/api/categories").then((r) => r.json()).then((res) => { if (res.success) setCategories(res.data ?? []); }).catch(() => {});
  }, []);

  useEffect(() => {
    setLoading(true);
    setError(null);
    const params = new URLSearchParams();
    if (storeId) params.set("storeId", storeId);
    if (warehouseId) params.set("warehouseId", warehouseId);
    if (brandId) params.set("brandId", brandId);
    if (categoryId) params.set("categoryId", categoryId);
    if (condition !== "ALL") params.set("condition", condition);
    fetch(`/api/reports/ageing?${params.toString()}`)
      .then(async (r) => {
        const text = await r.text();
        let res: { success?: boolean; data?: AgeingResponse; error?: string } | null = null;
        try {
          res = JSON.parse(text);
        } catch {
          res = null;
        }
        if (!r.ok || !res?.success || !res.data) {
          setError(res?.error || `Failed to load inventory ageing (${r.status})`);
          return;
        }
        setData(res.data);
      })
      .catch(() => setError("Failed to load inventory ageing"))
      .finally(() => setLoading(false));
  }, [storeId, warehouseId, brandId, categoryId, condition]);

  const products = (data?.products ?? []).filter((p) =>
    selectedBand === "ALL" ? true : (p.bands[selectedBand] ?? 0) > 0
  );

  const exportRows = products.map((p) => ({
    sku: p.sku,
    name: p.name,
    totalUnits: p.totalUnits,
    oldestDays: p.oldestDays ?? "Unknown",
    b0_30: p.bands["0-30"],
    b31_60: p.bands["31-60"],
    b61_90: p.bands["61-90"],
    b91_180: p.bands["91-180"],
    b180: p.bands["180+"],
    unknown: p.bands.UNKNOWN,
    costValue: p.costValue ?? 0,
  }));

  const exportCols: ExportColumn[] = [
    { header: "SKU", key: "sku" },
    { header: "Product", key: "name" },
    { header: "Total Units", key: "totalUnits" },
    { header: "Oldest (Days)", key: "oldestDays" },
    { header: "0-30d", key: "b0_30" },
    { header: "31-60d", key: "b31_60" },
    { header: "61-90d", key: "b61_90" },
    { header: "91-180d", key: "b91_180" },
    { header: "180+d", key: "b180" },
    { header: "Age Unknown", key: "unknown" },
    ...(data?.canSeeCost ? [{ header: "Cost Value", key: "costValue" }] : []),
  ];

  return (
    <div className="space-y-4">
      <WorkbenchHeader
        backHref="/reports"
        backLabel="Reports"
        eyebrow="Reports · D3"
        title="Inventory Ageing"
        subtitle="Verified receipt age bands (0-30, 31-60, 61-90, 91-180, 180+ days) and Age Unknown without fabricated dates"
        actions={
          products.length > 0 ? (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void exportToExcel(exportRows, exportCols, "inventory-ageing")}
                className="min-h-[36px] inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                <Download className="h-3.5 w-3.5" /> Excel
              </button>
              <button
                type="button"
                onClick={() => void exportToPDF("Inventory Ageing Report", exportRows, exportCols, "inventory-ageing")}
                className="min-h-[36px] inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                <Download className="h-3.5 w-3.5" /> PDF
              </button>
            </div>
          ) : undefined
        }
      />

      <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5 rounded-lg border border-slate-200 bg-white p-3.5">
        <div>
          <label htmlFor="ageing-store" className="block text-[11px] font-semibold uppercase text-slate-500 mb-1">
            Store
          </label>
          <select
            id="ageing-store"
            value={storeId}
            onChange={(e) => {
              setStoreId(e.target.value);
              setWarehouseId("");
            }}
            className="min-h-[38px] rounded-md border border-slate-200 bg-white px-3 text-xs text-slate-800"
          >
            <option value="">All Stores</option>
            {stores.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label htmlFor="ageing-wh" className="block text-[11px] font-semibold uppercase text-slate-500 mb-1">
            Warehouse
          </label>
          <select
            id="ageing-wh"
            value={warehouseId}
            onChange={(e) => setWarehouseId(e.target.value)}
            disabled={!storeId}
            className="w-full min-h-[38px] rounded-md border border-slate-200 bg-white px-3 text-xs text-slate-800 disabled:bg-slate-50"
          >
            <option value="">All Warehouses</option>
            {warehouses.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="ageing-brand" className="block text-[11px] font-semibold uppercase text-slate-500 mb-1">Brand</label>
          <select id="ageing-brand" value={brandId} onChange={(e) => setBrandId(e.target.value)} className="w-full min-h-[38px] rounded-md border border-slate-200 bg-white px-3 text-xs text-slate-800">
            <option value="">All Brands</option>
            {brands.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
        </div>
        <div>
          <label htmlFor="ageing-cat" className="block text-[11px] font-semibold uppercase text-slate-500 mb-1">Category</label>
          <select id="ageing-cat" value={categoryId} onChange={(e) => setCategoryId(e.target.value)} className="w-full min-h-[38px] rounded-md border border-slate-200 bg-white px-3 text-xs text-slate-800">
            <option value="">All Categories</option>
            {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </div>
        <div>
          <label htmlFor="ageing-cond" className="block text-[11px] font-semibold uppercase text-slate-500 mb-1">Condition</label>
          <select id="ageing-cond" value={condition} onChange={(e) => setCondition(e.target.value)} className="w-full min-h-[38px] rounded-md border border-slate-200 bg-white px-3 text-xs text-slate-800">
            <option value="ALL">All Conditions</option>
            <option value="SELL">Sellable</option>
            <option value="REPAIR">Repair</option>
            <option value="DAMAGED">Damaged</option>
          </select>
        </div>
      </div>

      {data && (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
            {data.bands.map((b) => (
              <KpiTile
                key={b.key}
                label={b.label}
                value={b.unitCount}
                tone={b.key === "180+" ? "danger" : b.key === "UNKNOWN" ? "warning" : "neutral"}
                active={selectedBand === b.key}
                onClick={() => setSelectedBand(selectedBand === b.key ? "ALL" : b.key)}
                hint={data.canSeeCost && b.costValue !== null ? fmtInr(b.costValue) : undefined}
              />
            ))}
          </div>

          {data.totals.ledgerStock && (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
              <KpiTile
                label="Ledger Stock"
                value={data.totals.ledgerStock.units}
                hint={data.canSeeCost && data.totals.ledgerStock.costValue !== null ? fmtInr(data.totals.ledgerStock.costValue) : "StockLevel sum"}
              />
              <KpiTile
                label="Verified Serialized"
                value={data.totals.verifiedSerialized?.units ?? data.totals.trackedUnits}
                tone="success"
                hint={data.canSeeCost && data.totals.verifiedSerialized?.costValue != null ? fmtInr(data.totals.verifiedSerialized.costValue) : "Live unit records"}
              />
              <KpiTile
                label="Quantity-Only"
                value={data.totals.quantityOnly?.units ?? data.totals.quantityOnlyUnits}
                hint={data.canSeeCost && data.totals.quantityOnly?.costValue != null ? fmtInr(data.totals.quantityOnly.costValue) : "Non-serialized SKUs"}
              />
              <KpiTile
                label="Unreconciled (Abs)"
                value={data.totals.unreconciled?.absUnits ?? data.totals.unreconciledAbsVariance ?? 0}
                tone={(data.totals.unreconciled?.absUnits ?? 0) > 0 ? "warning" : "neutral"}
                hint={
                  data.canSeeCost && data.totals.unreconciled?.absCostValue != null
                    ? `${fmtInr(data.totals.unreconciled.absCostValue)} abs · ${data.totals.unreconciled.netUnits > 0 ? `+${data.totals.unreconciled.netUnits}` : data.totals.unreconciled.netUnits} net`
                    : `${data.totals.unreconciled?.netUnits ?? 0} net units`
                }
              />
            </div>
          )}

          <div className="rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs text-slate-700 flex items-start gap-2">
            <Clock className="h-4 w-4 text-slate-500 shrink-0 mt-0.5" />
            <div>
              <span className="font-semibold">Total: {data.totals.totalUnits} units</span>{" "}
              ({data.totals.trackedUnits} tracked units, {data.totals.quantityOnlyUnits} quantity-only units,{" "}
              {data.totals.unknownUnits} Age Unknown
              {data.canSeeCost && data.totals.totalCostValue !== null
                ? ` · ${fmtInr(data.totals.totalCostValue)} cost`
                : ""}
              ). {data.quantityOnlyNote}
            </div>
          </div>

          {(data.unreconciledWarehouses?.length ?? 0) > 0 && (
            <div className="rounded-lg border border-amber-200 bg-amber-50/80 p-3.5 space-y-2 text-xs text-amber-950">
              <div className="font-semibold">
                Warehouse-Level Serialized Discrepancies ({data.unreconciledWarehouses!.length} location row(s),{" "}
                {data.totals.unreconciledAbsVariance ?? 0} abs / {data.totals.unreconciledNetVariance ?? 0} net)
              </div>
              <div className="space-y-1">
                {data.unreconciledWarehouses!.map((w) => (
                  <div key={`${w.productId}:${w.warehouseId}`} className="flex items-center justify-between gap-2 rounded bg-white/80 px-2.5 py-1.5 border border-amber-200/80">
                    <span>
                      <strong className="font-mono">{w.sku}</strong> · {w.storeName} / {w.warehouseName}
                    </span>
                    <span className="tabular-nums font-medium">
                      StockLevel {w.stockLevelQty} vs Units {w.liveUnitCount} ({w.variance > 0 ? `+${w.variance}` : w.variance})
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      )}

      {loading ? (
        <SkeletonList count={6} type="card" />
      ) : (
        <div className="space-y-2">
          {products.map((p) => (
            <div key={p.productId} className="rounded-lg border border-slate-200 bg-white p-3.5">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <p className="text-sm font-semibold text-slate-900">{p.name}</p>
                    {p.productStatus !== "ACTIVE" && (
                      <Badge variant="warning">{p.productStatus}</Badge>
                    )}
                  </div>
                  <p className="text-xs text-slate-500 tabular-nums mt-0.5">
                    <span className="font-mono">{p.sku}</span> · Total: <strong>{p.totalUnits}</strong>
                    {p.oldestDays !== null ? ` · Oldest: ${p.oldestDays}d` : " · Age Unknown"}
                    {data?.canSeeCost && p.costValue !== null ? ` · ${fmtInr(p.costValue)}` : ""}
                  </p>
                </div>
                {p.unknownUnits > 0 && (
                  <Badge variant="warning">Unknown: {p.unknownUnits}</Badge>
                )}
              </div>
              <div className="flex flex-wrap gap-3 mt-2 pt-2 border-t border-slate-100 text-[11px] text-slate-600 tabular-nums">
                <span>0-30d: {p.bands["0-30"]}</span>
                <span>31-60d: {p.bands["31-60"]}</span>
                <span>61-90d: {p.bands["61-90"]}</span>
                <span>91-180d: {p.bands["91-180"]}</span>
                <span className={p.bands["180+"] > 0 ? "text-red-700 font-semibold" : ""}>
                  180+d: {p.bands["180+"]}
                </span>
                <span>Unknown: {p.bands.UNKNOWN}</span>
              </div>
            </div>
          ))}
          {products.length === 0 && (
            <div className="rounded-lg border border-slate-200 bg-white p-8 text-center text-sm text-slate-500">
              No stock units match the selected filters.
            </div>
          )}
        </div>
      )}
    </div>
  );
}

"use client";

import { useState, useEffect } from "react";
import {
  ArrowDownCircle,
  ArrowUpCircle,
  CreditCard,
  Receipt,
  ArrowRightLeft,
  MessageCircle,
  Download,
  RotateCcw,
} from "lucide-react";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { SkeletonDashboard } from "@/components/ui/skeleton";
import { WorkbenchHeader, KpiTile } from "@/components/ui/workbench";
import { useStores } from "@/hooks/use-sites";
import { exportToExcel, exportToPDF, type ExportColumn } from "@/lib/export";

interface DailyData {
  date: string;
  since: string;
  locationScoped?: boolean;
  inwards: { count: number; totalQty: number };
  returns: { count: number; totalQty: number };
  outwards: { count: number; totalQty: number };
  adjustments: { count: number; totalQty: number };
  transitNet?: number;
  cumulativeReceipts: { since: string; count: number; totalQty: number };
  transfersSent: number;
  transfersReceived: number;
  reconciliation: {
    openingStock: number;
    receipts: number;
    returns: number;
    adjustments: number;
    transitNet?: number;
    outwards: number;
    netDayDelta: number;
    closingStock: number;
  };
  payments: { count: number; totalAmount: number };
  expenses: { count: number; totalAmount: number };
  transfers: number;
  recentTransactions: Array<{
    id: string;
    type: string;
    quantity: number;
    previousStock: number;
    newStock: number;
    createdAt: string;
    notes: string | null;
    product: { name: string; sku: string };
    user: { name: string };
  }>;
}

function fmt(amount: number) {
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 0,
  }).format(amount);
}

const TXN_COLS: ExportColumn[] = [
  { header: "Time", key: "createdAt", format: (v) => new Date(String(v)).toLocaleString("en-IN") },
  { header: "Type", key: "type" },
  { header: "SKU", key: "product.sku" },
  { header: "Product", key: "product.name" },
  { header: "Qty", key: "quantity" },
  { header: "Prev Stock", key: "previousStock" },
  { header: "New Stock", key: "newStock" },
  { header: "Staff", key: "user.name" },
  { header: "Notes", key: "notes" },
];

export default function DailyReportPage() {
  const { stores } = useStores();
  const [brands, setBrands] = useState<Array<{ id: string; name: string }>>([]);
  const [categories, setCategories] = useState<Array<{ id: string; name: string }>>([]);
  const [storeId, setStoreId] = useState("");
  const [warehouseId, setWarehouseId] = useState("");
  const [brandId, setBrandId] = useState("");
  const [categoryId, setCategoryId] = useState("");

  const [data, setData] = useState<DailyData | null>(null);
  const [loading, setLoading] = useState(true);
  const [date, setDate] = useState(new Date().toISOString().split("T")[0]);
  const [since, setSince] = useState(`${new Date().toISOString().slice(0, 7)}-01`);

  const warehouses = stores.find((s) => s.id === storeId)?.warehouses ?? [];

  useEffect(() => {
    fetch("/api/brands").then((r) => r.json()).then((res) => { if (res.success) setBrands(res.data ?? []); }).catch(() => {});
    fetch("/api/categories").then((r) => r.json()).then((res) => { if (res.success) setCategories(res.data ?? []); }).catch(() => {});
  }, []);

  useEffect(() => {
    setLoading(true);
    const params = new URLSearchParams({ date, since });
    if (storeId) params.set("storeId", storeId);
    if (warehouseId) params.set("warehouseId", warehouseId);
    if (brandId) params.set("brandId", brandId);
    if (categoryId) params.set("categoryId", categoryId);
    fetch(`/api/reports/daily?${params.toString()}`)
      .then((r) => r.json())
      .then((res) => {
        if (res.success) setData(res.data);
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [date, since, storeId, warehouseId, brandId, categoryId]);

  function handleWhatsAppShare() {
    if (!data) return;
    const d = new Date(data.date).toLocaleDateString("en-IN", {
      day: "numeric",
      month: "short",
      year: "numeric",
    });
    const r = data.reconciliation;
    const msg = `*BCH Daily Report — ${d}*\n\nOpening: ${r.openingStock} | Closing: ${r.closingStock}\nInwards: ${data.inwards.totalQty} (${data.inwards.count}) | Returns: ${data.returns.totalQty}\nOutwards: ${data.outwards.totalQty} (${data.outwards.count}) | Adj Net: ${data.adjustments.totalQty}\nCumulative Receipts (${data.since}): ${data.cumulativeReceipts.totalQty}\nTransfers Sent/Recv: ${data.transfersSent}/${data.transfersReceived}\nPayments: ${fmt(data.payments.totalAmount)} | Expenses: ${fmt(data.expenses.totalAmount)}\n\n— Sent from BCH App`;
    window.open(`https://wa.me/?text=${encodeURIComponent(msg)}`, "_blank");
  }

  return (
    <div className="space-y-4">
      <WorkbenchHeader
        backHref="/reports"
        backLabel="Reports"
        eyebrow="Daily Operations"
        title="Daily Activity"
        subtitle="Opening vs closing reconciliation, receipts, returns, adjustments, and transfers"
        actions={
          data ? (
            <div className="flex flex-wrap items-center gap-2">
              {data.recentTransactions.length > 0 && (
                <>
                  <button
                    type="button"
                    onClick={() => void exportToExcel(data.recentTransactions as unknown as Record<string, unknown>[], TXN_COLS, `daily-ledger-${data.date}`)}
                    className="min-h-[36px] inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer"
                  >
                    <Download className="h-3.5 w-3.5" /> Excel
                  </button>
                  <button
                    type="button"
                    onClick={() => void exportToPDF(`Daily Stock Ledger (${data.date})`, data.recentTransactions as unknown as Record<string, unknown>[], TXN_COLS, `daily-ledger-${data.date}`)}
                    className="min-h-[36px] inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer"
                  >
                    <Download className="h-3.5 w-3.5" /> PDF
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={handleWhatsAppShare}
                className="min-h-[36px] inline-flex items-center justify-center gap-2 rounded-lg bg-[#11633e] hover:bg-[#0d4f31] text-white px-3.5 text-xs font-semibold transition-colors focus-ring cursor-pointer"
              >
                <MessageCircle className="h-4 w-4" aria-hidden="true" />
                <span>WhatsApp</span>
              </button>
            </div>
          ) : undefined
        }
      />

      <search className="rounded-lg border border-slate-200 bg-white p-3.5 grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
        <div>
          <label htmlFor="daily-report-date" className="block text-[11px] font-semibold uppercase text-slate-500 mb-1">Date</label>
          <Input id="daily-report-date" type="date" value={date} onChange={(e) => setDate(e.target.value)} className="tabular-nums min-h-[38px]" />
        </div>
        <div>
          <label htmlFor="daily-since-date" className="block text-[11px] font-semibold uppercase text-slate-500 mb-1">Cumul. Since</label>
          <Input id="daily-since-date" type="date" value={since} onChange={(e) => setSince(e.target.value)} className="tabular-nums min-h-[38px]" />
        </div>
        <div>
          <label htmlFor="daily-store" className="block text-[11px] font-semibold uppercase text-slate-500 mb-1">Store</label>
          <select id="daily-store" value={storeId} onChange={(e) => { setStoreId(e.target.value); setWarehouseId(""); }} className="w-full min-h-[38px] rounded-md border border-slate-200 bg-white px-2.5 text-xs text-slate-800">
            <option value="">All Stores</option>
            {stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </div>
        <div>
          <label htmlFor="daily-wh" className="block text-[11px] font-semibold uppercase text-slate-500 mb-1">Warehouse</label>
          <select id="daily-wh" value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)} disabled={!storeId} className="w-full min-h-[38px] rounded-md border border-slate-200 bg-white px-2.5 text-xs text-slate-800 disabled:bg-slate-50">
            <option value="">All Warehouses</option>
            {warehouses.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select>
        </div>
        <div>
          <label htmlFor="daily-brand" className="block text-[11px] font-semibold uppercase text-slate-500 mb-1">Brand</label>
          <select id="daily-brand" value={brandId} onChange={(e) => setBrandId(e.target.value)} className="w-full min-h-[38px] rounded-md border border-slate-200 bg-white px-2.5 text-xs text-slate-800">
            <option value="">All Brands</option>
            {brands.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
        </div>
        <div>
          <label htmlFor="daily-cat" className="block text-[11px] font-semibold uppercase text-slate-500 mb-1">Category</label>
          <select id="daily-cat" value={categoryId} onChange={(e) => setCategoryId(e.target.value)} className="w-full min-h-[38px] rounded-md border border-slate-200 bg-white px-2.5 text-xs text-slate-800">
            <option value="">All Categories</option>
            {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </div>
      </search>

      {loading ? (
        <SkeletonDashboard />
      ) : (
        data && (
          <div className="space-y-4">
            {/* Opening -> Closing Stock Equation */}
            <div className="rounded-lg border border-slate-200 bg-white p-4 space-y-2">
              <div className="flex items-center justify-between flex-wrap gap-2">
                <p className="text-xs font-bold uppercase tracking-[0.04em] text-slate-500">
                  Daily Stock Movement Equation
                </p>
                <span className="text-xs font-semibold tabular-nums text-slate-700">
                  Opening {data.reconciliation.openingStock} → Closing {data.reconciliation.closingStock} (Net {data.reconciliation.netDayDelta >= 0 ? `+${data.reconciliation.netDayDelta}` : data.reconciliation.netDayDelta})
                </span>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-6 gap-2 text-xs tabular-nums pt-1">
                <div className="rounded bg-slate-50 p-2 border border-slate-200">
                  <span className="text-slate-500 block">Opening</span>
                  <strong className="text-slate-900">{data.reconciliation.openingStock}</strong>
                </div>
                <div className="rounded bg-blue-50 p-2 border border-blue-200">
                  <span className="text-blue-700 block">+ Receipts</span>
                  <strong className="text-blue-900">+{data.reconciliation.receipts}</strong>
                </div>
                <div className="rounded bg-emerald-50 p-2 border border-emerald-200">
                  <span className="text-emerald-700 block">+ Returns</span>
                  <strong className="text-emerald-900">+{data.reconciliation.returns}</strong>
                </div>
                <div className="rounded bg-slate-50 p-2 border border-slate-200">
                  <span className="text-slate-600 block">± Adjustments</span>
                  <strong className="text-slate-900">
                    {data.reconciliation.adjustments >= 0 ? `+${data.reconciliation.adjustments}` : data.reconciliation.adjustments}
                  </strong>
                </div>
                <div className="rounded bg-amber-50 p-2 border border-amber-200">
                  <span className="text-amber-700 block">− Outwards</span>
                  <strong className="text-amber-900">−{data.reconciliation.outwards}</strong>
                </div>
                <div className="rounded bg-slate-900 p-2 text-white">
                  <span className="text-slate-300 block">Closing</span>
                  <strong>{data.reconciliation.closingStock}</strong>
                </div>
              </div>
            </div>

            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
              <KpiTile
                label="Purchase Receipts"
                value={`${data.inwards.totalQty} units`}
                hint={`${data.inwards.count} txns · Cumul. (${data.cumulativeReceipts.since}): ${data.cumulativeReceipts.totalQty}`}
                tone="info"
                icon={<ArrowDownCircle className="h-4 w-4" />}
              />
              <KpiTile
                label="Sales Outwards"
                value={`${data.outwards.totalQty} units`}
                hint={`${data.outwards.count} txns`}
                tone="warning"
                icon={<ArrowUpCircle className="h-4 w-4" />}
              />
              <KpiTile
                label="Sales Returns"
                value={`${data.returns.totalQty} units`}
                hint={`${data.returns.count} returns (separate from purchases)`}
                tone="success"
                icon={<RotateCcw className="h-4 w-4" />}
              />
              <KpiTile
                label="Transfers Sent / Recv"
                value={`${data.transfersSent} / ${data.transfersReceived}`}
                hint={`${data.transfers} approved`}
                tone="neutral"
                icon={<ArrowRightLeft className="h-4 w-4" />}
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <KpiTile label="Vendor Payments" value={fmt(data.payments.totalAmount)} hint={`${data.payments.count} payments`} tone="success" icon={<CreditCard className="h-4 w-4" />} />
              <KpiTile label="Expenses" value={fmt(data.expenses.totalAmount)} hint={`${data.expenses.count} entries`} tone="danger" icon={<Receipt className="h-4 w-4" />} />
            </div>

            {data.recentTransactions.length > 0 && (
              <section className="space-y-2.5">
                <h2 className="text-xs font-bold uppercase tracking-[0.04em] text-slate-600">
                  Day Stock Transactions ({data.recentTransactions.length})
                </h2>
                <div className="space-y-2">
                  {data.recentTransactions.map((t) => (
                    <div
                      key={t.id}
                      className={`rounded-lg border border-slate-200 border-l-4 bg-white p-3.5 flex items-center justify-between gap-3 ${
                        t.type === "INWARD" ? "border-l-blue-600" : t.type === "TRANSFER" ? "border-l-slate-500" : "border-l-amber-500"
                      }`}
                    >
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-slate-900">{t.product.name}</p>
                        <p className="text-xs text-slate-500 tabular-nums mt-0.5">
                          <span className="font-mono">{t.product.sku}</span> · {t.previousStock} → {t.newStock} · By {t.user.name}
                        </p>
                      </div>
                      <div className="text-right shrink-0">
                        <p className="text-base font-bold text-slate-900 tabular-nums">{t.quantity}</p>
                        <Badge variant={t.type === "INWARD" ? "info" : "warning"}>{t.type}</Badge>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </div>
        )
      )}
    </div>
  );
}

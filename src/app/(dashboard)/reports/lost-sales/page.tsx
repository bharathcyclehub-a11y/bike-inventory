"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertCircle, Download, Plus } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SkeletonList } from "@/components/ui/skeleton";
import { WorkbenchHeader, KpiTile } from "@/components/ui/workbench";
import { useStores } from "@/hooks/use-sites";
import { exportToExcel, exportToPDF, type ExportColumn } from "@/lib/export";

interface LostSaleRow {
  id: string;
  storeId: string | null;
  warehouseId: string | null;
  modelName: string;
  size: string | null;
  color: string | null;
  quantity: number;
  outcome: "WALKED_OUT" | "PREBOOKED" | "TRANSFERRED" | "ALTERNATE_SOLD";
  notes: string | null;
  recordedByName: string | null;
  createdAt: string;
}

interface LostSalesResponse {
  summary: {
    totalEntries: number;
    totalUnits: number;
    walkedOutUnits: number;
    prebookedUnits?: number;
    transferredUnits?: number;
  };
  rows: LostSaleRow[];
}

const EXPORT_COLS: ExportColumn[] = [
  { header: "Date", key: "createdAt", format: (v) => new Date(String(v)).toLocaleDateString("en-IN") },
  { header: "Model / SKU", key: "modelName" },
  { header: "Size", key: "size" },
  { header: "Colour", key: "color" },
  { header: "Qty", key: "quantity" },
  { header: "Outcome", key: "outcome" },
  { header: "Recorded By", key: "recordedByName" },
  { header: "Notes", key: "notes" },
];

export default function LostSalesPage() {
  const { stores } = useStores();
  const [storeId, setStoreId] = useState("");
  const [filterOutcome, setFilterOutcome] = useState("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");

  const [data, setData] = useState<LostSalesResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [modelName, setModelName] = useState("");
  const [size, setSize] = useState("");
  const [color, setColor] = useState("");
  const [quantity, setQuantity] = useState("1");
  const [outcome, setOutcome] = useState<LostSaleRow["outcome"]>("WALKED_OUT");
  const [notes, setNotes] = useState("");
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    const params = new URLSearchParams();
    if (storeId) params.set("storeId", storeId);
    if (filterOutcome) params.set("outcome", filterOutcome);
    if (dateFrom) params.set("dateFrom", dateFrom);
    if (dateTo) params.set("dateTo", dateTo);
    try {
      const res = await fetch(`/api/lost-sales?${params.toString()}`);
      const json = await res.json().catch(() => null);
      if (res.ok && json?.success) {
        setData(json.data);
        setErr(null);
      } else {
        setErr(json?.error || `Failed to load lost sales (${res.status})`);
      }
    } catch {
      setErr("Failed to load lost sales");
    }
    setLoading(false);
  }, [storeId, filterOutcome, dateFrom, dateTo]);

  useEffect(() => {
    void load();
  }, [load]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!modelName.trim()) return;
    setSaving(true);
    setErr(null);
    const res = await fetch("/api/lost-sales", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        storeId: storeId || undefined,
        modelName: modelName.trim(),
        size: size.trim() || undefined,
        color: color.trim() || undefined,
        quantity: Math.max(1, parseInt(quantity, 10) || 1),
        outcome,
        notes: notes.trim() || undefined,
      }),
    });
    const json = await res.json();
    setSaving(false);
    if (!json.success) {
      setErr(json.error || "Failed to record lost sale");
      return;
    }
    setModelName("");
    setSize("");
    setColor("");
    setQuantity("1");
    setNotes("");
    await load();
  }

  return (
    <div className="space-y-4">
      <WorkbenchHeader
        backHref="/reports"
        backLabel="Reports"
        eyebrow="Reports · #10"
        title="Lost Sales Capture"
        subtitle="Record unavailable model, size, colour, quantity, and customer outcome"
        actions={
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={!data || data.rows.length === 0}
              onClick={() => data && void exportToExcel(data.rows as unknown as Record<string, unknown>[], EXPORT_COLS, "lost-sales")}
              className="min-h-[36px] inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
            >
              <Download className="h-3.5 w-3.5" /> Excel
            </button>
            <button
              type="button"
              disabled={!data || data.rows.length === 0}
              onClick={() => data && void exportToPDF("Lost Sales Report", data.rows as unknown as Record<string, unknown>[], EXPORT_COLS, "lost-sales")}
              className="min-h-[36px] inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
            >
              <Download className="h-3.5 w-3.5" /> PDF
            </button>
          </div>
        }
      />

      {err && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-800 flex items-center gap-2">
          <AlertCircle className="h-4 w-4 shrink-0" />
          {err}
        </div>
      )}

      {data && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <KpiTile label="Recorded Entries" value={data.summary.totalEntries} />
          <KpiTile label="Total Demand Units" value={data.summary.totalUnits} tone="warning" />
          <KpiTile label="Walked Out Units" value={data.summary.walkedOutUnits} tone="danger" />
          <KpiTile label="Prebooked / Transfer" value={(data.summary.prebookedUnits ?? 0) + (data.summary.transferredUnits ?? 0)} tone="success" />
        </div>
      )}

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 rounded-lg border border-slate-200 bg-white p-3">
        <select aria-label="Filter store" value={storeId} onChange={(e) => setStoreId(e.target.value)} className="min-h-[38px] rounded-md border border-slate-200 bg-white px-2.5 text-xs text-slate-800">
          <option value="">All Stores</option>
          {stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
        <select aria-label="Filter outcome" value={filterOutcome} onChange={(e) => setFilterOutcome(e.target.value)} className="min-h-[38px] rounded-md border border-slate-200 bg-white px-2.5 text-xs text-slate-800">
          <option value="">All Outcomes</option>
          <option value="WALKED_OUT">Walked Out</option>
          <option value="PREBOOKED">Prebooked</option>
          <option value="TRANSFERRED">Transfer Requested</option>
          <option value="ALTERNATE_SOLD">Alternate Sold</option>
        </select>
        <Input type="date" aria-label="From date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} className="min-h-[38px] tabular-nums" />
        <Input type="date" aria-label="To date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} className="min-h-[38px] tabular-nums" />
      </div>

      <form onSubmit={handleSubmit} className="rounded-lg border border-slate-200 bg-white p-4 space-y-3">
        <p className="text-xs font-semibold uppercase tracking-wider text-slate-500">Record Unavailable Demand</p>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2.5">
          <Input placeholder="Model / SKU *" value={modelName} onChange={(e) => setModelName(e.target.value)} required />
          <Input placeholder="Size (e.g. 29T / M)" value={size} onChange={(e) => setSize(e.target.value)} />
          <Input placeholder="Colour" value={color} onChange={(e) => setColor(e.target.value)} />
          <Input type="number" min={1} max={100} placeholder="Qty" value={quantity} onChange={(e) => setQuantity(e.target.value)} />
          <select value={outcome} onChange={(e) => setOutcome(e.target.value as LostSaleRow["outcome"])} className="min-h-[38px] rounded-md border border-slate-200 bg-white px-3 text-xs text-slate-800">
            <option value="WALKED_OUT">Walked Out</option>
            <option value="PREBOOKED">Prebooked</option>
            <option value="TRANSFERRED">Transfer Requested</option>
            <option value="ALTERNATE_SOLD">Alternate Sold</option>
          </select>
        </div>
        <div className="flex flex-col sm:flex-row gap-2.5">
          <Input placeholder="Notes (optional)" value={notes} onChange={(e) => setNotes(e.target.value)} className="flex-1" />
          <Button type="submit" disabled={saving || !modelName.trim()}>
            <Plus className="h-4 w-4 mr-1.5" />
            {saving ? "Saving…" : "Record Lost Sale"}
          </Button>
        </div>
      </form>

      {loading ? (
        <SkeletonList count={4} type="card" />
      ) : (
        <div className="space-y-2">
          {(data?.rows ?? []).map((r) => (
            <div key={r.id} className="rounded-lg border border-slate-200 bg-white p-3.5 flex items-start justify-between gap-3">
              <div>
                <p className="text-sm font-semibold text-slate-900">
                  {r.modelName} <span className="text-slate-500 font-normal">× {r.quantity}</span>
                </p>
                <p className="text-xs text-slate-500 mt-0.5">
                  {[r.size && `Size: ${r.size}`, r.color && `Colour: ${r.color}`, r.recordedByName && `By: ${r.recordedByName}`]
                    .filter(Boolean)
                    .join(" · ") || "No extra details"}
                  {r.notes ? ` · ${r.notes}` : ""}
                </p>
              </div>
              <Badge variant={r.outcome === "WALKED_OUT" ? "danger" : "info"}>{r.outcome.replace(/_/g, " ")}</Badge>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

"use client";

import { useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { SkeletonList } from "@/components/ui/skeleton";
import { WorkbenchHeader } from "@/components/ui/workbench";

interface PurchasingP1Data {
  days: number;
  canSeeFinancials: boolean;
  insufficientSalesData: boolean;
  brandProfitability: Array<{
    brandId: string;
    brandName: string;
    unitsSold: number;
    revenue: number | null;
    grossProfit: number | null;
    inventoryAtCost: number | null;
    profitToInventoryPct: number | null;
  }>;
  vendorPerformance: Array<{
    vendorId: string;
    vendorName: string;
    poCount: number;
    missingDueDates: number;
    shipmentCount: number;
    lateReceipts: number;
    shortReceipts: number;
    damagedUnits: number;
  }>;
  poEffectiveness: Array<{
    shipmentId: string;
    shipmentNo: string;
    brandName: string;
    ageDays: number;
    receivedUnits: number;
    attributionBasis: string;
    sold30d: number | null;
    sold60d: number | null;
    sold90d: number | null;
    cohortStatus: string;
  }>;
}

function fmt(v: number | null) {
  if (v === null) return "Restricted";
  return `₹${v.toLocaleString("en-IN", { maximumFractionDigits: 0 })}`;
}

export default function PurchasingP1Page() {
  const [tab, setTab] = useState<"brands" | "vendors" | "cohorts">("brands");
  const [data, setData] = useState<PurchasingP1Data | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setLoading(true);
    fetch("/api/reports/p1/purchasing?days=30")
      .then(async (r) => {
        const json = await r.json().catch(() => null);
        if (!r.ok || !json?.success) {
          setError(json?.error || `Failed to load purchasing report (${r.status})`);
          return;
        }
        setData(json.data);
      })
      .catch(() => setError("Failed to load purchasing report"))
      .finally(() => setLoading(false));
  }, []);

  return (
    <div className="space-y-4">
      <WorkbenchHeader
        backHref="/reports"
        backLabel="Reports"
        eyebrow="P1 Purchasing · #18, #19, #22"
        title="Brand Margin, Vendors & POs"
        subtitle="Brand profitability vs inventory cost, vendor SLA, and 30/60/90-day batch sell-through"
      />

      <div className="inline-flex rounded-lg border border-slate-200 bg-slate-100 p-0.5 text-xs overflow-x-auto max-w-full">
        {(
          [
            ["brands", "Brand Margin (#18)"],
            ["vendors", "Vendor SLA (#19)"],
            ["cohorts", "PO 30/60/90d (#22)"],
          ] as const
        ).map(([k, label]) => (
          <button
            key={k}
            type="button"
            onClick={() => setTab(k)}
            className={`px-3 py-1.5 rounded-md font-semibold whitespace-nowrap ${
              tab === k ? "bg-white text-slate-900 shadow-2xs" : "text-slate-600"
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-800">{error}</div>
      )}

      {loading ? (
        <SkeletonList count={4} type="card" />
      ) : data ? (
        <>
          {data.insufficientSalesData && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900">
              No outward sales transactions in the last {data.days} days — gross profit metrics reflect 0 recorded sales.
            </div>
          )}

          {tab === "brands" && (
            <div className="space-y-2">
              {!data.canSeeFinancials && (
                <div className="rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs text-slate-600">
                  Financial totals are restricted to Admin and authorized Accounts/Cost roles.
                </div>
              )}
              {data.brandProfitability.map((b) => (
                <div key={b.brandId} className="rounded-lg border border-slate-200 bg-white p-3.5">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-sm font-semibold text-slate-900">{b.brandName}</p>
                    <Badge variant="info">Sold: {b.unitsSold}</Badge>
                  </div>
                  {data.canSeeFinancials && (
                    <p className="text-xs text-slate-600 mt-1 tabular-nums">
                      Gross Profit: <strong>{fmt(b.grossProfit)}</strong> · Inv Cost: {fmt(b.inventoryAtCost)} · Return:{" "}
                      {b.profitToInventoryPct !== null ? `${b.profitToInventoryPct}%` : "N/A"}
                    </p>
                  )}
                </div>
              ))}
            </div>
          )}

          {tab === "vendors" && (
            <div className="space-y-2">
              {data.vendorPerformance.map((v) => (
                <div key={v.vendorId} className="rounded-lg border border-slate-200 bg-white p-3.5">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-sm font-semibold text-slate-900">{v.vendorName}</p>
                    {v.missingDueDates > 0 && <Badge variant="warning">{v.missingDueDates} missing due date</Badge>}
                  </div>
                  <p className="text-xs text-slate-600 mt-1 tabular-nums">
                    POs: {v.poCount} · Shipments: {v.shipmentCount} · Late: {v.lateReceipts} · Short: {v.shortReceipts} · Damaged: {v.damagedUnits}
                  </p>
                </div>
              ))}
            </div>
          )}

          {tab === "cohorts" && (
            <div className="space-y-2">
              {data.poEffectiveness.map((c) => (
                <div key={c.shipmentId} className="rounded-lg border border-slate-200 bg-white p-3.5">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <span className="font-mono text-xs font-semibold text-slate-900">{c.shipmentNo} · {c.brandName}</span>
                    <div className="flex gap-1.5">
                      <Badge variant={c.cohortStatus === "MATURE_90D" ? "success" : "warning"}>
                        {c.cohortStatus.replace(/_/g, " ")} ({c.ageDays}d)
                      </Badge>
                      <Badge variant="default">{c.attributionBasis.replace(/_/g, " ")}</Badge>
                    </div>
                  </div>
                  <p className="text-xs text-slate-600 mt-1 tabular-nums">
                    Received: {c.receivedUnits} · Sold 30d: {c.sold30d ?? "Pooled"} · 60d: {c.sold60d ?? "Pooled"} · 90d: {c.sold90d ?? "Pooled"}
                  </p>
                </div>
              ))}
            </div>
          )}
        </>
      ) : null}
    </div>
  );
}

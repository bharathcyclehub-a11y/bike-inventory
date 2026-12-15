"use client";

import { useEffect, useState } from "react";
import { ArrowRightLeft, AlertTriangle, PackagePlus } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { SkeletonList } from "@/components/ui/skeleton";
import { WorkbenchHeader, KpiTile } from "@/components/ui/workbench";

interface ReplenishmentData {
  days: number;
  insufficientSalesHistory: boolean;
  replenishment: {
    totalSuggestions: number;
    suggestions: Array<{
      productId: string;
      sku: string;
      productName: string;
      storeName: string;
      floorWarehouseName: string;
      floorAvailable: number;
      incomingToFloor: number;
      godownAssembled: number;
      godownBoxed: number;
      suggestion: string;
    }>;
  };
  coverAndShortage: {
    reorderCount: number;
    stopBuyCount: number;
    stockoutCount: number;
    rows: Array<{
      productId: string;
      sku: string;
      productName: string;
      brandName: string | null;
      leadDays: number;
      available: number;
      incomingQty: number;
      soldInWindow: number;
      daysOfCover: number | null;
      demandStatus: string;
      action: "REORDER" | "STOP_BUY" | "OK";
      reason: string;
    }>;
  };
}

export default function ReplenishmentP1Page() {
  const [days, setDays] = useState(30);
  const [tab, setTab] = useState<"replenish" | "cover">("replenish");
  const [data, setData] = useState<ReplenishmentData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setLoading(true);
    setError(null);
    fetch(`/api/reports/p1/replenishment?days=${days}`)
      .then(async (r) => {
        const json = await r.json().catch(() => null);
        if (!r.ok || !json?.success) {
          setError(json?.error || `Failed to load replenishment (${r.status})`);
          return;
        }
        setData(json.data);
      })
      .catch(() => setError("Failed to load replenishment"))
      .finally(() => setLoading(false));
  }, [days]);

  return (
    <div className="space-y-4">
      <WorkbenchHeader
        backHref="/reports"
        backLabel="Reports"
        eyebrow="P1 Planning · #13, #16, #17"
        title="Store Replenishment & Cover"
        subtitle="Floor vs godown transfer suggestions, days of cover, and reorder/stop-buy signals"
      />

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex rounded-lg border border-slate-200 bg-slate-100 p-0.5 text-xs">
          <button
            type="button"
            onClick={() => setTab("replenish")}
            className={`px-3 py-1.5 rounded-md font-semibold ${tab === "replenish" ? "bg-white text-slate-900 shadow-2xs" : "text-slate-600"}`}
          >
            Floor Replenishment (#13)
          </button>
          <button
            type="button"
            onClick={() => setTab("cover")}
            className={`px-3 py-1.5 rounded-md font-semibold ${tab === "cover" ? "bg-white text-slate-900 shadow-2xs" : "text-slate-600"}`}
          >
            Days of Cover &amp; Stock (#16–17)
          </button>
        </div>

        <select
          aria-label="Demand window"
          value={days}
          onChange={(e) => setDays(Number(e.target.value))}
          className="min-h-[36px] rounded-md border border-slate-200 bg-white px-2.5 text-xs"
        >
          <option value={30}>30-day demand</option>
          <option value={60}>60-day demand</option>
          <option value={90}>90-day demand</option>
        </select>
      </div>

      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-800">{error}</div>
      )}

      {loading ? (
        <SkeletonList count={4} type="card" />
      ) : data ? (
        <>
          {data.insufficientSalesHistory && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900">
              Insufficient outward sales history — days-of-cover items with 0 sales are flagged rather than extrapolated.
            </div>
          )}

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
            <KpiTile
              label="Floor Gaps"
              value={data.replenishment.totalSuggestions}
              tone={data.replenishment.totalSuggestions > 0 ? "warning" : "success"}
              icon={<ArrowRightLeft className="h-4 w-4" />}
            />
            <KpiTile
              label="Reorder Signals"
              value={data.coverAndShortage.reorderCount}
              tone={data.coverAndShortage.reorderCount > 0 ? "danger" : "neutral"}
              icon={<PackagePlus className="h-4 w-4" />}
            />
            <KpiTile
              label="Stop-Buy"
              value={data.coverAndShortage.stopBuyCount}
              tone={data.coverAndShortage.stopBuyCount > 0 ? "warning" : "neutral"}
            />
            <KpiTile
              label="Stockouts Now"
              value={data.coverAndShortage.stockoutCount}
              tone={data.coverAndShortage.stockoutCount > 0 ? "danger" : "neutral"}
              icon={<AlertTriangle className="h-4 w-4" />}
            />
          </div>

          {tab === "replenish" ? (
            <div className="space-y-2">
              {data.replenishment.suggestions.length === 0 ? (
                <div className="rounded-lg border border-slate-200 bg-white p-6 text-center text-xs text-slate-500">
                  No 0-floor SKUs with available godown stock found.
                </div>
              ) : (
                data.replenishment.suggestions.map((s) => (
                  <div key={`${s.productId}:${s.floorWarehouseName}`} className="rounded-lg border border-slate-200 bg-white p-3.5">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <p className="text-sm font-semibold text-slate-900">{s.productName}</p>
                        <p className="text-xs text-slate-500 font-mono">{s.sku} · {s.storeName} ({s.floorWarehouseName})</p>
                      </div>
                      <Badge variant={s.suggestion === "TRANSFER_ASSEMBLED" ? "success" : "warning"}>
                        {s.suggestion.replace(/_/g, " ")}
                      </Badge>
                    </div>
                    <p className="text-xs text-slate-600 mt-1.5 tabular-nums">
                      Floor Avail: {s.floorAvailable} · Incoming: {s.incomingToFloor} · Godown Assembled: {s.godownAssembled} · Godown Boxed: {s.godownBoxed}
                    </p>
                  </div>
                ))
              )}
            </div>
          ) : (
            <div className="space-y-2">
              {data.coverAndShortage.rows.map((r) => (
                <div key={r.productId} className="rounded-lg border border-slate-200 bg-white p-3.5">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <p className="text-sm font-semibold text-slate-900">{r.productName}</p>
                      <p className="text-xs text-slate-500 font-mono">{r.sku}{r.brandName ? ` · ${r.brandName}` : ""} · Lead {r.leadDays}d</p>
                    </div>
                    <Badge variant={r.action === "REORDER" ? "danger" : r.action === "STOP_BUY" ? "warning" : "default"}>
                      {r.action}
                    </Badge>
                  </div>
                  <p className="text-xs text-slate-600 mt-1 tabular-nums">
                    Avail: {r.available} · Incoming: {r.incomingQty} · Sold ({days}d): {r.soldInWindow} · Cover:{" "}
                    <strong>{r.daysOfCover !== null ? `${r.daysOfCover}d` : r.demandStatus.replace(/_/g, " ")}</strong>
                  </p>
                  <p className="text-[11px] text-slate-500 mt-0.5">{r.reason}</p>
                </div>
              ))}
            </div>
          )}
        </>
      ) : null}
    </div>
  );
}

"use client";

import { useEffect, useState } from "react";
import { Truck, Clock, ArrowRightLeft } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { SkeletonList } from "@/components/ui/skeleton";
import { WorkbenchHeader, KpiTile } from "@/components/ui/workbench";

interface DeliveriesP1Data {
  days: number;
  batches: {
    totalBatches: number;
    insufficientData: boolean;
    rows: Array<{
      batchKey: string;
      vehicleNo: string;
      scheduledDate: string | null;
      assigned: number;
      loaded: number;
      delivered: number;
      failed: number;
      returned: number;
    }>;
  };
  turnaround: {
    walkoutCount: number;
    walkoutMedianHours: number | null;
    walkoutP90Hours: number | null;
    vehicleCount: number;
    vehicleMedianHours: number | null;
    vehicleP90Hours: number | null;
    qcDispatchWaitMedianHours: number | null;
    onTimeEligible: number;
    onTimeRatePct: number | null;
    insufficientData: boolean;
  };
  transferDelays: {
    totalOpen: number;
    overdueCount: number;
    overdueUnits: number;
    rows: Array<{
      id: string;
      orderNo: string;
      status: string;
      fromWarehouse: string;
      toWarehouse: string;
      requestedUnits: number;
      receivedUnits: number;
      openUnits: number;
      isPartialReceipt: boolean;
      openHours: number;
      isOverdue: boolean;
      nextResponsibleRole: string;
    }>;
  };
}

export default function DeliveriesP1Page() {
  const [data, setData] = useState<DeliveriesP1Data | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setLoading(true);
    fetch("/api/reports/p1/deliveries?days=30")
      .then(async (r) => {
        const json = await r.json().catch(() => null);
        if (!r.ok || !json?.success) {
          setError(json?.error || `Failed to load delivery SLA report (${r.status})`);
          return;
        }
        setData(json.data);
      })
      .catch(() => setError("Failed to load delivery SLA report"))
      .finally(() => setLoading(false));
  }, []);

  return (
    <div className="space-y-4">
      <WorkbenchHeader
        backHref="/reports"
        backLabel="Reports"
        eyebrow="P1 Logistics · #14, #15, #21"
        title="Batches, Turnaround & Transfers"
        subtitle="Vehicle delivery batches, walk-out vs vehicle turnaround, and open transfer delays"
      />

      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-800">{error}</div>
      )}

      {loading ? (
        <SkeletonList count={4} type="card" />
      ) : data ? (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
            <KpiTile
              label="Walk-Out Median"
              value={data.turnaround.walkoutMedianHours !== null ? `${data.turnaround.walkoutMedianHours}h` : "N/A"}
              hint={data.turnaround.walkoutP90Hours !== null ? `p90: ${data.turnaround.walkoutP90Hours}h (${data.turnaround.walkoutCount})` : `${data.turnaround.walkoutCount} samples`}
              icon={<Clock className="h-4 w-4" />}
            />
            <KpiTile
              label="Vehicle Median"
              value={data.turnaround.vehicleMedianHours !== null ? `${data.turnaround.vehicleMedianHours}h` : "N/A"}
              hint={data.turnaround.vehicleP90Hours !== null ? `p90: ${data.turnaround.vehicleP90Hours}h (${data.turnaround.vehicleCount})` : `${data.turnaround.vehicleCount} samples`}
              icon={<Truck className="h-4 w-4" />}
            />
            <KpiTile
              label="On-Time Rate"
              value={data.turnaround.onTimeRatePct !== null ? `${data.turnaround.onTimeRatePct}%` : "N/A"}
              hint={`${data.turnaround.onTimeEligible} scheduled`}
            />
            <KpiTile
              label="Overdue Transfers"
              value={data.transferDelays.overdueCount}
              tone={data.transferDelays.overdueCount > 0 ? "danger" : "success"}
              hint={`${data.transferDelays.overdueUnits} overdue units`}
              icon={<ArrowRightLeft className="h-4 w-4" />}
            />
          </div>

          {data.turnaround.insufficientData && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900">
              Insufficient completed handover samples ({data.turnaround.walkoutCount + data.turnaround.vehicleCount}) for statistically reliable turnaround percentiles.
            </div>
          )}

          <div className="space-y-2">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-500">
              Open Transfers &amp; Transit Delays (#21)
            </h2>
            {data.transferDelays.rows.length === 0 ? (
              <div className="rounded-lg border border-slate-200 bg-white p-4 text-xs text-slate-500">No open transfers.</div>
            ) : (
              data.transferDelays.rows.map((t) => (
                <div key={t.id} className="rounded-lg border border-slate-200 bg-white p-3.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-xs font-semibold text-slate-900">{t.orderNo}</span>
                    <div className="flex gap-1.5">
                      {t.isPartialReceipt && <Badge variant="warning">Partial</Badge>}
                      <Badge variant={t.isOverdue ? "danger" : "info"}>{t.openHours}h · {t.status}</Badge>
                    </div>
                  </div>
                  <p className="text-xs text-slate-700 mt-1">
                    {t.fromWarehouse} → {t.toWarehouse} · Open: {t.openUnits}/{t.requestedUnits} units
                  </p>
                  <p className="text-[11px] text-slate-500 mt-0.5">Next: {t.nextResponsibleRole}</p>
                </div>
              ))
            )}
          </div>

          <div className="space-y-2">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-500">
              Vehicle &amp; Scheduled Batches (#14)
            </h2>
            {data.batches.rows.length === 0 ? (
              <div className="rounded-lg border border-slate-200 bg-white p-4 text-xs text-slate-500">
                No scheduled or vehicle-assigned batches in the last 30 days.
              </div>
            ) : (
              data.batches.rows.map((b) => (
                <div key={b.batchKey} className="rounded-lg border border-slate-200 bg-white p-3 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-slate-900">{b.vehicleNo} · {b.scheduledDate}</span>
                    <span className="tabular-nums text-slate-600">Assigned {b.assigned}</span>
                  </div>
                  <p className="text-slate-600 mt-1 tabular-nums">
                    Loaded: {b.loaded} · Delivered: {b.delivered} · Failed: {b.failed} · Returned: {b.returned}
                  </p>
                </div>
              ))
            )}
          </div>
        </>
      ) : null}
    </div>
  );
}

"use client";

import { useEffect, useState } from "react";
import { Wrench, ShieldCheck, Star } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { SkeletonList } from "@/components/ui/skeleton";
import { WorkbenchHeader, KpiTile } from "@/components/ui/workbench";

interface AssemblyP1Data {
  days: number;
  isAdmin: boolean;
  insufficientData: boolean;
  productivity: {
    mechanics: Array<{
      mechanicId: string;
      mechanicName: string;
      assemblyCount: number;
      displayPrepCount: number;
      finalQcCount: number;
      reworkCount: number;
      totalCompleted: number;
      medianMinutes: number | null;
      avgMinutes: number | null;
    }>;
    repairUnitsInQueue: number;
    recentSerialLogs: Array<{
      taskId: string;
      unitCode: string;
      sku: string;
      activityType: string;
      mechanicName: string;
      status: string;
      isRework: boolean;
      durationMinutes: number | null;
    }>;
  };
  quality: {
    firstAttemptTotal: number;
    firstAttemptPassed: number;
    firstPassRatePct: number | null;
    repeatChecksTotal: number;
    repeatChecksPassed: number;
    insufficientQcData: boolean;
    reworkReasons: Array<{ reason: string; count: number }>;
  };
  priorityQueue: Array<{
    rank: number;
    unitId: string;
    unitCode: string;
    sku: string;
    productName: string;
    warehouseName: string;
    status: string;
    isBooked: boolean;
    invoiceNo: string | null;
    receivedAt: string | null;
    ageUnknown: boolean;
    assignmentMode: string | null;
    assignedTo: string | null;
    overrideReason: string | null;
  }>;
}

export default function AssemblyP1Page() {
  const [days, setDays] = useState(30);
  const [tab, setTab] = useState<"productivity" | "quality" | "priority">("productivity");
  const [data, setData] = useState<AssemblyP1Data | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setLoading(true);
    setError(null);
    fetch(`/api/reports/p1/assembly?days=${days}`)
      .then(async (r) => {
        const json = await r.json().catch(() => null);
        if (!r.ok || !json?.success) {
          setError(json?.error || `Failed to load assembly report (${r.status})`);
          return;
        }
        setData(json.data);
      })
      .catch(() => setError("Failed to load assembly report"))
      .finally(() => setLoading(false));
  }, [days]);

  return (
    <div className="space-y-4">
      <WorkbenchHeader
        backHref="/reports"
        backLabel="Reports"
        eyebrow="P1 Operations · #11, #12, #20"
        title="Assembly Productivity & Quality"
        subtitle="Mechanic output, first-attempt QC pass rate, and customer-priority queue"
      />

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex rounded-lg border border-slate-200 bg-slate-100 p-0.5 text-xs">
          {(
            [
              ["productivity", "Productivity (#11)"],
              ["quality", "QC Quality (#20)"],
              ["priority", "Priority Queue (#12)"],
            ] as const
          ).map(([k, label]) => (
            <button
              key={k}
              type="button"
              onClick={() => setTab(k)}
              className={`px-3 py-1.5 rounded-md font-semibold transition-colors ${
                tab === k ? "bg-white text-slate-900 shadow-2xs" : "text-slate-600"
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <select
          aria-label="Window days"
          value={days}
          onChange={(e) => setDays(Number(e.target.value))}
          className="min-h-[36px] rounded-md border border-slate-200 bg-white px-2.5 text-xs"
        >
          <option value={7}>Last 7 days</option>
          <option value={30}>Last 30 days</option>
          <option value={90}>Last 90 days</option>
        </select>
      </div>

      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-800">{error}</div>
      )}

      {loading ? (
        <SkeletonList count={4} type="card" />
      ) : data ? (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
            <KpiTile
              label="First-Pass QC"
              value={data.quality.firstPassRatePct !== null ? `${data.quality.firstPassRatePct}%` : "N/A"}
              hint={data.quality.insufficientQcData ? "Insufficient QC data" : `${data.quality.firstAttemptPassed}/${data.quality.firstAttemptTotal} units`}
              tone={data.quality.insufficientQcData ? "warning" : "success"}
              icon={<ShieldCheck className="h-4 w-4" />}
            />
            <KpiTile
              label="Repeat QC"
              value={data.quality.repeatChecksTotal}
              hint={`${data.quality.repeatChecksPassed} passed on retry`}
            />
            <KpiTile
              label="Repair Queue"
              value={data.productivity.repairUnitsInQueue}
              tone={data.productivity.repairUnitsInQueue > 0 ? "warning" : "neutral"}
              icon={<Wrench className="h-4 w-4" />}
            />
            <KpiTile
              label="Priority Queue"
              value={data.priorityQueue.length}
              hint={`${data.priorityQueue.filter((p) => p.isBooked).length} customer-booked`}
              icon={<Star className="h-4 w-4" />}
            />
          </div>

          {tab === "productivity" && (
            <div className="space-y-2.5">
              {!data.isAdmin && (
                <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600">
                  Durations are restricted to Administrators; counts by activity and rework are shown below.
                </div>
              )}
              {data.productivity.mechanics.length === 0 ? (
                <div className="rounded-lg border border-slate-200 bg-white p-6 text-center text-xs text-slate-500">
                  No completed assembly tasks in the last {days} days.
                </div>
              ) : (
                data.productivity.mechanics.map((m) => (
                  <div key={m.mechanicId} className="rounded-lg border border-slate-200 bg-white p-3.5">
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-sm font-semibold text-slate-900">{m.mechanicName}</p>
                      <Badge variant="info">Total: {m.totalCompleted}</Badge>
                    </div>
                    <p className="text-xs text-slate-600 mt-1 tabular-nums">
                      Assembly: {m.assemblyCount} · Pedal Fixing: {m.displayPrepCount} · Final QC: {m.finalQcCount} · Rework: {m.reworkCount}
                      {data.isAdmin && m.medianMinutes !== null ? ` · Median: ${m.medianMinutes}m` : ""}
                    </p>
                  </div>
                ))
              )}
            </div>
          )}

          {tab === "quality" && (
            <div className="space-y-2.5">
              {data.quality.insufficientQcData && (
                <div className="rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900">
                  Insufficient Final QC data in the selected window ({data.quality.firstAttemptTotal} first-attempt results).
                </div>
              )}
              {data.quality.reworkReasons.length > 0 ? (
                data.quality.reworkReasons.map((r) => (
                  <div key={r.reason} className="rounded-lg border border-slate-200 bg-white p-3 flex items-center justify-between text-xs">
                    <span className="text-slate-800">{r.reason}</span>
                    <Badge variant="warning">{r.count}</Badge>
                  </div>
                ))
              ) : (
                <div className="rounded-lg border border-slate-200 bg-white p-6 text-center text-xs text-slate-500">
                  No rework or hold reasons recorded in the last {days} days.
                </div>
              )}
            </div>
          )}

          {tab === "priority" && (
            <div className="space-y-2">
              {data.priorityQueue.slice(0, 50).map((u) => (
                <div key={u.unitId} className="rounded-lg border border-slate-200 bg-white p-3 flex items-start justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="font-mono text-xs font-semibold text-slate-900">#{u.rank} {u.unitCode}</span>
                      {u.isBooked && <Badge variant="danger">Booked · {u.invoiceNo}</Badge>}
                      {u.ageUnknown && <Badge variant="warning">Age Unknown</Badge>}
                      {u.overrideReason && <Badge variant="info">Override</Badge>}
                    </div>
                    <p className="text-xs text-slate-700 mt-0.5">{u.productName} ({u.sku})</p>
                    <p className="text-[11px] text-slate-500">
                      {u.warehouseName} · {u.status}
                      {u.assignedTo ? ` · ${u.assignedTo}` : u.assignmentMode === "TEAM" ? " · Team Pool" : ""}
                    </p>
                  </div>
                </div>
              ))}
            </div>
          )}
        </>
      ) : null}
    </div>
  );
}

"use client";

import { useCallback, useEffect, useState } from "react";
import { ShieldCheck } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { apiTry } from "@/lib/api-client";

interface ActivitySummary {
  count: number;
  medianActiveSeconds: number | null;
  medianElapsedSeconds: number | null;
  medianHoldSeconds: number | null;
}

interface AdminPerfPayload {
  days: number;
  counts: {
    firstBuilds: number;
    displayPreps: number;
    finalQcPasses: number;
    finalQcPassRate: number | null;
    holdsOrRework: number;
  };
  byActivity: {
    ASSEMBLY: ActivitySummary;
    DISPLAY_PREP: ActivitySummary;
    FINAL_QC: ActivitySummary;
  };
  fifoClearance: {
    oldestBuiltDays: number | null;
    avgBoxAgeDays: number | null;
  };
}

function fmtMins(sec: number | null): string {
  if (sec === null) return "—";
  return `${Math.round(sec / 60)}m`;
}

export function AdminPerformanceTab() {
  const [days, setDays] = useState(7);
  const [data, setData] = useState<AdminPerfPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    const res = await apiTry<AdminPerfPayload>(`/api/assembly/admin-performance?days=${days}`);
    setLoading(false);
    if (res.error) {
      setError(res.error);
      return;
    }
    setData(res.data ?? null);
  }, [days]);

  useEffect(() => {
    void load();
  }, [load]);

  if (loading) return <div className="p-4 text-xs text-slate-500">Loading admin analytics...</div>;
  if (error) return <div className="rounded-lg border border-rose-200 bg-rose-50 p-4 text-xs text-rose-700">{error}</div>;
  if (!data) return null;

  return (
    <div role="tabpanel" className="mx-auto max-w-2xl space-y-4">
      <div className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2.5">
        <div className="flex items-center gap-2">
          <ShieldCheck className="h-4 w-4 text-slate-800" />
          <span className="text-sm font-bold text-slate-900">Assembly Performance</span>
          <Badge variant="danger" className="text-[10px]">ADMIN ONLY</Badge>
        </div>
        <select
          value={days}
          onChange={(e) => setDays(Number(e.target.value))}
          className="h-9 rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700"
        >
          <option value={7}>Last 7 Days</option>
          <option value={14}>Last 14 Days</option>
          <option value={30}>Last 30 Days</option>
        </select>
      </div>

      <div className="grid grid-cols-2 gap-2.5">
        <Card className="border border-slate-200 bg-white">
          <CardContent className="p-3">
            <div className="text-[11px] font-medium text-slate-500">First Builds</div>
            <div className="mt-1 font-mono text-2xl font-bold text-slate-900">{data.counts.firstBuilds}</div>
          </CardContent>
        </Card>
        <Card className="border border-slate-200 bg-white">
          <CardContent className="p-3">
            <div className="text-[11px] font-medium text-slate-500">Display Preps (Pedals)</div>
            <div className="mt-1 font-mono text-2xl font-bold text-slate-900">{data.counts.displayPreps}</div>
          </CardContent>
        </Card>
        <Card className="border border-slate-200 bg-white">
          <CardContent className="p-3">
            <div className="text-[11px] font-medium text-slate-500">Final QC Passes</div>
            <div className="mt-1 font-mono text-2xl font-bold text-slate-900">
              {data.counts.finalQcPasses}
              {data.counts.finalQcPassRate !== null && (
                <span className="ml-2 text-xs font-semibold text-emerald-700">{data.counts.finalQcPassRate}%</span>
              )}
            </div>
          </CardContent>
        </Card>
        <Card className="border border-slate-200 bg-white">
          <CardContent className="p-3">
            <div className="text-[11px] font-medium text-slate-500">Holds / Rework</div>
            <div className="mt-1 font-mono text-2xl font-bold text-rose-700">{data.counts.holdsOrRework}</div>
          </CardContent>
        </Card>
      </div>

      {(["ASSEMBLY", "DISPLAY_PREP", "FINAL_QC"] as const).map((key) => {
        const s = data.byActivity[key];
        const title =
          key === "ASSEMBLY"
            ? "Assembly (First Build)"
            : key === "DISPLAY_PREP"
              ? "Display Preparation (Pedal Fixing)"
              : "Final QC (6-Point Check)";
        return (
          <Card key={key} className="border border-slate-200 bg-white">
            <CardContent className="p-3.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-slate-900">{title}</span>
                <span className="font-mono text-xs text-slate-500">n={s.count}</span>
              </div>
              <div className="mt-2.5 grid grid-cols-3 gap-2 text-xs">
                <div>
                  <div className="text-[10px] text-slate-500">Median Active</div>
                  <div className="font-mono text-sm font-bold text-slate-900">{fmtMins(s.medianActiveSeconds)}</div>
                </div>
                <div>
                  <div className="text-[10px] text-slate-500">Elapsed</div>
                  <div className="font-mono text-sm font-bold text-slate-900">{fmtMins(s.medianElapsedSeconds)}</div>
                </div>
                <div>
                  <div className="text-[10px] text-slate-500">Hold</div>
                  <div className="font-mono text-sm font-bold text-slate-900">{fmtMins(s.medianHoldSeconds)}</div>
                </div>
              </div>
            </CardContent>
          </Card>
        );
      })}

      <Card className="border border-slate-200 bg-white">
        <CardContent className="flex items-center justify-between p-3.5">
          <div>
            <div className="text-xs font-bold text-slate-900">Stock-Age Clearance (FIFO)</div>
            <div className="mt-0.5 text-xs text-slate-600">
              Oldest Built: <span className="font-mono font-bold">{data.fifoClearance.oldestBuiltDays ?? "—"}d</span> · Avg Age Cleared:{" "}
              <span className="font-mono font-bold">{data.fifoClearance.avgBoxAgeDays ?? "—"}d</span>
            </div>
          </div>
          <Badge variant="success">FIFO</Badge>
        </CardContent>
      </Card>
    </div>
  );
}

"use client";

import { useState } from "react";
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Clock,
  MapPin,
  Users,
  Loader2,
} from "lucide-react";
import { formatDateTime } from "@/lib/utils";
import type { ReceivingTelemetry } from "./live-receiving-workspace";

export function ManagerReceivingMonitor({
  shipmentId,
  shipmentStatus,
  telemetry,
  pendingSerials,
  canResolveDiscrepancies,
  onResolved,
}: {
  shipmentId: string;
  shipmentStatus: string;
  telemetry: ReceivingTelemetry;
  pendingSerials: string[];
  canResolveDiscrepancies: boolean;
  onResolved: () => Promise<void>;
}) {
  const [resolvingId, setResolvingId] = useState<string | null>(null);
  const [showAllRemaining, setShowAllRemaining] = useState(false);
  const [error, setError] = useState("");

  const handleResolve = async (issueId: string) => {
    setResolvingId(issueId);
    setError("");
    try {
      const res = await fetch(`/api/inbound/${shipmentId}/issues`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          issueId,
          resolution: "Reviewed and resolved by Warehouse Manager",
        }),
      });
      const json = (await res.json().catch(() => null)) as {
        success?: boolean;
        error?: string;
      } | null;
      setResolvingId(null);
      if (!res.ok || !json?.success) {
        setError(json?.error || "Could not resolve discrepancy");
        return;
      }
      await onResolved();
    } catch {
      setResolvingId(null);
      setError("Network error resolving discrepancy");
    }
  };

  const visibleRemaining = showAllRemaining ? pendingSerials : pendingSerials.slice(0, 10);

  return (
    <section
      aria-label="Warehouse Manager live receiving monitor"
      className="rounded-2xl border border-slate-200 bg-white overflow-hidden divide-y divide-slate-100"
    >
      <div className="px-3.5 py-2.5 bg-slate-50/80 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <Activity className="h-4 w-4 text-[#185ad8]" aria-hidden="true" />
          <h2 className="text-xs font-bold uppercase tracking-[0.04em] text-slate-800">
            Manager Receiving Monitor
          </h2>
        </div>
        <span
          className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-bold ${
            shipmentStatus === "DELIVERED"
              ? "bg-emerald-50 text-emerald-800 border border-emerald-200"
              : telemetry.receivedBicycles > 0
                ? "bg-blue-50 text-[#185ad8] border border-blue-200"
                : "bg-sky-50 text-sky-800 border border-sky-200"
          }`}
        >
          {shipmentStatus === "DELIVERED"
            ? "Completed"
            : telemetry.receivedBicycles > 0
              ? "Receiving In Progress"
              : "Awaiting Arrival"}
        </span>
      </div>

      {/* KPI Grid */}
      <div className="p-3.5 grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs tabular-nums">
        <div className="rounded-xl bg-slate-50 border border-slate-200/70 p-2.5">
          <span className="text-[10px] font-bold uppercase text-slate-500 block">Expected</span>
          <span className="text-base font-extrabold text-slate-900">
            {telemetry.expectedBicycles}
          </span>
          <span className="text-[11px] text-slate-500 block">
            {telemetry.expectedBoxes} box{telemetry.expectedBoxes === 1 ? "" : "es"}
          </span>
        </div>
        <div className="rounded-xl bg-emerald-50/70 border border-emerald-200/80 p-2.5">
          <span className="text-[10px] font-bold uppercase text-emerald-700 block">Received</span>
          <span className="text-base font-extrabold text-emerald-900">
            {telemetry.receivedBicycles}
          </span>
          <span className="text-[11px] text-emerald-700 block">
            {telemetry.receivedBoxes} box{telemetry.receivedBoxes === 1 ? "" : "es"}
          </span>
        </div>
        <div className="rounded-xl bg-blue-50/60 border border-blue-200/80 p-2.5">
          <span className="text-[10px] font-bold uppercase text-[#185ad8] block">Remaining</span>
          <span className="text-base font-extrabold text-slate-900">
            {telemetry.pendingBicycles}
          </span>
          <span className="text-[11px] text-slate-500 block">
            {telemetry.pendingBoxes} box{telemetry.pendingBoxes === 1 ? "" : "es"}
          </span>
        </div>
        <div className="rounded-xl bg-amber-50/60 border border-amber-200/80 p-2.5">
          <span className="text-[10px] font-bold uppercase text-amber-800 block">
            Damaged / Issues
          </span>
          <span className="text-base font-extrabold text-amber-950">
            {telemetry.damagedBicycles + telemetry.openDiscrepancyCount}
          </span>
          <span className="text-[11px] text-amber-800 block">
            {telemetry.damagedBicycles} dmg · {telemetry.openShortageCount} short
          </span>
        </div>
      </div>

      {/* Employee-Wise Receiving Attribution */}
      <div className="p-3.5 space-y-2 text-xs">
        <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-slate-600">
          <Users className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
          <span>Employee-Wise Receiving Count</span>
        </div>
        {telemetry.staffBreakdown.length === 0 ? (
          <p className="text-slate-500 text-xs">No physical scans recorded yet.</p>
        ) : (
          <div className="space-y-1.5">
            {telemetry.staffBreakdown.map((st) => (
              <div
                key={st.userId || st.name}
                className="flex items-center justify-between gap-2 rounded-xl border border-slate-200/80 bg-slate-50/70 px-3 py-2"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <span
                    className={`h-2 w-2 rounded-full shrink-0 ${
                      st.isActiveNow ? "bg-emerald-500" : "bg-slate-300"
                    }`}
                    aria-hidden="true"
                  />
                  <div className="min-w-0">
                    <span className="font-semibold text-slate-900 block truncate">{st.name}</span>
                    {st.lastReceivedAt && (
                      <span className="text-[10px] text-slate-500">
                        Last scan: {formatDateTime(st.lastReceivedAt)}
                      </span>
                    )}
                  </div>
                </div>
                <div className="text-right shrink-0 tabular-nums">
                  <span className="font-mono font-bold text-sm text-[#185ad8]">
                    {st.receivedCount} cycle{st.receivedCount === 1 ? "" : "s"}
                  </span>
                  {st.damagedCount > 0 && (
                    <span className="block text-[10px] font-semibold text-red-700">
                      {st.damagedCount} damaged
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Physical Bin Placement */}
      {telemetry.binBreakdown.length > 0 && (
        <div className="p-3.5 space-y-2 text-xs">
          <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-slate-600">
            <MapPin className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
            <span>Physical Bin Placement</span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {telemetry.binBreakdown.map((b) => (
              <span
                key={b.binId}
                className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50/70 px-2.5 py-1 font-mono text-xs font-bold text-emerald-900"
              >
                <span>{b.binCode}</span>
                <span className="text-emerald-700 font-sans font-semibold">
                  ({b.count} bicycle{b.count === 1 ? "" : "s"})
                </span>
              </span>
            ))}
          </div>
        </div>
      )}

      {/* Discrepancies (Damaged & Missing Units) */}
      {telemetry.discrepancies.length > 0 && (
        <div className="p-3.5 space-y-2 text-xs">
          <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-amber-800">
            <AlertTriangle className="h-3.5 w-3.5 text-amber-600" aria-hidden="true" />
            <span>Reported Discrepancies ({telemetry.discrepancies.length})</span>
          </div>
          {error && <p className="text-xs text-red-700 font-semibold">{error}</p>}
          <div className="space-y-2">
            {telemetry.discrepancies.map((d) => {
              const isOpen = d.status === "OPEN" || d.status === "IN_PROGRESS";
              return (
                <div
                  key={d.id}
                  className={`rounded-xl border p-2.5 space-y-1.5 ${
                    isOpen
                      ? "border-amber-300 bg-amber-50/70"
                      : "border-slate-200 bg-slate-50/60"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono font-bold text-slate-900">
                      {d.issueNo} · {d.issueType}
                    </span>
                    <span
                      className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                        isOpen
                          ? "bg-amber-200/80 text-amber-950"
                          : "bg-emerald-100 text-emerald-800"
                      }`}
                    >
                      {d.status}
                    </span>
                  </div>
                  <p className="text-slate-700 leading-snug">{d.description}</p>
                  {d.affectedSerials.length > 0 && (
                    <div className="flex flex-wrap gap-1">
                      {d.affectedSerials.map((sn) => (
                        <span
                          key={sn}
                          className="rounded bg-white border border-amber-200 px-1.5 py-0.5 font-mono text-[10px] font-bold text-slate-800"
                        >
                          {sn}
                        </span>
                      ))}
                    </div>
                  )}
                  {d.photoUrls.length > 0 && (
                    <div className="flex items-center gap-1.5 flex-wrap pt-1">
                      {d.photoUrls.map((url, idx) => (
                        <a
                          key={idx}
                          href={url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="block h-12 w-12 rounded-lg overflow-hidden border border-slate-300"
                        >
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img
                            src={url}
                            alt={`Discrepancy ${d.issueNo}`}
                            className="h-full w-full object-cover"
                          />
                        </a>
                      ))}
                    </div>
                  )}
                  <div className="flex items-center justify-between gap-2 pt-1 text-[11px] text-slate-500">
                    <span>
                      Reported by {d.createdByName} · {formatDateTime(d.createdAt)}
                    </span>
                    {isOpen && canResolveDiscrepancies && (
                      <button
                        type="button"
                        disabled={resolvingId === d.id}
                        onClick={() => void handleResolve(d.id)}
                        className="min-h-[30px] px-2.5 rounded-lg bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer"
                      >
                        {resolvingId === d.id ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <CheckCircle2 className="h-3 w-3" />
                        )}
                        Resolve
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Remaining Serial Numbers */}
      {pendingSerials.length > 0 && (
        <div className="p-3.5 space-y-2 text-xs">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold uppercase tracking-wider text-slate-600">
              Remaining Serials ({pendingSerials.length})
            </span>
            {pendingSerials.length > 10 && (
              <button
                type="button"
                onClick={() => setShowAllRemaining((v) => !v)}
                className="text-[11px] font-semibold text-[#185ad8] hover:underline cursor-pointer"
              >
                {showAllRemaining ? "Show less" : `Show all ${pendingSerials.length}`}
              </button>
            )}
          </div>
          <div className="flex flex-wrap gap-1">
            {visibleRemaining.map((sn) => (
              <span
                key={sn}
                className="rounded-md border border-slate-200 bg-slate-50 px-2 py-0.5 font-mono text-[11px] font-semibold text-slate-700"
              >
                {sn}
              </span>
            ))}
          </div>
        </div>
      )}

      {/* Receiving Timestamps & Completion Time */}
      {(telemetry.firstReceivedAt || telemetry.completedAt) && (
        <div className="px-3.5 py-2.5 bg-slate-50/70 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-600">
          {telemetry.firstReceivedAt && (
            <span className="inline-flex items-center gap-1">
              <Clock className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
              Started: <strong className="text-slate-800">{formatDateTime(telemetry.firstReceivedAt)}</strong>
            </span>
          )}
          {telemetry.completedAt && (
            <span className="inline-flex items-center gap-1 text-emerald-800 font-semibold">
              <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
              Completed: {formatDateTime(telemetry.completedAt)}
            </span>
          )}
        </div>
      )}
    </section>
  );
}

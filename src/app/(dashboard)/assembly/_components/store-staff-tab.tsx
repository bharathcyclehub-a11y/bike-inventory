"use client";

import { useCallback, useEffect, useState } from "react";
import { ArrowRight, CheckCircle2, Lock, MapPin, RotateCcw, Store } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { apiTry } from "@/lib/api-client";

interface StoreStaffUnit {
  id: string;
  unitCode: string;
  status: string;
  bin: { id: string; code: string; name: string } | null;
  product: { id: string; name: string; sku: string };
}

interface AwaitingAcceptRow {
  id: string;
  unitId: string;
  warehouseId: string;
  level: string;
  assignedTo: { id: string; name: string } | null;
  unit: StoreStaffUnit;
}

interface AwaitingDisplayBinRow {
  id: string;
  unitId: string;
  warehouseId: string;
  assignedTo: { id: string; name: string } | null;
  unit: StoreStaffUnit;
}

interface DisplayBinOption {
  id: string;
  code: string;
  name: string;
  warehouseId: string;
}

interface ReadyForRoutingRow {
  id: string;
  unitCode: string;
  status: string;
  warehouseId: string;
  reservedForDeliveryId: string | null;
  lastFinalQcAt?: string | null;
  bin: { id: string; code: string; name: string; isDisplayBin?: boolean } | null;
  product: { id: string; name: string; sku: string };
}

interface StoreStaffPayload {
  warehouses: Array<{ id: string; name: string; code: string; storeId: string }>;
  awaitingAcceptance: AwaitingAcceptRow[];
  readyForRouting: ReadyForRoutingRow[];
  awaitingDisplayBin: AwaitingDisplayBinRow[];
  displayBins: DisplayBinOption[];
  inDisplayBinCount: number;
}

export function StoreStaffTab({
  onChanged,
  onSuccess,
}: {
  onChanged: () => void;
  onSuccess: (msg: string) => void;
}) {
  const [data, setData] = useState<StoreStaffPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState<"accept" | "routing" | "display-bin">("accept");
  const [selectedBinByUnit, setSelectedBinByUnit] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    const res = await apiTry<StoreStaffPayload>("/api/assembly/custodian");
    setLoading(false);
    if (res.error) {
      setError(res.error);
      return;
    }
    setData(res.data ?? null);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function acceptBuild(taskId: string, unitCode: string) {
    setBusyId(taskId);
    const res = await apiTry("/api/assembly/custodian", {
      method: "POST",
      json: { action: "ACCEPT_BUILD", taskId },
    });
    setBusyId(null);
    if (res.error) return alert(res.error);
    onSuccess(`Build accepted for ${unitCode}`);
    await load();
    onChanged();
  }

  async function returnForCorrection(taskId: string, unitCode: string) {
    setBusyId(taskId);
    const res = await apiTry("/api/assembly/custodian", {
      method: "POST",
      json: { action: "RETURN_CORRECTION", taskId },
    });
    setBusyId(null);
    if (res.error) return alert(res.error);
    onSuccess(`Returned ${unitCode} for correction`);
    await load();
    onChanged();
  }

  async function assignActivity(unitId: string, unitCode: string, activityType: "DISPLAY_PREP" | "FINAL_QC") {
    setBusyId(`${unitId}:${activityType}`);
    const res = await apiTry("/api/assembly/tasks", {
      method: "POST",
      json: { unitId, activityType, assignmentMode: "TEAM" },
    });
    setBusyId(null);
    if (res.error) return alert(res.error);
    onSuccess(
      activityType === "DISPLAY_PREP"
        ? `Assigned Pedal Fixing (Team Pool) for ${unitCode}`
        : `Assigned Final QC (Team Pool) for ${unitCode}`
    );
    await load();
    onChanged();
  }

  async function moveToDisplayBin(unitId: string, unitCode: string, warehouseId: string) {
    const whBins = (data?.displayBins ?? []).filter((b) => b.warehouseId === warehouseId);
    const displayBinId = selectedBinByUnit[unitId] || whBins[0]?.id;
    if (!displayBinId) {
      alert("No customer-visible Display Bin configured for this warehouse. Mark a bin as Display Bin in Bins settings.");
      return;
    }
    setBusyId(unitId);
    const res = await apiTry<{ displayBinCode: string }>("/api/assembly/custodian", {
      method: "POST",
      json: { action: "MOVE_TO_DISPLAY_BIN", unitId, displayBinId },
    });
    setBusyId(null);
    if (res.error) return alert(res.error);
    onSuccess(`${unitCode} placed in Display Bin ${res.data?.displayBinCode ?? ""}`);
    await load();
    onChanged();
  }

  if (loading) {
    return <div className="p-4 text-xs text-slate-500">Loading Store Staff desk...</div>;
  }
  if (error) {
    return <div className="rounded-lg border border-rose-200 bg-rose-50 p-4 text-xs text-rose-700">{error}</div>;
  }

  const warehouses = data?.warehouses ?? [];
  const awaitingAccept = data?.awaitingAcceptance ?? [];
  const readyForRouting = data?.readyForRouting ?? [];
  const awaitingDisplayBin = data?.awaitingDisplayBin ?? [];

  return (
    <div role="tabpanel" className="mx-auto max-w-2xl space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2.5">
        <div className="flex items-center gap-2">
          <Store className="h-4 w-4 text-slate-700" />
          <span className="text-sm font-bold text-slate-900">Store Staff Desk</span>
        </div>
        <div className="flex items-center gap-2">
          <Badge variant="default" className="gap-1 font-mono text-[11px]">
            <Lock className="h-3 w-3" />
            {warehouses.map((w) => w.name).join(", ") || "Scoped Site"}
          </Badge>
          <Badge variant="success" className="font-mono text-[11px]">
            In Display Bins: {data?.inDisplayBinCount ?? 0}
          </Badge>
        </div>
      </div>

      <div className="flex gap-2 overflow-x-auto pb-1">
        <button
          type="button"
          onClick={() => setFilter("accept")}
          className={`min-h-[40px] shrink-0 rounded-lg border px-3 text-xs font-semibold ${
            filter === "accept"
              ? "border-slate-900 bg-slate-900 text-white"
              : "border-slate-200 bg-white text-slate-700"
          }`}
        >
          Awaiting Acceptance ({awaitingAccept.length})
        </button>
        <button
          type="button"
          onClick={() => setFilter("routing")}
          className={`min-h-[40px] shrink-0 rounded-lg border px-3 text-xs font-semibold ${
            filter === "routing"
              ? "border-slate-900 bg-slate-900 text-white"
              : "border-slate-200 bg-white text-slate-700"
          }`}
        >
          Assign Prep / Final QC ({readyForRouting.length})
        </button>
        <button
          type="button"
          onClick={() => setFilter("display-bin")}
          className={`min-h-[40px] shrink-0 rounded-lg border px-3 text-xs font-semibold ${
            filter === "display-bin"
              ? "border-slate-900 bg-slate-900 text-white"
              : "border-slate-200 bg-white text-slate-700"
          }`}
        >
          Awaiting Display Bin Move ({awaitingDisplayBin.length})
        </button>
      </div>

      {filter === "accept" && (
        <div className="space-y-2.5">
          {awaitingAccept.length === 0 ? (
            <Card className="border border-slate-200 bg-white">
              <CardContent className="p-6 text-center text-xs text-slate-500">
                No completed builds awaiting Store Staff acceptance.
              </CardContent>
            </Card>
          ) : (
            awaitingAccept.map((row) => (
              <Card key={row.id} className="border border-slate-200 bg-white">
                <CardContent className="space-y-3 p-3.5">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <span className="inline-block rounded border border-rose-200 bg-rose-50 px-1.5 py-0.5 text-[10px] font-bold uppercase text-rose-700">
                        Awaiting Acceptance
                      </span>
                      <h3 className="mt-1 text-sm font-bold text-slate-900">{row.unit.product.name}</h3>
                      <p className="text-xs text-slate-500">
                        Built by {row.assignedTo?.name ?? "Mechanic"} · {row.unit.bin ? row.unit.bin.code : "Assembly Bin"}
                      </p>
                    </div>
                    <span className="font-mono text-xs font-bold text-slate-700">SN {row.unit.unitCode}</span>
                  </div>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <Button
                      disabled={busyId === row.id}
                      onClick={() => acceptBuild(row.id, row.unit.unitCode)}
                      className="min-h-[44px] bg-slate-900 text-white hover:bg-slate-800"
                    >
                      <CheckCircle2 className="mr-1.5 h-4 w-4" />
                      Accept Build
                    </Button>
                    <Button
                      variant="outline"
                      disabled={busyId === row.id}
                      onClick={() => returnForCorrection(row.id, row.unit.unitCode)}
                      className="min-h-[44px]"
                    >
                      <RotateCcw className="mr-1.5 h-4 w-4" />
                      Return for Correction
                    </Button>
                  </div>
                </CardContent>
              </Card>
            ))
          )}
        </div>
      )}

      {filter === "routing" && (
        <div className="space-y-2.5">
          {readyForRouting.length === 0 ? (
            <Card className="border border-slate-200 bg-white">
              <CardContent className="p-6 text-center text-xs text-slate-500">
                No assembled units waiting for Pedal Fixing or Final QC routing.
              </CardContent>
            </Card>
          ) : (
            readyForRouting.map((row) => {
              const inDisplay = Boolean(row.bin?.isDisplayBin);
              const needsPedalPrep = !inDisplay && !row.reservedForDeliveryId;
              return (
              <Card key={row.id} className="border border-slate-200 bg-white">
                <CardContent className="space-y-3 p-3.5">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="inline-block rounded border border-slate-200 bg-slate-100 px-1.5 py-0.5 text-[10px] font-bold uppercase text-slate-700">
                          {row.reservedForDeliveryId ? "Customer Order" : "Assembled"}
                        </span>
                        {inDisplay && row.bin && (
                          <span className="inline-block rounded border border-indigo-200 bg-indigo-50 px-1.5 py-0.5 text-[10px] font-bold uppercase text-indigo-700">
                            On Display · {row.bin.code}
                          </span>
                        )}
                        {row.lastFinalQcAt && (
                          <span className="inline-block rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 text-[10px] font-bold uppercase text-emerald-700">
                            QC Passed
                          </span>
                        )}
                      </div>
                      <h3 className="mt-1 text-sm font-bold text-slate-900">{row.product.name}</h3>
                      <p className="text-xs text-slate-500">
                        {row.bin ? `${row.bin.name} (${row.bin.code})` : "Assembly Bin"}
                      </p>
                    </div>
                    <span className="font-mono text-xs font-bold text-slate-700">SN {row.unitCode}</span>
                  </div>
                  <div className={`grid grid-cols-1 gap-2 ${needsPedalPrep ? "sm:grid-cols-2" : ""}`}>
                    {needsPedalPrep && (
                      <Button
                        disabled={busyId !== null}
                        onClick={() => assignActivity(row.id, row.unitCode, "DISPLAY_PREP")}
                        className="min-h-[44px] bg-slate-900 text-white hover:bg-slate-800"
                      >
                        Assign Pedal Fixing
                      </Button>
                    )}
                    <Button
                      variant={needsPedalPrep ? "outline" : "default"}
                      disabled={busyId !== null}
                      onClick={() => assignActivity(row.id, row.unitCode, "FINAL_QC")}
                      className={`min-h-[44px] ${!needsPedalPrep ? "bg-slate-900 text-white hover:bg-slate-800" : ""}`}
                    >
                      {row.lastFinalQcAt ? "Re-Assign Final QC" : "Assign Final QC"}
                    </Button>
                  </div>
                </CardContent>
              </Card>
              );
            })
          )}
        </div>
      )}

      {filter === "display-bin" && (
        <div className="space-y-2.5">
          <p className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-[11px] text-slate-600">
            Display means physical placement into a customer-visible showroom bin. Pedal fixing alone never marks a unit On Display.
          </p>
          {awaitingDisplayBin.length === 0 ? (
            <Card className="border border-slate-200 bg-white">
              <CardContent className="p-6 text-center text-xs text-slate-500">
                No pedal-fixed units waiting for showroom Display Bin placement.
              </CardContent>
            </Card>
          ) : (
            awaitingDisplayBin.map((row) => {
              const whBins = (data?.displayBins ?? []).filter((b) => b.warehouseId === row.warehouseId);
              const selected = selectedBinByUnit[row.unitId] || whBins[0]?.id || "";
              return (
                <Card key={row.id} className="border border-slate-200 bg-white">
                  <CardContent className="space-y-3 p-3.5">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <span className="inline-block rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 text-[10px] font-bold uppercase text-emerald-700">
                          Pedal Fixing Done
                        </span>
                        <h3 className="mt-1 text-sm font-bold text-slate-900">{row.unit.product.name}</h3>
                        <p className="flex items-center gap-1 text-xs text-slate-500">
                          <MapPin className="h-3 w-3" />
                          Currently in {row.unit.bin ? `${row.unit.bin.name} (${row.unit.bin.code})` : "Assembly Bin"}
                        </p>
                      </div>
                      <span className="font-mono text-xs font-bold text-slate-700">SN {row.unit.unitCode}</span>
                    </div>

                    {whBins.length > 0 ? (
                      <select
                        value={selected}
                        onChange={(e) => setSelectedBinByUnit((p) => ({ ...p, [row.unitId]: e.target.value }))}
                        className="h-11 w-full rounded-lg border border-slate-200 bg-white px-3 text-xs font-medium text-slate-800"
                      >
                        {whBins.map((b) => (
                          <option key={b.id} value={b.id}>
                            {b.code} — {b.name} (Showroom Display Bin)
                          </option>
                        ))}
                      </select>
                    ) : (
                      <p className="text-xs font-medium text-amber-700">
                        No Display Bin configured for this location yet.
                      </p>
                    )}

                    <Button
                      disabled={busyId === row.unitId || whBins.length === 0}
                      onClick={() => moveToDisplayBin(row.unitId, row.unit.unitCode, row.warehouseId)}
                      className="min-h-[44px] w-full bg-slate-900 text-white hover:bg-slate-800"
                    >
                      Move to Showroom Display Bin
                      <ArrowRight className="ml-1.5 h-4 w-4" />
                    </Button>
                  </CardContent>
                </Card>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}

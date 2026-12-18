"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { AlertTriangle, CheckCircle2, ClipboardCheck, ShieldAlert } from "lucide-react";
import { WorkbenchHeader } from "@/components/ui/workbench";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SkeletonList } from "@/components/ui/skeleton";
import { apiTry } from "@/lib/api-client";

interface TempReconcileData {
  canApprove: boolean;
  auditSummary: {
    txCount: number;
    totalTempQty: number;
    totalTempValue: number;
  };
  stockCounts: Array<{
    id: string;
    countNo: string | null;
    title: string;
    status: string;
    warehouseId: string | null;
  }>;
  warehouses: Array<{ id: string; code: string; name: string }>;
  reconciliations: Array<{
    id: string;
    title: string;
    status: string;
    totalSkus: number;
    totalTempQty: number;
    totalTempValue: number;
    totalCountedQty: number;
    totalVarianceQty: number;
    createdAt: string;
    items: Array<{
      id: string;
      sku: string;
      productName: string;
      tempQty: number;
      tempValue: number;
      subsequentInwardQty: number;
      subsequentOutwardQty: number;
      expectedBeforeCount: number;
      physicalCountQty: number | null;
      adjustmentDelta: number | null;
      applied: boolean;
    }>;
  }>;
}

export default function TempStockReconcilePage() {
  const [data, setData] = useState<TempReconcileData | null>(null);
  const [loading, setLoading] = useState(true);
  const [selectedCountId, setSelectedCountId] = useState("");
  const [selectedWarehouseId, setSelectedWarehouseId] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    const { data: res, error } = await apiTry<TempReconcileData>("/api/stock/temp-reconcile");
    if (error) setMessage(error);
    if (res) {
      setData(res);
      if (!selectedWarehouseId && res.warehouses[0]) {
        setSelectedWarehouseId(res.warehouses[0].id);
      }
    }
    setLoading(false);
  }, [selectedWarehouseId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function createDraft() {
    setBusy(true);
    setMessage("");
    const { error } = await apiTry("/api/stock/temp-reconcile", {
      method: "POST",
      json: { stockCountId: selectedCountId || null },
    });
    setBusy(false);
    if (error) setMessage(error);
    else {
      setMessage("Draft reconciliation snapshot created (zero stock changes applied).");
      await load();
    }
  }

  async function decide(reconciliationId: string, action: "approve" | "reject") {
    setBusy(true);
    setMessage("");
    const { error } = await apiTry("/api/stock/temp-reconcile", {
      method: "PATCH",
      json: {
        reconciliationId,
        action,
        warehouseId: selectedWarehouseId || null,
      },
    });
    setBusy(false);
    if (error) setMessage(error);
    else {
      setMessage(action === "approve" ? "Reconciliation approved and variance applied." : "Draft rejected.");
      await load();
    }
  }

  if (loading) {
    return (
      <div className="max-w-4xl mx-auto space-y-3">
        <SkeletonList count={4} type="card" />
      </div>
    );
  }

  return (
    <div className="max-w-4xl mx-auto space-y-4 pb-12">
      <WorkbenchHeader
        eyebrow="Stock Audit"
        title="Temporary Stock Reconciliation"
        subtitle="BCHRETAILFLOOR 369-SKU accessory baseline vs physical counts"
        backHref="/products"
        backLabel="Product Master"
      />

      {message && (
        <div className="rounded-xl border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-900">
          {message}
        </div>
      )}

      <Card className="border-[#dce3ed]">
        <CardContent className="p-4 space-y-3">
          <div className="grid grid-cols-3 gap-2 text-center">
            <div className="rounded-lg border border-slate-200 p-2.5">
              <p className="text-base font-bold text-[#14243b] tabular-nums">
                {data?.auditSummary.txCount ?? 0}
              </p>
              <p className="text-[10px] font-semibold uppercase text-slate-500">Temp Transactions</p>
            </div>
            <div className="rounded-lg border border-slate-200 p-2.5">
              <p className="text-base font-bold text-[#185ad8] tabular-nums">
                {(data?.auditSummary.totalTempQty ?? 0).toLocaleString("en-IN")}
              </p>
              <p className="text-[10px] font-semibold uppercase text-slate-500">Temp Units</p>
            </div>
            <div className="rounded-lg border border-slate-200 p-2.5">
              <p className="text-base font-bold text-amber-700 tabular-nums">
                ₹{(data?.auditSummary.totalTempValue ?? 0).toLocaleString("en-IN")}
              </p>
              <p className="text-[10px] font-semibold uppercase text-slate-500">Cost Value</p>
            </div>
          </div>

          {(data?.auditSummary.txCount ?? 0) === 0 && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900 flex items-start gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-amber-600" />
              <div>
                <p className="font-semibold">Staging database has 0 BCHRETAILFLOOR temporary transactions</p>
                <p className="text-[11px] mt-0.5">
                  Production holds the 369 ADJUSTMENT rows (3,690 units · ₹42,64,641.40). Once a physical Stock Audit is completed, generate a Draft Snapshot here for approval without losing subsequent transactions.
                </p>
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <select
              value={selectedCountId}
              onChange={(e) => setSelectedCountId(e.target.value)}
              className="h-9 rounded-lg border border-slate-300 bg-white px-2.5 text-xs flex-1 min-w-[200px]"
            >
              <option value="">Compare without Stock Count (Audit baseline only)</option>
              {(data?.stockCounts ?? []).map((sc) => (
                <option key={sc.id} value={sc.id}>
                  {sc.countNo ?? sc.id} — {sc.title} ({sc.status})
                </option>
              ))}
            </select>
            <Button
              size="sm"
              disabled={busy}
              onClick={() => void createDraft()}
              className="bg-[#185ad8] hover:bg-[#1047b3] text-white h-9"
            >
              <ClipboardCheck className="h-3.5 w-3.5 mr-1.5" />
              Generate Draft Snapshot
            </Button>
          </div>
        </CardContent>
      </Card>

      {(data?.reconciliations ?? []).map((rec) => (
        <Card key={rec.id} className="border-[#dce3ed]">
          <CardContent className="p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="flex items-center gap-2">
                  <span className="text-sm font-bold text-[#14243b]">{rec.title}</span>
                  <Badge
                    variant={
                      rec.status === "APPROVED"
                        ? "success"
                        : rec.status === "REJECTED"
                          ? "danger"
                          : "warning"
                    }
                  >
                    {rec.status}
                  </Badge>
                </div>
                <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
                  {rec.totalSkus} SKUs · Temp {rec.totalTempQty} · Counted {rec.totalCountedQty} · Variance{" "}
                  <strong>{rec.totalVarianceQty}</strong>
                </p>
              </div>
              {rec.status === "DRAFT" && data?.canApprove && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <select
                    value={selectedWarehouseId}
                    onChange={(e) => setSelectedWarehouseId(e.target.value)}
                    className="h-8 rounded border border-slate-300 bg-white px-2 text-xs"
                  >
                    {(data?.warehouses ?? []).map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.name}
                      </option>
                    ))}
                  </select>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void decide(rec.id, "reject")}
                    className="h-8 text-xs"
                  >
                    Reject
                  </Button>
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() => void decide(rec.id, "approve")}
                    className="h-8 text-xs bg-[#059669] hover:bg-[#047857] text-white"
                  >
                    <CheckCircle2 className="h-3.5 w-3.5 mr-1" />
                    Approve &amp; Apply
                  </Button>
                </div>
              )}
              {rec.status === "DRAFT" && !data?.canApprove && (
                <span className="text-[11px] text-amber-700 inline-flex items-center gap-1">
                  <ShieldAlert className="h-3.5 w-3.5" /> Admin approval required
                </span>
              )}
            </div>

            {rec.items.length > 0 && (
              <div className="max-h-72 overflow-y-auto rounded-lg border border-slate-200 divide-y divide-slate-100 text-xs">
                {rec.items.map((it) => (
                  <div key={it.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                    <div className="min-w-0 flex-1">
                      <span className="font-mono font-bold text-[#185ad8]">{it.sku}</span>{" "}
                      <span className="text-slate-700">{it.productName}</span>
                    </div>
                    <div className="tabular-nums text-[11px] text-slate-600 shrink-0">
                      Temp {it.tempQty} · Net +{it.subsequentInwardQty}/-{it.subsequentOutwardQty} · Exp{" "}
                      {it.expectedBeforeCount} · Count {it.physicalCountQty ?? "—"} · Δ{" "}
                      <strong>{it.adjustmentDelta ?? "—"}</strong>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      ))}

      <div className="text-xs text-slate-500">
        <Link href="/stock-audit" className="text-[#185ad8] font-semibold hover:underline">
          ← Open Stock Audits to count physical bins
        </Link>
      </div>
    </div>
  );
}

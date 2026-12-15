"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Sparkles, GitCommitHorizontal, ShieldAlert, ShoppingBag, TrendingUp, Wallet } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SkeletonList } from "@/components/ui/skeleton";
import { WorkbenchHeader, KpiTile } from "@/components/ui/workbench";

type TabKey = "assistant" | "lifecycle" | "po-audit" | "reorder" | "forecast" | "investment";

export default function P2IntelligencePage() {
  const [tab, setTab] = useState<TabKey>("assistant");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // #25 Assistant
  const [question, setQuestion] = useState("How many bicycles above ₹10,000?");
  const [assistantRes, setAssistantRes] = useState<{
    answer: string;
    scope: string;
    cutoff: string;
    priceBasisClarification?: string;
    sellingBasis?: { modelsCount: number; unitsCount: number };
    costBasis?: { modelsCount: number; unitsCount: number } | null;
  } | null>(null);

  // #23 Lifecycle
  const [lifecycleQ, setLifecycleQ] = useState("");
  const [lifecycleData, setLifecycleData] = useState<{
    totalReturned: number;
    brokenLinkUnits: number;
    rows: Array<{
      id: string;
      unitCode: string;
      sku: string;
      productName: string;
      status: string;
      warehouseName: string;
      binCode: string | null;
      brokenLinks: string[];
      stages: Array<{ stage: string; timestamp: string | null; detail: string }>;
    }>;
  } | null>(null);

  // #24 PO Audit
  const [poAuditData, setPoAuditData] = useState<{
    summary: {
      totalPositiveEntries: number;
      poBackedCount: number;
      inboundOnlyCount: number;
      authorizedExceptionCount: number;
      unexplainedBypassCount: number;
    };
    rows: Array<{
      id: string;
      sku: string;
      productName: string;
      quantity: number;
      entryPath: string;
      classification: string;
      userName: string;
      createdAt: string;
    }>;
  } | null>(null);

  // #26 Reorder Drafts
  const [reorderData, setReorderData] = useState<{
    canSeeCost: boolean;
    totalRecommendations: number;
    recommendations: Array<{
      productId: string;
      sku: string;
      productName: string;
      vendorName: string | null;
      available: number;
      incoming: number;
      suggestedQty: number;
      estimatedCost: number | null;
      reason: string;
    }>;
  } | null>(null);
  const [draftResult, setDraftResult] = useState<Array<{ id: string; poNumber: string; status: string; itemCount: number }> | null>(null);

  // #27 Forecast
  const [forecastData, setForecastData] = useState<{
    historyDays: number;
    globalInsufficientData: boolean;
    forecastableModels: number;
    insufficientModels: number;
    rows: Array<{
      productId: string;
      sku: string;
      productName: string;
      available: number;
      soldInHistory: number;
      lostSalesInHistory: number;
      insufficientData: boolean;
      forecast30d: number | null;
      forecast60d: number | null;
      forecast90d: number | null;
    }>;
  } | null>(null);

  // #28 Investment
  const [budget, setBudget] = useState("1000000");
  const [investmentData, setInvestmentData] = useState<{
    budget: number;
    allocatedCost: number;
    unallocatedBalance: number;
    totalRecommendedUnits: number;
    expectedGrossProfitTotal: number;
    insufficientDemandData: boolean;
    allocations: Array<{
      productId: string;
      sku: string;
      productName: string;
      recommendedUnits: number;
      allocatedCost: number;
      marginPct: number;
      expectedGrossProfit: number;
    }>;
  } | null>(null);

  const askAssistant = useCallback(async () => {
    if (!question.trim()) return;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/reports/p2/assistant", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question: question.trim() }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) setError(json?.error || `Failed (${res.status})`);
      else setAssistantRes(json.data);
    } catch {
      setError("Failed to query inventory assistant");
    }
    setLoading(false);
  }, [question]);

  const loadTab = useCallback(async (t: TabKey) => {
    setError(null);
    if (t === "assistant") {
      await askAssistant();
      return;
    }
    setLoading(true);
    try {
      const url =
        t === "lifecycle"
          ? `/api/reports/p2/lifecycle?q=${encodeURIComponent(lifecycleQ)}`
          : t === "po-audit"
            ? "/api/reports/p2/po-audit?days=30"
            : t === "reorder"
              ? "/api/reports/p2/reorder-drafts"
              : t === "forecast"
                ? "/api/reports/p2/forecast?historyDays=60"
                : `/api/reports/p2/investment?budget=${encodeURIComponent(budget || "1000000")}`;
      const res = await fetch(url);
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        setError(json?.error || `Failed to load (${res.status})`);
      } else if (t === "lifecycle") setLifecycleData(json.data);
      else if (t === "po-audit") setPoAuditData(json.data);
      else if (t === "reorder") setReorderData(json.data);
      else if (t === "forecast") setForecastData(json.data);
      else if (t === "investment") setInvestmentData(json.data);
    } catch {
      setError("Failed to load report");
    }
    setLoading(false);
  }, [askAssistant, lifecycleQ, budget]);

  useEffect(() => {
    void loadTab(tab);
  }, [tab]); // eslint-disable-line react-hooks/exhaustive-deps

  async function generateDraftPO(productId: string, quantity: number) {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/reports/p2/reorder-drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ items: [{ productId, quantity }] }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) setError(json?.error || `Failed (${res.status})`);
      else setDraftResult(json.data.drafts);
    } catch {
      setError("Failed to create PO draft");
    }
    setLoading(false);
  }

  return (
    <div className="space-y-4">
      <WorkbenchHeader
        backHref="/reports"
        backLabel="Reports"
        eyebrow="P2 Intelligence · #23–28"
        title="Traceability, Forecast & Planning"
        subtitle="Deterministic assistant, product lifecycle, PO audit, demand forecast, and budget planner"
      />

      <div className="grid grid-cols-2 sm:flex sm:flex-wrap gap-1.5">
        {(
          [
            ["assistant", "Assistant (#25)", Sparkles],
            ["lifecycle", "Lifecycle (#23)", GitCommitHorizontal],
            ["po-audit", "PO Audit (#24)", ShieldAlert],
            ["reorder", "PO Drafts (#26)", ShoppingBag],
            ["forecast", "Forecast (#27)", TrendingUp],
            ["investment", "Budget (#28)", Wallet],
          ] as const
        ).map(([k, label, Icon]) => (
          <button
            key={k}
            type="button"
            onClick={() => setTab(k)}
            className={`inline-flex items-center justify-center sm:justify-start gap-1.5 px-2.5 py-2 rounded-lg text-xs font-semibold border transition-colors ${
              tab === k
                ? "bg-[#185ad8] text-white border-[#185ad8]"
                : "bg-white text-slate-700 border-slate-200 hover:bg-slate-50"
            }`}
          >
            <Icon className="h-3.5 w-3.5" />
            {label}
          </button>
        ))}
      </div>

      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-800">{error}</div>
      )}

      {tab === "assistant" && (
        <div className="space-y-3">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void askAssistant();
            }}
            className="flex gap-2"
          >
            <Input
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              placeholder="Ask about bicycles above ₹10,000, repair, lost sales..."
            />
            <Button type="submit" disabled={loading}>Ask</Button>
          </form>
          {assistantRes && (
            <div className="rounded-lg border border-slate-200 bg-white p-4 space-y-2 text-xs">
              <p className="text-sm font-semibold text-slate-900">{assistantRes.answer}</p>
              {assistantRes.priceBasisClarification && (
                <p className="text-slate-600">{assistantRes.priceBasisClarification}</p>
              )}
              <p className="text-slate-500">
                Scope: {assistantRes.scope} · Cutoff: {new Date(assistantRes.cutoff).toLocaleString("en-IN")}
              </p>
            </div>
          )}
        </div>
      )}

      {tab === "lifecycle" && (
        <div className="space-y-3">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void loadTab("lifecycle");
            }}
            className="flex gap-2"
          >
            <Input
              value={lifecycleQ}
              onChange={(e) => setLifecycleQ(e.target.value)}
              placeholder="Search serial, frame number, or SKU..."
            />
            <Button type="submit" disabled={loading}>Search</Button>
          </form>
          {loading ? (
            <SkeletonList count={4} type="card" />
          ) : lifecycleData ? (
            <div className="space-y-2">
              {lifecycleData.rows.map((r) => (
                <div key={r.id} className="rounded-lg border border-slate-200 bg-white p-3.5 space-y-1.5 text-xs">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <span className="font-mono font-semibold text-slate-900">{r.unitCode} · {r.sku}</span>
                    <div className="flex flex-wrap gap-1 max-w-full">
                      <Badge variant="info">{r.status}</Badge>
                      {r.brokenLinks.map((b) => (
                        <Badge key={b} variant="danger" className="break-all whitespace-normal max-w-full">{b}</Badge>
                      ))}
                    </div>
                  </div>
                  <p className="text-slate-700">{r.productName} ({r.warehouseName}{r.binCode ? ` · ${r.binCode}` : ""})</p>
                  <div className="text-[11px] text-slate-500 space-y-0.5 pt-1 border-t border-slate-100">
                    {r.stages.map((s, idx) => (
                      <div key={idx}>{s.stage}: {s.detail}</div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      )}

      {tab === "po-audit" && !loading && poAuditData && (
        <div className="space-y-3">
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
            <KpiTile label="Positive Entries" value={poAuditData.summary.totalPositiveEntries} />
            <KpiTile label="PO Backed" value={poAuditData.summary.poBackedCount} tone="success" />
            <KpiTile label="Inbound Only" value={poAuditData.summary.inboundOnlyCount} tone="warning" />
            <KpiTile label="Authorized Excep." value={poAuditData.summary.authorizedExceptionCount} tone="info" />
            <KpiTile
              label="Unexplained Bypass"
              value={poAuditData.summary.unexplainedBypassCount}
              tone={poAuditData.summary.unexplainedBypassCount > 0 ? "danger" : "neutral"}
            />
          </div>
          <div className="space-y-2">
            {poAuditData.rows.slice(0, 40).map((r) => (
              <div key={r.id} className="rounded-lg border border-slate-200 bg-white p-3 flex items-center justify-between gap-2 text-xs">
                <div>
                  <p className="font-semibold text-slate-900">{r.sku} · +{r.quantity} ({r.entryPath})</p>
                  <p className="text-slate-500">{r.productName} · By {r.userName}</p>
                </div>
                <Badge
                  variant={
                    r.classification === "UNEXPLAINED_BYPASS"
                      ? "danger"
                      : r.classification === "PO_BACKED"
                        ? "success"
                        : r.classification === "INBOUND_ONLY"
                          ? "warning"
                          : "info"
                  }
                >
                  {r.classification.replace(/_/g, " ")}
                </Badge>
              </div>
            ))}
          </div>
        </div>
      )}

      {tab === "reorder" && !loading && reorderData && (
        <div className="space-y-3">
          {draftResult && (
            <div className="rounded-lg border border-green-200 bg-green-50 p-3 text-xs text-green-900 flex items-center justify-between gap-2">
              <span>
                Created PO Draft: <strong>{draftResult.map((d) => `${d.poNumber} (${d.status})`).join(", ")}</strong>
              </span>
              <Link href={`/purchase-orders/${draftResult[0]?.id}`} className="font-semibold underline">
                Review Draft
              </Link>
            </div>
          )}
          {reorderData.recommendations.length === 0 ? (
            <div className="rounded-lg border border-slate-200 bg-white p-6 text-center text-xs text-slate-500">
              No reorder recommendations right now.
            </div>
          ) : (
            reorderData.recommendations.map((r) => (
              <div key={r.productId} className="rounded-lg border border-slate-200 bg-white p-3.5 flex items-center justify-between gap-3 text-xs">
                <div>
                  <p className="font-semibold text-slate-900">{r.productName} ({r.sku})</p>
                  <p className="text-slate-600">
                    Avail: {r.available} · Incoming: {r.incoming} · Suggest: <strong>{r.suggestedQty}</strong>
                    {r.estimatedCost !== null ? ` · ₹${r.estimatedCost.toLocaleString("en-IN")}` : ""}
                  </p>
                  <p className="text-[11px] text-slate-500">{r.reason}</p>
                </div>
                <Button size="sm" variant="outline" onClick={() => void generateDraftPO(r.productId, r.suggestedQty)}>
                  Create PO Draft
                </Button>
              </div>
            ))
          )}
        </div>
      )}

      {tab === "forecast" && !loading && forecastData && (
        <div className="space-y-3">
          {forecastData.globalInsufficientData && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900">
              Insufficient outward sales history — products without enough history are marked INSUFFICIENT DATA rather than fabricated.
            </div>
          )}
          {forecastData.rows.map((r) => (
            <div key={r.productId} className="rounded-lg border border-slate-200 bg-white p-3.5 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-slate-900">{r.productName} ({r.sku})</span>
                <Badge variant={r.insufficientData ? "warning" : "success"}>
                  {r.insufficientData ? "INSUFFICIENT DATA" : "FORECASTABLE"}
                </Badge>
              </div>
              <p className="text-slate-600 mt-1 tabular-nums">
                Avail: {r.available} · Hist ({forecastData.historyDays}d): {r.soldInHistory} sold, {r.lostSalesInHistory} lost ·{" "}
                30d: {r.forecast30d ?? "N/A"} · 60d: {r.forecast60d ?? "N/A"} · 90d: {r.forecast90d ?? "N/A"}
              </p>
            </div>
          ))}
        </div>
      )}

      {tab === "investment" && (
        <div className="space-y-3">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void loadTab("investment");
            }}
            className="flex gap-2 items-center"
          >
            <Input
              type="number"
              min={10000}
              step={10000}
              value={budget}
              onChange={(e) => setBudget(e.target.value)}
              placeholder="Budget (INR)"
            />
            <Button type="submit" disabled={loading} className="whitespace-nowrap shrink-0">Plan Budget</Button>
          </form>
          {investmentData && (
            <>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                <KpiTile label="Budget" value={`₹${investmentData.budget.toLocaleString("en-IN")}`} />
                <KpiTile label="Allocated" value={`₹${investmentData.allocatedCost.toLocaleString("en-IN")}`} tone="info" />
                <KpiTile label="Unallocated" value={`₹${investmentData.unallocatedBalance.toLocaleString("en-IN")}`} tone="warning" />
                <KpiTile label="Units Planned" value={investmentData.totalRecommendedUnits} tone="success" />
              </div>
              {investmentData.allocations.map((a) => (
                <div key={a.productId} className="rounded-lg border border-slate-200 bg-white p-3.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-slate-900">{a.productName} ({a.sku})</span>
                    <Badge variant="success">Buy {a.recommendedUnits}</Badge>
                  </div>
                  <p className="text-slate-600 mt-1 tabular-nums">
                    Allocated: ₹{a.allocatedCost.toLocaleString("en-IN")} · Margin: {a.marginPct}% · Expected GP: ₹{a.expectedGrossProfit.toLocaleString("en-IN")}
                  </p>
                </div>
              ))}
            </>
          )}
        </div>
      )}
    </div>
  );
}

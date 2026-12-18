"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import {
  Award,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Package,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  Sparkles,
} from "lucide-react";
import { WorkbenchHeader } from "@/components/ui/workbench";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SkeletonList } from "@/components/ui/skeleton";
import { apiTry } from "@/lib/api-client";
import { usePermissions } from "@/lib/use-permissions";
import { useDebounce } from "@/hooks/use-debounce";

interface CatalogItem {
  id: string;
  sku: string;
  name: string;
  color: string | null;
  modelNumber: string | null;
  partNumber: string | null;
  sizeLabel: string | null;
  imageUrls: string[];
  publicQrEnabled: boolean;
  trackingMode?: string;
  brand: { id: string; name: string } | null;
  category: { id: string; name: string } | null;
  catalogProfile: {
    categorySpecType: string | null;
    enrichmentStatus: string;
    verifiedAt: string | null;
    warrantyMonths: number | null;
    specifications: Record<string, string> | null;
  } | null;
  _count: { enrichmentReviews: number };
}

interface CatalogSummary {
  totalActive: number;
  verifiedCount: number;
  pendingReviewCount: number;
  failedCount: number;
  missingCount: number;
}

interface ScraperBrandStat {
  total: number;
  verified: number;
  review: number;
  failed: number;
  skipped: number;
  site: string | null;
  discovered: number;
}

interface ScraperJob {
  id: string;
  status: string;
  mode: string;
  totalProducts: number;
  processedCount: number;
  verifiedCount: number;
  reviewCount: number;
  failedCount: number;
  skippedCount: number;
  cachedHits: number;
  currentBrand: string | null;
  brandStats: Record<string, ScraperBrandStat>;
  lastError: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

const CATEGORY_CHIPS = [
  { key: "", label: "All" },
  { key: "BICYCLE", label: "Bicycles" },
  { key: "ECYCLE", label: "E-Cycles" },
  { key: "SCOOTER", label: "Scooters" },
  { key: "RC_CAR", label: "RC Cars" },
  { key: "ACCESSORY", label: "Accessories" },
  { key: "SPARE", label: "Spares" },
] as const;

const STATUS_CHIPS = [
  { key: "", label: "All" },
  { key: "VERIFIED", label: "Verified" },
  { key: "NEEDS_REVIEW", label: "Needs Review" },
  { key: "MISSING", label: "Missing" },
  { key: "FAILED", label: "Failed" },
] as const;

export default function ProductMasterListPage() {
  const { can } = usePermissions();
  const canFetch = can("product_catalog", "fetch");

  const [search, setSearch] = useState("");
  const debounced = useDebounce(search, 250);
  const [specType, setSpecType] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [items, setItems] = useState<CatalogItem[]>([]);
  const [total, setTotal] = useState(0);
  const [summary, setSummary] = useState<CatalogSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [enriching, setEnriching] = useState(false);
  const [notice, setNotice] = useState("");
  const [scraperJob, setScraperJob] = useState<ScraperJob | null>(null);
  const [scraperBusy, setScraperBusy] = useState(false);
  const [showBrandStats, setShowBrandStats] = useState(false);
  const [trackingSummary, setTrackingSummary] = useState<{ BATCH: number; SERIAL: number } | null>(null);
  const [trackingPreview, setTrackingPreview] = useState<{
    file: File;
    matchedCount: number;
    unmatchedCount: number;
    skippedCyclesCount: number;
    preview: Array<{ sku: string; name: string; previousMode: string; nextMode: string }>;
  } | null>(null);
  const [trackingBusy, setTrackingBusy] = useState(false);

  const loadScraper = useCallback(async () => {
    const [scRes, trRes] = await Promise.all([
      apiTry<{ job: ScraperJob | null }>("/api/catalog/scraper"),
      apiTry<{ summary: { BATCH: number; SERIAL: number } }>("/api/catalog/tracking"),
    ]);
    if (scRes.data) setScraperJob(scRes.data.job);
    if (trRes.data?.summary) setTrackingSummary(trRes.data.summary);
  }, []);

  async function handleTrackingFile(file: File | undefined, dryRun: boolean) {
    if (!file) return;
    setTrackingBusy(true);
    setNotice("");
    const fd = new FormData();
    fd.append("file", file);
    fd.append("dryRun", dryRun ? "1" : "0");
    try {
      const res = await fetch("/api/catalog/tracking", { method: "POST", body: fd });
      const json = await res.json();
      if (!res.ok) {
        setNotice(json.error || "Upload failed");
      } else if (dryRun) {
        setTrackingPreview({ file, ...json.data });
      } else {
        setNotice(
          `Applied tracking mode to ${json.data.matchedCount} SKU(s)` +
            (json.data.skippedCyclesCount ? ` (${json.data.skippedCyclesCount} cycle SKUs preserved)` : "")
        );
        setTrackingPreview(null);
        await Promise.all([load(), loadScraper()]);
      }
    } catch {
      setNotice("Failed to upload Excel/CSV file");
    } finally {
      setTrackingBusy(false);
    }
  }

  const load = useCallback(async () => {
    setLoading(true);
    const sp = new URLSearchParams({ limit: "50" });
    if (debounced.trim()) sp.set("search", debounced.trim());
    if (specType) sp.set("specType", specType);
    if (statusFilter) sp.set("statusFilter", statusFilter);

    const { data } = await apiTry<{
      items: CatalogItem[];
      total: number;
      summary: CatalogSummary;
    }>(`/api/catalog/products?${sp.toString()}`);

    if (data) {
      setItems(data.items);
      setTotal(data.total);
      setSummary(data.summary);
    }
    setLoading(false);
  }, [debounced, specType, statusFilter]);

  useEffect(() => {
    void load();
    void loadScraper();
  }, [load, loadScraper]);

  useEffect(() => {
    if (!scraperJob || !["RUNNING", "PAUSING"].includes(scraperJob.status)) return;
    const t = setInterval(() => {
      void loadScraper();
      void load();
    }, 3000);
    return () => clearInterval(t);
  }, [scraperJob, loadScraper, load]);

  async function controlScraper(
    action: "start" | "pause" | "resume" | "retry_failed",
    mode?: "ALL" | "MISSING" | "RETRY_FAILED"
  ) {
    setScraperBusy(true);
    setNotice("");
    const { data, error } = await apiTry<{ job: ScraperJob; message?: string }>("/api/catalog/scraper", {
      method: "POST",
      json: { action, mode },
    });
    setScraperBusy(false);
    if (error) {
      setNotice(error);
      return;
    }
    if (data?.job) {
      setScraperJob(data.job);
      if (data.message) setNotice(data.message);
    }
  }

  async function triggerEnrichIds(ids: string[]) {
    if (ids.length === 0) return;
    setEnriching(true);
    setNotice("");
    const batch = ids.slice(0, 25);
    const { data, error } = await apiTry<{ queued: number }>("/api/catalog/products/enrich", {
      method: "POST",
      json: { productIds: batch },
    });
    setEnriching(false);
    if (error) {
      setNotice(error);
    } else if (data) {
      setNotice(`Queued ${data.queued} product(s) for official brand retrieval.`);
      setSelected(new Set());
      setTimeout(() => void load(), 1200);
    }
  }

  return (
    <div className="space-y-3.5 pb-12 max-w-5xl mx-auto">
      <WorkbenchHeader
        eyebrow="Catalogue"
        title="Product Master"
        subtitle={`${total.toLocaleString("en-IN")} matching variant${total === 1 ? "" : "s"}`}
        actions={
          canFetch ? (
            <div className="flex items-center gap-2">
              {selected.size > 0 ? (
                <Button
                  size="sm"
                  disabled={enriching}
                  onClick={() => void triggerEnrichIds([...selected])}
                  className="bg-[#185ad8] hover:bg-[#1047b3] text-white"
                >
                  <RefreshCw className={`h-3.5 w-3.5 mr-1.5 ${enriching ? "animate-spin" : ""}`} />
                  Refresh ({selected.size})
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={enriching || items.length === 0}
                  onClick={() =>
                    void triggerEnrichIds(
                      items
                        .filter((i) => !i.catalogProfile || i.catalogProfile.enrichmentStatus === "IDLE")
                        .map((i) => i.id)
                    )
                  }
                >
                  <Sparkles className="h-3.5 w-3.5 mr-1.5 text-[#185ad8]" />
                  Enrich Page
                </Button>
              )}
            </div>
          ) : undefined
        }
      />

      {/* Compact Summary Strip */}
      {summary && (
        <div className="grid grid-cols-4 gap-2 text-center">
          <button
            type="button"
            onClick={() => setStatusFilter("")}
            className="rounded-xl border border-[#dce3ed] bg-white p-2.5 cursor-pointer hover:border-slate-300"
          >
            <p className="text-sm sm:text-base font-bold text-[#14243b] tabular-nums">
              {summary.totalActive.toLocaleString("en-IN")}
            </p>
            <p className="text-[10px] font-semibold uppercase text-slate-500">Total</p>
          </button>
          <button
            type="button"
            onClick={() => setStatusFilter("VERIFIED")}
            className="rounded-xl border border-[#dce3ed] bg-white p-2.5 cursor-pointer hover:border-emerald-300"
          >
            <p className="text-sm sm:text-base font-bold text-[#059669] tabular-nums">
              {summary.verifiedCount.toLocaleString("en-IN")}
            </p>
            <p className="text-[10px] font-semibold uppercase text-slate-500">Verified</p>
          </button>
          <button
            type="button"
            onClick={() => setStatusFilter("NEEDS_REVIEW")}
            className="rounded-xl border border-[#dce3ed] bg-white p-2.5 cursor-pointer hover:border-amber-300"
          >
            <p className="text-sm sm:text-base font-bold text-amber-600 tabular-nums">
              {summary.pendingReviewCount.toLocaleString("en-IN")}
            </p>
            <p className="text-[10px] font-semibold uppercase text-slate-500">Review</p>
          </button>
          <button
            type="button"
            onClick={() => setStatusFilter("FAILED")}
            className="rounded-xl border border-[#dce3ed] bg-white p-2.5 cursor-pointer hover:border-rose-300"
          >
            <p className="text-sm sm:text-base font-bold text-rose-600 tabular-nums">
              {summary.failedCount.toLocaleString("en-IN")}
            </p>
            <p className="text-[10px] font-semibold uppercase text-slate-500">Failed</p>
          </button>
        </div>
      )}

      {/* Standalone Python Scraper Engine Controls */}
      {canFetch && (
        <Card className="border-[#dce3ed] shadow-sm">
          <CardContent className="p-3.5 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-xs font-bold uppercase tracking-wider text-slate-700">
                    Standalone Web Scraper
                  </span>
                  {scraperJob && (
                    <Badge
                      className={
                        scraperJob.status === "RUNNING"
                          ? "bg-blue-50 text-[#185ad8] border-blue-200"
                          : scraperJob.status === "COMPLETED"
                            ? "bg-emerald-50 text-[#059669] border-emerald-200"
                            : scraperJob.status === "PAUSED" || scraperJob.status === "PAUSING"
                              ? "bg-amber-50 text-amber-700 border-amber-200"
                              : "bg-red-50 text-red-700 border-red-200"
                      }
                    >
                      {scraperJob.status}
                    </Badge>
                  )}
                  {scraperJob?.currentBrand && (
                    <span className="text-[11px] text-slate-500">
                      Brand: <strong className="text-slate-800">{scraperJob.currentBrand}</strong>
                    </span>
                  )}
                </div>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  Deterministic Python + Requests + BeautifulSoup + Playwright scraper (zero AI). Runs independently in background.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {scraperJob && ["RUNNING", "PAUSING"].includes(scraperJob.status) ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={scraperBusy || scraperJob.status === "PAUSING"}
                    onClick={() => void controlScraper("pause")}
                    className="h-8 text-xs"
                  >
                    <Pause className="h-3.5 w-3.5 mr-1" />
                    {scraperJob.status === "PAUSING" ? "Pausing..." : "Pause"}
                  </Button>
                ) : (
                  <>
                    {scraperJob && ["PAUSED", "FAILED"].includes(scraperJob.status) && (
                      <Button
                        size="sm"
                        disabled={scraperBusy}
                        onClick={() => void controlScraper("resume")}
                        className="h-8 text-xs bg-[#185ad8] hover:bg-[#1047b3] text-white"
                      >
                        <Play className="h-3.5 w-3.5 mr-1" />
                        Resume
                      </Button>
                    )}
                    <Button
                      size="sm"
                      disabled={scraperBusy}
                      onClick={() => void controlScraper("start", "MISSING")}
                      className="h-8 text-xs bg-[#185ad8] hover:bg-[#1047b3] text-white"
                    >
                      <Play className="h-3.5 w-3.5 mr-1" />
                      Scrape Missing
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={scraperBusy}
                      onClick={() => void controlScraper("start", "ALL")}
                      className="h-8 text-xs"
                    >
                      Scrape All
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={scraperBusy}
                      onClick={() => void controlScraper("retry_failed")}
                      className="h-8 text-xs"
                    >
                      <RotateCcw className="h-3.5 w-3.5 mr-1" />
                      Retry Failed
                    </Button>
                  </>
                )}
              </div>
            </div>

            {scraperJob && (
              <div className="space-y-1.5">
                <div className="w-full h-2 rounded-full bg-slate-100 overflow-hidden">
                  <div
                    className="h-full bg-[#185ad8] transition-all duration-300"
                    style={{
                      width: `${
                        scraperJob.totalProducts > 0
                          ? Math.min(100, Math.round((scraperJob.processedCount / scraperJob.totalProducts) * 100))
                          : scraperJob.status === "COMPLETED"
                            ? 100
                            : 0
                      }%`,
                    }}
                  />
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-600 tabular-nums">
                  <span>
                    Processed <strong>{scraperJob.processedCount.toLocaleString("en-IN")}</strong> /{" "}
                    {scraperJob.totalProducts.toLocaleString("en-IN")} · Verified{" "}
                    <strong className="text-[#059669]">{scraperJob.verifiedCount}</strong> · Review{" "}
                    <strong className="text-amber-700">{scraperJob.reviewCount}</strong> · Failed{" "}
                    <strong className="text-red-600">{scraperJob.failedCount}</strong> · Cache hits{" "}
                    <strong>{scraperJob.cachedHits}</strong>
                  </span>
                  {Object.keys(scraperJob.brandStats || {}).length > 0 && (
                    <button
                      type="button"
                      onClick={() => setShowBrandStats((v) => !v)}
                      className="inline-flex items-center gap-1 font-semibold text-[#185ad8] hover:underline cursor-pointer"
                    >
                      Brand results ({Object.keys(scraperJob.brandStats).length})
                      {showBrandStats ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                    </button>
                  )}
                </div>
                {scraperJob.lastError && (
                  <p className="text-[11px] text-red-600 bg-red-50 border border-red-200 rounded px-2 py-1">
                    {scraperJob.lastError}
                  </p>
                )}
                {showBrandStats && Object.keys(scraperJob.brandStats || {}).length > 0 && (
                  <div className="max-h-48 overflow-y-auto rounded-lg border border-slate-200 divide-y divide-slate-100 text-[11px]">
                    {Object.entries(scraperJob.brandStats).map(([bname, st]) => (
                      <div key={bname} className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-0.5 sm:gap-2 px-2.5 py-1.5 bg-white">
                        <div className="min-w-0 truncate">
                          <span className="font-semibold text-slate-800">{bname}</span>
                          {st.site && <span className="ml-1.5 text-slate-400">({st.site})</span>}
                        </div>
                        <div className="shrink-0 tabular-nums text-slate-600">
                          {st.total} total · <span className="text-[#059669]">{st.verified}V</span> /{" "}
                          <span className="text-amber-700">{st.review}R</span> /{" "}
                          <span className="text-red-600">{st.failed}F</span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* Spares & Accessories SKU Tracking Configuration (Excel / Manual) */}
      <Card className="border-[#dce3ed] shadow-sm">
        <CardContent className="p-3.5 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-xs font-bold uppercase tracking-wider text-slate-700">
                  SKU Tracking Classification
                </span>
                {trackingSummary && (
                  <span className="text-[11px] text-slate-500 tabular-nums">
                    <strong className="text-[#185ad8]">{trackingSummary.BATCH}</strong> Batch ·{" "}
                    <strong className="text-[#059669]">{trackingSummary.SERIAL}</strong> Serial
                  </span>
                )}
              </div>
              <p className="text-[11px] text-slate-500 mt-0.5">
                Regular consumption → Batch Tracking · Irregular consumption → Individual Serial Tracking.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <a
                href="/api/catalog/tracking?format=template"
                className="inline-flex items-center h-8 px-2.5 rounded-md border border-[#dce3ed] bg-white hover:bg-slate-50 text-xs font-medium text-slate-700"
              >
                Template (.xlsx)
              </a>
              <label className="inline-flex items-center h-8 px-2.5 rounded-md bg-[#185ad8] hover:bg-[#1047b3] text-xs font-medium text-white cursor-pointer">
                {trackingBusy ? "Processing…" : "Upload Excel/CSV"}
                <input
                  type="file"
                  accept=".xlsx,.xls,.csv"
                  className="hidden"
                  disabled={trackingBusy}
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = "";
                    void handleTrackingFile(f, true);
                  }}
                />
              </label>
              <Link
                href="/stock/reconcile"
                className="inline-flex items-center h-8 px-2.5 rounded-md border border-amber-300 bg-amber-50 hover:bg-amber-100 text-xs font-semibold text-amber-800"
              >
                Temp Stock Audit
              </Link>
            </div>
          </div>

          {trackingPreview && (
            <div className="rounded-lg border border-blue-200 bg-blue-50/60 p-2.5 space-y-2 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>
                  Preview: <strong>{trackingPreview.matchedCount}</strong> matched ·{" "}
                  <strong>{trackingPreview.unmatchedCount}</strong> unmatched ·{" "}
                  <strong>{trackingPreview.skippedCyclesCount}</strong> bicycle SKUs preserved
                </span>
                <div className="flex items-center gap-1.5">
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 text-xs"
                    onClick={() => setTrackingPreview(null)}
                  >
                    Cancel
                  </Button>
                  <Button
                    size="sm"
                    disabled={trackingBusy || trackingPreview.matchedCount === 0}
                    onClick={() => void handleTrackingFile(trackingPreview.file, false)}
                    className="h-7 text-xs bg-[#185ad8] text-white"
                  >
                    Apply ({trackingPreview.matchedCount})
                  </Button>
                </div>
              </div>
              {trackingPreview.preview.length > 0 && (
                <div className="max-h-32 overflow-y-auto bg-white rounded border border-blue-100 divide-y divide-slate-100 text-[11px]">
                  {trackingPreview.preview.slice(0, 20).map((row, idx) => (
                    <div key={`${row.sku}-${idx}`} className="flex items-center justify-between px-2 py-1">
                      <span className="font-mono font-semibold">{row.sku}</span>
                      <span className="truncate mx-2 text-slate-600 flex-1">{row.name}</span>
                      <span className="font-semibold text-[#185ad8]">{row.nextMode}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Search Bar */}
      <div className="relative">
        <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
        <Input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search SKU, model, part no., brand…"
          className="pl-9 h-11 bg-white border-[#dce3ed]"
        />
      </div>

      {/* Category Chips (Horizontal scroll on mobile) */}
      <div className="flex items-center gap-1.5 overflow-x-auto scrollbar-hide pb-0.5">
        {CATEGORY_CHIPS.map((c) => {
          const active = specType === c.key;
          return (
            <button
              key={c.key || "all"}
              type="button"
              onClick={() => setSpecType(c.key)}
              className={`h-8 px-3 rounded-full text-xs font-semibold whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                active
                  ? "bg-[#14243b] text-white"
                  : "bg-white border border-[#dce3ed] text-slate-700 hover:bg-slate-50"
              }`}
            >
              {c.label}
            </button>
          );
        })}
      </div>

      {/* Status Filter Pills */}
      <div className="flex items-center gap-1.5 overflow-x-auto scrollbar-hide">
        {STATUS_CHIPS.map((s) => {
          const active = statusFilter === s.key;
          return (
            <button
              key={s.key || "all"}
              type="button"
              onClick={() => setStatusFilter(s.key)}
              className={`h-7 px-2.5 rounded-lg text-[11px] font-semibold whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                active
                  ? "bg-[#185ad8] text-white"
                  : "bg-[#f5f7fa] border border-[#dce3ed] text-slate-600 hover:bg-slate-100"
              }`}
            >
              {s.label}
            </button>
          );
        })}
      </div>

      {notice && (
        <div className="rounded-xl border border-blue-200 bg-[#edf4ff] px-3.5 py-2.5 text-xs font-medium text-[#14243b]">
          {notice}
        </div>
      )}

      {loading ? (
        <SkeletonList count={6} type="card" />
      ) : items.length === 0 ? (
        <Card className="border-[#dce3ed] bg-white">
          <CardContent className="py-12 text-center text-xs text-slate-500">
            <BookOpen className="h-8 w-8 text-slate-300 mx-auto mb-2" />
            No matching products found.
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-2">
          {items.map((item) => {
            const checked = selected.has(item.id);
            const status = item.catalogProfile?.enrichmentStatus ?? "IDLE";
            const hasPending = item._count.enrichmentReviews > 0;
            const specCount = item.catalogProfile?.specifications
              ? Object.keys(item.catalogProfile.specifications).length
              : 0;
            return (
              <Card key={item.id} className="border-[#dce3ed] bg-white hover:border-slate-300 transition-colors">
                <CardContent className="p-3 flex items-center gap-2.5">
                  {canFetch && (
                    <input
                      type="checkbox"
                      aria-label={`Select ${item.name}`}
                      checked={checked}
                      onChange={() => {
                        setSelected((prev) => {
                          const next = new Set(prev);
                          if (next.has(item.id)) next.delete(item.id);
                          else next.add(item.id);
                          return next;
                        });
                      }}
                      className="h-4 w-4 rounded border-slate-300 shrink-0"
                    />
                  )}

                  {item.imageUrls[0] ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={item.imageUrls[0]}
                      alt={item.name}
                      className="h-14 w-14 rounded-lg object-contain bg-slate-50 border border-slate-200 shrink-0"
                    />
                  ) : (
                    <div className="h-14 w-14 rounded-lg bg-slate-100 flex items-center justify-center shrink-0">
                      <Package className="h-5 w-5 text-slate-400" />
                    </div>
                  )}

                  <Link href={`/products/${item.id}`} className="min-w-0 flex-1 block">
                    <div className="flex flex-wrap items-center gap-1">
                      <span className="font-mono text-xs font-bold text-[#185ad8]">{item.sku}</span>
                      {item.trackingMode === "BATCH" && (
                        <Badge variant="info" className="text-[10px]">BATCH</Badge>
                      )}
                      {item.trackingMode === "SERIAL" && (
                        <Badge variant="success" className="text-[10px]">SERIAL</Badge>
                      )}
                      {hasPending ? (
                        <Badge variant="warning" className="text-[10px]">
                          <ShieldAlert className="h-2.5 w-2.5 mr-0.5" /> Review
                        </Badge>
                      ) : status === "VERIFIED" ? (
                        <Badge variant="success" className="text-[10px]">
                          <CheckCircle2 className="h-2.5 w-2.5 mr-0.5" /> Verified
                        </Badge>
                      ) : status === "FAILED" ? (
                        <Badge variant="danger" className="text-[10px]">
                          Failed
                        </Badge>
                      ) : status === "QUEUED" || status === "RUNNING" ? (
                        <Badge variant="info" className="text-[10px]">
                          <Clock className="h-2.5 w-2.5 mr-0.5" /> {status}
                        </Badge>
                      ) : null}
                      {item.catalogProfile?.warrantyMonths ? (
                        <Badge variant="default" className="text-[10px]">
                          <Award className="h-2.5 w-2.5 mr-0.5" /> {item.catalogProfile.warrantyMonths}m
                        </Badge>
                      ) : null}
                      {specCount > 0 && (
                        <span className="text-[10px] font-medium text-slate-500">
                          {specCount} specs
                        </span>
                      )}
                    </div>
                    <p className="text-sm font-semibold text-[#14243b] truncate mt-0.5">{item.name}</p>
                    <p className="text-xs text-slate-500 truncate">
                      {item.brand?.name ?? "Unbranded"} · {item.category?.name ?? "Uncategorized"}
                      {item.sizeLabel ? ` · ${item.sizeLabel}` : ""}
                      {item.color ? ` · ${item.color}` : ""}
                    </p>
                  </Link>

                  <Link
                    href={`/products/${item.id}`}
                    className="h-9 px-3 rounded-lg border border-[#dce3ed] bg-[#f5f7fa] hover:bg-slate-100 text-xs font-semibold text-[#18283e] inline-flex items-center shrink-0"
                  >
                    Open →
                  </Link>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}

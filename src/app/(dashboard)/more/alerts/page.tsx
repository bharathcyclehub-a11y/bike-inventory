"use client";

import { useState, useEffect, useCallback } from "react";
import Link from "next/link";
import {
  ArrowLeft, Plus, Trash2, Save, AlertTriangle, Package,
  MapPin, Star, ExternalLink, RefreshCw, Search,
} from "lucide-react";
import { Input } from "@/components/ui/input";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { SkeletonList } from "@/components/ui/skeleton";
import { apiTry } from "@/lib/api-client";
import type { StockOutAlertItem } from "@/app/api/alerts/stock-outs/route";

interface StockOutResponse {
  summary: {
    totalAlerts: number;
    criticalZeroCount: number;
    locationStockoutCount: number;
    watchedCount: number;
    modelsCount: number;
    accessoriesCount: number;
  };
  warehouses: Array<{ id: string; code: string; name: string }>;
  alerts: StockOutAlertItem[];
}

export default function AlertsConfigPage() {
  const [activeTab, setActiveTab] = useState<"stockouts" | "phones">("stockouts");
  const [kindFilter, setKindFilter] = useState<"ALL" | "MODEL" | "ACCESSORY_SPARE">("ALL");
  const [search, setSearch] = useState("");

  // Stock-out alerts state (INV-078)
  const [stockData, setStockData] = useState<StockOutResponse | null>(null);
  const [loadingStock, setLoadingStock] = useState(true);
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const [thresholdDrafts, setThresholdDrafts] = useState<Record<string, string>>({});

  // Red-flag WhatsApp phone numbers state
  const [phones, setPhones] = useState<string[]>([]);
  const [loadingPhones, setLoadingPhones] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  const loadStockOuts = useCallback(() => {
    setLoadingStock(true);
    apiTry<StockOutResponse>(`/api/alerts/stock-outs?kind=${kindFilter}`)
      .then(({ data }) => {
        if (data) setStockData(data);
      })
      .finally(() => setLoadingStock(false));
  }, [kindFilter]);

  useEffect(() => {
    loadStockOuts();
  }, [loadStockOuts]);

  useEffect(() => {
    apiTry<{ redFlagPhones?: string }>("/api/alerts/config")
      .then(({ data }) => {
        if (data?.redFlagPhones) {
          setPhones(
            data.redFlagPhones
              .split(",")
              .map((p: string) => p.trim())
              .filter(Boolean)
          );
        }
      })
      .finally(() => setLoadingPhones(false));
  }, []);

  const handleSavePhones = async () => {
    setSaving(true);
    try {
      const { error } = await apiTry("/api/alerts/config", {
        method: "PUT",
        json: { redFlagPhones: phones.filter(Boolean).join(",") },
      });
      if (!error) {
        setSaved(true);
        setTimeout(() => setSaved(false), 2000);
      }
    } finally {
      setSaving(false);
    }
  };

  const handleToggleWatch = async (item: StockOutAlertItem, nextWatched: boolean, customThreshold?: number) => {
    setUpdatingId(item.productId);
    try {
      const reorderLevel =
        customThreshold !== undefined
          ? customThreshold
          : thresholdDrafts[item.productId] !== undefined
          ? Number(thresholdDrafts[item.productId])
          : item.reorderLevel || 2;
      const { error } = await apiTry("/api/alerts/stock-outs", {
        method: "PUT",
        json: {
          productId: item.productId,
          watched: nextWatched,
          reorderLevel,
        },
      });
      if (!error) {
        loadStockOuts();
      }
    } finally {
      setUpdatingId(null);
    }
  };

  const filteredAlerts = (stockData?.alerts ?? []).filter((a) => {
    if (!search.trim()) return true;
    const q = search.toLowerCase();
    return (
      a.name.toLowerCase().includes(q) ||
      a.sku.toLowerCase().includes(q) ||
      a.brandName.toLowerCase().includes(q) ||
      a.affectedLocations.some((loc) => loc.toLowerCase().includes(q))
    );
  });

  const s = stockData?.summary;

  return (
    <div className="space-y-3">
      {/* Header */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <Link
            href="/"
            aria-label="Back"
            className="p-2 -ml-2 rounded-lg hover:bg-slate-100 focus-ring"
          >
            <ArrowLeft className="h-5 w-5 text-slate-600" />
          </Link>
          <div className="min-w-0">
            <h1 className="text-lg font-bold text-slate-900 truncate">
              Leadership Stock-Out & Alert Hub
            </h1>
            <p className="text-xs text-slate-500">
              High-velocity model & accessory stock-out radar by location + WhatsApp red-flag recipients
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={loadStockOuts}
          className="px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white text-xs font-medium text-slate-700 hover:bg-slate-50 flex items-center gap-1 shrink-0"
        >
          <RefreshCw className="h-3.5 w-3.5" /> Refresh
        </button>
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        <Card className="border-red-200 bg-red-50/70">
          <CardContent className="p-2.5">
            <p className="text-[10px] font-bold uppercase tracking-wider text-red-700">
              Total Zero Stock
            </p>
            <p className="text-xl font-bold text-red-800 tabular-nums mt-0.5">
              {s?.criticalZeroCount ?? 0}
            </p>
            <p className="text-[10px] text-red-600">0 across all locations</p>
          </CardContent>
        </Card>
        <Card className="border-amber-200 bg-amber-50/70">
          <CardContent className="p-2.5">
            <p className="text-[10px] font-bold uppercase tracking-wider text-amber-800">
              Floor Out / Transfer Ready
            </p>
            <p className="text-xl font-bold text-amber-800 tabular-nums mt-0.5">
              {s?.locationStockoutCount ?? 0}
            </p>
            <p className="text-[10px] text-amber-700">0 at store · stock in godown</p>
          </CardContent>
        </Card>
        <Card className="border-blue-200 bg-blue-50/70">
          <CardContent className="p-2.5">
            <p className="text-[10px] font-bold uppercase tracking-wider text-blue-800">
              Watched High-Velocity
            </p>
            <p className="text-xl font-bold text-blue-800 tabular-nums mt-0.5">
              {s?.watchedCount ?? 0}
            </p>
            <p className="text-[10px] text-blue-700">Priority models & accessories</p>
          </CardContent>
        </Card>
        <Card className="border-slate-200 bg-white">
          <CardContent className="p-2.5">
            <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">
              Models / Accessories
            </p>
            <p className="text-xl font-bold text-slate-900 tabular-nums mt-0.5">
              {s?.modelsCount ?? 0} / {s?.accessoriesCount ?? 0}
            </p>
            <p className="text-[10px] text-slate-500">Qualifying alert items</p>
          </CardContent>
        </Card>
      </div>

      {/* Mode Tabs */}
      <div className="grid grid-cols-2 border-b border-slate-200 text-xs font-semibold">
        <button
          type="button"
          onClick={() => setActiveTab("stockouts")}
          className={`py-2.5 text-center border-b-2 transition-colors ${
            activeTab === "stockouts"
              ? "border-slate-900 text-slate-900"
              : "border-transparent text-slate-500 hover:text-slate-700"
          }`}
        >
          High-Velocity Stock-Out Watchlist ({s?.totalAlerts ?? 0})
        </button>
        <button
          type="button"
          onClick={() => setActiveTab("phones")}
          className={`py-2.5 text-center border-b-2 transition-colors ${
            activeTab === "phones"
              ? "border-slate-900 text-slate-900"
              : "border-transparent text-slate-500 hover:text-slate-700"
          }`}
        >
          WhatsApp Alert Numbers ({phones.length})
        </button>
      </div>

      {activeTab === "stockouts" ? (
        <div className="space-y-3">
          {/* Filter + Search Bar */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex bg-slate-100 rounded-lg p-0.5">
              {(
                [
                  { key: "ALL", label: "All Qualifying" },
                  { key: "MODEL", label: "Bicycle Models" },
                  { key: "ACCESSORY_SPARE", label: "Accessories & Spares" },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.key}
                  type="button"
                  onClick={() => setKindFilter(tab.key)}
                  className={`px-2.5 py-1.5 rounded-md text-xs font-medium transition-colors ${
                    kindFilter === tab.key
                      ? "bg-white text-slate-900 shadow-sm"
                      : "text-slate-600"
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
            <div className="relative flex-1 min-w-[200px]">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-slate-400" />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search model, SKU, brand, or location..."
                className="pl-8 text-xs"
              />
            </div>
          </div>

          {loadingStock ? (
            <SkeletonList count={5} type="card" />
          ) : filteredAlerts.length === 0 ? (
            <Card>
              <CardContent className="p-8 text-center">
                <Package className="h-8 w-8 text-slate-300 mx-auto mb-2" />
                <p className="text-sm font-medium text-slate-600">
                  No qualifying high-velocity stock-outs match this filter
                </p>
              </CardContent>
            </Card>
          ) : (
            <div className="space-y-2">
              {filteredAlerts.map((item) => {
                const draftLevel =
                  thresholdDrafts[item.productId] ?? String(item.reorderLevel);
                return (
                  <Card
                    key={item.productId}
                    className={
                      item.alertSeverity === "CRITICAL_TOTAL_ZERO"
                        ? "border-red-200 bg-red-50/30"
                        : item.alertSeverity === "LOCATION_STOCKOUT"
                        ? "border-amber-200 bg-amber-50/30"
                        : "border-slate-200"
                    }
                  >
                    <CardContent className="p-3 space-y-2">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <Badge
                              variant={
                                item.alertSeverity === "CRITICAL_TOTAL_ZERO"
                                  ? "danger"
                                  : item.alertSeverity === "LOCATION_STOCKOUT"
                                  ? "warning"
                                  : "default"
                              }
                              className="text-[10px]"
                            >
                              {item.alertSeverity === "CRITICAL_TOTAL_ZERO"
                                ? "TOTAL STOCK-OUT (0)"
                                : item.alertSeverity === "LOCATION_STOCKOUT"
                                ? "LOCATION STOCK-OUT"
                                : "BELOW THRESHOLD"}
                            </Badge>
                            <Badge variant="info" className="text-[10px]">
                              {item.itemKind === "MODEL" ? "Bicycle Model" : "Accessory / Spare"}
                            </Badge>
                            {item.isWatchedHighVelocity && (
                              <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold text-amber-800">
                                <Star className="h-2.5 w-2.5 fill-amber-500 text-amber-600" />
                                Leadership Watched
                              </span>
                            )}
                          </div>
                          <Link
                            href={`/stock/${item.productId}`}
                            className="text-sm font-bold text-slate-900 hover:text-blue-600 inline-flex items-center gap-1 mt-1"
                          >
                            {item.name}
                            <ExternalLink className="h-3 w-3 text-slate-400" />
                          </Link>
                          <p className="text-xs text-slate-500 tabular-nums">
                            {item.sku} · {item.brandName} · {item.categoryName}
                          </p>
                        </div>

                        <div className="text-right shrink-0 tabular-nums">
                          <p
                            className={`text-lg font-extrabold ${
                              item.currentStock <= 0 ? "text-red-600" : "text-amber-700"
                            }`}
                          >
                            {item.currentStock} in stock
                          </p>
                          <p className="text-[11px] text-slate-500">
                            Threshold: {item.reorderLevel} · 30d sold: {item.outward30d} (90d:{" "}
                            {item.outward90d})
                          </p>
                        </div>
                      </div>

                      {/* Affected Locations Breakdown */}
                      <div className="rounded-lg border border-slate-200/80 bg-white p-2 text-xs">
                        <div className="flex items-center justify-between mb-1.5">
                          <span className="font-semibold text-slate-700 flex items-center gap-1">
                            <MapPin className="h-3.5 w-3.5 text-red-500" />
                            Affected Location(s):{" "}
                            <span className="text-red-700">
                              {item.affectedLocations.length > 0
                                ? item.affectedLocations.join(", ")
                                : "Below global threshold"}
                            </span>
                          </span>
                          {item.replenishSourceLocations.length > 0 && (
                            <span className="text-[11px] font-medium text-emerald-700">
                              Available at: {item.replenishSourceLocations.join(", ")}
                            </span>
                          )}
                        </div>
                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
                          {item.locations.map((loc) => (
                            <div
                              key={loc.warehouseId}
                              className={`rounded px-2 py-1 border text-[11px] flex items-center justify-between tabular-nums ${
                                loc.isZero
                                  ? "border-red-200 bg-red-50 text-red-800"
                                  : "border-emerald-200 bg-emerald-50 text-emerald-800"
                              }`}
                            >
                              <span className="truncate mr-1 font-medium">
                                {loc.warehouseName}
                              </span>
                              <span className="font-bold">{loc.availableQuantity}</span>
                            </div>
                          ))}
                        </div>
                      </div>

                      {/* Threshold & Leadership Watch Controls */}
                      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                        <div className="flex items-center gap-2">
                          <label className="text-[11px] text-slate-600 font-medium">
                            Alert Threshold:
                          </label>
                          <input
                            type="number"
                            min={0}
                            value={draftLevel}
                            onChange={(e) =>
                              setThresholdDrafts((prev) => ({
                                ...prev,
                                [item.productId]: e.target.value,
                              }))
                            }
                            className="w-16 rounded border border-slate-300 px-2 py-1 text-xs tabular-nums bg-white"
                          />
                          <button
                            type="button"
                            disabled={updatingId === item.productId}
                            onClick={() =>
                              handleToggleWatch(
                                item,
                                item.isWatchedHighVelocity,
                                Number(draftLevel)
                              )
                            }
                            className="px-2.5 py-1 rounded bg-[#185ad8] text-white text-[11px] font-medium hover:bg-[#1047b3] disabled:opacity-50"
                          >
                            Save Threshold
                          </button>
                        </div>

                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            disabled={updatingId === item.productId}
                            onClick={() =>
                              handleToggleWatch(item, !item.isWatchedHighVelocity)
                            }
                            className={`px-2.5 py-1 rounded border text-[11px] font-semibold flex items-center gap-1 ${
                              item.isWatchedHighVelocity
                                ? "border-amber-300 bg-amber-100 text-amber-900"
                                : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
                            }`}
                          >
                            <Star className="h-3 w-3" />
                            {item.isWatchedHighVelocity
                              ? "Watched (High-Velocity)"
                              : "Pin to Leadership Watch"}
                          </button>
                          <Link
                            href="/purchase-orders?tab=reorder"
                            className="px-2.5 py-1 rounded border border-blue-200 bg-blue-50 text-blue-700 text-[11px] font-semibold hover:bg-blue-100"
                          >
                            Reorder View
                          </Link>
                        </div>
                      </div>
                    </CardContent>
                  </Card>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <div>
          <Card className="mb-4 bg-amber-50 border-amber-200">
            <CardContent className="p-3">
              <p className="text-xs text-amber-800 flex items-center gap-1.5">
                <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600" />
                When a delivery is flagged or a critical stock-out is shared, WhatsApp messages will be pre-filled for these numbers (country code format, e.g. 919876543210).
              </p>
            </CardContent>
          </Card>

          {loadingPhones ? (
            <SkeletonList count={3} type="card" />
          ) : (
            <>
              <div className="space-y-2 mb-4">
                {phones.map((phone, i) => (
                  <div key={i} className="flex items-center gap-2">
                    <Input
                      value={phone}
                      onChange={(e) => {
                        const updated = [...phones];
                        updated[i] = e.target.value;
                        setPhones(updated);
                      }}
                      placeholder="919876543210"
                      type="tel"
                      inputMode="numeric"
                      className="flex-1 tabular-nums"
                    />
                    <button
                      onClick={() => setPhones(phones.filter((_, idx) => idx !== i))}
                      aria-label="Remove phone number"
                      className="p-2 min-h-[44px] text-red-500 hover:bg-red-50 rounded-lg focus-ring shrink-0"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                ))}
              </div>

              <button
                onClick={() => setPhones([...phones, ""])}
                className="w-full flex items-center justify-center gap-2 min-h-[44px] border border-dashed border-slate-300 text-slate-500 py-2.5 rounded-lg text-sm font-medium mb-4 hover:bg-slate-50 focus-ring"
              >
                <Plus className="h-4 w-4" /> Add Phone Number
              </button>

              <button
                onClick={handleSavePhones}
                disabled={saving}
                className="w-full flex items-center justify-center gap-2 min-h-[44px] bg-[#11633e] hover:bg-[#0d4f31] text-white py-3 rounded-lg text-sm font-medium disabled:opacity-50 focus-ring"
              >
                <Save className="h-4 w-4" />
                {saving ? "Saving..." : saved ? "Saved!" : "Save Configuration"}
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

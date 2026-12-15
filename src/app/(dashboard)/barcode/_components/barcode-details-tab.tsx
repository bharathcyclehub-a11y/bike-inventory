"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  ClipboardCheck,
  Clock,
  ExternalLink,
  Loader2,
  MapPin,
  Package,
  RotateCcw,
  ShieldAlert,
  ShoppingCart,
  Store,
  Truck,
  Wrench,
} from "lucide-react";
import { InlineBarcodeInput } from "@/components/scanner/inline-barcode-input";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { apiTry } from "@/lib/api-client";

interface LocationInterval {
  id: string;
  kind: "WAREHOUSE_BIN" | "TRANSIT" | "UNKNOWN";
  warehouseName: string;
  binCode: string | null;
  startedAt: string;
  endedAt: string | null;
  durationLabel: string;
  isCurrent: boolean;
  evidenceStatus: "CONFIRMED" | "UNKNOWN";
}

interface LocationDwellSummary {
  locationKey: string;
  warehouseName: string;
  binCode: string | null;
  kind: "WAREHOUSE_BIN" | "TRANSIT" | "UNKNOWN";
  durationLabel: string;
  visits: number;
  isCurrent: boolean;
}

interface TimelineEvent {
  id: string;
  at: string | null;
  kind: string;
  title: string;
  subtitle: string;
  reference: string | null;
  actor: string | null;
  evidenceMissing?: boolean;
  timing?: {
    startedAt: string | null;
    completedAt: string | null;
    activeSeconds: number | null;
    holdSeconds: number;
  };
}

interface LookupData {
  found: boolean;
  code?: string;
  matchType?: "UNIT" | "BATCH" | "SKU";
  mechanicTimingsVisible?: boolean;
  unit?: {
    id: string;
    unitCode: string;
    frameNumber: string | null;
    status: string;
    inTransit?: boolean;
    isSold?: boolean;
    soldAt?: string | null;
    saleInvoiceNo?: string | null;
    unitCondition: string;
    conditionNote: string | null;
    assembled: boolean;
    nonAssemblable: boolean;
    onDisplay?: boolean;
    createdAt: string;
    warehouse: { id: string; name: string; code: string; kind: string };
    bin: { id: string; code: string; name: string; floor: string | null } | null;
    product: {
      id: string;
      sku: string;
      name: string;
      color: string | null;
      sizeLabel?: string | null;
      modelNumber?: string | null;
      imageUrls?: string[];
      mrp: number | null;
      sellingPrice: number | null;
      brand: { name: string } | null;
      category: { name: string } | null;
    };
  };
  locationHistory?: {
    intervals: LocationInterval[];
    summary: LocationDwellSummary[];
    totalAgeLabel: string;
    currentLocationDurationLabel: string;
  };
  events?: TimelineEvent[];
  // Batch / SKU fallback shapes
  batchNo?: string;
  totalCount?: number;
  product?: {
    id: string;
    sku: string;
    name: string;
    color: string | null;
    imageUrls?: string[];
    mrp: number | null;
    sellingPrice: number | null;
    brand: { name: string } | null;
    category: { name: string } | null;
  };
  locationBreakdown?: Array<{ warehouseName: string; binCode: string | null; count: number }>;
  stockLevels?: Array<{
    warehouseId: string;
    quantity: number;
    reservedQuantity: number;
    warehouse: { name: string; kind: string };
  }>;
  liveUnits?: Array<{
    id: string;
    unitCode: string;
    frameNumber: string | null;
    status: string;
    warehouse: { name: string };
    bin: { code: string } | null;
  }>;
}

function eventIcon(kind: string) {
  switch (kind) {
    case "PO":
      return <ShoppingCart className="h-3.5 w-3.5 text-slate-700" />;
    case "INWARD":
    case "CREATED":
      return <Package className="h-3.5 w-3.5 text-blue-600" />;
    case "TRANSFER":
      return <Truck className="h-3.5 w-3.5 text-indigo-600" />;
    case "DISPLAY":
      return <Store className="h-3.5 w-3.5 text-violet-600" />;
    case "ASSEMBLED":
      return <Wrench className="h-3.5 w-3.5 text-emerald-600" />;
    case "QC":
      return <CheckCircle2 className="h-3.5 w-3.5 text-emerald-700" />;
    case "CONDITION":
      return <ShieldAlert className="h-3.5 w-3.5 text-amber-600" />;
    case "AUDIT":
      return <ClipboardCheck className="h-3.5 w-3.5 text-indigo-600" />;
    case "OUTBOUND":
      return <Truck className="h-3.5 w-3.5 text-amber-600" />;
    case "RETURN":
      return <RotateCcw className="h-3.5 w-3.5 text-rose-600" />;
    case "SERVICE":
    case "COMPLAINT":
      return <AlertCircle className="h-3.5 w-3.5 text-rose-600" />;
    default:
      return <ArrowRight className="h-3.5 w-3.5 text-blue-600" />;
  }
}

export function BarcodeDetailsTab() {
  const searchParams = useSearchParams();
  const initialCode = searchParams.get("code") ?? "";
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<LookupData | null>(null);

  const lookupCode = useCallback(async (raw: string): Promise<boolean> => {
    const code = raw.trim();
    if (!code) return false;
    setLoading(true);
    setError("");
    const res = await apiTry<LookupData>(`/api/units/lookup?code=${encodeURIComponent(code)}`);
    setLoading(false);
    if (res.error || !res.data) {
      setError(res.error || "Lookup failed");
      setResult(null);
      return false;
    }
    setResult(res.data);
    return res.data.found;
  }, []);

  useEffect(() => {
    if (initialCode) {
      void lookupCode(initialCode);
    }
  }, [initialCode, lookupCode]);

  const unit = result?.unit;
  const events = result?.events ?? [];
  const locHist = result?.locationHistory;

  return (
    <div className="space-y-4">
      <Card className="border-[#dce3ed] bg-white shadow-2xs">
        <CardContent className="p-3 sm:p-4">
          <InlineBarcodeInput
            label="Lookup barcode, QR, frame, SKU, or batch"
            placeholder="Scan barcode, frame, SKU, or batch…"
            buttonLabel="Lookup"
            loading={loading}
            autoFocus
            onScan={lookupCode}
          />
        </CardContent>
      </Card>

      {loading && (
        <div className="flex items-center gap-2 text-xs text-slate-500 px-1">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>Loading unit, location durations &amp; timeline…</span>
        </div>
      )}

      {error && (
        <div className="rounded-xl border border-red-200 bg-red-50 p-3.5 text-xs font-medium text-red-800 flex items-center gap-2">
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {result && !result.found && !loading && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-xs text-amber-900">
          <p className="font-semibold">No match found for &ldquo;{result.code}&rdquo;</p>
          <p className="text-amber-800 mt-1">
            Verify the unit serial, frame number, SKU, or batch number.
          </p>
        </div>
      )}

      {/* Exact Unit View */}
      {unit && (
        <>
          <Card className="border-slate-200 bg-white">
            <CardContent className="p-4 space-y-3">
              <div className="flex items-start gap-3">
                {unit.product.imageUrls && unit.product.imageUrls[0] ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={unit.product.imageUrls[0]}
                    alt={unit.product.name}
                    className="h-16 w-16 rounded-lg object-contain bg-slate-50 border border-slate-200 shrink-0"
                  />
                ) : (
                  <div className="h-16 w-16 rounded-lg bg-slate-100 flex items-center justify-center shrink-0">
                    <Package className="h-6 w-6 text-slate-400" />
                  </div>
                )}

                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-mono text-xs font-bold text-[#185ad8]">{unit.unitCode}</span>
                    {unit.inTransit && <Badge variant="warning">IN TRANSIT</Badge>}
                    {unit.isSold && <Badge variant="info">SOLD</Badge>}
                    {!unit.inTransit && !unit.isSold && <Badge variant="default">{unit.status}</Badge>}
                    {unit.unitCondition !== "SELL" && (
                      <Badge variant="danger">{unit.unitCondition}</Badge>
                    )}
                  </div>
                  <h2 className="text-base font-bold text-slate-900 mt-0.5 leading-snug">
                    {unit.product.name}
                  </h2>
                  <p className="text-xs text-slate-500 mt-0.5">
                    {unit.product.brand?.name ? `${unit.product.brand.name} · ` : ""}
                    {unit.product.category?.name ? `${unit.product.category.name} · ` : ""}
                    SKU <span className="font-mono">{unit.product.sku}</span>
                    {unit.product.sizeLabel ? ` · ${unit.product.sizeLabel}` : ""}
                    {unit.product.color ? ` · ${unit.product.color}` : ""}
                  </p>
                  {unit.frameNumber && (
                    <p className="text-[11px] text-slate-600 mt-0.5 font-mono">
                      Frame: {unit.frameNumber}
                    </p>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 rounded-lg bg-slate-50 border border-slate-200 p-2.5 text-xs">
                <div>
                  <p className="text-[10px] uppercase font-semibold text-slate-500">Warehouse</p>
                  <p className="font-semibold text-slate-900 mt-0.5 truncate">{unit.warehouse.name}</p>
                </div>
                <div>
                  <p className="text-[10px] uppercase font-semibold text-slate-500">Bin</p>
                  <p className="font-mono font-bold text-slate-900 mt-0.5 flex items-center gap-1">
                    <MapPin className="h-3 w-3 text-slate-500" />
                    {unit.bin ? unit.bin.code : "Unassigned"}
                  </p>
                </div>
                <div>
                  <p className="text-[10px] uppercase font-semibold text-slate-500">Assembly / Condition</p>
                  <p className="font-semibold text-slate-900 mt-0.5">
                    {unit.nonAssemblable ? "No Assembly" : unit.assembled ? "Built" : "Unassembled"} · {unit.unitCondition}
                  </p>
                </div>
                <div>
                  <p className="text-[10px] uppercase font-semibold text-slate-500">Age / At Location</p>
                  <p className="font-mono font-semibold text-slate-900 mt-0.5 tabular-nums">
                    {locHist ? `${locHist.totalAgeLabel} · ${locHist.currentLocationDurationLabel}` : "Unknown"}
                  </p>
                </div>
              </div>

              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pt-1">
                <Link
                  href={`/products/${unit.product.id}`}
                  className="w-full sm:w-auto min-h-[44px] px-4 rounded-lg bg-[#185ad8] hover:bg-[#1047b3] text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5"
                >
                  <span>View Product Details</span>
                  <ExternalLink className="h-3.5 w-3.5" />
                </Link>
                <Link
                  href={`/stock/${unit.product.id}`}
                  className="text-xs font-semibold text-slate-600 hover:text-slate-900 hover:underline text-center sm:text-left py-1"
                >
                  Open in Stock →
                </Link>
              </div>
            </CardContent>
          </Card>

          {/* Non-overlapping Location Dwell Summary */}
          {locHist && (
            <Card className="border-slate-200 bg-white">
              <CardContent className="p-4 space-y-2.5">
                <h3 className="text-xs font-bold uppercase tracking-wider text-slate-700">
                  Time Spent by Location (Non-Overlapping)
                </h3>
                <div className="divide-y divide-slate-100 text-xs">
                  {locHist.summary.map((s) => (
                    <div key={s.locationKey} className="py-2 flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <p className="font-semibold text-slate-900 truncate">
                          {s.warehouseName}
                          {s.binCode ? ` · Bin ${s.binCode}` : ""}
                        </p>
                        <p className="text-[11px] text-slate-500">
                          {s.visits} visit{s.visits === 1 ? "" : "s"}
                          {s.isCurrent ? " · Current" : ""}
                        </p>
                      </div>
                      <span className="font-mono font-bold text-slate-900 shrink-0 tabular-nums">
                        {s.durationLabel}
                      </span>
                    </div>
                  ))}
                </div>
              </CardContent>
            </Card>
          )}

          {/* Complete Chronological Timeline */}
          <Card className="border-slate-200 bg-white">
            <CardContent className="p-4 space-y-3">
              <h3 className="text-xs font-bold uppercase tracking-wider text-slate-700 flex items-center gap-1.5">
                <Clock className="h-3.5 w-3.5 text-slate-500" />
                Complete Lifecycle Timeline ({events.length})
              </h3>
              {events.length === 0 ? (
                <p className="text-xs text-slate-500">No timeline events recorded.</p>
              ) : (
                <div className="relative pl-5 space-y-3.5 before:content-[''] before:absolute before:left-[7px] before:top-1.5 before:bottom-1.5 before:w-px before:bg-slate-200">
                  {events.map((ev) => (
                    <div key={ev.id} className="relative">
                      <div className="absolute -left-5 top-0.5 h-4 w-4 rounded-full bg-white border border-slate-200 flex items-center justify-center">
                        {eventIcon(ev.kind)}
                      </div>
                      <div className="space-y-0.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <p className="text-xs font-semibold text-slate-900">
                            {ev.title}
                            {ev.evidenceMissing && (
                              <span className="ml-1.5 text-[10px] font-medium text-amber-700">(Unknown origin)</span>
                            )}
                          </p>
                          <span className="text-[11px] font-mono text-slate-500 tabular-nums">
                            {ev.at
                              ? new Date(ev.at).toLocaleString("en-IN", {
                                  day: "2-digit",
                                  month: "short",
                                  year: "2-digit",
                                  hour: "2-digit",
                                  minute: "2-digit",
                                })
                              : "Unknown"}
                          </span>
                        </div>
                        <p className="text-xs text-slate-600">{ev.subtitle}</p>
                        {ev.actor && <p className="text-[11px] text-slate-400">By {ev.actor}</p>}
                        {ev.timing && ev.timing.activeSeconds !== null && (
                          <p className="text-[11px] font-mono text-slate-500">
                            Admin timing: {Math.round(ev.timing.activeSeconds / 60)}m active · {Math.round(ev.timing.holdSeconds / 60)}m hold
                          </p>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>
        </>
      )}

      {/* Batch / SKU Aggregate View */}
      {result?.found && !unit && result.product && (
        <Card className="border-slate-200 bg-white">
          <CardContent className="p-4 space-y-3">
            <div className="flex items-start justify-between gap-2">
              <div>
                <Badge variant="info" className="mb-1">
                  {result.matchType === "BATCH" ? `Batch ${result.batchNo}` : `SKU ${result.product.sku}`}
                </Badge>
                <h2 className="text-base font-bold text-slate-900">{result.product.name}</h2>
                <p className="text-xs text-slate-500">
                  {result.product.brand?.name ? `${result.product.brand.name} · ` : ""}
                  {result.product.category?.name ?? ""}
                </p>
              </div>
              <Link
                href={`/products/${result.product.id}`}
                className="min-h-[38px] px-3 rounded-lg bg-[#185ad8] hover:bg-[#1047b3] text-white text-xs font-semibold inline-flex items-center gap-1.5 shrink-0"
              >
                <span>View Product Details</span>
                <ExternalLink className="h-3.5 w-3.5" />
              </Link>
            </div>

            {result.locationBreakdown && result.locationBreakdown.length > 0 && (
              <div className="space-y-1.5">
                <p className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
                  Batch Quantities by Location ({result.totalCount ?? 0})
                </p>
                {result.locationBreakdown.map((loc, i) => (
                  <div key={i} className="flex items-center justify-between rounded-lg bg-slate-50 px-3 py-2 text-xs">
                    <span>
                      {loc.warehouseName}
                      {loc.binCode ? ` · Bin ${loc.binCode}` : ""}
                    </span>
                    <span className="font-mono font-bold">{loc.count}</span>
                  </div>
                ))}
              </div>
            )}

            {result.stockLevels && result.stockLevels.length > 0 && (
              <div className="space-y-1.5">
                <p className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
                  Stock Balances by Warehouse
                </p>
                {result.stockLevels.map((sl) => (
                  <div key={sl.warehouseId} className="flex items-center justify-between rounded-lg bg-slate-50 px-3 py-2 text-xs">
                    <span>{sl.warehouse.name}</span>
                    <span className="font-mono font-bold">
                      {sl.quantity} on hand{sl.reservedQuantity > 0 ? ` (${sl.reservedQuantity} reserved)` : ""}
                    </span>
                  </div>
                ))}
              </div>
            )}

            {result.liveUnits && result.liveUnits.length > 0 && (
              <div className="space-y-1.5 pt-1">
                <p className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
                  Tap a Serial Unit to View Full Timeline
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {result.liveUnits.map((lu) => (
                    <button
                      key={lu.id}
                      type="button"
                      onClick={() => void lookupCode(lu.unitCode)}
                      className="rounded-lg border border-slate-200 bg-white hover:border-[#185ad8] px-2.5 py-1.5 font-mono text-xs font-semibold text-slate-800 cursor-pointer"
                    >
                      {lu.unitCode}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}

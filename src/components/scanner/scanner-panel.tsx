"use client";

import { useState, useCallback } from "react";
import Link from "next/link";
import {
  CheckCircle2,
  Clock,
  MapPin,
  Package,
  Truck,
  Wrench,
  ClipboardCheck,
  AlertCircle,
  Loader2,
  ArrowRight,
} from "lucide-react";
import { InlineBarcodeInput } from "@/components/scanner/inline-barcode-input";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { apiTry } from "@/lib/api-client";

interface UnitDetail {
  id: string;
  unitCode: string;
  frameNumber: string | null;
  status: string;
  assembled: boolean;
  nonAssemblable: boolean;
  assembledAt: string | null;
  createdAt: string;
  warehouse: { id: string; name: string; code: string; kind: string };
  bin: { id: string; code: string; name: string; floor: string | null } | null;
  product: {
    id: string;
    sku: string;
    name: string;
    color: string | null;
    mrp: number | null;
    sellingPrice: number | null;
    brand: { name: string } | null;
    category: { name: string } | null;
  };
}

interface TimelineEvent {
  id: string;
  at: string;
  kind: "CREATED" | "ASSEMBLED" | "BIN_MOVE" | "OUTBOUND" | "AUDIT";
  title: string;
  subtitle: string;
  actor: string | null;
}

interface LookupResponse {
  found: boolean;
  code?: string;
  unit?: UnitDetail;
  events?: TimelineEvent[];
}

function fmtINR(val: number | null | undefined) {
  if (val === null || val === undefined) return "—";
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 0,
  }).format(val);
}

function eventIcon(kind: TimelineEvent["kind"]) {
  if (kind === "ASSEMBLED") return <Wrench className="h-4 w-4 text-emerald-600" />;
  if (kind === "BIN_MOVE") return <ArrowRight className="h-4 w-4 text-blue-600" />;
  if (kind === "OUTBOUND") return <Truck className="h-4 w-4 text-amber-600" />;
  if (kind === "AUDIT") return <ClipboardCheck className="h-4 w-4 text-indigo-600" />;
  return <Package className="h-4 w-4 text-slate-600" />;
}

/**
 * Barcode Detail Panel:
 * Scan any cycle barcode (camera or scanner gun) to view full Product Info + Chronological Timeline.
 */
export function ScannerPanel() {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<LookupResponse | null>(null);

  const lookupBarcode = useCallback(async (raw: string): Promise<boolean> => {
    const code = raw.trim();
    if (!code) return false;
    setLoading(true);
    setError("");
    const res = await apiTry<LookupResponse>(
      `/api/units/lookup?code=${encodeURIComponent(code)}`
    );
    setLoading(false);
    if (res.error || !res.data) {
      setError(res.error || "Lookup failed");
      setResult(null);
      return false;
    }
    setResult(res.data);
    return res.data.found;
  }, []);

  const unit = result?.unit;
  const events = result?.events ?? [];

  return (
    <div className="max-w-2xl space-y-4">
      <Card className="border-slate-300 bg-white">
        <CardContent className="p-4 space-y-2">
          <p className="text-xs font-bold uppercase tracking-[0.04em] text-slate-700">
            Scan Cycle Barcode
          </p>
          <InlineBarcodeInput
            label="Scan cycle barcode"
            placeholder="Scan or type cycle serial (e.g. C275MS-9514-1)"
            buttonLabel="Lookup"
            loading={loading}
            autoFocus
            onScan={lookupBarcode}
          />
        </CardContent>
      </Card>

      {loading && (
        <div className="flex items-center gap-2 text-xs text-slate-500 px-1">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>Loading product &amp; timeline…</span>
        </div>
      )}

      {error && (
        <div className="rounded-xl border border-red-200 bg-red-50 p-3.5 text-xs font-medium text-red-800 flex items-center gap-2">
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {result && !result.found && !loading && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-xs text-amber-900 space-y-1">
          <p className="font-semibold">Barcode not found: {result.code}</p>
          <p className="text-amber-800">
            This serial is not in live/historical unit records yet. If it is a new stray cycle, add it via{" "}
            <Link href="/stock/temp-entry" className="underline font-semibold">
              Temp Stock
            </Link>
            .
          </p>
        </div>
      )}

      {unit && (
        <>
          {/* Product & Current Location Card */}
          <Card className="border-slate-300 bg-white">
            <CardContent className="p-4 space-y-3">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="font-mono text-xs font-semibold text-blue-700">
                    {unit.unitCode}
                  </p>
                  <h2 className="text-base font-bold text-slate-900 mt-0.5 leading-snug">
                    {unit.product.name}
                  </h2>
                  <p className="text-xs text-slate-500 mt-0.5">
                    {unit.product.brand?.name ? `${unit.product.brand.name} · ` : ""}
                    SKU: <span className="font-mono">{unit.product.sku}</span>
                    {unit.product.color ? ` · ${unit.product.color}` : ""}
                  </p>
                </div>
                <Badge variant="default" className="shrink-0">
                  {unit.status}
                </Badge>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 rounded-lg bg-slate-50 border border-slate-200 p-2.5 text-xs">
                <div>
                  <p className="text-[10px] uppercase font-semibold text-slate-500">Location</p>
                  <p className="font-semibold text-slate-900 mt-0.5 truncate">
                    {unit.warehouse.name}
                  </p>
                </div>
                <div>
                  <p className="text-[10px] uppercase font-semibold text-slate-500">Current Bin</p>
                  <p className="font-mono font-bold text-slate-900 mt-0.5 flex items-center gap-1">
                    <MapPin className="h-3 w-3 text-slate-500" />
                    {unit.bin ? unit.bin.code : "Unassigned"}
                  </p>
                </div>
                <div>
                  <p className="text-[10px] uppercase font-semibold text-slate-500">Condition</p>
                  <p className="font-semibold text-slate-900 mt-0.5 flex items-center gap-1">
                    {unit.assembled ? (
                      <>
                        <CheckCircle2 className="h-3 w-3 text-emerald-600" />
                        Built
                      </>
                    ) : (
                      "Unassembled"
                    )}
                  </p>
                </div>
                <div>
                  <p className="text-[10px] uppercase font-semibold text-slate-500">MRP / Price</p>
                  <p className="font-mono font-semibold text-slate-900 mt-0.5">
                    {fmtINR(unit.product.sellingPrice ?? unit.product.mrp)}
                  </p>
                </div>
              </div>

              <div className="flex items-center justify-between text-xs pt-0.5">
                <Link
                  href={`/stock/${unit.product.id}`}
                  className="text-blue-700 font-semibold hover:underline"
                >
                  Open Product in Stock →
                </Link>
              </div>
            </CardContent>
          </Card>

          {/* Product Timeline */}
          <Card className="border-slate-200 bg-white">
            <CardContent className="p-4 space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-bold uppercase tracking-[0.04em] text-slate-700 flex items-center gap-1.5">
                  <Clock className="h-3.5 w-3.5 text-slate-500" />
                  Product Timeline ({events.length})
                </h3>
              </div>

              {events.length === 0 ? (
                <p className="text-xs text-slate-500">No timeline events recorded yet.</p>
              ) : (
                <div className="relative pl-5 space-y-3.5 before:content-[''] before:absolute before:left-[7px] before:top-1.5 before:bottom-1.5 before:w-px before:bg-slate-200">
                  {events.map((ev) => (
                    <div key={ev.id} className="relative">
                      <div className="absolute -left-5 top-0.5 h-4 w-4 rounded-full bg-white border border-slate-200 flex items-center justify-center">
                        {eventIcon(ev.kind)}
                      </div>
                      <div className="space-y-0.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <p className="text-xs font-semibold text-slate-900">{ev.title}</p>
                          <span className="text-[11px] font-mono text-slate-500 tabular-nums">
                            {new Date(ev.at).toLocaleString("en-IN", {
                              day: "2-digit",
                              month: "short",
                              hour: "2-digit",
                              minute: "2-digit",
                            })}
                          </span>
                        </div>
                        <p className="text-xs text-slate-600">{ev.subtitle}</p>
                        {ev.actor && (
                          <p className="text-[11px] text-slate-400">By {ev.actor}</p>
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
    </div>
  );
}

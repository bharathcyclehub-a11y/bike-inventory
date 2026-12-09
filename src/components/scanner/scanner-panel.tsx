"use client";

import { useState, useRef, useCallback } from "react";
import Link from "next/link";
import { Search, QrCode, Camera, Package, AlertCircle, CheckCircle2 } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { SkeletonList } from "@/components/ui/skeleton";
import dynamic from "next/dynamic";
import { apiTry } from "@/lib/api-client";
import { playScanSound, unlockScanAudio } from "@/lib/scan-sound";
import { createLogger } from "@/lib/logger";

const FastVideoScanner = dynamic(
  () => import("@/components/scanner/fast-video-scanner").then((m) => m.FastVideoScanner),
  { ssr: false }
);

const log = createLogger("scanner:panel");

interface SerialResult {
  id: string;
  serialCode: string;
  status: string;
  condition: string;
  receivedAt: string;
  soldAt: string | null;
  customerName: string | null;
  product: { name: string; sku: string; sellingPrice: number; mrp: number };
  bin: { code: string; location: string } | null;
}

interface ProductResult {
  id: string;
  sku: string;
  name: string;
  currentStock: number;
  sellingPrice: number;
  mrp: number;
  bin: { code: string; location: string } | null;
}

function fmt(val: number) {
  return new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 }).format(val);
}

/**
 * Barcode scan + search, without a page header. Rendered by `/scanner` and by the Labels tab on
 * `/assembly?tab=labels` (plan 1709, R29), so the two can never drift apart.
 */
export function ScannerPanel() {
  const [search, setSearch] = useState("");
  const [serials, setSerials] = useState<SerialResult[]>([]);
  const [products, setProducts] = useState<ProductResult[]>([]);
  const [loading, setLoading] = useState(false);
  const [searched, setSearched] = useState(false);
  const [searchError, setSearchError] = useState("");
  const [cameraActive, setCameraActive] = useState(false);
  const [cameraError, setCameraError] = useState("");
  const [lastScanned, setLastScanned] = useState("");
  const lastScanRef = useRef<{ code: string; at: number }>({ code: "", at: 0 });

  const handleSearch = useCallback(async (code: string) => {
    if (code.length < 2) return;
    setLoading(true);
    setSearched(true);
    setSearchError("");
    const { data, error, status } = await apiTry<{ serials?: SerialResult[]; products?: ProductResult[] }>(
      `/api/serials/search?code=${encodeURIComponent(code)}`
    );
    setLoading(false);
    if (error || !data) {
      log.error("search failed", { status, length: code.length });
      playScanSound("error");
      setSearchError(error || "Search failed");
      return;
    }
    const foundCount = (data.serials?.length ?? 0) + (data.products?.length ?? 0);
    playScanSound(foundCount > 0 ? "success" : "error");
    setSerials(data.serials || []);
    setProducts(data.products || []);
  }, []);

  const handleDetected = useCallback(
    (decodedText: string) => {
      const clean = decodedText.trim();
      if (!clean) return;
      const now = Date.now();
      if (
        lastScanRef.current.code.toUpperCase() === clean.toUpperCase() &&
        now - lastScanRef.current.at < 1400
      ) {
        return;
      }
      lastScanRef.current = { code: clean, at: now };
      setLastScanned(clean);
      setSearch(clean);
      void handleSearch(clean);
    },
    [handleSearch]
  );

  const totalResults = serials.length + products.length;

  return (
    <div>
      {/* Camera View */}
      {cameraActive ? (
        <div className="relative mb-4">
          <FastVideoScanner
            paused={loading}
            onDetected={handleDetected}
            onClose={() => setCameraActive(false)}
            onError={(msg) => {
              setCameraActive(false);
              setCameraError(msg);
            }}
            className="rounded-xl"
          />
          {lastScanned && (
            <div className="flex items-center gap-3 mt-2 bg-green-50 border border-green-200 rounded-xl p-3">
              <CheckCircle2 className="h-7 w-7 text-green-600 shrink-0" />
              <div className="flex-1 min-w-0">
                <p className="text-[11px] font-medium text-green-800 uppercase tracking-wide">Scanned</p>
                <p className="text-base font-mono font-bold text-green-700 tabular-nums truncate">{lastScanned}</p>
              </div>
            </div>
          )}
        </div>
      ) : (
        <button
          onClick={() => {
            unlockScanAudio();
            setCameraError("");
            setCameraActive(true);
          }}
          className="w-full min-h-[56px] flex items-center justify-center gap-2 bg-slate-100 rounded-xl py-6 mb-4 font-medium hover:bg-slate-200 transition-colors focus-ring cursor-pointer"
        >
          <Camera className="h-6 w-6 text-slate-500" />
          <span className="text-sm font-medium text-slate-600">Tap to scan barcode</span>
        </button>
      )}

      {cameraError && (
        <div className="flex items-center gap-2 bg-red-50 border border-red-200 rounded-lg p-3 mb-3">
          <AlertCircle className="h-5 w-5 text-red-500 shrink-0" />
          <p className="text-sm text-red-600">{cameraError}</p>
        </div>
      )}

      {/* Search */}
      <div className="relative mb-4">
        <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
        <Input
          placeholder="Search by serial, SKU, or product name..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") handleSearch(search); }}
          className="pl-9 pr-16"
        />
        <button onClick={() => handleSearch(search)}
          className="absolute right-1.5 top-1/2 -translate-y-1/2 bg-[#185ad8] hover:bg-[#1047b3] text-white px-3.5 py-2 rounded-md text-xs font-medium transition-colors focus-ring">
          Search
        </button>
      </div>

      {/* Search Error */}
      {searchError && (
        <div className="flex items-center gap-2 bg-amber-50 border border-amber-200 rounded-lg p-2.5 mb-3">
          <AlertCircle className="h-4 w-4 text-amber-500 shrink-0" />
          <p className="text-xs text-amber-700">{searchError}</p>
          <button onClick={() => setSearchError("")} className="text-amber-500 ml-auto text-xs underline">dismiss</button>
        </div>
      )}

      {/* Results */}
      {loading ? (
        <SkeletonList count={3} type="card" />
      ) : totalResults > 0 ? (
        <div className="space-y-3">
          <p className="text-xs text-slate-500">{totalResults} result{totalResults !== 1 ? "s" : ""}</p>

          {/* Product Results */}
          {products.length > 0 && (
            <>
              <p className="text-xs font-semibold text-slate-700 uppercase tracking-wide">Products</p>
              {products.map((p) => (
                <Link key={p.id} href={`/stock/${p.id}`}>
                  <Card className="hover:bg-slate-50 transition-colors">
                    <CardContent className="p-3">
                      <div className="flex items-start justify-between mb-1">
                        <div className="flex-1 min-w-0 mr-2">
                          <p className="text-sm font-medium text-slate-900">{p.name}</p>
                          <p className="text-xs text-slate-500">{p.sku}</p>
                        </div>
                        <Badge variant={p.currentStock > 0 ? "success" : "danger"}>
                          {p.currentStock > 0 ? `${p.currentStock} in stock` : "Out of stock"}
                        </Badge>
                      </div>
                      <div className="flex flex-wrap gap-3 text-xs mt-1.5 tabular-nums">
                        <span className="text-green-600">Sell: {fmt(p.sellingPrice)}</span>
                        <span className="text-slate-500">MRP: {fmt(p.mrp)}</span>
                        {p.bin && <span className="text-slate-500">Bin: {p.bin.code} ({p.bin.location})</span>}
                      </div>
                    </CardContent>
                  </Card>
                </Link>
              ))}
            </>
          )}

          {/* Serial Results */}
          {serials.length > 0 && (
            <>
              <p className="text-xs font-semibold text-slate-700 uppercase tracking-wide mt-2">Serial Items</p>
              {serials.map((s) => (
                <Card key={s.id}>
                  <CardContent className="p-3">
                    <div className="flex items-start justify-between mb-1.5">
                      <div className="flex-1 min-w-0 mr-2">
                        <p className="text-lg font-mono font-bold text-slate-900 tabular-nums break-all">{s.serialCode}</p>
                        <p className="text-sm text-slate-700">{s.product.name}</p>
                        <p className="text-xs text-slate-500">{s.product.sku}</p>
                      </div>
                      <Badge variant={s.status === "IN_STOCK" ? "success" : s.status === "SOLD" ? "info" : s.status === "DAMAGED" ? "danger" : "warning"}>
                        {s.status.replace(/_/g, " ")}
                      </Badge>
                    </div>
                    <div className="flex flex-wrap gap-3 text-xs mt-2 tabular-nums">
                      <span className="text-green-600">Sell: {fmt(s.product.sellingPrice)}</span>
                      <span className="text-slate-500">MRP: {fmt(s.product.mrp)}</span>
                      {s.bin && <span className="text-slate-500">Bin: {s.bin.code}</span>}
                    </div>
                    {s.customerName && (
                      <p className="text-xs text-slate-500 mt-1">Customer: {s.customerName}</p>
                    )}
                    <p className="text-xs text-slate-400 mt-1">
                      Received: {new Date(s.receivedAt).toLocaleDateString("en-IN")}
                      {s.soldAt && ` | Sold: ${new Date(s.soldAt).toLocaleDateString("en-IN")}`}
                    </p>
                  </CardContent>
                </Card>
              ))}
            </>
          )}
        </div>
      ) : searched && !loading ? (
        <div className="text-center py-8">
          <QrCode className="h-10 w-10 text-slate-300 mx-auto mb-2" />
          <p className="text-sm text-slate-400">No results found</p>
          <p className="text-xs text-slate-300">Try a different search term</p>
        </div>
      ) : (
        <div className="text-center py-8">
          <Package className="h-10 w-10 text-slate-300 mx-auto mb-2" />
          <p className="text-sm text-slate-500">Scan a barcode or search manually</p>
          <p className="text-xs text-slate-400 mt-1">Find stock, check location, and view pricing</p>
        </div>
      )}
    </div>
  );
}

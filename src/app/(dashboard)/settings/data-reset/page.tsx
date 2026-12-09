"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { apiTry } from "@/lib/api-client";

interface PreviewPayload {
  operational: {
    nonZeroProducts: number;
    nonZeroStockLevels: number;
    nonZeroBinStocks: number;
    inventoryUnits: number;
    stockCounts: number;
    assemblyTasks: number;
    inventoryTransactions: number;
    transferOrders: number;
    inboundShipments: number;
    unpaidVendorBills: number;
    paidVendorBills: number;
    purchaseOrders: number;
    deliveries: number;
  };
  protectedMaster: {
    stores: number;
    warehouses: number;
    bins: number;
    products: number;
    brands: number;
    categories: number;
    vendors: number;
    users: number;
    connectedIntegrations: number;
  };
}

interface ClearResult {
  cleared: {
    transferOrders: number;
    inboundShipments: number;
    vendorBills: number;
    purchaseOrders: number;
    deliveries: number;
    stockCounts: number;
    assemblyTasks: number;
    inventoryUnits: number;
    inventoryUnitsKeptForComplaints: number;
    inventoryTransactions: number;
    binStocksZeroed: number;
    stockLevelsZeroed: number;
    productsZeroed: number;
  };
}

export default function AdminDataResetPage() {
  const [preview, setPreview] = useState<PreviewPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [reloadKey, setReloadKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState<ClearResult["cleared"] | null>(null);
  const [typed, setTyped] = useState("");
  const [scopes, setScopes] = useState({
    stockAndAudits: true,
    transfers: true,
    inwardsAndBills: true,
    purchaseOrders: true,
    deliveries: false,
  });

  const refreshPreview = useCallback(() => {
    setLoading(true);
    setError("");
    setReloadKey((k) => k + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const { data, error: err } = await apiTry<PreviewPayload>("/api/admin/clear-data");
      if (cancelled) return;
      if (err || !data) {
        setError(err ?? "Could not load operational data counts");
      } else {
        setPreview(data);
      }
      setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  const anyScopeSelected = Object.values(scopes).some(Boolean);
  const ready = anyScopeSelected && typed === "CLEAR_ALL_DATA" && !busy;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError("");
    setDone(null);

    const { data, error: err } = await apiTry<ClearResult>("/api/admin/clear-data", {
      method: "POST",
      json: { confirm: "CLEAR_ALL_DATA", scopes },
      timeoutMs: 70_000,
    });
    setBusy(false);

    if (err || !data) {
      setError(err ?? "Clear operational data failed");
      return;
    }

    setDone(data.cleared);
    setTyped("");
    refreshPreview();
  }

  return (
    <div className="max-w-2xl mx-auto space-y-5 pb-16">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <Link
            href="/settings"
            aria-label="Back to Settings"
            className="h-11 w-11 -ml-2 rounded-lg inline-flex items-center justify-center text-slate-700 hover:bg-slate-100 shrink-0"
          >
            <ArrowLeft className="h-5 w-5" />
          </Link>
          <div className="min-w-0">
            <h1 id="clear-data-heading" className="text-lg font-bold tracking-tight text-slate-900">
              Clear Operational Data (Admin)
            </h1>
            <p className="text-xs text-slate-500">
              Reset test stock, serial stickers, audits, inwards, transfers, and POs cleanly with zero foreign-key errors.
            </p>
          </div>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={refreshPreview}
          disabled={loading || busy}
          className="min-h-[40px] gap-1.5 text-xs shrink-0"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          Refresh
        </Button>
      </div>

      {error && (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs font-medium text-red-700">
          {error}
        </div>
      )}

      {done && (
        <div role="status" className="rounded-xl border border-emerald-200 bg-emerald-50 p-3.5 space-y-1.5 text-xs text-emerald-950">
          <div className="flex items-center gap-2 font-bold text-emerald-900">
            <CheckCircle2 className="h-4 w-4 text-emerald-600 shrink-0" />
            <span>Operational data cleared cleanly</span>
          </div>
          <p className="text-[11px] text-emerald-800 leading-relaxed">
            Zeroed <strong>{done.productsZeroed}</strong> product stock caches,{" "}
            <strong>{done.stockLevelsZeroed}</strong> warehouse rows, and{" "}
            <strong>{done.binStocksZeroed}</strong> bin rows · Removed{" "}
            <strong>{done.inventoryUnits}</strong> unit stickers,{" "}
            <strong>{done.stockCounts}</strong> stock audits,{" "}
            <strong>{done.inboundShipments}</strong> inward shipments,{" "}
            <strong>{done.vendorBills}</strong> unpaid bills,{" "}
            <strong>{done.transferOrders}</strong> transfers,{" "}
            <strong>{done.purchaseOrders}</strong> POs, and{" "}
            <strong>{done.deliveries}</strong> deliveries.
          </p>
        </div>
      )}

      {loading && !preview ? (
        <div className="space-y-3">
          <div className="h-28 rounded-xl bg-slate-100 animate-pulse" />
          <div className="h-56 rounded-xl bg-slate-100 animate-pulse" />
        </div>
      ) : preview ? (
        <>
          {/* Protected Master Data Card */}
          <Card className="border-emerald-200 bg-emerald-50/40">
            <CardContent className="p-4 space-y-2">
              <div className="flex items-center gap-2 text-xs font-bold text-emerald-900">
                <ShieldCheck className="h-4 w-4 text-emerald-700 shrink-0" />
                <span>Protected &amp; Never Deleted</span>
              </div>
              <p className="text-xs text-emerald-900/90 leading-relaxed">
                <strong>{preview.protectedMaster.stores}</strong> Stores ·{" "}
                <strong>{preview.protectedMaster.warehouses}</strong> Warehouses ·{" "}
                <strong>{preview.protectedMaster.bins}</strong> Bins &amp; Home Bin Rules ·{" "}
                <strong>{preview.protectedMaster.products.toLocaleString("en-IN")}</strong> Catalog Products ·{" "}
                <strong>{preview.protectedMaster.brands}</strong> Brands ·{" "}
                <strong>{preview.protectedMaster.categories}</strong> Categories ·{" "}
                <strong>{preview.protectedMaster.vendors}</strong> Vendors ·{" "}
                <strong>{preview.protectedMaster.users}</strong> Staff/Roles ·{" "}
                <strong>{preview.protectedMaster.connectedIntegrations}</strong> Zoho Connections &amp; Label Settings.
              </p>
            </CardContent>
          </Card>

          <form aria-labelledby="clear-data-heading" onSubmit={handleSubmit} className="space-y-4">
            <Card className="border-red-200">
              <CardContent className="p-4 space-y-4">
                <fieldset className="space-y-2.5">
                  <legend className="text-xs font-bold uppercase tracking-wider text-slate-700 mb-1">
                    1 · Choose Operational Data to Clear
                  </legend>

                  <label
                    htmlFor="scope-stock"
                    className="flex items-start gap-3 rounded-xl border border-slate-200 bg-white p-3 cursor-pointer hover:border-slate-300"
                  >
                    <input
                      id="scope-stock"
                      name="stockAndAudits"
                      type="checkbox"
                      checked={scopes.stockAndAudits}
                      onChange={(e) => setScopes((s) => ({ ...s, stockAndAudits: e.target.checked }))}
                      className="mt-0.5 h-4 w-4 rounded border-slate-300 accent-red-600 shrink-0"
                    />
                    <div className="min-w-0 text-xs">
                      <p className="font-bold text-slate-900">
                        All Stock Quantities, Serial Stickers, Assembly Tasks &amp; Stock Audits
                      </p>
                      <p className="text-[11px] text-slate-500 mt-0.5">
                        {preview.operational.nonZeroProducts} non-zero products ({preview.operational.nonZeroStockLevels} warehouse rows, {preview.operational.nonZeroBinStocks} bin rows) ·{" "}
                        {preview.operational.inventoryUnits} serial stickers · {preview.operational.stockCounts} stock audits (incl. Approved) ·{" "}
                        {preview.operational.assemblyTasks} build tasks · {preview.operational.inventoryTransactions} ledger rows
                      </p>
                    </div>
                  </label>

                  <label
                    htmlFor="scope-transfers"
                    className="flex items-start gap-3 rounded-xl border border-slate-200 bg-white p-3 cursor-pointer hover:border-slate-300"
                  >
                    <input
                      id="scope-transfers"
                      name="transfers"
                      type="checkbox"
                      checked={scopes.transfers}
                      onChange={(e) => setScopes((s) => ({ ...s, transfers: e.target.checked }))}
                      className="mt-0.5 h-4 w-4 rounded border-slate-300 accent-red-600 shrink-0"
                    />
                    <div className="min-w-0 text-xs">
                      <p className="font-bold text-slate-900">Inter-Warehouse Stock Transfers</p>
                      <p className="text-[11px] text-slate-500 mt-0.5">
                        {preview.operational.transferOrders} transfer order(s) and scanned transfer unit links
                      </p>
                    </div>
                  </label>

                  <label
                    htmlFor="scope-inwards"
                    className="flex items-start gap-3 rounded-xl border border-slate-200 bg-white p-3 cursor-pointer hover:border-slate-300"
                  >
                    <input
                      id="scope-inwards"
                      name="inwardsAndBills"
                      type="checkbox"
                      checked={scopes.inwardsAndBills}
                      onChange={(e) => setScopes((s) => ({ ...s, inwardsAndBills: e.target.checked }))}
                      className="mt-0.5 h-4 w-4 rounded border-slate-300 accent-red-600 shrink-0"
                    />
                    <div className="min-w-0 text-xs">
                      <p className="font-bold text-slate-900">Inward Shipments &amp; Unpaid Vendor Bills</p>
                      <p className="text-[11px] text-slate-500 mt-0.5">
                        {preview.operational.inboundShipments} inward shipment(s) · {preview.operational.unpaidVendorBills} unpaid vendor bill(s)
                        {preview.operational.paidVendorBills > 0
                          ? ` (${preview.operational.paidVendorBills} paid bill(s) kept safe)`
                          : ""}
                      </p>
                    </div>
                  </label>

                  <label
                    htmlFor="scope-pos"
                    className="flex items-start gap-3 rounded-xl border border-slate-200 bg-white p-3 cursor-pointer hover:border-slate-300"
                  >
                    <input
                      id="scope-pos"
                      name="purchaseOrders"
                      type="checkbox"
                      checked={scopes.purchaseOrders}
                      onChange={(e) => setScopes((s) => ({ ...s, purchaseOrders: e.target.checked }))}
                      className="mt-0.5 h-4 w-4 rounded border-slate-300 accent-red-600 shrink-0"
                    />
                    <div className="min-w-0 text-xs">
                      <p className="font-bold text-slate-900">Purchase Orders</p>
                      <p className="text-[11px] text-slate-500 mt-0.5">
                        {preview.operational.purchaseOrders} purchase order(s) and draft AI extractions
                      </p>
                    </div>
                  </label>

                  <label
                    htmlFor="scope-deliveries"
                    className="flex items-start gap-3 rounded-xl border border-amber-200 bg-amber-50/40 p-3 cursor-pointer hover:border-amber-300"
                  >
                    <input
                      id="scope-deliveries"
                      name="deliveries"
                      type="checkbox"
                      checked={scopes.deliveries}
                      onChange={(e) => setScopes((s) => ({ ...s, deliveries: e.target.checked }))}
                      className="mt-0.5 h-4 w-4 rounded border-slate-300 accent-red-600 shrink-0"
                    />
                    <div className="min-w-0 text-xs">
                      <p className="font-bold text-slate-900">
                        Outward Deliveries (Optional — off by default)
                      </p>
                      <p className="text-[11px] text-slate-600 mt-0.5">
                        {preview.operational.deliveries} outward delivery record(s) synced from Zoho invoices. Leave unchecked to keep customer deliveries intact.
                      </p>
                    </div>
                  </label>
                </fieldset>

                <div className="pt-2 border-t border-slate-200 space-y-2">
                  <label htmlFor="confirm-clear-input" className="block text-xs font-bold text-slate-800">
                    2 · Type <code className="rounded bg-red-100 px-1.5 py-0.5 font-mono text-red-800">CLEAR_ALL_DATA</code> to confirm
                  </label>
                  <input
                    id="confirm-clear-input"
                    name="confirm"
                    type="text"
                    value={typed}
                    onChange={(e) => setTyped(e.target.value.trim())}
                    autoCorrect="off"
                    autoCapitalize="characters"
                    spellCheck={false}
                    placeholder="CLEAR_ALL_DATA"
                    className="w-full min-h-[48px] rounded-lg border border-slate-300 bg-white px-3 font-mono text-sm font-bold text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-red-600"
                  />
                  <div className="flex items-center justify-between gap-3 pt-1">
                    <span className="inline-flex items-center gap-1.5 text-[11px] text-slate-500">
                      <AlertTriangle className="h-3.5 w-3.5 text-amber-600 shrink-0" />
                      Tier-1 Admin only · Logged in Activity Log
                    </span>
                    <Button
                      type="submit"
                      variant="destructive"
                      disabled={!ready}
                      className="min-h-[46px] gap-1.5 text-xs font-bold"
                    >
                      {busy ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <Trash2 className="h-4 w-4" />
                      )}
                      {busy ? "Clearing Data…" : "Clear Selected Data"}
                    </Button>
                  </div>
                </div>
              </CardContent>
            </Card>
          </form>
        </>
      ) : null}
    </div>
  );
}

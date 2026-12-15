"use client";

import { useState, useEffect, useRef } from "react";
import { Plus, Trash2, Search, Loader2, X, QrCode, CheckCircle2, AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { apiTry } from "@/lib/api-client";
import { useStores } from "@/hooks/use-sites";
import type { VendorOption } from "../../purchase-orders/new/_components/vendor-section";

interface ProductSearchHit {
  id: string;
  name: string;
  sku: string;
  costPrice?: number | null;
  hsnCode?: string | null;
  category?: { id: string; name: string } | null;
}

interface DraftLine {
  key: string;
  productId: string;
  productName: string;
  sku: string;
  categoryName: string;
  quantity: number;
  rate: number;
  gstPercent: number;
  hsn: string;
}

function isLikelyCycle(categoryName: string): boolean {
  const n = categoryName.toLowerCase();
  if (!n) return false;
  if (/(spare|part|accessor|rc |rc-|helmet|tyre|tire|tube|oil|tool|uncategorized)/.test(n)) return false;
  return /(cycle|bicycle|bike|mtb|e-bike|ebike|bmx|hybrid|road)/.test(n);
}

export function ManualInwardModal({
  vendors,
  onCreated,
}: {
  vendors: VendorOption[];
  onCreated: (shipmentId: string) => void;
}) {
  const { stores, loading: storesLoading } = useStores();
  const warehouseOptions = stores.flatMap((s) =>
    s.warehouses.map((w) => ({
      id: w.id,
      label: `${w.name} (${s.name})`,
      kind: w.kind,
    }))
  );
  const defaultWarehouseId =
    (warehouseOptions.find((w) => w.kind === "GODOWN") ?? warehouseOptions[0])?.id ?? "";

  const [open, setOpen] = useState(false);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [vendorId, setVendorId] = useState("");
  const [warehouseId, setWarehouseId] = useState("");
  const [billNo, setBillNo] = useState("");
  const [billDate, setBillDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [notes, setNotes] = useState("");
  const [pushToZoho, setPushToZoho] = useState(true);
  const [lines, setLines] = useState<DraftLine[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchHits, setSearchHits] = useState<ProductSearchHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (open && dialogRef.current && !dialogRef.current.open) {
      dialogRef.current.showModal();
    }
  }, [open]);

  function close() {
    if (dialogRef.current?.open) dialogRef.current.close();
    setOpen(false);
  }

  useEffect(() => {
    if (!open || searchQuery.trim().length < 2) return;
    const timer = setTimeout(async () => {
      setSearching(true);
      const { data } = await apiTry<ProductSearchHit[]>(
        `/api/products/search?q=${encodeURIComponent(searchQuery.trim())}`
      );
      setSearchHits(Array.isArray(data) ? data : []);
      setSearching(false);
    }, 220);
    return () => clearTimeout(timer);
  }, [open, searchQuery]);

  function addProductLine(p: ProductSearchHit) {
    setLines((prev) => {
      const existing = prev.find((l) => l.productId === p.id);
      if (existing) {
        return prev.map((l) => (l.productId === p.id ? { ...l, quantity: l.quantity + 1 } : l));
      }
      return [
        ...prev,
        {
          key: `${p.id}-${Date.now()}`,
          productId: p.id,
          productName: p.name,
          sku: p.sku,
          categoryName: p.category?.name || "",
          quantity: 1,
          rate: Number(p.costPrice || 0),
          gstPercent: 12,
          hsn: p.hsnCode || "",
        },
      ];
    });
    setSearchQuery("");
    setSearchHits([]);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    if (!vendorId) {
      setError("Choose a Vendor first.");
      return;
    }
    if (!billNo.trim()) {
      setError("Enter the Vendor Bill / Invoice number.");
      return;
    }
    if (lines.length === 0) {
      setError("Add at least one product line.");
      return;
    }

    const effectiveWarehouseId = warehouseId || defaultWarehouseId;
    if (warehouseOptions.length > 0 && !effectiveWarehouseId) {
      setError("Select a receiving warehouse.");
      return;
    }

    setSaving(true);
    const { data, error: apiErr } = await apiTry<{
      id: string;
      serialsGenerated?: number;
      pushResult?: { ok: boolean; error?: string | null };
    }>("/api/inbound", {
      method: "POST",
      json: {
        vendorId,
        ...(effectiveWarehouseId ? { warehouseId: effectiveWarehouseId } : {}),
        billNo: billNo.trim(),
        billDate,
        notes: notes.trim() || undefined,
        pushToZoho,
        lineItems: lines.map((l) => {
          const taxable = l.quantity * l.rate;
          const gstAmount = (taxable * l.gstPercent) / 100;
          return {
            productId: l.productId,
            productName: l.productName,
            sku: l.sku,
            quantity: l.quantity,
            rate: l.rate,
            gstPercent: l.gstPercent,
            gstAmount,
            amount: taxable + gstAmount,
            hsn: l.hsn || undefined,
          };
        }),
      },
    });
    setSaving(false);

    if (apiErr || !data?.id) {
      setError(apiErr || "Could not create Inward invoice.");
      return;
    }

    close();
    setLines([]);
    setBillNo("");
    setNotes("");
    onCreated(data.id);
  }

  const totalCycles = lines
    .filter((l) => isLikelyCycle(l.categoryName))
    .reduce((s, l) => s + l.quantity, 0);
  const grandTotal = lines.reduce(
    (s, l) => s + l.quantity * l.rate * (1 + l.gstPercent / 100),
    0
  );

  return (
    <>
      <button
        type="button"
        onClick={() => {
          setError("");
          setOpen(true);
        }}
        className="w-full sm:w-auto justify-center min-h-[44px] sm:min-h-[38px] inline-flex items-center gap-1.5 px-3.5 rounded-lg text-xs font-semibold bg-[#185ad8] hover:bg-[#1047b3] text-white transition-colors focus-ring cursor-pointer"
      >
        <Plus className="h-4 w-4" aria-hidden="true" />
        <span>Enter Invoice</span>
      </button>

      {open && (
        <dialog
          ref={dialogRef}
          onClose={close}
          className="fixed inset-0 z-50 m-auto w-[96vw] max-w-2xl max-h-[92vh] rounded-2xl border border-slate-200 bg-white p-0 shadow-2xl backdrop:bg-slate-900/50"
        >
          <form onSubmit={handleSubmit} className="flex flex-col max-h-[92vh]">
            <div className="flex items-center justify-between px-4 sm:px-5 py-3.5 border-b border-slate-200 bg-slate-50/70">
              <div>
                <div className="flex items-center gap-2">
                  <h2 className="text-base font-bold text-slate-900">New Inward Invoice</h2>
                  <Badge className="bg-blue-50 text-[#185ad8] border border-blue-200 text-[10px]">
                    BCH → Zoho Push
                  </Badge>
                </div>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  Pre-generates Zoho serial labels for Cycles (0 stock until arrival scan)
                </p>
              </div>
              <button
                type="button"
                onClick={close}
                aria-label="Close"
                className="rounded-lg p-2 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="overflow-y-auto p-4 sm:p-5 space-y-4">
              {error && (
                <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-700 flex items-start gap-2">
                  <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                  <span>{error}</span>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="sm:col-span-3">
                  <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                    Vendor *
                  </label>
                  <select
                    value={vendorId}
                    onChange={(e) => setVendorId(e.target.value)}
                    className="w-full min-h-[44px] sm:min-h-[38px] rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium text-slate-900"
                  >
                    <option value="">Select vendor…</option>
                    {vendors.map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.name} {v.zohoVendorId ? "· Zoho Linked" : ""}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="sm:col-span-3">
                  <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                    Receiving Warehouse *
                  </label>
                  <select
                    aria-label="Receiving Warehouse"
                    value={warehouseId || defaultWarehouseId}
                    onChange={(e) => setWarehouseId(e.target.value)}
                    disabled={storesLoading}
                    className="w-full min-h-[44px] sm:min-h-[38px] rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium text-slate-900"
                  >
                    {storesLoading ? (
                      <option value="">Loading warehouses…</option>
                    ) : warehouseOptions.length === 0 ? (
                      <option value="">No warehouse assigned</option>
                    ) : (
                      warehouseOptions.map((w) => (
                        <option key={w.id} value={w.id}>
                          {w.label}
                        </option>
                      ))
                    )}
                  </select>
                </div>
                <div className="sm:col-span-2">
                  <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                    Vendor Bill / Invoice No *
                  </label>
                  <Input
                    value={billNo}
                    onChange={(e) => setBillNo(e.target.value)}
                    placeholder="e.g. TI-8841"
                    className="min-h-[44px] sm:min-h-[38px] font-mono text-xs"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                    Bill Date *
                  </label>
                  <Input
                    type="date"
                    value={billDate}
                    onChange={(e) => setBillDate(e.target.value)}
                    className="min-h-[44px] sm:min-h-[38px] text-xs"
                  />
                </div>
              </div>

              {/* Add Product Search */}
              <div className="space-y-1.5">
                <label className="block text-[11px] font-semibold text-slate-600">
                  Add Product Line (search name or SKU)
                </label>
                <div className="relative">
                  <Search className="h-4 w-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <Input
                    value={searchQuery}
                    onChange={(e) => {
                      const val = e.target.value;
                      setSearchQuery(val);
                      if (val.trim().length < 2) setSearchHits([]);
                    }}
                    placeholder="Type bicycle model or SKU (min 2 chars)…"
                    className="pl-9 min-h-[44px] sm:min-h-[38px] text-xs"
                  />
                  {searching && (
                    <Loader2 className="h-4 w-4 animate-spin text-slate-400 absolute right-3 top-1/2 -translate-y-1/2" />
                  )}
                </div>
                {searchHits.length > 0 && (
                  <div className="rounded-lg border border-slate-200 divide-y divide-slate-100 max-h-48 overflow-y-auto bg-white shadow-sm">
                    {searchHits.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => addProductLine(p)}
                        className="w-full px-3 py-2.5 text-left hover:bg-blue-50/60 flex items-center justify-between gap-2 text-xs"
                      >
                        <div className="min-w-0">
                          <p className="font-semibold text-slate-900 truncate">{p.name}</p>
                          <p className="text-[11px] text-slate-500 font-mono">
                            {p.sku} · {p.category?.name || "Uncategorized"}
                          </p>
                        </div>
                        <Badge className="shrink-0 bg-slate-100 text-slate-700 text-[10px]">
                          {isLikelyCycle(p.category?.name || "") ? "Cycle Serial" : "Qty Only"}
                        </Badge>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* Selected Line Items */}
              {lines.length > 0 && (
                <div className="space-y-2.5">
                  {lines.map((line) => {
                    const serialized = isLikelyCycle(line.categoryName);
                    return (
                      <div
                        key={line.key}
                        className="rounded-xl border border-slate-200 p-3 space-y-2 bg-white"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <p className="text-xs font-bold text-slate-900">{line.productName}</p>
                            <div className="flex flex-wrap items-center gap-1.5 mt-1">
                              <span className="font-mono text-[11px] text-slate-500">{line.sku}</span>
                              {serialized ? (
                                <Badge className="bg-blue-50 text-[#185ad8] border border-blue-200 text-[10px]">
                                  <QrCode className="h-3 w-3 mr-1" /> Cycles (Pre-Generates {line.quantity} Serial{line.quantity > 1 ? "s" : ""})
                                </Badge>
                              ) : (
                                <Badge className="bg-slate-100 text-slate-600 text-[10px]">
                                  Qty Only (No Barcode)
                                </Badge>
                              )}
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => setLines((prev) => prev.filter((l) => l.key !== line.key))}
                            className="p-1.5 text-slate-400 hover:text-red-600 rounded"
                            aria-label="Remove line"
                          >
                            <Trash2 className="h-4 w-4" />
                          </button>
                        </div>

                        <div className="grid grid-cols-3 gap-2">
                          <div>
                            <label className="block text-[10px] text-slate-500 mb-0.5">Qty</label>
                            <Input
                              type="number"
                              min={1}
                              value={line.quantity}
                              onChange={(e) => {
                                const q = Math.max(1, parseInt(e.target.value || "1", 10));
                                setLines((prev) => prev.map((l) => (l.key === line.key ? { ...l, quantity: q } : l)));
                              }}
                              className="h-9 text-xs font-mono tabular-nums"
                            />
                          </div>
                          <div>
                            <label className="block text-[10px] text-slate-500 mb-0.5">Rate (₹)</label>
                            <Input
                              type="number"
                              min={0}
                              value={line.rate}
                              onChange={(e) => {
                                const r = Math.max(0, parseFloat(e.target.value || "0"));
                                setLines((prev) => prev.map((l) => (l.key === line.key ? { ...l, rate: r } : l)));
                              }}
                              className="h-9 text-xs font-mono tabular-nums"
                            />
                          </div>
                          <div>
                            <label className="block text-[10px] text-slate-500 mb-0.5">GST %</label>
                            <Input
                              type="number"
                              min={0}
                              max={28}
                              value={line.gstPercent}
                              onChange={(e) => {
                                const g = Math.max(0, parseFloat(e.target.value || "0"));
                                setLines((prev) => prev.map((l) => (l.key === line.key ? { ...l, gstPercent: g } : l)));
                              }}
                              className="h-9 text-xs font-mono tabular-nums"
                            />
                          </div>
                        </div>

                        {serialized && (
                          <div className="rounded-lg bg-blue-50/60 border border-blue-100 px-2.5 py-2 text-[11px] text-blue-900">
                            Will mint <span className="font-mono font-semibold">{line.sku}-N</span> serials on save (Status: <span className="font-semibold">Expected · 0 Stock</span>).
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              <div>
                <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                  Notes (optional)
                </label>
                <Input
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder="LR number, transporter, or delivery instructions…"
                  className="min-h-[40px] text-xs"
                />
              </div>

              <label className="flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={pushToZoho}
                  onChange={(e) => setPushToZoho(e.target.checked)}
                  className="h-4 w-4 accent-[#185ad8]"
                />
                <div className="text-xs">
                  <span className="font-semibold text-slate-900">Push Bill + Cycle Serials to Zoho</span>
                  <p className="text-[11px] text-slate-500">
                    Saves exact Zoho Bill ID &amp; push error status cleanly on the shipment.
                  </p>
                </div>
              </label>
            </div>

            <div className="px-4 sm:px-5 py-3.5 border-t border-slate-200 bg-slate-50 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
              <div className="text-xs text-slate-600 tabular-nums">
                {totalCycles > 0 && (
                  <span className="inline-flex items-center gap-1 text-[#185ad8] font-semibold mr-2">
                    <CheckCircle2 className="h-3.5 w-3.5" /> {totalCycles} bike serial(s)
                  </span>
                )}
                Total: <strong className="font-mono text-slate-900">₹{Math.round(grandTotal).toLocaleString("en-IN")}</strong>
              </div>
              <Button
                type="submit"
                disabled={saving || lines.length === 0}
                className="w-full sm:w-auto min-h-[46px] bg-[#185ad8] hover:bg-[#1047b3] text-white text-xs font-semibold px-5"
              >
                {saving ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin mr-1.5" /> Saving &amp; Pushing…
                  </>
                ) : pushToZoho ? (
                  "Create Inward & Push Serials to Zoho →"
                ) : (
                  "Create Inward & Ready Labels →"
                )}
              </Button>
            </div>
          </form>
        </dialog>
      )}
    </>
  );
}

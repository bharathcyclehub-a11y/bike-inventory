"use client";

import { use, useState, useEffect, Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { useSession } from "next-auth/react";
import { isLowStock } from "@/lib/reorder";
import { apiFetch, apiTry } from "@/lib/api-client";
import { createLogger } from "@/lib/logger";
import Link from "next/link";
import { ArrowLeft, QrCode, MapPin, Tag, IndianRupee, Pencil, Printer, Save, X, Power, Wrench, RefreshCw, TrendingUp, FileText, PackagePlus } from "lucide-react";
import { AssemblyLevelSheet } from "@/components/assembly-level-sheet";
import { ReorderSheet, type ReorderTarget } from "@/components/reorder-sheet";
import { AddStockSheet, type AddStockTarget, type AddStockDone } from "../_components/add-stock-sheet";
import type { ProductDemandForecast } from "@/app/api/reorder/forecast/route";
import { assemblyLevelLabel, type AssemblyLevelValue } from "@/lib/assembly-level";
import { resolveProductPacking } from "@/lib/packing";
import { LabelPrintButton } from "@/components/label-print";
import { UnitLabelSheet } from "@/components/units/unit-label-sheet";
import { Badge } from "@/components/ui/badge";
import { SkeletonList } from "@/components/ui/skeleton";
import { Card, CardHeader, CardTitle, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SearchableSelect, type SearchableSelectOption } from "@/components/ui/searchable-select";
import { TransactionItem } from "@/components/transaction-item";
import { usePermissions } from "@/lib/use-permissions";
import { formatDateTime } from "@/lib/utils";

const log = createLogger("stock:detail");

/**
 * What GET /api/categories returns: a FLAT list of every row — roots AND children — each with
 * its `children` nested and its `parent` named. It is not a tree; a child appears twice.
 */
interface RawCategory {
  id: string;
  name: string;
  parent: { id: string; name: string } | null;
  children?: Array<{ id: string; name: string; isActive?: boolean }>;
}

/**
 * Flattened for the picker, parent as the hint so "Tyres" under two parents can be told apart.
 * Only ROOT rows are walked — iterating every row would push each child twice, once as its own
 * row and once under its parent (plan 0909-stock-screens-size-category-and-sidebar, Q10). A
 * child whose parent is not in the list (the parent is inactive, the child is not) is kept, or
 * it would vanish from the picker even though it is a valid destination.
 */
function flattenCategories(rows: RawCategory[]): SearchableSelectOption[] {
  const rootIds = new Set(rows.filter((c) => c.parent === null).map((c) => c.id));
  const flat: SearchableSelectOption[] = [];
  for (const c of rows) {
    if (c.parent === null) {
      flat.push({ id: c.id, label: c.name });
      for (const ch of c.children ?? []) {
        if (ch.isActive === false) continue;
        flat.push({ id: ch.id, label: ch.name, hint: c.name });
      }
    } else if (!rootIds.has(c.parent.id)) {
      flat.push({ id: c.id, label: c.name, hint: c.parent.name });
    }
  }
  return flat;
}

interface SerialItem {
  id: string;
  serialCode: string;
  status: string;
  condition: string;
  bin: { code: string } | null;
}

interface Transaction {
  id: string;
  type: string;
  quantity: number;
  referenceNo: string | null;
  notes: string | null;
  createdAt: string;
  user: { name: string };
}

interface ProductDetail {
  id: string;
  sku: string;
  name: string;
  status: string;
  condition: string;
  currentStock: number;
  reservedStock: number;
  reorderLevel: number;
  reorderQty: number;
  reorderVendorId: string | null;
  reorderVendor: { id: string; name: string } | null;
  maxStock: number;
  costPrice: number;
  sellingPrice: number;
  mrp: number;
  gstRate: number;
  hsnCode: string | null;
  tags: string[];
  /** The product's one assembly condition level; null = the next Assign asks (plan 1509, D3). */
  assemblyLevel: AssemblyLevelValue | null;
  packingType?: "SKD" | "CKD";
  cyclesPerBox?: number;
  categoryId: string | null;
  category: { id: string; name: string } | null;
  brandId: string | null;
  brand: { id: string; name: string } | null;
  binId: string | null;
  bin: { id: string; code: string; name: string; location: string } | null;
  serialItems: SerialItem[];
  transactions: Transaction[];
}

function fmt(val: number) {
  return new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 }).format(val);
}

function parseTransactionLabel(notes: string | null, type: string): string {
  if (!notes) return type === "INWARD" ? "Inward" : "Outward";
  const n = notes.toLowerCase();
  if (n.includes("[inbound]")) return "Inbound Shipment";
  if (n.includes("[stock_count]") || n.includes("stock count")) return "Stock Count";
  if (n.includes("[delivery]") || n.includes("delivery")) return "Delivery";
  if (n.includes("[transfer]") || n.includes("transfer")) return "Transfer";
  if (n.includes("[adjustment]") || n.includes("adjust")) return "Adjustment";
  return type === "INWARD" ? "Inward" : "Outward";
}

export default function ProductDetailPage({ params }: { params: Promise<{ id: string }> }) {
  return (
    <Suspense fallback={<SkeletonList count={5} type="card" />}>
      <ProductDetailScreen params={params} />
    </Suspense>
  );
}

function ProductDetailScreen({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const searchParams = useSearchParams();
  const rawReturnTo = searchParams.get("returnTo");
  const backHref =
    rawReturnTo && rawReturnTo.startsWith("/stock") && !rawReturnTo.startsWith("//")
      ? rawReturnTo
      : "/stock";
  const { data: session } = useSession();
  const { canView, canApprove, canCreate } = usePermissions();
  const { canEdit: canEditCheck } = usePermissions();
  // assembly.approve, matching PUT /api/products/[id]/assembly-level and the Assign modal that
  // also writes this column (plan 1509-assembly-queue…, D4). Not stock.edit.
  const mayAssemblyLevel = canApprove("assembly");
  const mayAddStock = canCreate("inventory_adjustments");
  const [addStockTarget, setAddStockTarget] = useState<AddStockTarget | null>(null);
  const [stockNotice, setStockNotice] = useState<string>("");
  const [levelOpen, setLevelOpen] = useState(false);
  // reorder.edit, matching PUT /api/products/[id]/reorder and the /stock row button — not
  // stock.edit (plan 1509-reorder-inside-purchase-orders, Q13 a).
  const mayReorder = canEditCheck("reorder");
  const [reorderTarget, setReorderTarget] = useState<ReorderTarget | null>(null);
  // Gates the Pricing card (Cost / Selling / MRP) and nothing else on this page.
  const isAdmin = canView("cost_price");
  const canEdit = canEditCheck("stock");
  const canEditSku = canEditCheck("sku_management");
  const [product, setProduct] = useState<ProductDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState("");
  const [editData, setEditData] = useState<Record<string, unknown>>({ name: "", color: "", categoryId: "", sellingPrice: 0, mrp: 0, reorderLevel: 0, reorderQty: 0, reorderVendorId: "", brandId: "", binId: "", hsnCode: "", gstRate: 18 });
  const [forecast, setForecast] = useState<ProductDemandForecast | null>(null);
  const [vendors, setVendors] = useState<Array<{ id: string; name: string; code: string }>>([]);
  const [brands, setBrands] = useState<{ id: string; name: string }[]>([]);
  const [categories, setCategories] = useState<SearchableSelectOption[]>([]);
  const [bins, setBins] = useState<{ id: string; code: string; name: string; location: string }[]>([]);
  const [labelPrintTarget, setLabelPrintTarget] = useState<{
    unitIds?: string[];
    productId?: string;
    heading: string;
  } | null>(null);

  useEffect(() => {
    // GET /api/brands and GET /api/categories both answer active rows only by default — a
    // retired row is not a destination. The product's own brand / category is appended below
    // if it is no longer listed.
    void Promise.all([
      apiTry<{ id: string; name: string }[]>("/api/brands"),
      apiTry<RawCategory[]>("/api/categories"),
      apiTry<{ id: string; code: string; name: string; location: string }[]>("/api/bins"),
    ]).then(([bRes, cRes, binRes]) => {
      if (bRes.data) setBrands(bRes.data);
      else if (bRes.error) log.error("could not load brands", { productId: id, message: bRes.error });
      if (cRes.data) setCategories(flattenCategories(cRes.data));
      else if (cRes.error) log.error("could not load categories", { productId: id, message: cRes.error });
      if (binRes.data) setBins(binRes.data);
      else if (binRes.error) log.error("could not load bins", { productId: id, message: binRes.error });
    });
  }, [id]);

  // Loaded when the form opens rather than with the product: most visits to this page are
  // to read it, and the vendor list is only needed by the one select in the edit form.
  useEffect(() => {
    if (!editing || vendors.length > 0) return;
    apiTry<Array<{ id: string; name: string; code: string }>>("/api/vendors?limit=500").then(
      ({ data }) => { if (data) setVendors(data); }
    );
  }, [editing, vendors.length]);

  useEffect(() => {
    // apiTry, not raw .json(): an expired session answers with the login page's HTML, and the
    // old bare catch turned that into "Product not found" with nothing in the log.
    apiTry<ProductDetail>(`/api/products/${id}`).then(({ data, error }) => {
      if (data) setProduct(data);
      else log.error("could not load product", { productId: id, message: error });
      setLoading(false);
    });
    apiTry<{ items: ProductDemandForecast[] }>(`/api/reorder/forecast?productId=${id}`).then(({ data }) => {
      if (data?.items?.[0]) setForecast(data.items[0]);
    });
  }, [id]);

  if (loading) {
    return (
      <div className="space-y-3">
        <SkeletonList count={5} type="card" />
      </div>
    );
  }

  if (!product) {
    return (
      <div className="text-center py-12">
        <p className="text-slate-500">Product not found</p>
        <Link href={backHref} className="text-blue-600 text-sm mt-2 inline-block">Back to Stock</Link>
      </div>
    );
  }

  const inStockSerials = product.serialItems.filter((s) => s.status === "IN_STOCK");

  // The brand list is active brands only. A product already filed under an inactive brand
  // must still see its own brand in the select, or the control renders blank and the next
  // save would silently move the product. Appended, marked, never hidden.
  const currentBrand = product.brand;
  const brandOptions =
    currentBrand && !brands.some((b) => b.id === currentBrand.id)
      ? [...brands, { id: currentBrand.id, name: `${currentBrand.name} (inactive)` }]
      : brands;

  // Same rule for the category: the picker lists active rows, and a product already filed
  // under an inactive one must still see it, or the control renders blank. Saving with the
  // inactive id still in place succeeds — PUT refuses a category only on CHANGE (D2 / Q9).
  const currentCategory = product.category;
  const categoryOptions =
    currentCategory && !categories.some((c) => c.id === currentCategory.id)
      ? [...categories, { id: currentCategory.id, label: `${currentCategory.name} (inactive)` }]
      : categories;

  function startEdit() {
    setEditData({
      sku: product!.sku || "",
      name: product!.name,
      color: (product as unknown as Record<string, string>).color || "",
      categoryId: product!.categoryId || "",
      sellingPrice: product!.sellingPrice,
      mrp: product!.mrp,
      reorderLevel: product!.reorderLevel,
      reorderQty: product!.reorderQty ?? 0,
      reorderVendorId: product!.reorderVendorId || "",
      brandId: product!.brandId || "",
      binId: product!.binId || "",
      hsnCode: product!.hsnCode || "",
      gstRate: product!.gstRate ?? 18,
      packingType: product!.packingType ?? "SKD",
      cyclesPerBox: product!.cyclesPerBox ?? 1,
    });
    setEditing(true);
  }

  async function handleSave() {
    setSaving(true);
    setActionError("");
    try {
      // Only send non-empty fields. The type-only PATCH branch is gone with the type: this
      // form is reachable only by a stock.edit holder now.
      const payload: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(editData)) {
        if (k === "sku") continue;
        if (v !== "" && v !== undefined) payload[k] = v;
      }
      if (canEditSku) {
        const nextSku = String(editData.sku ?? "").trim();
        if (nextSku && nextSku !== product!.sku) payload.sku = nextSku;
      }
      // reorderVendorId and hsnCode are fields where "" is a CHOICE — clearing the value.
      if (editData.reorderVendorId === "") payload.reorderVendorId = null;
      if (editData.hsnCode === "") payload.hsnCode = null;
      // apiFetch throws with the API's own sentence on a refusal, which is what the old
      // `data.error` branch showed.
      await apiFetch(`/api/products/${id}`, { method: "PUT", json: payload });
      // Always re-fetch full product so serialItems/transactions/tags are intact
      const full = await apiTry<ProductDetail>(`/api/products/${id}`);
      if (full.data) setProduct(full.data);
      else log.warn("product saved but the reload failed", { productId: id, message: full.error });
      setEditing(false);
    } catch (e) {
      const message = e instanceof Error ? e.message : "Save failed";
      log.error("product save failed", { productId: id, message });
      setActionError(message);
    }
    finally { setSaving(false); }
  }

  return (
    <div>
      {actionError && (
        <div className="bg-red-50 border border-red-200 rounded-lg p-2.5 mb-3 text-xs text-red-700">
          {actionError}
          <button onClick={() => setActionError("")} className="ml-2 underline">dismiss</button>
        </div>
      )}

      <div className="flex flex-wrap items-start gap-x-2 gap-y-2 mb-4">
        <Link href={backHref} aria-label="Back to Stock" className="p-2 -ml-2 rounded-lg hover:bg-slate-100 focus-ring shrink-0"><ArrowLeft className="h-5 w-5 text-slate-600" /></Link>
        <div className="flex-1 min-w-[12rem] basis-[calc(100%-3rem)] sm:basis-0 pt-1">
          <h1 className="text-lg font-bold leading-snug text-slate-900 line-clamp-2 break-words" title={product.name}>{product.name}</h1>
          <p className="text-xs text-slate-500 tabular-nums truncate">{product.sku}</p>
        </div>
        <div className="flex items-center gap-2 ml-auto shrink-0">
        {canEdit && (
          <button
            onClick={async () => {
              const newStatus = product.status === "ACTIVE" ? "INACTIVE" : "ACTIVE";
              if (!confirm(`Mark this item as ${newStatus}?`)) return;
              const { error } = await apiTry(`/api/products/${id}`, { method: "PUT", json: { status: newStatus } });
              if (error === null) {
                setProduct({ ...product, status: newStatus });
              } else {
                log.error("status change failed", { productId: id, message: error });
                setActionError(error);
              }
            }}
            className={`flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-medium shrink-0 transition-colors ${
              product.status === "ACTIVE"
                ? "bg-green-100 text-green-700 hover:bg-green-200"
                : "bg-slate-100 text-slate-500 hover:bg-slate-200"
            }`}
          >
            <Power className="h-3 w-3" />
            {product.status === "ACTIVE" ? "Active" : "Inactive"}
          </button>
        )}
        {canEdit && !editing && (
          <button onClick={startEdit} className="p-2 rounded-lg hover:bg-slate-100">
            <Pencil className="h-4 w-4 text-slate-500" />
          </button>
        )}
        <LabelPrintButton product={{
          name: product.name,
          sku: product.sku,
          mrp: product.mrp,
          sellingPrice: product.sellingPrice,
          brand: product.brand?.name,
        }} />
        </div>
      </div>

      {editing && (
        <Card className="mb-4 border-blue-200 bg-blue-50">
          <CardContent className="p-3 space-y-2">
            <p className="text-xs font-semibold text-blue-800 mb-1">Edit Product</p>

            {/* Full edit fields — admins / purchase manager only */}
            {canEdit && (
              <>
                <div>
                  <label className="text-[11px] text-slate-500">
                    SKU {canEditSku ? "(Admin)" : "(Locked — Admin only)"}
                  </label>
                  {canEditSku ? (
                    <Input
                      value={(editData.sku as string) ?? ""}
                      onChange={(e) => setEditData({ ...editData, sku: e.target.value })}
                      className="font-mono"
                    />
                  ) : (
                    <Input
                      value={product.sku}
                      disabled
                      className="font-mono bg-slate-100 text-slate-500 cursor-not-allowed"
                    />
                  )}
                </div>
                <div>
                  <label className="text-[11px] text-slate-500">Name</label>
                  <Input value={editData.name as string} onChange={(e) => setEditData({ ...editData, name: e.target.value })} />
                </div>
                <div>
                  <label className="text-[11px] text-slate-500">Brand</label>
                  <select value={editData.brandId as string} onChange={(e) => setEditData({ ...editData, brandId: e.target.value })}
                    className="w-full rounded-md border border-slate-200 px-2 py-1.5 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-blue-500">
                    <option value="">No brand</option>
                    {brandOptions.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                  </select>
                </div>
                <div>
                  <label className="text-[11px] text-slate-500">Bin / Location</label>
                  <select value={editData.binId as string} onChange={(e) => setEditData({ ...editData, binId: e.target.value })}
                    className="w-full rounded-md border border-slate-200 px-2 py-1.5 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-blue-500">
                    <option value="">No bin</option>
                    {bins.map((b) => <option key={b.id} value={b.id}>{b.code} — {b.name} ({b.location})</option>)}
                  </select>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="text-[11px] text-slate-500">Category</label>
                    {/* Category took over what Size used to say — 20 of the 32 categories ARE
                        wheel sizes, and `Product.size` was never written. The dropdown is
                        unportalled; `Card` sets no overflow, so nothing clips it. */}
                    <SearchableSelect
                      options={categoryOptions}
                      value={(editData.categoryId as string) || null}
                      onChange={(cid) => setEditData({ ...editData, categoryId: cid ?? "" })}
                      placeholder="Search categories"
                      emptyText="No category matches"
                    />
                  </div>
                  <div>
                    <label className="text-[11px] text-slate-500">Color</label>
                    <Input value={editData.color as string} onChange={(e) => setEditData({ ...editData, color: e.target.value })} placeholder="e.g. Red" />
                  </div>
                </div>
                <div className="grid grid-cols-3 gap-2">
                  <div>
                    <label className="text-[11px] text-slate-500">Selling Price</label>
                    <Input type="number" value={editData.sellingPrice as number} onChange={(e) => setEditData({ ...editData, sellingPrice: Number(e.target.value) })} />
                  </div>
                  <div>
                    <label className="text-[11px] text-slate-500">MRP</label>
                    <Input type="number" value={editData.mrp as number} onChange={(e) => setEditData({ ...editData, mrp: Number(e.target.value) })} />
                  </div>
                  <div>
                    <label className="text-[11px] text-slate-500">Reorder Level</label>
                    <Input type="number" value={editData.reorderLevel as number} onChange={(e) => setEditData({ ...editData, reorderLevel: Number(e.target.value) })} />
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="text-[11px] text-slate-500">Reorder Qty</label>
                    <Input type="number" value={editData.reorderQty as number} onChange={(e) => setEditData({ ...editData, reorderQty: Number(e.target.value) })} />
                  </div>
                  <div>
                    <label className="text-[11px] text-slate-500">Reorder Vendor</label>
                    {/* A plain select, matching the Brand and Bin pickers three fields up.
                        The typeahead lives in the /stock sheet, where the person is scanning a
                        list; here they already have the product open. */}
                    <select
                      value={editData.reorderVendorId as string}
                      onChange={(e) => setEditData({ ...editData, reorderVendorId: e.target.value })}
                      className="w-full py-2 rounded-lg border border-slate-300 px-2 text-sm bg-white"
                    >
                      <option value="">No vendor</option>
                      {vendors.map((v) => (
                        <option key={v.id} value={v.id}>{v.name} ({v.code})</option>
                      ))}
                    </select>
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="text-[11px] text-slate-500">Packing / Assembly Type</label>
                    <select
                      value={(editData.packingType as string) || "SKD"}
                      onChange={(e) => {
                        const nextType = e.target.value as "SKD" | "CKD";
                        setEditData({
                          ...editData,
                          packingType: nextType,
                          cyclesPerBox: nextType === "CKD" ? 2 : 1,
                        });
                      }}
                      className="w-full py-2 rounded-lg border border-slate-300 px-2 text-sm bg-white"
                    >
                      <option value="SKD">SKD (Semi Knocked Down)</option>
                      <option value="CKD">CKD (Completely Knocked Down)</option>
                    </select>
                  </div>
                  <div>
                    <label className="text-[11px] text-slate-500">Cycles Per Box</label>
                    <select
                      value={Number(editData.cyclesPerBox ?? 1)}
                      onChange={(e) => setEditData({ ...editData, cyclesPerBox: Number(e.target.value) })}
                      className="w-full py-2 rounded-lg border border-slate-300 px-2 text-sm bg-white"
                    >
                      <option value={1}>1 bicycle per box (2 labels)</option>
                      <option value={2}>2 bicycles per box (4 labels)</option>
                    </select>
                  </div>
                </div>
                <div className="pt-2 border-t border-blue-200/80">
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-[11px] font-semibold text-blue-900">Accountant-Approved HSN & GST Slab</label>
                    <div className="flex gap-1">
                      <button
                        type="button"
                        onClick={() => setEditData({ ...editData, hsnCode: "87120010", gstRate: 12 })}
                        className="px-1.5 py-0.5 rounded bg-white border border-blue-200 text-[10px] font-medium text-blue-700 hover:bg-blue-100"
                      >
                        Bicycle (87120010 · 12%)
                      </button>
                      <button
                        type="button"
                        onClick={() => setEditData({ ...editData, hsnCode: "87116020", gstRate: 5 })}
                        className="px-1.5 py-0.5 rounded bg-white border border-blue-200 text-[10px] font-medium text-blue-700 hover:bg-blue-100"
                      >
                        E-Cycle (87116020 · 5%)
                      </button>
                      <button
                        type="button"
                        onClick={() => setEditData({ ...editData, hsnCode: "87149990", gstRate: 18 })}
                        className="px-1.5 py-0.5 rounded bg-white border border-blue-200 text-[10px] font-medium text-blue-700 hover:bg-blue-100"
                      >
                        Spare/Acc (87149990 · 18%)
                      </button>
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="text-[11px] text-slate-500">HSN Code (4–8 digits)</label>
                      <Input
                        value={(editData.hsnCode as string) ?? ""}
                        onChange={(e) => setEditData({ ...editData, hsnCode: e.target.value.replace(/\D/g, "").slice(0, 8) })}
                        placeholder="e.g. 87120010"
                        className="font-mono tabular-nums"
                      />
                    </div>
                    <div>
                      <label className="text-[11px] text-slate-500">Approved GST Slab</label>
                      <select
                        value={String(editData.gstRate ?? 18)}
                        onChange={(e) => setEditData({ ...editData, gstRate: Number(e.target.value) })}
                        className="w-full py-2 rounded-lg border border-slate-300 px-2 text-sm bg-white tabular-nums"
                      >
                        <option value="0">0% (Exempt)</option>
                        <option value="5">5% (E-Cycle / EV Slab)</option>
                        <option value="12">12% (Standard Bicycle Slab)</option>
                        <option value="18">18% (Spares / Accessories / Service)</option>
                        <option value="28">28% (Luxury / Special)</option>
                      </select>
                    </div>
                  </div>
                </div>
              </>
            )}

            <div className="flex gap-2">
              <Button size="sm" onClick={handleSave} disabled={saving} className="flex-1 bg-blue-600 hover:bg-blue-700">
                <Save className="h-3.5 w-3.5 mr-1" />{saving ? "Saving..." : "Save"}
              </Button>
              <Button size="sm" variant="outline" onClick={() => setEditing(false)} className="flex-1">
                <X className="h-3.5 w-3.5 mr-1" />Cancel
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Identity badges */}
      {/* Brand, then category in the same violet chip /stock uses for it, so the list and the
          detail agree on what a category looks like. The size badge that used to sit here is
          gone with `Product.size` (plan 0909-stock-screens-size-category-and-sidebar, D1). */}
      {(product.brand || product.category || product.condition !== "NEW") && (
        <div className="flex flex-wrap items-center gap-2 mb-3">
          {product.brand && <Badge variant="default" className="font-semibold">{product.brand.name}</Badge>}
          {product.category && (
            <span className="rounded-full bg-violet-50 px-1.5 py-0.5 text-[11px] font-medium text-violet-700">
              {product.category.name}
            </span>
          )}
          {product.condition !== "NEW" && <Badge variant="warning">{product.condition.replace("_", " ")}</Badge>}
        </div>
      )}

      {/* Assembly level (plan 1509-assembly-queue…, E3 / R8). Always shown, "Not set" included:
          on the details page the absence is itself the fact — it means the next Assign on
          /assembly will ask. The edit opens the same sheet as the /stock row button. */}
      <Card className="mb-3">
        <CardContent className="p-3 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            <Wrench className={`h-4 w-4 shrink-0 ${product.assemblyLevel ? "text-slate-500" : "text-amber-500"}`} />
            <div className="min-w-0">
              <p className="text-[11px] text-slate-500">Assembly level</p>
              <p className={`text-sm font-medium ${product.assemblyLevel ? "text-slate-900" : "text-amber-700"}`}>
                {assemblyLevelLabel(product.assemblyLevel)}
              </p>
            </div>
          </div>
          {mayAssemblyLevel && (
            <button
              type="button"
              onClick={() => setLevelOpen(true)}
              className="min-h-[44px] px-3 inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white text-xs font-medium text-slate-700 hover:bg-slate-50 focus-ring shrink-0"
            >
              <Pencil className="h-3.5 w-3.5" /> {product.assemblyLevel ? "Change" : "Set"}
            </button>
          )}
        </CardContent>
      </Card>

      <AssemblyLevelSheet
        open={levelOpen}
        product={{ id: product.id, name: product.name, sku: product.sku, assemblyLevel: product.assemblyLevel ?? null }}
        onClose={() => setLevelOpen(false)}
        onSaved={(updated) => {
          log.info("assembly level changed from details", { productId: updated.id, level: updated.assemblyLevel });
          setProduct((prev) => (prev ? { ...prev, assemblyLevel: updated.assemblyLevel } : prev));
        }}
      />

      {/* Packing / Carton configuration — independent from Assembly level */}
      {(() => {
        const packing = resolveProductPacking({
          packingType: product.packingType,
          cyclesPerBox: product.cyclesPerBox,
          name: product.name,
          sku: product.sku,
          brandName: product.brand?.name,
        });
        return (
          <Card className="mb-3">
            <CardContent className="p-3 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-[11px] text-slate-500">Packing &amp; Box Rule</p>
                <div className="flex flex-wrap items-center gap-1.5 mt-0.5">
                  <Badge variant={packing.packingType === "CKD" ? "info" : "default"}>
                    {packing.packingType}
                  </Badge>
                  <Badge variant={packing.cyclesPerBox === 2 ? "warning" : "default"}>
                    {packing.cyclesPerBox} cycle{packing.cyclesPerBox === 1 ? "" : "s"}/box · {packing.labelsPerBox} labels/box
                  </Badge>
                  {packing.isSpecialPacking && (
                    <Badge variant="warning">Special Carton Override</Badge>
                  )}
                </div>
                <p className="text-[11px] text-slate-500 mt-1">{packing.ruleDescription}</p>
              </div>
              {canEdit && !editing && (
                <button
                  type="button"
                  onClick={startEdit}
                  className="min-h-[40px] px-3 inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white text-xs font-medium text-slate-700 hover:bg-slate-50 shrink-0"
                >
                  <Pencil className="h-3.5 w-3.5" /> Edit
                </button>
              )}
            </CardContent>
          </Card>
        );
      })()}

      {/* Stock + Location combined card (most important info first) */}
      <Card className="mb-3">
        <CardContent className="p-4">
          <div className="grid grid-cols-3 gap-4 text-center mb-3">
            <div>
              <p className={`text-2xl font-bold tabular-nums ${
                product.currentStock <= 0 ? "text-red-600" :
                isLowStock(product) ? "text-amber-600" : "text-green-600"
              }`}>{product.currentStock}</p>
              <p className="text-xs text-slate-500">On Hand</p>
              <div className="mt-1">
                {product.currentStock <= 0 ? (
                  <Badge variant="danger" className="text-[10px]">Out of stock</Badge>
                ) : isLowStock(product) ? (
                  <Badge variant="warning" className="text-[10px]">Low stock</Badge>
                ) : (
                  <Badge variant="success" className="text-[10px]">In stock</Badge>
                )}
              </div>
              {product.reservedStock > 0 && (
                <p className="text-[11px] text-orange-600 mt-1 tabular-nums">{product.currentStock - product.reservedStock} avail · {product.reservedStock} reserved</p>
              )}
            </div>
            <div>
              <p className="text-2xl font-bold text-yellow-600 tabular-nums">{product.reorderLevel}</p>
              <p className="text-xs text-slate-500">Reorder Level</p>
            </div>
            <div>
              <p className="text-2xl font-bold text-slate-400 tabular-nums">{product.maxStock}</p>
              <p className="text-xs text-slate-500">Max Stock</p>
            </div>
          </div>
          {product.bin ? (
            <div className="flex items-center justify-between gap-2 pt-3 border-t border-slate-100">
              <div className="flex items-center gap-2 min-w-0">
                <MapPin className="h-4 w-4 text-blue-500 shrink-0" />
                <div className="min-w-0">
                  <p className="text-sm font-medium text-slate-900 truncate">
                    <span className="font-mono">{product.bin.code}</span> — {product.bin.name}
                  </p>
                  <p className="text-xs text-slate-500 truncate">{product.bin.location}</p>
                </div>
              </div>
              {mayAddStock && product.status === "ACTIVE" && (
                <button
                  type="button"
                  onClick={() => setAddStockTarget({ id: product.id, name: product.name, sku: product.sku })}
                  className="min-h-[40px] px-3 inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-800 shrink-0 cursor-pointer"
                >
                  <PackagePlus className="h-3.5 w-3.5 text-emerald-600" />
                  <span>Adjust stock</span>
                </button>
              )}
            </div>
          ) : (
            <div className="flex items-center justify-between gap-2 pt-3 border-t border-slate-100">
              <div className="flex items-center gap-2 min-w-0">
                <MapPin className="h-4 w-4 text-slate-300 shrink-0" />
                <p className="text-xs text-slate-400">No bin assigned</p>
              </div>
              {mayAddStock && product.status === "ACTIVE" && (
                <button
                  type="button"
                  onClick={() => setAddStockTarget({ id: product.id, name: product.name, sku: product.sku })}
                  className="min-h-[40px] px-3 inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-800 shrink-0 cursor-pointer"
                >
                  <PackagePlus className="h-3.5 w-3.5 text-emerald-600" />
                  <span>Adjust stock</span>
                </button>
              )}
            </div>
          )}
          {stockNotice && (
            <p className="mt-2.5 rounded-lg bg-emerald-50 border border-emerald-200 px-3 py-2 text-xs font-medium text-emerald-800">
              {stockNotice}
            </p>
          )}
        </CardContent>
      </Card>

      <AddStockSheet
        open={addStockTarget !== null}
        product={addStockTarget}
        onClose={() => setAddStockTarget(null)}
        onAdded={(done: AddStockDone) => {
          const isReduce = done.mode === "reduce";
          const changed = isReduce ? (done.reduced ?? Math.abs(done.delta ?? 0)) : done.added;
          setProduct((prev) => (prev ? { ...prev, currentStock: done.newStock } : prev));
          setStockNotice(
            isReduce
              ? `Reduced ${changed} unit(s) — now ${done.newStock} in stock (bin ${done.binCode})`
              : `Added ${changed} unit(s) — now ${done.newStock} in stock (bin ${done.binCode})`
          );
        }}
      />

      {/* Reorder (plan 1509-reorder-inside-purchase-orders, R1 / Q13 a). When the stock is at or
          below this level, the product is offered by "Add reorder items" on a New Purchase
          Order for its reorder vendor, at this quantity. Set here or from the /stock row —
          both open the same sheet. The Edit form above keeps its three fields as well. */}
      <Card className="mb-3">
        <CardContent className="p-3">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 min-w-0">
              <RefreshCw className={`h-4 w-4 shrink-0 ${product.reorderLevel > 0 ? "text-slate-500" : "text-amber-500"}`} />
              <p className="text-sm font-medium text-slate-900">Reorder</p>
              {product.reorderLevel > 0 && (
                <Badge variant={isLowStock(product) ? "warning" : "success"} className="text-[10px]">
                  {isLowStock(product) ? "At or below level" : "OK"}
                </Badge>
              )}
            </div>
            {mayReorder && (
              <button
                type="button"
                onClick={() =>
                  setReorderTarget({
                    id: product.id,
                    name: product.name,
                    sku: product.sku,
                    currentStock: product.currentStock,
                    reorderLevel: product.reorderLevel,
                    reorderQty: product.reorderQty,
                    reorderVendorId: product.reorderVendorId,
                  })
                }
                className="min-h-[44px] px-3 inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white text-xs font-medium text-slate-700 hover:bg-slate-50 focus-ring shrink-0"
              >
                <Pencil className="h-3.5 w-3.5" /> {product.reorderLevel > 0 ? "Change" : "Set"}
              </button>
            )}
          </div>
          <div className="grid grid-cols-3 gap-2 mt-2 text-center">
            <div>
              <p className="text-[11px] text-slate-500">Level</p>
              <p className={`text-sm font-semibold tabular-nums ${product.reorderLevel > 0 ? "text-slate-900" : "text-slate-400"}`}>
                {product.reorderLevel > 0 ? product.reorderLevel : "Not set"}
              </p>
            </div>
            <div>
              <p className="text-[11px] text-slate-500">Reorder qty</p>
              <p className={`text-sm font-semibold tabular-nums ${product.reorderQty > 0 ? "text-slate-900" : "text-slate-400"}`}>
                {product.reorderQty > 0 ? product.reorderQty : "Not set"}
              </p>
            </div>
            <div className="min-w-0">
              <p className="text-[11px] text-slate-500">Vendor</p>
              <p className={`text-sm font-semibold truncate ${product.reorderVendor ? "text-slate-900" : "text-slate-400"}`}>
                {product.reorderVendor?.name ?? "Not set"}
              </p>
            </div>
          </div>

          {forecast && (
            <div className="mt-3 pt-2.5 border-t border-slate-100">
              <div className="flex items-center justify-between mb-1.5">
                <p className="text-xs font-semibold text-slate-700 flex items-center gap-1">
                  <TrendingUp className="h-3.5 w-3.5 text-blue-600" />
                  Demand Forecast & Velocity ({forecast.sourceWindow.from30d} → {forecast.sourceWindow.asOf})
                </p>
                <Badge variant="info" className="text-[10px]">Advisory Forecast</Badge>
              </div>
              <div className="grid grid-cols-4 gap-2 text-center bg-slate-50 rounded-lg p-2 tabular-nums">
                <div>
                  <p className="text-[10px] text-slate-500">Observed (30d/90d)</p>
                  <p className="text-xs font-bold text-slate-900">
                    {forecast.observed.outwardUnits30d} / {forecast.observed.outwardUnits90d}
                  </p>
                </div>
                <div>
                  <p className="text-[10px] text-slate-500">Lead Time ({forecast.leadDays}d)</p>
                  <p className="text-xs font-bold text-slate-900">
                    {forecast.forecast.leadTimeDemandUnits} u
                  </p>
                </div>
                <div>
                  <p className="text-[10px] text-slate-500">30d Projected</p>
                  <p className="text-xs font-bold text-blue-700">
                    ~{forecast.forecast.projected30dDemandUnits} u
                  </p>
                </div>
                <div>
                  <p className="text-[10px] text-slate-500">Suggested Order</p>
                  <p className="text-xs font-bold text-emerald-700">
                    {forecast.forecast.suggestedOrderQty} u
                  </p>
                </div>
              </div>
              {forecast.forecast.missingHistoryNote && (
                <p className="text-[11px] text-amber-700 mt-1.5">
                  Note: {forecast.forecast.missingHistoryNote}
                </p>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Approved HSN & Tax Classification Card (INV-085) — visible to all staff without inventing rates */}
      <Card className="mb-3">
        <CardContent className="p-3 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            <FileText className={`h-4 w-4 shrink-0 ${product.hsnCode ? "text-emerald-600" : "text-amber-500"}`} />
            <div className="min-w-0">
              <p className="text-[11px] text-slate-500">Tax & HSN Classification</p>
              <div className="flex items-center gap-2 mt-0.5 flex-wrap">
                <span className={`text-sm font-mono font-semibold tabular-nums ${product.hsnCode ? "text-slate-900" : "text-amber-700"}`}>
                  HSN: {product.hsnCode || "Unassigned (Accountant review needed)"}
                </span>
                <Badge variant={product.hsnCode ? "success" : "warning"} className="text-[10px] tabular-nums">
                  GST Slab: {product.gstRate}%
                </Badge>
              </div>
            </div>
          </div>
          {canEdit && !editing && (
            <button
              type="button"
              onClick={startEdit}
              className="min-h-[38px] px-3 inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white text-xs font-medium text-slate-700 hover:bg-slate-50 focus-ring shrink-0"
            >
              <Pencil className="h-3.5 w-3.5" /> Edit HSN / Tax
            </button>
          )}
        </CardContent>
      </Card>

      <ReorderSheet
        open={reorderTarget !== null}
        product={reorderTarget}
        onClose={() => setReorderTarget(null)}
        onSaved={(updated) => {
          log.info("reorder settings changed from details", {
            productId: updated.id,
            level: updated.reorderLevel,
            qty: updated.reorderQty,
          });
          setProduct((prev) =>
            prev
              ? {
                  ...prev,
                  reorderLevel: updated.reorderLevel,
                  reorderQty: updated.reorderQty,
                  reorderVendorId: updated.reorderVendorId,
                  reorderVendor: updated.reorderVendor ?? null,
                }
              : prev
          );
        }}
      />

      {isAdmin && (
        <Card className="mb-3">
          <CardHeader><CardTitle className="flex items-center gap-1.5"><IndianRupee className="h-3.5 w-3.5" /> Pricing</CardTitle></CardHeader>
          <CardContent>
            <div className="grid grid-cols-3 gap-3 text-sm">
              <div><p className="text-slate-500">Cost</p><p className={`font-semibold tabular-nums ${product.costPrice === 0 ? "text-amber-600" : "text-slate-900"}`}>{fmt(product.costPrice)}</p>{product.costPrice === 0 && <p className="text-[11px] text-amber-600 mt-0.5">COGS will be inaccurate</p>}</div>
              <div><p className="text-slate-500">Selling</p><p className="font-semibold tabular-nums text-slate-900">{fmt(product.sellingPrice)}</p></div>
              <div><p className="text-slate-500">MRP</p><p className="font-semibold tabular-nums text-slate-900">{fmt(product.mrp)}</p></div>
            </div>
            <div className="mt-2 text-xs text-slate-500 tabular-nums">
              GST: {product.gstRate}% {product.hsnCode && `| HSN: ${product.hsnCode}`}
            </div>
          </CardContent>
        </Card>
      )}

      {product.serialItems.length > 0 && (
        <Card className="mb-3">
          <CardHeader>
            <div className="flex items-center justify-between">
              <CardTitle className="flex items-center gap-1.5"><QrCode className="h-3.5 w-3.5" /> Serial Items ({product.serialItems.length})</CardTitle>
              <Link href={`/stock/${product.id}/serials`}><Button variant="ghost" size="sm">View All</Button></Link>
            </div>
          </CardHeader>
          <CardContent>
            {product.serialItems.slice(0, 5).map((s) => (
              <div key={s.id} className="flex items-center justify-between gap-2 py-2 border-b border-slate-100 last:border-0">
                <div className="min-w-0">
                  <p className="text-sm font-mono font-medium tabular-nums truncate">{s.serialCode}</p>
                  <p className="text-xs text-slate-500 tabular-nums">{s.bin?.code || "No bin"} | {s.condition}</p>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  {s.status === "IN_STOCK" && (
                    <button
                      type="button"
                      onClick={() =>
                        setLabelPrintTarget({
                          unitIds: [s.id],
                          heading: `${s.serialCode} · ${product.name}`,
                        })
                      }
                      className="min-h-[30px] px-2.5 rounded-lg border border-slate-200 bg-slate-50 hover:border-[#185ad8] hover:text-[#185ad8] text-[11px] font-bold text-slate-700 inline-flex items-center gap-1 cursor-pointer transition-colors"
                    >
                      <Printer className="h-3 w-3" aria-hidden="true" />
                      <span>Print</span>
                    </button>
                  )}
                  <Badge variant={s.status === "IN_STOCK" ? "success" : s.status === "SOLD" ? "info" : "warning"}>
                    {s.status.replace("_", " ")}
                  </Badge>
                </div>
              </div>
            ))}
            {inStockSerials.length > 0 && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="w-full mt-3"
                onClick={() =>
                  setLabelPrintTarget({
                    productId: product.id,
                    heading: `${product.sku} · ${product.name}`,
                  })
                }
              >
                <Printer className="h-3.5 w-3.5 mr-1.5" />
                Print Cycle Labels ({inStockSerials.length})
              </Button>
            )}
          </CardContent>
        </Card>
      )}

      {product.tags.length > 0 && (
        <Card className="mb-3">
          <CardHeader><CardTitle className="flex items-center gap-1.5"><Tag className="h-3.5 w-3.5" /> Tags</CardTitle></CardHeader>
          <CardContent>
            <div className="flex flex-wrap gap-1.5">
              {product.tags.map((tag) => (<Badge key={tag} variant="info">{tag}</Badge>))}
            </div>
          </CardContent>
        </Card>
      )}

      <Card className="mb-3">
        <CardHeader><CardTitle>Recent Transactions</CardTitle></CardHeader>
        <CardContent>
          {product.transactions.length === 0 ? (
            <p className="text-sm text-slate-400 text-center py-4">No transactions yet</p>
          ) : (
            product.transactions.slice(0, 5).map((t) => (
              <TransactionItem
                key={t.id}
                direction={t.type === "INWARD" ? "in" : "out"}
                productName={product.name}
                sku={product.sku}
                quantity={t.quantity}
                time={formatDateTime(t.createdAt)}
                reference={t.referenceNo || undefined}
                label={parseTransactionLabel(t.notes, t.type)}
              />
            ))
          )}
        </CardContent>
      </Card>

      {labelPrintTarget && (
        <UnitLabelSheet
          unitIds={labelPrintTarget.unitIds}
          productId={labelPrintTarget.productId}
          heading={labelPrintTarget.heading}
          onClose={() => setLabelPrintTarget(null)}
        />
      )}
    </div>
  );
}

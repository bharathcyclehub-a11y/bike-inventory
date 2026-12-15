"use client";

import { use, useCallback, useEffect, useState } from "react";
import Link from "next/link";
import {
  Award,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  FileText,
  Globe,
  IndianRupee,
  Package,
  Pencil,
  Plus,
  QrCode,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import { WorkbenchHeader } from "@/components/ui/workbench";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SkeletonList } from "@/components/ui/skeleton";
import { apiTry } from "@/lib/api-client";
import { CATEGORY_SPEC_TEMPLATES, type CategorySpecType } from "@/lib/products/brand-enrichment";
import { assemblyLevelLabel, type AssemblyLevelValue } from "@/lib/assembly-level";
import { resolveProductPacking, type PackingAssemblyType, type CyclesPerBox } from "@/lib/packing";

interface ManualItem {
  title: string;
  url: string;
  verifiedAt?: string;
}

interface CertItem {
  name: string;
  issuer: string;
  url: string;
  verifiedAt?: string;
}

interface ComponentWarranty {
  component: string;
  months: number;
  terms: string;
}

interface SourceUrl {
  label: string;
  url: string;
  fetchedAt?: string;
}

interface EnrichmentReview {
  id: string;
  status: string;
  matchConfidence: string;
  proposedData: Record<string, unknown>;
  sourceUrls: SourceUrl[];
  conflictNotes: string | null;
  createdAt: string;
}

interface ProductMasterResponse {
  product: {
    id: string;
    sku: string;
    name: string;
    description: string | null;
    color: string | null;
    modelNumber: string | null;
    partNumber: string | null;
    sizeLabel: string | null;
    variantGroup: string | null;
    imageUrls: string[];
    mrp: number;
    sellingPrice: number;
    costPrice?: number;
    marginPercent?: number;
    gstRate: number;
    hsnCode: string | null;
    currentStock: number;
    publicQrToken: string | null;
    publicQrEnabled: boolean;
    assemblyLevel: AssemblyLevelValue | null;
    packingType?: PackingAssemblyType;
    cyclesPerBox?: number;
    brand: { id: string; name: string } | null;
    category: { id: string; name: string } | null;
    catalogProfile: {
      categorySpecType: string | null;
      specifications: Record<string, string>;
      compatibility: string[];
      manuals: ManualItem[];
      certificates: CertItem[];
      warrantyTerms: string | null;
      warrantyMonths: number | null;
      componentWarranties: ComponentWarranty[];
      sourceUrls: SourceUrl[];
      verifiedAt: string | null;
      enrichmentStatus: string;
      lastEnrichedAt: string | null;
      lastEnrichError: string | null;
    } | null;
    enrichmentReviews: EnrichmentReview[];
  };
  variants: Array<{
    id: string;
    sku: string;
    name: string;
    color: string | null;
    sizeLabel: string | null;
    mrp: number;
    sellingPrice: number;
  }>;
  supplierInvoices?: Array<{
    id: string;
    quantity: number;
    rate: number;
    amount: number;
    shipment: {
      id: string;
      shipmentNo: string;
      billNo: string;
      billDate: string;
      vendor: { name: string } | null;
    };
  }>;
  permissions: {
    canEditCatalog: boolean;
    canApproveCatalog: boolean;
    canCostPrice: boolean;
    canBills: boolean;
  };
}

export default function ProductMasterDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const [data, setData] = useState<ProductMasterResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [enriching, setEnriching] = useState(false);
  const [sourceUrlInput, setSourceUrlInput] = useState("");
  const [copiedQr, setCopiedQr] = useState(false);

  // Editable draft state
  const [modelNumber, setModelNumber] = useState("");
  const [partNumber, setPartNumber] = useState("");
  const [sizeLabel, setSizeLabel] = useState("");
  const [variantGroup, setVariantGroup] = useState("");
  const [packingType, setPackingType] = useState<PackingAssemblyType>("SKD");
  const [cyclesPerBox, setCyclesPerBox] = useState<CyclesPerBox>(1);
  const [description, setDescription] = useState("");
  const [categorySpecType, setCategorySpecType] = useState<CategorySpecType>("BICYCLE");
  const [specs, setSpecs] = useState<Array<{ key: string; value: string }>>([]);
  const [compatibility, setCompatibility] = useState("");
  const [warrantyMonths, setWarrantyMonths] = useState<string>("");
  const [warrantyTerms, setWarrantyTerms] = useState("");
  const [componentWarranties, setComponentWarranties] = useState<ComponentWarranty[]>([]);
  const [manuals, setManuals] = useState<ManualItem[]>([]);
  const [certificates, setCertificates] = useState<CertItem[]>([]);

  const load = useCallback(async () => {
    setLoading(true);
    const res = await apiTry<ProductMasterResponse>(`/api/catalog/products/${encodeURIComponent(id)}`);
    if (res.error || !res.data) {
      setError(res.error || "Product not found");
    } else {
      setData(res.data);
      setError("");
    }
    setLoading(false);
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  function openEdit() {
    if (!data) return;
    const p = data.product;
    const prof = p.catalogProfile;
    setModelNumber(p.modelNumber ?? "");
    setPartNumber(p.partNumber ?? "");
    setSizeLabel(p.sizeLabel ?? "");
    setVariantGroup(p.variantGroup ?? "");
    const resolved = resolveProductPacking({
      packingType: p.packingType,
      cyclesPerBox: p.cyclesPerBox,
      name: p.name,
      sku: p.sku,
      brandName: p.brand?.name,
    });
    setPackingType(resolved.packingType);
    setCyclesPerBox(resolved.cyclesPerBox);
    setDescription(p.description ?? "");
    const specType = (prof?.categorySpecType as CategorySpecType) || "BICYCLE";
    setCategorySpecType(specType);

    const existingSpecs = prof?.specifications ?? {};
    const templateKeys = CATEGORY_SPEC_TEMPLATES[specType] ?? [];
    const mergedKeys = new Set([...Object.keys(existingSpecs), ...templateKeys]);
    setSpecs([...mergedKeys].map((k) => ({ key: k, value: existingSpecs[k] ?? "" })));
    setCompatibility((prof?.compatibility ?? []).join(", "));
    setWarrantyMonths(prof?.warrantyMonths != null ? String(prof.warrantyMonths) : "");
    setWarrantyTerms(prof?.warrantyTerms ?? "");
    setComponentWarranties(prof?.componentWarranties ?? []);
    setManuals(prof?.manuals ?? []);
    setCertificates(prof?.certificates ?? []);
    setEditing(true);
  }

  async function saveEdit() {
    setSaving(true);
    const specsRecord: Record<string, string> = {};
    for (const row of specs) {
      if (row.key.trim() && row.value.trim()) {
        specsRecord[row.key.trim()] = row.value.trim();
      }
    }
    const { error: err } = await apiTry(`/api/catalog/products/${encodeURIComponent(id)}`, {
      method: "PUT",
      json: {
        modelNumber: modelNumber.trim() || null,
        partNumber: partNumber.trim() || null,
        sizeLabel: sizeLabel.trim() || null,
        variantGroup: variantGroup.trim() || null,
        packingType,
        cyclesPerBox,
        description: description.trim() || null,
        categorySpecType,
        specifications: specsRecord,
        compatibility: compatibility
          .split(",")
          .map((c) => c.trim())
          .filter(Boolean),
        warrantyMonths: warrantyMonths.trim() ? Number.parseInt(warrantyMonths, 10) : null,
        warrantyTerms: warrantyTerms.trim() || null,
        componentWarranties: componentWarranties.filter((c) => c.component.trim()),
        manuals: manuals.filter((m) => m.title.trim() && m.url.trim()),
        certificates: certificates.filter((c) => c.name.trim()),
      },
    });
    setSaving(false);
    if (err) {
      setError(err);
      return;
    }
    setEditing(false);
    await load();
  }

  async function handleQrAction(action: "ENSURE_TOKEN" | "ROTATE_TOKEN" | "REVOKE_TOKEN", enable?: boolean) {
    const { error: err } = await apiTry(`/api/catalog/products/${encodeURIComponent(id)}`, {
      method: "PUT",
      json: {
        qrAction: action,
        ...(enable !== undefined ? { publicQrEnabled: enable } : {}),
      },
    });
    if (err) setError(err);
    else await load();
  }

  async function triggerEnrich() {
    setEnriching(true);
    setError("");
    const { error: err } = await apiTry("/api/catalog/products/enrich", {
      method: "POST",
      json: {
        productIds: [id],
        ...(sourceUrlInput.trim() ? { sourceUrl: sourceUrlInput.trim() } : {}),
      },
    });
    setEnriching(false);
    if (err) setError(err);
    else {
      setTimeout(() => void load(), 1500);
    }
  }

  async function handleReviewDecision(reviewId: string, decision: "APPROVE" | "REJECT") {
    const { error: err } = await apiTry(`/api/catalog/reviews/${encodeURIComponent(reviewId)}`, {
      method: "POST",
      json: { decision },
    });
    if (err) setError(err);
    else await load();
  }

  if (loading) {
    return (
      <div className="max-w-4xl mx-auto space-y-3">
        <SkeletonList count={5} type="card" />
      </div>
    );
  }

  if (!data) {
    return (
      <div className="max-w-4xl mx-auto py-12 text-center space-y-2">
        <p className="text-sm text-slate-600">{error || "Product not found"}</p>
        <Link href="/products" className="text-xs font-semibold text-[#185ad8] hover:underline">
          Back to Product Master
        </Link>
      </div>
    );
  }

  const { product, variants, supplierInvoices, permissions } = data;
  const prof = product.catalogProfile;
  const pendingReview = product.enrichmentReviews[0] ?? null;
  const publicUrl =
    typeof window !== "undefined" && product.publicQrToken
      ? `${window.location.origin}/p/${product.publicQrToken}`
      : product.publicQrToken
        ? `/p/${product.publicQrToken}`
        : null;

  return (
    <div className="space-y-4 pb-12 max-w-4xl mx-auto">
      <WorkbenchHeader
        eyebrow="Product Master"
        title={product.name}
        subtitle={`SKU ${product.sku}${product.brand ? ` · ${product.brand.name}` : ""}${product.category ? ` · ${product.category.name}` : ""}`}
        backHref="/products"
        backLabel="Catalogue"
        actions={
          <div className="flex items-center gap-2">
            {permissions.canEditCatalog && (
              <div className="flex flex-wrap items-center gap-1.5">
                <Input
                  value={sourceUrlInput}
                  onChange={(e) => setSourceUrlInput(e.target.value)}
                  placeholder="Official URL (optional)"
                  className="h-8 w-40 sm:w-48 text-xs bg-white"
                />
                <Button size="sm" variant="outline" disabled={enriching} onClick={() => void triggerEnrich()}>
                  <RefreshCw className={`h-3.5 w-3.5 mr-1 ${enriching ? "animate-spin" : ""}`} />
                  Refresh Brand Info
                </Button>
              </div>
            )}
            {permissions.canEditCatalog && !editing && (
              <Button size="sm" onClick={openEdit} className="bg-[#185ad8] hover:bg-[#1047b3] text-white">
                <Pencil className="h-3.5 w-3.5 mr-1" /> Edit Master
              </Button>
            )}
          </div>
        }
      />

      {error && (
        <div className="rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700">
          {error}
        </div>
      )}

      {prof?.enrichmentStatus === "FAILED" && prof.lastEnrichError && !pendingReview && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-800">
          <strong>Last brand retrieval note:</strong> {prof.lastEnrichError}
        </div>
      )}

      {/* Pending AI Enrichment Review Banner (Never auto-published) */}
      {pendingReview && (
        <Card className="border-amber-300 bg-amber-50">
          <CardContent className="p-4 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <ShieldAlert className="h-4 w-4 text-amber-700" />
                <p className="text-xs font-bold text-amber-900">
                  Official Brand Enrichment Pending Verification ({pendingReview.matchConfidence} confidence)
                </p>
              </div>
              {permissions.canApproveCatalog && (
                <div className="flex items-center gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => void handleReviewDecision(pendingReview.id, "REJECT")}
                  >
                    Reject
                  </Button>
                  <Button
                    size="sm"
                    className="bg-emerald-600 hover:bg-emerald-700 text-white"
                    onClick={() => void handleReviewDecision(pendingReview.id, "APPROVE")}
                  >
                    <CheckCircle2 className="h-3.5 w-3.5 mr-1" /> Approve &amp; Publish
                  </Button>
                </div>
              )}
            </div>
            {pendingReview.conflictNotes && (
              <p className="text-xs text-amber-900">Notes: {pendingReview.conflictNotes}</p>
            )}
            <pre className="max-h-40 overflow-auto rounded-lg bg-white/80 border border-amber-200 p-2 text-[11px] font-mono text-slate-800">
              {JSON.stringify(pendingReview.proposedData, null, 2)}
            </pre>
          </CardContent>
        </Card>
      )}

      {/* Edit Form */}
      {editing && (
        <Card className="border-blue-200 bg-blue-50/60">
          <CardContent className="p-4 space-y-3">
            <div className="flex items-center justify-between">
              <p className="text-sm font-bold text-blue-950">Edit Product Master Content</p>
              <p className="text-[11px] text-blue-800">Manual edits are protected from future AI overwrites.</p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
              <div>
                <label className="text-[11px] text-slate-600">Category Spec Type</label>
                <select
                  value={categorySpecType}
                  onChange={(e) => setCategorySpecType(e.target.value as CategorySpecType)}
                  className="w-full h-9 rounded-lg border border-slate-300 bg-white px-2 text-xs"
                >
                  {Object.keys(CATEGORY_SPEC_TEMPLATES).map((k) => (
                    <option key={k} value={k}>
                      {k}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="text-[11px] text-slate-600">Model Number</label>
                <Input value={modelNumber} onChange={(e) => setModelNumber(e.target.value)} />
              </div>
              <div>
                <label className="text-[11px] text-slate-600">Part Number</label>
                <Input value={partNumber} onChange={(e) => setPartNumber(e.target.value)} />
              </div>
              <div>
                <label className="text-[11px] text-slate-600">Size / Variant Group</label>
                <div className="grid grid-cols-2 gap-1">
                  <Input placeholder="Size" value={sizeLabel} onChange={(e) => setSizeLabel(e.target.value)} />
                  <Input placeholder="Family" value={variantGroup} onChange={(e) => setVariantGroup(e.target.value)} />
                </div>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <div>
                <label className="text-[11px] text-slate-600">Packing / Assembly Type (SKD / CKD)</label>
                <select
                  value={packingType}
                  onChange={(e) => {
                    const nextType = e.target.value as PackingAssemblyType;
                    setPackingType(nextType);
                    setCyclesPerBox(nextType === "CKD" ? 2 : 1);
                  }}
                  className="w-full h-9 rounded-lg border border-slate-300 bg-white px-2 text-xs"
                >
                  <option value="SKD">SKD (Semi Knocked Down — default 1/box)</option>
                  <option value="CKD">CKD (Completely Knocked Down — default 2/box)</option>
                </select>
              </div>
              <div>
                <label className="text-[11px] text-slate-600">Cycles Per Box</label>
                <select
                  value={cyclesPerBox}
                  onChange={(e) => setCyclesPerBox(Number(e.target.value) === 2 ? 2 : 1)}
                  className="w-full h-9 rounded-lg border border-slate-300 bg-white px-2 text-xs"
                >
                  <option value={1}>1 bicycle per box (2 labels)</option>
                  <option value={2}>2 bicycles per box (4 labels — CKD / Special SKD)</option>
                </select>
              </div>
            </div>

            <div>
              <label className="text-[11px] text-slate-600">Description</label>
              <textarea
                rows={2}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                className="w-full rounded-lg border border-slate-300 bg-white p-2 text-xs"
              />
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <p className="text-[11px] font-bold uppercase text-slate-600">Specifications</p>
                <button
                  type="button"
                  onClick={() => setSpecs((prev) => [...prev, { key: "", value: "" }])}
                  className="text-xs font-semibold text-blue-700 inline-flex items-center gap-1"
                >
                  <Plus className="h-3 w-3" /> Add Spec
                </button>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                {specs.map((row, idx) => (
                  <div key={idx} className="flex items-center gap-1">
                    <Input
                      placeholder="Key"
                      value={row.key}
                      onChange={(e) =>
                        setSpecs((prev) => prev.map((r, i) => (i === idx ? { ...r, key: e.target.value } : r)))
                      }
                      className="text-xs"
                    />
                    <Input
                      placeholder="Value"
                      value={row.value}
                      onChange={(e) =>
                        setSpecs((prev) => prev.map((r, i) => (i === idx ? { ...r, value: e.target.value } : r)))
                      }
                      className="text-xs"
                    />
                  </div>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <div>
                <label className="text-[11px] text-slate-600">Compatibility (comma-separated)</label>
                <Input value={compatibility} onChange={(e) => setCompatibility(e.target.value)} />
              </div>
              <div>
                <label className="text-[11px] text-slate-600">General Warranty (months)</label>
                <Input
                  type="number"
                  value={warrantyMonths}
                  onChange={(e) => setWarrantyMonths(e.target.value)}
                  placeholder="e.g. 24"
                />
              </div>
            </div>

            <div>
              <label className="text-[11px] text-slate-600">General Warranty Terms</label>
              <textarea
                rows={2}
                value={warrantyTerms}
                onChange={(e) => setWarrantyTerms(e.target.value)}
                className="w-full rounded-lg border border-slate-300 bg-white p-2 text-xs"
              />
            </div>

            {/* Component-wise warranties */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <p className="text-[11px] font-bold uppercase text-slate-600">Component-Wise Warranties</p>
                <button
                  type="button"
                  onClick={() => setComponentWarranties((p) => [...p, { component: "", months: 12, terms: "" }])}
                  className="text-xs font-semibold text-blue-700 inline-flex items-center gap-1"
                >
                  <Plus className="h-3 w-3" /> Add Component
                </button>
              </div>
              {componentWarranties.map((cw, idx) => (
                <div key={idx} className="grid grid-cols-12 gap-1.5 items-center">
                  <Input
                    className="col-span-4 text-xs"
                    placeholder="Component (e.g. Frame, Battery)"
                    value={cw.component}
                    onChange={(e) =>
                      setComponentWarranties((p) =>
                        p.map((x, i) => (i === idx ? { ...x, component: e.target.value } : x))
                      )
                    }
                  />
                  <Input
                    type="number"
                    className="col-span-2 text-xs"
                    placeholder="Months"
                    value={cw.months}
                    onChange={(e) =>
                      setComponentWarranties((p) =>
                        p.map((x, i) => (i === idx ? { ...x, months: Number(e.target.value) || 0 } : x))
                      )
                    }
                  />
                  <Input
                    className="col-span-5 text-xs"
                    placeholder="Terms"
                    value={cw.terms}
                    onChange={(e) =>
                      setComponentWarranties((p) =>
                        p.map((x, i) => (i === idx ? { ...x, terms: e.target.value } : x))
                      )
                    }
                  />
                  <button
                    type="button"
                    onClick={() => setComponentWarranties((p) => p.filter((_, i) => i !== idx))}
                    className="col-span-1 p-1 text-rose-500"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
            </div>

            {/* Manuals & Certificates */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <p className="text-[11px] font-bold uppercase text-slate-600">Manuals</p>
                  <button
                    type="button"
                    onClick={() => setManuals((p) => [...p, { title: "", url: "" }])}
                    className="text-xs font-semibold text-blue-700 inline-flex items-center gap-1"
                  >
                    <Plus className="h-3 w-3" /> Add Manual
                  </button>
                </div>
                {manuals.map((m, idx) => (
                  <div key={idx} className="flex gap-1">
                    <Input
                      placeholder="Title"
                      value={m.title}
                      onChange={(e) =>
                        setManuals((p) => p.map((x, i) => (i === idx ? { ...x, title: e.target.value } : x)))
                      }
                      className="text-xs"
                    />
                    <Input
                      placeholder="https://..."
                      value={m.url}
                      onChange={(e) =>
                        setManuals((p) => p.map((x, i) => (i === idx ? { ...x, url: e.target.value } : x)))
                      }
                      className="text-xs"
                    />
                  </div>
                ))}
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <p className="text-[11px] font-bold uppercase text-slate-600">Certificates</p>
                  <button
                    type="button"
                    onClick={() => setCertificates((p) => [...p, { name: "", issuer: "", url: "" }])}
                    className="text-xs font-semibold text-blue-700 inline-flex items-center gap-1"
                  >
                    <Plus className="h-3 w-3" /> Add Cert
                  </button>
                </div>
                {certificates.map((c, idx) => (
                  <div key={idx} className="flex gap-1">
                    <Input
                      placeholder="Name (e.g. BIS)"
                      value={c.name}
                      onChange={(e) =>
                        setCertificates((p) => p.map((x, i) => (i === idx ? { ...x, name: e.target.value } : x)))
                      }
                      className="text-xs"
                    />
                    <Input
                      placeholder="Issuer"
                      value={c.issuer}
                      onChange={(e) =>
                        setCertificates((p) => p.map((x, i) => (i === idx ? { ...x, issuer: e.target.value } : x)))
                      }
                      className="text-xs"
                    />
                  </div>
                ))}
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <Button size="sm" variant="outline" onClick={() => setEditing(false)}>
                <X className="h-3.5 w-3.5 mr-1" /> Cancel
              </Button>
              <Button size="sm" disabled={saving} onClick={() => void saveEdit()}>
                <Save className="h-3.5 w-3.5 mr-1" /> {saving ? "Saving…" : "Save Changes"}
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Identity + Images */}
      <Card className="border-slate-200 bg-white">
        <CardContent className="p-4 flex flex-col sm:flex-row gap-4">
          {product.imageUrls[0] ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={product.imageUrls[0]}
              alt={product.name}
              className="h-32 w-32 rounded-xl object-contain bg-slate-50 border border-slate-200 shrink-0"
            />
          ) : (
            <div className="h-32 w-32 rounded-xl bg-slate-100 flex items-center justify-center shrink-0">
              <Package className="h-10 w-10 text-slate-300" />
            </div>
          )}
          <div className="flex-1 min-w-0 space-y-2">
            <div className="flex flex-wrap items-center gap-1.5">
              {product.brand && <Badge variant="default">{product.brand.name}</Badge>}
              {product.category && <Badge variant="info">{product.category.name}</Badge>}
              {prof?.verifiedAt && (
                <Badge variant="success">
                  <ShieldCheck className="h-3 w-3 mr-1" />
                  Verified {new Date(prof.verifiedAt).toLocaleDateString("en-IN")}
                </Badge>
              )}
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs pt-1">
              <div>
                <p className="text-[10px] uppercase text-slate-500 font-semibold">Model No.</p>
                <p className="font-mono font-semibold text-slate-900">{product.modelNumber || "—"}</p>
              </div>
              <div>
                <p className="text-[10px] uppercase text-slate-500 font-semibold">Part No.</p>
                <p className="font-mono font-semibold text-slate-900">{product.partNumber || "—"}</p>
              </div>
              <div>
                <p className="text-[10px] uppercase text-slate-500 font-semibold">Size / Color</p>
                <p className="font-semibold text-slate-900">
                  {product.sizeLabel || "—"} {product.color ? `· ${product.color}` : ""}
                </p>
              </div>
              <div>
                <p className="text-[10px] uppercase text-slate-500 font-semibold">MRP / Selling</p>
                <p className="font-mono font-semibold text-slate-900">
                  ₹{product.mrp.toLocaleString("en-IN")} / ₹{product.sellingPrice.toLocaleString("en-IN")}
                </p>
              </div>
            </div>
            {(() => {
              const packing = resolveProductPacking({
                packingType: product.packingType,
                cyclesPerBox: product.cyclesPerBox,
                name: product.name,
                sku: product.sku,
                brandName: product.brand?.name,
              });
              return (
                <div className="pt-2 border-t border-slate-100 flex flex-wrap items-center gap-2 text-xs">
                  <span className="text-[10px] uppercase text-slate-500 font-semibold">Packing Rule:</span>
                  <Badge variant={packing.packingType === "CKD" ? "info" : "default"}>
                    {packing.packingType}
                  </Badge>
                  <Badge variant={packing.cyclesPerBox === 2 ? "warning" : "default"}>
                    {packing.cyclesPerBox} bicycle{packing.cyclesPerBox === 1 ? "" : "s"}/box · {packing.labelsPerBox} labels
                  </Badge>
                  {packing.isSpecialPacking && <Badge variant="warning">Special Carton</Badge>}
                  <span className="text-[10px] uppercase text-slate-500 font-semibold ml-2">Assembly Level:</span>
                  <Badge variant="default">{assemblyLevelLabel(product.assemblyLevel ?? null)}</Badge>
                </div>
              );
            })()}
            {product.description && <p className="text-xs text-slate-600">{product.description}</p>}
          </div>
        </CardContent>
      </Card>

      {/* Sibling Variants */}
      {variants.length > 0 && (
        <Card className="border-slate-200 bg-white">
          <CardContent className="p-4 space-y-2">
            <p className="text-xs font-bold uppercase tracking-wider text-slate-700">
              Other Variants ({variants.length})
            </p>
            <div className="flex flex-wrap gap-2">
              {variants.map((v) => (
                <Link
                  key={v.id}
                  href={`/products/${v.id}`}
                  className="rounded-lg border border-slate-200 bg-slate-50 hover:border-[#185ad8] px-3 py-1.5 text-xs"
                >
                  <span className="font-mono font-bold text-[#185ad8]">{v.sku}</span>{" "}
                  <span className="text-slate-800">{v.sizeLabel || v.color || v.name}</span>
                </Link>
              ))}
            </div>
          </CardContent>
        </Card>
      )}

      {/* Specifications & Compatibility */}
      <Card className="border-slate-200 bg-white">
        <CardContent className="p-4 space-y-3">
          <h2 className="text-xs font-bold uppercase tracking-wider text-slate-700">
            Specifications ({prof?.categorySpecType ?? "GENERAL"})
          </h2>
          {prof?.specifications && Object.keys(prof.specifications).length > 0 ? (
            <div className="divide-y divide-slate-100 text-xs">
              {Object.entries(prof.specifications).map(([k, v]) => (
                <div key={k} className="py-2 flex justify-between gap-4">
                  <span className="text-slate-500">{k}</span>
                  <span className="font-semibold text-slate-900 text-right">{v}</span>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-xs text-slate-500">No specifications recorded yet.</p>
          )}
          {prof?.compatibility && prof.compatibility.length > 0 && (
            <div className="pt-2 border-t border-slate-100">
              <p className="text-[11px] font-semibold text-slate-500 mb-1">Compatibility</p>
              <div className="flex flex-wrap gap-1.5">
                {prof.compatibility.map((c, i) => (
                  <Badge key={i} variant="default">
                    {c}
                  </Badge>
                ))}
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Warranty, Manuals, Certificates & Sources */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <Card className="border-slate-200 bg-white">
          <CardContent className="p-4 space-y-2.5">
            <h2 className="text-xs font-bold uppercase tracking-wider text-slate-700 flex items-center gap-1.5">
              <Award className="h-4 w-4 text-emerald-600" /> Warranty Terms
            </h2>
            <p className="text-xs text-slate-800">
              {prof?.warrantyMonths ? `${prof.warrantyMonths} months general warranty. ` : ""}
              {prof?.warrantyTerms || "No general warranty terms recorded."}
            </p>
            {prof?.componentWarranties && prof.componentWarranties.length > 0 && (
              <div className="divide-y divide-slate-100 text-xs pt-1">
                {prof.componentWarranties.map((cw, i) => (
                  <div key={i} className="py-1.5 flex justify-between gap-2">
                    <span className="font-semibold text-slate-800">{cw.component}</span>
                    <span className="text-slate-600">
                      {cw.months}m {cw.terms ? `· ${cw.terms}` : ""}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>

        <Card className="border-slate-200 bg-white">
          <CardContent className="p-4 space-y-2.5">
            <h2 className="text-xs font-bold uppercase tracking-wider text-slate-700 flex items-center gap-1.5">
              <FileText className="h-4 w-4 text-blue-600" /> Manuals, Certificates &amp; Sources
            </h2>
            {prof?.manuals && prof.manuals.length > 0 && (
              <div className="space-y-1">
                <p className="text-[11px] font-semibold text-slate-500">Manuals</p>
                {prof.manuals.map((m, i) => (
                  <a
                    key={i}
                    href={m.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex items-center gap-1.5 text-xs text-blue-700 hover:underline"
                  >
                    <ExternalLink className="h-3 w-3" /> {m.title}
                  </a>
                ))}
              </div>
            )}
            {prof?.certificates && prof.certificates.length > 0 && (
              <div className="space-y-1">
                <p className="text-[11px] font-semibold text-slate-500">Certificates</p>
                {prof.certificates.map((c, i) => (
                  <p key={i} className="text-xs text-slate-800">
                    {c.name}
                    {c.issuer ? ` (${c.issuer})` : ""}
                  </p>
                ))}
              </div>
            )}
            {prof?.sourceUrls && prof.sourceUrls.length > 0 && (
              <div className="space-y-1 pt-1 border-t border-slate-100">
                <p className="text-[11px] font-semibold text-slate-500 flex items-center gap-1">
                  <Globe className="h-3 w-3" /> Official Sources
                </p>
                {prof.sourceUrls.map((s, i) => (
                  <a
                    key={i}
                    href={s.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex items-center gap-1.5 text-xs text-slate-600 hover:text-blue-700 truncate"
                  >
                    <ExternalLink className="h-3 w-3 shrink-0" /> {s.label}
                  </a>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Customer Public QR Control */}
      <Card className="border-slate-200 bg-white">
        <CardContent className="p-4 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <QrCode className="h-4 w-4 text-[#185ad8]" />
              <div>
                <p className="text-xs font-bold text-slate-900">Customer Public QR Link (/p/[token])</p>
                <p className="text-[11px] text-slate-500">
                  Exposes approved specs, manuals, certificates &amp; warranty only. Never shows prices, stock, or internal data.
                </p>
              </div>
            </div>
            <Badge variant={product.publicQrEnabled ? "success" : "default"}>
              {product.publicQrEnabled ? "Active" : "Disabled"}
            </Badge>
          </div>

          {publicUrl && (
            <div className="flex flex-wrap items-center gap-2 rounded-lg bg-slate-50 border border-slate-200 px-3 py-2 text-xs">
              <span className="font-mono text-slate-700 truncate flex-1">{publicUrl}</span>
              <button
                type="button"
                onClick={async () => {
                  await navigator.clipboard.writeText(publicUrl);
                  setCopiedQr(true);
                  setTimeout(() => setCopiedQr(false), 1500);
                }}
                className="text-blue-700 font-semibold inline-flex items-center gap-1 cursor-pointer"
              >
                {copiedQr ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                {copiedQr ? "Copied" : "Copy"}
              </button>
              <a
                href={publicUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="text-slate-700 font-semibold inline-flex items-center gap-1 hover:underline"
              >
                Preview <ExternalLink className="h-3 w-3" />
              </a>
            </div>
          )}

          {permissions.canEditCatalog && (
            <div className="flex flex-wrap gap-2">
              {!product.publicQrEnabled ? (
                <Button size="sm" onClick={() => void handleQrAction("ENSURE_TOKEN", true)}>
                  Activate Customer QR
                </Button>
              ) : (
                <>
                  <Button size="sm" variant="outline" onClick={() => void handleQrAction("ROTATE_TOKEN")}>
                    <RotateCcw className="h-3.5 w-3.5 mr-1" /> Rotate Token
                  </Button>
                  <Button size="sm" variant="outline" onClick={() => void handleQrAction("REVOKE_TOKEN", false)}>
                    Revoke &amp; Disable
                  </Button>
                </>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Financial & Supplier Invoices (Strictly gated by cost_price.view & bills.view) */}
      {(permissions.canCostPrice || permissions.canBills) && (
        <Card className="border-slate-200 bg-white">
          <CardContent className="p-4 space-y-3">
            <h2 className="text-xs font-bold uppercase tracking-wider text-slate-700 flex items-center gap-1.5">
              <IndianRupee className="h-4 w-4 text-emerald-700" /> Financial &amp; Supplier Invoices (Restricted)
            </h2>
            {permissions.canCostPrice && (
              <div className="grid grid-cols-3 gap-2 rounded-lg bg-slate-50 border border-slate-200 p-3 text-xs">
                <div>
                  <p className="text-[10px] uppercase text-slate-500 font-semibold">Cost Price</p>
                  <p className="font-mono font-bold text-slate-900">
                    ₹{(product.costPrice ?? 0).toLocaleString("en-IN")}
                  </p>
                </div>
                <div>
                  <p className="text-[10px] uppercase text-slate-500 font-semibold">Selling Price</p>
                  <p className="font-mono font-bold text-slate-900">
                    ₹{product.sellingPrice.toLocaleString("en-IN")}
                  </p>
                </div>
                <div>
                  <p className="text-[10px] uppercase text-slate-500 font-semibold">Margin</p>
                  <p className="font-mono font-bold text-emerald-700">
                    {product.marginPercent !== undefined ? `${product.marginPercent}%` : "—"}
                  </p>
                </div>
              </div>
            )}
            {permissions.canBills && supplierInvoices && (
              <div className="space-y-1.5">
                <p className="text-[11px] font-semibold text-slate-500">Recent Supplier Invoices</p>
                {supplierInvoices.length === 0 ? (
                  <p className="text-xs text-slate-500">No supplier invoices recorded.</p>
                ) : (
                  <div className="divide-y divide-slate-100 text-xs">
                    {supplierInvoices.map((inv) => (
                      <div key={inv.id} className="py-1.5 flex items-center justify-between gap-2">
                        <span>
                          <strong className="font-mono">{inv.shipment.billNo}</strong> ·{" "}
                          {inv.shipment.vendor?.name ?? "Vendor"} ({inv.quantity} pcs)
                        </span>
                        <span className="font-mono font-semibold">
                          ₹{inv.rate.toLocaleString("en-IN")}/pc
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}

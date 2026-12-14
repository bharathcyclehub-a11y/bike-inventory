"use client";

import { Suspense, useState, useEffect, useRef } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Camera, X, Image as ImageIcon, Search, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { WorkbenchHeader } from "@/components/ui/workbench";
import { SkeletonList } from "@/components/ui/skeleton";
import { apiTry } from "@/lib/api-client";
import { usePermissions } from "@/lib/use-permissions";
import { createLogger } from "@/lib/logger";

const log = createLogger("vendor-issues:new");
import { uploadMedia } from "@/lib/media-upload";
import { compressImageFull, compressVideo, MAX_UNCOMPRESSED_VIDEO_BYTES } from "@/lib/media-compress";

const MAX_VIDEO_INPUT_BYTES = 500 * 1024 * 1024; // accept big originals; we compress before upload
function isVideoUrl(url: string): boolean {
  return /\.(mp4|mov|webm|m4v|3gp|quicktime)(\?|$)/i.test(url);
}

interface VendorOption {
  id: string;
  name: string;
  code: string;
}
interface BillOption {
  id: string;
  billNo: string;
  amount: number;
}

const ISSUE_TYPES = [
  "QUALITY",
  "SHORTAGE",
  "DAMAGE",
  "WRONG_ITEM",
  "BILLING_ERROR",
  "DELIVERY_DELAY",
  "OTHER",
] as const;

const PRIORITIES = ["LOW", "MEDIUM", "HIGH", "URGENT"] as const;

const ISSUE_TYPE_COLORS: Record<string, string> = {
  QUALITY: "bg-red-100 text-red-700 border-red-200",
  SHORTAGE: "bg-orange-100 text-orange-700 border-orange-200",
  DAMAGE: "bg-red-100 text-red-700 border-red-200",
  WRONG_ITEM: "bg-purple-100 text-purple-700 border-purple-200",
  BILLING_ERROR: "bg-blue-100 text-blue-700 border-blue-200",
  DELIVERY_DELAY: "bg-yellow-100 text-yellow-700 border-yellow-200",
  OTHER: "bg-slate-100 text-slate-700 border-slate-200",
};

const PRIORITY_COLORS: Record<string, string> = {
  LOW: "bg-slate-100 text-slate-700 border-slate-200",
  MEDIUM: "bg-blue-100 text-blue-700 border-blue-200",
  HIGH: "bg-orange-100 text-orange-700 border-orange-200",
  URGENT: "bg-red-100 text-red-700 border-red-200",
};

/**
 * `useSearchParams` needs a Suspense boundary or the production build fails prerendering
 * (node_modules/next/dist/docs/01-app/03-api-reference/04-functions/use-search-params.md).
 */
export default function NewVendorIssuePage() {
  return (
    <Suspense fallback={<SkeletonList count={4} type="card" />}>
      <NewVendorIssueForm />
    </Suspense>
  );
}

function NewVendorIssueForm() {
  const router = useRouter();
  // Pre-fill from a link — "Report Supplier Issue" on a held build
  // (/assembly?tab=on-hold) sends `description`, `returnTo`, and, when known, `vendorId`.
  const searchParams = useSearchParams();
  const rawReturnTo = searchParams.get("returnTo") ?? "";
  const returnTo = rawReturnTo.startsWith("/") && !rawReturnTo.startsWith("//") ? rawReturnTo : "/vendor-issues";
  const backLabel = returnTo.startsWith("/assembly") ? "On Hold" : "Ops Issues";
  const initialVendorId = searchParams.get("vendorId") ?? "";
  const initialBrandName = searchParams.get("brandName") ?? "";

  const [issueSource, setIssueSource] = useState<"VENDOR" | "CLIENT">("VENDOR");
  const [clientName, setClientName] = useState("");
  const [clientPhone, setClientPhone] = useState("");
  const [vendors, setVendors] = useState<VendorOption[]>([]);
  const [bills, setBills] = useState<BillOption[]>([]);
  const [vendorId, setVendorId] = useState(initialVendorId);
  const [issueType, setIssueType] = useState<string>(() => {
    const paramType = searchParams.get("issueType") ?? "";
    return (ISSUE_TYPES as readonly string[]).includes(paramType) ? paramType : "";
  });
  const [priority, setPriority] = useState<string>("MEDIUM");
  const [description, setDescription] = useState(() => (searchParams.get("description") ?? "").slice(0, 2000));
  const [ticketNo, setTicketNo] = useState("");
  const [serviceLocation, setServiceLocation] = useState("");
  const [billId, setBillId] = useState("");
  const [suggestedResolution, setSuggestedResolution] = useState("");
  const [docLink, setDocLink] = useState("");
  const [isSupplierReturn, setIsSupplierReturn] = useState(false);
  const [returnEWayBillNo, setReturnEWayBillNo] = useState("");
  const [returnEWayBillRequired, setReturnEWayBillRequired] = useState(false);
  const [photoUrls, setPhotoUrls] = useState<string[]>([]);
  const [uploadingPhoto, setUploadingPhoto] = useState(false);
  const [compressPct, setCompressPct] = useState<number | null>(null);
  const [vendorSearch, setVendorSearch] = useState("");
  const [showVendorDropdown, setShowVendorDropdown] = useState(false);
  const vendorRef = useRef<HTMLDivElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const galleryInputRef = useRef<HTMLInputElement>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  // Zoho client search — a fetch: Vendor / Ops Issues › Fetch, the tick search-contacts checks
  // (plan 1410-per-module-fetch-permissions). Without it the client's name is typed by hand.
  const { canFetch } = usePermissions();
  const canSearchZoho = canFetch("vendor_issues");
  const [zohoSearching, setZohoSearching] = useState(false);
  const [zohoResults, setZohoResults] = useState<Array<{ id: string; name: string; phone: string | null; email: string | null; city: string | null }>>([]);
  const [showZohoResults, setShowZohoResults] = useState(false);

  const searchZohoClient = async () => {
    if (!canSearchZoho || clientName.trim().length < 2) return;
    setZohoSearching(true);
    // apiTry, not res.json() — an expired session answers HTML with status 200.
    const { data, error: searchError } = await apiTry<typeof zohoResults>(
      `/api/zoho/search-contacts?q=${encodeURIComponent(clientName.trim())}`,
      { timeoutMs: 30_000 }
    );
    setZohoSearching(false);
    if (searchError) {
      // As before, a failed search shows nothing and the name is typed by hand — but it is logged.
      log.warn("Zoho contact search failed", { error: searchError });
      return;
    }
    setZohoResults(data || []);
    setShowZohoResults(true);
  };

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const { data, error: vendorsError } = await apiTry<VendorOption[]>("/api/vendors?limit=100");
      if (cancelled) return;
      if (vendorsError || !Array.isArray(data)) {
        if (vendorsError) log.warn("Failed to load vendors", { error: vendorsError });
        return;
      }
      setVendors(data);
      if (!initialVendorId && initialBrandName) {
        const q = initialBrandName.toLowerCase();
        const match = data.find(
          (v) => v.name.toLowerCase().includes(q) || q.includes(v.name.toLowerCase().split(" ")[0] || "")
        );
        if (match) {
          setVendorId(match.id);
          setVendorSearch(`${match.name} (${match.code})`);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [initialVendorId, initialBrandName]);

  // A pre-filled vendor shows its name in the search box. It may not be in the first 100, so it
  // is read on its own.
  useEffect(() => {
    if (!initialVendorId) return;
    let cancelled = false;
    (async () => {
      const { data, error, status } = await apiTry<VendorOption>(`/api/vendors/${encodeURIComponent(initialVendorId)}`);
      if (cancelled) return;
      if (error || !data) {
        log.warn("pre-filled vendor not loaded", { vendorId: initialVendorId, status });
        setVendorId("");
        return;
      }
      setVendorId(data.id);
      setVendorSearch(`${data.name} (${data.code})`);
    })();
    return () => {
      cancelled = true;
    };
  }, [initialVendorId]);

  // Click outside to close vendor dropdown
  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (vendorRef.current && !vendorRef.current.contains(e.target as Node)) {
        setShowVendorDropdown(false);
      }
    }
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, []);

  const filteredVendors = vendors.filter(
    (v) =>
      v.name.toLowerCase().includes(vendorSearch.toLowerCase()) ||
      v.code.toLowerCase().includes(vendorSearch.toLowerCase())
  );

  async function handlePhotoUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const input = e.target;
    const files = input.files;
    if (!files || files.length === 0) return;
    setUploadingPhoto(true);
    setError("");
    try {
      for (const file of Array.from(files)) {
        const isImage = file.type.startsWith("image/");
        const isVideo = file.type.startsWith("video/");
        try {
          let blob: Blob = file;
          let ext = (file.name.split(".").pop() || "").toLowerCase().replace(/[^a-z0-9]/g, "");
          let contentType = file.type;

          if (isImage) {
            const r = await compressImageFull(file); // shrink camera photos before upload (WebP where supported)
            blob = r.blob;
            ext = r.ext;
            contentType = r.contentType;
          } else if (isVideo) {
            if (file.size > MAX_VIDEO_INPUT_BYTES) {
              setError("Video is too large (max 500MB). Please use a shorter clip.");
              continue;
            }
            // Compress in-browser (downscale + re-encode). Falls back to the original if the
            // device can't compress; if the untouched original is too big to upload, ask to trim.
            try {
              setCompressPct(0);
              const r = await compressVideo(file, (p) => setCompressPct(Math.round(p * 100)));
              blob = r.blob;
              ext = r.ext;
              contentType = blob.type || `video/${ext}`;
            } catch {
              if (file.size > MAX_UNCOMPRESSED_VIDEO_BYTES) {
                setError("Couldn't compress this video on your device — please upload a shorter clip (under ~25MB).");
                setCompressPct(null);
                continue;
              }
              if (!ext) ext = "mp4";
            } finally {
              setCompressPct(null);
            }
          } else {
            setError("Only images and videos can be attached.");
            continue;
          }

          // Upload straight to storage (works for large videos — no serverless body limit).
          const path = `vendor-issues/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
          const url = await uploadMedia(blob, path, contentType);
          setPhotoUrls((prev) => [...prev, url]);
        } catch (err) {
          setError(err instanceof Error ? err.message : "Upload failed. Check your connection and try again.");
        }
      }
    } finally {
      setUploadingPhoto(false);
      input.value = ""; // allow re-selecting the same file
    }
  }

  useEffect(() => {
    if (!vendorId) {
      setBills([]);
      setBillId("");
      return;
    }
    let cancelled = false;
    (async () => {
      const { data, error: billsErr } = await apiTry<BillOption[]>(`/api/bills?vendorId=${encodeURIComponent(vendorId)}&limit=50`);
      if (cancelled) return;
      if (!billsErr && Array.isArray(data)) {
        setBills(data);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [vendorId]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (issueSource === "VENDOR" && !vendorId) return;
    if (issueSource === "CLIENT" && !clientName.trim()) return;
    if (!issueType || !description.trim()) return;

    setSubmitting(true);
    setError("");

    const ewbTag = isSupplierReturn
      ? ` [SUPPLIER_RETURN | EWB:${returnEWayBillNo.trim() || (returnEWayBillRequired ? "REQUIRED_UNRESOLVED" : "NOT_REQUIRED")}]`
      : "";
    const finalDescription = `${description.trim()}${ewbTag}`;

    const { error: submitError, status } = await apiTry("/api/vendor-issues", {
      method: "POST",
      json: {
        issueSource,
        vendorId: issueSource === "VENDOR" ? vendorId : undefined,
        clientName: issueSource === "CLIENT" ? clientName.trim() : undefined,
        clientPhone: issueSource === "CLIENT" ? (clientPhone.trim() || undefined) : undefined,
        issueType,
        description: finalDescription,
        ticketNo: ticketNo.trim() || undefined,
        serviceLocation: serviceLocation || undefined,
        priority,
        billId: billId || undefined,
        photoUrls: photoUrls.length > 0 ? photoUrls : undefined,
        suggestedResolution: suggestedResolution.trim() || undefined,
        docLink: docLink.trim() || undefined,
      },
    });
    setSubmitting(false);
    if (submitError) {
      log.warn("Create vendor issue failed", { status, error: submitError });
      setError(submitError);
      return;
    }
    router.push(returnTo);
  }

  return (
    <div className="space-y-4 max-w-2xl">
      <WorkbenchHeader
        backHref={returnTo}
        backLabel={backLabel}
        eyebrow="Supplier & Client Desk"
        title="New Ops Issue"
        subtitle="Log a brand warranty/shortage issue or client service escalation with photos and E-Way bill tracking."
      />

      {error && (
        <div className="bg-red-50 border border-red-200 text-red-700 text-sm p-3 rounded-lg">
          {error}
        </div>
      )}

      <Card>
        <CardContent className="p-4 sm:p-5">
          <form onSubmit={handleSubmit} className="space-y-4">
            {/* Issue Source Toggle */}
            <div>
              <label className="block text-xs font-semibold uppercase tracking-wider text-slate-600 mb-1.5">Issue Source</label>
              <div className="flex gap-2">
                <button type="button" aria-pressed={issueSource === "VENDOR"} onClick={() => { setIssueSource("VENDOR"); setClientName(""); setClientPhone(""); }}
                  className={`flex-1 min-h-[44px] rounded-lg text-xs sm:text-sm font-semibold border transition-colors ${
                    issueSource === "VENDOR" ? "bg-[#185ad8] text-white border-[#185ad8]" : "bg-white text-[#526178] border-[#dce3ed] hover:bg-[#f0f4fa]"
                  }`}>
                  Brand Issue
                </button>
                <button type="button" aria-pressed={issueSource === "CLIENT"} onClick={() => { setIssueSource("CLIENT"); setVendorId(""); setVendorSearch(""); setBillId(""); }}
                  className={`flex-1 min-h-[44px] rounded-lg text-xs sm:text-sm font-semibold border transition-colors ${
                    issueSource === "CLIENT" ? "bg-[#185ad8] text-white border-[#185ad8]" : "bg-white text-[#526178] border-[#dce3ed] hover:bg-[#f0f4fa]"
                  }`}>
                  Client Issue
                </button>
              </div>
            </div>

        {/* Client fields (only for CLIENT source) */}
        {issueSource === "CLIENT" && (
          <>
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1">Client Name *</label>
              <div className="flex gap-2">
                <input type="text" placeholder="Customer name..." value={clientName}
                  onChange={(e) => { setClientName(e.target.value); setShowZohoResults(false); }}
                  className="flex h-10 min-h-[44px] flex-1 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-slate-900" />
                {canSearchZoho && (
                  <button type="button" onClick={searchZohoClient} disabled={zohoSearching || clientName.trim().length < 2}
                    className="h-10 min-h-[44px] px-3 rounded-lg border border-blue-300 bg-blue-50 text-blue-700 text-xs font-medium disabled:opacity-40 flex items-center gap-1">
                    {zohoSearching ? <Loader2 className="h-3 w-3 animate-spin" /> : <Search className="h-3 w-3" />}
                    Zoho
                  </button>
                )}
              </div>
              {showZohoResults && (
                <div className="mt-1.5 border rounded-lg bg-white shadow-lg max-h-40 overflow-y-auto">
                  {zohoResults.length === 0 ? (
                    <p className="text-xs text-slate-400 p-3 text-center">No contacts found in Zoho</p>
                  ) : zohoResults.map(c => (
                    <button key={c.id} type="button"
                      onClick={() => {
                        setClientName(c.name);
                        if (c.phone) setClientPhone(c.phone);
                        setShowZohoResults(false);
                      }}
                      className="w-full text-left px-3 py-2 text-sm hover:bg-blue-50 border-b last:border-b-0">
                      <p className="font-medium text-slate-800">{c.name}</p>
                      <p className="text-[11px] text-slate-400">
                        {c.phone || "No phone"}{c.city ? ` · ${c.city}` : ""}
                      </p>
                    </button>
                  ))}
                </div>
              )}
            </div>
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1">Client Phone (optional)</label>
              <input type="tel" placeholder="Phone number..." value={clientPhone}
                onChange={(e) => setClientPhone(e.target.value)}
                className="flex h-10 min-h-[44px] w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-slate-900" />
            </div>
          </>
        )}

        {/* Vendor (searchable) — only for VENDOR source */}
        {issueSource === "VENDOR" && (
        <div ref={vendorRef} className="relative">
          <label className="block text-sm font-medium text-slate-700 mb-1">
            Brand *
          </label>
          <div className="relative">
            <input
              type="text"
              placeholder="Search brand..."
              value={vendorSearch}
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              onChange={(e) => {
                setVendorSearch(e.target.value);
                setShowVendorDropdown(true);
                setVendorId("");
                setBillId("");
              }}
              onFocus={() => setShowVendorDropdown(true)}
              className="flex h-10 min-h-[44px] w-full rounded-lg border border-slate-300 bg-white px-3 py-2 pr-9 text-sm focus:outline-none focus:ring-2 focus:ring-slate-900"
            />
            {(vendorId || vendorSearch) && (
              <button
                type="button"
                aria-label="Clear brand"
                onClick={() => { setVendorId(""); setVendorSearch(""); setBillId(""); }}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>
          {showVendorDropdown && filteredVendors.length > 0 && (
            <div className="absolute z-20 mt-1 w-full bg-white border border-slate-200 rounded-lg shadow-lg max-h-48 overflow-y-auto">
              {filteredVendors.map((v) => (
                <button
                  key={v.id}
                  type="button"
                  onClick={() => {
                    setVendorId(v.id);
                    setVendorSearch(`${v.name} (${v.code})`);
                    setShowVendorDropdown(false);
                    setBillId("");
                  }}
                  className={`w-full text-left px-3 py-2 text-sm hover:bg-slate-50 ${
                    vendorId === v.id ? "bg-slate-100 font-medium" : ""
                  }`}
                >
                  {v.name} <span className="text-slate-400">({v.code})</span>
                </button>
              ))}
            </div>
          )}
          {showVendorDropdown && vendorSearch && filteredVendors.length === 0 && (
            <div className="absolute z-20 mt-1 w-full bg-white border border-slate-200 rounded-lg shadow-lg p-3 text-sm text-slate-400">
              No vendors found
            </div>
          )}
        </div>
        )}

        {/* Issue Type */}
        <div>
          <label className="block text-sm font-medium text-slate-700 mb-1">
            Issue Type *
          </label>
          <div className="flex flex-wrap gap-2">
            {ISSUE_TYPES.map((type) => (
              <button
                key={type}
                type="button"
                onClick={() => setIssueType(type)}
                className={`px-3 py-1.5 rounded-full text-xs font-medium border transition-colors ${
                  issueType === type
                    ? ISSUE_TYPE_COLORS[type]
                    : "bg-white text-slate-500 border-slate-200 hover:bg-slate-50"
                }`}
              >
                {type.replace(/_/g, " ")}
              </button>
            ))}
          </div>
        </div>

        {/* Priority */}
        <div>
          <label className="block text-sm font-medium text-slate-700 mb-1">
            Priority *
          </label>
          <div className="flex flex-wrap gap-2">
            {PRIORITIES.map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => setPriority(p)}
                className={`px-3 py-1.5 rounded-full text-xs font-medium border transition-colors ${
                  priority === p
                    ? PRIORITY_COLORS[p]
                    : "bg-white text-slate-500 border-slate-200 hover:bg-slate-50"
                }`}
              >
                {p}
              </button>
            ))}
          </div>
        </div>

        {/* Description */}
        <div>
          <label className="block text-sm font-medium text-slate-700 mb-1">
            Description *
          </label>
          <textarea
            placeholder="Describe the issue in detail..."
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            rows={4}
            className="flex w-full min-h-[44px] rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-900"
          />
        </div>

        {/* Ticket Number */}
        <div>
          <label className="block text-sm font-medium text-slate-700 mb-1">
            Ticket Number (optional)
          </label>
          <input
            type="text"
            inputMode="numeric"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            placeholder="Brand's ticket / reference no. (e.g. eMotorad)"
            value={ticketNo}
            onChange={(e) => setTicketNo(e.target.value)}
            className="flex w-full min-h-[44px] tabular-nums rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-900"
          />
          <p className="mt-1 text-xs text-slate-400">Shown in the WhatsApp message so the brand can match it to their ticket.</p>
        </div>

        {/* Service Location */}
        <div>
          <label className="block text-sm font-medium text-slate-700 mb-1">
            Service Location (optional)
          </label>
          <div className="flex flex-wrap gap-2">
            {[
              { key: "IN_STORE", label: "In-Store Service" },
              { key: "CUSTOMER", label: "Customer Service" },
            ].map((opt) => (
              <button
                key={opt.key}
                type="button"
                onClick={() => setServiceLocation((prev) => (prev === opt.key ? "" : opt.key))}
                className={`px-3 py-1.5 rounded-full text-xs font-medium border transition-colors ${
                  serviceLocation === opt.key
                    ? "bg-[#185ad8] text-white border-[#185ad8]"
                    : "bg-white text-slate-500 border-slate-200 hover:bg-slate-50"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <p className="mt-1 text-xs text-slate-400">In-Store = cycle is at the store · Customer = cycle is with the customer.</p>
        </div>

        {/* Photos / Videos */}
        <div>
          <label className="block text-sm font-medium text-slate-700 mb-1">
            Photos / Videos (optional)
          </label>
          <div className="flex flex-wrap gap-2 mb-2">
            {photoUrls.map((url, i) => (
              <div key={i} className="relative w-20 h-20">
                {isVideoUrl(url) ? (
                  <video src={url} className="w-20 h-20 object-cover rounded-lg border bg-black" muted playsInline />
                ) : (
                  <img src={url} alt="" className="w-20 h-20 object-cover rounded-lg border" />
                )}
                <button
                  type="button"
                  onClick={() => setPhotoUrls((prev) => prev.filter((_, idx) => idx !== i))}
                  className="absolute -top-1 -right-1 bg-red-500 text-white rounded-full w-5 h-5 flex items-center justify-center"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            ))}
          </div>
          {/* Camera input forces the camera; gallery input (no capture) opens the photo/video library. */}
          <input
            ref={cameraInputRef}
            type="file"
            accept="image/*"
            capture="environment"
            onChange={handlePhotoUpload}
            className="hidden"
          />
          <input
            ref={galleryInputRef}
            type="file"
            accept="image/*,video/*"
            multiple
            onChange={handlePhotoUpload}
            className="hidden"
          />
          <div className="flex gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => cameraInputRef.current?.click()}
              disabled={uploadingPhoto}
            >
              {uploadingPhoto ? "Uploading..." : (<><Camera className="w-4 h-4 mr-1" />Take Photo</>)}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => galleryInputRef.current?.click()}
              disabled={uploadingPhoto}
            >
              <ImageIcon className="w-4 h-4 mr-1" />
              Upload Photo / Video
            </Button>
          </div>
          {compressPct !== null && (
            <div className="mt-2">
              <p className="text-xs text-slate-500 mb-1">Compressing video… {compressPct}% — keep this screen open</p>
              <div className="h-1.5 w-full bg-slate-200 rounded-full overflow-hidden">
                <div className="h-full bg-blue-600 transition-all" style={{ width: `${compressPct}%` }} />
              </div>
            </div>
          )}
        </div>

        {/* Suggested Resolution */}
        <div>
          <label className="block text-sm font-medium text-slate-700 mb-1">
            Suggested Resolution (optional)
          </label>
          <textarea
            placeholder="What resolution do you suggest?"
            value={suggestedResolution}
            onChange={(e) => setSuggestedResolution(e.target.value)}
            rows={2}
            className="flex w-full min-h-[44px] rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-900"
          />
        </div>

        {/* Document link (optional) */}
        <div>
          <label className="block text-sm font-medium text-slate-700 mb-1">
            Document link (optional)
          </label>
          <input
            type="url"
            placeholder="Paste a Drive/Sheet/photo link for the brand to verify…"
            value={docLink}
            onChange={(e) => setDocLink(e.target.value)}
            className="flex h-10 min-h-[44px] w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-900"
          />
        </div>

        {/* Supplier Return E-Way Bill Tracking (INV-071) */}
        {issueSource === "VENDOR" && (
          <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <label className="flex items-center gap-2 text-xs font-semibold text-slate-800 cursor-pointer">
                <input
                  type="checkbox"
                  checked={isSupplierReturn}
                  onChange={(e) => setIsSupplierReturn(e.target.checked)}
                  className="rounded border-slate-300"
                />
                Physical Return to Supplier / Brand Warehouse (INV-071)
              </label>
              {isSupplierReturn && (
                <span
                  className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                    returnEWayBillNo.trim()
                      ? "bg-emerald-100 text-emerald-800"
                      : returnEWayBillRequired
                      ? "bg-amber-100 text-amber-800"
                      : "bg-slate-200 text-slate-700"
                  }`}
                >
                  {returnEWayBillNo.trim()
                    ? `EWB Linked: ${returnEWayBillNo.trim()}`
                    : returnEWayBillRequired
                    ? "E-Way Bill Required — Unresolved"
                    : "E-Way Bill Optional"}
                </span>
              )}
            </div>
            {isSupplierReturn && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1">
                <div>
                  <label className="block text-[11px] text-slate-600 mb-1">
                    Return E-Way Bill No. (12-digit EWB / Challan)
                  </label>
                  <input
                    type="text"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    value={returnEWayBillNo}
                    onChange={(e) => setReturnEWayBillNo(e.target.value)}
                    placeholder="e.g. 181009988776"
                    className="w-full min-h-[40px] rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-mono tabular-nums"
                  />
                </div>
                <div className="flex items-end pb-1">
                  <label className="flex items-center gap-1.5 text-xs text-slate-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={returnEWayBillRequired}
                      onChange={(e) => setReturnEWayBillRequired(e.target.checked)}
                      className="rounded border-slate-300"
                    />
                    Consignment &ge; ₹50,000 / Inter-State (EWB Required)
                  </label>
                </div>
              </div>
            )}
          </div>
        )}

        {/* Bill (optional, only when vendor selected) */}
        {issueSource === "VENDOR" && vendorId && bills.length > 0 && (
          <div>
            <label className="block text-sm font-medium text-slate-700 mb-1">
              Related Bill (optional)
            </label>
            <select
              value={billId}
              onChange={(e) => setBillId(e.target.value)}
              className="flex h-10 min-h-[44px] w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-slate-900"
            >
              <option value="">No bill</option>
              {bills.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.billNo}
                </option>
              ))}
            </select>
          </div>
        )}

        {!submitting && ((issueSource === "VENDOR" ? !vendorId : !clientName.trim()) || !issueType || !description.trim()) && (
          <p className="text-xs text-slate-500">
            {issueSource === "VENDOR" && !vendorId
              ? "Select a brand to continue."
              : issueSource === "CLIENT" && !clientName.trim()
              ? "Enter the client name to continue."
              : !issueType
              ? "Pick an issue type to continue."
              : "Add a description to continue."}
          </p>
        )}

        <Button
          type="submit"
          variant="primary"
          size="lg"
          disabled={(issueSource === "VENDOR" ? !vendorId : !clientName.trim()) || !issueType || !description.trim() || submitting}
          className="w-full min-h-[48px]"
        >
          {submitting ? "Creating..." : "Create Issue"}
        </Button>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}

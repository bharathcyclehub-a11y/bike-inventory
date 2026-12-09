"use client";

import { useState, useRef, useEffect } from "react";
import {
  FileText,
  Sparkles,
  Upload,
  CheckCircle2,
  AlertTriangle,
  Loader2,
  Trash2,
  Plus,
  X,
  ExternalLink,
  Building,
  Search,
  Check,
  Tag,
  RefreshCw,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { apiTry } from "@/lib/api-client";
import { createLogger } from "@/lib/logger";
import { formatCleanProductQuery } from "@/lib/invoice-extraction/product-fingerprint";
import type { ExtractedVendorInvoice, ExtractedInvoiceLineItem, InvoiceLineMatchStatus } from "@/lib/invoice-extraction/types";
import type { VendorOption } from "./vendor-section";

const log = createLogger("inbound:invoice-review");

interface ItemSetupData {
  accounts: Array<{ id: string; name: string; type: string }>;
  accountsError?: string | null;
  brands: Array<{ id: string; name: string }>;
  categories: Array<{ id: string; name: string; skuPrefix?: string | null }>;
  nextSku: string | null;
}

interface ZohoSyncIssueRow {
  kind: "MISSING_SKU_IN_ZOHO" | "DUPLICATE_SKU_CONFLICT" | "INACTIVE_WITH_LOCAL_STOCK";
  zohoItemId: string;
  zohoName: string;
  zohoSku: string | null;
  opsSku: string;
  detail: string;
}

interface ZohoCatalogSyncStatus {
  lastSyncedAt: string | null;
  lastFullSyncedAt: string | null;
  provider: "ZAKYA_POS" | "ZOHO_INVENTORY" | null;
  zohoActiveCount: number;
  opsActiveCount: number;
  lastRunCreated: number;
  lastRunUpdated: number;
  lastRunDeactivated: number;
  issuesCount: number;
  issues: ZohoSyncIssueRow[];
}

interface Props {
  vendors: VendorOption[];
  mode?: "po" | "inward";
  onSuccess: (result: {
    inboundShipmentId?: string;
    shipmentId?: string;
    shipmentNo: string;
    vendorBillId: string;
    zohoBillId: string | null;
    zohoBillNumber: string | null;
  }) => void;
}

export function InvoiceReviewModal({ vendors, mode = "po", onSuccess }: Props) {
  const isInward = mode === "inward";
  const [isOpen, setIsOpen] = useState(false);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [extracting, setExtracting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (isOpen && dialogRef.current && !dialogRef.current.open) {
      dialogRef.current.showModal();
    }
  }, [isOpen]);

  const closeModal = () => {
    if (dialogRef.current?.open) {
      dialogRef.current.close();
    }
    setIsOpen(false);
  };

  // Extracted data state
  const [invoiceData, setInvoiceData] = useState<ExtractedVendorInvoice | null>(null);
  const [selectedVendorId, setSelectedVendorId] = useState<string>("");
  const [invoiceNumber, setInvoiceNumber] = useState<string>("");
  const [invoiceDate, setInvoiceDate] = useState<string>("");
  const [dueDate, setDueDate] = useState<string>("");
  const [referenceNumber, setReferenceNumber] = useState<string>("");
  const [lineItems, setLineItems] = useState<ExtractedInvoiceLineItem[]>([]);
  const [fileBase64, setFileBase64] = useState<string | null>(null);
  const [setupData, setSetupData] = useState<ItemSetupData | null>(null);
  const [setupError, setSetupError] = useState<string | null>(null);
  const [unit, setUnit] = useState<string>("pcs");
  const [salesAccountId, setSalesAccountId] = useState<string>("");
  const [purchaseAccountId, setPurchaseAccountId] = useState<string>("");
  const [inventoryAccountId, setInventoryAccountId] = useState<string>("");
  const [successInfo, setSuccessInfo] = useState<{
    shipmentNo: string;
    inboundShipmentId: string;
    zohoBillNumber: string | null;
    zohoBillId: string | null;
    notice?: string | null;
  } | null>(null);

  const formatSkuWithCategory = (
    rawSku: string,
    categoryId: string | null | undefined,
    categoriesList?: Array<{ id: string; skuPrefix?: string | null }>
  ) => {
    const match = /^(?:[A-Z0-9]+-)?([1-9][0-9]*)$/i.exec(rawSku.trim());
    if (!match) return rawSku;
    const numPart = match[1];
    const prefix = categoriesList?.find((c) => c.id === categoryId)?.skuPrefix;
    return prefix ? `${prefix}-${numPart}` : numPart;
  };

  const assignSequentialSkus = (
    items: ExtractedInvoiceLineItem[],
    startingSku: string | null,
    categoriesList?: Array<{ id: string; skuPrefix?: string | null }>
  ) => {
    let next = startingSku && /^[1-9][0-9]*$/.test(startingSku) ? Number(startingSku) : null;
    return items.map((li) => {
      const status: InvoiceLineMatchStatus =
        li.matchStatus ?? (li.matchedProductId ? "confirmed" : "new");
      if (status === "new" && !li.matchedProductId) {
        const existingMatch = li.proposedSku ? /^(?:[A-Z0-9]+-)?([1-9][0-9]*)$/i.exec(li.proposedSku.trim()) : null;
        const baseNum = existingMatch
          ? existingMatch[1]
          : next !== null
          ? String(next++)
          : "";
        const formatted = baseNum
          ? formatSkuWithCategory(baseNum, li.categoryId, categoriesList)
          : "";
        return { ...li, matchStatus: "new" as const, proposedSku: formatted };
      }
      return { ...li, matchStatus: status };
    });
  };

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    setSetupError(null);
    apiTry<ItemSetupData>("/api/inbound/invoice-item-setup").then(({ data, error: err }) => {
      if (cancelled) return;
      if (err || !data) {
        setSetupError(err || "Could not load Zoho Books item setup");
        return;
      }
      setSetupData(data);
      if (data.accountsError) setSetupError(data.accountsError);
      setSalesAccountId((prev) => prev || data.accounts.find((a) => /sales|income/i.test(a.name) || /income/i.test(a.type))?.id || "");
      setPurchaseAccountId((prev) => prev || data.accounts.find((a) => /cost of goods|cogs|purchase/i.test(a.name) || /cost_of_goods_sold/i.test(a.type))?.id || "");
      setInventoryAccountId((prev) => prev || data.accounts.find((a) => /inventory|stock/i.test(a.name) || /stock/i.test(a.type))?.id || "");
      setLineItems((prev) => assignSequentialSkus(prev, data.nextSku, data.categories));
    });
    return () => {
      cancelled = true;
    };
  }, [isOpen]);

  // Product search state per line item
  const [activeSearchLineId, setActiveSearchLineId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [searchResults, setSearchResults] = useState<Array<{ id: string; name: string; sku: string }>>([]);
  const [searchingProduct, setSearchingProduct] = useState(false);
  const searchSeqRef = useRef(0);
  const [editingSerialLineId, setEditingSerialLineId] = useState<string | null>(null);
  const [customSerialLines, setCustomSerialLines] = useState<Record<string, boolean>>({});
  const [showPromptPanel, setShowPromptPanel] = useState(false);
  const [basePrompt, setBasePrompt] = useState("");
  const [additionalPrompt, setAdditionalPrompt] = useState("");
  const [savingPrompt, setSavingPrompt] = useState(false);
  const [promptNotice, setPromptNotice] = useState<string | null>(null);
  const [zohoSyncState, setZohoSyncState] = useState<ZohoCatalogSyncStatus | null>(null);
  const [syncingZohoCatalog, setSyncingZohoCatalog] = useState(false);
  const [showSyncIssues, setShowSyncIssues] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    apiTry<ZohoCatalogSyncStatus>("/api/zoho/catalog-sync").then(({ data }) => {
      if (cancelled || !data) return;
      setZohoSyncState(data);
    });
    return () => {
      cancelled = true;
    };
  }, [isOpen]);

  const handleSyncZohoCatalog = async (mode: "delta" | "full") => {
    setSyncingZohoCatalog(true);
    setError(null);
    const { data, error: syncErr } = await apiTry<ZohoCatalogSyncStatus>("/api/zoho/catalog-sync", {
      method: "POST",
      json: { mode },
    });
    setSyncingZohoCatalog(false);
    if (syncErr || !data) {
      setError(syncErr || "Could not sync Zoho catalog into BCH OPS");
      return;
    }
    setZohoSyncState(data);
    // If invoice lines are already on screen, re-match locally against the freshly synced OPS catalog!
    if (lineItems.length > 0) {
      await handleSavePrompt(true);
    }
  };

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    apiTry<{ basePrompt: string; additionalPrompt: string }>("/api/inbound/match-prompt").then(
      ({ data }) => {
        if (cancelled || !data) return;
        setBasePrompt(data.basePrompt);
        setAdditionalPrompt(data.additionalPrompt);
      }
    );
    return () => {
      cancelled = true;
    };
  }, [isOpen]);

  const handleSavePrompt = async (rematch: boolean) => {
    setSavingPrompt(true);
    setPromptNotice(null);
    setError(null);
    const { data, error: saveErr } = await apiTry<{
      basePrompt: string;
      additionalPrompt: string;
      matches?: Array<{
        matchedProductId: string | null;
        matchedProductName: string | null;
        matchedProductSku: string | null;
        matchStatus: InvoiceLineMatchStatus;
      }> | null;
    }>("/api/inbound/match-prompt", {
      method: "PUT",
      json: {
        additionalPrompt,
        lineNames: rematch && lineItems.length > 0 ? lineItems.map((li) => li.name) : undefined,
        vendorId: selectedVendorId || null,
      },
    });
    setSavingPrompt(false);
    if (saveErr || !data) {
      setError(saveErr || "Could not save matching prompt");
      return;
    }
    setBasePrompt(data.basePrompt);
    setAdditionalPrompt(data.additionalPrompt);
    if (rematch && Array.isArray(data.matches)) {
      const updated = lineItems.map((li, idx) => {
        const m = data.matches![idx];
        if (!m || !m.matchedProductId || li.matchStatus === "confirmed") return li;
        return {
          ...li,
          matchedProductId: m.matchedProductId,
          matchedProductName: m.matchedProductName,
          matchedProductSku: m.matchedProductSku,
          matchStatus: m.matchStatus,
          proposedSku: null,
        };
      });
      setLineItems(assignSequentialSkus(updated, setupData?.nextSku ?? null, setupData?.categories));
      const matchedCount = updated.filter((li) => Boolean(li.matchedProductId)).length;
      setPromptNotice(`Prompt saved and re-matched: ${matchedCount} of ${updated.length} items matched.`);
    } else {
      setPromptNotice("Matching prompt saved for all future invoices.");
    }
  };

  const handleOpenProductSearch = (lineId: string, currentName: string) => {
    const cleanQ = formatCleanProductQuery(currentName);
    setActiveSearchLineId(lineId);
    setSearchQuery(cleanQ);
    setSearchResults([]);
    void triggerProductSearch(cleanQ);
  };

  const triggerProductSearch = async (query: string) => {
    if (!query || query.trim().length < 2) {
      searchSeqRef.current += 1;
      setSearchResults([]);
      setSearchingProduct(false);
      return;
    }
    const seq = ++searchSeqRef.current;
    setSearchingProduct(true);
    try {
      const vendorParam = selectedVendorId ? `&vendorId=${encodeURIComponent(selectedVendorId)}` : "";
      const res = await fetch(
        `/api/products/search?q=${encodeURIComponent(query.trim())}${vendorParam}`
      );
      const json = await res.json();
      if (seq !== searchSeqRef.current) return;
      if (json.data && Array.isArray(json.data)) {
        setSearchResults(
          json.data.map((p: { id: string; name: string; sku: string }) => ({
            id: p.id,
            name: p.name,
            sku: p.sku,
          }))
        );
      }
    } catch {
      if (seq === searchSeqRef.current) setSearchResults([]);
    } finally {
      if (seq === searchSeqRef.current) setSearchingProduct(false);
    }
  };

  const selectMatchedProduct = (lineId: string, product: { id: string; name: string; sku: string } | null) => {
    if (!product) {
      updateLineItem(lineId, {
        matchedProductId: null,
        matchedProductName: null,
        matchedProductSku: null,
        matchStatus: "new",
      });
      setLineItems((prev) => assignSequentialSkus(prev, setupData?.nextSku ?? null, setupData?.categories));
    } else {
      updateLineItem(lineId, {
        matchedProductId: product.id,
        matchedProductName: product.name,
        matchedProductSku: product.sku,
        matchStatus: "confirmed",
        proposedSku: null,
      });
    }
    setActiveSearchLineId(null);
  };

  const confirmLineMatch = (lineId: string) => {
    updateLineItem(lineId, { matchStatus: "confirmed" });
  };

  // Calculations
  const subTotal = lineItems.reduce((acc, li) => acc + (li.rate || 0) * (li.quantity || 0), 0);
  const taxTotal = lineItems.reduce((acc, li) => acc + (li.taxAmount || 0), 0);
  const grandTotal = subTotal + taxTotal;

  const handleFileSelect = async (selectedFile: File) => {
    setFile(selectedFile);
    setError(null);
    setExtracting(true);

    try {
      const formData = new FormData();
      formData.append("file", selectedFile);

      const res = await fetch("/api/purchase-orders/invoice-extract", {
        method: "POST",
        body: formData,
      });

      const json = await res.json();
      if (!res.ok) {
        throw new Error(json.error || "Failed to extract invoice data with AI");
      }

      const data = json.data as ExtractedVendorInvoice & { fileBase64?: string };
      setInvoiceData(data);
      setInvoiceNumber(data.invoice.invoiceNumber || "");
      setInvoiceDate(data.invoice.invoiceDate || new Date().toISOString().split("T")[0]);
      setDueDate(data.invoice.dueDate || "");
      setReferenceNumber(data.invoice.referenceNumber || "");
      setLineItems(assignSequentialSkus(data.lineItems || [], setupData?.nextSku ?? null, setupData?.categories));
      setFileBase64(data.fileBase64 || null);

      // Match vendor from list
      if (data.matchedVendor) {
        setSelectedVendorId(data.matchedVendor.id);
      } else {
        // Try finding matching vendor by name or GSTIN in passed vendors prop
        const found = vendors.find(
          (v) =>
            (data.vendor.gstin && v.name.toLowerCase().includes(data.vendor.gstin.toLowerCase())) ||
            v.name.toLowerCase().includes(data.vendor.name.toLowerCase()) ||
            data.vendor.name.toLowerCase().includes(v.name.toLowerCase())
        );
        if (found) setSelectedVendorId(found.id);
      }
    } catch (err) {
      log.error("AI extraction error", { error: err instanceof Error ? err.message : String(err) });
      setError(err instanceof Error ? err.message : "Failed to extract invoice");
    } finally {
      setExtracting(false);
    }
  };

  const updateLineItem = (id: string, updates: Partial<ExtractedInvoiceLineItem>) => {
    setLineItems((prev) =>
      prev.map((li) => {
        if (li.id !== id) return li;
        const updated = { ...li, ...updates };
        const qty = updated.quantity || 0;
        const rate = updated.rate || 0;
        const gst = updated.gstPercent || 0;
        const calculatedTax = (rate * qty * gst) / 100;
        const taxAmount = updates.taxAmount !== undefined ? updates.taxAmount : calculatedTax;
        const total = rate * qty + taxAmount;
        return { ...updated, taxAmount, total };
      })
    );
  };

  const removeLineItem = (id: string) => {
    setLineItems((prev) => prev.filter((li) => li.id !== id));
  };

  const addLineItem = () => {
    const newItem: ExtractedInvoiceLineItem = {
      id: `line-${Date.now()}`,
      name: "New Item",
      hsn: "87116090",
      quantity: 1,
      rate: 0,
      gstPercent: 5,
      taxAmount: 0,
      total: 0,
      matchedProductId: null,
      matchedProductName: null,
      matchedProductSku: null,
      matchStatus: "new",
    };
    setLineItems((prev) => assignSequentialSkus([...prev, newItem], setupData?.nextSku ?? null, setupData?.categories));
  };

  const uncertainCount = lineItems.filter((li) => li.matchStatus === "uncertain").length;
  const hasNewItems = lineItems.some((li) => !li.matchedProductId);

  const serialFingerprint = lineItems
    .map((li) => {
      const customKey =
        li.id && customSerialLines[li.id] ? (li.serialNumbers || []).join(",") : "";
      return `${li.id ?? ""}:${li.matchedProductId ?? ""}:${li.proposedSku ?? ""}:${li.hsn ?? ""}:${li.categoryId ?? ""}:${li.quantity}:${li.generateSerials ?? "auto"}:${customKey}`;
    })
    .join("|");

  useEffect(() => {
    if (!isOpen || lineItems.length === 0) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      const { data } = await apiTry<{
        previews: Array<{
          lineId: string;
          isCycle: boolean;
          generateSerials: boolean;
          serialNumbers: string[];
        }>;
      }>("/api/inbound/serial-preview", {
        method: "POST",
        json: {
          lines: lineItems.map((li) => ({
            lineId: li.id || "",
            productId: li.matchedProductId || null,
            sku: li.matchedProductSku || li.proposedSku || null,
            hsn: li.hsn || null,
            categoryId: li.categoryId || null,
            quantity: li.quantity || 1,
            generateSerials: li.generateSerials,
            customSerialNumbers:
              li.id && customSerialLines[li.id] ? li.serialNumbers : undefined,
          })),
        },
      });
      if (cancelled || !data?.previews) return;
      const byId = new Map(data.previews.map((p) => [p.lineId, p]));
      setLineItems((prev) =>
        prev.map((li) => {
          const p = li.id ? byId.get(li.id) : undefined;
          if (!p) return li;
          const keepCustom = li.id && customSerialLines[li.id] && (li.serialNumbers?.length ?? 0) === li.quantity;
          return {
            ...li,
            generateSerials: li.generateSerials ?? p.generateSerials,
            serialNumbers: keepCustom ? li.serialNumbers : p.serialNumbers,
          };
        })
      );
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, serialFingerprint]);

  const handleSaveAndPush = async () => {
    if (!selectedVendorId) {
      setError("Please select a vendor before proceeding.");
      return;
    }
    if (!invoiceNumber.trim()) {
      setError("Invoice number is required.");
      return;
    }
    if (lineItems.length === 0) {
      setError("Invoice must contain at least one line item.");
      return;
    }
    if (uncertainCount > 0) {
      setError(`Confirm or re-match the ${uncertainCount} uncertain item match${uncertainCount === 1 ? "" : "es"} before saving.`);
      return;
    }
    if (hasNewItems) {
      if (!unit.trim() || !salesAccountId || !purchaseAccountId || !inventoryAccountId) {
        setError("New items require a unit and Zoho Books sales, purchase, and inventory accounts.");
        return;
      }
      for (const [idx, li] of lineItems.entries()) {
        if (li.matchedProductId) continue;
        if (!li.proposedSku || !/^(?:[A-Z0-9]+-)?[1-9][0-9]*$/i.test(li.proposedSku.trim())) {
          setError(`Line ${idx + 1}: enter a valid SKU (e.g. 40005 or C16-40005).`);
          return;
        }
        if (!li.sellingPrice || !Number.isFinite(li.sellingPrice) || li.sellingPrice <= 0) {
          setError(`Line ${idx + 1}: enter a valid selling price for the new item.`);
          return;
        }
        if (!li.brandId || !li.categoryId) {
          setError(`Line ${idx + 1}: choose a brand and category for the new item.`);
          return;
        }
      }
    }

    setSaving(true);
    setError(null);

    try {
      const payload = {
        vendorId: selectedVendorId,
        invoiceNumber,
        invoiceDate,
        dueDate: dueDate || invoiceDate,
        referenceNumber,
        lineItems: lineItems.map((li) => ({
          ...li,
          // Only lock explicit serials when manually edited via "Edit serials"; otherwise let
          // the backend allocate sequential atomic blocks after item matching/creation finishes.
          serialNumbers:
            li.id && customSerialLines[li.id] ? li.serialNumbers : undefined,
        })),
        taxType: invoiceData?.invoice?.taxType,
        totals: {
          subTotal,
          taxTotal,
          grandTotal,
        },
        unit: unit.trim(),
        salesAccountId,
        purchaseAccountId,
        inventoryAccountId,
        fileBase64,
        fileName: file?.name,
      };

      const res = await fetch("/api/inbound/create-from-invoice", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = await res.json().catch(() => ({}));

      if (!res.ok || !json?.data) {
        if (Array.isArray(json?.resolvedLines) && json.resolvedLines.length > 0) {
          const byId = new Map<string, { matchedProductId: string; matchedProductName: string; matchedProductSku: string }>(
            json.resolvedLines
              .filter((r: { id?: string }) => Boolean(r.id))
              .map((r: { id: string; matchedProductId: string; matchedProductName: string; matchedProductSku: string }) => [r.id, r])
          );
          setLineItems((prev) =>
            prev.map((li) => {
              const resolved = li.id ? byId.get(li.id) : undefined;
              if (!resolved) return li;
              return {
                ...li,
                matchedProductId: resolved.matchedProductId,
                matchedProductName: resolved.matchedProductName,
                matchedProductSku: resolved.matchedProductSku,
                matchStatus: "confirmed",
                proposedSku: null,
              };
            })
          );
          throw new Error(
            `${json.error || "Failed to import invoice"} (Already-created items were saved so retrying will not duplicate them.)`
          );
        }
        throw new Error(json?.error || "Failed to import invoice");
      }

      const data = json.data as {
        inboundShipmentId: string;
        shipmentNo: string;
        vendorBillId: string;
        zohoBillId: string | null;
        zohoBillNumber: string | null;
        notice?: string | null;
      };

      setSuccessInfo({
        shipmentNo: data.shipmentNo,
        inboundShipmentId: data.inboundShipmentId,
        zohoBillNumber: data.zohoBillNumber,
        zohoBillId: data.zohoBillId,
        notice: data.notice,
      });

      onSuccess({ ...data, shipmentId: data.inboundShipmentId });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      log.error(`saving invoice error: ${errMsg}`, { error: errMsg });
      setError(errMsg || "Failed to import invoice");
    } finally {
      setSaving(false);
    }
  };

  const selectedVendor = vendors.find((v) => v.id === selectedVendorId);
  const isLinkedToZoho = Boolean(
    selectedVendor?.zohoVendorId ||
      (invoiceData?.matchedVendor?.id === selectedVendorId && invoiceData?.matchedVendor?.zohoVendorId)
  );

  return (
    <>
      <div className="flex items-center gap-2 w-full sm:w-auto">
        <Button
          type="button"
          variant="outline"
          size="md"
          onClick={() => {
            setIsOpen(true);
            setError(null);
            setSuccessInfo(null);
          }}
          className="w-full sm:w-auto justify-center min-h-[44px] sm:min-h-[38px] gap-1.5 border-blue-200 bg-blue-50/70 text-blue-950 hover:bg-blue-100/70 hover:border-blue-300 text-xs font-semibold"
        >
          <Sparkles className="h-4 w-4 text-blue-600" />
          <span>{isInward ? "Upload Bill PDF (AI)" : "Upload Vendor Invoice (AI)"}</span>
        </Button>
      </div>

      {isOpen && (
        <dialog
          ref={dialogRef}
          aria-labelledby="ai-invoice-dialog-title"
          onClose={() => setIsOpen(false)}
          className="m-auto w-[calc(100%-1.5rem)] max-w-5xl rounded-xl border border-slate-300 bg-white p-0 text-slate-900 shadow-[0_20px_25px_-5px_rgba(15,23,42,0.12),0_8px_10px_-6px_rgba(15,23,42,0.08)] [overscroll-behavior:contain] backdrop:bg-slate-900/40 backdrop:[overflow:hidden] backdrop:[overscroll-behavior:contain]"
        >
          <div className="flex flex-col max-h-[90vh] overflow-hidden">
            {/* Modal Header */}
            <div className="flex items-center justify-between gap-3 px-5 py-4 border-b border-slate-200 bg-slate-50">
              <div className="flex items-center gap-2.5 min-w-0">
                <span className="h-9 w-9 rounded-lg bg-blue-50 border border-blue-200 text-blue-700 inline-flex items-center justify-center shrink-0">
                  <FileText className="h-4 w-4" />
                </span>
                <div className="min-w-0">
                  <p className="text-[11px] font-semibold uppercase tracking-[0.06em] text-slate-400">
                    AI Procurement Extraction
                  </p>
                  <h1 id="ai-invoice-dialog-title" className="text-base sm:text-lg font-bold tracking-tight text-slate-900 truncate">
                    Vendor Invoice Review &amp; Zoho Books Sync
                  </h1>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setShowPromptPanel((prev) => !prev);
                    setPromptNotice(null);
                  }}
                  className="min-h-[36px] text-xs gap-1.5"
                >
                  <Sparkles className="h-3.5 w-3.5 text-blue-600" />
                  <span>{showPromptPanel ? "Hide Prompt" : "Matching Prompt"}</span>
                </Button>
                <button
                  type="button"
                  aria-label="Close invoice extraction dialog"
                  onClick={closeModal}
                  className="min-h-[40px] min-w-[40px] rounded-lg inline-flex items-center justify-center text-slate-500 hover:bg-slate-200/70 hover:text-slate-900 transition-colors focus-ring"
                >
                  <X className="h-5 w-5" />
                </button>
              </div>
            </div>

            {/* Modal Body */}
            <div className="p-4 sm:p-6 overflow-y-auto flex-1 space-y-5">
              {/* Fast Local OPS Catalog & Zoho Sync Health Bar */}
              <div className="rounded-lg border border-slate-200 bg-slate-50/80 px-3.5 py-2.5 text-xs space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 text-slate-700">
                    <span className="inline-flex items-center gap-1.5 font-semibold text-slate-900">
                      <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" />
                      OPS Catalog: {(zohoSyncState?.opsActiveCount ?? 0).toLocaleString("en-IN")} items
                    </span>
                    <span className="text-slate-400">·</span>
                    <span className="text-slate-500">
                      {zohoSyncState?.lastSyncedAt
                        ? `Zoho synced ${new Date(zohoSyncState.lastSyncedAt).toLocaleString("en-IN", {
                            day: "2-digit",
                            month: "short",
                            hour: "2-digit",
                            minute: "2-digit",
                          })}`
                        : "Zoho catalog not yet full-synced"}
                    </span>
                    {(zohoSyncState?.issuesCount ?? 0) > 0 && (
                      <button
                        type="button"
                        onClick={() => setShowSyncIssues((prev) => !prev)}
                        className="inline-flex items-center gap-1 rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-800 hover:bg-amber-100 cursor-pointer"
                      >
                        <AlertTriangle className="h-3 w-3" />
                        {zohoSyncState!.issuesCount} Zoho Sync Issue{zohoSyncState!.issuesCount === 1 ? "" : "s"}
                      </button>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={syncingZohoCatalog}
                      onClick={() => void handleSyncZohoCatalog("delta")}
                      className="h-7 px-2.5 text-[11px] gap-1 bg-white"
                    >
                      <RefreshCw className={`h-3 w-3 ${syncingZohoCatalog ? "animate-spin" : ""}`} />
                      {syncingZohoCatalog ? "Syncing Zoho…" : "Sync New Zoho Items"}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={syncingZohoCatalog}
                      onClick={() => void handleSyncZohoCatalog("full")}
                      className="h-7 px-2.5 text-[11px] bg-white text-slate-600"
                    >
                      Full Zoho Sync
                    </Button>
                  </div>
                </div>

                {showSyncIssues && zohoSyncState && zohoSyncState.issues.length > 0 && (
                  <div className="rounded-md border border-amber-200 bg-white p-2.5 space-y-1.5 max-h-40 overflow-y-auto">
                    <div className="text-[11px] font-bold text-amber-900">
                      Zoho ↔ BCH OPS Catalog Issues (auto-handled safely in OPS so matching stays fast):
                    </div>
                    {zohoSyncState.issues.map((iss) => (
                      <div
                        key={`${iss.kind}:${iss.zohoItemId}`}
                        className="flex flex-wrap items-baseline justify-between gap-2 border-t border-slate-100 pt-1 text-[11px]"
                      >
                        <span className="font-medium text-slate-800">{iss.zohoName}</span>
                        <span className="text-slate-500">{iss.detail}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
              {showPromptPanel && (
                <div className="p-4 rounded-lg bg-slate-50 border border-slate-200 space-y-3">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div>
                      <h2 className="text-xs font-bold uppercase tracking-[0.04em] text-slate-800">
                        AI Product Matching Prompt
                      </h2>
                      <p className="text-[11px] text-slate-500">
                        View the base rules and add custom supplier/model matching instructions saved for all future invoices.
                      </p>
                    </div>
                  </div>
                  {basePrompt && (
                    <div>
                      <label className="block text-[10px] font-semibold uppercase tracking-[0.04em] text-slate-500 mb-1">
                        Base System Prompt (Read-only)
                      </label>
                      <pre className="whitespace-pre-wrap rounded-md border border-slate-200 bg-white p-2.5 text-[11px] text-slate-600 font-mono max-h-32 overflow-y-auto">
                        {basePrompt}
                      </pre>
                    </div>
                  )}
                  <div>
                    <label
                      htmlFor="additional-match-prompt"
                      className="block text-[10px] font-semibold uppercase tracking-[0.04em] text-slate-600 mb-1"
                    >
                      Additional Matching Rules (Saved)
                    </label>
                    <textarea
                      id="additional-match-prompt"
                      rows={3}
                      value={additionalPrompt}
                      onChange={(e) => setAdditionalPrompt(e.target.value)}
                      placeholder="e.g. 21S means MS (Multi-Speed); CULTSPORT BRAVE 16T = BRAVE 16T; ignore color suffix if only one variant exists..."
                      className="w-full rounded-md border border-slate-300 bg-white p-2 text-xs text-slate-900 focus:outline-none focus:border-slate-900"
                    />
                  </div>
                  {promptNotice && (
                    <p className="text-xs font-medium text-emerald-700">{promptNotice}</p>
                  )}
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={savingPrompt}
                      onClick={() => handleSavePrompt(false)}
                      className="min-h-[34px] text-xs"
                    >
                      {savingPrompt ? "Saving…" : "Save Prompt"}
                    </Button>
                    {lineItems.length > 0 && (
                      <Button
                        type="button"
                        size="sm"
                        variant="default"
                        disabled={savingPrompt}
                        onClick={() => handleSavePrompt(true)}
                        className="min-h-[34px] text-xs gap-1.5"
                      >
                        <Sparkles className="h-3.5 w-3.5" />
                        {savingPrompt ? "Re-matching…" : "Save & Re-match Lines"}
                      </Button>
                    )}
                  </div>
                </div>
              )}

              {(error || setupError) && (
                <div className="p-3.5 rounded-lg bg-red-50 border border-red-200 text-red-700 text-sm flex items-start gap-2.5">
                  <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-red-600" />
                  <div className="font-medium text-xs sm:text-sm">{error || setupError}</div>
                </div>
              )}

              {successInfo ? (
                <div className="py-10 px-4 text-center space-y-4">
                  <div className="inline-flex items-center justify-center h-14 w-14 rounded-full bg-green-50 border border-green-200 text-green-700 mb-1">
                    <CheckCircle2 className="h-8 w-8" />
                  </div>
                  <h2 className="text-xl font-bold text-slate-900">
                    Inbound Shipment Created
                  </h2>
                  <p className="text-slate-600 max-w-md mx-auto text-sm">
                    Inbound <span className="font-semibold font-mono tabular-nums text-slate-900">{successInfo.shipmentNo}</span> is ready for approval and bin receiving.
                  </p>
                  {successInfo.notice && (
                    <p className="text-xs text-slate-500">{successInfo.notice}</p>
                  )}
                  {successInfo.zohoBillNumber && (
                    <div className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg bg-blue-50 border border-blue-200 text-blue-800 text-xs sm:text-sm font-medium">
                      <CheckCircle2 className="h-4 w-4 text-blue-700" />
                      Zoho Books Bill: <span className="font-bold font-mono tabular-nums">{successInfo.zohoBillNumber}</span>
                    </div>
                  )}

                  <div className="pt-4 flex flex-wrap justify-center gap-2.5">
                    <Button
                      type="button"
                      onClick={() => {
                        closeModal();
                        window.location.href = `/inbound/${successInfo.inboundShipmentId}`;
                      }}
                      variant="default"
                      className="min-h-[44px] gap-2 bg-[#185ad8] hover:bg-[#1047b3] text-white"
                    >
                      Open Inbound Record
                      <ExternalLink className="h-4 w-4" />
                    </Button>
                    <Button type="button" variant="outline" className="min-h-[44px]" onClick={closeModal}>
                      Close
                    </Button>
                  </div>
                </div>
              ) : !invoiceData ? (
                /* Step 1: Upload Dropzone */
                <div className="space-y-4">
                  <div
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={(e) => {
                      e.preventDefault();
                      const dropped = e.dataTransfer.files[0];
                      if (dropped) handleFileSelect(dropped);
                    }}
                    className="border-2 border-dashed border-slate-300 rounded-xl p-8 sm:p-10 text-center bg-slate-50/60 hover:border-slate-900 hover:bg-slate-50 transition-colors cursor-pointer"
                    onClick={() => {
                      const input = document.createElement("input");
                      input.type = "file";
                      input.accept = ".pdf,.png,.jpg,.jpeg,.webp";
                      input.onchange = (e) => {
                        const target = e.target as HTMLInputElement;
                        if (target.files?.[0]) handleFileSelect(target.files[0]);
                      };
                      input.click();
                    }}
                  >
                    {extracting ? (
                      <div className="py-6 space-y-2.5">
                        <Loader2 className="h-9 w-9 text-blue-600 animate-spin mx-auto" />
                        <div className="text-sm sm:text-base font-semibold text-slate-900">
                          AI is analyzing invoice and extracting line items...
                        </div>
                        <div className="text-xs text-slate-500">
                          Reading vendor details, HSN codes, unit rates, and GST calculations
                        </div>
                      </div>
                    ) : (
                      <div className="space-y-3">
                        <div className="inline-flex items-center justify-center h-12 w-12 rounded-lg bg-blue-50 border border-blue-200 text-blue-600 mx-auto">
                          <Upload className="h-5 w-5" />
                        </div>
                        <div className="text-sm text-slate-700">
                          <span className="font-semibold text-slate-900 underline underline-offset-2">Click to upload</span> or drag and drop vendor invoice PDF / image
                        </div>
                        <p className="text-xs text-slate-500">
                          PDF, PNG, JPG up to 25MB (e.g. EMotorad, Cultsport, Hero Tax Invoices)
                        </p>
                      </div>
                    )}
                  </div>
                </div>
              ) : (
                /* Step 2: Invoice Review & Edit */
                <div className="space-y-5">
                  {/* Vendor & Header Cards */}
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    {/* Vendor Box */}
                    <div className="p-4 rounded-lg bg-slate-50 border border-slate-200 space-y-3">
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <label htmlFor="ai-inv-vendor" className="text-[11px] font-semibold uppercase tracking-[0.04em] text-slate-600 flex items-center gap-1.5">
                          <Building className="h-3.5 w-3.5" />
                          Vendor / Supplier
                        </label>
                        <div className="flex items-center gap-1.5">
                          {selectedVendor?.id ? (
                            <>
                              <Badge variant="success" className="text-[10px]">
                                Matched in DB
                              </Badge>
                              {isLinkedToZoho ? (
                                <Badge variant="info" className="text-[10px]">
                                  Linked in Zoho
                                </Badge>
                              ) : (
                                <Badge variant="default" className="text-[10px]">
                                  Auto-links in Zoho
                                </Badge>
                              )}
                            </>
                          ) : (
                            <Badge variant="warning" className="text-[10px]">
                              Select Vendor
                            </Badge>
                          )}
                        </div>
                      </div>
                      <select
                        id="ai-inv-vendor"
                        value={selectedVendorId}
                        onChange={(e) => setSelectedVendorId(e.target.value)}
                        className="w-full min-h-[40px] text-sm font-medium border border-slate-300 rounded-lg bg-white px-3 text-slate-900 focus:outline-none focus:border-slate-900 focus:ring-1 focus:ring-slate-900"
                      >
                        <option value="">-- Choose matching vendor --</option>
                        {vendors.map((v) => (
                          <option key={v.id} value={v.id}>
                            {v.name}
                          </option>
                        ))}
                      </select>
                      {invoiceData.vendor.gstin && (
                        <div className="text-xs text-slate-500">
                          Invoice GSTIN: <span className="font-mono font-semibold text-slate-800 tabular-nums">{invoiceData.vendor.gstin}</span>
                        </div>
                      )}
                    </div>

                    {/* Invoice Meta Box */}
                    <div className="p-4 rounded-lg bg-slate-50 border border-slate-200">
                      <div className="grid grid-cols-2 gap-3">
                        <div>
                          <label htmlFor="ai-inv-number" className="text-[11px] font-semibold uppercase tracking-[0.04em] text-slate-600">
                            Invoice No *
                          </label>
                          <Input
                            id="ai-inv-number"
                            value={invoiceNumber}
                            autoCorrect="off"
                            autoCapitalize="none"
                            spellCheck={false}
                            onChange={(e) => setInvoiceNumber(e.target.value)}
                            className="h-9 text-xs sm:text-sm font-mono font-medium mt-1 tabular-nums"
                            placeholder="e.g. 27-EM-2627-14004"
                          />
                        </div>
                        <div>
                          <label htmlFor="ai-inv-date" className="text-[11px] font-semibold uppercase tracking-[0.04em] text-slate-600">
                            Invoice Date *
                          </label>
                          <Input
                            id="ai-inv-date"
                            type="date"
                            value={invoiceDate}
                            onChange={(e) => setInvoiceDate(e.target.value)}
                            className="h-9 text-xs sm:text-sm mt-1 tabular-nums"
                          />
                        </div>
                        <div>
                          <label htmlFor="ai-inv-due" className="text-[11px] font-semibold uppercase tracking-[0.04em] text-slate-600">
                            Due Date
                          </label>
                          <Input
                            id="ai-inv-due"
                            type="date"
                            value={dueDate}
                            onChange={(e) => setDueDate(e.target.value)}
                            className="h-9 text-xs sm:text-sm mt-1 tabular-nums"
                          />
                        </div>
                        <div>
                          <label htmlFor="ai-inv-ref" className="text-[11px] font-semibold uppercase tracking-[0.04em] text-slate-600">
                            Order / Ref No
                          </label>
                          <Input
                            id="ai-inv-ref"
                            value={referenceNumber}
                            autoCorrect="off"
                            autoCapitalize="none"
                            spellCheck={false}
                            onChange={(e) => setReferenceNumber(e.target.value)}
                            className="h-9 text-xs sm:text-sm font-mono mt-1 tabular-nums"
                            placeholder="e.g. ORD/2627/666"
                          />
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Line Items Table */}
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <h2 className="text-sm font-bold text-slate-900">
                        Extracted Line Items ({lineItems.length})
                      </h2>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={addLineItem}
                        className="min-h-[36px] text-xs gap-1"
                      >
                        <Plus className="h-3.5 w-3.5" />
                        Add Line
                      </Button>
                    </div>

                    <div
                      tabIndex={0}
                      role="region"
                      aria-label="Extracted invoice line items"
                      className="border border-slate-200 rounded-lg overflow-x-auto bg-white"
                    >
                      <table className="w-full text-xs text-left border-collapse">
                        <thead className="bg-slate-50 text-[11px] text-slate-600 uppercase tracking-[0.04em] font-semibold border-b border-slate-300">
                          <tr>
                            <th className="py-2.5 px-3 min-w-[260px]">Item Description & DB Product Match</th>
                            <th className="py-2.5 px-2 w-24">HSN</th>
                            <th className="py-2.5 px-2 w-20 text-right">Qty</th>
                            <th className="py-2.5 px-2 w-28 text-right">Unit Rate (₹)</th>
                            <th className="py-2.5 px-2 w-20 text-right">GST %</th>
                            <th className="py-2.5 px-2 w-24 text-right">Tax (₹)</th>
                            <th className="py-2.5 px-3 w-28 text-right">Total (₹)</th>
                            <th className="py-2.5 px-2 w-10 text-center"><span className="sr-only">Remove</span></th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-200 font-medium">
                          {lineItems.map((li) => (
                            <tr key={li.id} className="hover:bg-slate-50/80 transition-colors">
                              <td className="p-2 align-top">
                                <Input
                                  aria-label="Item description"
                                  value={li.name}
                                  onChange={(e) => updateLineItem(li.id!, { name: e.target.value })}
                                  className="h-8 text-xs font-medium"
                                />

                                {/* Matched Product Badge & Re-match Button */}
                                <div className="mt-1 flex items-center gap-1.5 flex-wrap">
                                  {li.matchedProductId && li.matchStatus === "uncertain" ? (
                                    <>
                                      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium bg-amber-50 text-amber-800 border border-amber-300">
                                        <AlertTriangle className="h-3 w-3" />
                                        Uncertain match: <span className="font-mono font-semibold">{li.matchedProductSku || "SKU"}</span> —{" "}
                                        <span className="truncate max-w-[140px]">{li.matchedProductName}</span>
                                      </span>
                                      <button
                                        type="button"
                                        onClick={() => confirmLineMatch(li.id!)}
                                        className="text-[10px] font-semibold text-emerald-700 hover:underline inline-flex items-center gap-0.5"
                                      >
                                        <Check className="h-2.5 w-2.5" />
                                        Confirm
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => selectMatchedProduct(li.id!, null)}
                                        className="text-[10px] text-amber-700 hover:underline"
                                      >
                                        Treat as new
                                      </button>
                                    </>
                                  ) : li.matchedProductId ? (
                                    <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium bg-emerald-50 text-emerald-700 border border-emerald-200">
                                      <Check className="h-3 w-3" />
                                      <span className="font-mono font-semibold">{li.matchedProductSku || "SKU"}</span>:{" "}
                                      <span className="truncate max-w-[140px]">{li.matchedProductName}</span>
                                    </span>
                                  ) : (
                                    <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium bg-blue-50 text-blue-700 border border-blue-200">
                                      <Tag className="h-3 w-3" />
                                      New Item (Creates in Zoho &amp; DB)
                                    </span>
                                  )}

                                  <button
                                    type="button"
                                    onClick={() =>
                                      activeSearchLineId === li.id
                                        ? setActiveSearchLineId(null)
                                        : handleOpenProductSearch(li.id!, li.name)
                                    }
                                    className="text-[10px] text-blue-600 hover:underline inline-flex items-center gap-0.5 ml-1"
                                  >
                                    <Search className="h-2.5 w-2.5" />
                                    {li.matchedProductId ? "Change match" : "Match to existing"}
                                  </button>
                                </div>

                                {/* Required new-item fields when creating a missing item */}
                                {!li.matchedProductId && (
                                  <div className="mt-2 grid grid-cols-2 sm:grid-cols-4 gap-1.5 p-2 rounded bg-slate-50 border border-slate-200">
                                    <div>
                                      <label className="block text-[10px] font-semibold text-slate-600">SKU *</label>
                                      <Input
                                        type="text"
                                        value={li.proposedSku || ""}
                                        onChange={(e) =>
                                          updateLineItem(li.id!, {
                                            proposedSku: e.target.value.toUpperCase().replace(/[^A-Z0-9-]/g, ""),
                                          })
                                        }
                                        placeholder="e.g. C16-40005"
                                        className="h-7 text-[11px] font-mono mt-0.5"
                                      />
                                    </div>
                                    <div>
                                      <label className="block text-[10px] font-semibold text-slate-600">Selling ₹ *</label>
                                      <Input
                                        type="number"
                                        step="0.01"
                                        value={li.sellingPrice ?? ""}
                                        onChange={(e) => updateLineItem(li.id!, { sellingPrice: parseFloat(e.target.value) || null })}
                                        placeholder="MRP / Rate"
                                        className="h-7 text-[11px] tabular-nums mt-0.5"
                                      />
                                    </div>
                                    <div>
                                      <label className="block text-[10px] font-semibold text-slate-600">Brand *</label>
                                      <select
                                        value={li.brandId || ""}
                                        onChange={(e) => updateLineItem(li.id!, { brandId: e.target.value || null })}
                                        className="h-7 text-[11px] border border-slate-300 rounded-md bg-white w-full px-1 mt-0.5"
                                      >
                                        <option value="">-- Brand --</option>
                                        {(setupData?.brands || []).map((b) => (
                                          <option key={b.id} value={b.id}>{b.name}</option>
                                        ))}
                                      </select>
                                    </div>
                                    <div>
                                      <label className="block text-[10px] font-semibold text-slate-600">Category *</label>
                                      <select
                                        value={li.categoryId || ""}
                                        onChange={(e) => {
                                          const nextCategoryId = e.target.value || null;
                                          const nextSku = li.proposedSku
                                            ? formatSkuWithCategory(li.proposedSku, nextCategoryId, setupData?.categories)
                                            : li.proposedSku;
                                          updateLineItem(li.id!, { categoryId: nextCategoryId, proposedSku: nextSku });
                                        }}
                                        className="h-7 text-[11px] border border-slate-300 rounded-md bg-white w-full px-1 mt-0.5"
                                      >
                                        <option value="">-- Category --</option>
                                        {(setupData?.categories || []).map((c) => (
                                          <option key={c.id} value={c.id}>{c.name}</option>
                                        ))}
                                      </select>
                                    </div>
                                  </div>
                                )}

                                {/* Per-line Zoho Serial Number Preview & Toggle */}
                                <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11px]">
                                  <label className="inline-flex items-center gap-1.5 cursor-pointer select-none text-slate-700">
                                    <input
                                      type="checkbox"
                                      checked={Boolean(li.generateSerials)}
                                      onChange={(e) => {
                                        const checked = e.target.checked;
                                        if (li.id) {
                                          setCustomSerialLines((prev) => ({ ...prev, [li.id!]: false }));
                                        }
                                        updateLineItem(li.id!, {
                                          generateSerials: checked,
                                          serialNumbers: checked ? li.serialNumbers : [],
                                        });
                                      }}
                                      className="h-3.5 w-3.5 rounded border-slate-300 accent-slate-900"
                                    />
                                    <span className="font-medium">Generate Zoho Serials</span>
                                  </label>

                                  {li.generateSerials && (
                                    <>
                                      {li.serialNumbers && li.serialNumbers.length > 0 ? (
                                        <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-800 border border-indigo-200 font-mono text-[10px]">
                                          {li.serialNumbers.length === 1
                                            ? li.serialNumbers[0]
                                            : `${li.serialNumbers[0]} … ${li.serialNumbers[li.serialNumbers.length - 1]} (${li.serialNumbers.length})`}
                                        </span>
                                      ) : (
                                        <span className="text-[10px] text-slate-500">
                                          Enter SKU to preview serials
                                        </span>
                                      )}
                                      <button
                                        type="button"
                                        onClick={() =>
                                          setEditingSerialLineId(editingSerialLineId === li.id ? null : li.id!)
                                        }
                                        className="text-[10px] text-blue-600 hover:underline"
                                      >
                                        {editingSerialLineId === li.id ? "Done" : "Edit serials"}
                                      </button>
                                    </>
                                  )}
                                </div>

                                {li.generateSerials && editingSerialLineId === li.id && (
                                  <div className="mt-1.5 p-2 rounded bg-slate-50 border border-slate-200 space-y-1">
                                    <label className="block text-[10px] font-semibold text-slate-600">
                                      Serial numbers (one per line or comma-separated, must match qty {li.quantity})
                                    </label>
                                    <textarea
                                      rows={2}
                                      value={(li.serialNumbers || []).join(", ")}
                                      onChange={(e) => {
                                        const parsed = e.target.value
                                          .split(/[\n,]+/)
                                          .map((s) => s.trim())
                                          .filter(Boolean);
                                        if (li.id) {
                                          setCustomSerialLines((prev) => ({ ...prev, [li.id!]: true }));
                                        }
                                        updateLineItem(li.id!, { serialNumbers: parsed });
                                      }}
                                      className="w-full rounded border border-slate-300 bg-white p-1.5 text-[11px] font-mono"
                                    />
                                  </div>
                                )}

                                {/* Inline Search Dropdown */}
                                {activeSearchLineId === li.id && (
                                  <div className="mt-2 p-2 bg-white border border-blue-200 rounded shadow-md text-xs space-y-2 relative z-10">
                                    <div className="flex items-center gap-1">
                                      <Input
                                        value={searchQuery}
                                        onChange={(e) => {
                                          setSearchQuery(e.target.value);
                                          void triggerProductSearch(e.target.value);
                                        }}
                                        placeholder="Type SKU or product name..."
                                        className="h-7 text-xs"
                                        autoFocus
                                      />
                                      <Button
                                        type="button"
                                        variant="ghost"
                                        size="sm"
                                        onClick={() => setActiveSearchLineId(null)}
                                        className="h-7 w-7 p-0"
                                      >
                                        <X className="h-3.5 w-3.5" />
                                      </Button>
                                    </div>

                                    {searchingProduct ? (
                                      <div className="py-2 text-center text-slate-400 flex items-center justify-center gap-1">
                                        <Loader2 className="h-3 w-3 animate-spin" />
                                        <span>Searching catalog &amp; Zoho...</span>
                                      </div>
                                    ) : searchResults.length > 0 ? (
                                      <div className="max-h-44 overflow-y-auto divide-y divide-slate-100">
                                        {searchResults.map((p) => (
                                          <button
                                            key={p.id}
                                            type="button"
                                            onClick={() => selectMatchedProduct(li.id!, p)}
                                            className="w-full text-left p-1.5 hover:bg-blue-50 rounded flex items-center justify-between gap-2"
                                          >
                                            <span className="truncate font-medium text-slate-800">{p.name}</span>
                                            <span className="shrink-0 font-mono text-[10px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-700">
                                              {p.sku}
                                            </span>
                                          </button>
                                        ))}
                                      </div>
                                    ) : searchQuery.length >= 2 ? (
                                      <div className="py-1 text-center text-slate-400">
                                        No matching products found
                                      </div>
                                    ) : (
                                      <div className="py-1 text-center text-slate-400">
                                        Type at least 2 characters to search
                                      </div>
                                    )}

                                    <div className="pt-1 border-t border-slate-100 flex justify-between items-center">
                                      <button
                                        type="button"
                                        onClick={() => selectMatchedProduct(li.id!, null)}
                                        className="text-[10px] text-amber-600 hover:underline"
                                      >
                                        Unlink (Treat as new product)
                                      </button>
                                    </div>
                                  </div>
                                )}
                              </td>
                              <td className="p-2">
                                <Input
                                  aria-label="HSN code"
                                  value={li.hsn || ""}
                                  autoCorrect="off"
                                  autoCapitalize="none"
                                  spellCheck={false}
                                  onChange={(e) => updateLineItem(li.id!, { hsn: e.target.value })}
                                  className="h-8 text-xs font-mono tabular-nums"
                                  placeholder="HSN"
                                />
                              </td>
                              <td className="p-2">
                                <Input
                                  aria-label="Quantity"
                                  type="number"
                                  value={li.quantity}
                                  onChange={(e) => updateLineItem(li.id!, { quantity: parseInt(e.target.value) || 1 })}
                                  className="h-8 text-xs text-right tabular-nums"
                                  min={1}
                                />
                              </td>
                              <td className="p-2">
                                <Input
                                  aria-label="Unit rate"
                                  type="number"
                                  step="0.01"
                                  value={li.rate}
                                  onChange={(e) => updateLineItem(li.id!, { rate: parseFloat(e.target.value) || 0 })}
                                  className="h-8 text-xs text-right tabular-nums"
                                />
                              </td>
                              <td className="p-2">
                                <select
                                  aria-label="GST percentage"
                                  value={li.gstPercent}
                                  onChange={(e) => updateLineItem(li.id!, { gstPercent: parseFloat(e.target.value) || 0 })}
                                  className="h-8 text-xs border border-slate-300 rounded-md bg-white w-full text-right px-1.5 tabular-nums focus:outline-none focus:border-slate-900"
                                >
                                  <option value={0}>0%</option>
                                  <option value={5}>5%</option>
                                  <option value={12}>12%</option>
                                  <option value={18}>18%</option>
                                  <option value={28}>28%</option>
                                </select>
                              </td>
                              <td className="p-2 text-right text-slate-600 font-mono tabular-nums whitespace-nowrap">
                                {li.taxAmount.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                              </td>
                              <td className="p-2 text-right font-bold text-slate-900 font-mono tabular-nums whitespace-nowrap">
                                {li.total.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                              </td>
                              <td className="p-2 text-center">
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  aria-label="Remove line item"
                                  onClick={() => removeLineItem(li.id!)}
                                  className="h-8 w-8 p-0 text-red-600 hover:text-red-700 hover:bg-red-50"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </Button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  {/* Zoho New-Item Settings & Totals Summary */}
                  <div className="flex flex-col lg:flex-row items-start lg:items-end justify-between gap-4 p-4 rounded-lg bg-slate-50 border border-slate-200">
                    <div className="space-y-2.5 flex-1 w-full">
                      {hasNewItems ? (
                        <>
                          <div className="flex items-center justify-between gap-2 flex-wrap">
                            <span className="text-xs font-bold uppercase tracking-[0.04em] text-slate-700">
                              Zoho Books New-Item Defaults
                            </span>
                            {setupData && !setupData.nextSku && (
                              <a href="/settings/product-sku" className="text-xs font-medium text-blue-600 hover:underline">
                                Set next numeric SKU in Settings → Product SKU
                              </a>
                            )}
                          </div>
                          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
                            <div>
                              <label className="block text-[10px] font-semibold text-slate-600">Unit *</label>
                              <Input
                                value={unit}
                                onChange={(e) => setUnit(e.target.value)}
                                placeholder="pcs"
                                className="h-8 text-xs mt-0.5"
                              />
                            </div>
                            <div>
                              <label className="block text-[10px] font-semibold text-slate-600">Sales Account *</label>
                              <select
                                value={salesAccountId}
                                onChange={(e) => setSalesAccountId(e.target.value)}
                                className="h-8 text-xs border border-slate-300 rounded-md bg-white w-full px-2 mt-0.5"
                              >
                                <option value="">-- Select --</option>
                                {(setupData?.accounts || []).map((a) => (
                                  <option key={a.id} value={a.id}>{a.name}</option>
                                ))}
                              </select>
                            </div>
                            <div>
                              <label className="block text-[10px] font-semibold text-slate-600">Purchase Account *</label>
                              <select
                                value={purchaseAccountId}
                                onChange={(e) => setPurchaseAccountId(e.target.value)}
                                className="h-8 text-xs border border-slate-300 rounded-md bg-white w-full px-2 mt-0.5"
                              >
                                <option value="">-- Select --</option>
                                {(setupData?.accounts || []).map((a) => (
                                  <option key={a.id} value={a.id}>{a.name}</option>
                                ))}
                              </select>
                            </div>
                            <div>
                              <label className="block text-[10px] font-semibold text-slate-600">Inventory Account *</label>
                              <select
                                value={inventoryAccountId}
                                onChange={(e) => setInventoryAccountId(e.target.value)}
                                className="h-8 text-xs border border-slate-300 rounded-md bg-white w-full px-2 mt-0.5"
                              >
                                <option value="">-- Select --</option>
                                {(setupData?.accounts || []).map((a) => (
                                  <option key={a.id} value={a.id}>{a.name}</option>
                                ))}
                              </select>
                            </div>
                          </div>
                        </>
                      ) : (
                        <p className="text-xs text-slate-600">
                          All items match existing products. Submitting will create the Zoho Books draft bill (with PDF attached) and open the Inbound shipment.
                        </p>
                      )}
                    </div>

                    <div className="w-full sm:w-72 space-y-1.5 text-right text-xs tabular-nums">
                      <div className="flex justify-between text-slate-600">
                        <span>Taxable Subtotal:</span>
                        <span className="font-mono font-semibold text-slate-900">
                          ₹{subTotal.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                        </span>
                      </div>
                      <div className="flex justify-between text-slate-600">
                        <span>Tax Total:</span>
                        <span className="font-mono font-semibold text-slate-900">
                          ₹{taxTotal.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                        </span>
                      </div>
                      <div className="flex justify-between text-sm font-bold text-slate-900 pt-1.5 border-t border-slate-300">
                        <span>Grand Total:</span>
                        <span className="font-mono text-slate-900">
                          ₹{grandTotal.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                        </span>
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* Modal Footer */}
            {invoiceData && !successInfo && (
              <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-3.5 border-t border-slate-200 bg-slate-50">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setInvoiceData(null);
                    setFile(null);
                  }}
                  disabled={saving}
                  className="min-h-[40px]"
                >
                  Upload Different Invoice
                </Button>

                <div className="flex items-center gap-2">
                  <Button type="button" variant="ghost" onClick={closeModal} disabled={saving} className="min-h-[40px]">
                    Cancel
                  </Button>
                  <Button
                    type="button"
                    variant="success"
                    onClick={handleSaveAndPush}
                    disabled={saving || !selectedVendorId || lineItems.length === 0 || uncertainCount > 0}
                    className="min-h-[44px] gap-2"
                  >
                    {saving && <Loader2 className="h-4 w-4 animate-spin" />}
                    {hasNewItems ? "Create Zoho Items, Bill & Inbound" : "Create Zoho Bill & Inbound"}
                  </Button>
                </div>
              </div>
            )}
          </div>
        </dialog>
      )}
    </>
  );
}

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
import type { PrevalidateResult } from "@/lib/inward/invoice-prevalidate";
import type { VendorOption } from "./vendor-section";

const log = createLogger("inbound:invoice-review");

interface ItemSetupData {
  accounts: Array<{ id: string; name: string; type: string }>;
  accountsError?: string | null;
  brands: Array<{ id: string; name: string }>;
  categories: Array<{
    id: string;
    name: string;
    isNonStock?: boolean;
    isQuantityOnly?: boolean;
    trackingType?: string;
    skuPrefix?: string | null;
  }>;
  nextSku: string | null;
}

const NON_CYCLE_SKU_PREFIX_RE = /^(SPR|ACC|SVC|TOY|GOG|PKG|PART|SPARE|LAB|SER)-/i;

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

interface LearnedAliasRow {
  key: string;
  vendorId: string | null;
  vendorName?: string | null;
  rawLineName: string;
  normalizedLine: string;
  productId: string | null;
  productSku?: string | null;
  productName?: string | null;
  updatedAt: string;
}

function normalizeLineKeyClient(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/['"`]+/g, "")
    .replace(/[^a-z0-9.]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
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
  const [prevalidating, setPrevalidating] = useState(false);
  const [prevalidateResult, setPrevalidateResult] = useState<PrevalidateResult | null>(null);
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
      setSalesAccountId((prev) => {
        if (prev && data.accounts.some((a) => a.id === prev && ["income", "other_income"].includes(a.type))) {
          return prev;
        }
        return (
          data.accounts.find((a) => a.type === "income" && /^sales$/i.test(a.name.trim()))?.id ||
          data.accounts.find((a) => a.type === "income" && /sales/i.test(a.name))?.id ||
          data.accounts.find((a) => a.type === "income")?.id ||
          ""
        );
      });
      setPurchaseAccountId((prev) => {
        if (
          prev &&
          data.accounts.some((a) => a.id === prev && ["cost_of_goods_sold", "expense"].includes(a.type))
        ) {
          return prev;
        }
        return (
          data.accounts.find((a) => a.type === "cost_of_goods_sold" && /cost of goods sold/i.test(a.name))?.id ||
          data.accounts.find((a) => a.type === "cost_of_goods_sold")?.id ||
          data.accounts.find((a) => a.type === "expense" && /purchase|cogs/i.test(a.name))?.id ||
          ""
        );
      });
      setInventoryAccountId((prev) => {
        if (prev && data.accounts.some((a) => a.id === prev && a.type === "stock")) {
          return prev;
        }
        return (
          data.accounts.find((a) => a.type === "stock" && /inventory asset/i.test(a.name))?.id ||
          data.accounts.find((a) => a.type === "stock")?.id ||
          ""
        );
      });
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
  const [customSerialToggleLines, setCustomSerialToggleLines] = useState<Record<string, boolean>>({});
  const [quantityOnlyLineIds, setQuantityOnlyLineIds] = useState<Record<string, boolean>>({});
  const [serialPreviewLoading, setSerialPreviewLoading] = useState(false);
  const [serialPreviewWarning, setSerialPreviewWarning] = useState<string | null>(null);
  const [showPromptPanel, setShowPromptPanel] = useState(false);
  const [basePrompt, setBasePrompt] = useState("");
  const [additionalPrompt, setAdditionalPrompt] = useState("");
  const [savingPrompt, setSavingPrompt] = useState(false);
  const [promptNotice, setPromptNotice] = useState<string | null>(null);
  const [zohoSyncState, setZohoSyncState] = useState<ZohoCatalogSyncStatus | null>(null);
  const [syncingZohoCatalog, setSyncingZohoCatalog] = useState(false);
  const [showSyncIssues, setShowSyncIssues] = useState(false);
  const [learnedAliases, setLearnedAliases] = useState<LearnedAliasRow[]>([]);
  const [lineFilter, setLineFilter] = useState<"all" | "issues" | "matched" | "uncertain" | "new">("all");

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    const vParam = selectedVendorId ? `?vendorId=${encodeURIComponent(selectedVendorId)}` : "";
    apiTry<{ aliases: LearnedAliasRow[]; total: number }>(`/api/inbound/learned-match${vParam}`).then(
      ({ data }) => {
        if (cancelled || !data) return;
        setLearnedAliases(data.aliases || []);
      }
    );
    return () => {
      cancelled = true;
    };
  }, [isOpen, selectedVendorId]);

  const persistLearnedMatch = async (rawLineName: string, productId: string | null) => {
    const clean = (rawLineName || "").trim();
    if (clean.length < 2) return;
    const vendorName = vendors.find((v) => v.id === selectedVendorId)?.name || null;
    const { data } = await apiTry<{ aliases: LearnedAliasRow[]; total: number }>(
      "/api/inbound/learned-match",
      {
        method: "POST",
        json: {
          vendorId: selectedVendorId || null,
          vendorName,
          rawLineName: clean,
          productId,
        },
      }
    );
    if (data?.aliases) {
      setLearnedAliases(data.aliases);
    }
  };

  const handleRemoveLearnedAlias = async (key: string) => {
    const { data } = await apiTry<{ aliases: LearnedAliasRow[]; total: number }>(
      `/api/inbound/learned-match?key=${encodeURIComponent(key)}`,
      { method: "DELETE" }
    );
    if (data?.aliases) {
      setLearnedAliases(data.aliases);
    }
  };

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
        remembered?: boolean;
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
        if (li.id) {
          setCustomSerialLines((prev) => ({ ...prev, [li.id!]: false }));
          setCustomSerialToggleLines((prev) => ({ ...prev, [li.id!]: false }));
        }
        return {
          ...li,
          matchedProductId: m.matchedProductId,
          matchedProductName: m.matchedProductName,
          matchedProductSku: m.matchedProductSku,
          matchStatus: m.matchStatus,
          remembered: Boolean(m.remembered),
          proposedSku: null,
          generateSerials:
            m.matchedProductSku && NON_CYCLE_SKU_PREFIX_RE.test(m.matchedProductSku.trim())
              ? false
              : undefined,
          serialNumbers: undefined,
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
      const vendorParam = selectedVendorId
        ? `&preferVendorId=${encodeURIComponent(selectedVendorId)}`
        : "";
      const res = await fetch(
        `/api/products/search?q=${encodeURIComponent(query.trim())}&includeZoho=1${vendorParam}`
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
    const targetLine = lineItems.find((li) => li.id === lineId);
    const targetKey = targetLine ? normalizeLineKeyClient(targetLine.name) : "";

    if (!product) {
      setLineItems((prev) => {
        const next = prev.map((li) => {
          const isSameUnconfirmed =
            targetKey.length >= 2 &&
            normalizeLineKeyClient(li.name) === targetKey &&
            li.matchStatus !== "confirmed";
          if (li.id !== lineId && !isSameUnconfirmed) return li;
          if (li.id) {
            setCustomSerialLines((c) => ({ ...c, [li.id!]: false }));
            setCustomSerialToggleLines((c) => ({ ...c, [li.id!]: false }));
            setQuantityOnlyLineIds((c) => ({ ...c, [li.id!]: false }));
          }
          return {
            ...li,
            matchedProductId: null,
            matchedProductName: null,
            matchedProductSku: null,
            matchStatus: "new" as const,
            remembered: true,
            generateSerials: undefined,
            serialNumbers: undefined,
          };
        });
        return assignSequentialSkus(next, setupData?.nextSku ?? null, setupData?.categories);
      });
    } else {
      const productIsQtyPrefix = Boolean(product.sku && NON_CYCLE_SKU_PREFIX_RE.test(product.sku.trim()));
      setLineItems((prev) => {
        const next = prev.map((li) => {
          const isSameUnconfirmed =
            targetKey.length >= 2 &&
            normalizeLineKeyClient(li.name) === targetKey &&
            li.matchStatus !== "confirmed";
          if (li.id !== lineId && !isSameUnconfirmed) return li;
          if (li.id) {
            setCustomSerialLines((c) => ({ ...c, [li.id!]: false }));
            setCustomSerialToggleLines((c) => ({ ...c, [li.id!]: false }));
            setQuantityOnlyLineIds((c) => ({ ...c, [li.id!]: productIsQtyPrefix }));
          }
          return {
            ...li,
            matchedProductId: product.id,
            matchedProductName: product.name,
            matchedProductSku: product.sku,
            matchStatus: "confirmed" as const,
            remembered: true,
            proposedSku: null,
            generateSerials: productIsQtyPrefix ? false : undefined,
            serialNumbers: productIsQtyPrefix ? [] : undefined,
          };
        });
        return assignSequentialSkus(next, setupData?.nextSku ?? null, setupData?.categories);
      });
    }

    if (targetLine) {
      void persistLearnedMatch(targetLine.name, product?.id ?? null);
    }
    setActiveSearchLineId(null);
  };

  const confirmLineMatch = (lineId: string) => {
    const targetLine = lineItems.find((li) => li.id === lineId);
    if (!targetLine || !targetLine.matchedProductId) {
      updateLineItem(lineId, { matchStatus: "confirmed", remembered: true });
      return;
    }
    const targetKey = normalizeLineKeyClient(targetLine.name);
    const skuIsQty = Boolean(
      targetLine.matchedProductSku && NON_CYCLE_SKU_PREFIX_RE.test(targetLine.matchedProductSku.trim())
    );
    setLineItems((prev) =>
      prev.map((li) => {
        const isSameDuplicate =
          targetKey.length >= 2 &&
          normalizeLineKeyClient(li.name) === targetKey &&
          li.matchStatus !== "confirmed";
        if (li.id !== lineId && !isSameDuplicate) return li;
        if (li.id && li.id !== lineId) {
          setCustomSerialLines((c) => ({ ...c, [li.id!]: false }));
          setCustomSerialToggleLines((c) => ({ ...c, [li.id!]: false }));
        }
        return {
          ...li,
          matchedProductId: targetLine.matchedProductId,
          matchedProductName: targetLine.matchedProductName,
          matchedProductSku: targetLine.matchedProductSku,
          matchStatus: "confirmed" as const,
          remembered: true,
          proposedSku: null,
          ...(skuIsQty ? { generateSerials: false, serialNumbers: [] } : {}),
        };
      })
    );
    void persistLearnedMatch(targetLine.name, targetLine.matchedProductId);
  };

  // Calculations
  const subTotal = lineItems.reduce((acc, li) => acc + (li.rate || 0) * (li.quantity || 0), 0);
  const taxTotal = lineItems.reduce((acc, li) => acc + (li.taxAmount || 0), 0);
  const grandTotal = subTotal + taxTotal;

  const handleFileSelect = async (selectedFile: File) => {
    setFile(selectedFile);
    setError(null);
    setSerialPreviewWarning(null);
    setCustomSerialLines({});
    setCustomSerialToggleLines({});
    setQuantityOnlyLineIds({});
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
      const assigned = assignSequentialSkus(
        data.lineItems || [],
        setupData?.nextSku ?? null,
        setupData?.categories
      ).map((li) => {
        const sku = (li.matchedProductSku || li.proposedSku || "").trim();
        const catQtyOnly = Boolean(
          li.categoryId && setupData?.categories?.find((c) => c.id === li.categoryId)?.isQuantityOnly
        );
        const qtyOnly = Boolean((sku && NON_CYCLE_SKU_PREFIX_RE.test(sku)) || (!li.matchedProductId && catQtyOnly));
        return qtyOnly ? { ...li, generateSerials: false, serialNumbers: [] } : li;
      });
      setLineItems(assigned);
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
    if (error) setError(null);
    setLineItems((prev) =>
      prev.map((li) => {
        if (li.id !== id) return li;
        const updated = { ...li, ...updates };
        const qty = Number.isFinite(updated.quantity) ? updated.quantity : 0;
        const rate = Number.isFinite(updated.rate) ? updated.rate : 0;
        const gst = Number.isFinite(updated.gstPercent) ? updated.gstPercent : 0;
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

  const isLineNonStock = (li: ExtractedInvoiceLineItem) => {
    if (li.trackingType === "NON_STOCK") return true;
    return Boolean(
      li.categoryId &&
        setupData?.categories?.find((c) => c.id === li.categoryId)?.isNonStock
    );
  };

  const uncertainCount = lineItems.filter((li) => li.matchStatus === "uncertain").length;
  const hasNewItems = lineItems.some((li) => !li.matchedProductId && !isLineNonStock(li));
  const allLinesNonStock = lineItems.length > 0 && lineItems.every((li) => isLineNonStock(li));

  // Build structured section & per-line validation + server error mapping so ANY failing
  // section or product box (#1..#N) lights up RED immediately and can be scrolled to in one tap.
  const activeErrorText = error || setupError || "";
  const serverLineMatch = activeErrorText.match(/\bLine\s+(\d+)\s*:/i);
  const serverErrorLineNum = serverLineMatch ? Number(serverLineMatch[1]) : null;
  const quotedServerTokens = Array.from(
    activeErrorText.matchAll(/['"]([^'"]{2,80})['"]/g),
    (m) => m[1].trim().toLowerCase()
  );

  const serverSectionFlags = {
    vendor: /\bvendor\b/i.test(activeErrorText) && !/invoice/i.test(activeErrorText) ? activeErrorText : null,
    invoiceMeta: /\b(invoice number|invoice date|due date)\b/i.test(activeErrorText) ? activeErrorText : null,
    accounts: /\b(inventory asset|sales.*account|purchase.*account|stock account|new items need a unit|new items require a unit|zoho books new-item)\b/i.test(activeErrorText)
      ? activeErrorText
      : null,
  };

  const sectionErrors = {
    vendor:
      !selectedVendorId
        ? "Select a matching vendor before submitting."
        : serverSectionFlags.vendor,
    invoiceNo: !invoiceNumber.trim() ? "Enter the supplier invoice number." : null,
    invoiceDate: !invoiceDate.trim() ? "Select the invoice date." : null,
    invoiceMeta:
      !invoiceNumber.trim()
        ? "Enter the supplier invoice number."
        : !invoiceDate.trim()
          ? "Select the invoice date."
          : serverSectionFlags.invoiceMeta,
    accounts: hasNewItems
      ? !unit.trim() || !salesAccountId || !purchaseAccountId || !inventoryAccountId
        ? "New items require Unit, Sales, Purchase, and Inventory Asset (Stock) accounts."
        : serverSectionFlags.accounts
      : serverSectionFlags.accounts,
  };

  const isLineQtyOnly = (li: ExtractedInvoiceLineItem) => {
    if (li.id && quantityOnlyLineIds[li.id]) return true;
    const sku = (li.matchedProductSku || li.proposedSku || "").trim();
    if (sku && NON_CYCLE_SKU_PREFIX_RE.test(sku)) return true;
    if (!li.matchedProductId && li.categoryId) {
      const cat = setupData?.categories?.find((c) => c.id === li.categoryId);
      if (cat?.isQuantityOnly) return true;
    }
    return false;
  };

  const newItemSkuCounts = new Map<string, number>();
  for (const li of lineItems) {
    if (li.matchedProductId) continue;
    const cleaned = li.proposedSku?.trim().toUpperCase();
    if (cleaned) {
      newItemSkuCounts.set(cleaned, (newItemSkuCounts.get(cleaned) ?? 0) + 1);
    }
  }

  type LineIssueDetail = {
    lineNum: number;
    reasons: string[];
    serverNote?: string;
    fields: {
      name?: boolean;
      quantity?: boolean;
      rate?: boolean;
      proposedSku?: boolean;
      sellingPrice?: boolean;
      brandId?: boolean;
      categoryId?: boolean;
      serials?: boolean;
      batchNumber?: boolean;
      expenseAccountId?: boolean;
    };
  };

  const lineIssuesByIndex = lineItems.map((li, idx): LineIssueDetail => {
    const lineNum = idx + 1;
    const reasons: string[] = [];
    const fields: LineIssueDetail["fields"] = {};

    if (!li.name?.trim()) {
      fields.name = true;
      reasons.push("Enter item description");
    }
    if (!Number.isInteger(li.quantity) || li.quantity < 1) {
      fields.quantity = true;
      reasons.push("Enter a whole quantity (≥ 1)");
    }
    if (!Number.isFinite(li.rate) || li.rate < 0) {
      fields.rate = true;
      reasons.push("Enter a valid purchase rate (≥ 0)");
    }

    const lineNonStock = isLineNonStock(li);

    if (lineNonStock) {
      if (!li.expenseAccountId?.trim()) {
        fields.expenseAccountId = true;
        reasons.push("Select Expense / Fixed-Asset account");
      }
    } else if (!li.matchedProductId) {
      const skuVal = li.proposedSku?.trim() || "";
      if (!skuVal || !/^(?:[A-Z0-9]+-)?[1-9][0-9]*$/i.test(skuVal)) {
        fields.proposedSku = true;
        reasons.push("Enter a valid numeric SKU (e.g. 40005 or SPR-40005)");
      } else if ((newItemSkuCounts.get(skuVal.toUpperCase()) ?? 0) > 1) {
        fields.proposedSku = true;
        reasons.push(`Duplicate SKU ${skuVal}`);
      }
      if (!li.sellingPrice || !Number.isFinite(li.sellingPrice) || li.sellingPrice <= 0) {
        fields.sellingPrice = true;
        reasons.push("Enter Selling Price (₹)");
      }
      if (!li.brandId) {
        fields.brandId = true;
        reasons.push("Select Brand");
      }
      if (!li.categoryId) {
        fields.categoryId = true;
        reasons.push("Select Category");
      }
    }

    if (
      !lineNonStock &&
      !li.zohoBatchTracked &&
      !isLineQtyOnly(li) &&
      li.generateSerials &&
      li.id &&
      customSerialLines[li.id] &&
      (li.serialNumbers?.length ?? 0) !== li.quantity
    ) {
      fields.serials = true;
      reasons.push(`Provide exact serial count (${li.quantity})`);
    }

    if (!lineNonStock && li.zohoBatchTracked && Array.isArray(li.batches) && li.batches.length > 0) {
      const invalidBatch = li.batches.some(
        (b) => !b.batchNumber?.trim() || !Number.isFinite(b.inQuantity) || b.inQuantity <= 0
      );
      const batchSum = li.batches.reduce((s, b) => s + Number(b.inQuantity || 0), 0);
      if (invalidBatch || Math.abs(batchSum - li.quantity) > 0.001) {
        fields.batchNumber = true;
        reasons.push(`Split batch quantities (${batchSum}) must equal qty (${li.quantity})`);
      }
    }

    const hitByLineNum = serverErrorLineNum === lineNum;
    const hitByToken = quotedServerTokens.some((tok) => {
      if (!tok) return false;
      return (
        (li.matchedProductName || "").trim().toLowerCase() === tok ||
        (li.matchedProductSku || "").trim().toLowerCase() === tok ||
        (li.proposedSku || "").trim().toLowerCase() === tok ||
        li.name.trim().toLowerCase().includes(tok)
      );
    });
    const serverNote = hitByLineNum || hitByToken ? activeErrorText : undefined;

    return { lineNum, reasons, serverNote, fields };
  });

  const issueLineEntries = lineIssuesByIndex.filter((x) => x.reasons.length > 0);
  const matchedLinesCount = lineItems.filter(
    (li, idx) => Boolean(li.matchedProductId && li.matchStatus !== "uncertain") && lineIssuesByIndex[idx].reasons.length === 0
  ).length;
  const newLinesCount = lineItems.filter((li) => !li.matchedProductId).length;
  const totalSectionIssuesCount =
    (sectionErrors.vendor ? 1 : 0) +
    (sectionErrors.invoiceMeta ? 1 : 0) +
    (sectionErrors.accounts ? 1 : 0);
  const totalIssuesCount = issueLineEntries.length + totalSectionIssuesCount;

  const scrollToElementId = (elementId: string) => {
    const el = document.getElementById(elementId);
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  };

  const serialFingerprint = lineItems
    .map((li) => {
      const customKey =
        li.id && customSerialLines[li.id] ? (li.serialNumbers || []).join(",") : "";
      return `${li.id ?? ""}:${li.matchedProductId ?? ""}:${li.proposedSku ?? ""}:${li.hsn ?? ""}:${li.categoryId ?? ""}:${li.quantity}:${li.generateSerials ?? "auto"}:${customKey}`;
    })
    .join("|");

  useEffect(() => {
    if (!isOpen || extracting || saving || lineItems.length === 0) return;

    const needsPreviewCall = lineItems.some((li) => {
      if (isLineQtyOnly(li)) return false;
      return li.generateSerials === undefined || li.generateSerials === true;
    });
    if (!needsPreviewCall) {
      setSerialPreviewLoading(false);
      return;
    }

    const controller = new AbortController();
    const timer = setTimeout(async () => {
      setSerialPreviewLoading(true);
      try {
        const res = await fetch("/api/inbound/serial-preview", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: controller.signal,
          body: JSON.stringify({
            lines: lineItems.map((li) => ({
              lineId: li.id || "",
              productId: li.matchedProductId || null,
              sku: li.matchedProductSku || li.proposedSku || null,
              hsn: li.hsn || null,
              categoryId: li.categoryId || null,
              quantity: li.quantity || 1,
              generateSerials: isLineQtyOnly(li) ? false : li.generateSerials,
              customSerialNumbers:
                li.id && customSerialLines[li.id] ? li.serialNumbers : undefined,
            })),
          }),
        });
        const json = await res.json().catch(() => null);
        const data = json?.data as
          | {
              previews?: Array<{
                lineId: string;
                isQuantityOnly?: boolean;
                isCycle: boolean;
                generateSerials: boolean;
                zohoBatchTracked?: boolean;
                previewBatchNumber?: string | null;
                serialNumbers: string[];
              }>;
              warning?: string | null;
            }
          | undefined;
        if (controller.signal.aborted || !data?.previews) return;
        setSerialPreviewWarning(data.warning || null);

        const nextQtyOnly: Record<string, boolean> = {};
        for (const p of data.previews) {
          if (p.lineId && p.isQuantityOnly) {
            nextQtyOnly[p.lineId] = true;
          }
        }
        setQuantityOnlyLineIds((prev) => ({ ...prev, ...nextQtyOnly }));

        const byId = new Map(data.previews.map((p) => [p.lineId, p]));
        setLineItems((prev) =>
          prev.map((li) => {
            const p = li.id ? byId.get(li.id) : undefined;
            if (!p) return li;
            if (p.isQuantityOnly || p.zohoBatchTracked) {
              return {
                ...li,
                generateSerials: false,
                zohoBatchTracked: Boolean(p.zohoBatchTracked),
                previewBatchNumber: p.previewBatchNumber ?? null,
                serialNumbers: [],
              };
            }
            const userToggled = Boolean(li.id && customSerialToggleLines[li.id]);
            const resolvedGenerate = userToggled
              ? (li.generateSerials ?? p.generateSerials)
              : p.generateSerials;
            const keepCustom =
              li.id &&
              customSerialLines[li.id] &&
              (li.serialNumbers?.length ?? 0) === li.quantity;
            return {
              ...li,
              generateSerials: resolvedGenerate,
              zohoBatchTracked: false,
              previewBatchNumber: null,
              serialNumbers: resolvedGenerate
                ? keepCustom
                  ? li.serialNumbers
                  : p.serialNumbers
                : [],
            };
          })
        );
      } catch (err) {
        if ((err as { name?: string })?.name !== "AbortError") {
          log.warn("serial preview request failed", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      } finally {
        if (!controller.signal.aborted) {
          setSerialPreviewLoading(false);
        }
      }
    }, 350);

    return () => {
      controller.abort();
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, extracting, saving, serialFingerprint]);

  const runPrevalidation = async (): Promise<PrevalidateResult | null> => {
    setPrevalidating(true);
    try {
      const res = await fetch("/api/inbound/prevalidate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          vendorId: selectedVendorId || null,
          invoiceNumber,
          invoiceDate,
          dueDate: dueDate || invoiceDate || null,
          taxType: invoiceData?.invoice?.taxType,
          totals: { subTotal, taxTotal, grandTotal },
          unit: unit.trim(),
          salesAccountId,
          purchaseAccountId,
          inventoryAccountId,
          hasFile: Boolean(fileBase64),
          fileName: file?.name ?? null,
          lineItems: lineItems.map((li) => ({
            ...li,
            generateSerials: isLineQtyOnly(li) ? false : li.generateSerials,
            serialNumbers:
              !isLineQtyOnly(li) && li.id && customSerialLines[li.id] ? li.serialNumbers : undefined,
            batchNumber: li.batchNumber?.trim() || undefined,
          })),
        }),
      });
      const json = await res.json().catch(() => null);
      const data = json?.data as PrevalidateResult | undefined;
      if (!res.ok || !data) return null;

      setPrevalidateResult(data);
      if (Array.isArray(data.resolvedLineFlags) && data.resolvedLineFlags.length > 0) {
        const flagById = new Map(
          data.resolvedLineFlags
            .filter((f) => Boolean(f.lineId))
            .map((f) => [f.lineId!, f])
        );
        setLineItems((prev) =>
          prev.map((li) => {
            const flag = li.id ? flagById.get(li.id) : undefined;
            if (!flag) return li;
            return {
              ...li,
              zohoBatchTracked: flag.zohoBatchTracked,
              trackingType: flag.trackingType,
            };
          })
        );
      }
      return data;
    } catch {
      return null;
    } finally {
      setPrevalidating(false);
    }
  };

  const handleSaveAndPush = async () => {
    if (saving) return;
    if (lineItems.length === 0) {
      setError("Invoice must contain at least one line item.");
      return;
    }
    if (sectionErrors.vendor) {
      setError(sectionErrors.vendor);
      scrollToElementId("inv-section-vendor");
      return;
    }
    if (sectionErrors.invoiceMeta) {
      setError(sectionErrors.invoiceMeta);
      scrollToElementId("inv-section-meta");
      return;
    }
    if (sectionErrors.accounts) {
      setError(sectionErrors.accounts);
      scrollToElementId("inv-section-accounts");
      return;
    }
    if (issueLineEntries.length > 0) {
      const firstIssue = issueLineEntries[0];
      setLineFilter("issues");
      setError(`Line ${firstIssue.lineNum}: ${firstIssue.reasons[0]}`);
      setTimeout(() => scrollToElementId(`inv-line-box-${firstIssue.lineNum}`), 50);
      return;
    }
    if (uncertainCount > 0) {
      const firstUncertainIdx = lineItems.findIndex((li) => li.matchStatus === "uncertain");
      setLineFilter("uncertain");
      setError(`Confirm or re-match the ${uncertainCount} uncertain item match${uncertainCount === 1 ? "" : "es"} before saving.`);
      if (firstUncertainIdx >= 0) {
        setTimeout(() => scrollToElementId(`inv-line-box-${firstUncertainIdx + 1}`), 50);
      }
      return;
    }

    setSaving(true);
    setError(null);

    const pre = await runPrevalidation();
    if (pre && !pre.ok) {
      setSaving(false);
      const firstLine = pre.lineIssues.find((l) => l.severity === "error");
      const firstSection = pre.sectionIssues.find((s) => s.severity === "error");
      const summaryMsg = firstLine
        ? `Line ${firstLine.lineNum}: ${firstLine.message} ${firstLine.action}`
        : firstSection
        ? `${firstSection.message} ${firstSection.action}`
        : `Pre-validation found ${pre.blockingCount} blocking issue(s). Fix them before submitting.`;
      setError(summaryMsg);
      setTimeout(() => scrollToElementId("inv-prevalidate-panel"), 40);
      return;
    }

    try {
      const payload = {
        vendorId: selectedVendorId,
        invoiceNumber,
        invoiceDate,
        dueDate: dueDate || invoiceDate,
        referenceNumber,
        lineItems: lineItems.map((li) => {
          const nonStock = isLineNonStock(li);
          const qtyOnly = nonStock || isLineQtyOnly(li);
          return {
            ...li,
            trackingType: nonStock ? "NON_STOCK" : li.trackingType,
            generateSerials: qtyOnly ? false : li.generateSerials,
            // Only lock explicit serials when manually edited via "Edit serials"; otherwise let
            // the backend allocate sequential atomic blocks after item matching/creation finishes.
            serialNumbers:
              !qtyOnly && li.id && customSerialLines[li.id] ? li.serialNumbers : undefined,
            batchNumber: !nonStock && li.zohoBatchTracked ? li.batchNumber?.trim() || undefined : undefined,
            expenseAccountId: nonStock ? li.expenseAccountId?.trim() || undefined : undefined,
          };
        }),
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
          className="m-0 sm:m-auto w-full max-w-none h-[100dvh] max-h-none sm:h-auto sm:max-h-[90vh] sm:w-[calc(100%-1.5rem)] sm:max-w-5xl rounded-none sm:rounded-xl border-0 sm:border sm:border-slate-300 bg-slate-50 sm:bg-white p-0 text-slate-900 shadow-[0_20px_25px_-5px_rgba(15,23,42,0.12),0_8px_10px_-6px_rgba(15,23,42,0.08)] [overscroll-behavior:contain] backdrop:bg-slate-900/40 backdrop:[overflow:hidden] backdrop:[overscroll-behavior:contain]"
        >
          <div className="flex flex-col h-full max-h-[100dvh] sm:max-h-[90vh] overflow-hidden">
            {/* Modal Header */}
            <div className="flex items-center justify-between gap-2 px-4 sm:px-5 py-3 sm:py-4 border-b border-slate-200 bg-white sm:bg-slate-50 shrink-0">
              <div className="flex items-center gap-2.5 min-w-0">
                <span className="h-10 w-10 sm:h-9 sm:w-9 rounded-xl sm:rounded-lg bg-blue-50 border border-blue-200 text-blue-700 inline-flex items-center justify-center shrink-0">
                  <Sparkles className="h-4.5 w-4.5 sm:h-4 sm:w-4" />
                </span>
                <div className="min-w-0">
                  <p className="hidden sm:block text-[11px] font-semibold uppercase tracking-[0.06em] text-slate-400">
                    AI Procurement Extraction
                  </p>
                  <h1 id="ai-invoice-dialog-title" className="text-base sm:text-lg font-bold tracking-tight text-slate-900 truncate">
                    {isInward ? "Upload Bill PDF (AI)" : "Vendor Invoice Review & Zoho Sync"}
                  </h1>
                </div>
              </div>
              <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setShowPromptPanel((prev) => !prev);
                    setPromptNotice(null);
                  }}
                  className="min-h-[40px] sm:min-h-[36px] text-xs gap-1.5 px-2.5"
                >
                  <Sparkles className="h-3.5 w-3.5 text-blue-600" />
                  <span className="hidden sm:inline">{showPromptPanel ? "Hide Prompt" : "Matching Prompt"}</span>
                  <span className="sm:hidden">Rules</span>
                </Button>
                <button
                  type="button"
                  aria-label="Close invoice extraction dialog"
                  onClick={closeModal}
                  className="min-h-[44px] min-w-[44px] rounded-xl inline-flex items-center justify-center text-slate-600 hover:bg-slate-200/70 hover:text-slate-900 transition-colors focus-ring"
                >
                  <X className="h-5 w-5" />
                </button>
              </div>
            </div>

            {/* Modal Body */}
            <div className="p-4 sm:p-6 overflow-y-auto flex-1 space-y-4 sm:space-y-5">
              {/* Fast Local OPS Catalog & Zoho Sync Health Bar */}
              <div className="rounded-xl border border-slate-200 bg-white sm:bg-slate-50/80 px-3.5 py-2.5 text-xs space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5 sm:gap-2 text-slate-700">
                    <span className="inline-flex items-center gap-1.5 font-semibold text-slate-900">
                      <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" />
                      Catalog: {(zohoSyncState?.opsActiveCount ?? 0).toLocaleString("en-IN")}
                    </span>
                    <span className="hidden sm:inline text-slate-400">·</span>
                    <span className="hidden sm:inline text-slate-500">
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
                        {zohoSyncState!.issuesCount} Issue{zohoSyncState!.issuesCount === 1 ? "" : "s"}
                      </button>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={prevalidating || saving || lineItems.length === 0}
                      onClick={() => void runPrevalidation()}
                      className="h-8 sm:h-7 px-2.5 text-xs sm:text-[11px] gap-1 bg-white border-indigo-200 text-indigo-700 hover:bg-indigo-50"
                    >
                      {prevalidating && <Loader2 className="h-3 w-3 animate-spin" />}
                      {prevalidating ? "Checking…" : "Pre-Check All"}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={syncingZohoCatalog}
                      onClick={() => void handleSyncZohoCatalog("delta")}
                      className="h-8 sm:h-7 px-2.5 text-xs sm:text-[11px] gap-1 bg-white"
                    >
                      <RefreshCw className={`h-3 w-3 ${syncingZohoCatalog ? "animate-spin" : ""}`} />
                      {syncingZohoCatalog ? "Syncing…" : "Sync Zoho"}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={syncingZohoCatalog}
                      onClick={() => void handleSyncZohoCatalog("full")}
                      className="hidden sm:inline-flex h-7 px-2.5 text-[11px] bg-white text-slate-600"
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
              {prevalidateResult &&
                (prevalidateResult.sectionIssues.length > 0 ||
                  prevalidateResult.lineIssues.length > 0 ||
                  prevalidateResult.rateLimitWarning) && (
                  <div
                    id="inv-prevalidate-panel"
                    className={`rounded-lg border p-3 space-y-2 ${
                      prevalidateResult.blockingCount > 0
                        ? "border-red-300 bg-red-50/70"
                        : "border-amber-300 bg-amber-50/70"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <span className="text-xs font-bold text-slate-900">
                        Pre-Validation Report:{" "}
                        {prevalidateResult.blockingCount > 0
                          ? `${prevalidateResult.blockingCount} blocking issue(s)`
                          : "Ready"}
                        {prevalidateResult.warningCount > 0
                          ? ` · ${prevalidateResult.warningCount} warning(s)`
                          : ""}
                      </span>
                      {prevalidateResult.rateLimitWarning && (
                        <span className="text-[11px] font-medium text-amber-800">
                          {prevalidateResult.rateLimitWarning}
                        </span>
                      )}
                    </div>
                    <div className="space-y-1.5 max-h-44 overflow-y-auto">
                      {prevalidateResult.sectionIssues.map((iss, idx) => (
                        <div
                          key={`sec-${idx}`}
                          className="flex flex-wrap items-center justify-between gap-2 rounded border border-white/70 bg-white px-2.5 py-1.5 text-[11px]"
                        >
                          <div>
                            <span
                              className={`font-bold mr-1.5 ${
                                iss.severity === "error" ? "text-red-700" : "text-amber-700"
                              }`}
                            >
                              [{iss.section}]
                            </span>
                            <span className="font-medium text-slate-800">{iss.message}</span>{" "}
                            <span className="text-slate-600">{iss.action}</span>
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              if (iss.section === "vendor") scrollToElementId("inv-section-vendor");
                              else if (iss.section === "accounts") scrollToElementId("inv-section-accounts");
                              else scrollToElementId("inv-section-meta");
                            }}
                            className="text-[11px] font-semibold text-indigo-700 hover:underline cursor-pointer"
                          >
                            Go to section →
                          </button>
                        </div>
                      ))}
                      {prevalidateResult.lineIssues.map((iss, idx) => (
                        <div
                          key={`line-${idx}`}
                          className="flex flex-wrap items-center justify-between gap-2 rounded border border-white/70 bg-white px-2.5 py-1.5 text-[11px]"
                        >
                          <div>
                            <span
                              className={`font-bold mr-1.5 ${
                                iss.severity === "error" ? "text-red-700" : "text-amber-700"
                              }`}
                            >
                              Line #{iss.lineNum}
                              {iss.sku ? ` (${iss.sku})` : ""}:
                            </span>
                            <span className="font-medium text-slate-800">{iss.message}</span>{" "}
                            <span className="text-slate-600">{iss.action}</span>
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              setLineFilter("issues");
                              setTimeout(() => scrollToElementId(`inv-line-box-${iss.lineNum}`), 40);
                            }}
                            className="text-[11px] font-semibold text-indigo-700 hover:underline cursor-pointer"
                          >
                            Fix Line #{iss.lineNum} →
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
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

                  {/* Saved / Remembered Supplier Line Mappings */}
                  <div className="pt-2 border-t border-slate-200 space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[10px] font-bold uppercase tracking-[0.04em] text-slate-600">
                        Remembered Supplier Matches ({learnedAliases.length})
                      </span>
                      <span className="text-[10px] text-slate-500">
                        Auto-saved whenever you click Confirm, Change match, or submit an invoice
                      </span>
                    </div>
                    {learnedAliases.length === 0 ? (
                      <p className="text-[11px] text-slate-500">
                        No remembered item mappings yet — click Confirm or Change match on any line and it will be remembered automatically.
                      </p>
                    ) : (
                      <div className="max-h-36 overflow-y-auto rounded-md border border-slate-200 bg-white divide-y divide-slate-100">
                        {learnedAliases.map((al) => (
                          <div
                            key={al.key}
                            className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-[11px]"
                          >
                            <div className="min-w-0 flex-1">
                              <span className="font-medium text-slate-800">{al.rawLineName}</span>
                              <span className="mx-1.5 text-slate-400">→</span>
                              {al.productId ? (
                                <span className="text-emerald-700 font-semibold">
                                  <span className="font-mono">{al.productSku || "SKU"}</span>
                                  {al.productName ? ` : ${al.productName}` : ""}
                                </span>
                              ) : (
                                <span className="text-blue-700 font-medium">Treat as New Item</span>
                              )}
                            </div>
                            <button
                              type="button"
                              title="Forget this remembered match"
                              onClick={() => void handleRemoveLearnedAlias(al.key)}
                              className="shrink-0 text-slate-400 hover:text-red-600 px-1 cursor-pointer"
                            >
                              <X className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              )}

              {(error || setupError) && (
                <div className="p-3.5 rounded-xl bg-red-50 border-2 border-red-300 text-red-800 text-sm space-y-2 shadow-sm">
                  <div className="flex items-start gap-2.5">
                    <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-red-600" />
                    <div className="font-semibold text-xs sm:text-sm leading-snug">{error || setupError}</div>
                  </div>
                  {(totalSectionIssuesCount > 0 || issueLineEntries.length > 0) && (
                    <div className="flex flex-wrap items-center gap-1.5 pl-6">
                      {sectionErrors.vendor && (
                        <button
                          type="button"
                          onClick={() => scrollToElementId("inv-section-vendor")}
                          className="rounded-full bg-red-600 text-white px-2.5 py-0.5 text-[11px] font-semibold hover:bg-red-700 cursor-pointer"
                        >
                          Jump to Vendor →
                        </button>
                      )}
                      {sectionErrors.invoiceMeta && (
                        <button
                          type="button"
                          onClick={() => scrollToElementId("inv-section-meta")}
                          className="rounded-full bg-red-600 text-white px-2.5 py-0.5 text-[11px] font-semibold hover:bg-red-700 cursor-pointer"
                        >
                          Jump to Invoice Details →
                        </button>
                      )}
                      {sectionErrors.accounts && (
                        <button
                          type="button"
                          onClick={() => scrollToElementId("inv-section-accounts")}
                          className="rounded-full bg-red-600 text-white px-2.5 py-0.5 text-[11px] font-semibold hover:bg-red-700 cursor-pointer"
                        >
                          Jump to Zoho Accounts →
                        </button>
                      )}
                      {issueLineEntries.slice(0, 8).map((entry) => (
                        <button
                          key={entry.lineNum}
                          type="button"
                          onClick={() => {
                            setLineFilter("all");
                            setTimeout(() => scrollToElementId(`inv-line-box-${entry.lineNum}`), 40);
                          }}
                          className="rounded-full bg-white border border-red-400 text-red-700 px-2.5 py-0.5 text-[11px] font-semibold hover:bg-red-100 cursor-pointer"
                        >
                          Line #{entry.lineNum} →
                        </button>
                      ))}
                    </div>
                  )}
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
                    className="border-2 border-dashed border-slate-300 rounded-2xl p-6 sm:p-10 min-h-[220px] flex items-center justify-center text-center bg-white hover:border-slate-900 hover:bg-slate-50/70 transition-colors cursor-pointer"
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
                      <div className="py-4 space-y-3">
                        <Loader2 className="h-10 w-10 text-blue-600 animate-spin mx-auto" />
                        <div className="text-base font-bold text-slate-900">
                          AI is reading your bill...
                        </div>
                        <div className="text-sm text-slate-500 max-w-xs mx-auto">
                          Extracting vendor, invoice number, bicycle models, quantities, and GST rates
                        </div>
                      </div>
                    ) : (
                      <div className="space-y-3">
                        <div className="inline-flex items-center justify-center h-14 w-14 rounded-2xl bg-blue-50 border border-blue-200 text-blue-600 mx-auto">
                          <Upload className="h-6 w-6" />
                        </div>
                        <div className="text-base font-bold text-slate-900">
                          Tap to Upload Bill PDF or Photo
                        </div>
                        <p className="text-sm text-slate-500">
                          PDF, PNG, or JPG up to 25MB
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
                    <div
                      id="inv-section-vendor"
                      className={`p-4 rounded-xl border-2 space-y-3 transition-colors ${
                        sectionErrors.vendor
                          ? "bg-red-50/70 border-red-400"
                          : "bg-slate-50 border-slate-200"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <label
                          htmlFor="ai-inv-vendor"
                          className={`text-[11px] font-bold uppercase tracking-[0.04em] flex items-center gap-1.5 ${
                            sectionErrors.vendor ? "text-red-700" : "text-slate-600"
                          }`}
                        >
                          <Building className="h-3.5 w-3.5" />
                          Vendor / Supplier
                        </label>
                        <div className="flex items-center gap-1.5">
                          {sectionErrors.vendor ? (
                            <Badge variant="danger" className="text-[10px]">
                              Issue
                            </Badge>
                          ) : selectedVendor?.id ? (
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
                        className={`w-full min-h-[44px] text-sm font-medium rounded-xl sm:rounded-lg bg-white px-3 text-slate-900 focus:outline-none focus:ring-1 ${
                          sectionErrors.vendor
                            ? "border-2 border-red-500 focus:border-red-600 focus:ring-red-500"
                            : "border border-slate-300 focus:border-slate-900 focus:ring-slate-900"
                        }`}
                      >
                        <option value="">-- Choose matching vendor --</option>
                        {vendors.map((v) => (
                          <option key={v.id} value={v.id}>
                            {v.name}
                          </option>
                        ))}
                      </select>
                      {sectionErrors.vendor && (
                        <p className="text-xs font-semibold text-red-700 flex items-center gap-1">
                          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                          {sectionErrors.vendor}
                        </p>
                      )}
                      {invoiceData.vendor.gstin && (
                        <div className="text-xs text-slate-500">
                          Invoice GSTIN: <span className="font-mono font-semibold text-slate-800 tabular-nums">{invoiceData.vendor.gstin}</span>
                        </div>
                      )}
                    </div>

                    {/* Invoice Meta Box */}
                    <div
                      id="inv-section-meta"
                      className={`p-4 rounded-xl border-2 space-y-2 transition-colors ${
                        sectionErrors.invoiceMeta
                          ? "bg-red-50/70 border-red-400"
                          : "bg-slate-50 border-slate-200"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className={`text-[11px] font-bold uppercase tracking-[0.04em] ${sectionErrors.invoiceMeta ? "text-red-700" : "text-slate-600"}`}>
                          Invoice Details
                        </span>
                        {sectionErrors.invoiceMeta && (
                          <Badge variant="danger" className="text-[10px]">
                            Issue
                          </Badge>
                        )}
                      </div>
                      <div className="grid grid-cols-2 gap-3">
                        <div>
                          <label htmlFor="ai-inv-number" className={`text-[11px] font-semibold uppercase tracking-[0.04em] ${sectionErrors.invoiceNo ? "text-red-700" : "text-slate-600"}`}>
                            Invoice No *
                          </label>
                          <Input
                            id="ai-inv-number"
                            value={invoiceNumber}
                            autoCorrect="off"
                            autoCapitalize="none"
                            spellCheck={false}
                            onChange={(e) => setInvoiceNumber(e.target.value)}
                            className={`h-11 sm:h-9 text-sm font-mono font-medium mt-1 tabular-nums ${
                              sectionErrors.invoiceNo ? "border-2 border-red-500 bg-white focus-visible:ring-red-500" : ""
                            }`}
                            placeholder="e.g. 27-EM-2627-14004"
                          />
                        </div>
                        <div>
                          <label htmlFor="ai-inv-date" className={`text-[11px] font-semibold uppercase tracking-[0.04em] ${sectionErrors.invoiceDate ? "text-red-700" : "text-slate-600"}`}>
                            Invoice Date *
                          </label>
                          <Input
                            id="ai-inv-date"
                            type="date"
                            value={invoiceDate}
                            onChange={(e) => setInvoiceDate(e.target.value)}
                            className={`h-11 sm:h-9 text-sm mt-1 tabular-nums ${
                              sectionErrors.invoiceDate ? "border-2 border-red-500 bg-white focus-visible:ring-red-500" : ""
                            }`}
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
                            className="h-11 sm:h-9 text-sm mt-1 tabular-nums"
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
                      {sectionErrors.invoiceMeta && (
                        <p className="text-xs font-semibold text-red-700 flex items-center gap-1">
                          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                          {sectionErrors.invoiceMeta}
                        </p>
                      )}
                    </div>
                  </div>

                  {/* Line Items — Unified Stitch Product Boxes (#1..#N) */}
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <h2 className="text-sm font-bold text-slate-900">
                          Extracted Line Items ({lineItems.length})
                        </h2>
                        {issueLineEntries.length > 0 && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-red-100 border border-red-300 px-2.5 py-0.5 text-[11px] font-bold text-red-700">
                            <AlertTriangle className="h-3 w-3" />
                            {issueLineEntries.length} line{issueLineEntries.length === 1 ? "" : "s"} with issues
                          </span>
                        )}
                      </div>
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

                    {/* Status Filter Chips */}
                    <div className="flex flex-wrap items-center gap-1.5 pb-1">
                      {(
                        [
                          { key: "all" as const, label: `All (${lineItems.length})`, activeCls: "bg-slate-900 text-white border-slate-900", idleCls: "bg-white text-slate-700 border-slate-300 hover:bg-slate-50" },
                          ...(issueLineEntries.length > 0
                            ? [{ key: "issues" as const, label: `Issues (${issueLineEntries.length})`, activeCls: "bg-red-600 text-white border-red-600", idleCls: "bg-red-50 text-red-700 border-red-300 hover:bg-red-100" }]
                            : []),
                          ...(uncertainCount > 0
                            ? [{ key: "uncertain" as const, label: `Uncertain (${uncertainCount})`, activeCls: "bg-amber-600 text-white border-amber-600", idleCls: "bg-amber-50 text-amber-800 border-amber-300 hover:bg-amber-100" }]
                            : []),
                          { key: "matched" as const, label: `Matched (${matchedLinesCount})`, activeCls: "bg-emerald-600 text-white border-emerald-600", idleCls: "bg-emerald-50 text-emerald-800 border-emerald-200 hover:bg-emerald-100" },
                          ...(newLinesCount > 0
                            ? [{ key: "new" as const, label: `New Items (${newLinesCount})`, activeCls: "bg-[#185ad8] text-white border-[#185ad8]", idleCls: "bg-blue-50 text-blue-700 border-blue-200 hover:bg-blue-100" }]
                            : []),
                        ]
                      ).map((chip) => (
                        <button
                          key={chip.key}
                          type="button"
                          onClick={() => setLineFilter(chip.key)}
                          className={`rounded-full border px-3 py-1 text-xs font-semibold transition-colors cursor-pointer ${
                            lineFilter === chip.key ? chip.activeCls : chip.idleCls
                          }`}
                        >
                          {chip.label}
                        </button>
                      ))}
                    </div>

                    <div className="space-y-3">
                      {lineItems.map((li, idx) => {
                        const lineNum = idx + 1;
                        const lineIssue = lineIssuesByIndex[idx];
                        const hasIssue = lineIssue.reasons.length > 0 || Boolean(lineIssue.serverNote);
                        const isUncertain = Boolean(li.matchedProductId && li.matchStatus === "uncertain");
                        const isMatched = Boolean(li.matchedProductId && !isUncertain);

                        if (lineFilter === "issues" && !hasIssue) return null;
                        if (lineFilter === "uncertain" && !isUncertain) return null;
                        if (lineFilter === "matched" && (!isMatched || hasIssue)) return null;
                        if (lineFilter === "new" && li.matchedProductId) return null;

                        const boxBorderCls = hasIssue
                          ? "border-red-400 border-l-red-600 bg-red-50/35"
                          : isUncertain
                            ? "border-amber-300 border-l-amber-500 bg-amber-50/25"
                            : isMatched
                              ? "border-emerald-200 border-l-emerald-500 bg-white"
                              : "border-blue-200 border-l-[#185ad8] bg-blue-50/15";

                        const numBadgeCls = hasIssue
                          ? "bg-red-600 text-white border-red-700"
                          : isUncertain
                            ? "bg-amber-500 text-white border-amber-600"
                            : isMatched
                              ? "bg-emerald-600 text-white border-emerald-700"
                              : "bg-[#185ad8] text-white border-blue-700";

                        return (
                          <div
                            key={li.id || `line-${lineNum}`}
                            id={`inv-line-box-${lineNum}`}
                            className={`rounded-2xl border-2 border-l-4 shadow-sm overflow-hidden transition-colors ${boxBorderCls}`}
                          >
                            {/* Box Header: Serial #N + Status + Match Action + Delete */}
                            <div className="px-3.5 sm:px-4 py-2.5 border-b border-slate-200/80 bg-white/80 flex flex-wrap items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-2 min-w-0">
                                <span
                                  className={`inline-flex items-center justify-center rounded-lg border px-2.5 py-0.5 text-xs font-extrabold font-mono tabular-nums shrink-0 ${numBadgeCls}`}
                                  title={`Invoice Line #${lineNum}`}
                                >
                                  #{lineNum}
                                </span>

                                {hasIssue && (
                                  <span className="inline-flex items-center gap-1 rounded-full bg-red-100 border border-red-300 px-2.5 py-0.5 text-[11px] font-bold text-red-800">
                                    <AlertTriangle className="h-3 w-3 shrink-0" />
                                    Issue
                                  </span>
                                )}

                                {isUncertain ? (
                                  <>
                                    <span className="inline-flex flex-wrap items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold bg-amber-50 text-amber-900 border border-amber-300">
                                      <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600" />
                                      <span className="font-mono font-bold">{li.matchedProductSku || "SKU"}</span>
                                      <span>· {li.matchedProductName}</span>
                                      <span className="rounded bg-amber-200/80 px-1.5 py-0.2 text-[10px] font-bold uppercase">
                                        Uncertain
                                      </span>
                                    </span>
                                    <button
                                      type="button"
                                      onClick={() => confirmLineMatch(li.id!)}
                                      className="min-h-[32px] px-3 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold inline-flex items-center gap-1 cursor-pointer"
                                    >
                                      <Check className="h-3.5 w-3.5" />
                                      Confirm
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => selectMatchedProduct(li.id!, null)}
                                      className="min-h-[32px] px-2.5 rounded-lg border border-amber-300 bg-white text-amber-800 hover:bg-amber-50 text-xs font-semibold cursor-pointer"
                                    >
                                      Treat as New
                                    </button>
                                  </>
                                ) : isMatched ? (
                                  <span className="inline-flex flex-wrap items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold bg-emerald-50 text-emerald-800 border border-emerald-200">
                                    <Check className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
                                    <span className="font-mono font-bold">{li.matchedProductSku || "SKU"}</span>
                                    <span>· {li.matchedProductName}</span>
                                    {li.remembered && (
                                      <span className="ml-0.5 rounded bg-emerald-100 px-1.5 py-0.2 text-[10px] font-bold uppercase tracking-wide text-emerald-800">
                                        Remembered
                                      </span>
                                    )}
                                  </span>
                                ) : (
                                  <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-semibold bg-blue-50 text-[#185ad8] border border-blue-200">
                                    <Tag className="h-3.5 w-3.5" />
                                    New Item (Creates in Zoho &amp; DB)
                                  </span>
                                )}
                              </div>

                              <div className="flex items-center gap-1.5 shrink-0">
                                <button
                                  type="button"
                                  onClick={() =>
                                    activeSearchLineId === li.id
                                      ? setActiveSearchLineId(null)
                                      : handleOpenProductSearch(li.id!, li.name)
                                  }
                                  className="min-h-[34px] px-2.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-[#185ad8] inline-flex items-center gap-1 cursor-pointer"
                                >
                                  <Search className="h-3.5 w-3.5" />
                                  {li.matchedProductId ? "Change Match" : "Match Existing"}
                                </button>
                                <button
                                  type="button"
                                  aria-label={`Remove line ${lineNum}`}
                                  onClick={() => removeLineItem(li.id!)}
                                  className="min-h-[34px] min-w-[34px] px-2 rounded-lg text-red-600 hover:bg-red-50 inline-flex items-center justify-center cursor-pointer"
                                  title="Remove line item"
                                >
                                  <Trash2 className="h-4 w-4" />
                                </button>
                              </div>
                            </div>

                            {/* Per-Box Red Issue Callout */}
                            {hasIssue && (
                              <div className="px-3.5 sm:px-4 py-2 bg-red-100/80 border-b border-red-200 text-xs font-semibold text-red-800 flex items-start gap-2">
                                <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-red-600" />
                                <span>
                                  Line #{lineNum}:{" "}
                                  {[...lineIssue.reasons, ...(lineIssue.serverNote ? [lineIssue.serverNote] : [])].join(" • ")}
                                </span>
                              </div>
                            )}

                            {/* Box Body */}
                            <div className="p-3.5 sm:p-4 space-y-3">
                              {/* Full Product Name from Invoice */}
                              <div>
                                <label className={`block text-[10px] font-bold uppercase tracking-[0.04em] mb-1 ${lineIssue.fields.name ? "text-red-700" : "text-slate-500"}`}>
                                  Invoice Product Name / Description *
                                </label>
                                <Input
                                  aria-label={`Line ${lineNum} description`}
                                  value={li.name}
                                  onChange={(e) => updateLineItem(li.id!, { name: e.target.value })}
                                  className={`h-10 text-sm font-semibold bg-white ${
                                    lineIssue.fields.name ? "border-2 border-red-500 focus-visible:ring-red-500" : ""
                                  }`}
                                />
                              </div>

                              {/* Inline Product Search Dropdown */}
                              {activeSearchLineId === li.id && (
                                <div className="p-3 bg-white border-2 border-blue-300 rounded-xl shadow-md text-xs space-y-2">
                                  <div className="flex items-center gap-1.5">
                                    <Input
                                      value={searchQuery}
                                      onChange={(e) => {
                                        setSearchQuery(e.target.value);
                                        void triggerProductSearch(e.target.value);
                                      }}
                                      placeholder="Type SKU, part code (e.g. ECSHG318130), or name..."
                                      className="h-9 text-xs sm:text-sm"
                                      autoFocus
                                    />
                                    <Button
                                      type="button"
                                      variant="ghost"
                                      size="sm"
                                      onClick={() => setActiveSearchLineId(null)}
                                      className="h-9 w-9 p-0"
                                    >
                                      <X className="h-4 w-4" />
                                    </Button>
                                  </div>

                                  {searchingProduct ? (
                                    <div className="py-2 text-center text-slate-500 flex items-center justify-center gap-1.5">
                                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                      <span>Searching catalog &amp; Zoho...</span>
                                    </div>
                                  ) : searchResults.length > 0 ? (
                                    <div className="max-h-48 overflow-y-auto divide-y divide-slate-100 rounded-lg border border-slate-200">
                                      {searchResults.map((p) => (
                                        <button
                                          key={p.id}
                                          type="button"
                                          onClick={() => selectMatchedProduct(li.id!, p)}
                                          className="w-full text-left px-3 py-2 hover:bg-blue-50 flex items-center justify-between gap-2 cursor-pointer"
                                        >
                                          <span className="whitespace-normal break-words font-semibold text-slate-800">{p.name}</span>
                                          <span className="shrink-0 font-mono text-[11px] px-2 py-0.5 rounded bg-slate-100 text-slate-700 font-semibold">
                                            {p.sku}
                                          </span>
                                        </button>
                                      ))}
                                    </div>
                                  ) : searchQuery.length >= 2 ? (
                                    <div className="py-1.5 text-center text-slate-400">
                                      No matching products found
                                    </div>
                                  ) : (
                                    <div className="py-1.5 text-center text-slate-400">
                                      Type at least 2 characters to search
                                    </div>
                                  )}

                                  <div className="pt-1 border-t border-slate-100 flex justify-between items-center">
                                    <button
                                      type="button"
                                      onClick={() => selectMatchedProduct(li.id!, null)}
                                      className="text-[11px] font-semibold text-amber-700 hover:underline cursor-pointer"
                                    >
                                      Unlink (Treat as new product)
                                    </button>
                                  </div>
                                </div>
                              )}

                              {/* Unclipped Pricing, HSN & Quantity Grid */}
                              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
                                <div>
                                  <label className="block text-[10px] font-bold uppercase tracking-[0.04em] text-slate-500 mb-1">
                                    HSN
                                  </label>
                                  <Input
                                    aria-label={`Line ${lineNum} HSN code`}
                                    value={li.hsn || ""}
                                    autoCorrect="off"
                                    autoCapitalize="none"
                                    spellCheck={false}
                                    onChange={(e) => updateLineItem(li.id!, { hsn: e.target.value })}
                                    className="h-9 text-xs font-mono tabular-nums bg-white"
                                    placeholder="HSN"
                                  />
                                </div>
                                <div>
                                  <label className={`block text-[10px] font-bold uppercase tracking-[0.04em] mb-1 ${lineIssue.fields.quantity ? "text-red-700" : "text-slate-500"}`}>
                                    Qty *
                                  </label>
                                  <Input
                                    aria-label={`Line ${lineNum} quantity`}
                                    type="number"
                                    value={Number.isFinite(li.quantity) && li.quantity > 0 ? li.quantity : li.quantity === 0 ? "" : li.quantity}
                                    onChange={(e) => {
                                      const raw = e.target.value;
                                      updateLineItem(li.id!, { quantity: raw === "" ? 0 : parseInt(raw, 10) });
                                    }}
                                    className={`h-9 text-xs font-mono font-semibold text-right tabular-nums bg-white ${
                                      lineIssue.fields.quantity ? "border-2 border-red-500 focus-visible:ring-red-500" : ""
                                    }`}
                                    min={1}
                                  />
                                </div>
                                <div>
                                  <label className={`block text-[10px] font-bold uppercase tracking-[0.04em] mb-1 ${lineIssue.fields.rate ? "text-red-700" : "text-slate-500"}`}>
                                    Unit Rate (₹) *
                                  </label>
                                  <Input
                                    aria-label={`Line ${lineNum} unit rate`}
                                    type="number"
                                    step="0.01"
                                    value={Number.isFinite(li.rate) ? li.rate : ""}
                                    onChange={(e) => {
                                      const raw = e.target.value;
                                      updateLineItem(li.id!, { rate: raw === "" ? Number.NaN : parseFloat(raw) });
                                    }}
                                    className={`h-9 text-xs font-mono font-semibold text-right tabular-nums bg-white ${
                                      lineIssue.fields.rate ? "border-2 border-red-500 focus-visible:ring-red-500" : ""
                                    }`}
                                  />
                                </div>
                                <div>
                                  <label className="block text-[10px] font-bold uppercase tracking-[0.04em] text-slate-500 mb-1">
                                    GST %
                                  </label>
                                  <select
                                    aria-label={`Line ${lineNum} GST percentage`}
                                    value={li.gstPercent}
                                    onChange={(e) => updateLineItem(li.id!, { gstPercent: parseFloat(e.target.value) || 0 })}
                                    className="h-9 text-xs border border-slate-300 rounded-md bg-white w-full text-right px-2 font-mono tabular-nums focus:outline-none focus:border-slate-900"
                                  >
                                    <option value={0}>0%</option>
                                    <option value={5}>5%</option>
                                    <option value={12}>12%</option>
                                    <option value={18}>18%</option>
                                    <option value={28}>28%</option>
                                  </select>
                                </div>
                                <div>
                                  <span className="block text-[10px] font-bold uppercase tracking-[0.04em] text-slate-500 mb-1">
                                    Tax (₹)
                                  </span>
                                  <div className="h-9 rounded-md border border-slate-200 bg-slate-50 px-2.5 flex items-center justify-end text-xs font-mono text-slate-700 tabular-nums">
                                    {li.taxAmount.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                  </div>
                                </div>
                                <div>
                                  <span className="block text-[10px] font-bold uppercase tracking-[0.04em] text-slate-500 mb-1">
                                    Total (₹)
                                  </span>
                                  <div className="h-9 rounded-md border border-slate-200 bg-slate-100 px-2.5 flex items-center justify-end text-xs font-mono font-bold text-slate-900 tabular-nums">
                                    {li.total.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                  </div>
                                </div>
                              </div>

                              {/* New-Item or Non-Stock Fields (unclipped, full-width labels & red validation) */}
                              {isLineNonStock(li) ? (
                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 p-3 rounded-xl bg-indigo-50/50 border border-indigo-200">
                                  <div>
                                    <label className="block text-[10px] font-bold uppercase tracking-[0.04em] mb-1 text-slate-600">
                                      Category *
                                    </label>
                                    <select
                                      value={li.categoryId || ""}
                                      onChange={(e) => {
                                        const nextCategoryId = e.target.value || null;
                                        const nextCat = setupData?.categories?.find((c) => c.id === nextCategoryId);
                                        const nextNonStock = Boolean(nextCat?.isNonStock);
                                        const nextCatQtyOnly = Boolean(nextCat?.isQuantityOnly);
                                        updateLineItem(li.id!, {
                                          categoryId: nextCategoryId,
                                          trackingType: nextNonStock ? "NON_STOCK" : undefined,
                                          generateSerials: nextNonStock || nextCatQtyOnly ? false : undefined,
                                          serialNumbers: nextNonStock || nextCatQtyOnly ? [] : undefined,
                                        });
                                      }}
                                      className="h-9 text-xs rounded-md bg-white w-full px-2 border border-slate-300"
                                    >
                                      <option value="">-- Select Category --</option>
                                      {(setupData?.categories || []).map((c) => (
                                        <option key={c.id} value={c.id}>{c.name}</option>
                                      ))}
                                    </select>
                                  </div>
                                  <div>
                                    <label className={`block text-[10px] font-bold uppercase tracking-[0.04em] mb-1 ${lineIssue.fields.expenseAccountId ? "text-red-700" : "text-slate-600"}`}>
                                      Expense / Fixed-Asset Account *
                                    </label>
                                    <select
                                      value={li.expenseAccountId || ""}
                                      onChange={(e) =>
                                        updateLineItem(li.id!, { expenseAccountId: e.target.value || null })
                                      }
                                      className={`h-9 text-xs rounded-md bg-white w-full px-2 ${
                                        lineIssue.fields.expenseAccountId
                                          ? "border-2 border-red-500"
                                          : "border border-slate-300"
                                      }`}
                                    >
                                      <option value="">-- Select Expense / Fixed-Asset Account --</option>
                                      {(setupData?.accounts || [])
                                        .filter((a) =>
                                          ["expense", "other_expense", "fixed_asset", "cost_of_goods_sold"].includes(
                                            a.type
                                          )
                                        )
                                        .map((a) => (
                                          <option key={a.id} value={a.id}>
                                            {a.name} ({a.type.replace(/_/g, " ")})
                                          </option>
                                        ))}
                                    </select>
                                  </div>
                                  <div className="sm:col-span-2 flex flex-wrap items-center gap-2 text-[11px] text-indigo-900">
                                    <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-indigo-100 border border-indigo-200 font-semibold">
                                      NON_STOCK · Store Purchase Equipment
                                    </span>
                                    <span>
                                      No serials, no barcodes, no stock increment, no bin or assembly. Posted to Zoho/Zakya GST bill &amp; GSTR-2B input tracking.
                                    </span>
                                  </div>
                                </div>
                              ) : !li.matchedProductId && (
                                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5 p-3 rounded-xl bg-white border border-slate-200">
                                  <div>
                                    <label className={`block text-[10px] font-bold uppercase tracking-[0.04em] mb-1 ${lineIssue.fields.proposedSku ? "text-red-700" : "text-slate-600"}`}>
                                      SKU *
                                    </label>
                                    <Input
                                      type="text"
                                      value={li.proposedSku || ""}
                                      onChange={(e) =>
                                        updateLineItem(li.id!, {
                                          proposedSku: e.target.value.toUpperCase().replace(/[^A-Z0-9-]/g, ""),
                                        })
                                      }
                                      placeholder="e.g. SPR-98796"
                                      className={`h-9 text-xs font-mono ${
                                        lineIssue.fields.proposedSku ? "border-2 border-red-500 focus-visible:ring-red-500" : ""
                                      }`}
                                    />
                                  </div>
                                  <div>
                                    <label className={`block text-[10px] font-bold uppercase tracking-[0.04em] mb-1 ${lineIssue.fields.sellingPrice ? "text-red-700" : "text-slate-600"}`}>
                                      Selling ₹ *
                                    </label>
                                    <Input
                                      type="number"
                                      step="0.01"
                                      value={li.sellingPrice ?? ""}
                                      onChange={(e) => updateLineItem(li.id!, { sellingPrice: parseFloat(e.target.value) || null })}
                                      placeholder="MRP / Selling Rate"
                                      className={`h-9 text-xs font-mono tabular-nums ${
                                        lineIssue.fields.sellingPrice ? "border-2 border-red-500 focus-visible:ring-red-500" : ""
                                      }`}
                                    />
                                  </div>
                                  <div>
                                    <label className={`block text-[10px] font-bold uppercase tracking-[0.04em] mb-1 ${lineIssue.fields.brandId ? "text-red-700" : "text-slate-600"}`}>
                                      Brand *
                                    </label>
                                    <select
                                      value={li.brandId || ""}
                                      onChange={(e) => updateLineItem(li.id!, { brandId: e.target.value || null })}
                                      className={`h-9 text-xs rounded-md bg-white w-full px-2 ${
                                        lineIssue.fields.brandId ? "border-2 border-red-500" : "border border-slate-300"
                                      }`}
                                    >
                                      <option value="">-- Select Brand --</option>
                                      {(setupData?.brands || []).map((b) => (
                                        <option key={b.id} value={b.id}>{b.name}</option>
                                      ))}
                                    </select>
                                  </div>
                                  <div>
                                    <label className={`block text-[10px] font-bold uppercase tracking-[0.04em] mb-1 ${lineIssue.fields.categoryId ? "text-red-700" : "text-slate-600"}`}>
                                      Category *
                                    </label>
                                    <select
                                      value={li.categoryId || ""}
                                      onChange={(e) => {
                                        const nextCategoryId = e.target.value || null;
                                        const nextSku = li.proposedSku
                                          ? formatSkuWithCategory(li.proposedSku, nextCategoryId, setupData?.categories)
                                          : li.proposedSku;
                                        const nextCatQtyOnly = Boolean(
                                          nextCategoryId &&
                                            setupData?.categories?.find((c) => c.id === nextCategoryId)?.isQuantityOnly
                                        );
                                        if (li.id) {
                                          setCustomSerialLines((prev) => ({ ...prev, [li.id!]: false }));
                                          setCustomSerialToggleLines((prev) => ({ ...prev, [li.id!]: false }));
                                          setQuantityOnlyLineIds((prev) => ({ ...prev, [li.id!]: nextCatQtyOnly }));
                                        }
                                        updateLineItem(li.id!, {
                                          categoryId: nextCategoryId,
                                          proposedSku: nextSku,
                                          generateSerials: nextCatQtyOnly ? false : undefined,
                                          serialNumbers: nextCatQtyOnly ? [] : undefined,
                                        });
                                      }}
                                      className={`h-9 text-xs rounded-md bg-white w-full px-2 ${
                                        lineIssue.fields.categoryId ? "border-2 border-red-500" : "border border-slate-300"
                                      }`}
                                    >
                                      <option value="">-- Select Category --</option>
                                      {(setupData?.categories || []).map((c) => (
                                        <option key={c.id} value={c.id}>{c.name}</option>
                                      ))}
                                    </select>
                                  </div>
                                </div>
                              )}

                              {/* Per-line Zoho Serial Number Preview & Toggle */}
                              {!isLineNonStock(li) && (() => {
                                const qtyOnly = isLineQtyOnly(li) || Boolean(li.zohoBatchTracked);
                                const hasSku = Boolean(li.matchedProductSku || li.proposedSku?.trim());
                                const serialsActive = !qtyOnly && Boolean(li.generateSerials);
                                return (
                                  <div className="flex flex-wrap items-center gap-2.5 pt-1 text-xs">
                                    <label
                                      className={`inline-flex items-center gap-2 select-none ${
                                        qtyOnly ? "cursor-not-allowed text-slate-400" : "cursor-pointer text-slate-700"
                                      }`}
                                    >
                                      <input
                                        type="checkbox"
                                        checked={serialsActive}
                                        disabled={qtyOnly}
                                        onChange={(e) => {
                                          if (qtyOnly) return;
                                          const checked = e.target.checked;
                                          if (li.id) {
                                            setCustomSerialLines((prev) => ({ ...prev, [li.id!]: false }));
                                            setCustomSerialToggleLines((prev) => ({ ...prev, [li.id!]: true }));
                                          }
                                          updateLineItem(li.id!, {
                                            generateSerials: checked,
                                            serialNumbers: checked ? li.serialNumbers : [],
                                          });
                                        }}
                                        className="h-4 w-4 rounded border-slate-300 accent-slate-900 disabled:opacity-50"
                                      />
                                      <span className="font-semibold">Generate Zoho Serials</span>
                                    </label>

                                    {qtyOnly ? (
                                      <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-slate-100 text-slate-600 border border-slate-200 text-[11px] font-medium">
                                        Qty-only (Spares / Accessories)
                                      </span>
                                    ) : serialsActive ? (
                                      <>
                                        {li.serialNumbers && li.serialNumbers.length > 0 ? (
                                          <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-indigo-50 text-indigo-800 border border-indigo-200 font-mono text-[11px] font-semibold">
                                            {li.serialNumbers.length === 1
                                              ? li.serialNumbers[0]
                                              : `${li.serialNumbers[0]} … ${li.serialNumbers[li.serialNumbers.length - 1]} (${li.serialNumbers.length})`}
                                          </span>
                                        ) : (
                                          <span className="text-[11px] text-slate-500">
                                            {!hasSku
                                              ? "Enter SKU to preview serials"
                                              : serialPreviewLoading
                                              ? "Loading serial preview…"
                                              : serialPreviewWarning || "Serials allocated on submit"}
                                          </span>
                                        )}
                                        <button
                                          type="button"
                                          onClick={() =>
                                            setEditingSerialLineId(editingSerialLineId === li.id ? null : li.id!)
                                          }
                                          className="text-[11px] font-semibold text-[#185ad8] hover:underline cursor-pointer"
                                        >
                                          {editingSerialLineId === li.id ? "Done" : "Edit serials"}
                                        </button>
                                      </>
                                    ) : null}
                                  </div>
                                );
                              })()}

                              {li.zohoBatchTracked && (
                                <div
                                  className={`p-2.5 rounded-lg border flex flex-wrap items-center gap-2.5 ${
                                    lineIssue.fields.batchNumber
                                      ? "bg-red-50 border-red-400"
                                      : "bg-indigo-50/60 border-indigo-200"
                                  }`}
                                >
                                  <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-indigo-100 text-indigo-900 border border-indigo-200 text-[11px] font-semibold">
                                    Batch-tracked in Zakya
                                  </span>
                                  {!li.batchNumber?.trim() && (
                                    <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-white text-indigo-800 border border-indigo-200 font-mono text-[11px] font-semibold">
                                      Auto: {li.previewBatchNumber || "Generated on submit"} (qty {li.quantity})
                                    </span>
                                  )}
                                  <div className="flex-1 min-w-[220px]">
                                    <input
                                      type="text"
                                      value={li.batchNumber || ""}
                                      onChange={(e) => {
                                        const raw = e.target.value;
                                        const parts = raw
                                          .split(",")
                                          .map((s) => s.trim())
                                          .filter(Boolean);
                                        const hasSplitQty = parts.some((p) => /:\s*[0-9]+(?:\.[0-9]+)?$/.test(p));
                                        const parsedBatches = hasSplitQty
                                          ? parts.map((p) => {
                                              const m = /^(.*?):\s*([0-9]+(?:\.[0-9]+)?)$/.exec(p);
                                              return m
                                                ? { batchNumber: m[1].trim(), inQuantity: Number(m[2]) }
                                                : { batchNumber: p, inQuantity: 0 };
                                            })
                                          : undefined;
                                        updateLineItem(li.id!, {
                                          batchNumber: raw,
                                          batches: parsedBatches,
                                        });
                                      }}
                                      placeholder="Optional: supplier batch (e.g. LOT-1 or LOT-1:2, LOT-2:3)"
                                      className={`w-full rounded-md border px-2.5 py-1.5 text-xs bg-white focus:outline-none focus:ring-2 ${
                                        lineIssue.fields.batchNumber
                                          ? "border-red-400 focus:ring-red-200"
                                          : "border-indigo-200 focus:ring-indigo-200"
                                      }`}
                                    />
                                  </div>
                                </div>
                              )}

                              {!isLineQtyOnly(li) && li.generateSerials && editingSerialLineId === li.id && (
                                <div className={`p-2.5 rounded-lg border space-y-1.5 ${lineIssue.fields.serials ? "bg-red-50 border-red-400" : "bg-slate-50 border-slate-200"}`}>
                                  <label className="block text-[11px] font-semibold text-slate-700">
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
                                    className="w-full rounded-md border border-slate-300 bg-white p-2 text-xs font-mono"
                                  />
                                </div>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  {/* Zoho New-Item Settings & Totals Summary */}
                  <div
                    id="inv-section-accounts"
                    className={`flex flex-col lg:flex-row items-start lg:items-end justify-between gap-4 p-4 rounded-xl border-2 transition-colors ${
                      sectionErrors.accounts
                        ? "bg-red-50/70 border-red-400"
                        : "bg-slate-50 border-slate-200"
                    }`}
                  >
                    <div className="space-y-2.5 flex-1 w-full">
                      {hasNewItems ? (
                        <>
                          <div className="flex items-center justify-between gap-2 flex-wrap">
                            <span className={`text-xs font-bold uppercase tracking-[0.04em] flex items-center gap-1.5 ${sectionErrors.accounts ? "text-red-700" : "text-slate-700"}`}>
                              Zoho Books New-Item Defaults
                              {sectionErrors.accounts && (
                                <Badge variant="danger" className="text-[10px]">
                                  Issue
                                </Badge>
                              )}
                            </span>
                            {setupData && !setupData.nextSku && (
                              <a href="/settings/product-sku" className="text-xs font-medium text-blue-600 hover:underline">
                                Set next numeric SKU in Settings → Product SKU
                              </a>
                            )}
                          </div>
                          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
                            <div>
                              <label className={`block text-[10px] font-semibold ${hasNewItems && !unit.trim() ? "text-red-700" : "text-slate-600"}`}>Unit *</label>
                              <Input
                                value={unit}
                                onChange={(e) => setUnit(e.target.value)}
                                placeholder="pcs"
                                className={`h-9 sm:h-8 text-xs mt-0.5 ${hasNewItems && !unit.trim() ? "border-2 border-red-500 bg-white" : ""}`}
                              />
                            </div>
                            <div>
                              <label className={`block text-[10px] font-semibold ${hasNewItems && !salesAccountId ? "text-red-700" : "text-slate-600"}`}>Sales Account *</label>
                              <select
                                value={salesAccountId}
                                onChange={(e) => setSalesAccountId(e.target.value)}
                                className={`h-9 sm:h-8 text-xs rounded-md bg-white w-full px-2 mt-0.5 ${hasNewItems && !salesAccountId ? "border-2 border-red-500" : "border border-slate-300"}`}
                              >
                                <option value="">-- Select --</option>
                                {(setupData?.accounts || [])
                                  .filter((a) => ["income", "other_income"].includes(a.type))
                                  .map((a) => (
                                    <option key={a.id} value={a.id}>{a.name}</option>
                                  ))}
                              </select>
                            </div>
                            <div>
                              <label className={`block text-[10px] font-semibold ${hasNewItems && !purchaseAccountId ? "text-red-700" : "text-slate-600"}`}>Purchase Account *</label>
                              <select
                                value={purchaseAccountId}
                                onChange={(e) => setPurchaseAccountId(e.target.value)}
                                className={`h-9 sm:h-8 text-xs rounded-md bg-white w-full px-2 mt-0.5 ${hasNewItems && !purchaseAccountId ? "border-2 border-red-500" : "border border-slate-300"}`}
                              >
                                <option value="">-- Select --</option>
                                {(setupData?.accounts || [])
                                  .filter((a) => ["cost_of_goods_sold", "expense"].includes(a.type))
                                  .map((a) => (
                                    <option key={a.id} value={a.id}>{a.name}</option>
                                  ))}
                              </select>
                            </div>
                            <div>
                              <label className={`block text-[10px] font-semibold ${(hasNewItems && !inventoryAccountId) || Boolean(serverSectionFlags.accounts) ? "text-red-700" : "text-slate-600"}`}>Inventory Account *</label>
                              <select
                                value={inventoryAccountId}
                                onChange={(e) => setInventoryAccountId(e.target.value)}
                                className={`h-9 sm:h-8 text-xs rounded-md bg-white w-full px-2 mt-0.5 ${(hasNewItems && !inventoryAccountId) || Boolean(serverSectionFlags.accounts) ? "border-2 border-red-500" : "border border-slate-300"}`}
                              >
                                <option value="">-- Select --</option>
                                {(setupData?.accounts || [])
                                  .filter((a) => a.type === "stock")
                                  .map((a) => (
                                    <option key={a.id} value={a.id}>{a.name}</option>
                                  ))}
                              </select>
                            </div>
                          </div>
                          {sectionErrors.accounts && (
                            <p className="text-xs font-semibold text-red-700 flex items-center gap-1">
                              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                              {sectionErrors.accounts}
                            </p>
                          )}
                        </>
                      ) : (
                        <p className="text-xs text-slate-600">
                          All items match existing products. Submitting will create the Zoho bill (with PDF attached) and open the Inbound shipment.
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
              <div className="flex flex-wrap items-center justify-between gap-2 px-4 sm:px-5 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] border-t border-slate-200 bg-white sm:bg-slate-50 shrink-0">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setInvoiceData(null);
                    setFile(null);
                  }}
                  disabled={saving}
                  className="min-h-[44px] text-xs sm:text-sm"
                >
                  Re-upload
                </Button>

                <div className="flex flex-wrap items-center gap-2 flex-1 sm:flex-none justify-end">
                  {totalIssuesCount > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        if (sectionErrors.vendor) return scrollToElementId("inv-section-vendor");
                        if (sectionErrors.invoiceMeta) return scrollToElementId("inv-section-meta");
                        if (sectionErrors.accounts) return scrollToElementId("inv-section-accounts");
                        if (issueLineEntries[0]) {
                          setLineFilter("issues");
                          setTimeout(() => scrollToElementId(`inv-line-box-${issueLineEntries[0].lineNum}`), 40);
                        }
                      }}
                      className="rounded-full bg-red-100 border border-red-300 px-3 py-1.5 text-xs font-bold text-red-700 hover:bg-red-200 inline-flex items-center gap-1 cursor-pointer"
                    >
                      <AlertTriangle className="h-3.5 w-3.5" />
                      {totalIssuesCount} issue{totalIssuesCount === 1 ? "" : "s"}
                    </button>
                  )}
                  <Button type="button" variant="ghost" onClick={closeModal} disabled={saving} className="hidden sm:inline-flex min-h-[44px]">
                    Cancel
                  </Button>
                  <Button
                    type="button"
                    variant="success"
                    onClick={handleSaveAndPush}
                    disabled={saving || lineItems.length === 0}
                    className="flex-1 sm:flex-none min-h-[48px] sm:min-h-[44px] gap-2 text-sm font-semibold"
                  >
                    {saving && <Loader2 className="h-4 w-4 animate-spin" />}
                    {allLinesNonStock
                      ? "Create GST Bill →"
                      : hasNewItems
                      ? "Create Items & Inbound →"
                      : "Create Bill & Inbound →"}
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

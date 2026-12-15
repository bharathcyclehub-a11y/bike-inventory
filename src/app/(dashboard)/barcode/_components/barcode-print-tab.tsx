"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useSession } from "next-auth/react";
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardList,
  History,
  MapPin,
  Minus,
  Plus,
  Printer,
  QrCode,
  ShieldAlert,
  Trash2,
  X,
} from "lucide-react";
import { InlineBarcodeInput } from "@/components/scanner/inline-barcode-input";
import { UnitLabelSheet } from "@/components/units/unit-label-sheet";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { apiTry } from "@/lib/api-client";
import { createLogger } from "@/lib/logger";
import { loadTemplate, formatFieldValue } from "@/lib/label-template";
import {
  resolveProductPacking,
  type PackingAssemblyType,
  type CyclesPerBox,
} from "@/lib/packing";
import type { ResolvedPrintCandidate } from "@/app/api/barcode/resolve/route";

const log = createLogger("barcode:print-tab");

interface QueueItem {
  queueKey: string;
  kind: "UNIT" | "SKU" | "BATCH";
  productId: string;
  unitId?: string;
  unitCode?: string;
  frameNumber?: string | null;
  batchNo?: string;
  sku: string;
  productName: string;
  brandName: string | null;
  color: string | null;
  mrp: number;
  sellingPrice: number;
  warehouseName?: string;
  binCode?: string | null;
  packingType?: PackingAssemblyType;
  cyclesPerBox?: CyclesPerBox;
  isSpecialPacking?: boolean;
  packingLabel?: string;
  copies: number;
}

interface PrintJobRow {
  id: string;
  format: string;
  status: string;
  totalLabels: number;
  requestedAt: string;
  confirmedAt: string | null;
  notes: string | null;
}

interface WarehouseOption {
  id: string;
  name: string;
}

function queueStorageKey(userId: string, warehouseId: string) {
  return `bch:print-queue:${userId || "anon"}:${warehouseId || "all"}`;
}

function readQueue(key: string): QueueItem[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = localStorage.getItem(key);
    const parsed = raw ? JSON.parse(raw) : null;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function BarcodePrintTab() {
  const { data: session } = useSession();
  const userId = (session?.user as { userId?: string } | undefined)?.userId ?? "anon";

  const [warehouses, setWarehouses] = useState<WarehouseOption[]>([]);
  const [warehouseId, setWarehouseId] = useState("");
  const storageKey = queueStorageKey(userId, warehouseId);

  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [hydratedKey, setHydratedKey] = useState<string>("");
  const [resolving, setResolving] = useState(false);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState("");
  const [flags, setFlags] = useState<Array<{ code: string; status: string; message: string }>>([]);

  const [duplicatePrompt, setDuplicatePrompt] = useState<ResolvedPrintCandidate | null>(null);

  const [skuPicker, setSkuPicker] = useState<{
    candidate: ResolvedPrintCandidate;
    selectedUnitIds: Set<string>;
  } | null>(null);

  const [printUnitIds, setPrintUnitIds] = useState<string[] | null>(null);
  const [singleReplacement, setSingleReplacement] = useState(false);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [jobs, setJobs] = useState<PrintJobRow[]>([]);
  const [priorPrintedUnitIds, setPriorPrintedUnitIds] = useState<Set<string>>(new Set());
  const [showHistory, setShowHistory] = useState(false);

  useEffect(() => {
    let cancelled = false;
    apiTry<WarehouseOption[]>("/api/warehouses").then(({ data }) => {
      if (!cancelled && Array.isArray(data)) {
        setWarehouses(data);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const loaded = readQueue(storageKey);
    setQueue(loaded);
    setHydratedKey(storageKey);
  }, [storageKey]);

  useEffect(() => {
    if (hydratedKey !== storageKey) return;
    try {
      localStorage.setItem(storageKey, JSON.stringify(queue));
    } catch {
      /* storage quota full */
    }
  }, [queue, storageKey, hydratedKey]);

  const loadJobs = useCallback(async () => {
    const qs = warehouseId ? `?warehouseId=${encodeURIComponent(warehouseId)}` : "";
    const { data } = await apiTry<{
      jobs: PrintJobRow[];
      priorPrintedUnits: Array<{ entityId: string }>;
    }>(`/api/barcode/print-jobs${qs}`);
    if (data) {
      setJobs(data.jobs);
      setPriorPrintedUnitIds(new Set(data.priorPrintedUnits.map((p) => p.entityId).filter(Boolean)));
    }
  }, [warehouseId]);

  useEffect(() => {
    void loadJobs();
  }, [loadJobs]);

  const addUnitToQueue = useCallback((c: ResolvedPrintCandidate, forceExtraCopy = false) => {
    if (!c.unit || !c.product) return;
    const u = c.unit;
    const p = c.product;
    const qKey = `UNIT:${u.id}`;

    setQueue((prev) => {
      const idx = prev.findIndex((item) => item.queueKey === qKey);
      if (idx >= 0) {
        if (!forceExtraCopy) {
          setDuplicatePrompt(c);
          return prev;
        }
        const next = [...prev];
        next[idx] = { ...next[idx], copies: next[idx].copies + 1 };
        return next;
      }
      return [
        ...prev,
        {
          queueKey: qKey,
          kind: "UNIT",
          productId: p.id,
          unitId: u.id,
          unitCode: u.unitCode,
          frameNumber: u.frameNumber,
          sku: p.sku,
          productName: p.name,
          brandName: p.brandName,
          color: p.color,
          mrp: p.mrp,
          sellingPrice: p.sellingPrice,
          warehouseName: u.warehouseName,
          binCode: u.binCode,
          packingType: p.packingType,
          cyclesPerBox: p.cyclesPerBox,
          isSpecialPacking: p.isSpecialPacking,
          packingLabel: p.packingLabel,
          copies: 1,
        },
      ];
    });
  }, []);

  const addSkuOrBatchToQueue = useCallback((c: ResolvedPrintCandidate) => {
    if (!c.product) return;
    const p = c.product;
    const isBatch = c.status === "BATCH" && c.batch;
    const qKey = isBatch ? `BATCH:${p.id}:${c.batch!.batchNo}` : `SKU:${p.id}`;

    setQueue((prev) => {
      const idx = prev.findIndex((item) => item.queueKey === qKey);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = { ...next[idx], copies: next[idx].copies + 1 };
        return next;
      }
      return [
        ...prev,
        {
          queueKey: qKey,
          kind: isBatch ? "BATCH" : "SKU",
          productId: p.id,
          batchNo: isBatch ? c.batch!.batchNo : undefined,
          sku: p.sku,
          productName: p.name,
          brandName: p.brandName,
          color: p.color,
          mrp: p.mrp,
          sellingPrice: p.sellingPrice,
          packingType: p.packingType,
          cyclesPerBox: p.cyclesPerBox,
          isSpecialPacking: p.isSpecialPacking,
          packingLabel: p.packingLabel,
          copies: 1,
        },
      ];
    });
  }, []);

  const resolveCodes = useCallback(
    async (codes: string[]): Promise<boolean> => {
      const cleaned = codes.map((c) => c.trim()).filter(Boolean);
      if (cleaned.length === 0) return false;
      setResolving(true);
      const { data, error } = await apiTry<{ results: ResolvedPrintCandidate[] }>("/api/barcode/resolve", {
        method: "POST",
        json: { codes: cleaned, warehouseId: warehouseId || undefined },
      });
      setResolving(false);

      if (error || !data) {
        setFlags((prev) => [
          { code: cleaned.join(", "), status: "ERROR", message: error || "Failed to resolve barcode" },
          ...prev.slice(0, 9),
        ]);
        return false;
      }

      let anyMatched = false;
      const newFlags: Array<{ code: string; status: string; message: string }> = [];

      for (const r of data.results) {
        if (r.status === "UNIT") {
          anyMatched = true;
          addUnitToQueue(r, false);
        } else if (r.status === "SKU") {
          anyMatched = true;
          if (r.trackingType === "SERIALIZED" && (r.availableUnits?.length ?? 0) > 0) {
            setSkuPicker({
              candidate: r,
              selectedUnitIds: new Set([r.availableUnits![0].id]),
            });
          } else {
            addSkuOrBatchToQueue(r);
          }
        } else if (r.status === "BATCH") {
          anyMatched = true;
          addSkuOrBatchToQueue(r);
        } else {
          newFlags.push({
            code: r.inputCode,
            status: r.status,
            message: r.message || `Unrecognized code (${r.status})`,
          });
        }
      }

      if (newFlags.length > 0) {
        setFlags((prev) => [...newFlags, ...prev].slice(0, 12));
      }
      return anyMatched;
    },
    [warehouseId, addUnitToQueue, addSkuOrBatchToQueue]
  );

  function updateCopies(queueKey: string, delta: number) {
    setQueue((prev) =>
      prev.map((item) =>
        item.queueKey === queueKey ? { ...item, copies: Math.max(1, Math.min(200, item.copies + delta)) } : item
      )
    );
  }

  function setRowCopies(queueKey: string, val: number) {
    if (!Number.isFinite(val)) return;
    setQueue((prev) =>
      prev.map((item) =>
        item.queueKey === queueKey ? { ...item, copies: Math.max(1, Math.min(200, Math.round(val))) } : item
      )
    );
  }

  function removeRow(queueKey: string) {
    setQueue((prev) => prev.filter((item) => item.queueKey !== queueKey));
  }

  function selectFirstNFromSkuPicker(n: number) {
    if (!skuPicker?.candidate.availableUnits) return;
    const ids = skuPicker.candidate.availableUnits.slice(0, n).map((u) => u.id);
    setSkuPicker((prev) => (prev ? { ...prev, selectedUnitIds: new Set(ids) } : null));
  }

  function confirmPickedSkuUnits() {
    if (!skuPicker || !skuPicker.candidate.product) return;
    const p = skuPicker.candidate.product;
    const chosen = (skuPicker.candidate.availableUnits ?? []).filter((u) =>
      skuPicker.selectedUnitIds.has(u.id)
    );
    setQueue((prev) => {
      const next = [...prev];
      for (const u of chosen) {
        const qKey = `UNIT:${u.id}`;
        if (next.some((item) => item.queueKey === qKey)) continue;
        next.push({
          queueKey: qKey,
          kind: "UNIT",
          productId: p.id,
          unitId: u.id,
          unitCode: u.unitCode,
          frameNumber: u.frameNumber,
          sku: p.sku,
          productName: p.name,
          brandName: p.brandName,
          color: p.color,
          mrp: p.mrp,
          sellingPrice: p.sellingPrice,
          warehouseName: u.warehouseName,
          binCode: u.binCode,
          packingType: p.packingType,
          cyclesPerBox: p.cyclesPerBox,
          isSpecialPacking: p.isSpecialPacking,
          packingLabel: p.packingLabel,
          copies: 1,
        });
      }
      return next;
    });
    setSkuPicker(null);
  }

  const unitQueueItems = useMemo(() => queue.filter((q) => q.kind === "UNIT" && q.unitId), [queue]);
  const skuQueueItems = useMemo(() => queue.filter((q) => q.kind !== "UNIT"), [queue]);

  const queuePackingSummary = useMemo(() => {
    const typeSet = new Set<string>();
    let boxCount = 0;
    let twoBoxPending = 0;
    let unitStickers = 0;
    let unitCycles = 0;

    for (const item of unitQueueItems) {
      const resolved = resolveProductPacking({
        packingType: item.packingType,
        cyclesPerBox: item.cyclesPerBox,
        name: item.productName,
        sku: item.sku,
        brandName: item.brandName,
      });
      typeSet.add(item.packingLabel ?? resolved.shortLabel);
      unitCycles += item.copies;
      unitStickers += item.copies * (singleReplacement ? 1 : 2);
      for (let i = 0; i < item.copies; i += 1) {
        if (resolved.cyclesPerBox === 2) {
          twoBoxPending += 1;
          if (twoBoxPending === 2) {
            boxCount += 1;
            twoBoxPending = 0;
          }
        } else {
          boxCount += 1;
        }
      }
    }
    if (twoBoxPending > 0) boxCount += 1;

    const skuStickers = skuQueueItems.reduce((sum, q) => sum + q.copies, 0);
    return {
      packingTypes: typeSet.size > 0 ? [...typeSet].join(" + ") : null,
      boxCount,
      bicycleCount: unitCycles,
      totalStickers: unitStickers + skuStickers,
    };
  }, [unitQueueItems, skuQueueItems, singleReplacement]);

  const totalLabels = queuePackingSummary.totalStickers;

  async function startPrintFlow() {
    if (queue.length === 0) return;
    const jobItems = queue.map((q) => ({
      kind: q.kind,
      productId: q.productId,
      unitId: q.unitId,
      sku: q.sku,
      unitCode: q.unitCode,
      batchNo: q.batchNo,
      copies: q.kind === "UNIT" ? q.copies * (singleReplacement ? 1 : 2) : q.copies,
      isReprint: Boolean(q.unitId && priorPrintedUnitIds.has(q.unitId)),
    }));

    const format = unitQueueItems.length > 0 ? "roll_40x30_2ac" : "sku_template";
    const { data } = await apiTry<{ job: PrintJobRow }>("/api/barcode/print-jobs", {
      method: "POST",
      json: {
        warehouseId: warehouseId || undefined,
        format,
        items: jobItems,
      },
    });
    if (data?.job?.id) {
      setActiveJobId(data.job.id);
      void loadJobs();
    }

    if (unitQueueItems.length > 0) {
      const expandedIds: string[] = [];
      for (const item of unitQueueItems) {
        if (!item.unitId) continue;
        for (let i = 0; i < item.copies; i += 1) {
          expandedIds.push(item.unitId);
        }
      }
      setPrintUnitIds(expandedIds);
    }

    if (skuQueueItems.length > 0) {
      await printSkuLabels(skuQueueItems);
    }
  }

  async function printSkuLabels(items: QueueItem[]) {
    const template = loadTemplate();
    const visibleElements = template.elements.filter((el) => el.visible);
    const maxBarcodeMm = Math.max(4, template.height - template.padding * 2 - 11);
    const effectiveBarcodeMm = Math.min(template.barcodeHeight, maxBarcodeMm);

    const uniqueSkus = [...new Set(items.map((i) => i.sku))];
    const barcodeMap = new Map<string, string>();
    await Promise.all(
      uniqueSkus.map(async (sku) => {
        const res = await apiTry<{ image: string }>("/api/barcode", {
          method: "POST",
          json: { text: sku, type: "code128" },
        });
        if (res.data?.image) barcodeMap.set(sku, res.data.image);
      })
    );

    const allLabelsHtml: string[] = [];
    for (const item of items) {
      const barcodeImg = barcodeMap.get(item.sku);
      let labelHtml = "";
      for (const el of visibleElements) {
        if (el.type === "barcode") {
          if (barcodeImg) {
            labelHtml += `<div style="text-align:center;margin:0.5mm 0;flex-shrink:0;"><img src="${barcodeImg}" style="height:${effectiveBarcodeMm}mm;object-fit:contain;" /></div>`;
          }
        } else {
          const val = formatFieldValue(el.field, {
            name: item.productName,
            sku: item.sku,
            mrp: item.mrp,
            sellingPrice: item.sellingPrice,
            brand: item.brandName ?? undefined,
          });
          if (!val) continue;
          labelHtml += `<p style="font-size:${el.fontSize}pt;font-weight:${el.bold ? "bold" : "normal"};text-align:${el.align};line-height:1.25;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin:0;flex-shrink:0;">${val}</p>`;
        }
      }
      if (item.batchNo) {
        labelHtml += `<p style="font-size:6pt;font-weight:bold;text-align:center;margin:0;">Batch: ${item.batchNo}</p>`;
      }
      for (let i = 0; i < item.copies; i += 1) {
        allLabelsHtml.push(`<div class="label">${labelHtml}</div>`);
      }
    }

    const htmlContent = `<html><head><title>SKU Labels</title><style>
      * { margin: 0; padding: 0; box-sizing: border-box; }
      body { font-family: Arial, sans-serif; }
      .label { width: ${template.width}mm; height: ${template.height}mm; padding: ${template.padding}mm; display: flex; flex-direction: column; justify-content: center; page-break-after: always; overflow: hidden; }
      .label:last-child { page-break-after: auto; }
      @media print { @page { size: ${template.width}mm ${template.height}mm; margin: 0; } }
    </style></head><body>${allLabelsHtml.join("")}</body></html>`;

    const iframe = document.createElement("iframe");
    iframe.style.position = "fixed";
    iframe.style.top = "-10000px";
    iframe.style.left = "-10000px";
    iframe.style.width = "0";
    iframe.style.height = "0";
    document.body.appendChild(iframe);
    const doc = iframe.contentDocument || iframe.contentWindow?.document;
    if (doc) {
      doc.open();
      doc.write(htmlContent);
      doc.close();
      setTimeout(() => {
        iframe.contentWindow?.print();
        setTimeout(() => document.body.removeChild(iframe), 500);
      }, 300);
    }
    log.info("printed SKU/batch labels", { count: allLabelsHtml.length });
  }

  async function updateJobStatus(status: "CONFIRMED" | "CANCELLED" | "FAILED") {
    if (!activeJobId) return;
    await apiTry("/api/barcode/print-jobs", {
      method: "PATCH",
      json: { id: activeJobId, status },
    });
    if (status === "CONFIRMED") {
      setQueue([]);
    }
    setActiveJobId(null);
    void loadJobs();
  }

  return (
    <div className="space-y-3">
      {/* Scan-First Input Card (Minimum taps, zero clutter above input) */}
      <Card className="border-[#dce3ed] bg-white shadow-2xs">
        <CardContent className="p-3 sm:p-4 space-y-2.5">
          <InlineBarcodeInput
            continuous
            autoFocus
            loading={resolving}
            label="Scan unit barcode, frame, SKU, or batch"
            placeholder="Scan or enter code…"
            buttonLabel="Add"
            onScan={(code) => resolveCodes([code])}
          />

          {/* Compact 1-row tools strip */}
          <div className="flex items-center gap-1.5">
            {warehouses.length > 0 && (
              <div className="relative flex-1 min-w-[90px]">
                <MapPin className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-slate-400" />
                <select
                  aria-label="Filter print queue by location"
                  value={warehouseId}
                  onChange={(e) => setWarehouseId(e.target.value)}
                  className="w-full h-9 rounded-lg border border-[#dce3ed] bg-[#f5f7fa] pl-7 pr-1.5 py-0 text-[11px] font-medium text-[#18283e] truncate"
                >
                  <option value="">All Sites</option>
                  {warehouses.map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.name}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <button
              type="button"
              onClick={() => setPasteOpen((p) => !p)}
              className={`h-9 px-2 rounded-lg border text-[11px] font-semibold inline-flex items-center gap-1 shrink-0 cursor-pointer transition-colors ${
                pasteOpen
                  ? "border-[#185ad8] bg-[#edf4ff] text-[#185ad8]"
                  : "border-[#dce3ed] bg-white hover:bg-[#f5f7fa] text-[#334155]"
              }`}
            >
              <ClipboardList className="h-3.5 w-3.5" />
              <span>Paste</span>
            </button>

            <Link
              href="/units/labels?verify=1"
              className="h-9 px-2 rounded-lg border border-[#dce3ed] bg-white hover:bg-[#f5f7fa] text-[11px] font-semibold text-[#334155] inline-flex items-center gap-1 shrink-0"
            >
              <QrCode className="h-3.5 w-3.5 text-[#185ad8]" />
              <span>Verify</span>
            </Link>

            <button
              type="button"
              onClick={() => setShowHistory((h) => !h)}
              className={`h-9 px-2 rounded-lg border text-[11px] font-semibold inline-flex items-center gap-1 shrink-0 cursor-pointer transition-colors ${
                showHistory
                  ? "border-[#185ad8] bg-[#edf4ff] text-[#185ad8]"
                  : "border-[#dce3ed] bg-white hover:bg-[#f5f7fa] text-[#334155]"
              }`}
            >
              <History className="h-3.5 w-3.5" />
              <span>History</span>
            </button>
          </div>

          {pasteOpen && (
            <div className="rounded-xl border border-[#dce3ed] bg-[#f5f7fa] p-2.5 space-y-2">
              <textarea
                rows={3}
                value={pasteText}
                onChange={(e) => setPasteText(e.target.value)}
                placeholder="Paste codes separated by commas, spaces, or new lines…"
                className="w-full rounded-lg border border-slate-300 bg-white p-2 font-mono text-xs"
              />
              <div className="flex justify-end gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setPasteText("");
                    setPasteOpen(false);
                  }}
                >
                  Cancel
                </Button>
                <Button
                  size="sm"
                  disabled={resolving || !pasteText.trim()}
                  className="bg-[#185ad8] hover:bg-[#1047b3] text-white"
                  onClick={async () => {
                    const tokens = pasteText
                      .split(/[\s,;]+/)
                      .map((t) => t.trim())
                      .filter(Boolean);
                    await resolveCodes(tokens);
                    setPasteText("");
                    setPasteOpen(false);
                  }}
                >
                  Add All
                </Button>
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Duplicate Serial Confirmation */}
      {duplicatePrompt?.unit && (
        <div className="rounded-xl border border-amber-300 bg-amber-50 p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
          <div className="flex items-start sm:items-center gap-2 text-amber-950">
            <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0 mt-0.5 sm:mt-0" />
            <span>
              <strong className="font-mono">{duplicatePrompt.unit.unitCode}</strong> is already queued. Print an extra copy of this serial?
            </span>
          </div>
          <div className="flex items-center gap-2 self-end sm:self-auto">
            <Button size="sm" variant="outline" onClick={() => setDuplicatePrompt(null)}>
              Keep 1
            </Button>
            <Button
              size="sm"
              className="bg-amber-600 hover:bg-amber-700 text-white"
              onClick={() => {
                addUnitToQueue(duplicatePrompt, true);
                setDuplicatePrompt(null);
              }}
            >
              Add Copy
            </Button>
          </div>
        </div>
      )}

      {/* SKU Multi-Unit Picker (Quick target count pills inside picker) */}
      {skuPicker && skuPicker.candidate.product && (
        <Card className="border-blue-300 bg-[#edf4ff]/70">
          <CardContent className="p-3.5 space-y-2.5">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="text-xs font-bold text-[#14243b] truncate">
                  Pick Units · {skuPicker.candidate.product.name}
                </p>
                <p className="text-[11px] text-slate-600">
                  SKU {skuPicker.candidate.product.sku} · Select distinct unit codes
                </p>
              </div>
              <button type="button" onClick={() => setSkuPicker(null)} className="p-1 text-slate-500 hover:text-slate-900">
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] font-medium text-slate-600">Quick pick:</span>
              {[1, 2, 5, 10].map((n) => {
                const avail = skuPicker.candidate.availableUnits?.length ?? 0;
                if (n > avail && n > 1) return null;
                return (
                  <button
                    key={n}
                    type="button"
                    onClick={() => selectFirstNFromSkuPicker(Math.min(n, avail))}
                    className="h-7 px-2.5 rounded-md border border-blue-200 bg-white text-xs font-semibold text-[#185ad8] hover:bg-blue-50 cursor-pointer"
                  >
                    First {Math.min(n, avail)}
                  </button>
                );
              })}
            </div>

            <div className="max-h-48 overflow-y-auto grid grid-cols-1 sm:grid-cols-2 gap-1.5">
              {(skuPicker.candidate.availableUnits ?? []).map((u) => {
                const checked = skuPicker.selectedUnitIds.has(u.id);
                return (
                  <label
                    key={u.id}
                    className={`flex items-center gap-2 rounded-lg border px-2.5 py-2 text-xs cursor-pointer ${
                      checked ? "border-[#185ad8] bg-white font-semibold" : "border-slate-200 bg-white/80"
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => {
                        setSkuPicker((prev) => {
                          if (!prev) return null;
                          const next = new Set(prev.selectedUnitIds);
                          if (next.has(u.id)) next.delete(u.id);
                          else next.add(u.id);
                          return { ...prev, selectedUnitIds: next };
                        });
                      }}
                    />
                    <span className="font-mono">{u.unitCode}</span>
                    <span className="text-[11px] text-slate-500 truncate">
                      {u.warehouseName}
                      {u.binCode ? ` · ${u.binCode}` : ""}
                    </span>
                  </label>
                );
              })}
            </div>

            <div className="flex items-center justify-between pt-1">
              <span className="text-xs font-semibold text-[#14243b]">
                {skuPicker.selectedUnitIds.size} selected
              </span>
              <div className="flex gap-2">
                <Button size="sm" variant="outline" onClick={() => setSkuPicker(null)}>
                  Cancel
                </Button>
                <Button
                  size="sm"
                  disabled={skuPicker.selectedUnitIds.size === 0}
                  className="bg-[#185ad8] hover:bg-[#1047b3] text-white"
                  onClick={confirmPickedSkuUnits}
                >
                  Add {skuPicker.selectedUnitIds.size}
                </Button>
              </div>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Flagged Codes */}
      {flags.length > 0 && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2.5 space-y-1">
          <div className="flex items-center justify-between">
            <p className="text-xs font-bold text-rose-800 flex items-center gap-1.5">
              <ShieldAlert className="h-3.5 w-3.5" />
              Flagged ({flags.length})
            </p>
            <button type="button" onClick={() => setFlags([])} className="text-[11px] font-semibold text-rose-700 underline cursor-pointer">
              Clear
            </button>
          </div>
          {flags.map((f, i) => (
            <p key={i} className="text-xs text-rose-800 leading-snug">
              <span className="font-mono font-semibold">{f.code}</span> — {f.message}
            </p>
          ))}
        </div>
      )}

      {/* Print Request Confirmation */}
      {activeJobId && (
        <div className="rounded-xl border border-blue-200 bg-[#edf4ff] p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
          <div className="text-[#14243b]">
            <p className="font-bold">Confirm physical print output</p>
            <p className="text-[11px] text-slate-600">Queue stays intact if cancelled or failed.</p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button size="sm" variant="outline" onClick={() => void updateJobStatus("CANCELLED")}>
              Keep Queue
            </Button>
            <Button size="sm" variant="outline" onClick={() => void updateJobStatus("FAILED")}>
              Failed
            </Button>
            <Button
              size="sm"
              className="bg-[#059669] hover:bg-[#047857] text-white"
              onClick={() => void updateJobStatus("CONFIRMED")}
            >
              <CheckCircle2 className="h-3.5 w-3.5 mr-1" />
              Confirm Printed
            </Button>
          </div>
        </div>
      )}

      {/* Print Queue (Above the fold on mobile) */}
      <Card className="border-[#dce3ed] bg-white shadow-2xs">
        <CardContent className="p-3 sm:p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-bold text-[#14243b]">
                Print Queue ({queue.length} · {totalLabels} label{totalLabels === 1 ? "" : "s"})
              </h2>
              {unitQueueItems.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 mt-1">
                  {queuePackingSummary.packingTypes && (
                    <Badge variant="info" className="text-[10px]">
                      {queuePackingSummary.packingTypes}
                    </Badge>
                  )}
                  <span className="text-[11px] font-semibold text-slate-700 tabular-nums">
                    {queuePackingSummary.boxCount} Box{queuePackingSummary.boxCount === 1 ? "" : "es"} · {queuePackingSummary.bicycleCount} Bicycle{queuePackingSummary.bicycleCount === 1 ? "" : "s"} · {totalLabels} Label{totalLabels === 1 ? "" : "s"}
                  </span>
                </div>
              )}
              {totalLabels % 2 === 1 && unitQueueItems.length > 0 && (
                <p className="text-[11px] text-slate-500 mt-0.5">
                  Odd count: trailing 2-across slot stays blank.
                </p>
              )}
            </div>
            {queue.length > 0 && (
              <button
                type="button"
                onClick={() => setQueue([])}
                className="text-xs font-semibold text-slate-500 hover:text-rose-600 cursor-pointer"
              >
                Clear all
              </button>
            )}
          </div>

          {unitQueueItems.length > 0 && (
            <label className="flex items-center gap-2 rounded-lg border border-slate-200 bg-[#f5f7fa] px-2.5 py-1.5 text-[11px] font-semibold text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={singleReplacement}
                onChange={(e) => setSingleReplacement(e.target.checked)}
                className="rounded border-slate-300"
              />
              <span>Individual replacement sticker (1× [A] instead of SKD [A|A] / CKD [A|B])</span>
            </label>
          )}

          {queue.length === 0 ? (
            <div className="rounded-lg border border-dashed border-slate-200 py-7 text-center text-xs text-slate-500">
              Scan a unit, frame, SKU, or batch above to start.
            </div>
          ) : (
            <div className="divide-y divide-slate-100">
              {queue.map((item) => {
                const isReprint = Boolean(item.unitId && priorPrintedUnitIds.has(item.unitId));
                return (
                  <div key={item.queueKey} className="py-2.5 flex items-center justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono text-xs font-bold text-[#185ad8]">
                          {item.unitCode ?? item.batchNo ?? item.sku}
                        </span>
                        <Badge variant="default" className="text-[10px]">
                          {item.kind}
                        </Badge>
                        {item.kind === "UNIT" && (() => {
                          const p = resolveProductPacking({
                            packingType: item.packingType,
                            cyclesPerBox: item.cyclesPerBox,
                            name: item.productName,
                            sku: item.sku,
                            brandName: item.brandName,
                          });
                          return (
                            <Badge variant={p.packingType === "CKD" ? "info" : p.isSpecialPacking ? "warning" : "default"} className="text-[10px]">
                              {item.packingLabel ?? p.shortLabel}
                            </Badge>
                          );
                        })()}
                        {isReprint && (
                          <Badge variant="warning" className="text-[10px]">
                            Reprint
                          </Badge>
                        )}
                      </div>
                      <p className="text-xs font-semibold text-[#18283e] truncate mt-0.5">{item.productName}</p>
                      <p className="text-[11px] text-slate-500 truncate">
                        SKU {item.sku}
                        {item.warehouseName ? ` · ${item.warehouseName}` : ""}
                        {item.binCode ? ` (${item.binCode})` : ""}
                      </p>
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        aria-label="Decrease copies"
                        onClick={() => updateCopies(item.queueKey, -1)}
                        className="h-9 w-9 rounded-lg border border-slate-200 bg-[#f5f7fa] hover:bg-slate-200 inline-flex items-center justify-center cursor-pointer"
                      >
                        <Minus className="h-3.5 w-3.5" />
                      </button>
                      <input
                        type="number"
                        min={1}
                        max={200}
                        aria-label={`Copies for ${item.unitCode ?? item.sku}`}
                        value={item.copies}
                        onChange={(e) => setRowCopies(item.queueKey, Number(e.target.value))}
                        className="w-11 h-9 rounded-lg border border-slate-200 text-center font-mono text-xs font-bold"
                      />
                      <button
                        type="button"
                        aria-label="Increase copies"
                        onClick={() => updateCopies(item.queueKey, 1)}
                        className="h-9 w-9 rounded-lg border border-slate-200 bg-[#f5f7fa] hover:bg-slate-200 inline-flex items-center justify-center cursor-pointer"
                      >
                        <Plus className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        aria-label="Remove row"
                        onClick={() => removeRow(item.queueKey)}
                        className="h-9 w-9 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 inline-flex items-center justify-center cursor-pointer"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {queue.length > 0 && (
            <Button
              type="button"
              onClick={() => void startPrintFlow()}
              className="w-full min-h-[44px] bg-[#185ad8] hover:bg-[#1047b3] text-white text-sm font-semibold"
            >
              <Printer className="h-4 w-4 mr-2" />
              Preview &amp; Print ({totalLabels})
            </Button>
          )}
        </CardContent>
      </Card>

      {/* Reprint & Print Request History */}
      {showHistory && (
        <Card className="border-[#dce3ed] bg-white shadow-2xs">
          <CardContent className="p-3.5 space-y-2">
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-700">
              Recent Print Requests &amp; Output
            </h3>
            {jobs.length === 0 ? (
              <p className="text-xs text-slate-500">No print jobs recorded yet.</p>
            ) : (
              <div className="divide-y divide-slate-100 text-xs">
                {jobs.map((j) => (
                  <div key={j.id} className="py-2 flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="font-semibold text-slate-900 truncate">
                        {j.totalLabels} label{j.totalLabels === 1 ? "" : "s"} · {j.format}
                      </p>
                      <p className="text-[11px] text-slate-500">
                        {new Date(j.requestedAt).toLocaleString("en-IN")}
                      </p>
                    </div>
                    <Badge
                      variant={
                        j.status === "CONFIRMED"
                          ? "success"
                          : j.status === "REQUESTED"
                            ? "warning"
                            : "danger"
                      }
                    >
                      {j.status}
                    </Badge>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {printUnitIds && printUnitIds.length > 0 && (
        <UnitLabelSheet
          unitIds={printUnitIds}
          defaultCopies={singleReplacement ? 1 : undefined}
          heading={`Print Queue (${queuePackingSummary.boxCount} box${queuePackingSummary.boxCount === 1 ? "" : "es"} · ${queuePackingSummary.bicycleCount} cycle${queuePackingSummary.bicycleCount === 1 ? "" : "s"})`}
          onClose={() => setPrintUnitIds(null)}
        />
      )}
    </div>
  );
}

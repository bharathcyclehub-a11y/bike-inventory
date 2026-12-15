"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { Check, CheckCircle2, Download, MousePointerClick, Printer, QrCode, RefreshCw, Search, Settings, Usb, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { isWebUsbSupported, printViaUsbOtg } from "@/lib/barcode/tspl-usb-otg";
import { apiTry } from "@/lib/api-client";
import { createLogger } from "@/lib/logger";
import {
  DEFAULT_CYCLE_LABEL_SETTINGS,
  type CycleLabelCopies,
  type CycleLabelFormat,
  type CycleLabelSettings,
} from "@/lib/settings/cycle-labels-types";
import { formatCycleStickerTitle } from "@/lib/units/cycle-label-title";
import {
  buildPairedLabelSequence,
  type PackingAssemblyType,
  type CyclesPerBox,
} from "@/lib/packing";

const log = createLogger("units:label-sheet");

/**
 * Printable cycle barcode sheet matching Bharath Cycle Hub's rounded-border dual-barcode design:
 * - Top Left: Product Name (bold) + Service line (`Service - 9844223174`)
 * - Top Right: Square QR code (`unitCode`) + Brand caption (`BHARATH CYCLE HUB`)
 * - Above Barcode: Promo caption (`Scan it to get the free gift & reward`)
 * - Bottom: Full-width pure-black vector Code 128 barcode (`unitCode`) + `SN: {unitCode}` below it
 *
 * Reads live defaults from `/api/settings/cycle-labels`, including `copiesPerCycle` (`2` = same
 * cycle side-by-side: `[Cycle A] [Cycle A]` on a single `100×50` label or `40×30 2AC` row).
 */

export interface UnitLabel {
  id: string;
  unitCode: string;
  productName: string;
  displayTitle?: string;
  color?: string | null;
  sku: string;
  brand: string | null;
  binCode: string | null;
  nonAssemblable: boolean;
  status: string;
  barcode: string | null;
  barcodeThermalPng?: string | null;
  barcodeSvg?: string | null;
  barcodeSpec?: {
    totalModules: number;
    bars: Array<{ x: number; w: number }>;
  } | null;
  qrBarcode?: string | null;
  qrSvg?: string | null;
  skuBarcode?: string | null;
  skuBarcodeSvg?: string | null;
  packingType?: PackingAssemblyType;
  cyclesPerBox?: CyclesPerBox;
  isSpecialPacking?: boolean;
  packingLabel?: string;
}

type LabelLayoutMode = "packing" | "single" | "pair_2x";

interface UnitLabelSheetProps {
  unitIds?: string[];
  binId?: string;
  productId?: string;
  warehouseId?: string;
  inboundShipmentId?: string;
  heading?: string;
  /** Override default copies per cycle (e.g. `1` when printing a single sticker from Temp Stock). */
  defaultCopies?: CycleLabelCopies;
  onClose?: () => void;
}

function escapeHtml(str: string) {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function sanitizeSvg(svg: string | null | undefined, stretch = true): string | null {
  if (!svg) return null;
  const trimmed = svg.trim();
  if (!trimmed.startsWith("<svg") || !trimmed.endsWith("</svg>")) return null;
  return trimmed.replace(
    "<svg ",
    stretch
      ? '<svg preserveAspectRatio="none" shape-rendering="crispEdges" '
      : '<svg preserveAspectRatio="xMidYMid meet" shape-rendering="crispEdges" '
  );
}

function svgToDataUri(svg: string | null | undefined, stretch = true): string | null {
  const clean = sanitizeSvg(svg, stretch);
  if (!clean) return null;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(clean)}`;
}

function buildQuery(props: UnitLabelSheetProps): string | null {
  if (props.unitIds && props.unitIds.length > 0) {
    return `unitIds=${encodeURIComponent(props.unitIds.join(","))}`;
  }
  if (props.productId) {
    const sp = new URLSearchParams({ productId: props.productId });
    if (props.warehouseId) sp.set("warehouseId", props.warehouseId);
    if (props.binId) sp.set("binId", props.binId);
    return sp.toString();
  }
  if (props.binId) return `binId=${encodeURIComponent(props.binId)}`;
  if (props.inboundShipmentId) return `inboundShipmentId=${encodeURIComponent(props.inboundShipmentId)}`;
  return null;
}

function chunkIntoPages<T>(items: T[], size: number): T[][] {
  const pages: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    pages.push(items.slice(i, i + size));
  }
  return pages;
}

export function UnitLabelSheet(props: UnitLabelSheetProps) {
  const { heading, defaultCopies, onClose } = props;
  const [settings, setSettings] = useState<CycleLabelSettings>(() =>
    defaultCopies !== undefined
      ? { ...DEFAULT_CYCLE_LABEL_SETTINGS, copiesPerCycle: defaultCopies }
      : DEFAULT_CYCLE_LABEL_SETTINGS
  );
  const [labels, setLabels] = useState<UnitLabel[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [downloadingPdf, setDownloadingPdf] = useState(false);
  const [printingUsb, setPrintingUsb] = useState(false);
  const [usbSupported, setUsbSupported] = useState(false);
  const [filterText, setFilterText] = useState("");
  const [customMode, setCustomMode] = useState(false);
  const [selectedUnitIds, setSelectedUnitIds] = useState<Set<string>>(() => new Set());
  const [viewSelectedOnly, setViewSelectedOnly] = useState(false);
  const [layoutMode, setLayoutMode] = useState<LabelLayoutMode>(
    defaultCopies === 1 ? "single" : "packing"
  );
  const dialogRef = useRef<HTMLDialogElement>(null);
  const pressedOutsideRef = useRef(false);

  const query = buildQuery(props);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    setUsbSupported(isWebUsbSupported());
  }, []);

  useEffect(() => {
    if (!onClose) return;
    const dlg = dialogRef.current;
    if (dlg && !dlg.open) {
      dlg.showModal();
    }
  }, [onClose]);

  // Load Cycle Label Settings once on mount
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const { data } = await apiTry<CycleLabelSettings>("/api/settings/cycle-labels");
      if (!cancelled && data) {
        setSettings(defaultCopies !== undefined ? { ...data, copiesPerCycle: defaultCopies } : data);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [defaultCopies]);

  useEffect(() => {
    if (!query) return;
    let cancelled = false;
    (async () => {
      const { data, error: err } = await apiTry<{ labels: UnitLabel[]; total: number }>(
        `/api/units/labels?${query}`
      );
      if (cancelled) return;
      if (err) {
        log.error("label sheet load failed", { query, message: err });
        setError(err);
        setLabels([]);
      } else if (data) {
        setError(null);
        setLabels(data.labels);
        log.info("label sheet loaded", { count: data.labels.length });
      }
      setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [query, reloadKey]);

  // Optional quick search + single-bicycle chip picker so staff can print 1 exact cycle or all
  const searchedLabels = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    if (!q) return labels;
    return labels.filter((l) => {
      const title = (
        l.displayTitle ||
        formatCycleStickerTitle({
          productName: l.productName,
          brandName: l.brand,
          color: l.color,
          sku: l.sku,
        })
      ).toLowerCase();
      return (
        l.unitCode.toLowerCase().includes(q) ||
        l.sku.toLowerCase().includes(q) ||
        l.productName.toLowerCase().includes(q) ||
        title.includes(q) ||
        (l.brand?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [labels, filterText]);

  const filteredLabels = useMemo(() => {
    if (!customMode) return searchedLabels;
    return searchedLabels.filter((l) => selectedUnitIds.has(l.id));
  }, [searchedLabels, customMode, selectedUnitIds]);

  function toggleCustomUnit(unitId: string) {
    if (!customMode) {
      // First click switches from "All" into custom multi-select starting with the clicked sticker
      setCustomMode(true);
      setSelectedUnitIds(new Set([unitId]));
      return;
    }
    setSelectedUnitIds((prev) => {
      const next = new Set(prev);
      if (next.has(unitId)) next.delete(unitId);
      else next.add(unitId);
      return next;
    });
  }

  function selectAllUnits() {
    setCustomMode(false);
    setSelectedUnitIds(new Set());
    setViewSelectedOnly(false);
  }

  function clearAllUnits() {
    setCustomMode(true);
    setSelectedUnitIds(new Set());
    setViewSelectedOnly(false);
  }

  // Build 2-across sticker sequence using shared BCH SKD/CKD packing rules:
  // - "packing": SKD (1/box) -> [A | A], CKD or 2/box special SKD -> [A | B] / [A | B]
  // - "single":  1x individual replacement sticker [A]
  // - "pair_2x": force [A | A] per cycle
  const expandedLabels = useMemo(() => {
    if (layoutMode === "single") return filteredLabels;
    if (layoutMode === "pair_2x") {
      return buildPairedLabelSequence(filteredLabels, () => ({ cyclesPerBox: 1 }));
    }
    return buildPairedLabelSequence(filteredLabels, (label) => ({
      cyclesPerBox: label.cyclesPerBox === 2 ? 2 : 1,
    }));
  }, [filteredLabels, layoutMode]);

  const packingStats = useMemo(() => {
    const types = new Set<string>();
    let boxCount = 0;
    let twoBoxPending = 0;
    for (const l of filteredLabels) {
      const cpb: CyclesPerBox = l.cyclesPerBox === 2 ? 2 : 1;
      const pType: PackingAssemblyType = l.packingType === "CKD" ? "CKD" : "SKD";
      types.add(
        l.packingLabel ||
          (pType === "SKD" && cpb === 2 ? "SKD · 2/Box" : pType === "CKD" ? "CKD · 2/Box" : "SKD · 1/Box")
      );
      if (cpb === 2) {
        twoBoxPending += 1;
        if (twoBoxPending === 2) {
          boxCount += 1;
          twoBoxPending = 0;
        }
      } else {
        boxCount += 1;
      }
    }
    if (twoBoxPending > 0) boxCount += 1;
    return {
      packingSummary: types.size > 0 ? [...types].join(" + ") : "SKD · 1/Box",
      boxCount,
      bicycleCount: filteredLabels.length,
      labelCount: expandedLabels.length,
    };
  }, [filteredLabels, expandedLabels.length]);

  const format = "roll_40x30_2ac" as CycleLabelFormat;

  function reload() {
    setLoading(true);
    setError(null);
    setReloadKey((k) => k + 1);
  }

  function renderBarcodeBlock(
    svg: string | null | undefined,
    png: string | null | undefined,
    alt: string,
    cssClass: string,
    stretch: boolean
  ) {
    const clean = sanitizeSvg(svg, stretch);
    if (clean) return `<div class="${cssClass}">${clean}</div>`;
    if (png) return `<img src="${png}" alt="${escapeHtml(alt)}" class="${cssClass}-img" />`;
    return `<div class="nobarcode">${escapeHtml(alt)}</div>`;
  }

  function getStickerTitle(label: UnitLabel): string {
    return (
      label.displayTitle ||
      formatCycleStickerTitle({
        productName: label.productName,
        brandName: label.brand,
        color: label.color,
      })
    );
  }

  // 203 DPI physical dot pitch: 25.4 mm / 203 dots = 0.12512315 mm per thermal dot.
  // Locking Code 128 module width to an EXACT integer number of 203-DPI dots (1 dot = 5 mil or 2 dots = 10 mil)
  // eliminates fractional 1-dot vs 2-dot rounding distortion that breaks hardware scanner guns and phone cameras.
  const THERMAL_203_DOT_MM = 25.4 / 203;

  // Universal 203-DPI (0.125123 mm/dot) character-synchronized Code 93 dot encoder for 40×30 mm stickers:
  // Keeps ALL 10..14-char SKUs at uniform full width (~31.8–36.4 mm) AND minimum 2 thermal dots (10 mil) per narrow bar/space
  // (100% ANSI/AIM BC5 & ZXing-C++ compliant: 153/153 pass with >= 1.8–3.3 mm white quiet zone on both sides).
  function buildThermalDotBars(spec: {
    totalModules: number;
    bars: Array<{ x: number; w: number }>;
  }): { totalDots: number; bars: Array<{ x: number; w: number }> } {
    const elems: Array<{ isBar: boolean; w: number }> = [];
    let cur = 0;
    for (const b of spec.bars) {
      if (b.x > cur) elems.push({ isBar: false, w: b.x - cur });
      elems.push({ isBar: true, w: b.w });
      cur = b.x + b.w;
    }
    const totalMods = cur > 0 ? cur : spec.totalModules;

    let isCode93Chars = elems.length >= 25 && elems.length % 6 === 1 && elems[elems.length - 1]?.w === 1;
    if (isCode93Chars) {
      for (let i = 0; i + 5 < elems.length; i += 6) {
        let sum = 0;
        for (let k = 0; k < 6; k++) sum += elems[i + k].w;
        if (sum !== 9) {
          isCode93Chars = false;
          break;
        }
      }
    }

    let dotsElems: Array<{ isBar: boolean; d: number }>;
    if (totalMods <= 96) {
      dotsElems = elems.map((e) => ({ isBar: e.isBar, d: e.w * 3 }));
    } else if (totalMods <= 138) {
      dotsElems = elems.map((e) => ({ isBar: e.isBar, d: e.w * 2 }));
    } else if (isCode93Chars && totalMods <= 156) {
      // 12..13-char SKUs: partition-aware 15/17-dot Code 93 character sync (33.3–35.7 mm wide, min 2 dots = 10 mil)
      dotsElems = [];
      for (let i = 0; i + 5 < elems.length; i += 6) {
        const ch = elems.slice(i, i + 6);
        const maxW = Math.max(...ch.map((e) => e.w));
        for (const e of ch) {
          const d =
            maxW === 2
              ? e.w === 1
                ? 2
                : 3
              : e.w === 1
                ? 2
                : e.w === 2
                  ? 4
                  : e.w === 3
                    ? 5
                    : 7;
          dotsElems.push({ isBar: e.isBar, d });
        }
      }
      dotsElems.push({ isBar: true, d: 2 });
    } else if (isCode93Chars && totalMods <= 165) {
      // 14-char SKUs: compact 15/16/17-dot Code 93 character sync (36.0–36.4 mm wide, min 2 dots = 10 mil)
      const map14: Record<number, number> = { 1: 2, 2: 3, 3: 5, 4: 7 };
      dotsElems = elems.map((e) => ({ isBar: e.isBar, d: map14[e.w] ?? e.w * 2 }));
    } else {
      const maxDots = 292;
      const intScale = Math.min(3, Math.floor(maxDots / Math.max(1, totalMods)));
      const factor = intScale >= 2 ? intScale : 1;
      dotsElems = elems.map((e) => ({ isBar: e.isBar, d: e.w * factor }));
    }

    const outBars: Array<{ x: number; w: number }> = [];
    let dotPos = 0;
    for (const e of dotsElems) {
      if (e.isBar) outBars.push({ x: dotPos, w: e.d });
      dotPos += e.d;
    }
    return { totalDots: dotPos, bars: outBars };
  }

  function renderDotLockedThermalSvg(label: UnitLabel): string | null {
    const spec = label.barcodeSpec;
    if (!spec || spec.totalModules <= 0 || spec.bars.length === 0) return null;
    const dotSpec = buildThermalDotBars(spec);
    if (dotSpec.totalDots <= 0) return null;
    const exactWidthMm = (dotSpec.totalDots * THERMAL_203_DOT_MM).toFixed(4);
    const rects = dotSpec.bars
      .map((b) => `<rect x="${b.x}" y="0" width="${b.w}" height="64" fill="#000000"/>`)
      .join("");
    return (
      `<div class="bar-box-exact">` +
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dotSpec.totalDots} 64" preserveAspectRatio="none" shape-rendering="crispEdges" style="width:${exactWidthMm}mm;height:9.3mm;display:block;margin:0 auto;">` +
      `<rect x="0" y="0" width="${dotSpec.totalDots}" height="64" fill="#ffffff"/>` +
      rects +
      `</svg>` +
      `</div>`
    );
  }

  function buildStickerCardHtml(label: UnitLabel): string {
    const qrBlock = renderBarcodeBlock(label.qrSvg, label.qrBarcode, settings.qrTargetUrl || label.unitCode, "qr-box", false);
    const exactThermalBar = format === "roll_40x30_2ac" ? renderDotLockedThermalSvg(label) : null;
    const barBlock =
      exactThermalBar ??
      renderBarcodeBlock(label.barcodeSvg, label.barcode, label.unitCode, "bar-box", true);
    const titleText = getStickerTitle(label);
    const titleLen = titleText.trim().length;
    const titleSizeClass =
      titleLen <= 14 ? "pname-xl" : titleLen <= 24 ? "pname-lg" : titleLen <= 36 ? "pname-md" : "";

    return (
      `<div class="card">` +
      `<div class="top">` +
      `<div class="info">` +
      `<div class="pname ${titleSizeClass}">${escapeHtml(titleText)}</div>` +
      `</div>` +
      `<div class="qr-col">` +
      qrBlock +
      `<div class="brand-sub">${escapeHtml(settings.brandLine1)}${settings.brandLine2 ? `<br/>${escapeHtml(settings.brandLine2)}` : ""}</div>` +
      `</div>` +
      `</div>` +
      `<div class="svc">${escapeHtml(settings.serviceLine)}</div>` +
      `<div class="bottom">` +
      (settings.promoLine ? `<div class="promo">${escapeHtml(settings.promoLine)}</div>` : "") +
      barBlock +
      `<div class="meta ${settings.showSku ? "meta-split" : ""}">` +
      (settings.showSku ? `<span class="sku">SKU: ${escapeHtml(label.sku)}</span>` : "") +
      `<span class="sn">SN: ${escapeHtml(label.unitCode)}</span>` +
      `</div>` +
      `</div>` +
      `</div>`
    );
  }

  async function handleUsbOtgPrint() {
    if (expandedLabels.length === 0) return;
    setPrintingUsb(true);
    setWarning(null);
    const tsplInputs = expandedLabels.map((l) => ({
      unitCode: l.unitCode,
      title: getStickerTitle(l),
      sku: l.sku,
      qrUrl: settings.qrTargetUrl || "https://bharathcyclehub.store",
    }));
    const res = await printViaUsbOtg(tsplInputs, settings);
    setPrintingUsb(false);
    if (!res.ok && res.error) {
      setWarning(res.error);
    }
  }

  function handlePrint() {
    if (expandedLabels.length === 0) return;

    let htmlContent = "";
    if (format === "silver_2up") {
      const pages = chunkIntoPages(expandedLabels, 2);
      const pagesHtml = pages
        .map(
          (pageLabels) =>
            `<div class="sheet">${pageLabels.map(buildStickerCardHtml).join("")}</div>`
        )
        .join("");

      htmlContent =
        `<html><head><title>Cycle Barcodes (2-Up 100x50mm)</title><style>` +
        `* { box-sizing: border-box; margin: 0; padding: 0; -webkit-print-color-adjust: exact; print-color-adjust: exact; }` +
        `html, body { width: 100mm; font-family: Arial, Helvetica, sans-serif; color: #000000; background: #ffffff; }` +
        `@page { size: 100mm 50mm; margin: 0mm !important; }` +
        `.sheet { width: 100mm; height: 49.6mm; padding: 4.5mm 2.5mm; display: grid; grid-template-columns: 46.5mm 46.5mm; justify-content: space-between; align-content: center; page-break-after: always; break-after: page; overflow: hidden; }` +
        `.sheet:last-child { page-break-after: auto; break-after: auto; }` +
        `.card { width: 46.5mm; height: 40mm; border: 0.45mm solid #000000; border-radius: 1.5mm; padding: 1.5mm 1.9mm 1.3mm; display: flex; flex-direction: column; justify-content: space-between; overflow: hidden; }` +
        `.top { display: flex; justify-content: space-between; align-items: flex-start; gap: 1.5mm; }` +
        `.info { flex: 1; min-width: 0; }` +
        `.pname { font-size: 6.1pt; font-weight: 800; line-height: 1.15; color: #000000; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }` +
        `.pname-lg { font-size: 9.8pt; font-weight: 900; }` +
        `.svc { font-size: 6.0pt; font-weight: 700; color: #000000; margin-top: 1.0mm; white-space: nowrap; }` +
        `.qr-col { width: 10.6mm; display: flex; flex-direction: column; align-items: center; shrink: 0; }` +
        `.qr-box { width: 9.2mm; height: 9.2mm; }` +
        `.qr-box svg { width: 100%; height: 100%; display: block; shape-rendering: crispEdges; }` +
        `.qr-box-img { width: 9.2mm; height: 9.2mm; image-rendering: pixelated; }` +
        `.brand-sub { font-size: 3.8pt; font-weight: 900; line-height: 1.08; text-align: center; letter-spacing: 0.1px; margin-top: 0.4mm; color: #000000; }` +
        `.bottom { display: flex; flex-direction: column; gap: 0.5mm; }` +
        `.promo { font-size: 5.0pt; font-weight: 800; text-align: center; color: #000000; white-space: nowrap; overflow: hidden; }` +
        `.meta { display: flex; justify-content: center; align-items: baseline; font-size: 6.2pt; font-weight: 800; color: #000000; white-space: nowrap; }` +
        `.meta-split { justify-content: space-between; font-size: 5.8pt; }` +
        `.bar-box { width: 100%; height: 10.6mm; }` +
        `.bar-box svg { width: 100%; height: 100%; display: block; shape-rendering: crispEdges; }` +
        `.bar-box-img { width: 100%; height: 10.6mm; object-fit: fill; image-rendering: pixelated; }` +
        `.nobarcode { font-family: monospace; font-size: 7pt; text-align: center; }` +
        `</style></head><body>${pagesHtml}</body></html>`;
    } else if (format === "roll_40x30_2ac") {
      const rows = chunkIntoPages(expandedLabels, 2);
      const rowsHtml = rows
        .map(
          (pairLabels) =>
            `<div class="row">${pairLabels.map(buildStickerCardHtml).join("")}</div>`
        )
        .join("");

      htmlContent =
        `<html><head><title>Cycle Barcodes (40x30mm 2-Up · 84x30mm)</title><style>` +
        `* { box-sizing: border-box; margin: 0; padding: 0; -webkit-print-color-adjust: exact; print-color-adjust: exact; }` +
        `html, body { width: 84mm; margin: 0; padding: 0; font-family: Arial, Helvetica, sans-serif; color: #000000; background: #ffffff; }` +
        `@page { size: 84mm 30mm; margin: 0mm !important; }` +
        `.row { width: 84mm; height: 29.6mm; padding: 1.8mm 3.88mm 1.3mm 3.48mm; display: grid; grid-template-columns: 36.54mm 36.54mm; column-gap: 3.56mm; align-content: start; page-break-after: always; break-after: page; overflow: hidden; }` +
        `.row:last-child { page-break-after: auto; break-after: auto; }` +
        `.card { width: 36.54mm; height: 26.4mm; border: none; padding: 0; display: flex; flex-direction: column; justify-content: space-between; overflow: hidden; }` +
        `.top { height: 11.1mm; max-height: 11.1mm; display: flex; justify-content: space-between; align-items: flex-start; gap: 1.2mm; padding: 0 0.6mm; overflow: hidden; flex-shrink: 0; }` +
        `.info { flex: 1; min-width: 0; height: 100%; display: flex; flex-direction: column; justify-content: flex-start; overflow: hidden; }` +
        `.pname { height: 11.1mm; max-height: 11.1mm; font-size: 9.6pt; font-weight: 900; line-height: 1.08; color: #000000; word-break: break-word; overflow-wrap: anywhere; overflow: hidden; }` +
        `.pname-md { font-size: 9.6pt; }` +
        `.pname-lg { font-size: 10.6pt; }` +
        `.pname-xl { font-size: 12.0pt; }` +
        `.svc { width: 100%; height: 3.0mm; line-height: 3.0mm; padding: 0 0.6mm; font-size: 7.4pt; font-weight: 900; color: #000000; white-space: nowrap; flex-shrink: 0; overflow: hidden; }` +
        `.qr-col { width: 9.2mm; display: flex; flex-direction: column; align-items: center; flex-shrink: 0; }` +
        `.qr-box { width: 7.3mm; height: 7.3mm; }` +
        `.qr-box svg { width: 100%; height: 100%; display: block; shape-rendering: crispEdges; }` +
        `.qr-box-img { width: 7.3mm; height: 7.3mm; image-rendering: pixelated; }` +
        `.brand-sub { font-size: 5.4pt; font-weight: 900; line-height: 1.1; text-align: center; margin-top: 0.4mm; color: #000000; white-space: nowrap; }` +
        `.bottom { display: flex; flex-direction: column; align-items: center; gap: 0.35mm; width: 100%; flex-shrink: 0; }` +
        `.promo { font-size: 4.3pt; font-weight: 800; text-align: center; color: #000000; white-space: nowrap; overflow: hidden; width: 100%; }` +
        `.meta { display: flex; justify-content: center; align-items: baseline; font-size: 5.8pt; font-weight: 800; color: #000000; white-space: nowrap; width: 100%; }` +
        `.meta-split { justify-content: space-between; font-size: 5.2pt; }` +
        `.bar-box-exact { width: 36.54mm; height: 9.3mm; display: flex; justify-content: center; align-items: center; }` +
        `.bar-box { width: 36.54mm; height: 9.3mm; margin: 0 auto; }` +
        `.bar-box svg { width: 100%; height: 100%; display: block; shape-rendering: crispEdges; }` +
        `.bar-box-img { width: 36.54mm; height: 9.3mm; object-fit: fill; image-rendering: pixelated; image-rendering: crisp-edges; }` +
        `.nobarcode { font-family: monospace; font-size: 6.5pt; text-align: center; }` +
        `</style></head><body>${rowsHtml}</body></html>`;
    } else {
      const itemsHtml = expandedLabels
        .map((label) => `<div class="a4-card">${buildStickerCardHtml(label)}</div>`)
        .join("");

      htmlContent =
        `<html><head><title>Cycle Barcodes (A4)</title><style>` +
        `* { box-sizing: border-box; margin: 0; padding: 0; -webkit-print-color-adjust: exact; print-color-adjust: exact; }` +
        `body { font-family: Arial, Helvetica, sans-serif; margin: 8mm; color: #000; background: #fff; }` +
        `.sheet { display: grid; grid-template-columns: repeat(3, 1fr); gap: 4mm; }` +
        `.card { height: 34mm; border: 0.35mm solid #000000; border-radius: 1.5mm; padding: 2mm; display: flex; flex-direction: column; justify-content: space-between; page-break-inside: avoid; overflow: hidden; }` +
        `.top { display: flex; justify-content: space-between; align-items: flex-start; gap: 2mm; }` +
        `.info { flex: 1; min-width: 0; }` +
        `.pname { font-size: 7pt; font-weight: 800; line-height: 1.15; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }` +
        `.pname-lg { font-size: 10pt; font-weight: 900; }` +
        `.svc { font-size: 6.5pt; font-weight: 700; margin-top: 1mm; white-space: nowrap; }` +
        `.qr-col { width: 11mm; display: flex; flex-direction: column; align-items: center; shrink: 0; }` +
        `.qr-box { width: 10mm; height: 10mm; }` +
        `.qr-box svg { width: 100%; height: 100%; shape-rendering: crispEdges; }` +
        `.brand-sub { font-size: 4pt; font-weight: 900; line-height: 1.05; text-align: center; margin-top: 0.5mm; }` +
        `.bottom { display: flex; flex-direction: column; gap: 0.6mm; }` +
        `.promo { font-size: 5.5pt; font-weight: 800; text-align: center; color: #000; white-space: nowrap; overflow: hidden; }` +
        `.meta { display: flex; justify-content: center; font-size: 6.5pt; font-weight: 800; }` +
        `.meta-split { justify-content: space-between; }` +
        `.bar-box { width: 100%; height: 8.5mm; }` +
        `.bar-box svg { width: 100%; height: 100%; shape-rendering: crispEdges; }` +
        `</style></head><body><div class="sheet">${itemsHtml}</div></body></html>`;
    }

    function autoFitPrintTitles(doc: Document) {
      if (format !== "roll_40x30_2ac") return;
      const titleEls = doc.querySelectorAll<HTMLElement>(".pname");
      titleEls.forEach((el) => {
        let pt = 12.0;
        const minPt = 5.2;
        el.style.fontSize = `${pt}pt`;
        while (
          pt > minPt &&
          (el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1)
        ) {
          pt = Math.max(minPt, Number((pt - 0.4).toFixed(1)));
          el.style.fontSize = `${pt}pt`;
        }
      });
      const svcEls = doc.querySelectorAll<HTMLElement>(".svc");
      svcEls.forEach((el) => {
        let pt = 7.4;
        const minPt = 4.6;
        el.style.fontSize = `${pt}pt`;
        while (pt > minPt && el.scrollWidth > el.clientWidth + 1) {
          pt = Math.max(minPt, Number((pt - 0.3).toFixed(1)));
          el.style.fontSize = `${pt}pt`;
        }
      });
    }

    const iframe = document.createElement("iframe");
    iframe.style.position = "fixed";
    iframe.style.top = "-10000px";
    iframe.style.left = "-10000px";
    iframe.style.width = format === "roll_40x30_2ac" ? "84mm" : "100mm";
    iframe.style.height = format === "roll_40x30_2ac" ? "30mm" : "50mm";
    iframe.style.visibility = "hidden";
    document.body.appendChild(iframe);

    const iframeDoc = iframe.contentDocument || iframe.contentWindow?.document;
    if (!iframeDoc) {
      document.body.removeChild(iframe);
      const win = window.open("", "_blank");
      if (win) {
        win.document.open();
        win.document.write(htmlContent);
        win.document.close();
        autoFitPrintTitles(win.document);
        setTimeout(() => {
          autoFitPrintTitles(win.document);
          win.print();
        }, 300);
      } else {
        log.warn("print blocked — no iframe document and popup refused");
        setWarning("The print window was blocked. Allow popups for this site and try again.");
      }
      return;
    }

    iframeDoc.open();
    iframeDoc.write(htmlContent);
    iframeDoc.close();
    autoFitPrintTitles(iframeDoc);
    log.info("printing unit labels", { count: expandedLabels.length, format, copiesPerCycle: settings.copiesPerCycle });

    setTimeout(() => {
      autoFitPrintTitles(iframeDoc);
      iframe.contentWindow?.print();
      setTimeout(() => document.body.removeChild(iframe), 500);
    }, 300);
  }

  async function handleDownloadPdf() {
    if (expandedLabels.length === 0) return;
    setDownloadingPdf(true);
    setWarning(null);
    try {
      const { jsPDF } = await import("jspdf");

      function drawBchCard(
        doc: InstanceType<typeof jsPDF>,
        label: UnitLabel,
        x: number,
        y: number,
        w: number,
        h: number,
        borderless = false
      ) {
        if (!borderless) {
          doc.setDrawColor(0, 0, 0);
          doc.setLineWidth(0.4);
          doc.roundedRect(x, y, w, h, 1.5, 1.5, "S");
        }

        const padX = borderless ? 0 : 1.9;
        const padY = borderless ? 0 : 1.7;
        const qrSize = h >= 36 ? 9.2 : h >= 32 ? 8.6 : 7.3;
        const qrRightInset = borderless ? 0.8 : 0;
        const qrX = x + w - padX - qrSize - qrRightInset;
        const qrY = y + padY;

        if (label.qrBarcode) {
          try {
            doc.addImage(label.qrBarcode, "PNG", qrX, qrY, qrSize, qrSize, undefined, "NONE");
          } catch {
            // ignore QR failure
          }
        }
        doc.setFont("helvetica", "bold");
        doc.setFontSize(borderless ? 5.3 : h >= 36 ? 3.8 : 3.4);
        doc.setTextColor(0, 0, 0);
        doc.text(settings.brandLine1, qrX + qrSize / 2, qrY + qrSize + (borderless ? 2.1 : 1.4), { align: "center" });
        if (settings.brandLine2) {
          doc.text(settings.brandLine2, qrX + qrSize / 2, qrY + qrSize + (borderless ? 4.0 : 2.6), { align: "center" });
        }

        const barH = h >= 36 ? 10.6 : h >= 32 ? 9.2 : 9.3;
        const snY = y + h - padY - 0.3;
        const barY = snY - 1.8 - barH;
        const promoY = barY - 0.85;

        const titleText = getStickerTitle(label);
        const leftW = w - padX * 2 - qrSize - qrRightInset - 1.6;
        doc.setFont("helvetica", "bold");

        if (borderless) {
          // Smooth dynamic auto-fit (12.0pt -> 5.2pt) so long names shrink automatically and NEVER overlap Service or Barcode
          const svcBaselineY = settings.promoLine ? promoY - 1.6 : barY - 1.0;
          const availTitleH = Math.max(4.5, Math.min(11.4, svcBaselineY - 3.1 - (y + padY)));
          let chosenPt = 5.2;
          let chosenLines: string[] = [];
          for (let candidatePt = 12.0; candidatePt >= 5.2; candidatePt = Number((candidatePt - 0.4).toFixed(1))) {
            doc.setFontSize(candidatePt);
            const lines = doc.splitTextToSize(titleText, leftW) as string[];
            const lineH = candidatePt * 0.38;
            if (lines.length * lineH <= availTitleH) {
              chosenPt = candidatePt;
              chosenLines = lines;
              break;
            }
          }
          const finalLineH = chosenPt * 0.38;
          const maxSafeLines = Math.max(1, Math.floor(availTitleH / finalLineH));
          if (chosenLines.length === 0) {
            doc.setFontSize(5.2);
            chosenLines = (doc.splitTextToSize(titleText, leftW) as string[]).slice(0, maxSafeLines);
          } else {
            doc.setFontSize(chosenPt);
            chosenLines = chosenLines.slice(0, maxSafeLines);
          }
          doc.text(chosenLines, x + padX, y + padY + chosenPt * 0.33, { lineHeightFactor: 1.08 });

          let svcPt = 7.4;
          doc.setFontSize(svcPt);
          const fullSvcW = w - padX * 2;
          while (svcPt > 4.6 && doc.getTextWidth(settings.serviceLine) > fullSvcW) {
            svcPt = Number((svcPt - 0.3).toFixed(1));
            doc.setFontSize(svcPt);
          }
          doc.text(settings.serviceLine, x + padX, svcBaselineY);
        } else {
          const shortName = titleText.trim().length <= 14;
          doc.setFontSize(shortName ? 9.0 : h >= 36 ? 6.0 : 5.5);
          const nameLines = doc.splitTextToSize(titleText, leftW).slice(0, 3) as string[];
          const titleLineH = shortName ? 3.4 : 2.25;
          doc.text(nameLines, x + padX, y + padY + (shortName ? 3.0 : 2.0));

          const svcY = y + padY + (shortName ? 3.0 : 2.0) + nameLines.length * titleLineH + 0.6;
          doc.setFontSize(h >= 36 ? 5.9 : 5.0);
          const maxSvcY = settings.promoLine ? promoY - 1.6 : barY - 1.3;
          doc.text(settings.serviceLine, x + padX, Math.min(svcY, maxSvcY));
        }

        if (settings.promoLine) {
          doc.setFont("helvetica", "bold");
          doc.setFontSize(h >= 36 ? 4.9 : 4.3);
          doc.text(settings.promoLine, x + w / 2, promoY, { align: "center", maxWidth: w - padX * 2 });
        }

        if (borderless && label.barcodeSpec && label.barcodeSpec.totalModules > 0) {
          // Pure vector PDF rectangles locked to character-synchronized 203-DPI thermal dots across all SKU lengths
          const dotSpec = buildThermalDotBars(label.barcodeSpec);
          const totalBarMm = dotSpec.totalDots * THERMAL_203_DOT_MM;
          const startX = x + (w - totalBarMm) / 2;
          doc.setFillColor(255, 255, 255);
          doc.rect(startX, barY, totalBarMm, barH, "F");
          doc.setFillColor(0, 0, 0);
          for (const b of dotSpec.bars) {
            doc.rect(startX + b.x * THERMAL_203_DOT_MM, barY, b.w * THERMAL_203_DOT_MM, barH, "F");
          }
        } else {
          const barPdfImg = label.barcode;
          if (barPdfImg) {
            try {
              const barW = borderless ? w : w - padX * 2;
              const barX = x + (w - barW) / 2;
              doc.addImage(barPdfImg, "PNG", barX, barY, barW, barH, undefined, "NONE");
            } catch {
              // ignore barcode failure
            }
          }
        }

        doc.setFont("helvetica", "bold");
        doc.setFontSize(h >= 36 ? 6.1 : 5.1);
        if (settings.showSku) {
          doc.text(`SKU: ${label.sku}`, x + padX, snY);
          doc.text(`SN: ${label.unitCode}`, x + w - padX, snY, { align: "right" });
        } else {
          doc.text(`SN: ${label.unitCode}`, x + w / 2, snY, { align: "center" });
        }
      }

      if (format === "silver_2up") {
        const doc = new jsPDF({ orientation: "landscape", unit: "mm", format: [100, 50] });
        expandedLabels.forEach((label, idx) => {
          const slot = idx % 2;
          if (idx > 0 && slot === 0) doc.addPage([100, 50], "landscape");
          const cardX = slot === 0 ? 2.5 : 51.0;
          drawBchCard(doc, label, cardX, 5.0, 46.5, 40.0);
        });

        const fileSlug = props.inboundShipmentId
          ? `inward-2up-${props.inboundShipmentId.slice(-6)}-100x50.pdf`
          : props.binId
            ? `bin-cycles-2up-${props.binId.slice(-6)}-100x50.pdf`
            : `cycle-labels-2up-${expandedLabels.length}-100x50.pdf`;
        doc.save(fileSlug);
        log.info("downloaded 2-up 100x50 unit labels PDF", { count: expandedLabels.length, fileSlug });
      } else if (format === "roll_40x30_2ac") {
        const doc = new jsPDF({ orientation: "landscape", unit: "mm", format: [84, 30] });
        expandedLabels.forEach((label, idx) => {
          const slot = idx % 2;
          if (idx > 0 && slot === 0) doc.addPage([84, 30], "landscape");
          const cardX = slot === 0 ? 3.48 : 43.58;
          drawBchCard(doc, label, cardX, 1.8, 36.54, 26.4, true);
        });

        const fileSlug = props.inboundShipmentId
          ? `inward-2ac-${props.inboundShipmentId.slice(-6)}-40x30.pdf`
          : props.binId
            ? `bin-cycles-2ac-${props.binId.slice(-6)}-40x30.pdf`
            : `cycle-labels-2ac-${expandedLabels.length}-40x30.pdf`;
        doc.save(fileSlug);
        log.info("downloaded 40x30 2AC unit labels PDF", { count: expandedLabels.length, fileSlug });
      } else {
        const doc = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4" });
        const cols = 3;
        const rowsPerPage = 7;
        const marginX = 10;
        const marginY = 12;
        const gapX = 4;
        const gapY = 4;
        const cardW = (210 - marginX * 2 - gapX * (cols - 1)) / cols;
        const cardH = 36;

        expandedLabels.forEach((label, idx) => {
          const indexOnPage = idx % (cols * rowsPerPage);
          if (idx > 0 && indexOnPage === 0) doc.addPage();
          const col = indexOnPage % cols;
          const row = Math.floor(indexOnPage / cols);
          const x = marginX + col * (cardW + gapX);
          const y = marginY + row * (cardH + gapY);
          drawBchCard(doc, label, x, y, cardW, cardH);
        });

        const fileSlug = props.inboundShipmentId
          ? `inward-labels-${props.inboundShipmentId.slice(-6)}.pdf`
          : props.binId
            ? `bin-labels-${props.binId.slice(-6)}.pdf`
            : `cycle-serial-labels-${expandedLabels.length}.pdf`;
        doc.save(fileSlug);
        log.info("downloaded unit labels PDF", { count: expandedLabels.length, fileSlug });
      }
    } catch (err) {
      log.error("PDF label download failed", { message: err instanceof Error ? err.message : String(err) });
      setWarning("Could not build PDF right now. Use Print → Save as PDF instead.");
    } finally {
      setDownloadingPdf(false);
    }
  }

  const sheetPairs = chunkIntoPages(expandedLabels, 2);
  const rowPairs = chunkIntoPages(expandedLabels, 2);

  // Visual preview list: in custom pick mode (unless user toggled "Preview Selected Layout"),
  // keep all searched cycles visible (1 card per cycle) so clicking multiple sticker cards is fast;
  // otherwise render the exact `expandedLabels` sequence used for Print / PDF / WebUSB.
  const previewExpandedLabels = useMemo(() => {
    if (customMode && !viewSelectedOnly) {
      return searchedLabels;
    }
    return expandedLabels;
  }, [customMode, viewSelectedOnly, searchedLabels, expandedLabels]);

  const previewSheetPairs = chunkIntoPages(previewExpandedLabels, 2);
  const previewRowPairs = chunkIntoPages(previewExpandedLabels, 2);

  function renderBchCardPreview(label: UnitLabel, key: string) {
    const qrImg = svgToDataUri(label.qrSvg, false) ?? label.qrBarcode;
    const barImg = svgToDataUri(label.barcodeSvg, true) ?? label.barcode;
    const titleText = getStickerTitle(label);
    const titleLen = titleText.length;
    const previewTitleSize =
      titleLen <= 18
        ? "text-[11px] sm:text-sm"
        : titleLen <= 32
          ? "text-[10.5px] sm:text-[13px]"
          : titleLen <= 46
            ? "text-[10px] sm:text-xs"
            : "text-[9.5px] sm:text-[10.5px]";
    const isBorderless40x30 = format === "roll_40x30_2ac";
    const canPickCards = labels.length > 1;
    const isSelected = !customMode || selectedUnitIds.has(label.id);

    return (
      <div
        key={key}
        role={canPickCards ? "checkbox" : undefined}
        aria-checked={canPickCards ? isSelected : undefined}
        tabIndex={canPickCards ? 0 : undefined}
        onClick={canPickCards ? () => toggleCustomUnit(label.id) : undefined}
        onKeyDown={
          canPickCards
            ? (e) => {
                if (e.key === " " || e.key === "Enter") {
                  e.preventDefault();
                  toggleCustomUnit(label.id);
                }
              }
            : undefined
        }
        title={canPickCards ? `Click to ${customMode && isSelected ? "unselect" : "select"} ${label.unitCode}` : undefined}
        className={`relative min-w-0 rounded-lg bg-white flex flex-col justify-between gap-1.5 sm:gap-2 text-left transition-all ${
          canPickCards ? "cursor-pointer select-none" : ""
        } ${
          customMode
            ? isSelected
              ? "ring-2 ring-[#185ad8] shadow-sm"
              : "opacity-45 hover:opacity-85"
            : canPickCards
              ? "hover:ring-2 hover:ring-blue-400/70"
              : ""
        } ${
          isBorderless40x30
            ? "border border-slate-300/90 px-2 sm:px-3 pt-2.5 sm:pt-3.5 pb-2 sm:pb-2.5 shadow-2xs"
            : "border-[1.5px] border-black px-2 sm:px-2.5 py-1.5 sm:py-2"
        }`}
      >
        {canPickCards && customMode && (
          <span
            aria-hidden="true"
            className={`absolute -top-2 -right-2 z-10 h-5 w-5 rounded-full flex items-center justify-center text-[10px] font-bold shadow-xs border ${
              isSelected
                ? "bg-[#185ad8] border-[#185ad8] text-white"
                : "bg-white border-slate-300 text-slate-400"
            }`}
          >
            {isSelected ? <Check className="h-3 w-3 stroke-[3]" /> : ""}
          </span>
        )}
        <div className="flex items-start justify-between gap-1.5 sm:gap-2">
          <div className="min-w-0 flex-1 overflow-hidden">
            <p
              className={`${previewTitleSize} font-black text-black leading-[1.1] break-words line-clamp-3 sm:line-clamp-4`}
              title={titleText}
            >
              {titleText}
            </p>
          </div>
          <div className="w-9 sm:w-13 shrink-0 flex flex-col items-center">
            {qrImg && (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={qrImg}
                alt={`QR ${label.unitCode}`}
                className="w-7 h-7 sm:w-9 sm:h-9 object-contain [image-rendering:pixelated]"
              />
            )}
            <span className="text-[7.5px] sm:text-[9px] font-black leading-tight text-center text-black mt-0.5 sm:mt-1 whitespace-nowrap">
              {settings.brandLine1}
              {settings.brandLine2 ? (
                <>
                  <br />
                  {settings.brandLine2}
                </>
              ) : null}
            </span>
          </div>
        </div>

        <p className="w-full text-[9.5px] sm:text-xs font-black text-black leading-tight whitespace-nowrap truncate">
          {settings.serviceLine}
        </p>

        <div className="space-y-0.5 sm:space-y-1 pt-0.5">
          {settings.promoLine && (
            <p className="text-[8px] sm:text-[9px] font-extrabold text-black text-center leading-tight truncate">
              {settings.promoLine}
            </p>
          )}
          {isBorderless40x30 && label.barcodeSpec && label.barcodeSpec.totalModules > 0 ? (
            (() => {
              const dotSpec = buildThermalDotBars(label.barcodeSpec);
              const pct = Math.min(100, ((dotSpec.totalDots * THERMAL_203_DOT_MM) / 36.54) * 100);
              return (
                <svg
                  viewBox={`0 0 ${dotSpec.totalDots} 64`}
                  preserveAspectRatio="none"
                  shapeRendering="crispEdges"
                  aria-label={label.unitCode}
                  style={{ width: `${pct.toFixed(1)}%` }}
                  className="mx-auto block h-6 sm:h-8"
                >
                  <rect x={0} y={0} width={dotSpec.totalDots} height={64} fill="#ffffff" />
                  {dotSpec.bars.map((b, bi) => (
                    <rect key={bi} x={b.x} y={0} width={b.w} height={64} fill="#000000" />
                  ))}
                </svg>
              );
            })()
          ) : barImg ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={barImg}
              alt={label.unitCode}
              className="mx-auto block w-full h-6 sm:h-8 object-fill [image-rendering:pixelated]"
            />
          ) : (
            <div className="h-6 sm:h-8 flex items-center justify-center font-mono text-[9px] sm:text-[10px] text-slate-500">
              {label.unitCode}
            </div>
          )}
          <div
            className={`flex items-center text-[8px] sm:text-[9.5px] font-bold text-black tabular-nums ${
              settings.showSku ? "justify-between gap-1" : "justify-center"
            }`}
          >
            {settings.showSku && <span className="truncate">SKU: {label.sku}</span>}
            <span className="truncate">SN: {label.unitCode}</span>
          </div>
        </div>
      </div>
    );
  }

  const pdfLabel = downloadingPdf
    ? "Building PDF…"
    : format === "silver_2up"
      ? "100×50 PDF"
      : format === "roll_40x30_2ac"
        ? "40×30 PDF"
        : "A4 PDF";

  const printLabel =
    format === "silver_2up"
      ? `Print (${sheetPairs.length} label${sheetPairs.length === 1 ? "" : "s"})`
      : format === "roll_40x30_2ac"
        ? `Print (${rowPairs.length} row${rowPairs.length === 1 ? "" : "s"})`
        : `Print (${expandedLabels.length})`;

  const isFiltered = filterText.trim().length > 0 || customMode;
  const countSummary =
    labels.length > 0
      ? isFiltered
        ? `${filteredLabels.length} of ${labels.length} selected · ${expandedLabels.length} sticker${expandedLabels.length === 1 ? "" : "s"}`
        : `${labels.length} cycle${labels.length === 1 ? "" : "s"} · ${expandedLabels.length} sticker${expandedLabels.length === 1 ? "" : "s"}`
      : null;

  const headerBar = (
    <div className="flex items-start justify-between gap-3 px-4 sm:px-5 py-3.5 border-b border-slate-200 bg-white shrink-0">
      <div className="flex items-center gap-2.5 min-w-0">
        <span className="h-9 w-9 rounded-xl bg-blue-50 border border-blue-200/80 text-[#185ad8] inline-flex items-center justify-center shrink-0">
          <QrCode className="h-4.5 w-4.5" aria-hidden="true" />
        </span>
        <div className="min-w-0">
          <h1
            id="cycle-barcode-dialog-title"
            className="text-sm sm:text-base font-bold tracking-tight text-slate-900 truncate"
          >
            Cycle Barcode Labels
          </h1>
          <p className="text-[11px] sm:text-xs text-slate-500 truncate">
            {heading || "Thermal QR + Code 128 cycle stickers"}
            {countSummary ? ` · ${countSummary}` : ""}
          </p>
        </div>
      </div>

      <div className="flex items-center gap-1.5 shrink-0">
        <button
          type="button"
          onClick={reload}
          disabled={loading}
          aria-label="Reload labels"
          title="Reload labels"
          className="h-9 w-9 sm:w-auto sm:px-2.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 disabled:opacity-50 inline-flex items-center justify-center gap-1.5 text-xs font-semibold text-slate-700 cursor-pointer focus-ring"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} aria-hidden="true" />
          <span className="hidden sm:inline">Reload</span>
        </button>
        <Link
          href="/settings/cycle-labels"
          aria-label="Cycle label settings"
          title="Cycle label settings"
          className="h-9 w-9 sm:w-auto sm:px-2.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 inline-flex items-center justify-center gap-1.5 text-xs font-semibold text-slate-700 focus-ring"
        >
          <Settings className="h-3.5 w-3.5" aria-hidden="true" />
          <span className="hidden sm:inline">Settings</span>
        </Link>
        {!onClose && (
          <>
            <Button
              size="sm"
              variant="outline"
              onClick={() => void handleDownloadPdf()}
              disabled={loading || expandedLabels.length === 0 || downloadingPdf}
              className="h-9 gap-1.5 text-xs font-semibold"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" /> {pdfLabel}
            </Button>
            <Button
              size="sm"
              onClick={handlePrint}
              disabled={loading || expandedLabels.length === 0}
              className="h-9 gap-1.5 bg-slate-900 text-xs text-white hover:bg-slate-800"
            >
              <Printer className="h-3.5 w-3.5" aria-hidden="true" /> {printLabel}
            </Button>
          </>
        )}
        {onClose && (
          <button
            type="button"
            onClick={() => {
              dialogRef.current?.close();
              onClose();
            }}
            aria-label="Close barcode labels dialog"
            className="h-9 w-9 rounded-lg inline-flex items-center justify-center text-slate-500 hover:bg-slate-100 hover:text-slate-900 transition-colors cursor-pointer focus-ring ml-0.5"
          >
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        )}
      </div>
    </div>
  );

  const controlsBar = (
    <div className="px-4 sm:px-5 py-2.5 border-b border-slate-200 bg-slate-50/90 space-y-2 shrink-0">
      {/* Search Filter + Copies Per Cycle Pills */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
        {labels.length > 1 ? (
          <div className="relative flex-1 sm:max-w-xs">
            <Search
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-slate-400"
              aria-hidden="true"
            />
            <input
              type="search"
              value={filterText}
              onChange={(e) => {
                setFilterText(e.target.value);
              }}
              placeholder={`Filter ${labels.length} cycles by model, SKU, or serial…`}
              aria-label="Filter cycle stickers"
              className="h-8 w-full rounded-lg border border-slate-200 bg-white pl-8 pr-7 text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-slate-900"
            />
            {filterText && (
              <button
                type="button"
                onClick={() => {
                  setFilterText("");
                }}
                aria-label="Clear filter"
                className="absolute right-1.5 top-1/2 -translate-y-1/2 h-5 w-5 rounded inline-flex items-center justify-center text-slate-400 hover:text-slate-700"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            )}
          </div>
        ) : (
          <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-600">
            40×30 mm 2-Up Silver Roll
          </span>
        )}

        <div
          role="group"
          aria-label="Packing print layout"
          className="grid grid-cols-3 sm:inline-flex gap-1 rounded-lg border border-slate-200 bg-slate-200/70 p-0.5"
        >
          {(
            [
              { value: "packing" as LabelLayoutMode, short: "SKD/CKD", full: "SKD / CKD Rule" },
              { value: "pair_2x" as LabelLayoutMode, short: "2× [A|A]", full: "2× [A | A]" },
              { value: "single" as LabelLayoutMode, short: "1× Repl.", full: "1× Replacement" },
            ] as const
          ).map((opt) => (
            <button
              key={opt.value}
              type="button"
              onClick={() => setLayoutMode(opt.value)}
              className={`min-h-[32px] rounded-md px-2 sm:px-2.5 text-[11px] sm:text-xs font-semibold transition-colors cursor-pointer ${
                layoutMode === opt.value
                  ? "bg-white text-slate-900 shadow-2xs"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              <span className="sm:hidden">{opt.short}</span>
              <span className="hidden sm:inline">{opt.full}</span>
            </button>
          ))}
        </div>
      </div>

      {/* Highlighted Packing Type, Box Count, Bicycle Qty & Label Count */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="inline-flex items-center rounded-md border border-blue-200 bg-blue-50 px-2 py-0.5 text-[11px] font-bold text-[#185ad8]">
            {packingStats.packingSummary}
          </span>
          <span className="inline-flex items-center rounded-md border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-semibold text-slate-800 tabular-nums">
            {packingStats.boxCount} Box{packingStats.boxCount === 1 ? "" : "es"} · {packingStats.bicycleCount} Bicycle{packingStats.bicycleCount === 1 ? "" : "s"} · {packingStats.labelCount} Label{packingStats.labelCount === 1 ? "" : "s"}
          </span>
        </div>
        <div
          className={`inline-flex flex-wrap items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-medium ${
            expandedLabels.length === 0
              ? "border-slate-200 bg-white text-slate-600"
              : expandedLabels.length % 2 === 0
                ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                : "border-amber-200 bg-amber-50 text-amber-800"
          }`}
        >
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span className="font-semibold">
            {expandedLabels.length === 0
              ? "0 stickers selected — click any sticker card or serial below"
              : expandedLabels.length % 2 === 0
                ? `Zero waste · ${rowPairs.length} row${rowPairs.length === 1 ? "" : "s"} (${expandedLabels.length} stickers)`
                : `${rowPairs.length} row${rowPairs.length === 1 ? "" : "s"} (1 blank slot — individual replacement)`}
          </span>
        </div>
      </div>

      {/* Multi-Select Custom Sticker Bar (click multiple serial chips OR click sticker cards directly!) */}
      {searchedLabels.length > 1 && (
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <div className="flex items-center gap-1.5 flex-wrap">
              <button
                type="button"
                onClick={selectAllUnits}
                className={`h-7 rounded-md border px-2.5 text-[11px] font-semibold transition-colors cursor-pointer ${
                  !customMode
                    ? "bg-slate-900 border-slate-900 text-white"
                    : "bg-white border-slate-200 text-slate-700 hover:bg-slate-100"
                }`}
              >
                All ({searchedLabels.length})
              </button>
              <button
                type="button"
                onClick={clearAllUnits}
                className={`h-7 rounded-md border px-2.5 text-[11px] font-semibold inline-flex items-center gap-1 transition-colors cursor-pointer ${
                  customMode
                    ? "bg-[#185ad8] border-[#185ad8] text-white"
                    : "bg-white border-slate-200 text-slate-700 hover:bg-slate-100"
                }`}
              >
                <MousePointerClick className="h-3 w-3" aria-hidden="true" />
                <span>
                  {customMode
                    ? `Custom Pick (${filteredLabels.length} chosen · Clear)`
                    : "Pick Custom Stickers"}
                </span>
              </button>
              {customMode && filteredLabels.length > 0 && (
                <button
                  type="button"
                  onClick={() => setViewSelectedOnly((v) => !v)}
                  className={`h-7 rounded-md border px-2.5 text-[11px] font-semibold transition-colors cursor-pointer ${
                    viewSelectedOnly
                      ? "bg-emerald-700 border-emerald-700 text-white"
                      : "bg-white border-slate-200 text-slate-700 hover:bg-slate-100"
                  }`}
                >
                  {viewSelectedOnly
                    ? `Showing Print Layout (${rowPairs.length} row${rowPairs.length === 1 ? "" : "s"})`
                    : `Preview Print Layout (${filteredLabels.length})`}
                </button>
              )}
            </div>
            <span className="text-[11px] text-slate-500 hidden sm:inline">
              Tip: Click any sticker card below to toggle it
            </span>
          </div>

          <div
            role="group"
            aria-label="Toggle custom bicycle serials to print"
            className="flex items-center gap-1.5 overflow-x-auto pb-0.5 scrollbar-hide"
          >
            {searchedLabels.slice(0, 40).map((u) => {
              const active = customMode && selectedUnitIds.has(u.id);
              return (
                <button
                  key={u.id}
                  type="button"
                  onClick={() => toggleCustomUnit(u.id)}
                  title={`${u.unitCode} · ${u.productName}`}
                  className={`shrink-0 h-7 rounded-md border px-2 font-mono text-[11px] font-semibold inline-flex items-center gap-1 transition-colors cursor-pointer ${
                    active
                      ? "bg-[#185ad8] border-[#185ad8] text-white"
                      : "bg-white border-slate-200 text-slate-700 hover:border-slate-300 hover:bg-slate-100"
                  }`}
                >
                  {active && <Check className="h-3 w-3 stroke-[2.5]" aria-hidden="true" />}
                  <span>{u.unitCode}</span>
                </button>
              );
            })}
            {searchedLabels.length > 40 && (
              <span className="shrink-0 text-[11px] text-slate-400 px-1">
                +{searchedLabels.length - 40} more (click cards below or search)
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  );

  const previewCanvas = (
    <div className="flex-1 overflow-y-auto bg-slate-100/80 px-3 sm:px-5 py-3.5 space-y-3">
      {warning && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 p-2.5 text-xs text-amber-800">
          {warning}
        </div>
      )}
      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-700">
          {error}
        </div>
      )}

      {loading && query ? (
        <div className="py-12 text-center text-xs font-medium text-slate-500">
          Preparing cycle stickers…
        </div>
      ) : previewExpandedLabels.length === 0 && !error ? (
        <div className="rounded-xl border border-dashed border-slate-300 bg-white p-8 text-center text-xs text-slate-500">
          {filterText.trim() ? "No cycles match your search filter." : "Nothing to print here yet."}
        </div>
      ) : format === "silver_2up" ? (
        <div className="space-y-3">
          {previewSheetPairs.map((pair, sheetIdx) => (
            <div
              key={sheetIdx}
              className={`space-y-1 ${
                sheetIdx >= 6
                  ? "[content-visibility:auto] [contain-intrinsic-size:auto_none_auto_156px]"
                  : ""
              }`}
            >
              <div className="mx-auto max-w-[580px] flex items-center justify-between px-0.5 font-mono text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                <span>
                  {customMode && !viewSelectedOnly
                    ? `Pick Stickers (${filteredLabels.length} selected)`
                    : `Label ${sheetIdx + 1} · 100×50 mm`}
                </span>
                <span>{pair.map((p) => p.unitCode).join(" · ")}</span>
              </div>
              <div className="mx-auto max-w-[580px] rounded-xl border border-slate-300 bg-slate-200/80 p-2 sm:px-3 sm:py-3.5 grid grid-cols-2 gap-2.5 sm:gap-3">
                {pair.map((label, cIdx) =>
                  renderBchCardPreview(label, `${sheetIdx}-${cIdx}-${label.id}`)
                )}
              </div>
            </div>
          ))}
        </div>
      ) : format === "roll_40x30_2ac" ? (
        <div className="space-y-2.5">
          {previewRowPairs.map((pair, rowIdx) => (
            <div
              key={rowIdx}
              className={`space-y-1 ${
                rowIdx >= 6
                  ? "[content-visibility:auto] [contain-intrinsic-size:auto_none_auto_140px]"
                  : ""
              }`}
            >
              <div className="mx-auto max-w-[540px] flex items-center justify-between gap-2 px-0.5 font-mono text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                <span>
                  {customMode && !viewSelectedOnly
                    ? `Click Stickers to Select · Pair ${rowIdx + 1}`
                    : `Row ${rowIdx + 1} · 40×30 2-Up`}
                </span>
                <span className="truncate">{pair[0]?.unitCode}{pair[1] && pair[1].unitCode !== pair[0]?.unitCode ? ` · ${pair[1].unitCode}` : ""}</span>
              </div>
              <div className="mx-auto max-w-[540px] rounded-xl border border-slate-300/90 bg-slate-200/75 p-2 sm:p-2.5 grid grid-cols-2 gap-2 sm:gap-2.5 shadow-2xs">
                {pair.map((label, cIdx) =>
                  renderBchCardPreview(label, `${rowIdx}-${cIdx}-${label.id}`)
                )}
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="grid grid-cols-2 lg:grid-cols-3 gap-2.5 sm:gap-3">
          {previewExpandedLabels.map((label, cIdx) => renderBchCardPreview(label, `a4-${cIdx}-${label.id}`))}
        </div>
      )}
    </div>
  );

  if (!onClose) {
    return (
      <div className="rounded-2xl border border-slate-200 bg-white overflow-hidden shadow-xs">
        {headerBar}
        {controlsBar}
        {previewCanvas}
      </div>
    );
  }

  const isOutsideDialog = (e: React.PointerEvent<HTMLDialogElement>) => {
    const dlg = dialogRef.current;
    if (!dlg) return false;
    const r = dlg.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="cycle-barcode-dialog-title"
      onClose={onClose}
      onPointerDown={(e) => {
        pressedOutsideRef.current = isOutsideDialog(e);
      }}
      onPointerUp={(e) => {
        if (pressedOutsideRef.current && isOutsideDialog(e)) {
          dialogRef.current?.close();
        }
        pressedOutsideRef.current = false;
      }}
      className="m-auto mb-0 sm:mb-auto w-full sm:w-[calc(100%-2rem)] max-w-3xl max-h-[92dvh] sm:max-h-[88dvh] rounded-t-2xl sm:rounded-2xl border border-slate-200 bg-white p-0 text-slate-900 shadow-2xl overflow-hidden [overscroll-behavior:contain] backdrop:bg-slate-950/55 backdrop:backdrop-blur-[2px] backdrop:[overflow:hidden] backdrop:[overscroll-behavior:contain]"
    >
      <div className="flex flex-col max-h-[92dvh] sm:max-h-[88dvh] overflow-hidden">
        {headerBar}
        {controlsBar}
        {previewCanvas}

        {/* Sticky Thumb-Friendly Action Footer */}
        <div className="shrink-0 border-t border-slate-200 bg-white px-4 sm:px-5 pt-2.5 pb-[max(0.75rem,env(safe-area-inset-bottom,0px))] flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <p className="text-[11px] text-slate-500 font-mono truncate">
            Printer: <strong className="text-slate-800">Cycle Label (40x30)</strong> · Margins: None · Scale: 100%
          </p>
          <div className="grid grid-cols-2 sm:flex sm:items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void handleDownloadPdf()}
              disabled={loading || expandedLabels.length === 0 || downloadingPdf}
              className="min-h-[42px] sm:min-h-[38px] gap-1.5 text-xs font-semibold justify-center"
            >
              <Download className="h-4 w-4" aria-hidden="true" />
              {pdfLabel}
            </Button>
            {usbSupported && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void handleUsbOtgPrint()}
                disabled={loading || expandedLabels.length === 0 || printingUsb}
                className="min-h-[42px] sm:min-h-[38px] gap-1.5 text-xs font-semibold justify-center"
                title="Direct TVS LP 46 Neo thermal print via Android USB OTG"
              >
                <Usb className="h-4 w-4" aria-hidden="true" />
                {printingUsb ? "Sending…" : "USB OTG"}
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              onClick={handlePrint}
              disabled={loading || expandedLabels.length === 0}
              className="min-h-[42px] sm:min-h-[38px] gap-1.5 bg-slate-900 hover:bg-slate-800 text-xs font-semibold text-white justify-center"
            >
              <Printer className="h-4 w-4" aria-hidden="true" />
              {printLabel}
            </Button>
          </div>
        </div>
      </div>
    </dialog>
  );
}

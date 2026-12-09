"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Download, Printer, QrCode, RefreshCw, Settings, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { apiTry } from "@/lib/api-client";
import { createLogger } from "@/lib/logger";
import {
  DEFAULT_CYCLE_LABEL_SETTINGS,
  type CycleLabelCopies,
  type CycleLabelFormat,
  type CycleLabelSettings,
} from "@/lib/settings/cycle-labels-types";
import { formatCycleStickerTitle } from "@/lib/units/cycle-label-title";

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
  barcodeSvg?: string | null;
  qrBarcode?: string | null;
  qrSvg?: string | null;
  skuBarcode?: string | null;
  skuBarcodeSvg?: string | null;
}

interface UnitLabelSheetProps {
  unitIds?: string[];
  binId?: string;
  inboundShipmentId?: string;
  heading?: string;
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
  const { heading, onClose } = props;
  const [settings, setSettings] = useState<CycleLabelSettings>(DEFAULT_CYCLE_LABEL_SETTINGS);
  const [labels, setLabels] = useState<UnitLabel[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [downloadingPdf, setDownloadingPdf] = useState(false);

  const query = buildQuery(props);
  const [reloadKey, setReloadKey] = useState(0);

  // Load Cycle Label Settings once on mount
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const { data } = await apiTry<CycleLabelSettings>("/api/settings/cycle-labels");
      if (!cancelled && data) setSettings(data);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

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

  // Expand each cycle to N consecutive copies (`6` = 3 full 2-across rows per cycle = zero waste)
  const expandedLabels = useMemo(() => {
    const copies = Math.max(1, settings.copiesPerCycle || 1);
    if (copies === 1) return labels;
    return labels.flatMap((label) => Array.from({ length: copies }, () => label));
  }, [labels, settings.copiesPerCycle]);

  const format: CycleLabelFormat = settings.format;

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

  function buildStickerCardHtml(label: UnitLabel): string {
    const qrBlock = renderBarcodeBlock(label.qrSvg, label.qrBarcode, settings.qrTargetUrl || label.unitCode, "qr-box", false);
    const barBlock = renderBarcodeBlock(label.barcodeSvg, label.barcode, label.unitCode, "bar-box", true);
    const titleText = getStickerTitle(label);
    const titleLen = titleText.trim().length;
    const titleSizeClass =
      titleLen <= 14 ? "pname-xl" : titleLen <= 24 ? "pname-lg" : titleLen <= 36 ? "pname-md" : "";

    return (
      `<div class="card">` +
      `<div class="top">` +
      `<div class="info">` +
      `<div class="pname ${titleSizeClass}">${escapeHtml(titleText)}</div>` +
      `<div class="svc">${escapeHtml(settings.serviceLine)}</div>` +
      `</div>` +
      `<div class="qr-col">` +
      qrBlock +
      `<div class="brand-sub">${escapeHtml(settings.brandLine1)}${settings.brandLine2 ? `<br/>${escapeHtml(settings.brandLine2)}` : ""}</div>` +
      `</div>` +
      `</div>` +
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
        `.row { width: 84mm; height: 29.6mm; padding: 2.5mm 3.5mm 1.6mm; display: grid; grid-template-columns: 35mm 35mm; column-gap: 7mm; align-content: start; page-break-after: always; break-after: page; overflow: hidden; }` +
        `.row:last-child { page-break-after: auto; break-after: auto; }` +
        `.card { width: 35mm; height: 25.5mm; border: none; padding: 0; display: flex; flex-direction: column; justify-content: space-between; overflow: hidden; }` +
        `.top { height: 14.5mm; max-height: 14.5mm; display: flex; justify-content: space-between; align-items: stretch; gap: 1.2mm; padding-bottom: 0.5mm; overflow: hidden; flex-shrink: 0; }` +
        `.info { flex: 1; min-width: 0; height: 100%; display: flex; flex-direction: column; justify-content: space-between; overflow: hidden; }` +
        `.pname { max-height: 11.2mm; font-size: 9.6pt; font-weight: 900; line-height: 1.08; color: #000000; word-break: break-word; overflow-wrap: anywhere; overflow: hidden; }` +
        `.pname-md { font-size: 9.6pt; }` +
        `.pname-lg { font-size: 10.6pt; }` +
        `.pname-xl { font-size: 12.0pt; }` +
        `.svc { height: 2.7mm; line-height: 2.7mm; font-size: 7.2pt; font-weight: 900; color: #000000; white-space: nowrap; letter-spacing: -0.1px; flex-shrink: 0; overflow: hidden; }` +
        `.qr-col { width: 9.2mm; display: flex; flex-direction: column; align-items: center; flex-shrink: 0; }` +
        `.qr-box { width: 7.3mm; height: 7.3mm; }` +
        `.qr-box svg { width: 100%; height: 100%; display: block; shape-rendering: crispEdges; }` +
        `.qr-box-img { width: 7.3mm; height: 7.3mm; image-rendering: pixelated; }` +
        `.brand-sub { font-size: 5.4pt; font-weight: 900; line-height: 1.1; text-align: center; margin-top: 0.45mm; color: #000000; white-space: nowrap; }` +
        `.bottom { display: flex; flex-direction: column; align-items: center; gap: 0.4mm; width: 100%; flex-shrink: 0; }` +
        `.promo { font-size: 4.3pt; font-weight: 800; text-align: center; color: #000000; white-space: nowrap; overflow: hidden; width: 100%; }` +
        `.meta { display: flex; justify-content: center; align-items: baseline; font-size: 5.8pt; font-weight: 800; color: #000000; white-space: nowrap; width: 100%; }` +
        `.meta-split { justify-content: space-between; font-size: 5.2pt; }` +
        `.bar-box { width: 31.5mm; height: 7.7mm; margin: 0 auto; }` +
        `.bar-box svg { width: 100%; height: 100%; display: block; shape-rendering: crispEdges; }` +
        `.bar-box-img { width: 31.5mm; height: 7.7mm; object-fit: fill; image-rendering: pixelated; }` +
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

        const barH = h >= 36 ? 10.6 : h >= 32 ? 9.2 : 7.7;
        const snY = y + h - padY - 0.3;
        const barY = snY - 1.8 - barH;
        const promoY = barY - 0.85;

        const titleText = getStickerTitle(label);
        const leftW = w - padX * 2 - qrSize - qrRightInset - 1.6;
        doc.setFont("helvetica", "bold");

        if (borderless) {
          // Smooth dynamic auto-fit (12.0pt -> 5.2pt) so long names shrink automatically and NEVER overlap Service or Barcode
          const svcBaselineY = settings.promoLine ? promoY - 1.6 : barY - 1.1;
          const availTitleH = Math.max(4.5, svcBaselineY - 2.9 - (y + padY));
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

          doc.setFontSize(7.2);
          doc.text(settings.serviceLine, x + padX, svcBaselineY, { maxWidth: leftW });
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

        if (label.barcode) {
          try {
            const barW = borderless ? Math.min(32.0, w) : w - padX * 2;
            const barX = x + (w - barW) / 2;
            doc.addImage(label.barcode, "PNG", barX, barY, barW, barH, undefined, "NONE");
          } catch {
            // ignore barcode failure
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
          const cardX = slot === 0 ? 3.5 : 45.5;
          drawBchCard(doc, label, cardX, 2.5, 35.0, 25.5, true);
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

  function renderBchCardPreview(label: UnitLabel, key: string) {
    const qrImg = svgToDataUri(label.qrSvg, false) ?? label.qrBarcode;
    const barImg = svgToDataUri(label.barcodeSvg, true) ?? label.barcode;
    const titleText = getStickerTitle(label);
    const titleLen = titleText.length;
    const previewTitleSize =
      titleLen <= 18
        ? "text-sm"
        : titleLen <= 32
          ? "text-[13px]"
          : titleLen <= 46
            ? "text-xs"
            : "text-[10.5px]";
    const isBorderless40x30 = format === "roll_40x30_2ac";

    return (
      <div
        key={key}
        className={`rounded-lg bg-gradient-to-br from-slate-50 via-slate-100 to-slate-200/70 flex flex-col justify-between gap-2 text-left ${
          isBorderless40x30
            ? "border border-slate-300/80 px-3 pt-3.5 pb-2.5 shadow-xs"
            : "border-[1.5px] border-black px-2.5 py-2"
        }`}
      >
        <div className="flex items-stretch justify-between gap-2">
          <div className="min-w-0 flex-1 flex flex-col justify-between overflow-hidden">
            <p
              className={`${previewTitleSize} font-black text-black leading-[1.1] break-words line-clamp-4`}
              title={titleText}
            >
              {titleText}
            </p>
            <p className="text-xs font-black text-black mt-1.5 whitespace-nowrap">
              {settings.serviceLine}
            </p>
          </div>
          <div className="w-13 shrink-0 flex flex-col items-center">
            {qrImg && (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={qrImg}
                alt={`QR ${label.unitCode}`}
                className="w-9 h-9 object-contain [image-rendering:pixelated]"
              />
            )}
            <span className="text-[9px] font-black leading-tight text-center text-black mt-1 whitespace-nowrap">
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

        <div className="space-y-1 pt-0.5">
          {settings.promoLine && (
            <p className="text-[9px] font-extrabold text-black text-center leading-tight truncate">
              {settings.promoLine}
            </p>
          )}
          {barImg ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={barImg}
              alt={label.unitCode}
              className="w-full h-8 object-fill [image-rendering:pixelated]"
            />
          ) : (
            <div className="h-8 flex items-center justify-center font-mono text-[10px] text-slate-500">
              {label.unitCode}
            </div>
          )}
          <div
            className={`flex items-center text-[9.5px] font-bold text-black tabular-nums ${
              settings.showSku ? "justify-between gap-1" : "justify-center"
            }`}
          >
            {settings.showSku && <span className="truncate">SKU: {label.sku}</span>}
            <span className="shrink-0">SN: {label.unitCode}</span>
          </div>
        </div>
      </div>
    );
  }

  const body = (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-sm font-bold text-slate-900">
            <QrCode className="h-4 w-4 text-[#185ad8]" />
            <span>Cycle Barcode Labels</span>
          </div>
          <p className="text-xs text-slate-500">
            {heading ||
              (settings.copiesPerCycle === 6
                ? "6× Per cycle (3 rows × 2 side-by-side · 0 waste) · QR + Code 128."
                : settings.copiesPerCycle === 4
                  ? "4× Per cycle (2 rows × 2 side-by-side · 0 waste) · QR + Code 128."
                  : settings.copiesPerCycle === 2
                    ? "2× Same cycle side-by-side (1 row · 0 waste) · QR + Code 128."
                    : "1× Single copy per cycle · QR + Code 128.")}
            {labels.length > 0 &&
              ` · ${labels.length} cycle${labels.length === 1 ? "" : "s"} (${expandedLabels.length} sticker${expandedLabels.length === 1 ? "" : "s"})`}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link
            href="/settings/cycle-labels"
            className="h-9 px-2.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 inline-flex items-center gap-1.5 text-xs font-semibold text-slate-700"
          >
            <Settings className="h-3.5 w-3.5" /> Settings
          </Link>
          <Button size="sm" variant="outline" onClick={reload} disabled={loading} className="h-9 gap-1.5 text-xs">
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} /> Reload
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => void handleDownloadPdf()}
            disabled={loading || expandedLabels.length === 0 || downloadingPdf}
            className="h-9 gap-1.5 text-xs font-semibold"
          >
            <Download className="h-4 w-4" />{" "}
            {downloadingPdf
              ? "Building PDF…"
              : format === "silver_2up"
                ? "100×50 PDF"
                : format === "roll_40x30_2ac"
                  ? "40×30 PDF"
                  : "A4 PDF"}
          </Button>
          <Button
            size="sm"
            onClick={handlePrint}
            disabled={loading || expandedLabels.length === 0}
            className="h-9 gap-1.5 bg-slate-900 text-xs text-white hover:bg-slate-800"
          >
            <Printer className="h-4 w-4" />{" "}
            {format === "silver_2up"
              ? `Print (${sheetPairs.length} label${sheetPairs.length === 1 ? "" : "s"})`
              : format === "roll_40x30_2ac"
                ? `Print (${rowPairs.length} row${rowPairs.length === 1 ? "" : "s"})`
                : "Print"}
          </Button>
          {onClose && (
            <button
              onClick={onClose}
              aria-label="Close"
              className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100"
            >
              <X className="h-5 w-5" />
            </button>
          )}
        </div>
      </div>

      {/* Format & Copies Switch */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-1 rounded-lg border border-slate-200 bg-slate-100 p-0.5 w-fit">
          <button
            type="button"
            onClick={() => setSettings((s) => ({ ...s, format: "roll_40x30_2ac" }))}
            className={`min-h-[34px] rounded-md px-3 text-xs font-semibold transition-colors cursor-pointer ${
              format === "roll_40x30_2ac"
                ? "bg-white text-slate-900 shadow-xs"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            40×30 2-Up Roll (Cycle Standard)
          </button>
          <button
            type="button"
            onClick={() => setSettings((s) => ({ ...s, format: "silver_2up" }))}
            className={`min-h-[34px] rounded-md px-3 text-xs font-semibold transition-colors cursor-pointer ${
              format === "silver_2up"
                ? "bg-white text-slate-900 shadow-xs"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            100×50 (2 Side-by-Side)
          </button>
          <button
            type="button"
            onClick={() => setSettings((s) => ({ ...s, format: "a4_grid" }))}
            className={`min-h-[34px] rounded-md px-3 text-xs font-semibold transition-colors cursor-pointer ${
              format === "a4_grid"
                ? "bg-white text-slate-900 shadow-xs"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            A4 Sheet
          </button>
        </div>

        <div className="inline-flex flex-wrap rounded-lg border border-slate-200 bg-slate-100 p-0.5">
          {(
            [
              { value: 6 as CycleLabelCopies, label: "6× (3 Rows)" },
              { value: 4 as CycleLabelCopies, label: "4× (2 Rows)" },
              { value: 2 as CycleLabelCopies, label: "2× (1 Row)" },
              { value: 1 as CycleLabelCopies, label: "1× Single" },
            ] as const
          ).map((opt) => (
            <button
              key={opt.value}
              type="button"
              onClick={() => setSettings((s) => ({ ...s, copiesPerCycle: opt.value }))}
              className={`min-h-[34px] rounded-md px-2.5 text-xs font-semibold transition-colors cursor-pointer ${
                settings.copiesPerCycle === opt.value
                  ? "bg-white text-slate-900 shadow-xs"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {/* Zero-Waste Row & Windows Queue Status Bar */}
      {format === "roll_40x30_2ac" && expandedLabels.length > 0 && (
        <div
          className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs ${
            expandedLabels.length % 2 === 0
              ? "border-emerald-200 bg-emerald-50/70 text-emerald-900"
              : "border-amber-200 bg-amber-50 text-amber-900"
          }`}
        >
          <span className="font-semibold">
            {expandedLabels.length % 2 === 0
              ? `Zero Waste · ${rowPairs.length} full row${rowPairs.length === 1 ? "" : "s"} (${expandedLabels.length} stickers, 2 per row)`
              : `1 blank slot on last row (${expandedLabels.length} stickers across ${rowPairs.length} rows) — use 6× / 4× / 2× or add 1 more cycle for 0 waste`}
          </span>
          <span className="font-mono text-[11px] font-semibold text-slate-700">
            Select Printer: <strong className="text-slate-950">Cycle Label (40x30)</strong> · Margins: None · Scale: 100%
          </span>
        </div>
      )}

      {warning && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 p-2.5 text-xs text-amber-700">
          {warning}
        </div>
      )}
      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-700">
          {error}
        </div>
      )}

      {loading && query ? (
        <div className="py-10 text-center text-xs text-slate-400">Preparing labels…</div>
      ) : expandedLabels.length === 0 && !error ? (
        <div className="rounded-xl border border-dashed border-slate-200 p-8 text-center text-xs text-slate-400">
          Nothing to print here yet.
        </div>
      ) : format === "silver_2up" ? (
        <div className="space-y-4">
          {sheetPairs.map((pair, sheetIdx) => (
            <div key={sheetIdx} className="space-y-1">
              <p className="font-mono text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                Label {sheetIdx + 1} (100×50 mm · {pair.length} sticker{pair.length === 1 ? "" : "s"} side-by-side)
              </p>
              <div className="mx-auto max-w-[620px] rounded-xl border border-slate-300 bg-slate-200/70 px-3 py-4 grid grid-cols-1 sm:grid-cols-2 gap-3">
                {pair.map((label, cIdx) =>
                  renderBchCardPreview(label, `${sheetIdx}-${cIdx}-${label.id}`)
                )}
              </div>
            </div>
          ))}
        </div>
      ) : format === "roll_40x30_2ac" ? (
        <div className="space-y-3">
          {rowPairs.map((pair, rowIdx) => (
            <div key={rowIdx} className="space-y-1">
              <p className="font-mono text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                Row {rowIdx + 1} (40×30 mm 2-Across · {pair.length} sticker{pair.length === 1 ? "" : "s"})
              </p>
              <div className="mx-auto max-w-[540px] rounded-xl border border-slate-300 bg-slate-200/70 p-2 grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {pair.map((label, cIdx) =>
                  renderBchCardPreview(label, `${rowIdx}-${cIdx}-${label.id}`)
                )}
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
          {expandedLabels.map((label, cIdx) => renderBchCardPreview(label, `a4-${cIdx}-${label.id}`))}
        </div>
      )}
    </div>
  );

  if (!onClose) return body;

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 backdrop-blur-sm sm:items-center sm:p-4">
      <div className="flex max-h-[92vh] w-full max-w-4xl flex-col overflow-y-auto rounded-t-3xl bg-white p-5 shadow-2xl duration-200 animate-in slide-in-from-bottom-5 sm:rounded-2xl sm:zoom-in-95">
        {body}
      </div>
    </div>
  );
}

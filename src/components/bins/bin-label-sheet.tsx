"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Download, Printer, QrCode, RefreshCw, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useStores } from "@/hooks/use-sites";
import { apiTry } from "@/lib/api-client";
import { createLogger } from "@/lib/logger";

const log = createLogger("bins:label-sheet");

export interface BinBarcodeLabel {
  id: string;
  code: string;
  barcodeText: string;
  name: string;
  warehouseName: string;
  floor: string | null;
  zone: string | null;
  directions: string | null;
  nonAssemblable: boolean;
  ruleSummary: string;
  barcode: string | null;
  barcodeSvg?: string | null;
}

type LabelFormat = "silver_roll" | "a4_cards";

interface BinLabelSheetProps {
  warehouseId?: string;
  binIds?: string[];
  heading?: string;
  onClose: () => void;
}

function escapeHtml(str: string) {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function sanitizeSvg(svg: string | null | undefined): string | null {
  if (!svg) return null;
  const trimmed = svg.trim();
  if (!trimmed.startsWith("<svg") || !trimmed.endsWith("</svg>")) return null;
  // Ensure SVG fills container cleanly with razor-sharp monochrome edges
  return trimmed.replace(
    "<svg ",
    '<svg preserveAspectRatio="none" shape-rendering="crispEdges" '
  );
}

function svgToDataUri(svg: string | null | undefined): string | null {
  const clean = sanitizeSvg(svg);
  if (!clean) return null;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(clean)}`;
}

export function BinLabelSheet({
  warehouseId: initialWarehouseId,
  binIds,
  heading,
  onClose,
}: BinLabelSheetProps) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const { stores } = useStores();

  const allWarehouses = stores.flatMap((s) =>
    s.warehouses.map((w) => ({ id: w.id, name: w.name, storeName: s.name }))
  );

  const [pickedWarehouseId, setPickedWarehouseId] = useState(initialWarehouseId ?? "");
  const effectiveWarehouseId =
    binIds && binIds.length > 0
      ? undefined
      : pickedWarehouseId || initialWarehouseId || allWarehouses[0]?.id || "";

  const [format, setFormat] = useState<LabelFormat>("silver_roll");
  const [labels, setLabels] = useState<BinBarcodeLabel[]>([]);
  const [loading, setLoading] = useState(false);
  const [downloadingPdf, setDownloadingPdf] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    const dlg = dialogRef.current;
    if (dlg && !dlg.open) {
      dlg.showModal();
    }
  }, []);

  const query =
    binIds && binIds.length > 0
      ? `binIds=${encodeURIComponent(binIds.join(","))}`
      : effectiveWarehouseId
        ? `warehouseId=${encodeURIComponent(effectiveWarehouseId)}`
        : null;

  useEffect(() => {
    if (!query) return;
    let cancelled = false;
    (async () => {
      setLoading(true);
      setError(null);
      const { data, error: err } = await apiTry<{ labels: BinBarcodeLabel[]; total: number }>(
        `/api/bins/labels?${query}`
      );
      if (cancelled) return;
      if (err) {
        log.error("bin label sheet load failed", { query, message: err });
        setError(err);
        setLabels([]);
      } else if (data) {
        setLabels(data.labels);
      }
      setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [query, reloadKey]);

  function buildPrintHtml(targetLabels: BinBarcodeLabel[], mode: LabelFormat): string {
    if (mode === "silver_roll") {
      const itemsHtml = targetLabels
        .map((label) => {
          const inlineSvg = sanitizeSvg(label.barcodeSvg);
          const barcodeBlock = inlineSvg
            ? `<div class="svg-wrap">${inlineSvg}</div>`
            : label.barcode
              ? `<img src="${label.barcode}" alt="${escapeHtml(label.barcodeText)}" />`
              : `<div class="nobarcode">${escapeHtml(label.barcodeText)}</div>`;
          const len = label.code.length;
          const codeSizeClass = len >= 8 ? "code-sm" : len >= 6 ? "code-md" : "code-lg";
          return (
            `<div class="sticker">` +
            `<div class="left"><span class="code ${codeSizeClass}">${escapeHtml(label.code)}</span></div>` +
            `<div class="right">${barcodeBlock}</div>` +
            `</div>`
          );
        })
        .join("");

      return (
        `<html><head><title>Bin Silver Stickers (100x50mm)</title><style>` +
        `* { box-sizing: border-box; margin: 0; padding: 0; -webkit-print-color-adjust: exact; print-color-adjust: exact; }` +
        `html, body { width: 100mm; font-family: Arial, Helvetica, sans-serif; color: #000000; background: #ffffff; }` +
        `@page { size: 100mm 50mm; margin: 0; }` +
        `.sticker { width: 100mm; height: 49.5mm; display: grid; grid-template-columns: 29mm 1fr; align-items: center; padding: 10mm 3.5mm; gap: 2.5mm; page-break-after: always; break-after: page; overflow: hidden; }` +
        `.sticker:last-child { page-break-after: auto; break-after: auto; }` +
        `.left { display: flex; align-items: center; justify-content: center; text-align: center; height: 100%; }` +
        `.code { font-weight: 900; color: #000000; letter-spacing: -0.5px; line-height: 1; white-space: nowrap; }` +
        `.code-lg { font-size: 25pt; }` +
        `.code-md { font-size: 19pt; }` +
        `.code-sm { font-size: 15pt; }` +
        `.right { display: flex; align-items: center; justify-content: center; height: 27mm; min-width: 0; width: 100%; }` +
        `.svg-wrap { width: 100%; height: 100%; display: flex; align-items: center; justify-content: center; }` +
        `.svg-wrap svg { width: 100%; height: 100%; display: block; shape-rendering: crispEdges; }` +
        `.right img { width: 100%; height: 100%; object-fit: fill; image-rendering: pixelated; filter: contrast(250%); }` +
        `.nobarcode { height: 40mm; line-height: 40mm; font-family: monospace; font-size: 11pt; font-weight: bold; }` +
        `</style></head><body>${itemsHtml}</body></html>`
      );
    }

    const itemsHtml = targetLabels
      .map((label) => {
        const inlineSvg = sanitizeSvg(label.barcodeSvg);
        const img = inlineSvg
          ? `<div class="svg-wrap">${inlineSvg}</div>`
          : label.barcode
            ? `<img src="${label.barcode}" alt="${escapeHtml(label.barcodeText)}" />`
            : `<div class="nobarcode">${escapeHtml(label.barcodeText)}</div>`;
        // Bins carry one name (= code) and a floor now; zone / directions are no longer printed.
        const loc = label.floor ? `Fl ${label.floor}` : "";
        const showName = label.name && label.name.trim().toUpperCase() !== label.code.toUpperCase();
        return (
          `<div class="label">` +
          `<div class="wh">${escapeHtml(label.warehouseName)}${loc ? ` · ${escapeHtml(loc)}` : ""}</div>` +
          img +
          `<div class="code">${escapeHtml(label.code)}</div>` +
          (showName ? `<div class="name">${escapeHtml(label.name)}</div>` : "") +
          `<div class="rule">${escapeHtml(label.ruleSummary)}</div>` +
          `</div>`
        );
      })
      .join("");

    return (
      `<html><head><title>Bin Rack Barcodes</title><style>` +
      `body { font-family: Arial, Helvetica, sans-serif; margin: 8mm; }` +
      `.sheet { display: flex; flex-wrap: wrap; gap: 5mm; }` +
      `.label { width: 85mm; padding: 3.5mm; border: 1.5px solid #0f172a; border-radius: 2mm; text-align: center; box-sizing: border-box; }` +
      `.wh { font-size: 7.5pt; font-weight: bold; color: #334155; text-transform: uppercase; margin-bottom: 1.5mm; }` +
      `.svg-wrap { width: 100%; height: 16mm; }` +
      `.svg-wrap svg { width: 100%; height: 100%; shape-rendering: crispEdges; }` +
      `.label img { max-width: 100%; height: 16mm; object-fit: contain; image-rendering: pixelated; }` +
      `.nobarcode { height: 16mm; line-height: 16mm; font-family: monospace; font-size: 10pt; }` +
      `.code { font-family: "Courier New", monospace; font-size: 18pt; font-weight: bold; letter-spacing: 1px; margin-top: 1mm; color: #0f172a; }` +
      `.name { font-size: 8.5pt; font-weight: 600; color: #1e293b; margin-top: 0.5mm; }` +
      `.rule { font-size: 7pt; color: #1d4ed8; margin-top: 1.5mm; padding-top: 1mm; border-top: 1px dashed #cbd5e1; }` +
      `@media print { .label { page-break-inside: avoid; } }` +
      `</style></head><body><div class="sheet">${itemsHtml}</div></body></html>`
    );
  }

  function printTargets(targetLabels: BinBarcodeLabel[]) {
    if (targetLabels.length === 0) return;
    setWarning(null);

    const htmlContent = buildPrintHtml(targetLabels, format);
    const iframe = document.createElement("iframe");
    iframe.style.position = "fixed";
    iframe.style.top = "-10000px";
    iframe.style.left = "-10000px";
    iframe.style.width = "0";
    iframe.style.height = "0";
    document.body.appendChild(iframe);

    const iframeDoc = iframe.contentDocument || iframe.contentWindow?.document;
    if (!iframeDoc) {
      document.body.removeChild(iframe);
      setWarning("Unable to open print preview on this browser.");
      return;
    }

    iframeDoc.open();
    iframeDoc.write(htmlContent);
    iframeDoc.close();
    log.info("printing bin barcode labels", { count: targetLabels.length, format });

    setTimeout(() => {
      iframe.contentWindow?.print();
      setTimeout(() => document.body.removeChild(iframe), 600);
    }, 300);
  }

  async function handleDownloadThermalPdf() {
    if (labels.length === 0) return;
    setDownloadingPdf(true);
    setWarning(null);
    try {
      const { jsPDF } = await import("jspdf");
      const doc = new jsPDF({
        orientation: "landscape",
        unit: "mm",
        format: [100, 50],
      });

      labels.forEach((label, idx) => {
        if (idx > 0) doc.addPage([100, 50], "landscape");

        // Left Zone: Bold Bin Name (0 - 31mm)
        const fontPt = label.code.length >= 8 ? 16 : label.code.length >= 6 ? 20 : 25;
        doc.setFont("helvetica", "bold");
        doc.setFontSize(fontPt);
        doc.setTextColor(0, 0, 0);
        doc.text(label.code, 16.5, 27.5, { align: "center", maxWidth: 28 });

        // Right Zone: Centered middle-band Code 128 Barcode with 20% top & 20% bottom margin (y: 11.5mm..38.5mm)
        if (label.barcode) {
          try {
            doc.addImage(label.barcode, "PNG", 35, 11.5, 61, 27, undefined, "NONE");
          } catch {
            // Fallback to text below if PNG missing
          }
        }
      });

      const fileName =
        labels.length === 1
          ? `bin-${labels[0].code.toLowerCase()}-100x50.pdf`
          : `bin-silver-stickers-${labels.length}-100x50.pdf`;
      doc.save(fileName);
      log.info("downloaded thermal bin stickers PDF", { count: labels.length, fileName });
    } catch (err) {
      log.error("thermal bin PDF export failed", {
        message: err instanceof Error ? err.message : String(err),
      });
      setWarning("Could not build PDF right now. Use Print Stickers instead.");
    } finally {
      setDownloadingPdf(false);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      onClose={onClose}
      className="m-auto w-[calc(100%-1.5rem)] max-w-3xl rounded-2xl border border-slate-200 bg-white p-0 shadow-2xl backdrop:bg-slate-950/50 [overscroll-behavior:contain]"
    >
      <div className="max-h-[85dvh] overflow-y-auto p-4 sm:p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-3">
          <div className="min-w-0">
            <h1 id={titleId} className="flex items-center gap-2 text-base font-bold text-slate-900">
              <QrCode className="h-4 w-4 text-[#185ad8]" aria-hidden="true" />
              <span>Bin Barcode Stickers</span>
            </h1>
            <p className="text-xs text-slate-500 mt-0.5 text-pretty">
              {heading || "Silver Label (100×50 mm). Tap Print on any row for a single sticker."}
              {labels.length > 0 && ` · ${labels.length} bin${labels.length === 1 ? "" : "s"}`}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setReloadKey((k) => k + 1)}
              disabled={loading || !query}
              className="min-h-[40px] gap-1.5 text-xs"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} aria-hidden="true" />
              <span>Reload</span>
            </Button>
            {format === "silver_roll" && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void handleDownloadThermalPdf()}
                disabled={loading || downloadingPdf || labels.length === 0}
                className="min-h-[40px] gap-1.5 text-xs"
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{downloadingPdf ? "Building PDF..." : "100×50 PDF"}</span>
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              onClick={() => printTargets(labels)}
              disabled={loading || labels.length === 0}
              className="min-h-[40px] gap-1.5 bg-slate-900 text-xs text-white hover:bg-slate-800"
            >
              <Printer className="h-4 w-4" aria-hidden="true" />
              <span>Print All {labels.length > 0 ? `(${labels.length})` : ""}</span>
            </Button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close bin label sheet"
              className="min-h-[40px] min-w-[40px] inline-flex items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-700 cursor-pointer"
            >
              <X className="h-5 w-5" aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* Layout Format & Warehouse Selector */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="inline-flex rounded-lg border border-slate-200 bg-slate-100 p-0.5">
            <button
              type="button"
              onClick={() => setFormat("silver_roll")}
              className={`min-h-[34px] rounded-md px-3 text-xs font-semibold transition-colors cursor-pointer ${
                format === "silver_roll"
                  ? "bg-white text-slate-900 shadow-xs"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              Silver Label (100×50 mm · Big Bin Roll)
            </button>
            <button
              type="button"
              onClick={() => setFormat("a4_cards")}
              className={`min-h-[34px] rounded-md px-3 text-xs font-semibold transition-colors cursor-pointer ${
                format === "a4_cards"
                  ? "bg-white text-slate-900 shadow-xs"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              A4 Rack Sheet
            </button>
          </div>

          {(!binIds || binIds.length === 0) && allWarehouses.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {allWarehouses.map((w) => {
                const active = effectiveWarehouseId === w.id;
                return (
                  <button
                    key={w.id}
                    type="button"
                    onClick={() => setPickedWarehouseId(w.id)}
                    className={`min-h-[36px] px-3 rounded-lg text-xs font-semibold transition-colors cursor-pointer ${
                      active
                        ? "bg-slate-900 text-white"
                        : "bg-slate-100 text-slate-700 hover:bg-slate-200"
                    }`}
                  >
                    {w.name}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {format === "silver_roll" && labels.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-blue-200 bg-blue-50/70 px-3 py-2 text-xs text-blue-950">
            <span className="font-semibold">
              Big Bin Sticker Roll · 100×50 mm (1-Up · {labels.length} sticker{labels.length === 1 ? "" : "s"}, 0 waste)
            </span>
            <span className="font-mono text-[11px] font-semibold text-slate-700">
              Select Printer: <strong className="text-slate-950">Silver Label (100x50)</strong> · Margins: None · Scale: 100%
            </span>
          </div>
        )}

        {warning && (
          <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800">
            {warning}
          </div>
        )}

        {error && (
          <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-700">
            {error}
          </div>
        )}

        {loading ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 py-4">
            {Array.from({ length: 4 }).map((_, i) => (
              <div key={i} className="h-24 rounded-xl bg-slate-100 animate-pulse" />
            ))}
          </div>
        ) : labels.length === 0 ? (
          <div className="py-10 text-center text-xs text-slate-500">
            No active bins found for this selection.
          </div>
        ) : format === "silver_roll" ? (
          <div className="space-y-3">
            {labels.map((label) => {
              const vectorUri = svgToDataUri(label.barcodeSvg);
              const imgSrc = vectorUri ?? label.barcode;
              return (
                <div
                  key={label.id}
                  className="mx-auto max-w-[560px] flex items-center gap-2"
                >
                  <div className="flex-1 rounded-xl border border-slate-300 bg-gradient-to-br from-slate-100 via-slate-200/70 to-slate-100 px-3 py-6 grid grid-cols-[1fr_2fr] items-center gap-3 shadow-xs min-w-0">
                    <div className="text-center font-sans text-xl sm:text-2xl font-black tracking-tight text-black truncate">
                      {label.code}
                    </div>
                    <div className="flex items-center justify-center min-w-0 px-1">
                      {imgSrc ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img
                          src={imgSrc}
                          alt={label.barcodeText}
                          className="h-14 w-full object-fill [image-rendering:pixelated]"
                        />
                      ) : (
                        <div className="font-mono text-xs text-slate-500 py-2">{label.barcodeText}</div>
                      )}
                    </div>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => printTargets([label])}
                    aria-label={`Print single ${label.code} sticker`}
                    className="shrink-0 min-h-[44px] px-3 gap-1.5 text-xs font-semibold border-slate-300"
                  >
                    <Printer className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Print</span>
                  </Button>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {labels.map((label) => {
              const vectorUri = svgToDataUri(label.barcodeSvg);
              const imgSrc = vectorUri ?? label.barcode;
              return (
                <div
                  key={label.id}
                  className="rounded-xl border border-slate-300 bg-slate-50/50 p-3 text-center space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500 truncate">
                      {label.warehouseName}
                      {label.floor ? ` · Fl ${label.floor}` : ""}
                      {label.zone ? ` · ${label.zone}` : ""}
                    </p>
                    <button
                      type="button"
                      onClick={() => printTargets([label])}
                      className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2 py-0.5 text-[10px] font-semibold text-slate-800 hover:bg-slate-100 cursor-pointer shrink-0"
                    >
                      <Printer className="h-3 w-3" aria-hidden="true" />
                      <span>Print</span>
                    </button>
                  </div>
                  {imgSrc ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={imgSrc}
                      alt={label.barcodeText}
                      className="mx-auto h-14 max-w-full object-contain bg-white px-2 py-1 rounded border border-slate-200 [image-rendering:pixelated]"
                    />
                  ) : (
                    <div className="font-mono text-xs text-slate-400 py-2">{label.barcodeText}</div>
                  )}
                  <p className="font-mono text-lg font-extrabold tracking-wide text-slate-900">
                    {label.code}
                  </p>
                  <p className="text-xs font-medium text-slate-700">{label.name}</p>
                  <p className="text-[11px] font-semibold text-[#185ad8] pt-1 border-t border-dashed border-slate-200">
                    Rule: {label.ruleSummary}
                  </p>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </dialog>
  );
}

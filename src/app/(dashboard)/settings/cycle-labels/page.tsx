"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ArrowLeft, CheckCircle2, Printer, QrCode, RotateCcw, Save } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { apiTry } from "@/lib/api-client";
import {
  DEFAULT_CYCLE_LABEL_SETTINGS,
  type CycleLabelCopies,
  type CycleLabelFormat,
  type CycleLabelSettings,
} from "@/lib/settings/cycle-labels-types";

export default function CycleLabelSettingsPage() {
  const [settings, setSettings] = useState<CycleLabelSettings>(DEFAULT_CYCLE_LABEL_SETTINGS);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [savedMsg, setSavedMsg] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const { data, error: err } = await apiTry<CycleLabelSettings>("/api/settings/cycle-labels");
      if (cancelled) return;
      if (data) setSettings(data);
      else if (err) setError(err);
      setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  async function handleSave() {
    setSaving(true);
    setError("");
    setSavedMsg("");
    const { data, error: err } = await apiTry<CycleLabelSettings>("/api/settings/cycle-labels", {
      method: "PUT",
      json: settings,
    });
    setSaving(false);
    if (err || !data) {
      setError(err ?? "Could not save cycle label settings");
      return;
    }
    setSettings(data);
    setSavedMsg("Cycle label settings saved for all print sheets.");
    setTimeout(() => setSavedMsg(""), 3000);
  }

  function handleReset() {
    setSettings(DEFAULT_CYCLE_LABEL_SETTINGS);
    setSavedMsg("");
    setError("");
  }

  const previewRowCount =
    settings.copiesPerCycle === 6 ? 3 : settings.copiesPerCycle === 4 ? 2 : 1;

  return (
    <div className="max-w-2xl mx-auto space-y-5 pb-16">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <Link
            href="/settings"
            aria-label="Back to Settings"
            className="h-11 w-11 -ml-2 rounded-lg inline-flex items-center justify-center text-slate-700 hover:bg-slate-100 shrink-0"
          >
            <ArrowLeft className="h-5 w-5" />
          </Link>
          <div className="min-w-0">
            <h1 id="cycle-label-settings-heading" className="text-lg font-bold tracking-tight text-slate-900">
              Cycle &amp; Bin Label Settings
            </h1>
            <p className="text-xs text-slate-500">
              40×30 mm 2-Up silver roll (6 stickers = 3 rows × 2 per cycle, zero waste) + 100×50 mm big roll for Bins.
            </p>
          </div>
        </div>
      </div>

      {error && (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs font-medium text-red-700">
          {error}
        </div>
      )}

      {savedMsg && (
        <div role="status" className="flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-xs font-semibold text-emerald-800">
          <CheckCircle2 className="h-4 w-4 text-emerald-600 shrink-0" />
          <span>{savedMsg}</span>
        </div>
      )}

      {loading ? (
        <div className="space-y-3">
          <div className="h-32 rounded-xl bg-slate-100 animate-pulse" />
          <div className="h-32 rounded-xl bg-slate-100 animate-pulse" />
        </div>
      ) : (
        <form
          aria-labelledby="cycle-label-settings-heading"
          onSubmit={(e) => {
            e.preventDefault();
            void handleSave();
          }}
          className="space-y-5"
        >
          <Card>
            <CardContent className="p-4 space-y-5">
              <fieldset className="space-y-2">
                <legend className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
                  Cycle Label Roll / Print Size
                </legend>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  {(
                    [
                      {
                        value: "roll_40x30_2ac",
                        title: "40×30 mm 2-Up Roll (Active)",
                        desc: "84×30 mm silver polyester · 2 across",
                      },
                      {
                        value: "silver_2up",
                        title: "100×50 mm (2-Up Fallback)",
                        desc: "2 cards side-by-side on 100×50 roll",
                      },
                      {
                        value: "a4_grid",
                        title: "A4 Sheet (3 × 7)",
                        desc: "Standard laser / inkjet printer",
                      },
                    ] as { value: CycleLabelFormat; title: string; desc: string }[]
                  ).map((opt) => {
                    const active = settings.format === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        aria-pressed={active}
                        onClick={() => setSettings((s) => ({ ...s, format: opt.value }))}
                        className={`min-h-[56px] rounded-xl border p-3 text-left transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 ${
                          active
                            ? "border-2 border-slate-900 bg-slate-50"
                            : "border-slate-200 bg-white hover:border-slate-300"
                        }`}
                      >
                        <p className="text-xs font-bold text-slate-900">{opt.title}</p>
                        <p className="text-[11px] text-slate-500 mt-0.5">{opt.desc}</p>
                      </button>
                    );
                  })}
                </div>
              </fieldset>

              <fieldset className="space-y-2">
                <legend className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
                  Stickers Printed Per 1 Cycle (Zero-Waste 2-Up Rows)
                </legend>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {(
                    [
                      {
                        value: 6 as CycleLabelCopies,
                        title: "6× Per Cycle · 3 Rows × 2 (Standard)",
                        desc: "6 identical stickers in 3 full rows — 0 wasted labels",
                      },
                      {
                        value: 4 as CycleLabelCopies,
                        title: "4× Per Cycle · 2 Rows × 2",
                        desc: "4 identical stickers in 2 full rows — 0 wasted labels",
                      },
                      {
                        value: 2 as CycleLabelCopies,
                        title: "2× Per Cycle · 1 Row × 2",
                        desc: "2 identical stickers side-by-side in 1 full row — 0 waste",
                      },
                      {
                        value: 1 as CycleLabelCopies,
                        title: "1× Single Replacement",
                        desc: "Print 2 cycles together to fill both columns of 1 row",
                      },
                    ] as const
                  ).map((opt) => {
                    const active = settings.copiesPerCycle === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        aria-pressed={active}
                        onClick={() => setSettings((s) => ({ ...s, copiesPerCycle: opt.value }))}
                        className={`min-h-[56px] rounded-xl border p-3 text-left transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 ${
                          active
                            ? "border-2 border-slate-900 bg-slate-50"
                            : "border-slate-200 bg-white hover:border-slate-300"
                        }`}
                      >
                        <p className="text-xs font-bold text-slate-900">{opt.title}</p>
                        <p className="text-[11px] text-slate-500 mt-0.5">{opt.desc}</p>
                      </button>
                    );
                  })}
                </div>
              </fieldset>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                <div>
                  <label htmlFor="service-line" className="block text-[11px] font-bold uppercase tracking-wider text-slate-500 mb-1">
                    Service Number Line
                  </label>
                  <input
                    id="service-line"
                    name="serviceLine"
                    type="text"
                    required
                    maxLength={60}
                    value={settings.serviceLine}
                    onChange={(e) => setSettings((s) => ({ ...s, serviceLine: e.target.value }))}
                    className="w-full min-h-[44px] rounded-lg border border-slate-300 bg-white px-3 text-sm font-semibold text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-slate-900"
                  />
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label htmlFor="brand-line-1" className="block text-[11px] font-bold uppercase tracking-wider text-slate-500 mb-1">
                      Caption Under QR
                    </label>
                    <input
                      id="brand-line-1"
                      name="brandLine1"
                      type="text"
                      required
                      maxLength={24}
                      value={settings.brandLine1}
                      onChange={(e) => setSettings((s) => ({ ...s, brandLine1: e.target.value }))}
                      className="w-full min-h-[44px] rounded-lg border border-slate-300 bg-white px-3 text-sm font-semibold text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-slate-900"
                    />
                  </div>
                  <div>
                    <label htmlFor="brand-line-2" className="block text-[11px] font-bold uppercase tracking-wider text-slate-500 mb-1">
                      QR Line 2 (Optional)
                    </label>
                    <input
                      id="brand-line-2"
                      name="brandLine2"
                      type="text"
                      maxLength={24}
                      value={settings.brandLine2}
                      onChange={(e) => setSettings((s) => ({ ...s, brandLine2: e.target.value }))}
                      className="w-full min-h-[44px] rounded-lg border border-slate-300 bg-white px-3 text-sm font-semibold text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-slate-900"
                    />
                  </div>
                </div>
                <div className="sm:col-span-2">
                  <label htmlFor="promo-line" className="block text-[11px] font-bold uppercase tracking-wider text-slate-500 mb-1">
                    Promo Caption (Above Barcode)
                  </label>
                  <input
                    id="promo-line"
                    name="promoLine"
                    type="text"
                    maxLength={80}
                    value={settings.promoLine}
                    onChange={(e) => setSettings((s) => ({ ...s, promoLine: e.target.value }))}
                    className="w-full min-h-[44px] rounded-lg border border-slate-300 bg-white px-3 text-sm font-semibold text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-slate-900"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label htmlFor="qr-target-url" className="block text-[11px] font-bold uppercase tracking-wider text-slate-500 mb-1">
                    Customer QR Website URL (Opens When Customer Scans QR)
                  </label>
                  <input
                    id="qr-target-url"
                    name="qrTargetUrl"
                    type="url"
                    required
                    maxLength={200}
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    value={settings.qrTargetUrl}
                    onChange={(e) => setSettings((s) => ({ ...s, qrTargetUrl: e.target.value }))}
                    className="w-full min-h-[44px] rounded-lg border border-slate-300 bg-white px-3 font-mono text-xs font-semibold text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-slate-900"
                  />
                </div>
              </div>

              <div className="flex items-center gap-2.5 pt-1">
                <input
                  id="show-sku"
                  name="showSku"
                  type="checkbox"
                  checked={settings.showSku}
                  onChange={(e) => setSettings((s) => ({ ...s, showSku: e.target.checked }))}
                  className="h-4 w-4 rounded border-slate-300 accent-slate-900"
                />
                <label htmlFor="show-sku" className="text-xs font-medium text-slate-700 cursor-pointer select-none">
                  Also print <code className="font-mono text-[11px]">SKU:</code> next to <code className="font-mono text-[11px]">SN:</code> (off by default)
                </label>
              </div>
            </CardContent>
          </Card>

          {/* Windows Driver & Zero-Waste Printer Queue Reference */}
          <Card>
            <CardContent className="p-4 space-y-3">
              <div className="flex items-center gap-2">
                <Printer className="h-4 w-4 text-slate-700" />
                <p className="text-xs font-bold uppercase tracking-wider text-slate-700">
                  Windows Printer Queues (TVS LP 46 Neo · Zero Waste)
                </p>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
                <div className="rounded-xl border border-emerald-200 bg-emerald-50/60 p-3 space-y-1">
                  <p className="font-bold text-slate-900">1. Cycle Barcodes (40 × 30 mm · 2-Up)</p>
                  <p className="text-slate-700">
                    Windows Printer: <strong className="font-mono text-slate-950">Cycle Label (40x30)</strong>
                  </p>
                  <p className="text-[11px] text-slate-600">
                    Page: <span className="font-mono">84 × 30 mm</span> · Ribbon: ON · Darkness: 14 · Margins: <strong>None</strong> · Scale: <strong>100%</strong>
                  </p>
                </div>
                <div className="rounded-xl border border-blue-200 bg-blue-50/60 p-3 space-y-1">
                  <p className="font-bold text-slate-900">2. Bin Barcodes (100 × 50 mm · Big 1-Up)</p>
                  <p className="text-slate-700">
                    Windows Printer: <strong className="font-mono text-slate-950">Silver Label (100x50)</strong>
                  </p>
                  <p className="text-[11px] text-slate-600">
                    Page: <span className="font-mono">100 × 50 mm</span> · Ribbon: ON · Darkness: 14 · Margins: <strong>None</strong> · Scale: <strong>100%</strong>
                  </p>
                </div>
              </div>
              <p className="text-[11px] text-slate-500">
                <strong>When swapping rolls (`100×50` ↔ `40×30`):</strong> Slide the green roll guides snugly against the backing paper edges, close the lid, and press <strong>FEED</strong> once so the gap sensor locks onto the new sticker length without wasting labels.
              </p>
            </CardContent>
          </Card>

          {/* Visual Layout Preview */}
          <Card>
            <CardContent className="p-4 space-y-2.5">
              <p className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
                1-Cycle Strip Preview ({settings.copiesPerCycle}× = {previewRowCount} Row{previewRowCount === 1 ? "" : "s"} × 2 Columns)
              </p>
              <div className="space-y-2 max-w-lg">
                {Array.from({ length: previewRowCount }).map((_, rowIdx) => (
                  <div
                    key={rowIdx}
                    className="rounded-xl border border-slate-300 bg-slate-200/70 p-2 grid grid-cols-2 gap-2"
                  >
                    {[0, 1].map((colIdx) => {
                      const sn =
                        settings.copiesPerCycle === 1 && colIdx === 1
                          ? "ECYC-9409-2 (Next Cycle)"
                          : "ECYC-9409-1";
                      return (
                        <div
                          key={colIdx}
                          className="rounded-lg border border-slate-300 bg-white px-2.5 pt-3 pb-2 space-y-1 text-left shadow-xs"
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0 flex-1">
                              <p className="text-xs font-extrabold text-black leading-tight line-clamp-3">
                                Trek Marlin 5 Gen 3 (Red)
                              </p>
                              <p className="text-[10.5px] font-extrabold text-black mt-1 truncate">
                                {settings.serviceLine || "Service: 88920 31492"}
                              </p>
                            </div>
                            <div className="flex flex-col items-center shrink-0">
                              <div className="h-7 w-7 border border-black/40 rounded-[2px] flex items-center justify-center bg-slate-50">
                                <QrCode className="h-5 w-5 text-black" />
                              </div>
                              <span className="text-[8.5px] font-black leading-tight text-center text-black mt-1 whitespace-nowrap">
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
                          {settings.promoLine && (
                            <p className="text-[7.5px] font-extrabold text-black text-center truncate">
                              {settings.promoLine}
                            </p>
                          )}
                          <div className="mx-auto h-5 w-[90%] bg-[repeating-linear-gradient(90deg,#000_0px,#000_2px,#fff_2px,#fff_4px,#000_4px,#000_5px,#fff_5px,#fff_8px)]" />
                          <div
                            className={`flex items-center text-[8.5px] font-bold text-black ${
                              settings.showSku ? "justify-between" : "justify-center"
                            }`}
                          >
                            {settings.showSku && <span>SKU: ECYC-9409</span>}
                            <span>SN: {sn}</span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ))}
              </div>
            </CardContent>
          </Card>

          <div className="flex items-center justify-end gap-2">
            <Button type="button" variant="outline" onClick={handleReset} className="min-h-[44px] gap-1.5 text-xs">
              <RotateCcw className="h-3.5 w-3.5" /> Reset Default
            </Button>
            <Button
              type="submit"
              disabled={saving}
              className="min-h-[44px] gap-1.5 bg-slate-900 hover:bg-slate-800 text-white text-xs"
            >
              <Save className="h-3.5 w-3.5" /> {saving ? "Saving..." : "Save Settings"}
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}

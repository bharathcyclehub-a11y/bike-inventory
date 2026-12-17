"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Camera, Keyboard } from "lucide-react";
import dynamic from "next/dynamic";
import { Input } from "@/components/ui/input";
import { apiTry } from "@/lib/api-client";
import { unlockScanAudio } from "@/lib/scan-sound";

const FastVideoScanner = dynamic(
  () => import("@/components/scanner/fast-video-scanner").then((m) => m.FastVideoScanner),
  { ssr: false }
);

interface UnitSuggestion {
  id: string;
  unitCode: string;
  status: string;
  binCode: string | null;
  sku: string;
  name: string;
}

interface LiveBarcodeCameraProps {
  placeholder: string;
  paused?: boolean;
  busy?: boolean;
  autoStartCamera?: boolean;
  stockCountId?: string;
  onScan: (code: string) => void;
}

/**
 * Mobile PWA continuous barcode camera + hardware barcode-gun / keyboard bar.
 * Powered by FastVideoScanner (Native BarcodeDetector + ZXing-C++ WASM, 1080p autofocus).
 * Uses a 1.4s same-code cooldown so holding the phone over one sticker does not double-fire,
 * while moving to the next box fires immediately.
 */
export function LiveBarcodeCamera({
  placeholder,
  paused = false,
  busy = false,
  autoStartCamera = true,
  stockCountId,
  onScan,
}: LiveBarcodeCameraProps) {
  const lastScanRef = useRef<{ code: string; at: number }>({ code: "", at: 0 });
  const pausedRef = useRef(paused || busy);
  const onScanRef = useRef(onScan);
  const userInitiatedRef = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    pausedRef.current = paused || busy;
    onScanRef.current = onScan;
  });

  const [cameraActive, setCameraActive] = useState(autoStartCamera);
  const [cameraError, setCameraError] = useState("");
  const [showManual, setShowManual] = useState(true);
  const [manualValue, setManualValue] = useState("");
  const [suggestions, setSuggestions] = useState<UnitSuggestion[]>([]);

  useEffect(() => {
    const q = manualValue.trim();
    if (!stockCountId || q.length < 2) {
      setSuggestions([]);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      const { data } = await apiTry<UnitSuggestion[]>(
        `/api/stock-counts/${stockCountId}/scan-item?mode=units&q=${encodeURIComponent(q)}`
      );
      if (!cancelled) {
        setSuggestions(data ?? []);
      }
    }, 150);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [manualValue, stockCountId]);

  const handleDetected = useCallback((decodedText: string) => {
    if (pausedRef.current) return;
    const clean = decodedText.trim();
    if (!clean) return;
    const now = Date.now();
    if (
      lastScanRef.current.code.toUpperCase() === clean.toUpperCase() &&
      now - lastScanRef.current.at < 1400
    ) {
      return;
    }
    lastScanRef.current = { code: clean, at: now };
    onScanRef.current(clean);
  }, []);

  function handleManualSubmit(e: React.FormEvent) {
    e.preventDefault();
    unlockScanAudio();
    const clean = manualValue.trim();
    if (!clean) {
      if (!cameraActive && !busy) {
        userInitiatedRef.current = true;
        setCameraError("");
        setCameraActive(true);
      }
      inputRef.current?.focus({ preventScroll: true });
      return;
    }
    if (busy) return;
    setManualValue("");
    onScan(clean);
    requestAnimationFrame(() => {
      inputRef.current?.focus({ preventScroll: true });
    });
  }

  return (
    <div className="rounded-2xl overflow-hidden border border-slate-800 bg-slate-950 text-white shadow-sm">
      {cameraActive ? (
        <div className="relative">
          <FastVideoScanner
            paused={paused || busy}
            onDetected={handleDetected}
            onClose={() => setCameraActive(false)}
            onError={(msg) => {
              setCameraActive(false);
              if (userInitiatedRef.current) {
                setCameraError(msg);
              }
            }}
          />

          <button
            type="button"
            onClick={() => setShowManual((s) => !s)}
            aria-label="Toggle manual code entry"
            className={`absolute bottom-2.5 right-2.5 min-h-[38px] min-w-[38px] rounded-xl flex items-center justify-center transition-colors cursor-pointer ${
              showManual ? "bg-[#185ad8] text-white" : "bg-black/65 text-white hover:bg-black/80"
            }`}
          >
            <Keyboard className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      ) : (
        <div className="p-3 flex items-center justify-between gap-2 bg-slate-900">
          <div className="min-w-0">
            <p className="text-xs font-bold text-white">Camera Barcode Scanner</p>
            <p className="text-[11px] text-slate-400">
              Open fast camera or use the barcode input below
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              unlockScanAudio();
              userInitiatedRef.current = true;
              setCameraError("");
              setCameraActive(true);
            }}
            className="shrink-0 min-h-[44px] px-3.5 rounded-xl bg-[#185ad8] hover:bg-[#1047b3] text-xs font-semibold text-white inline-flex items-center gap-1.5 cursor-pointer"
          >
            <Camera className="h-4 w-4" aria-hidden="true" />
            <span>Open Camera</span>
          </button>
        </div>
      )}

      {cameraError && (
        <p className="px-3 py-1.5 bg-amber-950/90 text-amber-200 text-[11px] border-t border-amber-800/50">
          {cameraError}
        </p>
      )}

      {showManual && (
        <div className="bg-slate-900 border-t border-slate-800">
          <form
            onSubmit={handleManualSubmit}
            className="p-2.5 flex items-center gap-2"
          >
            <Input
              ref={inputRef}
              value={manualValue}
              onChange={(e) => setManualValue(e.target.value)}
              placeholder={placeholder}
              autoCapitalize="characters"
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              autoFocus
              readOnly={busy}
              className="min-h-[44px] bg-slate-950 border-slate-700 text-white placeholder:text-slate-400 font-mono text-sm"
            />
            <button
              type="submit"
              disabled={busy}
              className="shrink-0 min-h-[44px] px-4 rounded-lg bg-[#185ad8] hover:bg-[#1047b3] disabled:opacity-50 text-xs font-bold text-white cursor-pointer"
            >
              {busy ? "…" : "Scan"}
            </button>
          </form>

          {suggestions.length > 0 && (
            <div className="max-h-56 overflow-y-auto border-t border-slate-800 divide-y divide-slate-800">
              {suggestions.map((u) => (
                <button
                  key={u.id}
                  type="button"
                  onClick={() => {
                    unlockScanAudio();
                    setManualValue("");
                    setSuggestions([]);
                    onScan(u.unitCode);
                  }}
                  className="w-full text-left px-3 py-2.5 hover:bg-slate-800/90 active:bg-slate-700 flex items-center justify-between gap-2 cursor-pointer"
                >
                  <div className="min-w-0">
                    <p className="font-mono text-xs font-bold text-emerald-300 truncate">
                      {u.unitCode}
                      {u.binCode ? (
                        <span className="ml-2 text-[10px] font-sans font-semibold text-slate-400">
                          {u.binCode}
                        </span>
                      ) : null}
                    </p>
                    <p className="text-[11px] text-slate-300 truncate">
                      {u.sku} · {u.name}
                    </p>
                  </div>
                  <span className="shrink-0 rounded-md bg-[#185ad8] px-2 py-1 text-[10px] font-bold text-white">
                    Tap
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

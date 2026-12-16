"use client";

import { useState, useRef, useCallback, useEffect } from "react";
import dynamic from "next/dynamic";
import { ScanBarcode, Camera, X, Loader2 } from "lucide-react";
import { playScanSound, unlockScanAudio } from "@/lib/scan-sound";

const FastVideoScanner = dynamic(
  () => import("@/components/scanner/fast-video-scanner").then((m) => m.FastVideoScanner),
  { ssr: false }
);

interface InlineBarcodeInputProps {
  placeholder?: string;
  label?: string;
  disabled?: boolean;
  loading?: boolean;
  autoFocus?: boolean;
  buttonLabel?: string;
  hideSubmitButton?: boolean;
  /** When true, mounts with the camera barcode scanner already open. */
  autoOpenCamera?: boolean;
  /** When true, clicking the submit button while the input is empty opens the camera scanner instead of being disabled. */
  emptySubmitOpensCamera?: boolean;
  /** Incrementing this counter focuses the input (and opens camera if `openCameraOnTrigger` is true). */
  focusTrigger?: number;
  continuous?: boolean;
  feedback?: "success" | "warning" | "error" | null;
  onScan: (barcode: string) => boolean | "warning" | void | Promise<boolean | "warning" | void>;
}

/**
 * Mobile-first PWA Camera + Handheld Gun Barcode Scanner Bar.
 * Supports USB/Bluetooth keyboard-wedge guns (Enter submits & refocuses), mobile rear camera,
 * 48px-52px thumb targets, and instant colour + audio + haptic scan feedback.
 */
export function InlineBarcodeInput({
  placeholder = "Scan cycle barcode",
  label = "Barcode scanner input",
  disabled = false,
  loading = false,
  autoFocus = false,
  buttonLabel = "Add",
  hideSubmitButton = false,
  autoOpenCamera = false,
  emptySubmitOpensCamera = false,
  focusTrigger,
  continuous = false,
  feedback = null,
  onScan,
}: InlineBarcodeInputProps) {
  const [value, setValue] = useState("");
  const [cameraActive, setCameraActive] = useState(autoOpenCamera);
  const [cameraError, setCameraError] = useState("");
  const [flash, setFlash] = useState<"success" | "warning" | "error" | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const lastScanRef = useRef<{ code: string; at: number } | null>(null);

  useEffect(() => {
    if (focusTrigger && focusTrigger > 0) {
      inputRef.current?.focus();
    }
  }, [focusTrigger]);

  const submitCode = useCallback(
    async (raw: string) => {
      const cleaned = raw.trim();
      if (!cleaned || disabled || loading) return;
      setValue("");
      const outcome = await onScan(cleaned);
      if (outcome === false) {
        setFlash("error");
        playScanSound("error");
      } else if (outcome === "warning") {
        setFlash("warning");
        playScanSound("warning");
      } else {
        setFlash("success");
        playScanSound("success");
      }
      setTimeout(() => setFlash(null), 650);
      requestAnimationFrame(() => {
        inputRef.current?.focus();
      });
    },
    [disabled, loading, onScan]
  );

  const activeTone = feedback ?? flash;
  const ringClass =
    activeTone === "success"
      ? "border-[#059669] bg-[#ECFDF5]/50 ring-2 ring-[#A7F3D0]"
      : activeTone === "warning"
        ? "border-amber-500 bg-amber-50/60 ring-2 ring-amber-200"
        : activeTone === "error"
          ? "border-[#BE123C] bg-[#FFF1F2]/50 ring-2 ring-[#FECDD3]"
          : "border-slate-300 bg-white focus:border-slate-900 focus:ring-1 focus:ring-slate-900";

  return (
    <div className="space-y-2">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          unlockScanAudio();
          if (!value.trim() && emptySubmitOpensCamera && !disabled && !loading) {
            setCameraError("");
            setCameraActive((prev) => !prev);
            return;
          }
          void submitCode(value);
        }}
        className="flex items-center gap-2"
      >
        <div className="relative flex-1 min-w-0">
          <ScanBarcode
            className="absolute left-3.5 top-1/2 -translate-y-1/2 h-[18px] w-[18px] text-slate-400 pointer-events-none"
            aria-hidden="true"
          />
          <input
            ref={inputRef}
            type="text"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            aria-label={label}
            placeholder={placeholder}
            disabled={disabled || loading}
            autoFocus={autoFocus}
            autoCorrect="off"
            autoCapitalize="characters"
            spellCheck={false}
            className={`w-full h-12 sm:h-11 pl-10 pr-3 rounded-lg border font-mono text-sm text-slate-900 placeholder:font-sans placeholder:text-slate-400 focus:outline-none transition-colors disabled:opacity-50 ${ringClass}`}
          />
        </div>
        {!hideSubmitButton && (
          <button
            type="submit"
            disabled={disabled || loading || (!emptySubmitOpensCamera && !value.trim())}
            className="h-12 sm:h-11 px-4 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-sm font-semibold inline-flex items-center justify-center shrink-0 transition-colors disabled:opacity-40 cursor-pointer"
          >
            {loading ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            ) : (
              <span>{buttonLabel}</span>
            )}
          </button>
        )}
        <button
          type="button"
          disabled={disabled || loading}
          aria-label={cameraActive ? "Stop camera scanner" : "Open camera barcode scanner"}
          onClick={() => {
            unlockScanAudio();
            if (cameraActive) {
              setCameraActive(false);
            } else {
              setCameraError("");
              setCameraActive(true);
            }
          }}
          className="h-12 w-12 sm:h-11 sm:w-11 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 inline-flex items-center justify-center shrink-0 transition-colors disabled:opacity-40 cursor-pointer"
        >
          {cameraActive ? (
            <X className="h-5 w-5 text-rose-600" aria-hidden="true" />
          ) : (
            <Camera className="h-5 w-5" aria-hidden="true" />
          )}
        </button>
      </form>

      {cameraError && <p className="text-xs text-amber-700">{cameraError}</p>}

      {cameraActive && (
        <div className="rounded-lg border border-slate-300 bg-slate-950 p-2 overflow-hidden">
          <FastVideoScanner
            minHeight={180}
            onDetected={(decodedText) => {
              const now = Date.now();
              const norm = decodedText.trim().toUpperCase();
              if (
                continuous &&
                lastScanRef.current &&
                lastScanRef.current.code === norm &&
                now - lastScanRef.current.at < 1400
              ) {
                return;
              }
              lastScanRef.current = { code: norm, at: now };
              if (!continuous) {
                setCameraActive(false);
              }
              void submitCode(decodedText);
            }}
            onClose={() => setCameraActive(false)}
            onError={(msg) => {
              setCameraActive(false);
              setCameraError(msg);
            }}
            className="w-full max-w-sm mx-auto rounded"
          />
          <p className="text-[11px] text-slate-300 text-center mt-1.5">
            {continuous
              ? "Continuous scan active — hold next barcode in frame"
              : "Align camera with cycle barcode"}
          </p>
        </div>
      )}
    </div>
  );
}

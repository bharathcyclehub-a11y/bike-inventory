"use client";

import { useState, useRef, useCallback, useEffect, useId } from "react";
import dynamic from "next/dynamic";
import { ScanBarcode, Camera, X, Loader2 } from "lucide-react";
import { playScanSound, unlockScanAudio } from "@/lib/scan-sound";

const FastVideoScanner = dynamic(
  () => import("@/components/scanner/fast-video-scanner").then((m) => m.FastVideoScanner),
  { ssr: false }
);

/**
 * Coordinates mounted `InlineBarcodeInput` instances so ONLY the topmost active scanner
 * (e.g. a modal opened over a background page) owns the rear camera hardware and global
 * keyboard-wedge / Bluetooth scanner-gun key capture. When the modal closes, the underlying
 * page scanner automatically resumes without a tap.
 */
const activeScannerStack: string[] = [];
const scannerStackListeners = new Set<() => void>();

function notifyScannerStack() {
  for (const listener of scannerStackListeners) {
    listener();
  }
}

function pushActiveScanner(id: string) {
  const idx = activeScannerStack.indexOf(id);
  if (idx !== -1) activeScannerStack.splice(idx, 1);
  activeScannerStack.push(id);
  notifyScannerStack();
}

function removeActiveScanner(id: string) {
  const idx = activeScannerStack.indexOf(id);
  if (idx !== -1) {
    activeScannerStack.splice(idx, 1);
    notifyScannerStack();
  }
}

function isEditableElement(el: Element | null): boolean {
  if (!el || !(el instanceof HTMLElement)) return false;
  const tag = el.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (el.isContentEditable) return true;
  return false;
}

interface InlineBarcodeInputProps {
  placeholder?: string;
  label?: string;
  disabled?: boolean;
  loading?: boolean;
  /** Defaults to `true` so hardware/Bluetooth barcode guns and typing work immediately everywhere. */
  autoFocus?: boolean;
  buttonLabel?: string;
  hideSubmitButton?: boolean;
  /** Defaults to `true` so the live camera scanner starts active on every scanning screen. */
  autoOpenCamera?: boolean;
  /** Defaults to `true` so the action button is never dead/disabled when empty — tapping opens/toggles camera. */
  emptySubmitOpensCamera?: boolean;
  /** Incrementing this counter focuses the input and activates the camera scanner. */
  focusTrigger?: number;
  /** Defaults to `true` so the camera scanner stays continuously active across multiple scans. */
  continuous?: boolean;
  feedback?: "success" | "warning" | "error" | null;
  /** Optional listener notified whenever the text field value changes (e.g. for modals with a separate confirm button). */
  onInputChange?: (value: string) => void;
  onScan: (barcode: string) => boolean | "warning" | void | Promise<boolean | "warning" | void>;
}

/**
 * Always-Active Mobile-First PWA Camera + Handheld Gun Barcode Scanner Bar.
 * - Keeps input focused across scans (`readOnly` while loading so browser focus never drops).
 * - Captures global Bluetooth/USB-OTG scanner-gun bursts whenever no other form input is focused.
 * - Keeps camera continuously active (`autoOpenCamera` + `continuous` enabled by default) and
 *   automatically yields/resumes when a modal scanner mounts on top.
 */
export function InlineBarcodeInput({
  placeholder = "Scan cycle barcode",
  label = "Barcode scanner input",
  disabled = false,
  loading = false,
  autoFocus = true,
  buttonLabel = "Scan",
  hideSubmitButton = false,
  autoOpenCamera = true,
  emptySubmitOpensCamera = true,
  focusTrigger,
  continuous = true,
  feedback = null,
  onInputChange,
  onScan,
}: InlineBarcodeInputProps) {
  const scannerId = useId();
  const [value, setValue] = useState("");
  const [cameraActive, setCameraActive] = useState(autoOpenCamera);
  const [cameraError, setCameraError] = useState("");
  const [flash, setFlash] = useState<"success" | "warning" | "error" | null>(null);
  const [isTopScanner, setIsTopScanner] = useState(true);

  const inputRef = useRef<HTMLInputElement>(null);
  const valueRef = useRef(value);
  const loadingRef = useRef(loading);
  const disabledRef = useRef(disabled);
  const onInputChangeRef = useRef(onInputChange);
  const userInitiatedCameraRef = useRef(false);
  const lastScanRef = useRef<{ code: string; at: number } | null>(null);

  useEffect(() => {
    valueRef.current = value;
    loadingRef.current = loading;
    disabledRef.current = disabled;
    onInputChangeRef.current = onInputChange;
  });

  // Register in topmost active scanner stack whenever mounted & not disabled
  useEffect(() => {
    if (disabled) {
      removeActiveScanner(scannerId);
      return;
    }
    const syncTop = () => {
      const topId = activeScannerStack[activeScannerStack.length - 1];
      setIsTopScanner(!topId || topId === scannerId);
    };
    scannerStackListeners.add(syncTop);
    pushActiveScanner(scannerId);
    syncTop();

    return () => {
      scannerStackListeners.delete(syncTop);
      removeActiveScanner(scannerId);
    };
  }, [scannerId, disabled]);

  // Keep input focused when becoming the topmost active scanner or after an async scan finishes
  useEffect(() => {
    if (!autoFocus || disabled || loading || !isTopScanner) return;
    const active = typeof document !== "undefined" ? document.activeElement : null;
    if (active && active !== inputRef.current && isEditableElement(active)) return;
    const raf = requestAnimationFrame(() => {
      inputRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(raf);
  }, [autoFocus, disabled, loading, isTopScanner]);

  useEffect(() => {
    if (focusTrigger && focusTrigger > 0 && !disabled) {
      userInitiatedCameraRef.current = false;
      setCameraError("");
      setCameraActive(true);
      inputRef.current?.focus();
    }
  }, [focusTrigger, disabled]);

  const submitCode = useCallback(
    async (raw: string) => {
      const cleaned = raw.trim();
      if (!cleaned || disabled || loading) return;
      setValue("");
      valueRef.current = "";
      onInputChangeRef.current?.("");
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
        const active = typeof document !== "undefined" ? document.activeElement : null;
        if (!active || active === inputRef.current || !isEditableElement(active)) {
          inputRef.current?.focus({ preventScroll: true });
        }
      });
    },
    [disabled, loading, onScan]
  );

  // Always-listening global scanner-gun / keyboard capture when no other input has focus
  useEffect(() => {
    if (disabled || !isTopScanner) return;

    function handleGlobalKeyDown(e: KeyboardEvent) {
      if (disabledRef.current || loadingRef.current) return;
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;

      const target = (e.target as Element | null) ?? document.activeElement;
      if (target === inputRef.current || isEditableElement(target)) return;

      if (e.key === "Enter") {
        if (valueRef.current.trim()) {
          e.preventDefault();
          unlockScanAudio();
          void submitCode(valueRef.current);
        }
        return;
      }

      if (e.key === "Backspace" && valueRef.current.length > 0) {
        e.preventDefault();
        const next = valueRef.current.slice(0, -1);
        valueRef.current = next;
        setValue(next);
        onInputChangeRef.current?.(next);
        inputRef.current?.focus({ preventScroll: true });
        return;
      }

      if (e.key.length === 1 && e.key !== " ") {
        e.preventDefault();
        const next = valueRef.current + e.key;
        valueRef.current = next;
        setValue(next);
        onInputChangeRef.current?.(next);
        inputRef.current?.focus({ preventScroll: true });
      }
    }

    window.addEventListener("keydown", handleGlobalKeyDown);
    return () => window.removeEventListener("keydown", handleGlobalKeyDown);
  }, [disabled, isTopScanner, submitCode]);

  const showLiveCamera = cameraActive && isTopScanner && !disabled;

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
            userInitiatedCameraRef.current = true;
            setCameraError("");
            setCameraActive((prev) => !prev);
            inputRef.current?.focus({ preventScroll: true });
            return;
          }
          void submitCode(value);
        }}
        className="flex items-center gap-2"
      >
        <div className="relative flex-1 min-w-0">
          <ScanBarcode
            className="absolute left-3.5 top-1/2 -translate-y-1/2 h-[18px] w-[18px] text-emerald-600 pointer-events-none"
            aria-hidden="true"
          />
          <input
            ref={inputRef}
            type="text"
            value={value}
            onChange={(e) => {
              valueRef.current = e.target.value;
              setValue(e.target.value);
              onInputChange?.(e.target.value);
            }}
            aria-label={label}
            placeholder={placeholder}
            disabled={disabled}
            readOnly={loading}
            autoFocus={autoFocus}
            autoCorrect="off"
            autoCapitalize="characters"
            spellCheck={false}
            className={`w-full h-12 sm:h-11 pl-10 pr-3 rounded-lg border font-mono text-sm text-slate-900 placeholder:font-sans placeholder:text-slate-400 focus:outline-none transition-colors disabled:opacity-50 ${
              loading ? "opacity-75" : ""
            } ${ringClass}`}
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
          aria-label={showLiveCamera ? "Stop camera scanner" : "Open camera barcode scanner"}
          onClick={() => {
            unlockScanAudio();
            if (cameraActive) {
              setCameraActive(false);
            } else {
              userInitiatedCameraRef.current = true;
              setCameraError("");
              setCameraActive(true);
            }
            inputRef.current?.focus({ preventScroll: true });
          }}
          className={`h-12 w-12 sm:h-11 sm:w-11 rounded-lg border inline-flex items-center justify-center shrink-0 transition-colors disabled:opacity-40 cursor-pointer ${
            showLiveCamera
              ? "border-emerald-600 bg-emerald-50 text-emerald-700"
              : "border-slate-300 bg-white hover:bg-slate-50 text-slate-700"
          }`}
        >
          {showLiveCamera ? (
            <X className="h-5 w-5 text-rose-600" aria-hidden="true" />
          ) : (
            <Camera className="h-5 w-5" aria-hidden="true" />
          )}
        </button>
      </form>

      {cameraError && <p className="text-xs text-amber-700">{cameraError}</p>}

      {showLiveCamera && (
        <div className="rounded-lg border border-slate-300 bg-slate-950 p-2 overflow-hidden">
          <FastVideoScanner
            minHeight={180}
            paused={loading}
            onDetected={(decodedText) => {
              const now = Date.now();
              const norm = decodedText.trim().toUpperCase();
              if (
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
              if (userInitiatedCameraRef.current) {
                setCameraError(msg);
              }
            }}
            className="w-full max-w-sm mx-auto rounded"
          />
          <p className="text-[11px] text-slate-300 text-center mt-1.5">
            Scanner active — hold barcode in frame or use scanner gun
          </p>
        </div>
      )}
    </div>
  );
}

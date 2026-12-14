"use client";

import { useEffect, useRef, useState } from "react";
import { Flashlight, X, ZoomIn } from "lucide-react";
import { createLogger } from "@/lib/logger";

const log = createLogger("scanner:fast-video");

const ONE_D_FORMATS = [
  "code_128",
  "code_93",
  "ean_13",
  "ean_8",
  "code_39",
  "upc_a",
  "upc_e",
  "itf",
  "codabar",
] as const;
const TARGET_FORMATS = [...ONE_D_FORMATS, "qr_code"] as const;

interface FastVideoScannerProps {
  /** Called whenever a barcode is decoded (caller decides cooldown / stop). */
  onDetected: (code: string) => void;
  /** When true, video stays live so resume is instant without re-opening camera, but decoding skips. */
  paused?: boolean;
  /** Called if camera permission/hardware fails. */
  onError?: (message: string) => void;
  /** Called when user taps the Close (X) button inside the viewfinder. */
  onClose?: () => void;
  /** Minimum height of the viewfinder box in px (default 210). */
  minHeight?: number;
  className?: string;
}

interface DetectedBarcodeLike {
  rawValue?: string;
  format?: string;
}

interface DetectorLike {
  detect: (source: ImageBitmapSource) => Promise<DetectedBarcodeLike[]>;
}

type ExtendedCapabilities = MediaTrackCapabilities & {
  torch?: boolean;
  zoom?: { min: number; max: number; step?: number };
  focusMode?: string[];
};

let localWasmConfigured = false;

/**
 * Picks an operational barcode from a list of detections, ignoring customer store URLs
 * (e.g. the "Free Gift" QR code on cycle labels) and preferring 1D barcodes over QRs.
 */
function pickBestOperationalCode(results: DetectedBarcodeLike[]): string | null {
  const valid = results.filter((r) => {
    const val = typeof r.rawValue === "string" ? r.rawValue.trim() : "";
    if (!val) return false;
    if (/^https?:\/\//i.test(val) || /bharathcyclehub\.store/i.test(val)) return false;
    return true;
  });
  if (valid.length === 0) return null;
  const oneD = valid.find((r) => (r.format ?? "").toLowerCase() !== "qr_code");
  return (oneD?.rawValue ?? valid[0]?.rawValue)?.trim() || null;
}

async function createNativeDetector(): Promise<DetectorLike | null> {
  const NativeBD = (
    globalThis as unknown as {
      BarcodeDetector?: {
        new (opts?: { formats?: string[] }): DetectorLike;
        getSupportedFormats?: () => Promise<string[]>;
      };
    }
  ).BarcodeDetector;

  if (!NativeBD) return null;
  try {
    const supported = NativeBD.getSupportedFormats
      ? await NativeBD.getSupportedFormats()
      : ["code_128"];
    if (!supported.includes("code_128")) return null;
    const filtered = TARGET_FORMATS.filter((f) => supported.includes(f));
    return new NativeBD({
      formats: filtered.length ? [...filtered] : ["code_128"],
    });
  } catch (err) {
    log.debug("native BarcodeDetector unavailable", {
      message: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

async function createWasmDetector(): Promise<DetectorLike | null> {
  try {
    const ponyfill = await import("barcode-detector/ponyfill");
    if (!localWasmConfigured && typeof ponyfill.setZXingModuleOverrides === "function") {
      localWasmConfigured = true;
      ponyfill.setZXingModuleOverrides({
        locateFile: (file: string, prefix: string) => {
          if (file.endsWith(".wasm")) return `/wasm/${file}`;
          return `${prefix}${file}`;
        },
      });
    }

    return new ponyfill.BarcodeDetector({
      formats: [...TARGET_FORMATS],
    });
  } catch (err) {
    log.warn("ZXing WASM detector failed to initialize", {
      message: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * High-speed rear-camera barcode viewfinder built on Native BarcodeDetector + ZXing-C++ WASM.
 * Uses 1080p stream + continuous autofocus + 2x zoom + central ROI cropping for sub-2s reads.
 */
export function FastVideoScanner({
  onDetected,
  paused = false,
  onError,
  onClose,
  minHeight = 210,
  className = "",
}: FastVideoScannerProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const trackRef = useRef<MediaStreamTrack | null>(null);
  const pausedRef = useRef(paused);
  const onDetectedRef = useRef(onDetected);
  const onErrorRef = useRef(onError);

  useEffect(() => {
    pausedRef.current = paused;
    onDetectedRef.current = onDetected;
    onErrorRef.current = onError;
  });

  const [engineLabel, setEngineLabel] = useState<"hybrid" | "native" | "wasm" | null>(null);
  const [torchSupported, setTorchSupported] = useState(false);
  const [torchOn, setTorchOn] = useState(false);
  const [zoomRange, setZoomRange] = useState<{ min: number; max: number } | null>(null);
  const [zoomed, setZoomed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let stream: MediaStream | null = null;
    let timerId: number | null = null;

    async function start() {
      try {
        if (!navigator.mediaDevices?.getUserMedia) {
          throw new Error("Camera API unavailable on this connection (HTTPS required)");
        }

        const nativePromise = createNativeDetector();
        const wasmPromise = createWasmDetector();

        const [mediaStream, nativeDetector] = await Promise.all([
          navigator.mediaDevices.getUserMedia({
            audio: false,
            video: {
              facingMode: { ideal: "environment" },
              width: { ideal: 1920, min: 1280 },
              height: { ideal: 1080, min: 720 },
            },
          }),
          nativePromise,
        ]);

        if (cancelled) {
          mediaStream.getTracks().forEach((t) => t.stop());
          return;
        }

        stream = mediaStream;
        let wasmDetector: DetectorLike | null = null;

        if (nativeDetector) {
          setEngineLabel("native");
        }
        void wasmPromise.then((wd) => {
          if (cancelled || !wd) return;
          wasmDetector = wd;
          setEngineLabel(nativeDetector ? "hybrid" : "wasm");
        });

        const initialWasm = nativeDetector ? null : await wasmPromise;
        if (cancelled) {
          mediaStream.getTracks().forEach((t) => t.stop());
          return;
        }
        if (initialWasm) {
          wasmDetector = initialWasm;
          setEngineLabel("wasm");
        }
        if (!nativeDetector && !wasmDetector) {
          throw new Error("Barcode scanner engine failed to load");
        }

        const video = videoRef.current;
        if (!video) return;

        video.srcObject = mediaStream;
        await video.play();

        const track = mediaStream.getVideoTracks()[0] ?? null;
        trackRef.current = track;
        if (track) {
          const caps = (track.getCapabilities?.() ?? {}) as ExtendedCapabilities;
          if (caps.torch) setTorchSupported(true);
          if (caps.zoom && caps.zoom.max > caps.zoom.min) {
            setZoomRange({ min: caps.zoom.min, max: caps.zoom.max });
            // Auto-zoom to ~1.8x so small 40×30 thermal stickers fill the frame at comfortable focus distance
            if (caps.zoom.max >= 1.5) {
              const initialZoom = Math.min(caps.zoom.max, Math.max(caps.zoom.min, 1.8));
              try {
                await track.applyConstraints({
                  advanced: [{ zoom: initialZoom } as MediaTrackConstraintSet],
                });
                if (!cancelled) setZoomed(true);
              } catch {
                // ignore if initial zoom rejected
              }
            }
          }
          // Enable continuous autofocus so dense Code 128 bars snap into sharp focus
          if (Array.isArray(caps.focusMode) && caps.focusMode.includes("continuous")) {
            try {
              await track.applyConstraints({
                advanced: [{ focusMode: "continuous" } as MediaTrackConstraintSet],
              });
            } catch {
              // ignore if camera denies continuous focus constraint
            }
          }
        }

        // Offscreen canvas for ZXing-C++ WASM ROI cropping & contrast-boosted halftone recovery
        const canvas = document.createElement("canvas");
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        let frameCount = 0;

        const scanTick = async () => {
          if (cancelled) return;
          const vid = videoRef.current;
          if (!vid || pausedRef.current || vid.readyState < 2 || vid.videoWidth === 0) {
            timerId = window.setTimeout(scanTick, 80);
            return;
          }

          try {
            let detectedCode: string | null = null;

            // Pass A: ZXing-C++ WASM on full-resolution center ROI (NO 960px downscaling!)
            if (wasmDetector && ctx && !pausedRef.current) {
              frameCount += 1;
              const mod = frameCount % 4;
              const fullFrame = mod === 3;
              const contrastBoost = mod === 1;
              const vw = vid.videoWidth;
              const vh = vid.videoHeight;
              const sx = fullFrame ? 0 : Math.round(vw * 0.05);
              const sy = fullFrame ? 0 : Math.round(vh * 0.12);
              const sw = fullFrame ? vw : Math.round(vw * 0.9);
              const sh = fullFrame ? vh : Math.round(vh * 0.76);

              // Preserve full native camera horizontal resolution so 1D Code-128 bars stay >= 2px wide
              const targetW = sw;
              const targetH = sh;
              if (canvas.width !== targetW || canvas.height !== targetH) {
                canvas.width = targetW;
                canvas.height = targetH;
              }
              ctx.filter = contrastBoost ? "grayscale(1) contrast(1.45) brightness(1.05)" : "none";
              ctx.drawImage(vid, sx, sy, sw, sh, 0, 0, targetW, targetH);
              ctx.filter = "none";

              try {
                const wasmResults = await wasmDetector.detect(canvas);
                detectedCode = pickBestOperationalCode(wasmResults);
              } catch (err) {
                log.debug("wasm scan frame skipped", {
                  message: err instanceof Error ? err.message : String(err),
                });
              }
            }

            // Pass B: Native BarcodeDetector (runs on every tick if WASM isn't ready, or every 2nd frame in hybrid)
            if (!detectedCode && nativeDetector && (!wasmDetector || frameCount % 2 === 0)) {
              try {
                const nativeResults = await nativeDetector.detect(vid);
                detectedCode = pickBestOperationalCode(nativeResults);
              } catch (err) {
                log.debug("native scan frame skipped", {
                  message: err instanceof Error ? err.message : String(err),
                });
              }
            }

            if (detectedCode && !pausedRef.current) {
              onDetectedRef.current(detectedCode);
            }
          } catch (err) {
            log.debug("scan frame skipped", {
              message: err instanceof Error ? err.message : String(err),
            });
          }

          if (!cancelled) {
            timerId = window.setTimeout(scanTick, wasmDetector ? 65 : 45);
          }
        };

        timerId = window.setTimeout(scanTick, 50);
      } catch (err) {
        if (cancelled) return;
        const msg = err instanceof Error ? err.message : String(err);
        log.warn("fast camera start failed", { message: msg });
        onErrorRef.current?.(
          msg.includes("HTTPS required")
            ? msg
            : msg.includes("NotAllowed") || msg.includes("Permission")
              ? "Camera permission denied — allow camera access or use manual entry."
              : "Camera unavailable — use manual entry or a handheld barcode gun."
        );
      }
    }

    void start();

    return () => {
      cancelled = true;
      if (timerId !== null) clearTimeout(timerId);
      trackRef.current = null;
      if (stream) {
        stream.getTracks().forEach((t) => t.stop());
      }
    };
  }, []);

  async function toggleTorch() {
    const track = trackRef.current;
    if (!track) return;
    try {
      const next = !torchOn;
      await track.applyConstraints({
        advanced: [{ torch: next } as MediaTrackConstraintSet],
      });
      setTorchOn(next);
    } catch {
      // ignore on devices that reject torch
    }
  }

  async function toggleZoom() {
    const track = trackRef.current;
    if (!track || !zoomRange) return;
    try {
      const nextZoomed = !zoomed;
      const target = nextZoomed
        ? Math.min(zoomRange.max, Math.max(zoomRange.min, 2))
        : zoomRange.min;
      await track.applyConstraints({
        advanced: [{ zoom: target } as MediaTrackConstraintSet],
      });
      setZoomed(nextZoomed);
    } catch {
      // ignore if zoom unsupported
    }
  }

  async function triggerRefocus() {
    const track = trackRef.current;
    if (!track) return;
    const caps = (track.getCapabilities?.() ?? {}) as ExtendedCapabilities;
    if (!Array.isArray(caps.focusMode)) return;
    try {
      if (caps.focusMode.includes("single-shot")) {
        await track.applyConstraints({
          advanced: [{ focusMode: "single-shot" } as MediaTrackConstraintSet],
        });
      }
      if (caps.focusMode.includes("continuous")) {
        setTimeout(() => {
          void track.applyConstraints({
            advanced: [{ focusMode: "continuous" } as MediaTrackConstraintSet],
          });
        }, 250);
      }
    } catch {
      // ignore
    }
  }

  return (
    <div className={`relative overflow-hidden bg-black ${className}`}>
      <video
        ref={videoRef}
        playsInline
        muted
        autoPlay
        onClick={() => void triggerRefocus()}
        style={{ minHeight }}
        className="w-full max-h-[300px] object-cover block"
      />

      {/* Center aim guide & laser */}
      <div className="pointer-events-none absolute inset-x-7 inset-y-8 rounded-xl border border-white/35" />
      <div className="pointer-events-none absolute inset-x-9 top-1/2 -translate-y-1/2 h-0.5 bg-emerald-400/90 shadow-[0_0_10px_#34d399]" />

      {engineLabel && (
        <span className="pointer-events-none absolute top-2.5 left-2.5 rounded-md bg-black/60 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-emerald-300 backdrop-blur-xs">
          {engineLabel === "hybrid"
            ? "Fast Hybrid Scan"
            : engineLabel === "native"
              ? "Fast Native Scan"
              : "Fast WASM Scan"}
        </span>
      )}

      <div className="absolute top-2.5 right-2.5 flex items-center gap-1.5">
        {zoomRange && (
          <button
            type="button"
            onClick={() => void toggleZoom()}
            aria-label={zoomed ? "Reset zoom to 1x" : "Zoom in 2x"}
            className={`min-h-[38px] px-2.5 rounded-xl flex items-center gap-1 text-xs font-bold transition-colors cursor-pointer ${
              zoomed ? "bg-blue-500 text-white" : "bg-black/65 text-white hover:bg-black/80"
            }`}
          >
            <ZoomIn className="h-3.5 w-3.5" />
            <span>{zoomed ? "2×" : "1×"}</span>
          </button>
        )}
        {torchSupported && (
          <button
            type="button"
            onClick={() => void toggleTorch()}
            aria-label={torchOn ? "Turn off flashlight" : "Turn on flashlight"}
            className={`min-h-[38px] min-w-[38px] rounded-xl flex items-center justify-center transition-colors cursor-pointer ${
              torchOn ? "bg-amber-400 text-slate-950" : "bg-black/65 text-white hover:bg-black/80"
            }`}
          >
            <Flashlight className="h-4 w-4" />
          </button>
        )}
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            aria-label="Close camera"
            className="min-h-[38px] min-w-[38px] rounded-xl bg-black/65 text-white hover:bg-black/80 flex items-center justify-center cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        )}
      </div>
    </div>
  );
}

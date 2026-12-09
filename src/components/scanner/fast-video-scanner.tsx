"use client";

import { useEffect, useRef, useState } from "react";
import { Flashlight, X, ZoomIn } from "lucide-react";
import { createLogger } from "@/lib/logger";

const log = createLogger("scanner:fast-video");

const TARGET_FORMATS = ["code_128", "qr_code", "ean_13", "code_39"] as const;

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

async function createFastDetector(): Promise<{
  detector: DetectorLike;
  engine: "native" | "wasm";
}> {
  // 1. Prefer native browser BarcodeDetector when it supports Code 128 + QR (Android Chrome/Edge = <25ms)
  const NativeBD = (
    globalThis as unknown as {
      BarcodeDetector?: {
        new (opts?: { formats?: string[] }): DetectorLike;
        getSupportedFormats?: () => Promise<string[]>;
      };
    }
  ).BarcodeDetector;

  if (NativeBD) {
    try {
      const supported = NativeBD.getSupportedFormats
        ? await NativeBD.getSupportedFormats()
        : ["code_128", "qr_code"];
      if (supported.includes("code_128") && supported.includes("qr_code")) {
        const filtered = TARGET_FORMATS.filter((f) => supported.includes(f));
        return {
          detector: new NativeBD({ formats: filtered.length ? [...filtered] : ["code_128", "qr_code"] }),
          engine: "native",
        };
      }
    } catch (err) {
      log.debug("native BarcodeDetector check failed, using WASM fallback", {
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 2. Fallback: Sec-ant/barcode-detector (ZXing-C++ WebAssembly) with local /wasm/ asset for instant offline load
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

  return {
    detector: new ponyfill.BarcodeDetector({
      formats: [...TARGET_FORMATS],
    }),
    engine: "wasm",
  };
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

  const [engineLabel, setEngineLabel] = useState<"native" | "wasm" | null>(null);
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

        const [mediaStream, { detector, engine }] = await Promise.all([
          navigator.mediaDevices.getUserMedia({
            audio: false,
            video: {
              facingMode: { ideal: "environment" },
              width: { ideal: 1920, min: 1280 },
              height: { ideal: 1080, min: 720 },
            },
          }),
          createFastDetector(),
        ]);

        if (cancelled) {
          mediaStream.getTracks().forEach((t) => t.stop());
          return;
        }

        stream = mediaStream;
        setEngineLabel(engine);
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

        // Offscreen canvas for WASM ROI cropping (max 960px wide -> <30ms decode)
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
            let results: DetectedBarcodeLike[] = [];
            if (engine === "native") {
              results = await detector.detect(vid);
            } else if (ctx) {
              frameCount += 1;
              const vw = vid.videoWidth;
              const vh = vid.videoHeight;
              // Alternate center strip crop (3 of 4 frames) and full frame (1 of 4 frames)
              const fullFrame = frameCount % 4 === 0;
              const sx = fullFrame ? 0 : Math.round(vw * 0.08);
              const sy = fullFrame ? 0 : Math.round(vh * 0.22);
              const sw = fullFrame ? vw : Math.round(vw * 0.84);
              const sh = fullFrame ? vh : Math.round(vh * 0.56);

              const targetW = Math.min(960, sw);
              const targetH = Math.max(120, Math.round((sh / sw) * targetW));
              if (canvas.width !== targetW || canvas.height !== targetH) {
                canvas.width = targetW;
                canvas.height = targetH;
              }
              ctx.drawImage(vid, sx, sy, sw, sh, 0, 0, targetW, targetH);
              results = await detector.detect(canvas);
            }

            const first = results.find((r) => typeof r.rawValue === "string" && r.rawValue.trim().length > 0);
            if (first?.rawValue && !pausedRef.current) {
              onDetectedRef.current(first.rawValue.trim());
            }
          } catch (err) {
            log.debug("scan frame skipped", {
              message: err instanceof Error ? err.message : String(err),
            });
          }

          if (!cancelled) {
            timerId = window.setTimeout(scanTick, engine === "native" ? 45 : 70);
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
        className="w-full max-h-[260px] object-cover block"
      />

      {/* Center aim guide & laser */}
      <div className="pointer-events-none absolute inset-x-7 inset-y-8 rounded-xl border border-white/35" />
      <div className="pointer-events-none absolute inset-x-9 top-1/2 -translate-y-1/2 h-0.5 bg-emerald-400/90 shadow-[0_0_10px_#34d399]" />

      {engineLabel && (
        <span className="pointer-events-none absolute top-2.5 left-2.5 rounded-md bg-black/60 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-emerald-300 backdrop-blur-xs">
          {engineLabel === "native" ? "Fast Native Scan" : "Fast WASM Scan"}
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

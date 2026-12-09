"use client";

export type ScanSoundTone = "success" | "warning" | "error";

type AudioContextCtor = typeof AudioContext;

let sharedCtx: AudioContext | null = null;
let unlocked = false;
let listenersAttached = false;

function getAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  if (sharedCtx) return sharedCtx;
  const w = window as Window & { webkitAudioContext?: AudioContextCtor };
  const Ctor = window.AudioContext || w.webkitAudioContext;
  if (!Ctor) return null;
  try {
    sharedCtx = new Ctor();
    return sharedCtx;
  } catch {
    return null;
  }
}

/**
 * Unlocks Web Audio on iOS Safari & Android Chrome inside a user gesture (tap / click / key)
 * so subsequent async camera-frame barcode detections can play audio immediately.
 */
export function unlockScanAudio(): void {
  const ctx = getAudioContext();
  if (!ctx) return;
  try {
    if (ctx.state === "suspended") {
      void ctx.resume();
    }
    if (!unlocked) {
      const buffer = ctx.createBuffer(1, 1, 22050);
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);
      source.start(0);
      unlocked = true;
    }
  } catch {
    // Never block UI if audio hardware is unavailable or muted
  }
}

function attachGlobalUnlockListeners(): void {
  if (typeof window === "undefined" || listenersAttached) return;
  listenersAttached = true;
  const handler = () => {
    unlockScanAudio();
    if (sharedCtx && sharedCtx.state === "running") {
      window.removeEventListener("pointerdown", handler, true);
      window.removeEventListener("touchstart", handler, true);
      window.removeEventListener("keydown", handler, true);
    }
  };
  window.addEventListener("pointerdown", handler, { capture: true, passive: true });
  window.addEventListener("touchstart", handler, { capture: true, passive: true });
  window.addEventListener("keydown", handler, { capture: true, passive: true });
}

attachGlobalUnlockListeners();

function triggerHaptic(pattern: number | number[]): void {
  if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
    try {
      navigator.vibrate(pattern);
    } catch {
      // Ignore on unsupported devices (e.g. iOS)
    }
  }
}

function scheduleTone(
  ctx: AudioContext,
  freq: number,
  startAt: number,
  durationSec: number,
  type: OscillatorType,
  peakGain: number
): void {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, startAt);

  gain.gain.setValueAtTime(0.0001, startAt);
  gain.gain.linearRampToValueAtTime(peakGain, startAt + 0.005);
  gain.gain.exponentialRampToValueAtTime(0.0001, startAt + durationSec);

  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(startAt);
  osc.stop(startAt + durationSec + 0.01);
}

/**
 * Plays zero-latency warehouse barcode scanner audio + haptic feedback:
 * - `success`: crisp high laser-scanner beep (1900 Hz, 90 ms)
 * - `warning`: quick double pip for duplicate / already-scanned stickers (980 Hz × 2)
 * - `error`: distinct low two-tone buzz for wrong-bin / unknown / invalid barcode (340 → 230 Hz)
 */
export function playScanSound(tone: ScanSoundTone = "success"): void {
  attachGlobalUnlockListeners();

  if (tone === "success") {
    triggerHaptic(25);
  } else if (tone === "warning") {
    triggerHaptic([35, 30, 35]);
  } else {
    triggerHaptic([60, 40, 60]);
  }

  const ctx = getAudioContext();
  if (!ctx) return;

  try {
    if (ctx.state === "suspended") {
      void ctx.resume();
    }
    const now = ctx.currentTime;

    if (tone === "success") {
      scheduleTone(ctx, 1900, now, 0.09, "sine", 0.26);
    } else if (tone === "warning") {
      scheduleTone(ctx, 980, now, 0.06, "sine", 0.22);
      scheduleTone(ctx, 980, now + 0.1, 0.06, "sine", 0.22);
    } else {
      scheduleTone(ctx, 340, now, 0.11, "triangle", 0.28);
      scheduleTone(ctx, 230, now + 0.12, 0.15, "triangle", 0.28);
    }
  } catch {
    // Ignore audio playback errors so scanning never fails
  }
}

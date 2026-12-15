"use client";

import { createLogger } from "@/lib/logger";
import type { CycleLabelSettings } from "@/lib/settings/cycle-labels-types";

const log = createLogger("barcode:tspl-usb-otg");

export interface TsplLabelInput {
  unitCode: string;
  title: string;
  sku: string;
  qrUrl: string;
}

interface UsbEndpointLike {
  endpointNumber: number;
  direction: "in" | "out";
  type: "bulk" | "interrupt" | "isochronous";
}

interface UsbAlternateLike {
  interfaceClass: number;
  endpoints: UsbEndpointLike[];
}

interface UsbInterfaceLike {
  interfaceNumber: number;
  alternate: UsbAlternateLike;
  alternates: UsbAlternateLike[];
}

interface UsbDeviceLike {
  productName?: string;
  manufacturerName?: string;
  opened: boolean;
  configuration: { configurationValue: number; interfaces: UsbInterfaceLike[] } | null;
  open: () => Promise<void>;
  close: () => Promise<void>;
  selectConfiguration: (configurationValue: number) => Promise<void>;
  claimInterface: (interfaceNumber: number) => Promise<void>;
  releaseInterface: (interfaceNumber: number) => Promise<void>;
  transferOut: (endpointNumber: number, data: BufferSource) => Promise<{ status: string }>;
}

interface UsbNavigatorLike {
  usb?: {
    requestDevice: (opts: { filters: Array<{ classCode?: number }> }) => Promise<UsbDeviceLike>;
  };
}

export function isWebUsbSupported(): boolean {
  if (typeof navigator === "undefined") return false;
  return Boolean((navigator as unknown as UsbNavigatorLike).usb);
}

function escapeTsplText(val: string): string {
  return val.replace(/"/g, "'").replace(/[\r\n]+/g, " ").trim();
}

function wrapTitle(text: string, maxCharsPerLine = 17, maxLines = 2): string[] {
  const words = escapeTsplText(text).split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = "";
  for (const w of words) {
    const next = current ? `${current} ${w}` : w;
    if (next.length <= maxCharsPerLine) {
      current = next;
    } else {
      if (current) lines.push(current);
      current = w.slice(0, maxCharsPerLine);
      if (lines.length >= maxLines) break;
    }
  }
  if (current && lines.length < maxLines) lines.push(current);
  return lines.slice(0, maxLines);
}

/**
 * Generates TSPL2 commands for TVS LP 46 Neo (203 DPI = 8 dots/mm) on 84 x 30 mm 2-across stock.
 * Leaves the right column blank on odd label counts (never duplicates the last label).
 */
export function buildTsplCommands(
  labels: TsplLabelInput[],
  settings: CycleLabelSettings
): string {
  const chunks: string[] = [
    "SIZE 84 mm,30 mm",
    "GAP 2 mm,0 mm",
    "DIRECTION 1",
    "DENSITY 9",
    "SPEED 4",
    "REFERENCE 0,0",
  ];

  for (let i = 0; i < labels.length; i += 2) {
    const pair = [labels[i], labels[i + 1] ?? null];
    chunks.push("CLS");

    pair.forEach((lbl, slotIdx) => {
      if (!lbl) return;
      // 203 DPI dot offsets: Left card ~3.5 mm (28 dots), Right card ~43.5 mm (348 dots)
      const ox = slotIdx === 0 ? 28 : 348;
      const titleLines = wrapTitle(lbl.title, 17, 2);

      titleLines.forEach((line, li) => {
        chunks.push(`TEXT ${ox},${14 + li * 24},"2",0,1,1,"${line}"`);
      });

      chunks.push(`TEXT ${ox},68,"1",0,1,1,"${escapeTsplText(settings.serviceLine)}"`);

      // Top-right QR inside the 292-dot card
      const qrX = ox + 216;
      chunks.push(`QRCODE ${qrX},14,L,3,A,0,"${escapeTsplText(lbl.qrUrl)}"`);
      chunks.push(`TEXT ${qrX},74,"1",0,1,1,"${escapeTsplText(settings.brandLine1)}"`);

      if (settings.promoLine) {
        chunks.push(`TEXT ${ox},96,"1",0,1,1,"${escapeTsplText(settings.promoLine).slice(0, 32)}"`);
      }

      const upperCode = lbl.unitCode.trim().toUpperCase();
      const canUseCode93 = /^[0-9A-Z\-. $/+%]+$/.test(upperCode);
      const bcType = canUseCode93 ? "93" : "128";
      const bcData = canUseCode93 ? upperCode : lbl.unitCode.trim();
      chunks.push(`BARCODE ${ox + 8},112,"${bcType}",68,0,0,2,4,"${escapeTsplText(bcData)}"`);

      if (settings.showSku) {
        chunks.push(`TEXT ${ox},188,"1",0,1,1,"SKU:${escapeTsplText(lbl.sku)}"`);
        chunks.push(`TEXT ${ox + 148},188,"1",0,1,1,"SN:${escapeTsplText(lbl.unitCode)}"`);
      } else {
        chunks.push(`TEXT ${ox + 60},188,"1",0,1,1,"SN: ${escapeTsplText(lbl.unitCode)}"`);
      }
    });

    chunks.push("PRINT 1,1");
  }

  return `${chunks.join("\r\n")}\r\n`;
}

/**
 * Sends TSPL commands directly to a USB-OTG connected TVS LP 46 Neo thermal printer via WebUSB.
 * Supported on Android Chrome / Edge over HTTPS (or localhost).
 */
export async function printViaUsbOtg(
  labels: TsplLabelInput[],
  settings: CycleLabelSettings
): Promise<{ ok: boolean; printerName?: string; error?: string }> {
  const nav = navigator as unknown as UsbNavigatorLike;
  if (!nav.usb) {
    return {
      ok: false,
      error: "WebUSB is unavailable in this browser. Use Android Chrome over HTTPS (or use Print / Download PDF).",
    };
  }

  let device: UsbDeviceLike | null = null;
  let claimedInterface: number | null = null;

  try {
    // Filter USB Printer Class (0x07) first; fallback to unfiltered if needed
    device = await nav.usb.requestDevice({ filters: [{ classCode: 7 }] });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/no device selected|cancelled/i.test(msg)) {
      return { ok: false, error: "Printer selection cancelled." };
    }
    log.warn("USB printer request failed", { message: msg });
    return { ok: false, error: `Could not connect USB printer: ${msg}` };
  }

  try {
    await device.open();
    if (!device.configuration) {
      await device.selectConfiguration(1);
    }

    const interfaces = device.configuration?.interfaces ?? [];
    const printerIf =
      interfaces.find((iface) => iface.alternate.interfaceClass === 7) ?? interfaces[0];
    if (!printerIf) {
      throw new Error("No printable USB interface found on selected device.");
    }

    await device.claimInterface(printerIf.interfaceNumber);
    claimedInterface = printerIf.interfaceNumber;

    const outEp = printerIf.alternate.endpoints.find(
      (ep) => ep.direction === "out" && ep.type === "bulk"
    );
    if (!outEp) {
      throw new Error("USB printer bulk-OUT endpoint not found.");
    }

    const tspl = buildTsplCommands(labels, settings);
    const bytes = new TextEncoder().encode(tspl);
    const CHUNK = 4096;
    for (let offset = 0; offset < bytes.length; offset += CHUNK) {
      const slice = bytes.slice(offset, offset + CHUNK);
      await device.transferOut(outEp.endpointNumber, slice);
    }

    log.info("USB OTG TSPL print sent", {
      printer: device.productName ?? "USB Printer",
      labels: labels.length,
      bytes: bytes.length,
    });
    return { ok: true, printerName: device.productName || "TVS LP 46 Neo (USB OTG)" };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error("USB OTG print failed", { message: msg });
    return { ok: false, error: `USB OTG print error: ${msg}` };
  } finally {
    if (device && claimedInterface !== null) {
      await device.releaseInterface(claimedInterface).catch(() => {});
    }
    if (device?.opened) {
      await device.close().catch(() => {});
    }
  }
}

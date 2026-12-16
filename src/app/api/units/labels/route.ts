export const dynamic = "force-dynamic";
export const runtime = "nodejs";
// nodejs, explicitly: bwip-js draws the barcodes into a Node Buffer.

import bwipjs from "bwip-js";
import { NextRequest } from "next/server";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireAnyFeature, AuthError } from "@/lib/auth-helpers";
import { getUserSiteScope, scopedStoreIds } from "@/lib/site-scope";
import { createLogger } from "@/lib/logger";
import { getCycleLabelSettings } from "@/lib/settings/cycle-labels";
import { LIVE_UNIT_STATUSES } from "@/lib/units/constants";
import { formatCycleStickerTitle } from "@/lib/units/cycle-label-title";
import {
  compareSerialCodes,
  computeMixedPackingPlan,
  detectPackingConfigIssues,
  resolveProductPacking,
} from "@/lib/packing";

const log = createLogger("units:labels");

interface BarcodeVectorSpec {
  totalModules: number;
  bars: Array<{ x: number; w: number }>;
}

/**
 * Extracts exact integer module positions & widths from a `scale: 1` bwip-js Code 128 SVG
 * so 203 DPI thermal printers can lock every bar 1:1 to physical printhead dots (1 or 2 dots/module)
 * instead of stretching across arbitrary millimeters (which breaks 1:2:3:4 bar timing ratios).
 */
function extractCode128VectorSpec(svgScale1: string): BarcodeVectorSpec | null {
  const vb = svgScale1.match(/viewBox="0 0 (\d+)\s+(\d+)"/);
  if (!vb) return null;
  const totalModules = Number.parseInt(vb[1], 10);
  if (!Number.isFinite(totalModules) || totalModules <= 0) return null;

  const bars: Array<{ x: number; w: number }> = [];
  const pathRe = /<path\s+stroke="([^"]+)"\s+stroke-width="([0-9.]+)"\s+d="([^"]+)"\s*\/>/g;
  let pm: RegExpExecArray | null;
  while ((pm = pathRe.exec(svgScale1)) !== null) {
    const w = Number.parseFloat(pm[2]);
    if (!Number.isFinite(w) || w <= 0) continue;
    const segRe = /M([0-9.]+)\s+([0-9.]+)L([0-9.]+)\s+([0-9.]+)/g;
    let sm: RegExpExecArray | null;
    while ((sm = segRe.exec(pm[3])) !== null) {
      const cx = Number.parseFloat(sm[1]);
      bars.push({ x: Math.round(cx - w / 2), w: Math.round(w) });
    }
  }
  if (bars.length === 0) return null;
  bars.sort((a, b) => a.x - b.x);
  return { totalModules, bars };
}

/**
 * Converts bwip-js stroked vertical Code 128 paths (`<path stroke="#000000" stroke-width="w" d="Mx y1Lx y2..." />`)
 * into filled pure-black `<rect>` elements so thermal printers rasterize crisp 100%-black bars without halftone dithering.
 */
function convertStrokedBarcodeSvgToFilledRects(svg: string): string {
  const pathRe = /<path\s+stroke="([^"]+)"\s+stroke-width="([0-9.]+)"\s+d="([^"]+)"\s*\/>/g;
  if (!pathRe.test(svg)) return svg;
  pathRe.lastIndex = 0;

  return svg.replace(pathRe, (_match, _stroke: string, strokeWStr: string, d: string) => {
    const w = Number.parseFloat(strokeWStr);
    if (!Number.isFinite(w) || w <= 0) return "";
    const rects: string[] = [];
    const segRe = /M([0-9.]+)\s+([0-9.]+)L([0-9.]+)\s+([0-9.]+)/g;
    let m: RegExpExecArray | null;
    while ((m = segRe.exec(d)) !== null) {
      const x1 = Number.parseFloat(m[1]);
      const y1 = Number.parseFloat(m[2]);
      const y2 = Number.parseFloat(m[4]);
      const rectX = Number((x1 - w / 2).toFixed(2));
      const rectY = Number(Math.min(y1, y2).toFixed(2));
      const rectH = Number(Math.abs(y1 - y2).toFixed(2));
      if (rectH > 0) {
        rects.push(`<rect x="${rectX}" y="${rectY}" width="${w}" height="${rectH}" fill="#000000"/>`);
      }
    }
    return rects.join("");
  });
}

const bwipSvg = (
  bwipjs as unknown as {
    toSVG: (opts: {
      bcid: string;
      text: string;
      includecheck?: boolean;
      scale?: number;
      height?: number;
      includetext?: boolean;
      barcolor?: string;
      paddingwidth?: number;
      paddingheight?: number;
    }) => string;
  }
).toSVG;

/**
 * The label sheet's data (R46).
 *
 * Every physical item has its own code (`U-000086`) and that code goes on a label stuck to the
 * product, so the label must carry the code as a scannable Code 128 barcode as well as in
 * print. The barcodes are rendered HERE, in one request, rather than the page firing 500
 * separate `/api/barcode` calls the way `stock/[id]/barcode` does.
 *
 * Three ways to ask, matching the three places a sheet is wanted:
 *   `?unitIds=a,b,c`          — the codes just generated (R41) or one unit reprinted
 *   `?binId=…`                — everything on one shelf
 *   `?inboundShipmentId=…`    — everything that arrived on one shipment (the link on inbound)
 */

const MAX_LABELS = 500;

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const unitIdsParam = searchParams.get("unitIds");
    const binId = searchParams.get("binId")?.trim() || undefined;
    const productId = searchParams.get("productId")?.trim() || undefined;
    const warehouseIdParam = searchParams.get("warehouseId")?.trim() || undefined;
    const inboundShipmentId = searchParams.get("inboundShipmentId")?.trim() || undefined;

    const user = await requireAnyFeature([
      { module: "barcode", action: "create" },
      { module: "barcode", action: "view" },
      { module: "stock", action: "view" },
      { module: "stock_audit", action: "view" },
      { module: "inbound", action: "view" },
    ]);
    const scope = getUserSiteScope(user);
    const stores = scopedStoreIds(scope);

    const unitIds = unitIdsParam
      ? [...new Set(unitIdsParam.split(",").map((s) => s.trim()).filter(Boolean))]
      : [];

    const scopeWhere: Prisma.InventoryUnitWhereInput =
      scope.warehouseIds.length > 0
        ? { warehouseId: { in: scope.warehouseIds } }
        : stores.length > 0
          ? { warehouse: { storeId: { in: stores } } }
          : {};

    let where: Prisma.InventoryUnitWhereInput;
    if (unitIds.length > 0) {
      if (unitIds.length > MAX_LABELS) {
        return errorResponse(`Print at most ${MAX_LABELS} labels at a time (${unitIds.length} asked for)`, 400);
      }
      where = { id: { in: unitIds }, ...scopeWhere };
    } else if (productId) {
      where = {
        productId,
        status: { in: LIVE_UNIT_STATUSES },
        ...(warehouseIdParam ? { warehouseId: warehouseIdParam } : {}),
        ...(binId ? { binId } : {}),
        ...scopeWhere,
      };
    } else if (binId) {
      where = {
        binId,
        status: { in: LIVE_UNIT_STATUSES },
        ...scopeWhere,
      };
    } else if (inboundShipmentId) {
      where = { inboundShipmentId, ...scopeWhere };
    } else {
      return errorResponse("Say which labels to print: unitIds, productId, binId or inboundShipmentId", 400);
    }

    const total = await prisma.inventoryUnit.count({ where });
    if (total > MAX_LABELS) {
      return errorResponse(
        `That is ${total} labels. Print at most ${MAX_LABELS} at a time — narrow it down to one bin or one shipment.`,
        400
      );
    }

    const [rawUnits, labelSettings] = await Promise.all([
      prisma.inventoryUnit.findMany({
        where,
        select: {
          id: true,
          unitCode: true,
          nonAssemblable: true,
          status: true,
          publicQrToken: true,
          bin: { select: { id: true, code: true, name: true } },
          inboundLineItem: {
            select: {
              packingType: true,
              cyclesPerBox: true,
            },
          },
          product: {
            select: {
              id: true,
              name: true,
              sku: true,
              color: true,
              packingType: true,
              cyclesPerBox: true,
              publicQrToken: true,
              publicQrEnabled: true,
              brand: { select: { name: true } },
              category: { select: { name: true } },
            },
          },
        },
        orderBy: { unitCode: "asc" },
      }),
      getCycleLabelSettings(),
    ]);

    const units = [...rawUnits].sort((a, b) => compareSerialCodes(a.unitCode, b.unitCode));

    const fallbackQrText = labelSettings.qrTargetUrl?.trim() || "https://bharathcyclehub.store";
    const origin = req.nextUrl.origin;

    // One failed barcode must not lose the whole sheet: that label prints its code in text only.
    const labels = await Promise.all(
      units.map(async (unit) => {
        const activeToken =
          labelSettings.customerQrEnabled && unit.product.publicQrEnabled
            ? unit.publicQrToken || unit.product.publicQrToken
            : null;
        const unitQrText = activeToken ? `${origin}/p/${activeToken}` : fallbackQrText;
        let barcode: string | null = null;
        let barcodeThermalPng: string | null = null;
        let barcodeSvg: string | null = null;
        let barcodeSpec: BarcodeVectorSpec | null = null;
        let qrBarcode: string | null = null;
        let qrSvg: string | null = null;
        let skuBarcode: string | null = null;
        let skuBarcodeSvg: string | null = null;
        try {
          const upperCode = unit.unitCode.trim().toUpperCase();
          // Locked universal 40×30 (203 DPI) barcode rule:
          // Use compact Code 93 (+C/K check digits, 9 modules/char vs Code 128's 11 modules/char) for all standard
          // uppercase alphanumeric unit codes (100% of BCH SKUs), falling back to Code 128 only for special chars.
          const canUseCode93 = /^[0-9A-Z\-. $/+%]+$/.test(upperCode);
          const encodeText = canUseCode93 ? upperCode : unit.unitCode.trim();
          const chosenBcid = canUseCode93 ? "code93" : "code128";
          const chosenCheck = canUseCode93 ? { includecheck: true } : {};

          const rawScale1Svg = bwipSvg({
            bcid: chosenBcid,
            text: encodeText,
            ...chosenCheck,
            scale: 1,
            height: 20,
            includetext: false,
            barcolor: "000000",
            paddingwidth: 0,
            paddingheight: 0,
          });
          barcodeSpec = extractCode128VectorSpec(rawScale1Svg);

          const [unitPng, unitThermalPng, qrPng, skuPng] = await Promise.all([
            bwipjs.toBuffer({
              bcid: chosenBcid,
              text: encodeText,
              ...chosenCheck,
              scale: 6,
              height: 16,
              includetext: false,
              barcolor: "000000",
              backgroundcolor: "ffffff",
              paddingwidth: canUseCode93 ? 4 : 8,
              paddingheight: 0,
            }),
            bwipjs.toBuffer({
              bcid: chosenBcid,
              text: encodeText,
              ...chosenCheck,
              scale: 2,
              height: 22,
              includetext: false,
              barcolor: "000000",
              backgroundcolor: "ffffff",
              paddingwidth: 2,
              paddingheight: 0,
            }),
            bwipjs.toBuffer({
              bcid: "qrcode",
              text: unitQrText,
              scale: 5,
              includetext: false,
              barcolor: "000000",
              backgroundcolor: "ffffff",
              paddingwidth: 0,
              paddingheight: 0,
            }),
            unit.product.sku
              ? bwipjs.toBuffer({
                  bcid: "code128",
                  text: unit.product.sku,
                  scale: 5,
                  height: 12,
                  includetext: false,
                  barcolor: "000000",
                  backgroundcolor: "ffffff",
                  paddingwidth: 3,
                  paddingheight: 0,
                })
              : Promise.resolve(null),
          ]);
          barcode = `data:image/png;base64,${unitPng.toString("base64")}`;
          barcodeThermalPng = `data:image/png;base64,${unitThermalPng.toString("base64")}`;
          barcodeSvg = convertStrokedBarcodeSvgToFilledRects(
            bwipSvg({
              bcid: chosenBcid,
              text: encodeText,
              ...chosenCheck,
              scale: 4,
              height: 16,
              includetext: false,
              barcolor: "000000",
              paddingwidth: 0,
              paddingheight: 0,
            })
          );
          qrBarcode = `data:image/png;base64,${qrPng.toString("base64")}`;
          qrSvg = bwipSvg({
            bcid: "qrcode",
            text: unitQrText,
            scale: 4,
            includetext: false,
            barcolor: "000000",
            paddingwidth: 0,
            paddingheight: 0,
          });
          if (skuPng && unit.product.sku) {
            skuBarcode = `data:image/png;base64,${skuPng.toString("base64")}`;
            skuBarcodeSvg = bwipSvg({
              bcid: "code128",
              text: unit.product.sku,
              scale: 3,
              height: 12,
              includetext: false,
              barcolor: "000000",
              paddingwidth: 3,
              paddingheight: 0,
            });
          }
        } catch (error) {
          log.warn("barcode render failed for one unit", {
            unitId: unit.id,
            message: error instanceof Error ? error.message : String(error),
          });
        }
        const displayTitle = formatCycleStickerTitle({
          productName: unit.product.name,
          brandName: unit.product.brand?.name ?? null,
          color: unit.product.color ?? null,
          sku: unit.product.sku,
          categoryName: unit.product.category?.name ?? null,
        });
        const packing = resolveProductPacking(
          {
            packingType: unit.product.packingType,
            cyclesPerBox: unit.product.cyclesPerBox,
            name: unit.product.name,
            sku: unit.product.sku,
            brandName: unit.product.brand?.name ?? null,
          },
          unit.inboundLineItem
        );
        const configIssues = detectPackingConfigIssues(
          {
            packingType: unit.product.packingType,
            cyclesPerBox: unit.product.cyclesPerBox,
            name: unit.product.name,
            sku: unit.product.sku,
          },
          unit.inboundLineItem
        );

        return {
          id: unit.id,
          unitCode: unit.unitCode,
          productName: unit.product.name,
          displayTitle,
          color: unit.product.color ?? null,
          sku: unit.product.sku,
          brand: unit.product.brand?.name ?? null,
          binCode: unit.bin?.code ?? null,
          nonAssemblable: unit.nonAssemblable,
          status: unit.status,
          packingType: packing.packingType,
          cyclesPerBox: packing.cyclesPerBox,
          isSpecialPacking: packing.isSpecialPacking,
          packingLabel: packing.shortLabel,
          packingIssues: configIssues,
          barcode,
          barcodeThermalPng,
          barcodeSvg,
          barcodeSpec,
          qrBarcode,
          qrSvg,
          skuBarcode,
          skuBarcodeSvg,
        };
      })
    );

    const packingPlan = computeMixedPackingPlan(labels, (l) => ({
      sku: l.sku,
      packingType: l.packingType,
      cyclesPerBox: l.cyclesPerBox,
      packingLabel: l.packingLabel,
      warning: l.packingIssues.length > 0 ? l.packingIssues.join("; ") : null,
    }));

    log.info("unit labels prepared", {
      count: labels.length,
      binId: binId ?? null,
      inboundShipmentId: inboundShipmentId ?? null,
      byIds: unitIds.length,
      failedBarcodes: labels.filter((l) => !l.barcode).length,
      boxCount: packingPlan.boxCount,
      rowCount: packingPlan.rowCount,
    });

    return successResponse({
      labels,
      total: labels.length,
      packingPlan: {
        boxCount: packingPlan.boxCount,
        bicycleCount: packingPlan.bicycleCount,
        stickerCount: packingPlan.stickerCount,
        rowCount: packingPlan.rowCount,
        skdBoxCount: packingPlan.skdBoxCount,
        skdBicycleCount: packingPlan.skdBicycleCount,
        skdSpecialBoxCount: packingPlan.skdSpecialBoxCount,
        skdSpecialBicycleCount: packingPlan.skdSpecialBicycleCount,
        ckdBoxCount: packingPlan.ckdBoxCount,
        ckdBicycleCount: packingPlan.ckdBicycleCount,
        packingSummary: packingPlan.packingSummary,
        warnings: packingPlan.warnings,
      },
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("unit labels failed", { message: error instanceof Error ? error.message : String(error) });
    return errorResponse(error instanceof Error ? error.message : "Failed to prepare the labels", 500);
  }
}

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
// nodejs, explicitly: bwip-js draws the barcodes into a Node Buffer.

import bwipjs from "bwip-js";
import { NextRequest } from "next/server";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, requireAnyFeature, AuthError } from "@/lib/auth-helpers";
import { createLogger } from "@/lib/logger";
import { getCycleLabelSettings } from "@/lib/settings/cycle-labels";
import { formatCycleStickerTitle } from "@/lib/units/cycle-label-title";

const log = createLogger("units:labels");

const bwipSvg = (
  bwipjs as unknown as {
    toSVG: (opts: {
      bcid: string;
      text: string;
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
    const binId = searchParams.get("binId");
    const inboundShipmentId = searchParams.get("inboundShipmentId");

    if (inboundShipmentId) {
      await requireAnyFeature([
        { module: "barcode", action: "create" },
        { module: "inbound", action: "view" },
      ]);
    } else {
      await requireFeature("barcode", "create");
    }

    const unitIds = unitIdsParam
      ? [...new Set(unitIdsParam.split(",").map((s) => s.trim()).filter(Boolean))]
      : [];

    let where: Prisma.InventoryUnitWhereInput;
    if (unitIds.length > 0) {
      if (unitIds.length > MAX_LABELS) {
        return errorResponse(`Print at most ${MAX_LABELS} labels at a time (${unitIds.length} asked for)`, 400);
      }
      where = { id: { in: unitIds } };
    } else if (binId) {
      where = { binId };
    } else if (inboundShipmentId) {
      where = { inboundShipmentId };
    } else {
      return errorResponse("Say which labels to print: unitIds, binId or inboundShipmentId", 400);
    }

    const total = await prisma.inventoryUnit.count({ where });
    if (total > MAX_LABELS) {
      return errorResponse(
        `That is ${total} labels. Print at most ${MAX_LABELS} at a time — narrow it down to one bin or one shipment.`,
        400
      );
    }

    const [units, labelSettings] = await Promise.all([
      prisma.inventoryUnit.findMany({
        where,
        select: {
          id: true,
          unitCode: true,
          nonAssemblable: true,
          status: true,
          bin: { select: { id: true, code: true, name: true } },
          product: {
            select: {
              id: true,
              name: true,
              sku: true,
              color: true,
              brand: { select: { name: true } },
            },
          },
        },
        orderBy: { unitCode: "asc" },
      }),
      getCycleLabelSettings(),
    ]);

    const qrTargetText = labelSettings.qrTargetUrl?.trim() || "https://bharathcyclehub.store";

    // One failed barcode must not lose the whole sheet: that label prints its code in text only.
    const labels = await Promise.all(
      units.map(async (unit) => {
        let barcode: string | null = null;
        let barcodeSvg: string | null = null;
        let qrBarcode: string | null = null;
        let qrSvg: string | null = null;
        let skuBarcode: string | null = null;
        let skuBarcodeSvg: string | null = null;
        try {
          const [unitPng, qrPng, skuPng] = await Promise.all([
            bwipjs.toBuffer({
              bcid: "code128",
              text: unit.unitCode,
              scale: 6,
              height: 16,
              includetext: false,
              barcolor: "000000",
              backgroundcolor: "ffffff",
              paddingwidth: 0,
              paddingheight: 0,
            }),
            bwipjs.toBuffer({
              bcid: "qrcode",
              text: qrTargetText,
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
          barcodeSvg = bwipSvg({
            bcid: "code128",
            text: unit.unitCode,
            scale: 4,
            height: 16,
            includetext: false,
            barcolor: "000000",
            paddingwidth: 0,
            paddingheight: 0,
          });
          qrBarcode = `data:image/png;base64,${qrPng.toString("base64")}`;
          qrSvg = bwipSvg({
            bcid: "qrcode",
            text: qrTargetText,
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
        });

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
          barcode,
          barcodeSvg,
          qrBarcode,
          qrSvg,
          skuBarcode,
          skuBarcodeSvg,
        };
      })
    );

    log.info("unit labels prepared", {
      count: labels.length,
      binId: binId ?? null,
      inboundShipmentId: inboundShipmentId ?? null,
      byIds: unitIds.length,
      failedBarcodes: labels.filter((l) => !l.barcode).length,
    });

    return successResponse({ labels, total: labels.length });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("unit labels failed", { message: error instanceof Error ? error.message : String(error) });
    return errorResponse(error instanceof Error ? error.message : "Failed to prepare the labels", 500);
  }
}

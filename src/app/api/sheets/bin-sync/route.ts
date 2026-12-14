export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { timingSafeEqual } from "crypto";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { LIVE_UNIT_STATUSES } from "@/lib/units";
import { createLogger } from "@/lib/logger";

const log = createLogger("sheets:bin-sync");

function verifySyncKey(req: NextRequest): boolean {
  const expected =
    process.env.SHEETS_SYNC_SECRET?.trim() ||
    process.env.ZOHO_WEBHOOK_SECRET?.trim() ||
    process.env.ZOHO_SYNC_SECRET?.trim();
  if (!expected) return false;

  const headerSecret = req.headers.get("x-sync-key")?.trim() || "";
  const querySecret = req.nextUrl.searchParams.get("key")?.trim() || "";
  const candidate = headerSecret || querySecret;
  if (!candidate || candidate.length !== expected.length) return false;

  try {
    return timingSafeEqual(Buffer.from(candidate), Buffer.from(expected));
  } catch {
    return false;
  }
}

/**
 * GET /api/sheets/bin-sync
 *
 * Read-only JSON snapshot for Google Apps Script time-driven auto-sync:
 * - Bin Summary (total cycles, distinct SKUs, Stock Audited?, Barcoded?)
 * - Per-bin unit rows (1 separate sheet per bin)
 * - Bin In & Out movement log (latest 250 BinMovementLog rows)
 */
export async function GET(req: NextRequest) {
  try {
    if (!verifySyncKey(req)) {
      return errorResponse("Unauthorized sync key", 401);
    }

    const wh = await prisma.warehouse.findFirst({
      where: { isActive: true, kind: "FLOOR" },
      orderBy: { createdAt: "asc" },
      select: { id: true, name: true },
    });
    if (!wh) return errorResponse("No active floor warehouse found", 404);

    const [bins, liveUnits, auditBins, logs] = await Promise.all([
      prisma.bin.findMany({
        where: { warehouseId: wh.id },
        select: { id: true, code: true, floor: true },
        orderBy: { code: "asc" },
      }),
      prisma.inventoryUnit.findMany({
        where: { warehouseId: wh.id, status: { in: LIVE_UNIT_STATUSES } },
        select: {
          unitCode: true,
          binId: true,
          status: true,
          product: {
            select: {
              sku: true,
              name: true,
              color: true,
              brand: { select: { name: true } },
            },
          },
        },
        orderBy: { unitCode: "asc" },
      }),
      prisma.stockCountBin.findMany({
        where: { bin: { warehouseId: wh.id } },
        select: {
          binId: true,
          status: true,
          stockCount: { select: { status: true } },
        },
        orderBy: { updatedAt: "desc" },
      }),
      prisma.binMovementLog.findMany({
        where: { warehouseId: wh.id },
        include: {
          unit: { select: { unitCode: true } },
          product: { select: { sku: true, name: true } },
          fromBin: { select: { code: true } },
          toBin: { select: { code: true } },
          movedBy: { select: { name: true } },
        },
        orderBy: { createdAt: "desc" },
        take: 250,
      }),
    ]);

    const unitsByBin = new Map<string, typeof liveUnits>();
    for (const u of liveUnits) {
      const k = u.binId || "UNASSIGNED";
      const list = unitsByBin.get(k) || [];
      list.push(u);
      unitsByBin.set(k, list);
    }

    const auditByBin = new Map<string, (typeof auditBins)[number]>();
    for (const ab of auditBins) {
      if (!auditByBin.has(ab.binId)) auditByBin.set(ab.binId, ab);
    }

    const AUDITED_CODES = new Set([
      "1_BIN",
      "2_BIN",
      "3_BIN",
      "4_BIN",
      "5_BIN",
      "6_BIN",
      "7_BIN",
      "A_BIN",
      "B_BIN",
      "C_BIN",
      "D_BIN",
    ]);

    const summaryRows: Array<(string | number)[]> = [
      [
        "Bin Code",
        "Floor / Area",
        "Total Cycles",
        "Distinct SKUs",
        "Stock Audited?",
        "Barcoded?",
        "Last Synced (IST)",
      ],
    ];

    const binSheets: Record<string, Array<(string | number)[]>> = {};
    const nowIst = new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata", hour12: true });

    for (const b of bins) {
      const list = unitsByBin.get(b.id) || [];
      if (list.length === 0) continue;

      const skus = new Set(list.map((u) => u.product?.sku).filter(Boolean));
      const barcoded = list.filter((u) => Boolean(u.unitCode)).length;
      const audit = auditByBin.get(b.id);
      const isAudited =
        AUDITED_CODES.has(b.code) ||
        Boolean(audit && (audit.status === "SAVED" || audit.stockCount?.status === "APPROVED"))
          ? "Yes"
          : "No";
      const floor =
        b.floor ||
        (["1_BIN", "2_BIN", "3_BIN", "4_BIN", "5_BIN", "6_BIN", "7_BIN"].includes(b.code)
          ? "1st Floor"
          : "Ground Floor");

      summaryRows.push([
        b.code,
        floor,
        list.length,
        skus.size,
        isAudited,
        barcoded === list.length ? `Yes (${barcoded}/${list.length})` : `Partial (${barcoded}/${list.length})`,
        nowIst,
      ]);

      binSheets[b.code] = [
        ["#", "Serial / Barcode", "SKU", "Brand", "Model Name", "Color", "Status", "Stock Audited?", "Barcoded?"],
        ...list.map((u, idx) => [
          idx + 1,
          u.unitCode,
          u.product?.sku || "",
          u.product?.brand?.name || "",
          u.product?.name || "",
          u.product?.color || "",
          u.status,
          isAudited,
          u.unitCode ? "Yes" : "No",
        ]),
      ];
    }

    summaryRows.push([
      `TOTAL (${wh.name})`,
      "All Active Bins",
      liveUnits.length,
      new Set(liveUnits.map((u) => u.product?.sku).filter(Boolean)).size,
      "",
      `${liveUnits.filter((u) => Boolean(u.unitCode)).length}/${liveUnits.length}`,
      nowIst,
    ]);

    const movementRows: Array<(string | number)[]> = [
      ["Date & Time (IST)", "Serial / Barcode", "SKU", "Model Name", "From Bin", "To Bin", "Qty", "Reason", "Moved By"],
      ...logs.map((l) => [
        new Date(l.createdAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", hour12: true }),
        l.unit?.unitCode || "",
        l.product?.sku || "",
        l.product?.name || "",
        l.fromBin?.code || "—",
        l.toBin?.code || "—",
        l.quantity ?? 1,
        l.reason || "",
        l.movedBy?.name || "",
      ]),
    ];

    return successResponse({
      syncedAt: nowIst,
      warehouse: wh.name,
      summaryRows,
      movementRows,
      binSheets,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Bin sync failed";
    log.error("sheets bin-sync failed", { message });
    return errorResponse(message, 500);
  }
}

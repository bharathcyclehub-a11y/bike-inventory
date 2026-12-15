export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, requireAnyFeature, AuthError } from "@/lib/auth-helpers";
import { getUserSiteScope, canAccessWarehouse, scopedStoreIds } from "@/lib/site-scope";
import { logActivity } from "@/lib/activity-log";
import { LIVE_UNIT_STATUSES } from "@/lib/units/constants";

const labelActionSchema = z.object({
  unitId: z.string().min(1),
  action: z.enum(["VERIFY_FRAME", "MISMATCH", "REPRINT"]),
  scannedFrameNumber: z.string().trim().max(120).optional(),
  note: z.string().trim().max(500).optional(),
  proofUrl: z.string().trim().max(500).optional(),
});

/**
 * GET /api/units/label-verification
 * Surfaces duplicate frame numbers across live units, wrong-bin queued misplaced units,
 * and recent label reprints / frame mismatch exceptions.
 */
export async function GET() {
  try {
    const user = await requireFeature("stock", "view");
    const scope = getUserSiteScope(user);

    const stores = scopedStoreIds(scope);
    const warehouseFilter =
      scope.warehouseIds.length > 0
        ? { warehouseId: { in: scope.warehouseIds } }
        : stores.length > 0
          ? { warehouse: { storeId: { in: stores } } }
          : {};

    const [liveWithFrames, queuedMisplaced, reprintLogs, mismatchLogs] = await Promise.all([
      prisma.inventoryUnit.findMany({
        where: {
          status: { in: LIVE_UNIT_STATUSES },
          frameNumber: { not: null },
          ...warehouseFilter,
        },
        select: {
          id: true,
          unitCode: true,
          frameNumber: true,
          warehouseId: true,
          warehouse: { select: { name: true } },
          bin: { select: { code: true } },
          product: { select: { sku: true, name: true } },
        },
      }),
      prisma.stockCountMisplacedItem.findMany({
        where: {
          status: "QUEUED",
          stockCount:
            scope.warehouseIds.length > 0
              ? { warehouseId: { in: scope.warehouseIds } }
              : stores.length > 0
                ? { storeId: { in: stores } }
                : {},
        },
        take: 100,
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          quantity: true,
          createdAt: true,
          product: { select: { sku: true, name: true } },
          foundInBin: { select: { code: true } },
          homeBin: { select: { code: true } },
        },
      }),
      prisma.activityLog.findMany({
        where: {
          module: "units",
          action: "label_reprinted",
        },
        orderBy: { createdAt: "desc" },
        take: 50,
        select: { id: true, entityId: true, entityRef: true, details: true, userName: true, createdAt: true },
      }),
      prisma.activityLog.findMany({
        where: {
          module: "units",
          action: "label_mismatch",
        },
        orderBy: { createdAt: "desc" },
        take: 50,
        select: { id: true, entityId: true, entityRef: true, details: true, userName: true, createdAt: true },
      }),
    ]);

    const byFrame = new Map<string, typeof liveWithFrames>();
    for (const u of liveWithFrames) {
      const norm = (u.frameNumber || "").trim().toUpperCase();
      if (!norm) continue;
      const arr = byFrame.get(norm) ?? [];
      arr.push(u);
      byFrame.set(norm, arr);
    }

    const duplicateFrames = Array.from(byFrame.entries())
      .filter(([, list]) => list.length > 1)
      .map(([frameNumber, units]) => ({
        frameNumber,
        count: units.length,
        units: units.map((u) => ({
          id: u.id,
          unitCode: u.unitCode,
          sku: u.product.sku,
          warehouseName: u.warehouse.name,
          binCode: u.bin?.code ?? null,
        })),
      }));

    return successResponse({
      summary: {
        duplicateFrames: duplicateFrames.length,
        wrongBinQueued: queuedMisplaced.length,
        reprintsLogged: reprintLogs.length,
        mismatchesLogged: mismatchLogs.length,
      },
      duplicateFrames,
      wrongBinQueued: queuedMisplaced,
      reprintLogs,
      mismatchLogs,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed to load label verification", 500);
  }
}

/**
 * POST /api/units/label-verification
 * Verify QR unitCode against an independent frameNumber, log a label mismatch, or record a reprint.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await requireAnyFeature([
      { module: "stock", action: "edit" },
      { module: "assembly", action: "edit" },
    ]);

    const raw = await req.json();
    const parsed = labelActionSchema.safeParse(raw);
    if (!parsed.success) {
      return errorResponse(parsed.error.issues[0]?.message || "Invalid payload", 400);
    }

    const { unitId, action, scannedFrameNumber, note, proofUrl } = parsed.data;
    const unit = await prisma.inventoryUnit.findUnique({
      where: { id: unitId },
      select: {
        id: true,
        unitCode: true,
        frameNumber: true,
        warehouse: { select: { id: true, storeId: true } },
      },
    });
    if (!unit) return errorResponse("Unit not found", 404);
    if (!canAccessWarehouse(getUserSiteScope(user), unit.warehouse)) {
      return errorResponse("Unit is outside your assigned location scope", 403);
    }

    const expected = (unit.frameNumber || "").trim().toUpperCase();
    const scanned = (scannedFrameNumber || "").trim().toUpperCase();
    if (action === "VERIFY_FRAME" && !scanned) {
      return errorResponse("Scanned frame / serial number is required to verify", 400);
    }

    const isMissingReferenceFrame = action === "VERIFY_FRAME" && expected.length === 0;
    const isFrameMismatch =
      action === "MISMATCH" ||
      (action === "VERIFY_FRAME" && expected.length > 0 && scanned !== expected);

    const logAction =
      action === "REPRINT"
        ? "label_reprinted"
        : isFrameMismatch || isMissingReferenceFrame
          ? "label_mismatch"
          : "label_verified";

    const entry = await prisma.$transaction(async (tx) => {
      return logActivity(tx, {
        module: "units",
        action: logAction,
        entityType: "InventoryUnit",
        entityId: unit.id,
        entityRef: unit.unitCode,
        fromValue: expected || null,
        toValue: scanned || null,
        details:
          [
            note ||
              (logAction === "label_reprinted"
                ? `Reprinted label for ${unit.unitCode}`
                : isMissingReferenceFrame
                  ? `Cannot verify ${unit.unitCode}: no reference frame number stored (scanned ${scanned})`
                  : logAction === "label_mismatch"
                    ? `Frame mismatch on ${unit.unitCode}: expected ${expected || "unset"}, scanned ${scanned || "unset"}`
                    : `Verified ${unit.unitCode} against frame ${scanned || expected || "N/A"}`),
            proofUrl ? `Proof: ${proofUrl}` : "",
          ]
            .filter(Boolean)
            .join(" · "),
        userId: user.id,
        userName: user.name,
      });
    });

    const matched = !isFrameMismatch && !isMissingReferenceFrame;

    return successResponse({
      unitCode: unit.unitCode,
      matched,
      missingReferenceFrame: isMissingReferenceFrame,
      expectedFrameNumber: expected || null,
      logAction,
      entry,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed to record label verification", 500);
  }
}

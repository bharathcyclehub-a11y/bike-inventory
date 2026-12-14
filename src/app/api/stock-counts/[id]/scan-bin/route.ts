export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { canParticipateInStockCount } from "@/lib/stock-counts/access";
import { stockCountScanBinSchema } from "@/lib/validations";
import {
  loadDetailedWarehouseBinRules,
  parseBinBarcode,
  summarizeBinRules,
} from "@/lib/bins/audit-rule-check";
import { logActivity } from "@/lib/activity-log";
import { reconcileActiveAuditItems } from "@/lib/stock-counts/reconcile";
import { createLogger } from "@/lib/logger";

const log = createLogger("stock-counts:scan-bin");

/**
 * Step 1 of Scan-First Stock Audit (plan 0212, R2):
 * Worker scans a physical rack barcode (`BIN:A-01-L01` or `A-01-L01`).
 * Verifies the bin belongs to this audit's warehouse, starts the audit/bin (`IN_PROGRESS`),
 * and returns the bin's configured settings rule, expected items, misplaced items found here,
 * and whole-audit bin progress.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    const user = await requireFeature("stock_audit", "edit");
    const raw = await req.json().catch(() => null);
    const parsed = stockCountScanBinSchema.safeParse(raw);
    if (!parsed.success) {
      return errorResponse(parsed.error.issues[0]?.message ?? "Scan or enter a bin barcode", 400);
    }

    const scannedCode = parseBinBarcode(parsed.data.barcode);
    if (!scannedCode) {
      return errorResponse("Scan or enter a valid bin code", 400);
    }

    const sc = await prisma.stockCount.findUnique({
      where: { id },
      include: {
        warehouse: { select: { id: true, name: true, code: true } },
        bin: {
          select: {
            id: true,
            code: true,
            name: true,
            floor: true,
            zone: true,
            directions: true,
            nonAssemblable: true,
            warehouseId: true,
          },
        },
        stockCountBins: {
          include: {
            startedBy: { select: { id: true, name: true } },
            savedBy: { select: { id: true, name: true } },
            bin: {
              select: {
                id: true,
                code: true,
                name: true,
                floor: true,
                zone: true,
                directions: true,
                nonAssemblable: true,
                warehouseId: true,
              },
            },
          },
          orderBy: { bin: { code: "asc" } },
        },
      },
    });

    if (!sc) return errorResponse("Stock audit not found", 404);
    const canScan = canParticipateInStockCount(user, {
      assignedToId: sc.assignedToId,
      storeId: sc.storeId,
      warehouseId: sc.warehouseId,
      isMultiBin: sc.stockCountBins.length > 0,
    });
    if (!canScan) {
      return errorResponse("Only team members in this warehouse can scan and count bins", 403);
    }
    if (sc.status === "COMPLETED" || sc.status === "APPROVED") {
      return errorResponse(
        `This audit is already ${sc.status.toLowerCase()}. Open Post-Audit Move Tasks or Review instead.`,
        409
      );
    }
    if (!sc.warehouseId || !sc.warehouse) {
      return errorResponse("This legacy audit has no warehouse scope and cannot use bin scanning.", 400);
    }

    const isMultiBin = sc.stockCountBins.length > 0;
    const matchedScBin = isMultiBin
      ? sc.stockCountBins.find((b) => b.bin.code.toUpperCase() === scannedCode) ?? null
      : null;
    const matchedLegacyBin =
      !isMultiBin && sc.bin && sc.bin.code.toUpperCase() === scannedCode ? sc.bin : null;

    const targetBin = matchedScBin?.bin ?? matchedLegacyBin;

    if (!targetBin) {
      // Check if this bin exists in ANOTHER warehouse so we give an actionable message
      const elsewhere = await prisma.bin.findFirst({
        where: { code: { equals: scannedCode, mode: "insensitive" }, isActive: true },
        select: { code: true, warehouse: { select: { name: true } } },
      });
      if (elsewhere) {
        log.warn("scan-bin wrong warehouse", {
          stockCountId: id,
          scannedCode,
          auditWarehouse: sc.warehouse.name,
          binWarehouse: elsewhere.warehouse.name,
        });
        return errorResponse(
          `Bin ${elsewhere.code} belongs to ${elsewhere.warehouse.name}. This audit is for ${sc.warehouse.name}.`,
          400
        );
      }
      if (!isMultiBin && sc.bin) {
        return errorResponse(
          `This single-bin audit is only for Bin ${sc.bin.code} (you scanned ${scannedCode}).`,
          400
        );
      }
      return errorResponse(
        `Bin "${scannedCode}" was not found among active bins in ${sc.warehouse.name}.`,
        404
      );
    }

    // Multi-person concurrency: any authorized warehouse teammate can open or join
    // any PENDING / IN_PROGRESS bin, or reopen a SAVED bin to finish/fix counts.
    const warehouseRules = await loadDetailedWarehouseBinRules(prisma, sc.warehouseId);
    const liveRuleSummary = summarizeBinRules(warehouseRules, targetBin.id, targetBin.nonAssemblable);

    await prisma.$transaction(async (tx) => {
      if (sc.status === "PENDING" || sc.status === "REJECTED") {
        await tx.stockCount.update({
          where: { id },
          data: { status: "IN_PROGRESS" },
        });
        await logActivity(tx, {
          module: "stock_audit",
          action: "status_changed",
          entityType: "StockCount",
          entityId: id,
          entityRef: sc.countNo ?? sc.title,
          fromValue: sc.status,
          toValue: "IN_PROGRESS",
          details: `Started via Bin scan (${targetBin.code})`,
          userId: user.id,
          userName: user.name,
        });
      }

      if (matchedScBin) {
        await tx.stockCountBin.update({
          where: { id: matchedScBin.id },
          data: {
            status: "IN_PROGRESS",
            startedAt: matchedScBin.startedAt ?? new Date(),
            startedById: matchedScBin.startedById ?? user.id,
            savedAt: null,
            savedById: null,
            ruleSummary: liveRuleSummary,
          },
        });
      }

      // Reconcile this bin's expected systemQty against live physical stock (excluding SOLD,
      // DELIVERED, EXPECTED, and in-transit units) so mid-audit sales/transfers never appear missing.
      await reconcileActiveAuditItems(
        tx,
        id,
        { warehouseId: sc.warehouseId, storeId: sc.storeId, binId: sc.binId, status: sc.status },
        { binId: targetBin.id }
      );
    });

    const [items, misplacedHere, updatedBins] = await Promise.all([
      prisma.stockCountItem.findMany({
        where: {
          stockCountId: id,
          ...(isMultiBin ? { binId: targetBin.id } : {}),
        },
        include: {
          product: {
            select: {
              id: true,
              name: true,
              sku: true,
              brand: { select: { name: true } },
              category: { select: { name: true } },
            },
          },
        },
        orderBy: [{ systemQty: "desc" }, { product: { name: "asc" } }],
      }),
      prisma.stockCountMisplacedItem.findMany({
        where: {
          stockCountId: id,
          foundInBinId: targetBin.id,
          status: { not: "CANCELLED" },
        },
        include: {
          product: { select: { id: true, name: true, sku: true } },
          unit: { select: { id: true, unitCode: true } },
          homeBin: { select: { id: true, code: true, name: true, floor: true, zone: true } },
        },
        orderBy: { createdAt: "desc" },
      }),
      isMultiBin
        ? prisma.stockCountBin.findMany({
            where: { stockCountId: id },
            select: { id: true, binId: true, status: true },
            orderBy: { bin: { code: "asc" } },
          })
        : Promise.resolve([]),
    ]);

    const totalBins = isMultiBin ? updatedBins.length : 1;
    const savedBins = isMultiBin ? updatedBins.filter((b) => b.status === "SAVED").length : 0;
    const binIndex = isMultiBin
      ? Math.max(1, updatedBins.findIndex((b) => b.binId === targetBin.id) + 1)
      : 1;

    log.info("bin locked for stock audit", {
      stockCountId: id,
      binCode: targetBin.code,
      expectedLines: items.length,
      binIndex,
      totalBins,
    });

    return successResponse({
      bin: {
        ...targetBin,
        warehouseName: sc.warehouse.name,
        ruleSummary: liveRuleSummary,
      },
      items,
      misplacedItems: misplacedHere,
      binProgress: {
        binIndex,
        savedBins,
        totalBins,
      },
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("scan-bin failed", {
      stockCountId: id,
      message: error instanceof Error ? error.message : String(error),
    });
    return errorResponse(error instanceof Error ? error.message : "Failed to scan bin", 500);
  }
}

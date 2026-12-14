export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { canParticipateInStockCount } from "@/lib/stock-counts/access";
import { stockCountScanItemSchema } from "@/lib/validations";
import { getBinQtyMap } from "@/lib/units/bin-qty";
import {
  loadDetailedWarehouseBinRules,
  parseBinBarcode,
  summarizeBinRules,
  validateScanAgainstBinRule,
  type BinLocationRef,
} from "@/lib/bins/audit-rule-check";
import { createLogger } from "@/lib/logger";

const log = createLogger("stock-counts:scan-item");

const undoSchema = z.object({
  misplacedItemId: z.string().min(1).optional(),
  itemId: z.string().min(1).optional(),
  unitId: z.string().min(1).optional(),
  decrementBy: z.number().int().min(1).max(5000).optional(),
});

/**
 * Fast SKU / product name search for typing-first stock count (`GET /api/stock-counts/[id]/scan-item?q=...`).
 * Guarded by `stock_audit.view` so floor staff without `stock.view` can search SKUs freely.
 */
export async function GET(req: NextRequest) {
  try {
    await requireFeature("stock_audit", "view");
    const q = (req.nextUrl.searchParams.get("q") ?? "").trim();
    const mode = req.nextUrl.searchParams.get("mode");
    if (q.length < 2) {
      return successResponse([]);
    }

    if (mode === "units") {
      const compact = q.replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
      // Pull direct contains matches first, plus any hyphen-stripped match using the trailing digits/number token
      const digitToken = q.match(/\d{3,}/)?.[0] ?? "";
      const unitHits = await prisma.inventoryUnit.findMany({
        where: {
          status: { notIn: ["SOLD", "EXPECTED"] },
          OR: [
            { unitCode: { contains: q, mode: "insensitive" } },
            { product: { sku: { contains: q, mode: "insensitive" } } },
            { product: { name: { contains: q, mode: "insensitive" } } },
            ...(digitToken ? [{ unitCode: { contains: digitToken, mode: "insensitive" as const } }] : []),
          ],
        },
        select: {
          id: true,
          unitCode: true,
          status: true,
          bin: { select: { code: true } },
          product: { select: { id: true, sku: true, name: true } },
        },
        orderBy: { unitCode: "asc" },
        take: 40,
      });

      const scoreUnit = (unitCode: string) => {
        const raw = unitCode.toUpperCase();
        const flat = raw.replace(/[^A-Z0-9]/g, "");
        if (raw === q.toUpperCase() || flat === compact) return 0;
        if (raw.startsWith(q.toUpperCase()) || flat.startsWith(compact)) return 1;
        if (raw.includes(q.toUpperCase()) || flat.includes(compact)) return 2;
        return 3;
      };

      const ranked = unitHits
        .sort((a, b) => scoreUnit(a.unitCode) - scoreUnit(b.unitCode) || a.unitCode.localeCompare(b.unitCode))
        .slice(0, 12)
        .map((u) => ({
          id: u.id,
          unitCode: u.unitCode,
          status: u.status,
          binCode: u.bin?.code ?? null,
          sku: u.product.sku,
          name: u.product.name,
        }));

      return successResponse(ranked);
    }

    const words = q.split(/\s+/).filter(Boolean);
    const selectFields = {
      id: true,
      sku: true,
      name: true,
      color: true,
      brand: { select: { name: true } },
      category: { select: { name: true } },
    } as const;

    const [skuHits, wordHits] = await Promise.all([
      prisma.product.findMany({
        where: {
          status: "ACTIVE",
          sku: { contains: q, mode: "insensitive" },
        },
        select: selectFields,
        orderBy: { sku: "asc" },
        take: 15,
      }),
      prisma.product.findMany({
        where: {
          status: "ACTIVE",
          AND: words.map((w) => ({
            OR: [
              { sku: { contains: w, mode: "insensitive" as const } },
              { name: { contains: w, mode: "insensitive" as const } },
              { color: { contains: w, mode: "insensitive" as const } },
              { brand: { name: { contains: w, mode: "insensitive" as const } } },
            ],
          })),
        },
        select: selectFields,
        orderBy: { name: "asc" },
        take: 20,
      }),
    ]);

    const qUpper = q.toUpperCase();
    const merged = new Map<string, (typeof skuHits)[number]>();
    for (const p of skuHits) merged.set(p.id, p);
    for (const p of wordHits) if (!merged.has(p.id)) merged.set(p.id, p);

    const score = (sku: string) => {
      const s = sku.toUpperCase();
      if (s === qUpper) return 0;
      if (s.endsWith(`-${qUpper}`)) return 1;
      if (s.startsWith(qUpper)) return 2;
      if (s.includes(qUpper)) return 3;
      return 4;
    };

    const sorted = [...merged.values()]
      .sort((a, b) => score(a.sku) - score(b.sku) || a.sku.localeCompare(b.sku))
      .slice(0, 20)
      .map((p) => ({
        id: p.id,
        sku: p.sku,
        name: p.name,
        color: p.color ?? null,
        brandName: p.brand?.name ?? null,
        categoryName: p.category?.name ?? null,
      }));

    return successResponse(sorted);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Product search failed", 500);
  }
}

/**
 * Step 2 & Step 3 of Scan-First Stock Audit (plan 0212, R3, R4, R5):
 * - Scans a `U-*` unit barcode or `SKU` barcode inside the active locked `binId`.
 * - Validates strictly against the existing Bin Rules configured on `/bins`.
 * - If valid -> increments `countedQty` (`+1` or `quantity`), blocks duplicate `U-*` scans.
 * - If wrong bin / violates bin rule -> queues `StockCountMisplacedItem` (`QUEUED`) and returns
 *   the true `homeBin` so the worker taps `Got It — Continue Scanning` with zero interruption.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    const user = await requireFeature("stock_audit", "edit");
    const raw = await req.json().catch(() => null);
    const parsed = stockCountScanItemSchema.safeParse(raw);
    if (!parsed.success) {
      return errorResponse(parsed.error.issues[0]?.message ?? "Scan a valid product barcode", 400);
    }

    const { binId, barcode, quantity, setQuantity } = parsed.data;
    const rawCode = barcode.trim();

    const sc = await prisma.stockCount.findUnique({
      where: { id },
      include: {
        warehouse: { select: { id: true, name: true } },
        stockCountBins: {
          select: {
            id: true,
            binId: true,
            status: true,
            startedById: true,
            savedById: true,
            startedBy: { select: { name: true } },
            savedBy: { select: { name: true } },
          },
        },
      },
    });
    if (!sc) return errorResponse("Stock audit not found", 404);
    const canScanPost = canParticipateInStockCount(user, {
      assignedToId: sc.assignedToId,
      storeId: sc.storeId,
      warehouseId: sc.warehouseId,
      isMultiBin: sc.stockCountBins.length > 0,
    });
    if (!canScanPost) {
      return errorResponse("Only team members in this warehouse can scan items", 403);
    }
    if (sc.status !== "IN_PROGRESS") {
      return errorResponse(
        `This audit is ${sc.status.toLowerCase().replace(/_/g, " ")}; scan a bin to start counting first.`,
        409
      );
    }
    if (!sc.warehouseId || !sc.warehouse) {
      return errorResponse("This audit has no warehouse scope", 400);
    }

    const isMultiBin = sc.stockCountBins.length > 0;
    const scBin = isMultiBin ? sc.stockCountBins.find((b) => b.binId === binId) ?? null : null;
    if (isMultiBin && !scBin) {
      return errorResponse("That bin is not part of this warehouse audit", 400);
    }
    if (!isMultiBin && sc.binId !== binId) {
      return errorResponse("That bin does not match this audit's bin", 400);
    }

    if (scBin && scBin.status === "SAVED") {
      return errorResponse(
        "This bin is already Saved ✓ — tap Reopen Bin first before scanning more items.",
        409
      );
    }

    // Load all active bins in this warehouse once so we can resolve rules and detect accidental bin-label scans
    const [warehouseBins, warehouseRules] = await Promise.all([
      prisma.bin.findMany({
        where: { warehouseId: sc.warehouseId, isActive: true },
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
      }),
      loadDetailedWarehouseBinRules(prisma, sc.warehouseId),
    ]);

    const warehouseBinsById = new Map<string, BinLocationRef>(
      warehouseBins.map((b) => [b.id, b])
    );
    const activeBin = warehouseBinsById.get(binId);
    if (!activeBin) {
      return errorResponse("Active bin is no longer available in this warehouse", 400);
    }

    // Guard against accidentally scanning a customer store QR URL with a 2D handheld scanner gun
    if (/^https?:\/\//i.test(rawCode)) {
      return errorResponse(
        "That is the customer Free Gift QR code — scan the horizontal barcode bars below it.",
        400
      );
    }

    // Guard against accidentally scanning a rack `BIN:...` sticker while in item-scan mode
    if (/^bin\s*[:\-]/i.test(rawCode)) {
      const binCode = parseBinBarcode(rawCode);
      return errorResponse(
        `You scanned rack barcode "${binCode}". Tap "Save Bin & Scan Next Bin" below to switch bins.`,
        400
      );
    }

    // 1. Try matching an InventoryUnit (`U-*` code or frameNumber)
    const unit = await prisma.inventoryUnit.findFirst({
      where: {
        OR: [
          { unitCode: { equals: rawCode, mode: "insensitive" } },
          { frameNumber: { equals: rawCode, mode: "insensitive" } },
        ],
      },
      include: {
        warehouse: { select: { id: true, name: true } },
        product: {
          select: {
            id: true,
            name: true,
            sku: true,
            brandId: true,
            categoryId: true,
            binId: true,
            status: true,
            brand: { select: { name: true } },
            category: { select: { name: true } },
          },
        },
      },
    });

    if (unit && unit.status === "EXPECTED") {
      return errorResponse(
        `Barcode ${unit.unitCode} (${unit.product.name}) is pre-generated for an unreceived Inward shipment — receive it on Inward first.`,
        409
      );
    }

    if (unit && unit.status === "TRANSFERRED") {
      return errorResponse(
        `Unit ${unit.unitCode} (${unit.product.name}) is currently IN TRANSIT on a stock transfer — receive the transfer first.`,
        409
      );
    }

    if (unit && unit.status === "SOLD") {
      log.warn("scanned sold unit during audit", {
        stockCountId: id,
        unitCode: unit.unitCode,
        status: unit.status,
      });
      return errorResponse(
        `Unit ${unit.unitCode} (${unit.product.name}) is marked SOLD in the system. Set it aside for supervisor verification.`,
        409
      );
    }

    if (unit && (unit.status === "RESET" || unit.status === "LOST")) {
      log.info("scanned RESET/LOST unit sticker for re-induction during audit", {
        stockCountId: id,
        unitCode: unit.unitCode,
        previousStatus: unit.status,
        binCode: activeBin.code,
      });
    }

    // 2. Otherwise match Product by exact SKU, then unique `-<code>` suffix or unique SKU substring
    const productSelect = {
      id: true,
      name: true,
      sku: true,
      brandId: true,
      categoryId: true,
      binId: true,
      status: true,
      brand: { select: { name: true } },
      category: { select: { name: true } },
    } as const;

    let product =
      unit?.product ??
      (await prisma.product.findFirst({
        where: { status: "ACTIVE", sku: { equals: rawCode, mode: "insensitive" } },
        select: productSelect,
      }));

    if (!product) {
      // Check if rawCode matches a bare bin code in this warehouse (without BIN: prefix)
      const matchingBin = warehouseBins.find((b) => b.code.toUpperCase() === rawCode.toUpperCase());
      if (matchingBin) {
        return errorResponse(
          `That is Bin ${matchingBin.code}'s rack code. Tap "Save Bin & Scan Next Bin" to switch bins.`,
          400
        );
      }

      if (rawCode.length >= 2) {
        const suffixMatches = await prisma.product.findMany({
          where: { status: "ACTIVE", sku: { endsWith: `-${rawCode}`, mode: "insensitive" } },
          select: productSelect,
          take: 2,
        });
        if (suffixMatches.length === 1) {
          product = suffixMatches[0];
        } else if (suffixMatches.length > 1) {
          return errorResponse(
            `Multiple SKUs end with "${rawCode}" — pick the exact SKU from the search list below.`,
            404
          );
        } else {
          const containsMatches = await prisma.product.findMany({
            where: { status: "ACTIVE", sku: { contains: rawCode, mode: "insensitive" } },
            select: productSelect,
            take: 2,
          });
          if (containsMatches.length === 1) {
            product = containsMatches[0];
          } else if (containsMatches.length > 1) {
            return errorResponse(
              `Multiple SKUs matched "${rawCode}" — pick the exact SKU from the search list below.`,
              404
            );
          }
        }
      }
    }

    if (!product) {
      return errorResponse(`No unit barcode or product SKU matched "${rawCode}".`, 404);
    }

    const activeBinRuleSummary = summarizeBinRules(
      warehouseRules,
      activeBin.id,
      activeBin.nonAssemblable
    );

    // 3. Validate against Bin Rules configured at settings level (/bins)
    const ruleCheck = validateScanAgainstBinRule({
      activeBin,
      warehouseRules,
      warehouseBinsById,
      product: {
        id: product.id,
        name: product.name,
        sku: product.sku,
        brandId: product.brandId,
        categoryId: product.categoryId,
        binId: product.binId,
      },
      unit: unit
        ? {
            id: unit.id,
            unitCode: unit.unitCode,
            status: unit.status,
            warehouseId: unit.warehouseId,
            warehouseName: unit.warehouse.name,
            binId: unit.binId,
            assembledAt: unit.assembledAt,
            nonAssemblable: unit.nonAssemblable,
          }
        : null,
    });

    if (!ruleCheck.allowed) {
      const incQty = unit ? 1 : quantity ?? 1;
      const misplaced = await prisma.$transaction(async (tx) => {
        const auditLockKey = `stock-count:${id}`;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${auditLockKey}))`;
        // Idempotent for unique U-* units: scanning the same misplaced bicycle twice does not create 2 move tasks
        if (unit) {
          const existingQueued = await tx.stockCountMisplacedItem.findFirst({
            where: {
              stockCountId: id,
              unitId: unit.id,
              status: { in: ["QUEUED", "MOVED"] },
            },
            include: {
              product: { select: { id: true, name: true, sku: true } },
              unit: { select: { id: true, unitCode: true } },
              foundInBin: { select: { id: true, code: true, name: true } },
              homeBin: { select: { id: true, code: true, name: true, floor: true, zone: true } },
            },
          });
          if (existingQueued) return { row: existingQueued, duplicate: true };
        }

        const created = await tx.stockCountMisplacedItem.create({
          data: {
            stockCountId: id,
            productId: product.id,
            unitId: unit?.id ?? null,
            scannedCode: unit?.unitCode ?? product.sku,
            quantity: incQty,
            foundInBinId: activeBin.id,
            homeBinId: ruleCheck.homeBin?.id ?? null,
            mismatchReason: ruleCheck.mismatchReason,
            status: "QUEUED",
            scannedById: user.id,
          },
          include: {
            product: { select: { id: true, name: true, sku: true } },
            unit: { select: { id: true, unitCode: true } },
            foundInBin: { select: { id: true, code: true, name: true } },
            homeBin: { select: { id: true, code: true, name: true, floor: true, zone: true } },
          },
        });
        return { row: created, duplicate: false };
      });

      log.info("wrong-bin / rule-mismatch item queued for post-audit move", {
        stockCountId: id,
        foundInBin: activeBin.code,
        homeBin: ruleCheck.homeBin?.code ?? null,
        scannedCode: unit?.unitCode ?? product.sku,
        duplicate: misplaced.duplicate,
      });

      return successResponse({
        outcome: "WRONG_BIN" as const,
        duplicate: misplaced.duplicate,
        misplacedItem: misplaced.row,
        activeBin: {
          id: activeBin.id,
          code: activeBin.code,
          ruleSummary: activeBinRuleSummary,
        },
        homeBin: ruleCheck.homeBin,
        homeBinRuleSummary: ruleCheck.homeBinRuleSummary,
        mismatchReason: ruleCheck.mismatchReason,
      });
    }

    // 4. Valid Match for Active Bin -> check duplicate U-* scan and increment/set count inside $transaction
    const isExactSet = !unit && typeof setQuantity === "number";
    const inc = unit ? 1 : quantity ?? 1;

    const matchOutcome = await prisma.$transaction(async (tx) => {
      // Serialize concurrent scans inside the same audit so 2+ phones never lose counts or create duplicate rows
      const auditLockKey = `stock-count:${id}`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${auditLockKey}))`;

      if (unit) {
        const alreadyInAudit = await tx.stockCountItem.findFirst({
          where: {
            stockCountId: id,
            scannedUnitIds: { has: unit.id },
          },
          include: {
            bin: { select: { code: true } },
          },
        });
        if (alreadyInAudit) {
          return {
            duplicate: true as const,
            inBinCode: alreadyInAudit.bin?.code ?? activeBin.code,
          };
        }
      }

      let existingLine = await tx.stockCountItem.findFirst({
        where: {
          stockCountId: id,
          productId: product.id,
          ...(isMultiBin ? { binId: activeBin.id } : {}),
        },
      });

      if (!existingLine) {
        const qtyMap = await getBinQtyMap(activeBin.id, [product.id], tx);
        const sysQty = qtyMap.get(product.id) ?? 0;
        existingLine = await tx.stockCountItem.create({
          data: {
            stockCountId: id,
            productId: product.id,
            binId: isMultiBin ? activeBin.id : null,
            systemQty: sysQty,
            countedQty: 0,
            assembledQty: 0,
            unassembledQty: 0,
            variance: -sysQty,
            scannedUnitIds: [],
          },
        });
      }

      const prevCounted = existingLine.countedQty ?? 0;
      const newCounted = isExactSet ? setQuantity! : prevCounted + inc;
      const deltaAdded = newCounted - prevCounted;

      const prevAssembled = existingLine.assembledQty ?? 0;
      const prevUnassembled = existingLine.unassembledQty ?? 0;

      let nextAssembled: number;
      let nextUnassembled: number;
      if (isExactSet) {
        nextAssembled = activeBin.nonAssemblable ? 0 : Math.min(prevAssembled, newCounted);
        nextUnassembled = Math.max(0, newCounted - nextAssembled);
      } else {
        const addAssembled = activeBin.nonAssemblable
          ? 0
          : unit
            ? unit.assembledAt
              ? 1
              : 0
            : 0;
        const addUnassembled = inc - addAssembled;
        nextAssembled = prevAssembled + addAssembled;
        nextUnassembled = prevUnassembled + addUnassembled;
      }

      const nextScannedUnitIds = unit
        ? [...existingLine.scannedUnitIds, unit.id]
        : isExactSet && existingLine.scannedUnitIds.length > newCounted
          ? existingLine.scannedUnitIds.slice(0, newCounted)
          : existingLine.scannedUnitIds;

      const updatedLine = await tx.stockCountItem.update({
        where: { id: existingLine.id },
        data: {
          countedQty: newCounted,
          assembledQty: nextAssembled,
          unassembledQty: nextUnassembled,
          variance: newCounted - existingLine.systemQty,
          countedAt: new Date(),
          scannedUnitIds: nextScannedUnitIds,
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
      });

      if (scBin && (scBin.status !== "IN_PROGRESS" || !scBin.startedById)) {
        await tx.stockCountBin.update({
          where: { id: scBin.id },
          data: {
            status: "IN_PROGRESS",
            savedAt: null,
            startedById: scBin.startedById ?? user.id,
          },
        });
      }

      return { duplicate: false as const, item: updatedLine, deltaAdded };
    });

    if (matchOutcome.duplicate) {
      return successResponse({
        outcome: "ALREADY_SCANNED" as const,
        scannedCode: unit!.unitCode,
        productName: product.name,
        message: `${unit!.unitCode} was already scanned in Bin ${matchOutcome.inBinCode}.`,
      });
    }

    log.info("audit item scan matched", {
      stockCountId: id,
      binCode: activeBin.code,
      productId: product.id,
      scannedCode: unit?.unitCode ?? product.sku,
      countedQty: matchOutcome.item.countedQty,
    });

    return successResponse({
      outcome: "MATCHED" as const,
      scannedCode: unit?.unitCode ?? product.sku,
      isUnitScan: Boolean(unit),
      condition:
        activeBin.nonAssemblable || !unit?.assembledAt ? ("BOXED" as const) : ("ASSEMBLED" as const),
      addedQty: matchOutcome.deltaAdded,
      item: matchOutcome.item,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("scan-item failed", {
      stockCountId: id,
      message: error instanceof Error ? error.message : String(error),
    });
    return errorResponse(error instanceof Error ? error.message : "Failed to scan item", 500);
  }
}

/**
 * Undo a misplaced scan (`Undo scan` on Step 3) or decrement a matched item scan.
 */
export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    const user = await requireFeature("stock_audit", "edit");
    const raw = await req.json().catch(() => null);
    const parsed = undoSchema.safeParse(raw);
    if (!parsed.success) {
      return errorResponse("Invalid undo request", 400);
    }

    const sc = await prisma.stockCount.findUnique({
      where: { id },
      select: {
        assignedToId: true,
        storeId: true,
        warehouseId: true,
        status: true,
        stockCountBins: {
          select: {
            binId: true,
            status: true,
            startedById: true,
            startedBy: { select: { name: true } },
            savedById: true,
            savedBy: { select: { name: true } },
          },
        },
      },
    });
    if (!sc) return errorResponse("Stock audit not found", 404);
    const isMultiBin = sc.stockCountBins.length > 0;
    const canUndo = canParticipateInStockCount(user, {
      assignedToId: sc.assignedToId,
      storeId: sc.storeId,
      warehouseId: sc.warehouseId,
      isMultiBin,
    });
    if (!canUndo) {
      return errorResponse("Only team members in this warehouse can undo a scan", 403);
    }
    if (sc.status !== "IN_PROGRESS") {
      return errorResponse("Scans can only be undone while the audit is in progress", 409);
    }

    const assertUndoBinUnlocked = (binIdToCheck: string | null) => {
      if (!isMultiBin || !binIdToCheck) return null;
      const b = sc.stockCountBins.find((row) => row.binId === binIdToCheck);
      if (!b) return null;
      if (b.status === "SAVED") {
        return "This bin is already Saved ✓ — reopen the bin before undoing.";
      }
      return null;
    };

    const { misplacedItemId, itemId, unitId, decrementBy } = parsed.data;

    if (misplacedItemId) {
      const existing = await prisma.stockCountMisplacedItem.findFirst({
        where: { id: misplacedItemId, stockCountId: id },
      });
      if (!existing) return errorResponse("Misplaced scan entry not found", 404);
      const lockErr = assertUndoBinUnlocked(existing.foundInBinId);
      if (lockErr) return errorResponse(lockErr, 409);
      if (existing.status === "MOVED") {
        return errorResponse("This item has already been physically moved and cannot be undone", 409);
      }
      await prisma.stockCountMisplacedItem.update({
        where: { id: misplacedItemId },
        data: { status: "CANCELLED" },
      });
      log.info("undid misplaced scan", { stockCountId: id, misplacedItemId });
      return successResponse({ undone: "misplaced", misplacedItemId });
    }

    if (itemId) {
      const lineBin = await prisma.stockCountItem.findFirst({
        where: { id: itemId, stockCountId: id },
        select: { binId: true },
      });
      if (lineBin) {
        const lockErr = assertUndoBinUnlocked(lineBin.binId);
        if (lockErr) return errorResponse(lockErr, 409);
      }
      const updated = await prisma.$transaction(async (tx) => {
        const auditLockKey = `stock-count:${id}`;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${auditLockKey}))`;

        const line = await tx.stockCountItem.findFirst({
          where: { id: itemId, stockCountId: id },
        });
        if (!line || line.countedQty === null) return null;

        let dec = decrementBy ?? 1;
        let nextUnitIds = line.scannedUnitIds;
        let decAssembled = 0;

        if (unitId && line.scannedUnitIds.includes(unitId)) {
          dec = 1;
          nextUnitIds = line.scannedUnitIds.filter((u) => u !== unitId);
          const uRow = await tx.inventoryUnit.findUnique({
            where: { id: unitId },
            select: { assembledAt: true },
          });
          if (uRow?.assembledAt) decAssembled = 1;
        }

        const nextCounted = Math.max(0, line.countedQty - dec);
        if (!unitId && nextUnitIds.length > nextCounted) {
          nextUnitIds = nextUnitIds.slice(0, nextCounted);
        }
        const nextAssembled = Math.max(0, Math.min(nextCounted, (line.assembledQty ?? 0) - decAssembled));
        const nextUnassembled = Math.max(0, nextCounted - nextAssembled);

        return tx.stockCountItem.update({
          where: { id: line.id },
          data: {
            countedQty: nextCounted,
            assembledQty: nextAssembled,
            unassembledQty: nextUnassembled,
            variance: nextCounted - line.systemQty,
            scannedUnitIds: nextUnitIds,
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
        });
      });
      return successResponse({ undone: "item", item: updated });
    }

    return errorResponse("Specify misplacedItemId or itemId to undo", 400);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("undo scan failed", {
      stockCountId: id,
      message: error instanceof Error ? error.message : String(error),
    });
    return errorResponse(error instanceof Error ? error.message : "Failed to undo scan", 500);
  }
}

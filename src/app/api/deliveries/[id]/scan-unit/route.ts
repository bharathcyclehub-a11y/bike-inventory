export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { userCan } from "@/lib/rbac";
import { classifyInvoiceLine } from "@/lib/deliveries/item-class";
import { normalizeBarcodeInput, serialLookupCandidates, serialsMatchForSku } from "@/lib/deliveries/serial-match";
import { resolveInventoryUnitByScan } from "@/lib/units/barcode-resolution";
import { LIVE_UNIT_STATUSES } from "@/lib/units";
import { logActivity } from "@/lib/activity-log";
import { createLogger } from "@/lib/logger";

const log = createLogger("deliveries:scan-unit");

interface RawInvoiceLine {
  name?: string;
  sku?: string;
  quantity?: number;
  rate?: number;
  serialNumbers?: string[];
}

async function computeManifest(deliveryId: string, userId: string) {
  const [delivery, canApprove] = await Promise.all([
    prisma.delivery.findUnique({
      where: { id: deliveryId },
      select: {
        id: true,
        invoiceNo: true,
        status: true,
        storeId: true,
        warehouseId: true,
        hasBoxPiece: true,
        serialVerifiedAt: true,
        lineItems: true,
        warehouse: { select: { id: true, name: true, storeId: true } },
        unitScans: {
          include: {
            fromBin: { select: { code: true } },
            product: { select: { name: true, sku: true } },
          },
          orderBy: { scannedAt: "asc" },
        },
        reservedUnits: {
          where: { status: { in: LIVE_UNIT_STATUSES } },
          select: {
            id: true,
            unitCode: true,
            productId: true,
            warehouseId: true,
            assembledAt: true,
            nonAssemblable: true,
            bin: { select: { code: true } },
          },
        },
      },
    }),
    userCan(userId, "deliveries", "approve"),
  ]);

  if (!delivery) return null;

  // Resolve missing floor warehouseId on open deliveries so manifest & scan-unit never read 0 floor stock.
  let effectiveWarehouseId = delivery.warehouseId;
  let effectiveWarehouse = delivery.warehouse;
  if (!effectiveWarehouseId) {
    const fallbackWh = await prisma.warehouse.findFirst({
      where: {
        isActive: true,
        kind: "FLOOR",
        ...(delivery.storeId ? { storeId: delivery.storeId } : { isPrimary: true }),
      },
      select: { id: true, name: true, storeId: true },
      orderBy: [{ isPrimary: "desc" }, { sortOrder: "asc" }],
    });
    if (fallbackWh) {
      effectiveWarehouseId = fallbackWh.id;
      effectiveWarehouse = fallbackWh;
      await prisma.delivery.update({
        where: { id: delivery.id },
        data: { warehouseId: fallbackWh.id, ...(delivery.storeId ? {} : { storeId: fallbackWh.storeId }) },
      });
    }
  }

  const rawLines = Array.isArray(delivery.lineItems) ? (delivery.lineItems as RawInvoiceLine[]) : [];
  const skus = [...new Set(rawLines.map((l) => (l.sku ?? "").trim()).filter(Boolean))];
  const products = skus.length
    ? await prisma.product.findMany({
        where: { OR: skus.map((sku) => ({ sku: { equals: sku, mode: "insensitive" } })) },
        select: { id: true, sku: true, name: true, bin: { select: { code: true } } },
      })
    : [];
  const productBySku = new Map(products.map((p) => [p.sku.toLowerCase(), p]));

  const productIds = products.map((p) => p.id);
  const [floorUnits, floorStockLevels, godownCounts, serializedGroups] = await Promise.all([
    effectiveWarehouseId && productIds.length > 0
      ? prisma.inventoryUnit.findMany({
          where: {
            warehouseId: effectiveWarehouseId,
            productId: { in: productIds },
            status: { in: LIVE_UNIT_STATUSES },
            unitCondition: "SELL",
            transferItems: { none: { transferOrder: { status: "IN_TRANSIT" } } },
            OR: [{ reservedForDeliveryId: null }, { reservedForDeliveryId: delivery.id }],
          },
          select: {
            id: true,
            unitCode: true,
            productId: true,
            status: true,
            assembledAt: true,
            nonAssemblable: true,
            lastFinalQcAt: true,
            reservedForDeliveryId: true,
            bin: { select: { id: true, code: true } },
          },
          orderBy: [{ reservedForDeliveryId: "asc" }, { assembledAt: "desc" }, { unitCode: "asc" }],
          take: 100,
        })
      : Promise.resolve([]),
    effectiveWarehouseId && productIds.length > 0
      ? prisma.stockLevel.findMany({
          where: { warehouseId: effectiveWarehouseId, productId: { in: productIds } },
          select: { productId: true, quantity: true, reservedQuantity: true },
        })
      : Promise.resolve([]),
    effectiveWarehouse?.storeId && productIds.length > 0
      ? prisma.stockLevel.findMany({
          where: {
            productId: { in: productIds },
            warehouseId: { not: effectiveWarehouseId ?? undefined },
            warehouse: { isActive: true, storeId: effectiveWarehouse.storeId, kind: "GODOWN" },
            quantity: { gt: 0 },
          },
          select: {
            productId: true,
            quantity: true,
            reservedQuantity: true,
            warehouse: { select: { id: true, name: true } },
          },
        })
      : Promise.resolve([]),
    productIds.length > 0
      ? prisma.inventoryUnit.groupBy({
          by: ["productId"],
          where: {
            productId: { in: productIds },
            status: { in: [...LIVE_UNIT_STATUSES, "EXPECTED", "TRANSFERRED"] },
          },
        })
      : Promise.resolve([]),
  ]);
  const floorStockByProd = new Map(floorStockLevels.map((s) => [s.productId, s]));
  const serializedProductIds = new Set(serializedGroups.map((g) => g.productId));

  const lines = rawLines.map((raw, idx) => {
    const sku = (raw.sku ?? "").trim();
    const qty = Math.max(1, Number(raw.quantity ?? 1));
    const cls = classifyInvoiceLine({ name: raw.name, sku });
    const prod = sku ? productBySku.get(sku.toLowerCase()) ?? null : null;
    const floorLevel = prod ? floorStockByProd.get(prod.id) ?? null : null;
    const floorStockQty = floorLevel?.quantity ?? 0;
    const floorStockUsable = Math.max(0, floorStockQty - (floorLevel?.reservedQuantity ?? 0));
    const unitsForProd = prod ? floorUnits.filter((u) => u.productId === prod.id) : [];
    const reservedForProd = prod ? delivery.reservedUnits.filter((u) => u.productId === prod.id) : [];
    const billedSerials = [
      ...new Set([
        ...(raw.serialNumbers ?? []),
        ...reservedForProd.map((u) => u.unitCode),
      ]),
    ];

    const isSerializedCycle =
      cls.itemClass === "BICYCLE" || (prod ? serializedProductIds.has(prod.id) : false);

    const lineScans = prod
      ? delivery.unitScans.filter(
          (s) =>
            s.productId === prod.id &&
            (!isSerializedCycle || !s.scannedSerial.startsWith("QTY:"))
        )
      : [];
    const verifiedQty = lineScans.reduce((sum, s) => sum + s.quantity, 0);

    // Every BICYCLE or serialized product ALWAYS requires a physical unit barcode scan (never a QTY: button bypass)
    const requiresBarcodeScan =
      cls.requiresFloorStockHold &&
      (isSerializedCycle || unitsForProd.length > 0 || billedSerials.length > 0);
    const missingFromLocalInventory =
      cls.requiresFloorStockHold &&
      Boolean(prod) &&
      floorStockQty < qty &&
      unitsForProd.length < qty;

    const godowns = prod
      ? godownCounts
          .filter((g) => g.productId === prod.id && g.quantity - g.reservedQuantity > 0)
          .map((g) => ({
            warehouseId: g.warehouse.id,
            warehouseName: g.warehouse.name,
            usable: g.quantity - g.reservedQuantity,
          }))
      : [];

    return {
      index: idx,
      name: raw.name || sku || "Item",
      sku,
      quantity: qty,
      itemClass: cls.itemClass,
      requiresFloorStockHold: cls.requiresFloorStockHold,
      requiresBarcodeScan,
      productId: prod?.id ?? null,
      defaultBinCode: prod?.bin?.code ?? null,
      floorStockQty,
      floorStockUsable,
      missingFromLocalInventory,
      billedSerials,
      floorUnits: unitsForProd.map((u) => ({
        id: u.id,
        unitCode: u.unitCode,
        binCode: u.bin?.code ?? null,
        assembled: Boolean(u.assembledAt) || u.nonAssemblable,
        nonAssemblable: u.nonAssemblable,
        isReservedForThis: u.reservedForDeliveryId === delivery.id,
      })),
      godowns,
      scans: lineScans.map((s) => ({
        id: s.id,
        scannedSerial: s.scannedSerial,
        billedSerial: s.billedSerial,
        quantity: s.quantity,
        fromBinCode: s.fromBin?.code ?? null,
        isBoxPiece: s.isBoxPiece,
        swapped: Boolean(s.swappedByManagerId),
        swapReason: s.swapReason,
      })),
      verifiedQty: Math.min(qty, verifiedQty),
      isComplete: !cls.requiresFloorStockHold || !prod || verifiedQty >= qty,
    };
  });

  const bikeLines = lines.filter((l) => l.itemClass === "BICYCLE");
  const holdableLines = lines.filter((l) => l.requiresFloorStockHold && l.productId);
  const allVerified =
    (holdableLines.length === 0 || holdableLines.every((l) => l.isComplete)) &&
    (bikeLines.length === 0 || Boolean(delivery.serialVerifiedAt) || delivery.unitScans.length > 0);

  return {
    deliveryId: delivery.id,
    invoiceNo: delivery.invoiceNo,
    status: delivery.status,
    warehouseName: effectiveWarehouse?.name ?? null,
    hasBoxPiece: delivery.hasBoxPiece,
    serialVerifiedAt: delivery.serialVerifiedAt,
    canApprove,
    allVerified,
    lines,
  };
}

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await requireFeature("deliveries", "view");
    const { id } = await params;
    const manifest = await computeManifest(id, user.id);
    if (!manifest) return errorResponse("Delivery not found", 404);
    return successResponse(manifest);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    const message = error instanceof Error ? error.message : "Failed to load scan manifest";
    log.error("scan-unit GET failed", { message });
    return errorResponse(message, 500);
  }
}

const postSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("scan").default("scan"),
    barcode: z.string().trim().min(1, "Scan or enter a cycle barcode"),
    isBoxPiece: z.boolean().default(false),
    managerOverride: z.boolean().default(false),
    swapReason: z.string().trim().max(300).optional(),
  }),
  z.object({
    action: z.literal("check_non_serial"),
    sku: z.string().trim().min(1),
    quantity: z.number().int().positive().default(1),
  }),
  z.object({
    action: z.literal("remove_scan"),
    scanId: z.string().trim().min(1),
  }),
]);

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await requireFeature("deliveries", "edit");
    const { id } = await params;
    const rawBody = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const normalized = rawBody.action ? rawBody : { ...rawBody, action: "scan" };
    const input = postSchema.parse(normalized);

    const delivery = await prisma.delivery.findUnique({
      where: { id },
      select: {
        id: true,
        invoiceNo: true,
        status: true,
        storeId: true,
        warehouseId: true,
        lineItems: true,
        warehouse: { select: { id: true, name: true } },
        reservedUnits: {
          where: { status: { in: LIVE_UNIT_STATUSES } },
          select: { id: true, unitCode: true, productId: true, bin: { select: { code: true } } },
        },
      },
    });
    if (!delivery) return errorResponse("Delivery not found", 404);
    if (["DELIVERED", "WALK_OUT"].includes(delivery.status)) {
      return errorResponse("This outward is already completed.", 409);
    }

    if (input.action === "remove_scan") {
      await prisma.$transaction(async (tx) => {
        await tx.deliveryUnitScan.deleteMany({
          where: { id: input.scanId, deliveryId: id },
        });
        const remainingBox = await tx.deliveryUnitScan.count({
          where: { deliveryId: id, isBoxPiece: true },
        });
        await tx.delivery.update({
          where: { id },
          data: {
            serialVerifiedAt: null,
            serialVerifiedById: null,
            hasBoxPiece: remainingBox > 0,
            ...(remainingBox === 0 ? { boxPieceApprovedAt: null, boxPieceApprovedById: null } : {}),
          },
        });
      });
      const updated = await computeManifest(id, user.id);
      return successResponse(updated);
    }

    if (input.action === "check_non_serial") {
      const rawLines = Array.isArray(delivery.lineItems) ? (delivery.lineItems as RawInvoiceLine[]) : [];
      const matchingLines = rawLines.filter(
        (l) => (l.sku ?? "").trim().toLowerCase() === input.sku.trim().toLowerCase()
      );
      if (matchingLines.length === 0) {
        return errorResponse(`SKU "${input.sku}" is not on invoice ${delivery.invoiceNo}.`, 400);
      }
      const maxInvoicedQty = matchingLines.reduce((sum, l) => sum + Math.max(1, Number(l.quantity ?? 1)), 0);
      const checkedQty = Math.min(input.quantity, maxInvoicedQty);

      const prod = await prisma.product.findFirst({
        where: { sku: { equals: input.sku.trim(), mode: "insensitive" } },
        select: { id: true, sku: true, name: true, binId: true },
      });
      if (!prod) return errorResponse(`SKU "${input.sku}" not found in Stock.`, 404);

      const lineClass = classifyInvoiceLine({ name: matchingLines[0]?.name ?? prod.name, sku: prod.sku });
      const trackedUnitCount = await prisma.inventoryUnit.count({
        where: { productId: prod.id, status: { in: [...LIVE_UNIT_STATUSES, "EXPECTED", "TRANSFERRED"] } },
      });
      if (lineClass.itemClass === "BICYCLE" || trackedUnitCount > 0) {
        return errorResponse(
          `${prod.name} (${prod.sku}) is a serialized bicycle — scan the physical cycle barcode sticker instead of confirming by quantity.`,
          409
        );
      }

      const scanKey = `QTY:${prod.sku}`;
      await prisma.deliveryUnitScan.upsert({
        where: { deliveryId_scannedSerial: { deliveryId: id, scannedSerial: scanKey } },
        update: { quantity: checkedQty, scannedById: user.id, scannedAt: new Date() },
        create: {
          deliveryId: id,
          productId: prod.id,
          sku: prod.sku,
          quantity: checkedQty,
          scannedSerial: scanKey,
          fromBinId: prod.binId,
          isBoxPiece: false,
          scannedById: user.id,
        },
      });

      const updated = await computeManifest(id, user.id);
      if (updated?.allVerified) {
        await prisma.delivery.update({
          where: { id },
          data: { serialVerifiedAt: new Date(), serialVerifiedById: user.id },
        });
        updated.serialVerifiedAt = new Date();
      }
      return successResponse(updated);
    }

    // `action === "scan"`: verify exact Cycle ID barcode
    const cleanCode = normalizeBarcodeInput(input.barcode);

    // Ensure delivery has a resolved floor warehouse
    let activeWarehouseId = delivery.warehouseId;
    let activeWarehouseName = delivery.warehouse?.name ?? null;
    if (!activeWarehouseId) {
      const fallbackWh = await prisma.warehouse.findFirst({
        where: {
          isActive: true,
          kind: "FLOOR",
          ...(delivery.storeId ? { storeId: delivery.storeId } : { isPrimary: true }),
        },
        select: { id: true, name: true, storeId: true },
        orderBy: [{ isPrimary: "desc" }, { sortOrder: "asc" }],
      });
      if (fallbackWh) {
        activeWarehouseId = fallbackWh.id;
        activeWarehouseName = fallbackWh.name;
        await prisma.delivery.update({
          where: { id },
          data: { warehouseId: fallbackWh.id, ...(delivery.storeId ? {} : { storeId: fallbackWh.storeId }) },
        });
      }
    }

    const rawLines = Array.isArray(delivery.lineItems) ? (delivery.lineItems as RawInvoiceLine[]) : [];
    const resolvedScan = await resolveInventoryUnitByScan(
      prisma,
      input.barcode,
      {
        select: {
          id: true,
          unitCode: true,
          productId: true,
          warehouseId: true,
          binId: true,
          status: true,
          unitCondition: true,
          saleInvoiceNo: true,
          assembledAt: true,
          nonAssemblable: true,
          lastFinalQcAt: true,
          lastFinalQcDeliveryId: true,
          reservedForDeliveryId: true,
          reservedForDelivery: { select: { id: true, invoiceNo: true, customerName: true, status: true } },
          warehouse: { select: { name: true, kind: true } },
          bin: { select: { code: true } },
          product: { select: { id: true, name: true, sku: true } },
          assemblyTasks: {
            where: { status: { in: ["IN_PROGRESS", "ON_HOLD"] } },
            select: {
              id: true,
              activityType: true,
              status: true,
              assignedTo: { select: { name: true } },
            },
            take: 1,
          },
          transferItems: {
            where: { transferOrder: { status: "IN_TRANSIT" } },
            select: {
              transferOrder: {
                select: {
                  orderNo: true,
                  fromWarehouse: { select: { name: true } },
                  toWarehouse: { select: { name: true } },
                },
              },
            },
            take: 1,
          },
        },
      },
      {
        knownSkus: rawLines.map((l) => l.sku),
        preferWarehouseId: activeWarehouseId,
      }
    );

    if (!resolvedScan.ok && resolvedScan.code !== "NOT_FOUND") {
      return errorResponse(resolvedScan.reason, resolvedScan.httpStatus);
    }

    const unit = resolvedScan.ok ? resolvedScan.unit : null;

    if (!unit) {
      const matchedBilledLine = rawLines.find((l) =>
        (l.serialNumbers ?? []).some((sn) => serialsMatchForSku(sn, cleanCode, l.sku))
      );
      if (matchedBilledLine) {
        const floorName = delivery.warehouse?.name ?? "this showroom";
        return errorResponse(
          `Barcode "${cleanCode}" (${matchedBilledLine.sku || "item"} · ${matchedBilledLine.name || "cycle"}) is on invoice ${delivery.invoiceNo}, but is NOT in local Inventory yet (0 on ${floorName}). Receive it via Inward or add/audit the cycle in Stock / Temp Stock Entry first, then scan again.`,
          409
        );
      }
      return errorResponse(
        `Cycle barcode "${cleanCode}" was not found in Inventory. Check the bottom SN barcode sticker, or receive/induct the cycle in Inward or Temp Stock first.`,
        404
      );
    }

    const activeTransit = unit.transferItems[0]?.transferOrder ?? null;
    if (activeTransit || unit.status === "TRANSFERRED") {
      const routeInfo = activeTransit
        ? ` on Stock Transfer ${activeTransit.orderNo} (${activeTransit.fromWarehouse?.name ?? "Source"} → ${activeTransit.toWarehouse?.name ?? "Destination"})`
        : " on a Stock Transfer";
      return errorResponse(
        `Cycle ${unit.unitCode} (${unit.product.name}) is currently in transit${routeInfo}. Scan and complete Receive Stock on that transfer first.`,
        409
      );
    }

    const activeBenchTask = unit.assemblyTasks[0] ?? null;
    if (activeBenchTask || unit.status === "IN_ASSEMBLY") {
      const mech = activeBenchTask?.assignedTo?.name ? ` with ${activeBenchTask.assignedTo.name}` : "";
      return errorResponse(
        `Cycle ${unit.unitCode} (${unit.product.name}) currently has an active workshop job (${activeBenchTask?.activityType ?? "ASSEMBLY"}${mech}). Complete it in Assembly first.`,
        409
      );
    }

    if (unit.status === "EXPECTED") {
      return errorResponse(
        `Cycle ${unit.unitCode} has not arrived into stock yet — scan and receive it on Inward first.`,
        409
      );
    }

    if (unit.status === "SOLD") {
      return errorResponse(
        `Cycle ${unit.unitCode} is already SOLD${unit.saleInvoiceNo ? ` (Invoice ${unit.saleInvoiceNo})` : ""} and cannot be handed over again.`,
        409
      );
    }

    if (unit.status === "RESET" || unit.status === "LOST") {
      return errorResponse(
        `Cycle ${unit.unitCode} is currently marked ${unit.status} in stock. Re-induct it via Stock / Stock Audit first so inventory stays accurate.`,
        409
      );
    }

    if (!(LIVE_UNIT_STATUSES as readonly string[]).includes(unit.status)) {
      return errorResponse(
        `Cycle ${unit.unitCode} is currently ${unit.status.toLowerCase()} and cannot be handed over.`,
        409
      );
    }

    if (activeWarehouseId && unit.warehouseId !== activeWarehouseId) {
      return errorResponse(
        `Cycle ${unit.unitCode} is currently in ${unit.warehouse.name} (${unit.warehouse.kind === "GODOWN" ? "Godown" : "other store"}), not ${activeWarehouseName ?? "this Showroom"}. Use Stock Transfer first!`,
        409
      );
    }

    let clearStaleReservation = false;
    if (unit.reservedForDeliveryId && unit.reservedForDeliveryId !== delivery.id) {
      const otherStatus = unit.reservedForDelivery?.status;
      if (otherStatus && ["DELIVERED", "WALK_OUT", "CANCELLED"].includes(otherStatus)) {
        clearStaleReservation = true;
      } else {
        const ref = unit.reservedForDelivery?.invoiceNo
          ? ` (${unit.reservedForDelivery.invoiceNo}${unit.reservedForDelivery.customerName ? ` · ${unit.reservedForDelivery.customerName}` : ""})`
          : "";
        return errorResponse(
          `Cycle ${unit.unitCode} is reserved for another active order${ref} and cannot be picked here.`,
          409
        );
      }
    }

    const matchingLines = rawLines.filter(
      (l) => (l.sku ?? "").trim().toUpperCase() === unit.product.sku.toUpperCase()
    );
    if (matchingLines.length === 0) {
      return errorResponse(
        `Wrong model scanned! ${unit.unitCode} is ${unit.product.name} (${unit.product.sku}), which is NOT on invoice ${delivery.invoiceNo}.`,
        409
      );
    }

    const totalNeededForSku = matchingLines.reduce((s, l) => s + Math.max(1, Number(l.quantity ?? 1)), 0);
    const existingScansForProduct = await prisma.deliveryUnitScan.findMany({
      where: { deliveryId: id, productId: unit.productId },
      select: { id: true, scannedSerial: true, quantity: true, isBoxPiece: true },
    });

    const alreadyThisUnit = existingScansForProduct.find(
      (s) => s.scannedSerial.toUpperCase() === unit.unitCode.toUpperCase()
    );
    const otherScannedQty = existingScansForProduct
      .filter((s) => s.scannedSerial.toUpperCase() !== unit.unitCode.toUpperCase())
      .reduce((sum, s) => sum + s.quantity, 0);

    if (alreadyThisUnit && alreadyThisUnit.isBoxPiece === Boolean(input.isBoxPiece)) {
      return errorResponse(
        `Cycle ${unit.unitCode} is already scanned for invoice ${delivery.invoiceNo}.`,
        409
      );
    }

    if (!alreadyThisUnit && otherScannedQty >= totalNeededForSku) {
      return errorResponse(
        `All ${totalNeededForSku} unit(s) for ${unit.product.name} are already scanned.`,
        409
      );
    }

    // Strict Serial Match + Manager Swap Override (R4)
    const billedSerialsForSku = [
      ...new Set([
        ...matchingLines.flatMap((l) => l.serialNumbers ?? []),
        ...delivery.reservedUnits
          .filter((ru) => ru.productId === unit.productId)
          .map((ru) => ru.unitCode),
      ]),
    ];

    let billedSerialMatched: string | null = null;
    let swappedByManagerId: string | null = null;
    let swapReason: string | null = null;
    let legacySerialReconciled = false;

    if (billedSerialsForSku.length > 0) {
      const exactHit = billedSerialsForSku.find((sn) =>
        serialsMatchForSku(sn, unit.unitCode, unit.product.sku)
      );
      if (exactHit) {
        billedSerialMatched = exactHit;
      } else {
        const expectedCode = billedSerialsForSku[0];
        const expectedCandidates = billedSerialsForSku.flatMap((sn) =>
          serialLookupCandidates(sn, unit.product.sku)
        );
        const expectedUnit = await prisma.inventoryUnit.findFirst({
          where: {
            OR: expectedCandidates.map((code) => ({
              unitCode: { equals: code, mode: "insensitive" as const },
            })),
            ...(activeWarehouseId ? { warehouseId: activeWarehouseId } : {}),
            status: { in: LIVE_UNIT_STATUSES },
          },
          select: { unitCode: true, bin: { select: { code: true } } },
        });

        if (!expectedUnit) {
          // Zoho billed a legacy/untracked serial (not present as a live unit in this showroom),
          // while staff scanned a real live unit of the exact same SKU on the floor.
          billedSerialMatched = expectedCode;
          swapReason = `Zoho serial ${expectedCode} not in local showroom stock — matched physical ${unit.unitCode}`;
          legacySerialReconciled = true;
        } else {
          const canApprove = await userCan(user.id, "deliveries", "approve");

          if (!input.managerOverride) {
            log.warn("strict serial mismatch blocked", {
              deliveryId: id,
              invoiceNo: delivery.invoiceNo,
              billedSerial: expectedCode,
              scannedSerial: unit.unitCode,
            });
            return NextResponse.json(
              {
                success: false,
                error: `Serial Mismatch! Invoice ${delivery.invoiceNo} billed ${expectedCode}${
                  expectedUnit.bin?.code ? ` (in Bin ${expectedUnit.bin.code})` : ""
                }, but you scanned ${unit.unitCode}${unit.bin?.code ? ` (Bin ${unit.bin.code})` : ""}.`,
                data: {
                  code: "SERIAL_MISMATCH",
                  mismatch: {
                    billedSerial: expectedCode,
                    billedBin: expectedUnit.bin?.code ?? null,
                    scannedSerial: unit.unitCode,
                    scannedBin: unit.bin?.code ?? null,
                    canApprove,
                  },
                },
              },
              { status: 409 }
            );
          }

          if (!canApprove) {
            return errorResponse("Only a Manager can approve a serial number swap.", 403);
          }
          if (!input.swapReason || input.swapReason.trim().length < 3) {
            return errorResponse("Enter a reason for swapping the billed serial number.", 400);
          }
          billedSerialMatched = expectedCode;
          swappedByManagerId = user.id;
          swapReason = input.swapReason.trim();
        }
      }
    }

    if (unit.unitCondition !== "SELL") {
      return errorResponse(
        `Cycle ${unit.unitCode} is marked ${unit.unitCondition} (non-sellable) and cannot be scanned for customer dispatch.`,
        409
      );
    }

    // Box-Piece (Unassembled) vs Assembled + Final QC Verification
    const isBuiltOrExempt = Boolean(unit.assembledAt) || unit.nonAssemblable;
    if (!isBuiltOrExempt && !input.isBoxPiece) {
      return NextResponse.json(
        {
          success: false,
          error: `Cycle ${unit.unitCode} (${unit.product.name}) is Unassembled (in Box). Assemble it first, OR turn ON "📦 Deliver as Box Piece (Unassembled)" to track this as a Box-Piece delivery.`,
          data: {
            code: "UNASSEMBLED_NEEDS_BOX_PIECE",
            unitCode: unit.unitCode,
            productName: unit.product.name,
          },
        },
        { status: 409 }
      );
    }

    const effectiveBoxPiece = !isBuiltOrExempt ? true : Boolean(input.isBoxPiece);

    if (!effectiveBoxPiece && !unit.nonAssemblable) {
      if (!unit.lastFinalQcAt) {
        const [canApproveAsm, canEditCustodian] = await Promise.all([
          userCan(user.id, "assembly", "approve"),
          userCan(user.id, "custodian", "edit"),
        ]);
        return NextResponse.json(
          {
            success: false,
            error: `Final QC (6-point safety check) has not passed for ${unit.unitCode}. Complete Final QC in Assembly before packing, dispatch, or walk-out.`,
            data: {
              code: "FINAL_QC_REQUIRED",
              unitId: unit.id,
              unitCode: unit.unitCode,
              productName: unit.product.name,
              canAssignQc: canApproveAsm || canEditCustodian,
            },
          },
          { status: 409 }
        );
      }
      if (unit.lastFinalQcDeliveryId && unit.lastFinalQcDeliveryId !== id) {
        const [canApproveAsm, canEditCustodian] = await Promise.all([
          userCan(user.id, "assembly", "approve"),
          userCan(user.id, "custodian", "edit"),
        ]);
        return NextResponse.json(
          {
            success: false,
            error: `Final QC on ${unit.unitCode} was passed for a different order — complete Final QC for ${delivery.invoiceNo} first.`,
            data: {
              code: "FINAL_QC_REQUIRED",
              unitId: unit.id,
              unitCode: unit.unitCode,
              productName: unit.product.name,
              canAssignQc: canApproveAsm || canEditCustodian,
            },
          },
          { status: 409 }
        );
      }
    }

    await prisma.$transaction(async (tx) => {
      if (clearStaleReservation) {
        await tx.inventoryUnit.update({
          where: { id: unit.id },
          data: { reservedForDeliveryId: null, reservedAt: null },
        });
      }
      if (legacySerialReconciled && billedSerialMatched) {
        await logActivity(tx, {
          module: "deliveries",
          action: "legacy_serial_matched",
          entityType: "Delivery",
          entityId: id,
          entityRef: delivery.invoiceNo,
          fromValue: billedSerialMatched,
          toValue: unit.unitCode,
          details: swapReason ?? undefined,
          userId: user.id,
          userName: user.name,
        });
      }
      if (swappedByManagerId && billedSerialMatched) {
        // Release old reserved unit & reserve the swapped unit
        await tx.inventoryUnit.updateMany({
          where: {
            reservedForDeliveryId: id,
            unitCode: { equals: billedSerialMatched, mode: "insensitive" },
          },
          data: { reservedForDeliveryId: null, reservedAt: null },
        });
        await tx.inventoryUnit.update({
          where: { id: unit.id },
          data: { reservedForDeliveryId: id, reservedAt: new Date() },
        });
        await logActivity(tx, {
          module: "deliveries",
          action: "serial_swap_approved",
          entityType: "Delivery",
          entityId: id,
          entityRef: delivery.invoiceNo,
          fromValue: billedSerialMatched,
          toValue: unit.unitCode,
          details: `Manager swap approved: ${swapReason}`,
          userId: user.id,
          userName: user.name,
        });
      }

      await tx.deliveryUnitScan.upsert({
        where: { deliveryId_scannedSerial: { deliveryId: id, scannedSerial: unit.unitCode } },
        update: {
          isBoxPiece: effectiveBoxPiece,
          fromBinId: unit.binId,
          swappedByManagerId: swappedByManagerId ?? undefined,
          swapReason: swapReason ?? undefined,
          scannedById: user.id,
          scannedAt: new Date(),
        },
        create: {
          deliveryId: id,
          unitId: unit.id,
          productId: unit.productId,
          sku: unit.product.sku,
          quantity: 1,
          billedSerial: billedSerialMatched,
          scannedSerial: unit.unitCode,
          fromBinId: unit.binId,
          isBoxPiece: effectiveBoxPiece,
          swappedByManagerId,
          swapReason,
          scannedById: user.id,
        },
      });

      const [boxCount, prevDelivery] = await Promise.all([
        tx.deliveryUnitScan.count({ where: { deliveryId: id, isBoxPiece: true } }),
        tx.delivery.findUnique({ where: { id }, select: { hasBoxPiece: true } }),
      ]);
      await tx.delivery.update({
        where: { id },
        data: {
          hasBoxPiece: boxCount > 0,
          ...(boxCount > 0 && !prevDelivery?.hasBoxPiece
            ? { boxPieceApprovedAt: null, boxPieceApprovedById: null }
            : {}),
        },
      });
    });

    const manifest = await computeManifest(id, user.id);
    if (manifest?.allVerified && !manifest.serialVerifiedAt) {
      const now = new Date();
      await prisma.delivery.update({
        where: { id },
        data: { serialVerifiedAt: now, serialVerifiedById: user.id },
      });
      manifest.serialVerifiedAt = now;
    }

    log.info("outward unit scanned", {
      deliveryId: id,
      invoiceNo: delivery.invoiceNo,
      unitCode: unit.unitCode,
      isBoxPiece: effectiveBoxPiece,
      swapped: Boolean(swappedByManagerId),
      allVerified: manifest?.allVerified ?? false,
    });

    return successResponse(manifest);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    if (error instanceof z.ZodError) {
      return errorResponse(error.issues[0]?.message ?? "Invalid scan input", 400);
    }
    const message = error instanceof Error ? error.message : "Failed to verify cycle barcode";
    log.error("scan-unit POST failed", { message });
    return errorResponse(message, 400);
  }
}

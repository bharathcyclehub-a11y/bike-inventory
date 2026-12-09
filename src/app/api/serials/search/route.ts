export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { LIVE_UNIT_STATUSES } from "@/lib/units";
import { createLogger } from "@/lib/logger";

const log = createLogger("api:serials:search");

export async function GET(req: NextRequest) {
  try {
    await requireFeature("stock", "view");
    const { searchParams } = new URL(req.url);
    const code = searchParams.get("code")?.trim();

    if (!code || code.length < 2) {
      return errorResponse("Search code must be at least 2 characters", 400);
    }

    const cleanCode = code.toUpperCase().startsWith("UNIT:") ? code.slice(5).trim() : code;

    const [units, legacySerials, products] = await Promise.all([
      prisma.inventoryUnit.findMany({
        where: {
          unitCode: { contains: cleanCode, mode: "insensitive" },
        },
        include: {
          product: { select: { name: true, sku: true, sellingPrice: true, mrp: true } },
          bin: { select: { code: true, location: true } },
          warehouse: { select: { name: true } },
        },
        take: 25,
        orderBy: { unitCode: "asc" },
      }),
      prisma.serialItem.findMany({
        where: {
          OR: [
            { serialCode: { contains: cleanCode, mode: "insensitive" } },
            { barcodeData: { contains: cleanCode, mode: "insensitive" } },
          ],
        },
        include: {
          product: { select: { name: true, sku: true, sellingPrice: true, mrp: true } },
          bin: { select: { code: true, location: true } },
        },
        take: 15,
        orderBy: { serialCode: "asc" },
      }),
      prisma.product.findMany({
        where: {
          status: "ACTIVE",
          OR: [
            { sku: { contains: cleanCode, mode: "insensitive" } },
            { name: { contains: cleanCode, mode: "insensitive" } },
          ],
        },
        select: {
          id: true,
          sku: true,
          name: true,
          currentStock: true,
          sellingPrice: true,
          mrp: true,
          bin: { select: { code: true, location: true } },
        },
        take: 10,
        orderBy: { name: "asc" },
      }),
    ]);

    const mappedUnits = units.map((u) => ({
      id: u.id,
      serialCode: u.unitCode,
      status: (LIVE_UNIT_STATUSES as readonly string[]).includes(u.status) ? "IN_STOCK" : u.status,
      condition: u.soldAsBoxPiece
        ? "BOX PIECE"
        : u.assembledAt || u.nonAssemblable
          ? "ASSEMBLED"
          : "UNASSEMBLED",
      soldAsBoxPiece: u.soldAsBoxPiece,
      receivedAt: u.createdAt,
      soldAt: u.soldAt,
      customerName: u.customerName,
      product: u.product,
      bin: u.bin ? { code: `${u.bin.code} (${u.warehouse.name})`, location: u.warehouse.name } : null,
    }));

    const seen = new Set(mappedUnits.map((u) => u.serialCode.toUpperCase()));
    const serials = [
      ...mappedUnits,
      ...legacySerials.filter((s) => !seen.has(s.serialCode.toUpperCase())),
    ];

    return successResponse({ serials, products });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    const message = error instanceof Error ? error.message : "Failed to search";
    log.error("serials search failed", { message });
    return errorResponse(message, 500);
  }
}

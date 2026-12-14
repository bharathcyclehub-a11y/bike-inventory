export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { requireAnyFeature, AuthError } from "@/lib/auth-helpers";
import { errorResponse, successResponse } from "@/lib/api-utils";
import {
  deleteLearnedAlias,
  loadLearnedAliases,
  saveLearnedAliasesBatch,
} from "@/lib/invoice-extraction/learned-aliases";

export async function GET(req: NextRequest) {
  try {
    await requireAnyFeature([
      { module: "inbound", action: "view" },
      { module: "purchase_orders", action: "view" },
    ]);
    const vendorId = new URL(req.url).searchParams.get("vendorId")?.trim() || null;
    const all = await loadLearnedAliases();
    const filtered = vendorId
      ? all.filter((e) => e.vendorId === vendorId || e.vendorId === null)
      : all;
    return successResponse({ aliases: filtered.slice(0, 100), total: all.length });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Could not load learned matches", 500);
  }
}

export async function POST(req: NextRequest) {
  try {
    await requireAnyFeature([
      { module: "inbound", action: "create" },
      { module: "purchase_orders", action: "create" },
    ]);
    const body = (await req.json()) as {
      vendorId?: string | null;
      vendorName?: string | null;
      rawLineName?: string;
      productId?: string | null;
    };

    const rawLineName = (body?.rawLineName || "").trim();
    if (rawLineName.length < 2) {
      return errorResponse("Line item name must be at least 2 characters", 400);
    }

    let productSku: string | null = null;
    let productName: string | null = null;
    const productId = body?.productId?.trim() || null;

    if (productId) {
      const prod = await prisma.product.findFirst({
        where: { id: productId, status: "ACTIVE" },
        select: { id: true, sku: true, name: true },
      });
      if (!prod) {
        return errorResponse("Selected product is inactive or no longer exists", 409);
      }
      productSku = prod.sku;
      productName = prod.name;
    }

    let vendorName = body?.vendorName?.trim() || null;
    const vendorId = body?.vendorId?.trim() || null;
    if (vendorId && !vendorName) {
      const v = await prisma.vendor.findUnique({ where: { id: vendorId }, select: { name: true } });
      vendorName = v?.name ?? null;
    }

    const updated = await saveLearnedAliasesBatch([
      {
        vendorId,
        vendorName,
        rawLineName,
        productId,
        productSku,
        productName,
      },
    ]);

    return successResponse({
      aliases: vendorId
        ? updated.filter((e) => e.vendorId === vendorId || e.vendorId === null).slice(0, 100)
        : updated.slice(0, 100),
      total: updated.length,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Could not save learned match", 500);
  }
}

export async function DELETE(req: NextRequest) {
  try {
    await requireAnyFeature([
      { module: "inbound", action: "create" },
      { module: "purchase_orders", action: "create" },
    ]);
    const key = new URL(req.url).searchParams.get("key")?.trim() || "";
    if (!key) return errorResponse("Missing alias key", 400);
    const updated = await deleteLearnedAlias(key);
    return successResponse({ aliases: updated.slice(0, 100), total: updated.length });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Could not remove learned match", 500);
  }
}

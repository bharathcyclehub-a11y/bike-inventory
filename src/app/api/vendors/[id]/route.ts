export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { vendorUpdateSchema } from "@/lib/validations";
import { requireAnyFeature, requireFeature, AuthError } from "@/lib/auth-helpers";
import { createLogger } from "@/lib/logger";
import { computeVendorCanonicalLedger } from "@/lib/accounts/payables-engine";

const log = createLogger("vendors:detail");

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await requireAnyFeature([
      { module: "vendors", action: "view" },
      { module: "vendor_ledgers", action: "view" },
      { module: "bills", action: "view" },
    ]);
    const { id } = await params;

    const [vendor, canonicalLedger, payments, statements, uploads] = await Promise.all([
      prisma.vendor.findUnique({
        where: { id },
        include: {
          purchaseOrders: { orderBy: { createdAt: "desc" }, take: 50, include: { items: true } },
          bills: {
            orderBy: { dueDate: "asc" },
            take: 200,
            include: {
              payments: { where: { reversedAt: null } },
              paymentAllocations: { where: { reversedAt: null } },
              inboundShipment: { select: { id: true, shipmentNo: true, status: true } },
            },
          },
          credits: {
            orderBy: { creditDate: "desc" },
            take: 100,
            include: { bill: { select: { id: true, billNo: true } } },
          },
          brands: {
            select: { isPrimary: true, brand: { select: { id: true, name: true } } },
            orderBy: { brand: { name: "asc" } },
          },
          ledgerProfile: true,
          ledgerGaps: { orderBy: { number: "asc" }, take: 100 },
          _count: { select: { issues: true } },
        },
      }),
      computeVendorCanonicalLedger(prisma, id),
      prisma.vendorPayment.findMany({
        where: { vendorId: id },
        orderBy: { paymentDate: "desc" },
        take: 100,
        include: {
          bill: { select: { id: true, billNo: true } },
          allocations: {
            include: { bill: { select: { id: true, billNo: true } } },
          },
          recordedBy: { select: { name: true } },
        },
      }),
      prisma.brandStatement.findMany({
        where: { vendorId: id },
        orderBy: { statementDate: "desc" },
        take: 30,
        include: {
          importedBy: { select: { name: true } },
          importBatch: { select: { id: true, batchNo: true, status: true } },
          _count: { select: { entries: true } },
        },
      }),
      prisma.ledgerUpload.findMany({
        where: { vendorId: id, deletedAt: null },
        orderBy: { createdAt: "desc" },
        take: 30,
        include: { uploadedBy: { select: { name: true } } },
      }),
    ]);

    if (!vendor) return errorResponse("Vendor not found", 404);

    // Flatten brands to `{ id, name, isPrimary }` so <VendorBrands> never renders blank chips!
    const flatBrands = vendor.brands.map((bv) => ({
      id: bv.brand.id,
      name: bv.brand.name,
      isPrimary: bv.isPrimary,
    }));

    return successResponse({
      ...vendor,
      brands: flatBrands,
      payments,
      statements,
      uploads,
      canonicalLedger,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("vendor fetch failed", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse(error instanceof Error ? error.message : "Failed to fetch vendor", 500);
  }
}

export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireFeature("vendors", "edit");
    const { id } = await params;
    const body = await req.json();
    const parsed = vendorUpdateSchema.parse(body);

    const data: Prisma.VendorUpdateInput = { ...parsed };
    for (const key of ["contactPerson", "contactDesignation", "phone", "email", "whatsappNumber"] as const) {
      if (parsed[key] !== undefined) data[key] = parsed[key]?.trim() || null;
    }
    if (parsed.openingBalanceVerified !== undefined) {
      data.openingBalanceVerified = parsed.openingBalanceVerified;
      data.openingBalanceVerifiedAt = parsed.openingBalanceVerified ? new Date() : null;
      data.openingBalanceVerifiedById = parsed.openingBalanceVerified ? user.id : null;
    }
    // Changing openingBalance resets verification unless explicitly verified in same call
    if (parsed.openingBalance !== undefined && parsed.openingBalanceVerified === undefined) {
      data.openingBalanceVerified = false;
      data.openingBalanceVerifiedAt = null;
      data.openingBalanceVerifiedById = null;
    }

    const vendor = await prisma.vendor.update({ where: { id }, data });

    log.info("vendor updated", { vendorId: id, fields: Object.keys(data) });
    return successResponse(vendor);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.warn("vendor update failed", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse(error instanceof Error ? error.message : "Failed to update vendor", 400);
  }
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await requireFeature("vendors", "delete");
    const { id } = await params;

    await prisma.vendor.update({ where: { id }, data: { isActive: false } });
    return successResponse({ deleted: true });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.warn("vendor deactivate failed", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse(error instanceof Error ? error.message : "Failed to deactivate vendor", 400);
  }
}

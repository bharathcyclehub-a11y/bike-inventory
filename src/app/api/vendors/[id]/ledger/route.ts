export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireAnyFeature, AuthError } from "@/lib/auth-helpers";
import { computeVendorCanonicalLedger } from "@/lib/accounts/payables-engine";

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await requireAnyFeature([
      { module: "vendor_ledgers", action: "view" },
      { module: "vendors", action: "view" },
      { module: "bills", action: "view" },
    ]);
    const { id } = await params;
    const billedToParam = req.nextUrl.searchParams.get("billedTo");
    const billedTo =
      billedToParam === "HUB" || billedToParam === "CENTRE" ? billedToParam : null;
    const limitParam = Number(req.nextUrl.searchParams.get("limit") || 0);

    const ledger = await computeVendorCanonicalLedger(prisma, id, {
      billedTo,
      limit: limitParam > 0 ? limitParam : undefined,
    });
    if (!ledger) return errorResponse("Vendor not found", 404);

    return successResponse(ledger);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed to fetch ledger", 500);
  }
}

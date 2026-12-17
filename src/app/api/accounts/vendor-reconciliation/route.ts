export const dynamic = "force-dynamic";

import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireAnyFeature, AuthError } from "@/lib/auth-helpers";
import { computeVendorReconciliationMatrix } from "@/lib/accounts/vendor-reconciliation";

export async function GET() {
  try {
    await requireAnyFeature([
      { module: "accounts", action: "view" },
      { module: "payables", action: "view" },
      { module: "bills", action: "view" },
      { module: "vendor_ledgers", action: "view" },
    ]);

    const matrix = await computeVendorReconciliationMatrix(prisma);
    return successResponse(matrix);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(
      error instanceof Error ? error.message : "Failed to compute vendor reconciliation matrix",
      500
    );
  }
}

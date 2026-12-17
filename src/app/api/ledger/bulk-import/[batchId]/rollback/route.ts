export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireAnyFeature, AuthError } from "@/lib/auth-helpers";
import { rollbackLedgerImportBatch } from "@/lib/brand-ledger/deterministic-ledger-parser";

const rollbackSchema = z.object({
  reason: z.string().trim().min(3, "Provide a rollback reason (at least 3 characters)"),
});

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ batchId: string }> }
) {
  try {
    const user = await requireAnyFeature([
      { module: "vendor_ledgers", action: "approve" },
      { module: "vendor_ledgers", action: "edit" },
      { module: "brand_ledger", action: "delete" },
      { module: "bills", action: "approve" },
    ]);
    const { batchId } = await params;
    const body = rollbackSchema.parse(await req.json());

    const res = await rollbackLedgerImportBatch(prisma, {
      batchId,
      reason: body.reason,
      userId: user.id,
      userName: user.name,
    });

    return successResponse(res);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    if (error instanceof z.ZodError) {
      return errorResponse(error.issues[0]?.message || "Invalid rollback request", 400);
    }
    return errorResponse(
      error instanceof Error ? error.message : "Failed to rollback import batch",
      400
    );
  }
}

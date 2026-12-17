export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireAnyFeature, AuthError } from "@/lib/auth-helpers";
import { logActivity } from "@/lib/activity-log";

export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await requireAnyFeature([
      { module: "bank_reconciliation", action: "edit" },
      { module: "bills", action: "delete" },
      { module: "bills", action: "edit" },
    ]);
    const { id } = await params;

    const stmt = await prisma.bankStatement.findUnique({
      where: { id },
      select: {
        id: true,
        bank: true,
        fileName: true,
        txnCount: true,
        transactions: {
          where: {
            OR: [
              { confirmedPaymentId: { not: null } },
              { confirmedExpenseId: { not: null } },
              { matchStatus: { in: ["MATCHED", "EXPENSE", "PARTIALLY_MATCHED"] } },
            ],
          },
          select: { id: true },
          take: 1,
        },
      },
    });

    if (!stmt) return errorResponse("Bank statement not found", 404);
    if (stmt.transactions.length > 0) {
      return errorResponse(
        "Cannot delete a bank statement that already has confirmed vendor payments or expenses. Reverse those transactions first.",
        409
      );
    }

    await prisma.$transaction(async (tx) => {
      await tx.bankStatement.delete({ where: { id } });
      await logActivity(tx, {
        module: "bank_reconciliation",
        action: "statement_deleted",
        entityType: "BankStatement",
        entityId: id,
        entityRef: stmt.fileName,
        details: `Removed unconfirmed ${stmt.bank} statement "${stmt.fileName}" (${stmt.txnCount} unconfirmed rows)`,
        userId: user.id,
        userName: user.name,
      });
    });

    return successResponse({ deleted: true });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(
      error instanceof Error ? error.message : "Failed to remove bank statement",
      500
    );
  }
}

export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";

/**
 * GET /api/reports/p2/po-audit?days=30
 * #24 PO Workflow Audit:
 * Traces all positive stock entry paths (PO/Inbound, Zoho, TempStock, QuickAdd, StockCount, Returns)
 * and distinguishes PO-backed receipts, authorized exceptions, and unexplained PO bypasses.
 */
export async function GET(req: NextRequest) {
  try {
    await requireFeature("reports", "view");
    const days = Math.min(180, Math.max(7, parseInt(new URL(req.url).searchParams.get("days") || "30", 10) || 30));
    const since = new Date(Date.now() - days * 86_400_000);

    const [txns, shipments, pos] = await Promise.all([
      prisma.inventoryTransaction.findMany({
        where: {
          createdAt: { gte: since },
          OR: [{ type: "INWARD" }, { type: "ADJUSTMENT", quantity: { gt: 0 } }],
        },
        orderBy: { createdAt: "desc" },
        take: 300,
        select: {
          id: true,
          type: true,
          quantity: true,
          referenceNo: true,
          notes: true,
          createdAt: true,
          product: { select: { sku: true, name: true } },
          user: { select: { name: true } },
        },
      }),
      prisma.inboundShipment.findMany({
        where: { createdAt: { gte: since } },
        select: { id: true, shipmentNo: true, billNo: true, vendorId: true },
      }),
      prisma.purchaseOrder.findMany({
        where: { createdAt: { gte: since } },
        select: { id: true, poNumber: true, status: true },
      }),
    ]);

    const shipmentRefs = new Set(shipments.flatMap((s) => [s.shipmentNo, s.billNo]));
    const poRefs = new Set(pos.map((p) => p.poNumber));

    type AuditClass = "PO_BACKED" | "INBOUND_ONLY" | "AUTHORIZED_EXCEPTION" | "UNEXPLAINED_BYPASS";
    const rows = txns.map((t) => {
      const notes = t.notes || "";
      const ref = t.referenceNo || "";
      let classification: AuditClass = "UNEXPLAINED_BYPASS";
      let entryPath = "Unknown";

      if (poRefs.has(ref) || /^PO-/.test(ref) || /\bPO-[A-Z0-9-]+/.test(notes)) {
        classification = "PO_BACKED";
        entryPath = "PO Receipt";
      } else if (shipmentRefs.has(ref) || notes.includes("[INBOUND]") || /^IB-/.test(ref)) {
        classification = "INBOUND_ONLY";
        entryPath = "Inbound Only (No PO)";
      } else if (notes.includes("[SALES_RETURN]")) {
        classification = "AUTHORIZED_EXCEPTION";
        entryPath = "Sales Return";
      } else if (notes.includes("[TEMP_STOCK]")) {
        classification = "AUTHORIZED_EXCEPTION";
        entryPath = "Temp Stock (Approved)";
      } else if (notes.includes("[STOCK_COUNT]")) {
        classification = "AUTHORIZED_EXCEPTION";
        entryPath = "Stock Audit Correction";
      } else if (notes.includes("[QUICK_ADD]") || /^QA-/.test(ref)) {
        classification = "AUTHORIZED_EXCEPTION";
        entryPath = "Quick Add";
      } else if (notes.includes("[ZOHO]")) {
        classification = "AUTHORIZED_EXCEPTION";
        entryPath = "Zoho Sync";
      }

      return {
        id: t.id,
        createdAt: t.createdAt.toISOString(),
        sku: t.product.sku,
        productName: t.product.name,
        type: t.type,
        quantity: t.quantity,
        referenceNo: t.referenceNo,
        entryPath,
        classification,
        userName: t.user?.name ?? "System",
        notes: t.notes,
      };
    });

    return successResponse({
      days,
      summary: {
        totalPositiveEntries: rows.length,
        poBackedCount: rows.filter((r) => r.classification === "PO_BACKED").length,
        inboundOnlyCount: rows.filter((r) => r.classification === "INBOUND_ONLY").length,
        authorizedExceptionCount: rows.filter((r) => r.classification === "AUTHORIZED_EXCEPTION").length,
        unexplainedBypassCount: rows.filter((r) => r.classification === "UNEXPLAINED_BYPASS").length,
      },
      rows,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed to load PO workflow audit", 500);
  }
}

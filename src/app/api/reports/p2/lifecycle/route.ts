export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { getUserSiteScope, scopedStoreIds } from "@/lib/site-scope";

/**
 * GET /api/reports/p2/lifecycle?q=<unitCode|frameNumber|sku>
 * #23 Product Lifecycle:
 * Follows PO -> Inbound Receipt -> Put-away -> Transfer -> Assembly/QC -> Handover
 * by serial or SKU, reusing existing barcode/unit history and flagging broken links.
 */
export async function GET(req: NextRequest) {
  try {
    const user = await requireFeature("stock", "view");
    const scope = getUserSiteScope(user);
    const stores = scopedStoreIds(scope);
    const q = (new URL(req.url).searchParams.get("q") || "").trim();

    const siteWhere =
      scope.warehouseIds.length > 0
        ? { warehouseId: { in: scope.warehouseIds } }
        : stores.length > 0
          ? { warehouse: { storeId: { in: stores } } }
          : {};

    const units = await prisma.inventoryUnit.findMany({
      where: {
        ...siteWhere,
        ...(q
          ? {
              OR: [
                { unitCode: { contains: q, mode: "insensitive" } },
                { frameNumber: { contains: q, mode: "insensitive" } },
                { product: { sku: { contains: q, mode: "insensitive" } } },
              ],
            }
          : {}),
      },
      orderBy: { updatedAt: "desc" },
      take: q ? 25 : 15,
      select: {
        id: true,
        unitCode: true,
        frameNumber: true,
        status: true,
        unitCondition: true,
        receivedAt: true,
        assembledAt: true,
        lastFinalQcAt: true,
        saleInvoiceNo: true,
        soldAt: true,
        createdAt: true,
        product: { select: { id: true, sku: true, name: true } },
        warehouse: { select: { name: true } },
        bin: { select: { code: true } },
        inboundShipment: {
          select: {
            id: true,
            shipmentNo: true,
            billNo: true,
            billDate: true,
            deliveredAt: true,
            putawayAt: true,
          },
        },
        sourceTransaction: {
          select: { id: true, type: true, referenceNo: true, createdAt: true },
        },
        movements: {
          orderBy: { createdAt: "asc" },
          select: {
            createdAt: true,
            reason: true,
            fromBin: { select: { code: true } },
            toBin: { select: { code: true } },
          },
        },
        transferItems: {
          orderBy: { transferOrder: { createdAt: "asc" } },
          select: {
            transferOrder: {
              select: {
                orderNo: true,
                status: true,
                fromWarehouse: { select: { name: true } },
                toWarehouse: { select: { name: true } },
                dispatchedAt: true,
                receivedAt: true,
              },
            },
          },
        },
        assemblyTasks: {
          orderBy: { createdAt: "asc" },
          select: {
            activityType: true,
            status: true,
            qcPassed: true,
            completedAt: true,
            assignedTo: { select: { name: true } },
          },
        },
        deliveryScans: {
          orderBy: { scannedAt: "asc" },
          select: {
            scannedAt: true,
            delivery: { select: { invoiceNo: true, status: true, deliveredAt: true } },
          },
        },
      },
    });

    const rows = units.map((u) => {
      const brokenLinks: string[] = [];
      if (!u.inboundShipment && !u.sourceTransaction) brokenLinks.push("MISSING_INBOUND_OR_LEDGER_SOURCE");
      if (["PUT_AWAY", "ASSEMBLED"].includes(u.status) && !u.bin) brokenLinks.push("MISSING_BIN");
      if (u.status === "SOLD" && !u.lastFinalQcAt && u.deliveryScans.length > 0) {
        brokenLinks.push("SOLD_WITHOUT_FINAL_QC_STAMP");
      }
      if (u.status === "LOST" || u.status === "RESET") brokenLinks.push(`RETIRED_${u.status}`);

      const stages: Array<{ stage: string; timestamp: string | null; detail: string }> = [];
      if (u.inboundShipment) {
        stages.push({
          stage: "Inbound Receipt",
          timestamp: (u.inboundShipment.deliveredAt ?? u.inboundShipment.billDate).toISOString(),
          detail: `${u.inboundShipment.shipmentNo} (Bill ${u.inboundShipment.billNo})`,
        });
      } else if (u.sourceTransaction) {
        stages.push({
          stage: "Source Entry",
          timestamp: u.sourceTransaction.createdAt.toISOString(),
          detail: `${u.sourceTransaction.type} (${u.sourceTransaction.referenceNo ?? "No ref"})`,
        });
      }
      for (const m of u.movements) {
        stages.push({
          stage: "Bin Move",
          timestamp: m.createdAt.toISOString(),
          detail: `${m.fromBin?.code ?? "None"} → ${m.toBin?.code ?? "None"}${m.reason ? ` (${m.reason})` : ""}`,
        });
      }
      for (const tr of u.transferItems) {
        stages.push({
          stage: "Transfer",
          timestamp: (tr.transferOrder.receivedAt ?? tr.transferOrder.dispatchedAt)?.toISOString() ?? null,
          detail: `${tr.transferOrder.orderNo}: ${tr.transferOrder.fromWarehouse?.name ?? "?"} → ${tr.transferOrder.toWarehouse?.name ?? "?"} (${tr.transferOrder.status})`,
        });
      }
      for (const t of u.assemblyTasks) {
        stages.push({
          stage: t.activityType,
          timestamp: t.completedAt ? t.completedAt.toISOString() : null,
          detail: `${t.status}${t.assignedTo ? ` by ${t.assignedTo.name}` : ""}${t.qcPassed !== null ? ` · QC ${t.qcPassed ? "PASS" : "FAIL"}` : ""}`,
        });
      }
      for (const ds of u.deliveryScans) {
        stages.push({
          stage: "Delivery Handover",
          timestamp: (ds.delivery.deliveredAt ?? ds.scannedAt).toISOString(),
          detail: `${ds.delivery.invoiceNo} (${ds.delivery.status})`,
        });
      }

      return {
        id: u.id,
        unitCode: u.unitCode,
        frameNumber: u.frameNumber,
        sku: u.product.sku,
        productName: u.product.name,
        status: u.status,
        unitCondition: u.unitCondition,
        warehouseName: u.warehouse.name,
        binCode: u.bin?.code ?? null,
        saleInvoiceNo: u.saleInvoiceNo,
        brokenLinks,
        stages,
      };
    });

    return successResponse({
      query: q,
      totalReturned: rows.length,
      brokenLinkUnits: rows.filter((r) => r.brokenLinks.length > 0).length,
      rows,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed to load lifecycle report", 500);
  }
}

export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireAuth, AuthError } from "@/lib/auth-helpers";
import { getAccess, userCan } from "@/lib/rbac";
import { canAccessWarehouse, getUserSiteScope, scopedStoreIds } from "@/lib/site-scope";
import { getEligibleActivities } from "@/lib/units/activity-eligibility";
import { extractPublicQrToken } from "@/lib/barcode/qr-token";
import { resolveInventoryUnitByScan } from "@/lib/units/barcode-resolution";
import { computeNonOverlappingLocationHistory } from "@/lib/barcode/location-history";
import { LIVE_UNIT_STATUSES } from "@/lib/units/constants";
import { createLogger } from "@/lib/logger";

const log = createLogger("api:units:lookup");

export interface BarcodeTimelineEvent {
  id: string;
  at: string | null;
  kind:
    | "PO"
    | "CREATED"
    | "INWARD"
    | "TRANSFER"
    | "BIN_MOVE"
    | "DISPLAY"
    | "ASSEMBLED"
    | "QC"
    | "CONDITION"
    | "AUDIT"
    | "OUTBOUND"
    | "RETURN"
    | "SERVICE"
    | "COMPLAINT";
  title: string;
  subtitle: string;
  reference: string | null;
  actor: string | null;
  evidenceMissing?: boolean;
  /** Admin-only mechanic timing metadata; omitted on the server for non-admins. */
  timing?: {
    startedAt: string | null;
    completedAt: string | null;
    activeSeconds: number | null;
    holdSeconds: number;
  };
}

/**
 * GET /api/units/lookup?code=...
 *
 * Extended Barcode Details lookup:
 * - Resolves exact InventoryUnit (unitCode, frameNumber, or /p/[token]),
 *   genuine Batch (SerialItem.batchNo), Shipment/Bill (InboundShipment), or SKU/Product.
 * - Computes non-overlapping location history & dwell times (no double-counting).
 * - Includes PO -> Inward -> Transfers -> Bin Moves -> Assembly/Display/QC -> Condition -> Audits ->
 *   Sale/Handover -> Returns -> Service/Complaints.
 * - Enforces site scope, financial permissions (cost_price/bills), and admin-only mechanic timings.
 */
export async function GET(req: NextRequest) {
  try {
    const user = await requireAuth();
    const [access, canStock, canBarcode, canAudit, canAssembly, canCustodian, canCostPrice, canBills] =
      await Promise.all([
        getAccess(user.id),
        userCan(user.id, "stock", "view"),
        userCan(user.id, "barcode", "view"),
        userCan(user.id, "stock_audit", "view"),
        userCan(user.id, "assembly", "view"),
        userCan(user.id, "custodian", "view"),
        userCan(user.id, "cost_price", "view"),
        userCan(user.id, "bills", "view"),
      ]);

    if (!canStock && !canBarcode && !canAudit && !canAssembly && !canCustodian) {
      return errorResponse("Permission denied", 403);
    }

    const isAdminMechanicTimingAllowed = access.roleHierarchyLevel <= 1;

    let rawCode = req.nextUrl.searchParams.get("code")?.trim() || "";
    if (rawCode.toUpperCase().startsWith("UNIT:")) {
      rawCode = rawCode.slice(5).trim();
    }
    if (!rawCode) {
      return errorResponse("Barcode, SKU, frame, or batch is required", 400);
    }

    const qrToken = extractPublicQrToken(rawCode);
    const scope = getUserSiteScope(user);
    const stores = scopedStoreIds(scope);

    // 1. Exact + Legacy/QR/Frame InventoryUnit lookup (sold units remain searchable)
    const preferWarehouseId = scope.warehouseIds.length === 1 ? scope.warehouseIds[0] : null;
    const resolvedUnit = await resolveInventoryUnitByScan(
      prisma,
      rawCode,
      {
        include: {
          warehouse: { select: { id: true, storeId: true, name: true, code: true, kind: true } },
          bin: { select: { id: true, code: true, name: true, floor: true, isDisplayBin: true } },
          product: {
            select: {
              id: true,
              sku: true,
              name: true,
              color: true,
              sizeLabel: true,
              modelNumber: true,
              partNumber: true,
              imageUrls: true,
              mrp: true,
              sellingPrice: true,
              costPrice: canCostPrice,
              brand: { select: { name: true } },
              category: { select: { name: true } },
            },
          },
          inboundShipment: {
            select: {
              id: true,
              shipmentNo: true,
              billNo: true,
              billDate: true,
              createdAt: true,
              deliveredAt: true,
              putawayAt: true,
              vendorBill: {
                select: {
                  id: true,
                  billNo: true,
                  purchaseOrder: {
                    select: {
                      id: true,
                      poNumber: true,
                      orderDate: true,
                      status: true,
                      grandTotal: canBills,
                      vendor: { select: { name: true } },
                    },
                  },
                },
              },
            },
          },
          assembledBy: { select: { name: true } },
        },
      },
      { preferWarehouseId }
    );

    if (!resolvedUnit.ok && resolvedUnit.code === "PROMO_QR") {
      return errorResponse(resolvedUnit.reason, 400);
    }
    if (!resolvedUnit.ok && resolvedUnit.code === "AMBIGUOUS_LEGACY_BARCODE") {
      return errorResponse(resolvedUnit.reason, 409);
    }

    const unit = resolvedUnit.ok ? resolvedUnit.unit : null;

    if (unit) {
      if (!canAccessWarehouse(scope, unit.warehouse)) {
        return errorResponse(`Unit ${unit.unitCode} is in ${unit.warehouse.name}, outside your assigned location`, 403);
      }

      const [
        movements,
        transfers,
        assemblyTasks,
        deliveryScans,
        misplacedAudits,
        scannedAuditItems,
        complaints,
        serviceJobs,
        conditionAndReturnLogs,
      ] = await Promise.all([
        prisma.binMovementLog.findMany({
          where: { unitId: unit.id },
          include: {
            fromBin: { select: { code: true, isDisplayBin: true } },
            toBin: { select: { code: true, isDisplayBin: true } },
            movedBy: { select: { name: true } },
            warehouse: { select: { id: true, name: true } },
          },
          orderBy: { createdAt: "asc" },
          take: 100,
        }),
        prisma.transferOrderUnit.findMany({
          where: { unitId: unit.id },
          include: {
            transferOrder: {
              select: {
                id: true,
                orderNo: true,
                status: true,
                dispatchedAt: true,
                receivedAt: true,
                fromWarehouse: { select: { id: true, name: true } },
                toWarehouse: { select: { id: true, name: true } },
              },
            },
          },
          orderBy: { transferOrder: { createdAt: "asc" } },
          take: 50,
        }),
        prisma.assemblyTask.findMany({
          where: { unitId: unit.id },
          include: {
            assignedTo: { select: { name: true } },
            warehouse: { select: { name: true } },
          },
          orderBy: { createdAt: "asc" },
          take: 30,
        }),
        prisma.deliveryUnitScan.findMany({
          where: {
            OR: [
              { unitId: unit.id },
              { scannedSerial: { equals: unit.unitCode, mode: "insensitive" } },
            ],
          },
          include: {
            delivery: {
              select: {
                id: true,
                invoiceNo: true,
                customerName: true,
                status: true,
                deliveryZone: true,
                deliveredAt: true,
                reversePickup: true,
                scheduledDate: true,
              },
            },
            fromBin: { select: { code: true } },
          },
          orderBy: { scannedAt: "asc" },
          take: 20,
        }),
        prisma.stockCountMisplacedItem.findMany({
          where: { unitId: unit.id },
          include: {
            stockCount: { select: { countNo: true, title: true, status: true } },
            foundInBin: { select: { code: true } },
            homeBin: { select: { code: true } },
            movedBy: { select: { name: true } },
          },
          orderBy: { createdAt: "asc" },
          take: 20,
        }),
        prisma.stockCountItem.findMany({
          where: { scannedUnitIds: { has: unit.id } },
          include: {
            stockCount: { select: { countNo: true, title: true, status: true, createdAt: true, approvedAt: true } },
            bin: { select: { code: true } },
          },
          orderBy: { countedAt: "asc" },
          take: 20,
        }),
        prisma.complaint.findMany({
          where: { unitId: unit.id },
          orderBy: { createdAt: "asc" },
          take: 20,
        }),
        prisma.serviceJob.findMany({
          where: { unitId: unit.id },
          select: {
            id: true,
            tokenNumber: true,
            status: true,
            jobType: true,
            complaint: true,
            workDone: true,
            receivedAt: true,
            readyAt: true,
            deliveredAt: true,
          },
          orderBy: { receivedAt: "asc" },
          take: 20,
        }),
        prisma.activityLog.findMany({
          where: {
            entityType: "InventoryUnit",
            entityId: unit.id,
            action: { in: ["condition_changed", "unit_returned", "label_verified", "label_mismatch", "label_reprinted"] },
          },
          orderBy: { createdAt: "asc" },
          take: 50,
        }),
      ]);

      const events: BarcodeTimelineEvent[] = [];

      // PO (if linked via InboundShipment -> VendorBill -> PurchaseOrder)
      const po = unit.inboundShipment?.vendorBill?.purchaseOrder;
      if (po) {
        events.push({
          id: `po-${po.id}`,
          at: po.orderDate.toISOString(),
          kind: "PO",
          title: `Purchase Order ${po.poNumber} (${po.status})`,
          subtitle: po.vendor.name,
          reference: po.poNumber,
          actor: null,
        });
      }

      // Inward / Induction
      if (unit.inboundShipment) {
        events.push({
          id: `inward-${unit.inboundShipment.id}`,
          at: (unit.inboundShipment.deliveredAt ?? unit.receivedAt ?? unit.inboundShipment.createdAt).toISOString(),
          kind: "INWARD",
          title: `Inward ${unit.inboundShipment.shipmentNo} · Invoice/Bill ${unit.inboundShipment.billNo}`,
          subtitle: `${unit.warehouse.name}${unit.bin ? ` · Bin ${unit.bin.code}` : ""}`,
          reference: unit.inboundShipment.shipmentNo,
          actor: null,
        });
      } else {
        events.push({
          id: `created-${unit.id}`,
          at: (unit.receivedAt ?? unit.createdAt).toISOString(),
          kind: "CREATED",
          title: "Inducted into Inventory (No linked PO/Inward)",
          subtitle: `${unit.warehouse.name}${unit.bin ? ` · Bin ${unit.bin.code}` : ""}`,
          reference: null,
          actor: null,
          evidenceMissing: true,
        });
      }

      // Transfers
      for (const tr of transfers) {
        const ord = tr.transferOrder;
        if (tr.dispatchedAt || ord.dispatchedAt) {
          events.push({
            id: `tr-out-${tr.id}`,
            at: (tr.dispatchedAt ?? ord.dispatchedAt)!.toISOString(),
            kind: "TRANSFER",
            title: `Dispatched ${ord.orderNo} (${ord.fromWarehouse?.name ?? "Origin"} → ${ord.toWarehouse?.name ?? "Dest"})`,
            subtitle: `Status: ${ord.status}`,
            reference: ord.orderNo,
            actor: null,
          });
        }
        if (tr.receivedAt || ord.receivedAt) {
          events.push({
            id: `tr-in-${tr.id}`,
            at: (tr.receivedAt ?? ord.receivedAt)!.toISOString(),
            kind: "TRANSFER",
            title: `Received ${ord.orderNo} at ${ord.toWarehouse?.name ?? "Destination"}`,
            subtitle: `Transfer completed`,
            reference: ord.orderNo,
            actor: null,
          });
        }
      }

      // Bin movements + Display placement
      for (const m of movements) {
        const isDisplayMove = Boolean(m.toBin?.isDisplayBin);
        events.push({
          id: `move-${m.id}`,
          at: m.createdAt.toISOString(),
          kind: isDisplayMove ? "DISPLAY" : "BIN_MOVE",
          title: isDisplayMove
            ? `Placed on Display (${m.fromBin?.code ?? "New"} → ${m.toBin?.code ?? "Display"})`
            : `${m.fromBin?.code ?? "New"} → ${m.toBin?.code ?? "Out"}`,
          subtitle: `${m.reason}${m.warehouse ? ` · ${m.warehouse.name}` : ""}`,
          reference: m.toBin?.code ?? null,
          actor: m.movedBy?.name ?? null,
        });
      }

      // Assembly, Display Prep, Final QC (timings strictly gated on admin)
      for (const task of assemblyTasks) {
        const ts = task.completedAt ?? task.startedAt ?? task.createdAt;
        const kind =
          task.activityType === "FINAL_QC"
            ? "QC"
            : task.activityType === "DISPLAY_PREP"
              ? "DISPLAY"
              : "ASSEMBLED";
        const label =
          task.activityType === "FINAL_QC"
            ? `Final QC (${task.status}${task.qcPassed === true ? " · Passed" : task.qcPassed === false ? " · Failed" : ""})`
            : task.activityType === "DISPLAY_PREP"
              ? `Display Prep (${task.status})`
              : `Assembly ${task.level} (${task.status})`;

        let timing: BarcodeTimelineEvent["timing"] | undefined;
        if (isAdminMechanicTimingAllowed) {
          const activeSeconds =
            task.startedAt && task.completedAt
              ? Math.max(0, Math.round((task.completedAt.getTime() - task.startedAt.getTime()) / 1000) - task.totalHoldSeconds)
              : null;
          timing = {
            startedAt: task.startedAt?.toISOString() ?? null,
            completedAt: task.completedAt?.toISOString() ?? null,
            activeSeconds,
            holdSeconds: task.totalHoldSeconds,
          };
        }

        events.push({
          id: `task-${task.id}`,
          at: ts.toISOString(),
          kind,
          title: label,
          subtitle: task.warehouse.name,
          reference: null,
          actor: isAdminMechanicTimingAllowed ? task.assignedTo?.name ?? null : null,
          ...(timing ? { timing } : {}),
        });
      }

      // Condition changes & returns from ActivityLog
      for (const logRow of conditionAndReturnLogs) {
        events.push({
          id: `act-${logRow.id}`,
          at: logRow.createdAt.toISOString(),
          kind: logRow.action === "unit_returned" ? "RETURN" : "CONDITION",
          title:
            logRow.action === "condition_changed"
              ? `Condition: ${logRow.fromValue ?? "Unknown"} → ${logRow.toValue ?? "Updated"}`
              : logRow.action === "unit_returned"
                ? "Customer Return Recorded"
                : logRow.action.replace(/_/g, " "),
          subtitle: logRow.details ?? "",
          reference: logRow.entityRef ?? null,
          actor: logRow.userName ?? null,
        });
      }

      // Stock Audits
      for (const ma of misplacedAudits) {
        events.push({
          id: `audit-misplaced-${ma.id}`,
          at: (ma.movedAt ?? ma.createdAt).toISOString(),
          kind: "AUDIT",
          title: `Audit ${ma.stockCount.countNo ?? ma.stockCount.title} (${ma.stockCount.status})`,
          subtitle: `Found in ${ma.foundInBin.code}${ma.homeBin ? ` · Home ${ma.homeBin.code}` : ""} · ${ma.status}`,
          reference: ma.stockCount.countNo ?? null,
          actor: ma.movedBy?.name ?? null,
        });
      }

      for (const ai of scannedAuditItems) {
        const at = ai.countedAt ?? ai.stockCount.approvedAt ?? ai.stockCount.createdAt;
        events.push({
          id: `audit-item-${ai.id}`,
          at: at.toISOString(),
          kind: "AUDIT",
          title: `Stock Audit ${ai.stockCount.countNo ?? ai.stockCount.title} (${ai.stockCount.status})`,
          subtitle: `${ai.bin ? `Bin ${ai.bin.code} · ` : ""}Verified in physical count`,
          reference: ai.stockCount.countNo ?? null,
          actor: null,
        });
      }

      // Outbound / Handover / Reverse Pickup Return
      for (const ds of deliveryScans) {
        events.push({
          id: `del-${ds.id}`,
          at: (ds.delivery.deliveredAt ?? ds.scannedAt).toISOString(),
          kind: "OUTBOUND",
          title: `Delivery ${ds.delivery.invoiceNo} (${ds.delivery.status})`,
          subtitle: `${ds.delivery.customerName}${ds.fromBin ? ` · From ${ds.fromBin.code}` : ""}${ds.isBoxPiece ? " · Box-Piece" : ""}`,
          reference: ds.delivery.invoiceNo,
          actor: null,
        });
        if (ds.delivery.reversePickup) {
          events.push({
            id: `ret-del-${ds.id}`,
            at: ds.delivery.scheduledDate?.toISOString() ?? null,
            kind: "RETURN",
            title: `Reverse Pickup (${ds.delivery.status})`,
            subtitle: "Customer return / reverse pickup",
            reference: ds.delivery.invoiceNo,
            actor: null,
            evidenceMissing: !ds.delivery.scheduledDate,
          });
        }
      }

      if (unit.status === "SOLD" && unit.soldAt && deliveryScans.length === 0) {
        events.push({
          id: `sold-${unit.id}`,
          at: unit.soldAt.toISOString(),
          kind: "OUTBOUND",
          title: unit.saleInvoiceNo ? `Sold (${unit.saleInvoiceNo})` : "Sold (Walk-out)",
          subtitle: `${unit.customerName ? `${unit.customerName} · ` : ""}Excluded from current physical stock`,
          reference: unit.saleInvoiceNo ?? null,
          actor: null,
        });
      }

      // After-sales: Complaints & verified ServiceJob.unitId
      for (const cmp of complaints) {
        events.push({
          id: `cmp-${cmp.id}`,
          at: cmp.createdAt.toISOString(),
          kind: "COMPLAINT",
          title: `Complaint ${cmp.ticketNo} (${cmp.status})`,
          subtitle: cmp.description,
          reference: cmp.ticketNo,
          actor: null,
        });
      }

      for (const sj of serviceJobs) {
        events.push({
          id: `sj-${sj.id}`,
          at: sj.receivedAt.toISOString(),
          kind: "SERVICE",
          title: `Service Job ${sj.tokenNumber} (${sj.jobType} · ${sj.status})`,
          subtitle: sj.workDone ?? sj.complaint ?? "Workshop service",
          reference: sj.tokenNumber,
          actor: null,
        });
      }

      // Sort newest first; unknown-timestamp events go to bottom
      events.sort((a, b) => {
        if (!a.at && !b.at) return 0;
        if (!a.at) return 1;
        if (!b.at) return -1;
        return new Date(b.at).getTime() - new Date(a.at).getTime();
      });

      // Compute non-overlapping location history & dwell times
      const locationHistory = computeNonOverlappingLocationHistory({
        unitCreatedAt: unit.createdAt,
        receivedAt: unit.receivedAt,
        soldAt: unit.soldAt,
        unitStatus: unit.status,
        currentWarehouseId: unit.warehouseId,
        currentWarehouseName: unit.warehouse.name,
        currentBinCode: unit.bin?.code ?? null,
        movements: movements.map((m) => ({
          id: m.id,
          at: m.createdAt,
          warehouseId: m.warehouse.id,
          warehouseName: m.warehouse.name,
          fromBinCode: m.fromBin?.code ?? null,
          toBinCode: m.toBin?.code ?? null,
          reason: m.reason,
        })),
        transfers: transfers.map((t) => ({
          id: t.id,
          orderNo: t.transferOrder.orderNo,
          fromWarehouseId: t.transferOrder.fromWarehouse?.id ?? null,
          fromWarehouseName: t.transferOrder.fromWarehouse?.name ?? null,
          toWarehouseId: t.transferOrder.toWarehouse?.id ?? null,
          toWarehouseName: t.transferOrder.toWarehouse?.name ?? null,
          dispatchedAt: t.dispatchedAt ?? t.transferOrder.dispatchedAt,
          receivedAt: t.receivedAt ?? t.transferOrder.receivedAt,
          status: t.transferOrder.status,
        })),
      });

      const openTask = await prisma.assemblyTask.findFirst({
        where: { unitId: unit.id, status: { in: ["PENDING", "IN_PROGRESS", "ON_HOLD"] } },
        select: {
          id: true,
          activityType: true,
          assignmentMode: true,
          status: true,
          assignedToId: true,
          assignedTo: { select: { id: true, name: true } },
          level: true,
        },
      });
      const activeTransit = transfers.find(
        (t) => t.transferOrder.status === "IN_TRANSIT" || (Boolean(t.dispatchedAt) && !t.receivedAt)
      );
      const inTransit = Boolean(activeTransit);
      const eligibleActivities = getEligibleActivities({
        ...unit,
        productName: unit.product.name,
        inTransitOrderNo: activeTransit?.transferOrder.orderNo ?? null,
      });

      return successResponse({
        found: true,
        matchType: "UNIT" as const,
        unit: {
          id: unit.id,
          unitCode: unit.unitCode,
          frameNumber: unit.frameNumber,
          status: unit.status,
          inTransit,
          isSold: unit.status === "SOLD",
          soldAt: unit.soldAt,
          saleInvoiceNo: unit.saleInvoiceNo,
          unitCondition: unit.unitCondition,
          conditionNote: unit.conditionNote,
          assembled: Boolean(unit.assembledAt) || unit.nonAssemblable,
          nonAssemblable: unit.nonAssemblable,
          assembledAt: unit.assembledAt,
          receivedAt: unit.receivedAt,
          lastFinalQcAt: unit.lastFinalQcAt,
          onDisplay: Boolean(unit.bin?.isDisplayBin),
          createdAt: unit.createdAt,
          warehouse: unit.warehouse,
          bin: unit.bin,
          product: unit.product,
        },
        locationHistory,
        openTask,
        eligibleActivities,
        events,
        mechanicTimingsVisible: isAdminMechanicTimingAllowed,
      });
    }

    // 2. BatchLot (`B-*`) lookup with full BatchMovement timeline
    const batchLot = await prisma.batchLot.findFirst({
      where: { batchCode: { equals: rawCode, mode: "insensitive" } },
      include: {
        product: {
          select: {
            id: true,
            sku: true,
            name: true,
            color: true,
            imageUrls: true,
            mrp: true,
            sellingPrice: true,
            brand: { select: { name: true } },
            category: { select: { name: true } },
          },
        },
        movements: {
          orderBy: { createdAt: "desc" },
          take: 50,
        },
      },
    });

    if (batchLot) {
      return successResponse({
        found: true,
        matchType: "BATCH" as const,
        batchNo: batchLot.batchCode,
        totalUnits: batchLot.remainingQty,
        initialQty: batchLot.initialQty,
        product: batchLot.product,
        locations: [],
        events: batchLot.movements.map((m) => ({
          id: `bm-${m.id}`,
          at: m.createdAt.toISOString(),
          kind: m.movementType,
          title: `${m.movementType.replace(/_/g, " ")} (${m.qtyDelta > 0 ? `+${m.qtyDelta}` : m.qtyDelta})`,
          subtitle: m.notes ?? m.referenceType ?? null,
          reference: m.referenceId ?? batchLot.batchCode,
          actor: m.actorId ?? null,
        })),
      });
    }

    // 2b. Genuine Batch lookup (SerialItem.batchNo — distinct from invoice/shipment numbers)
    const batchItems = await prisma.serialItem.findMany({
      where: { batchNo: { equals: rawCode, mode: "insensitive" } },
      include: {
        product: {
          select: {
            id: true,
            sku: true,
            name: true,
            color: true,
            imageUrls: true,
            mrp: true,
            sellingPrice: true,
            brand: { select: { name: true } },
            category: { select: { name: true } },
          },
        },
        bin: {
          select: {
            id: true,
            code: true,
            warehouse: { select: { id: true, storeId: true, name: true } },
          },
        },
      },
      take: 200,
    });

    if (batchItems.length > 0) {
      const scopedBatch = batchItems.filter((b) =>
        b.bin?.warehouse ? canAccessWarehouse(scope, b.bin.warehouse) : true
      );
      const byLocation = new Map<string, { warehouseName: string; binCode: string | null; count: number }>();
      for (const b of scopedBatch) {
        const whName = b.bin?.warehouse?.name ?? "Unassigned";
        const binCode = b.bin?.code ?? null;
        const key = `${whName}|${binCode ?? ""}`;
        const cur = byLocation.get(key) ?? { warehouseName: whName, binCode, count: 0 };
        cur.count += 1;
        byLocation.set(key, cur);
      }
      return successResponse({
        found: true,
        matchType: "BATCH" as const,
        batchNo: batchItems[0].batchNo,
        product: batchItems[0].product,
        totalCount: scopedBatch.length,
        locationBreakdown: [...byLocation.values()],
        serials: scopedBatch.slice(0, 50).map((s) => ({
          id: s.id,
          serialCode: s.serialCode,
          status: s.status,
          binCode: s.bin?.code ?? null,
          warehouseName: s.bin?.warehouse?.name ?? null,
        })),
        events: [],
      });
    }

    // 3. SKU / Product lookup (for quantity-only or aggregate SKU balances)
    const product = await prisma.product.findFirst({
      where: qrToken
        ? { publicQrToken: qrToken }
        : { sku: { equals: rawCode, mode: "insensitive" } },
      select: {
        id: true,
        sku: true,
        name: true,
        color: true,
        sizeLabel: true,
        modelNumber: true,
        imageUrls: true,
        mrp: true,
        sellingPrice: true,
        costPrice: canCostPrice,
        status: true,
        brand: { select: { name: true } },
        category: { select: { name: true } },
      },
    });

    if (product) {
      const siteWhere =
        scope.warehouseIds.length > 0
          ? { warehouseId: { in: scope.warehouseIds } }
          : stores.length > 0
            ? { warehouse: { storeId: { in: stores } } }
            : {};

      const [stockLevels, binStocks, liveUnits] = await Promise.all([
        prisma.stockLevel.findMany({
          where: { productId: product.id, quantity: { gt: 0 }, ...siteWhere },
          select: {
            warehouseId: true,
            quantity: true,
            reservedQuantity: true,
            warehouse: { select: { id: true, name: true, kind: true } },
          },
          orderBy: { quantity: "desc" },
        }),
        prisma.binStock.findMany({
          where: {
            productId: product.id,
            quantity: { gt: 0 },
            bin: siteWhere,
          },
          select: {
            quantity: true,
            bin: { select: { code: true, warehouse: { select: { name: true } } } },
          },
        }),
        prisma.inventoryUnit.findMany({
          where: { productId: product.id, status: { in: LIVE_UNIT_STATUSES }, ...siteWhere },
          select: {
            id: true,
            unitCode: true,
            frameNumber: true,
            status: true,
            warehouse: { select: { name: true } },
            bin: { select: { code: true } },
          },
          orderBy: { unitCode: "asc" },
          take: 50,
        }),
      ]);

      return successResponse({
        found: true,
        matchType: "SKU" as const,
        product,
        stockLevels,
        binStocks,
        liveUnits,
        events: [],
      });
    }

    log.info("barcode lookup miss", { code: rawCode, userId: user.id });
    return successResponse({ found: false, code: rawCode });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("lookup failed", { message: error instanceof Error ? error.message : String(error) });
    return errorResponse(error instanceof Error ? error.message : "Lookup failed", 500);
  }
}

export const dynamic = "force-dynamic";
export const maxDuration = 60;

import { NextRequest } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireAccess, requireFeature, AuthError } from "@/lib/auth-helpers";
import { logActivity } from "@/lib/activity-log";
import { createLogger } from "@/lib/logger";

const log = createLogger("admin:clear-data");

const clearBodySchema = z.object({
  confirm: z.literal("CLEAR_ALL_DATA", {
    error: "Type CLEAR_ALL_DATA to confirm",
  }),
  scopes: z.object({
    stockAndAudits: z.boolean().default(true),
    transfers: z.boolean().default(true),
    inwardsAndBills: z.boolean().default(true),
    purchaseOrders: z.boolean().default(true),
    deliveries: z.boolean().default(false),
  }),
});

async function assertTier1Admin() {
  const user = await requireFeature("settings", "edit");
  const { access } = await requireAccess();
  if ((access.roleHierarchyLevel ?? 3) > 1) {
    throw new AuthError(
      "Clearing operational data is restricted to Tier 1 System Administrators.",
      403
    );
  }
  return user;
}

/**
 * GET: Live dry-run preview of every operational table count + protected master catalog counts.
 */
export async function GET() {
  try {
    await assertTier1Admin();

    const [
      nonZeroProducts,
      nonZeroStockLevels,
      nonZeroBinStocks,
      inventoryUnits,
      stockCounts,
      assemblyTasks,
      inventoryTransactions,
      transferOrders,
      inboundShipments,
      unpaidVendorBills,
      paidVendorBills,
      purchaseOrders,
      deliveries,
      stores,
      warehouses,
      bins,
      products,
      brands,
      categories,
      vendors,
      users,
      connectedIntegrations,
    ] = await Promise.all([
      prisma.product.count({
        where: { OR: [{ currentStock: { not: 0 } }, { reservedStock: { not: 0 } }] },
      }),
      prisma.stockLevel.count({
        where: { OR: [{ quantity: { not: 0 } }, { reservedQuantity: { not: 0 } }] },
      }),
      prisma.binStock.count({ where: { quantity: { not: 0 } } }),
      prisma.inventoryUnit.count(),
      prisma.stockCount.count(),
      prisma.assemblyTask.count(),
      prisma.inventoryTransaction.count(),
      prisma.transferOrder.count(),
      prisma.inboundShipment.count(),
      prisma.vendorBill.count({ where: { payments: { none: {} } } }),
      prisma.vendorBill.count({ where: { payments: { some: {} } } }),
      prisma.purchaseOrder.count(),
      prisma.delivery.count(),
      prisma.store.count({ where: { isActive: true } }),
      prisma.warehouse.count({ where: { isActive: true } }),
      prisma.bin.count({ where: { isActive: true } }),
      prisma.product.count(),
      prisma.brand.count(),
      prisma.category.count(),
      prisma.vendor.count(),
      prisma.user.count({ where: { isActive: true } }),
      prisma.integrationConfig.count({ where: { isConnected: true } }),
    ]);

    return successResponse({
      operational: {
        nonZeroProducts,
        nonZeroStockLevels,
        nonZeroBinStocks,
        inventoryUnits,
        stockCounts,
        assemblyTasks,
        inventoryTransactions,
        transferOrders,
        inboundShipments,
        unpaidVendorBills,
        paidVendorBills,
        purchaseOrders,
        deliveries,
      },
      protectedMaster: {
        stores,
        warehouses,
        bins,
        products,
        brands,
        categories,
        vendors,
        users,
        connectedIntegrations,
      },
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    const message = error instanceof Error ? error.message : "Failed to load data preview";
    log.error("clear-data preview failed", { message });
    return errorResponse(message, 500);
  }
}

/**
 * POST: Clears selected operational data in strict foreign-key dependency order inside one
 * transaction, while preserving all Master Catalog & Integration Settings.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await assertTier1Admin();
    const raw = await req.json().catch(() => null);
    const parsed = clearBodySchema.safeParse(raw);
    if (!parsed.success) {
      return errorResponse(parsed.error.issues[0]?.message ?? "Invalid request", 400);
    }

    const { scopes } = parsed.data;
    if (
      !scopes.stockAndAudits &&
      !scopes.transfers &&
      !scopes.inwardsAndBills &&
      !scopes.purchaseOrders &&
      !scopes.deliveries
    ) {
      return errorResponse("Select at least one operational data scope to clear.", 400);
    }

    const cleared = await prisma.$transaction(
      async (tx) => {
        const counts = {
          transferOrders: 0,
          inboundShipments: 0,
          vendorBills: 0,
          purchaseOrders: 0,
          deliveries: 0,
          stockCounts: 0,
          assemblyTasks: 0,
          inventoryUnits: 0,
          inventoryUnitsKeptForComplaints: 0,
          inventoryTransactions: 0,
          binStocksZeroed: 0,
          stockLevelsZeroed: 0,
          productsZeroed: 0,
        };

        // 1. Outward Deliveries (if explicitly ticked)
        if (scopes.deliveries) {
          await tx.deliveryUnitScan.deleteMany({});
          await tx.inventoryUnit.updateMany({
            where: {
              OR: [{ reservedForDeliveryId: { not: null } }, { reservedAt: { not: null } }],
            },
            data: { reservedForDeliveryId: null, reservedAt: null },
          });
          await tx.transferOrder.updateMany({
            where: { deliveryId: { not: null } },
            data: { deliveryId: null },
          });
          const delRes = await tx.delivery.deleteMany({});
          counts.deliveries = delRes.count;
        } else if (scopes.stockAndAudits) {
          // Release any floor reservation timestamps on kept deliveries since stock is being zeroed
          await tx.delivery.updateMany({
            where: { stockReservedAt: { not: null } },
            data: { stockReservedAt: null },
          });
        }

        // 2. Transfers (must run BEFORE InventoryUnit deletion because TransferOrderUnit.unitId is Restrict)
        if (scopes.transfers || scopes.stockAndAudits) {
          await tx.transferOrderUnit.deleteMany({});
        }
        if (scopes.transfers) {
          await tx.transferOrderItem.deleteMany({});
          const trfRes = await tx.transferOrder.deleteMany({});
          counts.transferOrders = trfRes.count;
        }

        // 3. Inward Shipments & Unpaid Vendor Bills
        if (scopes.inwardsAndBills) {
          await tx.preBooking.updateMany({
            where: {
              OR: [{ matchedShipmentId: { not: null } }, { matchedLineItemId: { not: null } }],
            },
            data: { status: "WAITING", matchedShipmentId: null, matchedLineItemId: null },
          });
          await tx.inventoryUnit.updateMany({
            where: {
              OR: [{ inboundShipmentId: { not: null } }, { inboundLineItemId: { not: null } }],
            },
            data: { inboundShipmentId: null, inboundLineItemId: null },
          });
          await tx.inboundLineItem.deleteMany({});
          const inbRes = await tx.inboundShipment.deleteMany({});
          counts.inboundShipments = inbRes.count;

          const unpaidBills = await tx.vendorBill.findMany({
            where: { payments: { none: {} } },
            select: { id: true },
          });
          const billIds = unpaidBills.map((b) => b.id);
          if (billIds.length > 0) {
            await tx.vendorIssue.updateMany({
              where: { billId: { in: billIds } },
              data: { billId: null },
            });
            await tx.bankTransaction.updateMany({
              where: { suggestedBillId: { in: billIds } },
              data: { suggestedBillId: null },
            });
            await tx.brandLedgerEntry.updateMany({
              where: { billId: { in: billIds } },
              data: { billId: null },
            });
            const vbRes = await tx.vendorBill.deleteMany({
              where: { id: { in: billIds } },
            });
            counts.vendorBills = vbRes.count;
          }
          await tx.zohoPullPreview.deleteMany({});
          await tx.zohoPullLog.deleteMany({});
        }

        // 4. Purchase Orders
        if (scopes.purchaseOrders) {
          await tx.vendorBill.updateMany({
            where: { purchaseOrderId: { not: null } },
            data: { purchaseOrderId: null },
          });
          await tx.purchaseOrderSend.deleteMany({});
          await tx.purchaseOrderItem.deleteMany({});
          const poRes = await tx.purchaseOrder.deleteMany({});
          counts.purchaseOrders = poRes.count;
          await tx.poExtractionItem.deleteMany({});
          await tx.poExtraction.deleteMany({});
        }

        // 5. Stock Levels, Bin Stocks, Serial Units, Build Tasks, and ALL Stock Audits
        if (scopes.stockAndAudits) {
          await tx.stockCountMisplacedItem.deleteMany({});
          await tx.stockCountBin.deleteMany({});
          await tx.stockCountItem.deleteMany({});
          const scRes = await tx.stockCount.deleteMany({});
          counts.stockCounts = scRes.count;

          const asmRes = await tx.assemblyTask.deleteMany({});
          counts.assemblyTasks = asmRes.count;

          await tx.binMovementLog.deleteMany({});
          await tx.deliveryUnitScan.deleteMany({});

          // Delete all InventoryUnit rows that have no customer Complaint FK (`Complaint.unitId` is Restrict).
          // Any unit attached to a customer complaint is marked RESET with binId=null so stock is still 100% zeroed.
          const unitsWithComplaints = await tx.inventoryUnit.count({
            where: { complaints: { some: {} } },
          });
          if (unitsWithComplaints > 0) {
            await tx.inventoryUnit.updateMany({
              where: { complaints: { some: {} } },
              data: {
                status: "RESET",
                binId: null,
                reservedForDeliveryId: null,
                reservedAt: null,
              },
            });
          }
          const unitRes = await tx.inventoryUnit.deleteMany({
            where: { complaints: { none: {} } },
          });
          counts.inventoryUnits = unitRes.count;
          counts.inventoryUnitsKeptForComplaints = unitsWithComplaints;

          await tx.serialItem.deleteMany({});
          const txnRes = await tx.inventoryTransaction.deleteMany({});
          counts.inventoryTransactions = txnRes.count;

          const bsRes = await tx.binStock.updateMany({
            where: { quantity: { not: 0 } },
            data: { quantity: 0 },
          });
          counts.binStocksZeroed = bsRes.count;

          const slRes = await tx.stockLevel.updateMany({
            where: { OR: [{ quantity: { not: 0 } }, { reservedQuantity: { not: 0 } }] },
            data: { quantity: 0, reservedQuantity: 0 },
          });
          counts.stockLevelsZeroed = slRes.count;

          const prodRes = await tx.product.updateMany({
            where: { OR: [{ currentStock: { not: 0 } }, { reservedStock: { not: 0 } }] },
            data: { currentStock: 0, reservedStock: 0 },
          });
          counts.productsZeroed = prodRes.count;
        }

        const activeScopes = Object.entries(scopes)
          .filter(([, v]) => v)
          .map(([k]) => k)
          .join(", ");

        await logActivity(tx, {
          module: "settings",
          action: "admin_clear_operational_data",
          entityType: "System",
          entityId: "GLOBAL",
          entityRef: "CLEAR_ALL_DATA",
          details: `Scopes [${activeScopes}]: ${counts.productsZeroed} products zeroed, ${counts.inventoryUnits} units removed, ${counts.stockCounts} audits removed, ${counts.inboundShipments} inwards removed, ${counts.transferOrders} transfers removed, ${counts.purchaseOrders} POs removed, ${counts.deliveries} deliveries removed`,
          userId: user.id,
          userName: user.name,
        });

        return counts;
      },
      { timeout: 55_000, maxWait: 10_000 }
    );

    log.info("admin operational data cleared", { userId: user.id, scopes, cleared });
    return successResponse({ cleared, scopes });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    const message = error instanceof Error ? error.message : "Failed to clear operational data";
    log.error("admin clear-data failed", { message });
    return errorResponse(message, 500);
  }
}

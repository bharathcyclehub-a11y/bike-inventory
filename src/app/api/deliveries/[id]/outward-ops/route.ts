export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { recomputeCurrentStock } from "@/lib/stock-location";
import { classifyInvoiceLine } from "@/lib/deliveries/item-class";
import { resolveInventoryUnitByScan } from "@/lib/units/barcode-resolution";
import { syncBinStock } from "@/lib/units";
import { createLogger } from "@/lib/logger";

const log = createLogger("api:deliveries:outward-ops");

export interface DeliveryEWayBillState {
  eWayBillRequired: boolean;
  thresholdTriggered: boolean;
  eWayBillNo: string | null;
  eWayBillDate: string | null;
  transporterName: string | null;
  vehicleNo: string | null;
  docUrl: string | null;
  status: "RESOLVED" | "REQUIRED_UNRESOLVED" | "OPTIONAL";
  updatedAt: string | null;
  updatedBy: string | null;
}

export interface SalesReturnRecord {
  id: string;
  invoiceNo: string;
  sku: string;
  itemName: string;
  quantity: number;
  reason: string;
  stockDisposition: "RESTOCK_TO_FLOOR" | "DAMAGED_QUARANTINE" | "VENDOR_WARRANTY" | "NON_STOCK_SERVICE";
  financialDisposition: "CREDIT_NOTE" | "REFUND_ISSUED" | "EXCHANGE_REPLACEMENT";
  creditOrRefundRef: string | null;
  unitCode: string | null;
  stockAdjusted: boolean;
  inventoryTxnId: string | null;
  createdAt: string;
  recordedBy: string;
}

export type ReversePickupStage =
  | "NONE"
  | "REQUESTED"
  | "SCHEDULED"
  | "PICKED_UP"
  | "RECEIVED_AT_STORE";

export interface ReversePickupState {
  active: boolean;
  stage: ReversePickupStage;
  triggerReason: string | null;
  ownerName: string | null;
  scheduledDate: string | null;
  driverName: string | null;
  driverPhone: string | null;
  vehicleNo: string | null;
  conditionNote: string | null;
  history: Array<{
    stage: ReversePickupStage;
    at: string;
    by: string;
    summary: string;
  }>;
}

function safeParseJson<T>(str: string | null): T | null {
  if (!str) return null;
  try {
    return JSON.parse(str) as T;
  } catch {
    return null;
  }
}

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    await requireFeature("deliveries", "view");
    const { id } = await params;

    const [delivery, logs] = await Promise.all([
      prisma.delivery.findUnique({
        where: { id },
        select: {
          id: true,
          invoiceNo: true,
          invoiceAmount: true,
          isOutstation: true,
          deliveryZone: true,
          vehicleNo: true,
          courierName: true,
          reversePickup: true,
          lineItems: true,
        },
      }),
      prisma.activityLog.findMany({
        where: {
          entityType: "Delivery",
          entityId: id,
          action: { in: ["eway_bill_updated", "sales_return_recorded", "reverse_pickup_updated"] },
        },
        orderBy: { createdAt: "asc" },
      }),
    ]);

    if (!delivery) return errorResponse("Delivery not found", 404);

    const thresholdTriggered =
      delivery.invoiceAmount >= 50000 ||
      delivery.isOutstation ||
      delivery.deliveryZone === "OUTSTATION";

    let eWayBill: DeliveryEWayBillState = {
      eWayBillRequired: thresholdTriggered,
      thresholdTriggered,
      eWayBillNo: null,
      eWayBillDate: null,
      transporterName: delivery.courierName ?? null,
      vehicleNo: delivery.vehicleNo ?? null,
      docUrl: null,
      status: thresholdTriggered ? "REQUIRED_UNRESOLVED" : "OPTIONAL",
      updatedAt: null,
      updatedBy: null,
    };

    const salesReturns: SalesReturnRecord[] = [];

    let reversePickup: ReversePickupState = {
      active: delivery.reversePickup,
      stage: delivery.reversePickup ? "REQUESTED" : "NONE",
      triggerReason: null,
      ownerName: null,
      scheduledDate: null,
      driverName: null,
      driverPhone: null,
      vehicleNo: delivery.vehicleNo ?? null,
      conditionNote: null,
      history: [],
    };

    for (const row of logs) {
      if (row.action === "eway_bill_updated") {
        const payload = safeParseJson<Partial<DeliveryEWayBillState>>(row.details);
        if (payload) {
          const reqFlag = payload.eWayBillRequired ?? thresholdTriggered;
          const ewbNo = payload.eWayBillNo?.trim() || null;
          eWayBill = {
            eWayBillRequired: reqFlag,
            thresholdTriggered,
            eWayBillNo: ewbNo,
            eWayBillDate: payload.eWayBillDate ?? null,
            transporterName: payload.transporterName ?? delivery.courierName ?? null,
            vehicleNo: payload.vehicleNo ?? delivery.vehicleNo ?? null,
            docUrl: payload.docUrl ?? null,
            status: ewbNo
              ? "RESOLVED"
              : reqFlag
              ? "REQUIRED_UNRESOLVED"
              : "OPTIONAL",
            updatedAt: row.createdAt.toISOString(),
            updatedBy: row.userName,
          };
        }
      } else if (row.action === "sales_return_recorded") {
        const payload = safeParseJson<SalesReturnRecord>(row.details);
        if (payload) {
          salesReturns.push({
            ...payload,
            id: row.id,
            createdAt: row.createdAt.toISOString(),
            recordedBy: row.userName,
          });
        }
      } else if (row.action === "reverse_pickup_updated") {
        const payload = safeParseJson<{
          stage: ReversePickupStage;
          triggerReason?: string;
          ownerName?: string;
          scheduledDate?: string;
          driverName?: string;
          driverPhone?: string;
          vehicleNo?: string;
          conditionNote?: string;
        }>(row.details);
        if (payload) {
          reversePickup = {
            active: payload.stage !== "NONE",
            stage: payload.stage,
            triggerReason: payload.triggerReason ?? reversePickup.triggerReason,
            ownerName: payload.ownerName ?? reversePickup.ownerName,
            scheduledDate: payload.scheduledDate ?? reversePickup.scheduledDate,
            driverName: payload.driverName ?? reversePickup.driverName,
            driverPhone: payload.driverPhone ?? reversePickup.driverPhone,
            vehicleNo: payload.vehicleNo ?? reversePickup.vehicleNo,
            conditionNote: payload.conditionNote ?? reversePickup.conditionNote,
            history: [
              ...reversePickup.history,
              {
                stage: payload.stage,
                at: row.createdAt.toISOString(),
                by: row.userName,
                summary: `${payload.stage.replace(/_/g, " ")}${
                  payload.ownerName ? ` · Owner: ${payload.ownerName}` : ""
                }${payload.conditionNote ? ` · ${payload.conditionNote}` : ""}`,
              },
            ],
          };
        }
      }
    }

    return successResponse({
      eWayBill,
      salesReturns: salesReturns.reverse(),
      reversePickup,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("outward-ops GET failed", {
      message: error instanceof Error ? error.message : String(error),
    });
    return errorResponse("Failed to load outward operations", 500);
  }
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await requireFeature("deliveries", "edit");
    const { id } = await params;
    const body = (await req.json()) as Record<string, unknown>;
    const action = String(body.action || "");

    const delivery = await prisma.delivery.findUnique({
      where: { id },
      select: {
        id: true,
        invoiceNo: true,
        invoiceAmount: true,
        warehouseId: true,
        lineItems: true,
        reversePickup: true,
        vehicleNo: true,
        courierName: true,
      },
    });
    if (!delivery) return errorResponse("Delivery not found", 404);

    if (action === "save_eway_bill") {
      const eWayBillNo = String(body.eWayBillNo ?? "").trim() || null;
      const eWayBillDate = String(body.eWayBillDate ?? "").trim() || null;
      const transporterName = String(body.transporterName ?? "").trim() || null;
      const vehicleNo = String(body.vehicleNo ?? "").trim() || null;
      const docUrl = String(body.docUrl ?? "").trim() || null;
      const eWayBillRequired = Boolean(body.eWayBillRequired ?? true);

      await prisma.$transaction(async (tx) => {
        if (vehicleNo || transporterName) {
          await tx.delivery.update({
            where: { id },
            data: {
              ...(vehicleNo ? { vehicleNo } : {}),
              ...(transporterName ? { courierName: transporterName } : {}),
            },
          });
        }
        await tx.activityLog.create({
          data: {
            module: "deliveries",
            action: "eway_bill_updated",
            entityType: "Delivery",
            entityId: id,
            entityRef: delivery.invoiceNo,
            fromValue: delivery.vehicleNo || "unresolved",
            toValue: eWayBillNo || "required_unresolved",
            details: JSON.stringify({
              eWayBillRequired,
              eWayBillNo,
              eWayBillDate,
              transporterName,
              vehicleNo,
              docUrl,
            }),
            userId: user.id,
            userName: user.name,
          },
        });
      });

      return successResponse({ message: "E-Way Bill details updated" });
    }

    if (action === "record_sales_return") {
      const sku = String(body.sku ?? "").trim();
      const itemName = String(body.itemName ?? sku).trim();
      const quantity = Math.max(1, Math.floor(Number(body.quantity ?? 1)));
      const reason = String(body.reason ?? "").trim();
      const stockDisposition = (body.stockDisposition ??
        "RESTOCK_TO_FLOOR") as SalesReturnRecord["stockDisposition"];
      const financialDisposition = (body.financialDisposition ??
        "CREDIT_NOTE") as SalesReturnRecord["financialDisposition"];
      const creditOrRefundRef = String(body.creditOrRefundRef ?? "").trim() || null;
      const unitCode = String(body.unitCode ?? "").trim() || null;
      const returnBinId = String(body.binId ?? "").trim() || null;

      if (!sku || !reason) {
        return errorResponse("Item SKU and return reason are required", 400);
      }

      // Check existing returns for this delivery + SKU to prevent duplicate stock adjustments
      const existingReturnLogs = await prisma.activityLog.findMany({
        where: {
          entityType: "Delivery",
          entityId: id,
          action: "sales_return_recorded",
        },
      });

      const rawLines = Array.isArray(delivery.lineItems)
        ? (delivery.lineItems as Array<{ sku?: string; name?: string; quantity?: number }>)
        : [];
      const matchedLine = rawLines.find(
        (l) => (l.sku ?? "").trim().toUpperCase() === sku.toUpperCase()
      );
      const soldQty = matchedLine ? Math.max(1, Number(matchedLine.quantity ?? 1)) : quantity;

      const alreadyReturnedQty = existingReturnLogs.reduce((sum, r) => {
        const parsed = safeParseJson<SalesReturnRecord>(r.details);
        if (parsed && parsed.sku.toUpperCase() === sku.toUpperCase()) {
          return sum + (Number(parsed.quantity) || 0);
        }
        return sum;
      }, 0);

      if (alreadyReturnedQty + quantity > soldQty) {
        return errorResponse(
          `Cannot return ${quantity} unit(s) of ${sku}: ${alreadyReturnedQty} of ${soldQty} sold unit(s) have already been returned against invoice ${delivery.invoiceNo}.`,
          409
        );
      }

      const cls = classifyInvoiceLine({ name: itemName, sku });
      const shouldRestock =
        stockDisposition === "RESTOCK_TO_FLOOR" && cls.requiresFloorStockHold;

      const result = await prisma.$transaction(async (tx) => {
        let inventoryTxnId: string | null = null;
        let stockAdjusted = false;

        if (shouldRestock) {
          const product = await tx.product.findFirst({
            where: { sku: { equals: sku, mode: "insensitive" } },
            select: { id: true, currentStock: true },
          });

          if (product) {
            const previousStock = product.currentStock;
            let newStock = previousStock;
            let targetWhId = delivery.warehouseId;
            if (!targetWhId) {
              const primaryWh = await tx.warehouse.findFirst({
                where: { isActive: true, isPrimary: true },
                select: { id: true },
              });
              targetWhId = primaryWh?.id ?? null;
            }

            if (targetWhId) {
              await tx.stockLevel.upsert({
                where: {
                  productId_warehouseId: {
                    productId: product.id,
                    warehouseId: targetWhId,
                  },
                },
                update: { quantity: { increment: quantity } },
                create: {
                  productId: product.id,
                  warehouseId: targetWhId,
                  quantity,
                  reservedQuantity: 0,
                },
              });
              newStock = await recomputeCurrentStock(tx, product.id);
              stockAdjusted = true;
            }

            const txn = await tx.inventoryTransaction.create({
              data: {
                productId: product.id,
                type: "INWARD",
                quantity,
                previousStock,
                newStock,
                referenceNo: `RET-${delivery.invoiceNo}-${sku}`,
                notes: `[SALES_RETURN] Invoice ${delivery.invoiceNo} | Disposition: ${stockDisposition} | Settlement: ${financialDisposition}${
                  creditOrRefundRef ? ` (${creditOrRefundRef})` : ""
                } | Reason: ${reason}`,
                userId: user.id,
              },
            });
            inventoryTxnId = txn.id;
          }
        }

        if (unitCode) {
          const resolvedReturnUnit = await resolveInventoryUnitByScan(
            tx,
            unitCode,
            {
              select: { id: true, warehouseId: true, productId: true, assembledAt: true },
            },
            { knownSkus: [sku], preferWarehouseId: delivery.warehouseId }
          );
          const existingUnit = resolvedReturnUnit.ok ? resolvedReturnUnit.unit : null;
          if (existingUnit) {
            const targetWhId = delivery.warehouseId ?? existingUnit.warehouseId;
            const validBin =
              returnBinId && stockDisposition === "RESTOCK_TO_FLOOR"
                ? await tx.bin.findFirst({
                    where: { id: returnBinId, warehouseId: targetWhId, isActive: true },
                    select: { id: true },
                  })
                : null;
            await tx.inventoryUnit.update({
              where: { id: existingUnit.id },
              data: {
                warehouseId: targetWhId,
                binId: validBin?.id ?? null,
                soldAsBoxPiece: false,
                status:
                  stockDisposition === "RESTOCK_TO_FLOOR"
                    ? existingUnit.assembledAt
                      ? "ASSEMBLED"
                      : validBin
                      ? "PUT_AWAY"
                      : "RECEIVED"
                    : stockDisposition === "DAMAGED_QUARANTINE"
                    ? "DAMAGED"
                    : "RETURNED",
              },
            });
            if (validBin) {
              await syncBinStock(tx, [validBin.id]);
              await tx.binMovementLog.create({
                data: {
                  warehouseId: targetWhId,
                  unitId: existingUnit.id,
                  productId: existingUnit.productId,
                  quantity: 1,
                  fromBinId: null,
                  toBinId: validBin.id,
                  reason: `Sales Return ${delivery.invoiceNo}`,
                  movedById: user.id,
                },
              });
            }
          }
        }

        const record: Omit<SalesReturnRecord, "id" | "createdAt" | "recordedBy"> = {
          invoiceNo: delivery.invoiceNo,
          sku,
          itemName,
          quantity,
          reason,
          stockDisposition,
          financialDisposition,
          creditOrRefundRef,
          unitCode,
          stockAdjusted,
          inventoryTxnId,
        };

        await tx.activityLog.create({
          data: {
            module: "deliveries",
            action: "sales_return_recorded",
            entityType: "Delivery",
            entityId: id,
            entityRef: delivery.invoiceNo,
            fromValue: `SOLD:${soldQty}`,
            toValue: `RETURNED:${alreadyReturnedQty + quantity} (${stockDisposition})`,
            details: JSON.stringify(record),
            userId: user.id,
            userName: user.name,
          },
        });

        return record;
      });

      return successResponse(result, 201);
    }

    if (action === "update_reverse_pickup") {
      const stage = (body.stage ?? "REQUESTED") as ReversePickupStage;
      const triggerReason = String(body.triggerReason ?? "").trim() || null;
      const ownerName = String(body.ownerName ?? user.name).trim() || user.name;
      const scheduledDate = String(body.scheduledDate ?? "").trim() || null;
      const driverName = String(body.driverName ?? "").trim() || null;
      const driverPhone = String(body.driverPhone ?? "").trim() || null;
      const vehicleNo = String(body.vehicleNo ?? "").trim() || null;
      const conditionNote = String(body.conditionNote ?? "").trim() || null;

      await prisma.$transaction(async (tx) => {
        await tx.delivery.update({
          where: { id },
          data: {
            reversePickup: stage !== "NONE",
            ...(vehicleNo ? { vehicleNo } : {}),
          },
        });

        await tx.activityLog.create({
          data: {
            module: "deliveries",
            action: "reverse_pickup_updated",
            entityType: "Delivery",
            entityId: id,
            entityRef: delivery.invoiceNo,
            fromValue: delivery.reversePickup ? "ACTIVE" : "NONE",
            toValue: stage,
            details: JSON.stringify({
              stage,
              triggerReason,
              ownerName,
              scheduledDate,
              driverName,
              driverPhone,
              vehicleNo,
              conditionNote,
            }),
            userId: user.id,
            userName: user.name,
          },
        });
      });

      return successResponse({ message: `Reverse pickup updated to ${stage}` });
    }

    return errorResponse("Unsupported outward action", 400);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("outward-ops POST failed", {
      message: error instanceof Error ? error.message : String(error),
    });
    return errorResponse(
      error instanceof Error ? error.message : "Outward operation failed",
      500
    );
  }
}

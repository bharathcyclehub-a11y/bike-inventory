export const dynamic = "force-dynamic";
export const runtime = "nodejs";

import { after } from "next/server";
import { NextRequest } from "next/server";
import { ZodError, z } from "zod";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse, failure } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { inboundIssueSchema } from "@/lib/validations";
import { nextSequence } from "@/lib/sequence";
import { issSeedSql } from "@/lib/vendor-issues/sequence";
import { vendorCodeFor } from "@/lib/vendors/code";
import { adjustWarehouseQty } from "@/lib/stock-location";
import { placeUnitsInBin } from "@/lib/units";
import { canAccessWarehouse } from "@/lib/site-scope";
import {
  assertViewerCanAccessShipment,
  resolveInboundViewerAccess,
} from "@/lib/inbound/access";
import { finaliseDelivered, scheduleDeliveredSideEffects } from "@/lib/inbound/complete-shipment";
import { usersWithPermission } from "@/lib/rbac";
import { notify } from "@/lib/notify";
import { logActivity } from "@/lib/activity-log";
import { createLogger } from "@/lib/logger";

const log = createLogger("inbound:issues");

class InboundIssueError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "InboundIssueError";
    this.status = status;
  }
}

type IssueInput = z.infer<typeof inboundIssueSchema>;

function issueDescription(
  issueType: IssueInput["issueType"],
  subCategory: IssueInput["subCategory"],
  issueQty: number | undefined,
  billedQty: number
): string {
  if (subCategory === "EXTRA_BICYCLE") {
    return `Extra unbilled bicycle${issueQty && issueQty > 1 ? `s (${issueQty})` : ""}`;
  }
  if (subCategory === "PARTIAL_DELIVERY") {
    return `Partial vehicle delivery — short by ${issueQty ?? 1} of ${billedQty}`;
  }
  if (subCategory === "UNREADABLE_STICKER") {
    return `Unreadable barcode sticker${issueQty ? ` (${issueQty})` : ""}`;
  }
  switch (issueType) {
    case "SHORTAGE":
      return `Short by ${issueQty ?? 1} of ${billedQty}`;
    case "DAMAGE":
      return `${issueQty ?? 1} damaged carton/bicycle`;
    case "WRONG_ITEM":
      return `Wrong item / SKU delivered${issueQty ? ` (${issueQty})` : ""}`;
    case "QUALITY":
      return "Quality issue";
    case "BILLING_ERROR":
      return "Billing error";
    case "DELIVERY_DELAY":
      return "Delivery delay";
    default:
      return "Physical receiving discrepancy";
  }
}

async function resolveWarehouseManagerRecipients(
  warehouse: { id: string; storeId: string | null } | null,
  excludeUserId: string
): Promise<string[]> {
  const approverIds = (await usersWithPermission("inbound", "approve")).filter(
    (uid) => uid !== excludeUserId
  );
  if (approverIds.length === 0 || !warehouse) return approverIds;

  const users = await prisma.user.findMany({
    where: { id: { in: approverIds }, isActive: true },
    select: {
      id: true,
      storeAssignments: { select: { storeId: true } },
      warehouseAssignments: {
        select: { warehouseId: true, warehouse: { select: { storeId: true } } },
      },
    },
  });

  return users
    .filter((u) =>
      canAccessWarehouse(
        {
          storeIds: u.storeAssignments.map((s) => s.storeId),
          warehouseIds: u.warehouseAssignments.map((w) => w.warehouseId),
          warehouseStoreIds: u.warehouseAssignments.map((w) => w.warehouse.storeId),
        },
        warehouse
      )
    )
    .map((u) => u.id);
}

// POST: raise a physical receiving discrepancy / VendorIssue against one line of this shipment
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  let shipmentId: string | undefined;

  try {
    const user = await requireFeature("inbound", "edit");
    const access = await resolveInboundViewerAccess(user);
    const { id } = await params;
    shipmentId = id;

    const data = inboundIssueSchema.parse(await req.json());
    const cleanedSerials = [
      ...new Set((data.affectedSerials ?? []).map((s) => s.trim()).filter(Boolean)),
    ];
    const effectiveQty =
      data.issueQty ?? (cleanedSerials.length > 0 ? cleanedSerials.length : 1);
    const cleanedPhotos = (data.photoUrls ?? []).filter(Boolean).slice(0, 4);

    const now = new Date();
    const key = `ISS-${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}`;

    const result = await prisma.$transaction(
      async (tx) => {
        const shipment = await tx.inboundShipment.findUnique({
          where: { id },
          include: {
            warehouse: { select: { id: true, name: true, storeId: true } },
            vendorBill: { select: { vendorId: true } },
            brand: { select: { id: true, name: true } },
            inventoryUnits: {
              select: {
                id: true,
                unitCode: true,
                status: true,
                productId: true,
                warehouse: { select: { id: true, storeId: true } },
              },
            },
          },
        });
        if (!shipment) throw new InboundIssueError("Shipment not found", 404);

        const accessCheck = assertViewerCanAccessShipment(access, {
          approvedAt: shipment.approvedAt,
          warehouseId: shipment.warehouseId,
          warehouse: shipment.warehouse,
          fallbackUnitWarehouses: shipment.inventoryUnits.map((u) => u.warehouse),
        });
        if (!accessCheck.allowed) {
          throw new InboundIssueError(accessCheck.message, accessCheck.status);
        }

        const lineItem = await tx.inboundLineItem.findUnique({
          where: { id: data.lineItemId },
          select: {
            id: true,
            shipmentId: true,
            productId: true,
            productName: true,
            sku: true,
            quantity: true,
          },
        });
        if (!lineItem) throw new InboundIssueError("Line item not found", 404);
        if (lineItem.shipmentId !== shipment.id) {
          throw new InboundIssueError("That line item belongs to a different shipment", 400);
        }

        // Optional: when staff physically unloads a DAMAGED bicycle into a quarantine/storage bin
        if (
          data.issueType === "DAMAGE" &&
          data.damagedHandling === "RECEIVE_DAMAGED" &&
          cleanedSerials.length > 0
        ) {
          if (!shipment.approvedAt) {
            throw new InboundIssueError(
              "Shipment must be approved before receiving damaged units into a bin.",
              403
            );
          }
          if (!data.binId?.trim()) {
            throw new InboundIssueError(
              "Select a destination bin to store the damaged unit(s).",
              400
            );
          }
          const targetBin = await tx.bin.findUnique({
            where: { id: data.binId.trim() },
            include: { warehouse: { select: { id: true, name: true, storeId: true, isActive: true } } },
          });
          if (!targetBin || !targetBin.isActive) {
            throw new InboundIssueError("Selected bin does not exist or is inactive.", 400);
          }
          if (shipment.warehouseId && targetBin.warehouse.id !== shipment.warehouseId) {
            throw new InboundIssueError(
              `Bin ${targetBin.code} belongs to ${targetBin.warehouse.name}, outside this shipment's warehouse.`,
              400
            );
          }
          if (!canAccessWarehouse(access.scope, targetBin.warehouse)) {
            throw new InboundIssueError("Selected bin is outside your assigned warehouse.", 403);
          }

          const targetUnits = await tx.inventoryUnit.findMany({
            where: {
              inboundShipmentId: shipment.id,
              unitCode: { in: cleanedSerials },
            },
          });

          const expectedDamaged = targetUnits.filter((u) => u.status === "EXPECTED");
          const alreadyActiveDamaged = targetUnits.filter(
            (u) => u.status !== "EXPECTED" && u.status !== "DAMAGED"
          );

          if (expectedDamaged.length > 0 && lineItem.productId) {
            const [lockedProduct] = await tx.$queryRaw<
              Array<{ id: string; currentStock: number }>
            >`
              SELECT "id", "currentStock"
              FROM "Product"
              WHERE "id" = ${lineItem.productId}
              FOR UPDATE
            `;
            const previousStock = lockedProduct?.currentStock ?? 0;
            const ids = expectedDamaged.map((u) => u.id);
            const claim = await tx.inventoryUnit.updateMany({
              where: { id: { in: ids }, status: "EXPECTED" },
              data: {
                status: "DAMAGED",
                unitCondition: "DAMAGED",
                conditionNote: data.notes?.trim() || "Reported damaged on inward arrival",
                conditionUpdatedAt: now,
                warehouseId: targetBin.warehouse.id,
                receivedAt: now,
                receivedById: user.id,
              },
            });

            if (claim.count > 0) {
              const newStock = await adjustWarehouseQty(
                tx,
                lineItem.productId,
                targetBin.warehouse.id,
                claim.count
              );
              const inwardTxn = await tx.inventoryTransaction.create({
                data: {
                  type: "INWARD",
                  productId: lineItem.productId,
                  quantity: claim.count,
                  previousStock,
                  newStock,
                  referenceNo: shipment.shipmentNo,
                  notes: `[INWARD DAMAGED] ${expectedDamaged
                    .map((u) => u.unitCode)
                    .join(", ")} | ${lineItem.productName} → Bin: ${targetBin.code}`,
                  userId: user.id,
                },
                select: { id: true },
              });
              await placeUnitsInBin(tx, ids, targetBin.id);
              await tx.inventoryUnit.updateMany({
                where: { id: { in: ids } },
                data: {
                  status: "DAMAGED",
                  unitCondition: "DAMAGED",
                  sourceTransactionId: inwardTxn.id,
                },
              });
              await tx.binMovementLog.createMany({
                data: expectedDamaged.map((u) => ({
                  warehouseId: targetBin.warehouse.id,
                  unitId: u.id,
                  productId: lineItem.productId,
                  quantity: 1,
                  fromBinId: null,
                  toBinId: targetBin.id,
                  reason: `Inward damaged receipt (${u.unitCode})`,
                  movedById: user.id,
                })),
              });
            }
          }

          if (alreadyActiveDamaged.length > 0) {
            await tx.inventoryUnit.updateMany({
              where: { id: { in: alreadyActiveDamaged.map((u) => u.id) } },
              data: {
                status: "DAMAGED",
                unitCondition: "DAMAGED",
                conditionNote: data.notes?.trim() || "Marked damaged during inward receiving",
                conditionUpdatedAt: now,
              },
            });
          }
        }

        let vendorId = shipment.vendorId ?? shipment.vendorBill?.vendorId ?? null;
        if (!vendorId) {
          const byName = await tx.vendor.findFirst({
            where: { name: { equals: shipment.brand.name, mode: "insensitive" } },
            select: { id: true },
          });
          vendorId = byName?.id ?? null;
        }
        if (!vendorId) {
          const created = await tx.vendor.create({
            data: {
              name: shipment.brand.name,
              code: vendorCodeFor(shipment.brand.name),
            },
            select: { id: true },
          });
          vendorId = created.id;
        }

        const issueNo = `${key}-${await nextSequence(tx, key, 4, issSeedSql(key))}`;
        const what = issueDescription(
          data.issueType,
          data.subCategory,
          effectiveQty,
          lineItem.quantity
        );
        const notes = data.notes?.trim();
        const serialClause =
          cleanedSerials.length > 0 ? ` [Serials: ${cleanedSerials.join(", ")}]` : "";
        const description =
          `[INBOUND] ${lineItem.productName} — ${what}${serialClause}` +
          (notes ? ` — ${notes}` : "") +
          ` | Bill: ${shipment.billNo} | Shipment: ${shipment.shipmentNo}`;

        const isUrgent =
          data.issueType === "SHORTAGE" ||
          data.issueType === "DAMAGE" ||
          data.subCategory === "EXTRA_BICYCLE";

        const issue = await tx.vendorIssue.create({
          data: {
            issueSource: "VENDOR",
            vendorId,
            issueNo,
            issueType: data.issueType,
            description,
            billId: shipment.vendorBillId ?? null,
            inboundShipmentId: shipment.id,
            inboundLineItemId: lineItem.id,
            affectedSerials: cleanedSerials,
            discrepancyQty: effectiveQty,
            photoUrls: cleanedPhotos,
            createdById: user.id,
            ...(isUrgent ? { priority: "HIGH" as const } : {}),
          },
          select: { id: true, issueNo: true },
        });

        // Move IN_TRANSIT -> PARTIALLY_DELIVERED when a physical discrepancy is reported during receiving
        if (shipment.approvedAt && shipment.status === "IN_TRANSIT") {
          await tx.inboundShipment.update({
            where: { id: shipment.id },
            data: { status: "PARTIALLY_DELIVERED" },
          });
        }

        await logActivity(tx, {
          module: "inbound",
          action: "issue_reported",
          entityType: "InboundShipment",
          entityId: shipment.id,
          entityRef: shipment.shipmentNo,
          details: `${issue.issueNo} · ${lineItem.productName} ×${effectiveQty} ${
            data.subCategory || data.issueType
          }${cleanedSerials.length > 0 ? ` (${cleanedSerials.join(", ")})` : ""}`,
          userId: user.id,
          userName: user.name,
        });

        return {
          id: issue.id,
          issueNo: issue.issueNo,
          vendorId,
          shipmentNo: shipment.shipmentNo,
          brandName: shipment.brand.name,
          productName: lineItem.productName,
          what,
          warehouse: shipment.warehouse,
        };
      },
      { maxWait: 25_000, timeout: 30_000 }
    );

    after(async () => {
      try {
        const recipients = await resolveWarehouseManagerRecipients(
          result.warehouse ? { id: result.warehouse.id, storeId: result.warehouse.storeId } : null,
          user.id
        );
        if (recipients.length > 0) {
          await notify("inbound.discrepancy", {
            recipients,
            title: `Discrepancy on ${result.shipmentNo} (${result.issueNo})`,
            body: `${result.productName}: ${result.what} — reported by ${user.name}`,
            refId: id,
            link: `/inbound/${id}`,
            data: {
              shipmentId: id,
              shipmentNo: result.shipmentNo,
              issueId: result.id,
              issueNo: result.issueNo,
            },
          });
        }
      } catch (notifyErr) {
        log.warn("inbound.discrepancy notification failed", {
          shipmentId: id,
          error: notifyErr instanceof Error ? notifyErr.message : String(notifyErr),
        });
      }
    });

    log.info("inbound discrepancy reported", {
      shipmentId: id,
      lineItemId: data.lineItemId,
      issueId: result.id,
      issueNo: result.issueNo,
      issueType: data.issueType,
    });

    return successResponse({ id: result.id, issueNo: result.issueNo }, 201);
  } catch (error) {
    if (error instanceof AuthError) {
      return errorResponse(error.message, error.status);
    }
    if (error instanceof InboundIssueError) {
      return errorResponse(error.message, error.status);
    }
    if (error instanceof ZodError) {
      return errorResponse(error.issues[0]?.message ?? "Invalid discrepancy details", 400);
    }
    return failure(error, { scope: "inbound:issues", shipmentId });
  }
}

const resolveDiscrepancySchema = z.object({
  issueId: z.string().min(1),
  resolution: z.string().max(500).optional(),
});

// PATCH: Warehouse Manager resolves an open receiving discrepancy on this shipment
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  let shipmentId: string | undefined;
  try {
    const user = await requireFeature("inbound", "approve");
    const access = await resolveInboundViewerAccess(user);
    const { id } = await params;
    shipmentId = id;

    const { issueId, resolution } = resolveDiscrepancySchema.parse(await req.json());

    const outcome = await prisma.$transaction(async (tx) => {
      const shipment = await tx.inboundShipment.findUnique({
        where: { id },
        include: {
          warehouse: { select: { id: true, storeId: true } },
        },
      });
      if (!shipment) throw new InboundIssueError("Shipment not found", 404);

      const accessCheck = assertViewerCanAccessShipment(access, {
        approvedAt: shipment.approvedAt,
        warehouseId: shipment.warehouseId,
        warehouse: shipment.warehouse,
      });
      if (!accessCheck.allowed) {
        throw new InboundIssueError(accessCheck.message, accessCheck.status);
      }

      const issue = await tx.vendorIssue.findFirst({
        where: { id: issueId, inboundShipmentId: id },
      });
      if (!issue) throw new InboundIssueError("Discrepancy not found on this shipment", 404);

      await tx.vendorIssue.update({
        where: { id: issue.id },
        data: {
          status: "RESOLVED",
          resolvedAt: new Date(),
          resolution: resolution?.trim() || `Resolved by ${user.name}`,
        },
      });

      await logActivity(tx, {
        module: "inbound",
        action: "updated",
        entityType: "InboundShipment",
        entityId: id,
        entityRef: shipment.shipmentNo,
        details: `Resolved discrepancy ${issue.issueNo}${resolution?.trim() ? ` — ${resolution.trim()}` : ""}`,
        userId: user.id,
        userName: user.name,
      });

      // Re-evaluate line items & shipment completion if all expected bicycles have now been received
      const [remainingExpected, openShortages] = await Promise.all([
        tx.inventoryUnit.count({ where: { inboundShipmentId: id, status: "EXPECTED" } }),
        tx.vendorIssue.count({
          where: {
            inboundShipmentId: id,
            issueType: "SHORTAGE",
            status: { in: ["OPEN", "IN_PROGRESS"] },
          },
        }),
      ]);

      let snapshot: Awaited<ReturnType<typeof finaliseDelivered>> = null;
      if (remainingExpected === 0 && openShortages === 0 && shipment.status !== "DELIVERED") {
        await tx.inboundLineItem.updateMany({
          where: { shipmentId: id, sku: { not: "NON_STOCK" }, isDelivered: false },
          data: { isDelivered: true },
        });
        snapshot = await finaliseDelivered(tx, id, user.id, user.name, shipment.status);
      }

      return { issueNo: issue.issueNo, snapshot };
    });

    if (outcome.snapshot) {
      scheduleDeliveredSideEffects(outcome.snapshot, { id: user.id, name: user.name });
    }

    return successResponse({
      resolved: true,
      issueNo: outcome.issueNo,
      shipmentDelivered: Boolean(outcome.snapshot),
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    if (error instanceof InboundIssueError) return errorResponse(error.message, error.status);
    if (error instanceof ZodError) {
      return errorResponse(error.issues[0]?.message ?? "Invalid request", 400);
    }
    return failure(error, { scope: "inbound:issues:resolve", shipmentId });
  }
}

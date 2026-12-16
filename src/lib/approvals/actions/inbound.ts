import { after } from "next/server";
import { prisma } from "@/lib/db";
import { getAccess, userCan, usersWithPermission } from "@/lib/rbac";
import { canAccessWarehouse, getUserSiteScope, scopedStoreIds, type SiteScope } from "@/lib/site-scope";
import { recordApprovalEvent } from "@/lib/approvals/events";
import { logActivity } from "@/lib/activity-log";
import { notify } from "@/lib/notify";
import { APPROVAL_NOTIFICATION_ACTIONS } from "@/lib/approvals/notify-actions";
import { createLogger } from "@/lib/logger";
import type { ApprovalActionResult, ApprovalActor } from "./transfer";

import {
  canApproveInwardByPolicy,
  type InwardApprovalCheckInput,
  type InwardApprovalDecision,
  type InwardApprovalRestrictionCode,
  type ShipmentReceivingWarehouse,
} from "@/lib/approvals/inward-policy";

const log = createLogger("approvals:inbound");

export type { ApprovalActionResult, ApprovalActor } from "./transfer";
export {
  canApproveInwardByPolicy,
  type InwardApprovalCheckInput,
  type InwardApprovalDecision,
  type InwardApprovalRestrictionCode,
  type ShipmentReceivingWarehouse,
};

export interface InboundApprovalPolicyView {
  canApprove: boolean;
  canReject: boolean;
  restrictionCode: InwardApprovalRestrictionCode | "ALREADY_APPROVED" | "RETURNED" | null;
  restrictionReason: string | null;
  receivingWarehouse: ShipmentReceivingWarehouse | null;
  createdBy: {
    id: string;
    name: string;
    roleName: string | null;
  };
  eligibleApprovers: Array<{
    id: string;
    name: string;
    roleName: string;
  }>;
}

function scopeFromAccess(access: Awaited<ReturnType<typeof getAccess>> | null): SiteScope {
  return getUserSiteScope({
    storeIds: access?.user?.storeIds ?? [],
    warehouseIds: access?.user?.warehouseIds ?? [],
    warehouseStoreIds: access?.user?.warehouseStoreIds ?? [],
  });
}

/**
 * Resolves the receiving warehouse for an InboundShipment:
 * 1. Explicit `shipment.warehouse`
 * 2. First `inventoryUnits[].warehouse`
 * 3. First `lineItems[].bin.warehouse`
 * 4. Creator's store's primary active GODOWN warehouse (fallback for legacy unbinned spares bills)
 */
export async function resolveShipmentReceivingWarehouse(shipmentId: string): Promise<ShipmentReceivingWarehouse | null> {
  const row = await prisma.inboundShipment.findUnique({
    where: { id: shipmentId },
    select: {
      warehouse: { select: { id: true, name: true, code: true, storeId: true } },
      inventoryUnits: {
        take: 1,
        orderBy: { createdAt: "asc" },
        select: { warehouse: { select: { id: true, name: true, code: true, storeId: true } } },
      },
      lineItems: {
        where: { binId: { not: null } },
        take: 1,
        select: {
          bin: {
            select: {
              warehouse: { select: { id: true, name: true, code: true, storeId: true } },
            },
          },
        },
      },
      createdById: true,
    },
  });
  if (!row) return null;
  if (row.warehouse) return row.warehouse;
  if (row.inventoryUnits[0]?.warehouse) return row.inventoryUnits[0].warehouse;
  if (row.lineItems[0]?.bin?.warehouse) return row.lineItems[0].bin.warehouse;

  const creatorAccess = await getAccess(row.createdById).catch(() => null);
  if (creatorAccess?.user) {
    const creatorScope = scopeFromAccess(creatorAccess);
    const stores = scopedStoreIds(creatorScope);
    if (creatorScope.warehouseIds.length > 0) {
      const godown = await prisma.warehouse.findFirst({
        where: { isActive: true, id: { in: creatorScope.warehouseIds }, kind: "GODOWN" },
        select: { id: true, name: true, code: true, storeId: true },
        orderBy: [{ isPrimary: "desc" }, { sortOrder: "asc" }],
      });
      if (godown) return godown;
    }
    if (stores.length > 0) {
      const storeGodown = await prisma.warehouse.findFirst({
        where: { isActive: true, storeId: { in: stores }, kind: "GODOWN" },
        select: { id: true, name: true, code: true, storeId: true },
        orderBy: [{ isPrimary: "desc" }, { sortOrder: "asc" }],
      });
      if (storeGodown) return storeGodown;
    }
  }
  return null;
}

/**
 * Lists all active users who are authorized to approve a given shipment
 * (holds `inbound.approve`, not the creator, and within warehouse scope).
 */
export async function listEligibleInboundApprovers(params: {
  createdById: string;
  targetWarehouse: ShipmentReceivingWarehouse | null;
}): Promise<Array<{ id: string; name: string; roleName: string }>> {
  const holderIds = (await usersWithPermission("inbound", "approve")).filter(
    (uid) => uid !== params.createdById
  );
  if (holderIds.length === 0) return [];

  const users = await prisma.user.findMany({
    where: { id: { in: holderIds }, isActive: true },
    select: {
      id: true,
      name: true,
      role: { select: { name: true, hierarchyLevel: true } },
      storeAssignments: { select: { storeId: true } },
      warehouseAssignments: {
        select: { warehouseId: true, warehouse: { select: { storeId: true } } },
      },
    },
    orderBy: [{ name: "asc" }],
  });

  const eligible: Array<{ id: string; name: string; roleName: string }> = [];
  for (const u of users) {
    const scope: SiteScope = {
      storeIds: u.storeAssignments.map((s) => s.storeId),
      warehouseIds: u.warehouseAssignments.map((w) => w.warehouseId),
      warehouseStoreIds: [...new Set(u.warehouseAssignments.map((w) => w.warehouse.storeId))],
    };
    if (params.targetWarehouse && !canAccessWarehouse(scope, params.targetWarehouse)) {
      continue;
    }
    eligible.push({
      id: u.id,
      name: u.name,
      roleName: u.role?.name ?? "Approver",
    });
  }
  return eligible;
}

/**
 * Evaluates the full inward approval policy for a specific viewer on `GET /api/inbound/[id]`,
 * so the UI displays accurate buttons, creator/approver attribution, and clear restriction reasons.
 */
export async function getInboundApprovalPolicyView(params: {
  shipmentId: string;
  viewerId: string;
  createdById: string;
  createdByName: string;
  createdByRoleName: string | null;
  approvedAt: Date | null;
  rejectedAt: Date | null;
}): Promise<InboundApprovalPolicyView> {
  const [targetWarehouse, hasGrant, viewerAccess] = await Promise.all([
    resolveShipmentReceivingWarehouse(params.shipmentId),
    userCan(params.viewerId, "inbound", "approve"),
    getAccess(params.viewerId),
  ]);

  const eligibleApprovers = await listEligibleInboundApprovers({
    createdById: params.createdById,
    targetWarehouse,
  });

  if (params.approvedAt) {
    return {
      canApprove: false,
      canReject: false,
      restrictionCode: "ALREADY_APPROVED",
      restrictionReason: null,
      receivingWarehouse: targetWarehouse,
      createdBy: {
        id: params.createdById,
        name: params.createdByName,
        roleName: params.createdByRoleName,
      },
      eligibleApprovers,
    };
  }

  if (params.rejectedAt) {
    return {
      canApprove: false,
      canReject: false,
      restrictionCode: "RETURNED",
      restrictionReason: "Sent back for correction — waiting for resubmission before approval.",
      receivingWarehouse: targetWarehouse,
      createdBy: {
        id: params.createdById,
        name: params.createdByName,
        roleName: params.createdByRoleName,
      },
      eligibleApprovers,
    };
  }

  const viewerScope = scopeFromAccess(viewerAccess);
  const decision = canApproveInwardByPolicy({
    actorId: params.viewerId,
    hasInboundApproveGrant: hasGrant,
    actorScope: viewerScope,
    createdById: params.createdById,
    targetWarehouse,
  });

  return {
    canApprove: decision.ok,
    canReject: decision.ok,
    restrictionCode: decision.ok ? null : decision.code,
    restrictionReason: decision.ok ? null : decision.error,
    receivingWarehouse: targetWarehouse,
    createdBy: {
      id: params.createdById,
      name: params.createdByName,
      roleName: params.createdByRoleName,
    },
    eligibleApprovers,
  };
}

/** Approve a shipment. Approval is what unlocks receiving; it moves no stock by itself. */
export async function approveInbound(
  actor: ApprovalActor,
  shipmentId: string
): Promise<ApprovalActionResult> {
  const [hasGrant, actorAccess, shipment, targetWarehouse] = await Promise.all([
    userCan(actor.id, "inbound", "approve"),
    getAccess(actor.id),
    prisma.inboundShipment.findUnique({
      where: { id: shipmentId },
      select: {
        id: true,
        shipmentNo: true,
        createdById: true,
        approvedAt: true,
        rejectedAt: true,
        status: true,
      },
    }),
    resolveShipmentReceivingWarehouse(shipmentId),
  ]);

  if (!shipment) return { ok: false, error: "Shipment not found", httpStatus: 404 };

  const decision = canApproveInwardByPolicy({
    actorId: actor.id,
    hasInboundApproveGrant: hasGrant,
    actorScope: scopeFromAccess(actorAccess),
    createdById: shipment.createdById,
    targetWarehouse,
  });

  if (!decision.ok) {
    log.warn("inbound approval blocked by policy", {
      shipmentId: shipment.id,
      shipmentNo: shipment.shipmentNo,
      actorId: actor.id,
      code: decision.code,
      warehouseId: targetWarehouse?.id ?? null,
    });
    return { ok: false, error: decision.error, httpStatus: 403 };
  }

  if (shipment.approvedAt) return { ok: false, error: "Already approved", httpStatus: 400 };
  if (shipment.rejectedAt) {
    return {
      ok: false,
      error: "This shipment was sent back for correction. It can be approved once the creator resubmits it.",
      httpStatus: 409,
    };
  }

  const claimed = await prisma.$transaction(async (tx) => {
    const claim = await tx.inboundShipment.updateMany({
      where: { id: shipmentId, approvedAt: null, rejectedAt: null },
      data: {
        approvedAt: new Date(),
        approvedById: actor.id,
        ...(targetWarehouse ? { warehouseId: targetWarehouse.id } : {}),
      },
    });
    if (claim.count !== 1) return false;

    await recordApprovalEvent(tx, {
      activity: "INBOUND",
      event: "APPROVED",
      recordId: shipment.id,
      recordRef: shipment.shipmentNo,
      actorId: actor.id,
      approverId: actor.id,
      warehouseId: targetWarehouse?.id ?? null,
    });

    await logActivity(tx, {
      module: "inbound",
      action: "approved",
      entityType: "InboundShipment",
      entityId: shipment.id,
      entityRef: shipment.shipmentNo,
      toValue: "APPROVED",
      details: targetWarehouse ? `Approved for ${targetWarehouse.name}` : undefined,
      userId: actor.id,
      userName: actor.name,
    });
    return true;
  });
  if (!claimed) return { ok: false, error: "This shipment has already been reviewed.", httpStatus: 409 };

  log.info("shipment approved", {
    shipmentId: shipment.id,
    shipmentNo: shipment.shipmentNo,
    approverId: actor.id,
    warehouseId: targetWarehouse?.id ?? null,
  });
  return { ok: true, message: "Shipment approved", recordRef: shipment.shipmentNo, newStatus: "APPROVED" };
}

/** Send a shipment back to its creator with a note (R25, Q17). */
export async function rejectInbound(
  actor: ApprovalActor,
  shipmentId: string,
  note: string | null | undefined
): Promise<ApprovalActionResult> {
  const [hasGrant, actorAccess, shipment, targetWarehouse] = await Promise.all([
    userCan(actor.id, "inbound", "approve"),
    getAccess(actor.id),
    prisma.inboundShipment.findUnique({
      where: { id: shipmentId },
      select: {
        id: true,
        shipmentNo: true,
        approvedAt: true,
        rejectedAt: true,
        status: true,
        createdById: true,
        brand: { select: { name: true } },
      },
    }),
    resolveShipmentReceivingWarehouse(shipmentId),
  ]);

  if (!shipment) return { ok: false, error: "Shipment not found", httpStatus: 404 };

  const decision = canApproveInwardByPolicy({
    actorId: actor.id,
    hasInboundApproveGrant: hasGrant,
    actorScope: scopeFromAccess(actorAccess),
    createdById: shipment.createdById,
    targetWarehouse,
  });

  if (!decision.ok) {
    log.warn("inbound return blocked by policy", {
      shipmentId: shipment.id,
      shipmentNo: shipment.shipmentNo,
      actorId: actor.id,
      code: decision.code,
      warehouseId: targetWarehouse?.id ?? null,
    });
    return {
      ok: false,
      error:
        decision.code === "SELF_APPROVAL"
          ? "You cannot return an inbound shipment you created."
          : decision.error,
      httpStatus: 403,
    };
  }

  if (shipment.approvedAt) {
    return {
      ok: false,
      error: "This shipment is already approved, so it cannot be sent back. Delete it instead if it was wrong.",
      httpStatus: 409,
    };
  }
  if (shipment.status === "DELIVERED") {
    return { ok: false, error: "This shipment has already been received.", httpStatus: 409 };
  }
  if (shipment.rejectedAt) {
    return { ok: false, error: "This shipment has already been sent back.", httpStatus: 409 };
  }

  const rejectionNote = note?.trim() || null;

  const claimed = await prisma.$transaction(async (tx) => {
    const claim = await tx.inboundShipment.updateMany({
      where: { id: shipmentId, approvedAt: null, rejectedAt: null },
      data: { rejectedAt: new Date(), rejectedById: actor.id, rejectionNote },
    });
    if (claim.count !== 1) return false;

    await recordApprovalEvent(tx, {
      activity: "INBOUND",
      event: "REJECTED",
      recordId: shipment.id,
      recordRef: shipment.shipmentNo,
      actorId: actor.id,
      approverId: null,
      note: rejectionNote,
      warehouseId: targetWarehouse?.id ?? null,
    });

    await logActivity(tx, {
      module: "inbound",
      action: "returned",
      entityType: "InboundShipment",
      entityId: shipment.id,
      entityRef: shipment.shipmentNo,
      toValue: "RETURNED",
      details: rejectionNote,
      userId: actor.id,
      userName: actor.name,
    });
    return true;
  });
  if (!claimed) return { ok: false, error: "This shipment has already been reviewed.", httpStatus: 409 };

  log.info("shipment returned", {
    shipmentId: shipment.id,
    shipmentNo: shipment.shipmentNo,
    actorId: actor.id,
  });

  after(async () => {
    try {
      await notify("approval.returned", {
        recipients: [shipment.createdById],
        title: `Shipment ${shipment.shipmentNo} returned`,
        body: rejectionNote
          ? `${actor.name} sent it back: ${rejectionNote}`
          : `${actor.name} sent it back for correction`,
        refId: shipment.id,
        link: `/inbound/${shipment.id}`,
        data: { activity: "INBOUND", recordId: shipment.id },
      });
    } catch (error) {
      log.error("approval.returned notification failed", {
        shipmentId: shipment.id,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });

  return { ok: true, message: "Shipment sent back for correction", recordRef: shipment.shipmentNo, newStatus: "RETURNED" };
}

/**
 * Tell every authorized approver for this shipment's warehouse — except the creator —
 * that a shipment is waiting. Used by create (R22) and by resubmit (R25).
 */
export function notifyInboundApprovalRequested(input: {
  shipmentId: string;
  shipmentNo: string;
  actorId: string;
  actorName: string;
  summary: string;
  resubmitted: boolean;
}) {
  after(async () => {
    try {
      const targetWarehouse = await resolveShipmentReceivingWarehouse(input.shipmentId);
      const eligible = await listEligibleInboundApprovers({
        createdById: input.actorId,
        targetWarehouse,
      });
      const recipients = eligible.map((u) => u.id);
      if (recipients.length === 0) {
        log.debug("shipment waiting for approval but no eligible warehouse approvers found", {
          shipmentId: input.shipmentId,
          warehouseId: targetWarehouse?.id ?? null,
        });
        return;
      }
      await notify("approval.requested", {
        recipients,
        title: input.resubmitted
          ? `Shipment ${input.shipmentNo} resubmitted`
          : `Shipment ${input.shipmentNo} needs approval`,
        body: `${input.summary}${targetWarehouse ? ` (${targetWarehouse.name})` : ""} — raised by ${input.actorName}`,
        refId: input.shipmentId,
        link: `/inbound/${input.shipmentId}`,
        data: { activity: "INBOUND", recordId: input.shipmentId },
        actions: APPROVAL_NOTIFICATION_ACTIONS,
      });
    } catch (error) {
      log.error("approval.requested notification failed", {
        shipmentId: input.shipmentId,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });
}

import type { SiteScope } from "../site-scope";

export interface ShipmentReceivingWarehouse {
  id: string;
  name: string;
  code: string;
  storeId: string;
}

export interface InwardApprovalCheckInput {
  actorId: string;
  hasInboundApproveGrant: boolean;
  actorScope: SiteScope;
  createdById: string;
  targetWarehouse: ShipmentReceivingWarehouse | null;
}

export type InwardApprovalRestrictionCode =
  | "NO_PERMISSION"
  | "SELF_APPROVAL"
  | "CROSS_WAREHOUSE";

export type InwardApprovalDecision =
  | { ok: true }
  | { ok: false; code: InwardApprovalRestrictionCode; error: string };

function scopeAllowsWarehouse(
  scope: SiteScope,
  warehouse: { id: string; storeId: string | null | undefined }
): boolean {
  if (scope.warehouseIds.length > 0) {
    return scope.warehouseIds.includes(warehouse.id);
  }
  if (scope.storeIds.length > 0) {
    return Boolean(warehouse.storeId) && scope.storeIds.includes(warehouse.storeId as string);
  }
  return true;
}

/**
 * Pure Inward-specific approval policy:
 * Creating a purchase invoice (Accounts, Purchase Staff, another Manager, or Administrator)
 * and verifying physical warehouse receipt (authorized Warehouse Manager or Administrator)
 * are separate operational responsibilities.
 */
export function canApproveInwardByPolicy(input: InwardApprovalCheckInput): InwardApprovalDecision {
  if (!input.hasInboundApproveGrant) {
    return {
      ok: false,
      code: "NO_PERMISSION",
      error: "You do not have permission to approve inward shipments. Only an authorized Warehouse Manager or Administrator can approve.",
    };
  }
  if (input.actorId === input.createdById) {
    return {
      ok: false,
      code: "SELF_APPROVAL",
      error: "Self-approval is blocked: you cannot approve or return an inward shipment you created.",
    };
  }
  if (input.targetWarehouse && !scopeAllowsWarehouse(input.actorScope, input.targetWarehouse)) {
    return {
      ok: false,
      code: "CROSS_WAREHOUSE",
      error: `Cross-warehouse approval blocked: this shipment is assigned to ${input.targetWarehouse.name}, which is outside your assigned warehouse scope.`,
    };
  }
  return { ok: true };
}

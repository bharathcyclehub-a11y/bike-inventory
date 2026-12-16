import type { Prisma } from "@prisma/client";
import type { CurrentUser } from "@/lib/auth-helpers";
import { userCan } from "@/lib/rbac";
import {
  canAccessWarehouse,
  getUserSiteScope,
  isSiteScoped,
  scopedStoreIds,
  type SiteScope,
} from "@/lib/site-scope";

export interface InboundViewerAccess {
  dashboardRole: "MANAGER" | "STAFF";
  isStaffReceiverOnly: boolean;
  canApprove: boolean;
  canIntake: boolean;
  canReceive: boolean;
  canDelete: boolean;
  canPrintLabels: boolean;
  canSeeFinancials: boolean;
  scope: SiteScope;
  isScoped: boolean;
}

/**
 * Computes data-driven RBAC + site-scope capabilities for Inward viewing and receiving.
 *
 * Warehouse Staff (physical receivers without `inbound.approve`, `inbound.create`, `accounts.view`,
 * or `purchase_orders.view`) operate in `STAFF` mode:
 * - Only approved shipments (`approvedAt IS NOT NULL`) for their assigned warehouse(s) are accessible.
 * - All financial fields (invoice total, unit rates, line amounts, GST, bill PDFs/images, Zoho bill refs)
 *   are redacted at the API layer as well as hidden in the UI.
 */
export async function resolveInboundViewerAccess(user: CurrentUser): Promise<InboundViewerAccess> {
  const [
    canApprove,
    canIntake,
    canReceive,
    canDelete,
    canBarcodeCreate,
    canBarcodeView,
    canInboundView,
    canAccountsView,
    canPoView,
  ] = await Promise.all([
    userCan(user.id, "inbound", "approve"),
    userCan(user.id, "inbound", "create"),
    userCan(user.id, "inbound", "edit"),
    userCan(user.id, "inbound", "delete"),
    userCan(user.id, "barcode", "create"),
    userCan(user.id, "barcode", "view"),
    userCan(user.id, "inbound", "view"),
    userCan(user.id, "accounts", "view"),
    userCan(user.id, "purchase_orders", "view"),
  ]);

  const isManagerOrIntake = canApprove || canIntake;
  const canSeeFinancials = isManagerOrIntake || canAccountsView || canPoView;
  const isStaffReceiverOnly = !isManagerOrIntake && !canSeeFinancials;
  const scope = getUserSiteScope(user);

  return {
    dashboardRole: isStaffReceiverOnly ? "STAFF" : "MANAGER",
    isStaffReceiverOnly,
    canApprove,
    canIntake,
    canReceive,
    canDelete,
    canPrintLabels: canBarcodeCreate || canBarcodeView || canInboundView,
    canSeeFinancials,
    scope,
    isScoped: isSiteScoped(scope),
  };
}

/**
 * Prisma `where` clause enforcing warehouse site-scope AND (for Warehouse Staff) `approvedAt IS NOT NULL`.
 */
export function buildInboundScopeWhere(access: InboundViewerAccess): Prisma.InboundShipmentWhereInput {
  const parts: Prisma.InboundShipmentWhereInput[] = [];

  if (access.isStaffReceiverOnly) {
    parts.push({ approvedAt: { not: null } });
  }

  if (access.scope.warehouseIds.length > 0) {
    parts.push({
      OR: [
        { warehouseId: { in: access.scope.warehouseIds } },
        {
          warehouseId: null,
          inventoryUnits: { some: { warehouseId: { in: access.scope.warehouseIds } } },
        },
      ],
    });
  } else {
    const stores = scopedStoreIds(access.scope);
    if (stores.length > 0) {
      parts.push({
        OR: [
          { warehouse: { storeId: { in: stores } } },
          {
            warehouseId: null,
            inventoryUnits: { some: { warehouse: { storeId: { in: stores } } } },
          },
        ],
      });
    }
  }

  if (parts.length === 0) return {};
  if (parts.length === 1) return parts[0];
  return { AND: parts };
}

export function assertViewerCanAccessShipment(
  access: InboundViewerAccess,
  shipment: {
    approvedAt: Date | string | null;
    warehouseId?: string | null;
    warehouse?: { id: string; storeId: string | null } | null;
    fallbackUnitWarehouses?: Array<{ id: string; storeId: string | null }>;
  }
): { allowed: true } | { allowed: false; status: number; message: string } {
  if (access.isStaffReceiverOnly && !shipment.approvedAt) {
    return {
      allowed: false,
      status: 403,
      message: "This shipment has not been approved by the Warehouse Manager yet.",
    };
  }

  if (access.isScoped) {
    if (shipment.warehouse) {
      if (!canAccessWarehouse(access.scope, shipment.warehouse)) {
        return {
          allowed: false,
          status: 403,
          message: "Access denied: this inward shipment belongs to another warehouse.",
        };
      }
    } else if (shipment.warehouseId) {
      if (
        access.scope.warehouseIds.length > 0 &&
        !access.scope.warehouseIds.includes(shipment.warehouseId)
      ) {
        return {
          allowed: false,
          status: 403,
          message: "Access denied: this inward shipment belongs to another warehouse.",
        };
      }
    } else if (shipment.fallbackUnitWarehouses && shipment.fallbackUnitWarehouses.length > 0) {
      const anyAllowed = shipment.fallbackUnitWarehouses.some((wh) =>
        canAccessWarehouse(access.scope, wh)
      );
      if (!anyAllowed) {
        return {
          allowed: false,
          status: 403,
          message: "Access denied: this inward shipment belongs to another warehouse.",
        };
      }
    } else if (access.isStaffReceiverOnly) {
      return {
        allowed: false,
        status: 403,
        message: "Access denied: this inward shipment is not assigned to your warehouse.",
      };
    }
  }

  return { allowed: true };
}

/**
 * Strips purchase prices, invoice totals, bill PDFs/images, and accounting identifiers
 * when returning shipment payloads to Warehouse Staff (`!access.canSeeFinancials`).
 */
export function redactShipmentFinancials<T extends Record<string, unknown>>(
  shipment: T,
  access: InboundViewerAccess
): T & { financialsRedacted: boolean } {
  if (access.canSeeFinancials) {
    return {
      ...shipment,
      financialsRedacted: false,
    };
  }

  const copy: Record<string, unknown> = {
    ...shipment,
    totalAmount: null,
    billImageUrl: null,
    billPdfUrl: null,
    vendorBillId: null,
    vendorBill: null,
    zohoBillId: null,
    zohoBillNumber: null,
    zohoPushStatus: null,
    zohoPushProvider: null,
    zohoPushError: null,
    zohoPushedAt: null,
    financialsRedacted: true,
  };

  if (Array.isArray(copy.lineItems)) {
    copy.lineItems = (copy.lineItems as Array<Record<string, unknown>>).map((li) => ({
      ...li,
      rate: null,
      amount: null,
      gstPercent: null,
      gstAmount: null,
    }));
  }

  return copy as T & { financialsRedacted: boolean };
}

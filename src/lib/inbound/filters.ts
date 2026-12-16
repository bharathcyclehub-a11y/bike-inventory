import type { Prisma } from "@prisma/client";

/**
 * The `/inbound` quick filters — shared across `GET /api/inbound`, `GET /api/inbound/stats`,
 * the dashboard overview card, and Role-Based Inward Queues (Manager vs Warehouse Staff).
 */

export const INBOUND_QUICK_FILTERS = [
  "not_approved",
  "physical_receiving",
  "awaiting_arrival",
  "receiving",
  "labels_ready",
  "returned",
  "approved_not_received",
  "partial",
  "completed",
  "this_week",
] as const;

export type InboundQuickFilter = (typeof INBOUND_QUICK_FILTERS)[number];

export function isInboundQuickFilter(value: string | null | undefined): value is InboundQuickFilter {
  return !!value && (INBOUND_QUICK_FILTERS as readonly string[]).includes(value);
}

/** End of this week (Sunday), the same arithmetic `api/inbound` and `api/inbound/stats` use. */
export function inboundWeekEnd(now: Date = new Date()): Date {
  const weekEnd = new Date(now);
  weekEnd.setDate(weekEnd.getDate() + (7 - weekEnd.getDay()));
  return weekEnd;
}

/** Raised, not approved, not sent back, not received in full. */
export const INBOUND_NOT_APPROVED_WHERE: Prisma.InboundShipmentWhereInput = {
  approvedAt: null,
  rejectedAt: null,
  status: { not: "DELIVERED" },
};

/** Approved and awaiting physical truck arrival (0 units scanned so far, 0 open discrepancies). */
export const INBOUND_AWAITING_ARRIVAL_WHERE: Prisma.InboundShipmentWhereInput = {
  approvedAt: { not: null },
  status: "IN_TRANSIT",
  inventoryUnits: {
    none: {
      status: { notIn: ["EXPECTED", "LOST", "RESET"] },
    },
  },
  lineItems: {
    none: { isDelivered: true },
  },
  discrepancies: {
    none: { status: { in: ["OPEN", "IN_PROGRESS"] } },
  },
};

/** Approved and actively in physical receiving (at least 1 unit scanned, partial status, or open discrepancy). */
export const INBOUND_ACTIVE_RECEIVING_WHERE: Prisma.InboundShipmentWhereInput = {
  approvedAt: { not: null },
  status: { not: "DELIVERED" },
  OR: [
    { status: "PARTIALLY_DELIVERED" },
    {
      inventoryUnits: {
        some: {
          status: { notIn: ["EXPECTED", "LOST", "RESET"] },
        },
      },
    },
    { lineItems: { some: { isDelivered: true } } },
    { discrepancies: { some: { status: { in: ["OPEN", "IN_PROGRESS"] } } } },
  ],
};

/** Manager primary queue: all approved shipments awaiting arrival or currently receiving. */
export const INBOUND_PHYSICAL_RECEIVING_WHERE: Prisma.InboundShipmentWhereInput = {
  approvedAt: { not: null },
  status: { in: ["IN_TRANSIT", "PARTIALLY_DELIVERED"] },
};

export function inboundQuickFilterWhere(
  filter: InboundQuickFilter,
  now: Date = new Date()
): Prisma.InboundShipmentWhereInput {
  switch (filter) {
    case "not_approved":
      return INBOUND_NOT_APPROVED_WHERE;
    case "physical_receiving":
      return INBOUND_PHYSICAL_RECEIVING_WHERE;
    case "awaiting_arrival":
      return INBOUND_AWAITING_ARRIVAL_WHERE;
    case "receiving":
      return INBOUND_ACTIVE_RECEIVING_WHERE;
    case "labels_ready":
      return {
        approvedAt: { not: null },
        status: { in: ["IN_TRANSIT", "PARTIALLY_DELIVERED"] },
        inventoryUnits: { some: { status: "EXPECTED" } },
      };
    case "returned":
      return { rejectedAt: { not: null }, approvedAt: null };
    case "approved_not_received":
      return { approvedAt: { not: null }, status: "IN_TRANSIT" };
    case "partial":
      return { status: "PARTIALLY_DELIVERED" };
    case "completed":
      return { status: "DELIVERED" };
    case "this_week":
      return { status: "IN_TRANSIT", expectedDeliveryDate: { lte: inboundWeekEnd(now) } };
  }
}

export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { getCurrentUser } from "@/lib/auth-helpers";
import { userCan } from "@/lib/rbac";
import { createLogger } from "@/lib/logger";

const log = createLogger("api:work:queue");

export interface WorkQueueItem {
  id: string;
  kind: "inbound" | "transfer" | "outbound" | "audit";
  refNo: string;
  statusLabel: string;
  statusTone: "red" | "blue" | "amber" | "green";
  title: string;
  subtitle: string;
  ctaLabel: string;
  href: string;
  secondaryLabel: string;
  secondaryHref: string;
}

export async function GET(req: NextRequest) {
  try {
    const user = await getCurrentUser();
    if (!user) return errorResponse("Unauthorized", 401);

    const { searchParams } = new URL(req.url);
    const storeId = searchParams.get("storeId") || undefined;

    const [canViewInbound, canEditInbound, canApproveInbound, canViewTransfers, canViewDeliveries, canViewAudit, canApproveAudit] =
      await Promise.all([
        userCan(user.id, "inbound", "view"),
        userCan(user.id, "inbound", "edit"),
        userCan(user.id, "inbound", "approve"),
        userCan(user.id, "transfers", "view"),
        userCan(user.id, "deliveries", "view"),
        userCan(user.id, "stock_audit", "view"),
        userCan(user.id, "stock_audit", "approve"),
      ]);

    const items: WorkQueueItem[] = [];

    // 1. Inbound: Approved shipments with lines left to receive (or awaiting approval)
    if (canViewInbound) {
      if (canEditInbound) {
        const shipments = await prisma.inboundShipment.findMany({
          where: {
            approvedAt: { not: null },
            status: { in: ["IN_TRANSIT", "PARTIALLY_DELIVERED"] },
          },
          orderBy: { expectedDeliveryDate: "asc" },
          take: 50,
          select: {
            id: true,
            shipmentNo: true,
            status: true,
            brand: { select: { name: true } },
            lineItems: {
              where: { isDelivered: false },
              select: { id: true },
            },
          },
        });
        for (const s of shipments) {
          const left = s.lineItems.length;
          if (left === 0) continue;
          items.push({
            id: `inbound-${s.id}`,
            kind: "inbound",
            refNo: s.shipmentNo,
            statusLabel: s.status === "PARTIALLY_DELIVERED" ? "Partly received" : "Approved",
            statusTone: "red",
            title: s.brand.name,
            subtitle: `${left} ${left === 1 ? "line" : "lines"} left to receive`,
            ctaLabel: "Continue receiving",
            href: `/inbound/${s.id}`,
            secondaryLabel: "Issues",
            secondaryHref: "/vendor-issues",
          });
        }
      }

      if (canApproveInbound) {
        const unapproved = await prisma.inboundShipment.findMany({
          where: {
            approvedAt: null,
            rejectedAt: null,
            status: "IN_TRANSIT",
            createdById: { not: user.id },
          },
          orderBy: { createdAt: "asc" },
          take: 50,
          select: {
            id: true,
            shipmentNo: true,
            totalItems: true,
            brand: { select: { name: true } },
          },
        });
        for (const u of unapproved) {
          items.push({
            id: `inbound-approve-${u.id}`,
            kind: "inbound",
            refNo: u.shipmentNo,
            statusLabel: "Needs approval",
            statusTone: "amber",
            title: u.brand.name,
            subtitle: `${u.totalItems} billed ${u.totalItems === 1 ? "unit" : "units"} waiting sign-off`,
            ctaLabel: "Review shipment",
            href: `/inbound/${u.id}`,
            secondaryLabel: "All inbound",
            secondaryHref: "/inbound",
          });
        }
      }
    }

    // 2. Transfers: In-transit arrivals + Approved waiting to send
    if (canViewTransfers) {
      const transferFilters: Prisma.TransferOrderWhereInput[] = [];
      if (storeId) {
        transferFilters.push({
          OR: [{ toWarehouse: { storeId } }, { fromWarehouse: { storeId } }],
        });
      }
      if (user.warehouseIds.length > 0) {
        transferFilters.push({
          OR: [
            { fromWarehouseId: { in: user.warehouseIds } },
            { toWarehouseId: { in: user.warehouseIds } },
            { assignedToId: user.id },
          ],
        });
      }

      const transfers = await prisma.transferOrder.findMany({
        where: {
          status: { in: ["IN_TRANSIT", "APPROVED"] },
          ...(transferFilters.length > 0 ? { AND: transferFilters } : {}),
        },
        orderBy: { updatedAt: "desc" },
        take: 50,
        select: {
          id: true,
          orderNo: true,
          status: true,
          assignedToId: true,
          assignedTo: { select: { name: true } },
          fromWarehouseId: true,
          toWarehouseId: true,
          fromWarehouse: { select: { name: true } },
          toWarehouse: { select: { name: true } },
        },
      });
      for (const t of transfers) {
        const routeLabel = `${t.fromWarehouse?.name ?? "Source"} → ${t.toWarehouse?.name ?? "Destination"}`;
        const inTransit = t.status === "IN_TRANSIT";
        items.push({
          id: `transfer-${t.id}`,
          kind: "transfer",
          refNo: t.orderNo,
          statusLabel: inTransit
            ? "Arriving"
            : t.assignedToId === user.id
              ? "Assigned to you"
              : "Waiting to send",
          statusTone: inTransit ? "blue" : "amber",
          title: routeLabel,
          subtitle: inTransit
            ? "Ready to scan in Receive"
            : t.assignedTo
              ? `Assigned to ${t.assignedTo.name} · Scan stickers & send`
              : "Scan stickers & send",
          ctaLabel: inTransit ? "Scan & Receive" : "Scan & Send",
          href: `/transfers/${t.id}`,
          secondaryLabel: "Transfers",
          secondaryHref: "/transfers",
        });
      }
    }

    // 3. Outbound: Scheduled/Packed orders whose floor stock is not reserved yet
    if (canViewDeliveries) {
      const unheld = await prisma.delivery.findMany({
        where: {
          status: { in: ["SCHEDULED", "PACKED"] },
          stockReservedAt: null,
          warehouseId: { not: null },
          ...(storeId ? { storeId } : {}),
        },
        orderBy: { updatedAt: "desc" },
        take: 50,
        select: {
          id: true,
          invoiceNo: true,
          customerName: true,
          status: true,
        },
      });
      for (const d of unheld) {
        items.push({
          id: `outbound-${d.id}`,
          kind: "outbound",
          refNo: d.invoiceNo,
          statusLabel: "Stock not reserved",
          statusTone: "amber",
          title: d.customerName,
          subtitle: "Scheduled — reserve floor stock or raise transfer",
          ctaLabel: "Open customer order",
          href: `/deliveries/${d.id}`,
          secondaryLabel: "Outbound",
          secondaryHref: "/deliveries",
        });
      }
    }

    // 4. Stock Audit: Assigned bin counts in progress or awaiting review
    if (canViewAudit) {
      const audits = await prisma.stockCount.findMany({
        where: {
          ...(storeId ? { storeId } : {}),
          OR: [
            { assignedToId: user.id, status: { in: ["PENDING", "IN_PROGRESS"] } },
            ...(canApproveAudit ? [{ status: "COMPLETED", assignedToId: { not: user.id } }] : []),
          ],
        },
        orderBy: { dueDate: "asc" },
        take: 50,
        select: {
          id: true,
          countNo: true,
          title: true,
          status: true,
          bin: { select: { code: true } },
        },
      });
      for (const a of audits) {
        const isReview = a.status === "COMPLETED";
        items.push({
          id: `audit-${a.id}`,
          kind: "audit",
          refNo: a.countNo ?? "AUDIT",
          statusLabel: isReview ? "Ready to review" : a.status === "IN_PROGRESS" ? "Counting" : "Assigned",
          statusTone: isReview ? "green" : "blue",
          title: a.bin?.code ? `Bin ${a.bin.code} — ${a.title}` : a.title,
          subtitle: isReview
            ? "Verify count or apply stock correction"
            : "Count physical stock in assigned bin",
          ctaLabel: isReview ? "Review count" : "Continue count",
          href: isReview ? `/stock-audit/${a.id}/review` : `/stock-audit/${a.id}`,
          secondaryLabel: "All audits",
          secondaryHref: "/stock-audit",
        });
      }
    }

    const toneOrder: Record<WorkQueueItem["statusTone"], number> = {
      red: 0,
      amber: 1,
      blue: 2,
      green: 3,
    };
    items.sort((a, b) => toneOrder[a.statusTone] - toneOrder[b.statusTone]);

    return successResponse({ items, totalCount: items.length });
  } catch (err) {
    log.error("work queue failed", {
      message: err instanceof Error ? err.message : String(err),
    });
    return errorResponse("Failed to load work queue", 500);
  }
}

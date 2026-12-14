export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { timingSafeEqual } from "crypto";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import {
  floorWarehouseForInvoice,
  listFloorWarehousesWithPrefix,
  deliveryFieldsFromInvoiceDetail,
  invoiceHasMainBicycle,
} from "@/lib/deliveries/zoho-invoice";
import { toPlus91 } from "@/lib/phone";
import { createLogger } from "@/lib/logger";

const log = createLogger("webhooks:zoho-invoice");

function verifyWebhookSecret(req: NextRequest): boolean {
  const expected =
    process.env.ZOHO_WEBHOOK_SECRET?.trim() || process.env.ZOHO_SYNC_SECRET?.trim();
  if (!expected) return false;

  const headerSecret = req.headers.get("x-webhook-secret")?.trim() || "";
  const authHeader = req.headers.get("authorization")?.trim() || "";
  const bearerSecret = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  const querySecret = req.nextUrl.searchParams.get("secret")?.trim() || "";

  const candidate = headerSecret || bearerSecret || querySecret;
  if (!candidate || candidate.length !== expected.length) return false;

  try {
    return timingSafeEqual(Buffer.from(candidate), Buffer.from(expected));
  } catch {
    return false;
  }
}

/**
 * POST /api/webhooks/zoho-invoice
 *
 * Receives new/completed invoice payloads directly from Zoho Books / Zakya automation webhooks.
 * Zero Zoho API calls are made — Zoho pushes the invoice JSON directly, and this handler
 * creates a `PENDING` Delivery matched to its Floor warehouse by invoice prefix.
 */
export async function POST(req: NextRequest) {
  try {
    if (!process.env.ZOHO_WEBHOOK_SECRET && !process.env.ZOHO_SYNC_SECRET) {
      log.error("zoho webhook secret not configured");
      return errorResponse("Webhook secret is not configured on server", 503);
    }

    if (!verifyWebhookSecret(req)) {
      log.warn("zoho webhook unauthorized request");
      return errorResponse("Unauthorized webhook", 401);
    }

    const body = (await req.json().catch(() => null)) as
      | { invoice?: Parameters<typeof deliveryFieldsFromInvoiceDetail>[0] }
      | Parameters<typeof deliveryFieldsFromInvoiceDetail>[0]
      | null;

    if (!body) {
      return errorResponse("Invalid JSON payload", 400);
    }

    const inv =
      "invoice" in body && body.invoice && typeof body.invoice === "object"
        ? body.invoice
        : (body as Parameters<typeof deliveryFieldsFromInvoiceDetail>[0]);

    const invoiceNo = inv.invoice_number?.trim();
    if (!invoiceNo) {
      return errorResponse("Missing invoice_number in webhook payload", 400);
    }

    // Idempotent: ignore duplicate webhook deliveries for the same invoiceNo
    const existing = await prisma.delivery.findFirst({
      where: { invoiceNo },
      select: { id: true, status: true },
    });
    if (existing) {
      return successResponse({
        created: false,
        skipped: true,
        reason: "already_exists",
        id: existing.id,
        invoiceNo,
        status: existing.status,
      });
    }

    const floors = await listFloorWarehousesWithPrefix(prisma);
    const fields = deliveryFieldsFromInvoiceDetail(inv);

    // Only import main bicycle sales — skip accessory-only / spare-only / service-only / toy bills
    const hasBicycle = await invoiceHasMainBicycle(prisma, fields.lineItems);
    if (!hasBicycle) {
      log.info("zoho webhook skipped non-bicycle invoice", { invoiceNo });
      return successResponse({
        created: false,
        skipped: true,
        reason: "no_bicycle_in_invoice",
        invoiceNo,
      });
    }

    const match = floorWarehouseForInvoice(invoiceNo, floors);

    const created = await prisma.delivery.create({
      data: {
        ...fields,
        customerPhone: toPlus91(fields.customerPhone),
        zohoPaymentStatus: fields.zohoPaymentStatus,
        zohoBalance: fields.zohoBalance,
        invoiceNo,
        warehouseId: match?.warehouseId ?? null,
        storeId: match?.storeId ?? null,
        status: "PENDING",
        lineItems: fields.lineItems.length > 0 ? fields.lineItems : undefined,
      },
      select: { id: true, invoiceNo: true, status: true, warehouseId: true },
    });

    log.info("zoho webhook created pending outbound", {
      id: created.id,
      invoiceNo: created.invoiceNo,
      warehouseId: created.warehouseId,
    });

    return successResponse({ created: true, delivery: created }, 201);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Webhook processing failed";
    log.error("zoho webhook failed", { message });
    return errorResponse(message, 500);
  }
}

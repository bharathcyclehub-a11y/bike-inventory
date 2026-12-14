export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { getBooks, getZakya, type IntegrationClient } from "@/lib/integrations";
import {
  floorWarehouseForInvoice,
  listFloorWarehousesWithPrefix,
  deliveryFieldsFromInvoiceDetail,
  invoiceHasMainBicycle,
} from "@/lib/deliveries/zoho-invoice";
import { serialLookupCandidates } from "@/lib/deliveries/serial-match";
import { toPlus91 } from "@/lib/phone";
import { createLogger } from "@/lib/logger";

const log = createLogger("deliveries:import-zoho");

/*
 * Direct invoice import — fetches invoice details from Zoho and creates Delivery.
 * Skips the full pull pipeline (no preview/approve flow).
 * Used for quick single-invoice search & import.
 */
export async function POST(req: NextRequest) {
  try {
    // deliveries.FETCH — fetch and import are one tick (plan 1410-per-module-fetch-permissions,
    // R2, owner 14 Oct 2026: "one fetch permission … anybody can fetch and import"). This was
    // `zoho.approve`, a second grant on top of the fetch. The /deliveries Import button checks
    // the same tick, so the button and this route cannot disagree.
    await requireFeature("deliveries", "fetch");
    const { invoiceIds } = (await req.json()) as { invoiceIds: string[] };

    if (!invoiceIds || invoiceIds.length === 0) {
      return errorResponse("No invoice IDs provided", 400);
    }

    // Both sources in parallel — each is a config read and a possible token refresh, and
    // the answers are independent. Request-scoped, so any later step reuses these.
    const [zoho, zakya] = await Promise.all([getBooks(), getZakya()]);

    if (!zoho && !zakya) {
      return errorResponse("No Zoho source connected", 400);
    }

    // Plan 0312 (R2): Zakya POS preferred first so `line_items[].serial_numbers` scanned at POS
    // billing are preserved; fall back to Zoho Books when Zakya does not carry the invoice.
    const primaryClient: IntegrationClient = (zakya ?? zoho)!;
    const fallbackClient: IntegrationClient | null = zakya && zoho ? zoho : null;

    // Active FLOOR warehouses carrying a prefix, loaded once for attribution, not per invoice
    // (plan 1609-deliveries, T1 — the prefix moved from Store to the floor warehouse).
    const floors = await listFloorWarehousesWithPrefix(prisma);
    log.debug("direct import started", { invoices: invoiceIds.length, floors: floors.length });

    let imported = 0;
    const errors: string[] = [];

    for (const invoiceId of invoiceIds) {
      try {
        // Get invoice detail with line items (Zakya first, fallback to Books)
        let detail = await primaryClient.getInvoice(invoiceId).catch(() => ({ invoice: undefined }));
        if (!detail.invoice && fallbackClient) {
          detail = await fallbackClient.getInvoice(invoiceId);
        }
        const inv = detail.invoice;

        if (!inv) {
          errors.push(`Invoice ${invoiceId}: not found`);
          continue;
        }

        // Delivery.invoiceNo is required and is what every later lookup matches on, so an
        // invoice without a number cannot be imported. Previously the client was typed
        // `any`, so `undefined` reached prisma.delivery.create() and failed there with a
        // Prisma error naming a column rather than a sentence naming the invoice.
        const invoiceNo = inv.invoice_number;
        if (!invoiceNo) {
          errors.push(`Invoice ${invoiceId}: Zoho returned no invoice number`);
          continue;
        }

        // THE `BCC/` SKIP IS GONE (O8, owner 4 Sep).
        //
        // This was the third of three routes hardcoding a store NAME to decide what not to
        // import. Bharath Cycle Centre has its own GSTIN and its own stock; hiding its
        // invoices meant its deliveries never existed and its stock never moved. The FLOOR
        // warehouse that sold it is now resolved from Warehouse.invoicePrefix and recorded on
        // the row, with its store (T3). No match is a Dummy: both null, no fallback (A41b).

        // Check duplicate
        const exists = await prisma.delivery.findFirst({
          where: { invoiceNo },
        });
        if (exists) {
          errors.push(`${invoiceNo}: already imported`);
          continue;
        }

        // One shared mapper with the review-flow import (pull-review/approve), so the two
        // paths cannot drift. They HAD drifted — only this one read the address, area,
        // pincode and salesperson.
        const fields = deliveryFieldsFromInvoiceDetail(inv);
        if (!(await invoiceHasMainBicycle(prisma, fields.lineItems))) {
          errors.push(`${invoiceNo}: skipped (spares / service / accessories / non-bicycle invoice)`);
          continue;
        }
        const match = floorWarehouseForInvoice(invoiceNo, floors);

        const created = await prisma.delivery.create({
          data: {
            ...fields,
            // +91-XXXXXXXXXX, as every phone in the deliveries flow is written (B3b).
            customerPhone: toPlus91(fields.customerPhone),
            // Zoho's payment snapshot at import (A31) — already in `fields`, named here so a
            // later edit to the spread cannot drop it silently.
            zohoPaymentStatus: fields.zohoPaymentStatus,
            zohoBalance: fields.zohoBalance,
            invoiceNo,
            warehouseId: match?.warehouseId ?? null,
            storeId: match?.storeId ?? null,
            status: "PENDING",
            lineItems: fields.lineItems.length > 0 ? fields.lineItems : undefined,
          },
          select: { id: true },
        });

        // Auto-reserve billed serials on the matched floor warehouse (supports both `9149-3` and `C275SS-9149-3`).
        const billedSerialCandidates = Array.from(
          new Set(
            fields.lineItems.flatMap((li) =>
              (li.serialNumbers ?? []).flatMap((sn) => serialLookupCandidates(sn, li.sku))
            )
          )
        );
        if (billedSerialCandidates.length > 0 && match?.warehouseId) {
          await prisma.inventoryUnit.updateMany({
            where: {
              warehouseId: match.warehouseId,
              reservedForDeliveryId: null,
              OR: billedSerialCandidates.map((sn) => ({
                unitCode: { equals: sn, mode: "insensitive" as const },
              })),
            },
            data: { reservedForDeliveryId: created.id, reservedAt: new Date() },
          });
        }
        imported++;
        log.info("invoice imported", {
          deliveryId: created.id, invoiceNo, warehouseId: match?.warehouseId ?? null, dummy: !match,
        });
      } catch (e) {
        log.error("invoice import failed", { invoiceId, message: e instanceof Error ? e.message : String(e) });
        errors.push(`${invoiceId}: ${e instanceof Error ? e.message : "Failed"}`);
      }
    }

    log.info("direct import finished", { requested: invoiceIds.length, imported, errors: errors.length });
    return successResponse({ imported, errors, total: invoiceIds.length });
  } catch (error) {
    if (error instanceof AuthError) {
      log.warn("direct import refused", { status: error.status });
      return errorResponse(error.message, error.status);
    }
    log.error("direct import failed", { message: error instanceof Error ? error.message : String(error) });
    return errorResponse(error instanceof Error ? error.message : "Import failed", 500);
  }
}

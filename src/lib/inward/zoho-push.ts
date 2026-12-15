import { prisma } from "@/lib/db";
import {
  getBooks,
  getInventory,
  getZakya,
  type IntegrationClient,
  type ProviderKey,
} from "@/lib/integrations";
import { createLogger } from "@/lib/logger";

const log = createLogger("inward:zoho-push");

export interface PushInwardResult {
  ok: boolean;
  status: "PUSHED" | "FAILED" | "NOT_CONNECTED";
  provider: ProviderKey | null;
  zohoBillId: string | null;
  zohoBillNumber: string | null;
  serialsPushed: number;
  error: string | null;
}

async function resolveZohoVendorId(
  client: IntegrationClient,
  vendor: { id: string; name: string; gstin: string | null; zohoVendorId: string | null }
): Promise<string | null> {
  if (vendor.zohoVendorId) return vendor.zohoVendorId;

  const found = await client.searchContacts(vendor.name.trim(), "vendor").catch(() => null);
  const exact = found?.contacts?.find(
    (c) => c.contact_name.trim().toLowerCase() === vendor.name.trim().toLowerCase()
  );
  const contactId = exact?.contact_id || found?.contacts?.[0]?.contact_id || null;
  if (contactId) {
    await prisma.vendor.update({ where: { id: vendor.id }, data: { zohoVendorId: contactId } }).catch(() => {});
    return contactId;
  }

  const created = await client.createContact({
    name: vendor.name.trim(),
    gstin: vendor.gstin,
  });
  const newId = created?.contact?.contact_id || null;
  if (newId && !client.isMock) {
    await prisma.vendor.update({ where: { id: vendor.id }, data: { zohoVendorId: newId } }).catch(() => {});
  }
  return newId;
}

/**
 * Push a newly entered or retried Inward Shipment (+ pre-generated `{CAT}-{SKU}-{N}` bicycle
 * serial numbers) cleanly to Zoho/Zakya and persist the exact push outcome on `InboundShipment`.
 *
 * Strategy:
 * 1. Prefer serial-capable client (`ZAKYA_POS` else `ZOHO_INVENTORY`), falling back to `ZOHO_BOOKS`
 *    when only Books is connected.
 * 2. Check for duplicate existing bill number first so a retry links cleanly instead of failing.
 * 3. Persist `zohoPushStatus`, `zohoPushProvider`, `zohoBillId`, `zohoBillNumber`, and any
 *    human-readable `zohoPushError` so staff can immediately verify or retry on `1 Inward`.
 */
export async function pushInboundShipmentToZoho(
  shipmentId: string,
  options?: {
    fileBase64?: string | null;
    fileName?: string | null;
    taxType?: "IGST" | "CGST_SGST";
  }
): Promise<PushInwardResult> {
  const shipment = await prisma.inboundShipment.findUnique({
    where: { id: shipmentId },
    include: {
      brand: { select: { id: true, name: true } },
      vendor: {
        select: { id: true, name: true, gstin: true, zohoVendorId: true, paymentTermDays: true },
      },
      vendorBill: {
        include: {
          vendor: {
            select: { id: true, name: true, gstin: true, zohoVendorId: true, paymentTermDays: true },
          },
        },
      },
      lineItems: {
        include: {
          product: { select: { id: true, name: true, sku: true, zohoItemId: true } },
        },
      },
    },
  });

  if (!shipment) {
    return {
      ok: false,
      status: "FAILED",
      provider: null,
      zohoBillId: null,
      zohoBillNumber: null,
      serialsPushed: 0,
      error: "Inward shipment not found.",
    };
  }

  // Prefer Zakya POS -> Zoho Inventory (serial-capable), else Zoho Books. Zakya first: same Zoho
  // organization, but its plan is PAID while Zoho Inventory's is FREE, and the free plan refuses
  // serial numbers with code 9210 (9 Dec 2026).
  const [invClient, zakyaClient, booksClient] = await Promise.all([
    getInventory(),
    getZakya(),
    getBooks(),
  ]);

  let client: IntegrationClient | null = null;
  let provider: ProviderKey | null = null;
  if (zakyaClient) {
    client = zakyaClient;
    provider = "ZAKYA_POS";
  } else if (invClient) {
    client = invClient;
    provider = "ZOHO_INVENTORY";
  } else if (booksClient) {
    client = booksClient;
    provider = "ZOHO_BOOKS";
  }

  if (!client || !provider) {
    const msg = "No Zoho / Zakya integration is connected. Connect under Settings → Integrations.";
    await prisma.inboundShipment.update({
      where: { id: shipment.id },
      data: {
        zohoPushStatus: "NOT_CONNECTED",
        zohoPushProvider: null,
        zohoPushError: msg,
      },
    });
    return {
      ok: false,
      status: "NOT_CONNECTED",
      provider: null,
      zohoBillId: shipment.zohoBillId,
      zohoBillNumber: shipment.zohoBillNumber,
      serialsPushed: 0,
      error: msg,
    };
  }

  const vendorRecord = shipment.vendor ?? shipment.vendorBill?.vendor ?? null;
  const vendorName = vendorRecord?.name || shipment.brand.name;

  try {
    let activeZohoVendorId: string | undefined;
    if (vendorRecord) {
      activeZohoVendorId = (await resolveZohoVendorId(client, vendorRecord)) ?? undefined;
    } else {
      const found = await client.searchContacts(vendorName, "vendor").catch(() => null);
      activeZohoVendorId = found?.contacts?.[0]?.contact_id;
    }

    // Resolve missing zohoItemId on line products by exact SKU / search text (best-effort)
    const billLines = await Promise.all(
      shipment.lineItems.map(async (li) => {
        let zohoItemId = li.product?.zohoItemId ?? undefined;
        if (!zohoItemId && (li.sku || li.product?.sku || li.productName)) {
          const candidates = await client!
            .searchItemBySku({
              sku: li.sku || li.product?.sku || undefined,
              searchText: li.productName,
            })
            .catch(() => []);
          const exact = candidates.find(
            (c) =>
              (li.sku && c.sku?.toUpperCase() === li.sku.toUpperCase()) ||
              c.name.trim().toLowerCase() === li.productName.trim().toLowerCase()
          );
          const matched = exact || candidates[0];
          if (matched?.item_id) {
            zohoItemId = matched.item_id;
            if (li.product?.id && !client!.isMock) {
              await prisma.product
                .update({ where: { id: li.product.id }, data: { zohoItemId: matched.item_id } })
                .catch(() => {});
            }
          }
        }
        return {
          name: li.productName,
          quantity: li.quantity,
          rate: li.rate,
          gstPercent: li.gstPercent || 0,
          hsn: li.hsn || undefined,
          itemId: zohoItemId,
          serialNumbers: li.isSerialized && li.serialNumbers.length > 0 ? li.serialNumbers : undefined,
        };
      })
    );

    const billDateStr = shipment.billDate.toISOString().split("T")[0];
    const due = new Date(shipment.billDate);
    due.setDate(due.getDate() + (vendorRecord?.paymentTermDays ?? 30));
    const dueDateStr = due.toISOString().split("T")[0];

    let billId: string | null = null;
    let billNumber: string | null = null;

    try {
      const created = await client.createBill({
        vendorId: activeZohoVendorId,
        vendorName,
        billNo: shipment.billNo,
        billDate: billDateStr,
        dueDate: dueDateStr,
        referenceNumber: shipment.shipmentNo,
        amount: shipment.totalAmount,
        gstNo: vendorRecord?.gstin || undefined,
        taxType:
          options?.taxType ??
          (vendorRecord?.gstin && !vendorRecord.gstin.trim().toUpperCase().startsWith("29")
            ? "IGST"
            : "CGST_SGST"),
        isDraft: false,
        lineItems: billLines,
      });
      billId = created?.bill?.bill_id ?? null;
      billNumber = created?.bill?.bill_number ?? shipment.billNo;
    } catch (pushErr) {
      const errMsg = pushErr instanceof Error ? pushErr.message : String(pushErr);
      if (/already exists|already been created|already created/i.test(errMsg)) {
        const existingSearch = await client.searchBills({
          billNumber: shipment.billNo,
          vendorId: activeZohoVendorId,
        });
        const match = (existingSearch?.bills || []).find(
          (b) => b.bill_number?.trim().toLowerCase() === shipment.billNo.trim().toLowerCase()
        );
        if (match?.bill_id) {
          billId = match.bill_id;
          billNumber = match.bill_number;
        } else {
          throw pushErr;
        }
      } else {
        throw pushErr;
      }
    }

    // Best-effort PDF attachment upload
    if (billId && options?.fileBase64 && options?.fileName) {
      try {
        const bytes = Buffer.from(options.fileBase64, "base64");
        await client.attachFileToBill(billId, options.fileName, bytes);
      } catch (attErr) {
        log.warn("bill PDF attachment upload failed (bill still created)", {
          shipmentId: shipment.id,
          billId,
          error: attErr instanceof Error ? attErr.message : String(attErr),
        });
      }
    }

    const serialsPushed = billLines.reduce((sum, l) => sum + (l.serialNumbers?.length ?? 0), 0);

    await prisma.inboundShipment.update({
      where: { id: shipment.id },
      data: {
        zohoBillId: billId,
        zohoBillNumber: billNumber,
        zohoPushProvider: provider,
        zohoPushStatus: "PUSHED",
        zohoPushError: null,
        zohoPushedAt: new Date(),
      },
    });

    log.info("inward shipment pushed cleanly to Zoho", {
      shipmentId: shipment.id,
      shipmentNo: shipment.shipmentNo,
      provider,
      billId,
      serialsPushed,
    });

    return {
      ok: true,
      status: "PUSHED",
      provider,
      zohoBillId: billId,
      zohoBillNumber: billNumber,
      serialsPushed,
      error: null,
    };
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const friendly = /2070/.test(rawMsg)
      ? `${rawMsg} (Tip: this Zoho SKU has non-serialized past transactions — enable Serial Tracking / archive as OLD-{SKU} in Zoho first.)`
      : rawMsg;

    log.error("inward shipment Zoho push failed", {
      shipmentId: shipment.id,
      shipmentNo: shipment.shipmentNo,
      provider,
      error: friendly,
    });

    await prisma.inboundShipment.update({
      where: { id: shipment.id },
      data: {
        zohoPushProvider: provider,
        zohoPushStatus: "FAILED",
        zohoPushError: friendly,
      },
    });

    return {
      ok: false,
      status: "FAILED",
      provider,
      zohoBillId: shipment.zohoBillId,
      zohoBillNumber: shipment.zohoBillNumber,
      serialsPushed: 0,
      error: friendly,
    };
  }
}

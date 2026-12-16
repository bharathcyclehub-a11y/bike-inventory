export const dynamic = "force-dynamic";
export const maxDuration = 60;

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireAnyFeature, AuthError } from "@/lib/auth-helpers";
import { createLogger } from "@/lib/logger";
import { getBooks } from "@/lib/integrations";
import { createPurchaseOrder } from "@/lib/purchase-orders/create";
import { createInwardShipmentWithSerials } from "@/lib/inward/create-inward-shipment";

const log = createLogger("purchase-orders:create-from-invoice");

interface LineItemPayload {
  name: string;
  hsn?: string | null;
  quantity: number;
  rate: number;
  gstPercent?: number;
  taxAmount?: number;
  total?: number;
  matchedProductId?: string | null;
}

interface RequestBody {
  vendorId: string;
  invoiceNumber: string;
  invoiceDate: string;
  dueDate?: string | null;
  referenceNumber?: string | null;
  lineItems: LineItemPayload[];
  taxType?: "IGST" | "CGST_SGST";
  totals: {
    subTotal: number;
    taxTotal: number;
    grandTotal: number;
  };
  pushToZoho?: boolean;
  createInward?: boolean;
  categoryId?: string | null;
  warehouseId?: string | null;
  fileBase64?: string | null;
  fileName?: string | null;
}

export async function POST(req: NextRequest) {
  try {
    const user = await requireAnyFeature([
      { module: "purchase_orders", action: "create" },
      { module: "inbound", action: "create" },
    ]);
    const body = (await req.json()) as RequestBody;

    const {
      vendorId,
      invoiceNumber,
      invoiceDate,
      dueDate,
      referenceNumber,
      lineItems,
      taxType,
      totals,
      pushToZoho = true,
      createInward = false,
      categoryId = null,
      warehouseId = null,
      fileBase64,
      fileName,
    } = body;

    if (!vendorId) return errorResponse("Vendor is required", 400);
    if (!invoiceNumber?.trim()) return errorResponse("Invoice number is required", 400);
    if (!invoiceDate?.trim()) return errorResponse("Invoice date is required", 400);
    if (!Array.isArray(lineItems) || lineItems.length === 0) {
      return errorResponse("At least one line item is required", 400);
    }

    const vendor = await prisma.vendor.findUnique({
      where: { id: vendorId },
      select: { id: true, name: true, gstin: true, zohoVendorId: true, paymentTermDays: true },
    });
    if (!vendor) return errorResponse("Selected vendor not found in database", 404);

    // Prevent duplicate PO/VendorBill creation on retry for the same vendor + invoice number.
    const existingBill = await prisma.vendorBill.findUnique({
      where: {
        vendorId_billNo: {
          vendorId: vendor.id,
          billNo: invoiceNumber.trim(),
        },
      },
      select: { id: true, purchaseOrderId: true, amount: true, notes: true },
    });
    if (existingBill) {
      if (Math.abs(existingBill.amount - totals.grandTotal) > 1) {
        return errorResponse(
          `Invoice "${invoiceNumber.trim()}" already exists for ${vendor.name} with amount ₹${existingBill.amount.toFixed(2)} (incoming ₹${totals.grandTotal.toFixed(2)}).`,
          409
        );
      }
      if (existingBill.purchaseOrderId) {
        const existingPo = await prisma.purchaseOrder.findUnique({
          where: { id: existingBill.purchaseOrderId },
          select: { id: true, poNumber: true },
        });
        if (existingPo) {
          return successResponse({
            purchaseOrderId: existingPo.id,
            poNumber: existingPo.poNumber,
            vendorBillId: existingBill.id,
            zohoBillId: null,
            zohoBillNumber: null,
            notice: `Invoice "${invoiceNumber.trim()}" was already imported to PO ${existingPo.poNumber}.`,
          });
        }
      }
    }

    let zohoBillId: string | null = null;
    let zohoBillNumber: string | null = null;
    let zohoNotice: string | null = null;
    let activeZohoVendorId = vendor.zohoVendorId;

    // ─── 0. Resolve Local Products & Match Zoho SKUs (prioritise SKU -> item_id) ────
    const zoho = await getBooks();
    const defaultCat = await prisma.category.findFirst({ where: { isActive: true } });
    const defaultBrand = await prisma.brand.findFirst({ where: { isActive: true } });

    const processedLineItems = await Promise.all(
      lineItems.map(async (li) => {
        const skuMatch = li.name.match(/\b(10\d{3})\b/) || li.name.match(/\b([A-Z0-9]{4,10})\b/);
        const extractedSku = skuMatch ? skuMatch[1] : undefined;

        let localProduct = li.matchedProductId
          ? await prisma.product.findFirst({
              where: { id: li.matchedProductId, status: "ACTIVE" },
              select: { id: true, sku: true, name: true, zohoItemId: true },
            })
          : null;

        if (!localProduct && extractedSku) {
          localProduct = await prisma.product.findFirst({
            where: { status: "ACTIVE", sku: { equals: extractedSku, mode: "insensitive" } },
            select: { id: true, sku: true, name: true, zohoItemId: true },
          });
        }
        if (!localProduct) {
          localProduct = await prisma.product.findFirst({
            where: { status: "ACTIVE", name: { equals: li.name.trim(), mode: "insensitive" } },
            select: { id: true, sku: true, name: true, zohoItemId: true },
          });
        }

        if (localProduct?.zohoItemId) {
          return {
            ...li,
            matchedProductId: localProduct.id,
            zohoItemId: localProduct.zohoItemId,
          };
        }

        // Resolve Zoho SKU/item_id even when localProduct exists without zohoItemId yet
        const skuNeedle = (localProduct?.sku || extractedSku)?.trim();
        let resolvedZohoItemId: string | undefined;

        if (zoho) {
          try {
            const zItems = await zoho.searchItems({
              sku: skuNeedle,
              searchText: localProduct?.name || li.name.trim(),
            });
            const skuLower = skuNeedle?.toLowerCase();
            const nameLower = (localProduct?.name || li.name).trim().toLowerCase();
            // Match by exact SKU or exact product name; never fall back to an arbitrary first item
            const matchedZoho =
              (skuLower ? zItems.find((it) => (it.sku || "").trim().toLowerCase() === skuLower) : undefined) ||
              zItems.find((it) => it.name.trim().toLowerCase() === nameLower);

            if (matchedZoho) {
              resolvedZohoItemId = matchedZoho.item_id;

              if (localProduct) {
                await prisma.product
                  .update({
                    where: { id: localProduct.id },
                    data: { zohoItemId: resolvedZohoItemId },
                  })
                  .catch((err) => {
                    log.warn("failed saving resolved zohoItemId onto local product", {
                      productId: localProduct!.id,
                      zohoItemId: resolvedZohoItemId,
                      error: err instanceof Error ? err.message : String(err),
                    });
                  });
                return {
                  ...li,
                  matchedProductId: localProduct.id,
                  zohoItemId: resolvedZohoItemId,
                };
              }

              const existingByZoho = await prisma.product.findFirst({
                where: { zohoItemId: matchedZoho.item_id },
                select: { id: true },
              });
              if (existingByZoho) {
                return {
                  ...li,
                  matchedProductId: existingByZoho.id,
                  zohoItemId: resolvedZohoItemId,
                };
              }

              const colorMatch = (matchedZoho.name || li.name).match(
                /\b(RED|GREEN|GRN|BLACK|BLK|WHITE|WHT|BLUE|BLU|GREY|YELLOW|ORANGE)\b/i
              );
              const color = colorMatch ? colorMatch[1].toUpperCase() : undefined;

              const createdProduct = await prisma.product.create({
                data: {
                  sku: matchedZoho.sku || extractedSku || `SKU-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
                  name: matchedZoho.name || li.name.trim(),
                  zohoItemId: matchedZoho.item_id,
                  costPrice: li.rate || matchedZoho.purchase_rate || 0,
                  sellingPrice: matchedZoho.rate || li.rate * 1.3,
                  hsnCode: li.hsn || matchedZoho.hsn_or_sac || "87116090",
                  categoryId: defaultCat?.id || "cmupdcntw002albmepjpxnwy2",
                  brandId: defaultBrand?.id || "br10998253bc9a1ab9f6296",
                  color: color || null,
                  currentStock: 0,
                },
              });

              log.info("auto-created product from Zoho item in local DB", {
                productId: createdProduct.id,
                sku: createdProduct.sku,
                name: createdProduct.name,
              });

              return {
                ...li,
                matchedProductId: createdProduct.id,
                zohoItemId: resolvedZohoItemId,
              };
            }
          } catch (itemErr) {
            log.warn("failed to lookup/auto-create item from Zoho", {
              name: li.name,
              error: itemErr instanceof Error ? itemErr.message : String(itemErr),
            });
          }
        }

        return {
          ...li,
          matchedProductId: localProduct?.id ?? null,
          zohoItemId: resolvedZohoItemId,
        };
      })
    );

    // ─── Inward Direct Mode (1 Inward -> pre-generate serials + push Bill) ─────
    if (createInward) {
      const { shipment, serialsGenerated, pushResult } = await createInwardShipmentWithSerials({
        vendorId: vendor.id,
        categoryId,
        warehouseId,
        billNo: invoiceNumber.trim(),
        billDate: invoiceDate,
        dueDate: dueDate || null,
        notes: referenceNumber ? `Ref: ${referenceNumber}` : null,
        taxType,
        pushToZoho,
        fileBase64,
        fileName,
        lineItems: processedLineItems.map((li) => ({
          productName: li.name.trim(),
          productId: li.matchedProductId || null,
          quantity: li.quantity,
          rate: li.rate,
          gstPercent: li.gstPercent || 0,
          gstAmount: li.taxAmount || 0,
          amount: li.total ?? li.rate * li.quantity,
          hsn: li.hsn || null,
        })),
        actor: {
          id: user.id,
          name: user.name,
          storeIds: user.storeIds,
          warehouseIds: user.warehouseIds,
          warehouseStoreIds: user.warehouseStoreIds,
        },
      });

      return successResponse(
        {
          shipmentId: shipment.id,
          shipmentNo: shipment.shipmentNo,
          vendorBillId: shipment.vendorBillId,
          serialsGenerated,
          pushResult,
          zohoBillId: pushResult?.zohoBillId ?? null,
          zohoBillNumber: pushResult?.zohoBillNumber ?? null,
          notice: pushResult?.ok
            ? `Pushed ${pushResult.serialsPushed} serial(s) cleanly to Zoho.`
            : pushResult?.error || null,
        },
        201
      );
    }

    // ─── 1. Push to Zoho Books if enabled ──────────────────────────────────────────
    if (pushToZoho) {
      try {
        if (!zoho) {
          log.warn("Zoho Books client is not connected; skipping Zoho push", { vendorId });
          zohoNotice = "Zoho Books is not connected. Saved in local app only.";
        } else {
          // If vendor is not linked to Zoho yet, attempt auto-resolution or creation in Zoho
          if (!activeZohoVendorId) {
            log.info("vendor not linked to Zoho Books; attempting auto-resolution/creation", {
              vendorId: vendor.id,
              vendorName: vendor.name,
              gstin: vendor.gstin,
            });

            try {
              // 1. Search Zoho contacts by vendor name or GSTIN
              const searchRes = await zoho.searchContacts(vendor.gstin || vendor.name, "vendor");
              const contacts = searchRes?.contacts || [];
              const matched = contacts.find((c) => {
                if (vendor.gstin && c.gst_no && c.gst_no.trim().toLowerCase() === vendor.gstin.trim().toLowerCase()) {
                  return true;
                }
                return c.contact_name.trim().toLowerCase() === vendor.name.trim().toLowerCase();
              }) || (contacts.length === 1 ? contacts[0] : null);

              if (matched?.contact_id) {
                activeZohoVendorId = matched.contact_id;
                await prisma.vendor.update({
                  where: { id: vendor.id },
                  data: { zohoVendorId: activeZohoVendorId },
                });
                log.info("auto-linked vendor to existing Zoho contact", {
                  vendorId: vendor.id,
                  zohoVendorId: activeZohoVendorId,
                  contactName: matched.contact_name,
                });
              } else {
                // 2. Not found in Zoho contacts: create vendor contact in Zoho Books
                log.info("vendor not found in Zoho; creating contact in Zoho Books", {
                  vendorName: vendor.name,
                });
                const createContactRes = await zoho.createContact({
                  name: vendor.name,
                  gstin: vendor.gstin || undefined,
                });

                if (createContactRes?.contact?.contact_id) {
                  activeZohoVendorId = createContactRes.contact.contact_id;
                  await prisma.vendor.update({
                    where: { id: vendor.id },
                    data: { zohoVendorId: activeZohoVendorId },
                  });
                  log.info("created new Zoho contact for vendor", {
                    vendorId: vendor.id,
                    zohoVendorId: activeZohoVendorId,
                  });
                }
              }
            } catch (autoErr) {
              log.warn("failed auto-resolving/creating Zoho contact for vendor", {
                vendorId: vendor.id,
                error: autoErr instanceof Error ? autoErr.message : String(autoErr),
              });
            }
          }

          if (!activeZohoVendorId) {
            return errorResponse(
              `Vendor "${vendor.name}" is not linked to Zoho Books, and auto-linking could not find or create a matching contact in Zoho. Please link the vendor under Vendors (/vendors) or uncheck "Push Bill to Zoho Books" to save the Purchase Order directly.`,
              400
            );
          }

          log.info("pushing bill to Zoho Books", {
            vendorId: vendor.id,
            zohoVendorId: activeZohoVendorId,
            billNo: invoiceNumber,
            amount: totals.grandTotal,
          });

          const zohoRes = await zoho.createBill({
            vendorId: activeZohoVendorId,
            vendorName: vendor.name,
            billNo: invoiceNumber.trim(),
            billDate: invoiceDate,
            dueDate: dueDate || invoiceDate,
            referenceNumber: referenceNumber || undefined,
            amount: totals.grandTotal,
            gstNo: vendor.gstin || undefined,
            taxType: taxType || (vendor.gstin && !vendor.gstin.trim().toUpperCase().startsWith("29") ? "IGST" : "CGST_SGST"),
            lineItems: processedLineItems.map((li) => ({
              name: li.name.trim(),
              quantity: li.quantity,
              rate: li.rate,
              gstPercent: li.gstPercent || 0,
              hsn: li.hsn || undefined,
              itemId: li.zohoItemId,
            })),
          });

          if (zohoRes?.bill?.bill_id) {
            zohoBillId = zohoRes.bill.bill_id;
            zohoBillNumber = zohoRes.bill.bill_number;
            log.info("Zoho bill created successfully", { billId: zohoBillId, billNumber: zohoBillNumber });

            // Attach PDF if available (best-effort)
            if (fileBase64 && fileName) {
              try {
                const fileBytes = Buffer.from(fileBase64, "base64");
                await zoho.attachFileToBill(zohoBillId, fileName, fileBytes);
                log.info("invoice attachment uploaded to Zoho bill", { billId: zohoBillId, fileName });
              } catch (attErr) {
                log.warn("failed to upload attachment to Zoho bill (bill was created)", {
                  billId: zohoBillId,
                  error: attErr instanceof Error ? attErr.message : String(attErr),
                });
              }
            }
          }
        }
      } catch (zohoErr) {
        log.error("Zoho Books bill creation failed", {
          error: zohoErr instanceof Error ? zohoErr.message : String(zohoErr),
        });
        const msg = zohoErr instanceof Error ? zohoErr.message : "Zoho Books API error";

        let friendlyMsg = `Zoho Books bill creation failed: ${msg}.`;
        if (/deleted or marked as inactive/i.test(msg)) {
          friendlyMsg = `Zoho Books rejected the bill because an item line is deleted or marked inactive in Zoho Books. Please uncheck 'Push Bill to Zoho Books' or click 'Save PO without Zoho push' to save the Purchase Order locally.`;
        } else if (/already exists|already been created/i.test(msg)) {
          friendlyMsg = `Bill "${invoiceNumber.trim()}" already exists in Zoho Books for ${vendor.name}. Resolve the bill number mismatch or click 'Save PO without Zoho push' to create locally.`;
        }

        // If bill already exists in Zoho Books, verify BOTH vendor_id and total before linking
        if ((/already exists/i.test(msg) || /already been created/i.test(msg) || /already created/i.test(msg)) && zoho) {
          try {
            log.info("bill already exists in Zoho Books; finding matching bill for vendor", {
              billNo: invoiceNumber.trim(),
              vendorId: activeZohoVendorId,
            });
            const zBills = await zoho.searchBills({
              billNumber: invoiceNumber.trim(),
              vendorId: activeZohoVendorId ?? undefined,
            });
            const existingZohoBill = (zBills?.bills || []).find(
              (b) =>
                b.bill_number?.trim().toLowerCase() === invoiceNumber.trim().toLowerCase() &&
                (!b.vendor_id || b.vendor_id === activeZohoVendorId)
            );

            if (existingZohoBill?.bill_id) {
              if (
                existingZohoBill.total !== undefined &&
                Math.abs(Number(existingZohoBill.total) - totals.grandTotal) > 1
              ) {
                return errorResponse(
                  `Bill "${invoiceNumber.trim()}" exists in Zoho Books for this vendor with total ₹${Number(existingZohoBill.total).toFixed(2)} vs uploaded ₹${totals.grandTotal.toFixed(2)}. Resolve mismatch before linking.`,
                  409
                );
              }
              zohoBillId = existingZohoBill.bill_id;
              zohoBillNumber = existingZohoBill.bill_number;
              zohoNotice = `Bill "${zohoBillNumber}" already exists in Zoho Books and was linked.`;
              log.info("linked to existing Zoho bill", { billId: zohoBillId, billNumber: zohoBillNumber });
            } else {
              return errorResponse(friendlyMsg, 400);
            }
          } catch (lookupErr) {
            log.warn("failed to lookup existing Zoho bill", {
              error: lookupErr instanceof Error ? lookupErr.message : String(lookupErr),
            });
            return errorResponse(friendlyMsg, 400);
          }
        } else {
          return errorResponse(friendlyMsg, 400);
        }
      }
    }

    // ─── 2. Create local Purchase Order (Saved as DRAFT) ─────────────────────────
    const poResult = await createPurchaseOrder(
      {
        vendorId: vendor.id,
        items: processedLineItems.map((li) => ({
          name: li.name.trim(),
          quantity: li.quantity,
          productId: li.matchedProductId || undefined,
        })),
        expectedDate: dueDate || invoiceDate,
        notes: `Created from Vendor Invoice ${invoiceNumber}${zohoBillNumber ? ` (Zoho Bill: ${zohoBillNumber})` : ""}`,
        submit: false, // Created as DRAFT
      },
      { id: user.id, name: user.name },
      { verifyVendorSupplies: false }
    );

    const po = poResult.po;

    // ─── 3. Create or link VendorBill ─────────────────────────────────────────────
    let calculatedDueDate = dueDate ? new Date(dueDate) : new Date(invoiceDate);
    if (isNaN(calculatedDueDate.getTime())) {
      calculatedDueDate = new Date(invoiceDate);
      calculatedDueDate.setDate(calculatedDueDate.getDate() + (vendor.paymentTermDays || 30));
    }

    let vendorBill;
    if (existingBill) {
      vendorBill = await prisma.vendorBill.update({
        where: { id: existingBill.id },
        data: {
          purchaseOrderId: po.id,
          amount: totals.grandTotal,
          notes: zohoBillId ? `Linked Zoho Bill ID: ${zohoBillId}` : existingBill.notes,
        },
      });
    } else {
      vendorBill = await prisma.vendorBill.create({
        data: {
          vendorId: vendor.id,
          purchaseOrderId: po.id,
          billNo: invoiceNumber.trim(),
          billDate: new Date(invoiceDate),
          dueDate: calculatedDueDate,
          amount: totals.grandTotal,
          notes: zohoBillId ? `Linked Zoho Bill ID: ${zohoBillId}` : undefined,
        },
      });
    }

    log.info("purchase order and vendor bill saved locally", {
      poId: po.id,
      poNumber: po.poNumber,
      vendorBillId: vendorBill.id,
      zohoBillId,
    });

    return successResponse(
      {
        purchaseOrderId: po.id,
        poNumber: po.poNumber,
        vendorBillId: vendorBill.id,
        zohoBillId,
        zohoBillNumber,
        notice: zohoNotice,
      },
      201
    );
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("create from invoice failed", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse(error instanceof Error ? error.message : "Failed to create purchase order from invoice", 500);
  }
}

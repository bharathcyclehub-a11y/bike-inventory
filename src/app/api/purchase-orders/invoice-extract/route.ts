export const dynamic = "force-dynamic";
export const maxDuration = 60;

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireAnyFeature, AuthError } from "@/lib/auth-helpers";
import { createLogger } from "@/lib/logger";
import { toAiErrorResponse, aiErrorKind } from "@/lib/ai";
import { parseVendorInvoiceWithAI } from "@/lib/invoice-extraction/parse";
import { matchLineItemsToProducts } from "@/lib/invoice-extraction/match-products";
import { ensureRecentZohoCatalogSync } from "@/lib/zoho/catalog-sync";

const log = createLogger("purchase-orders:invoice-extract");

export async function POST(req: NextRequest) {
  try {
    await requireAnyFeature([
      { module: "purchase_orders", action: "create" },
      { module: "inbound", action: "create" },
    ]);

    const formData = await req.formData();
    const file = formData.get("file");

    if (!(file instanceof File) || file.size === 0) {
      return errorResponse("No invoice file uploaded", 400);
    }

    const lowerName = file.name.toLowerCase();
    const allowed = [".pdf", ".png", ".jpg", ".jpeg", ".webp"];
    if (!allowed.some((ext) => lowerName.endsWith(ext))) {
      return errorResponse("Unsupported file type. Please upload a PDF or an invoice image (.png, .jpg, .webp).", 400);
    }

    const bytes = await file.arrayBuffer();
    log.debug("starting AI invoice extraction", { fileName: file.name, bytes: bytes.byteLength });

    let extracted;
    try {
      // Run AI extraction and Zoho->OPS delta catalog sync in parallel so any item recently
      // added/renamed in Zoho is already in local `Product` before local matching begins.
      const [parsed] = await Promise.all([
        parseVendorInvoiceWithAI(bytes, file.name),
        ensureRecentZohoCatalogSync(5),
      ]);
      extracted = parsed;
    } catch (e) {
      const aiRes = toAiErrorResponse(e);
      if (aiRes) return aiRes;
      log.warn("invoice extraction failed", { fileName: file.name, kind: aiErrorKind(e), message: e instanceof Error ? e.message : String(e) });
      return errorResponse(e instanceof Error ? e.message : "Could not read the invoice file with AI", 400);
    }

    // 1. Resolve matching vendor in our database
    let matchedVendor = null;
    const gstin = extracted.vendor.gstin?.trim();
    if (gstin && gstin.length >= 10) {
      matchedVendor = await prisma.vendor.findFirst({
        where: {
          OR: [
            { gstin: { equals: gstin, mode: "insensitive" } },
            // In case of slight state code variation or PAN match (first 10 chars of GSTIN)
            { gstin: { contains: gstin.slice(2, 12), mode: "insensitive" } },
          ],
        },
        select: { id: true, name: true, gstin: true, zohoVendorId: true },
      });
    }

    if (!matchedVendor && extracted.vendor.name) {
      const vName = extracted.vendor.name.trim();
      matchedVendor = await prisma.vendor.findFirst({
        where: {
          OR: [
            { name: { equals: vName, mode: "insensitive" } },
            { name: { contains: vName.slice(0, 10), mode: "insensitive" } },
          ],
        },
        select: { id: true, name: true, gstin: true, zohoVendorId: true },
      });
    }

    // 2. Match line items to existing catalog products (rules + AI semantic matching)
    const productNames = extracted.lineItems.map((li) => li.name || "");
    const [matchResults, activeBrands, activeCategories, vendorBrands] = await Promise.all([
      matchLineItemsToProducts(productNames, matchedVendor?.id),
      prisma.brand.findMany({ where: { isActive: true }, select: { id: true, name: true } }),
      prisma.category.findMany({ where: { isActive: true }, select: { id: true, name: true } }),
      matchedVendor?.id
        ? prisma.brandVendor.findMany({
            where: { vendorId: matchedVendor.id, brand: { isActive: true } },
            select: { brandId: true },
          })
        : Promise.resolve([]),
    ]);

    const vendorText = `${matchedVendor?.name || ""} ${extracted.vendor.name || ""}`.toLowerCase();
    const defaultBrandId =
      vendorBrands.length === 1
        ? vendorBrands[0].brandId
        : activeBrands.find((b) => vendorText.includes(b.name.trim().toLowerCase()))?.id || null;

    const inferCategoryId = (itemName: string, hsn?: string | null): string | null => {
      const hsnClean = (hsn || "").trim();
      const isNonCycleHsn = Boolean(hsnClean && !hsnClean.startsWith("8712"));
      const lowerName = itemName.toLowerCase();
      const isSpareOrPartText =
        /\b(sprocket|cassette|lever|shifter|derailleur|brake|caliper|rotor|chain|freewheel|hub|crank|bottom bracket|pedal|saddle|grip|cable|housing|bearing|axle|cone|spoke|nipple|rim|tyre|tire|tube|helmet|glove|lock|light|bell|pump|kickstand|stand|mudguard|fender|carrier|bottle|cage|oil|lube|lubricant|grease|tool|toolkit|basket|reflector|goggle|spare)\b/i.test(
          lowerName
        );

      if (isNonCycleHsn || isSpareOrPartText) {
        const isAccessory =
          /\b(helmet|glove|lock|light|bell|pump|bottle|cage|carrier|basket|reflector|goggle|accessor)\b/i.test(
            lowerName
          );
        const preferredNames = isAccessory
          ? ["accessories", "goggles", "spares"]
          : ["spares", "accessories"];
        for (const pref of preferredNames) {
          const hit = activeCategories.find((c) => c.name.trim().toLowerCase() === pref);
          if (hit) return hit.id;
        }
        const partial = activeCategories.find((c) => {
          const cn = c.name.trim().toLowerCase();
          return cn.length >= 3 && (cn.includes("spare") || cn.includes("accessor")) && lowerName.includes(cn);
        });
        if (partial) return partial.id;
        return null;
      }

      const sizeMatch = itemName.match(
        /(?:^|[^0-9.])(10|12|14|16|18|20|22|24|26|27\.5|28|29|700c?)(?=[^0-9.]|$)/i
      );
      if (sizeMatch) {
        const size = sizeMatch[1].toLowerCase();
        const exactCat = activeCategories.find((c) => c.name.trim().toLowerCase() === size);
        if (exactCat) return exactCat.id;
        const prefixCat = activeCategories.find((c) =>
          new RegExp(`^${size.replace(".", "\\.")}(\\s|t|"|'|-|$)`, "i").test(c.name.trim())
        );
        if (prefixCat) return prefixCat.id;
      }
      return (
        activeCategories.find((c) => {
          const cn = c.name.trim().toLowerCase();
          return cn.length >= 3 && lowerName.includes(cn);
        })?.id || null
      );
    };

    const enrichedLineItems = extracted.lineItems.map((li, idx) => {
      const match = matchResults[idx];
      const isNew = !match?.matchedProductId;
      const itemBrandId = isNew
        ? defaultBrandId ||
          activeBrands.find((b) => (li.name || "").toLowerCase().includes(b.name.trim().toLowerCase()))?.id ||
          null
        : null;
      return {
        ...li,
        matchedProductId: match?.matchedProductId || null,
        matchedProductName: match?.matchedProductName || null,
        matchedProductSku: match?.matchedProductSku || null,
        matchStatus: match?.matchStatus ?? "new",
        remembered: Boolean(match?.remembered),
        brandId: itemBrandId,
        categoryId: isNew ? inferCategoryId(li.name || "", li.hsn) : null,
      };
    });

    // Convert bytes to base64 so client can carry it for Zoho attachment on submit
    const fileBase64 = Buffer.from(bytes).toString("base64");

    return successResponse({
      ...extracted,
      lineItems: enrichedLineItems,
      matchedVendor: matchedVendor || null,
      fileBase64,
      fileName: file.name,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("invoice extract route error", { error: error instanceof Error ? error.message : String(error) });
    return errorResponse(error instanceof Error ? error.message : "Failed to process invoice", 500);
  }
}

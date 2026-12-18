export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import * as XLSX from "xlsx";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { logActivity } from "@/lib/activity-log";
import {
  loadTrackingClassifier,
  normalizeTrackingMode,
  resolveEffectiveTrackingMode,
  type ProductTrackingMode,
} from "@/lib/tracking/tracking-mode";

const patchSchema = z.object({
  productId: z.string().min(1),
  trackingMode: z.enum(["INHERIT", "BATCH", "SERIAL", "QUANTITY_ONLY"]),
});

/**
 * GET /api/catalog/tracking
 * - `?format=template` downloads an Excel (.xlsx) classification template prefilled with Spares/Accessories.
 * - Otherwise returns tracking mode summary counts.
 */
export async function GET(req: NextRequest) {
  try {
    await requireFeature("product_catalog", "view");
    const format = req.nextUrl.searchParams.get("format");

    if (format === "template") {
      const products = await prisma.product.findMany({
        where: {
          status: "ACTIVE",
          OR: [
            { category: { name: { contains: "SPARE", mode: "insensitive" } } },
            { category: { name: { contains: "ACCESSOR", mode: "insensitive" } } },
            { category: { name: { contains: "GOGGLES", mode: "insensitive" } } },
            { category: { name: { contains: "TOYS", mode: "insensitive" } } },
            { trackingMode: { in: ["BATCH", "SERIAL"] } },
          ],
        },
        select: {
          sku: true,
          name: true,
          currentStock: true,
          trackingMode: true,
          category: { select: { name: true } },
          brand: { select: { name: true } },
        },
        orderBy: [{ category: { name: "asc" } }, { sku: "asc" }],
        take: 5000,
      });

      const rows = products.map((p) => ({
        SKU: p.sku,
        "Product Name": p.name,
        Brand: p.brand?.name ?? "",
        Category: p.category?.name ?? "",
        "Current Qty": p.currentStock,
        "Current Mode": p.trackingMode,
        "Tracking Mode (BATCH or SERIAL)": p.trackingMode === "INHERIT" ? "" : p.trackingMode,
      }));

      const wb = XLSX.utils.book_new();
      const ws = XLSX.utils.json_to_sheet(rows);
      XLSX.utils.book_append_sheet(wb, ws, "SKU Tracking");
      const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;

      return new NextResponse(new Uint8Array(buf), {
        status: 200,
        headers: {
          "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          "Content-Disposition": 'attachment; filename="bch-sku-tracking-template.xlsx"',
        },
      });
    }

    const counts = await prisma.product.groupBy({
      by: ["trackingMode"],
      where: { status: "ACTIVE" },
      _count: { _all: true },
    });
    const map = Object.fromEntries(counts.map((c) => [c.trackingMode, c._count._all]));
    return successResponse({
      summary: {
        BATCH: map.BATCH ?? 0,
        SERIAL: map.SERIAL ?? 0,
        QUANTITY_ONLY: map.QUANTITY_ONLY ?? 0,
        INHERIT: map.INHERIT ?? 0,
      },
    });
  } catch (err) {
    if (err instanceof AuthError) return errorResponse(err.message, err.status);
    return errorResponse("Failed to load tracking configuration", 500);
  }
}

/**
 * PATCH /api/catalog/tracking
 * Manual configuration for a single SKU from Product Master.
 */
export async function PATCH(req: NextRequest) {
  try {
    const user = await requireFeature("product_catalog", "edit");
    const body = await req.json().catch(() => ({}));
    const parsed = patchSchema.safeParse(body);
    if (!parsed.success) {
      return errorResponse(parsed.error.issues[0]?.message || "Invalid tracking payload", 400);
    }

    const prod = await prisma.product.findUnique({
      where: { id: parsed.data.productId },
      select: { id: true, sku: true, name: true, hsnCode: true, categoryId: true, trackingMode: true },
    });
    if (!prod) return errorResponse("Product not found", 404);

    const classifier = await loadTrackingClassifier(prisma);
    const effectiveBefore = resolveEffectiveTrackingMode(prod, classifier);
    if (effectiveBefore === "CYCLE_SERIAL" && parsed.data.trackingMode !== "INHERIT") {
      return errorResponse("Bicycle SKUs are permanently unit-serialized and cannot be switched to Batch/Qty.", 400);
    }

    const updated = await prisma.product.update({
      where: { id: prod.id },
      data: {
        trackingMode: parsed.data.trackingMode,
        trackingUpdatedAt: new Date(),
        trackingUpdatedById: user.id,
      },
      select: { id: true, sku: true, trackingMode: true, trackingUpdatedAt: true },
    });

    await logActivity(prisma, {
      module: "catalog",
      userId: user.id,
      userName: user.name,
      action: "PRODUCT_TRACKING_UPDATED",
      entityType: "Product",
      entityId: prod.id,
      details: `${prod.sku} trackingMode → ${parsed.data.trackingMode}`,
    });

    return successResponse({ product: updated });
  } catch (err) {
    if (err instanceof AuthError) return errorResponse(err.message, err.status);
    return errorResponse("Failed to update SKU tracking mode", 500);
  }
}

/**
 * POST /api/catalog/tracking
 * Bulk Excel/CSV upload (`multipart/form-data` with `file` + `dryRun=1|0`) or JSON rows.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await requireFeature("product_catalog", "edit");
    let rawRows: Array<{ sku: string; modeRaw: string }> = [];
    let dryRun = false;

    const ct = req.headers.get("content-type") || "";
    if (ct.includes("multipart/form-data")) {
      const form = await req.formData();
      dryRun = form.get("dryRun") === "1" || form.get("dryRun") === "true";
      const file = form.get("file");
      if (!(file instanceof File)) {
        return errorResponse("Please upload an .xlsx, .xls, or .csv file", 400);
      }
      const buf = Buffer.from(await file.arrayBuffer());
      const wb = XLSX.read(buf, { type: "buffer" });
      const firstSheet = wb.SheetNames[0];
      if (!firstSheet) return errorResponse("Spreadsheet has no sheets", 400);
      const sheetRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets[firstSheet], {
        defval: "",
      });
      for (const r of sheetRows) {
        const entries = Object.entries(r);
        const skuVal =
          r.SKU ??
          r.sku ??
          r["Sku"] ??
          r["Item Code"] ??
          entries.find(([k]) => /sku|item.?code/i.test(k))?.[1] ??
          "";
        const modeVal =
          r["Tracking Mode (BATCH or SERIAL)"] ??
          r["Tracking Mode"] ??
          r["trackingMode"] ??
          r["Mode"] ??
          r["Consumption"] ??
          entries.find(([k]) => /track|mode|consum/i.test(k))?.[1] ??
          "";
        const sku = String(skuVal).trim();
        const modeRaw = String(modeVal).trim();
        if (sku && modeRaw) rawRows.push({ sku, modeRaw });
      }
    } else {
      const body = (await req.json().catch(() => ({}))) as {
        rows?: Array<{ sku: string; trackingMode: string }>;
        dryRun?: boolean;
      };
      dryRun = Boolean(body.dryRun);
      rawRows = (body.rows ?? [])
        .map((r) => ({ sku: String(r.sku || "").trim(), modeRaw: String(r.trackingMode || "").trim() }))
        .filter((r) => r.sku && r.modeRaw);
    }

    if (rawRows.length === 0) {
      return errorResponse("No valid SKU + Tracking Mode rows found in file", 400);
    }

    const skus = [...new Set(rawRows.map((r) => r.sku))];
    const products = await prisma.product.findMany({
      where: { sku: { in: skus, mode: "insensitive" } },
      select: { id: true, sku: true, name: true, hsnCode: true, categoryId: true, trackingMode: true },
    });
    const bySku = new Map(products.map((p) => [p.sku.toUpperCase(), p]));
    const classifier = await loadTrackingClassifier(prisma);

    const matchedByProduct = new Map<
      string,
      {
        productId: string;
        sku: string;
        name: string;
        previousMode: string;
        nextMode: ProductTrackingMode;
      }
    >();
    const unmatched: Array<{ sku: string; reason: string }> = [];
    const skippedCycles: Array<{ sku: string; reason: string }> = [];

    for (const row of rawRows) {
      const prod = bySku.get(row.sku.toUpperCase());
      if (!prod) {
        unmatched.push({ sku: row.sku, reason: "SKU not found in Product Master" });
        continue;
      }
      const eff = resolveEffectiveTrackingMode(prod, classifier);
      if (eff === "CYCLE_SERIAL") {
        skippedCycles.push({ sku: prod.sku, reason: "Bicycle SKU preserved on cycle serial workflow" });
        continue;
      }
      const nextMode = normalizeTrackingMode(row.modeRaw);
      if (nextMode === "INHERIT" && !/inherit|default|reset/i.test(row.modeRaw)) {
        unmatched.push({ sku: row.sku, reason: `Unrecognized mode '${row.modeRaw}' (use BATCH or SERIAL)` });
        continue;
      }
      matchedByProduct.set(prod.id, {
        productId: prod.id,
        sku: prod.sku,
        name: prod.name,
        previousMode: prod.trackingMode,
        nextMode,
      });
    }
    const matched = [...matchedByProduct.values()];

    if (!dryRun && matched.length > 0) {
      const now = new Date();
      await prisma.$transaction(
        matched.map((m) =>
          prisma.product.update({
            where: { id: m.productId },
            data: {
              trackingMode: m.nextMode,
              trackingUpdatedAt: now,
              trackingUpdatedById: user.id,
            },
          })
        )
      );
      await logActivity(prisma, {
        module: "catalog",
        userId: user.id,
        userName: user.name,
        action: "PRODUCT_TRACKING_BULK_UPLOAD",
        entityType: "Product",
        entityId: matched[0]?.productId ?? "bulk",
        details: `Bulk tracking update: ${matched.length} matched, ${skippedCycles.length} cycles skipped`,
      });
    }

    return successResponse({
      dryRun,
      totalRows: rawRows.length,
      matchedCount: matched.length,
      unmatchedCount: unmatched.length,
      skippedCyclesCount: skippedCycles.length,
      preview: matched.slice(0, 100),
      unmatched: unmatched.slice(0, 50),
      skippedCycles: skippedCycles.slice(0, 30),
    });
  } catch (err) {
    if (err instanceof AuthError) return errorResponse(err.message, err.status);
    return errorResponse("Failed to process SKU tracking classification upload", 500);
  }
}

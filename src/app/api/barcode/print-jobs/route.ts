export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireAnyFeature, AuthError } from "@/lib/auth-helpers";
import { getUserSiteScope, canAccessWarehouse } from "@/lib/site-scope";
import { logActivity } from "@/lib/activity-log";
import { createLogger } from "@/lib/logger";

const log = createLogger("api:barcode:print-jobs");

const createJobSchema = z.object({
  warehouseId: z.string().trim().optional(),
  format: z.enum(["roll_40x30_2ac", "silver_2up", "a4_grid", "sku_template"]).default("roll_40x30_2ac"),
  notes: z.string().trim().max(300).optional(),
  items: z
    .array(
      z.object({
        kind: z.enum(["UNIT", "SKU", "BATCH"]),
        productId: z.string().min(1),
        unitId: z.string().optional(),
        sku: z.string().min(1),
        unitCode: z.string().optional(),
        batchNo: z.string().optional(),
        copies: z.number().int().min(1).max(200),
        isReprint: z.boolean().default(false),
      })
    )
    .min(1)
    .max(500),
});

const patchJobSchema = z.object({
  id: z.string().min(1),
  status: z.enum(["CONFIRMED", "CANCELLED", "FAILED"]),
  notes: z.string().trim().max(300).optional(),
});

/**
 * GET /api/barcode/print-jobs?warehouseId=...
 * Returns recent print requests & confirmed outputs for the logged-in user (and optional warehouse).
 */
export async function GET(req: NextRequest) {
  try {
    const user = await requireAnyFeature([
      { module: "barcode", action: "view" },
      { module: "barcode", action: "create" },
    ]);
    const warehouseId = req.nextUrl.searchParams.get("warehouseId")?.trim() || undefined;

    if (warehouseId) {
      const wh = await prisma.warehouse.findUnique({
        where: { id: warehouseId },
        select: { id: true, storeId: true },
      });
      if (!wh || !canAccessWarehouse(getUserSiteScope(user), wh)) {
        return errorResponse("Warehouse is outside your assigned location scope", 403);
      }
    }

    const jobs = await prisma.barcodePrintJob.findMany({
      where: {
        userId: user.id,
        ...(warehouseId ? { warehouseId } : {}),
      },
      orderBy: { requestedAt: "desc" },
      take: 30,
    });

    // Also include recent label reprint logs for visibility
    const unitIds = new Set<string>();
    for (const job of jobs) {
      const items = Array.isArray(job.itemsJson) ? (job.itemsJson as Array<{ unitId?: string }>) : [];
      for (const it of items) {
        if (it.unitId) unitIds.add(it.unitId);
      }
    }

    const priorPrintedUnits =
      unitIds.size > 0
        ? await prisma.activityLog.findMany({
            where: {
              module: "units",
              action: "label_reprinted",
              entityId: { in: [...unitIds] },
            },
            select: { entityId: true, createdAt: true },
            orderBy: { createdAt: "desc" },
            take: 50,
          })
        : [];

    return successResponse({ jobs, priorPrintedUnits });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("print jobs GET failed", { message: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to load print jobs", 500);
  }
}

/**
 * POST /api/barcode/print-jobs
 * Records a Print Request BEFORE physical printing. Printing never creates stock, serials, or movements.
 */
export async function POST(req: NextRequest) {
  try {
    const user = await requireAnyFeature([
      { module: "barcode", action: "create" },
      { module: "barcode", action: "view" },
    ]);

    const body = await req.json().catch(() => null);
    const parsed = createJobSchema.safeParse(body);
    if (!parsed.success) {
      return errorResponse(parsed.error.issues[0]?.message ?? "Invalid print job payload", 400);
    }

    if (parsed.data.warehouseId) {
      const wh = await prisma.warehouse.findUnique({
        where: { id: parsed.data.warehouseId },
        select: { id: true, storeId: true },
      });
      if (!wh || !canAccessWarehouse(getUserSiteScope(user), wh)) {
        return errorResponse("Warehouse is outside your assigned location scope", 403);
      }
    }

    const totalLabels = parsed.data.items.reduce((sum, it) => sum + it.copies, 0);

    const job = await prisma.barcodePrintJob.create({
      data: {
        warehouseId: parsed.data.warehouseId ?? null,
        userId: user.id,
        userName: user.name,
        format: parsed.data.format,
        status: "REQUESTED",
        totalLabels,
        itemsJson: parsed.data.items,
        notes: parsed.data.notes ?? null,
      },
    });

    log.info("print job requested", { jobId: job.id, userId: user.id, totalLabels });
    return successResponse({ job }, 201);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("print job POST failed", { message: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to create print job", 500);
  }
}

/**
 * PATCH /api/barcode/print-jobs
 * Transitions a print job from REQUESTED -> CONFIRMED / CANCELLED / FAILED.
 * On CONFIRMED, logs `label_reprinted` activity entries for reprinted units.
 */
export async function PATCH(req: NextRequest) {
  try {
    const user = await requireAnyFeature([
      { module: "barcode", action: "create" },
      { module: "barcode", action: "view" },
    ]);

    const body = await req.json().catch(() => null);
    const parsed = patchJobSchema.safeParse(body);
    if (!parsed.success) {
      return errorResponse(parsed.error.issues[0]?.message ?? "Invalid print job update", 400);
    }

    const existing = await prisma.barcodePrintJob.findUnique({
      where: { id: parsed.data.id },
    });
    if (!existing || existing.userId !== user.id) {
      return errorResponse("Print job not found", 404);
    }

    const updated = await prisma.$transaction(async (tx) => {
      const job = await tx.barcodePrintJob.update({
        where: { id: existing.id },
        data: {
          status: parsed.data.status,
          notes: parsed.data.notes ?? existing.notes,
          confirmedAt: parsed.data.status === "CONFIRMED" ? new Date() : existing.confirmedAt,
        },
      });

      if (parsed.data.status === "CONFIRMED" && Array.isArray(existing.itemsJson)) {
        const items = existing.itemsJson as Array<{
          kind?: string;
          unitId?: string;
          unitCode?: string;
          copies?: number;
          isReprint?: boolean;
        }>;
        for (const it of items) {
          if (it.kind === "UNIT" && it.unitId && it.unitCode) {
            await logActivity(tx, {
              module: "units",
              action: "label_reprinted",
              entityType: "InventoryUnit",
              entityId: it.unitId,
              entityRef: it.unitCode,
              details: `Confirmed print (${it.copies ?? 1}×, ${existing.format})${it.isReprint ? " · Reprint" : ""}`,
              userId: user.id,
              userName: user.name,
            });
          }
        }
      }

      return job;
    });

    log.info("print job updated", { jobId: updated.id, status: updated.status });
    return successResponse({ job: updated });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("print job PATCH failed", { message: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to update print job", 500);
  }
}

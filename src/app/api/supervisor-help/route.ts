export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireAuth, AuthError } from "@/lib/auth-helpers";
import { userCan, usersWithPermission } from "@/lib/rbac";
import { notify } from "@/lib/notify";
import { logActivity } from "@/lib/activity-log";
import { createLogger } from "@/lib/logger";

const log = createLogger("api:supervisor-help");

const HELP_MODULES = ["transfers", "stock_audit", "inbound", "purchase_orders", "deliveries"] as const;
type HelpModule = (typeof HELP_MODULES)[number];

const createHelpSchema = z.object({
  moduleKey: z.enum(HELP_MODULES),
  recordId: z.string().min(1).max(64),
  recordRef: z.string().max(80).optional(),
  storeId: z.string().max(64).optional(),
  warehouseId: z.string().max(64).optional(),
  reason: z.string().trim().min(3, "Describe the issue before requesting help").max(1000),
  screenshotUrl: z.string().max(1000).optional(),
  audioUrl: z.string().max(1000).optional(),
});

function isHelpModule(v: string | null): v is HelpModule {
  return Boolean(v && (HELP_MODULES as readonly string[]).includes(v));
}

export async function GET(req: NextRequest) {
  try {
    const user = await requireAuth();
    const { searchParams } = new URL(req.url);
    const moduleKey = searchParams.get("moduleKey");
    const recordId = searchParams.get("recordId");

    if (moduleKey && !isHelpModule(moduleKey)) {
      return errorResponse("Unsupported moduleKey", 400);
    }

    if (moduleKey) {
      const allowed =
        (await userCan(user.id, moduleKey, "view")) ||
        (await userCan(user.id, moduleKey, "approve"));
      if (!allowed) return errorResponse(`You do not have permission to view ${moduleKey}`, 403);
    } else if (!(await userCan(user.id, "work", "view")) && !(await userCan(user.id, "approvals", "view"))) {
      return errorResponse("You do not have permission to list supervisor help requests", 403);
    }

    const items = await prisma.supervisorHelpRequest.findMany({
      where: {
        ...(moduleKey ? { moduleKey } : {}),
        ...(recordId ? { recordId } : {}),
      },
      include: {
        requester: { select: { id: true, name: true } },
        resolvedBy: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: "desc" },
      take: 30,
    });

    return successResponse(items);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("list supervisor help failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return errorResponse("Failed to load supervisor help requests", 500);
  }
}

export async function POST(req: NextRequest) {
  try {
    const user = await requireAuth();
    const parsed = createHelpSchema.safeParse(await req.json());
    if (!parsed.success) {
      return errorResponse(parsed.error.issues[0]?.message ?? "Invalid request", 400);
    }
    const data = parsed.data;

    const canAccess =
      (await userCan(user.id, data.moduleKey, "view")) ||
      (await userCan(user.id, data.moduleKey, "edit"));
    if (!canAccess) {
      return errorResponse(`You do not have access to ${data.moduleKey}`, 403);
    }

    const created = await prisma.$transaction(async (tx) => {
      const row = await tx.supervisorHelpRequest.create({
        data: {
          moduleKey: data.moduleKey,
          recordId: data.recordId,
          recordRef: data.recordRef?.trim() || null,
          storeId: data.storeId || null,
          warehouseId: data.warehouseId || user.warehouseIds[0] || null,
          requesterId: user.id,
          reason: data.reason,
          screenshotUrl: data.screenshotUrl || null,
          audioUrl: data.audioUrl || null,
        },
        include: {
          requester: { select: { id: true, name: true } },
          resolvedBy: { select: { id: true, name: true } },
        },
      });

      await logActivity(tx, {
        module: data.moduleKey,
        action: "help_requested",
        entityType: "SupervisorHelpRequest",
        entityId: row.id,
        entityRef: data.recordRef || data.recordId,
        details: data.reason,
        userId: user.id,
        userName: user.name,
      });

      return row;
    });

    // Notify supervisors who hold `approve` on this module (best-effort)
    try {
      const recipients = (await usersWithPermission(data.moduleKey, "approve")).filter(
        (id) => id !== user.id
      );
      if (recipients.length > 0) {
        await notify("approval.requested", {
          recipients,
          title: `Supervisor help: ${data.recordRef || data.moduleKey}`,
          body: `${user.name} requested help: ${data.reason.slice(0, 120)}`,
          refId: data.recordId,
          link:
            data.moduleKey === "transfers"
              ? `/transfers/${data.recordId}`
              : data.moduleKey === "stock_audit"
                ? `/stock-audit/${data.recordId}/review`
                : data.moduleKey === "inbound"
                  ? `/inbound/${data.recordId}`
                  : "/work",
        });
      }
    } catch (e) {
      log.warn("help notification failed", {
        helpId: created.id,
        error: e instanceof Error ? e.message : String(e),
      });
    }

    log.info("supervisor help created", {
      helpId: created.id,
      moduleKey: data.moduleKey,
      recordId: data.recordId,
      requesterId: user.id,
    });
    return successResponse(created, 201);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("create supervisor help failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return errorResponse("Failed to submit help request", 500);
  }
}

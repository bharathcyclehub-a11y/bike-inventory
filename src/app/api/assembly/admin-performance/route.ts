export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireAuth, AuthError } from "@/lib/auth-helpers";
import { createLogger } from "@/lib/logger";

const log = createLogger("assembly:admin-performance");

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? Math.round((sorted[mid - 1] + sorted[mid]) / 2)
    : sorted[mid];
}

export async function GET(req: NextRequest) {
  try {
    const user = await requireAuth();
    const dbUser = await prisma.user.findUnique({
      where: { id: user.id },
      select: { role: { select: { hierarchyLevel: true } } },
    });
    if ((dbUser?.role?.hierarchyLevel ?? 99) > 1) {
      return errorResponse("Admin access required for assembly timing analytics", 403);
    }

    const { searchParams } = new URL(req.url);
    const days = Math.min(90, Math.max(1, parseInt(searchParams.get("days") ?? "7", 10) || 7));
    const warehouseId = searchParams.get("warehouseId");
    const mechanicId = searchParams.get("mechanicId");
    const since = new Date(Date.now() - days * 86_400_000);

    const tasks = await prisma.assemblyTask.findMany({
      where: {
        updatedAt: { gte: since },
        ...(warehouseId ? { warehouseId } : {}),
        ...(mechanicId ? { assignedToId: mechanicId } : {}),
      },
      select: {
        id: true,
        activityType: true,
        status: true,
        startedAt: true,
        completedAt: true,
        totalHoldSeconds: true,
        qcPassed: true,
        payrollEligible: true,
        unit: { select: { receivedAt: true } },
      },
    });

    const summarize = (type: "ASSEMBLY" | "DISPLAY_PREP" | "FINAL_QC") => {
      const group = tasks.filter((t) => t.activityType === type && t.status === "COMPLETED");
      const elapsedSec: number[] = [];
      const activeSec: number[] = [];
      const holdSec: number[] = [];
      for (const t of group) {
        if (t.startedAt && t.completedAt) {
          const el = Math.max(0, Math.round((t.completedAt.getTime() - t.startedAt.getTime()) / 1000));
          const hold = Math.max(0, t.totalHoldSeconds);
          elapsedSec.push(el);
          holdSec.push(hold);
          activeSec.push(Math.max(0, el - hold));
        }
      }
      return {
        count: group.length,
        medianActiveSeconds: median(activeSec),
        medianElapsedSeconds: median(elapsedSec),
        medianHoldSeconds: median(holdSec),
      };
    };

    const qcTasks = tasks.filter((t) => t.activityType === "FINAL_QC" && t.qcPassed !== null);
    const qcPassedCount = qcTasks.filter((t) => t.qcPassed === true).length;
    const fifoAgesDays = tasks
      .filter((t) => t.activityType === "ASSEMBLY" && t.status === "COMPLETED" && t.unit.receivedAt && t.completedAt)
      .map((t) => Math.max(0, Math.round((t.completedAt!.getTime() - t.unit.receivedAt!.getTime()) / 86_400_000)));

    return successResponse({
      days,
      counts: {
        firstBuilds: tasks.filter((t) => t.activityType === "ASSEMBLY" && t.status === "COMPLETED").length,
        displayPreps: tasks.filter((t) => t.activityType === "DISPLAY_PREP" && t.status === "COMPLETED").length,
        finalQcPasses: qcPassedCount,
        finalQcPassRate: qcTasks.length > 0 ? Math.round((qcPassedCount / qcTasks.length) * 1000) / 10 : null,
        holdsOrRework: tasks.filter((t) => t.status === "ON_HOLD" || t.qcPassed === false).length,
      },
      byActivity: {
        ASSEMBLY: summarize("ASSEMBLY"),
        DISPLAY_PREP: summarize("DISPLAY_PREP"),
        FINAL_QC: summarize("FINAL_QC"),
      },
      fifoClearance: {
        oldestBuiltDays: fifoAgesDays.length > 0 ? Math.max(...fifoAgesDays) : null,
        avgBoxAgeDays: fifoAgesDays.length > 0 ? Math.round(fifoAgesDays.reduce((a, b) => a + b, 0) / fifoAgesDays.length) : null,
      },
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("admin performance fetch failed", { message: error instanceof Error ? error.message : String(error) });
    return errorResponse("Failed to fetch admin performance analytics", 500);
  }
}

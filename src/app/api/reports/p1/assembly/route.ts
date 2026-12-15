export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { getAccess } from "@/lib/rbac";
import { getUserSiteScope, scopedStoreIds } from "@/lib/site-scope";
import { LIVE_UNIT_STATUSES } from "@/lib/units/constants";

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? Math.round((sorted[mid - 1] + sorted[mid]) / 2)
    : sorted[mid];
}

/**
 * GET /api/reports/p1/assembly?days=30&warehouseId=
 * Covers:
 *  - #11 Mechanic productivity (by serial, activity, mechanic; durations strictly admin-only)
 *  - #12 Customer priority queue (booked units first, then oldest verified receipts)
 *  - #20 Assembly quality (first-attempt QC pass rate vs repeat checks & rework reasons)
 */
export async function GET(req: NextRequest) {
  try {
    const user = await requireFeature("assembly", "view");
    const access = await getAccess(user.id);
    const isAdmin = access.roleHierarchyLevel <= 1;
    const scope = getUserSiteScope(user);
    const stores = scopedStoreIds(scope);

    const sp = new URL(req.url).searchParams;
    const days = Math.min(180, Math.max(1, parseInt(sp.get("days") || "30", 10) || 30));
    const warehouseId = sp.get("warehouseId") || null;
    const since = new Date(Date.now() - days * 86_400_000);

    const siteWhere = warehouseId
      ? { warehouseId }
      : scope.warehouseIds.length > 0
        ? { warehouseId: { in: scope.warehouseIds } }
        : stores.length > 0
          ? { warehouse: { storeId: { in: stores } } }
          : {};

    const [tasks, repairUnits, priorityQueue] = await Promise.all([
      prisma.assemblyTask.findMany({
        where: { ...siteWhere, updatedAt: { gte: since } },
        orderBy: { createdAt: "asc" },
        select: {
          id: true,
          unitId: true,
          activityType: true,
          assignmentMode: true,
          status: true,
          assignedToId: true,
          assignedTo: { select: { id: true, name: true } },
          startedAt: true,
          completedAt: true,
          totalHoldSeconds: true,
          qcPassed: true,
          holdIssue: true,
          holdNote: true,
          unit: {
            select: {
              unitCode: true,
              unitCondition: true,
              product: { select: { sku: true, name: true } },
            },
          },
        },
      }),
      prisma.inventoryUnit.count({
        where: {
          ...siteWhere,
          status: { in: LIVE_UNIT_STATUSES },
          OR: [{ unitCondition: "REPAIR" }, { status: "DAMAGED" }],
        },
      }),
      prisma.inventoryUnit.findMany({
        where: {
          ...siteWhere,
          nonAssemblable: false,
          assembledAt: null,
          status: { in: ["RECEIVED", "PUT_AWAY", "ASSIGNED", "IN_ASSEMBLY"] },
        },
        orderBy: [
          { reservedForDeliveryId: { sort: "desc", nulls: "last" } },
          { receivedAt: { sort: "asc", nulls: "last" } },
          { createdAt: "asc" },
        ],
        take: 100,
        select: {
          id: true,
          unitCode: true,
          status: true,
          receivedAt: true,
          reservedForDeliveryId: true,
          reservedForDelivery: { select: { invoiceNo: true, customerName: true, priorityAt: true } },
          product: { select: { sku: true, name: true } },
          warehouse: { select: { name: true } },
          assemblyTasks: {
            where: { status: { in: ["PENDING", "IN_PROGRESS", "ON_HOLD"] } },
            orderBy: { createdAt: "desc" },
            take: 1,
            select: {
              assignmentMode: true,
              assignedTo: { select: { name: true } },
              status: true,
              notes: true,
            },
          },
        },
      }),
    ]);

    // Separate chronological first-attempt QC lookup across ALL history for units touched in window
    // so an earlier failed QC before `since` is never missed when computing first-pass rate.
    const qcUnitIds = [...new Set(tasks.filter((t) => t.activityType === "FINAL_QC" && t.qcPassed !== null).map((t) => t.unitId))];
    const allQcForUnits =
      qcUnitIds.length > 0
        ? await prisma.assemblyTask.findMany({
            where: { unitId: { in: qcUnitIds }, activityType: "FINAL_QC", qcPassed: { not: null } },
            orderBy: { createdAt: "asc" },
            select: { id: true, unitId: true, qcPassed: true },
          })
        : [];
    const firstQcTaskIdByUnit = new Map<string, string>();
    const firstQcByUnit = new Map<string, boolean>();
    for (const q of allQcForUnits) {
      if (!firstQcByUnit.has(q.unitId)) {
        firstQcByUnit.set(q.unitId, Boolean(q.qcPassed));
        firstQcTaskIdByUnit.set(q.unitId, q.id);
      }
    }

    // #11 Mechanic productivity by mechanic & activity
    const byMechanic = new Map<
      string,
      {
        mechanicId: string;
        mechanicName: string;
        assemblyCount: number;
        displayPrepCount: number;
        finalQcCount: number;
        reworkCount: number;
        durationsMin: number[];
      }
    >();

    // Track per-(unitId, activityType) attempts to detect rework / repeat checks
    const attemptCounter = new Map<string, number>();
    let repeatQcTotal = 0;
    let repeatQcPassed = 0;
    const reworkReasons = new Map<string, number>();
    const recentSerialLogs: Array<{
      taskId: string;
      unitCode: string;
      sku: string;
      activityType: string;
      mechanicName: string;
      status: string;
      isRework: boolean;
      durationMinutes: number | null;
      completedAt: string | null;
    }> = [];

    for (const t of tasks) {
      const attKey = `${t.unitId}:${t.activityType}`;
      const attempt = (attemptCounter.get(attKey) ?? 0) + 1;
      attemptCounter.set(attKey, attempt);
      const isRework = attempt > 1;

      if (t.holdIssue) {
        const reason = `${t.holdIssue}${t.holdNote ? `: ${t.holdNote}` : ""}`;
        reworkReasons.set(reason, (reworkReasons.get(reason) ?? 0) + 1);
      }

      if (t.activityType === "FINAL_QC" && t.qcPassed !== null) {
        if (firstQcTaskIdByUnit.get(t.unitId) !== t.id) {
          repeatQcTotal++;
          if (t.qcPassed) repeatQcPassed++;
        }
      }

      const activeMinutes =
        t.startedAt && t.completedAt
          ? Math.max(
              0,
              Math.round((t.completedAt.getTime() - t.startedAt.getTime()) / 60_000 - t.totalHoldSeconds / 60)
            )
          : null;

      if (t.status === "COMPLETED") {
        const mId = t.assignedToId ?? "__TEAM__";
        const mName = t.assignedTo?.name ?? "Team Pool";
        let m = byMechanic.get(mId);
        if (!m) {
          m = {
            mechanicId: mId,
            mechanicName: mName,
            assemblyCount: 0,
            displayPrepCount: 0,
            finalQcCount: 0,
            reworkCount: 0,
            durationsMin: [],
          };
          byMechanic.set(mId, m);
        }
        if (t.activityType === "ASSEMBLY") m.assemblyCount++;
        else if (t.activityType === "DISPLAY_PREP") m.displayPrepCount++;
        else if (t.activityType === "FINAL_QC") m.finalQcCount++;
        if (isRework) m.reworkCount++;
        if (isAdmin && activeMinutes !== null) m.durationsMin.push(activeMinutes);
      }

      if (recentSerialLogs.length < 100) {
        recentSerialLogs.push({
          taskId: t.id,
          unitCode: t.unit.unitCode,
          sku: t.unit.product.sku,
          activityType: t.activityType,
          mechanicName: t.assignedTo?.name ?? (t.assignmentMode === "TEAM" ? "Team Pool" : "Unassigned"),
          status: t.status,
          isRework,
          durationMinutes: isAdmin ? activeMinutes : null,
          completedAt: t.completedAt ? t.completedAt.toISOString() : null,
        });
      }
    }

    const firstQcTotal = firstQcByUnit.size;
    const firstQcPassed = Array.from(firstQcByUnit.values()).filter(Boolean).length;
    const firstPassRatePct =
      firstQcTotal > 0 ? Math.round((firstQcPassed / firstQcTotal) * 1000) / 10 : null;

    const mechanics = Array.from(byMechanic.values())
      .map((m) => ({
        mechanicId: m.mechanicId,
        mechanicName: m.mechanicName,
        assemblyCount: m.assemblyCount,
        displayPrepCount: m.displayPrepCount,
        finalQcCount: m.finalQcCount,
        reworkCount: m.reworkCount,
        totalCompleted: m.assemblyCount + m.displayPrepCount + m.finalQcCount,
        medianMinutes: isAdmin ? median(m.durationsMin) : null,
        avgMinutes:
          isAdmin && m.durationsMin.length > 0
            ? Math.round(m.durationsMin.reduce((a, b) => a + b, 0) / m.durationsMin.length)
            : null,
      }))
      .sort((a, b) => b.totalCompleted - a.totalCompleted);

    const priorityRows = priorityQueue.map((u, idx) => {
      const openTask = u.assemblyTasks[0] ?? null;
      return {
        rank: idx + 1,
        unitId: u.id,
        unitCode: u.unitCode,
        sku: u.product.sku,
        productName: u.product.name,
        warehouseName: u.warehouse.name,
        status: u.status,
        isBooked: Boolean(u.reservedForDeliveryId),
        invoiceNo: u.reservedForDelivery?.invoiceNo ?? null,
        receivedAt: u.receivedAt ? u.receivedAt.toISOString() : null,
        ageUnknown: u.receivedAt === null,
        assignmentMode: openTask?.assignmentMode ?? null,
        assignedTo: openTask?.assignedTo?.name ?? null,
        overrideReason: openTask?.notes?.toLowerCase().includes("override") ? openTask.notes : null,
      };
    });

    return successResponse({
      days,
      isAdmin,
      insufficientData: tasks.length === 0,
      productivity: {
        mechanics,
        repairUnitsInQueue: repairUnits,
        recentSerialLogs: recentSerialLogs.reverse().slice(0, 50),
      },
      quality: {
        firstAttemptTotal: firstQcTotal,
        firstAttemptPassed: firstQcPassed,
        firstPassRatePct,
        repeatChecksTotal: repeatQcTotal,
        repeatChecksPassed: repeatQcPassed,
        insufficientQcData: firstQcTotal === 0,
        reworkReasons: Array.from(reworkReasons.entries())
          .map(([reason, count]) => ({ reason, count }))
          .sort((a, b) => b.count - a.count),
      },
      priorityQueue: priorityRows,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(error instanceof Error ? error.message : "Failed to load assembly P1 report", 500);
  }
}

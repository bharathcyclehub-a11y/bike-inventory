export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireAccess, requireFeature, AuthError } from "@/lib/auth-helpers";
import { userCan } from "@/lib/rbac";
import { getUserSiteScope, scopedStoreIds } from "@/lib/site-scope";
import { resolveLiveQtyByItem } from "@/lib/stock-counts/reconcile";
import { syncMissingDisplayBinsForOpenWarehouseAudits } from "@/lib/stock-counts/sync-bins";
import { createLogger } from "@/lib/logger";

const log = createLogger("stock-counts:dashboard");

/**
 * Role-Tiered Stock Audit Dashboard API (`/stock-audit` â€” Mobile PWA & Web):
 * Resolves the signed-in user's tier strictly from DB permissions + `Role.hierarchyLevel`
 * (CLAUDE.md: never compare role names; strip all cost/shrinkage fields without `cost_price.view`).
 *
 * - Tier 1 (`admin`): `stock_audit.approve` && `roleHierarchyLevel <= 1`
 * - Tier 2 (`manager`): `stock_audit.approve` && `roleHierarchyLevel > 1`
 * - Tier 3 (`auditor`): `stock_audit.view` without `stock_audit.approve`
 */
export async function GET(req: NextRequest) {
  try {
    await requireFeature("stock_audit", "view");
    const { user, access } = await requireAccess();

    const { searchParams } = new URL(req.url);
    const warehouseFilter = searchParams.get("warehouseId")?.trim() || undefined;

    const [canApprove, canCorrectStock, canViewCost, canCreate, canEditBins, canDelete] =
      await Promise.all([
        userCan(user.id, "stock_audit", "approve"),
        userCan(user.id, "stock_correction", "approve"),
        userCan(user.id, "cost_price", "view"),
        userCan(user.id, "stock_audit", "create"),
        userCan(user.id, "bins", "edit"),
        userCan(user.id, "stock_audit", "delete"),
      ]);

    const hierarchyLevel = access.roleHierarchyLevel ?? 3;
    const tier: "admin" | "manager" | "auditor" =
      canApprove && hierarchyLevel <= 1
        ? "admin"
        : canApprove
          ? "manager"
          : "auditor";

    const pinnedWarehouseIds = access.user?.warehouseIds ?? [];
    const pinnedStoreIds =
      tier === "manager" && pinnedWarehouseIds.length === 0 ? (access.user?.storeIds ?? []) : [];

    const now = new Date();
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const startOfToday = new Date(now);
    startOfToday.setHours(0, 0, 0, 0);
    const overdueCutoff = new Date(startOfToday.getTime() - 24 * 60 * 60 * 1000);

    // â”€â”€ TIER 3: FLOOR AUDITOR / EXECUTOR VIEW â”€â”€
    if (tier === "auditor") {
      const scope = getUserSiteScope(user);
      const auditorScopeFilter =
        scope.warehouseIds.length > 0
          ? { warehouseId: { in: scope.warehouseIds } }
          : scope.storeIds.length > 0
            ? { storeId: { in: scopedStoreIds(scope) } }
            : {};
      const auditorVisibility = {
        OR: [
          { assignedToId: user.id },
          { stockCountBins: { some: {} }, ...auditorScopeFilter },
        ],
      };

      const fetchAuditorOpenAudits = () =>
        prisma.stockCount.findMany({
          where: {
            ...auditorVisibility,
            status: { in: ["PENDING", "IN_PROGRESS", "REJECTED"] },
          },
          include: {
            warehouse: { select: { id: true, name: true, kind: true } },
            store: { select: { id: true, name: true } },
            bin: { select: { id: true, code: true, name: true, floor: true, zone: true } },
            stockCountBins: {
              include: {
                bin: {
                  select: {
                    id: true,
                    code: true,
                    name: true,
                    floor: true,
                    zone: true,
                    directions: true,
                  },
                },
              },
              orderBy: { bin: { code: "asc" } },
            },
            _count: { select: { items: true } },
          },
          orderBy: [{ dueDate: "asc" }, { createdAt: "desc" }],
        });

      const [initialOpenAudits, myCompletedMoves, binsSavedTodayCount, recentSubmitted, scopedWarehouseRow] =
        await Promise.all([
          fetchAuditorOpenAudits(),
          prisma.stockCountMisplacedItem.findMany({
            where: {
              status: "QUEUED",
              stockCount: {
                ...auditorVisibility,
                status: { in: ["COMPLETED", "APPROVED"] },
              },
            },
            include: {
              stockCount: { select: { id: true, countNo: true, title: true } },
              product: { select: { id: true, name: true, sku: true } },
              foundInBin: { select: { id: true, code: true, floor: true } },
              homeBin: { select: { id: true, code: true, floor: true, zone: true } },
            },
            orderBy: { createdAt: "desc" },
            take: 30,
          }),
          prisma.stockCountBin.count({
            where: {
              savedById: user.id,
              status: "SAVED",
              savedAt: { gte: startOfToday },
            },
          }),
          prisma.stockCount.findMany({
            where: {
              ...auditorVisibility,
              status: { in: ["COMPLETED", "APPROVED"] },
            },
            select: {
              id: true,
              countNo: true,
              title: true,
              status: true,
              completedAt: true,
              warehouse: { select: { name: true } },
            },
            orderBy: { completedAt: "desc" },
            take: 5,
          }),
          scope.warehouseIds.length > 0
            ? prisma.warehouse.findUnique({
                where: { id: scope.warehouseIds[0] },
                select: { id: true, name: true, kind: true, storeId: true },
              })
            : scopedStoreIds(scope).length > 0
              ? prisma.warehouse.findFirst({
                  where: { storeId: scopedStoreIds(scope)[0], isActive: true },
                  select: { id: true, name: true, kind: true, storeId: true },
                  orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
                })
              : null,
        ]);

      const syncedAuditorAudits = await syncMissingDisplayBinsForOpenWarehouseAudits(
        initialOpenAudits.map((a) => ({
          id: a.id,
          warehouseId: a.warehouseId,
          status: a.status,
          isMultiBin: a.stockCountBins.length > 0,
        }))
      );
      const myOpenAudits = syncedAuditorAudits
        ? await fetchAuditorOpenAudits()
        : initialOpenAudits;

      // Sort: IN_PROGRESS first, then overdue, then earliest due date
      const sortedMine = [...myOpenAudits].sort((a, b) => {
        if (a.status === "IN_PROGRESS" && b.status !== "IN_PROGRESS") return -1;
        if (a.status !== "IN_PROGRESS" && b.status === "IN_PROGRESS") return 1;
        return new Date(a.dueDate).getTime() - new Date(b.dueDate).getTime();
      });

      const pendingBinsCount = sortedMine.reduce((sum, sc) => {
        if (sc.stockCountBins.length > 0) {
          return sum + sc.stockCountBins.filter((b) => b.status !== "SAVED").length;
        }
        return sum + 1;
      }, 0);

      const hero = sortedMine[0] ?? null;
      const heroFormatted = hero
        ? {
            id: hero.id,
            countNo: hero.countNo,
            title: hero.title,
            status: hero.status,
            dueDate: hero.dueDate,
            rejectionReason: hero.rejectionReason,
            warehouseName: hero.warehouse?.name ?? hero.store?.name ?? "Warehouse",
            isMultiBin: hero.stockCountBins.length > 0,
            totalBins: hero.stockCountBins.length > 0 ? hero.stockCountBins.length : 1,
            savedBins:
              hero.stockCountBins.length > 0
                ? hero.stockCountBins.filter((b) => b.status === "SAVED").length
                : 0,
            remainingBins:
              hero.stockCountBins.length > 0
                ? hero.stockCountBins
                    .filter((b) => b.status !== "SAVED")
                    .map((b) => ({
                      id: b.bin.id,
                      code: b.bin.code,
                      name: b.bin.name,
                      floor: b.bin.floor,
                      zone: b.bin.zone,
                      directions: b.bin.directions,
                      ruleSummary: b.ruleSummary ?? "General Bin",
                    }))
                : hero.bin
                  ? [
                      {
                        id: hero.bin.id,
                        code: hero.bin.code,
                        name: hero.bin.name,
                        floor: hero.bin.floor,
                        zone: hero.bin.zone,
                        directions: null,
                        ruleSummary: "Single-Bin Count",
                      },
                    ]
                  : [],
          }
        : null;

      return successResponse({
        tier: "auditor" as const,
        roleName: access.roleName,
        permissions: {
          canCreate,
          canApprove: false,
          canCorrectStock: false,
          canViewCost: false,
          canEditBins: false,
          canResetWarehouse: false,
        },
        auditorView: {
          scopedSite: scopedWarehouseRow
            ? {
                storeId: scopedWarehouseRow.storeId,
                warehouseId: scopedWarehouseRow.id,
                warehouseName: scopedWarehouseRow.name,
                warehouseKind: scopedWarehouseRow.kind,
              }
            : null,
          personalStats: {
            pendingBinsCount,
            binsSavedTodayCount,
            queuedMovesCount: myCompletedMoves.length,
            openAuditsCount: sortedMine.length,
          },
          heroAudit: heroFormatted,
          otherAssignedAudits: sortedMine.slice(1).map((a) => ({
            id: a.id,
            countNo: a.countNo,
            title: a.title,
            status: a.status,
            dueDate: a.dueDate,
            warehouseName: a.warehouse?.name ?? "Warehouse",
            totalBins: a.stockCountBins.length || 1,
            savedBins: a.stockCountBins.filter((b) => b.status === "SAVED").length,
          })),
          postAuditMoves: myCompletedMoves.map((m) => ({
            id: m.id,
            auditId: m.stockCount.id,
            auditRef: m.stockCount.countNo ?? m.stockCount.title,
            scannedCode: m.scannedCode,
            productName: m.product.name,
            quantity: m.quantity,
            foundInBinCode: m.foundInBin.code,
            homeBinCode: m.homeBin?.code ?? null,
            homeBinFloor: m.homeBin?.floor ?? null,
          })),
          recentSubmitted,
        },
      });
    }

    // â”€â”€ TIER 1 (ADMIN) & TIER 2 (MANAGER) VIEWS â”€â”€
    const siteScopeWhere =
      tier === "manager" && pinnedWarehouseIds.length > 0
        ? { warehouseId: { in: pinnedWarehouseIds } }
        : tier === "manager" && pinnedStoreIds.length > 0
          ? { storeId: { in: pinnedStoreIds } }
          : warehouseFilter
            ? { warehouseId: warehouseFilter }
            : {};

    const fetchRecentAudits = () =>
      prisma.stockCount.findMany({
        where: siteScopeWhere,
        include: {
          assignedTo: {
            select: { id: true, name: true, role: { select: { hierarchyLevel: true, name: true } } },
          },
          warehouse: { select: { id: true, name: true, kind: true } },
          store: { select: { id: true, name: true } },
          bin: { select: { id: true, code: true } },
          stockCountBins: {
            select: { id: true, binId: true, status: true },
          },
          misplacedItems: {
            where: { status: { not: "CANCELLED" } },
            select: { id: true, foundInBinId: true, status: true },
          },
          items: {
            select: {
              id: true,
              productId: true,
              binId: true,
              systemQty: true,
              countedQty: true,
              variance: true,
              product: {
                select: {
                  id: true,
                  name: true,
                  sku: true,
                  costPrice: true,
                  brand: { select: { name: true } },
                },
              },
            },
          },
        },
        orderBy: { createdAt: "desc" },
        take: 60,
      });

    const [warehouses, initialRecentAudits, openHelpRequests, pendingMovesCount] = await Promise.all([
      prisma.warehouse.findMany({
        where: {
          isActive: true,
          ...(tier === "manager" && pinnedWarehouseIds.length > 0
            ? { id: { in: pinnedWarehouseIds } }
            : {}),
          ...(tier === "manager" && pinnedWarehouseIds.length === 0 && pinnedStoreIds.length > 0
            ? { storeId: { in: pinnedStoreIds } }
            : {}),
        },
        include: {
          store: { select: { id: true, name: true } },
          bins: {
            where: { isActive: true },
            select: {
              id: true,
              code: true,
              name: true,
              floor: true,
              zone: true,
              stockCountBins: {
                where: { savedAt: { gte: thirtyDaysAgo }, status: "SAVED" },
                select: { id: true },
                take: 1,
              },
              stockCounts: {
                where: { completedAt: { gte: thirtyDaysAgo }, status: { in: ["COMPLETED", "APPROVED"] } },
                select: { id: true },
                take: 1,
              },
            },
            orderBy: { code: "asc" },
          },
        },
        orderBy: [{ store: { sortOrder: "asc" } }, { sortOrder: "asc" }],
      }),
      fetchRecentAudits(),
      prisma.supervisorHelpRequest.findMany({
        where: {
          moduleKey: { in: ["stock_audit", "stock_counts"] },
          status: "OPEN",
          ...(tier === "manager" && pinnedWarehouseIds.length > 0
            ? { warehouseId: { in: pinnedWarehouseIds } }
            : {}),
        },
        include: {
          requester: { select: { name: true } },
        },
        orderBy: { createdAt: "desc" },
        take: 10,
      }),
      prisma.stockCountMisplacedItem.count({
        where: {
          status: "QUEUED",
          stockCount: siteScopeWhere,
        },
      }),
    ]);

    const syncedManagerAudits = await syncMissingDisplayBinsForOpenWarehouseAudits(
      initialRecentAudits.map((a) => ({
        id: a.id,
        warehouseId: a.warehouseId,
        status: a.status,
        isMultiBin: a.stockCountBins.length > 0,
      }))
    );
    const recentAudits = syncedManagerAudits
      ? await fetchRecentAudits()
      : initialRecentAudits;

    // Compute aging bins (>30d without a completed/saved count)
    let totalActiveBins = 0;
    let verifiedBins30d = 0;
    for (const wh of warehouses) {
      for (const b of wh.bins) {
        totalActiveBins += 1;
        if (b.stockCountBins.length > 0 || b.stockCounts.length > 0) {
          verifiedBins30d += 1;
        }
      }
    }
    const agingBinsCount = Math.max(0, totalActiveBins - verifiedBins30d);

    // Reconcile unapproved audits (`PENDING` / `IN_PROGRESS` / `COMPLETED`) against live physical stock
    // so mid-audit sales, transfers, and bin moves never inflate unresolved missing-stock alerts.
    // Historical `APPROVED` / `REJECTED` audits preserve their historical snapshot figures.
    const liveMapsByAuditId = new Map<string, Map<string, number>>();
    const activeForReconcile = recentAudits.filter(
      (a) => a.status === "COMPLETED" || a.status === "IN_PROGRESS" || a.status === "PENDING"
    );
    if (activeForReconcile.length > 0) {
      await Promise.all(
        activeForReconcile.map(async (audit) => {
          const liveMap = await resolveLiveQtyByItem(audit.items, {
            warehouseId: audit.warehouseId,
            storeId: audit.storeId,
            binId: audit.binId,
          });
          liveMapsByAuditId.set(audit.id, liveMap);
        })
      );
    }

    const effectiveLine = (
      auditId: string,
      status: string,
      item: { id: string; systemQty: number; countedQty: number | null; variance: number | null }
    ) => {
      if (status === "APPROVED" || status === "REJECTED") {
        const v = item.countedQty !== null ? (item.variance ?? item.countedQty - item.systemQty) : 0;
        return { sys: item.systemQty, variance: v, isHistorical: true };
      }
      const liveSys = liveMapsByAuditId.get(auditId)?.get(item.id) ?? item.systemQty;
      const v = item.countedQty !== null ? item.countedQty - liveSys : 0;
      return { sys: liveSys, variance: v, isHistorical: false };
    };

    // Compute IRA % & Financial Shrinkage across COMPLETED + APPROVED audits
    const finishedAudits = recentAudits.filter(
      (a) => a.status === "COMPLETED" || a.status === "APPROVED"
    );
    let totalSystemUnits = 0;
    let totalAbsVariance = 0;
    let pendingShrinkageInr = 0;

    const productVarianceAgg = new Map<
      string,
      { productId: string; name: string; sku: string; brand: string | null; netUnits: number; netInr: number }
    >();

    for (const audit of finishedAudits) {
      for (const item of audit.items) {
        if (item.countedQty === null) continue;
        const { sys, variance: v } = effectiveLine(audit.id, audit.status, item);
        totalSystemUnits += sys;
        totalAbsVariance += Math.abs(v);

        if (audit.status === "COMPLETED" && v !== 0) {
          const lineInr = v * (item.product.costPrice ?? 0);
          pendingShrinkageInr += lineInr;

          const cur = productVarianceAgg.get(item.product.id) ?? {
            productId: item.product.id,
            name: item.product.name,
            sku: item.product.sku,
            brand: item.product.brand?.name ?? null,
            netUnits: 0,
            netInr: 0,
          };
          cur.netUnits += v;
          cur.netInr += lineInr;
          productVarianceAgg.set(item.product.id, cur);
        }
      }
    }

    const iraPercent =
      totalSystemUnits <= 0
        ? 100
        : totalAbsVariance === 0
          ? 100
          : Math.max(0, Math.min(99.9, Math.floor((1 - totalAbsVariance / totalSystemUnits) * 1000) / 10));

    // Site coverage cards
    const siteCoverage = warehouses.map((wh) => {
      const whAudits = recentAudits.filter((a) => a.warehouseId === wh.id);
      const latest = whAudits[0] ?? null;
      const whVerified = wh.bins.filter(
        (b) => b.stockCountBins.length > 0 || b.stockCounts.length > 0
      ).length;

      let whVarianceInr = 0;
      let whVarianceUnits = 0;
      if (latest) {
        for (const i of latest.items) {
          const { variance: v } = effectiveLine(latest.id, latest.status, i);
          whVarianceUnits += v;
          whVarianceInr += v * (i.product.costPrice ?? 0);
        }
      }

      const totalBins = wh.bins.length;
      const coveragePercent =
        totalBins <= 0
          ? 0
          : whVerified >= totalBins
            ? 100
            : Math.min(99.9, Math.floor((whVerified / totalBins) * 1000) / 10);

      return {
        warehouseId: wh.id,
        warehouseName: wh.name,
        storeName: wh.store.name,
        kind: wh.kind,
        totalBins,
        verifiedBins30d: whVerified,
        coveragePercent,
        latestStatus: latest?.status ?? null,
        latestAuditId: latest?.id ?? null,
        latestBinsSaved: latest?.stockCountBins.filter((b) => b.status === "SAVED").length ?? 0,
        latestBinsTotal: latest?.stockCountBins.length ?? 0,
        varianceUnits: whVarianceUnits,
        varianceInr: canViewCost ? Math.round(whVarianceInr) : null,
      };
    });

    // Audits awaiting sign-off by THIS user (Tier 1 Admin may also approve their own count;
    // Tier 2 Managers cannot self-approve and can only approve Tier 3 Executor counts).
    const awaitingReview = recentAudits
      .filter((a) => {
        if (a.status !== "COMPLETED") return false;
        if (a.assignedToId === user.id && hierarchyLevel > 1) return false;
        const creatorTier = a.assignedTo.role?.hierarchyLevel ?? 3;
        return hierarchyLevel <= 1 || hierarchyLevel < creatorTier;
      })
      .map((a) => {
        let missingUnits = 0;
        let surplusUnits = 0;
        let netInr = 0;
        for (const i of a.items) {
          const { variance: v } = effectiveLine(a.id, a.status, i);
          if (v < 0) missingUnits += Math.abs(v);
          if (v > 0) surplusUnits += v;
          netInr += v * (i.product.costPrice ?? 0);
        }
        return {
          id: a.id,
          countNo: a.countNo,
          title: a.title,
          warehouseName: a.warehouse?.name ?? a.store?.name ?? "Warehouse",
          auditorName: a.assignedTo.name,
          isManagerEscalated: (a.assignedTo.role?.hierarchyLevel ?? 3) <= 2,
          totalBins: a.stockCountBins.length || (a.bin ? 1 : 0),
          savedBins:
            a.stockCountBins.length > 0
              ? a.stockCountBins.filter((b) => b.status === "SAVED").length
              : a.bin
                ? 1
                : 0,
          missingUnits,
          surplusUnits,
          wrongBinCount: a.misplacedItems.length,
          queuedMovesCount: a.misplacedItems.filter((m) => m.status === "QUEUED").length,
          netVarianceInr: canViewCost ? Math.round(netInr) : null,
          completedAt: a.completedAt,
        };
      });

    // Live floor audits (`PENDING` / `IN_PROGRESS`)
    const liveFloorAudits = recentAudits
      .filter((a) => a.status === "IN_PROGRESS" || a.status === "PENDING")
      .map((a) => ({
        id: a.id,
        countNo: a.countNo,
        title: a.title,
        status: a.status,
        dueDate: a.dueDate,
        isOverdue: new Date(a.dueDate) < overdueCutoff,
        auditorName: a.assignedTo.name,
        assignedToId: a.assignedToId,
        warehouseId: a.warehouseId,
        warehouseName: a.warehouse?.name ?? "Warehouse",
        totalBins: a.stockCountBins.length || (a.bin ? 1 : 0),
        savedBins: a.stockCountBins.filter((b) => b.status === "SAVED").length,
        countedItems: a.items.filter((i) => i.countedQty !== null).length,
        totalItems: a.items.length,
      }));

    // Live Bin Map for the first active warehouse (or selected warehouse)
    const mapWarehouse =
      (warehouseFilter ? warehouses.find((w) => w.id === warehouseFilter) : null) ??
      warehouses.find((w) => liveFloorAudits.some((a) => a.warehouseId === w.id)) ??
      warehouses[0] ??
      null;

    const activeAuditForMap = mapWarehouse
      ? recentAudits.find(
          (a) =>
            a.warehouseId === mapWarehouse.id &&
            (a.status === "IN_PROGRESS" || a.status === "COMPLETED" || a.status === "PENDING")
        ) ?? null
      : null;

    const liveBinMap = mapWarehouse
      ? {
          warehouseId: mapWarehouse.id,
          warehouseName: mapWarehouse.name,
          auditId: activeAuditForMap?.id ?? null,
          auditRef: activeAuditForMap?.countNo ?? null,
          auditStatus: activeAuditForMap?.status ?? null,
          savedBins:
            activeAuditForMap?.stockCountBins.filter((sb) => sb.status === "SAVED").length ?? 0,
          totalBins: activeAuditForMap?.stockCountBins.length ?? mapWarehouse.bins.length,
          bins: mapWarehouse.bins.map((b) => {
            const scBin = activeAuditForMap?.stockCountBins.find((sb) => sb.binId === b.id);
            const hasMisplaced = activeAuditForMap?.misplacedItems.some(
              (m) => m.foundInBinId === b.id && m.status === "QUEUED"
            );
            const tileState: "SAVED" | "SCANNING" | "MISPLACED" | "PENDING" = hasMisplaced
              ? "MISPLACED"
              : scBin?.status === "SAVED"
                ? "SAVED"
                : scBin?.status === "IN_PROGRESS"
                  ? "SCANNING"
                  : "PENDING";
            return {
              id: b.id,
              code: b.code,
              floor: b.floor,
              state: tileState,
            };
          }),
        }
      : null;

    const topVariances = [...productVarianceAgg.values()]
      .sort((a, b) => Math.abs(b.netInr || b.netUnits) - Math.abs(a.netInr || a.netUnits))
      .slice(0, 5)
      .map((row) => ({
        ...row,
        netInr: canViewCost ? Math.round(row.netInr) : null,
      }));

    const overdueCount = liveFloorAudits.filter((a) => a.isOverdue).length;

    log.debug("stock-audit role dashboard loaded", {
      userId: user.id,
      tier,
      warehouses: warehouses.length,
    });

    return successResponse({
      tier,
      roleName: access.roleName,
      permissions: {
        canCreate,
        canApprove,
        canCorrectStock,
        canViewCost,
        canEditBins,
        canDelete,
        canResetWarehouse: hierarchyLevel <= 1 && canApprove,
      },
      kpis: {
        iraPercent,
        netShrinkageInr: canViewCost ? Math.round(pendingShrinkageInr) : null,
        awaitingReviewCount: awaitingReview.length,
        liveFloorCount: liveFloorAudits.length,
        pendingMovesCount,
        agingBinsCount,
        overdueCount,
        openHelpCount: openHelpRequests.length,
      },
      siteCoverage,
      awaitingReview,
      liveFloorAudits,
      openHelpRequests: openHelpRequests.map((h) => ({
        id: h.id,
        recordId: h.recordId,
        recordRef: h.recordRef,
        requesterName: h.requester.name,
        reason: h.reason,
        screenshotUrl: h.screenshotUrl,
        audioUrl: h.audioUrl,
        createdAt: h.createdAt,
      })),
      liveBinMap,
      topVariances,
      allAudits: recentAudits.slice(0, 30).map((a) => {
        let netUnits = 0;
        let netInr = 0;
        let countedUnits = 0;
        for (const i of a.items) {
          const { variance: v } = effectiveLine(a.id, a.status, i);
          netUnits += v;
          netInr += v * (i.product.costPrice ?? 0);
          countedUnits += i.countedQty ?? 0;
        }
        const totalBins = a.stockCountBins.length;
        const savedBins = a.stockCountBins.filter((b) => b.status === "SAVED").length;
        const scanningBins = a.stockCountBins.filter((b) => b.status === "IN_PROGRESS").length;
        return {
          id: a.id,
          countNo: a.countNo,
          title: a.title,
          status: a.status,
          createdAt: a.createdAt,
          dueDate: a.dueDate,
          isOverdue:
            (a.status === "PENDING" || a.status === "IN_PROGRESS") &&
            new Date(a.dueDate) < overdueCutoff,
          auditorName: a.assignedTo.name,
          assignedToId: a.assignedToId,
          warehouseId: a.warehouseId,
          warehouseName: a.warehouse?.name ?? a.store?.name ?? "Warehouse",
          isMultiBin: totalBins > 0,
          totalBins,
          savedBins,
          scanningBins,
          countedItems: a.items.filter((i) => i.countedQty !== null).length,
          totalItems: a.items.length,
          countedUnits,
          queuedMisplacedCount: a.misplacedItems.filter((m) => m.status === "QUEUED").length,
          netUnits,
          netVarianceInr: canViewCost ? Math.round(netInr) : null,
          isHistorical: a.status === "APPROVED" || a.status === "REJECTED",
        };
      }),
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("stock-audit dashboard failed", {
      message: error instanceof Error ? error.message : String(error),
    });
    return errorResponse(
      error instanceof Error ? error.message : "Failed to load stock audit dashboard",
      500
    );
  }
}

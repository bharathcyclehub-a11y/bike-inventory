"use client";

import { Suspense, useCallback, useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Bike, CheckCircle, Layers, PackageCheck, PauseCircle, QrCode, ShieldCheck, Store, Wrench } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SkeletonList } from "@/components/ui/skeleton";
import { WorkbenchHeader } from "@/components/ui/workbench";
import { usePermissions } from "@/lib/use-permissions";
import { apiTry } from "@/lib/api-client";
import { createLogger } from "@/lib/logger";
import { AdminPerformanceTab } from "./_components/admin-performance-tab";
import { AwaitingTab } from "./_components/awaiting-tab";
import { LabelsTab } from "./_components/labels-tab";
import { MyQueueTab } from "./_components/my-queue-tab";
import { NoAssemblyTab } from "./_components/no-assembly-tab";
import { StoreStaffTab } from "./_components/store-staff-tab";
import { TasksTab } from "./_components/tasks-tab";
import { isTab, type AssemblyData, type AssemblyTask, type Mechanic, type ServiceAssemblyLogRef, type Tab } from "./_components/types";

const log = createLogger("assembly:page");

/**
 * Assembly & Build Line. Each tab has its own address (plan 1709, R1):
 * `/assembly?tab=awaiting | tasks | mine | labels | no-assembly`.
 *
 * `useSearchParams` in a Client Component must sit under a Suspense boundary, or the production
 * build fails prerendering this page (node_modules/next/dist/docs/01-app/03-api-reference/
 * 04-functions/use-search-params.md) — the pattern of purchase-orders/page.tsx.
 */
export default function AssemblyPage() {
  return (
    <Suspense fallback={<SkeletonList count={4} type="card" />}>
      <AssemblyScreen />
    </Suspense>
  );
}

const TAB_META: Record<Tab, { label: string; icon: typeof Bike }> = {
  awaiting: { label: "To Assign", icon: Bike },
  assigned: { label: "Assigned", icon: Layers },
  "on-hold": { label: "On Hold", icon: PauseCircle },
  mine: { label: "My Work", icon: Wrench },
  "store-staff": { label: "Store Staff", icon: Store },
  performance: { label: "Performance", icon: ShieldCheck },
  "no-assembly": { label: "No Assembly", icon: PackageCheck },
  labels: { label: "Labels", icon: QrCode },
};

const TAB_ORDER: Tab[] = ["awaiting", "assigned", "on-hold", "mine", "store-staff", "performance", "no-assembly", "labels"];

function AssemblyScreen() {
  const router = useRouter();
  const searchParams = useSearchParams();
  // `loading` (not `ready`) so a failed permissions read still lets the page load — it then
  // fails closed to whatever the empty grant set allows.
  const { can, loading: permsLoading } = usePermissions();

  // Cosmetic, like every frontend check — each API re-checks its grant (R2).
  const isSupervisor = can("assembly", "approve");
  const isStoreStaff = can("custodian", "view");
  const [isAdmin, setIsAdmin] = useState(false);

  const [loading, setLoading] = useState(true);
  const [loadedOnce, setLoadedOnce] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [myTasks, setMyTasks] = useState<AssemblyTask[]>([]);
  const [allTasks, setAllTasks] = useState<AssemblyTask[]>([]);
  const [mechanics, setMechanics] = useState<Mechanic[]>([]);
  const [serviceAssemblyLogs, setServiceAssemblyLogs] = useState<ServiceAssemblyLogRef[]>([]);
  const [pendingTotal, setPendingTotal] = useState(0);
  const [successMessage, setSuccessMessage] = useState("");

  const mayMine = can("assembly", "edit");
  const loadData = useCallback(async () => {
    setLoading(true);
    setLoadError("");

    // 1. The signed-in person's own tasks, ★ first.
    if (mayMine) {
      const mine = await apiTry<AssemblyData>("/api/assembly/tasks?mine=1");
      if (mine.error) {
        log.error("my tasks load failed", { status: mine.status });
        setLoadError(mine.error);
      } else if (mine.data) {
        setMyTasks(mine.data.tasks || []);
      }
    }

    // 2. Supervisors: every task, the mechanics and the Awaiting count. The Awaiting rows are
    //    loaded by that tab itself, with its filters.
    if (isSupervisor) {
      const all = await apiTry<AssemblyData>("/api/assembly/tasks?only=tasks", { cacheTtlMs: 0 });
      if (all.error) {
        log.error("workshop data load failed", { status: all.status });
        setLoadError(all.error);
      } else if (all.data) {
        setAllTasks(all.data.tasks || []);
        setMechanics(all.data.mechanics || []);
        setServiceAssemblyLogs(all.data.serviceAssemblyLogs || []);
        setPendingTotal(all.data.pendingTotal ?? 0);
        setIsAdmin(Boolean(all.data.isAdmin));
      }
    }

    setLoading(false);
    setLoadedOnce(true);
  }, [isSupervisor, mayMine]);

  // Load once the grants are known: before that everyone looks like a mechanic.
  useEffect(() => {
    if (permsLoading) return;
    (async () => {
      await loadData();
    })();
  }, [loadData, permsLoading]);

  const activeTask = myTasks.find((t) => t.status === "IN_PROGRESS" || t.status === "ON_HOLD") ?? null;

  const allowed: Record<Tab, boolean> = {
    awaiting: isSupervisor,
    assigned: isSupervisor,
    "on-hold": isSupervisor,
    // Hide mechanic "My Work" tab from supervisors unless they have an active task.
    mine: mayMine && (!isSupervisor || activeTask !== null),
    "store-staff": isStoreStaff,
    performance: isAdmin,
    labels: (isSupervisor || isStoreStaff) && can("barcode", "view"),
    "no-assembly": (isSupervisor || isStoreStaff) && can("assembly", "view"),
  };

  // ── Which tab (R1, R2) ────────────────────────────────────────────────────────────────
  const rawRequested = searchParams.get("tab");
  const requested = rawRequested === "tasks" && isSupervisor ? "assigned" : rawRequested;
  const visibleTabs = TAB_ORDER.filter((t) => allowed[t]);
  let tab: Tab | null = null;
  if (!permsLoading) {
    if (isTab(requested) && allowed[requested]) {
      tab = requested;
    } else if (!isSupervisor || loadedOnce) {
      // Only auto-land on assembly/store-staff tabs; never silently drop onto Labels when assembly is forbidden.
      tab =
        isSupervisor && !activeTask
          ? "awaiting"
          : allowed.mine
            ? "mine"
            : allowed["store-staff"]
              ? "store-staff"
              : allowed["no-assembly"]
                ? "no-assembly"
                : null;
    }
  }

  // Correct the address when the tab shown is not the one asked for (none, unknown, forbidden).
  // Other params (productId, warehouseId from the condition page) are kept.
  useEffect(() => {
    if (!tab || requested === tab) return;
    const params = new URLSearchParams(searchParams.toString());
    params.set("tab", tab);
    router.replace(`/assembly?${params.toString()}`, { scroll: false });
  }, [tab, requested, searchParams, router]);

  const selectTab = (next: Tab) => router.replace(`/assembly?tab=${next}`, { scroll: false });

  /** The seeded filters are the user's to change; once they do, the address stops claiming them. */
  const seedProductId = searchParams.get("productId") ?? "";
  const seedWarehouseId = searchParams.get("warehouseId") ?? "";
  const dropSeedParams = () => {
    if (!seedProductId && !seedWarehouseId) return;
    router.replace(`/assembly?tab=${tab ?? "awaiting"}`, { scroll: false });
  };

  const showSuccess = (message: string) => {
    setSuccessMessage(message);
    setTimeout(() => setSuccessMessage(""), 7000);
  };

  const assignedCount = allTasks.filter((t) => t.status === "PENDING" || t.status === "IN_PROGRESS").length;
  const onHoldCount = allTasks.filter((t) => t.status === "ON_HOLD").length;
  const counts: Record<Tab, number | null> = {
    awaiting: pendingTotal,
    assigned: assignedCount,
    "on-hold": onHoldCount,
    mine: myTasks.filter((t) => t.status === "PENDING").length + (activeTask ? 1 : 0),
    "store-staff": null,
    performance: null,
    "no-assembly": null,
    labels: null,
  };

  return (
    <div className="space-y-3 pb-12">
      <WorkbenchHeader
        eyebrow="Workshop"
        title="Assembly & Build Line"
      />

      {/* Tab bar — for anyone with two or more tabs. Scrolls sideways on a phone rather than wrapping. */}
      {visibleTabs.length > 1 && (
        <div className="-mx-1 overflow-x-auto scrollbar-hide px-1">
          <div role="tablist" aria-label="Assembly views" className="inline-flex min-w-max gap-1 rounded-lg border border-slate-200/80 bg-slate-100 p-1">
            {visibleTabs.map((key) => {
              const { label, icon: Icon } = TAB_META[key];
              const selected = tab === key;
              const count = counts[key];
              return (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  onClick={() => selectTab(key)}
                  className={`relative flex min-h-[44px] sm:min-h-[38px] items-center gap-1.5 whitespace-nowrap rounded-md px-3 text-xs font-semibold transition-colors focus-ring cursor-pointer ${
                    selected
                      ? "bg-[#185ad8] text-white shadow-2xs"
                      : "text-[#526178] hover:text-[#18283e]"
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{label}</span>
                  {count !== null && count > 0 && (
                    <span
                      className={`rounded-full px-1.5 py-0.5 text-[10px] font-bold tabular-nums ${
                        selected ? "bg-white/20 text-white" : "bg-slate-200 text-slate-700"
                      }`}
                    >
                      {count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {successMessage && (
        <div className="flex items-center gap-2 rounded-xl bg-emerald-50 p-3.5 text-xs font-semibold text-emerald-800 ring-1 ring-emerald-200">
          <CheckCircle className="h-4 w-4 shrink-0 text-emerald-600" />
          <span>{successMessage}</span>
        </div>
      )}

      {loadError && (tab === "mine" || tab === "assigned" || tab === "on-hold") && (
        <div className="flex items-center justify-between gap-2 rounded-lg border border-red-200 bg-red-50 p-2.5 text-xs text-red-700">
          <span>{loadError}</span>
          <Button size="sm" variant="outline" onClick={() => void loadData()} className="min-h-[36px] text-xs">
            Retry
          </Button>
        </div>
      )}

      {tab === null ? (
        permsLoading || !loadedOnce ? (
          <SkeletonList count={4} type="card" />
        ) : (
          <div className="rounded-xl border border-dashed border-slate-200 bg-white p-6 text-center text-xs text-slate-500">
            You do not have access to any assembly view.
          </div>
        )
      ) : tab === "awaiting" ? (
        <AwaitingTab
          mechanics={mechanics}
          initialProductId={seedProductId}
          initialWarehouseId={seedWarehouseId}
          onFiltersChanged={dropSeedParams}
          onAssigned={(message) => {
            showSuccess(message);
            void loadData();
          }}
        />
      ) : tab === "assigned" || tab === "on-hold" ? (
        <TasksTab
          mode={tab}
          tasks={allTasks}
          mechanics={mechanics}
          serviceAssemblyLogs={serviceAssemblyLogs}
          loading={loading}
          onChanged={() => void loadData()}
        />
      ) : tab === "mine" ? (
        <MyQueueTab tasks={myTasks} loading={loading} onChanged={() => void loadData()} onSuccess={showSuccess} />
      ) : tab === "store-staff" ? (
        <StoreStaffTab onChanged={() => void loadData()} onSuccess={showSuccess} />
      ) : tab === "performance" ? (
        <AdminPerformanceTab />
      ) : tab === "no-assembly" ? (
        <NoAssemblyTab initialProductId={seedProductId} initialWarehouseId={seedWarehouseId} onFiltersChanged={dropSeedParams} />
      ) : (
        <LabelsTab />
      )}
    </div>
  );
}

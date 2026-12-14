"use client";

import { useState, useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { useSession } from "next-auth/react";
import { Loader2, QrCode, UserCheck } from "lucide-react";
import { ActionConfirmation } from "@/components/ui/action-confirmation";
import { WorkbenchHeader } from "@/components/ui/workbench";
import { LocationIconBox } from "@/components/ui/location-badge";
import { useStores } from "@/hooks/use-sites";
import { usePermissions } from "@/lib/use-permissions";
import { apiTry } from "@/lib/api-client";
import { createLogger } from "@/lib/logger";

const log = createLogger("stock-audit:new");

interface Bin {
  id: string;
  code: string;
  name: string;
  floor: string | null;
  zone: string | null;
  nonAssemblable?: boolean;
  warehouse: { id: string; name: string; kind: "FLOOR" | "GODOWN" };
  _count: { products: number; binStocks?: number; units?: number; homeBinRules?: number };
  unitCounts?: { total: number; assembled: number; unassembled: number };
}

interface User {
  id: string;
  name: string;
  role: { id: string; key: string; name: string } | null;
}

export default function NewStockAuditPage() {
  const { stores, loading: storesLoading } = useStores();
  const { canApprove, loading: permissionsLoading } = usePermissions();
  const canAssignOthers = canApprove("stock_audit");
  const router = useRouter();
  const { data: session } = useSession();
  const currentUser = session?.user as { userId?: string; name?: string } | undefined;
  const autoStartedRef = useRef(false);

  const [storeId, setStoreId] = useState("");
  const [warehouseId, setWarehouseId] = useState("");
  const [notes, setNotes] = useState("");
  const [assignMode, setAssignMode] = useState<"self" | "team">("self");
  const [assignedTo, setAssignedTo] = useState("");

  const [bins, setBins] = useState<Bin[]>([]);
  const [binsLoading, setBinsLoading] = useState(true);
  const [binsLoadError, setBinsLoadError] = useState("");
  const [users, setUsers] = useState<User[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [confirmation, setConfirmation] = useState<{
    type: "success" | "warning" | "error" | "info";
    title: string;
    referenceId: string;
    items?: Array<{ label: string; value: string }>;
    redirectTo?: string;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const binsRes = await apiTry<Bin[]>("/api/bins");
      if (cancelled) return;
      if (binsRes.error) {
        log.warn("bins load failed", { message: binsRes.error });
        setBinsLoadError(binsRes.error);
      } else {
        setBinsLoadError("");
        setBins(binsRes.data ?? []);
      }
      setBinsLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!canAssignOthers || assignMode !== "team" || users.length > 0) return;
    let cancelled = false;
    (async () => {
      const usersRes = await apiTry<User[]>("/api/users");
      if (cancelled) return;
      if (usersRes.error) {
        log.warn("users load skipped", { message: usersRes.error });
      } else {
        setUsers(usersRes.data ?? []);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [canAssignOthers, assignMode, users.length]);

  const effectiveStoreId = storeId || (stores.length === 1 ? stores[0].id : "");
  const selectedStore = stores.find((s) => s.id === effectiveStoreId) ?? null;
  const effectiveWarehouseId =
    warehouseId || (selectedStore?.warehouses.length === 1 ? selectedStore.warehouses[0].id : "");
  const selectedWarehouse = selectedStore?.warehouses.find((w) => w.id === effectiveWarehouseId) ?? null;

  const warehouseBins = bins
    .filter((b) => b.warehouse?.id === effectiveWarehouseId)
    .sort((a, b) => a.code.localeCompare(b.code));

  // Staff-level users (without `stock_audit.approve`) never see the manager assignment screen:
  // auto-start/join their assigned location's audit and open Step 1: Scan Bin directly.
  useEffect(() => {
    if (permissionsLoading || canAssignOthers) return;
    if (storesLoading || binsLoading) return;
    if (!effectiveStoreId || !effectiveWarehouseId || warehouseBins.length === 0) return;
    if (autoStartedRef.current) return;
    autoStartedRef.current = true;

    let cancelled = false;
    (async () => {
      const { data, error: err } = await apiTry<{ id: string }>("/api/stock-counts", {
        method: "POST",
        json: {
          storeId: effectiveStoreId,
          warehouseId: effectiveWarehouseId,
          selfCount: true,
        },
      });
      if (cancelled) return;
      if (err || !data) {
        autoStartedRef.current = false;
        setError(err || "Failed to start stock audit");
        return;
      }
      router.replace(`/stock-audit/${data.id}`);
    })();
    return () => {
      cancelled = true;
    };
  }, [
    permissionsLoading,
    canAssignOthers,
    storesLoading,
    binsLoading,
    effectiveStoreId,
    effectiveWarehouseId,
    warehouseBins.length,
    router,
  ]);

  const selectStore = (id: string) => {
    setStoreId(id);
    setWarehouseId("");
    setError("");
  };

  const selectWarehouse = (id: string) => {
    setWarehouseId(id);
    setError("");
  };

  const handleSubmit = async () => {
    if (!effectiveStoreId) {
      setError("Choose a store");
      return;
    }
    if (!effectiveWarehouseId) {
      setError("Choose a warehouse");
      return;
    }
    if (warehouseBins.length === 0) {
      setError("This warehouse has no active bins yet. Add bins on /bins first.");
      return;
    }
    const isSelf = !canAssignOthers || assignMode === "self";
    const targetAssignee = isSelf ? currentUser?.userId : assignedTo;
    if (!isSelf && !targetAssignee) {
      setError("Select who will scan this audit");
      return;
    }

    setSubmitting(true);
    setError("");

    const { data, error: err, status } = await apiTry<{
      id: string;
      countNo?: string;
      totalBins?: number;
    }>("/api/stock-counts", {
      method: "POST",
      json: {
        notes: isSelf && !canAssignOthers ? undefined : notes.trim() || undefined,
        storeId: effectiveStoreId,
        warehouseId: effectiveWarehouseId,
        ...(targetAssignee ? { assignedToId: targetAssignee } : {}),
        selfCount: isSelf,
      },
    });
    setSubmitting(false);

    if (err || !data) {
      log.error("stock count create failed", { status, storeId: effectiveStoreId, warehouseId: effectiveWarehouseId });
      setError(err || "Failed to create stock audit");
      return;
    }

    // If counting self right now on phone PWA, replace history so Back returns cleanly to /stock-audit!
    if (isSelf) {
      router.replace(`/stock-audit/${data.id}`);
      return;
    }

    const assignedUser = users.find((u) => u.id === targetAssignee);
    setConfirmation({
      type: "success",
      title: "Whole-Warehouse Audit Created",
      referenceId: data.countNo || data.id,
      items: [
        { label: "Warehouse", value: `${selectedWarehouse?.name ?? "—"} (${warehouseBins.length} Bins)` },
        { label: "Assigned To", value: assignedUser?.name || "—" },
      ],
      redirectTo: `/stock-audit/${data.id}`,
    });
  };

  const isStoreFloor = selectedWarehouse?.kind === "FLOOR";
  const siteNoun = isStoreFloor ? "store" : "warehouse";

  const missing: string[] = [];
  if (!effectiveStoreId) missing.push("store");
  if (!effectiveWarehouseId) missing.push("location");
  else if (!binsLoading && warehouseBins.length === 0) missing.push(`active bins in ${siteNoun}`);
  if (canAssignOthers && assignMode === "team" && !assignedTo) missing.push("team member");

  // While staff-level auto-start is launching into Step 1: Scan Bin, show a clean direct loader
  // instead of flashing the manager assignment screen.
  if (
    !error &&
    !binsLoadError &&
    (permissionsLoading ||
      (!canAssignOthers &&
        (storesLoading ||
          binsLoading ||
          (Boolean(effectiveStoreId) && Boolean(effectiveWarehouseId) && warehouseBins.length > 0))))
  ) {
    return (
      <div className="py-16 flex flex-col items-center justify-center gap-3 text-center">
        <Loader2 className="h-6 w-6 animate-spin text-[#185ad8]" aria-hidden="true" />
        <p className="text-sm font-semibold text-slate-800">Opening Bin Scanner…</p>
      </div>
    );
  }

  return (
    <div className="space-y-4 pb-12">
      <WorkbenchHeader
        title={
          selectedWarehouse
            ? `Start ${isStoreFloor ? "Store" : "Warehouse"} Audit`
            : "Start Stock Audit"
        }
        backHref="/stock-audit"
        backLabel="Back to audits"
      />

      <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-4">
        {/* 1. Store (only shown when user has access to multiple stores) */}
        {storesLoading && stores.length === 0 ? (
          <div className="flex items-center justify-center gap-2 py-3 text-xs text-slate-400">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Loading site…
          </div>
        ) : stores.length > 1 ? (
          <div>
            <label className="block text-xs font-bold uppercase tracking-[0.04em] text-slate-600 mb-2">
              1 · Store *
            </label>
            <div className="grid grid-cols-2 gap-2">
              {stores.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => selectStore(s.id)}
                  className={`min-h-[46px] rounded-lg text-sm font-semibold border transition-colors focus-ring cursor-pointer ${
                    effectiveStoreId === s.id
                      ? "bg-[#185ad8] text-white border-[#185ad8]"
                      : "bg-white text-slate-700 border-slate-200 hover:bg-slate-50"
                  }`}
                >
                  {s.name}
                </button>
              ))}
            </div>
          </div>
        ) : null}

        {/* 2. Warehouse (only shown when store has multiple warehouses) */}
        {selectedStore && selectedStore.warehouses.length > 1 && (
          <div>
            <label className="block text-xs font-bold uppercase tracking-[0.04em] text-slate-600 mb-2">
              Warehouse *
            </label>
            <div className="grid grid-cols-2 gap-2">
              {selectedStore.warehouses.map((w) => {
                const isSelected = effectiveWarehouseId === w.id;
                return (
                  <button
                    key={w.id}
                    type="button"
                    onClick={() => selectWarehouse(w.id)}
                    className={`min-h-[60px] rounded-lg px-2.5 py-2 text-sm font-semibold border transition-colors focus-ring flex items-center justify-center gap-2 cursor-pointer ${
                      isSelected
                        ? "bg-[#185ad8] text-white border-[#185ad8]"
                        : "bg-white text-slate-700 border-slate-200 hover:bg-slate-50"
                    }`}
                  >
                    <LocationIconBox kind={w.kind} size="sm" />
                    <div className="min-w-0 text-left">
                      <span className="block leading-tight truncate">{w.name}</span>
                      <span
                        className={`text-[10px] font-semibold uppercase ${
                          isSelected
                            ? "text-blue-100"
                            : w.kind === "FLOOR"
                              ? "text-[#185ad8]"
                              : "text-amber-700"
                        }`}
                      >
                        {w.kind === "FLOOR" ? "Showroom" : "Warehouse"}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {!binsLoading && binsLoadError ? (
          <p className="text-xs font-semibold text-red-700">
            Could not load bins: {binsLoadError}
          </p>
        ) : !binsLoading && selectedWarehouse && warehouseBins.length === 0 ? (
          <p className="text-xs font-semibold text-red-700">
            No active bins exist in {selectedWarehouse.name}. Create bins on /bins first.
          </p>
        ) : !binsLoading && selectedWarehouse ? (
          <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 flex items-center justify-between text-xs">
            <span className="font-semibold text-slate-800">{selectedWarehouse.name}</span>
            <span className="font-semibold text-[#185ad8]">{warehouseBins.length} active bins ready</span>
          </div>
        ) : null}

        {/* Lead & Parallel Scanning (Manager / Admin level only) */}
        {canAssignOthers && (
        <div className="space-y-3">
          <div>
            <label className="block text-xs font-bold uppercase tracking-[0.04em] text-slate-600 mb-2">
              Audit Lead *
            </label>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setAssignMode("self")}
                className={`min-h-[46px] rounded-lg px-3 text-xs font-semibold border flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
                  assignMode === "self"
                    ? "bg-slate-900 text-white border-slate-900"
                    : "bg-white text-slate-700 border-slate-200 hover:bg-slate-50"
                }`}
              >
                <QrCode className="h-4 w-4" aria-hidden="true" />
                <span>Count Myself Now</span>
              </button>
              <button
                type="button"
                onClick={() => setAssignMode("team")}
                className={`min-h-[46px] rounded-lg px-3 text-xs font-semibold border flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
                  assignMode === "team"
                    ? "bg-slate-900 text-white border-slate-900"
                    : "bg-white text-slate-700 border-slate-200 hover:bg-slate-50"
                }`}
              >
                <UserCheck className="h-4 w-4" aria-hidden="true" />
                <span>Assign Team Lead</span>
              </button>
            </div>
            <p className="text-[11px] text-slate-500 mt-1.5">
              2 or more {siteNoun} staff can scan different bins at the same time in parallel.
            </p>
          </div>

          {assignMode === "team" && (
            <div>
              <label htmlFor="audit-assignee" className="block text-xs font-semibold text-slate-700 mb-1">
                Team Member *
              </label>
              <select
                id="audit-assignee"
                value={assignedTo}
                onChange={(e) => setAssignedTo(e.target.value)}
                className="w-full min-h-[44px] rounded-lg border border-slate-300 px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-slate-900"
              >
                <option value="">Select a team member…</option>
                {users
                  .filter((u) => u.id !== currentUser?.userId)
                  .map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.name} ({u.role?.name ?? "No role"})
                    </option>
                  ))}
              </select>
            </div>
          )}

          <div>
            <label htmlFor="audit-notes" className="block text-xs font-semibold text-slate-700 mb-1">
              Notes (Optional)
            </label>
            <textarea
              id="audit-notes"
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-900 min-h-[68px]"
              placeholder="Any instructions for the team…"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
            />
          </div>
        </div>
        )}

        {error && (
          <div role="alert" className="bg-red-50 border border-red-200 rounded-lg p-3">
            <p className="text-sm text-red-700">{error}</p>
          </div>
        )}

        <button
          type="button"
          onClick={() => void handleSubmit()}
          disabled={missing.length > 0 || submitting}
          className="w-full min-h-[48px] bg-[#185ad8] hover:bg-[#1047b3] text-white rounded-xl text-sm font-semibold disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer transition-colors focus-ring flex items-center justify-center gap-2"
        >
          {submitting ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              <span>Starting Audit…</span>
            </>
          ) : !canAssignOthers || assignMode === "self" ? (
            <>
              <QrCode className="h-4 w-4" aria-hidden="true" />
              <span>Start Audit &amp; Open Bin Scanner →</span>
            </>
          ) : (
            <span>Create &amp; Assign Whole-Warehouse Audit</span>
          )}
        </button>

        {missing.length > 0 && !submitting && (
          <p className="text-xs text-slate-500 text-center">Choose {missing.join(", ")} to enable.</p>
        )}
      </div>

      <ActionConfirmation
        open={!!confirmation}
        onClose={() => {
          const redirectTo = confirmation?.redirectTo;
          setConfirmation(null);
          if (redirectTo) router.replace(redirectTo);
        }}
        type={confirmation?.type || "success"}
        title={confirmation?.title || ""}
        referenceId={confirmation?.referenceId || ""}
        items={confirmation?.items}
      />
    </div>
  );
}

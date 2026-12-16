"use client";

import { Suspense, useState, useEffect, useMemo } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  ArrowLeft,
  ArrowRight,
  Search,
  Plus,
  Minus,
  X,
  Loader2,
  CheckCircle2,
} from "lucide-react";
import { ActionConfirmation } from "@/components/ui/action-confirmation";
import { SkeletonList } from "@/components/ui/skeleton";
import {
  LocationIconBox,
  LocationPicker,
  isShowroomLocation,
  locationKindLabel,
} from "@/components/ui/location-badge";
import { InlineBarcodeInput } from "@/components/scanner/inline-barcode-input";
import { apiTry } from "@/lib/api-client";
import { createLogger } from "@/lib/logger";

const log = createLogger("transfers:new");

type TransferMode = "send" | "assign" | "bring";

interface WarehouseOption {
  id: string;
  name: string;
  kind: "FLOOR" | "GODOWN" | string;
}

interface SenderStaffOption {
  id: string;
  name: string;
  warehouseId: string | null;
  warehouseIds: string[];
  roleLabel: string;
}

interface WorkspaceAvailableUnit {
  id: string;
  unitCode: string;
  productId: string;
  productName: string;
  productSku: string;
  binCode: string | null;
}

interface WorkspaceInit {
  pinnedWarehouseId: string | null;
  activeWarehouse: WarehouseOption | null;
  warehouses: WarehouseOption[];
  permissions?: { canApprove: boolean; canEdit: boolean; canCreate: boolean };
  senderStaff?: SenderStaffOption[];
  availableSourceUnits?: WorkspaceAvailableUnit[];
  availableSourceUnitsTotal?: number;
  availableSourceUnitsHasMore?: boolean;
}

interface SourceUnitsPageResponse {
  units: WorkspaceAvailableUnit[];
  total: number;
  hasMore: boolean;
  offset: number;
  limit: number;
}

interface ProductHit {
  id: string;
  name: string;
  sku: string;
  currentStock: number;
}

interface TransferLine {
  product: ProductHit;
  quantity: number;
}

interface DirectSendResponse {
  id: string;
  orderNo: string;
  fromName: string;
  toName: string;
  totalSent: number;
  unitsDispatched: number;
}

interface CreateTransferResponse {
  id: string;
  orderNo: string;
  fromName: string;
  toName: string;
  units: number;
  assignedToName?: string | null;
}

interface ReceiptState {
  title: string;
  referenceId: string;
  items: Array<{ label: string; value: string }>;
  details: string;
}

function getFilteredSenderStaff(
  staff: SenderStaffOption[],
  fromWhId: string
): SenderStaffOption[] {
  const atSource = (s: SenderStaffOption) =>
    s.warehouseIds?.includes(fromWhId) || s.warehouseId === fromWhId;
  const matching = staff.filter(
    (s) => atSource(s) || (s.warehouseIds?.length ?? 0) === 0
  );
  return [...matching].sort((a, b) => {
    const aPinned = atSource(a) ? 0 : 1;
    const bPinned = atSource(b) ? 0 : 1;
    if (aPinned !== bPinned) return aPinned - bPinned;
    return a.name.localeCompare(b.name);
  });
}

function getDefaultAssignee(
  staff: SenderStaffOption[],
  fromWhId: string
): string {
  const pinnedAtSource = staff.filter(
    (s) => s.warehouseIds?.includes(fromWhId) || s.warehouseId === fromWhId
  );
  return pinnedAtSource.length === 1 ? pinnedAtSource[0].id : "";
}

function NewStockTransferInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const modeParam = searchParams.get("mode");

  const [init, setInit] = useState<WorkspaceInit | null>(null);
  const [loadingInit, setLoadingInit] = useState(true);
  const [mode, setMode] = useState<TransferMode>("send");

  // Mode 1: Scan & Send state
  const [sendFromId, setSendFromId] = useState("");
  const [sendToId, setSendToId] = useState("");
  const [sourceUnits, setSourceUnits] = useState<WorkspaceAvailableUnit[]>([]);
  const [sourceUnitsTotal, setSourceUnitsTotal] = useState(0);
  const [sourceUnitsHasMore, setSourceUnitsHasMore] = useState(false);
  const [sourceUnitsWhId, setSourceUnitsWhId] = useState("");
  const [sourceUnitsQuery, setSourceUnitsQuery] = useState("");
  const [loadingUnits, setLoadingUnits] = useState(false);
  const [loadingMoreUnits, setLoadingMoreUnits] = useState(false);
  const [scanningLookup, setScanningLookup] = useState(false);
  const [scannedUnits, setScannedUnits] = useState<WorkspaceAvailableUnit[]>([]);
  const [unitFilter, setUnitFilter] = useState("");

  // Mode 2: Assign Transfer state (Managers)
  const [assignFromId, setAssignFromId] = useState("");
  const [assignToId, setAssignToId] = useState("");
  const [assignPersonId, setAssignPersonId] = useState("");

  // Mode 3: Bring From state
  const [bringToId, setBringToId] = useState("");
  const [bringFromId, setBringFromId] = useState("");
  const [bringPersonId, setBringPersonId] = useState("");

  // Shared product picker state for Mode 2 & Mode 3
  const [search, setSearch] = useState("");
  const [results, setResults] = useState<ProductHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [lines, setLines] = useState<TransferLine[]>([]);
  const [availability, setAvailability] = useState<Record<string, number>>({});

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [receipt, setReceipt] = useState<ReceiptState | null>(null);

  async function fetchSourceUnitsPage(
    warehouseId: string,
    query: string,
    offset: number,
    append: boolean
  ) {
    if (!warehouseId) return;
    if (append) {
      setLoadingMoreUnits(true);
    } else {
      setLoadingUnits(true);
    }
    const res = await apiTry<SourceUnitsPageResponse>("/api/transfer-orders/workspace", {
      method: "POST",
      json: {
        action: "source-units",
        warehouseId,
        query: query.trim() || undefined,
        offset,
        limit: 24,
      },
    });
    if (res.data) {
      setSourceUnits((prev) => {
        if (!append) return res.data!.units;
        const seen = new Set(prev.map((u) => u.id));
        return [...prev, ...res.data!.units.filter((u) => !seen.has(u.id))];
      });
      setSourceUnitsTotal(res.data.total);
      setSourceUnitsHasMore(res.data.hasMore);
      setSourceUnitsWhId(warehouseId);
      setSourceUnitsQuery(query.trim());
    } else if (res.error) {
      log.warn("failed to load source units", { warehouseId, error: res.error });
    }
    if (append) {
      setLoadingMoreUnits(false);
    } else {
      setLoadingUnits(false);
    }
  }

  async function reloadSourceUnits(warehouseId: string, query = "") {
    await fetchSourceUnitsPage(warehouseId, query, 0, false);
  }

  // 1. Load workspace context, warehouses, staff, and initial available units
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const res = await apiTry<WorkspaceInit>("/api/transfer-orders/workspace");
      if (cancelled) return;
      if (res.data) {
        const d = res.data;
        setInit(d);

        const canAssign = Boolean(d.permissions?.canApprove);
        let initialMode: TransferMode = "send";
        if (modeParam === "send") {
          initialMode = "send";
        } else if (modeParam === "assign") {
          initialMode = canAssign ? "assign" : "send";
        } else if (modeParam === "bring") {
          initialMode = "bring";
        } else if (canAssign && !d.pinnedWarehouseId) {
          initialMode = "assign";
        }
        setMode(initialMode);

        const activeId =
          d.pinnedWarehouseId ?? d.activeWarehouse?.id ?? d.warehouses[0]?.id ?? "";

        // Initialize Scan & Send locations
        setSendFromId(activeId);
        const firstSendTo = d.warehouses.find((w) => w.id !== activeId)?.id ?? "";
        setSendToId(firstSendTo);
        setSourceUnits(d.availableSourceUnits ?? []);
        setSourceUnitsTotal(
          d.availableSourceUnitsTotal ?? (d.availableSourceUnits?.length ?? 0)
        );
        setSourceUnitsHasMore(Boolean(d.availableSourceUnitsHasMore));
        setSourceUnitsWhId(d.activeWarehouse?.id ?? activeId);
        setSourceUnitsQuery("");

        // Initialize Assign Transfer locations (locked to pinnedWarehouseId when pinned; otherwise prefer GODOWN)
        const godownWh = d.warehouses.find(
          (w) => String(w.kind).toUpperCase() === "GODOWN"
        );
        const defaultAssignFrom = d.pinnedWarehouseId ?? godownWh?.id ?? activeId;
        const defaultAssignTo =
          d.warehouses.find((w) => w.id !== defaultAssignFrom)?.id ?? "";
        setAssignFromId(defaultAssignFrom);
        setAssignToId(defaultAssignTo);
        setAssignPersonId(
          getDefaultAssignee(d.senderStaff ?? [], defaultAssignFrom)
        );

        // Initialize Bring From locations
        setBringToId(activeId);
        const defaultBringFrom =
          d.warehouses.find(
            (w) =>
              w.id !== activeId && String(w.kind).toUpperCase() === "GODOWN"
          )?.id ??
          d.warehouses.find((w) => w.id !== activeId)?.id ??
          "";
        setBringFromId(defaultBringFrom);
        setBringPersonId("");
      } else if (res.error) {
        setError(res.error);
      }
      setLoadingInit(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [modeParam]);

  // 2. Debounced product search (for Assign Transfer & Bring From)
  useEffect(() => {
    if (search.trim().length < 1) return;
    const timer = setTimeout(async () => {
      setSearching(true);
      const res = await apiTry<ProductHit[]>(
        `/api/products?search=${encodeURIComponent(search.trim())}&limit=10`
      );
      if (res.error) log.warn("product search failed", { error: res.error });
      setResults(res.data ?? []);
      setSearching(false);
    }, 250);
    return () => clearTimeout(timer);
  }, [search]);

  const warehouses = useMemo(() => init?.warehouses ?? [], [init?.warehouses]);
  const senderStaff = useMemo(() => init?.senderStaff ?? [], [init?.senderStaff]);
  const canAssign = Boolean(init?.permissions?.canApprove);
  const hasMultiLocationAccess = Boolean(
    init && !init.pinnedWarehouseId && warehouses.length > 1
  );

  // Effective locations for Mode 1 (Scan & Send)
  const effectiveSendFromId = init?.pinnedWarehouseId ?? sendFromId;
  const sendToOptions = warehouses.filter((w) => w.id !== effectiveSendFromId);
  const effectiveSendToId = sendToOptions.some((w) => w.id === sendToId)
    ? sendToId
    : sendToOptions[0]?.id ?? "";
  const selectedSendFromWh =
    warehouses.find((w) => w.id === effectiveSendFromId) ?? null;
  const selectedSendToWh =
    sendToOptions.find((w) => w.id === effectiveSendToId) ?? null;

  // Effective locations for Mode 2 (Assign Transfer) — locked to pinnedWarehouseId when user only has access to 1 location
  const effectiveAssignFromId =
    init?.pinnedWarehouseId ??
    (warehouses.some((w) => w.id === assignFromId)
      ? assignFromId
      : warehouses[0]?.id ?? "");
  const assignToOptions = warehouses.filter((w) => w.id !== effectiveAssignFromId);
  const effectiveAssignToId = assignToOptions.some((w) => w.id === assignToId)
    ? assignToId
    : assignToOptions[0]?.id ?? "";
  const selectedAssignFromWh =
    warehouses.find((w) => w.id === effectiveAssignFromId) ?? null;
  const assignStaffOptions = useMemo(
    () => getFilteredSenderStaff(senderStaff, effectiveAssignFromId),
    [senderStaff, effectiveAssignFromId]
  );

  // Effective locations for Mode 3 (Bring From)
  const effectiveBringToId = init?.pinnedWarehouseId ?? bringToId;
  const bringFromOptions = warehouses.filter((w) => w.id !== effectiveBringToId);
  const effectiveBringFromId = bringFromOptions.some((w) => w.id === bringFromId)
    ? bringFromId
    : bringFromOptions[0]?.id ?? "";
  const selectedBringFromWh =
    bringFromOptions.find((w) => w.id === effectiveBringFromId) ?? null;
  const bringStaffOptions = useMemo(
    () => getFilteredSenderStaff(senderStaff, effectiveBringFromId),
    [senderStaff, effectiveBringFromId]
  );

  // 3. Fetch live source-warehouse availability whenever source warehouse or product list changes
  const activeProductSourceId =
    mode === "assign"
      ? effectiveAssignFromId
      : mode === "bring"
        ? effectiveBringFromId
        : "";
  const productKey = lines.map((l) => l.product.id).join(",");

  useEffect(() => {
    if (!activeProductSourceId || lines.length === 0) return;
    let cancelled = false;
    (async () => {
      const productIds = lines.map((l) => l.product.id);
      const res = await apiTry<Record<string, number>>(
        "/api/transfer-orders/workspace",
        {
          method: "POST",
          json: {
            action: "availability",
            fromWarehouseId: activeProductSourceId,
            productIds,
          },
        }
      );
      if (!cancelled && res.data) {
        setAvailability(res.data);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeProductSourceId, productKey]);

  // Debounced live backend search inside Mode 1 (supports newly assembled units & full warehouse inventory)
  useEffect(() => {
    if (loadingInit || mode !== "send" || !effectiveSendFromId) return;
    const trimmed = unitFilter.trim();
    if (sourceUnitsWhId === effectiveSendFromId && sourceUnitsQuery === trimmed) {
      return;
    }
    const timer = setTimeout(() => {
      void fetchSourceUnitsPage(effectiveSendFromId, unitFilter, 0, false);
    }, trimmed ? 220 : 0);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unitFilter, effectiveSendFromId, mode, loadingInit]);

  function handleModeChange(nextMode: TransferMode) {
    setMode(nextMode);
    setError("");
    if (
      nextMode === "send" &&
      effectiveSendFromId &&
      sourceUnitsWhId !== effectiveSendFromId
    ) {
      void reloadSourceUnits(effectiveSendFromId, unitFilter);
    }
  }

  const scannedCodes = useMemo(
    () => scannedUnits.map((u) => u.unitCode),
    [scannedUnits]
  );

  const unscannedAvailableUnits = useMemo(() => {
    const scannedIds = new Set(scannedUnits.map((u) => u.id));
    return sourceUnits.filter((u) => !scannedIds.has(u.id));
  }, [sourceUnits, scannedUnits]);

  async function handleDirectScan(raw: string): Promise<boolean> {
    setError("");
    let clean = raw.trim();
    if (clean.toUpperCase().startsWith("UNIT:")) {
      clean = clean.slice(5).trim();
    }
    if (!clean) return false;
    if (!effectiveSendFromId) {
      setError("Choose which location you are sending stock from.");
      return false;
    }

    if (scannedUnits.some((u) => u.unitCode.toUpperCase() === clean.toUpperCase())) {
      setError(`Cycle ${clean} is already added.`);
      return false;
    }

    setScanningLookup(true);
    const res = await apiTry<{ ok: boolean; unit: WorkspaceAvailableUnit }>(
      "/api/transfer-orders/workspace",
      {
        method: "POST",
        json: {
          action: "lookup-unit",
          warehouseId: effectiveSendFromId,
          barcode: clean,
        },
      }
    );
    setScanningLookup(false);

    if (res.error || !res.data?.unit) {
      setError(
        res.error ??
          `Cycle ${clean} is not available in ${selectedSendFromWh?.name ?? "this location"}.`
      );
      return false;
    }

    const verifiedUnit = res.data.unit;
    if (scannedUnits.some((u) => u.id === verifiedUnit.id)) {
      setError(`Cycle ${verifiedUnit.unitCode} is already added.`);
      return false;
    }

    setScannedUnits((prev) => [...prev, verifiedUnit]);
    return true;
  }

  function addProduct(product: ProductHit) {
    setLines((prev) => {
      const existing = prev.find((l) => l.product.id === product.id);
      if (existing) {
        return prev.map((l) =>
          l.product.id === product.id
            ? { ...l, quantity: l.quantity + 1 }
            : l
        );
      }
      return [...prev, { product, quantity: 1 }];
    });
    setSearch("");
    setResults([]);
  }

  function changeQty(productId: string, delta: number) {
    setLines((prev) =>
      prev.map((l) =>
        l.product.id === productId
          ? { ...l, quantity: Math.max(1, Math.min(999, l.quantity + delta)) }
          : l
      )
    );
  }

  function removeLine(productId: string) {
    setLines((prev) => prev.filter((l) => l.product.id !== productId));
  }

  async function submitDirectSend() {
    if (
      submitting ||
      scannedCodes.length === 0 ||
      !effectiveSendFromId ||
      !effectiveSendToId
    ) {
      return;
    }
    setSubmitting(true);
    setError("");

    const res = await apiTry<DirectSendResponse>(
      "/api/transfer-orders/direct-send",
      {
        method: "POST",
        json: {
          fromWarehouseId: effectiveSendFromId,
          toWarehouseId: effectiveSendToId,
          unitCodes: scannedCodes,
        },
      }
    );
    setSubmitting(false);

    if (res.error || !res.data) {
      setError(res.error ?? "Could not send stock");
      return;
    }

    log.info("direct stock sent", { orderNo: res.data.orderNo });
    setReceipt({
      title: "Stock Sent",
      referenceId: res.data.orderNo,
      items: [
        { label: "From", value: res.data.fromName },
        { label: "Sent To", value: res.data.toName },
        { label: "Sent", value: `${res.data.totalSent} unit(s)` },
      ],
      details: `${res.data.toName} can now scan and receive these cycles in their Receive tab.`,
    });
  }

  async function submitAssignOrBring() {
    const isAssign = mode === "assign";
    const fromId = isAssign ? effectiveAssignFromId : effectiveBringFromId;
    const toId = isAssign ? effectiveAssignToId : effectiveBringToId;
    const personId = isAssign ? assignPersonId : bringPersonId;

    if (submitting || !fromId || !toId || lines.length === 0) return;

    setSubmitting(true);
    setError("");

    const res = await apiTry<CreateTransferResponse>(
      "/api/transfer-orders/request",
      {
        method: "POST",
        json: {
          fromWarehouseId: fromId,
          toWarehouseId: toId,
          assignedToId: personId || null,
          items: lines.map((l) => ({
            productId: l.product.id,
            quantity: l.quantity,
          })),
        },
      }
    );
    setSubmitting(false);

    if (res.error || !res.data) {
      setError(res.error ?? "Could not create stock transfer");
      return;
    }

    const staffMatch = senderStaff.find((s) => s.id === personId);
    const assignedLabel =
      res.data.assignedToName ||
      staffMatch?.name ||
      `Anyone at ${res.data.fromName}`;

    log.info("stock transfer created", {
      orderNo: res.data.orderNo,
      mode,
    });

    if (isAssign) {
      setReceipt({
        title: "Stock Transfer Assigned",
        referenceId: res.data.orderNo,
        items: [
          { label: "From", value: res.data.fromName },
          { label: "Send To", value: res.data.toName },
          { label: "Assigned To", value: assignedLabel },
          { label: "Quantity", value: `${res.data.units} unit(s)` },
        ],
        details:
          "Assigned person has been notified to scan and send from the Send tab.",
      });
    } else {
      setReceipt({
        title: "Stock Transfer Created",
        referenceId: res.data.orderNo,
        items: [
          { label: "Bring From", value: res.data.fromName },
          { label: "Destination", value: res.data.toName },
          { label: "Notified", value: assignedLabel },
          { label: "Quantity", value: `${res.data.units} unit(s)` },
        ],
        details: `${res.data.fromName} can now scan and send these items from their Send tab.`,
      });
    }
  }

  if (loadingInit) {
    return (
      <div className="max-w-xl mx-auto py-3">
        <SkeletonList count={3} type="card" />
      </div>
    );
  }

  const visibleResults = search.trim().length >= 1 ? results : [];
  const totalProductUnits = lines.reduce((s, l) => s + l.quantity, 0);
  const activeFromWh =
    mode === "assign" ? selectedAssignFromWh : selectedBringFromWh;

  const canSubmitSend = Boolean(
    effectiveSendFromId &&
      effectiveSendToId &&
      scannedCodes.length > 0 &&
      !submitting
  );
  const canSubmitAssign = Boolean(
    effectiveAssignFromId &&
      effectiveAssignToId &&
      lines.length > 0 &&
      !submitting
  );
  const canSubmitBring = Boolean(
    effectiveBringFromId &&
      effectiveBringToId &&
      lines.length > 0 &&
      !submitting
  );

  return (
    <div className="max-w-xl mx-auto space-y-5 pb-40">
      {/* Top Bar */}
      <div className="flex items-center gap-3">
        <Link
          href="/transfers"
          aria-label="Back to Stock Transfer"
          className="h-10 w-10 -ml-2 rounded-lg inline-flex items-center justify-center text-slate-700 hover:bg-slate-100"
        >
          <ArrowLeft className="h-5 w-5" aria-hidden="true" />
        </Link>
        <h1 className="text-lg font-semibold tracking-tight text-slate-900">
          Stock Transfer
        </h1>
      </div>

      {/* Mode Segmented Control Pills */}
      <div
        role="tablist"
        aria-label="Stock transfer mode"
        className={`grid ${
          canAssign ? "grid-cols-3" : "grid-cols-2"
        } gap-1 rounded-xl border border-slate-200 bg-[#F1F5F9] p-1`}
      >
        <button
          type="button"
          role="tab"
          aria-selected={mode === "send"}
          onClick={() => handleModeChange("send")}
          className={`relative min-h-[44px] rounded-lg px-2 text-xs font-medium inline-flex items-center justify-center transition-colors cursor-pointer ${
            mode === "send"
              ? "bg-white text-slate-900 font-semibold border border-slate-200/80 after:content-[''] after:absolute after:inset-x-3 after:bottom-0 after:border-b-2 after:border-slate-900"
              : "text-slate-600 hover:text-slate-900"
          }`}
        >
          Scan &amp; Send
        </button>

        {canAssign && (
          <button
            type="button"
            role="tab"
            aria-selected={mode === "assign"}
            onClick={() => handleModeChange("assign")}
            className={`relative min-h-[44px] rounded-lg px-2 text-xs font-medium inline-flex items-center justify-center transition-colors cursor-pointer ${
              mode === "assign"
                ? "bg-white text-slate-900 font-semibold border border-slate-200/80 after:content-[''] after:absolute after:inset-x-3 after:bottom-0 after:border-b-2 after:border-slate-900"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            Assign Transfer
          </button>
        )}

        <button
          type="button"
          role="tab"
          aria-selected={mode === "bring"}
          onClick={() => handleModeChange("bring")}
          className={`relative min-h-[44px] rounded-lg px-2 text-xs font-medium inline-flex items-center justify-center transition-colors cursor-pointer ${
            mode === "bring"
              ? "bg-white text-slate-900 font-semibold border border-slate-200/80 after:content-[''] after:absolute after:inset-x-3 after:bottom-0 after:border-b-2 after:border-slate-900"
              : "text-slate-600 hover:text-slate-900"
          }`}
        >
          Bring From
        </button>
      </div>

      {error && (
        <div
          role="alert"
          className="rounded-xl border border-[#FECDD3] bg-[#FFF1F2] p-3 text-xs font-medium text-[#BE123C]"
        >
          {error}
        </div>
      )}

      {/* ─── MODE 1: SCAN & SEND ─────────────────────────────────────────────────────── */}
      {mode === "send" && (
        <div className="space-y-5">
          {hasMultiLocationAccess && (
            <div className="space-y-1.5">
              <label
                htmlFor="sending-from-picker"
                className="block text-[11px] font-semibold uppercase tracking-[0.05em] text-slate-500"
              >
                Sending From
              </label>
              <LocationPicker
                id="sending-from-picker"
                label="Sending From"
                value={effectiveSendFromId}
                options={warehouses}
                onChange={(nextFrom) => {
                  setSendFromId(nextFrom);
                  setScannedUnits([]);
                  setUnitFilter("");
                  setError("");
                  if (sendToId === nextFrom) {
                    const alt = warehouses.find((w) => w.id !== nextFrom);
                    setSendToId(alt?.id ?? "");
                  }
                  void reloadSourceUnits(nextFrom, "");
                }}
              />
            </div>
          )}

          {/* Send To Radio Cards */}
          <section className="space-y-2">
            <span
              id="send-to-heading"
              className="block text-[11px] font-semibold uppercase tracking-[0.05em] text-slate-500"
            >
              Send To
            </span>
            <div
              role="radiogroup"
              aria-labelledby="send-to-heading"
              className="space-y-2"
            >
              {sendToOptions.map((wh) => {
                const selected = wh.id === effectiveSendToId;
                return (
                  <button
                    key={wh.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    onClick={() => setSendToId(wh.id)}
                    className={`w-full min-h-[64px] rounded-xl bg-white px-3.5 py-3 flex items-center justify-between gap-3 text-left transition-colors cursor-pointer ${
                      selected
                        ? "border-2 border-slate-900"
                        : "border border-slate-200 hover:border-slate-300"
                    }`}
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <LocationIconBox kind={wh.kind} size="md" />
                      <div className="min-w-0">
                        <p className="text-[15px] font-semibold text-slate-900 truncate">
                          {wh.name}
                        </p>
                        <p
                          className={`text-xs font-medium mt-0.5 ${
                            isShowroomLocation(wh.kind)
                              ? "text-[#185ad8]"
                              : "text-amber-700"
                          }`}
                        >
                          {locationKindLabel(wh.kind)}
                        </p>
                      </div>
                    </div>
                    <span
                      aria-hidden="true"
                      className={`h-5 w-5 rounded-full flex items-center justify-center shrink-0 ${
                        selected
                          ? "border-2 border-slate-900"
                          : "border border-slate-300"
                      }`}
                    >
                      {selected && (
                        <span className="h-2.5 w-2.5 rounded-full bg-slate-900" />
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
          </section>

          {/* Barcode Scanner Input */}
          <section className="space-y-2">
            <span className="block text-[11px] font-semibold uppercase tracking-[0.05em] text-slate-500">
              Scan Cycle Sticker
            </span>
            <InlineBarcodeInput
              label="Scan cycle barcode to send"
              placeholder="Scan sticker (e.g. ECYC-9409-1)"
              buttonLabel="Add"
              loading={submitting || scanningLookup}
              autoFocus
              onScan={handleDirectScan}
            />
          </section>

          {/* Scanned Cycles List */}
          <section className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-semibold uppercase tracking-[0.05em] text-slate-500">
                Scanned Cycles
              </span>
              <span className="font-mono text-xs font-semibold text-slate-700 tabular-nums">
                {scannedUnits.length} added
              </span>
            </div>

            {scannedUnits.length === 0 ? (
              <div className="rounded-xl border border-dashed border-slate-200 bg-white py-6 px-4 text-center text-xs text-slate-500">
                Scan cycle stickers above or tap an available cycle below to queue for sending.
              </div>
            ) : (
              <div className="space-y-1.5">
                {scannedUnits.map((u) => (
                  <div
                    key={u.id}
                    className="min-h-[48px] rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 flex items-center justify-between gap-2.5"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <CheckCircle2
                        className="h-4 w-4 text-[#059669] shrink-0"
                        aria-hidden="true"
                      />
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-mono text-sm font-semibold text-slate-900 tabular-nums">
                            {u.unitCode}
                          </span>
                          {u.binCode && (
                            <span className="rounded bg-slate-900 text-white font-mono text-[10px] font-semibold px-1.5 py-0.5">
                              BIN {u.binCode}
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-slate-600 truncate">
                          {u.productName}
                        </p>
                      </div>
                    </div>
                    <button
                      type="button"
                      aria-label={`Remove ${u.unitCode}`}
                      onClick={() =>
                        setScannedUnits((prev) =>
                          prev.filter((item) => item.id !== u.id)
                        )
                      }
                      className="h-9 w-9 rounded-lg inline-flex items-center justify-center text-slate-400 hover:bg-slate-100 hover:text-slate-900 shrink-0 cursor-pointer"
                    >
                      <X className="h-4 w-4" aria-hidden="true" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Available in [From Location] Quick-Tap Chip List (Paginated & Live Searchable) */}
          {(sourceUnitsTotal > 0 || sourceUnits.length > 0 || unitFilter.trim().length > 0 || loadingUnits) && (
            <section className="rounded-xl border border-slate-200 bg-white p-3.5 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-[0.05em] text-slate-500">
                  Available in {selectedSendFromWh?.name ?? "Source"} (tap or scan)
                </span>
                <span className="font-mono text-[11px] text-slate-500 tabular-nums shrink-0">
                  {loadingUnits
                    ? "Searching..."
                    : unitFilter.trim()
                      ? `${sourceUnitsTotal} matching`
                      : `${sourceUnitsTotal} ready`}
                </span>
              </div>

              <div className="relative">
                <Search
                  className="absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-slate-400 pointer-events-none"
                  aria-hidden="true"
                />
                <input
                  type="search"
                  value={unitFilter}
                  onChange={(e) => setUnitFilter(e.target.value)}
                  aria-label="Filter available cycles"
                  placeholder="Search sticker, frame, model, or bin..."
                  className="w-full h-9 pl-8 pr-3 rounded-lg border border-slate-200 bg-[#F8FAFC] text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-slate-900 focus:bg-white"
                />
              </div>

              {loadingUnits ? (
                <div className="py-3 flex items-center justify-center gap-2 text-xs text-slate-500">
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  <span>Loading available cycles...</span>
                </div>
              ) : unscannedAvailableUnits.length === 0 ? (
                <p className="text-xs text-slate-500 py-1">
                  {unitFilter.trim()
                    ? "No matching available cycles."
                    : "All loaded cycles have been added above."}
                </p>
              ) : (
                <div className="space-y-2">
                  <div className="flex flex-wrap gap-1.5">
                    {unscannedAvailableUnits.map((u) => (
                      <button
                        key={u.id}
                        type="button"
                        title={u.productName}
                        onClick={() => void handleDirectScan(u.unitCode)}
                        className="min-h-[38px] inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-[#F8FAFC] hover:border-slate-900 px-2.5 py-1 text-left cursor-pointer transition-colors"
                      >
                        <span className="font-mono text-xs font-semibold text-slate-900 tabular-nums">
                          + {u.unitCode}
                        </span>
                        {u.binCode && (
                          <span className="font-mono text-[10px] font-medium text-slate-500">
                            · BIN {u.binCode}
                          </span>
                        )}
                      </button>
                    ))}
                  </div>
                  {sourceUnitsHasMore && (
                    <button
                      type="button"
                      disabled={loadingMoreUnits}
                      onClick={() =>
                        void fetchSourceUnitsPage(
                          effectiveSendFromId,
                          unitFilter,
                          sourceUnits.length,
                          true
                        )
                      }
                      className="w-full h-9 rounded-lg border border-slate-200 bg-[#F8FAFC] hover:bg-slate-100 text-xs font-medium text-slate-700 inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                    >
                      {loadingMoreUnits ? (
                        <>
                          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                          <span>Loading more...</span>
                        </>
                      ) : (
                        <span>
                          Show more ({sourceUnits.length} of {sourceUnitsTotal})
                        </span>
                      )}
                    </button>
                  )}
                </div>
              )}
            </section>
          )}
        </div>
      )}

      {/* ─── MODE 2 (ASSIGN TRANSFER) & MODE 3 (BRING FROM) ──────────────────────────── */}
      {(mode === "assign" || mode === "bring") && (
        <div className="space-y-5">
          {mode === "assign" ? (
            <>
              {/* Assign Transfer: From Location (hidden & locked unless user has access to 2+ locations) */}
              {hasMultiLocationAccess && (
                <div className="space-y-1.5">
                  <label
                    htmlFor="assign-from-picker"
                    className="block text-[11px] font-semibold uppercase tracking-[0.05em] text-slate-500"
                  >
                    From Location
                  </label>
                  <LocationPicker
                    id="assign-from-picker"
                    label="From Location"
                    value={effectiveAssignFromId}
                    options={warehouses}
                    onChange={(nextFrom) => {
                      setAssignFromId(nextFrom);
                      if (assignToId === nextFrom) {
                        const alt = warehouses.find((w) => w.id !== nextFrom);
                        setAssignToId(alt?.id ?? "");
                      }
                      setAssignPersonId(getDefaultAssignee(senderStaff, nextFrom));
                    }}
                  />
                </div>
              )}

              {/* Assign Transfer: To Location */}
              <section className="space-y-2">
                <span
                  id="assign-to-heading"
                  className="block text-[11px] font-semibold uppercase tracking-[0.05em] text-slate-500"
                >
                  To Location
                </span>
                <div
                  role="radiogroup"
                  aria-labelledby="assign-to-heading"
                  className="space-y-2"
                >
                  {assignToOptions.map((wh) => {
                    const selected = wh.id === effectiveAssignToId;
                    return (
                      <button
                        key={wh.id}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        onClick={() => setAssignToId(wh.id)}
                        className={`w-full min-h-[64px] rounded-xl bg-white px-3.5 py-3 flex items-center justify-between gap-3 text-left transition-colors cursor-pointer ${
                          selected
                            ? "border-2 border-slate-900"
                            : "border border-slate-200 hover:border-slate-300"
                        }`}
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <LocationIconBox kind={wh.kind} size="md" />
                          <div className="min-w-0">
                            <p className="text-[15px] font-semibold text-slate-900 truncate">
                              {wh.name}
                            </p>
                            <p
                              className={`text-xs font-medium mt-0.5 ${
                                isShowroomLocation(wh.kind)
                                  ? "text-[#185ad8]"
                                  : "text-amber-700"
                              }`}
                            >
                              {locationKindLabel(wh.kind)}
                            </p>
                          </div>
                        </div>
                        <span
                          aria-hidden="true"
                          className={`h-5 w-5 rounded-full flex items-center justify-center shrink-0 ${
                            selected
                              ? "border-2 border-slate-900"
                              : "border border-slate-300"
                          }`}
                        >
                          {selected && (
                            <span className="h-2.5 w-2.5 rounded-full bg-slate-900" />
                          )}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </section>

              {/* Assign Person to Scan & Send */}
              <div className="space-y-1.5">
                <label
                  htmlFor="assign-person-select"
                  className="block text-[11px] font-semibold uppercase tracking-[0.05em] text-slate-500"
                >
                  Assign Person to Scan &amp; Send
                </label>
                <select
                  id="assign-person-select"
                  value={assignPersonId}
                  onChange={(e) => setAssignPersonId(e.target.value)}
                  className="w-full h-12 px-3.5 rounded-xl border border-slate-300 bg-white text-sm font-medium text-slate-900 focus:outline-none focus:border-slate-900"
                >
                  <option value="">
                    Anyone at {selectedAssignFromWh?.name ?? "Source Location"}
                  </option>
                  {assignStaffOptions.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name} ({s.roleLabel})
                    </option>
                  ))}
                </select>
              </div>
            </>
          ) : (
            <>
              {/* Bring From: Bring Into Location (hidden & locked unless user has access to 2+ locations) */}
              {hasMultiLocationAccess && (
                <div className="space-y-1.5">
                  <label
                    htmlFor="bring-into-picker"
                    className="block text-[11px] font-semibold uppercase tracking-[0.05em] text-slate-500"
                  >
                    Bring Into Location
                  </label>
                  <LocationPicker
                    id="bring-into-picker"
                    label="Bring Into Location"
                    value={effectiveBringToId}
                    options={warehouses}
                    onChange={(nextTo) => {
                      setBringToId(nextTo);
                      if (bringFromId === nextTo) {
                        const alt = warehouses.find((w) => w.id !== nextTo);
                        setBringFromId(alt?.id ?? "");
                        setBringPersonId("");
                      }
                    }}
                  />
                </div>
              )}

              {/* Bring From Radio Cards */}
              <section className="space-y-2">
                <span
                  id="bring-from-heading"
                  className="block text-[11px] font-semibold uppercase tracking-[0.05em] text-slate-500"
                >
                  Bring From
                </span>
                <div
                  role="radiogroup"
                  aria-labelledby="bring-from-heading"
                  className="space-y-2"
                >
                  {bringFromOptions.map((wh) => {
                    const selected = wh.id === effectiveBringFromId;
                    return (
                      <button
                        key={wh.id}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        onClick={() => {
                          setBringFromId(wh.id);
                          setBringPersonId("");
                        }}
                        className={`w-full min-h-[64px] rounded-xl bg-white px-3.5 py-3 flex items-center justify-between gap-3 text-left transition-colors cursor-pointer ${
                          selected
                            ? "border-2 border-slate-900"
                            : "border border-slate-200 hover:border-slate-300"
                        }`}
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <LocationIconBox kind={wh.kind} size="md" />
                          <div className="min-w-0">
                            <p className="text-[15px] font-semibold text-slate-900 truncate">
                              {wh.name}
                            </p>
                            <p
                              className={`text-xs font-medium mt-0.5 ${
                                isShowroomLocation(wh.kind)
                                  ? "text-[#185ad8]"
                                  : "text-amber-700"
                              }`}
                            >
                              {locationKindLabel(wh.kind)}
                            </p>
                          </div>
                        </div>
                        <span
                          aria-hidden="true"
                          className={`h-5 w-5 rounded-full flex items-center justify-center shrink-0 ${
                            selected
                              ? "border-2 border-slate-900"
                              : "border border-slate-300"
                          }`}
                        >
                          {selected && (
                            <span className="h-2.5 w-2.5 rounded-full bg-slate-900" />
                          )}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </section>

              {/* Optional Notify Person at Source */}
              <div className="space-y-1.5">
                <label
                  htmlFor="bring-person-select"
                  className="block text-[11px] font-semibold uppercase tracking-[0.05em] text-slate-500"
                >
                  Notify Person at Source
                </label>
                <select
                  id="bring-person-select"
                  value={bringPersonId}
                  onChange={(e) => setBringPersonId(e.target.value)}
                  className="w-full h-12 px-3.5 rounded-xl border border-slate-300 bg-white text-sm font-medium text-slate-900 focus:outline-none focus:border-slate-900"
                >
                  <option value="">
                    Anyone at {selectedBringFromWh?.name ?? "Source Location"}
                  </option>
                  {bringStaffOptions.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name} ({s.roleLabel})
                    </option>
                  ))}
                </select>
              </div>
            </>
          )}

          {/* Products Search + Quantity Stepper Cards */}
          <section className="space-y-3">
            <label
              htmlFor="transfer-product-search"
              className="block text-[11px] font-semibold uppercase tracking-[0.05em] text-slate-500"
            >
              Products
            </label>

            <search aria-label="Search product or SKU" className="relative">
              <Search
                className="absolute left-3.5 top-1/2 -translate-y-1/2 h-[18px] w-[18px] text-slate-400 pointer-events-none"
                aria-hidden="true"
              />
              <input
                id="transfer-product-search"
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                placeholder="Search product or SKU"
                className="w-full h-12 pl-10 pr-10 rounded-xl border border-slate-300 bg-white text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-slate-900"
              />
              {searching && (
                <Loader2
                  className="absolute right-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400 animate-spin"
                  aria-hidden="true"
                />
              )}

              {visibleResults.length > 0 && (
                <div className="absolute top-full left-0 right-0 z-30 mt-1 rounded-xl border border-slate-300 bg-white max-h-64 overflow-y-auto divide-y divide-slate-100 shadow-lg">
                  {visibleResults.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => addProduct(p)}
                      className="w-full min-h-[52px] px-4 py-2.5 text-left flex items-center justify-between gap-3 hover:bg-[#F8FAFC] active:bg-slate-100 cursor-pointer"
                    >
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-slate-900 truncate">
                          {p.name}
                        </p>
                        <p className="font-mono text-xs text-slate-500 tabular-nums">
                          {p.sku}
                        </p>
                      </div>
                      <span className="h-8 w-8 rounded-lg bg-[#F1F5F9] flex items-center justify-center text-slate-900 shrink-0">
                        <Plus className="h-4 w-4" aria-hidden="true" />
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </search>

            {lines.length === 0 ? (
              <div className="rounded-xl border border-dashed border-slate-200 bg-white py-8 px-4 text-center text-xs text-slate-500">
                Search and tap a product above to set quantities to transfer.
              </div>
            ) : (
              <div className="space-y-2.5">
                {lines.map(({ product, quantity }) => {
                  const avail = availability[product.id];
                  return (
                    <div
                      key={product.id}
                      className="rounded-xl border border-slate-200 bg-white p-4 space-y-3"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="text-[14px] font-semibold text-slate-900 break-words">
                            {product.name}
                          </p>
                          <p className="font-mono text-xs text-slate-500 mt-0.5">
                            {product.sku}
                          </p>
                        </div>
                        <button
                          type="button"
                          aria-label={`Remove ${product.name}`}
                          onClick={() => removeLine(product.id)}
                          className="h-9 w-9 -mr-1.5 -mt-1.5 rounded-lg inline-flex items-center justify-center text-slate-400 hover:bg-slate-100 hover:text-slate-900 shrink-0 cursor-pointer"
                        >
                          <X className="h-4 w-4" aria-hidden="true" />
                        </button>
                      </div>

                      <div className="flex items-center justify-between gap-3">
                        <span className="text-xs text-slate-600 tabular-nums">
                          {avail !== undefined && activeFromWh
                            ? `${avail} available at ${activeFromWh.name}`
                            : `Total stock: ${product.currentStock}`}
                        </span>

                        <div className="inline-flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            aria-label={`Decrease quantity of ${product.name}`}
                            disabled={quantity <= 1}
                            onClick={() => changeQty(product.id, -1)}
                            className="h-11 w-11 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 inline-flex items-center justify-center text-slate-900 disabled:opacity-40 cursor-pointer"
                          >
                            <Minus className="h-4 w-4" aria-hidden="true" />
                          </button>
                          <span className="min-w-[32px] text-center font-mono text-base font-semibold text-slate-900 tabular-nums">
                            {quantity}
                          </span>
                          <button
                            type="button"
                            aria-label={`Increase quantity of ${product.name}`}
                            onClick={() => changeQty(product.id, 1)}
                            className="h-11 w-11 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 inline-flex items-center justify-center text-slate-900 cursor-pointer"
                          >
                            <Plus className="h-4 w-4" aria-hidden="true" />
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      )}

      {/* Sticky Bottom Summary + Primary Action CTA */}
      <div className="fixed above-nav left-0 right-0 z-40 border-t border-slate-200 bg-white px-4 py-3 pb-safe">
        <div className="max-w-xl mx-auto space-y-2">
          {mode === "send" ? (
            <>
              <p className="text-xs text-slate-600 tabular-nums">
                {scannedCodes.length}{" "}
                {scannedCodes.length === 1 ? "cycle" : "cycles"} scanned
                {selectedSendToWh ? ` · sending to ${selectedSendToWh.name}` : ""}
              </p>
              <button
                type="button"
                disabled={!canSubmitSend}
                onClick={() => void submitDirectSend()}
                className="w-full h-12 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-sm font-semibold inline-flex items-center justify-center gap-2 transition-colors disabled:opacity-40 cursor-pointer"
              >
                {submitting ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                    <span>Sending Stock...</span>
                  </>
                ) : (
                  <>
                    <span>
                      Send {scannedCodes.length}{" "}
                      {scannedCodes.length === 1 ? "Unit" : "Units"}
                    </span>
                    {scannedCodes.length > 0 && (
                      <ArrowRight className="h-4 w-4" aria-hidden="true" />
                    )}
                  </>
                )}
              </button>
            </>
          ) : (
            <>
              <p className="text-xs text-slate-600 tabular-nums">
                {lines.length} {lines.length === 1 ? "product" : "products"} ·{" "}
                {totalProductUnits}{" "}
                {totalProductUnits === 1 ? "unit" : "units"}
                {activeFromWh ? ` from ${activeFromWh.name}` : ""}
              </p>
              <button
                type="button"
                disabled={mode === "assign" ? !canSubmitAssign : !canSubmitBring}
                onClick={() => void submitAssignOrBring()}
                className="w-full h-12 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-sm font-semibold inline-flex items-center justify-center gap-2 transition-colors disabled:opacity-40 cursor-pointer"
              >
                {submitting ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                    <span>Saving Transfer...</span>
                  </>
                ) : (
                  <span>
                    {mode === "assign"
                      ? "Assign Stock Transfer"
                      : "Create Transfer"}
                  </span>
                )}
              </button>
            </>
          )}
        </div>
      </div>

      <ActionConfirmation
        open={!!receipt}
        onClose={() => {
          setReceipt(null);
          router.push("/transfers");
        }}
        type="success"
        title={receipt?.title || "Stock Transfer"}
        referenceId={receipt?.referenceId || ""}
        items={receipt?.items}
        details={receipt?.details}
      />
    </div>
  );
}

export default function NewStockTransferPage() {
  return (
    <Suspense
      fallback={
        <div className="max-w-xl mx-auto py-3">
          <SkeletonList count={3} type="card" />
        </div>
      }
    >
      <NewStockTransferInner />
    </Suspense>
  );
}

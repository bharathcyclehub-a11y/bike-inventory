export interface LocationSpanInput {
  unitCreatedAt: Date;
  receivedAt: Date | null;
  soldAt: Date | null;
  unitStatus: string;
  currentWarehouseId: string;
  currentWarehouseName: string;
  currentBinCode: string | null;
  movements: Array<{
    id: string;
    at: Date;
    warehouseId: string;
    warehouseName: string;
    fromBinCode: string | null;
    toBinCode: string | null;
    reason: string;
  }>;
  transfers: Array<{
    id: string;
    orderNo: string;
    fromWarehouseId: string | null;
    fromWarehouseName: string | null;
    toWarehouseId: string | null;
    toWarehouseName: string | null;
    dispatchedAt: Date | null;
    receivedAt: Date | null;
    status: string;
  }>;
}

export interface LocationInterval {
  id: string;
  kind: "WAREHOUSE_BIN" | "TRANSIT" | "UNKNOWN";
  warehouseId: string | null;
  warehouseName: string;
  binCode: string | null;
  startedAt: string;
  endedAt: string | null;
  durationMs: number | null;
  durationLabel: string;
  isCurrent: boolean;
  evidenceStatus: "CONFIRMED" | "UNKNOWN";
}

export interface LocationDwellSummary {
  locationKey: string;
  warehouseName: string;
  binCode: string | null;
  kind: "WAREHOUSE_BIN" | "TRANSIT" | "UNKNOWN";
  totalMs: number;
  durationLabel: string;
  visits: number;
  isCurrent: boolean;
}

export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "Unknown";
  const totalMinutes = Math.floor(ms / 60_000);
  if (totalMinutes < 1) return "< 1m";
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const mins = totalMinutes % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  return `${mins}m`;
}

/**
 * Builds a single non-overlapping sequence of location intervals (warehouse+bin OR in-transit)
 * so warehouse time and bin time are never double-counted.
 * Repeat visits to the same location are tracked both per-interval and aggregated in `summary`.
 */
export function computeNonOverlappingLocationHistory(
  input: LocationSpanInput,
  now: Date = new Date()
): {
  intervals: LocationInterval[];
  summary: LocationDwellSummary[];
  totalAgeMs: number;
  totalAgeLabel: string;
  currentLocationDurationLabel: string;
} {
  const start = input.receivedAt ?? input.unitCreatedAt;
  const endTerminal =
    input.unitStatus === "SOLD" || input.unitStatus === "LOST" || input.unitStatus === "RESET"
      ? input.soldAt ?? null
      : null;

  type Transition = {
    at: Date;
    kind: "WAREHOUSE_BIN" | "TRANSIT";
    warehouseId: string | null;
    warehouseName: string;
    binCode: string | null;
    evidenceStatus: "CONFIRMED" | "UNKNOWN";
  };

  const transitions: Transition[] = [];

  for (const m of input.movements) {
    transitions.push({
      at: m.at,
      kind: "WAREHOUSE_BIN",
      warehouseId: m.warehouseId,
      warehouseName: m.warehouseName,
      binCode: m.toBinCode ?? null,
      evidenceStatus: "CONFIRMED",
    });
  }

  for (const t of input.transfers) {
    if (t.dispatchedAt) {
      transitions.push({
        at: t.dispatchedAt,
        kind: "TRANSIT",
        warehouseId: null,
        warehouseName: `In Transit (${t.fromWarehouseName ?? "Origin"} → ${t.toWarehouseName ?? "Destination"})`,
        binCode: null,
        evidenceStatus: "CONFIRMED",
      });
    }
    if (t.receivedAt) {
      transitions.push({
        at: t.receivedAt,
        kind: "WAREHOUSE_BIN",
        warehouseId: t.toWarehouseId,
        warehouseName: t.toWarehouseName ?? "Destination",
        binCode: null,
        evidenceStatus: "CONFIRMED",
      });
    }
  }

  transitions.sort((a, b) => a.at.getTime() - b.at.getTime());

  // Determine initial location at `start`
  const firstMove = input.movements
    .slice()
    .sort((a, b) => a.at.getTime() - b.at.getTime())[0];

  const initialWarehouseName =
    firstMove?.warehouseName ??
    input.transfers.slice().sort((a, b) => (a.dispatchedAt?.getTime() ?? 0) - (b.dispatchedAt?.getTime() ?? 0))[0]
      ?.fromWarehouseName ??
    input.currentWarehouseName;

  const initialWarehouseId =
    firstMove?.warehouseId ??
    input.transfers[0]?.fromWarehouseId ??
    input.currentWarehouseId;

  const initialBinCode =
    firstMove?.fromBinCode ?? (transitions.length === 0 ? input.currentBinCode : null);

  const intervals: LocationInterval[] = [];
  let cursorAt = start;
  let curKind: "WAREHOUSE_BIN" | "TRANSIT" | "UNKNOWN" = "WAREHOUSE_BIN";
  let curWhId: string | null = initialWarehouseId;
  let curWhName = initialWarehouseName;
  let curBin: string | null = initialBinCode;
  let curEvidence: "CONFIRMED" | "UNKNOWN" = input.receivedAt || input.movements.length > 0 ? "CONFIRMED" : "UNKNOWN";

  for (let i = 0; i < transitions.length; i++) {
    const tr = transitions[i];
    if (tr.at.getTime() > cursorAt.getTime()) {
      const dur = tr.at.getTime() - cursorAt.getTime();
      intervals.push({
        id: `loc-${i}`,
        kind: curKind,
        warehouseId: curWhId,
        warehouseName: curWhName,
        binCode: curBin,
        startedAt: cursorAt.toISOString(),
        endedAt: tr.at.toISOString(),
        durationMs: dur,
        durationLabel: formatDurationMs(dur),
        isCurrent: false,
        evidenceStatus: curEvidence,
      });
      cursorAt = tr.at;
    }
    curKind = tr.kind;
    curWhId = tr.warehouseId;
    curWhName = tr.warehouseName;
    curBin = tr.binCode;
    curEvidence = tr.evidenceStatus;
  }

  // Final / current interval
  const isOngoing = endTerminal === null && input.unitStatus !== "SOLD" && input.unitStatus !== "LOST" && input.unitStatus !== "RESET";
  const finalEnd = endTerminal ?? (isOngoing ? now : null);
  const finalDur = finalEnd ? Math.max(0, finalEnd.getTime() - cursorAt.getTime()) : null;

  // Reconcile final location with live unit state when not in transit
  if (curKind === "WAREHOUSE_BIN" && isOngoing) {
    curWhId = input.currentWarehouseId;
    curWhName = input.currentWarehouseName;
    curBin = input.currentBinCode;
  }

  intervals.push({
    id: `loc-current`,
    kind: curKind,
    warehouseId: curWhId,
    warehouseName: curWhName,
    binCode: curBin,
    startedAt: cursorAt.toISOString(),
    endedAt: endTerminal ? endTerminal.toISOString() : null,
    durationMs: finalDur,
    durationLabel: finalDur !== null ? formatDurationMs(finalDur) : "Unknown (sale timestamp missing)",
    isCurrent: isOngoing,
    evidenceStatus: finalDur !== null ? curEvidence : "UNKNOWN",
  });

  // Aggregate non-overlapping dwell by (kind + warehouseName + binCode)
  const aggMap = new Map<string, LocationDwellSummary>();
  for (const iv of intervals) {
    const key = `${iv.kind}|${iv.warehouseName}|${iv.binCode ?? ""}`;
    const existing = aggMap.get(key);
    const addMs = iv.durationMs ?? 0;
    if (existing) {
      existing.totalMs += addMs;
      existing.visits += 1;
      existing.isCurrent = existing.isCurrent || iv.isCurrent;
      existing.durationLabel = formatDurationMs(existing.totalMs);
    } else {
      aggMap.set(key, {
        locationKey: key,
        warehouseName: iv.warehouseName,
        binCode: iv.binCode,
        kind: iv.kind,
        totalMs: addMs,
        durationLabel: iv.durationMs !== null ? formatDurationMs(addMs) : "Unknown",
        visits: 1,
        isCurrent: iv.isCurrent,
      });
    }
  }

  const totalAgeMs = Math.max(0, (endTerminal ?? now).getTime() - start.getTime());
  const currentIv = intervals[intervals.length - 1];

  return {
    intervals,
    summary: [...aggMap.values()],
    totalAgeMs,
    totalAgeLabel: formatDurationMs(totalAgeMs),
    currentLocationDurationLabel: currentIv?.durationLabel ?? "Unknown",
  };
}

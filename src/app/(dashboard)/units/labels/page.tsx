"use client";

import { Suspense, useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { ArrowLeft, AlertTriangle, CheckCircle2, QrCode, RefreshCw } from "lucide-react";
import { UnitLabelSheet } from "@/components/units/unit-label-sheet";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

interface LabelVerificationData {
  summary: {
    duplicateFrames: number;
    wrongBinQueued: number;
    reprintsLogged: number;
    mismatchesLogged: number;
  };
  duplicateFrames: Array<{
    frameNumber: string;
    count: number;
    units: Array<{ id: string; unitCode: string; sku: string; warehouseName: string; binCode: string | null }>;
  }>;
  wrongBinQueued: Array<{
    id: string;
    quantity: number;
    product: { sku: string; name: string };
    foundInBin: { code: string };
    homeBin: { code: string } | null;
  }>;
  mismatchLogs: Array<{ id: string; entityRef: string | null; details: string | null; userName: string | null; createdAt: string }>;
  reprintLogs: Array<{ id: string; entityRef: string | null; details: string | null; userName: string | null; createdAt: string }>;
}

function LabelsPage() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const unitIdsParam = searchParams.get("unitIds");
  const binId = searchParams.get("binId");
  const productId = searchParams.get("productId");
  const warehouseId = searchParams.get("warehouseId");
  const inboundShipmentId = searchParams.get("inboundShipmentId");
  const verifyMode = searchParams.get("verify");

  const hasContext = Boolean(unitIdsParam || binId || productId || inboundShipmentId || verifyMode);

  useEffect(() => {
    if (!hasContext) {
      router.replace("/barcode?tab=print");
    }
  }, [hasContext, router]);

  const unitIds = unitIdsParam
    ? unitIdsParam.split(",").map((s) => s.trim()).filter(Boolean)
    : undefined;

  const heading = unitIds
    ? `${unitIds.length} item${unitIds.length === 1 ? "" : "s"}`
    : productId
      ? "Live stock units for this product"
      : binId
        ? "Everything in this bin"
        : inboundShipmentId
          ? "Everything received on this shipment"
          : "QR Label Verification & Exceptions";

  const [verData, setVerData] = useState<LabelVerificationData | null>(null);
  const [unitCodeInput, setUnitCodeInput] = useState("");
  const [frameInput, setFrameInput] = useState("");
  const [noteInput, setNoteInput] = useState("");
  const [proofUrlInput, setProofUrlInput] = useState("");
  const [verStatus, setVerStatus] = useState<{ ok: boolean; msg: string } | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const loadVerification = useCallback(async () => {
    const res = await fetch("/api/units/label-verification");
    const json = await res.json();
    if (json.success) setVerData(json.data);
  }, []);

  useEffect(() => {
    void loadVerification();
  }, [loadVerification]);

  async function submitLabelAction(action: "VERIFY_FRAME" | "MISMATCH" | "REPRINT") {
    const code = unitCodeInput.trim();
    if (!code) return;
    setSubmitting(true);
    setVerStatus(null);
    const lookupRes = await fetch(`/api/units/lookup?code=${encodeURIComponent(code)}`);
    const lookupJson = await lookupRes.json();
    const unitId = lookupJson?.data?.unit?.id ?? lookupJson?.data?.id;
    if (!lookupRes.ok || !unitId) {
      setSubmitting(false);
      setVerStatus({
        ok: false,
        msg: lookupJson?.error || `Unit "${code}" not found`,
      });
      return;
    }

    const res = await fetch("/api/units/label-verification", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        unitId,
        action,
        scannedFrameNumber: frameInput.trim() || undefined,
        note: noteInput.trim() || undefined,
        proofUrl: proofUrlInput.trim() || undefined,
      }),
    });
    const json = await res.json();
    setSubmitting(false);
    if (!json.success) {
      setVerStatus({ ok: false, msg: json.error || "Failed to log label check" });
      return;
    }
    setVerStatus({
      ok: Boolean(json.data.matched),
      msg:
        json.data.logAction === "label_reprinted"
          ? `Reprint logged for ${json.data.unitCode}`
          : json.data.missingReferenceFrame
            ? `No reference frame stored on ${json.data.unitCode} — logged mismatch review`
            : json.data.matched
              ? `Verified ${json.data.unitCode} (${json.data.logAction})`
              : `Mismatch logged for ${json.data.unitCode}`,
    });
    await loadVerification();
  }

  return (
    <div className="space-y-4 pb-24">
      <div className="flex items-center gap-2">
        <Link
          href={productId ? `/stock/${productId}` : "/stock"}
          aria-label="Back to inventory"
          className="-ml-2 rounded-lg p-2 hover:bg-slate-100 focus-ring"
        >
          <ArrowLeft className="h-5 w-5 text-slate-600" />
        </Link>
        <div className="min-w-0">
          <h1 className="truncate text-lg font-bold text-slate-900">Cycle Barcode Labels</h1>
          <p className="text-xs text-slate-500">{heading}</p>
        </div>
      </div>

      {(unitIds || binId || productId || inboundShipmentId) && (
        <UnitLabelSheet
          unitIds={unitIds}
          binId={binId ?? undefined}
          productId={productId ?? undefined}
          warehouseId={warehouseId ?? undefined}
          inboundShipmentId={inboundShipmentId ?? undefined}
        />
      )}

      <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <QrCode className="h-4 w-4 text-[#185ad8]" />
            <h2 className="text-sm font-semibold text-slate-900">QR vs Frame Verification &amp; Reprints</h2>
          </div>
          <Button size="sm" variant="outline" onClick={() => void loadVerification()}>
            <RefreshCw className="h-3.5 w-3.5 mr-1" /> Refresh
          </Button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
          <Input
            placeholder="Scan / enter Unit QR (e.g. U-000481)"
            value={unitCodeInput}
            onChange={(e) => setUnitCodeInput(e.target.value)}
          />
          <Input
            placeholder="Independent Frame Number"
            value={frameInput}
            onChange={(e) => setFrameInput(e.target.value)}
          />
          <Input
            placeholder="Exception note (optional)"
            value={noteInput}
            onChange={(e) => setNoteInput(e.target.value)}
          />
          <Input
            placeholder="Close-up photo proof URL (optional)"
            value={proofUrlInput}
            onChange={(e) => setProofUrlInput(e.target.value)}
          />
        </div>

        <div className="flex flex-wrap gap-2">
          <Button size="sm" disabled={submitting || !unitCodeInput.trim()} onClick={() => void submitLabelAction("VERIFY_FRAME")}>
            <CheckCircle2 className="h-3.5 w-3.5 mr-1" /> Verify Frame
          </Button>
          <Button size="sm" variant="outline" disabled={submitting || !unitCodeInput.trim()} onClick={() => void submitLabelAction("MISMATCH")}>
            <AlertTriangle className="h-3.5 w-3.5 mr-1 text-amber-600" /> Flag Mismatch
          </Button>
          <Button size="sm" variant="outline" disabled={submitting || !unitCodeInput.trim()} onClick={() => void submitLabelAction("REPRINT")}>
            Log Reprint
          </Button>
        </div>

        {verStatus && (
          <div className={`rounded-lg border px-3 py-2 text-xs ${verStatus.ok ? "border-green-200 bg-green-50 text-green-800" : "border-red-200 bg-red-50 text-red-800"}`}>
            {verStatus.msg}
          </div>
        )}

        {verData && (
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-1 text-xs">
            <div className="rounded-lg bg-slate-50 p-2.5 border border-slate-200">
              <p className="text-slate-500">Duplicate Frames</p>
              <p className="text-base font-bold text-slate-900">{verData.summary.duplicateFrames}</p>
            </div>
            <div className="rounded-lg bg-slate-50 p-2.5 border border-slate-200">
              <p className="text-slate-500">Wrong-Bin Queued</p>
              <p className="text-base font-bold text-slate-900">{verData.summary.wrongBinQueued}</p>
            </div>
            <div className="rounded-lg bg-slate-50 p-2.5 border border-slate-200">
              <p className="text-slate-500">Mismatches Logged</p>
              <p className="text-base font-bold text-amber-700">{verData.summary.mismatchesLogged}</p>
            </div>
            <div className="rounded-lg bg-slate-50 p-2.5 border border-slate-200">
              <p className="text-slate-500">Reprints Logged</p>
              <p className="text-base font-bold text-slate-900">{verData.summary.reprintsLogged}</p>
            </div>
          </div>
        )}

        {verData && verData.duplicateFrames.length > 0 && (
          <div className="space-y-1.5 pt-2">
            <p className="text-xs font-semibold text-red-700">Duplicate Frame Numbers</p>
            {verData.duplicateFrames.map((d) => (
              <div key={d.frameNumber} className="rounded-lg border border-red-200 bg-red-50 p-2.5 text-xs">
                <span className="font-mono font-semibold">{d.frameNumber}</span> ({d.count} units):{" "}
                {d.units.map((u) => `${u.unitCode} (${u.warehouseName}${u.binCode ? ` · ${u.binCode}` : ""})`).join(", ")}
              </div>
            ))}
          </div>
        )}

        {verData && verData.mismatchLogs.length > 0 && (
          <div className="space-y-1.5 pt-2">
            <p className="text-xs font-semibold text-slate-700">Recent Label Mismatches</p>
            {verData.mismatchLogs.slice(0, 5).map((m) => (
              <div key={m.id} className="flex items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs">
                <span>
                  <strong className="font-mono">{m.entityRef}</strong> — {m.details}
                </span>
                <Badge variant="warning">Mismatch</Badge>
              </div>
            ))}
          </div>
        )}

        {verData && verData.reprintLogs.length > 0 && (
          <div className="space-y-1.5 pt-2">
            <p className="text-xs font-semibold text-slate-700">Recent Label Reprints</p>
            {verData.reprintLogs.slice(0, 5).map((r) => (
              <div key={r.id} className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs">
                <span>
                  <strong className="font-mono">{r.entityRef}</strong> — {r.details}
                </span>
                <span className="text-[11px] text-slate-500 shrink-0">{r.userName ?? "Staff"}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export default function UnitLabelsPage() {
  return (
    <Suspense fallback={<div className="py-12 text-center text-xs text-slate-400">Loading labels…</div>}>
      <LabelsPage />
    </Suspense>
  );
}

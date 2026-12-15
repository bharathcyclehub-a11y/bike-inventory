"use client";

import { useState, use } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  Loader2,
  UserPlus,
} from "lucide-react";
import { ActionConfirmation } from "@/components/ui/action-confirmation";
import { ErrorBanner } from "@/components/ui/error-banner";
import { SkeletonList } from "@/components/ui/skeleton";
import { apiTry } from "@/lib/api-client";
import { createLogger } from "@/lib/logger";
import { isValidMobile } from "@/lib/phone";
import { WALKOUT_STATUSES, formatINR } from "../_components/types";
import { useDelivery } from "../_components/use-delivery";
import { ScanHandoverCard } from "../../_components/scan-handover-card";

const log = createLogger("deliveries:walkout");

type Confirmation = {
  type: "success";
  title: string;
  referenceId: string;
  items: Array<{ label: string; value: string }>;
  details?: string;
};

interface SaveCustomerResult {
  customerId: string;
  name: string;
  phone: string;
  alreadyExisted: boolean;
}

export default function DeliveryWalkoutPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ returnTo?: string }>;
}) {
  const { id } = use(params);
  const sp = use(searchParams);
  const router = useRouter();
  const { data, loading, error, refetch } = useDelivery(id);

  const [allSerialsVerified, setAllSerialsVerified] = useState(false);
  const [boxPieceActive, setBoxPieceActive] = useState(false);
  const [chkAccessories, setChkAccessories] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [done, setDone] = useState(false);

  const [phoneInput, setPhoneInput] = useState<string | null>(null);
  const [savingCustomer, setSavingCustomer] = useState(false);
  const [saveCustomerError, setSaveCustomerError] = useState("");

  const queueHref =
    sp?.returnTo && sp.returnTo.startsWith("/deliveries") ? sp.returnTo : "/deliveries?channel=WALKOUT";
  const backHref = `/deliveries/${id}?returnTo=${encodeURIComponent(queueHref)}`;

  if (loading) {
    return (
      <div className="max-w-xl mx-auto py-3">
        <SkeletonList count={3} type="card" />
      </div>
    );
  }

  if (!data) {
    return (
      <div className="max-w-xl mx-auto text-center py-12 px-4">
        <p className="text-sm text-slate-600 mb-3">{error || "Delivery not found"}</p>
        <div className="flex items-center justify-center gap-4">
          {error && (
            <button
              type="button"
              onClick={() => void refetch()}
              className="text-xs font-semibold text-slate-900 underline cursor-pointer"
            >
              Retry
            </button>
          )}
          <Link href={queueHref} className="text-xs font-semibold text-blue-600 hover:underline">
            Back to Outward Queue
          </Link>
        </div>
      </div>
    );
  }

  const available = !data.isDummy && WALKOUT_STATUSES.includes(data.status);
  const customerSaved = !!data.customerId;
  const effectivePhone = phoneInput ?? data.customerPhone ?? "";
  const hasPhoneDigits = /\d/.test(effectivePhone);
  const effectiveBoxPiece = boxPieceActive || Boolean((data as { hasBoxPiece?: boolean }).hasBoxPiece);
  const canCompleteWalkout =
    customerSaved && allSerialsVerified && chkAccessories && !submitting;

  async function handleSaveCustomer() {
    if (savingCustomer || !hasPhoneDigits || !data) return;
    setSavingCustomer(true);
    setSaveCustomerError("");
    const res = await apiTry<SaveCustomerResult>(`/api/deliveries/${data.id}/customer`, {
      method: "POST",
      json: { phone: effectivePhone.trim() },
    });
    setSavingCustomer(false);
    if (res.error || !res.data) {
      log.warn("walkout save customer refused", { deliveryId: data.id, status: res.status });
      setSaveCustomerError(res.error || "Could not save customer record");
      return;
    }
    void refetch();
  }

  async function handleCompleteWalkout() {
    if (!canCompleteWalkout || !data) return;
    setSubmitting(true);
    setSubmitError("");
    const res = await apiTry(`/api/deliveries/${id}`, {
      method: "PUT",
      json: { status: "WALK_OUT" },
    });
    setSubmitting(false);

    if (res.error) {
      log.warn("walkout refused", { deliveryId: id, httpStatus: res.status });
      setSubmitError(res.error);
      return;
    }

    log.info("walkout completed", { deliveryId: id });
    setConfirmation({
      type: "success",
      title: "Gate Walk-Out Completed",
      referenceId: data.invoiceNo,
      items: [
        { label: "Customer", value: data.customerName },
        {
          label: "Fulfillment Mode",
          value: effectiveBoxPiece ? "Walk-Out · Box-Piece Carton" : "Walk-Out · Assembled",
        },
        { label: "Line Items", value: `${data.lineItems?.length || 0} item(s)` },
      ],
      details: "Frame barcode verified and floor bin stock deducted.",
    });
    setDone(true);
    void refetch();
  }

  return (
    <div className="max-w-xl mx-auto space-y-3.5 pb-40">
      {/* Compact Screen 2 Mobile Top Bar */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <Link
            href={queueHref}
            aria-label="Back to Outward Queue"
            className="h-10 w-10 -ml-2 rounded-lg inline-flex items-center justify-center text-slate-700 hover:bg-slate-100 shrink-0"
          >
            <ArrowLeft className="h-5 w-5" aria-hidden="true" />
          </Link>
          <h1 className="font-mono text-base font-semibold text-slate-900 tabular-nums truncate">
            {data.invoiceNo}
          </h1>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {data.paymentStatus?.hasPending ? (
            <span className="inline-flex items-center gap-1 rounded border border-[#FECDD3] bg-[#FFF1F2] px-2 py-0.5 font-mono text-[11px] font-semibold uppercase text-[#BE123C]">
              Due {formatINR(data.paymentStatus.balance)}
            </span>
          ) : (
            <span
              className={`inline-flex items-center gap-1.5 rounded border px-2 py-0.5 font-mono text-[11px] font-semibold uppercase ${
                allSerialsVerified
                  ? "border-[#A7F3D0] bg-[#ECFDF5] text-[#047857]"
                  : "border-slate-300 bg-[#F1F5F9] text-slate-700"
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  allSerialsVerified ? "bg-[#059669]" : "bg-slate-500"
                }`}
                aria-hidden="true"
              />
              {allSerialsVerified ? "Paid · Verified" : "Scan Pending"}
            </span>
          )}
        </div>
      </div>

      {error && <ErrorBanner message={error} onRetry={() => void refetch()} />}

      {done || data.status === "WALK_OUT" ? (
        <div className="rounded-xl border border-[#A7F3D0] bg-[#ECFDF5] p-6 text-center space-y-2.5">
          <CheckCircle2 className="h-8 w-8 text-[#059669] mx-auto" aria-hidden="true" />
          <p className="text-base font-semibold text-slate-900">Gate Walk-Out Completed</p>
          <p className="text-xs text-[#047857]">
            Recorded for <span className="font-mono font-semibold">{data.invoiceNo}</span> and floor bin stock deducted.
          </p>
          <div className="pt-2 flex flex-col gap-2">
            <Link
              href={queueHref}
              className="h-11 rounded-lg bg-slate-900 text-white text-sm font-semibold inline-flex items-center justify-center"
            >
              Back to Outward Queue
            </Link>
            <Link
              href={backHref}
              className="h-10 rounded-lg border border-slate-300 bg-white text-xs font-medium text-slate-700 inline-flex items-center justify-center"
            >
              View Delivery Detail
            </Link>
          </div>
        </div>
      ) : !available ? (
        <div className="rounded-xl border border-[#FDE68A] bg-[#FFFBEB] p-5 text-center space-y-2">
          <AlertTriangle className="h-6 w-6 text-[#B45309] mx-auto" aria-hidden="true" />
          <p className="text-sm font-semibold text-slate-900">
            Counter Walk-Out unavailable in status {data.status}
          </p>
          {data.isDummy && (
            <p className="text-xs text-[#92400E]">
              No floor warehouse matched this invoice number.
            </p>
          )}
          <div className="pt-1">
            <Link href={backHref} className="text-xs font-semibold text-slate-900 underline">
              Open Delivery Detail
            </Link>
          </div>
        </div>
      ) : (
        <>
          {/* Compact Customer Summary Strip */}
          <div className="rounded-xl border border-slate-200 bg-white px-4 py-3 space-y-1">
            <div className="flex items-start justify-between gap-2">
              <p className="text-sm font-semibold text-slate-900">
                {data.customerName}
              </p>
              {data.invoiceAmount !== null && data.invoiceAmount !== undefined && (
                <span className="font-mono text-sm font-semibold text-slate-900 tabular-nums shrink-0">
                  {formatINR(data.invoiceAmount)}
                </span>
              )}
            </div>
            {data.customerPhone && (
              <p className="font-mono text-xs font-medium text-slate-700 tabular-nums">
                {data.customerPhone}
              </p>
            )}
            <p className="text-xs text-slate-500">
              {data.warehouse?.name ? `${data.warehouse.name} · ` : ""}
              Walk-Out{effectiveBoxPiece ? " · Box-Piece Carton" : ""}
            </p>
          </div>

          {/* Inline Save Customer Phone if not linked yet */}
          {!customerSaved && (
            <div className="rounded-xl border border-[#BFDBFE] bg-[#EFF6FF] p-3.5 space-y-2">
              <p className="text-xs font-semibold text-[#1E3A8A]">
                Save Customer Phone Before Handover
              </p>
              <div className="flex gap-2">
                <input
                  type="tel"
                  inputMode="tel"
                  value={effectivePhone}
                  onChange={(e) => {
                    setPhoneInput(e.target.value);
                    if (saveCustomerError) setSaveCustomerError("");
                  }}
                  placeholder="+91 98800 11223"
                  aria-label="Customer phone number"
                  className="flex-1 h-11 rounded-lg border border-slate-300 bg-white px-3 font-mono text-xs text-slate-900 tabular-nums focus:outline-none focus:border-slate-900"
                />
                <button
                  type="button"
                  disabled={savingCustomer || !hasPhoneDigits}
                  onClick={() => void handleSaveCustomer()}
                  className="h-11 px-3.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold inline-flex items-center gap-1.5 shrink-0 disabled:opacity-40 cursor-pointer"
                >
                  {savingCustomer ? (
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <UserPlus className="h-4 w-4" aria-hidden="true" />
                  )}
                  <span>Save</span>
                </button>
              </div>
              {hasPhoneDigits && !isValidMobile(effectivePhone) && (
                <p className="text-[11px] text-[#B45309]">
                  Non-standard length — will be saved as typed.
                </p>
              )}
              {saveCustomerError && (
                <p className="text-xs text-[#BE123C]" role="alert">
                  {saveCustomerError}
                </p>
              )}
            </div>
          )}

          {/* Scan + Box-Piece Switch + Line Item Cards + Exceptions */}
          <ScanHandoverCard
            deliveryId={id}
            onVerifiedChange={(verified) => {
              setAllSerialsVerified(verified);
              if (!verified) setChkAccessories(false);
            }}
            onBoxPieceChange={setBoxPieceActive}
            onRefreshParent={() => void refetch()}
          />

          {/* Two 48px Touch Gate Sign-Off Checkboxes */}
          <div className="space-y-2">
            <label className="min-h-[48px] flex items-center gap-3 rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={chkAccessories}
                onChange={(e) => setChkAccessories(e.target.checked)}
                className="h-5 w-5 rounded border-slate-300 accent-slate-900 shrink-0"
              />
              <span className="text-[13px] text-slate-900">
                Accessories, toolkit &amp; charger verified with customer
              </span>
            </label>
          </div>

          {submitError && (
            <div
              role="alert"
              className="rounded-xl border border-[#FECDD3] bg-[#FFF1F2] p-3 text-xs font-medium text-[#BE123C]"
            >
              {submitError}
            </div>
          )}
        </>
      )}

      {/* Sticky Safe-Area Bottom CTA */}
      {available && !done && data.status !== "WALK_OUT" && (
        <div className="fixed above-nav left-0 right-0 z-40 border-t border-slate-200 bg-white px-4 py-3 pb-safe">
          <div className="max-w-xl mx-auto space-y-1.5">
            {!canCompleteWalkout && (
              <p className="text-center text-xs text-slate-500">
                {!customerSaved
                  ? "Save customer phone above first"
                  : !allSerialsVerified
                    ? "Scan or verify frame barcode above"
                    : "Tick accessories check to complete"}
              </p>
            )}
            <button
              type="button"
              disabled={!canCompleteWalkout}
              onClick={() => void handleCompleteWalkout()}
              className="w-full h-12 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-sm font-semibold inline-flex items-center justify-center gap-2 transition-colors disabled:opacity-40 cursor-pointer"
            >
              {submitting ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <>
                  <span>Complete Gate Walk-Out</span>
                  <ArrowRight className="h-4 w-4" aria-hidden="true" />
                </>
              )}
            </button>
          </div>
        </div>
      )}

      <ActionConfirmation
        open={!!confirmation}
        onClose={() => {
          setConfirmation(null);
          router.push(queueHref);
        }}
        type={confirmation?.type || "success"}
        title={confirmation?.title || ""}
        referenceId={confirmation?.referenceId || ""}
        items={confirmation?.items}
        details={confirmation?.details}
      />
    </div>
  );
}

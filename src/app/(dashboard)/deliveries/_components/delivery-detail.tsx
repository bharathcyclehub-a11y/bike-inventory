"use client";

// The one delivery detail screen (plan 1609 R20, R24, R28, A24, A25, A29, A33). Rendered by
// /deliveries/[id], /deliveries/blr/[id] and /deliveries/outstation/[id]; only the back link
// differs. No Actions/Details tabs: everything is one scrolling screen, summary on top.

import { useState, useEffect } from "react";
import Link from "next/link";
import { AlertTriangle, ChevronDown } from "lucide-react";
import { ActionConfirmation } from "@/components/ui/action-confirmation";
import { ErrorBanner } from "@/components/ui/error-banner";
import { SkeletonList } from "@/components/ui/skeleton";
import { apiTry } from "@/lib/api-client";
import { usePermissions } from "@/lib/use-permissions";
import { createLogger } from "@/lib/logger";
import { StockShortLine } from "../[id]/_components/types";
import { useDelivery } from "../[id]/_components/use-delivery";
import { DetailHeader } from "../[id]/_components/detail-header";
import { SummaryCard } from "../[id]/_components/summary-card";
import { CustomerInfoCard } from "../[id]/_components/customer-info-card";
import { LineItemsCard } from "../[id]/_components/line-items-card";
import { DeliveryDateEditor } from "../[id]/_components/delivery-date-editor";
import { SelfFillLinkButton } from "../[id]/_components/self-fill-link-button";
import { DetailActions } from "../[id]/_components/detail-actions";
import { StockHoldCard } from "../[id]/_components/stock-hold-card";
import { OutwardComplianceCard } from "../[id]/_components/outward-compliance-card";
import { ScanHandoverCard } from "./scan-handover-card";

const log = createLogger("deliveries:detail");

type Confirmation = {
  type: "success" | "warning" | "error" | "info";
  title: string;
  referenceId: string;
  items?: Array<{ label: string; value: string }>;
  details?: string;
};

function statusLabel(status: string) {
  if (status === "WALK_OUT") return "Walk-out";
  if (status === "IN_TRANSIT") return "In Transit";
  return status.charAt(0) + status.slice(1).toLowerCase().replace(/_/g, " ");
}

interface DeliveryDetailProps {
  id: string;
  /** The list the detail was opened from (A29). */
  backHref: string;
}

export function DeliveryDetail({ id, backHref }: DeliveryDetailProps) {
  const { data, loading, error: loadError, refetch } = useDelivery(id);

  const [actionError, setActionError] = useState("");
  // Floor lines the last SCHEDULED/PACKED change could not hold (plan 1609 T5).
  const [stockShort, setStockShort] = useState<StockShortLine[]>([]);
  const [templates, setTemplates] = useState<Record<string, string>>({});
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const { can, loading: permsLoading } = usePermissions();

  useEffect(() => {
    if (permsLoading || !can("whatsapp_templates", "view")) return;
    void apiTry<Record<string, string>>("/api/whatsapp-templates").then((res) => {
      if (res.data) setTemplates(res.data);
    });
  }, [permsLoading, can]);

  const handleStatusChange = async (status: string, extra?: Record<string, unknown>) => {
    const res = await apiTry<{ stockShort?: StockShortLine[] }>(`/api/deliveries/${id}`, {
      method: "PUT",
      json: { status, ...extra },
    });
    if (res.error) {
      log.warn("status change refused", { deliveryId: id, status, httpStatus: res.status });
      setActionError(res.error);
      return;
    }
    const short = status === "SCHEDULED" || status === "PACKED" ? res.data?.stockShort ?? [] : [];
    setStockShort(short);
    log.info("status changed", { deliveryId: id, status, shortLines: short.length });
    void refetch();
    if (!data) return;

    const shortNote = short.length > 0
      ? `Stock not reserved — ${data.warehouse?.name || "the floor"} is short on ${short.length} item(s).`
      : undefined;
    if (status === "OUT_FOR_DELIVERY") {
      setConfirmation({
        type: "success",
        title: "Dispatched!",
        referenceId: data.invoiceNo,
        items: [
          { label: "Customer", value: data.customerName },
          { label: "Area", value: data.customerArea || "N/A" },
          { label: "Courier", value: (extra?.courierName as string) || data.courierName || "Direct" },
        ],
        details: "Send WhatsApp to customer for tracking",
      });
    } else {
      setConfirmation({
        type: short.length > 0 ? "warning" : "success",
        title: "Status Updated",
        referenceId: data.invoiceNo,
        items: [
          { label: "Customer", value: data.customerName },
          { label: "New Status", value: statusLabel(status) },
          { label: "Items", value: `${data.lineItems?.length || 0} items` },
        ],
        details: shortNote,
      });
    }
  };

  const handleRefetch = () => { void refetch(); };

  if (loading) {
    return (
      <div className="py-2">
        <SkeletonList count={5} type="card" />
      </div>
    );
  }

  if (!data) {
    return (
      <div className="text-center py-12 px-4">
        <p className="text-sm text-slate-500 mb-2">{loadError || "Not found"}</p>
        <div className="flex items-center justify-center gap-4">
          {loadError && (
            <button onClick={handleRefetch} className="text-blue-600 text-sm underline">Retry</button>
          )}
          <Link href={backHref} className="text-blue-600 text-sm">Back</Link>
        </div>
      </div>
    );
  }

  // A Dummy is read-only: the read-only cards stay, every write surface is withheld (A41c).
  // The customer card hides Save Customer on a Dummy itself.
  // "Customer saved" is the database link, the same on every device (plan 1609 A2).
  const isDummy = data.isDummy;
  const customerSaved = !!data.customerId;

  return (
    <div className="min-w-0 max-w-xl mx-auto lg:max-w-6xl space-y-3 pb-10">
      {actionError && (
        <div className="bg-red-50 border border-red-200 rounded-xl p-3 text-xs text-red-700 flex items-center justify-between gap-2" role="alert">
          <span>{actionError}</span>
          <button type="button" onClick={() => setActionError("")} className="underline font-semibold shrink-0 cursor-pointer">
            dismiss
          </button>
        </div>
      )}

      {loadError && (
        <ErrorBanner message={loadError} onRetry={handleRefetch} />
      )}

      <DetailHeader data={data} backHref={backHref} />

      {isDummy && (
        <div className="flex items-start gap-2.5 bg-red-50 border border-red-200 rounded-xl p-3.5" role="alert">
          <AlertTriangle className="h-4 w-4 text-red-600 shrink-0 mt-0.5" aria-hidden="true" />
          <p className="text-sm text-red-900 font-medium">
            Dummy delivery — no floor warehouse matched this invoice number. No actions are available.
          </p>
        </div>
      )}

      <SummaryCard data={data} />

      {data.hasBoxPiece && (
        <div className="flex items-center gap-2 rounded-xl border border-[#BFDBFE] bg-[#EFF6FF] px-3.5 py-2.5 text-xs font-semibold text-[#1D4ED8]">
          <span className="h-1.5 w-1.5 rounded-full bg-[#2563EB] shrink-0" aria-hidden="true" />
          <span>Box-Piece Carton Outward (Unassembled)</span>
          <span className="font-normal text-slate-600 truncate">
            — {data.invoiceNo}
          </span>
        </div>
      )}

      {/* Two-Column Workbench Split: On mobile (`order-first lg:order-none`), Scan & Dispatch Execution comes FIRST! */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        <div className={`${isDummy ? "lg:col-span-12" : "lg:col-span-7 xl:col-span-8"} min-w-0`}>
          {!isDummy && (
            <ScanHandoverCard deliveryId={id} onRefreshParent={handleRefetch} />
          )}

          {!customerSaved && (
            <CustomerInfoCard data={data} onSaved={handleRefetch} />
          )}

          <LineItemsCard lineItems={data.lineItems} />

          {!isDummy && (
            <>
              <StockHoldCard
                data={data}
                deliveryId={id}
                knownShort={stockShort}
                onReserved={() => {
                  setStockShort([]);
                  handleRefetch();
                }}
              />

              <details className="group mt-3 rounded-xl border border-slate-200 bg-white">
                <summary className="flex items-center justify-between gap-2 px-3.5 py-3 text-xs font-semibold text-slate-700 cursor-pointer list-none">
                  <span>E-Way Bill &amp; Returns</span>
                  <ChevronDown className="h-4 w-4 text-slate-400 transition-transform group-open:rotate-180" aria-hidden="true" />
                </summary>
                <div className="px-3.5 pb-3.5 pt-1 border-t border-slate-100">
                  <OutwardComplianceCard delivery={data} onDeliveryRefresh={handleRefetch} />
                </div>
              </details>
            </>
          )}
        </div>

        {!isDummy && (
          <div className="order-first lg:order-none lg:col-span-5 xl:col-span-4 min-w-0 lg:sticky lg:top-20">
            {(data.status === "PENDING" || data.status === "VERIFIED") && (
              <SelfFillLinkButton
                deliveryId={id}
                customerPhone={data.customerPhone}
                customerSaved={customerSaved}
                selfFillCompletedAt={data.selfFillCompletedAt}
              />
            )}

            <div className="mb-3">
              <DetailActions
                data={data}
                deliveryId={id}
                customerSaved={customerSaved}
                templates={templates}
                onStatusChange={handleStatusChange}
                onRefetch={handleRefetch}
                onStockShort={setStockShort}
                onError={setActionError}
                onConfirmation={setConfirmation}
              />
            </div>

            <DeliveryDateEditor data={data} deliveryId={id} onSaved={handleRefetch} onError={setActionError} />
          </div>
        )}
      </div>

      <ActionConfirmation
        open={!!confirmation}
        onClose={() => setConfirmation(null)}
        type={confirmation?.type || "success"}
        title={confirmation?.title || ""}
        referenceId={confirmation?.referenceId || ""}
        items={confirmation?.items}
        details={confirmation?.details}
      />

      {/* Bottom padding for nav bar */}
      <div className="h-20" />
    </div>
  );
}

"use client";

import Link from "next/link";
import { ArrowLeft, Globe, MapPin, RotateCcw, Warehouse } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { getStatusColor, getStatusLabel } from "@/lib/status-colors";
import { zoneLabel } from "@/lib/deliveries/zone";
import {
  DeliveryData,
  isOutstationDelivery,
  BANGALORE_STEPS,
  OUTSTATION_STEPS,
  COURIER_STEPS,
} from "./types";

interface DetailHeaderProps {
  data: DeliveryData;
  /** The list this detail was opened from: /deliveries, /deliveries/blr or /deliveries/outstation (A29). */
  backHref: string;
}

export function DetailHeader({ data, backHref }: DetailHeaderProps) {
  const isOuts = isOutstationDelivery(data);
  const isCourierFlow = isOuts && ["VERIFIED", "PACKED", "SHIPPED", "IN_TRANSIT"].includes(data.status);
  const activeSteps = isCourierFlow ? COURIER_STEPS : isOuts ? OUTSTATION_STEPS : BANGALORE_STEPS;
  const stepIdx = activeSteps.indexOf(data.status);

  const activeStepName = (step: string) =>
    step === "OUT_FOR_DELIVERY"
      ? "Out"
      : step === "IN_TRANSIT"
      ? "Transit"
      : step.charAt(0) + step.slice(1).toLowerCase().replace(/_/g, " ");

  const statusDotColor =
    data.status === "DELIVERED" || data.status === "WALK_OUT"
      ? "bg-emerald-600"
      : data.status === "FLAGGED"
      ? "bg-red-600"
      : data.status === "OUT_FOR_DELIVERY" || data.status === "SHIPPED" || data.status === "IN_TRANSIT"
      ? "bg-amber-600"
      : "bg-blue-600";

  return (
    <div className="space-y-2.5">
      {/* Header row — Stitch Screen 4 mobile top bar */}
      <div className="flex items-center justify-between gap-2 min-h-[44px]">
        <div className="flex items-center gap-2 min-w-0">
          <Link
            href={backHref}
            className="inline-flex h-11 w-11 -ml-2 items-center justify-center rounded-xl text-slate-700 hover:bg-slate-100 active:bg-slate-200 focus-ring shrink-0"
            aria-label="Back to Outward & Dispatch"
          >
            <ArrowLeft className="h-5 w-5" />
          </Link>
          <h1 className="font-mono text-base font-bold tracking-tight text-slate-900 truncate tabular-nums">
            {data.invoiceNo}
          </h1>
        </div>

        <Badge
          className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[11px] font-bold uppercase tracking-wider shrink-0 ${getStatusColor(data.status)}`}
        >
          <span className={`h-1.5 w-1.5 rounded-full ${statusDotColor}`} aria-hidden="true" />
          {getStatusLabel(data.status)}
        </Badge>
      </div>

      {/* Context strip (Floor, Zone, Flags) */}
      <div className="flex flex-wrap items-center gap-1.5">
        {data.isDummy ? (
          <Badge variant="danger" className="text-[11px]">Dummy</Badge>
        ) : data.warehouse ? (
          <span
            className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700 max-w-[11rem]"
            title={data.warehouse.name}
          >
            <Warehouse className="h-3 w-3 text-slate-400 shrink-0" aria-hidden="true" />
            <span className="truncate">{data.warehouse.name}</span>
          </span>
        ) : null}

        {data.deliveryZone === "OUTSTATION" ? (
          <span className="inline-flex items-center gap-1 rounded-md border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-800">
            <Globe className="h-3 w-3 shrink-0" aria-hidden="true" />
            {zoneLabel(data.deliveryZone)}
          </span>
        ) : (
          <span className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700">
            <MapPin className="h-3 w-3 text-slate-400 shrink-0" aria-hidden="true" />
            {zoneLabel(data.deliveryZone)}
          </span>
        )}

        {data.reversePickup && (
          <Badge variant="info" className="text-[11px]">
            <RotateCcw className="h-3 w-3 mr-1" />Reverse
          </Badge>
        )}
      </div>

      {/* Progress Steps — compact indicator */}
      {!["FLAGGED", "WALK_OUT", "PREBOOKED", "PENDING"].includes(data.status) && (
        <div className="flex items-center gap-1 pt-0.5">
          {activeSteps.map((step, i) => (
            <div key={step} className="flex-1 min-w-0">
              <div
                className={`h-1 rounded-full ${
                  i <= stepIdx ? (isOuts ? "bg-amber-500" : "bg-blue-600") : "bg-slate-200"
                }`}
              />
              <p
                className={`text-[10px] mt-1 text-center truncate ${
                  i <= stepIdx
                    ? isOuts
                      ? "text-amber-700 font-semibold"
                      : "text-blue-700 font-semibold"
                    : "text-slate-400"
                }`}
              >
                {activeStepName(step)}
              </p>
            </div>
          ))}
        </div>
      )}

      {data.status === "PENDING" && (
        <div className="flex items-center gap-1 pt-0.5">
          {BANGALORE_STEPS.map((step, i) => (
            <div key={step} className="flex-1 min-w-0">
              <div className={`h-1 rounded-full ${i === 0 ? "bg-blue-600" : "bg-slate-200"}`} />
              <p
                className={`text-[10px] mt-1 text-center truncate ${
                  i === 0 ? "text-blue-700 font-semibold" : "text-slate-400"
                }`}
              >
                {activeStepName(step)}
              </p>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

"use client";

import { useState } from "react";
import { Bike, CheckCircle2, Info, Package, PackageCheck, RotateCcw, ShieldCheck, Wrench, Zap } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { LineItem, formatINR } from "./types";
import { classifyInvoiceLine, type OutwardItemClass } from "@/lib/deliveries/item-class";

interface LineItemsCardProps {
  lineItems: LineItem[] | null;
}

const CLASS_ICON: Record<OutwardItemClass, { icon: typeof Bike; color: string; label: string }> = {
  BICYCLE: { icon: Bike, color: "text-blue-600", label: "Cycle" },
  SECOND_HAND: { icon: RotateCcw, color: "text-purple-600", label: "Second-Hand" },
  SPARE_ACCESSORY: { icon: Package, color: "text-emerald-600", label: "Spare/Acc" },
  SERVICE: { icon: Wrench, color: "text-slate-500", label: "Service" },
};

export function LineItemsCard({ lineItems }: LineItemsCardProps) {
  const [packedSet, setPackedSet] = useState<Set<string>>(new Set());
  const [showRules, setShowRules] = useState(false);

  if (!lineItems || lineItems.length === 0) return null;

  const hasEBike = lineItems.some((item) =>
    /e-cycle|ebike|e-bike|electric|emotorad|hero lectro|toutche|ampere/i.test(`${item.name} ${item.sku}`)
  );

  const toggleItem = (key: string) => {
    setPackedSet((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const classifiedLines = lineItems.map((item) => ({
    ...item,
    classification: classifyInvoiceLine(item),
  }));

  const totalCheckCount = lineItems.length + (hasEBike ? 1 : 0);

  return (
    <Card className="mb-3 border-slate-300 shadow-xs">
      <CardContent className="p-3">
        <div className="flex items-center justify-between mb-2 gap-2">
          <p className="text-xs font-semibold text-slate-800 flex items-center gap-1.5">
            <PackageCheck className="h-3.5 w-3.5 text-slate-600 shrink-0" />
            <span>Items ({packedSet.size}/{totalCheckCount})</span>
          </p>
          <button
            type="button"
            onClick={() => setShowRules((v) => !v)}
            aria-label="Toggle outward rules"
            title="Outward rules"
            className="h-7 w-7 rounded-lg border border-slate-200 bg-slate-50 text-slate-500 hover:bg-slate-100 inline-flex items-center justify-center shrink-0 cursor-pointer"
          >
            <Info className="h-3.5 w-3.5" />
          </button>
        </div>

        {showRules && (
          <div className="mb-2.5 rounded-lg border border-blue-200 bg-blue-50/60 p-2.5 text-[11px] space-y-1 text-slate-700">
            <p className="font-semibold text-blue-900 flex items-center gap-1">
              <ShieldCheck className="h-3.5 w-3.5 text-blue-600" />
              Outward Policy
            </p>
            <p>• <strong>Bicycles:</strong> Frame sticker (<code className="font-mono">U-xxxxxx</code>) + stock hold.</p>
            <p>• <strong>Second-Hand:</strong> <code className="font-mono">SH-xxxx</code> registry check.</p>
            <p>• <strong>Spares/Acc:</strong> Catalog quantity check.</p>
            <p>• <strong>Service:</strong> Non-stock (no hold).</p>
          </div>
        )}

        <div className="space-y-1.5">
          {classifiedLines.map((item, i) => {
            const key = `item-${i}`;
            const checked = packedSet.has(key);
            const cls = item.classification;
            const meta = CLASS_ICON[cls.itemClass];
            const ClassIcon = meta.icon;
            return (
              <button
                key={key}
                type="button"
                onClick={() => toggleItem(key)}
                className={`w-full flex items-center justify-between text-left rounded-lg px-2.5 py-2 border transition-colors ${
                  checked
                    ? "bg-emerald-50/70 border-emerald-300"
                    : "bg-slate-50/70 border-slate-200 hover:bg-slate-100/70"
                }`}
              >
                <div className="flex items-start gap-2 min-w-0">
                  <CheckCircle2
                    className={`h-4 w-4 shrink-0 mt-0.5 ${checked ? "text-emerald-600" : "text-slate-300"}`}
                  />
                  <div className="min-w-0">
                    <p className="text-xs font-medium text-slate-900 truncate">{item.name}</p>
                    <p className="text-[11px] text-slate-500 tabular-nums mt-0.5 flex items-center gap-1.5">
                      <ClassIcon className={`h-3 w-3 shrink-0 ${meta.color}`} aria-label={meta.label} />
                      <span className="truncate font-mono">{item.sku}</span>
                      <span>· ×{item.quantity}</span>
                    </p>
                  </div>
                </div>
                {item.rate > 0 && (
                  <p className="text-xs font-semibold text-slate-700 shrink-0 ml-2 tabular-nums">
                    {formatINR(item.rate * item.quantity)}
                  </p>
                )}
              </button>
            );
          })}
          {hasEBike && (
            <button
              type="button"
              onClick={() => toggleItem("ebike-charger")}
              className={`w-full flex items-center justify-between text-left rounded-lg px-2.5 py-2 border transition-colors ${
                packedSet.has("ebike-charger")
                  ? "bg-emerald-50/70 border-emerald-300"
                  : "bg-amber-50 border-amber-200 hover:bg-amber-100/60"
              }`}
            >
              <div className="flex items-center gap-2 min-w-0">
                <CheckCircle2
                  className={`h-4 w-4 shrink-0 ${
                    packedSet.has("ebike-charger") ? "text-emerald-600" : "text-amber-500"
                  }`}
                />
                <p className="text-xs font-semibold text-amber-900 flex items-center gap-1 truncate">
                  <Zap className="h-3.5 w-3.5 text-amber-600 shrink-0" />
                  <span className="truncate">E-Cycle Charger, Keys &amp; Battery Kit</span>
                </p>
              </div>
            </button>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

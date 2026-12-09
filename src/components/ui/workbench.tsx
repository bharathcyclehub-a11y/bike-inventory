import * as React from "react";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * Shared Stitch Workbench Header (`S002 W`, `S041 W`, `S019 W`, `S125 W`).
 * Renders module eyebrow/breadcrumb, high-contrast title, live badge, subtitle, and primary/secondary actions.
 */
export interface WorkbenchHeaderProps {
  eyebrow?: string;
  title: React.ReactNode;
  badge?: React.ReactNode;
  subtitle?: React.ReactNode;
  backHref?: string;
  backLabel?: string;
  actions?: React.ReactNode;
  className?: string;
}

export function WorkbenchHeader({
  eyebrow: _eyebrow,
  title,
  badge,
  subtitle: _subtitle,
  backHref,
  backLabel = "Back",
  actions,
  className,
}: WorkbenchHeaderProps) {
  void _eyebrow;
  void _subtitle;
  return (
    <div className={cn("flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3", className)}>
      <div className="min-w-0">
        {backHref && (
          <Link
            href={backHref}
            className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-500 hover:text-slate-900 mb-1.5 focus-ring"
          >
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{backLabel}</span>
          </Link>
        )}
        <div className="flex items-center gap-2.5 flex-wrap">
          <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-[#18283e] text-balance">
            {title}
          </h1>
          {badge}
        </div>
      </div>

      {actions && (
        <div className="flex items-center gap-2 flex-wrap sm:shrink-0 w-full sm:w-auto">
          {actions}
        </div>
      )}
    </div>
  );
}

export type KpiTone = "neutral" | "danger" | "warning" | "success" | "info";

export interface KpiTileProps {
  label: string;
  value: React.ReactNode;
  hint?: React.ReactNode;
  badge?: React.ReactNode;
  icon?: React.ReactNode;
  tone?: KpiTone;
  href?: string;
  onClick?: () => void;
  active?: boolean;
  className?: string;
}

const KPI_TONE_BORDER: Record<KpiTone, string> = {
  neutral: "border-[#dce3ed] bg-white shadow-[0_3px_12px_rgba(20,36,59,0.03)]",
  danger: "border-[#ecc4ca] bg-[#fff0f1]/70",
  warning: "border-[#efdca7] bg-[#fff6dd]/75",
  success: "border-[#bedfcd] bg-[#e9f6ef]/75",
  info: "border-[#d5e4ff] bg-[#edf4ff]/75",
};

const KPI_TONE_VALUE: Record<KpiTone, string> = {
  neutral: "text-[#18283e]",
  danger: "text-[#b32432]",
  warning: "text-[#865400]",
  success: "text-[#11633e]",
  info: "text-[#185ad8]",
};

const KPI_TONE_ICON: Record<KpiTone, string> = {
  neutral: "bg-[#f0f3f7] text-[#526178]",
  danger: "bg-[#ffe2e5] text-[#b32432]",
  warning: "bg-[#fceec7] text-[#865400]",
  success: "bg-[#d5efe1] text-[#11633e]",
  info: "bg-[#dbe7ff] text-[#185ad8]",
};

export function KpiTile({
  label,
  value,
  hint,
  badge,
  icon,
  tone = "neutral",
  href,
  onClick,
  active,
  className,
}: KpiTileProps) {
  const inner = (
    <div
      className={cn(
        "rounded-[10px] border p-2.5 sm:p-3.5 h-full flex flex-col justify-between gap-1.5 sm:gap-2 transition-colors",
        KPI_TONE_BORDER[tone],
        active && "ring-2 ring-[#185ad8] border-[#185ad8]",
        (href || onClick) && "hover:border-[#9cbeff] cursor-pointer",
        className
      )}
    >
      <div className="flex items-start justify-between gap-1.5">
        <span className="text-[10px] sm:text-[11px] font-semibold uppercase tracking-[0.04em] text-slate-500 leading-tight">
          {label}
        </span>
        {icon && (
          <span
            className={cn(
              "h-6 w-6 sm:h-7 sm:w-7 rounded-md inline-flex items-center justify-center shrink-0",
              KPI_TONE_ICON[tone]
            )}
            aria-hidden="true"
          >
            {icon}
          </span>
        )}
      </div>
      <div>
        <p className={cn("text-lg sm:text-2xl font-bold tabular-nums tracking-tight leading-none", KPI_TONE_VALUE[tone])}>
          {value}
        </p>
        {(hint || badge) && (
          <div className="mt-1.5 flex items-center justify-between gap-2 text-[11px] text-slate-500">
            {hint ? <span className="truncate">{hint}</span> : <span />}
            {badge}
          </div>
        )}
      </div>
    </div>
  );

  if (href) {
    return (
      <Link href={href} className="block h-full focus-ring rounded-lg">
        {inner}
      </Link>
    );
  }
  if (onClick) {
    return (
      <button type="button" onClick={onClick} className="w-full text-left h-full focus-ring rounded-lg">
        {inner}
      </button>
    );
  }
  return inner;
}

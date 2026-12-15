"use client";

import Link from "next/link";
import {
  Package,
  TrendingUp,
  ShoppingCart,
  Receipt,
  Calendar,
  Percent,
  ArrowRight,
  Clock,
  AlertCircle,
  Wrench,
  ArrowRightLeft,
  Truck,
  BarChart3,
  Sparkles,
} from "lucide-react";
import { WorkbenchHeader } from "@/components/ui/workbench";

const reports = [
  {
    title: "Stock Value",
    description: "Total inventory value by category, brand, inbound, and pending dispatch",
    href: "/reports/stock-value",
    icon: Package,
  },
  {
    title: "Movement Analysis",
    description: "Fast, slow, and dead stock velocity identification across date windows",
    href: "/reports/movement",
    icon: TrendingUp,
  },
  {
    title: "Inventory Ageing",
    description: "Receipt age bands (0-30, 31-60, 61-90, 91-180, 180+) & Age Unknown",
    href: "/reports/ageing",
    icon: Clock,
  },
  {
    title: "Purchase Report",
    description: "Vendor-wise purchase volume, order counts, and pending payables",
    href: "/reports/purchase",
    icon: ShoppingCart,
  },
  {
    title: "Expense Summary",
    description: "Breakdown by who paid, store location, and expense category",
    href: "/reports/expense-summary",
    icon: Receipt,
  },
  {
    title: "CD Discount Summary",
    description: "Cash discount eligible, earned, and missed across vendor terms",
    href: "/reports/cd-summary",
    icon: Percent,
  },
  {
    title: "Daily Activity",
    description: "Today's inwards, outwards, vendor payments, transfers, and expenses",
    href: "/reports/daily",
    icon: Calendar,
    tag: "Today",
  },
  {
    title: "Lost Sales Capture",
    description: "Log unavailable model, size, colour, quantity, and customer outcome",
    href: "/reports/lost-sales",
    icon: AlertCircle,
  },
  {
    title: "Assembly Productivity & QC",
    description: "P1: Mechanic output, first-attempt QC pass rate, and priority queue",
    href: "/reports/p1/assembly",
    icon: Wrench,
    tag: "P1",
  },
  {
    title: "Replenishment & Cover",
    description: "P1: Floor vs godown replenishment, days of cover, and reorder/stop-buy",
    href: "/reports/p1/replenishment",
    icon: ArrowRightLeft,
    tag: "P1",
  },
  {
    title: "Batches, Turnaround & Transfers",
    description: "P1: Delivery batches, walk-out vs vehicle turnaround, and transfer delays",
    href: "/reports/p1/deliveries",
    icon: Truck,
    tag: "P1",
  },
  {
    title: "Brand Margin, Vendors & POs",
    description: "P1: Brand profitability, vendor SLA, and 30/60/90d batch sell-through",
    href: "/reports/p1/purchasing",
    icon: BarChart3,
    tag: "P1",
  },
  {
    title: "P2 Intelligence & Planning",
    description: "P2: Assistant, product lifecycle, PO audit, PO drafts, forecast & ₹10L planner",
    href: "/reports/p2",
    icon: Sparkles,
    tag: "P2",
  },
];

export default function ReportsPage() {
  return (
    <div className="space-y-4">
      <WorkbenchHeader
        eyebrow="Intelligence & Ledger"
        title="Reports"
        subtitle="Inventory valuation, stock velocity, vendor purchases, expenses, and cash discounts"
      />

      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3.5">
        {reports.map((report) => {
          const Icon = report.icon;
          return (
            <Link
              key={report.href}
              href={report.href}
              className="group block rounded-lg border border-slate-200 bg-white p-4 sm:p-5 hover:border-slate-400 transition-colors focus-ring"
            >
              <div className="flex flex-col justify-between gap-4 h-full min-h-[112px]">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-center gap-2.5">
                    <span
                      className="h-9 w-9 rounded-md bg-slate-100 text-slate-700 group-hover:bg-[#185ad8] group-hover:text-white inline-flex items-center justify-center shrink-0 transition-colors"
                      aria-hidden="true"
                    >
                      <Icon className="h-4 w-4" />
                    </span>
                    {report.tag && (
                      <span className="inline-flex items-center rounded px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wider bg-red-50 text-red-700 border border-red-200">
                        {report.tag}
                      </span>
                    )}
                  </div>
                  <ArrowRight
                    className="h-4 w-4 text-slate-400 group-hover:text-slate-900 group-hover:translate-x-0.5 transition-all shrink-0 mt-1"
                    aria-hidden="true"
                  />
                </div>

                <div>
                  <h2 className="text-sm font-bold text-slate-900 tracking-tight">
                    {report.title}
                  </h2>
                  <p className="text-xs text-slate-500 mt-1 leading-relaxed">
                    {report.description}
                  </p>
                </div>
              </div>
            </Link>
          );
        })}
      </div>
    </div>
  );
}

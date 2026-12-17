"use client";

import { Suspense, useState, useEffect, use } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { CreditCard, Phone, MessageSquare } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { WorkbenchHeader, KpiTile } from "@/components/ui/workbench";
import { SkeletonList } from "@/components/ui/skeleton";
import { apiTry } from "@/lib/api-client";

interface BillDetail {
  id: string;
  billNo: string;
  vendorId: string;
  amount: number;
  paidAmount: number;
  creditApplied?: number;
  returnApplied?: number;
  effectiveBalance?: number;
  computedStatus?: string;
  isOverdue?: boolean;
  status: string;
  billDate: string;
  dueDate: string;
  lastFollowedUp?: string;
  nextFollowUpDate?: string;
  followUpNotes?: string;
  notes?: string;
  vendor: { name: string; code: string; phone?: string; whatsappNumber?: string; paymentTermDays?: number };
  vendorBalance?: number;
  payments: Array<{
    id: string;
    amount: number;
    cdDiscountAmount?: number;
    paymentMode: string;
    paymentDate: string;
    referenceNo?: string;
  }>;
}

interface CdEligibility {
  eligible: boolean;
  reason?: string;
  cdPercentage?: number;
  daysRemaining?: number;
  discountAmount?: number;
}

function formatCurrency(amount: number) {
  return new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 }).format(amount);
}

export default function BillDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  return (
    <Suspense fallback={<SkeletonList count={5} type="card" />}>
      <BillDetailScreen id={id} />
    </Suspense>
  );
}

function BillDetailScreen({ id }: { id: string }) {
  const searchParams = useSearchParams();
  const fromParam = searchParams.get("from");
  const backHref = fromParam && fromParam.startsWith("/") ? fromParam : "/bills";
  const backLabel = backHref.startsWith("/vendors")
    ? "Vendor Detail"
    : backHref.startsWith("/accounts/payables")
      ? "Payables"
      : "Purchase Bills";

  const [bill, setBill] = useState<BillDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [cdInfo, setCdInfo] = useState<CdEligibility | null>(null);

  useEffect(() => {
    apiTry<BillDetail>(`/api/bills/${id}`)
      .then(({ data }) => {
        if (data) setBill(data);
      })
      .finally(() => setLoading(false));

    apiTry<CdEligibility>(`/api/bills/${id}/cd-eligibility`).then(({ data }) => {
      if (data) setCdInfo(data);
    });
  }, [id]);

  if (loading) {
    return (
      <div className="pt-2">
        <SkeletonList count={5} type="card" />
      </div>
    );
  }

  if (!bill) return (
    <div className="text-center py-12">
      <p className="text-sm text-slate-400">Bill not found</p>
      <Link href="/bills" className="text-sm text-blue-600 hover:underline mt-2 inline-block">
        Back to Bills
      </Link>
    </div>
  );

  const remaining =
    bill.effectiveBalance !== undefined
      ? bill.effectiveBalance
      : Math.max(0, bill.amount - bill.paidAmount - (bill.creditApplied || 0) - (bill.returnApplied || 0));
  const appDueDate = new Date(bill.dueDate);
  const isOverdue = bill.isOverdue ?? (appDueDate < new Date() && remaining > 0);
  const settledAmount = bill.paidAmount + (bill.creditApplied || 0) + (bill.returnApplied || 0);
  const paidPercent = bill.amount > 0 ? Math.min(100, (settledAmount / bill.amount) * 100) : 100;

  const whatsappLink = bill.vendor.whatsappNumber
    ? `https://wa.me/91${bill.vendor.whatsappNumber.replace(/\D/g, "").slice(-10)}?text=${encodeURIComponent(
        `Reminder: Bill ${bill.billNo} for ${formatCurrency(remaining)} is ${isOverdue ? "overdue" : "pending"}. Due: ${appDueDate.toLocaleDateString("en-IN")}. Please arrange payment. Thank you.`
      )}`
    : null;

  return (
    <div className="space-y-4">
      <WorkbenchHeader
        backHref={backHref}
        backLabel={backLabel}
        eyebrow={bill.vendor.name}
        title={<span className="tabular-nums">{bill.billNo}</span>}
        badge={
          <Badge variant={bill.status === "PAID" ? "success" : isOverdue ? "danger" : "warning"}>
            {isOverdue ? "OVERDUE" : bill.status.replace(/_/g, " ")}
          </Badge>
        }
        subtitle={
          bill.vendorBalance !== undefined ? (
            <span className={`tabular-nums font-medium ${bill.vendorBalance > 0 ? "text-red-700" : "text-green-700"}`}>
              Vendor Running Balance: {formatCurrency(bill.vendorBalance)}
            </span>
          ) : undefined
        }
      />

      {/* CD Status */}
      {cdInfo && cdInfo.eligible && (
        <div className="rounded-lg border border-green-200 bg-green-50 px-3.5 py-2.5 flex items-center justify-between">
          <span className="text-xs font-semibold text-green-800 tabular-nums">
            Cash Discount Eligible: {cdInfo.cdPercentage}% ({cdInfo.daysRemaining}d remaining)
          </span>
          <span className="text-xs font-bold text-green-700 tabular-nums">
            Save {formatCurrency(cdInfo.discountAmount || 0)}
          </span>
        </div>
      )}
      {cdInfo && !cdInfo.eligible && !cdInfo.reason && (
        <div className="rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2">
          <span className="text-xs text-slate-500">Cash Discount Window Expired</span>
        </div>
      )}

      {/* KPI Strip */}
      <div className="grid grid-cols-3 gap-2.5">
        <KpiTile label="Total Bill" value={formatCurrency(bill.amount)} tone="neutral" />
        <KpiTile label="Paid" value={formatCurrency(bill.paidAmount)} tone="success" />
        <KpiTile
          label="Balance Due"
          value={remaining > 0 ? formatCurrency(remaining) : "₹0"}
          tone={remaining > 0 ? "danger" : "success"}
        />
      </div>

      {/* Progress Bar & Dates Card */}
      <Card className={isOverdue ? "border-red-200" : ""}>
        <CardContent className="p-4 space-y-3">
          <div>
            <div className="flex items-center justify-between text-xs text-slate-500 mb-1.5 tabular-nums">
              <span>Settlement Progress</span>
              <span className="font-semibold text-slate-800">{Math.round(paidPercent)}%</span>
            </div>
            <div className="w-full bg-slate-100 rounded-full h-2">
              <div className="bg-green-600 h-2 rounded-full transition-all" style={{ width: `${paidPercent}%` }} />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3 pt-2 border-t border-slate-100 text-sm">
            <div>
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">Bill Date</span>
              <p className="font-semibold text-slate-900 tabular-nums mt-0.5">{new Date(bill.billDate).toLocaleDateString("en-IN")}</p>
            </div>
            <div>
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">Due Date</span>
              <p className={`font-semibold tabular-nums mt-0.5 ${isOverdue ? "text-red-700" : "text-slate-900"}`}>{appDueDate.toLocaleDateString("en-IN")}</p>
              <p className="text-[11px] text-slate-400 tabular-nums">{bill.vendor.paymentTermDays || 30} day terms</p>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Actions */}
      {remaining > 0 && (
        <div className="flex gap-2">
          <Link href={`/payments/new?vendorId=${bill.vendorId}&billId=${bill.id}`} className="flex-1">
            <Button variant="primary" className="w-full min-h-[48px] rounded-lg font-semibold">
              <CreditCard className="h-4 w-4 mr-1.5" /> Record Payment
            </Button>
          </Link>
          {whatsappLink && (
            <a href={whatsappLink} target="_blank" rel="noopener noreferrer" aria-label="Send WhatsApp reminder">
              <Button variant="outline" className="min-h-[48px] min-w-[48px] rounded-lg text-green-700 border-green-300 hover:bg-green-50">
                <MessageSquare className="h-4 w-4" />
              </Button>
            </a>
          )}
          {bill.vendor.phone && (
            <a href={`tel:${bill.vendor.phone}`} aria-label="Call vendor">
              <Button variant="outline" className="min-h-[48px] min-w-[48px] rounded-lg">
                <Phone className="h-4 w-4" />
              </Button>
            </a>
          )}
        </div>
      )}

      {/* Payment History */}
      <div>
        <h2 className="text-sm font-bold text-slate-900 mb-2">Payments ({bill.payments.length})</h2>
        <div className="space-y-2">
          {bill.payments.map((p) => (
            <Card key={p.id}>
              <CardContent className="p-3.5 flex items-center justify-between">
                <div>
                  <p className="text-sm font-bold text-green-700 tabular-nums">
                    {formatCurrency(p.amount)}
                    {p.cdDiscountAmount && p.cdDiscountAmount > 0 && (
                      <span className="text-xs font-semibold text-green-600 ml-1.5 tabular-nums">
                        + {formatCurrency(p.cdDiscountAmount)} CD
                      </span>
                    )}
                  </p>
                  <p className="text-xs text-slate-500 tabular-nums mt-0.5">
                    {p.paymentMode} · {new Date(p.paymentDate).toLocaleDateString("en-IN")}
                    {p.referenceNo ? <span className="font-mono"> · Ref: {p.referenceNo}</span> : ""}
                  </p>
                </div>
              </CardContent>
            </Card>
          ))}
          {bill.payments.length === 0 && (
            <Card>
              <CardContent className="py-6 text-center">
                <p className="text-xs text-slate-400">No payments recorded against this bill</p>
              </CardContent>
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}

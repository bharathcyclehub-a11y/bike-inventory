"use client";

import { Suspense, useState, useEffect, useRef, useCallback } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Camera, Loader2, CheckCircle2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent } from "@/components/ui/card";
import { WorkbenchHeader } from "@/components/ui/workbench";
import { SkeletonList } from "@/components/ui/skeleton";
import { apiTry } from "@/lib/api-client";

interface VendorOption { id: string; name: string; code: string; }
interface BillOption { id: string; billNo: string; amount: number; paidAmount: number; creditApplied?: number; returnApplied?: number; vendorId: string; billDate: string; dueDate: string; }

const PAYMENT_MODES = ["CASH", "CHEQUE", "NEFT", "RTGS", "UPI"];

function formatCurrency(amount: number) {
  return new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 }).format(amount);
}

function formatDate(d: string) {
  return new Date(d).toLocaleDateString("en-IN", { day: "numeric", month: "short" });
}

// Fuzzy match: check if beneficiary name partially matches vendor name
function fuzzyMatchVendor(beneficiary: string, vendors: VendorOption[]): VendorOption | null {
  if (!beneficiary) return null;
  const lower = beneficiary.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (lower.length < 3) return null;

  // Exact substring match
  const exactMatch = vendors.find((v) =>
    v.name.toLowerCase().includes(lower) || lower.includes(v.name.toLowerCase().replace(/[^a-z0-9]/g, ""))
  );
  if (exactMatch) return exactMatch;

  // Partial word match (3+ char segments)
  const words = beneficiary.toLowerCase().split(/\s+/).filter((w) => w.length >= 3);
  for (const word of words) {
    const match = vendors.find((v) => v.name.toLowerCase().includes(word));
    if (match) return match;
  }

  return null;
}

export default function NewPaymentPage() {
  return (
    <Suspense fallback={<SkeletonList count={4} type="card" />}>
      <NewPaymentForm />
    </Suspense>
  );
}

function NewPaymentForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const presetBillId = searchParams.get("billId") || "";
  const presetVendorId = searchParams.get("vendorId") || "";
  const beneficiaryParam = searchParams.get("beneficiary") || "";
  const fromParam = searchParams.get("from");
  const backHref = fromParam && fromParam.startsWith("/") ? fromParam : "/accounts";
  const fileRef = useRef<HTMLInputElement>(null);

  const [vendors, setVendors] = useState<VendorOption[]>([]);
  const [bills, setBills] = useState<BillOption[]>([]);
  const [vendorId, setVendorId] = useState(presetVendorId);
  // Multi-bill: allocations map (billId → allocated amount)
  const [billAllocations, setBillAllocations] = useState<Map<string, number>>(new Map());
  const [isAdvance, setIsAdvance] = useState(false);
  const [amount, setAmount] = useState("");
  const [paymentMode, setPaymentMode] = useState("CASH");
  const [paymentDate, setPaymentDate] = useState(new Date().toISOString().split("T")[0]);
  const [referenceNo, setReferenceNo] = useState("");
  const [notes, setNotes] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  // AI Screenshot state
  const [scanning, setScanning] = useState(false);
  const [scanResult, setScanResult] = useState<{
    vendorName: string | null;
    matchedVendorName: string | null;
    bankName: string | null;
    payerName: string | null;
  } | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);

  const billDueOf = (b: BillOption) =>
    Math.max(0, Math.round((b.amount - b.paidAmount - (b.creditApplied || 0) - (b.returnApplied || 0)) * 100) / 100);

  // Load vendors + try to match beneficiary
  useEffect(() => {
    apiTry<VendorOption[]>("/api/vendors?limit=500").then(({ data }) => {
      if (data) {
        setVendors(data);
        if (!presetVendorId && beneficiaryParam) {
          const match = fuzzyMatchVendor(beneficiaryParam, data);
          if (match) setVendorId(match.id);
        }
      }
    });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Load bills when vendor changes (sorted by dueDate asc — oldest first)
  useEffect(() => {
    if (!vendorId) { setBills([]); setBillAllocations(new Map()); return; }
    Promise.all([
      apiTry<BillOption[]>(`/api/bills?vendorId=${vendorId}&status=PENDING&limit=200`),
      apiTry<BillOption[]>(`/api/bills?vendorId=${vendorId}&status=PARTIALLY_PAID&limit=200`),
    ]).then(([pendingRes, partialRes]) => {
      const allBills: BillOption[] = [
        ...(pendingRes.data || []),
        ...(partialRes.data || []),
      ];
      allBills.sort((a, b) => new Date(a.dueDate).getTime() - new Date(b.dueDate).getTime());
      setBills(allBills);

      if (presetBillId) {
        const bill = allBills.find((b) => b.id === presetBillId);
        if (bill) {
          const remaining = billDueOf(bill);
          setBillAllocations(new Map([[bill.id, remaining]]));
          setAmount(String(remaining));
        }
      }
    });
  }, [vendorId]); // eslint-disable-line react-hooks/exhaustive-deps

  // FIFO auto-allocation: when amount changes, allocate to oldest bills first
  const autoAllocate = useCallback((totalAmount: number, billList: BillOption[]) => {
    const newAllocations = new Map<string, number>();
    let remaining = totalAmount;

    for (const bill of billList) {
      if (remaining <= 0) break;
      const billDue = billDueOf(bill);
      if (billDue <= 0) continue;
      const alloc = Math.min(remaining, billDue);
      newAllocations.set(bill.id, Math.round(alloc * 100) / 100);
      remaining -= alloc;
    }

    setBillAllocations(newAllocations);
  }, []);

  const handleAmountChange = (val: string) => {
    setAmount(val);
    const num = parseFloat(val);
    if (!isAdvance && !isNaN(num) && num > 0 && bills.length > 0) {
      autoAllocate(num, bills);
    } else if (isAdvance || isNaN(num) || num <= 0) {
      setBillAllocations(new Map());
    }
  };

  // Toggle a specific bill selection
  const toggleBill = (billId: string) => {
    const bill = bills.find((b) => b.id === billId);
    if (!bill) return;
    setIsAdvance(false);
    const newAllocations = new Map(billAllocations);
    if (newAllocations.has(billId)) {
      newAllocations.delete(billId);
    } else {
      newAllocations.set(billId, billDueOf(bill));
    }
    const total = Array.from(newAllocations.values()).reduce((s, a) => s + a, 0);
    setAmount(total > 0 ? String(Math.round(total * 100) / 100) : "");
    setBillAllocations(newAllocations);
  };

  const totalAllocated = Array.from(billAllocations.values()).reduce((s, a) => s + a, 0);
  const totalDue = bills.reduce((s, b) => s + billDueOf(b), 0);

  // AI Screenshot handler
  const handleScreenshot = async (file: File) => {
    setScanning(true);
    setError("");
    setScanResult(null);
    const url = URL.createObjectURL(file);
    setPreviewUrl(url);

    try {
      const formData = new FormData();
      formData.append("file", file);
      const res = await fetch("/api/payments/parse-screenshot", { method: "POST", body: formData });
      const data = await res.json();

      if (!data.success) { setError(data.error || "Failed to scan screenshot"); return; }

      const d = data.data;
      if (d.amount) setAmount(String(d.amount));
      if (d.paymentMode && PAYMENT_MODES.includes(d.paymentMode.toUpperCase())) {
        setPaymentMode(d.paymentMode.toUpperCase());
      } else if (d.paymentMode === "IMPS") {
        setPaymentMode("NEFT");
      }
      if (d.referenceNo) setReferenceNo(d.referenceNo);
      if (d.paymentDate) setPaymentDate(d.paymentDate);

      // Vendor matching: API match > client-side fuzzy match
      if (d.vendorId) {
        setVendorId(d.vendorId);
      } else if (d.vendorName && vendors.length > 0) {
        const fuzzy = fuzzyMatchVendor(d.vendorName, vendors);
        if (fuzzy) setVendorId(fuzzy.id);
      }

      const extraNotes: string[] = [];
      if (d.notes) extraNotes.push(d.notes);
      if (d.bankName) extraNotes.push(`Bank: ${d.bankName}`);
      if (d.payerName) extraNotes.push(`Paid by: ${d.payerName}`);
      if (extraNotes.length > 0) setNotes(extraNotes.join(" | "));

      setScanResult({
        vendorName: d.vendorName,
        matchedVendorName: d.matchedVendorName || (d.vendorId ? vendors.find(v => v.id === d.vendorId)?.name || null : null),
        bankName: d.bankName,
        payerName: d.payerName,
      });

      // Auto-allocate after amount is set
      if (d.amount && bills.length > 0) {
        autoAllocate(d.amount, bills);
      }
    } catch {
      setError("Failed to scan screenshot. Please try again.");
    } finally {
      setScanning(false);
    }
  };

  const clearScan = () => {
    setScanResult(null);
    setPreviewUrl(null);
    if (fileRef.current) fileRef.current.value = "";
  };

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!vendorId || !amount || !paymentDate) return;

    const payAmount = parseFloat(amount);

    setSubmitting(true);
    setError("");

    try {
      const allocArray = isAdvance
        ? []
        : Array.from(billAllocations.entries())
            .filter(([, amt]) => amt > 0)
            .map(([bId, amt]) => ({ billId: bId, amount: amt }));

      const { error: apiErr } = await apiTry("/api/payments", {
        method: "POST",
        json: {
          vendorId,
          isAdvance: isAdvance || allocArray.length === 0,
          billAllocations: allocArray.length > 0 ? allocArray : undefined,
          amount: payAmount,
          paymentMode,
          paymentDate,
          referenceNo,
          notes,
        },
      });
      if (apiErr) throw new Error(apiErr);
      router.push(backHref);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="space-y-4 max-w-2xl">
      <WorkbenchHeader
        backHref={backHref}
        backLabel={backHref.startsWith("/vendors") ? "Vendor Detail" : backHref.startsWith("/bills") ? "Bill" : "Accounts Hub"}
        eyebrow="Disbursements"
        title="Record Vendor Payment"
        subtitle="Scan a payment screenshot with AI or allocate a disbursement across open vendor bills (FIFO)."
      />

      {/* AI Screenshot Upload */}
      <div>
        <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp" className="hidden"
          onChange={(e) => { const file = e.target.files?.[0]; if (file) handleScreenshot(file); }} />

        {!scanResult && !scanning && (
          <button type="button" onClick={() => fileRef.current?.click()}
            className="w-full min-h-[48px] flex items-center justify-center gap-2 py-3 rounded-lg border-2 border-dashed border-slate-300 bg-white text-slate-800 text-sm font-semibold hover:border-slate-900 hover:bg-slate-50 transition-colors focus-ring">
            <Camera className="h-4 w-4 text-red-700" /> Upload Payment Screenshot (AI Auto-Fill)
          </button>
        )}

        {scanning && (
          <div className="w-full flex flex-col items-center gap-2 py-4 rounded-lg border border-slate-300 bg-slate-50">
            {previewUrl && (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={previewUrl} alt="Payment" className="h-24 rounded-lg object-contain mb-1" />
            )}
            <div className="flex items-center gap-2 text-slate-800">
              <Loader2 className="h-4 w-4 animate-spin text-red-700" />
              <span className="text-sm font-semibold">Scanning screenshot with AI...</span>
            </div>
          </div>
        )}

        {scanResult && (
          <div className="rounded-lg border border-green-200 bg-green-50 p-3.5">
            <div className="flex items-start justify-between mb-2">
              <div className="flex items-center gap-1.5">
                <CheckCircle2 className="h-4 w-4 text-green-700" />
                <span className="text-sm font-semibold text-green-900">Payment Details Extracted</span>
              </div>
              <button type="button" aria-label="Clear scan" onClick={clearScan} className="p-1 hover:bg-green-100 rounded">
                <X className="h-3.5 w-3.5 text-green-700" />
              </button>
            </div>
            {previewUrl && (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={previewUrl} alt="Payment" className="h-16 rounded-lg object-contain mb-2" />
            )}
            <div className="space-y-0.5 text-xs text-green-800">
              {scanResult.matchedVendorName && (
                <p>Vendor matched: <span className="font-semibold">{scanResult.matchedVendorName}</span></p>
              )}
              {!scanResult.matchedVendorName && scanResult.vendorName && (
                <p>Beneficiary: <span className="font-semibold">{scanResult.vendorName}</span> <span className="text-amber-700">(no match)</span></p>
              )}
              {scanResult.bankName && <p>Bank: {scanResult.bankName}</p>}
            </div>
          </div>
        )}
      </div>

      {error && <div className="bg-red-50 border border-red-200 text-red-700 text-sm p-3 rounded-lg">{error}</div>}

      <Card>
        <CardContent className="p-4 sm:p-5">
          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label htmlFor="pay-vendor" className="block text-xs font-semibold uppercase tracking-wider text-slate-600 mb-1">Vendor *</label>
              <select id="pay-vendor" value={vendorId}
                onChange={(e) => { setVendorId(e.target.value); setBillAllocations(new Map()); setAmount(""); }}
                className="flex h-10 min-h-[44px] w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:outline-none focus:border-slate-900 focus:ring-1 focus:ring-slate-900">
                <option value="">Select vendor...</option>
                {vendors.map((v) => (
                  <option key={v.id} value={v.id}>{v.name} ({v.code})</option>
                ))}
              </select>
            </div>

            <div>
              <label htmlFor="pay-amount" className="block text-xs font-semibold uppercase tracking-wider text-slate-600 mb-1">Amount (₹) *</label>
              <Input id="pay-amount" type="number" inputMode="decimal" placeholder="0.00" value={amount} onChange={(e) => handleAmountChange(e.target.value)}
                min="0.01" step="0.01" className="text-lg font-bold min-h-[44px] tabular-nums" />
              {vendorId && bills.length > 0 && (
                <p className="text-xs text-slate-500 mt-1 tabular-nums">
                  Total due: {formatCurrency(totalDue)}
                  {totalAllocated > 0 && <span className="text-green-700 font-semibold ml-1.5">· Allocating: {formatCurrency(totalAllocated)}</span>}
                </p>
              )}
              {vendorId && (
                <label className="mt-2 flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={isAdvance}
                    onChange={(e) => {
                      const next = e.target.checked;
                      setIsAdvance(next);
                      if (next) {
                        setBillAllocations(new Map());
                      } else {
                        const num = parseFloat(amount);
                        if (!isNaN(num) && num > 0 && bills.length > 0) autoAllocate(num, bills);
                      }
                    }}
                    className="h-4 w-4 rounded border-slate-300"
                  />
                  <span>Record as Vendor Advance / Unallocated Payment (do not apply to bills yet)</span>
                </label>
              )}
            </div>

            {/* Multi-bill allocation (FIFO auto-selected) */}
            {vendorId && !isAdvance && bills.length > 0 && (
              <div>
                <label className="block text-xs font-semibold uppercase tracking-wider text-slate-600 mb-1">
                  Bills to settle <span className="font-normal normal-case text-slate-400">(oldest first, auto-selected)</span>
                </label>
                <div className="border border-slate-200 rounded-lg divide-y divide-slate-100 max-h-56 overflow-y-auto">
                  {bills.map((b) => {
                    const due = b.amount - b.paidAmount;
                    const allocated = billAllocations.get(b.id) || 0;
                    const isSelected = allocated > 0;
                    const isOverdue = new Date(b.dueDate) < new Date();
                    return (
                      <label key={b.id}
                        className={`flex min-h-[44px] items-center gap-2.5 px-3 py-2 cursor-pointer transition-colors ${
                          isSelected ? "bg-blue-50/70" : "hover:bg-slate-50"
                        }`}>
                        <input type="checkbox" checked={isSelected} onChange={() => toggleBill(b.id)}
                          className="h-4 w-4 rounded border-slate-300 accent-slate-900" />
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="text-xs font-mono font-semibold text-slate-900 tabular-nums">{b.billNo}</span>
                            {isOverdue && <span className="text-[10px] font-bold text-red-700">OVERDUE</span>}
                          </div>
                          <p className="text-[11px] text-slate-500 tabular-nums">
                            Due: {formatDate(b.dueDate)} · Billed: {formatDate(b.billDate)}
                          </p>
                        </div>
                        <div className="text-right shrink-0 tabular-nums">
                          <p className="text-xs font-bold text-slate-900">{formatCurrency(due)}</p>
                          {isSelected && allocated < due && (
                            <p className="text-[11px] font-semibold text-blue-700">Paying: {formatCurrency(allocated)}</p>
                          )}
                          {isSelected && allocated >= due && (
                            <p className="text-[11px] font-semibold text-green-700">Full</p>
                          )}
                        </div>
                      </label>
                    );
                  })}
                </div>
                {billAllocations.size === 0 && parseFloat(amount) > 0 && (
                  <p className="text-xs text-amber-700 mt-1">No bills selected — payment will be recorded as advance</p>
                )}
              </div>
            )}

            <div>
              <label className="block text-xs font-semibold uppercase tracking-wider text-slate-600 mb-1.5">Payment Mode *</label>
              <div className="flex flex-wrap gap-2" role="group" aria-label="Payment mode">
                {PAYMENT_MODES.map((mode) => (
                  <button key={mode} type="button" aria-pressed={paymentMode === mode} onClick={() => setPaymentMode(mode)}
                    className={`min-h-[40px] px-3.5 rounded-lg text-xs font-semibold border transition-colors ${
                      paymentMode === mode ? "bg-[#185ad8] text-white border-[#185ad8]" : "bg-white text-slate-600 border-slate-200 hover:bg-slate-50"
                    }`}>
                    {mode}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label htmlFor="pay-date" className="block text-xs font-semibold uppercase tracking-wider text-slate-600 mb-1">Payment Date *</label>
                <Input id="pay-date" type="date" value={paymentDate} onChange={(e) => setPaymentDate(e.target.value)} className="min-h-[44px] tabular-nums" />
              </div>

              <div>
                <label htmlFor="pay-ref" className="block text-xs font-semibold uppercase tracking-wider text-slate-600 mb-1">Reference / UTR No</label>
                <Input id="pay-ref" autoCorrect="off" autoCapitalize="none" spellCheck={false} placeholder="Cheque/UTR/Transaction No" value={referenceNo} onChange={(e) => setReferenceNo(e.target.value)} className="min-h-[44px] font-mono tabular-nums" />
              </div>
            </div>

            <div>
              <label htmlFor="pay-notes" className="block text-xs font-semibold uppercase tracking-wider text-slate-600 mb-1">Notes</label>
              <textarea id="pay-notes" placeholder="Any notes..." value={notes} onChange={(e) => setNotes(e.target.value)} rows={2}
                className="flex w-full min-h-[44px] rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm placeholder:text-slate-400 focus:outline-none focus:border-[#185ad8] focus:ring-1 focus:ring-[#185ad8]" />
            </div>

            <div className="pt-1">
              <Button type="submit" variant="success" size="lg" disabled={!vendorId || !amount || submitting} className="w-full min-h-[48px]">
                {submitting ? "Recording..." : billAllocations.size > 1
                  ? `Record Payment (${billAllocations.size} bills)`
                  : "Record Payment"}
              </Button>
              {(!vendorId || !amount) && !submitting && (
                <p className="text-xs text-slate-500 mt-1.5 text-center">
                  {!vendorId ? "Select a vendor to continue" : "Enter an amount to continue"}
                </p>
              )}
            </div>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}

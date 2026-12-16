"use client";

import { Suspense, useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Printer, Search } from "lucide-react";
import { WorkbenchHeader } from "@/components/ui/workbench";
import { SkeletonList } from "@/components/ui/skeleton";
import { usePermissions } from "@/lib/use-permissions";
import { BarcodePrintTab } from "./_components/barcode-print-tab";
import { BarcodeDetailsTab } from "./_components/barcode-details-tab";

type BarcodeTab = "print" | "details";

function BarcodeScreen() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { can } = usePermissions();
  const canPrintBarcode = can("barcode", "create");
  const rawTab = searchParams.get("tab");
  const urlTab: BarcodeTab = canPrintBarcode && rawTab === "print" ? "print" : "details";
  const [tab, setTab] = useState<BarcodeTab>(urlTab);

  useEffect(() => {
    setTab(urlTab);
  }, [urlTab]);

  function switchTab(next: BarcodeTab) {
    setTab(next);
    const sp = new URLSearchParams(searchParams.toString());
    sp.set("tab", next);
    router.replace(`/barcode?${sp.toString()}`, { scroll: false });
  }

  return (
    <div className="space-y-3 pb-12 max-w-2xl mx-auto">
      <WorkbenchHeader
        title="Barcode"
      />

      {canPrintBarcode && (
        <div role="tablist" aria-label="Barcode views" className="grid grid-cols-2 gap-1 rounded-xl border border-slate-200 bg-slate-100 p-1">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "details"}
            onClick={() => switchTab("details")}
            className={`min-h-[44px] rounded-lg text-xs font-bold flex items-center justify-center gap-2 transition-colors cursor-pointer ${
              tab === "details"
                ? "bg-[#185ad8] text-white shadow-xs"
                : "text-[#526178] hover:text-[#18283e]"
            }`}
          >
            <Search className="h-4 w-4" aria-hidden="true" />
            <span>Barcode Details</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "print"}
            onClick={() => switchTab("print")}
            className={`min-h-[44px] rounded-lg text-xs font-bold flex items-center justify-center gap-2 transition-colors cursor-pointer ${
              tab === "print"
                ? "bg-[#185ad8] text-white shadow-xs"
                : "text-[#526178] hover:text-[#18283e]"
            }`}
          >
            <Printer className="h-4 w-4" aria-hidden="true" />
            <span>Barcode Print</span>
          </button>
        </div>
      )}

      {canPrintBarcode && tab === "print" ? <BarcodePrintTab /> : <BarcodeDetailsTab />}
    </div>
  );
}

export default function BarcodePage() {
  return (
    <Suspense fallback={<SkeletonList count={4} type="card" />}>
      <BarcodeScreen />
    </Suspense>
  );
}

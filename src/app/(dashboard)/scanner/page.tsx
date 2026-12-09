"use client";

import { WorkbenchHeader } from "@/components/ui/workbench";
import { ScannerPanel } from "@/components/scanner/scanner-panel";

/**
 * Search & Scanner. The body lives in `ScannerPanel`, which the Labels tab on
 * `/assembly?tab=labels` renders too (plan 1709, R29). This route stays reachable by URL.
 */
export default function ScannerPage() {
  return (
    <div className="space-y-4 pb-6">
      <WorkbenchHeader
        eyebrow="Warehouse Operations · Barcode & QR"
        title="Search & Scanner"
        subtitle="Scan unit serials, frame labels, or search inventory by SKU and bin"
        backHref="/stock"
        backLabel="Stock"
      />
      <ScannerPanel />
    </div>
  );
}

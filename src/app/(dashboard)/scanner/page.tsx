"use client";

import { WorkbenchHeader } from "@/components/ui/workbench";
import { ScannerPanel } from "@/components/scanner/scanner-panel";

/**
 * Barcode Detail (/scanner):
 * Scan any cycle barcode to view Product Info + Complete Timeline.
 */
export default function ScannerPage() {
  return (
    <div className="space-y-4 pb-6">
      <WorkbenchHeader
        eyebrow="Stock Management · Barcode Lookup"
        title="Barcode Detail"
        subtitle="Scan any cycle barcode to see product details and its full movement timeline"
        backHref="/stock"
        backLabel="Stock"
      />
      <ScannerPanel />
    </div>
  );
}

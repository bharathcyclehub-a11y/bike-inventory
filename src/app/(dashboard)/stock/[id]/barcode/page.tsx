"use client";

import { use, useEffect, useState } from "react";
import { WorkbenchHeader } from "@/components/ui/workbench";
import { UnitLabelSheet } from "@/components/units/unit-label-sheet";
import { apiTry } from "@/lib/api-client";

export default function BarcodePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const [productTitle, setProductTitle] = useState<string>("");

  useEffect(() => {
    let cancelled = false;
    apiTry<{ name?: string; sku?: string }>(`/api/products/${encodeURIComponent(id)}`).then(({ data }) => {
      if (!cancelled && data?.name) {
        setProductTitle(data.sku ? `${data.sku} · ${data.name}` : data.name);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [id]);

  return (
    <div className="space-y-4 pb-8">
      <WorkbenchHeader
        eyebrow="Stock & Inventory · Cycle Labels"
        title="Cycle Barcode Stickers"
        backHref={`/stock/${id}`}
        backLabel="Back to product"
        subtitle={productTitle || "40×30 2-Up thermal roll & QR cycle stickers — select All or a single bicycle serial below"}
      />

      <UnitLabelSheet
        productId={id}
        heading={productTitle || "Live in-stock cycle units"}
      />
    </div>
  );
}

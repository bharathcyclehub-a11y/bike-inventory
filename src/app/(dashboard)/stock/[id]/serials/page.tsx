"use client";

import { use, useState, useEffect } from "react";
import { QrCode, Boxes, CheckCircle2, ShoppingBag, Package, Printer, Wrench } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { SkeletonList } from "@/components/ui/skeleton";
import { ErrorBanner } from "@/components/ui/error-banner";
import { WorkbenchHeader, KpiTile } from "@/components/ui/workbench";
import { UnitLabelSheet } from "@/components/units/unit-label-sheet";
import { apiTry } from "@/lib/api-client";
import { createLogger } from "@/lib/logger";

const log = createLogger("stock:serials-page");

interface SerialItem {
  id: string;
  serialCode: string;
  status: string;
  rawStatus?: string;
  condition: string;
  soldAsBoxPiece?: boolean;
  assembled?: boolean;
  warehouseName?: string | null;
  receivedAt: string;
  soldAt: string | null;
  customerName: string | null;
  saleInvoiceNo: string | null;
  product: { name: string; sku: string };
  bin: { code: string; location: string | null } | null;
}

export default function SerialsPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const [serials, setSerials] = useState<SerialItem[]>([]);
  const [productName, setProductName] = useState("");
  const [productSku, setProductSku] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [printTarget, setPrintTarget] = useState<{
    unitIds?: string[];
    productId?: string;
    heading: string;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const res = await apiTry<SerialItem[]>(`/api/serials?productId=${encodeURIComponent(id)}`);
      if (cancelled) return;
      if (res.error || !res.data) {
        log.warn("serials load failed", { productId: id, error: res.error });
        setError(res.error ?? "Failed to load serial numbers");
      } else {
        setSerials(res.data);
        if (res.data.length > 0) {
          setProductName(res.data[0].product.name);
          setProductSku(res.data[0].product.sku);
        }
        setError(null);
      }
      setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [id]);

  const inStock = serials.filter((s) => s.status === "IN_STOCK").length;
  const sold = serials.filter((s) => s.status === "SOLD").length;
  const soldBoxPieces = serials.filter((s) => s.status === "SOLD" && s.soldAsBoxPiece).length;

  return (
    <div className="space-y-4 pb-6">
      <WorkbenchHeader
        eyebrow="Stock & Inventory · Unit Ledger"
        title="Serial Items"
        backHref={`/stock/${id}`}
        backLabel="Back to product"
        subtitle={
          productName ? (
            <span>
              {productName}{" "}
              {productSku && <span className="font-mono text-slate-600">({productSku})</span>}
            </span>
          ) : (
            "Individual serial-tracked units, Bin locations, and Box-Piece vs Assembled sale history"
          )
        }
        actions={
          inStock > 0 ? (
            <button
              type="button"
              onClick={() =>
                setPrintTarget({
                  productId: id,
                  heading: `${productName || "Product"} · ${inStock} in-stock cycle${inStock === 1 ? "" : "s"}`,
                })
              }
              className="min-h-[44px] inline-flex items-center gap-1.5 rounded-lg bg-[#185ad8] hover:bg-[#1047b3] px-3.5 text-xs font-semibold text-white transition-colors focus-ring cursor-pointer"
            >
              <Printer className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Print Labels ({inStock})</span>
            </button>
          ) : undefined
        }
      />

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
        <KpiTile
          label="Total Units"
          value={serials.length.toLocaleString("en-IN")}
          icon={<Boxes className="h-4 w-4" />}
        />
        <KpiTile
          label="In Stock"
          value={inStock.toLocaleString("en-IN")}
          tone="success"
          icon={<CheckCircle2 className="h-4 w-4" />}
        />
        <KpiTile
          label="Sold Total"
          value={sold.toLocaleString("en-IN")}
          tone="info"
          icon={<ShoppingBag className="h-4 w-4" />}
        />
        <KpiTile
          label="Sold Box Piece"
          value={soldBoxPieces.toLocaleString("en-IN")}
          tone={soldBoxPieces > 0 ? "warning" : "neutral"}
          icon={<Package className="h-4 w-4" />}
        />
      </div>

      {error && <ErrorBanner message={error} onDismiss={() => setError(null)} />}

      {loading ? (
        <SkeletonList count={5} type="card" />
      ) : (
        <div className="space-y-2">
          {serials.map((s) => {
            const accent =
              s.status === "IN_STOCK"
                ? "border-l-green-600"
                : s.status === "SOLD"
                ? s.soldAsBoxPiece
                  ? "border-l-amber-500"
                  : "border-l-blue-600"
                : s.status === "DAMAGED"
                ? "border-l-red-600"
                : "border-l-amber-500";
            return (
              <Card key={s.id} className={`border-slate-200 border-l-4 ${accent} rounded-lg shadow-none bg-white`}>
                <CardContent className="p-3.5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="rounded bg-slate-100 px-2 py-0.5 font-mono text-sm font-bold text-slate-900 tabular-nums break-all">
                          {s.serialCode}
                        </span>
                        {s.bin && (
                          <span className="rounded bg-slate-900 px-2 py-0.5 font-mono text-[11px] font-semibold text-white">
                            Bin {s.bin.code}
                          </span>
                        )}
                        {s.warehouseName && s.status === "IN_STOCK" && (
                          <span className="rounded bg-slate-100 border border-slate-200 px-2 py-0.5 text-[11px] font-medium text-slate-700">
                            {s.warehouseName}
                          </span>
                        )}
                        {s.status === "SOLD" && (
                          <span
                            className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-semibold uppercase tracking-[0.04em] border ${
                              s.soldAsBoxPiece
                                ? "bg-[#EFF6FF] border-[#BFDBFE] text-[#1D4ED8]"
                                : "bg-[#ECFDF5] border-[#A7F3D0] text-[#047857]"
                            }`}
                          >
                            {s.soldAsBoxPiece ? (
                              <>
                                <Package className="h-3 w-3" aria-hidden="true" /> Sold Box-Piece Carton
                              </>
                            ) : (
                              <>
                                <Wrench className="h-3 w-3" aria-hidden="true" /> Sold Assembled
                              </>
                            )}
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-slate-500 mt-1.5 tabular-nums">
                        Received: {new Date(s.receivedAt).toLocaleDateString("en-IN")}
                        {s.soldAt && ` · Sold: ${new Date(s.soldAt).toLocaleDateString("en-IN")}`}
                      </p>
                      {s.customerName && (
                        <p className="text-xs text-slate-600 mt-0.5 tabular-nums">
                          Customer: <span className="font-medium text-slate-800">{s.customerName}</span>
                          {s.saleInvoiceNo ? ` · Inv: ${s.saleInvoiceNo}` : ""}
                        </p>
                      )}
                    </div>
                    <div className="text-right shrink-0">
                      <Badge
                        variant={
                          s.status === "IN_STOCK"
                            ? "success"
                            : s.status === "SOLD"
                            ? "info"
                            : s.status === "DAMAGED"
                            ? "danger"
                            : "warning"
                        }
                      >
                        {(s.rawStatus || s.status).replace(/_/g, " ")}
                      </Badge>
                      <p className="text-[11px] font-medium text-slate-500 mt-1 uppercase tracking-wide">
                        {s.condition.replace(/_/g, " ")}
                      </p>
                      {s.status === "IN_STOCK" && (
                        <button
                          type="button"
                          onClick={() =>
                            setPrintTarget({
                              unitIds: [s.id],
                              heading: `${s.serialCode} · ${productName || s.product.name}`,
                            })
                          }
                          className="mt-2 min-h-[32px] px-2.5 rounded-lg border border-slate-200 bg-slate-50 hover:border-[#185ad8] hover:text-[#185ad8] text-[11px] font-bold text-slate-700 inline-flex items-center gap-1 cursor-pointer transition-colors"
                        >
                          <Printer className="h-3 w-3" aria-hidden="true" />
                          <span>Print Label</span>
                        </button>
                      )}
                    </div>
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      {printTarget && (
        <UnitLabelSheet
          unitIds={printTarget.unitIds}
          productId={printTarget.productId}
          heading={printTarget.heading}
          onClose={() => setPrintTarget(null)}
        />
      )}

      {!loading && serials.length === 0 && (
        <div className="rounded-lg border border-slate-200 bg-white text-center py-12 px-4">
          <QrCode className="h-10 w-10 text-slate-300 mx-auto mb-2" aria-hidden="true" />
          <p className="text-sm font-medium text-slate-500">No serial items for this product</p>
        </div>
      )}
    </div>
  );
}

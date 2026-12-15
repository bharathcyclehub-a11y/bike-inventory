"use client";

import { use, useEffect, useState } from "react";
import { Award, ExternalLink, FileText, Package, ShieldCheck } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { apiTry } from "@/lib/api-client";

interface PublicProductInfo {
  name: string;
  brand: string | null;
  category: string | null;
  color: string | null;
  modelNumber: string | null;
  partNumber: string | null;
  sizeLabel: string | null;
  description: string | null;
  imageUrls: string[];
  specifications: Record<string, string>;
  compatibility: string[];
  manuals: Array<{ title: string; url: string }>;
  certificates: Array<{ name: string; issuer?: string }>;
  warrantyMonths: number | null;
  warrantyTerms: string | null;
  componentWarranties: Array<{ component: string; months: number; terms?: string }>;
  verifiedAt: string | null;
}

export default function PublicProductQrPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = use(params);
  const [data, setData] = useState<PublicProductInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    apiTry<PublicProductInfo>(`/api/public/product/${encodeURIComponent(token)}`).then(({ data: d, error: err }) => {
      if (cancelled) return;
      if (d) setData(d);
      else setError(err || "Product information unavailable.");
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [token]);

  if (loading) {
    return (
      <div className="min-h-screen bg-[#f5f7fa] flex items-center justify-center p-6">
        <div className="h-8 w-8 border-2 border-slate-900 border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  if (!data) {
    return (
      <div className="min-h-screen bg-[#f5f7fa] flex items-center justify-center p-6">
        <Card className="max-w-md w-full border-slate-200 bg-white">
          <CardContent className="p-6 text-center space-y-2">
            <Package className="h-10 w-10 text-slate-300 mx-auto" />
            <h1 className="text-base font-bold text-slate-900">Product Link Unavailable</h1>
            <p className="text-xs text-slate-500">{error}</p>
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#f5f7fa] py-6 px-4">
      <div className="max-w-xl mx-auto space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <p className="text-[11px] font-bold uppercase tracking-wider text-[#185ad8]">
              Bharath Cycle Hub
            </p>
            <h1 className="text-lg font-bold text-slate-900">{data.name}</h1>
            <p className="text-xs text-slate-500">
              {[data.brand, data.category, data.sizeLabel, data.color].filter(Boolean).join(" · ")}
            </p>
          </div>
          {data.verifiedAt && (
            <Badge variant="success">
              <ShieldCheck className="h-3 w-3 mr-1" /> Verified
            </Badge>
          )}
        </div>

        {data.imageUrls[0] && (
          <Card className="border-slate-200 bg-white overflow-hidden">
            <CardContent className="p-4 flex justify-center bg-slate-50">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={data.imageUrls[0]} alt={data.name} className="max-h-56 object-contain" />
            </CardContent>
          </Card>
        )}

        {(data.description || data.modelNumber || data.partNumber) && (
          <Card className="border-slate-200 bg-white">
            <CardContent className="p-4 space-y-2 text-xs">
              {data.description && <p className="text-slate-700 leading-relaxed">{data.description}</p>}
              <div className="flex flex-wrap gap-4 pt-1 text-slate-600">
                {data.modelNumber && (
                  <span>
                    Model: <strong className="font-mono text-slate-900">{data.modelNumber}</strong>
                  </span>
                )}
                {data.partNumber && (
                  <span>
                    Part No: <strong className="font-mono text-slate-900">{data.partNumber}</strong>
                  </span>
                )}
              </div>
            </CardContent>
          </Card>
        )}

        {Object.keys(data.specifications).length > 0 && (
          <Card className="border-slate-200 bg-white">
            <CardContent className="p-4 space-y-2">
              <h2 className="text-xs font-bold uppercase tracking-wider text-slate-700">Specifications</h2>
              <div className="divide-y divide-slate-100 text-xs">
                {Object.entries(data.specifications).map(([k, v]) => (
                  <div key={k} className="py-2 flex justify-between gap-4">
                    <span className="text-slate-500">{k}</span>
                    <span className="font-semibold text-slate-900 text-right">{v}</span>
                  </div>
                ))}
              </div>
            </CardContent>
          </Card>
        )}

        {(data.warrantyTerms || data.warrantyMonths || data.componentWarranties.length > 0) && (
          <Card className="border-slate-200 bg-white">
            <CardContent className="p-4 space-y-2">
              <h2 className="text-xs font-bold uppercase tracking-wider text-slate-700 flex items-center gap-1.5">
                <Award className="h-4 w-4 text-emerald-600" /> Warranty Information
              </h2>
              <p className="text-xs text-slate-700">
                {data.warrantyMonths ? `${data.warrantyMonths} months general warranty. ` : ""}
                {data.warrantyTerms || ""}
              </p>
              {data.componentWarranties.length > 0 && (
                <div className="divide-y divide-slate-100 text-xs pt-1">
                  {data.componentWarranties.map((cw, i) => (
                    <div key={i} className="py-1.5 flex justify-between gap-2">
                      <span className="font-semibold text-slate-800">{cw.component}</span>
                      <span className="text-slate-600">
                        {cw.months} months{cw.terms ? ` · ${cw.terms}` : ""}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>
        )}

        {(data.manuals.length > 0 || data.certificates.length > 0) && (
          <Card className="border-slate-200 bg-white">
            <CardContent className="p-4 space-y-2">
              <h2 className="text-xs font-bold uppercase tracking-wider text-slate-700 flex items-center gap-1.5">
                <FileText className="h-4 w-4 text-blue-600" /> Manuals &amp; Certificates
              </h2>
              {data.manuals.map((m, i) => (
                <a
                  key={i}
                  href={m.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center gap-1.5 text-xs text-blue-700 hover:underline"
                >
                  <ExternalLink className="h-3 w-3" /> {m.title}
                </a>
              ))}
              {data.certificates.map((c, i) => (
                <p key={i} className="text-xs text-slate-700">
                  {c.name}
                  {c.issuer ? ` (${c.issuer})` : ""}
                </p>
              ))}
            </CardContent>
          </Card>
        )}
      </div>
    </div>
  );
}

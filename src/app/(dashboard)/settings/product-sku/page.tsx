"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { ErrorBanner } from "@/components/ui/error-banner";
import { WorkbenchHeader } from "@/components/ui/workbench";
import { apiTry } from "@/lib/api-client";
import { usePermissions } from "@/lib/use-permissions";

type SkuSetting = { nextNumber: number; minimumNext: number; configured: boolean };

export default function ProductSkuSettingsPage() {
  const { can, loading: permissionsLoading } = usePermissions();
  const [setting, setSetting] = useState<SkuSetting | null>(null);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const canView = can("settings", "view");
  const canEdit = can("settings", "edit");

  useEffect(() => {
    if (permissionsLoading) return;
    if (!canView) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    apiTry<SkuSetting>("/api/settings/product-sku").then(({ data, error: loadError }) => {
      if (cancelled) return;
      if (loadError || !data) setError(loadError ?? "Could not load the SKU setting");
      else {
        setSetting(data);
        setInput(String(data.nextNumber));
      }
      setLoading(false);
    });
    return () => { cancelled = true; };
  }, [permissionsLoading, canView]);

  async function save() {
    if (!setting || !/^[1-9][0-9]*$/.test(input)) {
      setError("Enter a positive whole number without a prefix or leading zeroes.");
      return;
    }
    const nextNumber = Number(input);
    if (!Number.isSafeInteger(nextNumber) || nextNumber > 2147483647) {
      setError("The next SKU must be at most 2147483647.");
      return;
    }
    setSaving(true);
    setError(null);
    setNotice(null);
    const { data, error: saveError } = await apiTry<SkuSetting>("/api/settings/product-sku", {
      method: "PUT",
      json: { nextNumber },
    });
    setSaving(false);
    if (saveError || !data) {
      setError(saveError ?? "Could not save the next SKU");
      return;
    }
    setSetting(data);
    setInput(String(data.nextNumber));
    setNotice(`Next product SKU set to ${data.nextNumber}.`);
  }

  return (
    <div className="space-y-4">
      <WorkbenchHeader backHref="/settings" backLabel="Settings" eyebrow="Product Catalog" title="Product SKU" subtitle="Choose the next numeric SKU for new Zoho Books items" />
      {loading ? <p className="text-sm text-slate-500">Loading SKU setting…</p> : !canView ? (
        <p className="text-sm text-slate-600">You do not have permission to view this setting.</p>
      ) : (
        <>
          {error && <ErrorBanner message={error} onDismiss={() => setError(null)} />}
          {notice && <p role="status" className="rounded-lg border border-green-200 bg-green-50 p-3 text-sm text-green-800">{notice}</p>}
          {setting && <Card><CardContent className="space-y-4 p-5">
            <div>
              <label htmlFor="next-product-sku" className="block text-sm font-semibold text-slate-900">Next product SKU number</label>
              <p className="mt-1 text-xs text-slate-500">Numbers only. This is a product code, separate from each received unit&apos;s U- barcode. Existing and lower numbers cannot be reused.</p>
            </div>
            <input id="next-product-sku" type="text" inputMode="numeric" pattern="[1-9][0-9]*" autoComplete="off" disabled={!canEdit || saving} value={input} onChange={(event) => setInput(event.target.value)} className="w-full max-w-xs min-h-11 rounded-lg border border-slate-300 px-3 text-sm tabular-nums focus-ring disabled:bg-slate-100" />
            {!canEdit ? <p className="text-xs text-slate-500">Settings edit permission is required to change this number.</p> : (
              <div><Button type="button" onClick={save} disabled={saving}>{saving ? "Saving…" : "Save next SKU"}</Button></div>
            )}
          </CardContent></Card>}
        </>
      )}
    </div>
  );
}

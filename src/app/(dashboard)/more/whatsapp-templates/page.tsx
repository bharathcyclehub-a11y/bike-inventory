"use client";

import { useState, useEffect } from "react";
import { Save, RotateCcw, MessageCircle, AlertCircle } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { SkeletonList } from "@/components/ui/skeleton";
import { WorkbenchHeader } from "@/components/ui/workbench";
import { apiFetch, apiTry } from "@/lib/api-client";
import { usePermissions } from "@/lib/use-permissions";
import { createLogger } from "@/lib/logger";

const log = createLogger("whatsapp:templates");

const PLACEHOLDERS: Record<string, string[]> = {
  scheduled: ["{{customerName}}", "{{productName}}", "{{deliveryDate}}"],
  dispatched: [
    "{{customerName}}", "{{productName}}", "{{vehicleNo}}",
    "{{trackingLink}}", "{{lineItems}}",
  ],
  delivered: ["{{customerName}}", "{{reviewLink}}"],
};

const DEFAULTS: Record<string, string> = {
  scheduled: `Hello {{customerName}},

Your order from Bharath Cycle Hub has been confirmed and scheduled for delivery.

Product: {{productName}}
Delivery Date: {{deliveryDate}}

Thank you!
- Bharath Cycle Hub`,

  dispatched: `Hello {{customerName}},

Your {{productName}} is on the way!

Vehicle No: {{vehicleNo}}
Track: {{trackingLink}}

Items:
{{lineItems}}

Thank you for choosing Bharath Cycle Hub!`,

  delivered: `Hello {{customerName}},

Thank you for your purchase from Bharath Cycle Hub!

We'd love to hear about your experience. Please leave us a review:
{{reviewLink}}

Thank you!
- Bharath Cycle Hub`,
};

export default function WhatsAppTemplatesPage() {
  const [templates, setTemplates] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<"scheduled" | "dispatched" | "delivered">("dispatched");

  // Cosmetic only. PUT /api/alerts/config re-checks whatsapp_templates.edit on the field itself
  // — the client is never the gate.
  const { can, loading: permsLoading } = usePermissions();
  const canEdit = can("whatsapp_templates", "edit");

  // apiTry, not `fetch().then(r => r.json())`. An expired session is answered 307 -> /login,
  // which returns HTML with status 200, so the raw form reports `Unexpected token '<'` instead
  // of "your session expired". CLAUDE.md bans it; api-client.ts checks content-type first.
  useEffect(() => {
    void (async () => {
      const { data, error: err } = await apiTry<Record<string, string>>("/api/whatsapp-templates");
      if (err) {
        log.error("failed to load templates", { error: err });
        setError(err);
      } else if (data) {
        log.debug("templates loaded", { types: Object.keys(data).length });
        setTemplates(data);
      }
      setLoading(false);
    })();
  }, []);

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    try {
      await apiFetch("/api/alerts/config", {
        method: "PUT",
        json: { whatsappTemplates: templates },
      });
      log.info("templates saved", { types: Object.keys(templates) });
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    } catch (e) {
      // Never a bare catch. Swallowing this made a failed save look identical to a successful
      // one — the button simply never turned green and nothing said why.
      const msg = e instanceof Error ? e.message : "Failed to save templates";
      log.error("failed to save templates", { error: msg });
      setError(msg);
    } finally {
      setSaving(false);
    }
  };

  const handleReset = (type: string) => {
    setTemplates((prev) => ({ ...prev, [type]: DEFAULTS[type] }));
  };

  if (loading) {
    return (
      <div className="max-w-2xl space-y-4">
        <WorkbenchHeader
          backHref="/settings"
          backLabel="Settings"
          eyebrow="Customer Messaging"
          title="WhatsApp Templates"
          subtitle="Customize automated delivery messages sent to customers"
        />
        <SkeletonList count={4} type="card" />
      </div>
    );
  }

  const TABS = [
    { key: "scheduled" as const, label: "Scheduled" },
    { key: "dispatched" as const, label: "Dispatched" },
    { key: "delivered" as const, label: "Delivered" },
  ];

  return (
    <div className="max-w-2xl space-y-4">
      <WorkbenchHeader
        backHref="/settings"
        backLabel="Settings"
        eyebrow="Customer Messaging"
        title="WhatsApp Templates"
        subtitle="Customize automated delivery messages sent to customers"
      />

      {error && (
        <Card className="bg-red-50 border-red-200">
          <CardContent className="p-3.5 flex items-start gap-2">
            <AlertCircle className="h-4 w-4 text-red-600 shrink-0 mt-0.5" aria-hidden="true" />
            <p className="text-xs text-red-800">{error}</p>
          </CardContent>
        </Card>
      )}

      <Card className="border-l-4 border-l-slate-900 bg-white">
        <CardContent className="p-4">
          <div className="flex items-center gap-2 mb-1">
            <MessageCircle className="h-4 w-4 text-slate-700" aria-hidden="true" />
            <p className="text-xs font-bold uppercase tracking-[0.04em] text-slate-700">Template Placeholders</p>
          </div>
          <p className="text-xs text-slate-500">
            Use these placeholders in your messages. They get replaced with actual values when sending.
          </p>
          <div className="flex flex-wrap gap-1.5 mt-2">
            {PLACEHOLDERS[activeTab].map((p) => (
              <span key={p} className="text-xs bg-slate-100 border border-slate-200 text-slate-800 px-2 py-0.5 rounded font-mono">
                {p}
              </span>
            ))}
          </div>
        </CardContent>
      </Card>

      {/* Tabs */}
      <div
        role="tablist"
        aria-label="Delivery stage templates"
        className="flex gap-1 bg-slate-100 border border-slate-200 rounded-lg p-1 overflow-x-auto"
      >
        {TABS.map((tab) => {
          const isSelected = activeTab === tab.key;
          return (
            <button
              key={tab.key}
              type="button"
              role="tab"
              aria-selected={isSelected}
              onClick={() => setActiveTab(tab.key)}
              className={`flex-1 min-h-[44px] sm:min-h-[36px] px-3 rounded-md text-xs font-semibold transition-colors whitespace-nowrap focus-ring ${
                isSelected ? "bg-[#185ad8] text-white" : "text-slate-600 hover:text-slate-900"
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* Template Editor */}
      <Card>
        <CardContent className="p-4 space-y-3">
          <div>
            <label htmlFor="template-editor" className="block text-xs font-bold uppercase tracking-[0.04em] text-slate-600 mb-1.5">
              Message template
            </label>
            <textarea
              id="template-editor"
              value={templates[activeTab] || ""}
              onChange={(e) => setTemplates((prev) => ({ ...prev, [activeTab]: e.target.value }))}
              readOnly={!permsLoading && !canEdit}
              rows={12}
              className="w-full border border-slate-200 rounded-lg p-3 text-xs sm:text-sm text-slate-900 font-mono resize-y focus:outline-none focus:ring-2 focus:ring-[#185ad8]/15 focus:border-[#185ad8]"
              placeholder={`Enter ${activeTab} message template...`}
            />
          </div>

          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pt-1">
            <button
              type="button"
              onClick={() => handleReset(activeTab)}
              disabled={!permsLoading && !canEdit}
              className="inline-flex items-center gap-1.5 min-h-[44px] sm:min-h-[36px] px-3 rounded-lg border border-slate-200 bg-white text-xs font-semibold text-slate-600 hover:bg-slate-50 hover:text-slate-900 disabled:opacity-40 focus-ring"
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" /> Reset to default
            </button>

            <button
              type="button"
              onClick={handleSave}
              disabled={saving || permsLoading || !canEdit}
              title={!permsLoading && !canEdit ? "You do not have permission to edit templates" : undefined}
              className="inline-flex items-center justify-center gap-2 min-h-[48px] sm:min-h-[40px] px-5 bg-[#11633e] hover:bg-[#0d4f31] text-white rounded-lg text-sm font-semibold disabled:opacity-50 transition-colors focus-ring"
            >
              <Save className="h-4 w-4" aria-hidden="true" />
              {saving ? "Saving..." : saved ? "Saved!" : "Save All Templates"}
            </button>
          </div>

          {!permsLoading && !canEdit && (
            <p className="text-center text-xs text-slate-500">
              Read-only — you do not hold WhatsApp Templates edit.
            </p>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

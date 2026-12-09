"use client";

import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { WorkbenchHeader } from "@/components/ui/workbench";
import { usePermissions } from "@/lib/use-permissions";
import { moduleIcon } from "@/lib/module-icons";

// The Settings index.
//
// The `settings` module used to point straight at /more/alerts, which stopped making sense
// once it had children: clicking "Settings" in the sidebar landed on the Alerts page rather
// than on a list of settings. This is that list.
//
// Entries are permission-filtered. Frontend checks are cosmetic — every page and API behind
// these links re-checks — but a card that leads to a 403 is still worse than no card.

interface Entry {
  href: string;
  title: string;
  description: string;
  icon: string;
  module: string;
  action?: "view" | "edit";
}

const ENTRIES: Entry[] = [
  {
    href: "/settings/storage",
    title: "Storage",
    description: "Where uploaded photos and videos are kept — S3 or the server filesystem",
    icon: "HardDrive",
    module: "settings_storage",
  },
  {
    href: "/settings/integrations",
    title: "Integrations",
    description: "Zoho Books, Zakya POS, Zoho Inventory, and Google Contacts connections",
    icon: "Cloud",
    module: "zoho",
  },
  {
    href: "/settings/product-sku",
    title: "Product SKU",
    description: "Set the next numeric SKU for new Zoho Books products",
    icon: "Tag",
    module: "settings",
  },
  {
    href: "/settings/ai",
    title: "AI",
    description: "Provider, model, API key, and token spend behind statement parsing and scanning",
    icon: "Sparkles",
    module: "settings_ai",
  },
  {
    href: "/settings/notifications",
    title: "Notifications",
    description: "Push notifications for staff, and the SMTP used to email purchase orders",
    icon: "Bell",
    module: "settings_notifications",
  },
  // Plan 1709, R26: what counts as an approver error, and the rate per approver. `settings.edit`
  // is what changes the rule; the table inside needs `reports.view` and is simply absent without
  // it, so the card is shown by the grant that makes the page worth opening.
  {
    href: "/settings/approvals",
    title: "Approvals",
    description: "What counts as an approver error, how long after an approval, and stuck thresholds",
    icon: "ShieldCheck",
    module: "settings",
    action: "edit",
  },
  {
    href: "/more/alerts",
    title: "Alerts",
    description: "Who gets notified, and the numbers alerts are sent to",
    icon: "AlertCircle",
    module: "settings",
  },
  // Store management is one screen with three tabs (plan 1709, R32). Each card is shown by the
  // grant of what it opens: the screen by `store_management`, the Bins tab by `bins` — the tab
  // itself falls back if the viewer holds neither.
  {
    href: "/stores",
    title: "Store management",
    description: "Stores, their floor and godown warehouses, and bins",
    icon: "Building2",
    module: "store_management",
  },
  {
    href: "/stores?tab=bins",
    title: "Bins & Locations",
    description: "Warehouse bins and storage locations",
    icon: "Package",
    module: "bins",
  },
  {
    href: "/settings/cycle-labels",
    title: "Cycle Labels",
    description: "100×50 / 40×30 roll size, same-cycle side-by-side copies, QR & service footer",
    icon: "QrCode",
    module: "settings",
  },
  {
    href: "/more/label-designer",
    title: "Label Designer",
    description: "Custom shelf barcode and MRP label layouts",
    icon: "Barcode",
    module: "settings",
  },
  {
    href: "/more/whatsapp-templates",
    title: "WhatsApp Templates",
    description: "Customer delivery messaging templates",
    icon: "MessageSquare",
    module: "whatsapp_templates",
  },
  {
    href: "/settings/data-reset",
    title: "Clear Operational Data",
    description: "Admin blank-slate reset for test stock, serial stickers, audits, inwards, transfers, and POs",
    icon: "RotateCcw",
    module: "settings",
    action: "edit",
  },
];

export default function SettingsPage() {
  const { can, loading } = usePermissions();

  // Render nothing rather than an empty state while grants are still unknown — otherwise
  // the page flashes "no settings available" to someone who has plenty.
  const visible = loading ? [] : ENTRIES.filter((e) => can(e.module, e.action || "view"));

  return (
    <div className="space-y-4">
      <WorkbenchHeader
        eyebrow="System Administration"
        title="Settings"
        subtitle="Configure storage, external integrations, AI models, notifications, and store governance"
      />

      {loading ? (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="h-20 rounded-lg bg-slate-100 animate-pulse" />
          ))}
        </div>
      ) : visible.length === 0 ? (
        <Card>
          <CardContent className="p-6 text-center">
            <p className="text-sm text-slate-500">
              You do not have access to any settings areas.
            </p>
            <p className="text-xs text-slate-400 mt-1">
              Ask an administrator to grant them at Team → Roles &amp; Permissions.
            </p>
          </CardContent>
        </Card>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {visible.map((entry) => {
            const Icon = moduleIcon(entry.icon);
            return (
              <Link
                key={entry.href}
                href={entry.href}
                className="group block rounded-lg border border-slate-200 bg-white p-4 hover:border-slate-400 transition-colors focus-ring"
              >
                <div className="flex items-start gap-3">
                  <span
                    className="h-9 w-9 rounded-md bg-slate-100 text-slate-700 group-hover:bg-[#185ad8] group-hover:text-white flex items-center justify-center shrink-0 transition-colors"
                    aria-hidden="true"
                  >
                    <Icon className="h-4 w-4" />
                  </span>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center justify-between gap-2">
                      <h2 className="text-sm font-bold text-slate-900">{entry.title}</h2>
                      <ArrowRight
                        className="h-4 w-4 text-slate-400 group-hover:text-slate-900 group-hover:translate-x-0.5 transition-all shrink-0"
                        aria-hidden="true"
                      />
                    </div>
                    <p className="text-xs text-slate-500 mt-1 leading-relaxed">
                      {entry.description}
                    </p>
                  </div>
                </div>
              </Link>
            );
          })}
        </div>
      )}
    </div>
  );
}

"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  LayoutDashboard,
  ChevronRight,
  IndianRupee,
  HandCoins,
  BookOpen,
  FileText,
  ShoppingCart,
  Landmark,
  Receipt,
  FileSpreadsheet,
  ClipboardCheck,
} from "lucide-react";
import { useSession } from "next-auth/react";
import { cn, getUserInitials } from "@/lib/utils";
import { usePermissions } from "@/lib/use-permissions";
import { moduleIcon } from "@/lib/module-icons";
import { useScrollShadows } from "@/lib/use-scroll-shadows";
import { buildNavTree, showDividerBefore } from "@/lib/nav-tree";
import { ApprovalsNavLink } from "@/components/approvals-badge";

interface AppSidebarProps {
  className?: string;
}

const OPEN_KEY = "bch:sidebar:open";
const NAV_MODE_KEY = "bch:sidebar:mode";

type ExpandOverrides = Record<string, boolean>;

/**
 * Proposed 10-item Finance-focused navigation (Stage 0 P0.6).
 * Every item is gated strictly on RBAC `canView(...)` permissions — NEVER role names (CLAUDE.md Rule #1).
 */
const FINANCE_NAV_ITEMS = [
  { key: "fin_dashboard", label: "Dashboard", href: "/accounts", icon: LayoutDashboard, modules: ["accounts", "bills"] },
  { key: "fin_review", label: "Pending Review", href: "/accounts/pending-review", icon: ClipboardCheck, modules: ["accounts", "bank_reconciliation", "bills", "payables"] },
  { key: "fin_payables", label: "Payables", href: "/accounts/payables", icon: IndianRupee, modules: ["payables", "bills"] },
  { key: "fin_receivables", label: "Receivables", href: "/receivables", icon: HandCoins, modules: ["receivables", "customers"] },
  { key: "fin_ledgers", label: "Vendor Ledgers", href: "/accounts/vendor-ledger", icon: BookOpen, modules: ["vendor_ledgers", "vendors"] },
  { key: "fin_bills", label: "Purchase Bills", href: "/bills", icon: FileText, modules: ["bills"] },
  { key: "fin_pos", label: "Purchase Orders", href: "/purchase-orders", icon: ShoppingCart, modules: ["purchase_orders"] },
  { key: "fin_bank", label: "Bank Reconciliation", href: "/accounts/bank-upload", icon: Landmark, modules: ["bank_reconciliation", "bills"] },
  { key: "fin_expenses", label: "Expenses", href: "/expenses", icon: Receipt, modules: ["expenses"] },
  { key: "fin_gst", label: "GST", href: "/accounts/gst", icon: FileSpreadsheet, modules: ["gst_reconciliation"] },
  { key: "fin_payroll", label: "Attendance & Payroll", href: "/team/attendance", icon: ClipboardCheck, modules: ["attendance_payroll"] },
] as const;

function readOverrides(): ExpandOverrides {
  try {
    const raw = localStorage.getItem(OPEN_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: ExpandOverrides = {};
    for (const [k, v] of Object.entries(parsed)) if (typeof v === "boolean") out[k] = v;
    return out;
  } catch {
    return {};
  }
}

function writeOverrides(o: ExpandOverrides) {
  try {
    localStorage.setItem(OPEN_KEY, JSON.stringify(o));
  } catch {
    /* storage unavailable */
  }
}

export function AppSidebar({ className }: AppSidebarProps) {
  const pathname = usePathname();
  const { data: session } = useSession();
  const { modules, role, loading, canView } = usePermissions();

  const userName = session?.user?.name || "User";
  const initials = getUserInitials(userName);

  // Pure permission-derived classification (zero role-name comparison):
  // If user holds Finance permissions AND zero floor/workshop operations, default straight into Finance Navigation.
  const hasFinanceAccess = canView("accounts") || canView("bills") || canView("payables");
  const hasFloorOpsAccess =
    canView("assembly") ||
    canView("service_jobs") ||
    canView("barcode") ||
    canView("deliveries") ||
    canView("transfers");
  const isPureFinanceGrantProfile = !loading && hasFinanceAccess && !hasFloorOpsAccess;

  const [navModeOverride, setNavModeOverride] = useState<"finance" | "all" | null>(() => {
    try {
      const saved = localStorage.getItem(NAV_MODE_KEY);
      return saved === "finance" || saved === "all" ? saved : null;
    } catch {
      return null;
    }
  });

  const useFinanceNav = isPureFinanceGrantProfile
    ? navModeOverride !== "all"
    : hasFinanceAccess && navModeOverride === "finance";

  const setNavMode = (mode: "finance" | "all") => {
    setNavModeOverride(mode);
    try {
      localStorage.setItem(NAV_MODE_KEY, mode);
    } catch {
      /* ignore */
    }
  };

  const visibleFinanceItems = useMemo(
    () => FINANCE_NAV_ITEMS.filter((item) => item.modules.some((m) => canView(m))),
    [canView]
  );

  const allModuleRoutes = modules
    .map((m) => m.route)
    .filter((r): r is string => Boolean(r));

  function isActive(href: string) {
    if (href === "/") return pathname === "/";
    if (href === "/accounts") return pathname === "/accounts";
    if (href === "/accounts/bank-upload") {
      return pathname === "/accounts/bank-upload" || pathname.startsWith("/accounts/reconcile/");
    }
    if (href === "/accounts/vendor-ledger") {
      return (
        pathname.startsWith("/accounts/vendor-ledger") ||
        pathname.startsWith("/vendors") ||
        pathname.startsWith("/ledger")
      );
    }
    if (pathname === href) return true;
    if (!pathname.startsWith(href + "/")) return false;
    return !allModuleRoutes.some(
      (other) =>
        other !== href &&
        other.length > href.length &&
        (pathname === other || pathname.startsWith(other + "/"))
    );
  }

  const groups = buildNavTree(modules);
  const [overrides, setOverrides] = useState<ExpandOverrides>(() => readOverrides());

  const expandedKeys = new Set<string>();
  for (const g of groups) {
    for (const node of g.items) {
      if (node.key === "stock_management") {
        expandedKeys.add(node.key);
        continue;
      }
      const override = overrides[node.key];
      const routeSaysOpen = node.children.some((c) => isActive(c.route!));
      if (override ?? routeSaysOpen) expandedKeys.add(node.key);
    }
  }

  function toggle(key: string) {
    setOverrides((prev) => {
      const next = { ...prev, [key]: !expandedKeys.has(key) };
      writeOverrides(next);
      return next;
    });
  }

  const { ref: navRef, atTop, atBottom, onScroll } = useScrollShadows<HTMLElement>([
    modules.length,
    useFinanceNav,
  ]);

  const activeRef = useRef<HTMLAnchorElement | null>(null);
  const didScrollToActive = useRef(false);
  useEffect(() => {
    if (didScrollToActive.current || !activeRef.current) return;
    activeRef.current.scrollIntoView({ block: "center" });
    didScrollToActive.current = true;
  }, [modules.length, expandedKeys.size]);

  const linkClass = (active: boolean) =>
    cn(
      "flex items-center gap-2.5 px-3 py-2 min-h-[40px] rounded-lg text-[13px] font-medium transition-colors focus-ring",
      active
        ? "bg-white text-[#17365c] font-bold shadow-xs"
        : "text-[#d5dfed] hover:bg-[#233a57] hover:text-white"
    );

  return (
    <aside
      className={cn(
        "w-64 h-screen sticky top-0 bg-[#14243b] text-white border-r border-[#1e3554] flex-col shrink-0",
        className
      )}
    >
      <div className="flex items-center justify-between gap-2 px-4 h-16 border-b border-[#253a57] shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src="/logo.jpg"
            alt="BCH OPS"
            className="h-9 w-9 rounded-lg object-cover ring-1 ring-white/25 bg-white shrink-0"
          />
          <div className="min-w-0 leading-tight">
            <span className="block text-[15px] font-bold tracking-tight text-white truncate">
              BCH Ops
            </span>
            <span className="block text-[10px] font-semibold uppercase tracking-[0.09em] text-[#a9b8cb] truncate">
              {useFinanceNav ? "Finance & Accounts" : "Operations Core"}
            </span>
          </div>
        </div>

        {/* Allow multi-module users (e.g. Admin) to switch into clean Finance Navigation in 1 click */}
        {!loading && hasFinanceAccess && hasFloorOpsAccess && (
          <div
            role="group"
            aria-label="Navigation mode"
            className="inline-flex rounded-md bg-[#0e1a2c] p-0.5 border border-[#2d4668] shrink-0"
          >
            <button
              type="button"
              onClick={() => setNavMode("finance")}
              aria-pressed={useFinanceNav}
              className={cn(
                "px-1.5 py-1 text-[10px] font-bold rounded transition-colors cursor-pointer",
                useFinanceNav ? "bg-[#185ad8] text-white" : "text-[#92a5bf] hover:text-white"
              )}
            >
              Fin
            </button>
            <button
              type="button"
              onClick={() => setNavMode("all")}
              aria-pressed={!useFinanceNav}
              className={cn(
                "px-1.5 py-1 text-[10px] font-bold rounded transition-colors cursor-pointer",
                !useFinanceNav ? "bg-[#185ad8] text-white" : "text-[#92a5bf] hover:text-white"
              )}
            >
              All
            </button>
          </div>
        )}
      </div>

      <div className="relative flex-1 min-h-0">
        {!atTop && (
          <div className="pointer-events-none absolute inset-x-0 top-0 z-10 h-5 bg-gradient-to-b from-[#14243b] to-transparent" />
        )}

        <nav
          ref={navRef}
          onScroll={onScroll}
          aria-label="Primary navigation"
          className="h-full overflow-y-auto overscroll-contain scrollbar-navy pt-3 pb-7 px-2.5"
        >
          {loading && (
            <div className="space-y-2 px-1 py-2">
              {Array.from({ length: 6 }).map((_, i) => (
                <div key={i} className="h-8 rounded-lg bg-white/10 animate-pulse" />
              ))}
            </div>
          )}

          {!loading && useFinanceNav ? (
            <div>
              <p className="px-3 mb-1.5 text-[10px] font-bold uppercase tracking-[0.1em] text-[#92a5bf]">
                Finance &amp; Accounting
              </p>
              <div className="space-y-0.5">
                {visibleFinanceItems.map((item) => {
                  const Icon = item.icon;
                  const active = isActive(item.href);
                  return (
                    <Link
                      key={item.key}
                      ref={active ? activeRef : undefined}
                      href={item.href}
                      aria-current={active ? "page" : undefined}
                      className={linkClass(active)}
                    >
                      <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                      <span className="truncate">{item.label}</span>
                    </Link>
                  );
                })}
              </div>
            </div>
          ) : (
            <>
              {!loading && groups.length === 0 && (
                <p className="px-3 py-4 text-xs text-[#92a5bf]">
                  No modules assigned. Ask an admin to grant your role access.
                </p>
              )}

              {!loading && <ApprovalsNavLink className="mb-2" />}

              {groups.map((group) => (
                <div key={group.title} className="mt-4 first:mt-0">
                  <p className="px-3 mb-1.5 text-[10px] font-bold uppercase tracking-[0.1em] text-[#92a5bf]">
                    {group.title}
                  </p>
                  <div className="space-y-0.5">
                    {group.items.map((item) => {
                      const Icon = moduleIcon(item.icon) ?? LayoutDashboard;
                      const hasChildren = item.children.length > 0;
                      const expanded = hasChildren && expandedKeys.has(item.key);
                      const selfActive = !!item.route && isActive(item.route);
                      const activeChild = item.children.find((c) => isActive(c.route!));

                      const label = (
                        <>
                          <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                          <span className="truncate">{item.label}</span>
                        </>
                      );

                      const chevron = (
                        <ChevronRight
                          aria-hidden="true"
                          className={cn(
                            "h-3.5 w-3.5 shrink-0 transition-transform",
                            expanded && "rotate-90"
                          )}
                        />
                      );

                      const alwaysOpen = item.key === "stock_management";

                      return (
                        <div key={item.key}>
                          {alwaysOpen ? (
                            <div className="flex items-center gap-2.5 px-3 py-2 min-h-[40px] text-[13px] font-semibold text-[#d5dfed]">
                              {label}
                            </div>
                          ) : !item.route && hasChildren ? (
                            <button
                              type="button"
                              onClick={() => toggle(item.key)}
                              aria-expanded={expanded}
                              aria-controls={`nav-${item.key}`}
                              className={cn(
                                linkClass(false),
                                "w-full text-left cursor-pointer",
                                activeChild && !expanded && "text-white font-semibold bg-[#213652]"
                              )}
                            >
                              {label}
                              <span className="ml-auto text-[#92a5bf]">{chevron}</span>
                            </button>
                          ) : (
                            <div className="flex items-center gap-0.5">
                              <Link
                                ref={selfActive && !activeChild ? activeRef : undefined}
                                href={item.route!}
                                aria-current={selfActive ? "page" : undefined}
                                className={cn(linkClass(selfActive), "flex-1 min-w-0")}
                              >
                                {label}
                              </Link>

                              {hasChildren && (
                                <button
                                  type="button"
                                  onClick={() => toggle(item.key)}
                                  aria-expanded={expanded}
                                  aria-controls={`nav-${item.key}`}
                                  aria-label={`${expanded ? "Collapse" : "Expand"} ${item.label}`}
                                  className="shrink-0 w-7 h-8 flex items-center justify-center rounded-lg text-[#92a5bf] hover:bg-[#233a57] hover:text-white transition-colors cursor-pointer focus-ring"
                                >
                                  {chevron}
                                </button>
                              )}
                            </div>
                          )}

                          {expanded && (
                            <div
                              id={`nav-${item.key}`}
                              role="group"
                              className="mt-0.5 ml-3.5 space-y-0.5 border-l border-[#2d4668] pl-2"
                            >
                              {item.children.map((child, i) => {
                                const ChildIcon = moduleIcon(child.icon) ?? LayoutDashboard;
                                const childActive = isActive(child.route!);
                                return (
                                  <div key={child.key}>
                                    {showDividerBefore(item.children, i) && (
                                      <div
                                        role="separator"
                                        className="my-1.5 mx-2 border-t border-[#2d4668]"
                                      />
                                    )}
                                    <Link
                                      ref={childActive ? activeRef : undefined}
                                      href={child.route!}
                                      aria-current={childActive ? "page" : undefined}
                                      className={linkClass(childActive)}
                                    >
                                      <ChildIcon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                                      <span className="truncate">{child.label}</span>
                                    </Link>
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))}
            </>
          )}
        </nav>

        {!atBottom && (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 z-10 h-5 bg-gradient-to-t from-[#14243b] to-transparent" />
        )}
      </div>

      <div className="border-t border-[#2d4668] bg-[#101e33] px-3.5 py-2.5 shrink-0">
        <Link
          href="/profile"
          className="flex min-w-0 items-center gap-2.5 rounded-lg -m-1 p-1 hover:bg-[#213652] focus-ring"
        >
          <div className="h-8 w-8 rounded-full bg-[#dbe7ff] text-[#184fb5] flex items-center justify-center shrink-0">
            <span className="text-[11px] font-bold">{initials}</span>
          </div>
          <div className="flex-1 min-w-0">
            <p className="text-xs font-semibold text-white truncate">{userName}</p>
            <p className="text-[11px] text-[#a9b8cb] truncate">{role?.name || "Operator"}</p>
          </div>
        </Link>
      </div>
    </aside>
  );
}

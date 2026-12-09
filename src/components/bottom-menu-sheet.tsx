"use client";

import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useSession } from "next-auth/react";
import { LayoutDashboard, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { usePermissions } from "@/lib/use-permissions";
import { moduleIcon } from "@/lib/module-icons";
import { buildNavTree } from "@/lib/nav-tree";

interface BottomMenuSheetProps {
  open: boolean;
  onClose: () => void;
}

/**
 * Thumb-friendly bottom-up navigation sheet opened from the mobile bottom bar's Menu tab.
 * Replaces the top-right side drawer toggle so staff can reach all granted modules with one thumb.
 */
export function BottomMenuSheet({ open, onClose }: BottomMenuSheetProps) {
  const pathname = usePathname();
  const { data: session } = useSession();
  const { modules, role, loading } = usePermissions();
  const panelRef = useRef<HTMLDivElement>(null);
  const prevPathRef = useRef(pathname);

  // Auto-close on route navigation (including browser back/forward)
  useEffect(() => {
    if (prevPathRef.current !== pathname) {
      prevPathRef.current = pathname;
      if (open) onClose();
    }
  }, [pathname, open, onClose]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    panelRef.current?.focus();

    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = prevOverflow;
    };
  }, [open, onClose]);

  if (!open || typeof document === "undefined") return null;

  const allModuleRoutes = modules
    .map((m) => m.route)
    .filter((r): r is string => Boolean(r));

  function isActive(href: string) {
    if (href === "/") return pathname === "/";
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
  const userName = session?.user?.name || "Staff";
  const badgeText = role?.name ? `${userName} · ${role.name}` : userName;

  function renderCard(key: string, href: string, label: string, iconName: string | null) {
    const active = isActive(href);
    const Icon = href === "/" ? LayoutDashboard : moduleIcon(iconName);
    return (
      <Link
        key={key}
        href={href}
        onClick={onClose}
        aria-current={active ? "page" : undefined}
        className={cn(
          "flex items-center gap-2.5 rounded-xl border px-3 py-2.5 min-h-[54px] transition-colors focus-ring",
          active
            ? "border-[#185ad8] bg-[#eef4ff] text-[#184fb5]"
            : "border-[#e2e8f0] bg-white text-[#18283e] hover:border-[#cbd5e1] hover:bg-slate-50"
        )}
      >
        <span
          className={cn(
            "h-8 w-8 rounded-full flex items-center justify-center shrink-0",
            active ? "bg-[#185ad8] text-white" : "bg-[#eef4ff] text-[#185ad8]"
          )}
        >
          <Icon className="h-4 w-4" aria-hidden="true" />
        </span>
        <span className="text-xs font-semibold leading-tight line-clamp-2">{label}</span>
      </Link>
    );
  }

  return createPortal(
    <div
      className="fixed inset-0 z-[60] flex flex-col justify-end lg:hidden"
      role="dialog"
      aria-modal="true"
      aria-label="Navigation menu"
    >
      <div
        className="absolute inset-0 bg-[#14243b]/45 backdrop-blur-[1px]"
        onClick={onClose}
      />

      <div
        ref={panelRef}
        tabIndex={-1}
        className="relative w-full max-h-[82vh] rounded-t-3xl bg-white text-[#18283e] shadow-2xl flex flex-col focus:outline-none animate-in slide-in-from-bottom-4 duration-200"
      >
        <div className="pt-2.5 pb-1 flex justify-center shrink-0">
          <div className="h-1 w-10 rounded-full bg-slate-300" aria-hidden="true" />
        </div>

        <div className="flex items-center justify-between gap-2 px-4 pb-3 border-b border-slate-100 shrink-0">
          <h2 className="text-base font-bold tracking-tight text-[#18283e]">Menu</h2>
          <div className="flex items-center gap-2 min-w-0">
            <span className="inline-flex items-center rounded-full bg-slate-100 px-2.5 py-1 text-[11px] font-semibold text-slate-600 truncate max-w-[180px]">
              {badgeText}
            </span>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close menu"
              className="min-h-[40px] min-w-[40px] inline-flex items-center justify-center rounded-full border border-slate-200 bg-white text-slate-600 hover:bg-slate-100 cursor-pointer focus-ring shrink-0"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        <nav className="flex-1 overflow-y-auto px-4 py-3 pb-safe space-y-4">
          {!loading && !modules.some((m) => m.route === "/") && (
            <div className="grid grid-cols-2 gap-2.5">
              {renderCard("dashboard-fallback", "/", "Dashboard", null)}
            </div>
          )}

          {loading && groups.length === 0 && (
            <p className="py-4 text-center text-xs text-slate-500">Loading menu…</p>
          )}

          {!loading && groups.length === 0 && (
            <p className="py-4 text-center text-xs text-slate-500">
              No modules are granted to your role yet.
            </p>
          )}

          {groups.map((group) => {
            const cards: { key: string; route: string; label: string; icon: string | null }[] = [];
            for (const item of group.items) {
              if (item.route) {
                cards.push({
                  key: item.key,
                  route: item.route,
                  label: item.label,
                  icon: item.icon,
                });
              }
              for (const child of item.children) {
                if (child.route) {
                  cards.push({
                    key: child.key,
                    route: child.route,
                    label: child.label,
                    icon: child.icon,
                  });
                }
              }
            }
            if (cards.length === 0) return null;

            return (
              <div key={group.title} className="space-y-2">
                <p className="text-[11px] font-bold uppercase tracking-wider text-slate-500 px-0.5">
                  {group.title}
                </p>
                <div className="grid grid-cols-2 gap-2.5">
                  {cards.map((c) => renderCard(c.key, c.route, c.label, c.icon))}
                </div>
              </div>
            );
          })}
        </nav>
      </div>
    </div>,
    document.body
  );
}

"use client";

import { useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { LayoutDashboard, LayoutGrid } from "lucide-react";
import { cn } from "@/lib/utils";
import { useBottomNav } from "@/lib/use-bottom-nav";
import { moduleIcon } from "@/lib/module-icons";
import { BottomMenuSheet } from "@/components/bottom-menu-sheet";

export function BottomNav() {
  const pathname = usePathname();
  const { tabs: pinned, hasNav } = useBottomNav();
  const [menuOpen, setMenuOpen] = useState(false);

  const tabs = [
    { key: "dashboard", href: "/", label: "Dashboard", icon: LayoutDashboard },
    ...pinned
      .filter((t) => t.href !== "/")
      .slice(0, 3)
      .map((t) => ({
        key: t.key,
        href: t.href,
        label: t.label,
        icon: moduleIcon(t.icon),
      })),
  ];

  if (!hasNav) return null;

  function isActive(href: string) {
    if (href === "/") return pathname === "/";
    return pathname.startsWith(href);
  }

  return (
    <>
      <nav
        aria-label="Mobile bottom navigation"
        className="lg:hidden fixed bottom-0 left-0 right-0 z-50 bg-white/95 backdrop-blur-xs border-t border-[#dce3ed] safe-bottom"
      >
        <div className="flex items-center justify-around h-16 max-w-xl mx-auto px-1.5 gap-1">
          {tabs.map((tab) => {
            const active = !menuOpen && isActive(tab.href);
            const Icon = tab.icon;

            return (
              <Link
                key={tab.key}
                href={tab.href}
                aria-current={active ? "page" : undefined}
                onClick={() => setMenuOpen(false)}
                className={cn(
                  "relative flex flex-col items-center justify-center flex-1 h-12 my-auto min-w-[44px] rounded-lg gap-0.5 transition-colors focus-ring",
                  active ? "bg-[#eef4ff] text-[#245ac7]" : "text-[#566679] hover:text-[#172437]"
                )}
              >
                <Icon className={cn("h-5 w-5", active && "stroke-[2.25px]")} aria-hidden="true" />
                <span
                  className={cn("text-[11px] truncate max-w-[72px]", active ? "font-bold" : "font-medium")}
                >
                  {tab.label}
                </span>
              </Link>
            );
          })}

          <button
            type="button"
            onClick={() => setMenuOpen((prev) => !prev)}
            aria-expanded={menuOpen}
            aria-haspopup="dialog"
            className={cn(
              "relative flex flex-col items-center justify-center flex-1 h-12 my-auto min-w-[44px] rounded-lg gap-0.5 transition-colors cursor-pointer focus-ring",
              menuOpen ? "bg-[#eef4ff] text-[#245ac7]" : "text-[#566679] hover:text-[#172437]"
            )}
          >
            <span className="relative">
              <LayoutGrid className={cn("h-5 w-5", menuOpen && "stroke-[2.25px]")} aria-hidden="true" />
              <span className="absolute -top-0.5 -right-1 h-1.5 w-1.5 rounded-full bg-[#245ac7]" aria-hidden="true" />
            </span>
            <span className={cn("text-[11px]", menuOpen ? "font-bold" : "font-medium")}>
              Menu
            </span>
          </button>
        </div>
      </nav>

      <BottomMenuSheet open={menuOpen} onClose={() => setMenuOpen(false)} />
    </>
  );
}

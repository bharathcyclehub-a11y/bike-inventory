"use client";

import Link from "next/link";
import { signOut, useSession } from "next-auth/react";
import { LogOut } from "lucide-react";
import { ApprovalsBadge } from "@/components/approvals-badge";
import { NotificationsBell } from "@/components/notifications-bell";
import { clearPermissionCache } from "@/lib/use-permissions";
import { createLogger } from "@/lib/logger";
import { getUserInitials } from "@/lib/utils";

const log = createLogger("layout:header");

export function Header() {
  const { data: session } = useSession();
  const userName = session?.user?.name || "User";
  const initials = getUserInitials(userName);

  function handleSignOut() {
    log.info("sign out");
    clearPermissionCache();
    void signOut({ redirect: false }).finally(() => {
      window.location.assign("/login");
    });
  }

  return (
    <header className="sticky top-0 z-40 bg-white/95 backdrop-blur-xs border-b border-[#dce3ed] safe-top">
      <div className="flex items-center justify-between h-14 px-4 w-full">
        <Link href="/" className="flex min-h-[44px] items-center gap-2 focus-ring rounded-lg shrink-0">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/logo.jpg" alt="BCH OPS" className="h-8 w-8 rounded-md object-cover border border-[#dce3ed]" />
          <div className="leading-tight">
            <span className="block text-sm font-bold tracking-tight text-[#18283e]">
              BCH Ops
            </span>
            <span className="block text-[10px] font-semibold uppercase tracking-wider text-[#526178]">
              Live Hub
            </span>
          </div>
        </Link>
        <div className="flex items-center gap-1.5">
          <ApprovalsBadge />
          <NotificationsBell />
          <Link
            href="/profile"
            aria-label="Profile"
            className="flex items-center gap-2 rounded-lg px-2 py-1 hover:bg-[#edf2fa] transition-colors focus-ring min-h-[44px] min-w-[44px]"
          >
            <span className="text-xs font-medium text-[#526178] hidden sm:block max-w-[120px] truncate">
              {userName}
            </span>
            <span className="h-8 w-8 rounded-full bg-[#dbe7ff] text-[#184fb5] flex items-center justify-center shrink-0">
              <span className="text-[11px] font-bold">
                {initials}
              </span>
            </span>
          </Link>
          <button
            type="button"
            onClick={handleSignOut}
            className="inline-flex items-center justify-center gap-1.5 min-h-[44px] min-w-[44px] px-2.5 rounded-lg border border-red-200 bg-white text-xs font-semibold text-red-600 hover:bg-red-50 hover:border-red-300 transition-colors cursor-pointer focus-ring shrink-0"
          >
            <LogOut className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span className="sr-only sm:not-sr-only">Sign out</span>
          </button>
        </div>
      </div>
    </header>
  );
}

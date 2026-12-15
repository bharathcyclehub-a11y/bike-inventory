"use client";

import Link from "next/link";
import { signOut, useSession } from "next-auth/react";
import { redirect } from "next/navigation";
import { LogOut, Store } from "lucide-react";
import { Header } from "@/components/header";
import { BottomNav } from "@/components/bottom-nav";
import { AppSidebar } from "@/components/app-sidebar";
import { PwaInstallBanner } from "@/components/pwa-install-banner";
import { useBottomNav } from "@/lib/use-bottom-nav";
import { ApprovalsBadge } from "@/components/approvals-badge";
import { NotificationsBell } from "@/components/notifications-bell";
import { PushPromptCard } from "@/components/push-prompt-card";
import { clearPermissionCache, usePermissions } from "@/lib/use-permissions";
import { invalidateApiCache } from "@/lib/api-client";
import { BackgroundPrefetcher } from "@/components/background-prefetcher";
import { useInboxSync } from "@/stores/inbox";
import { createLogger } from "@/lib/logger";
import { cn, getUserInitials } from "@/lib/utils";

const log = createLogger("dashboard:layout");

export default function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const { data: session, status } = useSession();
  const { hasNav } = useBottomNav();
  const { role } = usePermissions();
  useInboxSync();

  if (status === "loading") {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50">
        <div className="h-8 w-8 border-2 border-slate-900 border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  if (status === "unauthenticated") {
    redirect("/login");
  }

  const sessionUser = session?.user as { userId?: string; name?: string } | undefined;
  if (!sessionUser?.userId) {
    redirect("/login");
  }

  const userName = sessionUser.name || "Operator";
  const initials = getUserInitials(userName, "OP");

  function handleSignOut() {
    log.info("sign out");
    clearPermissionCache();
    invalidateApiCache();
    void signOut({ redirect: false }).finally(() => {
      window.location.assign("/login");
    });
  }

  return (
    <div className={cn("flex min-h-screen bg-[#f5f7fa]", !hasNav && "nav-hidden")}>
      {/* Desktop sidebar (lg+) */}
      <AppSidebar className="hidden lg:flex" />

      <div className="flex flex-col flex-1 min-w-0 min-h-screen">
        {/* Mobile top header (< lg) */}
        <div className="sticky top-0 z-40 lg:hidden">
          <Header />
        </div>

        {/* Desktop Stitch R2 Top Context Bar (`lg+`, non-sticky so sticky table headers work cleanly) */}
        <div className="hidden lg:flex h-16 items-center justify-between gap-4 border-b border-[#dce3ed] bg-white px-6 xl:px-8">
          <div className="flex items-center gap-3 min-w-0">
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-[#edf4ff] border border-[#d5e4ff] text-xs font-semibold text-[#18283e]">
              <Store className="h-3.5 w-3.5 text-[#185ad8] shrink-0" aria-hidden="true" />
              <span>BCH Network</span>
            </span>
            <span className="h-4 w-px bg-[#dce3ed]" aria-hidden="true" />
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[#526178]">
              <span className="h-2 w-2 rounded-full bg-emerald-500" aria-hidden="true" />
              <span>Live Operations</span>
            </span>
          </div>

          <div className="flex items-center gap-2.5">
            <ApprovalsBadge />
            <NotificationsBell />
            <span className="h-5 w-px bg-[#dce3ed] mx-0.5" aria-hidden="true" />
            <Link
              href="/profile"
              className="flex items-center gap-2.5 rounded-lg px-2 py-1 hover:bg-[#f0f4fa] transition-colors focus-ring"
            >
              <div className="text-right leading-tight">
                <p className="text-xs font-semibold text-[#18283e]">{userName}</p>
                <p className="text-[11px] font-medium text-[#526178]">{role?.name || "Staff"}</p>
              </div>
              <span className="h-8 w-8 rounded-full bg-[#dbe7ff] text-[#184fb5] flex items-center justify-center text-[11px] font-bold shrink-0">
                {initials}
              </span>
            </Link>
            <button
              type="button"
              onClick={handleSignOut}
              className="inline-flex items-center gap-1.5 rounded-lg border border-red-200 bg-white px-2.5 py-1.5 min-h-[36px] text-xs font-semibold text-red-600 hover:bg-red-50 hover:border-red-300 transition-colors cursor-pointer focus-ring shrink-0"
            >
              <LogOut className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>Sign out</span>
            </button>
          </div>
        </div>

        <main className="flex-1 pb-nav lg:pb-10">
          <div className="w-full max-w-[1440px] mx-auto px-4 py-4 lg:px-6 xl:px-8 lg:py-6">
            <PushPromptCard />
            {children}
          </div>
        </main>

        {/* Background route + API prefetcher */}
        <BackgroundPrefetcher />

        {/* PWA Install Banner */}
        <PwaInstallBanner />

        {/* Mobile bottom nav (hidden on desktop) */}
        <div className="lg:hidden">
          <BottomNav />
        </div>
      </div>
    </div>
  );
}

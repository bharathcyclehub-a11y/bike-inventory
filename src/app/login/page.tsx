// The login screen.
//
// A SERVER component, deliberately, and this is the whole reason for the file split.
//
// THE BUG THIS FIXES
// ------------------
// `/login` is excluded from the middleware matcher (src/middleware.ts) so that someone with
// no session can reach it — that exclusion is correct and must stay. But it also means
// `withAuth` never runs here, and the page itself used to be a client component that never
// asked whether anyone was already signed in. So a signed-in user could open /login, see the
// form, and sign in again as somebody else.
//
// On a shared counter phone that is not cosmetic: the session swaps under the previous user
// without them signing out, and the push device row registered to them stays behind (see
// docs/code-review-2026-09-02.md §5.5), so notifications for the previous user keep arriving
// on a device now held by someone else.
//
// Checking here rather than in middleware keeps the matcher exclusion honest: the page stays
// reachable without a session, and only the redirect is conditional.
//
// `getCurrentUser()` rather than `getServerSession()` on purpose — it re-reads the row, so a
// DEACTIVATED account holding a still-valid cookie is treated as signed out and stays on this
// page. Redirecting it to "/" instead would bounce it into a dashboard it cannot use.

import { redirect } from "next/navigation";
import { getCurrentUser } from "@/lib/auth-helpers";
import { LoginForm } from "./login-form";

export const dynamic = "force-dynamic";

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ callbackUrl?: string }>;
}) {
  const user = await getCurrentUser();
  const { callbackUrl } = await searchParams;

  // Only ever redirect to a path on this origin. A `callbackUrl` arrives from the middleware
  // as a query parameter, so an absolute URL there would be an open redirect — hand someone a
  // /login?callbackUrl=https://… link and a signed-in click lands them off-site.
  const defaultHome =
    user?.roleKey === "ADMIN"
      ? "/activity"
      : user?.roleKey === "MECHANIC"
        ? "/assembly?tab=mine"
        : "/";
  const safeTarget =
    callbackUrl && callbackUrl.startsWith("/") && !callbackUrl.startsWith("//")
      ? callbackUrl === "/"
        ? defaultHome
        : callbackUrl
      : defaultHome;

  if (user) redirect(safeTarget);

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-[#F8FAFC] px-4 py-6 sm:py-10">
      <div className="w-full max-w-4xl overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm grid grid-cols-1 md:grid-cols-12">
        {/* Storefront showcase panel */}
        <div className="relative md:col-span-6 h-48 sm:h-56 md:h-auto min-h-[192px] md:min-h-[460px] bg-slate-900 overflow-hidden">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src="/images/bch-storefront-login.jpg"
            alt="Bharath Cycle Hub showroom storefront, Since 1987"
            className="h-full w-full object-cover object-center"
          />
          <div
            aria-hidden="true"
            className="absolute inset-0 bg-gradient-to-t from-slate-950/90 via-slate-900/35 to-slate-900/20"
          />
          <div className="absolute inset-x-0 bottom-0 p-5 sm:p-6 text-white">
            <span className="inline-flex items-center gap-1.5 rounded-full bg-blue-600/95 px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-[0.08em] text-white shadow-xs">
              Since 1987
            </span>
            <h2 className="mt-2 text-lg sm:text-xl font-bold tracking-tight text-white">
              Bharath Cycle Hub
            </h2>
            <p className="mt-0.5 text-xs text-slate-200 max-w-xs">
              Unified showroom, godown, assembly &amp; operations core across BCH and BCC stores.
            </p>
          </div>
        </div>

        {/* Sign-in panel */}
        <div className="md:col-span-6 flex flex-col justify-center p-6 sm:p-8">
          <div className="flex items-center gap-3 mb-5">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src="/logo.jpg"
              alt="BCH OPS"
              className="h-11 w-11 rounded-xl object-cover ring-1 ring-slate-200 shrink-0"
            />
            <div className="min-w-0">
              <h1 className="text-xl font-bold tracking-tight text-slate-900">BCH OPS</h1>
              <p className="text-[11px] font-semibold uppercase tracking-[0.08em] text-blue-700">
                Terminal Sign-In
              </p>
            </div>
          </div>

          <p className="text-xs text-slate-600 mb-4">
            Enter your assigned operator access code to continue
          </p>

          <LoginForm redirectTo={safeTarget} />

          <p className="mt-5 text-[11px] text-slate-500 text-center">
            Contact administrator or store manager if you don&apos;t have an access code
          </p>
        </div>
      </div>
    </div>
  );
}

// Navigation is derived from the `modules` table at runtime (see src/lib/rbac.ts and
// src/stores/permissions.ts), not from tables in this file.
//
// Everything that used to live here — getPrimaryTabs(), getDesktopExtraTabs(),
// FEATURE_NAV_ITEMS, NAV_FEATURE_MAP — was a per-role hardcoded list. Those lists were the
// reason granting someone a feature had no effect on what they could see: the nav ignored
// grants entirely. They are gone. Only the desktop route helper remains.

const DESKTOP_EXACT_ROUTES = new Set([
  "/accounts",
  "/activity",
  "/barcode",
  "/deliveries",
  "/inbound",
  "/reports",
  "/stock",
  "/team",
  "/vendors",
]);

const DESKTOP_DETAIL_PREFIXES = ["/deliveries/", "/inbound/", "/stock/", "/vendors/"];

/**
 * Map a dashboard href onto its /desktop equivalent ONLY when that route exists under
 * `src/app/desktop/`. Unported modules resolve directly to their responsive `(dashboard)` route
 * so `<Link>` prefetches in `/desktop` do not 404.
 */
export function desktopHref(href: string): string {
  if (href === "/") return "/desktop";
  if (DESKTOP_EXACT_ROUTES.has(href)) return `/desktop${href}`;
  if (DESKTOP_DETAIL_PREFIXES.some((prefix) => href.startsWith(prefix))) {
    // Only single-segment [id] pages exist under /desktop/{deliveries,inbound,stock,vendors}/[id]
    const rest = href.slice(href.indexOf("/", 1) + 1);
    if (rest && !rest.includes("/")) return `/desktop${href}`;
  }
  return href;
}

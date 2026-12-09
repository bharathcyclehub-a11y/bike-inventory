"use client";

import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { usePermissions } from "@/lib/use-permissions";
import { prefetchApi } from "@/lib/api-client";

/**
 * Silently pre-warms Next.js route bundles and common GET API payloads when the
 * browser is idle after initial dashboard mount, gated strictly on the user's
 * granted permissions.
 */
export function BackgroundPrefetcher() {
  const router = useRouter();
  const { can, loading } = usePermissions();
  const ranRef = useRef(false);

  useEffect(() => {
    if (loading || ranRef.current) return;
    ranRef.current = true;

    const routes: string[] = ["/"];
    const apiUrls: string[] = ["/api/stores", "/api/warehouses"];

    if (can("stock_audit", "view")) {
      routes.push("/stock-audit", "/stock-audit/new");
      apiUrls.push("/api/stock-counts/dashboard", "/api/stock-counts?page=1&limit=20");
    }
    if (can("inbound", "view")) {
      routes.push("/inbound");
      apiUrls.push("/api/inbound/stats", "/api/inbound?page=1&limit=25");
    }
    if (can("deliveries", "view")) {
      routes.push("/deliveries");
      apiUrls.push("/api/deliveries/stats", "/api/deliveries/dashboard?channel=BLR");
    }
    if (can("stock", "view")) {
      routes.push("/stock");
    }
    if (can("brands", "view")) {
      apiUrls.push("/api/brands");
    }
    if (can("categories", "view")) {
      apiUrls.push("/api/categories");
    }
    if (can("transfers", "view")) {
      routes.push("/transfers");
    }

    const timers: Array<ReturnType<typeof setTimeout>> = [];
    let cancelled = false;

    const startWarmup = () => {
      if (cancelled) return;
      for (const r of routes) {
        router.prefetch(r);
      }
      // Stagger API prefetches gently so we never contend with user-initiated clicks.
      apiUrls.forEach((url, idx) => {
        const t = setTimeout(() => {
          if (!cancelled) prefetchApi(url, 30_000);
        }, 250 + idx * 180);
        timers.push(t);
      });
    };

    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };

    let idleId: number | null = null;
    if (typeof win.requestIdleCallback === "function") {
      idleId = win.requestIdleCallback(startWarmup, { timeout: 1500 });
    } else {
      timers.push(setTimeout(startWarmup, 900));
    }

    return () => {
      cancelled = true;
      if (idleId !== null && typeof win.cancelIdleCallback === "function") {
        win.cancelIdleCallback(idleId);
      }
      for (const t of timers) clearTimeout(t);
    };
  }, [loading, can, router]);

  return null;
}

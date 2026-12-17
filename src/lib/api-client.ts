"use client";

// ─── The one way the browser talks to our API ────────────────────────────────
//
// Replaces the `fetch(url).then(r => r.json())` pattern repeated across the app, which has
// a specific failure this module exists to remove.
//
// THE BUG IT FIXES
// ----------------
// `res.json()` assumes the body is JSON. Three things routinely make it HTML instead:
//
//   1. The session expired. `middleware.ts` answers a protected route with 307 -> /login.
//      fetch FOLLOWS redirects, so the browser receives the login PAGE with status 200.
//      `res.ok` is true, every status check passes, and `.json()` dies on "<!DOCTYPE".
//      Verified on this app: POST /api/zoho/trigger-pull with no cookie ->
//      307 -> /login -> 200 text/html.
//
//   2. An upstream gateway timed out. Zoho's own error pages are bare `<html><head>…`,
//      which is exactly the "<html><hea" seen in the stock-fetch report.
//
//   3. The route crashed and the framework rendered an error page.
//
// In all three the user was shown `Unexpected token '<', "<html><hea"... is not valid JSON`
// — a message that names the symptom and hides the cause. Here the content-type is checked
// BEFORE parsing, so the thrown error says which of the three actually happened.

import { createLogger } from "@/lib/logger";

const log = createLogger("http");

export interface ApiEnvelope<T> {
  success: boolean;
  /**
   * Absent on an error body. `errorResponse` omits the key entirely unless a route passes
   * structured detail (P9's duplicate-PO 409 is the first that does), so this cannot be typed
   * as always-present without lying to every error path that reads the envelope.
   */
  data: T;
  error?: string;
  /**
   * Present only on responses built by `paginatedResponse` (src/lib/api-utils.ts). It sits
   * BESIDE `data`, not inside it, which is why `apiFetch` — which returns `data` — cannot
   * see it. Callers that need the page block use `apiFetchEnvelope` below.
   */
  pagination?: PageMeta;
  /** Optional status-tab counts returned alongside paginated `/api/products?includeCounts=1`. */
  counts?: Record<string, number>;
}

/** The block `paginatedResponse` attaches. Shape is fixed by src/lib/api-utils.ts. */
export interface PageMeta {
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  hasMore: boolean;
}

/** Thrown for any non-success outcome. Carries enough to log or branch on. */
export class ApiError extends Error {
  status: number;
  url: string;
  /** True when the failure was an expired/absent session rather than a real fault. */
  isAuth: boolean;
  /**
   * True when the request was aborted by `timeoutMs` rather than answered.
   *
   * Distinguished from a network failure because the two need different words: a timeout
   * means the request WAS sent and may still be running upstream, so "try again" is honest
   * advice; "check your connection" is not.
   */
  isTimeout: boolean;

  /**
   * Structured detail from the failing response's `data` key, when the route sent one.
   *
   * For the refusals a screen must ACT on rather than only display. The first is P9's
   * duplicate-PO 409, whose `{ conflicts: [...] }` is what lets the new-PO screen offer
   * "Open PO-00042" and "Remove those lines and continue" instead of one red sentence.
   *
   * `unknown`, so a caller has to narrow it. It comes off the wire.
   */
  data?: unknown;

  constructor(
    message: string,
    opts: { status: number; url: string; isAuth?: boolean; isTimeout?: boolean; data?: unknown }
  ) {
    super(message);
    this.name = "ApiError";
    this.status = opts.status;
    this.url = opts.url;
    this.isAuth = opts.isAuth ?? false;
    this.isTimeout = opts.isTimeout ?? false;
    this.data = opts.data;
  }
}

/**
 * Options every entry point accepts. `json` serialises the body; `timeoutMs` aborts the
 * request.
 *
 * `timeoutMs` is IGNORED when the caller passes its own `signal` — two abort sources on one
 * request means whichever fires first wins and the loser's reason is lost, so the caller's
 * own cancellation stays authoritative.
 */
export type ApiInit = Omit<RequestInit, "body"> & {
  json?: unknown;
  body?: BodyInit | null;
  /** Abort after this many milliseconds. Ignored if `signal` is supplied. */
  timeoutMs?: number;
  /** Client-side GET cache TTL in ms (default 25s; pass 0 to bypass cache). */
  cacheTtlMs?: number;
};

let requestSeq = 0;

interface ClientCacheEntry {
  envelope: ApiEnvelope<unknown>;
  storedAt: number;
  ttlMs: number;
}

const DEFAULT_CLIENT_TTL_MS = 25_000;
const STALE_REVALIDATE_AFTER_MS = 8_000;
const MAX_CLIENT_CACHE_ENTRIES = 120;

/**
 * Live operational endpoints where barcode scans, unit statuses, task queues, stock transfers,
 * and outward manifests mutate across staff devices in real time — never serve stale 25s GET
 * cache entries unless a caller explicitly opts in with `cacheTtlMs > 0`.
 */
const LIVE_OPERATIONAL_API_PREFIXES = [
  "/api/assembly",
  "/api/transfer-orders",
  "/api/deliveries",
  "/api/units",
  "/api/inbound",
  "/api/stock",
  "/api/bins",
  "/api/stock-counts",
];

function defaultClientTtlForUrl(url: string): number {
  const path = url.split("?")[0];
  if (
    LIVE_OPERATIONAL_API_PREFIXES.some(
      (prefix) => path === prefix || path.startsWith(`${prefix}/`)
    )
  ) {
    return 0;
  }
  return DEFAULT_CLIENT_TTL_MS;
}

const clientGetCache = new Map<string, ClientCacheEntry>();
const clientInflight = new Map<string, Promise<ApiEnvelope<unknown>>>();

function resourcePrefix(url: string): string {
  const path = url.split("?")[0];
  const parts = path.split("/").filter(Boolean); // ["api", "stock-counts", ...]
  return parts.length >= 2 ? `/${parts[0]}/${parts[1]}` : path;
}

export function invalidateApiCache(prefix?: string): void {
  if (!prefix) {
    clientGetCache.clear();
    return;
  }
  for (const key of clientGetCache.keys()) {
    if (key.startsWith(prefix)) clientGetCache.delete(key);
  }
}

function setClientCache(url: string, envelope: ApiEnvelope<unknown>, ttlMs: number): void {
  if (clientGetCache.has(url)) clientGetCache.delete(url);
  clientGetCache.set(url, { envelope, storedAt: Date.now(), ttlMs });
  if (clientGetCache.size > MAX_CLIENT_CACHE_ENTRIES) {
    const oldest = clientGetCache.keys().next().value;
    if (oldest) clientGetCache.delete(oldest);
  }
}

/** Silently warm the client GET cache in the background; never throws. */
export function prefetchApi(url: string, ttlMs = DEFAULT_CLIENT_TTL_MS): void {
  if (typeof window === "undefined") return;
  const cached = clientGetCache.get(url);
  if (cached && Date.now() - cached.storedAt < cached.ttlMs) return;
  if (clientInflight.has(url)) return;
  void apiFetchEnvelope(url, { cacheTtlMs: ttlMs }).catch(() => {});
}

/**
 * Call an internal API route and return `data` from the success envelope.
 *
 *     const rows = await apiFetch<StockRow[]>("/api/stock");
 *     await apiFetch("/api/zoho/trigger-pull", { method: "POST", json: { step: "init" } });
 *
 * Throws ApiError on any failure — including the HTML cases above — so callers use
 * try/catch instead of hand-checking `res.ok` and `res.success` at every call site.
 */
export async function apiFetch<T = unknown>(url: string, init: ApiInit = {}): Promise<T> {
  return (await apiFetchEnvelope<T>(url, init)).data;
}

/**
 * As `apiFetch`, but returns the WHOLE envelope instead of just `data`.
 *
 * Exists because `paginatedResponse` puts its page block beside `data`, so a list screen that
 * needs `total` / `totalPages` cannot get them from `apiFetch`. Before this, the only way was
 * to hand-roll `fetch` in the page and re-implement the HTML guard badly — which is the exact
 * thing CLAUDE.md bans and this module exists to prevent.
 *
 *     const { data, pagination } = await apiFetchEnvelope<TeamUser[]>("/api/users?page=2");
 */
export async function apiFetchEnvelope<T = unknown>(
  url: string,
  init: ApiInit = {}
): Promise<ApiEnvelope<T>> {
  const method = (init.method || "GET").toUpperCase();
  const ttlMs = init.cacheTtlMs ?? defaultClientTtlForUrl(url);
  const canUseClientCache =
    typeof window !== "undefined" &&
    method === "GET" &&
    ttlMs > 0 &&
    init.cache !== "no-store";

  if (canUseClientCache) {
    const cached = clientGetCache.get(url);
    if (cached) {
      const age = Date.now() - cached.storedAt;
      if (age < cached.ttlMs) {
        // Stale-while-revalidate: return cached immediately and refresh in background if older than 8s.
        if (age > STALE_REVALIDATE_AFTER_MS && !clientInflight.has(url)) {
          const refresh = fetchFreshEnvelope<T>(url, { ...init, cacheTtlMs: ttlMs }, method)
            .then((env) => {
              setClientCache(url, env as ApiEnvelope<unknown>, ttlMs);
              return env;
            })
            .finally(() => {
              clientInflight.delete(url);
            });
          clientInflight.set(url, refresh as Promise<ApiEnvelope<unknown>>);
          void refresh.catch(() => {});
        }
        return cached.envelope as ApiEnvelope<T>;
      }
      clientGetCache.delete(url);
    }

    const existing = clientInflight.get(url);
    if (existing) {
      return existing as Promise<ApiEnvelope<T>>;
    }
  }

  const promise = fetchFreshEnvelope<T>(url, init, method);

  if (canUseClientCache) {
    clientInflight.set(url, promise as Promise<ApiEnvelope<unknown>>);
  }

  try {
    const envelope = await promise;
    if (canUseClientCache) {
      setClientCache(url, envelope as ApiEnvelope<unknown>, ttlMs);
    } else if (method !== "GET") {
      invalidateApiCache(resourcePrefix(url));
      invalidateApiCache("/api/dashboard");
      invalidateApiCache("/api/approvals");
    }
    return envelope;
  } finally {
    if (canUseClientCache) {
      clientInflight.delete(url);
    }
  }
}

async function fetchFreshEnvelope<T = unknown>(
  url: string,
  init: ApiInit,
  method: string
): Promise<ApiEnvelope<T>> {
  const id = ++requestSeq;
  const started = Date.now();

  const { json, timeoutMs, cacheTtlMs: _ttl, ...rest } = init;
  void _ttl;
  const options: RequestInit = { ...rest };
  if (json !== undefined) {
    options.method = method;
    options.headers = { "Content-Type": "application/json", ...(init.headers || {}) };
    options.body = JSON.stringify(json);
  }

  // Only when the caller has not supplied its own signal — see the note on ApiInit.
  const useTimeout = typeof timeoutMs === "number" && timeoutMs > 0 && !init.signal;
  const controller = useTimeout ? new AbortController() : null;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  if (controller) {
    options.signal = controller.signal;
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  }

  log.debug(`#${id} -> ${method} ${url}`, json !== undefined ? { body: json } : undefined);

  let res: Response;
  try {
    res = await fetch(url, options);
  } catch (e) {
    // A timeout arrives here as an AbortError, indistinguishable from a real network failure
    // unless we remember that WE aborted it. `timedOut` is that memory.
    if (timedOut) {
      const secs = Math.round((timeoutMs as number) / 1000);
      log.error(`#${id} xx ${method} ${url} — timed out after ${timeoutMs}ms`);
      // Says nothing about WHY: this client serves every screen, most of which never call Zoho.
      // It used to blame Zoho for every timeout, which sent a stock-audit approval — pure
      // database work — hunting for a Zoho fault (plan 0510). The server may still finish
      // after the browser gives up, hence "check before trying again".
      throw new ApiError(
        `Timed out after ${secs}s — the server did not answer in time. Refresh to check whether it went through before trying again.`,
        { status: 0, url, isTimeout: true }
      );
    }
    // Network-level: offline, DNS, connection reset. No response object exists.
    const msg = e instanceof Error ? e.message : "Network request failed";
    log.error(`#${id} xx ${method} ${url} — network failure`, { error: msg });
    throw new ApiError(`Cannot reach the server. Check your connection.`, { status: 0, url });
  } finally {
    if (timer) clearTimeout(timer);
  }

  const ms = Date.now() - started;
  const type = res.headers.get("content-type") || "";
  const isJson = type.includes("application/json");

  // --- The HTML guard. Runs BEFORE any parse attempt. ---
  if (!isJson) {
    const peek = (await res.text().catch(() => "")).slice(0, 200);
    const looksLikeLogin = res.redirected
      ? res.url.includes("/login")
      : /login|sign in/i.test(peek);

    if (looksLikeLogin || res.status === 401 || res.status === 403) {
      log.warn(`#${id} <- ${method} ${url} — session expired (${res.status}, ${ms}ms)`, {
        redirectedTo: res.redirected ? res.url : undefined,
      });
      throw new ApiError("Your session has expired. Please sign in again.", {
        status: res.status,
        url,
        isAuth: true,
      });
    }

    log.error(`#${id} <- ${method} ${url} — expected JSON, got ${type || "unknown"} (${res.status}, ${ms}ms)`, {
      status: res.status,
      contentType: type,
      bodyPreview: peek,
    });
    throw new ApiError(
      res.status >= 500
        ? `The server failed while handling this request (${res.status}). It returned a page instead of data — usually a timeout or a crash.`
        : `Unexpected ${res.status} response from ${url}.`,
      { status: res.status, url }
    );
  }

  let payload: ApiEnvelope<T>;
  try {
    payload = (await res.json()) as ApiEnvelope<T>;
  } catch {
    log.error(`#${id} <- ${method} ${url} — malformed JSON (${res.status}, ${ms}ms)`);
    throw new ApiError("The server sent a malformed response.", { status: res.status, url });
  }

  if (!res.ok || payload?.success === false) {
    const msg = payload?.error || `Request failed (${res.status})`;
    log.warn(`#${id} <- ${method} ${url} — ${res.status} ${msg} (${ms}ms)`);
    // The envelope's `data` is carried through. Before P9 only `error` survived, so a route
    // could send structured detail with its refusal and the client would silently drop it.
    throw new ApiError(msg, {
      status: res.status,
      url,
      isAuth: res.status === 401,
      data: (payload as { data?: unknown })?.data,
    });
  }

  log.debug(`#${id} <- ${method} ${url} — ${res.status} ok (${ms}ms)`);
  return payload;
}

/**
 * Non-throwing variant, for call sites that render an inline error instead of a toast.
 *
 *     const { data, error } = await apiTry<StockRow[]>("/api/stock");
 */
export async function apiTry<T = unknown>(
  url: string,
  init?: ApiInit
): Promise<{
  data: T | null;
  error: string | null;
  isAuth: boolean;
  isTimeout: boolean;
  /** The failing response's structured detail, when it sent one. See ApiError.data. */
  errorData?: unknown;
  /** The failing response's HTTP status, so a caller can branch on 409 vs 400. */
  status?: number;
}> {
  try {
    return { data: await apiFetch<T>(url, init), error: null, isAuth: false, isTimeout: false };
  } catch (e) {
    const err = e instanceof ApiError ? e : null;
    return {
      data: null,
      error: e instanceof Error ? e.message : "Request failed",
      isAuth: err?.isAuth ?? false,
      isTimeout: err?.isTimeout ?? false,
      errorData: err?.data,
      status: err?.status,
    };
  }
}

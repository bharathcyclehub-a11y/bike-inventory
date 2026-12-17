// Shared OAuth + API client for every Zoho-family integration.
//
// Zoho Books, Zakya POS and Zoho Inventory used to be three separate files — zoho.ts (510
// lines), zakya.ts (369) and zoho-inventory.ts (331). All three declared the SAME
// `ZOHO_ACCOUNTS_URL` constant and carried verbatim copies of init(), refreshAccessToken(),
// delay(), apiCall() and exchangeGrantToken(). Roughly 465 of those 1,210 lines were
// duplicated three ways.
//
// The only genuine difference between the three is one line: the API base URL.
import { prisma } from "@/lib/db";
import { readJson } from "@/lib/http-json";
import { createLogger } from "@/lib/logger";
// Type-only: the registry describes the endpoints, it does not dispatch them. Importing the
// key type keeps a typo in a log label a compile error rather than a mystery in a log file.
import type { EndpointKey } from "./endpoints";
import {
  IntegrationBlockedError,
  buildMockIntegrationResponse,
  resolveIntegrationSafetyPolicy,
} from "./safety-guard";

export { IntegrationBlockedError };

const log = createLogger("integrations");

/** All three use the same Zoho India accounts endpoint. */
const ACCOUNTS_URL = "https://accounts.zoho.in/oauth/v2/token";

export const PROVIDERS = ["ZOHO_BOOKS", "ZAKYA_POS", "ZOHO_INVENTORY"] as const;
export type ProviderKey = (typeof PROVIDERS)[number];

export function isProviderKey(v: unknown): v is ProviderKey {
  return typeof v === "string" && (PROVIDERS as readonly string[]).includes(v);
}

/** Human labels, for messages a person will read. */
export const PROVIDER_LABELS: Record<ProviderKey, string> = {
  ZOHO_BOOKS: "Zoho Books",
  ZAKYA_POS: "Zakya POS",
  ZOHO_INVENTORY: "Zoho Inventory",
};

/** Raised when an upstream integration explicitly rejects with HTTP 429 cooldown. */
export class IntegrationRateLimitError extends Error {
  readonly status = 429;
  constructor(
    readonly provider: ProviderKey,
    readonly retryAfterSeconds: number,
    message: string
  ) {
    super(message);
    this.name = "IntegrationRateLimitError";
  }
}

const MAX_INLINE_RETRY_AFTER_SECONDS = 5;
const rateLimitCooldownUntil = new Map<string, number>();
const rateLimitCooldownLoaded = new Set<string>();

function rateLimitBucketForEndpoint(endpoint: string, key?: EndpointKey): string {
  if (key === "serialnumbers.list.inventory" || endpoint.startsWith("/items/serialnumbers")) {
    return "serialnumbers";
  }
  return "general";
}

function cooldownSettingKey(provider: ProviderKey, bucket: string): string {
  return `RATE_LIMIT_COOLDOWN:${provider}:${bucket}`;
}

function formatRateLimitMessage(label: string, bucket: string, remainingSec: number): string {
  const safeSec = Math.max(1, Math.ceil(remainingSec));
  const waitText =
    safeSec >= 120
      ? `${Math.ceil(safeSec / 60)} minutes`
      : safeSec >= 60
      ? `about 1 minute`
      : `${safeSec} seconds`;
  const target = bucket === "serialnumbers" ? " serial lookup" : "";
  return `${label}${target} rate limit reached. Try again in ${waitText}.`;
}

export const ZOHO_INTRA_TAX_MAP: Record<number, string> = {
  0: "1593656000000022480", // GST0 [0%]
  5: "1593656000000022486", // GST5 [5%]
  12: process.env.ZOHO_INTRA_TAX_12_ID || "1593656000000022492", // GST12 [12%]
  18: "1593656000000022498", // GST18 [18%]
  28: process.env.ZOHO_INTRA_TAX_28_ID || "1593656000000022504", // GST28 [28%]
};

export const ZOHO_INTER_TAX_MAP: Record<number, string> = {
  0: "1593656000000022390", // IGST0 [0%]
  3: "1593656000005409166", // IGST [3%]
  5: "1593656000000022392", // IGST5 [5%]
  12: process.env.ZOHO_INTER_TAX_12_ID || "1593656000000022394", // IGST12 [12%]
  18: "1593656000000022396", // IGST18 [18%]
  28: process.env.ZOHO_INTER_TAX_28_ID || "1593656000000022398", // IGST28 [28%]
};

export function resolveZohoTaxIdsForPercent(gstPercent?: number | null): {
  intraTaxId: string;
  interTaxId: string;
  ambiguousOrUnmapped: boolean;
  resolvedPercent: number;
} {
  if (gstPercent === undefined || gstPercent === null || !Number.isFinite(Number(gstPercent))) {
    return {
      intraTaxId: ZOHO_INTRA_TAX_MAP[0],
      interTaxId: ZOHO_INTER_TAX_MAP[0],
      ambiguousOrUnmapped: true,
      resolvedPercent: 0,
    };
  }
  const pct = Math.round(Number(gstPercent));
  const intra = ZOHO_INTRA_TAX_MAP[pct];
  const inter = ZOHO_INTER_TAX_MAP[pct];
  if (!intra || !inter) {
    return {
      intraTaxId: intra || ZOHO_INTRA_TAX_MAP[0],
      interTaxId: inter || ZOHO_INTER_TAX_MAP[0],
      ambiguousOrUnmapped: true,
      resolvedPercent: pct,
    };
  }
  return {
    intraTaxId: intra,
    interTaxId: inter,
    ambiguousOrUnmapped: false,
    resolvedPercent: pct,
  };
}

// ─── Shared response shapes ──────────────────────────────────────────────────
// Declared inline and identically in more than one client before this.
//
// `IntegrationItem` used to live here too. It went with the Zoho item pull: the only readers
// were listItems/listAllItems, and `BooksClient.getItem` — which survives, because the bill
// import still calls it for one product at a time — returns Record<string, unknown>.

export interface IntegrationBill {
  bill_id: string;
  bill_number: string;
  vendor_name: string;
  vendor_id: string;
  date: string;
  due_date: string;
  total: number;
  balance: number;
  status: string;
}

/** A Zoho contact (vendor) as `GET /contacts/{id}` returns it — only the fields we copy. */
export interface IntegrationContact {
  contact_id: string;
  contact_name: string;
  company_name?: string;
  gst_no?: string;
  pan_no?: string;
  email?: string;
  phone?: string;
  mobile?: string;
  payment_terms?: number;
  billing_address?: {
    address?: string;
    street2?: string;
    city?: string;
    state?: string;
    zip?: string;
  };
  contact_persons?: Array<{
    first_name?: string;
    last_name?: string;
    designation?: string;
    email?: string;
    phone?: string;
    mobile?: string;
    is_primary_contact?: boolean;
  }>;
}

export interface IntegrationInvoice {
  invoice_id: string;
  invoice_number: string;
  customer_name: string;
  customer_id?: string;
  phone?: string;
  date: string;
  due_date?: string;
  total: number;
  balance: number;
  status: string;
}

export interface IntegrationCustomerPayment {
  payment_id: string;
  date: string;
  amount: number;
  payment_mode: string;
  customer_name: string;
  reference_number: string;
  account_name: string;
}

/**
 * One invoice as `GET /invoices/{id}` returns it — richer than the list shape, which is why
 * this is separate from IntegrationInvoice.
 *
 * The index signature keeps every field Zoho sends reachable, but the named fields are the
 * ones this application actually reads, and naming them is the point: callers used to take
 * this through a variable typed `any`, and `any` hid a real defect — `inv.invoice_number`
 * was `unknown` and `.startsWith()` on it only failed once the `any` was removed.
 */
export interface IntegrationInvoiceDetail {
  invoice_id?: string;
  invoice_number?: string;
  customer_name?: string;
  date?: string;
  total?: number;
  balance?: number;
  status?: string;
  salesperson_name?: string;
  line_items?: LineItem[];
  contact_persons?: Array<{ phone?: string; mobile?: string }>;
  billing_address?: ZohoAddress;
  shipping_address?: ZohoAddress;
  [field: string]: unknown;
}

export interface ZohoAddress {
  address?: string;
  street2?: string;
  city?: string;
  state?: string;
  zip?: string;
  phone?: string;
}

export interface LineItem {
  name: string;
  sku?: string;
  item_id?: string;
  quantity: number;
  rate: number;
  item_total: number;
}

interface PageContext {
  page_context?: { has_more_page: boolean };
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  token_type: string;
  error?: string;
}

// ─── The client ──────────────────────────────────────────────────────────────

export abstract class IntegrationClient {
  /** Row key in IntegrationConfig. */
  protected abstract readonly provider: ProviderKey;
  /** The one thing that genuinely differs between these integrations. */
  protected abstract readonly apiBase: string;

  protected accessToken: string | null = null;
  protected organizationId: string | null = null;
  public isMock = false;

  protected get label(): string {
    return PROVIDER_LABELS[this.provider];
  }

  /**
   * Load credentials and make sure the access token is usable.
   * Returns false when the integration is not connected — callers treat that as "skip",
   * not as an error, because an unconfigured integration is a normal state.
   */
  async init(organizationIdOverride?: string | null): Promise<boolean> {
    const config = await prisma.integrationConfig.findUnique({
      where: { provider: this.provider },
    });
    const effectiveOrgId = organizationIdOverride?.trim() || config?.organizationId || null;
    const policy = resolveIntegrationSafetyPolicy(effectiveOrgId);

    if (policy.mode === "blocked") {
      log.warn("integration init blocked by safety guard", {
        provider: this.provider,
        organizationId: effectiveOrgId,
        reason: policy.reason,
      });
      return false;
    }

    if (policy.mode === "mock") {
      this.isMock = true;
      this.organizationId = effectiveOrgId || "MOCK_ORG";
      this.accessToken = "MOCK_TOKEN";
      log.info("integration init running in MOCK mode (zero external requests)", {
        provider: this.provider,
        organizationId: this.organizationId,
        reason: policy.reason,
      });
      return true;
    }

    if (!config || !config.isConnected || !config.refreshToken) return false;

    this.isMock = false;
    this.organizationId = effectiveOrgId;

    // Reuse the stored access token while it has more than five minutes left. The buffer
    // stops a token expiring mid-request on a slow call.
    if (config.accessToken && config.accessTokenExpiresAt) {
      const buffer = 5 * 60 * 1000;
      if (new Date(config.accessTokenExpiresAt).getTime() - buffer > Date.now()) {
        this.accessToken = config.accessToken;
        return true;
      }
    }

    return this.refreshAccessToken(config.clientId!, config.clientSecret!, config.refreshToken);
  }

  protected async refreshAccessToken(
    clientId: string,
    clientSecret: string,
    refreshToken: string
  ): Promise<boolean> {
    const policy = resolveIntegrationSafetyPolicy(this.organizationId);
    if (policy.mode === "blocked") {
      throw new IntegrationBlockedError(policy.reason);
    }
    if (policy.mode === "mock" || this.isMock) {
      log.info("skipping OAuth token refresh in MOCK mode", { provider: this.provider });
      this.isMock = true;
      this.accessToken = "MOCK_TOKEN";
      return true;
    }

    const params = new URLSearchParams({
      refresh_token: refreshToken,
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: "refresh_token",
    });

    const res = await fetch(ACCOUNTS_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: params.toString(),
    });

    const data = await readJson<TokenResponse>(res, {
      service: `${this.label} (token refresh)`,
      endpoint: "/oauth/v2/token",
    });
    if (data.error || !data.access_token) {
      log.error("token refresh rejected", { provider: this.provider, error: data.error });
      // Record WHEN the refusal happened (R1). `isConnected` is only ever written by a
      // successful connect, so without this a Zoho whose refresh token has been revoked
      // keeps a green "Connected" badge on /settings/integrations forever, while every
      // fetch quietly reports "no new invoices". The badge could not tell the difference
      // between "never connected" and "connected, but the token is now refused" — they
      // both came back as `false` from init() and neither changed any stored state.
      //
      // Best-effort: a failure to record the failure must not mask the failure itself.
      try {
        await prisma.integrationConfig.update({
          where: { provider: this.provider },
          data: { lastAuthErrorAt: new Date() },
        });
      } catch (e) {
        log.error("could not record lastAuthErrorAt", {
          provider: this.provider,
          message: e instanceof Error ? e.message : String(e),
        });
      }
      return false;
    }
    log.info("access token refreshed", { provider: this.provider });

    const expiresAt = new Date(Date.now() + data.expires_in * 1000);
    this.accessToken = data.access_token;

    await prisma.integrationConfig.update({
      where: { provider: this.provider },
      data: {
        accessToken: data.access_token,
        accessTokenExpiresAt: expiresAt,
        // CLEARED on every success, not only set on failure. Without this the warning on
        // /settings/integrations would survive a reconnect and become permanent furniture —
        // a stale alarm that people learn to ignore is worse than no alarm.
        lastAuthErrorAt: null,
      },
    });

    return true;
  }

  async delay(ms: number) {
    return new Promise((r) => setTimeout(r, ms));
  }

  /**
   * One HTTP call to the provider, with auth, a single 401 retry and 429 backoff.
   *
   * **`protected` on purpose — this is the boundary, enforced by the compiler.**
   *
   * Four call sites used to reach it from outside `src/lib/integrations/`: a `PUT /items/{id}`
   * in a route handler and three invoice searches in the workshop layer. Each was a Zoho
   * endpoint that existed in no client and appeared in no listing, which is precisely the
   * problem the registry was written to solve — a registry anyone can bypass documents
   * nothing. Every one of them now has a client method (`updateItem`, `searchInvoices`), so
   * the door can be shut behind them.
   *
   * Adding a Zoho call therefore means adding a method here plus an entry in endpoints.ts.
   * That is a rule a review can forget; `protected` cannot.
   *
   * `key` names the call from endpoints.ts. It is a LOG LABEL and nothing else — no dispatch
   * reads it, and the URL is still built by the caller. It exists so a debug line says
   * `bills.list` instead of an interpolated path carrying a date range and a search term,
   * which makes one request impossible to correlate with the next.
   */
  protected async apiCall<T>(
    method: string,
    endpoint: string,
    body?: Record<string, unknown>,
    key?: EndpointKey,
    _attempt = 0,
    signal?: AbortSignal
  ): Promise<T> {
    if (signal?.aborted) {
      throw new Error("Request aborted");
    }

    const policy = resolveIntegrationSafetyPolicy(this.organizationId);
    if (policy.mode === "blocked") {
      log.error("outbound integration request blocked before fetch", {
        provider: this.provider,
        method,
        endpoint,
        organizationId: this.organizationId,
        reason: policy.reason,
      });
      throw new IntegrationBlockedError(policy.reason);
    }
    if (policy.mode === "mock" || this.isMock) {
      log.info(`[MOCK] -> ${this.label} ${method} ${key ?? endpoint}`, {
        organizationId: this.organizationId,
      });
      return buildMockIntegrationResponse(this.provider, method, endpoint, body) as T;
    }

    if (!this.accessToken || !this.organizationId) {
      throw new Error(`${this.label} client not initialized`);
    }

    const bucket = rateLimitBucketForEndpoint(endpoint, key);
    const cacheKey = `${this.provider}:${bucket}`;
    if (!rateLimitCooldownLoaded.has(cacheKey)) {
      rateLimitCooldownLoaded.add(cacheKey);
      const saved = await prisma.appSetting
        .findUnique({ where: { key: cooldownSettingKey(this.provider, bucket) }, select: { value: true } })
        .catch(() => null);
      const parsedUntil = saved ? Number(saved.value) : 0;
      if (Number.isFinite(parsedUntil) && parsedUntil > Date.now()) {
        rateLimitCooldownUntil.set(cacheKey, parsedUntil);
      }
    }

    const activeCooldownUntil = rateLimitCooldownUntil.get(cacheKey) ?? 0;
    if (activeCooldownUntil > Date.now()) {
      const remainingSec = Math.ceil((activeCooldownUntil - Date.now()) / 1000);
      throw new IntegrationRateLimitError(
        this.provider,
        remainingSec,
        formatRateLimitMessage(this.label, bucket, remainingSec)
      );
    }

    const separator = endpoint.includes("?") ? "&" : "?";
    const url = `${this.apiBase}${endpoint}${separator}organization_id=${this.organizationId}`;
    const options: RequestInit = {
      method,
      headers: {
        Authorization: `Zoho-oauthtoken ${this.accessToken}`,
        "Content-Type": "application/json",
      },
      ...(signal ? { signal } : {}),
    };
    if (body && (method === "POST" || method === "PUT")) {
      options.body = JSON.stringify(body);
    }

    const started = Date.now();
    // The endpoint KEY and the payload SIZE, never the payload. A body here can carry a
    // customer's name, phone and address; CLAUDE.md's rule is to log the identifiers needed
    // to find the record again, not the record.
    log.debug(`-> ${this.label} ${method} ${key ?? endpoint}`, {
      ...(key ? { endpoint } : {}),
      ...(options.body ? { bytes: (options.body as string).length } : {}),
    });
    const res = await fetch(url, options);

    // Token expired mid-request — refresh once and retry.
    if (res.status === 401 && _attempt === 0) {
      log.warn(`<- ${this.label} ${endpoint} 401 — access token expired, refreshing`, {
        ms: Date.now() - started,
      });
      const config = await prisma.integrationConfig.findUnique({
        where: { provider: this.provider },
      });
      if (config?.clientId && config?.clientSecret && config?.refreshToken) {
        const refreshed = await this.refreshAccessToken(
          config.clientId,
          config.clientSecret,
          config.refreshToken
        );
        if (refreshed) return this.apiCall<T>(method, endpoint, body, key, _attempt + 1, signal);
      }
      log.error(`<- ${this.label} ${endpoint} — token refresh failed, reconnect required`);
      throw new Error(`${this.label} authentication failed. Please reconnect.`);
    }

    if (res.status === 429) {
      const rawRetryAfter = Number.parseInt(res.headers.get("Retry-After") || "0", 10);
      const retryAfterSec = Number.isFinite(rawRetryAfter) && rawRetryAfter > 0 ? rawRetryAfter : 60;
      const cooldownUntil = Date.now() + retryAfterSec * 1000;
      rateLimitCooldownUntil.set(cacheKey, cooldownUntil);
      await prisma.appSetting
        .upsert({
          where: { key: cooldownSettingKey(this.provider, bucket) },
          create: { key: cooldownSettingKey(this.provider, bucket), value: String(cooldownUntil) },
          update: { value: String(cooldownUntil) },
        })
        .catch(() => null);

      // Never retry before upstream Retry-After expires, and never sleep long inside an HTTP request.
      if (retryAfterSec > MAX_INLINE_RETRY_AFTER_SECONDS || _attempt >= 2) {
        log.warn(`<- ${this.label} ${endpoint} 429 rate limited — failing fast`, {
          retryAfterSec,
          bucket,
        });
        throw new IntegrationRateLimitError(
          this.provider,
          retryAfterSec,
          formatRateLimitMessage(this.label, bucket, retryAfterSec)
        );
      }

      const waitMs = retryAfterSec * 1000 + 150;
      log.warn(`<- ${this.label} ${endpoint} 429 rate limited — waiting full Retry-After (${waitMs}ms)`);
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          reject(new Error("Request aborted"));
          return;
        }
        const onAbort = () => {
          clearTimeout(timer);
          reject(new Error("Request aborted"));
        };
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        }, waitMs);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
      return this.apiCall<T>(method, endpoint, body, key, _attempt + 1, signal);
    }

    const ms = Date.now() - started;
    // readJson checks content-type first: an HTML gateway/timeout page used to surface as
    // `Unexpected token '<'` with no clue which call or status produced it.
    const data = await readJson<{ code?: number; message?: string }>(res, {
      service: this.label,
      endpoint,
      ms,
    });
    if (data.code !== 0 && data.code !== undefined) {
      log.warn(`${method} ${endpoint} -> code ${data.code}`, { message: data.message, ms });
      throw new Error(data.message || `${this.label} API error: ${data.code}`);
    }

    return data as T;
  }

  // ─── Shared reads ──────────────────────────────────────────────────────────
  // Present in more than one of the three original clients with identical bodies. Where a
  // signature differed it was only by an extra optional argument (Zakya's listBills had no
  // searchText), so the superset is used and the narrower callers simply omit it — the URL
  // they produce is byte-identical to before.

  async listBills(page = 1, dateFrom?: string, dateTo?: string, searchText?: string) {
    const from = dateFrom ? `&date_start=${dateFrom}` : "";
    const to = dateTo ? `&date_end=${dateTo}` : "";
    const search = searchText ? `&search_text=${encodeURIComponent(searchText)}` : "";
    return this.apiCall<{ bills: IntegrationBill[] } & PageContext>(
      "GET",
      `/bills?page=${page}&per_page=200${from}${to}${search}`,
      undefined,
      "bills.list"
    );
  }

  async listAllBills(dateFrom?: string, dateTo?: string, searchText?: string) {
    const all: IntegrationBill[] = [];
    let page = 1;
    for (;;) {
      const data = await this.listBills(page, dateFrom, dateTo, searchText);
      all.push(...(data.bills || []));
      if (!data.page_context?.has_more_page) break;
      page++;
    }
    return all;
  }

  async getBill(billId: string) {
    return this.apiCall<{ bill?: { line_items?: LineItem[] } & Record<string, unknown> }>(
      "GET",
      `/bills/${billId}`,
      undefined,
      "bills.get"
    );
  }

  /**
   * One vendor, by the `vendor_id` a bill carries. On the base class rather than BooksClient
   * because the bill import reads bills from whichever provider is connected (Books, else
   * Zakya) and the owner ruled the vendor flow must be the same for both (plan 2409, Q2).
   * Typed to the fields the import copies onto a new Vendor — nothing else is read.
   */
  async getContact(contactId: string) {
    return this.apiCall<{ contact?: IntegrationContact }>(
      "GET",
      `/contacts/${encodeURIComponent(contactId)}`,
      undefined,
      "contacts.get"
    );
  }

  async listInvoices(page = 1, dateFrom?: string, dateTo?: string, searchText?: string) {
    const from = dateFrom ? `&date_start=${dateFrom}` : "";
    const to = dateTo ? `&date_end=${dateTo}` : "";
    const search = searchText ? `&search_text=${encodeURIComponent(searchText)}` : "";
    return this.apiCall<{ invoices: IntegrationInvoice[] } & PageContext>(
      "GET",
      `/invoices?page=${page}&per_page=200${from}${to}${search}`,
      undefined,
      "invoices.list"
    );
  }

  async listAllInvoices(dateFrom?: string, dateTo?: string, searchText?: string) {
    const all: IntegrationInvoice[] = [];
    let page = 1;
    for (;;) {
      const data = await this.listInvoices(page, dateFrom, dateTo, searchText);
      all.push(...(data.invoices || []));
      if (!data.page_context?.has_more_page) break;
      page++;
    }
    return all;
  }

  async getInvoice(invoiceId: string) {
    return this.apiCall<{ invoice?: IntegrationInvoiceDetail }>(
      "GET",
      `/invoices/${invoiceId}`,
      undefined,
      "invoices.get"
    );
  }

  async listCustomerPayments(page = 1, dateFrom?: string, dateTo?: string) {
    const from = dateFrom ? `&date_start=${dateFrom}` : "";
    const to = dateTo ? `&date_end=${dateTo}` : "";
    return this.apiCall<{ customerpayments: IntegrationCustomerPayment[] } & PageContext>(
      "GET",
      `/customerpayments?page=${page}&per_page=200${from}${to}`,
      undefined,
      "customerpayments.list"
    );
  }

  async listAllCustomerPayments(dateFrom?: string, dateTo?: string) {
    const all: IntegrationCustomerPayment[] = [];
    let page = 1;
    for (;;) {
      const data = await this.listCustomerPayments(page, dateFrom, dateTo);
      all.push(...(data.customerpayments || []));
      if (!data.page_context?.has_more_page) break;
      page++;
    }
    return all;
  }

  // ─── Shared Bill & Contact Writes (Zoho Books, Zoho Inventory, Zakya POS) ───

  async searchBills(params: { billNumber: string; vendorId?: string }) {
    const q = new URLSearchParams({ bill_number: params.billNumber });
    if (params.vendorId) q.set("vendor_id", params.vendorId);
    return this.apiCall<{
      bills?: Array<{
        bill_id: string;
        bill_number: string;
        vendor_id?: string;
        total?: number;
      }>;
    }>("GET", `/bills?${q.toString()}`, undefined, "bills.list");
  }

  async searchContacts(searchText: string, contactType?: string) {
    const typeParam = contactType ? `&contact_type=${contactType}` : "";
    return this.apiCall<{
      contacts: Array<{
        contact_id: string;
        contact_name: string;
        contact_type: string;
        gst_no?: string;
        email?: string;
        phone?: string;
        mobile?: string;
        billing_address?: { city?: string; state?: string; address?: string };
      }>;
    }>(
      "GET",
      `/contacts?search_text=${encodeURIComponent(searchText)}${typeParam}&per_page=10`,
      undefined,
      "contacts.search"
    );
  }

  async createContact(vendor: {
    name: string;
    gstin?: string | null;
    email?: string | null;
    phone?: string | null;
    city?: string | null;
    state?: string | null;
  }) {
    const payload = {
      contact_name: vendor.name,
      contact_type: "vendor",
      gst_no: vendor.gstin || undefined,
      email: vendor.email || undefined,
      phone: vendor.phone || undefined,
      billing_address: {
        city: vendor.city || undefined,
        state: vendor.state || undefined,
      },
    };
    const body =
      this.provider === "ZOHO_BOOKS"
        ? { JSONString: JSON.stringify(payload) }
        : payload;
    return this.apiCall<{ contact?: { contact_id: string; contact_name: string } }>(
      "POST",
      "/contacts",
      body,
      "contacts.create"
    );
  }

  /** Find active Zoho items by exact SKU / search text (compatible across Books, Inventory, Zakya). */
  async searchItemBySku(params: { sku?: string; searchText?: string }) {
    type ZohoItemRow = {
      item_id: string;
      sku?: string;
      name: string;
      rate?: number;
      purchase_rate?: number;
      hsn_or_sac?: string;
      status?: string;
      track_serial_number?: boolean;
    };
    const sku = params.sku?.trim();
    const searchText = params.searchText?.trim() || sku || "";
    if (!sku && !searchText) return [] as ZohoItemRow[];

    const [bySku, byText] = await Promise.all([
      sku
        ? this.apiCall<{ items?: ZohoItemRow[] }>(
            "GET",
            `/items?sku=${encodeURIComponent(sku)}&status=active&per_page=10`,
            undefined,
            "items.search"
          ).catch(() => ({ items: [] as ZohoItemRow[] }))
        : Promise.resolve({ items: [] as ZohoItemRow[] }),
      searchText
        ? this.apiCall<{ items?: ZohoItemRow[] }>(
            "GET",
            `/items?search_text=${encodeURIComponent(searchText)}&status=active&per_page=10`,
            undefined,
            "items.search"
          ).catch(() => ({ items: [] as ZohoItemRow[] }))
        : Promise.resolve({ items: [] as ZohoItemRow[] }),
    ]);

    const seen = new Map<string, ZohoItemRow>();
    for (const row of [...(bySku.items || []), ...(byText.items || [])]) {
      const isActive = !row.status || row.status.toLowerCase() === "active";
      if (row.item_id && isActive && !seen.has(row.item_id)) {
        seen.set(row.item_id, row);
      }
    }
    return Array.from(seen.values());
  }

  async createBill(data: {
    vendorName?: string;
    vendorId?: string;
    billNo: string;
    billDate: string;
    dueDate?: string;
    referenceNumber?: string;
    amount?: number;
    gstNo?: string;
    taxType?: "IGST" | "CGST_SGST";
    isDraft?: boolean;
    lineItems: Array<{
      name: string;
      quantity: number;
      rate: number;
      gstPercent?: number;
      hsn?: string;
      accountId?: string;
      itemId?: string;
      serialNumbers?: string[];
      batches?: Array<{ batchNumber: string; inQuantity: number }>;
    }>;
  }) {
    const INTRA_TAX_MAP = ZOHO_INTRA_TAX_MAP;
    const INTER_TAX_MAP = ZOHO_INTER_TAX_MAP;

    let isInterstate = false;
    if (data.taxType === "IGST") {
      isInterstate = true;
    } else if (data.gstNo) {
      const cleanGst = data.gstNo.trim().toUpperCase();
      if (/^\d{2}/.test(cleanGst) && !cleanGst.startsWith("29")) {
        isInterstate = true;
      }
    }

    const supportsInventoryTracking = this.provider !== "ZOHO_BOOKS";

    const buildPayload = (interstate: boolean): Record<string, unknown> => {
      const taxMap = interstate ? INTER_TAX_MAP : INTRA_TAX_MAP;
      const defaultTax = interstate ? "1593656000000022392" : "1593656000000022486";
      const zeroTax = interstate ? "1593656000000022390" : "1593656000000022480";

      const payload: Record<string, unknown> = {
        bill_number: data.billNo,
        date: data.billDate,
        due_date: data.dueDate || data.billDate,
        is_inclusive_tax: false,
        gst_treatment: "business_gst",
        is_draft: data.isDraft ?? true,
        line_items: data.lineItems.map((item) => {
          const gst = item.gstPercent ?? 0;
          const taxId = taxMap[gst] || (gst === 0 ? zeroTax : defaultTax);
          const line: Record<string, unknown> = {
            name: item.name,
            quantity: item.quantity,
            rate: item.rate,
            hsn_or_sac: item.hsn || "",
            // Required on Zakya POS, Zoho Inventory, AND Zoho Books (omitting tax_id on Zakya
            // triggers code 110802: "Specify either a Tax or Tax Exemption or Reverse Charge.").
            tax_id: taxId,
          };
          if (item.accountId) {
            line.account_id = item.accountId;
          } else if (this.provider === "ZOHO_BOOKS" && !item.itemId) {
            // Only unlinked free-text Zoho Books lines need a fallback expense/COGS account;
            // linked inventory items already carry their own Inventory Asset / Purchase account.
            line.account_id = "1593656000000000567";
          }
          if (item.itemId) line.item_id = item.itemId;
          if (supportsInventoryTracking && item.serialNumbers && item.serialNumbers.length > 0) {
            line.serial_numbers = item.serialNumbers;
          }
          if (supportsInventoryTracking && item.batches && item.batches.length > 0) {
            line.batches = item.batches.map((b) => ({
              batch_number: b.batchNumber,
              in_quantity: b.inQuantity,
            }));
          }
          return line;
        }),
      };

      if (data.vendorId) payload.vendor_id = data.vendorId;
      if (data.vendorName) payload.vendor_name = data.vendorName;
      if (data.referenceNumber) payload.reference_number = data.referenceNumber;
      if (data.gstNo) payload.gst_no = data.gstNo;

      return payload;
    };

    try {
      return await this.apiCall<{ bill?: { bill_id: string; bill_number: string; total: number } }>(
        "POST",
        "/bills",
        buildPayload(isInterstate),
        "bills.create"
      );
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (errMsg.includes("IGST has to be applied") && !isInterstate) {
        return this.apiCall<{ bill?: { bill_id: string; bill_number: string; total: number } }>(
          "POST",
          "/bills",
          buildPayload(true),
          "bills.create"
        );
      }
      if (errMsg.includes("IGST cannot be applied") && isInterstate) {
        return this.apiCall<{ bill?: { bill_id: string; bill_number: string; total: number } }>(
          "POST",
          "/bills",
          buildPayload(false),
          "bills.create"
        );
      }
      throw err;
    }
  }

  async attachFileToBill(
    billId: string,
    fileName: string,
    fileBytes: ArrayBuffer | Buffer | Uint8Array,
    mimeType = "application/pdf"
  ) {
    const policy = resolveIntegrationSafetyPolicy(this.organizationId);
    if (policy.mode === "blocked") {
      throw new IntegrationBlockedError(policy.reason);
    }
    if (policy.mode === "mock" || this.isMock) {
      log.info(`[MOCK] -> ${this.label} POST /bills/${billId}/attachment`, { fileName });
      return { code: 0, mock: true };
    }
    if (!this.accessToken || !this.organizationId) {
      throw new Error(`${this.label} client not initialized`);
    }

    const url = `${this.apiBase}/bills/${billId}/attachment?organization_id=${this.organizationId}`;
    const formData = new FormData();
    const blob = new Blob([fileBytes as unknown as BlobPart], { type: mimeType });
    formData.append("attachment", blob, fileName);

    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Zoho-oauthtoken ${this.accessToken}`,
      },
      body: formData,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`Zoho attachment upload failed (${res.status}): ${errText}`);
    }

    return await res.json().catch(() => ({}));
  }
}

/**
 * Exchange a self-client grant token for access + refresh tokens.
 *
 * Was declared three times as exchangeGrantToken / exchangeGrantTokenZakya /
 * exchangeGrantTokenInventory, identically apart from the log label.
 */
export async function exchangeGrantToken(
  provider: ProviderKey,
  clientId: string,
  clientSecret: string,
  grantToken: string,
  organizationId?: string | null
): Promise<{ accessToken: string; refreshToken: string; expiresIn: number }> {
  const policy = resolveIntegrationSafetyPolicy(organizationId);
  if (policy.mode !== "live") {
    throw new IntegrationBlockedError(
      `OAuth grant exchange is disabled (${policy.mode}): ${policy.reason}`,
      policy.mode === "mock" ? "mock_mode_active" : "blocked_organization"
    );
  }
  const label = PROVIDER_LABELS[provider];
  const params = new URLSearchParams({
    code: grantToken,
    client_id: clientId,
    client_secret: clientSecret,
    grant_type: "authorization_code",
  });

  const res = await fetch(ACCOUNTS_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString(),
  });

  const data = await readJson<TokenResponse>(res, {
    service: `${label} (grant exchange)`,
    endpoint: "/oauth/v2/token",
  });

  if (data.error || !data.access_token || !data.refresh_token) {
    log.error("grant token exchange rejected", { provider, error: data.error });
    // A grant token is single-use and expires in minutes, so this is nearly always
    // "you took too long" or "you pasted it twice" rather than a wrong client id.
    throw new Error(
      data.error === "invalid_code"
        ? "That grant token is invalid or already used. Generate a fresh one and paste it within a minute."
        : data.error || `${label} did not return a refresh token.`
    );
  }

  log.info("grant token exchanged", { provider });
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresIn: data.expires_in,
  };
}

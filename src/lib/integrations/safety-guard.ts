/**
 * Environment and organization safety guard for all external Zoho / Zakya integrations.
 *
 * Permanent rules:
 * 1. Staging / local / non-production runtimes default to MOCK mode so cloned production
 *    credentials (`integration_config`) can never dispatch real requests.
 * 2. Even if live mode is explicitly requested, unverified organizations or known
 *    production organizations (e.g. Bharath Cycle Hub `60025709765`) are hard-blocked
 *    before any `fetch()` leaves this process.
 */

export class IntegrationBlockedError extends Error {
  readonly status = 403;
  readonly reason: string;

  constructor(message: string, reason = "blocked_organization") {
    super(message);
    this.name = "IntegrationBlockedError";
    this.reason = reason;
  }
}

export type IntegrationExecutionMode = "mock" | "blocked" | "live";

export interface IntegrationSafetyPolicy {
  mode: IntegrationExecutionMode;
  isNonProduction: boolean;
  organizationId: string | null;
  reason: string;
}

const DEFAULT_PRODUCTION_ORG_IDS = ["60025709765"];

function parseCsvSet(raw?: string | null): Set<string> {
  if (!raw) return new Set();
  return new Set(
    raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  );
}

export function getProductionOrganizationIds(): Set<string> {
  const blocked = parseCsvSet(process.env.ZOHO_PRODUCTION_ORG_IDS);
  const extraBlocked = parseCsvSet(process.env.ZOHO_BLOCKED_ORG_IDS);
  for (const id of DEFAULT_PRODUCTION_ORG_IDS) blocked.add(id);
  for (const id of extraBlocked) blocked.add(id);
  return blocked;
}

export function getVerifiedSandboxOrganizationIds(): Set<string> {
  const prod = getProductionOrganizationIds();
  const sandbox = parseCsvSet(process.env.ZOHO_SANDBOX_ORG_IDS);
  for (const id of prod) sandbox.delete(id);
  return sandbox;
}

/**
 * Returns true when running locally, in staging, in test, or against a staging/local DB.
 * Uses DB URL and runtime host hints in addition to NODE_ENV so `next start` against a
 * staging database (which sets NODE_ENV="production") is still treated as non-production.
 */
export function isStagingOrNonProductionRuntime(): boolean {
  const appEnv = (
    process.env.APP_ENV ||
    process.env.NEXT_PUBLIC_APP_ENV ||
    ""
  )
    .trim()
    .toLowerCase();
  if (appEnv && appEnv !== "production" && appEnv !== "prod") {
    return true;
  }

  const vercelEnv = (process.env.VERCEL_ENV || "").trim().toLowerCase();
  if (vercelEnv && vercelEnv !== "production") {
    return true;
  }

  if (process.env.NODE_ENV && process.env.NODE_ENV !== "production") {
    return true;
  }

  if (process.env.NEXT_DIST_DIR) {
    return true;
  }

  const dbUrl = `${process.env.DATABASE_URL || ""} ${process.env.DIRECT_URL || ""}`.toLowerCase();
  if (
    dbUrl.includes("staging") ||
    dbUrl.includes("127.0.0.1") ||
    dbUrl.includes("localhost") ||
    dbUrl.includes("_dev") ||
    dbUrl.includes("_test")
  ) {
    return true;
  }

  const authUrl = (process.env.NEXTAUTH_URL || "").toLowerCase();
  if (
    authUrl.includes("staging") ||
    authUrl.includes("127.0.0.1") ||
    authUrl.includes("localhost") ||
    authUrl.includes("192.168.")
  ) {
    return true;
  }

  return false;
}

/**
 * Resolves the binding outbound execution policy for an organization ID.
 * Defaults non-production runtimes to `"mock"` and blocks production/unverified orgs.
 */
export function resolveIntegrationSafetyPolicy(
  organizationId?: string | null
): IntegrationSafetyPolicy {
  const orgId = organizationId?.trim() || null;
  const isNonProduction = isStagingOrNonProductionRuntime();
  const prodOrgIds = getProductionOrganizationIds();
  const sandboxOrgIds = getVerifiedSandboxOrganizationIds();

  const rawMode = (process.env.ZOHO_INTEGRATION_MODE || "").trim().toLowerCase();
  const rawMock = (process.env.ZOHO_MOCK_MODE || "").trim().toLowerCase();

  if (rawMode === "disabled" || rawMode === "blocked") {
    return {
      mode: "blocked",
      isNonProduction,
      organizationId: orgId,
      reason: "External Zoho/Zakya requests are disabled by ZOHO_INTEGRATION_MODE.",
    };
  }

  if (rawMock === "true" || rawMode === "mock") {
    return {
      mode: "mock",
      isNonProduction,
      organizationId: orgId,
      reason: "Mock mode is enabled for external Zoho/Zakya integrations.",
    };
  }

  if (isNonProduction) {
    const wantsSandboxLive = rawMode === "live" && rawMock === "false";
    if (!wantsSandboxLive) {
      return {
        mode: "mock",
        isNonProduction: true,
        organizationId: orgId,
        reason:
          "Staging/non-production runtime defaults Zoho/Zakya traffic to mock mode.",
      };
    }

    if (!orgId) {
      return {
        mode: "blocked",
        isNonProduction: true,
        organizationId: null,
        reason:
          "Unverified Zoho/Zakya organization (missing organizationId) is blocked in non-production.",
      };
    }

    if (prodOrgIds.has(orgId)) {
      return {
        mode: "blocked",
        isNonProduction: true,
        organizationId: orgId,
        reason: `Production organization ${orgId} is blocked from non-production runtimes.`,
      };
    }

    if (!sandboxOrgIds.has(orgId)) {
      return {
        mode: "blocked",
        isNonProduction: true,
        organizationId: orgId,
        reason: `Unverified organization ${orgId} is not allow-listed in ZOHO_SANDBOX_ORG_IDS.`,
      };
    }

    return {
      mode: "live",
      isNonProduction: true,
      organizationId: orgId,
      reason: `Verified sandbox organization ${orgId} explicitly enabled for live testing.`,
    };
  }

  // Genuine production runtime checks
  const extraBlocked = parseCsvSet(process.env.ZOHO_BLOCKED_ORG_IDS);
  if (orgId && extraBlocked.has(orgId)) {
    return {
      mode: "blocked",
      isNonProduction: false,
      organizationId: orgId,
      reason: `Organization ${orgId} is listed in ZOHO_BLOCKED_ORG_IDS.`,
    };
  }

  return {
    mode: "live",
    isNonProduction: false,
    organizationId: orgId,
    reason: "Production live integration mode.",
  };
}

/** Synthesizes safe mock API responses when running in staging/mock mode. */
export function buildMockIntegrationResponse(
  provider: string,
  method: string,
  endpoint: string,
  body?: Record<string, unknown>
): Record<string, unknown> {
  const stamp = Date.now().toString(36).toUpperCase();
  const upperMethod = method.toUpperCase();

  if (endpoint.startsWith("/bills/")) {
    const billId = endpoint.split("/")[2]?.split("?")[0] || "MOCK-BILL-1";
    return {
      code: 0,
      mock: true,
      bill: {
        bill_id: billId,
        bill_number: billId === "MOCK-ZB-101" ? "MOCK-EM-2627-101" : "MOCK-HC-2627-202",
        vendor_name: billId === "MOCK-ZB-101" ? "EMotorad Mobility Pvt Ltd" : "Hero Cycles Ltd (Ludhiana)",
        vendor_id: billId === "MOCK-ZB-101" ? "MOCK-VND-EMOT" : "MOCK-VND-HERO",
        gst_no: billId === "MOCK-ZB-101" ? "29AAECI3441A1ZZ" : "03AAACH4073P1ZH",
        date: "2026-12-01",
        due_date: "2026-12-15",
        sub_total: 100000,
        tax_total: 12000,
        total: 112000,
        balance: 112000,
        status: "overdue",
        line_items: [
          {
            item_id: "MOCK-ITEM-1",
            name: "26T Geared Bicycle (12% GST) + Helmet (18% GST Mixed)",
            sku: "MOCK-SKU-01",
            quantity: 10,
            rate: 10000,
            item_total: 100000,
            tax_percentage: 12,
          },
        ],
      },
    };
  }

  if (endpoint.startsWith("/bills")) {
    if (upperMethod === "POST") {
      const billNo = String(body?.bill_number || `MOCK-${stamp}`);
      return {
        code: 0,
        message: "Mock mode: purchase bill simulated locally",
        mock: true,
        bill: {
          bill_id: `MOCK-${provider}-BILL-${stamp}`,
          bill_number: billNo,
          total: 0,
        },
      };
    }
    return {
      code: 0,
      mock: true,
      bills: [
        {
          bill_id: "MOCK-ZB-101",
          bill_number: "MOCK-EM-2627-101",
          vendor_name: "EMotorad Mobility Pvt Ltd",
          vendor_id: "MOCK-VND-EMOT",
          date: "2026-12-01",
          due_date: "2026-12-15",
          sub_total: 100000,
          tax_total: 12000,
          total: 112000,
          balance: 112000,
          status: "overdue",
        },
        {
          bill_id: "MOCK-ZB-202",
          bill_number: "MOCK-HC-2627-202",
          vendor_name: "Hero Cycles Ltd (Ludhiana)",
          vendor_id: "MOCK-VND-HERO",
          date: "2026-12-05",
          due_date: "2027-01-04",
          sub_total: 50000,
          tax_total: 6000,
          total: 56000,
          balance: 36000,
          status: "partially_paid",
        },
      ],
      page_context: { has_more_page: false },
    };
  }

  if (endpoint.startsWith("/vendorpayments")) {
    return {
      code: 0,
      mock: true,
      vendorpayments: [
        {
          payment_id: "MOCK-ZPAY-901",
          payment_number: "VP-MOCK-901",
          vendor_id: "MOCK-VND-HERO",
          vendor_name: "Hero Cycles Ltd (Ludhiana)",
          date: "2026-12-10",
          payment_mode: "Bank Transfer",
          reference_number: "UTR-MOCK-HERO-20000",
          amount: 20000,
          unused_amount: 0,
          bills: [{ bill_id: "MOCK-ZB-202", bill_number: "MOCK-HC-2627-202", amount_applied: 20000 }],
        },
      ],
      page_context: { has_more_page: false },
    };
  }

  if (endpoint.startsWith("/vendorcredits")) {
    return {
      code: 0,
      mock: true,
      vendor_credits: [
        {
          vendor_credit_id: "MOCK-ZCN-301",
          vendor_credit_number: "VCN-MOCK-301",
          vendor_id: "MOCK-VND-EMOT",
          vendor_name: "EMotorad Mobility Pvt Ltd",
          date: "2026-12-12",
          total: 5600,
          balance: 5600,
          status: "open",
          reference_number: "MOCK-EM-2627-101",
        },
      ],
      page_context: { has_more_page: false },
    };
  }

  if (endpoint.startsWith("/contacts")) {
    if (upperMethod === "POST") {
      return {
        code: 0,
        mock: true,
        contact: {
          contact_id: `MOCK-${provider}-CONTACT-${stamp}`,
          contact_name: String(body?.contact_name || "Mock Vendor"),
        },
      };
    }
    return { code: 0, mock: true, contacts: [], page_context: { has_more_page: false } };
  }

  if (endpoint.startsWith("/items")) {
    if (upperMethod === "POST" || upperMethod === "PUT") {
      return {
        code: 0,
        mock: true,
        item: {
          item_id: `MOCK-${provider}-ITEM-${stamp}`,
          name: String(body?.name || "Mock Item"),
          sku: String(body?.sku || ""),
        },
      };
    }
    return { code: 0, mock: true, items: [], page_context: { has_more_page: false } };
  }

  if (endpoint.startsWith("/invoices")) {
    return { code: 0, mock: true, invoices: [], page_context: { has_more_page: false } };
  }

  if (endpoint.startsWith("/customerpayments")) {
    return {
      code: 0,
      mock: true,
      customerpayments: [],
      page_context: { has_more_page: false },
    };
  }

  if (endpoint.startsWith("/chartofaccounts")) {
    return {
      code: 0,
      mock: true,
      chartofaccounts: [],
      page_context: { has_more_page: false },
    };
  }

  if (endpoint.startsWith("/brands")) {
    return { code: 0, mock: true, brands: [], page_context: { has_more_page: false } };
  }

  if (endpoint.startsWith("/categories")) {
    return { code: 0, mock: true, categories: [], page_context: { has_more_page: false } };
  }

  return {
    code: 0,
    mock: true,
    message: `Mock mode: ${upperMethod} ${endpoint} simulated locally`,
  };
}

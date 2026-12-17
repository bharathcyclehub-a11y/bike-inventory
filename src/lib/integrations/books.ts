// Zoho Books. Everything shared lives in IntegrationClient; this file holds only what is
// genuinely specific to Books — contacts, and the write endpoints.
import { IntegrationClient, type ProviderKey } from "./base";

export interface BooksItem {
  item_id: string;
  name: string;
  sku?: string;
  status?: string;
  rate?: number;
  purchase_rate?: number;
  hsn_or_sac?: string;
}

/** Account and tax IDs must belong to the same Books organization as the bill. */
export interface BooksCreateInventoryItem {
  name: string;
  sku: string;
  unit: string;
  sellingPrice: number;
  costPrice: number;
  salesAccountId: string;
  purchaseAccountId: string;
  inventoryAccountId: string;
  hsnCode?: string | null;
  brand?: string;
  categoryId?: string;
  vendorId?: string;
  taxPreferences?: Array<{ taxId: string; specification: "intra" | "inter" }>;
}

export interface BooksAccount {
  account_id: string;
  account_name: string;
  account_type: string;
  is_active?: boolean;
}

export class BooksClient extends IntegrationClient {
  protected readonly provider: ProviderKey = "ZOHO_BOOKS";
  protected readonly apiBase = "https://www.zohoapis.in/books/v3";

  async listItemAccounts(): Promise<BooksAccount[]> {
    const accounts: BooksAccount[] = [];
    for (let page = 1; ; page++) {
      const result = await this.apiCall<{
        chartofaccounts: BooksAccount[];
        page_context?: { has_more_page: boolean };
      }>("GET", `/chartofaccounts?page=${page}&per_page=200`, undefined, "accounts.list");
      if (!Array.isArray(result.chartofaccounts)) {
        throw new Error("Zoho Books returned no account list");
      }
      accounts.push(...result.chartofaccounts.filter((account) => account.is_active !== false));
      if (!result.page_context?.has_more_page) return accounts;
    }
  }

  // ─── Items ─────────────────────────────────────────────────────────────────
  async createItem(product: BooksCreateInventoryItem) {
    // Zoho Books POST /items accepts JSON. Inventory items require both the COGS and
    // stock accounts; never invent account IDs or a selling price from an invoice line.
    return this.apiCall<{ item: BooksItem }>("POST", "/items", {
      name: product.name,
      sku: product.sku,
      unit: product.unit,
      rate: product.sellingPrice,
      purchase_rate: product.costPrice,
      account_id: product.salesAccountId,
      purchase_account_id: product.purchaseAccountId,
      inventory_account_id: product.inventoryAccountId,
      hsn_or_sac: product.hsnCode || undefined,
      brand: product.brand,
      category_id: product.categoryId,
      vendor_id: product.vendorId,
      item_tax_preferences: product.taxPreferences?.map((tax) => ({
        tax_id: tax.taxId,
        tax_specification: tax.specification,
      })),
      // Omit taxability when no Books tax IDs were supplied. Explicitly marking an
      // item non-taxable would require a tax exemption ID in the India edition.
      is_taxable: product.taxPreferences?.length ? true : undefined,
      item_type: "inventory",
      product_type: "goods",
    }, "items.create");
  }

  /**
   * Find occupied SKUs in a single paginated scan, including inactive items. Books' /items
   * list documents Status.All but no exact SKU query, so inspect every page and compare locally.
   * A failed request must reject: an unavailable catalog is not an empty catalog.
   */
  async findItemsByExactSkus(skus: string[]): Promise<Map<string, BooksItem[]>> {
    const uniqueTargets = Array.from(new Set(skus.map((s) => s.trim()).filter(Boolean)));
    const targets = new Set(uniqueTargets);
    const bySku = new Map<string, BooksItem[]>();
    if (targets.size === 0) return bySku;

    // For small SKU sets (common when creating a few new products), query Zoho's exact SKU filter
    // in bounded batches of 4 instead of paging through the entire catalog (~29 pages).
    if (uniqueTargets.length <= 8) {
      for (let i = 0; i < uniqueTargets.length; i += 4) {
        const slice = uniqueTargets.slice(i, i + 4);
        await Promise.all(
          slice.map(async (targetSku) => {
            const result = await this.apiCall<{ items?: BooksItem[] }>(
              "GET",
              `/items?sku=${encodeURIComponent(targetSku)}&filter_by=Status.All&per_page=25`,
              undefined,
              "items.search"
            );
            const matched = (result.items || []).filter(
              (item) => item.sku?.trim() === targetSku
            );
            if (matched.length > 0) {
              bySku.set(targetSku, matched);
            }
          })
        );
      }
      return bySku;
    }

    let page = 1;
    for (;;) {
      const result = await this.apiCall<{
        items: BooksItem[];
        page_context?: { has_more_page: boolean };
      }>(
        "GET",
        `/items?filter_by=Status.All&page=${page}&per_page=200`,
        undefined,
        "items.search"
      );
      if (!Array.isArray(result.items)) {
        throw new Error("Zoho Books item lookup returned no item list");
      }
      for (const item of result.items) {
        const sku = item.sku?.trim();
        if (sku && targets.has(sku)) {
          const list = bySku.get(sku) ?? [];
          list.push(item);
          bySku.set(sku, list);
        }
      }
      if (!result.page_context?.has_more_page) return bySku;
      page++;
    }
  }

  /** Find an occupied SKU, including inactive items. */
  async findItemsByExactSku(sku: string): Promise<BooksItem[]> {
    const target = sku.trim();
    if (!target) throw new Error("SKU is required for Zoho Books lookup");
    const bySku = await this.findItemsByExactSkus([target]);
    return bySku.get(target) ?? [];
  }

  async getItem(itemId: string) {
    return this.apiCall<{ item: Record<string, unknown> }>("GET", `/items/${itemId}`, undefined, "items.get");
  }

  /**
   * Update fields on an existing Zoho item.
   *
   * This was the ONLY write to Zoho with no client method — `api/stock/price-check` called
   * `apiCall("PUT", …)` raw from inside a route handler, so the one endpoint in this
   * application that OVERWRITES existing Zoho data appeared in no client and no listing.
   * Every other write creates a new record; this one changes a record that is already there,
   * which makes it the one most worth having in a single, findable place.
   *
   * `JSONString` wrapping is Books' convention for writes — see createItem. Zoho Inventory
   * posts the object directly, which is why this lives on BooksClient rather than the base.
   */
  async updateItem(itemId: string, fields: Record<string, unknown>) {
    return this.apiCall<{ item?: Record<string, unknown> }>(
      "PUT",
      `/items/${itemId}`,
      { JSONString: JSON.stringify(fields) },
      "items.update"
    );
  }

  /** Alias kept for existing BooksClient callers; uses shared searchItemBySku. */
  async searchItems(params: { sku?: string; searchText?: string }) {
    return this.searchItemBySku(params);
  }

  /**
   * Search invoices by any combination of Zoho's query parameters.
   *
   * Generic in the row type because the caller owns the shape it wants back: the workshop
   * reads a handful of fields off an invoice and declares its own `ServiceInvoice`, and the
   * client has no business knowing about that type.
   *
   * The invoice-number FORMAT GUESSING that surrounds this in src/lib/services/zoho.ts —
   * "17898" -> "017898" -> "INV/25/017898" -> search_text — deliberately stays there. That
   * is workshop business logic about how the counter writes invoice numbers, not transport.
   */
  async searchInvoices<T>(params: Record<string, string>) {
    const query = new URLSearchParams(params).toString();
    return this.apiCall<{ invoices?: T[] }>(
      "GET",
      `/invoices?${query}`,
      undefined,
      "invoices.search"
    );
  }

  // ─── Contacts (list helpers specific to Books vendor sync) ─────────────────

  async listContacts(page = 1, lastModifiedTime?: string) {
    // Zoho expects ISO 8601 with timezone, + must be URL-encoded as %2B
    const modifiedParam = lastModifiedTime
      ? `&last_modified_time=${encodeURIComponent(lastModifiedTime + "T00:00:00+0530")}`
      : "";
    return this.apiCall<{
      contacts: Array<{
        contact_id: string;
        contact_name: string;
        contact_type: string;
        gst_no?: string;
        email?: string;
        phone?: string;
        billing_address?: { city?: string; state?: string };
      }>;
      page_context?: { has_more_page: boolean };
    }>(
      "GET",
      `/contacts?contact_type=vendor&page=${page}&per_page=200${modifiedParam}`,
      undefined,
      "contacts.list"
    );
  }

  async listAllContacts(lastModifiedTime?: string) {
    const all: Array<{
      contact_id: string; contact_name: string; contact_type: string; gst_no?: string;
      email?: string; phone?: string; billing_address?: { city?: string; state?: string };
    }> = [];
    let page = 1;
    for (;;) {
      const data = await this.listContacts(page, lastModifiedTime);
      all.push(...(data.contacts || []));
      if (!data.page_context?.has_more_page) break;
      page++;
    }
    return all;
  }

  // ─── Writes back to Zoho ───────────────────────────────────────────────────

  async createInvoice(data: {
    customerName: string; referenceNo?: string;
    lineItems: Array<{ name: string; sku: string; quantity: number; rate: number }>;
    date: string;
  }) {
    return this.apiCall("POST", "/invoices", {
      JSONString: JSON.stringify({
        customer_name: data.customerName || "Walk-in Customer",
        reference_number: data.referenceNo,
        date: data.date,
        line_items: data.lineItems.map((item) => ({
          name: item.name,
          sku: item.sku,
          quantity: item.quantity,
          rate: item.rate,
        })),
      }),
    }, "invoices.create");
  }

  /**
   * Lists the organizations this token can see, used during setup to find the org id.
   *
   * The "/../organizations" path is deliberate: organizations sits above the books/v3
   * segment, so the `..` walks the base URL up one level.
   */
  async getOrganizations() {
    return this.apiCall<{ organizations: Array<{ organization_id: string; name: string }> }>(
      "GET",
      "/../organizations",
      undefined,
      "organizations.list"
    );
  }

  async listVendorPayments(fromDate?: string, toDate?: string) {
    const all: Array<{
      payment_id: string;
      payment_number?: string;
      vendor_id: string;
      vendor_name: string;
      date: string;
      payment_mode?: string;
      reference_number?: string;
      amount: number;
      unused_amount?: number;
      bills?: Array<{ bill_id?: string; bill_number?: string; amount_applied?: number }>;
    }> = [];
    for (let page = 1; page <= 15; page++) {
      const params = new URLSearchParams({ page: String(page), per_page: "200" });
      if (fromDate) params.set("date_start", fromDate);
      if (toDate) params.set("date_end", toDate);
      const res = await this.apiCall<{
        vendorpayments?: typeof all;
        page_context?: { has_more_page: boolean };
      }>("GET", `/vendorpayments?${params.toString()}`, undefined, "vendorpayments.list");
      all.push(...(res.vendorpayments || []));
      if (!res.page_context?.has_more_page) break;
    }
    return all;
  }

  async listVendorCredits(fromDate?: string, toDate?: string) {
    const all: Array<{
      vendor_credit_id: string;
      vendor_credit_number: string;
      vendor_id: string;
      vendor_name: string;
      date: string;
      total: number;
      balance?: number;
      status?: string;
      reference_number?: string;
    }> = [];
    for (let page = 1; page <= 10; page++) {
      const params = new URLSearchParams({ page: String(page), per_page: "200" });
      if (fromDate) params.set("date_start", fromDate);
      if (toDate) params.set("date_end", toDate);
      const res = await this.apiCall<{
        vendor_credits?: typeof all;
        page_context?: { has_more_page: boolean };
      }>("GET", `/vendorcredits?${params.toString()}`, undefined, "vendorcredits.list");
      all.push(...(res.vendor_credits || []));
      if (!res.page_context?.has_more_page) break;
    }
    return all;
  }
}

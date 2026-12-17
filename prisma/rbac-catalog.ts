// ─── RBAC seed catalog ───────────────────────────────────────────────────────
// This file is SEED INPUT ONLY. It is imported by prisma/seed-rbac.ts to populate the
// `modules` and `permissions` tables, and by nothing else.
//
// The running application MUST NOT import this file. At runtime, modules and permissions
// are read from the database (see src/lib/rbac.ts), which is what makes access changeable
// without a redeploy. Keeping the catalog under prisma/ rather than src/ is deliberate —
// it makes an accidental runtime import obvious in review.

export type ActionKey = "view" | "create" | "edit" | "delete" | "approve" | "fetch";

/** Every action the system understands, with the label shown in the admin editor. */
export const ACTION_LABELS: Record<ActionKey, string> = {
  view: "View",
  create: "Create",
  edit: "Edit",
  delete: "Delete",
  approve: "Approve",
  fetch: "Fetch / Sync",
};

/** `view` is special: it is what the sidebar tests to decide whether to show a module. */
export const READ_ACTION: ActionKey = "view";

export interface ModuleSeed {
  key: string;
  label: string;
  description: string;
  icon: string; // lucide-react icon name, resolved client-side
  route: string | null; // primary route; null = no direct page (permission-only module)
  group: string; // sidebar section
  sortOrder: number;
  actions: ActionKey[];
  /**
   * Key of the parent module, for sub-modules rendered inside a collapsible sidebar
   * parent. Omit for a root module — which is every module except the Staff LMS children.
   *
   * The seeder resolves this to `Module.parentId` in a second pass, after every root
   * exists, and asserts four things the foreign key cannot express:
   *   1. the named parent exists and is itself a root (depth is exactly two)
   *   2. no cycles
   *   3. a child does not declare its own `group` different from its parent's
   *   4. children sort within their parent
   * See prisma/schema.prisma -> model Module for why each one fails silently.
   */
  parentKey?: string;
  /**
   * false = only the system role may hold this module's permissions; the permission editor
   * greys the module out and the role-write routes refuse the grant for any role whose
   * `isSystem` is false. Omit for the normal case (assignable to any role).
   */
  assignable?: boolean;
  /**
   * true = the sidebar draws a divider line above this module among its siblings. Seeded into
   * `Module.dividerBefore` — data, so no renderer names a module key. Omit for no divider.
   * First used on `inbound` inside Stock management (plan 1709-priority-build-and-stock-flow,
   * R28, P5).
   */
  dividerBefore?: boolean;
  /**
   * When `<module>.<action>` is CREATED by a seed run, every non-system role already holding
   * any of the listed permission keys is granted it in the same run. Never re-applied once the
   * permission exists, so an admin's later revocation is never undone. Permission keys only —
   * never role names (CLAUDE.md rule 1). First used by `bank_recon` (plan 1210 bank accounts,
   * Q1/Q2): the bank screens move off `bills` without anyone losing access on the day.
   */
  inheritGrantsFrom?: Partial<Record<ActionKey, string[]>>;
}

// Sidebar group order is NOT declared anywhere — it falls out of `sortOrder` below.
// The sidebar walks modules in sortOrder and opens each new `group` as it first appears, so
// the bands assigned here (Overview 0-89, Operations 90-199, Purchase 200-249, Sales 250-289,
// Accounts 290-399, Insights 400s, Admin 500s, Service 600s) ARE the group order. Keep a group's modules
// inside one band or that group will render split in two.
//
// A `MODULE_GROUPS` array used to sit here claiming to control this. Nothing imported it,
// and it disagreed with reality (it listed Service before Admin; sortOrder renders Admin
// first). Removed rather than wired, so there is one source of truth instead of two.

const CRUD: ActionKey[] = ["view", "create", "edit", "delete"];

export const MODULE_CATALOG: ModuleSeed[] = [
  // ── Overview ──────────────────────────────────────────────────────────────
  {
    key: "dashboard",
    label: "Dashboard",
    description: "Home screen, KPIs and operational summary",
    icon: "LayoutDashboard",
    route: "/",
    group: "Overview",
    sortOrder: 10,
    actions: ["view"],
  },
  {
    key: "work",
    label: "My Work",
    description: "Simple guided shift tasks for receiving, dispatch, transfers, and bin counts",
    icon: "ClipboardCheck",
    route: "/work",
    group: "Overview",
    sortOrder: 15,
    actions: ["view"],
    inheritGrantsFrom: {
      view: ["dashboard.view", "inbound.view", "deliveries.view", "transfers.view", "stock_audit.view"],
    },
  },
  {
    key: "activity",
    label: "Activity Log",
    description: "Audit trail of user actions across the app",
    icon: "ClipboardList",
    route: "/activity",
    group: "Overview",
    sortOrder: 20,
    // `approve` gates "see the whole team’s activity" versus "see only your own". It is not
    // an approval step — CLAUDE.md says a rule of the shape "supervisors see all records,
    // juniors see only their own" IS the module’s approve grant, rather than a role name.
    // Added 30 Aug 2026 for frontend-role-check-removal-plan.md; /activity and
    // /desktop/activity read it.
    actions: ["view", "create", "approve"],
  },

  // ── Operations ────────────────────────────────────────────────────────────
  //
  // Plan 1709-priority-build-and-stock-flow (R27–R33), 17 Sep 2026: Operations reads
  // Build-line assembly (90) first, then Stock management — which is now EXPAND-ONLY
  // (`route: null`, R28, Q27). Its visible children are Stock & inventory, a divider
  // (`inbound.dividerBefore`), then 1 Inbound · 2 Outbound · 3 Stock transfer · 4 Stock audit.
  // Categories and Brands left the menu (chips inside Stock & inventory, R33) — and came BACK
  // below 4 Stock audit in plan 2109 (R4, 21 Sep 2026; chips kept too). Bins moved to
  // Admin › Settings › Store management (R32), Barcode became the Labels tab on /assembly (R29).
  // /stock-management stays reachable by URL. The phone's bottom bar is per-user pins (R34,
  // Q28), so the routeless parent no longer costs anyone a tab.
  //
  // ⚠ RUN `npm run db:seed:rbac` AFTER DEPLOY — the seeder upserts route, group, sortOrder,
  //   parentId and dividerBefore on existing rows, and creates `delivery_priority`.
  //
  // Stock Management is a PARENT — the third module tree in this catalog, after Staff LMS
  // and Settings.
  //
  // Every child KEEPS ITS KEY. Permissions are keyed on the module key, not on position in
  // the tree, so every existing stock.view / inbound.create / deliveries.approve /
  // transfers.edit / stock_audit.approve grant survives this move untouched. The seeder
  // upserts route, group, sortOrder and parentId in both create and update, so a re-seed
  // performs the re-parenting on rows that already exist — exactly how `zoho` was moved
  // under `settings`.
  {
    key: "stock_management",
    label: "Stock Management",
    description: "Stock, brand sheets, categories, audits, inbound, dispatch and transfers",
    icon: "Boxes",
    route: null, // expand-only (R28); /stock-management is still served by URL
    group: "Operations",
    sortOrder: 100,
    // A grouping construct. Its own view grant gates the hub page and nothing else — the real
    // gates are stock.*, inbound.* and the rest. Do not give it CRUD expecting it to gate them.
    actions: ["view"],
  },
  {
    key: "stock",
    label: "Stock & inventory",
    description: "Products, serials, stock levels and locations",
    icon: "Package",
    route: "/stock",
    parentKey: "stock_management",
    group: "Operations", // MUST equal the parent's — the seeder asserts it
    sortOrder: 101,
    // `fetch` is BACK (plan 1410-per-module-fetch-permissions, owner 14 Oct 2026). It gates the
    // Fetch from Zoho sheet on /stock — preview AND import, one tick — and both routes behind
    // it (`stock/zoho-preview`, `stock/zoho-import`).
    //
    // History: P4 of the 0409 plan removed per-module `fetch` from stock, inbound, deliveries,
    // vendors, bills, customers and brand_ledger, because each screen's button checked its own
    // module while its route checked `zoho.fetch` — a role could hold the button and not the
    // route, which is how "the Fetch button does nothing" started. The ticks are back WITHOUT that
    // mismatch: every route a screen calls checks the same module key its button does, and the
    // shared Zoho pull routes are told which module the screen belongs to.
    //
    // Copied once from `zoho.fetch` (R3). Not from `stock.create`: a `stock.create` holder could
    // never open the preview, so had no working fetch to keep.
    //
    // ⚠ RUN `npm run db:seed:rbac` BEFORE THE DEPLOY. The new guards check permissions that do
    //   not exist until it runs; the old code keeps working meanwhile (`zoho.fetch` still exists).
    actions: ["view", "create", "edit", "delete", "fetch"],
    inheritGrantsFrom: { fetch: ["zoho.fetch"] }, // R3: copied once, on creation
  },
  {
    key: "sku_management",
    label: "SKU Lock & Editing",
    description: "Create new SKUs and change existing product SKU codes (Admin only)",
    icon: "Lock",
    route: null,
    parentKey: "stock_management",
    group: "Operations",
    sortOrder: 102,
    // Intentionally NO inheritGrantsFrom — only ADMIN gets create/edit on SKUs by default;
    // all other roles are locked out from changing or minting SKU codes.
    actions: ["create", "edit"],
  },
  {
    key: "product_catalog",
    label: "Product Master",
    description: "Centralised Product Master: specifications, manuals, warranties, certificates and official brand verification",
    icon: "BookOpen",
    route: "/products",
    parentKey: "stock_management",
    group: "Operations",
    sortOrder: 103,
    // Explicit edit/approve/fetch grants — never auto-inherited from stock.edit.
    actions: ["view", "create", "edit", "approve", "fetch"],
    inheritGrantsFrom: { view: ["stock.view"] },
  },
  {
    // The four controlled activities, numbered in flow order (R28). Each has a doer
    // (`create`/`edit`) and an approver (`approve`) by role permission only (R22).
    key: "inbound",
    label: "Inward",
    description: "Vendor invoices, pre-arrival barcodes, Zoho push, receiving & putaway",
    icon: "ArrowDownCircle",
    route: "/inbound",
    parentKey: "stock_management",
    group: "Operations", // MUST equal the parent's — the seeder asserts it
    sortOrder: 110,
    dividerBefore: true, // the line between Stock & inventory and the four activities (P5)
    // `fetch` (plan 1410-per-module-fetch-permissions, owner 14 Oct 2026): the Zoho bill pull
    // on /inbound — fetch AND import, one tick (R2). The shared pull routes are told the
    // screen's module and check its `fetch`, so this tick is the button and the route alike.
    // Copied once from the two grants that gated the pull and the import before (R3).
    actions: ["view", "create", "edit", "delete", "approve", "fetch"],
    inheritGrantsFrom: { fetch: ["zoho.fetch", "zoho.approve"] }, // R3: copied once, on creation
  },
  {
    key: "deliveries",
    label: "Outbound",
    description: "Outward dispatch, delivery runs, pre-bookings",
    icon: "Truck",
    route: "/deliveries",
    parentKey: "stock_management",
    group: "Operations", // MUST equal the parent's — the seeder asserts it
    sortOrder: 111,
    // `approve` = outbound approval before OUT_FOR_DELIVERY / SHIPPED (R26a).
    // `fetch` (plan 1410-per-module-fetch-permissions): Bulk fetch, the one-invoice search and
    // import on /deliveries, and the invoice lookup on /prebookings — fetch AND import, one
    // tick. Copied once (R3).
    actions: ["view", "create", "edit", "delete", "approve", "fetch"],
    inheritGrantsFrom: { fetch: ["zoho.fetch", "zoho.approve"] }, // R3: copied once, on creation
  },
  {
    key: "transfers",
    label: "Stock transfer",
    description: "Inter-location transfer orders",
    icon: "ArrowRightLeft",
    route: "/transfers",
    parentKey: "stock_management",
    group: "Operations", // MUST equal the parent's — the seeder asserts it
    sortOrder: 112,
    actions: ["view", "create", "edit", "delete", "approve"],
  },
  {
    key: "stock_audit",
    label: "Stock audit",
    description: "Physical stock counts, reconciliation and resets",
    icon: "ClipboardCheck",
    route: "/stock-audit",
    parentKey: "stock_management",
    group: "Operations", // MUST equal the parent's — the seeder asserts it
    sortOrder: 113,
    actions: ["view", "create", "edit", "delete", "approve"],
  },
  {
    key: "temp_stock",
    label: "Temp Stock",
    description: "Temporary stock entries, approval and barcode printing",
    icon: "ClipboardCheck",
    route: "/stock/temp-entry",
    parentKey: "stock_management",
    group: "Operations",
    sortOrder: 117,
    actions: ["view", "create", "edit", "delete", "approve"],
    inheritGrantsFrom: { view: ["stock_audit.view"], create: ["stock_audit.create"], edit: ["stock_audit.edit"], delete: ["stock_audit.delete"], approve: ["stock_audit.approve"] },
  },
  {
    // A ROOT again and routeless (plan 1709, R32): bins are a tab of Admin › Settings › Store
    // management (/stores), so this module only holds the bins.* grants. It cannot stay a child
    // of `store_management`, which is itself a child of `settings` now — a grandchild renders
    // nowhere. Key and grants unchanged. 543 puts it in the Admin band beside stores/warehouses.
    key: "bins",
    label: "Warehouse Bins",
    description: "Warehouse bin directory, landmarks, directions and home bin rules",
    icon: "Boxes",
    route: null,
    group: "Admin",
    sortOrder: 543,
    actions: ["view", "create", "edit", "delete"],
  },
  {
    // Plan 1709, R19, Q21: who may set and clear ★ on an outward. Its own module so the star is
    // grantable without `deliveries.edit`. Grant-only — no page.
    key: "delivery_priority",
    label: "Delivery Priority (★)",
    description: "Star an outward so its cycles are built and moved first",
    icon: "Star",
    route: null,
    group: "Operations",
    sortOrder: 114,
    actions: ["edit"],
  },
  {
    // Moved to the new Sales group (plan 1709, R31). 250–260 sits after Purchase (200–240)
    // and before Accounts (290+), so the band order stays intact.
    key: "second_hand",
    label: "Second-Hand Cycles",
    description: "Exchange and refurbished cycle inventory",
    icon: "Bike",
    route: "/second-hand",
    group: "Sales",
    sortOrder: 260,
    // `fetch` (plan 1410-per-module-fetch-permissions): the Zoho invoice lookup on
    // /second-hand/new that fills the seller's name and phone. Copied once from `zoho.fetch`,
    // which gated it before (R3).
    actions: ["view", "create", "edit", "delete", "approve", "fetch"],
    inheritGrantsFrom: { fetch: ["zoho.fetch"] }, // R3: copied once, on creation
  },
  {
    key: "barcode",
    label: "Barcode",
    description: "Barcode Print queue, Barcode Details lookup, scanner and label printing",
    icon: "QrCode",
    route: "/barcode",
    group: "Operations",
    sortOrder: 160,
    actions: ["view", "create"],
  },
  {
    // Moved to Accounts (plan 1709, R30), after expenses (310).
    key: "pos",
    label: "POS & Settlement",
    description: "Point-of-sale sessions and daily cash settlement",
    icon: "CreditCard",
    route: "/accounts/settlement",
    group: "Accounts",
    sortOrder: 315,
    // `fetch` (plan 1410-per-module-fetch-permissions): Fetch POS and Re-fetch on
    // /accounts/settlement (Q3 — Re-fetch included; the confirm dialog stays). POST
    // /api/pos/settlement accepts `fetch` OR `create`: it is the import step of Fetch POS and
    // the New settlement button. Copied once from `pos.create`, which gated the fetch before
    // (R3).
    actions: ["view", "create", "edit", "approve", "fetch"],
    inheritGrantsFrom: { fetch: ["pos.create"] }, // R3: copied once, on creation
  },
  {
    // Top of Operations, above Stock management (plan 1709, R27). 90 is below the Overview
    // modules' 10/20 in order, so Overview still renders first and Operations opens here.
    key: "assembly",
    label: "Build-Line Assembly",
    description: "Workshop assembly task queue, timer tracking, hold states and completion verification",
    icon: "Wrench",
    route: "/assembly",
    group: "Operations",
    sortOrder: 90,
    actions: ["view", "create", "edit", "approve"],
  },
  {
    // Location-scoped Store Staff (custodian) desk for Assembly Station V3.
    key: "custodian",
    label: "Store Staff Desk",
    description: "Location-scoped Store Staff intake, build acceptance, Display Prep / Final QC routing, and Display Bin placement",
    icon: "ClipboardCheck",
    route: null,
    group: "Operations",
    sortOrder: 92,
    actions: ["view", "create", "edit", "approve"],
  },
  {
    // Sales group (plan 1709, R31).
    key: "complaints",
    label: "Customer Complaints",
    description: "Cycle complaints logging, unit code lookup, and mechanic assembly fault attribution",
    icon: "AlertCircle",
    route: "/complaints",
    group: "Sales",
    sortOrder: 255,
    actions: ["view", "create", "edit", "approve"],
  },
  {
    key: "stock_correction",
    label: "Stock Correction",
    description: "Apply audited difference figures to live inventory and write ledger adjustments",
    icon: "SlidersHorizontal",
    route: null,
    group: "Operations",
    sortOrder: 190,
    actions: ["view", "approve"],
  },
  {
    key: "inventory_adjustments",
    label: "Inventory Adjustments",
    // create = add stock directly from /stock, without a stock audit (plan 1410-stock-quick-add,
    //          owner 14 Oct 2026) — a quantity, assembled or not, a bin and a required reason.
    description: "Add stock directly from /stock; flag missing/damaged/stolen units, process returns back to bin, and loss write-offs",
    icon: "ShieldAlert",
    route: null,
    group: "Operations",
    sortOrder: 195,
    actions: ["view", "create", "edit", "approve"],
  },

  // ── Purchase ──────────────────────────────────────────────────────────────
  {
    key: "vendors",
    label: "Vendors",
    description: "Vendor master, contacts and ledgers",
    icon: "Building2",
    route: "/vendors",
    group: "Purchase",
    sortOrder: 200,
    // `fetch` (plan 1410-per-module-fetch-permissions): the Fetch from Zoho sheet on /vendors —
    // preview AND import, one tick. Copied once from `vendors.create`, which gated both before
    // (R3).
    actions: ["view", "create", "edit", "delete", "fetch"],
    inheritGrantsFrom: { fetch: ["vendors.create"] }, // R3: copied once, on creation
  },
  {
    key: "purchase_orders",
    label: "Purchase Orders",
    description: "Purchase orders and quotation imports",
    icon: "ShoppingCart",
    route: "/purchase-orders",
    group: "Purchase",
    sortOrder: 210,
    actions: ["view", "create", "edit", "delete", "approve"],
  },
  {
    key: "brands",
    label: "Brands",
    description: "Brand master, lead times and stock files",
    icon: "Tag",
    // Back in the sidebar (plan 2109, R4, owner 21 Sep 2026), directly below Stock audit. It was
    // routeless from plan 1709 (R33) to 2109; the /stock chip stays as well. The route is
    // EXACTLY "/more/brands" again — see the navTabs note below: a pinned tab resolves by this
    // string, so restoring it also brings back any bottom-bar pin people had on this screen.
    route: "/more/brands",
    // Moved under Stock Management on 8 Sep 2026 (owner). The brand master is stock master
    // data — it sits beside Categories, which was already a child here — not a purchasing
    // screen. It was in "Purchase" at sortOrder 220, next to purchase orders.
    //
    // `group` MUST equal the parent's ("Operations"); the seeder asserts it. `route` is
    // deliberately UNCHANGED: `User.navTabs` pins a module's route string, so renaming it to
    // /brands would silently drop the tab for anyone who pinned it (use-bottom-nav.ts skips a
    // route matching no granted module). `key` is likewise untouched — every existing grant
    // is keyed on it.
    parentKey: "stock_management",
    group: "Operations",
    sortOrder: 116, // plan 2109 R4: after stock_audit (113) and categories (115); was 108
    // CRUD plus `fetch`, and `fetch` is deliberately NOT the bill-pull tick (`bills.fetch`,
    // `inbound.fetch`, formerly `zoho.fetch`).
    //
    // Pulling bills is a routine job an accounts clerk does, and the bill import used to be the
    // thing that MINTED brands, one per bill vendor name — the defect the 0809 plan closes. If the
    // Fetch from Zoho button on /more/brands were guarded by the bill-pull tick, everyone who
    // pulls bills would silently regain the power to rewrite the brand master. So the brand master
    // is owned by its own screen's tick.
    //
    // ONE tick, fetch and import (plan 1410-per-module-fetch-permissions, Q4, owner 14 Oct
    // 2026: "one fetch permission … with that permission anybody can fetch and import"). Until
    // then `brands.fetch` opened the preview and `brands.create` was also needed to insert; the
    // import now checks `brands.fetch` alone. `brands.create` still gates adding a brand by
    // hand and merging.
    //
    // No `delete` (plan 0809-brand-category-inactive): a brand is retired with the
    // Active/Inactive toggle on `edit`, and nothing under it is ever destroyed.
    // ⚠ RUN `npm run db:seed:rbac` AFTER DEPLOY — the seeder removes the stale
    //   `brands.delete` permission and every grant of it, silently.
    actions: ["view", "create", "edit", "fetch"],
  },
  {
    // The product taxonomy, which until now had no screen and no module of its own.
    //
    // Five of the seven places that create a Category are Zoho import routes mirroring
    // `category_name` verbatim, and nothing in the UI ever called POST /api/categories — so
    // the taxonomy was entirely Zoho's and could not be corrected from the app. That is why
    // 151 products sit in "Uncategorized" and several categories are wheel sizes.
    //
    // GET /api/categories deliberately stays on `stock.view`: every product form reads it
    // for a dropdown, and re-guarding it here would empty those dropdowns for anyone who is
    // not a taxonomy admin — a silent empty list rather than an honest 403.
    //
    // A CHILD of `stock_management`. `group` moves Purchase -> Operations: seed-rbac.ts
    // throws if a child's group differs from its parent's, and the sidebar groups by the
    // PARENT's group anyway, so a mismatch would only have been a lie in the data.
    //
    // The route moved /more/categories -> /categories to match the rest of the tree.
    // next.config.ts permanently redirects the old path; nothing in src/ linked to it, so
    // bookmarks were the only thing at stake.
    //
    // Categories is now the only taxonomy a product is filed under — `product_types` was
    // removed in P3 of the 0409 plan. (Its sortOrder moved 103 -> 115 in plan 2109 R4 — below.)
    key: "categories",
    label: "Categories",
    description: "Product categories — the taxonomy Zoho imports into",
    icon: "Tag",
    // Back in the sidebar (plan 2109, R4, owner 21 Sep 2026), directly below Stock audit. It was
    // routeless from plan 1709 (R33) to 2109; the /stock chip stays as well.
    route: "/categories",
    parentKey: "stock_management",
    group: "Operations", // MUST equal the parent's — the seeder asserts it
    // Plan 2109 R4: 115 puts it directly after stock_audit (113); 114 is the routeless
    // delivery_priority, which renders nowhere. Was 103.
    sortOrder: 115,
    // `fetch` here is the same argument as on `brands` above, and it matters more, not less.
    //
    // The Zoho bill import creates a Category from `item.category_name` verbatim and
    // UNBOUNDED — that is how wheel sizes ended up as categories. Guarding the new "Fetch
    // from Zoho" screen with `zoho.fetch` would hand the taxonomy back to whoever imports
    // bills, which is precisely the arrangement that produced the mess documented above.
    //
    // `categories.fetch` is the preview AND the import — one tick (plan
    // 1410-per-module-fetch-permissions, Q4, owner 14 Oct 2026); `categories.create` is no
    // longer needed to import. The taxonomy is owned by the person who curates it, not by the
    // person who happens to run a bill pull.
    //
    // No `delete` (plan 0809-brand-category-inactive): a category is retired with the
    // Active/Inactive toggle on `edit`, subtree and all, and nothing is ever destroyed.
    // ⚠ RUN `npm run db:seed:rbac` AFTER DEPLOY — the seeder removes the stale
    //   `categories.delete` permission and every grant of it, silently.
    actions: ["view", "create", "edit", "fetch"],
  },
  {
    key: "vendor_issues",
    label: "Vendor / Ops Issues",
    description: "Issue tracking, notes and daily reports",
    icon: "AlertCircle",
    route: "/vendor-issues",
    group: "Purchase",
    sortOrder: 230,
    // `fetch` (plan 1410-per-module-fetch-permissions): the Zoho contact search on
    // /vendor-issues/new. Copied once from `zoho.fetch`, which gated it before (R3).
    actions: ["view", "create", "edit", "delete", "approve", "fetch"],
    inheritGrantsFrom: { fetch: ["zoho.fetch"] }, // R3: copied once, on creation
  },
  {
    key: "reorder",
    // Plan 1509-reorder-inside-purchase-orders (R7, Q9 a): the screen is now the Reorder tab of
    // /purchase-orders, so this module has no page of its own. `route: null` keeps it out of the
    // sidebar, More and the header menu (each skips a routeless module), while its view / edit
    // grants still gate the tab, GET /api/reorder and the reorder-settings writes. "& AI
    // Insights" is gone with the /ai page it once shared. /reorder itself redirects to the tab.
    // ⚠ RUN npm run db:seed:rbac AFTER DEPLOY — before it, count users with "/reorder" pinned in
    // their bottom nav (SELECT count(*) FROM "User" WHERE '/reorder' = ANY("navTabs")): that
    // tab stops resolving once the route is null.
    label: "Reorder",
    description: "Reorder levels and quantities, and the Reorder tab on Purchase Orders",
    icon: "RefreshCw",
    route: null,
    group: "Purchase",
    sortOrder: 240,
    actions: ["view", "edit"],
  },

  // ── Accounts ──────────────────────────────────────────────────────────────
  {
    key: "accounts",
    label: "Accounts",
    description: "Accounts hub — verified payables, receivables, advances, bank reconciliation and ledger status",
    icon: "Calculator",
    route: "/accounts",
    group: "Accounts",
    sortOrder: 290,
    actions: ["view"],
  },
  {
    key: "payables",
    label: "Payables",
    description: "Accounts payable summary, vendor ageing, advances, unallocated payments and reconciliation",
    icon: "IndianRupee",
    route: "/accounts/payables",
    group: "Accounts",
    sortOrder: 293,
    actions: ["view"],
    inheritGrantsFrom: { view: ["bills.view", "accounts.view"] },
  },
  {
    key: "receivables",
    label: "Receivables",
    description: "Customer receivables, ageing buckets and Zoho invoice sync",
    icon: "HandCoins",
    route: "/receivables",
    group: "Accounts",
    sortOrder: 295,
    actions: ["view", "create", "edit", "delete", "fetch"],
    inheritGrantsFrom: {
      view: ["customers.view", "accounts.view"],
      create: ["customers.create"],
      edit: ["customers.edit"],
      delete: ["customers.delete"],
      fetch: ["customers.fetch"],
    },
  },
  {
    key: "vendor_ledgers",
    label: "Vendor Ledgers",
    description: "Vendor running ledgers, bulk ledger import, balance tie-out and statement reconciliation",
    icon: "BookOpen",
    route: "/accounts/vendor-ledger",
    group: "Accounts",
    sortOrder: 298,
    actions: ["view", "create", "edit", "approve"],
    inheritGrantsFrom: {
      view: ["vendors.view", "bills.view"],
      create: ["vendors.create", "bills.create"],
      edit: ["vendors.edit", "bills.edit"],
      approve: ["bills.approve"],
    },
  },
  {
    key: "bills",
    label: "Purchase Bills",
    description: "Vendor purchase bills, payment allocations, advances, credits and returns",
    icon: "FileText",
    route: "/bills",
    group: "Accounts",
    sortOrder: 300,
    actions: ["view", "create", "edit", "delete", "approve", "fetch"],
    inheritGrantsFrom: { fetch: ["zoho.fetch", "zoho.approve"] },
  },
  {
    key: "bank_reconciliation",
    label: "Bank Reconciliation",
    description: "Bank statement upload, deterministic UTR/invoice matching, payment allocation and reversal",
    icon: "Landmark",
    route: "/accounts/bank-upload",
    group: "Accounts",
    sortOrder: 305,
    actions: ["view", "create", "edit", "approve"],
    inheritGrantsFrom: {
      view: ["bills.view"],
      create: ["bills.create"],
      edit: ["bills.edit"],
      approve: ["bills.approve"],
    },
  },
  {
    // Back in the sidebar since 9 Sep 2026 (plan 0909-expense-multi-entry-flow, R1): the
    // stepped entry flow is something a person clicks into. It was route: null from 31 Aug
    // (sidebar-categories-and-accounts-trim-plan) — reachable only by URL and the dashboard card.
    // Applied by `npm run db:seed:rbac`; the seeder upserts `route`.
    key: "expenses",
    label: "Expenses",
    description: "Expense entry, several to one submit",
    icon: "Receipt",
    route: "/expenses",
    group: "Accounts",
    sortOrder: 310,
    actions: ["view", "create", "edit", "delete", "approve"],
  },
  {
    key: "gst_reconciliation",
    label: "GST & Filing",
    description: "Live Zoho Books GST reconciliation, GSTR-2B portal upload and filing ARNs",
    icon: "FileSpreadsheet",
    route: "/accounts/gst",
    group: "Accounts",
    sortOrder: 318,
    actions: ["view", "create", "edit", "approve", "fetch"],
    inheritGrantsFrom: {
      view: ["accounts.view", "bills.view"],
      create: ["bills.create"],
      edit: ["bills.edit"],
      approve: ["bills.approve"],
      fetch: ["bills.fetch"],
    },
  },
  {
    // Cost price is purchase-side financial data that used to be gated by a hardcoded
    // `role === "ADMIN"` check scattered across the product and second-hand routes. Modelling
    // it as its own module turns that implicit rule into something an admin can actually grant
    // — e.g. to a purchase manager who needs margins but no other accounts access.
    key: "cost_price",
    label: "Cost Price Visibility",
    description: "See purchase cost and margin on products and second-hand cycles",
    icon: "IndianRupee",
    route: null,
    group: "Accounts",
    sortOrder: 330,
    actions: ["view"],
  },
  {
    // ── THE WAY IN IS THE CUSTOMER LIST, NOT THE INVOICE LIST ────────────────────────────
    //
    // This module pointed at `/receivables` for as long as it existed, and there was a
    // second module `customer_list` -> `/customers` hanging off it as a child. That was
    // backwards twice over:
    //
    //   1. A child is COLLAPSED in the sidebar until you click its parent's chevron, and
    //      `bottom-nav.tsx` filters the phone's tab bar to `!m.parent` — so the one screen
    //      that simply lists customers was the single hardest thing in the app to find.
    //   2. Receivables are a view OF a customer. Landing on a flat list of invoices and
    //      working backwards to who owes them is the wrong way round.
    //
    // So `customer_list` is gone (its route would now duplicate this one) and this module
    // owns `/customers`. Receivables are reached per customer, from the row, at
    // /customers/[id]/receivables.
    //
    // `/receivables` ITSELF IS NOT DELETED and must not be. It still holds the aging
    // buckets and the Zoho invoice import, and four screens link to it — the dashboard
    // (twice), /accounts and the delivery payment warning. It simply has no nav entry now.
    //
    // Still five actions, and `create`/`edit` are the ones the list screen's add/edit sheet
    // checks. There is no separate grant for the list: one question, one answer.
    //
    // Moved from Accounts (320) to the Sales group (plan 1709-priority-build-and-stock-flow,
    // R31): Customers · Customer complaints · Second-Hand Cycles.
    key: "customers",
    label: "Customers",
    description: "Customer master, invoices and receivables",
    icon: "Users",
    route: "/customers",
    group: "Sales",
    sortOrder: 250,
    // `fetch` (plan 1410-per-module-fetch-permissions): the Zoho invoice pull on /receivables —
    // fetch AND import (Q1: the import runs on the server, so `customers.create` is not needed
    // for it). Copied once (R3).
    actions: ["view", "create", "edit", "delete", "fetch"],
    inheritGrantsFrom: { fetch: ["zoho.fetch", "zoho.approve"] }, // R3: copied once, on creation
  },

  // ── Brand Ledger (supplier reconciliation) ────────────────────────────────
  // Split into two modules on purpose. The ledger is a record; the claim register is a set of
  // live disputes and negotiating positions — "they owe us ₹1.3L and we have no written
  // agreement" is not something everyone who can read a statement should see.
  //
  // Both are ADMIN-ONLY (assignable: false) — the owner's instruction, 9 Sep 2026: these
  // permissions cannot be granted to any other role. And `brand_ledger` has NO route on
  // purpose (the `bills` precedent above): the ledger app's own listing is not wanted, so the
  // screen at /ledger/[vendorId] is reached only from the Ledger button on /vendors/[id].
  {
    key: "brand_ledger",
    label: "Brand Ledgers",
    description: "A supplier's ledger as the brand states it — entries, balances, monthly and table views",
    icon: "FileText",
    route: null,
    group: "Accounts",
    sortOrder: 340,
    actions: ["view", "create", "edit", "delete"],
    assignable: true,
    inheritGrantsFrom: {
      view: ["vendors.view"],
      create: ["vendors.create", "bills.create"],
      edit: ["vendors.edit", "bills.edit"],
    },
  },
  {
    key: "brand_ledger_gaps",
    label: "Ledger Claims",
    description: "Promised discounts and credits not yet received — the chase register",
    icon: "AlertCircle",
    route: null,
    group: "Accounts",
    sortOrder: 350,
    actions: ["view", "create", "edit", "delete", "approve"],
    assignable: true,
    inheritGrantsFrom: {
      view: ["vendors.view"],
      create: ["bills.create"],
      edit: ["bills.edit"],
      approve: ["bills.approve"],
    },
  },

  // ── Insights ──────────────────────────────────────────────────────────────
  {
    key: "reports",
    label: "Reports",
    description: "Daily, movement, purchase and expense reports",
    icon: "BarChart3",
    route: "/reports",
    group: "Insights",
    sortOrder: 400,
    actions: ["view"],
  },
  // Store analytics — entrance footfall from the door camera, joined to POS bills.
  // See docs/analytics-merge-plan.md.
  //
  // `route` is the footfall dashboard. The device-key screen lives at /analytics/devices and
  // is reached from a link on that page rather than its own sidebar entry — it is
  // administration of the feature, not the feature.
  //
  // `edit` is deliberately narrower than `view`: it governs issuing and revoking camera
  // API keys (AnalyticsDevice). Seeing footfall must not imply being able to mint a
  // credential that can write footfall.
  {
    key: "analytics",
    label: "Store Analytics",
    description: "Entrance footfall, counter health and the bills join",
    icon: "Activity",
    route: "/analytics",
    group: "Insights",
    sortOrder: 410,
    actions: ["view", "edit"],
  },

  // ── Service (merged from bch-service) ─────────────────────────────────────
  // These modules exist so the SERVICE_* roles below have real permissions to hold, and so
  // the ported API routes have a module to guard against.
  //
  // `route` is deliberately null on every one of them: the pages have NOT been ported yet.
  // The sidebar skips modules without a route, so seeding these now grants permissions
  // without filling the nav with links that 404. When a screen lands under /services/*, set
  // its route here and re-seed — that one line is all it takes for it to appear for everyone
  // who holds its view grant.
  {
    key: "service_jobs",
    label: "Service Jobs",
    description: "Workshop job cards, queue, assignment and status flow",
    icon: "Wrench",
    route: "/services/counter",
    group: "Service",
    sortOrder: 600,
    // `fetch` (plan 1410-per-module-fetch-permissions): the workshop job card's "is this Zoho
    // invoice paid?" check (api/services/zoho). Copied once from `zoho.fetch`, which gated it
    // before (R3).
    actions: ["view", "create", "edit", "delete", "approve", "fetch"],
    inheritGrantsFrom: { fetch: ["zoho.fetch"] }, // R3: copied once, on creation
  },
  {
    key: "service_assembly",
    label: "Assembly Log",
    description: "Assembly work records and photos",
    icon: "ClipboardCheck",
    route: "/services/assembly",
    group: "Service",
    sortOrder: 610,
    actions: CRUD,
  },
  {
    key: "service_billing",
    label: "Service Billing",
    description: "Job billing, payment status and invoice linkage",
    icon: "CreditCard",
    route: "/services/billing",
    group: "Service",
    sortOrder: 620,
    actions: ["view", "create", "edit", "approve"],
  },
  {
    key: "service_prices",
    label: "Service Pricing",
    description: "Labour and parts price list by wheel size",
    icon: "IndianRupee",
    route: "/services/prices",
    group: "Service",
    sortOrder: 630,
    actions: CRUD,
  },
  {
    key: "service_reviews",
    label: "Customer Reviews",
    description: "Post-service ratings and Google review tracking",
    icon: "MessageSquare",
    route: null, // no standalone page; reviews surface inside the manager screen
    group: "Service",
    sortOrder: 640,
    actions: ["view", "delete"],
  },
  {
    key: "service_incentives",
    label: "Mechanic Incentives",
    description: "Mechanic performance and incentive calculation",
    icon: "BarChart3",
    route: null, // no standalone page; incentives surface inside the manager screen
    group: "Service",
    sortOrder: 650,
    actions: ["view", "edit"],
  },
  {
    key: "service_reports",
    label: "Service Reports",
    description: "Workshop throughput, TAT and history",
    icon: "BarChart3",
    route: "/services/manager",
    group: "Service",
    sortOrder: 660,
    actions: ["view"],
  },

  // ── Admin ─────────────────────────────────────────────────────────────────
  {
    key: "team",
    label: "Team Management",
    description: "User accounts, access codes and role assignment",
    icon: "Users",
    route: "/team",
    group: "Admin",
    sortOrder: 500,
    actions: CRUD,
  },
  {
    key: "attendance_payroll",
    label: "Attendance & Payroll",
    description: "Live Petpooja biometric attendance, shift muster roll, OT and monthly salary sheet",
    icon: "ClipboardCheck",
    route: "/team/attendance",
    group: "Admin",
    sortOrder: 505,
    actions: ["view", "create", "edit", "approve", "fetch"],
    inheritGrantsFrom: {
      view: ["accounts.view", "team.view"],
      create: ["team.create"],
      edit: ["team.edit"],
      approve: ["team.edit"],
      fetch: ["team.view"],
    },
  },
  {
    key: "roles",
    label: "Roles & Permissions",
    description: "Create roles and grant module permissions",
    icon: "ShieldCheck",
    route: "/team/permissions",
    group: "Admin",
    sortOrder: 510,
    actions: CRUD,
  },
  // Settings is the second module tree in this catalog (after Staff LMS): a parent with
  // children rendered as a collapsible sidebar section.
  //
  // `route` moved from /more/alerts to a real /settings hub. The old value pointed at one
  // specific settings page, which made the parent link incoherent once it had children —
  // clicking "Settings" landed on Alerts rather than on an index of settings.
  {
    key: "settings",
    label: "Settings",
    description: "Storage, integrations, alert config, bins and app logic",
    icon: "Settings",
    route: "/settings",
    group: "Admin",
    sortOrder: 520,
    actions: ["view", "create", "edit", "delete"],
  },
  {
    // ACTION SEMANTICS — the route guards depend on this exact meaning:
    //   view    — see which provider is live and its non-secret settings. Never the key.
    //   edit    — change credentials and run the connection test.
    //   approve — switch the LIVE provider. Deliberately separate from `edit`: correcting a
    //             typo in a bucket name and repointing every photo in the company are not
    //             the same decision, and CLAUDE.md says express that as a permission rather
    //             than as a role name.
    key: "settings_storage",
    label: "Storage",
    description: "Where uploaded photos and videos are stored — S3 or the server filesystem",
    icon: "HardDrive",
    // ROUTELESS ON PURPOSE. The page still exists at /settings/storage and is still reachable
    // — the Settings index links to it with a hardcoded href. What `route: null` removes is the
    // SIDEBAR ENTRY: app-sidebar.tsx:101 and more/page.tsx:68 both `continue` on a routeless
    // child. That is the whole point of the Settings tree: one entry in the sidebar, and the
    // index page as the only way in. api/modules/route.ts ignores `route` entirely, so this
    // still renders as an indented card in Roles & Permissions.
    route: null,
    group: "Admin",
    sortOrder: 521,
    actions: ["view", "edit", "approve"],
    parentKey: "settings",
  },
  {
    // NEW child, added with the notifications work. `view`/`edit` only — no `approve`:
    // settings_storage has one because repointing every photo in the company is a different
    // decision from fixing a typo, whereas flipping `pushEnabled` is instantly reversible.
    // If the master send-switch ever deserves a second pair of eyes, adding `approve` here is
    // a one-line change — which is the point of keeping these as modules rather than as
    // section-scoped actions on `settings`.
    key: "settings_notifications",
    label: "Notifications",
    description: "Push notifications for staff, and the SMTP used to email purchase orders",
    icon: "Bell",
    route: null,
    group: "Admin", // MUST equal the parent's — the seeder asserts it
    sortOrder: 523,
    actions: ["view", "edit"],
    parentKey: "settings",
  },
  {
    // Added 8 Sep 2026 with docs/implementation/pending/0809-ai-provider-settings-and-shared-client-plan.md.
    // `approve` is here for the same reason settings_storage has one: making a provider live
    // with a bad key takes every AI feature offline at once — bank statement parsing, the
    // payment screenshot scan, the catalogue PDF import. Saving a key or model is `edit`;
    // POST /api/settings/ai/activate is `approve`, and it re-tests before it switches.
    key: "settings_ai",
    label: "AI",
    description: "AI provider, model and API key used across the app",
    icon: "Sparkles",
    route: null, // routeless like its siblings — the Settings index links it by href
    group: "Admin", // MUST equal the parent's — the seeder asserts it
    sortOrder: 525, // storage 521, zoho 522, notifications 523, whatsapp 524
    actions: ["view", "edit", "approve"],
    parentKey: "settings",
  },
  {
    // RE-PARENTED under settings and routeless, 2 Sep 2026. THE KEY DOES NOT CHANGE.
    // Renaming it to `settings_whatsapp` would read better and would be a bug: seed-rbac.ts
    // deletes any module missing from this catalog, and Permission.module / RolePermission
    // both cascade — so every existing whatsapp_templates.* grant would vanish silently,
    // with ADMIN unaffected so it would look fine to whoever tested it. Same argument as the
    // note above the `zoho` entry.
    //
    // 530 -> 524 keeps it inside the Settings band; see the band note at the top of this file.
    // (store_management joined these children at 526 in plan 1709.)
    key: "whatsapp_templates",
    label: "WhatsApp Templates",
    description: "Customer messaging templates",
    icon: "MessageSquare",
    route: null,
    group: "Admin", // MUST equal the parent's — the seeder asserts it
    sortOrder: 524,
    actions: ["view", "edit"],
    parentKey: "settings",
  },

  // ── Store Management ──────────────────────────────────────────────────────
  // Plan 1709-priority-build-and-stock-flow (R32, Q24), 17 Sep 2026: Store management is ONE
  // screen at /stores with tabs Stores · Warehouses · Bins, reached as Admin › Settings › Store
  // management. So the tree is inverted: `store_management` becomes a CHILD of `settings` with
  // the route, and `stores`, `warehouses` (and `bins`, above) become routeless ROOTS that only
  // hold grants. They cannot stay children of `store_management` — as grandchildren of
  // `settings` they would exist in the database and render nowhere (seed-rbac.ts rejects it).
  //
  // Every key is unchanged, so every stores.* / warehouses.* / bins.* grant survives. The
  // screen's tabs are gated by those grants; `store_management.view` gates the menu entry.
  //
  // Two grant modules rather than one, decided 30 Aug 2026: "open a new store" and "add a
  // warehouse to an existing site" are different decisions, and a warehouse supervisor can
  // reasonably hold the second without the first.
  {
    key: "store_management",
    label: "Store Management",
    description: "Stores, warehouses and bins — one screen with a tab each",
    icon: "Building2",
    route: "/stores",
    parentKey: "settings",
    group: "Admin", // MUST equal the parent's — the seeder asserts it
    sortOrder: 526, // after settings_ai (525)
    actions: ["view"],
  },
  {
    key: "stores",
    label: "Stores",
    description: "Store sites — the shops, their codes and contact details",
    icon: "Building2",
    route: null, // grant-only; the Stores tab of /stores (R32)
    group: "Admin",
    sortOrder: 541,
    actions: CRUD,
  },
  {
    key: "warehouses",
    label: "Warehouses",
    description: "Warehouses under each store — where stock physically lives",
    icon: "Warehouse",
    // Grant-only: the Warehouses tab of /stores (R32). Holds the `warehouses.create/edit/delete`
    // grants that gate /api/warehouses.
    route: null,
    group: "Admin",
    sortOrder: 542,
    actions: CRUD,
  },
  {
    // Re-parented under Settings, NOT recreated. The key stays "zoho", so every existing
    // role grant (zoho.view, zoho.fetch, ...) keeps working untouched — permissions key off
    // the module key, not its position in the tree. The seeder upserts route, group,
    // sortOrder and parentId in both create and update, so a re-seed performs the move.
    //
    // `group` must equal the parent's ("Admin"); the seeder asserts this, because a child
    // with its own group makes the sidebar render the section twice.
    key: "zoho",
    label: "Integrations",
    description: "Zoho Books, Zakya POS and Zoho Inventory connections",
    icon: "Cloud",
    // Routeless — same reasoning as settings_storage above. `parentKey` is KEPT: as a routeless
    // CHILD it stays indented under Settings in the admin grid, where a routeless root would
    // render flush-left. All 12 `zoho` guard sites are untouched; only the nav entry goes.
    route: null,
    group: "Admin",
    sortOrder: 522,
    // `fetch` GUARDS NOTHING since plan 1410-per-module-fetch-permissions (14 Oct 2026): every
    // Zoho fetch moved to the tick of the module whose screen it is on (inbound.fetch,
    // bills.fetch, …), and the sync log it used to gate reads on `view`. It stays for ONE
    // release (Q5): the seeder deletes a removed permission's grants before step 2b could copy
    // them, and the old code still running during the deploy checks it.
    // ⚠ NEXT RELEASE: drop "fetch" here and re-seed.
    // `approve` still guards Clear sync data (api/sync/clear); `view`/`edit` are the Integrations
    // screen.
    actions: ["view", "edit", "approve", "fetch"],
    parentKey: "settings",
  },

  // ── Staff LMS ─────────────────────────────────────────────────────────────
  // The first module tree in this catalog: one parent plus three children, rendered as a
  // collapsible section in the sidebar. `parentKey` is what makes them children.
  //
  // sortOrder 700 opens a new band. Bands ARE the sidebar group order (see the note at the
  // top of this file), so a new group needs its own band or it renders split. 700 is clear
  // of Service (600s) and renumbers nothing. Children use 710/720/730 and sort inside the
  // parent, not globally.
  //
  // ACTION SEMANTICS — these are NOT the usual CRUD-on-a-record reading, and every route
  // guard in src/app/api/staff-lms depends on this exact meaning:
  //   view    — read the material AND record your own progress. Finishing a lesson writes
  //             to lms_lesson_progress; that is the learner's own row, gated on `view`,
  //             with the userId taken from the session and never from the request body.
  //   create  \
  //   edit     } change what everyone learns from — courses, lessons, products, playbooks.
  //   delete  /
  //   approve — see OTHER people's progress: the team performance section on the Staff LMS
  //             dashboard. This is how CLAUDE.md says to express "supervisors see all
  //             records, juniors see only their own" without naming a role.
  //
  // There is no AI Customer / roleplay module. That feature is out of scope — no table,
  // no route, no screen — so a permission for it would grant access to nothing.
  //
  // Content management (/staff-lms/manage/*) has no module of its own by design: it is
  // gated by create/edit/delete on the module that owns the content and reached from a
  // card on the dashboard. Same pattern as the analytics device-key screen — administration
  // of a feature, not a feature.
  {
    key: "staff_lms",
    label: "Staff LMS",
    description: "Learning dashboard, streaks, achievements and team performance",
    icon: "GraduationCap",
    route: "/staff-lms",
    group: "Staff LMS",
    sortOrder: 700,
    actions: ["view", "create", "edit", "delete", "approve"],
  },
  {
    key: "staff_lms_learning",
    label: "Learning",
    description: "Courses, lessons, quizzes, weekly tests, videos and playbooks",
    icon: "BookOpen",
    route: "/staff-lms/learning",
    group: "Staff LMS",
    sortOrder: 710,
    actions: ["view", "create", "edit", "delete", "approve"],
    parentKey: "staff_lms",
  },
  {
    key: "staff_lms_products",
    label: "Product Learning",
    description: "Product playbooks, specs, objections, comparisons and showroom mode",
    icon: "Bike",
    route: "/staff-lms/product-learning",
    group: "Staff LMS",
    sortOrder: 720,
    actions: ["view", "create", "edit", "delete", "approve"],
    parentKey: "staff_lms",
  },
  {
    key: "staff_lms_practice",
    label: "Practice & Scenarios",
    description: "Sales roleplay scenarios, customer objection handling and simulations",
    icon: "Swords",
    route: "/staff-lms/practice",
    group: "Staff LMS",
    sortOrder: 725,
    actions: ["view", "create", "edit", "delete", "approve"],
    parentKey: "staff_lms",
  },
  {
    key: "staff_lms_rank",
    label: "Rank",
    description: "XP leaderboard across the team",
    icon: "Trophy",
    route: "/staff-lms/rank",
    group: "Staff LMS",
    sortOrder: 730,
    actions: ["view", "create", "edit", "delete", "approve"],
    parentKey: "staff_lms",
  },
];

// ─── Role catalog ────────────────────────────────────────────────────────────
// Default roles shipped with their grants, so an admin can create a user and attach a
// working role without ticking a permission grid by hand.
//
// These six replace the service app's former `UserRole` enum. They are namespaced
// SERVICE_* because the old enum's SUPERVISOR and MANAGER collide with inventory-side
// job titles that mean something different, and roles.key is unique.
//
// Scope: service modules only. A workshop mechanic gets no inventory access — if someone
// needs both, give them a role that grants both, or move them to one that does.
//
// `customers` is included where the service app itself manages customers (the counter takes
// a phone number when a bike is dropped off), since after the merge there is ONE customer
// table shared by both sides.

export interface RoleSeed {
  key: string;
  name: string;
  description: string;
  hierarchyLevel?: number;
  /** module key -> actions granted on that module */
  grants: Record<string, ActionKey[]>;
}

export const ROLE_CATALOG: RoleSeed[] = [
  {
    key: "FINANCE_ACCOUNTS",
    name: "Finance & Accounts",
    description:
      "Proposed dedicated Finance & Accounts role: accounts dashboard, payables, receivables, vendor ledgers, purchase bills, purchase orders, bank reconciliation, expenses, GST, and attendance & payroll — with zero unrelated workshop or floor operational clutter.",
    hierarchyLevel: 2,
    grants: {
      accounts: ["view"],
      payables: ["view"],
      receivables: ["view", "create", "edit", "fetch"],
      vendor_ledgers: ["view", "create", "edit", "approve"],
      vendors: ["view", "create", "edit", "fetch"],
      brand_ledger: ["view", "create", "edit"],
      brand_ledger_gaps: ["view", "create", "edit", "approve"],
      bills: ["view", "create", "edit", "approve", "fetch"],
      purchase_orders: ["view", "create", "edit", "approve"],
      bank_reconciliation: ["view", "create", "edit", "approve"],
      expenses: ["view", "create", "edit", "delete", "approve"],
      pos: ["view", "create", "edit", "approve", "fetch"],
      gst_reconciliation: ["view", "create", "edit", "approve", "fetch"],
      attendance_payroll: ["view", "create", "edit", "approve", "fetch"],
      cost_price: ["view"],
      reports: ["view"],
      customers: ["view", "create", "edit", "fetch"],
    },
  },
];

/** Flattened (role, permission-key) pairs for seeding. */
export function roleGrantKeys(role: RoleSeed): string[] {
  return Object.entries(role.grants).flatMap(([moduleKey, actions]) =>
    actions.map((a) => `${moduleKey}.${a}`)
  );
}

/** Flattened (module, action) pairs — one Permission row each. */
export function allPermissionSeeds() {
  return MODULE_CATALOG.flatMap((m) =>
    m.actions.map((action) => ({
      moduleKey: m.key,
      action,
      key: `${m.key}.${action}`,
      label: `${ACTION_LABELS[action]} ${m.label}`,
    }))
  );
}

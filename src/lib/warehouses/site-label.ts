/**
 * Short, human names for a stock location ("BCH Floor", "BCC Warehouse") built from the store and
 * the warehouse kind, so pickers never show raw codes like "BCHRETAILFLOOR (FLOOR) - BCHMAIN".
 *
 * The prefix is the first word of the store code (or name) with a trailing MAIN / STORE / SHOP
 * removed: "BCH_STORE" → "BCH", "BCHMAIN" → "BCH", "BCC Store" → "BCC". When a store has no
 * usable prefix the warehouse's own name is used unchanged.
 */
export interface SiteLabelInput {
  id: string;
  name: string;
  kind: string;
  store?: { name?: string | null; code?: string | null } | null;
}

function storePrefix(store: SiteLabelInput["store"]): string {
  const raw = (store?.code || store?.name || "").trim();
  if (!raw) return "";
  const first = raw.split(/[\s_-]+/)[0]?.toUpperCase() ?? "";
  const stripped = first.replace(/(MAIN|STORE|SHOP)$/, "");
  return stripped || first;
}

export function siteLabel(w: SiteLabelInput): string {
  const prefix = storePrefix(w.store);
  if (!prefix) return w.name;
  return `${prefix} ${w.kind === "FLOOR" ? "Floor" : "Warehouse"}`;
}

/**
 * Labels for a whole list at once. Two locations that would get the same short label (e.g. two
 * floors in one store) fall back to "<label> · <warehouse name>" so they stay distinguishable.
 */
export function siteLabelMap(warehouses: SiteLabelInput[]): Map<string, string> {
  const base = warehouses.map((w) => [w, siteLabel(w)] as const);
  const counts = new Map<string, number>();
  for (const [, label] of base) counts.set(label, (counts.get(label) ?? 0) + 1);
  return new Map(
    base.map(([w, label]) => [w.id, (counts.get(label) ?? 0) > 1 ? `${label} · ${w.name}` : label])
  );
}

/**
 * Outward Item Classification Rules (INV-089 — Bicycle-First Inventory Rollout)
 *
 * Every invoice line on an outward delivery falls into one of four approved classes:
 *   1. BICYCLE         — New bicycle tracked by unit sticker (U-xxxxxx) and floor StockLevel.
 *   2. SECOND_HAND     — Pre-owned / trade-in cycle tracked via SecondHandCycle (SH-xxxx).
 *   3. SPARE_ACCESSORY — Spares & accessories (quantity-tracked when in catalog; no invented stock if untracked).
 *   4. SERVICE         — Non-stock labour, fitting, tuning, or delivery charge (never holds or deducts stock).
 */

export type OutwardItemClass = "BICYCLE" | "SECOND_HAND" | "SPARE_ACCESSORY" | "SERVICE";

export interface ClassifiedInvoiceLine {
  itemClass: OutwardItemClass;
  label: string;
  checkRule: string;
  requiresFloorStockHold: boolean;
  requiresUnitStickerCheck: boolean;
}

const SERVICE_PATTERN =
  /\b(servi?ce|servicing|labour|labor|fitting|installation|delivery\s*charge|shipping\s*charge|freight|tuning|alignment|wash(?:ing)?|cleaning|repair|inspection|amc|warranty\s*claim|hydraulic\s*work)\b|^svc[-_]|^srv[-_]/i;

const SECOND_HAND_PATTERN =
  /\b(second[\s-]*hand|pre[\s-]*owned|used\s*cycle|refurbished|exchange\s*cycle|trade[\s-]*in)\b|^sh[-_]\d|^used[-_]/i;

export const NON_BICYCLE_INVOICE_TYPE = "NON_BICYCLE";
export const EXCLUDED_OUTBOUND_INVOICE_TYPES = ["SERVICE", NON_BICYCLE_INVOICE_TYPE] as const;

const NON_BICYCLE_SKU_PREFIX = /^(acc|spr|svc|srv|toy|pbike|tri|gog|pkg|part|spare|lab|ser)[-_]/i;
const BICYCLE_SKU_PREFIX = /^(c\d|ecyc|ebike|sh-|used-)/i;

// Non-bicycle vehicles/toys/goggles that must NEVER enter bicycle Outbound even if named "bike" or "20t".
const NON_BICYCLE_VEHICLE_TOY_PATTERN =
  /\b(mini\s*rc|rc\s*car|toy\s*car|toy\s*bike|electronic\s*toy|pocket\s*bike|dirt\s*bike|electric\s*scooter|e-?scooter|electric\s*ride[\s-]*on|ride[\s-]*on|tricycle|tri[\s-]*cycle|stunt\s*car|hoverboard|walker|goggles|skating|ev\s*kids\s*bike)\b|\bt\/c\b/i;

const NON_BICYCLE_CATEGORY_SET = new Set([
  "spares",
  "accessories",
  "service",
  "toys",
  "mini car",
  "goggles",
  "packing matirial",
  "packing material",
  "tri cycle",
  "tricycle",
  "petrol bike",
  "electric scooter",
]);

const BICYCLE_CATEGORY_PATTERN =
  /^(10|12|14|16|18|20|22|24|26|27\.5|28|29|700c)(\b|\s|ms|ss|e\s*cycle)|e[\s-]*cycle|old\s*\/\s*refurbished\s*cycles|^bike$/i;

// A bicycle whose name mentions bundled accessories like "(With Charger)" or "With Mudguard"
// must stay BICYCLE instead of being downgraded to SPARE_ACCESSORY.
const BICYCLE_HINT_PATTERN =
  /\b(bicycle|e-?cycle|electric\s*bike|mtb|hybrid|roadster|bmx|29t|27\.5t|26t|24t|20t|18t|16t|14t|12t|700c|29''|27\.5''|embc|rlbc)\b/i;

const BUNDLED_BIKE_ACCESSORY_PATTERN =
  /\b(with\s+(mudguard|lock|light|charger|carrier|stand|bell)|w\/\s*(gear|mudguard|charger))\b|\b(embc|rlbc)\b/i;

const SPARE_ACCESSORY_PATTERN =
  /\b(helmet|lock|bell|light|horn|pump|mudguard|fender|bottle|bottel|cage|stand|kickstand|tube|tyre|tire|tyer|chain|bra?ke|breaks|pad|pads|shoe|shoes|cab(?:el|le)s?|pedal|seat|saddle|cover|glove|carrier|pannier|bag|mirror|grip|handel|handle|tape|spoke|freewheel|cassette|derailleur|shifter|crank|bottom\s*bracket|bottom\s*set|headset|fork|rim|hub|axle|nut|bolt|washer|lubricant|oil|grease|degreaser|tool|patch|kit|charger|battery\s*pack|adapter|spare|accessory|accessories|throttle|display|em\/display|clutch|elbow?|balls|caliper|disc\s*brake|side\s*wheel|side\s*support|holder|support|rubber|spect|basket|reflector)\b|^acc[-_]|^spr[-_]/i;

export function classifyInvoiceLine(input: {
  name?: string | null;
  sku?: string | null;
  rate?: number | null;
  categoryName?: string | null;
}): ClassifiedInvoiceLine {
  const name = (input.name ?? "").trim();
  const sku = (input.sku ?? "").trim();
  const cat = (input.categoryName ?? "").trim().toLowerCase();
  const text = `${name} ${sku}`.trim();

  if (SERVICE_PATTERN.test(text) || cat === "service") {
    return {
      itemClass: "SERVICE",
      label: "Service · Non-Stock",
      checkRule: "Non-stock service/labour — excluded from floor stock holds; verify job completion only.",
      requiresFloorStockHold: false,
      requiresUnitStickerCheck: false,
    };
  }

  if (SECOND_HAND_PATTERN.test(text) || cat.includes("refurbished")) {
    return {
      itemClass: "SECOND_HAND",
      label: "Second-Hand · SH-Tracked",
      checkRule: "Tracked in Second-Hand Cycle registry (SH code) — verify physical tag & buyer handover.",
      requiresFloorStockHold: false,
      requiresUnitStickerCheck: false,
    };
  }

  // Non-bicycle catalog categories, SKU prefixes, or toy/petrol/scooter items never become BICYCLE.
  if (
    NON_BICYCLE_SKU_PREFIX.test(sku) ||
    (cat && NON_BICYCLE_CATEGORY_SET.has(cat)) ||
    NON_BICYCLE_VEHICLE_TOY_PATTERN.test(text)
  ) {
    return {
      itemClass: "SPARE_ACCESSORY",
      label: "Spare / Non-Bicycle · Qty Check",
      checkRule: "Quantity-checked accessory, spare, or non-bicycle item — not tracked as a serialized bicycle.",
      requiresFloorStockHold: true,
      requiresUnitStickerCheck: false,
    };
  }

  // Explicit bicycle catalog category (12..700C, E CYCLE, etc.) or bicycle SKU prefix confirms BICYCLE.
  if (
    BICYCLE_SKU_PREFIX.test(sku) ||
    (cat && BICYCLE_CATEGORY_PATTERN.test(cat))
  ) {
    return {
      itemClass: "BICYCLE",
      label: "Bicycle · Frame Sticker (U-xxxxxx)",
      checkRule: "Tracked bicycle — requires floor stock reservation, Ready-for-Sale build check & U-xxxxxx scan.",
      requiresFloorStockHold: true,
      requiresUnitStickerCheck: true,
    };
  }

  // Spares/accessories win over incidental words like "FOR BICYCLE" or "CYCLE MIRROR"
  // unless the line explicitly describes a bundled complete bicycle (e.g. "EMBC X1 27.5T WITH MUDGUARD").
  const looksBundledBike =
    BUNDLED_BIKE_ACCESSORY_PATTERN.test(text) &&
    /\b(29t|27\.5t|26t|24t|20t|16t|14t|12t|700c|29''|27\.5''|embc|rlbc|bicycle|e-?cycle)\b/i.test(text);

  if (SPARE_ACCESSORY_PATTERN.test(text) && !looksBundledBike) {
    return {
      itemClass: "SPARE_ACCESSORY",
      label: "Spare / Accessory · Qty Check",
      checkRule: "Quantity-checked accessory/spare — deducts catalog StockLevel if mapped; never invents stock.",
      requiresFloorStockHold: true,
      requiresUnitStickerCheck: false,
    };
  }

  if (BICYCLE_HINT_PATTERN.test(text) || /\bcycle\b/i.test(name)) {
    return {
      itemClass: "BICYCLE",
      label: "Bicycle · Frame Sticker (U-xxxxxx)",
      checkRule: "Tracked bicycle — requires floor stock reservation, Ready-for-Sale build check & U-xxxxxx scan.",
      requiresFloorStockHold: true,
      requiresUnitStickerCheck: true,
    };
  }

  // Unknown/uncategorized text with no bicycle cues must NOT pollute Outbound as a BICYCLE.
  return {
    itemClass: "SPARE_ACCESSORY",
    label: "Spare / Other · Qty Check",
    checkRule: "Non-bicycle or uncategorized item — excluded from bicycle frame tracking.",
    requiresFloorStockHold: true,
    requiresUnitStickerCheck: false,
  };
}

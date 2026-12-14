/**
 * Formats a concise "Brand Model Size SS/MS (Color)" title for 40×30 mm cycle stickers:
 * - Detects wheel size ("24T", "26T", "27.5T", "29T", "700C", etc.) from name, category, or SKU.
 * - Preserves/detects Single Speed ("SS") vs Multi Speed ("MS") right after the wheel size.
 * - Strips noisy brake, battery, packaging, and accessory specs.
 * - Normalizes descriptive marketing colors and Zoho abbreviations ("Aquatic", "Obsidian Blue",
 *   "BLK", "GRN", "YLW", "ORG", "WHT") down to clean base colors ("Blue", "Black", "Green", etc.).
 *
 * Examples:
 * - { brandName: "HERCULES", productName: "HSBC HERCULES_ROGUE FX_SS_24T_AQUATIC_DISC", sku: "C24SS-6859" }
 *   => "HERCULES Rogue FX 24T SS (Blue)"
 * - { brandName: "CULTSPORT", productName: "CULT RISE 26T MTB MS FS BLACK", sku: "C26MS-7584" }
 *   => "CULTSPORT Rise 26T MS (Black)"
 * - { brandName: "EMOTORAD", productName: "EMBC/X2 OBSIDIAN BLUE 7.65AH 27.5T SS W LIGHT&FULL MUDUARD", sku: "ECYC-9409" }
 *   => "EMOTORAD X2 27.5T SS (Blue)"
 */

const GENERIC_BRAND_SUFFIX_RE = /\s+(?:bicycles?|cycles?|bikes?|india|pvt\.?\s*ltd\.?)$/i;

const COLOR_TOKEN_SOURCE =
  "black|blk|white|wht|red|blue|blu|green|grn|yellow|ylw|orange|org|orng|organge|grey|gray|gry|gey|silver|slvr|gold|pink|purple|violet|maroon|brown|brn|beige|cyan|bronze|titanium|navy|teal|lime|crimson|aquatic|turquoise|peach|copper";

const COLOR_MODIFIER_SOURCE =
  "matte|matt|semi\\s+matt|gloss|glossy|metallic|neon|pearl|pearlized|obsidian|crimson|electric|royal|dark|light|ligh|midnight|forest|fiery|ice|desert|olive|space|jet|cherry|coral|aqua|aquatic|teal|mint|sand|satin|stealth|cosmos|cosmic|gunmetal|charcoal|lemon|sky|cobalt|navy|burnt|stark|lead|acid|chrome|sparle|sparkle|eclipse|inferno|bleed";

const EMBEDDED_COLOR_RE = new RegExp(
  `\\b((?:(?:${COLOR_MODIFIER_SOURCE})\\s+)?(?:${COLOR_TOKEN_SOURCE})(?:\\s*(?:[/&+]|and)\\s*(?:(?:${COLOR_MODIFIER_SOURCE})\\s+)?(?:${COLOR_TOKEN_SOURCE}))?)\\b`,
  "i"
);

const BASE_COLOR_MAP: Array<[RegExp, string]> = [
  [/\b(?:black|blk|ebony|onyx|jet|stealth|eclipse)\b/i, "Black"],
  [/\b(?:blue|blu|navy|cobalt|indigo|azure|sky|cyan|teal|aqua|aquatic|turquoise|sapphire)\b/i, "Blue"],
  [/\b(?:red|crimson|scarlet|cherry|ruby|burgundy|maroon|wine|coral|inferno)\b/i, "Red"],
  [/\b(?:yellow|ylw|lemon|mustard|amber|canary)\b/i, "Yellow"],
  [/\b(?:green|grn|olive|lime|mint|emerald|forest|sage|khaki)\b/i, "Green"],
  [/\b(?:white|wht|pearl|ivory|cream|snow)\b/i, "White"],
  [/\b(?:orange|org|orng|organge|tangerine|rust|copper|peach)\b/i, "Orange"],
  [/\b(?:grey|gray|gry|gey|charcoal|graphite|slate|gunmetal|ash|titanium|lead)\b/i, "Grey"],
  [/\b(?:silver|slvr|chrome|platinum)\b/i, "Silver"],
  [/\b(?:gold|golden|champagne)\b/i, "Gold"],
  [/\b(?:pink|rose|magenta|fuchsia)\b/i, "Pink"],
  [/\b(?:purple|violet|lavender|plum|lilac)\b/i, "Purple"],
  [/\b(?:brown|brn|bronze|tan|beige|sand|coffee|mocha)\b/i, "Brown"],
];

/**
 * Reduces any descriptive color phrase ("Crimson Red", "Matte Black / Red", "BLK/GRY", "Aquatic")
 * to a single clean base color word ("Red", "Black", "Blue", etc.).
 */
export function extractBaseColor(rawColor: string | null | undefined): string {
  if (!rawColor) return "";
  const trimmed = rawColor.trim();
  if (!trimmed) return "";

  const explicitPrimaryWords: Array<[RegExp, string]> = [
    [/\b(?:black|blk)\b/i, "Black"],
    [/\b(?:blue|blu)\b/i, "Blue"],
    [/\bred\b/i, "Red"],
    [/\b(?:yellow|ylw)\b/i, "Yellow"],
    [/\b(?:green|grn)\b/i, "Green"],
    [/\b(?:white|wht)\b/i, "White"],
    [/\b(?:orange|org|orng|organge)\b/i, "Orange"],
    [/\b(?:grey|gray|gry|gey)\b/i, "Grey"],
    [/\b(?:silver|slvr)\b/i, "Silver"],
    [/\bgold\b/i, "Gold"],
    [/\bpink\b/i, "Pink"],
    [/\bpurple\b/i, "Purple"],
    [/\b(?:brown|brn)\b/i, "Brown"],
  ];

  const primarySegment = trimmed.split(/[/&+,]|\band\b/i)[0]?.trim() || trimmed;

  for (const [re, base] of explicitPrimaryWords) {
    if (re.test(primarySegment)) return base;
  }
  for (const [re, base] of BASE_COLOR_MAP) {
    if (re.test(primarySegment)) return base;
  }
  for (const [re, base] of explicitPrimaryWords) {
    if (re.test(trimmed)) return base;
  }
  for (const [re, base] of BASE_COLOR_MAP) {
    if (re.test(trimmed)) return base;
  }

  return "";
}

/**
 * Detects bicycle wheel size ("12T".."29T", "700C") from productName, categoryName, or SKU prefix.
 */
export function detectWheelSizeTag(input: {
  productName: string;
  sku?: string | null;
  categoryName?: string | null;
}): string {
  const formatSize = (rawNum: string, unit?: string): string => {
    const upper = rawNum.toUpperCase();
    if (upper === "700" || unit?.toUpperCase() === "C") return "700C";
    if (upper === "275") return "27.5T";
    if (["10", "12", "14", "16", "18", "20", "22", "24", "26", "27.5", "28", "29"].includes(upper)) {
      return `${upper}T`;
    }
    return "";
  };

  const sources = [
    (input.productName || "").replace(/_+/g, " "),
    (input.categoryName || "").trim(),
  ];

  for (const src of sources) {
    if (!src) continue;
    const cMatch = src.match(/\b(700)\s*C\b/i);
    if (cMatch) return "700C";
    const tMatch = src.match(/\b(10|12|14|16|18|20|22|24|26|27\.5|28|29)\s*(?:(?:T|INCH|IN)\b|["'′″]{1,2}(?=\s|$))/i);
    if (tMatch) return formatSize(tMatch[1]);
    const bareMatch = src.match(/\b(12|14|16|18|20|24|26|27\.5|28|29)\b(?=\s*(?:SS|MS|M\/S|S\/S|$))/i);
    if (bareMatch) return formatSize(bareMatch[1]);
  }

  // Fallback to SKU prefix (e.g. "C24MS-5069" -> "24T", "C275MS-8545" -> "27.5T", "700CMS-2035" -> "700C")
  const skuPrefix = ((input.sku || "").split("-")[0] || "").trim().toUpperCase();
  if (skuPrefix) {
    if (skuPrefix.includes("700C") || skuPrefix.startsWith("700")) return "700C";
    const m = skuPrefix.match(/^C?(275|10|12|14|16|18|20|22|24|26|28|29)(?:SS|MS)?$/);
    if (m) return formatSize(m[1]);
  }

  return "";
}

/**
 * Detects whether a bicycle is Single Speed ("SS") or Multi Speed ("MS")
 * from productName first, then categoryName / SKU prefix.
 */
export function detectSpeedTag(input: {
  productName: string;
  sku?: string | null;
  categoryName?: string | null;
}): "SS" | "MS" | "" {
  const normalizedName = (input.productName || "").replace(/_+/g, " ");

  // 1. Explicit Single Speed / Multi Speed tokens in product name
  const hasExplicitSS = /\b(?:S\/S|SS|SINGLE\s*-?\s*SPEED|LSSRF|NON-?GEAR)\b/i.test(normalizedName);
  const hasExplicitMS =
    /\b(?:M\/S|MS|MULTI\s*-?\s*SPEED|(?:6|7|8|9|10|11|12|14|16|18|21|24|27|30)\s*(?:S|SP|SPEEDS?)|W\/?\s*GEARS|WITH\s+GEARS|GEARED)\b/i.test(
      normalizedName
    );

  if (hasExplicitMS && !hasExplicitSS) return "MS";
  if (hasExplicitSS && !hasExplicitMS) return "SS";
  if (hasExplicitMS && hasExplicitSS) {
    // Whichever token appears first in productName wins
    const ssIdx = normalizedName.search(/\b(?:S\/S|SS|SINGLE\s*-?\s*SPEED|LSSRF)\b/i);
    const msIdx = normalizedName.search(/\b(?:M\/S|MS|MULTI\s*-?\s*SPEED|\d+\s*(?:S|SP|SPEEDS?))\b/i);
    return msIdx >= 0 && (ssIdx < 0 || msIdx < ssIdx) ? "MS" : "SS";
  }

  // 2. Fallback to Category name (e.g. "27.5 SS", "27.5MS", "700C MS", "24 SS")
  const cat = (input.categoryName || "").trim();
  if (cat) {
    if (/(?:^|\b|\d)MS(?:\b|$)/i.test(cat)) return "MS";
    if (/(?:^|\b|\d)SS(?:\b|$)/i.test(cat)) return "SS";
  }

  // 3. Fallback to SKU prefix (e.g. "C24SS-6859", "C275MS-8545", "700CMS-2035")
  const skuPrefix = ((input.sku || "").split("-")[0] || "").trim();
  if (skuPrefix) {
    if (/MS$/i.test(skuPrefix)) return "MS";
    if (/SS$/i.test(skuPrefix)) return "SS";
  }

  return "";
}

const KEEP_UPPER_TOKENS = new Set([
  "SS",
  "MS",
  "MTB",
  "BMX",
  "PRO",
  "MAX",
  "GT",
  "FX",
  "DX",
  "LX",
  "SX",
  "EX",
  "XT",
  "SL",
  "SLX",
  "EMX",
  "STX",
  "GL",
  "BCH",
  "II",
  "III",
  "IV",
]);

function smartCasePhrase(text: string): string {
  const trimmed = text.trim().replace(/\s+/g, " ");
  if (!trimmed) return "";
  const lettersOnly = trimmed.replace(/[^A-Za-z]/g, "");
  const isAllUpper = lettersOnly.length >= 4 && lettersOnly === lettersOnly.toUpperCase();
  if (!isAllUpper) return trimmed;

  return trimmed
    .split(" ")
    .map((word) => {
      const bare = word.replace(/[^A-Za-z0-9]/g, "");
      if (!bare) return word;
      if (/^[A-Z]{1,3}\d+[A-Z0-9]*$/.test(bare) || KEEP_UPPER_TOKENS.has(bare.toUpperCase())) {
        return word.toUpperCase();
      }
      return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
    })
    .join(" ");
}

function cleanBrand(brandName: string | null | undefined): string {
  if (!brandName) return "";
  const trimmed = brandName.trim();
  if (!trimmed || /^unbranded$/i.test(trimmed)) return "";
  return trimmed.replace(GENERIC_BRAND_SUFFIX_RE, "").trim();
}

export function formatCycleStickerTitle(input: {
  productName: string;
  brandName?: string | null;
  color?: string | null;
  sku?: string | null;
  categoryName?: string | null;
}): string {
  const rawName = (input.productName || "").trim();
  if (!rawName) return "Cycle";

  const brand = cleanBrand(input.brandName);
  const wheelSize = detectWheelSizeTag({
    productName: rawName,
    sku: input.sku,
    categoryName: input.categoryName,
  });
  const speedTag = detectSpeedTag({
    productName: rawName,
    sku: input.sku,
    categoryName: input.categoryName,
  });
  let rawColorSource = (input.color || "").trim();

  let working = rawName
    .replace(/_+/g, " ")
    .replace(/['"`]+$/g, "")
    .replace(/^complete\s+cycle\s+with\s+packaging\s*[-–—:]?\s*/i, "");

  // 1. Handle parentheticals: capture color if pure color, preserve model names like "(DETOUR)" or "(E-BIKE INTUITIVE)" if needed
  const preservedParentheticalModels: string[] = [];
  working = working.replace(/\(([^)]*)\)/g, (_full, inner: string) => {
    const cleanInner = inner.trim();
    if (!cleanInner) return " ";
    if (
      !rawColorSource &&
      EMBEDDED_COLOR_RE.test(cleanInner) &&
      !/\b(?:frame|fork|charger|mudguard|light|speed|disc|brake|gear|ah|inch|cm|\d+t)\b/i.test(cleanInner)
    ) {
      rawColorSource = cleanInner;
      return " ";
    }
    if (
      !/\b(?:frame|fork|charger|mudguard|light|speed|disc|brake|gear|ah|inch|cm|\d+t)\b/i.test(cleanInner) &&
      !/^\d+\s*(?:cm|mm|m|s|l|xl)$/i.test(cleanInner) &&
      cleanInner.length >= 3
    ) {
      preservedParentheticalModels.push(cleanInner);
    }
    return " ";
  });

  // 2. Clean Zoho short distributor/brand-code prefix like "EMBC/X2 ...", "HSBC HERCULES ...", "RLBC/..."
  working = working.replace(/^(?:EMBC|HSBC|RLBC)\s*\/?\s*/i, "");
  if (brand) {
    working = working.replace(/^[A-Z]{2,6}\/\s*/i, "");
  }
  working = working.replace(/\bBRAND\b/gi, " ");

  // 3. Strip trailing "W LIGHT...", "WITH CHARGER...", "W/ ..." accessory clauses
  working = working.replace(
    /\s+\b(?:w\/|with\b|w(?=\s+(?:light|full|mud|mudguard|muduard|carrier|basket|charger|front|rear|gears?)))\b.*$/i,
    " "
  );

  // 4. Strip embedded color phrases from the product name (and capture if DB color was empty)
  if (rawColorSource) {
    const escaped = rawColorSource.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    working = working.replace(new RegExp(`\\b${escaped}\\b`, "i"), " ");
  }
  // Up to 2 passes to catch trailing two-word unseparated color pairs like "YELLOW BLU", "ORANGE WHITE", "GRY BLACK"
  for (let pass = 0; pass < 2; pass++) {
    const embeddedMatch = working.match(EMBEDDED_COLOR_RE);
    if (!embeddedMatch?.[1]) break;
    if (!rawColorSource) {
      rawColorSource = embeddedMatch[1].trim();
    }
    working = working.replace(embeddedMatch[0], " ");
  }

  // 5. Strip wheel sizes, battery ratings, brakes, speeds (re-appended cleanly as SS/MS), packaging & generic bicycle nouns
  const stripSpecs = (str: string) =>
    str
      .replace(/\b\d{2,3}(?:\.\d)?\s*X\s*\d+(?:\.\d+)?[A-Z]?\b/gi, " ")
      .replace(/\b(?:700\s*C|\d{2,3}(?:\.\d)?\s*(?:T|INCH|IN|ER))\b/gi, " ")
      .replace(/\b(?:16|20|24|26|27\.5|28|29)\b(?=\s|$)/g, " ")
      .replace(/\b(?:12|14|16|18|20|24|26|27\.5|28|29)\s*(?:["'′″]{1,2})/g, " ")
      .replace(/\b\d+(?:\.\d+)?\s*(?:AH|WH|VOLT|V|W)\b/gi, " ")
      .replace(
        /\b(?:hydraulic\s+disc(?:\s+brakes?)?|mechanical\s+disc(?:\s+brakes?)?|dual\s+disc(?:\s+brakes?)?|disc\s+brakes?|v-?brakes?|power\s+brakes?|caliper\s+brakes?|disc|dd|fs|rf|ic|cs|fk|sus\s+fork|sus|rd\/fd)\b/gi,
        " "
      )
      .replace(
        /\b(?:\d+\s*-?\s*speeds?|\d+\s*sp|\d+s|single\s*-?\s*speed|multi\s*-?\s*speed|m\/s|s\/s|lssrf|ss|ms|geared|non-?gear)\b/gi,
        " "
      )
      .replace(
        /\b(?:electric\s+cycles?|electric\s+bicycles?|e-?\s*cycles?|e-?\s*bikes?|mountain\s+bikes?|road\s+bikes?|hybrid\s+bikes?|fatbikes?|mtb|atb|ftb|ibc|skd|ckd|kids?|gents?|ladies|bic|ec|bicycles?|cycles?)\b/gi,
        " "
      )
      .replace(/\b(?:semi\s+matt|matte|matt)\b/gi, " ")
      .replace(/\s+[-–—/|]+\s+/g, " ")
      .replace(/^[-–—/|\s,]+|[-–—/|\s,]+$/g, "")
      .replace(/\s+/g, " ")
      .trim();

  working = stripSpecs(working);

  // If primary text reduced to empty (e.g. "27.5 BICYCLE M/S (E-BIKE INTUITIVE)"), recover the parenthetical model name!
  if (!working && preservedParentheticalModels.length > 0) {
    working = stripSpecs(preservedParentheticalModels.join(" "));
  } else if (working && preservedParentheticalModels.length > 0 && working.length <= 4) {
    const extra = stripSpecs(preservedParentheticalModels.join(" "));
    if (extra) working = `${working} ${extra}`.trim();
  }

  if (!working) {
    working = rawName.replace(/_+/g, " ").replace(/\s+/g, " ").trim();
  }

  let brandAndModel = smartCasePhrase(working);

  // 6. Prepend clean Brand if not already at the start of brandAndModel
  if (brand) {
    const normBrand = brand.toLowerCase();
    const normModel = brandAndModel.toLowerCase();
    const firstBrandWord = normBrand.split(" ")[0];
    // Handle "CULT" prefix when brand is "CULTSPORT", or "RALIEGH"/"RALEIGH" spelling variance
    if (/^cult\s+/i.test(brandAndModel) && /^cultsport$/i.test(brand)) {
      brandAndModel = `${brand} ${brandAndModel.replace(/^cult\s+/i, "")}`.trim();
    } else if (/^ral(?:ei|ie)gh\s+/i.test(brandAndModel) && /^ral(?:ei|ie)gh$/i.test(brand)) {
      brandAndModel = `${brand} ${brandAndModel.replace(/^ral(?:ei|ie)gh\s+/i, "")}`.trim();
    } else if (
      !normModel.startsWith(normBrand) &&
      !(firstBrandWord.length >= 3 && normModel.startsWith(firstBrandWord + " "))
    ) {
      brandAndModel = `${brand} ${brandAndModel}`.trim();
    }
  }

  // 7. Append Wheel Size (e.g. "24T", "27.5T") and Speed ("SS"/"MS") after model name!
  if (wheelSize && !new RegExp(`\\b${wheelSize.replace(".", "\\.")}\\b`, "i").test(brandAndModel)) {
    brandAndModel = `${brandAndModel} ${wheelSize}`.trim();
  }
  if (speedTag && !new RegExp(`\\b${speedTag}\\b`, "i").test(brandAndModel)) {
    brandAndModel = `${brandAndModel} ${speedTag}`.trim();
  }

  // 8. Append clean base color only: "(Red)", "(Blue)", "(Black)", "(Yellow)", etc.
  const baseColor = extractBaseColor(rawColorSource);
  if (baseColor && !new RegExp(`\\b${baseColor}\\b`, "i").test(brandAndModel)) {
    return `${brandAndModel} (${baseColor})`;
  }

  return brandAndModel;
}

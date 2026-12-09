/**
 * Formats a concise "Brand Model (Color)" title for 40×30 mm cycle stickers:
 * - Strips noisy wheel-size, drivetrain, brake, battery, and accessory specs.
 * - Normalizes descriptive marketing colors ("Crimson Red", "Obsidian Blue",
 *   "Matte Black / Red", "Neon Yellow") down to clean base colors
 *   ("Red", "Blue", "Black", "Yellow", etc.).
 *
 * Examples:
 * - { brandName: "Trek Bicycle", productName: "Trek Marlin 5 Gen 3 29T Hydraulic Disc", color: "Crimson Red" }
 *   => "Trek Marlin 5 Gen 3 (Red)"
 * - { brandName: "EMotorad", productName: "EMotorad X1 Electric Cycle 27.5T (With Charger)", color: "Electric Blue" }
 *   => "EMotorad X1 (Blue)"
 * - { brandName: "EMotorad", productName: "EMBC/X2 OBSIDIAN BLUE 7.65AH 27.5T SS W LIGHT&FULL MUDUARD", color: null }
 *   => "EMotorad X2 (Blue)"
 */

const GENERIC_BRAND_SUFFIX_RE = /\s+(?:bicycles?|cycles?|bikes?|india|pvt\.?\s*ltd\.?)$/i;

const EMBEDDED_COLOR_RE =
  /\b((?:(?:matte|matt|gloss|glossy|metallic|neon|pearl|obsidian|crimson|electric|royal|dark|light|midnight|forest|fiery|ice|desert|olive|space|jet|cherry|coral|aqua|teal|mint|sand|satin|stealth|cosmos|cosmic|gunmetal|charcoal|lemon|sky|cobalt|navy)\s+)?(?:black|white|red|blue|green|yellow|orange|grey|gray|silver|gold|pink|purple|violet|maroon|brown|beige|cyan|bronze|titanium|navy|teal|lime|crimson)(?:\s*[/&+]\s*(?:(?:matte|matt|gloss|neon|dark|light)\s+)?(?:black|white|red|blue|green|yellow|orange|grey|gray|silver|gold|pink|purple|neon|lime|cyan))?)\b/i;

const BASE_COLOR_MAP: Array<[RegExp, string]> = [
  [/\b(?:black|ebony|onyx|jet|stealth)\b/i, "Black"],
  [/\b(?:blue|navy|cobalt|indigo|azure|sky|cyan|teal|aqua|turquoise|sapphire)\b/i, "Blue"],
  [/\b(?:red|crimson|scarlet|cherry|ruby|burgundy|maroon|wine|coral)\b/i, "Red"],
  [/\b(?:yellow|lemon|mustard|amber|canary)\b/i, "Yellow"],
  [/\b(?:green|olive|lime|mint|emerald|forest|sage|khaki)\b/i, "Green"],
  [/\b(?:white|pearl|ivory|cream|snow)\b/i, "White"],
  [/\b(?:orange|tangerine|rust|copper|peach)\b/i, "Orange"],
  [/\b(?:grey|gray|charcoal|graphite|slate|gunmetal|ash|titanium)\b/i, "Grey"],
  [/\b(?:silver|chrome|platinum)\b/i, "Silver"],
  [/\b(?:gold|golden|champagne)\b/i, "Gold"],
  [/\b(?:pink|rose|magenta|fuchsia)\b/i, "Pink"],
  [/\b(?:purple|violet|lavender|plum|lilac)\b/i, "Purple"],
  [/\b(?:brown|bronze|tan|beige|sand|coffee|mocha)\b/i, "Brown"],
];

/**
 * Reduces any descriptive color phrase ("Crimson Red", "Matte Black / Red", "Obsidian Blue")
 * to a single clean base color word ("Red", "Black", "Blue").
 */
export function extractBaseColor(rawColor: string | null | undefined): string {
  if (!rawColor) return "";
  const trimmed = rawColor.trim();
  if (!trimmed) return "";

  // Check tokens left-to-right so primary color wins on multi-tone strings like "Matte Black / Red",
  // while "Crimson Red" matches "Red" directly if an explicit primary base word is present first.
  const explicitPrimaryWords: Array<[RegExp, string]> = [
    [/\bblack\b/i, "Black"],
    [/\bblue\b/i, "Blue"],
    [/\bred\b/i, "Red"],
    [/\byellow\b/i, "Yellow"],
    [/\bgreen\b/i, "Green"],
    [/\bwhite\b/i, "White"],
    [/\borange\b/i, "Orange"],
    [/\b(?:grey|gray)\b/i, "Grey"],
    [/\bsilver\b/i, "Silver"],
    [/\bgold\b/i, "Gold"],
    [/\bpink\b/i, "Pink"],
    [/\bpurple\b/i, "Purple"],
    [/\bbrown\b/i, "Brown"],
  ];

  // Split by "/" or "&" or "+" so the primary half ("Matte Black" in "Matte Black / Red") is evaluated first
  const primarySegment = trimmed.split(/[/&+,]/)[0]?.trim() || trimmed;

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

const KEEP_UPPER_TOKENS = new Set([
  "MTB",
  "BMX",
  "PRO",
  "MAX",
  "GT",
  "DX",
  "LX",
  "SX",
  "EX",
  "XT",
  "SL",
  "SLX",
  "EMX",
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
}): string {
  const rawName = (input.productName || "").trim();
  if (!rawName) return "Cycle";

  const brand = cleanBrand(input.brandName);
  let rawColorSource = (input.color || "").trim();

  let working = rawName;

  // 1. Strip accessory / technical parentheticals like "(With Charger)", "(21 Speed)", "(Disc)"
  working = working.replace(/\(([^)]*)\)/g, (_full, inner: string) => {
    const cleanInner = inner.trim();
    if (
      !rawColorSource &&
      cleanInner &&
      EMBEDDED_COLOR_RE.test(cleanInner) &&
      !/\b(?:charger|mudguard|light|speed|disc|brake|gear|ah|inch|\d+t)\b/i.test(cleanInner)
    ) {
      rawColorSource = cleanInner;
    }
    return " ";
  });

  // 2. Clean Zoho short brand-code slash prefix like "EMBC/X2 ..." when a Brand exists
  if (brand) {
    working = working.replace(/^[A-Z]{2,6}\/\s*/i, "");
  }

  // 3. Strip trailing "W LIGHT...", "WITH CHARGER...", "W/ ..." accessory clauses
  working = working.replace(
    /\s+\b(?:w\/|with\b|w(?=\s+(?:light|full|mud|mudguard|muduard|carrier|basket|charger|front|rear)))\b.*$/i,
    " "
  );

  // 4. Strip embedded color phrases from the product name (and capture if DB color was empty)
  if (rawColorSource) {
    const escaped = rawColorSource.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    working = working.replace(new RegExp(`\\b${escaped}\\b`, "i"), " ");
  }
  const embeddedMatch = working.match(EMBEDDED_COLOR_RE);
  if (embeddedMatch?.[1]) {
    if (!rawColorSource) {
      rawColorSource = embeddedMatch[1].trim();
    }
    working = working.replace(embeddedMatch[0], " ");
  }

  // 5. Strip wheel sizes, battery ratings, brakes, speeds, and generic bicycle nouns
  working = working
    .replace(/\b\d{2,3}(?:\.\d)?\s*(?:T|INCH|IN|C|ER)\b/gi, " ")
    .replace(/\b(?:20|24|26|27\.5|28|29)\s*"/g, " ")
    .replace(/\b\d+(?:\.\d+)?\s*(?:AH|WH|VOLT|V|W)\b/gi, " ")
    .replace(
      /\b(?:hydraulic\s+disc(?:\s+brakes?)?|mechanical\s+disc(?:\s+brakes?)?|dual\s+disc(?:\s+brakes?)?|disc\s+brakes?|v-?brakes?|power\s+brakes?|caliper\s+brakes?|disc)\b/gi,
      " "
    )
    .replace(/\b(?:\d+\s*-?\s*speeds?|\d+s|single\s+speed|multi\s+speed|ss|ms|geared|non-?gear)\b/gi, " ")
    .replace(
      /\b(?:electric\s+cycles?|electric\s+bicycles?|e-?cycles?|e-?bikes?|mountain\s+bikes?|road\s+bikes?|hybrid\s+bikes?|mtb|atb|ftb|ibc|bicycles?|cycles?)\b/gi,
      " "
    )
    .replace(/\s+[-–—/|]+\s+/g, " ")
    .replace(/^[-–—/|\s,]+|[-–—/|\s,]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();

  if (!working) {
    working = rawName.replace(/\s+/g, " ").trim();
  }

  let brandAndModel = smartCasePhrase(working);

  // 6. Prepend clean Brand if not already at the start of brandAndModel
  if (brand) {
    const normBrand = brand.toLowerCase();
    const normModel = brandAndModel.toLowerCase();
    const firstBrandWord = normBrand.split(" ")[0];
    if (
      !normModel.startsWith(normBrand) &&
      !(firstBrandWord.length >= 3 && normModel.startsWith(firstBrandWord + " "))
    ) {
      brandAndModel = `${brand} ${brandAndModel}`.trim();
    }
  }

  // 7. Append clean base color only: "(Red)", "(Blue)", "(Black)", "(Yellow)"
  const baseColor = extractBaseColor(rawColorSource);
  if (baseColor && !new RegExp(`\\b${baseColor}\\b`, "i").test(brandAndModel)) {
    return `${brandAndModel} (${baseColor})`;
  }

  return brandAndModel;
}

/**
 * Pure, order-independent bicycle & product name parser shared across:
 *   - Invoice automatic matching (`match-products.ts`)
 *   - Typeahead product search (`/api/products/search`)
 *   - Client-side "Match to existing" query cleanup (`invoice-review-modal.tsx`)
 *
 * Designed specifically around real Indian supplier invoice strings vs Zoho catalog names, e.g.:
 *   - "DAUNTLESS21S29TYELLOW BLUE"  <->  "DAUNTLESS 29T MS YELLOW BLU"
 *   - "DAUNTLESS 27.5TRED /BLK MS"  <->  "DAUNTLESS 27.5T MS RED BLACK"
 *   - "DAUNTLESS 21S 27.5T SILVER BLACK'" <-> "DAUNTLESS 27.5T MS SLR BLK"
 */

export interface ProductFingerprint {
  /** Normalized model / part words (excluding wheel size, speed, colors, and generic filler). */
  modelTokens: string[];
  /** Canonical wheel size: "10".."29" | "27.5" | "700c" | null */
  wheelSize: string | null;
  /** Canonical drivetrain speed class: "ms" (multi-speed: 7S/21S/24S/27S/MS) | "ss" (single-speed) | null */
  speed: "ms" | "ss" | null;
  /** Canonical sorted color names (e.g. ["blue", "yellow"]). */
  colors: string[];
  /** Secondary spec tags when explicitly mentioned (e.g. ["disc", "fs", "ibc"]). */
  specs: string[];
  /** All normalized searchable tokens in display order. */
  allTokens: string[];
}

const CANONICAL_COLOR_MAP: Record<string, string> = {
  silver: "silver",
  slr: "silver",
  slv: "silver",
  black: "black",
  blk: "black",
  yellow: "yellow",
  ylw: "yellow",
  yel: "yellow",
  blue: "blue",
  blu: "blue",
  ble: "blue",
  navy: "blue",
  red: "red",
  crimson: "red",
  green: "green",
  grn: "green",
  neon: "green",
  olive: "green",
  white: "white",
  wht: "white",
  orange: "orange",
  org: "orange",
  orn: "orange",
  grey: "grey",
  gray: "grey",
  gry: "grey",
  gunmetal: "grey",
  pink: "pink",
  pnk: "pink",
  purple: "purple",
  prp: "purple",
  violet: "purple",
  brown: "brown",
  brn: "brown",
  maroon: "maroon",
  mrn: "maroon",
  gold: "gold",
  golden: "gold",
  gld: "gold",
};

const COLOR_SYNONYMS: Record<string, string[]> = {
  silver: ["silver", "slr", "slv"],
  black: ["black", "blk"],
  yellow: ["yellow", "ylw", "yel"],
  blue: ["blue", "blu", "ble"],
  red: ["red"],
  green: ["green", "grn"],
  white: ["white", "wht"],
  orange: ["orange", "org", "orn"],
  grey: ["grey", "gray", "gry"],
  pink: ["pink", "pnk"],
  purple: ["purple", "prp"],
  brown: ["brown", "brn"],
  maroon: ["maroon", "mrn"],
  gold: ["gold", "golden", "gld"],
};

const WHEEL_SIZES = new Set([
  "10",
  "12",
  "14",
  "16",
  "18",
  "20",
  "22",
  "24",
  "26",
  "27.5",
  "28",
  "29",
  "700c",
]);

const SPEC_MAP: Record<string, string> = {
  disc: "disc",
  dd: "disc",
  hydraulic: "disc",
  ibc: "ibc",
  fs: "fs",
  suspension: "fs",
  rigid: "rigid",
  alloy: "alloy",
};

const NOISE_WORDS = new Set([
  "cycle",
  "cycles",
  "bicycle",
  "bicycles",
  "bike",
  "bikes",
  "complete",
  "packaging",
  "package",
  "packed",
  "skd",
  "ckd",
  "semi",
  "knocked",
  "down",
  "carton",
  "inch",
  "inches",
  "matte",
  "matt",
  "gloss",
  "glossy",
  "with",
  "and",
  "for",
  "the",
]);

// Full color names safe to split even when concatenated directly onto model/size letters
// (e.g. "29TYELLOW", "SILVERBLACK"). Short 3-letter codes ("blu", "red", "org") are NOT split
// inside arbitrary English words so words like "COLORED" or "CYBORG" are never mangled.
const FULL_COLOR_SPLIT_RE =
  /(silver|black|yellow|blue|green|white|orange|grey|gray|purple|maroon|golden|matte|gloss)/gi;

/**
 * Pre-normalizes concatenated supplier strings BEFORE token splitting so `21S` and `29T`
 * never lose their trailing `S` / `T` to a 1-character length filter.
 */
function preSplitSupplierText(raw: string): string {
  let s = raw
    .toLowerCase()
    // Strip assembly percentage boilerplate like "50% SKD", "85% SKD", "100% CKD" before splitting digits
    .replace(/\b\d{1,3}\s*%\s*(?:skd|ckd)?\b/gi, " ")
    // Strip quotes/brackets/slashes into clean spaces, preserving decimal point in 27.5
    .replace(/['"`()[\]{},;:+%|]+/g, " ")
    .replace(/[/_\\-]+/g, " ");

  // 1. Protect 700c wheel size
  s = s.replace(/(^|[^0-9])700\s*c(?=$|[^a-z0-9])/gi, "$1 700c ");

  // 2. Protect 27.5 wheel size (with or without trailing T, even glued like "27.5TRED")
  s = s.replace(/(^|[^0-9])27\.5\s*t?(?=$|[^0-9])/gi, "$1 __w275__ ");

  // 3. Extract wheel sizes with trailing T even when glued ("29TYELLOW" -> " __w29__ YELLOW")
  s = s.replace(/(^|[^0-9.])(10|12|14|16|18|20|22|24|26|28|29)\s*t(?=$|[^a-z0-9]|[a-z])/gi, "$1 __w$2__ ");

  // 4. Split concatenated full color words BEFORE speed markers ("21SSILVERBLACK" -> "21s silver black")
  s = s.replace(FULL_COLOR_SPLIT_RE, " $1 ");

  // 5. Split concatenated 3-letter color pairs ("SLRBLK" -> " slr blk ", "YLWBLU" -> " ylw blu ")
  s = s.replace(
    /\b(slr|slv|blk|ylw|yel|blu|ble|grn|wht|org|orn|gry|red)(slr|slv|blk|ylw|yel|blu|ble|grn|wht|org|orn|gry|red)\b/gi,
    " $1 $2 "
  );

  // 6. Extract multi-speed / single-speed markers BEFORE generic digit-letter splitting!
  // Matches "21S", "DAUNTLESS21S29T", "21SSILVER", "7SPD", "24 SPEED", etc.
  s = s.replace(/(^|[a-z_\s])(6|7|8|9|10|11|12|18|21|24|27|30)\s*s(?:pd|peed)?(?=$|[^a-z])/gi, "$1 __ms__ ");
  s = s.replace(/\bmulti\s*speed\b/gi, " __ms__ ");
  s = s.replace(/(^|[\s_])1\s*s(?:pd|peed)?(?=$|[^a-z])/gi, "$1 __ss__ ");
  s = s.replace(/\bsingle\s*speed\b/gi, " __ss__ ");

  // 7. Split remaining letter<->digit boundaries (excluding protected __tokens__ and 700c)
  s = s
    .replace(/([a-z])(\d)/gi, (m, a, d, offset, str) => {
      // Keep __w29__ / __w275__ intact
      const before = str.slice(Math.max(0, offset - 3), offset + 1);
      if (before.endsWith("__w")) return m;
      return `${a} ${d}`;
    })
    .replace(/(\d)([a-z])/gi, (m, d, a, offset, str) => {
      if (a.toLowerCase() === "c" && str.slice(Math.max(0, offset - 2), offset + 1) === "700") {
        return m;
      }
      return `${d} ${a}`;
    });

  return s;
}

/**
 * Parse any product or invoice line name into a structured, order-independent fingerprint.
 */
export function parseProductFingerprint(
  text: string,
  ignoreBrandNames?: string[]
): ProductFingerprint {
  const pre = preSplitSupplierText(text);
  const rawParts = pre
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean);

  const brandIgnoreSet = new Set<string>();
  if (ignoreBrandNames) {
    for (const b of ignoreBrandNames) {
      for (const part of b.toLowerCase().split(/[^a-z0-9]+/)) {
        if (part.length >= 2) brandIgnoreSet.add(part);
      }
    }
  }

  let wheelSize: string | null = null;
  let speed: "ms" | "ss" | null = null;
  const colorSet = new Set<string>();
  const specSet = new Set<string>();
  const modelTokens: string[] = [];
  const allTokens: string[] = [];

  for (const tok of rawParts) {
    if (tok === "__ms__" || tok === "ms" || tok === "geared") {
      speed = "ms";
      allTokens.push("ms");
      continue;
    }
    if (tok === "__ss__" || tok === "ss") {
      if (!speed) speed = "ss";
      allTokens.push("ss");
      continue;
    }
    if (tok === "__w275__" || tok === "27.5") {
      if (!wheelSize) wheelSize = "27.5";
      allTokens.push("27.5");
      continue;
    }
    const wMatch = /^__w(\d+)__$/.exec(tok);
    if (wMatch) {
      if (!wheelSize) wheelSize = wMatch[1];
      allTokens.push(wMatch[1]);
      continue;
    }
    if (WHEEL_SIZES.has(tok)) {
      if (!wheelSize) wheelSize = tok;
      allTokens.push(tok);
      continue;
    }

    const canonicalColor = CANONICAL_COLOR_MAP[tok];
    if (canonicalColor) {
      colorSet.add(canonicalColor);
      allTokens.push(canonicalColor);
      continue;
    }

    const canonicalSpec = SPEC_MAP[tok];
    if (canonicalSpec) {
      specSet.add(canonicalSpec);
      allTokens.push(canonicalSpec);
      continue;
    }

    if (tok.length < 2) continue;
    if (NOISE_WORDS.has(tok)) continue;

    allTokens.push(tok);
    if (!brandIgnoreSet.has(tok)) {
      modelTokens.push(tok);
    }
  }

  // If stripping brand words left modelTokens empty (e.g. product literally named after brand),
  // keep non-brand-stripped tokens so modelTokens is never unnecessarily blank.
  if (modelTokens.length === 0) {
    for (const tok of allTokens) {
      if (
        tok !== wheelSize &&
        tok !== "ms" &&
        tok !== "ss" &&
        !CANONICAL_COLOR_MAP[tok] &&
        !SPEC_MAP[tok]
      ) {
        modelTokens.push(tok);
      }
    }
  }

  return {
    modelTokens,
    wheelSize,
    speed,
    colors: Array.from(colorSet).sort(),
    specs: Array.from(specSet).sort(),
    allTokens,
  };
}

/**
 * Clean human-readable search query for "Match to existing" (e.g.
 * "DAUNTLESS21S29TYELLOW BLUE" -> "DAUNTLESS 29 MS YELLOW BLUE").
 */
export function formatCleanProductQuery(rawName: string): string {
  const fp = parseProductFingerprint(rawName);
  const parts: string[] = [
    ...fp.modelTokens.map((t) => t.toUpperCase()),
    ...(fp.wheelSize ? [fp.wheelSize.toUpperCase()] : []),
    ...(fp.speed ? [fp.speed.toUpperCase()] : []),
    ...fp.colors.map((c) => c.toUpperCase()),
  ];
  const joined = parts.join(" ").trim();
  return joined.length >= 2 ? joined : rawName.trim().slice(0, 35);
}

/**
 * Expand a normalized token into all spelling variants used across Zoho / local catalog
 * so SQL `OR` queries find `"BLU"` / `"BLE"` when searching `"BLUE"`, and `"MS"` when searching `"21S"`.
 */
export function expandSearchTokenSynonyms(token: string): string[] {
  const lower = token.toLowerCase().trim();
  if (lower === "ms") return ["ms", "21s", "24s", "27s", "18s", "7s", "8s"];
  if (lower === "ss") return ["ss", "1s", "single"];
  const canonicalColor = CANONICAL_COLOR_MAP[lower];
  if (canonicalColor && COLOR_SYNONYMS[canonicalColor]) {
    return COLOR_SYNONYMS[canonicalColor];
  }
  return [lower];
}

/**
 * Deterministic similarity & exact-match scorer between an invoice line fingerprint and a
 * catalog product fingerprint.
 *
 * Returns:
 *   - `exact: true` ONLY when model tokens match AND wheelSize matches (not mismatched) AND
 *     speed matches (when both specify speed, or catalog SKU encodes MS/SS) AND colors match!
 *   - `score`: numeric ranking score used for per-line AI candidate selection and search results.
 */
export function effectiveCandidateSpeed(
  candFp: ProductFingerprint,
  candidateSku?: string | null
): "ms" | "ss" | null {
  // Product name speed ("MS" / "21S" / "SS") always takes priority over category SKU prefix
  // (e.g. Zoho item C275SS-5072 is named "DAUNTLESS 27.5T MS SLR BLK" -> truly Multi-Speed "ms").
  if (candFp.speed) return candFp.speed;
  const skuUpper = (candidateSku || "").toUpperCase();
  if (/^[A-Z0-9]*MS-/.test(skuUpper)) return "ms";
  if (/^[A-Z0-9]*SS-/.test(skuUpper)) return "ss";
  return null;
}

export function compareProductFingerprints(
  queryFp: ProductFingerprint,
  candFp: ProductFingerprint,
  options?: {
    candidateSku?: string;
    isVendorMatch?: boolean;
    /**
     * When true (default for supplier invoice matching, false for free-text user search),
     * a bicycle line with a wheelSize and NO speed/gear marker (no 21S/24S/7S/MS) is Single-Speed
     * and will never match a Multi-Speed ("ms") catalog product.
     */
    unlabeledBicycleIsSingleSpeed?: boolean;
  }
): { exact: boolean; score: number } {
  const skuUpper = (options?.candidateSku || "").toUpperCase();
  const candEffectiveSpeed = effectiveCandidateSpeed(candFp, skuUpper);

  let score = options?.isVendorMatch ? 10 : 0;

  // 1. Model word overlap (highest weight — model identity is non-negotiable)
  const qModels = queryFp.modelTokens;
  const cModelSet = new Set(candFp.modelTokens);
  let matchedModelCount = 0;
  for (const m of qModels) {
    if (cModelSet.has(m)) {
      matchedModelCount++;
      score += 32;
    } else {
      // Partial prefix match for concatenated/truncated model words >= 4 chars
      const partial = candFp.modelTokens.some(
        (cm) => (m.length >= 4 && cm.startsWith(m)) || (cm.length >= 4 && m.startsWith(cm))
      );
      if (partial) score += 14;
    }
  }

  if (qModels.length > 0 && matchedModelCount === 0 && score < 20) {
    return { exact: false, score: 0 };
  }

  const extraCandModels = candFp.modelTokens.filter((cm) => !qModels.includes(cm));
  score -= extraCandModels.length * 6;

  // 2. Wheel size check (hard penalty on mismatch: a 26T is NEVER a 29T!)
  let sizeExact = true;
  if (queryFp.wheelSize && candFp.wheelSize) {
    if (queryFp.wheelSize === candFp.wheelSize) {
      score += 20;
    } else {
      score -= 40;
      sizeExact = false;
    }
  } else if (queryFp.wheelSize !== candFp.wheelSize) {
    sizeExact = false;
  }

  // 3. Speed check (MS vs SS — hard penalty on mismatch: 21S/MS is NEVER Single Speed,
  //    and on supplier invoices an unlabeled bicycle without 21S/7S/MS is Single Speed, NEVER MS!)
  let speedExact = true;
  const inferSsForUnlabeledBike =
    Boolean(options?.unlabeledBicycleIsSingleSpeed) &&
    !queryFp.speed &&
    Boolean(queryFp.wheelSize);

  if (queryFp.speed && candEffectiveSpeed) {
    if (queryFp.speed === candEffectiveSpeed) {
      score += 16;
    } else {
      score -= 35;
      speedExact = false;
    }
  } else if (queryFp.speed && !candEffectiveSpeed) {
    // Query explicitly asked for 21S/MS or SS, candidate doesn't specify -> not guaranteed exact
    speedExact = false;
  } else if (inferSsForUnlabeledBike) {
    if (candEffectiveSpeed === "ms") {
      score -= 35;
      speedExact = false;
    } else if (candEffectiveSpeed === "ss") {
      score += 16;
    }
  }

  // 4. Color check
  let colorsExact = true;
  if (queryFp.colors.length > 0 || candFp.colors.length > 0) {
    const cColors = new Set(candFp.colors);
    let colorHits = 0;
    for (const col of queryFp.colors) {
      if (cColors.has(col)) {
        colorHits++;
        score += 10;
      } else {
        colorsExact = false;
        score -= 8;
      }
    }
    for (const col of candFp.colors) {
      if (!queryFp.colors.includes(col)) {
        colorsExact = false;
        score -= 6;
      }
    }
    if (colorHits === 0 && queryFp.colors.length > 0 && candFp.colors.length > 0) {
      score -= 12;
    }
  }

  // 5. Secondary specs (disc / fs / ibc) bonus
  let specsConflict = false;
  if (queryFp.specs.length > 0 && candFp.specs.length > 0) {
    for (const sp of queryFp.specs) {
      if (candFp.specs.includes(sp)) score += 5;
      else if ((sp === "disc" && candFp.specs.includes("ibc")) || (sp === "ibc" && candFp.specs.includes("disc"))) {
        specsConflict = true;
        score -= 20;
      }
    }
  }

  // Prefer modern category-prefixed SKUs ("C29MS-5082") slightly over legacy bare numeric SKUs ("5063")
  if (/^[A-Z]+[0-9A-Z]*-\d+$/.test(skuUpper)) {
    score += 3;
  }

  const allModelsMatch =
    qModels.length > 0 &&
    matchedModelCount === qModels.length &&
    extraCandModels.length === 0;

  // Require enough specificity for automatic deterministic confirmation
  const hasStrongBicycleSpec =
    Boolean(queryFp.wheelSize) || queryFp.colors.length > 0 || qModels.length >= 2;

  const exact =
    allModelsMatch &&
    hasStrongBicycleSpec &&
    sizeExact &&
    speedExact &&
    colorsExact &&
    !specsConflict;

  return { exact, score };
}

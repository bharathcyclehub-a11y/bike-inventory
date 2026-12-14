/**
 * SKU-scoped serial matching for Zoho/Zakya legacy serials (`9149-3`) vs
 * BCH OPS sticker serials (`C275SS-9149-3`).
 *
 * Matching across formats is ONLY permitted when the product SKU itself is known,
 * so a serial from one model (`9149-3`) can never accidentally match another (`C275SS-9150-3`).
 */

const SKU_NUMERIC_CORE_RE = /^([A-Z0-9.]+)-([0-9]+)$/i;
const SERIAL_SEQ_RE = /^([A-Z0-9._-]+)-([0-9]+)$/i;

export function extractSkuNumericCore(sku: string | null | undefined): {
  skuClean: string;
  prefix: string | null;
  core: string | null;
} {
  const skuClean = (sku ?? "").trim().toUpperCase();
  if (!skuClean) return { skuClean: "", prefix: null, core: null };
  const m = SKU_NUMERIC_CORE_RE.exec(skuClean);
  if (!m) return { skuClean, prefix: null, core: skuClean };
  return { skuClean, prefix: m[1], core: m[2] };
}

export function normalizeBarcodeInput(raw: string | null | undefined): string {
  let clean = (raw ?? "").trim();
  if (clean.toUpperCase().startsWith("UNIT:")) {
    clean = clean.slice(5).trim();
  }
  return clean.replace(/\s+/g, "").toUpperCase();
}

/**
 * Return exact + SKU-scoped alias lookup candidates for a billed/scanned serial code.
 * Example: (`"9149-3"`, `"C275SS-9149"`) -> `["9149-3", "C275SS-9149-3"]`.
 */
export function serialLookupCandidates(
  serialCode: string | null | undefined,
  productSku: string | null | undefined
): string[] {
  const clean = normalizeBarcodeInput(serialCode);
  if (!clean) return [];
  const out = new Set<string>([clean]);

  const { skuClean, core } = extractSkuNumericCore(productSku);
  if (!skuClean || !core) return Array.from(out);

  const m = SERIAL_SEQ_RE.exec(clean);
  if (!m) {
    // Handle hyphenless input matching `<SKU><SEQ>` or `<CORE><SEQ>`, e.g. C275SS91493 -> C275SS-9149-3
    const skuFlat = skuClean.replace(/[^A-Z0-9]/g, "");
    const cleanFlat = clean.replace(/[^A-Z0-9]/g, "");
    if (skuFlat && cleanFlat.startsWith(skuFlat) && cleanFlat.length > skuFlat.length) {
      const seq = cleanFlat.slice(skuFlat.length);
      if (/^[0-9]+$/.test(seq)) {
        out.add(`${skuClean}-${seq}`);
        out.add(`${core}-${seq}`);
      }
    }
    return Array.from(out);
  }
  const [, serialBase, seq] = m;

  // Legacy bare numeric format (`9149-3`) -> full SKU format (`C275SS-9149-3`)
  if (serialBase === core) {
    out.add(`${skuClean}-${seq}`);
  }
  // Full SKU format (`C275SS-9149-3`) -> legacy bare numeric format (`9149-3`)
  if (serialBase === skuClean) {
    out.add(`${core}-${seq}`);
  }

  return Array.from(out);
}

/**
 * Compare two serial codes for equality within a known product SKU context.
 */
export function serialsMatchForSku(
  a: string | null | undefined,
  b: string | null | undefined,
  productSku: string | null | undefined
): boolean {
  const cleanA = normalizeBarcodeInput(a);
  const cleanB = normalizeBarcodeInput(b);
  if (!cleanA || !cleanB) return false;
  if (cleanA === cleanB) return true;
  if (!productSku) return false;
  const candidatesA = new Set(serialLookupCandidates(cleanA, productSku));
  return candidatesA.has(cleanB);
}

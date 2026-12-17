import type { Prisma, PrismaClient } from "@prisma/client";
import { extractPublicQrToken } from "@/lib/barcode/qr-token";
import { serialLookupCandidates } from "@/lib/deliveries/serial-match";

type DbClient = PrismaClient | Prisma.TransactionClient;

const INVISIBLE_CHARS_RE = /[\u200B-\u200D\uFEFF\r\n\t]+/g;
const PREFIX_STRIP_RE = /^(?:UNIT\s*:|S\/?N\s*[:#-]?\s*|SERIAL(?:\s*NO\.?)?\s*[:#-]?\s*)/i;
const PADDED_SEQ_RE = /^([A-Z0-9._-]+)-0+([1-9][0-9]*)$/i;
const LEGACY_U_RE = /^U-?0*([1-9][0-9]*)$/i;
const BARE_NUMERIC_SERIAL_RE = /^([0-9]{3,7})-0*([1-9][0-9]*)$/;

export const PROMO_QR_REJECTION_MESSAGE =
  "That is the store promo QR code on the top-right of the sticker. Scan the bottom horizontal SN barcode (or type the SN code printed below it).";

export type ParsedBarcodeScan =
  | { kind: "EMPTY" }
  | { kind: "PROMO_QR"; raw: string; reason: string }
  | {
      kind: "CODE";
      raw: string;
      /** Cleaned uppercase serial candidate (spaces around hyphens collapsed). */
      normalizedCode: string;
      /** Trimmed raw string after prefix stripping (preserves internal spaces for frame numbers). */
      frameCandidate: string;
      /** Extracted `/p/<token>` opaque QR token if a customer/unit QR URL was scanned. */
      qrToken: string | null;
      /** Deterministic exact + legacy padded/U-code candidates (uppercase). */
      codeCandidates: string[];
      /** Populated when the input is a bare legacy numeric serial like `9158-6` or `7001-22`. */
      bareNumericCore: { core: string; seq: string } | null;
    };

function isStorePromoUrl(trimmed: string): boolean {
  if (!/^https?:\/\//i.test(trimmed) && !/^www\./i.test(trimmed)) return false;
  // Valid unit QR URLs carry `/p/<token>`
  if (extractPublicQrToken(trimmed)) return false;
  return true;
}

/**
 * Parses and normalizes any barcode / QR / frame input across old and current BCH stickers:
 * - Standard `{SKU}-{N}` (`ECYC-7001-22`, `C275SS-9158-6`, `10007-1`, `USED-7217-2`)
 * - Legacy zero-padded `{SKU}-{000N}` (`ECYC-7001-0022` <-> `ECYC-7001-22`)
 * - Legacy internal `U-XXXXXX` (`U-008919`, `U-8919`, `U8919`)
 * - Legacy Zoho/sticker bare numeric `{CORE}-{N}` (`9158-6` <-> `C275SS-9158-6`)
 * - Sticker prefixes (`UNIT:...`, `SN: ...`, `S/N: ...`)
 * - Opaque unit QR URLs (`https://bicyclecare.in/p/<token>`)
 * - Detects accidental scans of the top-right store promo QR (`https://bharathcyclehub.store`)
 */
export function parseScannedUnitInput(
  raw: string | null | undefined,
  knownSkus?: Iterable<string | null | undefined>
): ParsedBarcodeScan {
  const cleanedRaw = (raw ?? "").replace(INVISIBLE_CHARS_RE, " ").trim();
  if (!cleanedRaw) return { kind: "EMPTY" };

  if (isStorePromoUrl(cleanedRaw)) {
    return {
      kind: "PROMO_QR",
      raw: cleanedRaw,
      reason: PROMO_QR_REJECTION_MESSAGE,
    };
  }

  const qrToken = extractPublicQrToken(cleanedRaw);
  const withoutPrefix = cleanedRaw.replace(PREFIX_STRIP_RE, "").trim();
  if (!withoutPrefix && !qrToken) return { kind: "EMPTY" };

  // Re-check after stripping `UNIT:` in case a scanner prefixed a URL
  if (!qrToken && isStorePromoUrl(withoutPrefix)) {
    return {
      kind: "PROMO_QR",
      raw: cleanedRaw,
      reason: PROMO_QR_REJECTION_MESSAGE,
    };
  }

  const frameCandidate = withoutPrefix;
  const normalizedCode = withoutPrefix
    .replace(/\s*-\s*/g, "-")
    .replace(/\s+/g, "")
    .toUpperCase();

  const candidates = new Set<string>();
  if (normalizedCode && !qrToken) {
    candidates.add(normalizedCode);

    // 1. Legacy `U-XXXXXX` normalization (`U-8919` / `U8919` <-> `U-008919`)
    const uMatch = LEGACY_U_RE.exec(normalizedCode);
    if (uMatch) {
      const seq = uMatch[1];
      candidates.add(`U-${seq.padStart(6, "0")}`);
      candidates.add(`U-${seq}`);
    }

    // 2. Zero-padded <-> unpadded trailing sequence (`ECYC-7001-0022` <-> `ECYC-7001-22`)
    const padMatch = PADDED_SEQ_RE.exec(normalizedCode);
    if (padMatch) {
      const [, base, unpaddedSeq] = padMatch;
      if (base.toUpperCase() !== "U") {
        candidates.add(`${base.toUpperCase()}-${unpaddedSeq}`);
      }
    } else {
      const plainSeq = /^([A-Z0-9._-]+)-([1-9][0-9]{0,3})$/.exec(normalizedCode);
      if (plainSeq && plainSeq[1] !== "U") {
        candidates.add(`${plainSeq[1]}-${plainSeq[2].padStart(4, "0")}`);
      }
    }

    // 3. SKU-scoped candidates when target SKUs are already known (e.g. transfer or outward lines)
    if (knownSkus) {
      for (const sku of knownSkus) {
        if (!sku) continue;
        for (const cand of serialLookupCandidates(normalizedCode, sku)) {
          candidates.add(cand.toUpperCase());
        }
      }
    }
  }

  let bareNumericCore: { core: string; seq: string } | null = null;
  if (!qrToken && normalizedCode) {
    const bareMatch = BARE_NUMERIC_SERIAL_RE.exec(normalizedCode);
    if (bareMatch) {
      bareNumericCore = { core: bareMatch[1], seq: bareMatch[2] };
    }
  }

  return {
    kind: "CODE",
    raw: cleanedRaw,
    normalizedCode,
    frameCandidate,
    qrToken,
    codeCandidates: Array.from(candidates),
    bareNumericCore,
  };
}

export interface MatchableUnitIdentity {
  unitCode: string;
  frameNumber?: string | null;
  publicQrToken?: string | null;
  productSku?: string | null;
}

/**
 * Checks whether a scanned string matches a specific known `InventoryUnit`
 * (used by scan-to-start, scan-to-complete, Final QC completion, and Transfer Take-In).
 */
export function doesScanMatchUnit(
  rawScan: string | null | undefined,
  unit: MatchableUnitIdentity
): { matched: true } | { matched: false; isPromoQr: boolean; reason: string } {
  const parsed = parseScannedUnitInput(
    rawScan,
    unit.productSku ? [unit.productSku] : undefined
  );
  if (parsed.kind === "EMPTY") {
    return {
      matched: false,
      isPromoQr: false,
      reason: `Scan or enter the barcode for ${unit.unitCode}.`,
    };
  }
  if (parsed.kind === "PROMO_QR") {
    return {
      matched: false,
      isPromoQr: true,
      reason: parsed.reason,
    };
  }

  if (parsed.qrToken && unit.publicQrToken && parsed.qrToken === unit.publicQrToken) {
    return { matched: true };
  }

  const targetUpper = unit.unitCode.trim().toUpperCase();
  if (parsed.codeCandidates.some((c) => c.toUpperCase() === targetUpper)) {
    return { matched: true };
  }

  // Also check if unit.unitCode itself was zero-padded while scan was unpadded (or vice versa)
  const unitParsed = parseScannedUnitInput(
    unit.unitCode,
    unit.productSku ? [unit.productSku] : undefined
  );
  if (
    unitParsed.kind === "CODE" &&
    unitParsed.codeCandidates.some((uc) => parsed.codeCandidates.includes(uc))
  ) {
    return { matched: true };
  }

  if (unit.frameNumber) {
    const frameTrim = unit.frameNumber.trim().toUpperCase();
    const frameCollapsed = frameTrim.replace(/\s+/g, "");
    if (
      frameTrim &&
      (parsed.frameCandidate.toUpperCase() === frameTrim ||
        parsed.normalizedCode === frameCollapsed)
    ) {
      return { matched: true };
    }
  }

  return {
    matched: false,
    isPromoQr: false,
    reason: `Scanned "${parsed.normalizedCode || parsed.raw}" does not match ${unit.unitCode}. Scan the exact SN barcode on ${unit.unitCode}.`,
  };
}

export type ResolvedUnitScanResult<T> =
  | { ok: true; unit: T; matchedVia: "QR_TOKEN" | "DIRECT" | "LEGACY_NUMERIC_CORE"; parsed: Extract<ParsedBarcodeScan, { kind: "CODE" }> }
  | {
      ok: false;
      code: "EMPTY" | "PROMO_QR" | "AMBIGUOUS_LEGACY_BARCODE" | "NOT_FOUND";
      httpStatus: 400 | 404 | 409;
      reason: string;
      cleanedCode: string;
    };

/**
 * Resolves any scanned barcode / QR / frame number / legacy code to a single `InventoryUnit`
 * directly against the database (never relying on truncated or cached client-side lists).
 *
 * When a bare legacy numeric code (e.g. `9158-6` without SKU prefix `C275SS-`) does not exist
 * verbatim as `9158-6`, falls back to products whose SKU ends with `-9158` ONLY if that resolves
 * unambiguously to a single unit; refuses with 409 if multiple models match.
 */
export async function resolveInventoryUnitByScan<
  TArgs extends Omit<Prisma.InventoryUnitFindFirstArgs, "where">,
>(
  db: DbClient,
  rawScan: string | null | undefined,
  queryArgs: TArgs,
  opts?: {
    knownSkus?: Iterable<string | null | undefined>;
    preferWarehouseId?: string | null;
  }
): Promise<ResolvedUnitScanResult<Prisma.InventoryUnitGetPayload<TArgs>>> {
  const parsed = parseScannedUnitInput(rawScan, opts?.knownSkus);

  if (parsed.kind === "EMPTY") {
    return {
      ok: false,
      code: "EMPTY",
      httpStatus: 400,
      reason: "Scan or enter a bicycle barcode.",
      cleanedCode: "",
    };
  }

  if (parsed.kind === "PROMO_QR") {
    return {
      ok: false,
      code: "PROMO_QR",
      httpStatus: 400,
      reason: parsed.reason,
      cleanedCode: parsed.raw,
    };
  }

  // 1. Opaque `/p/<token>` unit QR lookup
  if (parsed.qrToken) {
    const byQr = await db.inventoryUnit.findFirst({
      ...(queryArgs as Prisma.InventoryUnitFindFirstArgs),
      where: { publicQrToken: parsed.qrToken },
    });
    if (byQr) {
      return {
        ok: true,
        unit: byQr as Prisma.InventoryUnitGetPayload<TArgs>,
        matchedVia: "QR_TOKEN",
        parsed,
      };
    }
    return {
      ok: false,
      code: "NOT_FOUND",
      httpStatus: 404,
      reason: "Scanned QR code is not linked to any bicycle in Inventory. Scan the bottom horizontal SN barcode instead.",
      cleanedCode: parsed.raw,
    };
  }

  // 2. Direct `unitCode` (exact + zero-padded/U-code candidates) OR `frameNumber`
  const orClauses: Prisma.InventoryUnitWhereInput[] = [
    ...parsed.codeCandidates.map((code) => ({
      unitCode: { equals: code, mode: "insensitive" as const },
    })),
    { frameNumber: { equals: parsed.frameCandidate, mode: "insensitive" as const } },
  ];
  if (parsed.normalizedCode !== parsed.frameCandidate.toUpperCase()) {
    orClauses.push({
      frameNumber: { equals: parsed.normalizedCode, mode: "insensitive" as const },
    });
  }

  const directMatches = (await db.inventoryUnit.findMany({
    ...(queryArgs as Prisma.InventoryUnitFindManyArgs),
    where: { OR: orClauses },
    take: 5,
  })) as unknown as Array<Prisma.InventoryUnitGetPayload<TArgs> & { unitCode?: string; warehouseId?: string }>;

  if (directMatches.length > 0) {
    // Prefer exact normalized unitCode match first, then preferred warehouse if multiple frame matches exist
    const exactCodeHit = directMatches.find(
      (u) => typeof u.unitCode === "string" && u.unitCode.toUpperCase() === parsed.normalizedCode
    );
    const preferredWhHit =
      opts?.preferWarehouseId
        ? directMatches.find((u) => u.warehouseId === opts.preferWarehouseId)
        : undefined;
    const chosen = exactCodeHit ?? preferredWhHit ?? directMatches[0];
    return {
      ok: true,
      unit: chosen,
      matchedVia: "DIRECT",
      parsed,
    };
  }

  // 3. Unambiguous bare numeric legacy serial fallback (`9158-6` -> `C275SS-9158-6`)
  if (parsed.bareNumericCore) {
    const { core, seq } = parsed.bareNumericCore;
    const matchingProducts = await db.product.findMany({
      where: {
        OR: [
          { sku: { endsWith: `-${core}`, mode: "insensitive" } },
          { sku: { equals: core, mode: "insensitive" } },
        ],
      },
      select: { id: true, sku: true },
      take: 10,
    });

    if (matchingProducts.length > 0) {
      const legacyCodeCandidates = matchingProducts.flatMap((p) => [
        `${p.sku}-${seq}`,
        `${p.sku}-${seq.padStart(4, "0")}`,
      ]);
      const legacyUnits = (await db.inventoryUnit.findMany({
        ...(queryArgs as Prisma.InventoryUnitFindManyArgs),
        where: {
          productId: { in: matchingProducts.map((p) => p.id) },
          OR: legacyCodeCandidates.map((code) => ({
            unitCode: { equals: code, mode: "insensitive" as const },
          })),
        },
        take: 5,
      })) as unknown as Array<Prisma.InventoryUnitGetPayload<TArgs> & { unitCode?: string; warehouseId?: string }>;

      if (legacyUnits.length === 1) {
        return {
          ok: true,
          unit: legacyUnits[0],
          matchedVia: "LEGACY_NUMERIC_CORE",
          parsed,
        };
      }

      if (legacyUnits.length > 1) {
        const scoped =
          opts?.preferWarehouseId
            ? legacyUnits.filter((u) => u.warehouseId === opts.preferWarehouseId)
            : [];
        if (scoped.length === 1) {
          return {
            ok: true,
            unit: scoped[0],
            matchedVia: "LEGACY_NUMERIC_CORE",
            parsed,
          };
        }
        const codes = legacyUnits
          .map((u) => u.unitCode)
          .filter(Boolean)
          .join(", ");
        return {
          ok: false,
          code: "AMBIGUOUS_LEGACY_BARCODE",
          httpStatus: 409,
          reason: `Short barcode "${parsed.normalizedCode}" matches multiple bicycles (${codes}). Scan or enter the full SN code (e.g. ${legacyUnits[0]?.unitCode ?? parsed.normalizedCode}).`,
          cleanedCode: parsed.normalizedCode,
        };
      }
    }
  }

  return {
    ok: false,
    code: "NOT_FOUND",
    httpStatus: 404,
    reason: `Barcode "${parsed.normalizedCode}" was not found in Inventory. Check the SN sticker or receive/induct the bicycle in Inward or Temp Stock first.`,
    cleanedCode: parsed.normalizedCode,
  };
}

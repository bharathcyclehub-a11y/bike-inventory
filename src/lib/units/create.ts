import { allocateProductSerialCodes } from "@/lib/inward/serials";
import { createLogger } from "@/lib/logger";
import type { Tx } from "./constants";
import { syncBinStock } from "./bin-stock";

const log = createLogger("units:createUnits");

/** Rows per INSERT. ~12 columns each, so a chunk stays far below Postgres's 65,535 parameters. */
const INSERT_CHUNK = 1000;

export interface CreateUnitsInput {
  productId: string;
  warehouseId: string;
  qty: number;
  /** Built already (an audit counted it assembled). Default: unassembled, as every inward (P4). */
  assembled?: boolean;
  /** Pre-generated awaiting truck arrival (0 stock until received). */
  expected?: boolean;
  /** Explicit pre-allocated Zoho serials (`{CAT}-{SKU}-{N}`), if already minted. */
  serialNumbers?: string[];
  /** Put straight into this bin. A non-assemblable bin stamps the units (P6b). */
  binId?: string | null;
  inboundShipmentId?: string | null;
  inboundLineItemId?: string | null;
  /** The INWARD ledger row that created them, so a cleanup can retire exactly these (P4). */
  sourceTransactionId?: string | null;
  /** Verified physical inward timestamp for FIFO age; null displays "Age Unknown". */
  receivedAt?: Date | null;
}

/**
 * Create one unit per physical item using Zoho-aligned `{CAT}-{SKU}-{N}` serial codes
 * (e.g. `C20-2282-1`, `C20-2282-2`, …). Legacy `U-XXXXXX` codes are retired.
 *
 * Returns the new ids in code order.
 */
export async function createUnits(tx: Tx, input: CreateUnitsInput): Promise<string[]> {
  if (input.qty <= 0) return [];

  let binNonAssemblable = false;
  if (input.binId && !input.expected) {
    const bin = await tx.bin.findUnique({
      where: { id: input.binId },
      select: { id: true, code: true, warehouseId: true, nonAssemblable: true, isActive: true },
    });
    if (!bin || !bin.isActive) throw new Error("That bin does not exist or is not active — pick another.");
    if (bin.warehouseId !== input.warehouseId) {
      throw new Error(`Bin ${bin.code} is not in the warehouse these items are going into.`);
    }
    binNonAssemblable = bin.nonAssemblable;
  }

  const started = Date.now();
  const now = new Date();
  const codes =
    input.serialNumbers && input.serialNumbers.length === input.qty
      ? input.serialNumbers
      : await allocateProductSerialCodes(tx, input.productId, input.qty);

  const status = input.expected
    ? ("EXPECTED" as const)
    : input.assembled
      ? ("ASSEMBLED" as const)
      : input.binId
        ? ("PUT_AWAY" as const)
        : ("RECEIVED" as const);

  const resolvedReceivedAt = input.expected
    ? null
    : input.receivedAt !== undefined
      ? input.receivedAt
      : input.inboundShipmentId || input.sourceTransactionId
        ? now
        : null;

  const rows = codes.map((unitCode) => ({
    unitCode,
    productId: input.productId,
    warehouseId: input.warehouseId,
    binId: input.expected ? null : (input.binId ?? null),
    status,
    assembledAt: !input.expected && input.assembled ? now : null,
    receivedAt: resolvedReceivedAt,
    nonAssemblable: input.expected ? false : binNonAssemblable,
    inboundShipmentId: input.inboundShipmentId ?? null,
    inboundLineItemId: input.inboundLineItemId ?? null,
    sourceTransactionId: input.sourceTransactionId ?? null,
  }));

  const idByCode = new Map<string, string>();
  for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
    const created = await tx.inventoryUnit.createManyAndReturn({
      data: rows.slice(i, i + INSERT_CHUNK),
      select: { id: true, unitCode: true },
    });
    for (const u of created) idByCode.set(u.unitCode, u.id);
  }

  const ids = codes.map((code) => idByCode.get(code)).filter((id): id is string => id !== undefined);
  if (ids.length !== codes.length) {
    log.error("units created do not match the codes allocated", {
      productId: input.productId,
      allocated: codes.length,
      returned: idByCode.size,
    });
    throw new Error("Creating the serial barcodes failed — nothing was saved. Try again.");
  }
  log.debug("units inserted", { productId: input.productId, count: codes.length, status, ms: Date.now() - started });

  if (input.binId && !input.expected) await syncBinStock(tx, [input.binId]);

  log.info("units created", {
    productId: input.productId,
    warehouseId: input.warehouseId,
    binId: input.binId ?? null,
    qty: input.qty,
    status,
    first: codes[0],
    last: codes[codes.length - 1],
  });
  return ids;
}

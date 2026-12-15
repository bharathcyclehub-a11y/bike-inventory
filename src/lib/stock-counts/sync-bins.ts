import { prisma } from "@/lib/db";
import { getBinQtyMap } from "@/lib/units/bin-qty";
import { productIdsForBinRules } from "@/lib/bins/rule-products";
import {
  loadDetailedWarehouseBinRules,
  summarizeBinRules,
} from "@/lib/bins/audit-rule-check";

/**
 * Ensures any active customer-visible Display Bin (`isDisplayBin: true`) in an open
 * multi-bin warehouse stock audit is included cleanly as a scannable `StockCountBin`
 * along with its expected `StockCountItem` lines.
 */
export async function syncMissingDisplayBinsForAudit(
  stockCountId: string,
  warehouseId: string
): Promise<number> {
  const existingBins = await prisma.stockCountBin.findMany({
    where: { stockCountId },
    select: { binId: true },
  });
  // Only applies to multi-bin warehouse audits (single-bin audits intentionally scope 1 bin)
  if (existingBins.length === 0) return 0;

  const existingIds = new Set(existingBins.map((b) => b.binId));
  const missingDisplayBins = await prisma.bin.findMany({
    where: {
      warehouseId,
      isActive: true,
      isDisplayBin: true,
      id: { notIn: [...existingIds] },
    },
    select: { id: true, code: true, name: true, nonAssemblable: true },
    orderBy: { code: "asc" },
  });

  if (missingDisplayBins.length === 0) return 0;

  const warehouseRules = await loadDetailedWarehouseBinRules(prisma, warehouseId);
  const binRows: Array<{ stockCountId: string; binId: string; ruleSummary: string }> = [];
  const itemRows: Array<{ stockCountId: string; binId: string; productId: string; systemQty: number }> = [];

  for (const b of missingDisplayBins) {
    const ruleSummary = summarizeBinRules(warehouseRules, b.id, b.nonAssemblable);
    binRows.push({ stockCountId, binId: b.id, ruleSummary });

    const [binQtyMap, ruleProdIds] = await Promise.all([
      getBinQtyMap(b.id),
      productIdsForBinRules(b.id),
    ]);

    const directProductRuleIds = warehouseRules
      .filter((r) => r.binId === b.id && r.productId)
      .map((r) => r.productId!);
    const stockedProdIds = [...binQtyMap.entries()]
      .filter(([, q]) => q > 0)
      .map(([pid]) => pid);
    const candidateIds = [...new Set([...ruleProdIds, ...directProductRuleIds, ...stockedProdIds])];

    if (candidateIds.length > 0) {
      const validProducts = await prisma.product.findMany({
        where: { id: { in: candidateIds }, status: "ACTIVE" },
        select: { id: true },
      });
      for (const p of validProducts) {
        itemRows.push({
          stockCountId,
          binId: b.id,
          productId: p.id,
          systemQty: binQtyMap.get(p.id) ?? 0,
        });
      }
    }
  }

  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`sync-display-bins:${stockCountId}`}))`;
    const already = await tx.stockCountBin.findMany({
      where: { stockCountId, binId: { in: binRows.map((r) => r.binId) } },
      select: { binId: true },
    });
    const skipBinIds = new Set(already.map((a) => a.binId));
    const binsToInsert = binRows.filter((r) => !skipBinIds.has(r.binId));
    if (binsToInsert.length === 0) return;

    await tx.stockCountBin.createMany({ data: binsToInsert, skipDuplicates: true });

    const itemsToInsert = itemRows.filter((i) => !skipBinIds.has(i.binId));
    if (itemsToInsert.length > 0) {
      await tx.stockCountItem.createMany({ data: itemsToInsert, skipDuplicates: true });
    }
  });

  return binRows.length;
}

/** Batch helper for open audits in a set of warehouses. */
export async function syncMissingDisplayBinsForOpenWarehouseAudits(
  audits: Array<{ id: string; warehouseId: string | null; status: string; isMultiBin: boolean }>
): Promise<boolean> {
  const open = audits.filter(
    (a) =>
      a.isMultiBin &&
      a.warehouseId &&
      (a.status === "PENDING" || a.status === "IN_PROGRESS" || a.status === "REJECTED")
  );
  if (open.length === 0) return false;
  let addedAny = false;
  for (const sc of open) {
    const count = await syncMissingDisplayBinsForAudit(sc.id, sc.warehouseId!);
    if (count > 0) addedAny = true;
  }
  return addedAny;
}

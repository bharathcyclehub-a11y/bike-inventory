import type { Prisma } from "@prisma/client";

/**
 * Resolves the explicitly configured Assembly Bin for a warehouse.
 * Never auto-creates or guesses a bin by code; throws 409-friendly error if missing.
 */
export async function requireWarehouseAssemblyBin(
  tx: Prisma.TransactionClient,
  warehouseId: string
) {
  const warehouse = await tx.warehouse.findUnique({
    where: { id: warehouseId },
    select: {
      id: true,
      name: true,
      assemblyBinId: true,
      assemblyBin: {
        select: {
          id: true,
          code: true,
          name: true,
          warehouseId: true,
          isActive: true,
          nonAssemblable: true,
        },
      },
    },
  });

  if (!warehouse) {
    throw new Error("Warehouse not found");
  }

  if (!warehouse.assemblyBinId || !warehouse.assemblyBin) {
    throw new Error(
      `Assembly Bin is not configured for ${warehouse.name}. Configure it in Stores & Warehouses first.`
    );
  }

  if (!warehouse.assemblyBin.isActive) {
    throw new Error(
      `Configured Assembly Bin (${warehouse.assemblyBin.code}) for ${warehouse.name} is inactive.`
    );
  }

  if (warehouse.assemblyBin.warehouseId !== warehouseId) {
    throw new Error(
      `Configured Assembly Bin (${warehouse.assemblyBin.code}) does not belong to ${warehouse.name}.`
    );
  }

  if (warehouse.assemblyBin.nonAssemblable) {
    throw new Error(
      `Configured Assembly Bin (${warehouse.assemblyBin.code}) cannot be marked non-assemblable.`
    );
  }

  return warehouse.assemblyBin;
}

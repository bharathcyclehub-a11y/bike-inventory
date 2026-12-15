-- Team members can be assigned to MANY stores and MANY warehouses.
-- Replaces the single User.storeId / User.warehouseId columns with join tables
-- (UserStore / UserWarehouse), backfilled from the old columns before they are dropped.

-- CreateTable
CREATE TABLE "UserStore" (
    "userId" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,

    CONSTRAINT "UserStore_pkey" PRIMARY KEY ("userId", "storeId")
);

-- CreateTable
CREATE TABLE "UserWarehouse" (
    "userId" TEXT NOT NULL,
    "warehouseId" TEXT NOT NULL,

    CONSTRAINT "UserWarehouse_pkey" PRIMARY KEY ("userId", "warehouseId")
);

-- CreateIndex
CREATE INDEX "UserStore_storeId_idx" ON "UserStore"("storeId");

-- CreateIndex
CREATE INDEX "UserWarehouse_warehouseId_idx" ON "UserWarehouse"("warehouseId");

-- AddForeignKey
ALTER TABLE "UserStore" ADD CONSTRAINT "UserStore_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserStore" ADD CONSTRAINT "UserStore_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "Store"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserWarehouse" ADD CONSTRAINT "UserWarehouse_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserWarehouse" ADD CONSTRAINT "UserWarehouse_warehouseId_fkey" FOREIGN KEY ("warehouseId") REFERENCES "Warehouse"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Backfill: existing single store assignment.
INSERT INTO "UserStore" ("userId", "storeId")
SELECT "id", "storeId" FROM "User" WHERE "storeId" IS NOT NULL
ON CONFLICT DO NOTHING;

-- Backfill: a warehouse-only assignment also gains its parent store (the old
-- rbac COALESCE derived the store from the warehouse in exactly this case).
INSERT INTO "UserStore" ("userId", "storeId")
SELECT u."id", w."storeId"
FROM "User" u
JOIN "Warehouse" w ON w."id" = u."warehouseId"
WHERE u."warehouseId" IS NOT NULL
ON CONFLICT DO NOTHING;

-- Backfill: existing single warehouse assignment.
INSERT INTO "UserWarehouse" ("userId", "warehouseId")
SELECT "id", "warehouseId" FROM "User" WHERE "warehouseId" IS NOT NULL
ON CONFLICT DO NOTHING;

-- Drop the old single-assignment columns (their FKs/indexes go with them).
ALTER TABLE "User" DROP COLUMN "storeId";
ALTER TABLE "User" DROP COLUMN "warehouseId";

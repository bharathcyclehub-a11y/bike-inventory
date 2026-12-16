-- Persist exact minted InventoryUnit IDs on TempStockEntry approval
ALTER TABLE "temp_stock_entries"
ADD COLUMN IF NOT EXISTS "approved_unit_ids" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

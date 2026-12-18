-- Additive migration for Spares & Accessories Batch/Serial Tracking & Temp Stock Reconciliation
ALTER TABLE "Product"
  ADD COLUMN IF NOT EXISTS "tracking_mode" TEXT NOT NULL DEFAULT 'INHERIT',
  ADD COLUMN IF NOT EXISTS "tracking_updated_at" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "tracking_updated_by_id" TEXT;

ALTER TABLE "InventoryTransaction"
  ADD COLUMN IF NOT EXISTS "tracking_mode" TEXT,
  ADD COLUMN IF NOT EXISTS "batch_lot_id" TEXT,
  ADD COLUMN IF NOT EXISTS "dedup_key" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "InventoryTransaction_dedup_key_key" ON "InventoryTransaction"("dedup_key");

ALTER TABLE "StockCountItem"
  ADD COLUMN IF NOT EXISTS "counted_by_id" TEXT,
  ADD COLUMN IF NOT EXISTS "counted_by_name" TEXT,
  ADD COLUMN IF NOT EXISTS "batch_lot_id" TEXT,
  ADD COLUMN IF NOT EXISTS "batch_code" TEXT,
  ADD COLUMN IF NOT EXISTS "tracking_mode" TEXT;

CREATE TABLE IF NOT EXISTS "batch_lots" (
  "id" TEXT NOT NULL,
  "batch_code" TEXT NOT NULL,
  "product_id" TEXT NOT NULL,
  "warehouse_id" TEXT NOT NULL,
  "vendor_batch_no" TEXT,
  "inbound_shipment_id" TEXT,
  "initial_qty" INTEGER NOT NULL,
  "remaining_qty" INTEGER NOT NULL,
  "unit_cost" DOUBLE PRECISION,
  "source_type" TEXT NOT NULL DEFAULT 'INWARD',
  "notes" TEXT,
  "created_by_id" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "batch_lots_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "batch_lots_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "batch_lots_batch_code_key" ON "batch_lots"("batch_code");
CREATE INDEX IF NOT EXISTS "batch_lots_product_id_warehouse_id_idx" ON "batch_lots"("product_id", "warehouse_id");
CREATE INDEX IF NOT EXISTS "batch_lots_warehouse_id_remaining_qty_idx" ON "batch_lots"("warehouse_id", "remaining_qty");

CREATE TABLE IF NOT EXISTS "batch_lot_bin_stocks" (
  "id" TEXT NOT NULL,
  "batch_lot_id" TEXT NOT NULL,
  "bin_id" TEXT NOT NULL,
  "quantity" INTEGER NOT NULL DEFAULT 0,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "batch_lot_bin_stocks_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "batch_lot_bin_stocks_batch_lot_id_fkey" FOREIGN KEY ("batch_lot_id") REFERENCES "batch_lots"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "batch_lot_bin_stocks_batch_lot_id_bin_id_key" ON "batch_lot_bin_stocks"("batch_lot_id", "bin_id");
CREATE INDEX IF NOT EXISTS "batch_lot_bin_stocks_bin_id_idx" ON "batch_lot_bin_stocks"("bin_id");

CREATE TABLE IF NOT EXISTS "batch_movements" (
  "id" TEXT NOT NULL,
  "batch_lot_id" TEXT NOT NULL,
  "product_id" TEXT NOT NULL,
  "warehouse_id" TEXT NOT NULL,
  "bin_id" TEXT,
  "movement_type" TEXT NOT NULL,
  "qty_delta" INTEGER NOT NULL,
  "reference_type" TEXT,
  "reference_id" TEXT,
  "dedup_key" TEXT,
  "notes" TEXT,
  "actor_id" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "batch_movements_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "batch_movements_batch_lot_id_fkey" FOREIGN KEY ("batch_lot_id") REFERENCES "batch_lots"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "batch_movements_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "batch_movements_dedup_key_key" ON "batch_movements"("dedup_key");
CREATE INDEX IF NOT EXISTS "batch_movements_batch_lot_id_created_at_idx" ON "batch_movements"("batch_lot_id", "created_at");
CREATE INDEX IF NOT EXISTS "batch_movements_product_id_created_at_idx" ON "batch_movements"("product_id", "created_at");
CREATE INDEX IF NOT EXISTS "batch_movements_movement_type_created_at_idx" ON "batch_movements"("movement_type", "created_at");

CREATE TABLE IF NOT EXISTS "temp_stock_reconciliations" (
  "id" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "warehouse_code" TEXT NOT NULL DEFAULT 'BCHRETAILFLOOR',
  "status" TEXT NOT NULL DEFAULT 'DRAFT',
  "stock_count_id" TEXT,
  "total_skus" INTEGER NOT NULL DEFAULT 0,
  "total_temp_qty" INTEGER NOT NULL DEFAULT 0,
  "total_temp_value" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "total_counted_qty" INTEGER NOT NULL DEFAULT 0,
  "total_variance_qty" INTEGER NOT NULL DEFAULT 0,
  "created_by_id" TEXT,
  "approved_by_id" TEXT,
  "approved_at" TIMESTAMP(3),
  "notes" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "temp_stock_reconciliations_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "temp_stock_reconciliations_status_created_at_idx" ON "temp_stock_reconciliations"("status", "created_at");

CREATE TABLE IF NOT EXISTS "temp_stock_reconciliation_items" (
  "id" TEXT NOT NULL,
  "reconciliation_id" TEXT NOT NULL,
  "product_id" TEXT NOT NULL,
  "sku" TEXT NOT NULL,
  "product_name" TEXT NOT NULL,
  "source_transaction_id" TEXT,
  "source_created_at" TIMESTAMP(3),
  "temp_qty" INTEGER NOT NULL DEFAULT 10,
  "unit_cost" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "temp_value" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "subsequent_inward_qty" INTEGER NOT NULL DEFAULT 0,
  "subsequent_outward_qty" INTEGER NOT NULL DEFAULT 0,
  "expected_before_count" INTEGER NOT NULL DEFAULT 10,
  "physical_count_qty" INTEGER,
  "adjustment_delta" INTEGER,
  "tracking_mode" TEXT,
  "applied" BOOLEAN NOT NULL DEFAULT FALSE,
  "notes" TEXT,
  CONSTRAINT "temp_stock_reconciliation_items_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "temp_stock_reconciliation_items_reconciliation_id_fkey" FOREIGN KEY ("reconciliation_id") REFERENCES "temp_stock_reconciliations"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "temp_stock_reconciliation_items_reconciliation_id_idx" ON "temp_stock_reconciliation_items"("reconciliation_id");
CREATE INDEX IF NOT EXISTS "temp_stock_reconciliation_items_product_id_idx" ON "temp_stock_reconciliation_items"("product_id");

-- Additive migration: #10 Lost Sales Capture
CREATE TYPE "LostSaleOutcome" AS ENUM ('WALKED_OUT', 'PREBOOKED', 'TRANSFERRED', 'ALTERNATE_SOLD');

CREATE TABLE "lost_sales" (
  "id" TEXT NOT NULL,
  "store_id" TEXT,
  "warehouse_id" TEXT,
  "product_id" TEXT,
  "model_name" TEXT NOT NULL,
  "size" TEXT,
  "color" TEXT,
  "quantity" INTEGER NOT NULL DEFAULT 1,
  "outcome" "LostSaleOutcome" NOT NULL DEFAULT 'WALKED_OUT',
  "notes" TEXT,
  "recorded_by_id" TEXT NOT NULL,
  "recorded_by_name" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "lost_sales_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "lost_sales_store_id_created_at_idx" ON "lost_sales" ("store_id", "created_at");
CREATE INDEX "lost_sales_warehouse_id_created_at_idx" ON "lost_sales" ("warehouse_id", "created_at");
CREATE INDEX "lost_sales_outcome_created_at_idx" ON "lost_sales" ("outcome", "created_at");

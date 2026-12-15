-- Additive migration: Sellable / Repair / Damaged unit condition tracking
CREATE TYPE "UnitCondition" AS ENUM ('SELL', 'REPAIR', 'DAMAGED');

ALTER TABLE "inventory_units"
  ADD COLUMN "unit_condition" "UnitCondition" NOT NULL DEFAULT 'SELL',
  ADD COLUMN "condition_note" TEXT,
  ADD COLUMN "condition_updated_at" TIMESTAMP(3);

-- Preserve existing DAMAGED unit status flags in the new unit_condition column
UPDATE "inventory_units"
SET "unit_condition" = 'DAMAGED',
    "condition_updated_at" = COALESCE("updatedAt", NOW())
WHERE "status" = 'DAMAGED';

CREATE INDEX "inventory_units_unit_condition_status_warehouse_id_idx"
  ON "inventory_units" ("unit_condition", "status", "warehouse_id");

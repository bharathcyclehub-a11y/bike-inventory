-- Assembly Station V3 (BCH-OPS-ASM-03) additive migration + partial unique indexes

-- 1. New enums
CREATE TYPE "AssemblyActivityType" AS ENUM ('ASSEMBLY', 'DISPLAY_PREP', 'FINAL_QC');
CREATE TYPE "AssemblyAssignmentMode" AS ENUM ('INDIVIDUAL', 'TEAM');

-- 2. Warehouse.assembly_bin_id
ALTER TABLE "Warehouse" ADD COLUMN "assembly_bin_id" TEXT;
ALTER TABLE "Warehouse"
  ADD CONSTRAINT "Warehouse_assembly_bin_id_fkey"
  FOREIGN KEY ("assembly_bin_id") REFERENCES "bins"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

-- 3. Bin.is_display_bin
ALTER TABLE "bins" ADD COLUMN "is_display_bin" BOOLEAN NOT NULL DEFAULT false;

-- 4. InventoryUnit.received_at & Final QC attribution
ALTER TABLE "inventory_units"
  ADD COLUMN "received_at" TIMESTAMP(3),
  ADD COLUMN "last_final_qc_at" TIMESTAMP(3),
  ADD COLUMN "last_final_qc_by_id" TEXT,
  ADD COLUMN "last_final_qc_task_id" TEXT,
  ADD COLUMN "last_final_qc_delivery_id" TEXT;

ALTER TABLE "inventory_units"
  ADD CONSTRAINT "inventory_units_last_final_qc_by_id_fkey"
  FOREIGN KEY ("last_final_qc_by_id") REFERENCES "User"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

-- 5. AssemblyTask V3 columns & nullable assigned_to_id for TEAM pool
ALTER TABLE "assembly_tasks"
  ALTER COLUMN "assigned_to_id" DROP NOT NULL,
  ADD COLUMN "activity_type" "AssemblyActivityType" NOT NULL DEFAULT 'ASSEMBLY',
  ADD COLUMN "delivery_id" TEXT,
  ADD COLUMN "assignment_mode" "AssemblyAssignmentMode" NOT NULL DEFAULT 'INDIVIDUAL',
  ADD COLUMN "qc_checklist_json" JSONB,
  ADD COLUMN "qc_passed" BOOLEAN,
  ADD COLUMN "evidence_pending" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "payroll_eligible" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "custodian_accepted_at" TIMESTAMP(3),
  ADD COLUMN "custodian_accepted_by_id" TEXT;

ALTER TABLE "assembly_tasks"
  ADD CONSTRAINT "assembly_tasks_custodian_accepted_by_id_fkey"
  FOREIGN KEY ("custodian_accepted_by_id") REFERENCES "User"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

-- 6. Delivery.box_piece_approved_at / box_piece_approved_by_id
ALTER TABLE "Delivery"
  ADD COLUMN "box_piece_approved_at" TIMESTAMP(3),
  ADD COLUMN "box_piece_approved_by_id" TEXT;

ALTER TABLE "Delivery"
  ADD CONSTRAINT "Delivery_box_piece_approved_by_id_fkey"
  FOREIGN KEY ("box_piece_approved_by_id") REFERENCES "User"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

-- 7. Normalize any legacy duplicate active jobs per mechanic before adding partial unique index
WITH ranked AS (
  SELECT id,
         ROW_NUMBER() OVER (
           PARTITION BY assigned_to_id
           ORDER BY (CASE WHEN status = 'IN_PROGRESS' THEN 0 ELSE 1 END), "updatedAt" DESC
         ) AS rn
  FROM "assembly_tasks"
  WHERE "status" IN ('IN_PROGRESS', 'ON_HOLD') AND "assigned_to_id" IS NOT NULL
)
UPDATE "assembly_tasks"
SET "status" = 'PENDING',
    "hold_started_at" = NULL,
    "hold_note" = COALESCE("hold_note", 'Returned to queue during V3 one-active-job migration')
WHERE id IN (SELECT id FROM ranked WHERE rn > 1);

-- 8. Partial unique indexes (enforced at DB level)
-- At most one open task per unit
CREATE UNIQUE INDEX "assembly_tasks_one_open_per_unit"
  ON "assembly_tasks" ("unit_id")
  WHERE "status" IN ('PENDING', 'IN_PROGRESS', 'ON_HOLD');

-- At most one active (IN_PROGRESS or ON_HOLD) task per mechanic
CREATE UNIQUE INDEX "assembly_tasks_one_active_per_mechanic"
  ON "assembly_tasks" ("assigned_to_id")
  WHERE "status" IN ('IN_PROGRESS', 'ON_HOLD') AND "assigned_to_id" IS NOT NULL;

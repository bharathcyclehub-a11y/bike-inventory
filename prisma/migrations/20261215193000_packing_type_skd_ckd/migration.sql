-- Separate Packing Type (SKD / CKD) and Cycles Per Box fields on Product
-- plus authorized shipment-only packing overrides on InboundLineItem.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'PackingAssemblyType') THEN
    CREATE TYPE "PackingAssemblyType" AS ENUM ('SKD', 'CKD');
  END IF;
END $$;

ALTER TABLE "Product"
  ADD COLUMN IF NOT EXISTS "packing_type" "PackingAssemblyType" NOT NULL DEFAULT 'SKD',
  ADD COLUMN IF NOT EXISTS "cycles_per_box" INTEGER NOT NULL DEFAULT 1;

ALTER TABLE "InboundLineItem"
  ADD COLUMN IF NOT EXISTS "packing_type" "PackingAssemblyType",
  ADD COLUMN IF NOT EXISTS "cycles_per_box" INTEGER,
  ADD COLUMN IF NOT EXISTS "packing_confirmed_by_id" TEXT,
  ADD COLUMN IF NOT EXISTS "packing_confirmed_by_name" TEXT,
  ADD COLUMN IF NOT EXISTS "packing_confirmed_at" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "packing_override_note" TEXT;

-- Pre-configure Cult Sport Xenon SKD special 2-per-carton packing where matching products exist
UPDATE "Product"
SET "packing_type" = 'SKD', "cycles_per_box" = 2
WHERE LOWER("name") LIKE '%xenon%'
  AND (
    LOWER("name") LIKE '%cult%'
    OR EXISTS (
      SELECT 1 FROM "Brand" b WHERE b."id" = "Product"."brandId" AND LOWER(b."name") LIKE '%cult%'
    )
  );

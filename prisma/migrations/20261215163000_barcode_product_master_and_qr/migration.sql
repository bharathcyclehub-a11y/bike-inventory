-- Additive migration for Barcode & Centralised Product Master + Customer QR + ServiceJob.unitId

-- 1. Product: variant & customer QR columns
ALTER TABLE "Product"
  ADD COLUMN IF NOT EXISTS "model_number" TEXT,
  ADD COLUMN IF NOT EXISTS "part_number" TEXT,
  ADD COLUMN IF NOT EXISTS "size_label" TEXT,
  ADD COLUMN IF NOT EXISTS "variant_group" TEXT,
  ADD COLUMN IF NOT EXISTS "public_qr_token" TEXT,
  ADD COLUMN IF NOT EXISTS "public_qr_enabled" BOOLEAN NOT NULL DEFAULT false;

CREATE UNIQUE INDEX IF NOT EXISTS "Product_public_qr_token_key" ON "Product"("public_qr_token");
CREATE INDEX IF NOT EXISTS "Product_variant_group_idx" ON "Product"("variant_group");

-- 2. InventoryUnit: customer QR opaque token
ALTER TABLE "inventory_units"
  ADD COLUMN IF NOT EXISTS "public_qr_token" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "inventory_units_public_qr_token_key" ON "inventory_units"("public_qr_token");

-- 3. ServiceJob: optional explicit link to InventoryUnit
ALTER TABLE "service_jobs"
  ADD COLUMN IF NOT EXISTS "unit_id" TEXT;

CREATE INDEX IF NOT EXISTS "service_jobs_unit_id_idx" ON "service_jobs"("unit_id");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'service_jobs_unit_id_fkey'
  ) THEN
    ALTER TABLE "service_jobs"
      ADD CONSTRAINT "service_jobs_unit_id_fkey"
      FOREIGN KEY ("unit_id") REFERENCES "inventory_units"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

-- 4. ProductCatalogProfile: centralised Product Master specs, warranties, manuals, certificates, sources
CREATE TABLE IF NOT EXISTS "product_catalog_profiles" (
  "id" TEXT NOT NULL,
  "product_id" TEXT NOT NULL,
  "category_spec_type" TEXT,
  "specifications" JSONB NOT NULL DEFAULT '{}',
  "compatibility" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "manuals" JSONB NOT NULL DEFAULT '[]',
  "certificates" JSONB NOT NULL DEFAULT '[]',
  "warranty_terms" TEXT,
  "warranty_months" INTEGER,
  "component_warranties" JSONB NOT NULL DEFAULT '[]',
  "source_urls" JSONB NOT NULL DEFAULT '[]',
  "verified_at" TIMESTAMP(3),
  "verified_by_id" TEXT,
  "manual_overrides" JSONB NOT NULL DEFAULT '{}',
  "enrichment_status" TEXT NOT NULL DEFAULT 'IDLE',
  "last_enriched_at" TIMESTAMP(3),
  "last_enrich_error" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "product_catalog_profiles_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "product_catalog_profiles_product_id_key" ON "product_catalog_profiles"("product_id");
CREATE INDEX IF NOT EXISTS "product_catalog_profiles_enrichment_status_idx" ON "product_catalog_profiles"("enrichment_status");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'product_catalog_profiles_product_id_fkey'
  ) THEN
    ALTER TABLE "product_catalog_profiles"
      ADD CONSTRAINT "product_catalog_profiles_product_id_fkey"
      FOREIGN KEY ("product_id") REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- 5. ProductEnrichmentReview: human review queue for AI-fetched official brand info
CREATE TABLE IF NOT EXISTS "product_enrichment_reviews" (
  "id" TEXT NOT NULL,
  "product_id" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "match_confidence" TEXT NOT NULL DEFAULT 'MEDIUM',
  "proposed_data" JSONB NOT NULL DEFAULT '{}',
  "source_urls" JSONB NOT NULL DEFAULT '[]',
  "conflict_notes" TEXT,
  "reviewed_at" TIMESTAMP(3),
  "reviewed_by_id" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "product_enrichment_reviews_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "product_enrichment_reviews_product_id_status_idx" ON "product_enrichment_reviews"("product_id", "status");
CREATE INDEX IF NOT EXISTS "product_enrichment_reviews_status_created_at_idx" ON "product_enrichment_reviews"("status", "created_at");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'product_enrichment_reviews_product_id_fkey'
  ) THEN
    ALTER TABLE "product_enrichment_reviews"
      ADD CONSTRAINT "product_enrichment_reviews_product_id_fkey"
      FOREIGN KEY ("product_id") REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- 6. BarcodePrintJob: print request vs confirmed output & reprint history
CREATE TABLE IF NOT EXISTS "barcode_print_jobs" (
  "id" TEXT NOT NULL,
  "warehouse_id" TEXT,
  "user_id" TEXT NOT NULL,
  "user_name" TEXT NOT NULL,
  "format" TEXT NOT NULL DEFAULT 'roll_40x30_2ac',
  "status" TEXT NOT NULL DEFAULT 'REQUESTED',
  "total_labels" INTEGER NOT NULL,
  "items_json" JSONB NOT NULL DEFAULT '[]',
  "notes" TEXT,
  "requested_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "confirmed_at" TIMESTAMP(3),

  CONSTRAINT "barcode_print_jobs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "barcode_print_jobs_user_id_requested_at_idx" ON "barcode_print_jobs"("user_id", "requested_at");
CREATE INDEX IF NOT EXISTS "barcode_print_jobs_warehouse_id_requested_at_idx" ON "barcode_print_jobs"("warehouse_id", "requested_at");
CREATE INDEX IF NOT EXISTS "barcode_print_jobs_status_requested_at_idx" ON "barcode_print_jobs"("status", "requested_at");

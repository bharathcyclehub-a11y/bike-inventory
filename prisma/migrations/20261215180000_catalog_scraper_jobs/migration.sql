-- Additive migration for standalone Product Master scraper jobs
CREATE TABLE IF NOT EXISTS "catalog_scraper_jobs" (
  "id" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "mode" TEXT NOT NULL DEFAULT 'ALL',
  "brand_filter" TEXT,
  "total_products" INTEGER NOT NULL DEFAULT 0,
  "processed_count" INTEGER NOT NULL DEFAULT 0,
  "verified_count" INTEGER NOT NULL DEFAULT 0,
  "review_count" INTEGER NOT NULL DEFAULT 0,
  "failed_count" INTEGER NOT NULL DEFAULT 0,
  "skipped_count" INTEGER NOT NULL DEFAULT 0,
  "cached_hits" INTEGER NOT NULL DEFAULT 0,
  "last_product_id" TEXT,
  "current_brand" TEXT,
  "brand_stats" JSONB NOT NULL DEFAULT '{}',
  "pid" INTEGER,
  "last_error" TEXT,
  "started_by_id" TEXT,
  "started_at" TIMESTAMP(3),
  "paused_at" TIMESTAMP(3),
  "completed_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "catalog_scraper_jobs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "catalog_scraper_jobs_status_created_at_idx" ON "catalog_scraper_jobs"("status", "created_at");

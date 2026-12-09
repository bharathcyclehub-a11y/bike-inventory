ALTER TABLE "VendorBill"
  ADD COLUMN IF NOT EXISTS "zohoBillId" TEXT,
  ADD COLUMN IF NOT EXISTS "zohoBillNumber" TEXT,
  ADD COLUMN IF NOT EXISTS "zohoOrganizationId" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "VendorBill_zohoOrganizationId_zohoBillId_key"
  ON "VendorBill"("zohoOrganizationId", "zohoBillId");

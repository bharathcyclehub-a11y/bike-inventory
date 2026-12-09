ALTER TABLE "VendorBill"
  ADD COLUMN "zohoBillId" TEXT,
  ADD COLUMN "zohoBillNumber" TEXT,
  ADD COLUMN "zohoOrganizationId" TEXT;

CREATE UNIQUE INDEX "VendorBill_zohoOrganizationId_zohoBillId_key"
  ON "VendorBill"("zohoOrganizationId", "zohoBillId");

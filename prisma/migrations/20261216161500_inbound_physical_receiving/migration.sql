-- Additive physical receiving attribution and discrepancy linkages
ALTER TABLE "inventory_units"
  ADD COLUMN IF NOT EXISTS "received_by_id" TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'inventory_units_received_by_id_fkey'
  ) THEN
    ALTER TABLE "inventory_units"
      ADD CONSTRAINT "inventory_units_received_by_id_fkey"
      FOREIGN KEY ("received_by_id") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "inventory_units_received_by_id_idx"
  ON "inventory_units"("received_by_id");

ALTER TABLE "VendorIssue"
  ADD COLUMN IF NOT EXISTS "inbound_shipment_id" TEXT,
  ADD COLUMN IF NOT EXISTS "inbound_line_item_id" TEXT,
  ADD COLUMN IF NOT EXISTS "affected_serials" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN IF NOT EXISTS "discrepancy_qty" INTEGER;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'VendorIssue_inbound_shipment_id_fkey'
  ) THEN
    ALTER TABLE "VendorIssue"
      ADD CONSTRAINT "VendorIssue_inbound_shipment_id_fkey"
      FOREIGN KEY ("inbound_shipment_id") REFERENCES "InboundShipment"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'VendorIssue_inbound_line_item_id_fkey'
  ) THEN
    ALTER TABLE "VendorIssue"
      ADD CONSTRAINT "VendorIssue_inbound_line_item_id_fkey"
      FOREIGN KEY ("inbound_line_item_id") REFERENCES "InboundLineItem"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "VendorIssue_inbound_shipment_id_status_idx"
  ON "VendorIssue"("inbound_shipment_id", "status");

CREATE INDEX IF NOT EXISTS "VendorIssue_inbound_line_item_id_idx"
  ON "VendorIssue"("inbound_line_item_id");

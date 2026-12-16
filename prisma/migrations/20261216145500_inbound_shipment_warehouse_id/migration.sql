-- Add receiving warehouseId on InboundShipment for warehouse-scoped inward approval
ALTER TABLE "InboundShipment"
ADD COLUMN IF NOT EXISTS "warehouse_id" TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'InboundShipment_warehouse_id_fkey'
  ) THEN
    ALTER TABLE "InboundShipment"
    ADD CONSTRAINT "InboundShipment_warehouse_id_fkey"
    FOREIGN KEY ("warehouse_id") REFERENCES "Warehouse"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "InboundShipment_warehouse_id_idx"
ON "InboundShipment"("warehouse_id");

-- Backfill existing InboundShipment rows from their pre-generated/received inventory_units
UPDATE "InboundShipment" s
SET "warehouse_id" = sub."warehouse_id"
FROM (
  SELECT DISTINCT ON ("inbound_shipment_id")
    "inbound_shipment_id",
    "warehouse_id"
  FROM "inventory_units"
  WHERE "inbound_shipment_id" IS NOT NULL
  ORDER BY "inbound_shipment_id", "id" ASC
) sub
WHERE s."id" = sub."inbound_shipment_id"
  AND s."warehouse_id" IS NULL;

-- Performance indexes for hot queries across inventory_units, StockCount, stock_count_bins, VendorBill, CustomerInvoice, Delivery, and InboundShipment.

CREATE INDEX IF NOT EXISTS "inventory_units_frame_number_idx" ON "inventory_units"("frame_number");
CREATE INDEX IF NOT EXISTS "inventory_units_bin_id_status_idx" ON "inventory_units"("bin_id", "status");
CREATE INDEX IF NOT EXISTS "inventory_units_unit_code_lower_idx" ON "inventory_units"(LOWER("unit_code"));

CREATE INDEX IF NOT EXISTS "StockCount_status_completedAt_idx" ON "StockCount"("status", "completedAt");
CREATE INDEX IF NOT EXISTS "StockCount_createdAt_idx" ON "StockCount"("createdAt");
CREATE INDEX IF NOT EXISTS "StockCount_binId_idx" ON "StockCount"("binId");

CREATE INDEX IF NOT EXISTS "stock_count_bins_saved_by_id_status_saved_at_idx" ON "stock_count_bins"("saved_by_id", "status", "saved_at");
CREATE INDEX IF NOT EXISTS "stock_count_bins_bin_id_status_saved_at_idx" ON "stock_count_bins"("bin_id", "status", "saved_at");

CREATE INDEX IF NOT EXISTS "VendorBill_status_dueDate_idx" ON "VendorBill"("status", "dueDate");
CREATE INDEX IF NOT EXISTS "VendorBill_billDate_idx" ON "VendorBill"("billDate");

CREATE INDEX IF NOT EXISTS "CustomerInvoice_customerId_status_idx" ON "CustomerInvoice"("customerId", "status");

CREATE INDEX IF NOT EXISTS "Delivery_invoiceType_idx" ON "Delivery"("invoiceType");
CREATE INDEX IF NOT EXISTS "Delivery_createdAt_idx" ON "Delivery"("createdAt");
CREATE INDEX IF NOT EXISTS "Delivery_deliveryZone_idx" ON "Delivery"("deliveryZone");
CREATE INDEX IF NOT EXISTS "Delivery_status_deliveredAt_idx" ON "Delivery"("status", "deliveredAt");
CREATE INDEX IF NOT EXISTS "Delivery_status_warehouseId_stockReservedAt_idx" ON "Delivery"("status", "warehouseId", "stockReservedAt");

CREATE INDEX IF NOT EXISTS "InboundShipment_status_deliveredAt_idx" ON "InboundShipment"("status", "deliveredAt");
CREATE INDEX IF NOT EXISTS "InboundShipment_zohoPushStatus_idx" ON "InboundShipment"("zohoPushStatus");

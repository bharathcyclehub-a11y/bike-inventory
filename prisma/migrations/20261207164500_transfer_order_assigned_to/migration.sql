-- Add optional assignedToId on TransferOrder for manager-assigned stock transfers
ALTER TABLE "TransferOrder"
ADD COLUMN IF NOT EXISTS "assigned_to_id" TEXT REFERENCES "User"("id") ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS "TransferOrder_assigned_to_id_idx"
ON "TransferOrder"("assigned_to_id");

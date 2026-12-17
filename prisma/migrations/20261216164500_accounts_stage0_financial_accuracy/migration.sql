-- Stage 0: Accounts, Payables, Vendor Ledger, Banking & Financial Accuracy Additive Migration

-- 1. Extend enums safely
ALTER TYPE "BillStatus" ADD VALUE IF NOT EXISTS 'VOID';

ALTER TYPE "BankTxnMatchStatus" ADD VALUE IF NOT EXISTS 'SUGGESTED_MATCH';
ALTER TYPE "BankTxnMatchStatus" ADD VALUE IF NOT EXISTS 'PARTIALLY_MATCHED';
ALTER TYPE "BankTxnMatchStatus" ADD VALUE IF NOT EXISTS 'DUPLICATE';
ALTER TYPE "BankTxnMatchStatus" ADD VALUE IF NOT EXISTS 'REQUIRES_REVIEW';
ALTER TYPE "BankTxnMatchStatus" ADD VALUE IF NOT EXISTS 'REVERSED';

-- 2. Vendor opening balance verification & duplicate flags
ALTER TABLE "Vendor"
  ADD COLUMN IF NOT EXISTS "openingBalanceVerified" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "openingBalanceVerifiedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "openingBalanceVerifiedById" TEXT,
  ADD COLUMN IF NOT EXISTS "openingBalanceFlag" TEXT;

-- 3. VendorBill verification, credit/return allocations & line-level GST taxBreakup
ALTER TABLE "VendorBill"
  ADD COLUMN IF NOT EXISTS "creditApplied" DOUBLE PRECISION NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "returnApplied" DOUBLE PRECISION NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "isVerified" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "taxBreakup" JSONB;

-- 4. VendorPayment advances, unallocated balances, Zoho idempotency & reversal tracking
ALTER TABLE "VendorPayment"
  ADD COLUMN IF NOT EXISTS "zohoPaymentId" TEXT,
  ADD COLUMN IF NOT EXISTS "unallocatedAmount" DOUBLE PRECISION NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "isAdvance" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "bankTransactionId" TEXT,
  ADD COLUMN IF NOT EXISTS "reversedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "reversedById" TEXT,
  ADD COLUMN IF NOT EXISTS "reversalReason" TEXT;

CREATE INDEX IF NOT EXISTS "VendorPayment_zohoPaymentId_idx" ON "VendorPayment"("zohoPaymentId");
CREATE INDEX IF NOT EXISTS "VendorPayment_reversedAt_idx" ON "VendorPayment"("reversedAt");

-- 5. VendorPaymentAllocation M:N join table (1:1, 1:N, N:1, partial, advance settlement & reversal)
CREATE TABLE IF NOT EXISTS "VendorPaymentAllocation" (
  "id" TEXT NOT NULL,
  "paymentId" TEXT NOT NULL,
  "billId" TEXT NOT NULL,
  "amount" DOUBLE PRECISION NOT NULL,
  "cdDiscountAmount" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "reversedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "VendorPaymentAllocation_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "VendorPaymentAllocation_paymentId_idx" ON "VendorPaymentAllocation"("paymentId");
CREATE INDEX IF NOT EXISTS "VendorPaymentAllocation_billId_idx" ON "VendorPaymentAllocation"("billId");

DO $$ BEGIN
  ALTER TABLE "VendorPaymentAllocation"
    ADD CONSTRAINT "VendorPaymentAllocation_paymentId_fkey"
    FOREIGN KEY ("paymentId") REFERENCES "VendorPayment"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "VendorPaymentAllocation"
    ADD CONSTRAINT "VendorPaymentAllocation_billId_fkey"
    FOREIGN KEY ("billId") REFERENCES "VendorBill"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- 6. VendorCredit docType (CREDIT_NOTE | DEBIT_NOTE | PURCHASE_RETURN), bill link & Zoho credit idempotency
ALTER TABLE "VendorCredit"
  ADD COLUMN IF NOT EXISTS "billId" TEXT,
  ADD COLUMN IF NOT EXISTS "zohoCreditId" TEXT,
  ADD COLUMN IF NOT EXISTS "docType" TEXT NOT NULL DEFAULT 'CREDIT_NOTE';

CREATE INDEX IF NOT EXISTS "VendorCredit_billId_idx" ON "VendorCredit"("billId");
CREATE INDEX IF NOT EXISTS "VendorCredit_zohoCreditId_idx" ON "VendorCredit"("zohoCreditId");

DO $$ BEGIN
  ALTER TABLE "VendorCredit"
    ADD CONSTRAINT "VendorCredit_billId_fkey"
    FOREIGN KEY ("billId") REFERENCES "VendorBill"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- 7. BankStatement fileHash & BankTransaction deterministic fingerprint + allocatedAmount
ALTER TABLE "BankStatement"
  ADD COLUMN IF NOT EXISTS "fileHash" TEXT;

CREATE INDEX IF NOT EXISTS "BankStatement_fileHash_idx" ON "BankStatement"("fileHash");

ALTER TABLE "BankTransaction"
  ADD COLUMN IF NOT EXISTS "fingerprint" TEXT,
  ADD COLUMN IF NOT EXISTS "allocatedAmount" DOUBLE PRECISION NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS "BankTransaction_fingerprint_idx" ON "BankTransaction"("fingerprint");

-- 8. LedgerImportBatch for deterministic bulk vendor ledger upload, preview & safe rollback
CREATE TABLE IF NOT EXISTS "ledger_import_batches" (
  "id" TEXT NOT NULL,
  "batchNo" TEXT NOT NULL,
  "fileName" TEXT NOT NULL,
  "fileHash" TEXT,
  "sourceFormat" TEXT NOT NULL DEFAULT 'EXCEL',
  "financialYear" TEXT NOT NULL DEFAULT '2026-27',
  "status" TEXT NOT NULL DEFAULT 'PREVIEW',
  "summary" JSONB NOT NULL,
  "previewPayload" JSONB,
  "uploadedById" TEXT NOT NULL,
  "importedAt" TIMESTAMP(3),
  "rolledBackAt" TIMESTAMP(3),
  "rolledBackById" TEXT,
  "rollbackReason" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ledger_import_batches_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "ledger_import_batches_batchNo_key" ON "ledger_import_batches"("batchNo");
CREATE INDEX IF NOT EXISTS "ledger_import_batches_status_createdAt_idx" ON "ledger_import_batches"("status", "createdAt");
CREATE INDEX IF NOT EXISTS "ledger_import_batches_fileHash_idx" ON "ledger_import_batches"("fileHash");

DO $$ BEGIN
  ALTER TABLE "ledger_import_batches"
    ADD CONSTRAINT "ledger_import_batches_uploadedById_fkey"
    FOREIGN KEY ("uploadedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE "brand_statements"
  ADD COLUMN IF NOT EXISTS "importBatchId" TEXT;

CREATE INDEX IF NOT EXISTS "brand_statements_importBatchId_idx" ON "brand_statements"("importBatchId");

DO $$ BEGIN
  ALTER TABLE "brand_statements"
    ADD CONSTRAINT "brand_statements_importBatchId_fkey"
    FOREIGN KEY ("importBatchId") REFERENCES "ledger_import_batches"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE "brand_ledger_entries"
  ADD COLUMN IF NOT EXISTS "importBatchId" TEXT;

CREATE INDEX IF NOT EXISTS "brand_ledger_entries_importBatchId_idx" ON "brand_ledger_entries"("importBatchId");

DO $$ BEGIN
  ALTER TABLE "brand_ledger_entries"
    ADD CONSTRAINT "brand_ledger_entries_importBatchId_fkey"
    FOREIGN KEY ("importBatchId") REFERENCES "ledger_import_batches"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireAnyFeature, AuthError } from "@/lib/auth-helpers";
import { buildBulkVendorLedgerPreview } from "@/lib/brand-ledger/deterministic-ledger-parser";
import { logActivity } from "@/lib/activity-log";
import { createLogger } from "@/lib/logger";

const log = createLogger("api:ledger:bulk-import");

function generateVendorCode(name: string, index: number): string {
  const prefix = name
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, 6) || "VEND";
  const suffix = String(Date.now() % 10000).padStart(4, "0");
  return `VEN-${prefix}-${index + 1}${suffix.slice(-2)}`;
}

// GET — List bulk import batches & audit history
export async function GET() {
  try {
    await requireAnyFeature([
      { module: "vendor_ledgers", action: "view" },
      { module: "vendors", action: "view" },
      { module: "brand_ledger", action: "view" },
    ]);

    const batches = await prisma.ledgerImportBatch.findMany({
      orderBy: { createdAt: "desc" },
      take: 30,
      include: {
        uploadedBy: { select: { name: true } },
        _count: { select: { statements: true, entries: true } },
      },
    });

    return successResponse(batches);
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse("Failed to load ledger import batches", 500);
  }
}

// POST — Step 1: Preview multipart files (0 AI tokens) OR Step 2: Commit an approved preview batch
export async function POST(req: NextRequest) {
  try {
    const contentType = req.headers.get("content-type") || "";

    // Step 2: JSON commit of a previously generated PREVIEW batch
    if (contentType.includes("application/json")) {
      const user = await requireAnyFeature([
        { module: "vendor_ledgers", action: "create" },
        { module: "brand_ledger", action: "create" },
        { module: "vendors", action: "edit" },
      ]);
      const body = (await req.json()) as {
        batchId: string;
        vendorOverrides?: Record<string, string>; // index -> vendorId
        autoCreateMissingVendors?: boolean;
        allowVarianceForReview?: boolean;
      };
      if (!body.batchId) return errorResponse("batchId is required", 400);

      const batch = await prisma.ledgerImportBatch.findUnique({ where: { id: body.batchId } });
      if (!batch) return errorResponse("Import batch not found", 404);
      if (batch.status !== "PREVIEW") {
        return errorResponse(`Batch ${batch.batchNo} is already ${batch.status}`, 409);
      }

      const payload = batch.previewPayload as {
        vendors?: Array<{
          sheetName?: string;
          rawVendorName: string;
          rawGstin?: string | null;
          matchedVendor: { id: string; name: string } | null;
          openingBalance: number;
          declaredClosingBalance: number | null;
          computedClosingBalance: number;
          balanceTiesOut: boolean;
          rows: Array<{
            entryDate: string;
            entryType: "INVOICE" | "PAYMENT" | "CREDIT_NOTE" | "DEBIT_NOTE" | "DISCOUNT" | "ADJUSTMENT";
            invoiceOrRefNo: string;
            debit: number;
            credit: number;
            notes: string | null;
            isDuplicateInStatement: boolean;
            isIntraSheetDuplicate?: boolean;
            matchedBookRecord: { kind: "BILL" | "PAYMENT" | "CREDIT"; id: string } | null;
          }>;
        }>;
      } | null;

      const groups = payload?.vendors || [];
      if (groups.length === 0) return errorResponse("Batch contains no parsed vendor groups", 400);

      // Validate vendor mappings & balance tie-out unless explicitly enabled for review
      for (let i = 0; i < groups.length; i++) {
        const g = groups[i];
        const targetVendorId = body.vendorOverrides?.[String(i)] || g.matchedVendor?.id;
        if (!targetVendorId && !body.autoCreateMissingVendors) {
          return errorResponse(
            `Vendor "${g.rawVendorName}" is unmatched. Select a BCH vendor or enable "Auto-create missing vendor master records".`,
            400
          );
        }
        if (!g.balanceTiesOut && !body.allowVarianceForReview) {
          return errorResponse(
            `Statement for "${g.rawVendorName}" fails balance tie-out validation (Opening + Debits - Credits != Closing). Enable "Import statements with flagged Excel variances for reconciliation review" or fix the sheet.`,
            400
          );
        }
      }

      const committed = await prisma.$transaction(
        async (tx) => {
          let statementsCreated = 0;
          let entriesCreated = 0;
          let matchedToBooks = 0;
          let duplicatesSkipped = 0;
          let vendorsCreated = 0;

          for (let i = 0; i < groups.length; i++) {
            const g = groups[i];
            let vendorId = body.vendorOverrides?.[String(i)] || g.matchedVendor?.id || "";

            if (!vendorId && body.autoCreateMissingVendors) {
              // Check if an earlier tab in this same workbook already created this vendor
              const cleanName = g.rawVendorName.trim();
              const existingByName = await tx.vendor.findFirst({
                where: { name: { equals: cleanName, mode: "insensitive" } },
                select: { id: true },
              });
              if (existingByName) {
                vendorId = existingByName.id;
              } else {
                const createdVendor = await tx.vendor.create({
                  data: {
                    code: generateVendorCode(cleanName, i),
                    name: cleanName,
                    gstin: g.rawGstin && g.rawGstin.length === 15 ? g.rawGstin : null,
                    openingBalance: 0, // Keep canonical book opening 0 / unverified — never fabricate confirmed payables!
                    openingBalanceVerified: false,
                    notes: `Auto-created from ledger import batch ${batch.batchNo} (sheet: ${g.sheetName || cleanName}; statement opening: ₹${g.openingBalance.toLocaleString("en-IN")})`,
                  },
                });
                vendorId = createdVendor.id;
                vendorsCreated++;
              }
            }

            if (!vendorId) continue;

            const nonDupRows = g.rows.filter((r) => !r.isDuplicateInStatement);
            duplicatesSkipped += g.rows.length - nonDupRows.length;

            const dates = nonDupRows
              .map((r) => new Date(r.entryDate).getTime())
              .filter((t) => !Number.isNaN(t));
            const periodFrom = dates.length ? new Date(Math.min(...dates)) : null;
            const periodTo = dates.length ? new Date(Math.max(...dates)) : null;

            // Use computedClosingBalance as authoritative ledger arithmetic when trailing Excel cells were left blank
            const effectiveClaimedClosing = g.computedClosingBalance;

            const stmt = await tx.brandStatement.create({
              data: {
                vendorId,
                importBatchId: batch.id,
                statementDate: periodTo || new Date(),
                periodFrom,
                periodTo,
                claimedClosing: g.declaredClosingBalance ?? g.computedClosingBalance,
                computedClosing: g.computedClosingBalance,
                tiesOut: g.balanceTiesOut,
                fileName: `${batch.fileName}${g.sheetName ? ` [${g.sheetName}]` : ""}`,
                sourceKind: "STATEMENT_XLSX",
                extractionModel: "deterministic-parser-v2",
                importedById: user.id,
              },
            });
            statementsCreated++;

            // Update VendorLedgerProfile side-by-side statement balance ("Their Books") without touching canonical VendorBill payable!
            const profileCode =
              g.rawVendorName
                .toUpperCase()
                .replace(/[^A-Z0-9]/g, "")
                .slice(0, 8) || `V${i + 1}`;
            await tx.vendorLedgerProfile.upsert({
              where: { vendorId },
              update: {
                theirBalAmount: effectiveClaimedClosing,
                theirBalLabel: `Ledger Upload (${batch.batchNo}${g.balanceTiesOut ? "" : " · Excel Variance Flagged"})`,
                ledgerOpeningAmount: g.openingBalance,
              },
              create: {
                vendorId,
                code: profileCode,
                theirBalAmount: effectiveClaimedClosing,
                theirBalLabel: `Ledger Upload (${batch.batchNo}${g.balanceTiesOut ? "" : " · Excel Variance Flagged"})`,
                ledgerOpeningAmount: g.openingBalance,
              },
            });

            if (nonDupRows.length > 0) {
              const entryRows = nonDupRows.map((row) => {
                const amount = row.debit > 0 ? row.debit : row.credit;
                const direction = row.debit > 0 ? 1 : -1;
                const matched = row.matchedBookRecord;
                if (matched) matchedToBooks++;
                const isReview = Boolean(row.isIntraSheetDuplicate);

                return {
                  vendorId,
                  statementId: stmt.id,
                  importBatchId: batch.id,
                  entryDate: new Date(row.entryDate),
                  type: row.entryType,
                  ref: row.invoiceOrRefNo || null,
                  amount,
                  direction,
                  side: "VENDOR" as const,
                  source: "STATEMENT_XLSX" as const,
                  note: row.isIntraSheetDuplicate
                    ? `[DUPLICATE IN SHEET] ${row.notes || ""}`.trim()
                    : row.notes,
                  matchStatus: matched
                    ? ("MATCHED" as const)
                    : isReview
                      ? ("NEEDS_REVIEW" as const)
                      : ("UNMATCHED" as const),
                  billId: matched?.kind === "BILL" ? matched.id : null,
                  paymentId: matched?.kind === "PAYMENT" ? matched.id : null,
                  creditId: matched?.kind === "CREDIT" ? matched.id : null,
                };
              });

              await tx.brandLedgerEntry.createMany({ data: entryRows });
              entriesCreated += entryRows.length;
            }
          }

          const updatedBatch = await tx.ledgerImportBatch.update({
            where: { id: batch.id },
            data: {
              status: "IMPORTED",
              importedAt: new Date(),
              summary: {
                statementsCreated,
                entriesCreated,
                matchedToBooks,
                duplicatesSkipped,
                vendorsCreated,
              },
            },
          });

          await logActivity(tx, {
            module: "vendor_ledgers",
            action: "batch_imported",
            entityType: "LedgerImportBatch",
            entityId: batch.id,
            entityRef: batch.batchNo,
            details: `Imported ${entriesCreated} vendor ledger entries across ${statementsCreated} statement(s) (${vendorsCreated} new vendor profiles created, ${matchedToBooks} matched to existing BCH bills/payments, ${duplicatesSkipped} duplicates skipped)`,
            userId: user.id,
            userName: user.name,
          });

          return {
            batch: updatedBatch,
            statementsCreated,
            entriesCreated,
            matchedToBooks,
            duplicatesSkipped,
            vendorsCreated,
          };
        },
        { timeout: 60_000 }
      );

      log.info("bulk ledger batch committed", {
        batchId: batch.id,
        entriesCreated: committed.entriesCreated,
        vendorsCreated: committed.vendorsCreated,
        matchedToBooks: committed.matchedToBooks,
      });

      return successResponse(committed);
    }

    // Step 1: Multipart upload -> deterministic preview (zero DB financial mutations!)
    const user = await requireAnyFeature([
      { module: "vendor_ledgers", action: "create" },
      { module: "vendor_ledgers", action: "view" },
      { module: "brand_ledger", action: "create" },
      { module: "vendors", action: "edit" },
    ]);

    const formData = await req.formData();
    const financialYear = String(formData.get("financialYear") || "2026-27");
    const uploadedFiles = formData.getAll("files").filter((f): f is File => f instanceof File);
    const singleFile = formData.get("file");
    if (singleFile instanceof File && uploadedFiles.length === 0) {
      uploadedFiles.push(singleFile);
    }
    if (uploadedFiles.length === 0) {
      return errorResponse("Upload at least one Excel (.xlsx/.xls), CSV (.csv), or Tally XML (.xml) file", 400);
    }

    const buffers: Array<{ fileName: string; buffer: Buffer }> = [];
    for (const f of uploadedFiles) {
      buffers.push({ fileName: f.name, buffer: Buffer.from(await f.arrayBuffer()) });
    }

    const preview = await buildBulkVendorLedgerPreview(prisma, buffers, financialYear);
    if (preview.vendors.length === 0) {
      return errorResponse(
        "No valid vendor ledger rows detected. Use the Standard Excel Template, multi-tab LEDGER.xlsx, Zoho Vendor Statement, or Tally XML export.",
        400
      );
    }

    const existingSameHash = await prisma.ledgerImportBatch.findFirst({
      where: { fileHash: preview.fileHash, status: "IMPORTED" },
      select: { batchNo: true, importedAt: true },
    });

    const batchNo = `LGR-${Date.now().toString(36).toUpperCase()}`;
    const totalRows = preview.vendors.reduce((s, v) => s + v.rows.length, 0);
    const matchedVendors = preview.vendors.filter((v) => Boolean(v.matchedVendor)).length;
    const tiedOutCount = preview.vendors.filter((v) => v.balanceTiesOut).length;
    const duplicateRows = preview.vendors.reduce(
      (s, v) => s + v.rows.filter((r) => r.isDuplicateInStatement || r.isIntraSheetDuplicate).length,
      0
    );
    const bookMatchedRows = preview.vendors.reduce(
      (s, v) => s + v.rows.filter((r) => Boolean(r.matchedBookRecord)).length,
      0
    );

    const savedPreviewBatch = await prisma.ledgerImportBatch.create({
      data: {
        batchNo,
        fileName: uploadedFiles.map((f) => f.name).join(", "),
        fileHash: preview.fileHash,
        sourceFormat: preview.sourceFormat,
        financialYear,
        status: "PREVIEW",
        summary: {
          filesCount: uploadedFiles.length,
          vendorsCount: preview.vendors.length,
          matchedVendors,
          tiedOutCount,
          totalRows,
          bookMatchedRows,
          duplicateRows,
          duplicateFileWarning: existingSameHash
            ? `Identical file hash was previously imported in batch ${existingSameHash.batchNo}`
            : null,
        },
        previewPayload: JSON.parse(JSON.stringify(preview)),
        uploadedById: user.id,
      },
    });

    return successResponse({
      batchId: savedPreviewBatch.id,
      batchNo: savedPreviewBatch.batchNo,
      duplicateFileWarning: existingSameHash
        ? `Identical file was already imported in batch ${existingSameHash.batchNo}`
        : null,
      ...preview,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("bulk ledger import failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return errorResponse(
      error instanceof Error ? error.message : "Failed to process bulk ledger upload",
      400
    );
  }
}

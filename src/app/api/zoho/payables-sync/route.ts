export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import type { PaymentMode } from "@prisma/client";
import { prisma } from "@/lib/db";
import { successResponse, errorResponse } from "@/lib/api-utils";
import { requireFeature, AuthError } from "@/lib/auth-helpers";
import { getBooks } from "@/lib/integrations";
import { isStagingOrNonProductionRuntime, resolveIntegrationSafetyPolicy } from "@/lib/integrations/safety-guard";
import { normalizeInvoiceKey, round2 } from "@/lib/accounts/payables-engine";
import {
  recordVendorCreditOrReturnTx,
  recordVendorPaymentTx,
} from "@/lib/accounts/payment-allocation";
import { createLogger } from "@/lib/logger";

const log = createLogger("zoho:payables-sync");

function mapZohoPaymentMode(raw?: string | null): PaymentMode {
  const m = String(raw || "").toUpperCase();
  if (m.includes("CASH")) return "CASH";
  if (m.includes("UPI")) return "UPI";
  if (m.includes("RTGS")) return "RTGS";
  if (m.includes("CHEQUE") || m.includes("CHECK")) return "CHEQUE";
  return "NEFT";
}

/**
 * GET /api/zoho/payables-sync
 * Non-destructive preview & reconciliation diff between Zoho Books and BCH Ops:
 *  - Bills missing in BCH Ops vs Zoho (and bills in BCH Ops missing in Zoho)
 *  - Vendor Payments missing in BCH Ops vs Zoho (with explicit disclaimer that Zoho may not contain every bank/Tally payment!)
 *  - Vendor Credit Notes missing in BCH Ops vs Zoho
 *  - Sync history & failure logs with retry support
 */
export async function GET(req: NextRequest) {
  try {
    await requireFeature("bills", "fetch");
    const fromDate = req.nextUrl.searchParams.get("fromDate") || "2026-04-01";
    const toDate = req.nextUrl.searchParams.get("toDate") || new Date().toISOString().slice(0, 10);

    const [books, localBills, localPayments, localCredits, localVendors, syncLogs] =
      await Promise.all([
        getBooks(),
        prisma.vendorBill.findMany({
          select: {
            id: true,
            billNo: true,
            zohoBillId: true,
            amount: true,
            paidAmount: true,
            status: true,
            vendorId: true,
            vendor: { select: { name: true, zohoVendorId: true } },
          },
        }),
        prisma.vendorPayment.findMany({
          where: { reversedAt: null },
          select: {
            id: true,
            zohoPaymentId: true,
            referenceNo: true,
            amount: true,
            paymentDate: true,
            vendorId: true,
            vendor: { select: { name: true, zohoVendorId: true } },
          },
        }),
        prisma.vendorCredit.findMany({
          select: {
            id: true,
            zohoCreditId: true,
            creditNoteNo: true,
            amount: true,
            vendorId: true,
            vendor: { select: { name: true, zohoVendorId: true } },
          },
        }),
        prisma.vendor.findMany({
          where: { isActive: true },
          select: { id: true, name: true, zohoVendorId: true },
        }),
        prisma.syncLog.findMany({
          orderBy: { startedAt: "desc" },
          take: 15,
        }),
      ]);

    const safetyPolicy = resolveIntegrationSafetyPolicy(undefined);

    if (!books) {
      return successResponse({
        connected: false,
        executionMode: safetyPolicy.mode,
        isStagingMock: isStagingOrNonProductionRuntime(),
        notice:
          "Zoho Books is not connected in this environment. Do not assume Zoho contains every vendor payment — verify bank statements and Tally ledgers alongside Zoho.",
        missingInBchOps: { bills: [], payments: [], credits: [] },
        onlyInBchOps: { billsCount: localBills.length, paymentsCount: localPayments.length },
        syncLogs,
      });
    }

    const [zohoBills, zohoPayments, zohoCredits] = await Promise.all([
      books.listAllBills(fromDate, toDate),
      books.listVendorPayments(fromDate, toDate),
      books.listVendorCredits(fromDate, toDate),
    ]);

    const localBillByZohoId = new Set(localBills.map((b) => b.zohoBillId).filter(Boolean));
    const localBillByNorm = new Set(localBills.map((b) => normalizeInvoiceKey(b.billNo)));

    const zohoBillIds = new Set(zohoBills.map((b) => b.bill_id));
    const zohoBillNorms = new Set(zohoBills.map((b) => normalizeInvoiceKey(b.bill_number)));

    const missingBills = zohoBills
      .filter(
        (zb) =>
          !localBillByZohoId.has(zb.bill_id) &&
          !localBillByNorm.has(normalizeInvoiceKey(zb.bill_number))
      )
      .map((zb) => ({
        zohoBillId: zb.bill_id,
        billNo: zb.bill_number,
        vendorName: zb.vendor_name,
        zohoVendorId: zb.vendor_id,
        date: zb.date,
        dueDate: zb.due_date,
        total: zb.total,
        balance: zb.balance,
        status: zb.status,
      }));

    const billsOnlyInBch = localBills
      .filter(
        (lb) =>
          (!lb.zohoBillId || !zohoBillIds.has(lb.zohoBillId)) &&
          !zohoBillNorms.has(normalizeInvoiceKey(lb.billNo))
      )
      .map((lb) => ({
        id: lb.id,
        billNo: lb.billNo,
        vendorName: lb.vendor.name,
        amount: lb.amount,
        status: lb.status,
      }));

    const localPayByZohoId = new Set(localPayments.map((p) => p.zohoPaymentId).filter(Boolean));
    const localPayByRef = new Set(
      localPayments
        .filter((p) => p.referenceNo)
        .map((p) => `${normalizeInvoiceKey(p.referenceNo)}|${round2(p.amount).toFixed(2)}`)
    );

    const missingPayments = zohoPayments
      .filter(
        (zp) =>
          !localPayByZohoId.has(zp.payment_id) &&
          !localPayByRef.has(
            `${normalizeInvoiceKey(zp.reference_number || zp.payment_number)}|${round2(zp.amount).toFixed(2)}`
          )
      )
      .map((zp) => ({
        zohoPaymentId: zp.payment_id,
        paymentNumber: zp.payment_number || zp.payment_id,
        vendorName: zp.vendor_name,
        zohoVendorId: zp.vendor_id,
        date: zp.date,
        paymentMode: zp.payment_mode || "NEFT",
        referenceNo: zp.reference_number || zp.payment_number || zp.payment_id,
        amount: zp.amount,
        unusedAmount: zp.unused_amount || 0,
        appliedBills: zp.bills || [],
      }));

    const localCnByZohoId = new Set(localCredits.map((c) => c.zohoCreditId).filter(Boolean));
    const localCnByNorm = new Set(localCredits.map((c) => normalizeInvoiceKey(c.creditNoteNo)));

    const missingCredits = zohoCredits
      .filter(
        (zc) =>
          !localCnByZohoId.has(zc.vendor_credit_id) &&
          !localCnByNorm.has(normalizeInvoiceKey(zc.vendor_credit_number))
      )
      .map((zc) => ({
        zohoCreditId: zc.vendor_credit_id,
        creditNoteNo: zc.vendor_credit_number,
        vendorName: zc.vendor_name,
        zohoVendorId: zc.vendor_id,
        date: zc.date,
        amount: zc.total,
        referenceBillNo: zc.reference_number || null,
      }));

    return successResponse({
      connected: true,
      executionMode: safetyPolicy.mode,
      isStagingMock: isStagingOrNonProductionRuntime(),
      window: { fromDate, toDate },
      notice:
        "Zoho Books comparison preview only — existing BCH Ops bills, payments, and GRN links are never deleted. Note: Zoho Books does not contain every bank/Tally payment (e.g. EMotorad/Naren); always reconcile against bank statements & vendor ledgers.",
      counts: {
        zohoBills: zohoBills.length,
        bchBills: localBills.length,
        zohoPayments: zohoPayments.length,
        bchPayments: localPayments.length,
        zohoCredits: zohoCredits.length,
        bchCredits: localCredits.length,
        mappedVendors: localVendors.filter((v) => Boolean(v.zohoVendorId)).length,
      },
      missingInBchOps: {
        bills: missingBills,
        payments: missingPayments,
        credits: missingCredits,
      },
      onlyInBchOps: {
        bills: billsOnlyInBch,
      },
      syncLogs,
    });
  } catch (error) {
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    log.error("zoho payables-sync preview failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return errorResponse(
      error instanceof Error ? error.message : "Failed to load Zoho reconciliation preview",
      500
    );
  }
}

/**
 * POST /api/zoho/payables-sync
 * Repeatable, non-destructive import of previewed Zoho Bills, Vendor Payments, and Vendor Credits.
 * Logs every run to ZohoSyncLog for history & retry visibility.
 */
export async function POST(req: NextRequest) {
  let syncLogId: string | null = null;
  try {
    const user = await requireFeature("bills", "fetch");
    const body = (await req.json()) as {
      fromDate?: string;
      toDate?: string;
      importBillIds?: string[];
      importPaymentIds?: string[];
      importCreditIds?: string[];
    };

    const fromDate = body.fromDate || "2026-04-01";
    const toDate = body.toDate || new Date().toISOString().slice(0, 10);

    const syncLog = await prisma.syncLog.create({
      data: {
        syncType: "payables-incremental-sync",
        status: "running",
        totalItems:
          (body.importBillIds?.length || 0) +
          (body.importPaymentIds?.length || 0) +
          (body.importCreditIds?.length || 0),
        synced: 0,
        failed: 0,
        triggeredBy: user.name || user.id,
      },
    });
    syncLogId = syncLog.id;

    const books = await getBooks();
    if (!books) {
      await prisma.syncLog.update({
        where: { id: syncLog.id },
        data: {
          status: "failed",
          errors: "Zoho Books client unavailable",
          completedAt: new Date(),
        },
      });
      return errorResponse("Zoho Books is not connected", 409);
    }

    const [zohoBills, zohoPayments, zohoCredits, vendors] = await Promise.all([
      body.importBillIds?.length ? books.listAllBills(fromDate, toDate) : Promise.resolve([]),
      body.importPaymentIds?.length ? books.listVendorPayments(fromDate, toDate) : Promise.resolve([]),
      body.importCreditIds?.length ? books.listVendorCredits(fromDate, toDate) : Promise.resolve([]),
      prisma.vendor.findMany({
        select: { id: true, name: true, code: true, zohoVendorId: true, paymentTermDays: true },
      }),
    ]);

    const resolveLocalVendor = (zohoVendorId?: string | null, vendorName?: string | null) => {
      if (zohoVendorId) {
        const byZid = vendors.find((v) => v.zohoVendorId === zohoVendorId);
        if (byZid) return byZid;
      }
      if (vendorName) {
        const clean = vendorName.trim().toUpperCase();
        const byExact = vendors.find((v) => v.name.trim().toUpperCase() === clean);
        if (byExact) return byExact;
        const firstToken = clean.split(/\s+/)[0];
        if (firstToken && firstToken.length >= 4) {
          const byPrefix = vendors.filter((v) => v.name.toUpperCase().startsWith(firstToken));
          if (byPrefix.length === 1) return byPrefix[0];
        }
      }
      return null;
    };

    const errors: string[] = [];
    let billsImported = 0;
    let paymentsImported = 0;
    let creditsImported = 0;
    let skipped = 0;

    // 1. Safe incremental bill import (never deletes existing bills)
    const wantedBills = new Set(body.importBillIds || []);
    for (const zb of zohoBills.filter((b) => wantedBills.has(b.bill_id))) {
      try {
        const vendor = resolveLocalVendor(zb.vendor_id, zb.vendor_name);
        if (!vendor) {
          errors.push(`Bill ${zb.bill_number}: vendor "${zb.vendor_name}" not mapped in BCH Ops`);
          continue;
        }
        const existing = await prisma.vendorBill.findFirst({
          where: {
            OR: [
              { zohoBillId: zb.bill_id },
              { vendorId: vendor.id, billNo: zb.bill_number },
            ],
          },
        });
        if (existing) {
          if (!existing.zohoBillId) {
            await prisma.vendorBill.update({
              where: { id: existing.id },
              data: { zohoBillId: zb.bill_id },
            });
          }
          skipped++;
          continue;
        }

        const isVoid = String(zb.status || "").toLowerCase() === "void";
        await prisma.vendorBill.create({
          data: {
            vendorId: vendor.id,
            billNo: zb.bill_number,
            zohoBillId: zb.bill_id,
            billDate: new Date(zb.date),
            dueDate: zb.due_date ? new Date(zb.due_date) : new Date(zb.date),
            amount: round2(zb.total),
            paidAmount: 0,
            isVerified: false, // Flagged unverified until GRN / payment reconciliation completes!
            status: isVoid ? "VOID" : "PENDING",
            notes: `Synced from Zoho Books (Zoho open balance: ₹${round2(zb.balance).toLocaleString("en-IN")})`,
          },
        });
        billsImported++;
      } catch (e) {
        errors.push(`Bill ${zb.bill_number}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }

    // 2. Safe incremental vendor payment import (maps to target bills when Zoho provides bill allocations, else unallocated/advance!)
    const wantedPayments = new Set(body.importPaymentIds || []);
    for (const zp of zohoPayments.filter((p) => wantedPayments.has(p.payment_id))) {
      try {
        const vendor = resolveLocalVendor(zp.vendor_id, zp.vendor_name);
        if (!vendor) {
          errors.push(`Payment ${zp.payment_number || zp.payment_id}: vendor "${zp.vendor_name}" not mapped`);
          continue;
        }

        const allocs: Array<{ billId: string; amount: number }> = [];
        for (const ab of zp.bills || []) {
          if (!ab.amount_applied || ab.amount_applied <= 0) continue;
          const localBill = await prisma.vendorBill.findFirst({
            where: {
              vendorId: vendor.id,
              status: { not: "VOID" },
              OR: [
                ...(ab.bill_id ? [{ zohoBillId: ab.bill_id }] : []),
                ...(ab.bill_number ? [{ billNo: ab.bill_number }] : []),
              ],
            },
          });
          if (localBill) {
            allocs.push({ billId: localBill.id, amount: round2(ab.amount_applied) });
          }
        }

        const res = await prisma.$transaction((tx) =>
          recordVendorPaymentTx(tx, {
            vendorId: vendor.id,
            zohoPaymentId: zp.payment_id,
            amount: round2(zp.amount),
            paymentMode: mapZohoPaymentMode(zp.payment_mode),
            paymentDate: new Date(zp.date),
            referenceNo: zp.reference_number || zp.payment_number || zp.payment_id,
            notes: `Synced from Zoho Books (${zp.payment_id})`,
            isAdvance: allocs.length === 0,
            billAllocations: allocs,
            recordedById: user.id,
            recordedByName: user.name,
          })
        );
        if (res.duplicateSkipped) skipped++;
        else paymentsImported++;
      } catch (e) {
        errors.push(
          `Payment ${zp.payment_number || zp.payment_id}: ${e instanceof Error ? e.message : String(e)}`
        );
      }
    }

    // 3. Safe incremental vendor credit note import
    const wantedCredits = new Set(body.importCreditIds || []);
    for (const zc of zohoCredits.filter((c) => wantedCredits.has(c.vendor_credit_id))) {
      try {
        const vendor = resolveLocalVendor(zc.vendor_id, zc.vendor_name);
        if (!vendor) {
          errors.push(`Credit Note ${zc.vendor_credit_number}: vendor "${zc.vendor_name}" not mapped`);
          continue;
        }
        const existingCn = await prisma.vendorCredit.findFirst({
          where: {
            OR: [
              { zohoCreditId: zc.vendor_credit_id },
              { vendorId: vendor.id, creditNoteNo: zc.vendor_credit_number },
            ],
          },
        });
        if (existingCn) {
          skipped++;
          continue;
        }

        const linkedBill = zc.reference_number
          ? await prisma.vendorBill.findFirst({
              where: { vendorId: vendor.id, billNo: zc.reference_number, status: { not: "VOID" } },
              select: { id: true },
            })
          : null;

        await prisma.$transaction((tx) =>
          recordVendorCreditOrReturnTx(tx, {
            vendorId: vendor.id,
            docType: "CREDIT_NOTE",
            creditNoteNo: zc.vendor_credit_number,
            zohoCreditId: zc.vendor_credit_id,
            amount: round2(zc.total),
            creditDate: new Date(zc.date),
            billId: linkedBill?.id || null,
            reason: "Synced from Zoho Books",
            userId: user.id,
            userName: user.name,
          })
        );
        creditsImported++;
      } catch (e) {
        errors.push(`Credit Note ${zc.vendor_credit_number}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }

    const totalSynced = billsImported + paymentsImported + creditsImported;
    await prisma.syncLog.update({
      where: { id: syncLog.id },
      data: {
        status: errors.length > 0 ? (totalSynced > 0 ? "partial" : "failed") : "success",
        synced: totalSynced,
        failed: errors.length,
        errors: errors.length > 0 ? errors.join(" | ").slice(0, 1800) : null,
        completedAt: new Date(),
      },
    });

    log.info("zoho payables incremental sync completed", {
      syncLogId: syncLog.id,
      billsImported,
      paymentsImported,
      creditsImported,
      skipped,
      failed: errors.length,
    });

    return successResponse({
      syncLogId: syncLog.id,
      billsImported,
      paymentsImported,
      creditsImported,
      skipped,
      errors,
    });
  } catch (error) {
    if (syncLogId) {
      await prisma.syncLog
        .update({
          where: { id: syncLogId },
          data: {
            status: "failed",
            errors: error instanceof Error ? error.message : String(error),
            completedAt: new Date(),
          },
        })
        .catch((e) => log.warn("failed to update sync log error", { error: String(e) }));
    }
    if (error instanceof AuthError) return errorResponse(error.message, error.status);
    return errorResponse(
      error instanceof Error ? error.message : "Failed to run Zoho payables sync",
      500
    );
  }
}

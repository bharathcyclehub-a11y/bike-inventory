"use client";

import { useState, useEffect, useCallback, useMemo } from "react";
import {
  CheckCircle2,
  Plus,
  RefreshCw,
  Upload,
  Sparkles,
  X,
  Info,
  ChevronRight,
  Search,
  FileSpreadsheet,
  FileDown,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { WorkbenchHeader } from "@/components/ui/workbench";
import { ErrorBanner } from "@/components/ui/error-banner";
import { SkeletonList } from "@/components/ui/skeleton";
import { exportToExcel, exportToPDF, type ExportColumn } from "@/lib/export";
import { apiTry } from "@/lib/api-client";
import { usePermissions } from "@/lib/use-permissions";
import { createLogger } from "@/lib/logger";

const log = createLogger("accounts:gst");

type GstEntityCode = "HUB" | "CENTRE";

interface ZohoLiveBillRow {
  billId: string;
  billNumber: string;
  vendorName: string;
  vendorGstin: string;
  date: string;
  entity: GstEntityCode;
  locationName: string;
  status: string;
  taxableAmount: number;
  taxAmount: number;
  totalAmount: number;
  slabPercent: number;
  billKind?: "INVENTORY" | "NON_STOCK" | "MIXED";
  reconStatus: "MATCHED_2B" | "MISSING_IN_2B" | "TAX_VARIANCE" | "AWAITING_2B_UPLOAD";
}

interface GstReturnComparisonRow {
  id: string;
  entity: GstEntityCode;
  period: string;
  returnType: "GSTR_1" | "GSTR_2B" | "GSTR_3B";
  sectionLabel: string;
  booksCount: number;
  booksTaxable: number;
  booksTax: number;
  portalUploaded?: boolean;
  portalFileName?: string | null;
  portalUploadedAt?: string | null;
  portalCount: number;
  portalTaxable: number;
  portalTax: number;
  taxDifference: number;
  status: "MATCHED" | "MISMATCH" | "PENDING_PORTAL";
  note: string;
}

interface GstMismatchException {
  id: string;
  entity: GstEntityCode;
  period: string;
  category:
    | "INVOICE_MISSING_IN_2B"
    | "TAX_AMOUNT_VARIANCE"
    | "GSTR1_VS_3B_DIFFERENCE"
    | "BOOKS_ONLY_UNFILED"
    | "PORTAL_ONLY_UNRECORDED_BILL";
  partyName: string;
  partyGstin?: string;
  docRef: string;
  docDate: string;
  booksTaxable: number;
  booksTax: number;
  portalTaxable: number;
  portalTax: number;
  differenceAmount: number;
  itcImpact: "ELIGIBLE" | "HOLD_UNRESOLVED" | "OUTPUT_VARIANCE";
  resolutionNote: string;
  resolved: boolean;
}

interface GstEntitySummary {
  entity: GstEntityCode;
  entityName: string;
  gstin: string;
  period: string;
  outputInvoiceCount?: number;
  outputGrossTotal?: number;
  outputTaxable: number;
  outputCgst: number;
  outputSgst: number;
  outputIgst: number;
  outputTotalLiability: number;
  inwardBillCount?: number;
  inwardGrossTotal?: number;
  booksTotalItc: number;
  eligibleItc2bVerified: number;
  claimedItc?: number;
  nonStockBillCount?: number;
  nonStockRecordedItc?: number;
  unresolvedItcHold: number;
  ineligibleBlockedItc: number;
  netGstPayableCash: number;
  portal2bUploaded?: boolean;
  slabBreakdown: Array<{
    slabPercent: number;
    outwardTaxable: number;
    outwardTax: number;
    inwardTaxable: number;
    inwardItc: number;
  }>;
}

interface GstFilingEvidenceItem {
  id: string;
  entity: GstEntityCode;
  period: string;
  stage:
    | "GSTR_1"
    | "GSTR_2B_RECON"
    | "GSTR_3B"
    | "PMT_06_CHALLAN"
    | "DRC_03_VOLUNTARY";
  stageLabel: string;
  status: "PENDING_FILING" | "EVIDENCED_COMPLETE";
  arnNo: string | null;
  filingDate: string | null;
  challanNo: string | null;
  bsrCode: string | null;
  drc03Arn: string | null;
  drc03Reason: string | null;
  taxPaidAmount: number;
  evidenceNote: string;
  updatedBy: string;
  updatedAt: string;
}

interface GstPayload {
  period: string;
  entityFilter: string;
  zohoConnection?: {
    connected: boolean;
    organizationId: string;
    syncedAt: string;
    hubGstin: string;
    centreGstin: string;
  };
  guardrailNotice: string;
  summaries: GstEntitySummary[];
  comparisons: GstReturnComparisonRow[];
  mismatches: GstMismatchException[];
  filings: GstFilingEvidenceItem[];
  liveBills?: ZohoLiveBillRow[];
}

function formatINR(n: number) {
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 0,
  }).format(n || 0);
}

/* ============================================================================
   EXACT PETPOOJA (ATTENDO) 56x56 PASTEL SVG ICONS FOR GST DASHBOARD
   ============================================================================ */

function OutwardSalesIcon() {
  return (
    <svg width="56" height="56" viewBox="0 0 56 56" fill="none" xmlns="http://www.w3.org/2000/svg" className="shrink-0">
      <rect width="56" height="56" rx="8" fill="#EBF6FD" />
      <path d="M18 36L25 29L30 34L39 23" stroke="#0089DE" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M33 23H39V29" stroke="#0089DE" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" />
      <rect x="15" y="16" width="26" height="24" rx="3" stroke="#0089DE" strokeWidth="2.25" />
    </svg>
  );
}

function OutputGstIcon() {
  return (
    <svg width="57" height="56" viewBox="0 0 57 56" fill="none" xmlns="http://www.w3.org/2000/svg" className="shrink-0">
      <rect x="0.4" width="56" height="56" rx="8" fill="#F4F4FF" />
      <path d="M21 18H36C37.1046 18 38 18.8954 38 20V38L34.5 35.5L31.5 38L28.5 35.5L25.5 38L22.5 35.5L19 38V20C19 18.8954 19.8954 18 21 18Z" stroke="#8280FF" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M24 24H33M24 29H30" stroke="#8280FF" strokeWidth="2.25" strokeLinecap="round" />
    </svg>
  );
}

function EligibleItcIcon() {
  return (
    <svg width="57" height="56" viewBox="0 0 57 56" fill="none" xmlns="http://www.w3.org/2000/svg" className="shrink-0">
      <rect x="0.8" width="56" height="56" rx="8" fill="#EDF8F3" />
      <path d="M28.8 16L39.8 21V28.5C39.8 35.2 35.1 40.8 28.8 42.5C22.5 40.8 17.8 35.2 17.8 28.5V21L28.8 16Z" stroke="#039855" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M24.3 28.8L27.5 32L34.3 25.2" stroke="#039855" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function HoldItcIcon() {
  return (
    <svg width="57" height="56" viewBox="0 0 57 56" fill="none" xmlns="http://www.w3.org/2000/svg" className="shrink-0">
      <rect x="0.6" width="56" height="56" rx="8" fill="#FEF3EB" />
      <path d="M28.5999 41.3334C35.9637 41.3334 41.9333 35.3638 41.9333 28C41.9333 20.6362 35.9637 14.6667 28.5999 14.6667C21.2361 14.6667 15.2666 20.6362 15.2666 28C15.2666 35.3638 21.2361 41.3334 28.5999 41.3334Z" stroke="#F38525" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M28.6 20V28L33.9333 30.6667" stroke="#F38525" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function NetPayableIcon() {
  return (
    <svg width="57" height="56" viewBox="0 0 57 56" fill="none" xmlns="http://www.w3.org/2000/svg" className="shrink-0">
      <rect x="0.2" width="56" height="56" rx="8" fill="#FFF5F6" />
      <path d="M22 20H35M22 25.5H35M29.5 37L22 29.5H27C30.5 29.5 32.5 27.5 32.5 24.5C32.5 21.5 30.5 20 27 20" stroke="#C52031" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function PetpoojaNoDataBagIcon() {
  return (
    <svg width="96" height="96" viewBox="0 0 111 110" fill="none" xmlns="http://www.w3.org/2000/svg">
      <circle cx="55.5" cy="55" r="55" fill="#F2F9FF" />
      <rect width="55" height="55" transform="translate(28 28)" fill="#F2F9FF" />
      <path d="M43.0391 41.105V36.3217C43.0391 34.418 44.5967 32.8604 46.5004 32.8604H64.4996C66.4034 32.8604 67.9609 34.418 67.9609 36.3217V41.105" stroke="#91CCF2" strokeWidth="2.8" strokeMiterlimit="22.9256" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M79.2402 56.5742V74.9165C79.2402 76.6886 77.7897 78.1392 76.0176 78.1392H34.9824C33.2103 78.1392 31.7598 76.689 31.7598 74.9165V56.6816" stroke="#91CCF2" strokeWidth="2.8" strokeMiterlimit="22.9256" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M51.2031 61.9985C39.8391 61.3487 29.6113 58.0991 29.6113 52.2497V44.623C29.6113 42.8481 31.0589 41.4004 32.834 41.4004H78.166C79.9409 41.4004 81.3887 42.8482 81.3887 44.623V52.2497C81.3887 58.1358 71.0317 61.3893 59.582 62.0105" stroke="#91CCF2" strokeWidth="2.8" strokeMiterlimit="22.9256" strokeLinecap="round" strokeLinejoin="round" />
      <path fillRule="evenodd" clipRule="evenodd" d="M51.5254 58.8027H59.4746V62.5088C59.4746 64.5471 57.8069 66.2148 55.7686 66.2148H55.2314C53.1931 66.2148 51.5254 64.5471 51.5254 62.5088V58.8027Z" stroke="#91CCF2" strokeWidth="2.8" strokeMiterlimit="22.9256" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

const GST_EXPORT_COLUMNS: ExportColumn[] = [
  { header: "Entity", key: "entity" },
  { header: "GSTIN", key: "gstin" },
  { header: "Output Taxable", key: "outputTaxable" },
  { header: "Output GST Liability", key: "outputTotalLiability" },
  { header: "Books Total ITC", key: "booksTotalItc" },
  { header: "Eligible ITC (2B Verified)", key: "eligibleItc2bVerified" },
  { header: "Unresolved ITC (Hold)", key: "unresolvedItcHold" },
  { header: "Net Cash Payable", key: "netGstPayableCash" },
];

type MainGstView = "gst_dashboard" | "recon_comparison" | "slab_summary" | "filing_arns";

export default function GstReconciliationHubPage() {
  const { canView, loading: permsLoading } = usePermissions();
  if (permsLoading) {
    return (
      <div className="py-4">
        <SkeletonList count={5} type="card" />
      </div>
    );
  }
  if (!canView("gst_reconciliation")) {
    return (
      <div className="text-center py-12">
        <p className="text-sm font-semibold text-red-600">Access Denied</p>
        <p className="text-xs text-slate-500 mt-1">
          You do not have permission to view GST Reconciliation &amp; Statutory Filings.
        </p>
      </div>
    );
  }
  return <GstReconciliationHubScreen />;
}

function GstReconciliationHubScreen() {
  const [period, setPeriod] = useState("2026-11");
  const [entityFilter, setEntityFilter] = useState<"ALL" | "HUB" | "CENTRE">("ALL");
  const [mainView, setMainView] = useState<MainGstView>("gst_dashboard");

  // Petpooja Quick GST Summary states
  const [activeSlabTab, setActiveSlabTab] = useState<"ALL" | "HUB" | "CENTRE" | "SLAB_18" | "SLAB_12" | "SLAB_5">("ALL");
  const [activeBillReconFilter, setActiveBillReconFilter] = useState<
    "ALL" | "MATCHED_2B" | "VARIANCE_OR_MISSING" | "AWAITING_2B_UPLOAD"
  >("ALL");
  const [searchQuery, setSearchQuery] = useState("");

  // Slide-Over Drawers
  const [overviewDrawer, setOverviewDrawer] = useState<
    null | "OUTPUT_LIABILITY" | "ELIGIBLE_ITC" | "HOLD_ITC"
  >(null);
  const [selectedBillDetail, setSelectedBillDetail] = useState<ZohoLiveBillRow | null>(
    null
  );

  const [data, setData] = useState<GstPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [syncingZoho, setSyncingZoho] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [flash, setFlash] = useState<string | null>(null);

  // Upload GST Portal Return Modal/Drawer
  const [showUploadPortal, setShowUploadPortal] = useState(false);
  const [uploadEntity, setUploadEntity] = useState<GstEntityCode>("HUB");
  const [uploadReturnType, setUploadReturnType] = useState<
    "GSTR_2B" | "GSTR_1" | "GSTR_3B"
  >("GSTR_2B");
  const [uploadFileName, setUploadFileName] = useState("");
  const [uploadRawContent, setUploadRawContent] = useState("");
  const [manualTaxableTotal, setManualTaxableTotal] = useState("");
  const [manualTaxTotal, setManualTaxTotal] = useState("");
  const [uploadingPortal, setUploadingPortal] = useState(false);

  // Add manual mismatch form
  const [showAddMismatch, setShowAddMismatch] = useState(false);
  const [mmEntity, setMmEntity] = useState<GstEntityCode>("HUB");
  const [mmCategory, setMmCategory] = useState<GstMismatchException["category"]>(
    "INVOICE_MISSING_IN_2B"
  );
  const [mmPartyName, setMmPartyName] = useState("");
  const [mmDocRef, setMmDocRef] = useState("");
  const [mmBooksTaxable, setMmBooksTaxable] = useState("");
  const [mmBooksTax, setMmBooksTax] = useState("");
  const [mmPortalTaxable, setMmPortalTaxable] = useState("0");
  const [mmPortalTax, setMmPortalTax] = useState("0");
  const [mmNote, setMmNote] = useState("");
  const [submittingMm, setSubmittingMm] = useState(false);

  // Filing evidence form
  const [showFilingForm, setShowFilingForm] = useState(false);
  const [filEntity, setFilEntity] = useState<GstEntityCode>("HUB");
  const [filStage, setFilStage] =
    useState<GstFilingEvidenceItem["stage"]>("GSTR_3B");
  const [filArn, setFilArn] = useState("");
  const [filChallan, setFilChallan] = useState("");
  const [filBsr, setFilBsr] = useState("0510321");
  const [filDrc03Arn, setFilDrc03Arn] = useState("");
  const [filDrc03Reason, setFilDrc03Reason] = useState("");
  const [filTaxPaid, setFilTaxPaid] = useState("");
  const [filNote, setFilNote] = useState("");
  const [submittingFil, setSubmittingFil] = useState(false);

  const fetchGstData = useCallback(async () => {
    setLoading(true);
    setError(null);
    const { data: res, error: err } = await apiTry<GstPayload>(
      `/api/accounts/gst?period=${encodeURIComponent(period)}&entity=${encodeURIComponent(entityFilter)}`
    );
    if (err) {
      log.error("Failed to fetch GST hub", { message: err });
      setData((curr) => {
        if (!curr) setError(err);
        return curr;
      });
    } else if (res) {
      setData(res);
      setError(null);
    }
    setLoading(false);
  }, [period, entityFilter]);

  useEffect(() => {
    fetchGstData();
  }, [fetchGstData]);

  async function handleSyncLiveZoho() {
    setSyncingZoho(true);
    setError(null);
    const { data: res, error: err } = await apiTry<{
      hubInvoiceCount?: number;
      centreInvoiceCount?: number;
      billCount?: number;
    }>("/api/accounts/gst", {
      method: "POST",
      body: JSON.stringify({
        action: "sync_live_zoho_books",
        period,
      }),
    });
    setSyncingZoho(false);
    if (err) {
      setError(err);
      return;
    }
    setFlash(
      `Synced live from Zoho Books (#60025709765): ${res?.hubInvoiceCount ?? 0} BCH Hub Invoices, ${res?.centreInvoiceCount ?? 0} BCC Centre Invoices, and ${res?.billCount ?? 0} Vendor Purchase Bills!`
    );
    await fetchGstData();
  }

  async function handlePortalFileSelect(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploadFileName(file.name);

    const lower = file.name.toLowerCase();
    if (lower.endsWith(".xlsx") || lower.endsWith(".xls")) {
      try {
        const XLSX = await import("xlsx");
        const buf = await file.arrayBuffer();
        const wb = XLSX.read(buf, { type: "array" });
        const b2bSheetName =
          wb.SheetNames.find((n) => /b2b|invoice|bill/i.test(n)) || wb.SheetNames[0];
        const ws = wb.Sheets[b2bSheetName];
        const jsonRows = XLSX.utils.sheet_to_json(ws);
        setUploadRawContent(JSON.stringify(jsonRows, null, 2));
      } catch (ex) {
        log.error("Failed to parse Excel GST portal file", {
          message: ex instanceof Error ? ex.message : String(ex),
        });
      }
      return;
    }

    const text = await file.text();
    setUploadRawContent(text);
  }

  async function handleUploadPortalReturn(e: React.FormEvent) {
    e.preventDefault();
    setUploadingPortal(true);
    setError(null);

    const { data: res, error: err } = await apiTry<{
      aiVerdict?: string;
    }>("/api/accounts/gst", {
      method: "POST",
      body: JSON.stringify({
        action: "upload_gst_portal_return",
        period,
        entity: uploadEntity,
        returnType: uploadReturnType,
        fileName:
          uploadFileName || `${uploadReturnType}-${uploadEntity}-${period}.json`,
        rawContent: uploadRawContent,
        manualTaxableTotal: manualTaxableTotal ? Number(manualTaxableTotal) : undefined,
        manualTaxTotal: manualTaxTotal ? Number(manualTaxTotal) : undefined,
      }),
    });

    setUploadingPortal(false);
    if (err) {
      setError(err);
      return;
    }

    setShowUploadPortal(false);
    setUploadRawContent("");
    setUploadFileName("");
    setManualTaxableTotal("");
    setManualTaxTotal("");
    setFlash(
      res?.aiVerdict ||
        `Uploaded ${uploadReturnType} portal file and ran AI reconciliation!`
    );
    await fetchGstData();
  }

  async function handleResolveMismatch(mm: GstMismatchException) {
    setError(null);
    const { error: err } = await apiTry("/api/accounts/gst", {
      method: "POST",
      body: JSON.stringify({
        action: "resolve_mismatch",
        period,
        mismatchId: mm.id,
        resolved: !mm.resolved,
        resolutionNote: mm.resolved
          ? mm.resolutionNote
          : `${mm.resolutionNote} (Verified & reconciled by Accountant)`,
      }),
    });
    if (err) {
      setError(err);
      return;
    }
    setFlash(
      `Mismatch ${mm.docRef} marked as ${!mm.resolved ? "Resolved" : "Open"}.`
    );
    await fetchGstData();
  }

  async function handleRecordMismatch(e: React.FormEvent) {
    e.preventDefault();
    if (!mmPartyName.trim() || !mmDocRef.trim()) return;
    setSubmittingMm(true);
    setError(null);
    const { error: err } = await apiTry("/api/accounts/gst", {
      method: "POST",
      body: JSON.stringify({
        action: "record_mismatch",
        period,
        entity: mmEntity,
        category: mmCategory,
        partyName: mmPartyName,
        docRef: mmDocRef,
        booksTaxable: Number(mmBooksTaxable || 0),
        booksTax: Number(mmBooksTax || 0),
        portalTaxable: Number(mmPortalTaxable || 0),
        portalTax: Number(mmPortalTax || 0),
        resolutionNote:
          mmNote ||
          "Logged during monthly GSTR-1/2B/3B comparison; portal figures preserved read-only.",
      }),
    });
    setSubmittingMm(false);
    if (err) {
      setError(err);
      return;
    }
    setShowAddMismatch(false);
    setMmPartyName("");
    setMmDocRef("");
    setMmBooksTaxable("");
    setMmBooksTax("");
    setFlash(`Logged GST mismatch for ${mmDocRef} (${mmEntity}).`);
    await fetchGstData();
  }

  async function handleRecordFiling(e: React.FormEvent) {
    e.preventDefault();
    setSubmittingFil(true);
    setError(null);
    const { error: err } = await apiTry("/api/accounts/gst", {
      method: "POST",
      body: JSON.stringify({
        action: "record_filing_evidence",
        period,
        entity: filEntity,
        stage: filStage,
        arnNo: filArn || null,
        challanNo: filChallan || null,
        bsrCode: filBsr || null,
        drc03Arn: filDrc03Arn || null,
        drc03Reason: filDrc03Reason || null,
        taxPaidAmount: Number(filTaxPaid || 0),
        evidenceNote:
          filNote || "Return ARN / Challan evidence verified and archived.",
      }),
    });
    setSubmittingFil(false);
    if (err) {
      setError(err);
      return;
    }
    setShowFilingForm(false);
    setFilArn("");
    setFilChallan("");
    setFilDrc03Arn("");
    setFilTaxPaid("");
    setFlash(`Saved ${filStage} filing evidence for ${filEntity} (${period}).`);
    await fetchGstData();
  }

  const summaries = useMemo(() => data?.summaries ?? [], [data]);
  const comparisons = useMemo(() => data?.comparisons ?? [], [data]);
  const mismatches = useMemo(() => data?.mismatches ?? [], [data]);
  const filings = useMemo(() => data?.filings ?? [], [data]);
  const liveBills = useMemo(() => data?.liveBills ?? [], [data]);

  const totalOutwardGross = summaries.reduce(
    (s, r) => s + (r.outputGrossTotal ?? 0),
    0
  );
  const totalOutwardInvoices = summaries.reduce(
    (s, r) => s + (r.outputInvoiceCount ?? 0),
    0
  );
  const totalOutputLiability = summaries.reduce(
    (s, r) => s + r.outputTotalLiability,
    0
  );
  const totalBooksItc = summaries.reduce((s, r) => s + r.booksTotalItc, 0);
  const totalEligibleItc = summaries.reduce(
    (s, r) => s + r.eligibleItc2bVerified,
    0
  );
  const totalClaimedItc = summaries.reduce((s, r) => s + (r.claimedItc ?? 0), 0);
  const totalUnresolvedItc = summaries.reduce(
    (s, r) => s + r.unresolvedItcHold,
    0
  );
  const totalNetPayable = summaries.reduce(
    (s, r) => s + r.netGstPayableCash,
    0
  );

  // Filter bills by activeSlabTab
  const tabFilteredBills = useMemo(() => {
    return liveBills.filter((b) => {
      if (activeSlabTab === "HUB" && b.entity !== "HUB") return false;
      if (activeSlabTab === "CENTRE" && b.entity !== "CENTRE") return false;
      if (activeSlabTab === "SLAB_18" && b.slabPercent !== 18) return false;
      if (activeSlabTab === "SLAB_12" && b.slabPercent !== 12) return false;
      if (activeSlabTab === "SLAB_5" && b.slabPercent !== 5) return false;
      return true;
    });
  }, [liveBills, activeSlabTab]);

  // Build Petpooja Colored-Dot Status Sub-Cards for Quick GST & Bills Summary
  const billStatusSubCards = useMemo(() => {
    const allCount = tabFilteredBills.length;
    const matchedCount = tabFilteredBills.filter(
      (b) => b.reconStatus === "MATCHED_2B"
    ).length;
    const varianceOrMissingCount = tabFilteredBills.filter(
      (b) =>
        b.reconStatus === "MISSING_IN_2B" || b.reconStatus === "TAX_VARIANCE"
    ).length;
    const awaitingCount = tabFilteredBills.filter(
      (b) => b.reconStatus === "AWAITING_2B_UPLOAD"
    ).length;

    return [
      {
        id: "ALL" as const,
        label: "Zoho Purchase Bills",
        color: "0089DE",
        count: allCount,
      },
      {
        id: "MATCHED_2B" as const,
        label: "Matched in GSTR-2B",
        color: "039855",
        count: matchedCount,
      },
      {
        id: "VARIANCE_OR_MISSING" as const,
        label: "Missing / Variance in 2B",
        color: "FF776E",
        count: varianceOrMissingCount,
      },
      {
        id: "AWAITING_2B_UPLOAD" as const,
        label: "Awaiting 2B Upload",
        color: "DC9203",
        count: awaitingCount,
      },
    ];
  }, [tabFilteredBills]);

  const displayedBills = useMemo(() => {
    return tabFilteredBills.filter((b) => {
      if (activeBillReconFilter === "MATCHED_2B" && b.reconStatus !== "MATCHED_2B")
        return false;
      if (
        activeBillReconFilter === "VARIANCE_OR_MISSING" &&
        b.reconStatus !== "MISSING_IN_2B" &&
        b.reconStatus !== "TAX_VARIANCE"
      )
        return false;
      if (
        activeBillReconFilter === "AWAITING_2B_UPLOAD" &&
        b.reconStatus !== "AWAITING_2B_UPLOAD"
      )
        return false;

      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase();
        return (
          b.vendorName.toLowerCase().includes(q) ||
          b.billNumber.toLowerCase().includes(q) ||
          b.vendorGstin.toLowerCase().includes(q) ||
          b.locationName.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [tabFilteredBills, activeBillReconFilter, searchQuery]);

  return (
    <div className="space-y-4 text-slate-900">
      {/* ====================================================================
          STITCH WORKBENCH HEADER + MODULE PILLS
          ==================================================================== */}
      <WorkbenchHeader
        backHref="/accounts"
        backLabel="Accounts Hub"
        eyebrow="Statutory Compliance · Zoho Books Live"
        title="GST Reconciliation & ITC Hub"
        badge={
          <Badge variant="success" className="gap-1.5 tabular-nums">
            <span className="h-1.5 w-1.5 rounded-full bg-green-600" />
            BCH &amp; BCC Live (#{data?.zohoConnection?.organizationId || "60025709765"})
          </Badge>
        }
        subtitle="Compare live Zoho Books sales & inward bills against gst.gov.in GSTR-1 / 2B / 3B returns."
        actions={
          <div className="flex items-center gap-1.5 flex-wrap">
            <Button
              type="button"
              variant="primary"
              size="sm"
              onClick={() => setShowUploadPortal(!showUploadPortal)}
              className="min-h-[40px] gap-1.5"
            >
              <Upload className="h-3.5 w-3.5" />
              <span>Upload 2B / Return</span>
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleSyncLiveZoho}
              disabled={syncingZoho}
              className="min-h-[40px] gap-1.5"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${syncingZoho ? "animate-spin" : ""}`} />
              <span>Sync Zoho</span>
            </Button>
            <button
              type="button"
              onClick={() =>
                exportToExcel(
                  summaries as unknown as Record<string, unknown>[],
                  GST_EXPORT_COLUMNS,
                  `GST-Summary-${period}`
                )
              }
              title="Export to Excel"
              aria-label="Export to Excel"
              className="min-h-[40px] min-w-[40px] rounded-lg bg-green-50 hover:bg-green-100 text-green-700 border border-green-200 flex items-center justify-center transition-colors cursor-pointer"
            >
              <FileSpreadsheet className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() =>
                exportToPDF(
                  `Bharath Cycle Hub & Centre — Live GST Summary (${period})`,
                  summaries as unknown as Record<string, unknown>[],
                  GST_EXPORT_COLUMNS,
                  `GST-Summary-${period}`
                )
              }
              title="Export to PDF"
              aria-label="Export to PDF"
              className="min-h-[40px] min-w-[40px] rounded-lg bg-red-50 hover:bg-red-100 text-red-700 border border-red-200 flex items-center justify-center transition-colors cursor-pointer"
            >
              <FileDown className="h-4 w-4" />
            </button>
          </div>
        }
      />

      {/* Module Sub-Navigation Bar */}
      <div
        role="group"
        aria-label="GST reconciliation views"
        className="rounded-lg border border-slate-200 bg-white p-1.5 flex items-center gap-1 overflow-x-auto scrollbar-hide"
      >
        {[
          { id: "gst_dashboard", label: "Dashboard" },
          { id: "recon_comparison", label: `2B Tally (${mismatches.length})` },
          { id: "slab_summary", label: "Slabs" },
          { id: "filing_arns", label: `Filings (${filings.length})` },
        ].map((tab) => {
          const active = mainView === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              aria-pressed={active}
              onClick={() => setMainView(tab.id as MainGstView)}
              className={`min-h-[40px] px-3.5 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap tabular-nums focus-ring ${
                active
                  ? "bg-[#185ad8] text-white shadow-xs"
                  : "text-slate-600 hover:text-slate-900 hover:bg-slate-100"
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* Upload GST Portal Return Drawer Form */}
      {showUploadPortal && (
        <form
          onSubmit={handleUploadPortalReturn}
          className="bg-white rounded-xl border border-[#0089DE]/35 p-4 mb-4 shadow-xs space-y-3"
        >
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Sparkles className="h-4 w-4 text-[#0089DE]" />
              <div>
                <h3 className="text-sm font-bold text-[#212529]">
                  Upload Downloaded GST Portal Return (`GSTR-2B` / `GSTR-1` / `GSTR-3B`)
                </h3>
                <p className="text-xs text-[#6C757D]">
                  Upload your `.json`, `.xlsx` / `.xls` Excel, or `.csv` file downloaded from `gst.gov.in`. The system automatically reconciles every bill/invoice against live Zoho Books (`#60025709765`).
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setShowUploadPortal(false)}
              className="text-[#6C757D] hover:text-[#212529]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="block text-[11px] font-semibold text-[#495057] mb-1">
                1. Select Entity (GSTIN)
              </label>
              <select
                value={uploadEntity}
                onChange={(e) => setUploadEntity(e.target.value as GstEntityCode)}
                className="w-full h-9 rounded-lg border border-[#E5E9F2] bg-[#F8FAFC] px-2.5 text-xs font-medium text-[#212529]"
              >
                <option value="HUB">BCH Hub — 29AMVPI3949R1ZQ</option>
                <option value="CENTRE">BCC Centre — 29DDZPS7231C1ZW</option>
              </select>
            </div>

            <div>
              <label className="block text-[11px] font-semibold text-[#495057] mb-1">
                2. Select Return Type
              </label>
              <select
                value={uploadReturnType}
                onChange={(e) =>
                  setUploadReturnType(
                    e.target.value as "GSTR_2B" | "GSTR_1" | "GSTR_3B"
                  )
                }
                className="w-full h-9 rounded-lg border border-[#E5E9F2] bg-[#F8FAFC] px-2.5 text-xs font-medium text-[#212529]"
              >
                <option value="GSTR_2B">GSTR-2B (Inward ITC Reconciliation)</option>
                <option value="GSTR_1">GSTR-1 (Outward Sales Return)</option>
                <option value="GSTR_3B">GSTR-3B (Monthly Summary Return)</option>
              </select>
            </div>

            <div>
              <label className="block text-[11px] font-semibold text-[#495057] mb-1">
                3. Choose Portal File (`.json`, `.xlsx`, `.csv`)
              </label>
              <input
                type="file"
                accept=".json,.xlsx,.xls,.csv,.txt"
                onChange={handlePortalFileSelect}
                className="w-full h-9 rounded-lg border border-[#E5E9F2] bg-[#F8FAFC] px-2 py-1 text-xs"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="sm:col-span-2">
              <label className="block text-[11px] font-semibold text-[#495057] mb-1">
                Or Paste Portal JSON / CSV Rows Directly
              </label>
              <textarea
                rows={3}
                value={uploadRawContent}
                onChange={(e) => setUploadRawContent(e.target.value)}
                placeholder="Paste GSTR-2B / GSTR-1 JSON from gst.gov.in or CSV rows: BillNo,VendorName,GSTIN,Date,Taxable,Tax"
                className="w-full rounded-lg border border-[#E5E9F2] bg-[#F8FAFC] p-2 font-mono text-xs"
              />
            </div>
            <div className="space-y-2">
              <div>
                <label className="block text-[11px] font-semibold text-[#495057] mb-1">
                  Optional: Portal Summary Taxable (₹)
                </label>
                <Input
                  type="number"
                  value={manualTaxableTotal}
                  onChange={(e) => setManualTaxableTotal(e.target.value)}
                  placeholder="Summary Taxable (₹)"
                />
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-[#495057] mb-1">
                  Optional: Portal Summary GST Tax (₹)
                </label>
                <Input
                  type="number"
                  value={manualTaxTotal}
                  onChange={(e) => setManualTaxTotal(e.target.value)}
                  placeholder="Summary GST Tax (₹)"
                />
              </div>
            </div>
          </div>

          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setShowUploadPortal(false)}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={uploadingPortal}
              className="bg-[#0089DE] hover:bg-[#0073BD] text-white"
            >
              <Sparkles className="h-3.5 w-3.5 mr-1.5" />
              {uploadingPortal
                ? "Reconciling with Zoho Books..."
                : "Upload & Run AI Reconciliation"}
            </Button>
          </div>
        </form>
      )}

      {error && <ErrorBanner message={error} onRetry={fetchGstData} />}

      {flash && (
        <div className="mb-4 rounded-xl border border-[#039855]/25 bg-[#EDF8F3] px-4 py-2.5 text-xs font-medium text-[#039855] flex items-center justify-between">
          <span className="flex items-center gap-2">
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            {flash}
          </span>
          <button
            type="button"
            onClick={() => setFlash(null)}
            className="text-[11px] font-bold underline ml-4"
          >
            Dismiss
          </button>
        </div>
      )}

      {loading ? (
        <SkeletonList count={6} />
      ) : (
        <>
          {/* ================================================================
              SECTION 1: EXACT PETPOOJA 5-CARD `OverviewDashCard` STRIP
              ================================================================ */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3.5 mb-4">
            {/* Card 1: Outward Sales (Zoho Invoices) */}
            <div
              className="bg-white rounded-xl border border-[#E5E9F2] p-4 shadow-[0_1px_2px_rgba(16,24,40,0.03)] hover:border-[#0089DE]/40 transition-all flex items-center gap-3.5"
              title={`Total Outward Sales across ${totalOutwardInvoices} Zoho Books Invoices`}
            >
              <OutwardSalesIcon />
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 text-[13px] font-medium text-[#6C757D]">
                  <span className="truncate">Zoho Sales ({totalOutwardInvoices})</span>
                  <Info className="h-3.5 w-3.5 text-[#98A2B3] shrink-0" />
                </div>
                <div className="text-xl font-bold text-[#212529] mt-0.5 truncate">
                  {formatINR(totalOutwardGross)}
                </div>
              </div>
            </div>

            {/* Card 2: Output GST Liability (Clickable Drawer) */}
            <button
              type="button"
              onClick={() => setOverviewDrawer("OUTPUT_LIABILITY")}
              className="bg-white rounded-xl border border-[#E5E9F2] p-4 shadow-[0_1px_2px_rgba(16,24,40,0.03)] hover:border-[#8280FF]/50 hover:bg-[#F4F4FF]/30 transition-all flex items-center gap-3.5 text-left cursor-pointer"
            >
              <OutputGstIcon />
              <div className="flex-1 min-w-0">
                <div className="flex items-center justify-between text-[13px] font-medium text-[#6C757D]">
                  <span className="truncate">Output GST</span>
                  <ChevronRight className="h-3.5 w-3.5 text-[#98A2B3] shrink-0" />
                </div>
                <div className="text-xl font-bold text-[#212529] mt-0.5">
                  {formatINR(totalOutputLiability)}
                </div>
              </div>
            </button>

            {/* Card 3: Books Inward ITC (25 Bills - Clickable Drawer) */}
            <button
              type="button"
              onClick={() => setOverviewDrawer("ELIGIBLE_ITC")}
              title={`Total Zoho Books ITC: ${formatINR(totalBooksItc)} | Eligible ITC: ${formatINR(totalEligibleItc)}`}
              className="bg-white rounded-xl border border-[#E5E9F2] p-4 shadow-[0_1px_2px_rgba(16,24,40,0.03)] hover:border-[#039855]/50 hover:bg-[#EDF8F3]/25 transition-all flex items-center gap-3.5 text-left cursor-pointer"
            >
              <EligibleItcIcon />
              <div className="flex-1 min-w-0">
                <div className="flex items-center justify-between text-[13px] font-medium text-[#6C757D]">
                  <span className="truncate">Inward ITC ({liveBills.length} Bills)</span>
                  <ChevronRight className="h-3.5 w-3.5 text-[#98A2B3] shrink-0" />
                </div>
                <div className="text-xl font-bold text-[#039855] mt-0.5">
                  {formatINR(totalEligibleItc)}
                </div>
                <div className="text-[10px] text-[#6C757D] mt-0.5 truncate">
                  Recorded {formatINR(totalBooksItc)} · Claimed {formatINR(totalClaimedItc)}
                </div>
              </div>
            </button>

            {/* Card 4: Unresolved ITC (On Hold - Clickable Drawer) */}
            <button
              type="button"
              onClick={() => setOverviewDrawer("HOLD_ITC")}
              className="bg-white rounded-xl border border-[#E5E9F2] p-4 shadow-[0_1px_2px_rgba(16,24,40,0.03)] hover:border-[#F38525]/50 hover:bg-[#FEF3EB]/25 transition-all flex items-center gap-3.5 text-left cursor-pointer"
            >
              <HoldItcIcon />
              <div className="flex-1 min-w-0">
                <div className="flex items-center justify-between text-[13px] font-medium text-[#6C757D]">
                  <span className="truncate">Unresolved ITC</span>
                  <ChevronRight className="h-3.5 w-3.5 text-[#98A2B3] shrink-0" />
                </div>
                <div className="text-xl font-bold text-[#212529] mt-0.5">
                  {formatINR(totalUnresolvedItc)}
                </div>
              </div>
            </button>

            {/* Card 5: Net GST Cash Payable */}
            <div
              className="bg-white rounded-xl border border-[#E5E9F2] p-4 shadow-[0_1px_2px_rgba(16,24,40,0.03)] hover:border-[#C52031]/40 transition-all flex items-center gap-3.5"
              title={`Output GST (${formatINR(totalOutputLiability)}) minus Eligible ITC (${formatINR(totalEligibleItc)})`}
            >
              <NetPayableIcon />
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 text-[13px] font-medium text-[#6C757D]">
                  <span className="truncate">Net GST Payable</span>
                  <Info className="h-3.5 w-3.5 text-[#98A2B3] shrink-0" />
                </div>
                <div className="text-xl font-bold text-[#C52031] mt-0.5">
                  {formatINR(totalNetPayable)}
                </div>
              </div>
            </div>
          </div>

          {/* ================================================================
              VIEW 1: PETPOOJA-STYLE GST & PURCHASE BILLS DASHBOARD
              ================================================================ */}
          {mainView === "gst_dashboard" && (
            <div className="space-y-4">
              {/* QUICK GST & PURCHASE BILLS SUMMARY CARD */}
              <div className="bg-white rounded-xl border border-[#E5E9F2] shadow-[0_1px_3px_rgba(16,24,40,0.04)] overflow-hidden">
                {/* Card Header */}
                <div className="px-4 py-3 border-b border-[#E5E9F2] flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2">
                    <h2
                      id="quick-gst-bills-heading"
                      className="text-[16px] font-bold text-[#212529]"
                    >
                      Quick GST & Purchase Bills Summary
                    </h2>
                    <span className="text-sm font-semibold text-[#0089DE]">
                      ({period})
                    </span>
                  </div>

                  <search aria-label="Search GST bills and select period" className="flex flex-wrap items-center gap-2">
                    <div className="relative w-52 sm:w-64">
                      <Search className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                      <input
                        type="text"
                        value={searchQuery}
                        autoCorrect="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        placeholder="Search vendor, GSTIN, bill no..."
                        className="w-full min-h-[40px] pl-8 pr-3 rounded-lg border border-slate-300 bg-white text-xs text-slate-900 focus:outline-none focus:border-slate-900"
                      />
                    </div>

                    <input
                      type="month"
                      value={period}
                      onChange={(e) => setPeriod(e.target.value)}
                      className="min-h-[40px] rounded-lg border border-slate-300 bg-white px-2.5 text-xs font-medium text-slate-900 tabular-nums"
                    />

                    <div className="inline-flex rounded-lg border border-slate-200 bg-slate-100 p-0.5 text-xs">
                      {(["ALL", "HUB", "CENTRE"] as const).map((ent) => (
                        <button
                          key={ent}
                          type="button"
                          aria-pressed={entityFilter === ent}
                          onClick={() => setEntityFilter(ent)}
                          className={`min-h-[36px] rounded-md px-2.5 py-1 font-semibold transition-colors ${
                            entityFilter === ent
                              ? "bg-[#185ad8] text-white"
                              : "text-slate-600 hover:text-slate-900"
                          }`}
                        >
                          {ent === "ALL" ? "Both" : ent === "HUB" ? "BCH Hub" : "BCC Centre"}
                        </button>
                      ))}
                    </div>
                  </search>
                </div>

                {/* Horizontal Branch & Slab Tablist (`ps-nav nav with-border`) */}
                <div
                  role="tablist"
                  aria-label="Zoho Books GST Branches and Tax Slabs"
                  className="flex items-center overflow-x-auto border-b border-[#E5E9F2] px-4 bg-white scrollbar-none"
                >
                  {[
                    { id: "ALL", label: "All Bills", count: liveBills.length },
                    {
                      id: "HUB",
                      label: "BCH Hub (29AMVPI3949R1ZQ)",
                      count: liveBills.filter((b) => b.entity === "HUB").length,
                    },
                    {
                      id: "CENTRE",
                      label: "BCC Centre (29DDZPS7231C1ZW)",
                      count: liveBills.filter((b) => b.entity === "CENTRE").length,
                    },
                    {
                      id: "SLAB_18",
                      label: "18% GST Slab",
                      count: liveBills.filter((b) => b.slabPercent === 18).length,
                    },
                    {
                      id: "SLAB_12",
                      label: "12% GST Slab",
                      count: liveBills.filter((b) => b.slabPercent === 12).length,
                    },
                    {
                      id: "SLAB_5",
                      label: "5% GST Slab",
                      count: liveBills.filter((b) => b.slabPercent === 5).length,
                    },
                  ].map((tab) => {
                    const isSelected = activeSlabTab === tab.id;
                    return (
                      <button
                        key={tab.id}
                        type="button"
                        role="tab"
                        aria-selected={isSelected}
                        onClick={() =>
                          setActiveSlabTab(tab.id as typeof activeSlabTab)
                        }
                        className={`relative flex-none px-4 py-3 text-xs font-semibold transition-colors whitespace-nowrap ${
                          isSelected
                            ? "text-[#0089DE] after:content-[''] after:absolute after:inset-x-0 after:bottom-0 after:border-b-[3px] after:border-[#0089DE]"
                            : "text-[#6C757D] hover:text-[#212529]"
                        }`}
                      >
                        <span>{tab.label}</span>
                        {isSelected && (
                          <span className="ml-2 inline-flex items-center justify-center rounded-md bg-[#EBF6FD] px-1.5 py-0.5 text-[11px] font-bold text-[#0089DE]">
                            {tab.count}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>

                {/* Clickable Colored-Dot Status Sub-Cards Row */}
                <div className="p-4 pb-3 grid grid-cols-2 sm:grid-cols-4 gap-3">
                  {billStatusSubCards.map((sc) => {
                    const isActive = activeBillReconFilter === sc.id;
                    return (
                      <button
                        key={sc.id}
                        type="button"
                        onClick={() => setActiveBillReconFilter(sc.id)}
                        className={`rounded-xl border p-3.5 text-left transition-all flex items-start gap-2.5 cursor-pointer ${
                          isActive
                            ? "border-[#0089DE] bg-[#F2F9FF] shadow-[0_1px_3px_rgba(0,137,222,0.12)]"
                            : "border-[#E5E9F2] bg-white hover:border-[#CFD8E3]"
                        }`}
                      >
                        <svg
                          className="mt-1.5 shrink-0"
                          width="10"
                          height="10"
                          viewBox="0 0 10 10"
                          fill="none"
                        >
                          <rect
                            width="10"
                            height="10"
                            rx="5"
                            fill={`#${sc.color}`}
                          />
                        </svg>
                        <div>
                          <div className="text-xl font-bold text-[#212529] leading-tight">
                            {sc.count}
                          </div>
                          <div className="text-xs font-medium text-[#6C757D] mt-0.5">
                            {sc.label}
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>

                {/* Exact Petpooja Sticky-Header Table of Live Zoho Books Purchase Bills */}
                <div
                  tabIndex={0}
                  role="region"
                  aria-labelledby="quick-gst-bills-heading"
                  className="overflow-x-auto max-h-[460px] border-t border-[#E5E9F2]"
                >
                  {displayedBills.length > 0 ? (
                    <table className="w-full text-left border-collapse">
                      <thead className="sticky top-0 z-10 bg-[#F4F6F9] border-b border-[#E5E9F2] text-[12px] font-semibold text-[#495057]">
                        <tr>
                          <th className="py-3 px-4 min-w-[230px]">Vendor & GSTIN</th>
                          <th className="py-3 px-4 min-w-[170px]">Bill No & Branch</th>
                          <th className="py-3 px-4 min-w-[110px]">Bill Date</th>
                          <th className="py-3 px-4 min-w-[130px] text-right">Taxable Value</th>
                          <th className="py-3 px-4 min-w-[150px] text-right">GST (ITC Amount)</th>
                          <th className="py-3 px-4 min-w-[130px] text-right">Total Bill</th>
                          <th className="py-3 px-4 min-w-[150px] text-center">GSTR-2B Status</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#E5E9F2] text-[13px]">
                        {displayedBills.map((bill) => (
                          <tr
                            key={bill.billId}
                            className="hover:bg-[#F8FAFC] transition-colors"
                          >
                            {/* Stacked Cell: Vendor Name + GSTIN */}
                            <td className="py-3 px-4">
                              <div className="font-semibold text-[#212529]">
                                {bill.vendorName}
                              </div>
                              <div className="text-[11px] font-mono text-[#6C757D] mt-0.5">
                                GSTIN: {bill.vendorGstin}
                              </div>
                            </td>

                            {/* Stacked Cell: Bill Number + Branch */}
                            <td className="py-3 px-4">
                              <div className="font-mono font-bold text-[#212529] flex items-center gap-1.5 flex-wrap">
                                <span>{bill.billNumber}</span>
                                {bill.billKind === "NON_STOCK" && (
                                  <span className="rounded bg-indigo-50 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-700 border border-indigo-200 font-sans">
                                    Non-Stock
                                  </span>
                                )}
                                {bill.billKind === "MIXED" && (
                                  <span className="rounded bg-amber-50 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800 border border-amber-200 font-sans">
                                    Mixed
                                  </span>
                                )}
                              </div>
                              <div className="text-[11px] text-[#6C757D] mt-0.5">
                                {bill.locationName}
                              </div>
                            </td>

                            {/* Bill Date */}
                            <td className="py-3 px-4 text-[#495057] whitespace-nowrap">
                              {bill.date}
                            </td>

                            {/* Taxable Value */}
                            <td className="py-3 px-4 text-right font-medium text-[#212529]">
                              {formatINR(bill.taxableAmount)}
                            </td>

                            {/* GST ITC Amount (Underlined clickable link -> opens Bill Tax Sidebar) */}
                            <td className="py-3 px-4 text-right">
                              <button
                                type="button"
                                onClick={() => setSelectedBillDetail(bill)}
                                className="inline-flex items-center gap-1.5 font-bold text-[#039855] underline decoration-[#039855]/50 hover:text-[#0089DE] cursor-pointer"
                                title="Click to inspect CGST/SGST/IGST tax breakdown"
                              >
                                <span>{formatINR(bill.taxAmount)}</span>
                                <span className="rounded bg-[#EBF6FD] px-1.5 py-0.5 text-[10px] font-bold text-[#0089DE] no-underline">
                                  {bill.slabPercent}%
                                </span>
                              </button>
                            </td>

                            {/* Total Bill */}
                            <td className="py-3 px-4 text-right font-bold text-[#212529]">
                              {formatINR(bill.totalAmount)}
                            </td>

                            {/* GSTR-2B Status */}
                            <td className="py-3 px-4 text-center">
                              {bill.reconStatus === "MATCHED_2B" ? (
                                <span className="inline-flex items-center gap-1 rounded-full bg-[#EDF8F3] px-2.5 py-0.5 text-[11px] font-bold text-[#039855]">
                                  ✓ Matched in 2B
                                </span>
                              ) : bill.reconStatus === "MISSING_IN_2B" ? (
                                <span className="inline-flex items-center gap-1 rounded-full bg-[#FFF5F6] px-2.5 py-0.5 text-[11px] font-bold text-[#C52031]">
                                  Missing in 2B
                                </span>
                              ) : bill.reconStatus === "TAX_VARIANCE" ? (
                                <span className="inline-flex items-center gap-1 rounded-full bg-[#FEF3EB] px-2.5 py-0.5 text-[11px] font-bold text-[#F38525]">
                                  Tax Variance
                                </span>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => setShowUploadPortal(true)}
                                  className="inline-flex items-center rounded-full bg-[#F4F6F9] hover:bg-[#EBF6FD] px-2.5 py-0.5 text-[11px] font-semibold text-[#6C757D] hover:text-[#0089DE] transition-colors cursor-pointer"
                                >
                                  Awaiting 2B Upload
                                </button>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  ) : (
                    <div className="h-[260px] flex flex-col items-center justify-center text-center p-6">
                      <PetpoojaNoDataBagIcon />
                      <p className="mt-3 text-sm font-medium text-[#6C757D]">
                        No Zoho Books Purchase Bills Match This Filter
                      </p>
                    </div>
                  )}
                </div>
              </div>

              {/* ==============================================================
                  SECTION 3: BOTTOM 3-CARD ROW (BRANCH SUMMARY, RETURN COMPARISON, ZOHO SYNC & PORTAL UPLOADS)
                  ============================================================== */}
              <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
                {/* Card 1: Branch Wise GST & ITC Summary */}
                <div className="bg-white rounded-xl border border-[#E5E9F2] shadow-[0_1px_2px_rgba(16,24,40,0.03)] overflow-hidden flex flex-col">
                  <div className="px-4 py-3 border-b border-[#E5E9F2]">
                    <h3
                      id="branch-gst-heading"
                      className="text-[15px] font-bold text-[#212529]"
                    >
                      Branch Wise Zoho Books GST Summary
                    </h3>
                  </div>
                  <div
                    tabIndex={0}
                    role="region"
                    aria-labelledby="branch-gst-heading"
                    className="overflow-auto max-h-[260px] flex-1"
                  >
                    <table className="w-full text-left border-collapse text-xs">
                      <thead className="sticky top-0 z-10 bg-[#F4F6F9] border-b border-[#E5E9F2] font-semibold text-[#495057]">
                        <tr>
                          <th className="py-2.5 px-3">Branch & GSTIN</th>
                          <th className="py-2.5 px-2 text-right">Output GST</th>
                          <th className="py-2.5 px-2 text-right">Inward ITC</th>
                          <th className="py-2.5 px-3 text-right">Net Payable</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#E5E9F2]">
                        {summaries.map((s) => (
                          <tr
                            key={s.entity}
                            onClick={() =>
                              setActiveSlabTab(
                                activeSlabTab === s.entity ? "ALL" : s.entity
                              )
                            }
                            className="hover:bg-[#F8FAFC] cursor-pointer transition-colors"
                          >
                            <td className="py-3 px-3">
                              <div className="font-bold text-[#212529]">
                                {s.entity === "HUB" ? "BCH Hub" : "BCC Centre"}
                              </div>
                              <div className="text-[11px] font-mono text-[#6C757D]">
                                {s.gstin}
                              </div>
                              <div className="text-[10px] text-[#0089DE] mt-0.5">
                                {s.outputInvoiceCount ?? 0} Sales Inv · {s.inwardBillCount ?? 0} Bills
                              </div>
                            </td>
                            <td className="py-3 px-2 text-right font-semibold text-[#212529]">
                              {formatINR(s.outputTotalLiability)}
                            </td>
                            <td className="py-3 px-2 text-right font-semibold text-[#039855]">
                              <div>{formatINR(s.eligibleItc2bVerified)}</div>
                              <div className="text-[10px] font-normal text-[#6C757D]">
                                Rec {formatINR(s.booksTotalItc)} · Claim {formatINR(s.claimedItc ?? 0)}
                              </div>
                            </td>
                            <td className="py-3 px-3 text-right font-bold text-[#C52031]">
                              {formatINR(s.netGstPayableCash)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>

                {/* Card 2: GSTR-1 / 2B / 3B Books vs Portal Tally Summary */}
                <div className="bg-white rounded-xl border border-[#E5E9F2] shadow-[0_1px_2px_rgba(16,24,40,0.03)] overflow-hidden flex flex-col">
                  <div className="px-4 py-3 border-b border-[#E5E9F2] flex items-center justify-between">
                    <h3
                      id="return-tally-heading"
                      className="text-[15px] font-bold text-[#212529]"
                    >
                      GSTR-1 / 2B / 3B Return Tally Summary
                    </h3>
                    <button
                      type="button"
                      onClick={() => setMainView("recon_comparison")}
                      className="text-xs font-semibold text-[#0089DE] hover:underline"
                    >
                      View Full →
                    </button>
                  </div>
                  <div
                    tabIndex={0}
                    role="region"
                    aria-labelledby="return-tally-heading"
                    className="overflow-auto max-h-[260px] flex-1"
                  >
                    <table className="w-full text-left border-collapse text-xs">
                      <thead className="sticky top-0 z-10 bg-[#F4F6F9] border-b border-[#E5E9F2] font-semibold text-[#495057]">
                        <tr>
                          <th className="py-2.5 px-3">Return</th>
                          <th className="py-2.5 px-2 text-right">Zoho GST</th>
                          <th className="py-2.5 px-2 text-right">Portal GST</th>
                          <th className="py-2.5 px-3 text-center">Status</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#E5E9F2]">
                        {comparisons.map((c) => (
                          <tr key={c.id} className="hover:bg-[#F8FAFC]">
                            <td className="py-2.5 px-3">
                              <div className="font-bold text-[#212529]">
                                {c.returnType.replace("_", "-")}
                              </div>
                              <div className="text-[10px] text-[#6C757D]">
                                {c.entity === "HUB" ? "BCH Hub" : "BCC Centre"} ({c.booksCount} docs)
                              </div>
                            </td>
                            <td className="py-2.5 px-2 text-right font-semibold text-[#212529]">
                              {formatINR(c.booksTax)}
                            </td>
                            <td className="py-2.5 px-2 text-right font-semibold text-[#6C757D]">
                              {c.portalUploaded ? formatINR(c.portalTax) : "—"}
                            </td>
                            <td className="py-2.5 px-3 text-center">
                              {c.status === "MATCHED" ? (
                                <span className="rounded-full bg-[#EDF8F3] px-2 py-0.5 text-[10px] font-bold text-[#039855]">
                                  Tallied
                                </span>
                              ) : c.status === "MISMATCH" ? (
                                <span className="rounded-full bg-[#FFF5F6] px-2 py-0.5 text-[10px] font-bold text-[#C52031]">
                                  Variance
                                </span>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => setShowUploadPortal(true)}
                                  className="rounded-full bg-[#F4F6F9] hover:bg-[#EBF6FD] px-2 py-0.5 text-[10px] font-semibold text-[#0089DE]"
                                >
                                  Upload
                                </button>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>

                {/* Card 3: Zoho Books Sync Status & Pending Portal Uploads */}
                <div className="space-y-4">
                  {/* Zoho Books Sync Status Card */}
                  <div className="bg-white rounded-xl border border-[#E5E9F2] shadow-[0_1px_2px_rgba(16,24,40,0.03)] overflow-hidden">
                    <div className="px-4 py-3 border-b border-[#E5E9F2] flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <h3 className="text-[15px] font-bold text-[#212529]">
                          Zoho Books Sync Status
                        </h3>
                        <span className="inline-flex items-center justify-center rounded-md bg-[#EBF6FD] px-2 py-0.5 text-xs font-bold text-[#0089DE]">
                          2 Branches
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={handleSyncLiveZoho}
                        disabled={syncingZoho}
                        className="h-7 w-7 rounded-md bg-[#0089DE] hover:bg-[#0073BD] text-white flex items-center justify-center transition-colors"
                        title="Sync Live from Zoho Books"
                      >
                        <RefreshCw
                          className={`h-3.5 w-3.5 ${syncingZoho ? "animate-spin" : ""}`}
                        />
                      </button>
                    </div>
                    <div className="p-3.5">
                      <div className="rounded-lg border border-[#E5E9F2] bg-[#F8FAFC] p-3 flex items-center justify-between gap-2">
                        <div>
                          <div className="text-xs font-bold text-[#212529]">
                            BHARATH CYCLE HUB (#{data?.zohoConnection?.organizationId || "60025709765"})
                          </div>
                          <div className="text-[11px] text-[#6C757D] mt-0.5">
                            Hub: 29AMVPI3949R1ZQ · Centre: 29DDZPS7231C1ZW
                          </div>
                          <div className="text-[11px] text-[#6C757D] mt-0.5">
                            LAST SYNC:{" "}
                            {data?.zohoConnection?.syncedAt
                              ? new Date(data.zohoConnection.syncedAt).toLocaleString(
                                  "en-IN"
                                )
                              : "Just now"}
                          </div>
                        </div>
                        <div className="text-right">
                          <span className="inline-flex items-center gap-1 rounded-full bg-[#EDF8F3] px-2.5 py-0.5 text-[11px] font-semibold text-[#039855]">
                            <span className="h-1.5 w-1.5 rounded-full bg-current" />
                            Online
                          </span>
                          <button
                            type="button"
                            onClick={handleSyncLiveZoho}
                            disabled={syncingZoho}
                            className="block mt-1.5 text-[11px] font-semibold text-[#0089DE] hover:underline ml-auto"
                          >
                            Sync Now
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Open Mismatches / Portal Upload Status Card */}
                  <div className="bg-white rounded-xl border border-[#E5E9F2] shadow-[0_1px_2px_rgba(16,24,40,0.03)] overflow-hidden">
                    <div className="px-4 py-3 border-b border-[#E5E9F2] flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <h3 className="text-[15px] font-bold text-[#212529]">
                          Open GST Mismatches
                        </h3>
                        <span className="inline-flex items-center justify-center rounded-md bg-[#EBF6FD] px-2 py-0.5 text-xs font-bold text-[#0089DE]">
                          {mismatches.filter((m) => !m.resolved).length}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => setShowUploadPortal(true)}
                        className="text-xs font-semibold text-[#0089DE] hover:underline"
                      >
                        + Upload 2B File
                      </button>
                    </div>
                    <div className="p-3 space-y-2 max-h-[150px] overflow-y-auto">
                      {mismatches.length > 0 ? (
                        mismatches.slice(0, 4).map((mm) => (
                          <div
                            key={mm.id}
                            className="rounded-lg border border-[#E5E9F2] p-2.5 text-xs flex items-start justify-between gap-2 bg-[#F8FAFC]"
                          >
                            <div>
                              <div className="font-bold text-[#212529]">
                                {mm.partyName}{" "}
                                <span className="text-[#6C757D] font-mono">
                                  ({mm.docRef})
                                </span>
                              </div>
                              <div className="text-[11px] text-[#6C757D] mt-0.5">
                                {mm.resolutionNote}
                              </div>
                            </div>
                            <span className="rounded bg-[#FEF3EB] px-2 py-0.5 text-[10px] font-bold text-[#F38525] shrink-0">
                              {formatINR(mm.differenceAmount)}
                            </span>
                          </div>
                        ))
                      ) : (
                        <div className="text-center py-4 text-xs text-[#6C757D]">
                          0 Open Mismatches — Upload GSTR-2B file to run AI bill-by-bill tally
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* ================================================================
              VIEW 2: GSTR-1 / 2B / 3B COMPARISON & MISMATCH REGISTER
              ================================================================ */}
          {mainView === "recon_comparison" && (
            <div className="space-y-4">
              <div className="bg-white rounded-xl border border-[#E5E9F2] p-4 shadow-[0_1px_3px_rgba(16,24,40,0.04)] space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-[16px] font-bold text-[#212529]">
                      Live Zoho Books vs Uploaded GST Portal Returns ({period})
                    </h2>
                    <p className="text-xs text-[#6C757D]">
                      Side-by-side comparison for BCH Hub (`29AMVPI3949R1ZQ`) and BCC Centre (`29DDZPS7231C1ZW`).
                    </p>
                  </div>
                  <div className="flex gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => setShowAddMismatch(!showAddMismatch)}
                      className="text-xs h-8 border-[#E5E9F2]"
                    >
                      <Plus className="h-3.5 w-3.5 mr-1" />
                      Log Manual Mismatch
                    </Button>
                    <Button
                      size="sm"
                      onClick={() => setShowUploadPortal(true)}
                      className="bg-[#0089DE] hover:bg-[#0073BD] text-white text-xs h-8"
                    >
                      <Upload className="h-3.5 w-3.5 mr-1.5" />
                      Upload Portal File
                    </Button>
                  </div>
                </div>

                {showAddMismatch && (
                  <form
                    onSubmit={handleRecordMismatch}
                    className="rounded-xl border border-[#E5E9F2] bg-[#F8FAFC] p-3.5 space-y-3"
                  >
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                      <select
                        value={mmEntity}
                        onChange={(e) => setMmEntity(e.target.value as GstEntityCode)}
                        className="h-9 rounded-lg border border-[#E5E9F2] bg-white px-2.5 text-xs"
                      >
                        <option value="HUB">BCH Hub (29AMVPI3949R1ZQ)</option>
                        <option value="CENTRE">BCC Centre (29DDZPS7231C1ZW)</option>
                      </select>
                      <select
                        value={mmCategory}
                        onChange={(e) =>
                          setMmCategory(
                            e.target.value as GstMismatchException["category"]
                          )
                        }
                        className="h-9 rounded-lg border border-[#E5E9F2] bg-white px-2.5 text-xs"
                      >
                        <option value="INVOICE_MISSING_IN_2B">
                          Supplier Bill Missing in GSTR-2B
                        </option>
                        <option value="TAX_AMOUNT_VARIANCE">
                          Tax Slab / Amount Variance (Books vs 2B)
                        </option>
                        <option value="BOOKS_ONLY_UNFILED">
                          Outward Invoice Pending GSTR-1 Amendment
                        </option>
                      </select>
                      <Input
                        value={mmDocRef}
                        autoCorrect="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        onChange={(e) => setMmDocRef(e.target.value)}
                        placeholder="Bill / Invoice No (e.g. MH-2627-07492)"
                        required
                      />
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-5 gap-2.5">
                      <div className="sm:col-span-2">
                        <Input
                          value={mmPartyName}
                          onChange={(e) => setMmPartyName(e.target.value)}
                          placeholder="Vendor / Party Name"
                          required
                        />
                      </div>
                      <Input
                        type="number"
                        value={mmBooksTaxable}
                        onChange={(e) => setMmBooksTaxable(e.target.value)}
                        placeholder="Books Taxable (₹)"
                      />
                      <Input
                        type="number"
                        value={mmBooksTax}
                        onChange={(e) => setMmBooksTax(e.target.value)}
                        placeholder="Books GST (₹)"
                      />
                      <Input
                        type="number"
                        value={mmPortalTax}
                        onChange={(e) => setMmPortalTax(e.target.value)}
                        placeholder="Portal GST (₹)"
                      />
                    </div>
                    <div className="flex justify-end gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => setShowAddMismatch(false)}
                      >
                        Cancel
                      </Button>
                      <Button
                        type="submit"
                        size="sm"
                        disabled={submittingMm}
                        className="bg-[#0089DE] text-white"
                      >
                        {submittingMm ? "Saving..." : "Save Mismatch"}
                      </Button>
                    </div>
                  </form>
                )}

                <div className="space-y-3">
                  {comparisons.map((row) => (
                    <div
                      key={row.id}
                      className="rounded-xl border border-[#E5E9F2] bg-[#F8FAFC] p-3.5 hover:bg-white transition-colors"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-[#E5E9F2]">
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className={`inline-flex rounded-md px-2 py-0.5 text-[10px] font-bold ${
                              row.entity === "HUB"
                                ? "bg-[#EBF6FD] text-[#0089DE]"
                                : "bg-[#F4F4FF] text-[#8280FF]"
                            }`}
                          >
                            {row.entity === "HUB"
                              ? "BCH HUB (29AMVPI3949R1ZQ)"
                              : "BCC CENTRE (29DDZPS7231C1ZW)"}
                          </span>
                          <span className="text-sm font-bold text-[#212529]">
                            {row.returnType.replace("_", "-")}
                          </span>
                          <span className="text-xs text-[#6C757D]">
                            · {row.sectionLabel}
                          </span>
                        </div>
                        {row.status === "MATCHED" ? (
                          <span className="inline-flex items-center gap-1 rounded-full bg-[#EDF8F3] px-2.5 py-0.5 text-[11px] font-bold text-[#039855]">
                            ✓ Tallied / Reconciled
                          </span>
                        ) : row.status === "MISMATCH" ? (
                          <span className="inline-flex items-center gap-1 rounded-full bg-[#FEF3EB] px-2.5 py-0.5 text-[11px] font-bold text-[#F38525]">
                            Variance Identified
                          </span>
                        ) : (
                          <span className="inline-flex items-center rounded-full bg-[#F4F6F9] px-2.5 py-0.5 text-[11px] font-semibold text-[#6C757D]">
                            Awaiting Portal Upload
                          </span>
                        )}
                      </div>

                      <div className="mt-2.5 grid grid-cols-2 sm:grid-cols-5 gap-3 text-xs">
                        <div>
                          <p className="text-[10px] font-semibold uppercase text-[#6C757D]">
                            Zoho Books Taxable
                          </p>
                          <p className="font-bold text-[#212529] mt-0.5">
                            {formatINR(row.booksTaxable)}
                          </p>
                          <p className="text-[10px] text-[#6C757D]">
                            {row.booksCount} Zoho docs
                          </p>
                        </div>
                        <div>
                          <p className="text-[10px] font-semibold uppercase text-[#6C757D]">
                            Zoho Books GST
                          </p>
                          <p className="font-bold text-[#0089DE] mt-0.5">
                            {formatINR(row.booksTax)}
                          </p>
                        </div>
                        <div>
                          <p className="text-[10px] font-semibold uppercase text-[#6C757D]">
                            Portal Taxable (Uploaded)
                          </p>
                          <p className="font-semibold text-[#212529] mt-0.5">
                            {row.portalUploaded
                              ? formatINR(row.portalTaxable)
                              : "Not Uploaded"}
                          </p>
                        </div>
                        <div>
                          <p className="text-[10px] font-semibold uppercase text-[#6C757D]">
                            Portal GST (Uploaded)
                          </p>
                          <p className="font-bold text-[#212529] mt-0.5">
                            {row.portalUploaded ? formatINR(row.portalTax) : "—"}
                          </p>
                        </div>
                        <div>
                          <p className="text-[10px] font-semibold uppercase text-[#6C757D]">
                            Variance
                          </p>
                          <p
                            className={`font-bold mt-0.5 ${
                              !row.portalUploaded
                                ? "text-[#98A2B3]"
                                : row.taxDifference > 0
                                ? "text-[#C52031]"
                                : "text-[#039855]"
                            }`}
                          >
                            {row.portalUploaded ? formatINR(row.taxDifference) : "—"}
                          </p>
                        </div>
                      </div>
                      <p className="mt-2 text-[11px] text-[#495057] bg-white rounded-lg px-2.5 py-1.5 border border-[#E5E9F2]">
                        {row.note}
                      </p>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* ================================================================
              VIEW 3: ENTITY & SLAB SUMMARY (`5%` / `12%` / `18%`)
              ================================================================ */}
          {mainView === "slab_summary" && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              {summaries.map((s) => (
                <div
                  key={s.entity}
                  className="bg-white rounded-xl border border-[#E5E9F2] p-4 shadow-[0_1px_3px_rgba(16,24,40,0.04)] space-y-4"
                >
                  <div className="flex items-start justify-between border-b border-[#E5E9F2] pb-3">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="rounded bg-[#EBF6FD] px-2 py-0.5 text-[11px] font-bold text-[#0089DE]">
                          {s.entity === "HUB" ? "BCH HUB" : "BCC CENTRE"}
                        </span>
                        <h3 className="text-sm font-bold text-[#212529]">
                          {s.entityName}
                        </h3>
                      </div>
                      <p className="text-xs text-[#6C757D] font-mono mt-0.5">
                        GSTIN: {s.gstin} · Period: {s.period}
                      </p>
                    </div>
                    <span className="rounded-lg bg-[#FFF5F6] px-2.5 py-1 text-xs font-bold text-[#C52031]">
                      Net Payable: {formatINR(s.netGstPayableCash)}
                    </span>
                  </div>

                  <table className="w-full text-left border-collapse text-xs">
                    <thead className="bg-[#F4F6F9] border-b border-[#E5E9F2] font-semibold text-[#495057]">
                      <tr>
                        <th className="py-2 px-3">GST Slab</th>
                        <th className="py-2 px-3 text-right">Outward Taxable</th>
                        <th className="py-2 px-3 text-right">Outward GST</th>
                        <th className="py-2 px-3 text-right">Inward Taxable</th>
                        <th className="py-2 px-3 text-right">Inward ITC</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#E5E9F2]">
                      {s.slabBreakdown.map((sl) => (
                        <tr key={sl.slabPercent}>
                          <td className="py-2.5 px-3 font-bold text-[#0089DE]">
                            {sl.slabPercent}% GST
                          </td>
                          <td className="py-2.5 px-3 text-right">
                            {formatINR(sl.outwardTaxable)}
                          </td>
                          <td className="py-2.5 px-3 text-right font-semibold">
                            {formatINR(sl.outwardTax)}
                          </td>
                          <td className="py-2.5 px-3 text-right">
                            {formatINR(sl.inwardTaxable)}
                          </td>
                          <td className="py-2.5 px-3 text-right font-semibold text-[#039855]">
                            {formatINR(sl.inwardItc)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ))}
            </div>
          )}

          {/* ================================================================
              VIEW 4: RETURN FILING ARNs, PMT-06 CHALLANS & DRC-03 TRACKER
              ================================================================ */}
          {mainView === "filing_arns" && (
            <div className="bg-white rounded-xl border border-[#E5E9F2] p-4 shadow-[0_1px_3px_rgba(16,24,40,0.04)] space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-[16px] font-bold text-[#212529]">
                    GST Return Filing ARNs, PMT-06 Challans & Voluntary DRC-03 Tracker
                  </h2>
                  <p className="text-xs text-[#6C757D]">
                    Record real filed GSTR-1 / GSTR-3B ARNs, PMT-06 payment challans, or DRC-03 references for {period}.
                  </p>
                </div>
                <Button
                  size="sm"
                  onClick={() => setShowFilingForm(!showFilingForm)}
                  className="bg-[#0089DE] hover:bg-[#0073BD] text-white text-xs h-8"
                >
                  <Plus className="h-3.5 w-3.5 mr-1" />
                  Record Filing / Challan
                </Button>
              </div>

              {showFilingForm && (
                <form
                  onSubmit={handleRecordFiling}
                  className="rounded-xl border border-[#E5E9F2] bg-[#F8FAFC] p-3.5 space-y-3"
                >
                  <div className="grid grid-cols-1 sm:grid-cols-4 gap-2.5">
                    <select
                      value={filEntity}
                      onChange={(e) =>
                        setFilEntity(e.target.value as GstEntityCode)
                      }
                      className="h-9 rounded-lg border border-[#E5E9F2] bg-white px-2.5 text-xs"
                    >
                      <option value="HUB">BCH Hub (29AMVPI3949R1ZQ)</option>
                      <option value="CENTRE">BCC Centre (29DDZPS7231C1ZW)</option>
                    </select>
                    <select
                      value={filStage}
                      onChange={(e) =>
                        setFilStage(
                          e.target.value as GstFilingEvidenceItem["stage"]
                        )
                      }
                      className="h-9 rounded-lg border border-[#E5E9F2] bg-white px-2.5 text-xs"
                    >
                      <option value="GSTR_1">GSTR-1 Outward Return</option>
                      <option value="GSTR_3B">GSTR-3B Monthly Return & PMT-06</option>
                      <option value="PMT_06_CHALLAN">PMT-06 Tax Challan</option>
                      <option value="DRC_03_VOLUNTARY">Form GST DRC-03 Voluntary</option>
                    </select>
                    <Input
                      value={filArn}
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      onChange={(e) => setFilArn(e.target.value)}
                      placeholder="Return ARN No."
                    />
                    <Input
                      value={filChallan}
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      onChange={(e) => setFilChallan(e.target.value)}
                      placeholder="PMT-06 Challan / CPIN"
                    />
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-4 gap-2.5">
                    <Input
                      value={filDrc03Arn}
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      onChange={(e) => setFilDrc03Arn(e.target.value)}
                      placeholder="DRC-03 ARN (Optional)"
                    />
                    <Input
                      type="number"
                      value={filTaxPaid}
                      onChange={(e) => setFilTaxPaid(e.target.value)}
                      placeholder="Tax Paid via Challan (₹)"
                      className="tabular-nums"
                    />
                    <Input
                      value={filBsr}
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      onChange={(e) => setFilBsr(e.target.value)}
                      placeholder="BSR Code"
                    />
                    <Button
                      type="submit"
                      size="sm"
                      disabled={submittingFil}
                      className="bg-[#0089DE] text-white h-9"
                    >
                      {submittingFil ? "Saving..." : "Save Filing Evidence"}
                    </Button>
                  </div>
                </form>
              )}

              {filings.length > 0 ? (
                <div className="space-y-2.5">
                  {filings.map((f) => (
                    <div
                      key={f.id}
                      className="rounded-xl border border-[#E5E9F2] bg-[#F8FAFC] p-3.5 flex items-center justify-between"
                    >
                      <div>
                        <div className="font-bold text-sm text-[#212529]">
                          {f.entity} · {f.stageLabel}
                        </div>
                        <div className="text-xs text-[#6C757D] mt-0.5">
                          ARN: {f.arnNo || "-"} · CPIN: {f.challanNo || "-"} · {f.evidenceNote}
                        </div>
                      </div>
                      <span className="font-bold text-xs text-[#039855]">
                        Paid: {formatINR(f.taxPaidAmount)}
                      </span>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="h-[240px] flex flex-col items-center justify-center text-center">
                  <PetpoojaNoDataBagIcon />
                  <p className="mt-3 text-sm font-medium text-[#6C757D]">
                    No Filing ARNs or PMT-06 Challans Recorded for {period}
                  </p>
                </div>
              )}
            </div>
          )}
        </>
      )}

      {/* ====================================================================
          PETPOOJA SLIDE-OVER OFFCANVAS DRAWER 1: OVERVIEW KPI DETAILS
          ==================================================================== */}
      {overviewDrawer && (
        <div className="fixed inset-0 z-50 bg-black/35 flex justify-end">
          <div className="w-full max-w-[480px] bg-white h-full shadow-2xl flex flex-col animate-in slide-in-from-right duration-200">
            <div className="p-4 border-b border-[#E5E9F2] flex items-center justify-between">
              <h3 className="text-base font-bold text-[#212529]">
                {overviewDrawer === "OUTPUT_LIABILITY" &&
                  `Output GST Liability (${totalOutwardInvoices} Sales Invoices)`}
                {overviewDrawer === "ELIGIBLE_ITC" &&
                  `Zoho Books Purchase Bills ITC (${liveBills.length} Bills)`}
                {overviewDrawer === "HOLD_ITC" &&
                  `Unresolved ITC Mismatches (${mismatches.length})`}
              </h3>
              <button
                type="button"
                onClick={() => setOverviewDrawer(null)}
                className="h-8 w-8 rounded-lg hover:bg-[#F4F6F9] flex items-center justify-center text-[#6C757D]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="p-4 flex-1 overflow-y-auto">
              {overviewDrawer === "OUTPUT_LIABILITY" && (
                <div className="space-y-3">
                  {summaries.map((s) => (
                    <div
                      key={s.entity}
                      className="rounded-xl border border-[#E5E9F2] bg-[#F8FAFC] p-3.5 text-xs space-y-1.5"
                    >
                      <div className="font-bold text-sm text-[#212529]">
                        {s.entityName}
                      </div>
                      <div className="font-mono text-[11px] text-[#6C757D]">
                        GSTIN: {s.gstin}
                      </div>
                      <div className="flex justify-between pt-2">
                        <span>Live Zoho Sales Invoices:</span>
                        <span className="font-bold">{s.outputInvoiceCount ?? 0}</span>
                      </div>
                      <div className="flex justify-between">
                        <span>Gross Sales Total:</span>
                        <span className="font-bold">
                          {formatINR(s.outputGrossTotal ?? 0)}
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span>Taxable Value:</span>
                        <span className="font-semibold">
                          {formatINR(s.outputTaxable)}
                        </span>
                      </div>
                      <div className="flex justify-between border-t border-[#E5E9F2] pt-1.5 font-bold text-[#0089DE]">
                        <span>Output GST (CGST + SGST):</span>
                        <span>{formatINR(s.outputTotalLiability)}</span>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {overviewDrawer === "ELIGIBLE_ITC" && (
                <table className="w-full text-left border-collapse text-xs">
                  <thead className="bg-[#F4F6F9] border-b border-[#E5E9F2] font-semibold text-[#495057]">
                    <tr>
                      <th className="py-2.5 px-3">Vendor & Bill No</th>
                      <th className="py-2.5 px-3 text-right">GST ITC</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E5E9F2]">
                    {liveBills.map((b) => (
                      <tr key={b.billId} className="hover:bg-[#F8FAFC]">
                        <td className="py-2.5 px-3">
                          <div className="font-semibold text-[#212529]">
                            {b.vendorName}
                          </div>
                          <div className="text-[11px] font-mono text-[#6C757D]">
                            #{b.billNumber} · {b.vendorGstin}
                          </div>
                        </td>
                        <td className="py-2.5 px-3 text-right">
                          <b className="block text-[#039855]">{formatINR(b.taxAmount)}</b>
                          <span className="text-[10px] text-[#6C757D]">
                            of {formatINR(b.totalAmount)}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}

              {overviewDrawer === "HOLD_ITC" && (
                <div className="h-64 flex flex-col items-center justify-center text-center">
                  <PetpoojaNoDataBagIcon />
                  <p className="mt-3 text-sm font-medium text-[#6C757D]">
                    {mismatches.length === 0
                      ? "0 Unresolved ITC Mismatches — Upload GSTR-2B file to compare"
                      : `${mismatches.length} Mismatches on Hold`}
                  </p>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ====================================================================
          PETPOOJA SLIDE-OVER OFFCANVAS DRAWER 2: BILL TAX BREAKDOWN SIDEBAR
          ==================================================================== */}
      {selectedBillDetail && (
        <div className="fixed inset-0 z-50 bg-black/35 flex justify-end">
          <div className="w-full max-w-[462px] bg-white h-full shadow-2xl flex flex-col animate-in slide-in-from-right duration-200">
            <div className="p-4 border-b border-[#E5E9F2] flex items-center justify-between">
              <div>
                <h3 className="text-base font-bold text-[#212529]">
                  Bill #{selectedBillDetail.billNumber}
                </h3>
                <p className="text-xs text-[#6C757D]">
                  {selectedBillDetail.vendorName} · GSTIN:{" "}
                  {selectedBillDetail.vendorGstin}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSelectedBillDetail(null)}
                className="h-8 w-8 rounded-lg hover:bg-[#F4F6F9] flex items-center justify-center text-[#6C757D]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="p-4 flex-1 overflow-y-auto space-y-4">
              <div className="rounded-xl border border-[#E5E9F2] bg-[#F8FAFC] p-3.5 space-y-2 text-xs">
                <div className="flex justify-between">
                  <span className="text-[#6C757D]">Branch Location</span>
                  <span className="font-bold text-[#212529]">
                    {selectedBillDetail.locationName}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-[#6C757D]">Bill Date</span>
                  <span className="font-medium text-[#212529]">
                    {selectedBillDetail.date}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-[#6C757D]">Taxable Sub-Total</span>
                  <span className="font-bold text-[#212529]">
                    {formatINR(selectedBillDetail.taxableAmount)}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-[#6C757D]">
                    GST ITC ({selectedBillDetail.slabPercent}% Slab)
                  </span>
                  <span className="font-bold text-[#039855]">
                    {formatINR(selectedBillDetail.taxAmount)}
                  </span>
                </div>
                <div className="flex justify-between border-t border-[#E5E9F2] pt-2">
                  <span className="font-bold text-[#212529]">Total Bill Amount</span>
                  <span className="font-bold text-[#0089DE]">
                    {formatINR(selectedBillDetail.totalAmount)}
                  </span>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

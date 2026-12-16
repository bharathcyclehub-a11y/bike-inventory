"use client";

import { useState, useEffect, use, useMemo, useRef } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ArrowLeft,
  Phone,
  CheckCircle2,
  MapPin,
  Trash2,
  ShieldCheck,
  AlertTriangle,
  Lock,
  Undo2,
  QrCode,
  RefreshCw,
  Printer,
  ExternalLink,
  Loader2,
  Search,
  X,
  ChevronDown,
  ChevronUp,
} from "lucide-react";
import { getStatusLabel } from "@/lib/status-colors";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { SkeletonList } from "@/components/ui/skeleton";
import { ActionConfirmation } from "@/components/ui/action-confirmation";
import { InlineBarcodeInput } from "@/components/scanner/inline-barcode-input";
import { UnitLabelSheet } from "@/components/units/unit-label-sheet";
import { usePermissions } from "@/lib/use-permissions";
import { useWarehouses } from "@/hooks/use-sites";
import { apiTry } from "@/lib/api-client";
import { createLogger } from "@/lib/logger";
import {
  resolveProductPacking,
  computePackingSummary,
  type PackingAssemblyType,
  type CyclesPerBox,
} from "@/lib/packing";
import { formatDateTime } from "@/lib/utils";
import { InboundReceiveSheet } from "./_components/inbound-receive-sheet";

const log = createLogger("inward:detail");

interface LineItem {
  id: string;
  productId?: string | null;
  productName: string;
  product: {
    id: string;
    name: string;
    sku: string;
    packingType?: PackingAssemblyType | null;
    cyclesPerBox?: number | null;
    brand?: { id: string; name: string } | null;
    category?: { id: string; name: string } | null;
  } | null;
  sku: string | null;
  quantity: number;
  rate: number;
  amount: number;
  hsn: string | null;
  isSerialized: boolean;
  serialNumbers: string[];
  packingType?: PackingAssemblyType | null;
  cyclesPerBox?: number | null;
  packingConfirmedByName?: string | null;
  packingConfirmedAt?: string | null;
  packingOverrideNote?: string | null;
  isDelivered: boolean;
  deliveredQty: number | null;
  binId: string | null;
  bin: { id: string; code: string; name: string; location: string } | null;
  preBookedCustomerName: string | null;
  preBookedCustomerPhone: string | null;
  preBookedInvoiceNo: string | null;
  whatsAppSent: boolean;
  preBooking: { id: string; customerName: string; status: string } | null;
}

interface ShipmentUnit {
  id: string;
  unitCode: string;
  status: string;
  binId: string | null;
  bin: { id: string; code: string; name: string } | null;
  inboundLineItemId: string | null;
  productId: string;
  product: { id: string; name: string; sku: string };
  nonAssemblable: boolean;
}

interface Bin {
  id: string;
  code: string;
  name: string;
  location: string;
}

interface PutawayItemInfo {
  suggestedBin?: Bin | null;
  matchedRule?: { type: string; label: string } | null;
  ruleLocked?: boolean;
}

interface ShipmentApprovalPolicy {
  canApprove: boolean;
  canReject: boolean;
  restrictionCode: "NO_PERMISSION" | "SELF_APPROVAL" | "CROSS_WAREHOUSE" | "ALREADY_APPROVED" | "RETURNED" | null;
  restrictionReason: string | null;
  receivingWarehouse: { id: string; name: string; code: string; storeId: string } | null;
  createdBy: { id: string; name: string; roleName: string | null };
  eligibleApprovers: Array<{ id: string; name: string; roleName: string }>;
}

interface Shipment {
  id: string;
  shipmentNo: string;
  billNo: string;
  billImageUrl: string | null;
  billPdfUrl: string | null;
  billDate: string;
  expectedDeliveryDate: string;
  status: string;
  totalAmount: number;
  totalItems: number;
  approvedAt: string | null;
  approvedBy: { name: string; role?: { name: string } | null } | null;
  rejectedAt: string | null;
  rejectedBy?: { name: string } | null;
  rejectionNote: string | null;
  resubmittedAt: string | null;
  deliveredAt: string | null;
  notes: string | null;
  zohoBillId: string | null;
  zohoBillNumber: string | null;
  zohoPushStatus: string | null;
  zohoPushProvider: string | null;
  zohoPushError: string | null;
  zohoPushedAt: string | null;
  vehiclePhotoUrl: string | null;
  brand: { name: string };
  vendor: { id: string; name: string } | null;
  warehouse?: { id: string; name: string; code: string; storeId: string } | null;
  createdBy: { name: string; role?: { name: string } | null };
  deliveredBy: { name: string } | null;
  putawayBy: { name: string } | null;
  putawayAt: string | null;
  createdAt: string;
  lineItems: LineItem[];
  inventoryUnits?: ShipmentUnit[];
  preBookings: { id: string; customerName: string; customerPhone: string | null; status: string; productName: string }[];
  vendorBillId: string | null;
  vendorBill: { vendorId: string } | null;
  approvalPolicy?: ShipmentApprovalPolicy;
}

function formatINR(n: number) {
  return new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 }).format(n);
}

function formatDate(d: string) {
  return new Date(d).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });
}

export default function InwardDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ returnTo?: string }>;
}) {
  const { id } = use(params);
  const sp = use(searchParams);
  const backHref = sp?.returnTo && sp.returnTo.startsWith("/inbound") ? sp.returnTo : "/inbound";
  const router = useRouter();
  const { canCreate, canEdit, canApprove, canDelete, canView } = usePermissions();
  const canIntake = canCreate("inbound");
  const canApproveInward = canApprove("inbound");
  const canDeliver = canEdit("inbound");
  const canDeleteInward = canDelete("inbound");
  const canPrintLabels = canCreate("barcode") || canView("inbound");
  const canUpdateProductMaster = canEdit("stock") || canEdit("product_catalog");

  const [shipment, setShipment] = useState<Shipment | null>(null);
  const [loading, setLoading] = useState(true);
  const [approveLoading, setApproveLoading] = useState(false);
  const [showReject, setShowReject] = useState(false);
  const [rejectNote, setRejectNote] = useState("");
  const [actionLoading, setActionLoading] = useState(false);
  const [itemLoading, setItemLoading] = useState<string | null>(null);
  const [actionError, setActionError] = useState("");
  const [scanBanner, setScanBanner] = useState<{ type: "success" | "error"; text: string } | null>(null);
  const [scanBusy, setScanBusy] = useState(false);
  const [pushBusy, setPushBusy] = useState(false);
  const [labelsModalTarget, setLabelsModalTarget] = useState<{
    inboundShipmentId?: string;
    unitIds?: string[];
    heading: string;
  } | null>(null);
  const [activeGuided, setActiveGuided] = useState<LineItem | null>(null);
  const [lineSearch, setLineSearch] = useState("");
  const [lineFilter, setLineFilter] = useState<"all" | "pending" | "received">("all");
  const [expandedSerialLines, setExpandedSerialLines] = useState<Record<string, boolean>>({});

  const rejectDialogRef = useRef<HTMLDialogElement>(null);
  const issueDialogRef = useRef<HTMLDialogElement>(null);
  const deleteDialogRef = useRef<HTMLDialogElement>(null);
  const approvingRef = useRef(false);
  const receivingSectionRef = useRef<HTMLDivElement>(null);
  const [correctionBillNo, setCorrectionBillNo] = useState("");
  const [correctionNotes, setCorrectionNotes] = useState("");

  const [successMsg, setSuccessMsg] = useState<{ shipmentNo: string; deliveredCount: number } | null>(null);
  const [confirmation, setConfirmation] = useState<{
    type: "success" | "error" | "warning";
    title: string;
    referenceId: string;
    items?: Array<{ label: string; value: string }>;
    details?: string;
  } | null>(null);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);

  const [issueModal, setIssueModal] = useState<{ lineItem: LineItem } | null>(null);
  const [issueType, setIssueType] = useState("SHORTAGE");
  const [issueQty, setIssueQty] = useState(1);
  const [issueNotes, setIssueNotes] = useState("");
  const [issueSaving, setIssueSaving] = useState(false);
  const [issueError, setIssueError] = useState("");
  const [packingModalLine, setPackingModalLine] = useState<LineItem | null>(null);
  const [packingFormType, setPackingFormType] = useState<PackingAssemblyType>("SKD");
  const [packingFormCpb, setPackingFormCpb] = useState<CyclesPerBox>(1);
  const [packingFormNote, setPackingFormNote] = useState("");
  const [packingUpdateMaster, setPackingUpdateMaster] = useState(false);
  const [packingSaving, setPackingSaving] = useState(false);
  const [packingError, setPackingError] = useState("");

  const [bins, setBins] = useState<Bin[]>([]);
  const [binSelections, setBinSelections] = useState<Record<string, string>>({});
  const [putawayItems, setPutawayItems] = useState<Record<string, PutawayItemInfo>>({});
  const [scanFallbackBinId, setScanFallbackBinId] = useState("");
  const { warehouses } = useWarehouses();
  const receiveLocation = (warehouses.find((w) => w.kind === "GODOWN") ?? warehouses[0])?.id ?? "";

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [shipRes, binRes, putawayRes] = await Promise.all([
        apiTry<Shipment>(`/api/inbound/${id}`),
        apiTry<Bin[]>("/api/bins"),
        apiTry<{ items: Array<{ id: string } & PutawayItemInfo> }>(`/api/inbound/${id}/putaway`),
      ]);
      if (cancelled) return;
      if (shipRes.error) {
        log.error("could not load inward shipment", { shipmentId: id, message: shipRes.error });
        setActionError(shipRes.error);
      } else if (shipRes.data) {
        setShipment(shipRes.data);
        setCorrectionBillNo(shipRes.data.billNo || "");
        setCorrectionNotes(shipRes.data.notes || "");
      }
      if (binRes.data) {
        setBins(binRes.data);
        if (binRes.data.length > 0) setScanFallbackBinId((prev) => prev || binRes.data![0].id);
      }
      if (putawayRes.data?.items) {
        const initialBins: Record<string, string> = {};
        const suggestionsMap: Record<string, PutawayItemInfo> = {};
        for (const it of putawayRes.data.items) {
          suggestionsMap[it.id] = {
            suggestedBin: it.suggestedBin,
            matchedRule: it.matchedRule,
            ruleLocked: it.ruleLocked,
          };
          if (it.suggestedBin?.id) initialBins[it.id] = it.suggestedBin.id;
        }
        setPutawayItems(suggestionsMap);
        setBinSelections((prev) => ({ ...initialBins, ...prev }));
      }
      setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [id]);

  const refreshShipment = async () => {
    const { data, error } = await apiTry<Shipment>(`/api/inbound/${id}`);
    if (error) {
      setActionError(error);
    } else if (data) {
      setShipment(data);
      setCorrectionBillNo(data.billNo || "");
      setCorrectionNotes(data.notes || "");
    }
  };

  const isRuleLocked = (lineItemId: string) =>
    Boolean(putawayItems[lineItemId]?.ruleLocked && putawayItems[lineItemId]?.suggestedBin?.id);

  const binForLine = (lineItemId: string): string =>
    isRuleLocked(lineItemId)
      ? putawayItems[lineItemId].suggestedBin?.id ?? ""
      : binSelections[lineItemId] || scanFallbackBinId || "";

  const setBinForLine = (lineItemId: string, binId: string) => {
    setBinSelections((prev) => ({ ...prev, [lineItemId]: binId }));
  };

  const isApproved = !!shipment?.approvedAt;
  const isReturned = !isApproved && !!shipment?.rejectedAt;

  const units = useMemo(() => shipment?.inventoryUnits ?? [], [shipment]);
  const scannedUnitsCount = units.filter((u) => u.status !== "EXPECTED").length;
  const expectedUnitsCount = units.length;

  useEffect(() => {
    const dlg = rejectDialogRef.current;
    if (showReject && dlg && !dlg.open) dlg.showModal();
    else if (!showReject && dlg?.open) dlg.close();
  }, [showReject]);

  useEffect(() => {
    const dlg = issueDialogRef.current;
    if (issueModal && dlg && !dlg.open) dlg.showModal();
    else if (!issueModal && dlg?.open) dlg.close();
  }, [issueModal]);

  useEffect(() => {
    const dlg = deleteDialogRef.current;
    if (showDeleteConfirm && dlg && !dlg.open) dlg.showModal();
    else if (!showDeleteConfirm && dlg?.open) dlg.close();
  }, [showDeleteConfirm]);

  const handleApprove = async () => {
    if (approvingRef.current) return;
    approvingRef.current = true;
    setApproveLoading(true);
    try {
      const { data, error } = await apiTry<{ message?: string }>(`/api/inbound/${id}/approve`, {
        method: "POST",
        json: {},
      });
      if (!data) {
        setActionError(error || "Approval failed");
        return;
      }
      setActionError("");
      await refreshShipment();
    } finally {
      approvingRef.current = false;
      setApproveLoading(false);
    }
  };

  const handleReject = async () => {
    if (approvingRef.current) return;
    approvingRef.current = true;
    setApproveLoading(true);
    try {
      const { data, error } = await apiTry<{ message?: string }>(`/api/inbound/${id}/reject`, {
        method: "POST",
        json: { rejectionNote: rejectNote.trim() },
      });
      if (!data) {
        setActionError(error || "Could not send back");
        return;
      }
      setActionError("");
      setShowReject(false);
      setRejectNote("");
      await refreshShipment();
    } finally {
      approvingRef.current = false;
      setApproveLoading(false);
    }
  };

  const handleResubmit = async () => {
    if (approvingRef.current) return;
    approvingRef.current = true;
    setApproveLoading(true);
    try {
      if (
        shipment &&
        (correctionBillNo.trim() !== shipment.billNo ||
          (correctionNotes.trim() || null) !== (shipment.notes || null))
      ) {
        const saveRes = await apiTry(`/api/inbound/${id}`, {
          method: "PUT",
          json: {
            updateCorrection: {
              billNo: correctionBillNo.trim() || shipment.billNo,
              notes: correctionNotes.trim(),
            },
          },
        });
        if (saveRes.error) {
          setActionError(saveRes.error);
          return;
        }
      }
      const { data, error } = await apiTry<{ message?: string }>(`/api/inbound/${id}/resubmit`, {
        method: "POST",
        json: {},
      });
      if (!data) {
        setActionError(error || "Could not resubmit");
        return;
      }
      setActionError("");
      await refreshShipment();
    } finally {
      approvingRef.current = false;
      setApproveLoading(false);
    }
  };

  const handleStartReceiving = () => {
    const container = receivingSectionRef.current;
    if (container) {
      container.scrollIntoView({ behavior: "smooth", block: "start" });
      const input = container.querySelector<HTMLInputElement>("input[type='text'], input:not([type='hidden'])");
      if (input) {
        setTimeout(() => input.focus(), 180);
      }
    }
  };

  async function handleConfirmPacking() {
    if (!packingModalLine) return;
    setPackingSaving(true);
    setPackingError("");
    const { error } = await apiTry(`/api/inbound/${id}`, {
      method: "PUT",
      json: {
        confirmPackingLineId: packingModalLine.id,
        packingType: packingFormType,
        cyclesPerBox: packingFormCpb,
        note: packingFormNote.trim() || undefined,
        updateProductMaster: packingUpdateMaster,
      },
    });
    setPackingSaving(false);
    if (error) {
      setPackingError(error);
      return;
    }
    setPackingModalLine(null);
    await refreshShipment();
  }

  const handleRetryZohoPush = async () => {
    setPushBusy(true);
    const { data, error } = await apiTry<{ pushResult?: { ok: boolean; error?: string | null } }>(
      `/api/inbound/${id}/push-zoho`,
      { method: "POST", json: {} }
    );
    setPushBusy(false);
    if (error) {
      setActionError(error);
    } else if (data?.pushResult && !data.pushResult.ok && data.pushResult.error) {
      setActionError(data.pushResult.error);
    } else {
      setActionError("");
    }
    await refreshShipment();
  };

  const handleScanSerial = async (rawCode: string): Promise<boolean> => {
    const code = rawCode.trim();
    if (!code || !shipment) return false;
    setScanBusy(true);
    setScanBanner(null);

    const matchedUnit = units.find((u) => u.unitCode.toUpperCase() === code.toUpperCase());
    const targetLineId = matchedUnit?.inboundLineItemId ?? null;
    const resolvedBinId = targetLineId ? binForLine(targetLineId) : scanFallbackBinId || bins[0]?.id || "";

    if (!resolvedBinId) {
      setScanBusy(false);
      setScanBanner({ type: "error", text: "Choose a destination bin before scanning." });
      return false;
    }

    const { data, error } = await apiTry<{
      scanned?: boolean;
      alreadyScanned?: boolean;
      unitCode?: string;
      binCode?: string;
      shipmentDelivered?: boolean;
    }>(`/api/inbound/${id}`, {
      method: "PUT",
      json: { scanSerialCode: code, binId: resolvedBinId },
      timeoutMs: 30_000,
    });

    setScanBusy(false);

    if (error || !data) {
      setScanBanner({ type: "error", text: error || "Scan failed" });
      return false;
    }

    if (data.alreadyScanned) {
      setScanBanner({
        type: "success",
        text: `${data.unitCode || code} was already scanned${data.binCode ? ` (${data.binCode})` : ""}.`,
      });
    } else {
      setScanBanner({
        type: "success",
        text: `${data.unitCode || code} → ${data.binCode || "Bin"} ✓`,
      });
    }

    await refreshShipment();
    if (data.shipmentDelivered) {
      setSuccessMsg({ shipmentNo: shipment.shipmentNo, deliveredCount: shipment.lineItems.length });
    }
    return true;
  };

  const handleMarkItemDelivered = async (li: LineItem) => {
    const binId = binForLine(li.id);
    if (!binId) {
      setConfirmation({
        type: "error",
        title: "Bin Assignment Required",
        referenceId: shipment?.shipmentNo || "",
        items: [
          { label: "Product", value: li.productName },
          { label: "Units", value: `${li.quantity}` },
        ],
        details: "Select the bin this line goes into before receiving it.",
      });
      return;
    }
    if (!receiveLocation) {
      setActionError("Warehouses are still loading — try again in a moment.");
      return;
    }
    setItemLoading(li.id);
    const { data, error } = await apiTry<{ updated: boolean; alreadyReceived: boolean; shipmentDelivered: boolean }>(
      `/api/inbound/${id}`,
      {
        method: "PUT",
        json: { lineItemId: li.id, deliveredQty: li.quantity, warehouseId: receiveLocation, binId },
        timeoutMs: 30_000,
      }
    );
    if (error) {
      setActionError(error);
    } else {
      setActionError("");
      await refreshShipment();
      if (data?.shipmentDelivered) {
        setSuccessMsg({ shipmentNo: shipment?.shipmentNo || "", deliveredCount: shipment?.lineItems.length || 0 });
      }
    }
    setItemLoading(null);
  };

  const handleWhatsApp = async (li: LineItem) => {
    if (!li.preBookedCustomerPhone) return;
    const phone = li.preBookedCustomerPhone.replace(/\D/g, "").slice(-10);
    const expectedDate = shipment ? formatDate(shipment.expectedDeliveryDate) : "soon";
    const message = `Hello ${li.preBookedCustomerName}, great news! Your ${li.productName} has been booked for arrival at our store (expected ${expectedDate}). We will notify you once ready. - Bharath Cycle Hub`;
    window.open(`https://wa.me/91${phone}?text=${encodeURIComponent(message)}`, "_blank");
    await apiTry<{ updated: boolean }>(`/api/inbound/${id}`, {
      method: "PUT",
      json: { lineItemId: li.id, whatsAppSent: true },
    });
  };

  const handleDelete = async () => {
    setShowDeleteConfirm(false);
    setActionLoading(true);
    const { data, error } = await apiTry<{ deleted: boolean }>(`/api/inbound/${id}`, { method: "DELETE" });
    setActionLoading(false);
    if (data) {
      router.push(backHref);
    } else {
      setConfirmation({
        type: "error",
        title: "Cannot Delete",
        referenceId: shipment?.shipmentNo || "",
        details: error || "Cannot delete shipment",
      });
    }
  };

  const handleReportIssue = async () => {
    if (!issueModal || !shipment) return;
    setIssueSaving(true);
    setIssueError("");
    const { data, error } = await apiTry<{ id: string; issueNo: string }>(
      `/api/inbound/${id}/issues`,
      {
        method: "POST",
        json: {
          lineItemId: issueModal.lineItem.id,
          issueType,
          issueQty: issueQty || undefined,
          notes: issueNotes || undefined,
        },
      }
    );
    if (error) {
      setIssueError(error);
    } else if (data) {
      setIssueNotes("");
      setIssueQty(1);
      setIssueModal(null);
      setConfirmation({
        type: "warning",
        title: "Issue Reported",
        referenceId: data.issueNo,
        items: [
          { label: "Product", value: issueModal.lineItem.productName },
          { label: "Issue Type", value: issueType },
          { label: "Shipment", value: shipment.shipmentNo },
        ],
        details: "Visible on Vendor Issues",
      });
    }
    setIssueSaving(false);
  };

  if (loading) return <SkeletonList count={4} type="card" />;

  if (!shipment) {
    return (
      <div className="p-6 text-center space-y-3">
        <p className="text-sm font-semibold text-slate-700">{actionError || "Inward shipment not found"}</p>
        <Link href={backHref} className="text-xs font-semibold text-[#185ad8] hover:underline">
          ← Back to Inward
        </Link>
      </div>
    );
  }

  const statusLabel = !isApproved && !isReturned && shipment.status !== "DELIVERED"
    ? "Pending Approval"
    : isReturned
      ? "Sent Back"
      : shipment.status === "PARTIALLY_DELIVERED"
        ? "Partial"
        : getStatusLabel(shipment.status);

  const pushOk = shipment.zohoPushStatus === "PUSHED" || Boolean(shipment.zohoBillId);
  const pushFailed = shipment.zohoPushStatus === "FAILED" || shipment.zohoPushStatus === "NOT_CONNECTED";
  const vendorDisplay = shipment.vendor?.name || shipment.brand.name;

  const receivedLinesCount = shipment.lineItems.filter((li) => li.isDelivered).length;
  const pendingLinesCount = shipment.lineItems.length - receivedLinesCount;
  const scanProgressPct =
    expectedUnitsCount > 0 ? Math.min(100, Math.round((scannedUnitsCount / expectedUnitsCount) * 100)) : 0;

  const filteredLineItems = shipment.lineItems.filter((li) => {
    if (lineFilter === "pending" && li.isDelivered) return false;
    if (lineFilter === "received" && !li.isDelivered) return false;
    const q = lineSearch.trim().toLowerCase();
    if (!q) return true;
    const displayTitle = (li.product?.name || li.productName).toLowerCase();
    const rawTitle = li.productName.toLowerCase();
    const sku = (li.sku || li.product?.sku || "").toLowerCase();
    if (displayTitle.includes(q) || rawTitle.includes(q) || sku.includes(q)) return true;
    return units.some(
      (u) =>
        (u.inboundLineItemId === li.id || (!u.inboundLineItemId && u.productId === li.product?.id)) &&
        u.unitCode.toLowerCase().includes(q)
    );
  });

  return (
    <div className="max-w-xl lg:max-w-5xl mx-auto space-y-3.5 pb-28 sm:pb-20">
      {/* Compact Stitch Top Bar */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <Link
            href={backHref}
            aria-label="Back to Inward"
            className="h-11 w-11 sm:h-9 sm:w-9 -ml-2 sm:-ml-1.5 rounded-xl flex items-center justify-center text-slate-700 hover:bg-slate-100 hover:text-slate-900 transition-colors focus-ring shrink-0"
          >
            <ArrowLeft className="h-5 w-5 sm:h-4.5 sm:w-4.5" aria-hidden="true" />
          </Link>
          <h1 className="text-lg sm:text-lg font-bold font-mono tracking-tight text-slate-900 truncate">
            {shipment.shipmentNo}
          </h1>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <span
            className={`inline-flex items-center h-7 rounded-full border px-3 text-xs font-semibold ${
              shipment.status === "DELIVERED"
                ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                : isReturned
                  ? "border-red-200 bg-red-50 text-red-800"
                  : !isApproved
                    ? "border-amber-200 bg-amber-50 text-amber-800"
                    : "border-blue-200 bg-blue-50 text-[#185ad8]"
            }`}
          >
            {statusLabel}
          </span>
          {expectedUnitsCount > 0 && (
            <span className="inline-flex items-center h-7 rounded-full border border-slate-200 bg-slate-100 px-2.5 text-xs font-bold text-slate-800 tabular-nums">
              {scannedUnitsCount}/{expectedUnitsCount}
            </span>
          )}
        </div>
      </div>

      {/* Unified Invoice & Stickers Hero Card */}
      <div className="rounded-2xl border border-slate-200 bg-white shadow-2xs overflow-hidden divide-y divide-slate-100">
        <div className="p-3.5 sm:p-4 space-y-3">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-sm sm:text-base font-bold text-slate-900 truncate">{vendorDisplay}</p>
              <p className="text-xs text-slate-500 mt-0.5 truncate">
                <span className="font-mono font-medium text-slate-700">Bill #{shipment.billNo}</span>
                {" · "}
                {shipment.lineItems.length} line{shipment.lineItems.length === 1 ? "" : "s"}
                {expectedUnitsCount > 0 ? ` · ${expectedUnitsCount} cycles` : ""}
              </p>
              {(() => {
                const serializedLines = shipment.lineItems.filter(
                  (li) => li.isSerialized || (shipment.inventoryUnits ?? []).some((u) => u.inboundLineItemId === li.id)
                );
                if (serializedLines.length === 0) return null;
                let totalBoxes = 0;
                let totalBicycles = 0;
                let totalLabels = 0;
                const typeSet = new Set<string>();
                for (const li of serializedLines) {
                  const p = resolveProductPacking(
                    {
                      packingType: li.product?.packingType,
                      cyclesPerBox: li.product?.cyclesPerBox,
                      name: li.product?.name ?? li.productName,
                      sku: li.product?.sku ?? li.sku,
                      brandName: li.product?.brand?.name,
                    },
                    { packingType: li.packingType, cyclesPerBox: li.cyclesPerBox }
                  );
                  const s = computePackingSummary({
                    bicycleCount: li.quantity,
                    packingType: p.packingType,
                    cyclesPerBox: p.cyclesPerBox,
                    isSpecialPacking: p.isSpecialPacking,
                  });
                  totalBoxes += s.boxCount;
                  totalBicycles += s.bicycleCount;
                  totalLabels += s.labelCount;
                  typeSet.add(s.shortLabel);
                }
                return (
                  <div className="flex flex-wrap items-center gap-1.5 mt-1.5">
                    <span className="inline-flex items-center rounded-md bg-blue-50 border border-blue-200 px-2 py-0.5 text-[11px] font-bold text-[#185ad8]">
                      {[...typeSet].join(" + ")}
                    </span>
                    <span className="inline-flex items-center rounded-md bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-800 tabular-nums">
                      {totalBoxes} Box{totalBoxes === 1 ? "" : "es"} · {totalBicycles} Bicycle{totalBicycles === 1 ? "" : "s"} · {totalLabels} Labels
                    </span>
                  </div>
                );
              })()}
            </div>
            <div className="text-right shrink-0 tabular-nums">
              <p className="text-sm sm:text-base font-bold text-slate-900">{formatINR(shipment.totalAmount)}</p>
              <p className="text-[11px] text-slate-500 mt-0.5">{formatDate(shipment.billDate)}</p>
            </div>
          </div>

          {expectedUnitsCount > 0 && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-slate-600">
                  {scannedUnitsCount === 0
                    ? isApproved
                      ? "Ready to scan arrival stickers"
                      : "Stickers pre-generated · awaiting approval"
                    : `${scannedUnitsCount} of ${expectedUnitsCount} cycles scanned into bins`}
                </span>
                <span className="font-mono font-bold text-slate-800 tabular-nums">{scanProgressPct}%</span>
              </div>
              <div className="h-2 w-full rounded-full bg-slate-100 overflow-hidden">
                <div
                  className="h-full rounded-full bg-emerald-500 transition-all duration-300"
                  style={{ width: `${scanProgressPct}%` }}
                />
              </div>
            </div>
          )}
        </div>

        <div className="px-3.5 sm:px-4 py-2.5 bg-slate-50/70 flex items-center justify-between gap-2 flex-wrap text-xs">
          <div className="flex items-center gap-2 flex-wrap">
            <span
              className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-semibold ${
                pushOk
                  ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                  : pushFailed
                    ? "border-red-200 bg-red-50 text-red-700"
                    : "border-slate-200 bg-white text-slate-700"
              }`}
            >
              {pushOk ? "Zoho Synced ✓" : pushFailed ? "Zoho Push Failed" : `Zoho: ${shipment.zohoPushStatus || "Local"}`}
            </span>
            {shipment.billPdfUrl && (
              <a
                href={shipment.billPdfUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white hover:bg-slate-50 px-2 py-0.5 text-[11px] font-semibold text-slate-700"
              >
                Bill PDF <ExternalLink className="h-3 w-3 text-slate-500" aria-hidden="true" />
              </a>
            )}
          </div>

          <div className="flex items-center gap-2 w-full sm:w-auto">
            {expectedUnitsCount > 0 && canPrintLabels && (
              <button
                type="button"
                onClick={() =>
                  setLabelsModalTarget({
                    inboundShipmentId: shipment.id,
                    heading: `${shipment.shipmentNo} · ${vendorDisplay}`,
                  })
                }
                className="flex-1 sm:flex-none inline-flex items-center justify-center gap-1.5 min-h-[44px] sm:min-h-[34px] px-3.5 rounded-xl sm:rounded-lg bg-slate-900 hover:bg-slate-800 text-sm sm:text-xs font-semibold text-white cursor-pointer focus-ring shadow-2xs"
              >
                <Printer className="h-4 w-4 sm:h-3.5 sm:w-3.5" aria-hidden="true" />
                Print Stickers ({expectedUnitsCount})
              </button>
            )}
            {canIntake && !pushOk && (
              <button
                type="button"
                disabled={pushBusy}
                onClick={() => void handleRetryZohoPush()}
                className="inline-flex items-center justify-center gap-1.5 min-h-[44px] sm:min-h-[34px] px-3 rounded-xl sm:rounded-lg border border-slate-300 bg-white hover:bg-slate-50 disabled:opacity-50 text-slate-800 text-sm sm:text-xs font-semibold cursor-pointer focus-ring"
              >
                {pushBusy ? (
                  <Loader2 className="h-4 w-4 sm:h-3.5 sm:w-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <RefreshCw className="h-4 w-4 sm:h-3.5 sm:w-3.5" aria-hidden="true" />
                )}
                {pushFailed ? "Retry Zoho" : "Push Zoho"}
              </button>
            )}
          </div>
        </div>
      </div>

      {actionError && (
        <div className="rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-800 flex items-start gap-2">
          <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
          <span>{actionError}</span>
        </div>
      )}

      {/* Sent Back / Reject Resubmit Banner (Creator / Manager) */}
      {isReturned && (
        <div className="rounded-2xl border border-red-200 bg-red-50/90 p-3.5 sm:p-4 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-2.5">
            <div className="space-y-0.5">
              <p className="text-xs font-bold text-red-900">
                Sent Back for Correction
                {shipment.rejectedBy?.name ? ` by ${shipment.rejectedBy.name}` : ""}
              </p>
              <p className="text-xs text-red-800">{shipment.rejectionNote || "Fix the invoice details and resubmit."}</p>
            </div>
            {(canIntake || canDeliver) && (
              <Button
                type="button"
                size="sm"
                onClick={() => void handleResubmit()}
                disabled={approveLoading}
                className="min-h-[38px] bg-red-700 hover:bg-red-800 text-white text-xs font-semibold shrink-0"
              >
                {approveLoading ? "Submitting…" : "Save & Resubmit"}
              </Button>
            )}
          </div>
          {(canIntake || canDeliver) && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1 border-t border-red-200/70">
              <div>
                <label className="block text-[11px] font-semibold text-red-900 mb-1">Bill / Invoice No</label>
                <input
                  type="text"
                  value={correctionBillNo}
                  onChange={(e) => setCorrectionBillNo(e.target.value)}
                  className="h-9 w-full rounded-lg border border-red-200 bg-white px-2.5 text-xs font-mono text-slate-900"
                />
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-red-900 mb-1">Correction Note</label>
                <input
                  type="text"
                  value={correctionNotes}
                  onChange={(e) => setCorrectionNotes(e.target.value)}
                  placeholder="Describe what was corrected…"
                  className="h-9 w-full rounded-lg border border-red-200 bg-white px-2.5 text-xs text-slate-900"
                />
              </div>
            </div>
          )}
        </div>
      )}

      {/* Approval Gate Card */}
      {!isApproved && !isReturned && shipment.status !== "DELIVERED" && (() => {
        const policy = shipment.approvalPolicy;
        const viewerAuthorized = policy ? policy.canApprove : canApproveInward;
        const creatorRoleLabel = policy?.createdBy?.roleName || shipment.createdBy.role?.name || null;
        const receivingWhName = policy?.receivingWarehouse?.name || shipment.warehouse?.name || null;
        const approverSummary =
          policy && policy.eligibleApprovers.length > 0
            ? policy.eligibleApprovers.map((a) => `${a.name} (${a.roleName})`).join(", ")
            : receivingWhName
              ? `Warehouse Manager (${receivingWhName}) or Administrator`
              : "Authorized Warehouse Manager or Administrator";

        return (
          <div className="rounded-2xl border border-amber-200 bg-amber-50/60 p-3.5 sm:p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-start gap-2.5 min-w-0">
              <span className="h-8 w-8 rounded-lg bg-amber-100 border border-amber-200 text-amber-800 inline-flex items-center justify-center shrink-0 mt-0.5">
                <ShieldCheck className="h-4 w-4" aria-hidden="true" />
              </span>
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-sm font-bold text-slate-900">Pending Warehouse Approval</h2>
                  {receivingWhName && (
                    <span className="inline-flex items-center rounded-md border border-amber-300/80 bg-white px-2 py-0.5 text-[11px] font-semibold text-slate-800">
                      {receivingWhName}
                    </span>
                  )}
                </div>
                <p className="text-xs text-slate-700">
                  Entered by{" "}
                  <strong className="font-semibold text-slate-900">
                    {shipment.createdBy.name}
                    {creatorRoleLabel ? ` (${creatorRoleLabel})` : ""}
                  </strong>
                  {" · "}Can be approved by:{" "}
                  <strong className="font-semibold text-slate-900">{approverSummary}</strong>
                </p>
                {!viewerAuthorized && policy?.restrictionReason && (
                  <p className="text-xs font-medium text-amber-900 bg-amber-100/80 border border-amber-200 rounded-lg px-2.5 py-1.5">
                    {policy.restrictionReason}
                  </p>
                )}
              </div>
            </div>
            {viewerAuthorized && (
              <div className="grid grid-cols-2 sm:flex sm:items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => void handleApprove()}
                  disabled={approveLoading}
                  className="min-h-[40px] px-4 rounded-xl bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer focus-ring"
                >
                  <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                  {approveLoading ? "Approving…" : "Approve"}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setShowReject(true);
                    setRejectNote("");
                  }}
                  disabled={approveLoading}
                  className="min-h-[40px] px-3.5 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 disabled:opacity-50 text-slate-700 text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer focus-ring"
                >
                  <Undo2 className="h-3.5 w-3.5" aria-hidden="true" />
                  Send Back
                </button>
              </div>
            )}
          </div>
        );
      })()}

      {/* Approved & Ready for Receiving Action Card */}
      {isApproved && shipment.status !== "DELIVERED" && (
        <div className="rounded-2xl border border-emerald-200 bg-emerald-50/70 p-3.5 sm:p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start sm:items-center gap-2.5 min-w-0">
            <span className="h-8 w-8 rounded-lg bg-emerald-100 border border-emerald-200 text-emerald-800 inline-flex items-center justify-center shrink-0">
              <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <h2 className="text-sm font-bold text-slate-900">
                Approved for Receiving
                {(shipment.approvalPolicy?.receivingWarehouse?.name || shipment.warehouse?.name)
                  ? ` · ${shipment.approvalPolicy?.receivingWarehouse?.name || shipment.warehouse?.name}`
                  : ""}
              </h2>
              <p className="text-xs text-slate-600">
                Entered by <strong className="font-semibold text-slate-800">{shipment.createdBy.name}</strong>
                {shipment.approvedBy?.name ? (
                  <>
                    {" · "}Approved by <strong className="font-semibold text-emerald-900">{shipment.approvedBy.name}</strong>
                    {shipment.approvedAt ? ` (${formatDateTime(shipment.approvedAt)})` : ""}
                  </>
                ) : null}
              </p>
            </div>
          </div>
          {canDeliver && (
            <button
              type="button"
              onClick={handleStartReceiving}
              className="min-h-[40px] px-4 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 shrink-0 cursor-pointer focus-ring"
            >
              <QrCode className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{expectedUnitsCount > 0 ? "Scan & Put Away" : "Start Receiving"}</span>
            </button>
          )}
        </div>
      )}

      {/* Main Content Stack */}
      <div ref={receivingSectionRef} className="grid grid-cols-1 lg:grid-cols-12 gap-3.5 items-start">
        <div className="lg:col-span-8 space-y-3">
          {/* Physical Arrival Barcode Scanner Bar (Receiver / Approved only) */}
          {canDeliver && isApproved && shipment.status !== "DELIVERED" && expectedUnitsCount > 0 && (
            <Card className="rounded-2xl border-blue-200 bg-blue-50/30 shadow-none">
              <CardContent className="p-3.5 sm:p-4 space-y-2.5">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <label className="text-xs font-bold uppercase tracking-[0.04em] text-slate-800">
                    Scan Arrival Barcode Sticker
                  </label>
                  {bins.length > 0 && (
                    <div className="flex items-center gap-1.5 text-xs">
                      <span className="text-slate-500">Default Bin:</span>
                      <select
                        value={scanFallbackBinId}
                        onChange={(e) => setScanFallbackBinId(e.target.value)}
                        className="h-8 rounded-lg border border-slate-300 bg-white px-2 text-xs font-mono text-slate-800"
                      >
                        {bins.map((b) => (
                          <option key={b.id} value={b.id}>
                            {b.code}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                </div>

                <InlineBarcodeInput
                  placeholder={`Scan sticker e.g. ${units.find((u) => u.status === "EXPECTED")?.unitCode || "C16-10060-1"}`}
                  buttonLabel="Scan In"
                  loading={scanBusy}
                  feedback={scanBanner?.type ?? null}
                  onScan={handleScanSerial}
                />

                {scanBanner && (
                  <div
                    className={`rounded-lg border px-3 py-2 text-xs font-semibold ${
                      scanBanner.type === "success"
                        ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                        : "border-red-200 bg-red-50 text-red-700"
                    }`}
                  >
                    {scanBanner.text}
                  </div>
                )}
              </CardContent>
            </Card>
          )}

          {/* Line Items & Serialized Unit Checklists */}
          <section aria-labelledby="inward-lines-heading" className="space-y-2.5">
            <div className="rounded-2xl border border-slate-200 bg-white p-2.5 sm:p-3 space-y-2">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <h2 id="inward-lines-heading" className="text-xs font-bold uppercase tracking-[0.04em] text-slate-700 px-1">
                  Items ({shipment.lineItems.length})
                </h2>

                <div
                  role="group"
                  aria-label="Filter items by receiving status"
                  className="inline-flex rounded-xl border border-slate-200 bg-slate-100 p-1 text-xs sm:text-[11px] font-semibold"
                >
                  {(
                    [
                      { key: "all" as const, label: `All (${shipment.lineItems.length})` },
                      { key: "pending" as const, label: `Pending (${pendingLinesCount})` },
                      { key: "received" as const, label: `Received (${receivedLinesCount})` },
                    ] as const
                  ).map((tab) => (
                    <button
                      key={tab.key}
                      type="button"
                      onClick={() => setLineFilter(tab.key)}
                      className={`min-h-[36px] sm:min-h-[28px] rounded-lg px-3 sm:px-2.5 transition-colors cursor-pointer ${
                        lineFilter === tab.key
                          ? "bg-white text-slate-900 shadow-2xs"
                          : "text-slate-600 hover:text-slate-900"
                      }`}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>
              </div>

              {shipment.lineItems.length > 3 && (
                <div className="relative">
                  <Search
                    className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400"
                    aria-hidden="true"
                  />
                  <input
                    type="search"
                    value={lineSearch}
                    onChange={(e) => setLineSearch(e.target.value)}
                    placeholder="Search model, SKU, or serial number…"
                    aria-label="Search shipment items"
                    className="h-11 sm:h-9 w-full rounded-xl border border-slate-200 bg-slate-50/70 focus:bg-white pl-9 pr-9 text-sm sm:text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-slate-900"
                  />
                  {lineSearch && (
                    <button
                      type="button"
                      onClick={() => setLineSearch("")}
                      aria-label="Clear search"
                      className="absolute right-1.5 top-1/2 -translate-y-1/2 h-5 w-5 rounded inline-flex items-center justify-center text-slate-400 hover:text-slate-700"
                    >
                      <X className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  )}
                </div>
              )}
            </div>

            {shipment.lineItems.length === 0 ? (
              <div className="rounded-2xl border border-slate-200 bg-white px-4 py-6 text-center text-xs text-slate-500">
                No line items recorded on this bill.
              </div>
            ) : filteredLineItems.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-slate-300 bg-white px-4 py-6 text-center text-xs text-slate-500">
                No items match your current filter.
              </div>
            ) : filteredLineItems.map((li) => {
              const info = putawayItems[li.id];
              const locked = isRuleLocked(li.id);
              const lineUnits = units.filter(
                (u) => u.inboundLineItemId === li.id || (!u.inboundLineItemId && u.productId === li.product?.id)
              );
              const lineScanned = lineUnits.filter((u) => u.status !== "EXPECTED").length;
              const isSerializedCycle = li.isSerialized || lineUnits.length > 0;
              const chosenBinId = binForLine(li.id);
              const cleanProductName = li.product?.name || li.productName;
              const showRawInvoiceSubtitle =
                Boolean(li.product?.name) &&
                li.product!.name.trim().toLowerCase() !== li.productName.trim().toLowerCase();
              const skuDisplay = li.sku || li.product?.sku || "No SKU";
              const isExpanded = Boolean(expandedSerialLines[li.id]) || lineSearch.trim().length > 0;
              const visibleUnits = isExpanded || lineUnits.length <= 4 ? lineUnits : lineUnits.slice(0, 4);
              const hiddenUnitsCount = lineUnits.length - visibleUnits.length;

              const lineComplete =
                li.isDelivered ||
                (isSerializedCycle && lineScanned > 0 && lineScanned === (lineUnits.length || li.quantity));

              return (
                <Card
                  key={li.id}
                  className={`rounded-2xl border-slate-200 border-l-4 shadow-none bg-white ${
                    lineComplete
                      ? "border-l-emerald-500"
                      : isSerializedCycle
                        ? "border-l-[#185ad8]"
                        : "border-l-slate-300"
                  }`}
                >
                  <CardContent className="p-4 space-y-3">
                    <div className="flex items-start justify-between gap-2.5">
                      <div className="min-w-0 flex-1">
                        <p className="text-[15px] sm:text-sm font-bold text-slate-900 leading-snug break-words text-pretty">
                          {cleanProductName}
                        </p>
                        {showRawInvoiceSubtitle && (
                          <p className="text-xs text-slate-400 truncate mt-0.5" title={li.productName}>
                            Bill: {li.productName}
                          </p>
                        )}
                        <div className="flex flex-wrap items-center gap-2 mt-2 text-xs">
                          <span className="rounded-md bg-slate-100 px-2 py-0.5 font-mono text-xs font-semibold text-slate-700">
                            {skuDisplay}
                          </span>
                          <span className="font-semibold text-slate-800">Qty {li.quantity}</span>
                          {isSerializedCycle && (() => {
                            const resolved = resolveProductPacking(
                              {
                                packingType: li.product?.packingType,
                                cyclesPerBox: li.product?.cyclesPerBox,
                                name: li.product?.name ?? li.productName,
                                sku: li.product?.sku ?? li.sku,
                                brandName: li.product?.brand?.name,
                              },
                              { packingType: li.packingType, cyclesPerBox: li.cyclesPerBox }
                            );
                            const summary = computePackingSummary({
                              bicycleCount: li.quantity,
                              packingType: resolved.packingType,
                              cyclesPerBox: resolved.cyclesPerBox,
                              isSpecialPacking: resolved.isSpecialPacking,
                            });
                            const isOverridden = Boolean(li.packingType || li.cyclesPerBox);
                            return (
                              <>
                                <span
                                  className={`inline-flex items-center h-6 rounded-full border px-2.5 text-xs font-bold ${
                                    resolved.packingType === "CKD"
                                      ? "border-indigo-200 bg-indigo-50 text-indigo-800"
                                      : resolved.isSpecialPacking
                                        ? "border-amber-200 bg-amber-50 text-amber-800"
                                        : "border-slate-200 bg-slate-50 text-slate-800"
                                  }`}
                                >
                                  {summary.shortLabel}
                                </span>
                                <span className="inline-flex items-center h-6 rounded-full border border-slate-200 bg-white px-2.5 text-xs font-semibold text-slate-700 tabular-nums">
                                  {summary.boxCount} Box{summary.boxCount === 1 ? "" : "es"} · {summary.bicycleCount} Cycle{summary.bicycleCount === 1 ? "" : "s"} · {summary.labelCount} Labels
                                </span>
                                {isOverridden && (
                                  <span className="inline-flex items-center h-6 rounded-full border border-emerald-200 bg-emerald-50 px-2 text-[11px] font-semibold text-emerald-800">
                                    Confirmed{li.packingConfirmedByName ? ` by ${li.packingConfirmedByName}` : ""}
                                  </span>
                                )}
                                {canApproveInward && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setPackingModalLine(li);
                                      setPackingFormType(resolved.packingType);
                                      setPackingFormCpb(resolved.cyclesPerBox);
                                      setPackingFormNote(li.packingOverrideNote ?? "");
                                      setPackingUpdateMaster(false);
                                      setPackingError("");
                                    }}
                                    className="text-[11px] font-semibold text-[#185ad8] hover:underline cursor-pointer"
                                  >
                                    {isOverridden ? "Edit packing" : "Confirm packing"}
                                  </button>
                                )}
                              </>
                            );
                          })()}
                          {isSerializedCycle ? (
                            <span
                              className={`inline-flex items-center h-6 rounded-full border px-2.5 text-xs font-semibold tabular-nums ${
                                lineScanned > 0 && lineScanned === (lineUnits.length || li.quantity)
                                  ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                                  : "border-blue-200 bg-blue-50 text-[#185ad8]"
                              }`}
                            >
                              {lineScanned}/{lineUnits.length || li.quantity} scanned
                            </span>
                          ) : (
                            <span className="inline-flex items-center h-6 rounded-full bg-slate-100 px-2.5 text-xs font-medium text-slate-600">
                              Qty only
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        {lineUnits.length > 0 && canPrintLabels && (
                          <button
                            type="button"
                            title={`Print ${lineUnits.length} cycle sticker${lineUnits.length === 1 ? "" : "s"} for ${cleanProductName}`}
                            aria-label={`Print stickers for ${cleanProductName}`}
                            onClick={() =>
                              setLabelsModalTarget({
                                unitIds: lineUnits.map((u) => u.id),
                                heading: `${skuDisplay} · ${cleanProductName}`,
                              })
                            }
                            className="min-h-[38px] sm:min-h-[32px] px-2.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 inline-flex items-center gap-1.5 text-xs font-semibold text-slate-700 cursor-pointer focus-ring"
                          >
                            <Printer className="h-4 w-4 sm:h-3.5 sm:w-3.5 text-slate-600" aria-hidden="true" />
                            <span>Print</span>
                          </button>
                        )}

                        {li.isDelivered ? (
                          <Badge variant="success" className="shrink-0 text-[11px]">
                            Received ×{li.deliveredQty ?? li.quantity} ✓
                          </Badge>
                        ) : canDeliver && isApproved ? (
                          <button
                            type="button"
                            onClick={() => {
                              setIssueModal({ lineItem: li });
                              setIssueType("SHORTAGE");
                              setIssueQty(1);
                              setIssueNotes("");
                              setIssueError("");
                            }}
                            className="shrink-0 text-[11px] font-semibold text-amber-700 hover:text-amber-900 underline"
                          >
                            Issue
                          </button>
                        ) : null}
                      </div>
                    </div>

                    {/* Home Bin Rule / Picker — shown only when locked rule exists OR receiving is unlocked */}
                    {!li.isDelivered && (locked || info?.suggestedBin || (canDeliver && isApproved)) && (
                      <div className="rounded-xl bg-slate-50 border border-slate-200/80 px-3 py-2 text-xs">
                        {locked && info?.suggestedBin ? (
                          <div className="flex items-center justify-between gap-2 flex-wrap">
                            <span className="inline-flex items-center gap-1.5 font-medium text-slate-800">
                              <Lock className="h-3.5 w-3.5 text-[#185ad8]" />
                              Home Bin: <strong className="font-mono">{info.suggestedBin.code}</strong>
                            </span>
                            <span className="text-[11px] text-slate-500">{info.matchedRule?.label || "Locked rule"}</span>
                          </div>
                        ) : canDeliver && isApproved ? (
                          <div className="flex flex-col sm:flex-row sm:items-center gap-2 justify-between">
                            <span className="inline-flex items-center gap-1 text-slate-600 font-medium">
                              <MapPin className="h-3.5 w-3.5 text-slate-400" />
                              {info?.suggestedBin ? `Suggested: ${info.suggestedBin.code}` : "Putaway Bin"}
                            </span>
                            <select
                              aria-label={`Bin for ${cleanProductName}`}
                              value={chosenBinId}
                              onChange={(e) => setBinForLine(li.id, e.target.value)}
                              className="min-h-[44px] sm:min-h-[36px] rounded-xl sm:rounded-lg border border-slate-300 bg-white px-3 text-sm sm:text-xs font-mono text-slate-900"
                            >
                              <option value="">Select destination bin *</option>
                              {bins.map((b) => (
                                <option key={b.id} value={b.id}>
                                  {b.code}
                                </option>
                              ))}
                            </select>
                          </div>
                        ) : info?.suggestedBin ? (
                          <span className="inline-flex items-center gap-1 text-slate-600">
                            <MapPin className="h-3.5 w-3.5 text-slate-400" />
                            Suggested Bin: <strong className="font-mono text-slate-800">{info.suggestedBin.code}</strong>
                          </span>
                        ) : null}
                      </div>
                    )}

                    {/* Compact Serialized Unit List / Chips */}
                    {lineUnits.length > 0 && (
                      <div className="space-y-1.5">
                        {canDeliver && isApproved ? (
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                            {visibleUnits.map((u) => {
                              const scanned = u.status !== "EXPECTED";
                              return (
                                <div
                                  key={u.id}
                                  className={`flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-xs ${
                                    scanned
                                      ? "border-emerald-200 bg-emerald-50/70"
                                      : "border-slate-200 bg-slate-50/40"
                                  }`}
                                >
                                  <div className="flex items-center gap-1.5 min-w-0">
                                    <QrCode
                                      className={`h-3.5 w-3.5 shrink-0 ${
                                        scanned ? "text-emerald-600" : "text-slate-400"
                                      }`}
                                    />
                                    <span className="font-mono font-bold text-slate-900 truncate">
                                      {u.unitCode}
                                    </span>
                                  </div>
                                  {scanned ? (
                                    <span className="inline-flex items-center gap-1 rounded-full bg-emerald-600 px-2 py-0.5 text-[10px] font-semibold text-white shrink-0">
                                      {u.bin?.code || li.bin?.code || "Binned"} ✓
                                    </span>
                                  ) : (
                                    <button
                                      type="button"
                                      disabled={scanBusy}
                                      onClick={() => void handleScanSerial(u.unitCode)}
                                      className="min-h-[38px] sm:min-h-[28px] rounded-lg sm:rounded-md border border-slate-300 bg-white px-3 sm:px-2 text-xs sm:text-[11px] font-semibold text-slate-800 hover:border-[#185ad8] hover:text-[#185ad8] shrink-0 cursor-pointer"
                                    >
                                      Scan
                                    </button>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        ) : (
                          <div className="flex flex-wrap items-center gap-1.5">
                            {visibleUnits.map((u) => {
                              const scanned = u.status !== "EXPECTED";
                              return (
                                <span
                                  key={u.id}
                                  className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-[11px] font-semibold ${
                                    scanned
                                      ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                                      : "border-slate-200 bg-slate-50 text-slate-700"
                                  }`}
                                >
                                  {u.unitCode}
                                  {scanned && <CheckCircle2 className="h-3 w-3 text-emerald-600" aria-hidden="true" />}
                                </span>
                              );
                            })}
                          </div>
                        )}

                        {lineUnits.length > 4 && lineSearch.trim().length === 0 && (
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedSerialLines((prev) => ({
                                ...prev,
                                [li.id]: !prev[li.id],
                              }))
                            }
                            className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#185ad8] hover:underline cursor-pointer"
                          >
                            {isExpanded ? (
                              <>
                                <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                                Show fewer serials
                              </>
                            ) : (
                              <>
                                <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                                Show +{hiddenUnitsCount} more serial{hiddenUnitsCount === 1 ? "" : "s"}
                              </>
                            )}
                          </button>
                        )}
                      </div>
                    )}

                    {/* Line Action Button (for Spares qty-only OR guided receive of remaining cycle line) */}
                    {canDeliver && isApproved && !li.isDelivered && (
                      <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                        {isSerializedCycle ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={itemLoading === li.id || !chosenBinId}
                            onClick={() => setActiveGuided(li)}
                            className="w-full sm:w-auto min-h-[44px] rounded-xl text-sm sm:text-xs font-semibold"
                          >
                            Batch Receive Remaining ({li.quantity - lineScanned}) →
                          </Button>
                        ) : (
                          <Button
                            type="button"
                            size="sm"
                            disabled={itemLoading === li.id || !chosenBinId}
                            onClick={() => void handleMarkItemDelivered(li)}
                            className="w-full sm:w-auto min-h-[44px] rounded-xl bg-[#185ad8] hover:bg-[#1047b3] text-white text-sm sm:text-xs font-semibold"
                          >
                            {itemLoading === li.id ? (
                              <>
                                <Loader2 className="h-4 w-4 animate-spin mr-1.5" /> Receiving…
                              </>
                            ) : (
                              `Receive Qty ×${li.quantity} →`
                            )}
                          </Button>
                        )}
                      </div>
                    )}

                    {/* Pre-booked customer alert inside line item */}
                    {li.preBookedCustomerName && (
                      <div className="rounded-lg border border-blue-200 bg-blue-50/80 px-3 py-2 flex items-center justify-between gap-2 text-xs">
                        <span className="text-blue-950 font-medium">
                          Pre-Booked: <strong>{li.preBookedCustomerName}</strong>{" "}
                          {li.preBookedCustomerPhone ? `(${li.preBookedCustomerPhone})` : ""}
                        </span>
                        {li.preBookedCustomerPhone && (
                          <button
                            type="button"
                            onClick={() => void handleWhatsApp(li)}
                            className="inline-flex items-center gap-1 rounded-md bg-emerald-600 hover:bg-emerald-700 px-2.5 py-1 text-[11px] font-semibold text-white shrink-0"
                          >
                            <Phone className="h-3 w-3" /> WhatsApp
                          </button>
                        )}
                      </div>
                    )}
                  </CardContent>
                </Card>
              );
            })}
          </section>
        </div>

        {/* RIGHT 4 COLS: Compact Structured Sign-Off Table */}
        <div className="lg:col-span-4 space-y-3">
          <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
            <div className="px-3.5 py-2.5 border-b border-slate-100">
              <h2 className="text-xs font-semibold text-slate-700">Activity &amp; Sign-Off</h2>
            </div>
            <div className="divide-y divide-slate-100 text-xs">
              <div className="px-3.5 py-2.5 flex items-center justify-between gap-2">
                <span className="text-slate-500">Entered</span>
                <div className="text-right tabular-nums">
                  <span className="font-medium text-slate-900">{shipment.createdBy.name}</span>
                  <span className="block text-[11px] text-slate-400">{formatDateTime(shipment.createdAt)}</span>
                </div>
              </div>
              <div className="px-3.5 py-2.5 flex items-center justify-between gap-2">
                <span className="text-slate-500">Approved</span>
                {shipment.approvedBy ? (
                  <div className="text-right tabular-nums">
                    <span className="font-medium text-slate-900">{shipment.approvedBy.name}</span>
                    {shipment.approvedAt && (
                      <span className="block text-[11px] text-slate-400">{formatDateTime(shipment.approvedAt)}</span>
                    )}
                  </div>
                ) : (
                  <span className="text-slate-500 font-medium">Pending</span>
                )}
              </div>
              {shipment.deliveredBy && (
                <div className="px-3.5 py-2.5 flex items-center justify-between gap-2">
                  <span className="text-slate-500">Received</span>
                  <div className="text-right tabular-nums">
                    <span className="font-medium text-slate-900">{shipment.deliveredBy.name}</span>
                    {shipment.deliveredAt && (
                      <span className="block text-[11px] text-slate-400">{formatDateTime(shipment.deliveredAt)}</span>
                    )}
                  </div>
                </div>
              )}
              {pushOk && shipment.zohoPushedAt && (
                <div className="px-3.5 py-2.5 flex items-center justify-between gap-2">
                  <span className="text-slate-500">Zoho Synced</span>
                  <span className="text-[11px] text-slate-500 tabular-nums">{formatDateTime(shipment.zohoPushedAt)}</span>
                </div>
              )}
              {shipment.zohoPushError && !pushOk && (
                <div className="px-3.5 py-2.5 text-red-700 text-[11px]">
                  Zoho error: {shipment.zohoPushError}
                </div>
              )}
            </div>
          </div>

          {canDeleteInward && (
            <button
              type="button"
              onClick={() => setShowDeleteConfirm(true)}
              disabled={actionLoading}
              className="w-full min-h-[38px] inline-flex items-center justify-center gap-1.5 rounded-xl border border-red-200 bg-white text-xs font-medium text-red-600 hover:bg-red-50 cursor-pointer focus-ring"
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" /> Delete Shipment
            </button>
          )}
        </div>
      </div>

      {/* Modals */}
      {packingModalLine && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4">
          <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-5 shadow-xl space-y-3">
            <h2 className="text-base font-bold text-slate-900">Confirm Actual Inward Packing</h2>
            <p className="text-xs text-slate-600">
              {packingModalLine.product?.name ?? packingModalLine.productName} · Qty {packingModalLine.quantity} piece{packingModalLine.quantity === 1 ? "" : "s"} (invoice quantity &amp; serials stay unchanged).
            </p>
            {packingError && (
              <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
                {packingError}
              </div>
            )}
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="text-[11px] font-semibold text-slate-600">Assembly Type</label>
                <select
                  value={packingFormType}
                  onChange={(e) => {
                    const nextType = e.target.value as PackingAssemblyType;
                    setPackingFormType(nextType);
                    setPackingFormCpb(nextType === "CKD" ? 2 : 1);
                  }}
                  className="mt-1 w-full h-9 rounded-lg border border-slate-300 bg-white px-2 text-xs font-semibold"
                >
                  <option value="SKD">SKD (Default 1/box)</option>
                  <option value="CKD">CKD (Default 2/box)</option>
                </select>
              </div>
              <div>
                <label className="text-[11px] font-semibold text-slate-600">Cycles Per Box</label>
                <select
                  value={packingFormCpb}
                  onChange={(e) => setPackingFormCpb(Number(e.target.value) === 2 ? 2 : 1)}
                  className="mt-1 w-full h-9 rounded-lg border border-slate-300 bg-white px-2 text-xs font-semibold"
                >
                  <option value={1}>1 bicycle / box (2 labels)</option>
                  <option value={2}>2 bicycles / box (4 labels)</option>
                </select>
              </div>
            </div>
            <div>
              <label className="text-[11px] font-semibold text-slate-600">Confirmation Note (optional)</label>
              <input
                type="text"
                value={packingFormNote}
                onChange={(e) => setPackingFormNote(e.target.value)}
                placeholder="e.g. Received in 2-per-carton SKD box"
                className="mt-1 w-full h-9 rounded-lg border border-slate-300 px-2.5 text-xs"
              />
            </div>
            {canUpdateProductMaster && packingModalLine.productId && (
              <label className="flex items-start gap-2 rounded-lg border border-slate-200 bg-slate-50 p-2.5 text-xs text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={packingUpdateMaster}
                  onChange={(e) => setPackingUpdateMaster(e.target.checked)}
                  className="mt-0.5 rounded border-slate-300"
                />
                <span>Also update Product Master default for future shipments</span>
              </label>
            )}
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setPackingModalLine(null)}
                disabled={packingSaving}
                className="min-h-[38px] px-3 rounded-lg border border-slate-200 text-xs font-semibold text-slate-700 hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmPacking()}
                disabled={packingSaving}
                className="min-h-[38px] px-4 rounded-lg bg-[#185ad8] hover:bg-[#1047b3] text-white text-xs font-semibold disabled:opacity-50"
              >
                {packingSaving ? "Saving…" : "Confirm Packing"}
              </button>
            </div>
          </div>
        </div>
      )}

      {labelsModalTarget && (
        <UnitLabelSheet
          inboundShipmentId={labelsModalTarget.inboundShipmentId}
          unitIds={labelsModalTarget.unitIds}
          heading={labelsModalTarget.heading}
          onClose={() => setLabelsModalTarget(null)}
        />
      )}

      {showReject && (
        <dialog
          ref={rejectDialogRef}
          aria-labelledby="reject-shipment-title"
          onClose={() => setShowReject(false)}
          className="m-auto w-[calc(100%-2rem)] max-w-md rounded-2xl border border-slate-200 bg-white p-5 text-slate-900 shadow-xl [overscroll-behavior:contain] backdrop:bg-slate-950/50 backdrop:[overflow:hidden] backdrop:[overscroll-behavior:contain]"
        >
          <div className="space-y-3">
            <h1 id="reject-shipment-title" className="text-base font-bold text-slate-900">
              Send Back Inward Shipment
            </h1>
            <p className="text-xs text-slate-600">
              Tell the manager what needs to be fixed on bill {shipment.billNo}:
            </p>
            <textarea
              value={rejectNote}
              onChange={(e) => setRejectNote(e.target.value)}
              rows={3}
              placeholder="e.g. Wrong bill date or missing SKU…"
              className="w-full rounded-lg border border-slate-300 p-2.5 text-xs focus:outline-none focus:border-slate-900"
            />
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => setShowReject(false)}>
                Cancel
              </Button>
              <Button
                type="button"
                variant="destructive"
                size="sm"
                disabled={rejectNote.trim().length === 0 || approveLoading}
                onClick={() => void handleReject()}
              >
                {approveLoading ? "Sending…" : "Send Back"}
              </Button>
            </div>
          </div>
        </dialog>
      )}

      {issueModal && (
        <dialog
          ref={issueDialogRef}
          aria-labelledby="report-issue-title"
          onClose={() => setIssueModal(null)}
          className="m-auto w-[calc(100%-2rem)] max-w-md rounded-2xl border border-slate-200 bg-white p-5 text-slate-900 shadow-xl [overscroll-behavior:contain] backdrop:bg-slate-950/50 backdrop:[overflow:hidden] backdrop:[overscroll-behavior:contain]"
        >
          <div className="space-y-3">
            <h1 id="report-issue-title" className="text-base font-bold text-slate-900">
              Report Shortage / Damage
            </h1>
            <p className="text-xs font-medium text-slate-700">
              {issueModal.lineItem.product?.name || issueModal.lineItem.productName}
            </p>
            {issueError && <p className="text-xs text-red-700">{issueError}</p>}
            <div>
              <label className="text-xs font-medium text-slate-700 mb-1 block">Issue Type</label>
              <select
                value={issueType}
                onChange={(e) => setIssueType(e.target.value)}
                className="w-full h-10 rounded-lg border border-slate-300 px-3 text-xs"
              >
                <option value="SHORTAGE">Shortage (Units missing)</option>
                <option value="DAMAGE">Damage in Transit</option>
                <option value="WRONG_ITEM">Wrong Item Sent</option>
                <option value="QUALITY">Quality Issue</option>
              </select>
            </div>
            {(issueType === "SHORTAGE" || issueType === "DAMAGE") && (
              <div>
                <label className="text-xs font-medium text-slate-700 mb-1 block">
                  {issueType === "SHORTAGE" ? "Units short" : "Units damaged"}
                </label>
                <input
                  type="number"
                  min={1}
                  max={issueModal.lineItem.quantity}
                  value={issueQty}
                  onChange={(e) => setIssueQty(Math.max(1, parseInt(e.target.value || "1", 10)))}
                  className="w-full h-10 rounded-lg border border-slate-300 px-3 text-xs font-mono"
                />
              </div>
            )}
            <div>
              <label className="text-xs font-medium text-slate-700 mb-1 block">Notes (optional)</label>
              <textarea
                value={issueNotes}
                onChange={(e) => setIssueNotes(e.target.value)}
                rows={2}
                className="w-full rounded-lg border border-slate-300 p-2.5 text-xs"
              />
            </div>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => setIssueModal(null)}>
                Cancel
              </Button>
              <Button type="button" size="sm" disabled={issueSaving} onClick={() => void handleReportIssue()}>
                {issueSaving ? "Submitting…" : "Submit Issue"}
              </Button>
            </div>
          </div>
        </dialog>
      )}

      {showDeleteConfirm && (
        <dialog
          ref={deleteDialogRef}
          aria-labelledby="delete-shipment-title"
          onClose={() => setShowDeleteConfirm(false)}
          className="m-auto w-[calc(100%-2rem)] max-w-sm rounded-2xl border border-slate-200 bg-white p-5 text-slate-900 shadow-xl [overscroll-behavior:contain] backdrop:bg-slate-950/50 backdrop:[overflow:hidden] backdrop:[overscroll-behavior:contain]"
        >
          <div className="space-y-3">
            <h1 id="delete-shipment-title" className="text-base font-bold text-slate-900">
              Delete Inward Shipment?
            </h1>
            <p className="text-xs text-slate-600">
              This will delete {shipment.shipmentNo} and remove its pre-generated/received stock (only allowed if no units were sold or transferred).
            </p>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => setShowDeleteConfirm(false)}>
                Cancel
              </Button>
              <Button type="button" variant="destructive" size="sm" onClick={() => void handleDelete()}>
                Delete
              </Button>
            </div>
          </div>
        </dialog>
      )}

      {activeGuided && (
        <InboundReceiveSheet
          open={Boolean(activeGuided)}
          shipmentNo={shipment.shipmentNo}
          brandName={vendorDisplay}
          lineIndex={shipment.lineItems.findIndex((x) => x.id === activeGuided.id) + 1}
          totalLines={shipment.lineItems.length}
          line={activeGuided}
          bins={bins}
          selectedBinId={binForLine(activeGuided.id)}
          onSelectBin={(binId) => setBinForLine(activeGuided.id, binId)}
          ruleLocked={isRuleLocked(activeGuided.id)}
          ruleLabel={putawayItems[activeGuided.id]?.matchedRule?.label ?? null}
          ruleBin={putawayItems[activeGuided.id]?.suggestedBin ?? null}
          busy={itemLoading === activeGuided.id}
          onConfirmReceive={() => {
            const target = activeGuided;
            setActiveGuided(null);
            if (target) void handleMarkItemDelivered(target);
          }}
          onReportIssue={() => {
            const target = activeGuided;
            setActiveGuided(null);
            if (target) {
              setIssueModal({ lineItem: target });
              setIssueType("SHORTAGE");
              setIssueQty(1);
              setIssueNotes("");
              setIssueError("");
            }
          }}
          onClose={() => setActiveGuided(null)}
        />
      )}

      {successMsg && (
        <ActionConfirmation
          open={true}
          type="success"
          title="Inward Shipment Completed"
          referenceId={successMsg.shipmentNo}
          items={[
            { label: "Lines Received", value: `${successMsg.deliveredCount} items` },
            { label: "Bill", value: shipment.billNo },
          ]}
          details="All items received, binned, and stock updated."
          onClose={() => setSuccessMsg(null)}
        />
      )}

      {confirmation && (
        <ActionConfirmation
          open={true}
          type={confirmation.type}
          title={confirmation.title}
          referenceId={confirmation.referenceId}
          items={confirmation.items}
          details={confirmation.details}
          onClose={() => setConfirmation(null)}
        />
      )}
    </div>
  );
}

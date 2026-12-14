export interface AuditLineItem {
  id: string;
  binId?: string | null;
  systemQty: number;
  countedQty: number | null;
  assembledQty: number | null;
  unassembledQty: number | null;
  variance: number | null;
  notes: string | null;
  countedAt: string | null;
  scannedUnitIds?: string[];
  bin?: {
    id: string;
    code: string;
    name: string;
    nonAssemblable?: boolean;
  } | null;
  product: {
    id?: string;
    name: string;
    sku: string;
    currentStock?: number;
    category: { name: string } | null;
    brand: { name: string } | null;
    bin?: { code: string; location: string } | null;
  };
}

export interface AuditBinRow {
  id: string;
  binId: string;
  status: "PENDING" | "IN_PROGRESS" | "SAVED";
  ruleSummary: string | null;
  startedAt: string | null;
  startedById?: string | null;
  startedBy?: { id?: string; name: string } | null;
  savedAt: string | null;
  savedById?: string | null;
  savedBy?: { id?: string; name: string } | null;
  totalLines: number;
  countedLines: number;
  foundUnits: number;
  bin: {
    id: string;
    code: string;
    name: string;
    floor: string | null;
    zone: string | null;
    directions: string | null;
    nonAssemblable: boolean;
  };
}

export interface MisplacedItemRow {
  id: string;
  scannedCode: string;
  quantity: number;
  mismatchReason: string;
  status: "QUEUED" | "MOVED" | "CANCELLED";
  movedAt?: string | null;
  movedBy?: { name: string } | null;
  product: {
    id: string;
    name: string;
    sku: string;
    brand?: { name: string } | null;
  };
  unit?: {
    id: string;
    unitCode: string;
  } | null;
  foundInBin: {
    id: string;
    code: string;
    name: string;
    floor?: string | null;
    zone?: string | null;
  };
  homeBin: {
    id: string;
    code: string;
    name: string;
    floor?: string | null;
    zone?: string | null;
  } | null;
}

export interface AuditDetailSummary {
  id: string;
  countNo: string | null;
  title: string;
  status: string;
  dueDate: string;
  completedAt: string | null;
  approvedAt: string | null;
  approvedBy: { name: string } | null;
  rejectionReason: string | null;
  notes: string | null;
  assignedTo: { name: string };
  assignedToId: string;
  storeId?: string | null;
  warehouseId?: string | null;
  store?: { id: string; name: string } | null;
  warehouse?: { id: string; name: string } | null;
  bin: {
    id: string;
    code: string;
    name: string;
    location: string | null;
    directions: string | null;
    floor: string | null;
    zone: string | null;
    nonAssemblable?: boolean;
  } | null;
  isMultiBin?: boolean;
  totalBins?: number;
  savedBins?: number;
  queuedMisplacedCount?: number;
  movedMisplacedCount?: number;
  stockCountBins?: AuditBinRow[];
  misplacedItems?: MisplacedItemRow[];
  items?: AuditLineItem[];
  scopeLabel: string;
  canParticipate?: boolean;
  canCorrectStock: boolean;
  totalItems: number;
  countedItems: number;
  positiveItems?: number;
  zeroItems?: number;
  totalCountedUnits?: number;
  totalVariance: number;
  itemsWithVariance: number;
}

export interface AuditSkuSearchResult {
  id: string;
  sku: string;
  name: string;
  color?: string | null;
  brandName: string | null;
  categoryName: string | null;
}

export interface ActiveScannedBin {
  id: string;
  code: string;
  name: string;
  floor: string | null;
  zone: string | null;
  directions: string | null;
  nonAssemblable: boolean;
  warehouseName: string;
  ruleSummary: string;
}

export interface ScanBinApiResponse {
  bin: ActiveScannedBin;
  items: AuditLineItem[];
  misplacedItems: MisplacedItemRow[];
  binProgress: {
    binIndex: number;
    savedBins: number;
    totalBins: number;
  };
}

export type ScanItemApiResponse =
  | {
      outcome: "MATCHED";
      scannedCode: string;
      isUnitScan: boolean;
      condition: "BOXED" | "ASSEMBLED";
      addedQty: number;
      item: AuditLineItem;
    }
  | {
      outcome: "ALREADY_SCANNED";
      scannedCode: string;
      productName: string;
      message: string;
    }
  | {
      outcome: "WRONG_BIN";
      duplicate: boolean;
      misplacedItem: MisplacedItemRow;
      activeBin: { id: string; code: string; ruleSummary: string };
      homeBin: {
        id: string;
        code: string;
        name: string;
        floor: string | null;
        zone: string | null;
      } | null;
      homeBinRuleSummary: string | null;
      mismatchReason: string;
    };

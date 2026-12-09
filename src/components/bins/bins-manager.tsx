"use client";

import { useState, useEffect, useMemo } from "react";
import { usePermissions } from "@/lib/use-permissions";
import {
  Boxes,
  Plus,
  ArrowRightLeft,
  Printer,
  Search,
  Wrench,
  Bike,
  Sparkles,
  Info,
  X,
  Trash2,
  History,
  Pencil,
  Building2,
  ShieldOff,
  ChevronDown,
} from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { CategoryMultiSelect } from "@/components/category-multi-select";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { UnitLabelSheet } from "@/components/units/unit-label-sheet";
import { BinLabelSheet } from "@/components/bins/bin-label-sheet";
import { DeleteBinDialog } from "@/components/bins/delete-bin-dialog";
import { apiTry } from "@/lib/api-client";
import { createLogger } from "@/lib/logger";
import { siteLabelMap } from "@/lib/warehouses/site-label";

const log = createLogger("bins:manager");

/**
 * A bin is identified by ONE name, and that name is its code: it is what the 100×50 bin sticker
 * prints in large type next to the barcode. Display name, zone and landmark directions were
 * dropped from the forms (owner, 9 Dec 2026); old values stay in the database, just unused here.
 */
const BIN_NAME_MAX = 20; // binSchema.code max
const FLOOR_OPTIONS = [
  { value: "Ground", label: "Ground Floor" },
  { value: "First", label: "First Floor" },
] as const;
type FloorValue = (typeof FLOOR_OPTIONS)[number]["value"];

/** Maps any saved floor text ("Ground", "1st Floor", "First") onto a dropdown value. */
function toFloorValue(raw?: string | null): FloorValue {
  return /\b(1st|first)\b/i.test(raw ?? "") ? "First" : "Ground";
}

/** "Ground Floor" / "First Floor" for known values; anything else saved earlier is shown as-is. */
function floorLabel(raw?: string | null): string | null {
  const v = (raw ?? "").trim();
  if (!v) return null;
  if (/\bground\b/i.test(v)) return "Ground Floor";
  if (/\b(1st|first)\b/i.test(v)) return "First Floor";
  return v;
}

/** Older bins carry a separate descriptive name; show it only when it differs from the code. */
function extraName(bin: { code: string; name: string }): string | null {
  const n = bin.name?.trim();
  return n && n.toUpperCase() !== bin.code.toUpperCase() ? n : null;
}

interface Warehouse {
  id: string;
  code: string;
  name: string;
  kind: "FLOOR" | "GODOWN";
  storeId: string;
  store?: { id: string; name: string; code: string } | null;
}

interface BinSummary {
  id: string;
  code: string;
  name: string;
  warehouseId: string;
  warehouse: { id: string; name: string; code: string; kind: string };
  location?: string | null;
  directions?: string | null;
  floor?: string | null;
  zone?: string | null;
  capacity?: number | null;
  isAssemblyArea: boolean;
  /** Items stored here need no assembly (R42, P6). Fixed when the bin is created (P6a). */
  nonAssemblable?: boolean;
  isActive: boolean;
  _count: {
    products: number;
    binStocks: number;
    units: number;
    /** How many home-bin rules point here — removed with the bin on delete (plan 0310, Q1). */
    homeBinRules?: number;
  };
  /** R5 / Q9: live units only, split on `assembledAt` — from one groupBy in `GET /api/bins`. */
  unitCounts?: { total: number; assembled: number; unassembled: number };
}

interface InventoryUnitDetail {
  id: string;
  unitCode: string;
  frameNumber?: string | null;
  status: string;
  /** Stamped when the unit entered a no-assembly bin; kept through transfers (P6). */
  nonAssemblable?: boolean;
  assembledBy?: { id: string; name: string } | null;
  product: {
    id: string;
    sku: string;
    name: string;
    brand: { id: string; name: string };
    category: { id: string; name: string };
  };
}

interface MovementLog {
  id: string;
  createdAt: string;
  reason: string;
  quantity: number;
  movedBy: { id: string; name: string };
  fromBin?: { id: string; code: string; name: string } | null;
  toBin?: { id: string; code: string; name: string } | null;
  unit?: { id: string; unitCode: string } | null;
  product?: { id: string; sku: string; name: string } | null;
}

interface HomeRule {
  id: string;
  warehouseId: string;
  warehouse: { id: string; name: string; code: string };
  brand?: { id: string; name: string } | null;
  category?: { id: string; name: string; parentId?: string | null } | null;
  /** "Cycles › Kids › 16 inch" — the rule names a leaf, so the leaf's name alone is ambiguous. */
  categoryPath?: string | null;
  bin: { id: string; code: string; name: string; directions?: string | null; nonAssemblable?: boolean };
  /** Saved before rules had to name a brand AND a category (plan 2109-bin-audit-lists-rule-products, R5). */
  incomplete?: boolean;
}

/** The flat rows `/api/categories` returns, as much of them as the tree picker needs. */
interface CategoryRow {
  id: string;
  name: string;
  parentId: string | null;
  isActive?: boolean;
}

/**
 * Warehouse bins — directory and home-bin rules. Bins are always on (plan 2109, Q27); the
 * Unmatched tab, the per-rule Apply button and both Generate-codes buttons were removed (R29, Q21, Q24).
 *
 * Extracted verbatim from src/app/(dashboard)/bins/page.tsx (plan 1709-priority-build-and-stock-
 * flow, Part F, R32) with no behaviour change, so it can render both at /bins and as the Bins tab
 * of Admin › Settings › Store management (/stores?tab=bins). Part H extends it.
 */
export function BinsManager() {
  const { canCreate, canEdit, canDelete } = usePermissions();

  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [selectedWarehouseId, setSelectedWarehouseId] = useState<string>("ALL");
  const [bins, setBins] = useState<BinSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState("");
  const [filterAssemblyOnly, setFilterAssemblyOnly] = useState(false);
  const [sortBy, setSortBy] = useState<"code-asc" | "qty-desc">("code-asc");

  // The "directory" / "Unmatched Inbound" tabs and the bin-tracking switch were removed (plan
  // 2109: R29 dropped, R34 makes a bin mandatory at receive, Q27 bins always on).

  // Modals
  const [showAddModal, setShowAddModal] = useState(false);
  const [showRulesModal, setShowRulesModal] = useState(false);
  const [showMoveModal, setShowMoveModal] = useState(false);
  const [selectedBinForDetail, setSelectedBinForDetail] = useState<BinSummary | null>(null);

  // Add Bin Form State
  const [newBinWarehouseId, setNewBinWarehouseId] = useState("");
  const [newBinName, setNewBinName] = useState("");
  const [newBinFloor, setNewBinFloor] = useState<FloorValue>("Ground");
  const [newBinIsAssembly, setNewBinIsAssembly] = useState(false);
  // R42, P6a: set here and nowhere else — the edit form shows it read-only.
  const [newBinNonAssemblable, setNewBinNonAssemblable] = useState(false);
  const [newBinSaving, setNewBinSaving] = useState(false);
  const [formError, setFormError] = useState("");

  // Edit Bin Form State
  const [editingBin, setEditingBin] = useState<BinSummary | null>(null);
  const [editBinName, setEditBinName] = useState("");
  const [editBinFloor, setEditBinFloor] = useState<FloorValue>("Ground");
  const [editBinCapacity, setEditBinCapacity] = useState("");
  const [editBinIsAssembly, setEditBinIsAssembly] = useState(false);
  // The Active checkbox is gone (plan 0310, Q11): Delete is the one way to retire a bin.
  const [editBinSaving, setEditBinSaving] = useState(false);
  const [editFormError, setEditFormError] = useState("");

  // Details Modal State
  const [binDetailsLoading, setBinDetailsLoading] = useState(false);
  const [detailedUnits, setDetailedUnits] = useState<InventoryUnitDetail[]>([]);
  const [detailedMovements, setDetailedMovements] = useState<MovementLog[]>([]);
  // R5: the drawer's Total · Assembled · Unassembled, from the same helper as the card.
  const [detailCounts, setDetailCounts] = useState<{ total: number; assembled: number; unassembled: number } | null>(null);

  // Move Modal State
  const [moveUnitId, setMoveUnitId] = useState("");
  const [moveFromBinId, setMoveFromBinId] = useState("");
  const [moveToBinId, setMoveToBinId] = useState("");
  const [moveReason, setMoveReason] = useState("");
  const [moveSaving, setMoveSaving] = useState(false);
  const [moveError, setMoveError] = useState("");

  // Delete (plan 0310, Part A). `reopenDeleteFor` brings the dialog back after "Move everything
  // out", so the person lands on the now-empty bin's Delete button instead of hunting for it.
  const [deletingBin, setDeletingBin] = useState<BinSummary | null>(null);
  const [reopenDeleteFor, setReopenDeleteFor] = useState<string | null>(null);

  // Home Rules State
  const [rulesWarehouseId, setRulesWarehouseId] = useState("");
  const [homeRules, setHomeRules] = useState<HomeRule[]>([]);
  const [rulesLoading, setRulesLoading] = useState(false);
  const [brands, setBrands] = useState<{ id: string; name: string }[]>([]);
  const [categories, setCategories] = useState<CategoryRow[]>([]);
  const [ruleBins, setRuleBins] = useState<BinSummary[]>([]);
  const [ruleBrandId, setRuleBrandId] = useState("");
  // Plan 0310, R5, Q4: MANY leaf categories in one save. The checklist only offers leaves, so the
  // old root → subcategory two-step (R39, P13) is no longer needed to keep a rule on a leaf.
  const [ruleCategoryIds, setRuleCategoryIds] = useState<string[]>([]);
  /** "3 created, 1 moved from A2" — what the last save did (Q5: a re-point is never silent). */
  const [ruleResult, setRuleResult] = useState("");
  const [ruleBinId, setRuleBinId] = useState("");
  const [ruleSaving, setRuleSaving] = useState(false);
  const [ruleError, setRuleError] = useState("");
  const [ruleViewMode, setRuleViewMode] = useState<"by_bin" | "all">("by_bin");
  const [ruleListFilter, setRuleListFilter] = useState("");

  // The per-rule "Apply to existing stock" (R40) and "Generate unit codes" (R41) state were
  // removed with their buttons (plan 2109, Q21, Q24): codes now come from the bin audit (R31).

  // The printable sheet (R46), opened with the new codes, a whole bin, or one item.
  const [labelSheet, setLabelSheet] = useState<{ unitIds?: string[]; binId?: string; heading: string } | null>(null);
  // Printable Bin Rack Barcode Labels (plan 0212, R9)
  const [binBarcodeSheet, setBinBarcodeSheet] = useState<{
    warehouseId?: string;
    binIds?: string[];
    heading?: string;
  } | null>(null);

  // P6b: clear one unit's no-assembly stamp, with a reason.
  const [markUnit, setMarkUnit] = useState<InventoryUnitDetail | null>(null);
  const [markReason, setMarkReason] = useState("");
  const [markSaving, setMarkSaving] = useState(false);
  const [markError, setMarkError] = useState("");

  // 1. Initial Load: Fetch Warehouses & All Bins
  useEffect(() => {
    async function loadInitialData() {
      setLoading(true);
      // `apiTry`, never `fetch().then(r => r.json())`: an expired session answers 307 → /login
      // → HTML with status 200, which `res.ok` does not catch and `.json()` dies on (CLAUDE.md).
      const [wh, binList] = await Promise.all([
        apiTry<Warehouse[]>("/api/warehouses"),
        apiTry<BinSummary[]>("/api/bins"),
      ]);
      if (wh.error) log.error("warehouse load failed", { message: wh.error });
      else if (Array.isArray(wh.data)) {
        setWarehouses(wh.data);
        if (wh.data.length > 0) {
          setNewBinWarehouseId(wh.data[0].id);
          setRulesWarehouseId(wh.data[0].id);
        }
      }
      if (binList.error) log.error("bin load failed", { message: binList.error });
      else if (Array.isArray(binList.data)) setBins(binList.data);
      setLoading(false);
    }
    loadInitialData();
  }, []);

  // 2. Fetch Bins
  async function fetchBins(warehouseId?: string): Promise<BinSummary[] | null> {
    const wId = warehouseId !== undefined ? warehouseId : selectedWarehouseId;
    setLoading(true);
    const url = wId && wId !== "ALL" ? `/api/bins?warehouseId=${encodeURIComponent(wId)}` : "/api/bins";
    const { data, error } = await apiTry<BinSummary[]>(url);
    if (error) log.error("bin load failed", { warehouseId: wId, message: error });
    else if (data) setBins(data);
    setLoading(false);
    return data;
  }

  /**
   * Move Out: everything in the bin goes to one target (plan 0310, R4, Q2). Every field is reset,
   * `moveUnitId` above all — a cancelled Relocate used to leave it set, and Move Out then moved
   * that one bike instead of the bin.
   */
  function openMoveOut(bin: BinSummary) {
    setMoveUnitId("");
    setMoveFromBinId(bin.id);
    setMoveToBinId("");
    setMoveReason("");
    setMoveError("");
    setShowMoveModal(true);
  }

  async function handleBinDeleted(bin: BinSummary) {
    log.info("bin deleted", { binId: bin.id, code: bin.code });
    setDeletingBin(null);
    if (selectedBinForDetail?.id === bin.id) setSelectedBinForDetail(null);
    await fetchBins();
  }

  // Load Rules and Bins for Rules modal
  useEffect(() => {
    if (!showRulesModal || !rulesWarehouseId) return;
    let cancelled = false;
    async function loadRules(warehouseId: string) {
      setRulesLoading(true);
      const [rules, brandList, catList, binList] = await Promise.all([
        apiTry<HomeRule[]>(`/api/bins/home-rules?warehouseId=${encodeURIComponent(warehouseId)}`),
        apiTry<{ id: string; name: string }[]>("/api/brands"),
        apiTry<CategoryRow[]>("/api/categories"),
        apiTry<BinSummary[]>(`/api/bins?warehouseId=${encodeURIComponent(warehouseId)}`),
      ]);
      if (cancelled) return;
      if (rules.error) log.error("home rules load failed", { warehouseId, message: rules.error });
      else if (rules.data) setHomeRules(rules.data);
      if (brandList.error) log.error("brand load failed", { message: brandList.error });
      else if (brandList.data) setBrands(brandList.data);
      if (catList.error) log.error("category load failed", { message: catList.error });
      else if (catList.data) setCategories(catList.data);
      if (binList.error) log.error("rule bin load failed", { warehouseId, message: binList.error });
      else if (binList.data) setRuleBins(binList.data);
      setRulesLoading(false);
    }
    loadRules(rulesWarehouseId);
    return () => {
      cancelled = true;
    };
  }, [showRulesModal, rulesWarehouseId]);


  // Load Bin Detailed Inventory
  async function openBinDetail(bin: BinSummary) {
    setSelectedBinForDetail(bin);
    setDetailCounts(bin.unitCounts ?? null);
    setBinDetailsLoading(true);
    // The route still returns `binStocks`; the drawer no longer shows them as "loose parts"
    // (plan 1509-assembly-queue-single-bin-and-product-assembly-level, R4). Every received
    // product is a coded bicycle now, so the bin's contents ARE its units.
    const { data, error } = await apiTry<{
      units: InventoryUnitDetail[];
      recentMovements: MovementLog[];
      unitCounts?: { total: number; assembled: number; unassembled: number };
    }>(`/api/bins/${bin.id}/inventory`);
    if (error) {
      log.error("bin inventory load failed", { binId: bin.id, message: error });
    } else if (data) {
      setDetailedUnits(data.units || []);
      setDetailedMovements(data.recentMovements || []);
      if (data.unitCounts) setDetailCounts(data.unitCounts);
    }
    setBinDetailsLoading(false);
  }

  // Create Bin — one name, which is also the code printed on the sticker.
  async function handleCreateBin(e: React.FormEvent) {
    e.preventDefault();
    const binName = newBinName.trim().toUpperCase();
    if (!binName) {
      setFormError("Enter a bin name, e.g. A1");
      return;
    }
    const targetWhId = newBinWarehouseId || (selectedWarehouseId !== "ALL" ? selectedWarehouseId : warehouses[0]?.id);
    if (!targetWhId) {
      setFormError("Please pick a location");
      return;
    }

    setNewBinSaving(true);
    setFormError("");

    const { error } = await apiTry<BinSummary>("/api/bins", {
      method: "POST",
      json: {
        code: binName,
        name: binName,
        warehouseId: targetWhId,
        floor: newBinFloor,
        isAssemblyArea: newBinIsAssembly,
        // R42, P6a: the ONLY place this is ever sent — the edit route refuses a change.
        nonAssemblable: newBinNonAssemblable,
      },
    });
    if (error) {
      log.error("bin create failed", { code: binName, warehouseId: targetWhId, message: error });
      setFormError(error);
    } else {
      log.info("bin created", { code: binName, nonAssemblable: newBinNonAssemblable });
      setShowAddModal(false);
      setNewBinName("");
      setNewBinFloor("Ground");
      setNewBinIsAssembly(false);
      setNewBinNonAssemblable(false);
      fetchBins();
    }
    setNewBinSaving(false);
  }

  // Open Edit Bin Modal
  function openEditModal(bin: BinSummary) {
    setEditingBin(bin);
    setEditBinName(bin.code);
    setEditBinFloor(toFloorValue(bin.floor));
    setEditBinCapacity(bin.capacity !== null && bin.capacity !== undefined ? String(bin.capacity) : "");
    setEditBinIsAssembly(Boolean(bin.isAssemblyArea));
    setEditFormError("");
  }

  // Save Bin Edit
  async function handleUpdateBin(e: React.FormEvent) {
    e.preventDefault();
    if (!editingBin) return;
    const binName = editBinName.trim().toUpperCase();
    if (!binName) {
      setEditFormError("Bin name is required");
      return;
    }

    setEditBinSaving(true);
    setEditFormError("");
    // `nonAssemblable` is deliberately NOT sent: it is fixed at creation (P6a) and the route
    // refuses a change. Directions / zone are not sent either, so old values are left untouched.
    const { data, error } = await apiTry<BinSummary>(`/api/bins/${editingBin.id}`, {
      method: "PATCH",
      json: {
        code: binName,
        name: binName,
        floor: editBinFloor,
        capacity: editBinCapacity.trim() ? Number(editBinCapacity) : null,
        isAssemblyArea: editBinIsAssembly,
      },
    });
    if (error) {
      log.error("bin update failed", { binId: editingBin.id, message: error });
      setEditFormError(error);
    } else {
      // Update active inspect modal if the currently edited bin is inspected
      if (data && selectedBinForDetail && selectedBinForDetail.id === editingBin.id) {
        setSelectedBinForDetail((prev) => (prev ? { ...prev, ...data } : null));
      }
      setEditingBin(null);
      fetchBins();
    }
    setEditBinSaving(false);
  }

  // Save Home Bin Rule — one brand, one bin, many categories (plan 0310, R5)
  async function handleSaveRule(e: React.FormEvent) {
    e.preventDefault();
    setRuleError("");
    setRuleResult("");
    if (!ruleBinId) return;
    // Plan 2109-bin-audit-lists-rule-products (R5): a rule names BOTH a brand and a category,
    // because a bin's audit lists the products matching both. The server refuses it too.
    if (!ruleBrandId || ruleCategoryIds.length === 0) {
      setRuleError("Choose a brand and at least one category");
      return;
    }

    const targetWhId = rulesWarehouseId || (selectedWarehouseId !== "ALL" ? selectedWarehouseId : warehouses[0]?.id);
    if (!targetWhId) {
      setRuleError("Choose the warehouse this rule is for");
      return;
    }

    setRuleSaving(true);
    const { data, error } = await apiTry<{
      binCode: string;
      created: number;
      unchanged: number;
      moved: { categoryPath: string; fromBinCode: string }[];
    }>("/api/bins/home-rules", {
      method: "POST",
      json: {
        warehouseId: targetWhId,
        brandId: ruleBrandId,
        categoryIds: ruleCategoryIds,
        binId: ruleBinId,
      },
    });
    if (error || !data) {
      log.error("home bin rule save failed", { warehouseId: targetWhId, categories: ruleCategoryIds.length, message: error });
      setRuleError(error ?? "Failed to save the rules");
    } else {
      log.info("home bin rules saved", {
        warehouseId: targetWhId,
        binId: ruleBinId,
        created: data.created,
        moved: data.moved.length,
        unchanged: data.unchanged,
      });
      const parts: string[] = [];
      if (data.created > 0) parts.push(`${data.created} created`);
      if (data.moved.length > 0) {
        const from = [...new Set(data.moved.map((m) => m.fromBinCode))].join(", ");
        parts.push(`${data.moved.length} moved from ${from}`);
      }
      if (data.unchanged > 0) parts.push(`${data.unchanged} already pointed to ${data.binCode}`);
      setRuleResult(`${parts.join(", ")}.`);
      setRuleBrandId("");
      setRuleCategoryIds([]);
      setRuleBinId("");
      const refreshed = await apiTry<HomeRule[]>(
        `/api/bins/home-rules?warehouseId=${encodeURIComponent(targetWhId)}`
      );
      if (refreshed.error) log.error("home rules refresh failed", { message: refreshed.error });
      else if (refreshed.data) setHomeRules(refreshed.data);
    }
    setRuleSaving(false);
  }

  async function handleDeleteRule(id: string) {
    if (!confirm("Are you sure you want to delete this home bin rule?")) return;
    const { error } = await apiTry(`/api/bins/home-rules?id=${encodeURIComponent(id)}`, { method: "DELETE" });
    if (error) {
      log.error("home bin rule delete failed", { ruleId: id, message: error });
      setRuleError(error);
      return;
    }
    setHomeRules((prev) => prev.filter((r) => r.id !== id));
  }

  // Apply-rule-to-existing-stock and Generate-unit-codes handlers removed (plan 2109, Q21, Q24).

  // ── P6b: this item does need assembly after all ──
  async function confirmMarkAssemblable() {
    if (!markUnit) return;
    if (!markReason.trim()) {
      setMarkError("Say why this item needs assembly after all");
      return;
    }
    setMarkSaving(true);
    setMarkError("");
    const { error } = await apiTry(`/api/units/${markUnit.id}/assemblable`, {
      method: "POST",
      json: { reason: markReason.trim() },
    });
    if (error) {
      log.error("mark assemblable failed", { unitId: markUnit.id, message: error });
      setMarkError(error);
    } else {
      log.info("unit marked assemblable", { unitId: markUnit.id, unitCode: markUnit.unitCode });
      setMarkUnit(null);
      setMarkReason("");
      if (selectedBinForDetail) openBinDetail(selectedBinForDetail);
    }
    setMarkSaving(false);
  }

  // Handle Relocate Move
  async function handleExecuteMove(e: React.FormEvent) {
    e.preventDefault();
    if (!moveToBinId || !moveReason.trim()) {
      setMoveError("Choose the destination bin and say why it is moving");
      return;
    }

    // The SOURCE bin decides the warehouse — the target list only offers bins in it.
    const targetWhId =
      bins.find((b) => b.id === moveFromBinId)?.warehouseId ??
      (selectedWarehouseId !== "ALL"
        ? selectedWarehouseId
        : bins.find((b) => b.id === moveToBinId)?.warehouseId || warehouses[0]?.id);

    // No unit chosen = Move Out of the whole bin (plan 0310, Q2).
    const moveAll = !moveUnitId && Boolean(moveFromBinId);

    setMoveSaving(true);
    setMoveError("");
    const { error } = await apiTry("/api/bins/move", {
      method: "POST",
      json: moveAll
        ? {
            warehouseId: targetWhId,
            fromBinId: moveFromBinId,
            toBinId: moveToBinId,
            reason: moveReason.trim(),
            all: true,
          }
        : {
            warehouseId: targetWhId,
            unitId: moveUnitId || undefined,
            fromBinId: moveFromBinId || undefined,
            toBinId: moveToBinId,
            reason: moveReason.trim(),
          },
    });
    if (error) {
      // A 409 here is the P6 refusal: a no-assembly item cannot go into a bin that holds items
      // needing assembly. Shown in the form rather than an alert, because it names the bin.
      log.warn("bin move refused", { unitId: moveUnitId || null, toBinId: moveToBinId, message: error });
      setMoveError(error);
    } else {
      if (moveAll) log.info("bin emptied", { fromBinId: moveFromBinId, toBinId: moveToBinId });
      setShowMoveModal(false);
      setMoveUnitId("");
      setMoveFromBinId("");
      setMoveToBinId("");
      setMoveReason("");

      // Refresh bins and active detail
      const refreshed = await fetchBins();
      if (selectedBinForDetail) {
        openBinDetail(selectedBinForDetail);
      }
      if (reopenDeleteFor) {
        setDeletingBin(refreshed?.find((b) => b.id === reopenDeleteFor) ?? null);
        setReopenDeleteFor(null);
      }
    }
    setMoveSaving(false);
  }

  /** The bin being emptied or relocated from — decides the warehouse and the move-all wording. */
  const moveSourceBin = bins.find((b) => b.id === moveFromBinId) ?? null;

  function closeMoveModal() {
    setShowMoveModal(false);
    setReopenDeleteFor(null);
  }

  // Short location names ("BCH Floor", "BCC Warehouse") for every picker and heading.
  const siteNames = useMemo(() => siteLabelMap(warehouses), [warehouses]);
  const siteName = (w: { id: string; name: string }) => siteNames.get(w.id) ?? w.name;

  const selectableWarehouses = warehouses;

  // Filtered Bins
  const filteredBins = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return bins.filter((b) => {
      // Location filter
      if (selectedWarehouseId !== "ALL" && b.warehouseId !== selectedWarehouseId) {
        return false;
      }

      const matchesSearch =
        !q ||
        b.code.toLowerCase().includes(q) ||
        b.name.toLowerCase().includes(q) ||
        (siteNames.get(b.warehouseId) ?? b.warehouse.name).toLowerCase().includes(q);

      const matchesAssembly = !filterAssemblyOnly || b.isAssemblyArea;
      return matchesSearch && matchesAssembly;
    }).sort((a, b) => {
      if (sortBy === "qty-desc") {
        const diff = (b.unitCounts?.total ?? 0) - (a.unitCounts?.total ?? 0);
        if (diff !== 0) return diff;
      }
      return a.code.localeCompare(b.code, undefined, { numeric: true });
    });
  }, [bins, siteNames, selectedWarehouseId, searchQuery, filterAssemblyOnly, sortBy]);

  // Group filtered bins by warehouse for directory view
  const warehousesWithBins = useMemo(() => {
    const targetWarehouses = selectableWarehouses.filter((w) => {
      if (selectedWarehouseId !== "ALL") {
        return w.id === selectedWarehouseId;
      }
      return true;
    });

    return targetWarehouses.map((wh) => {
      const whBins = filteredBins.filter((b) => b.warehouseId === wh.id);
      return {
        warehouse: wh,
        bins: whBins,
      };
    });
  }, [selectableWarehouses, filteredBins, selectedWarehouseId]);

  const selectedWarehouse = warehouses.find((w) => w.id === selectedWarehouseId);

  // Compute aggregate stats from filtered bins
  const totalUnits = filteredBins.reduce((acc, b) => acc + (b.unitCounts?.total ?? 0), 0);
  const assemblyBinsCount = filteredBins.filter((b) => b.isAssemblyArea).length;

  // The bin drawer lists its bicycles grouped by product, with a count per product — the
  // "items" view that replaced the Bicycles / Loose split (R4).
  const unitsByProduct = useMemo(() => {
    const groups = new Map<string, { product: InventoryUnitDetail["product"]; units: InventoryUnitDetail[] }>();
    for (const u of detailedUnits) {
      const g = groups.get(u.product.id);
      if (g) g.units.push(u);
      else groups.set(u.product.id, { product: u.product, units: [u] });
    }
    return Array.from(groups.values()).sort((a, b) => a.product.name.localeCompare(b.product.name));
  }, [detailedUnits]);

  const rulesByBin = useMemo(() => {
    const q = ruleListFilter.trim().toLowerCase();
    const filtered = homeRules.filter((r) => {
      if (!q) return true;
      return (
        r.bin.code.toLowerCase().includes(q) ||
        r.bin.name.toLowerCase().includes(q) ||
        (r.brand?.name.toLowerCase().includes(q) ?? false) ||
        (r.categoryPath?.toLowerCase().includes(q) ?? false) ||
        (r.category?.name.toLowerCase().includes(q) ?? false)
      );
    });
    const map = new Map<
      string,
      { bin: HomeRule["bin"]; rules: HomeRule[] }
    >();
    for (const r of filtered) {
      const existing = map.get(r.bin.id);
      if (existing) existing.rules.push(r);
      else map.set(r.bin.id, { bin: r.bin, rules: [r] });
    }
    return {
      filtered,
      groups: Array.from(map.values()).sort((a, b) => a.bin.code.localeCompare(b.bin.code)),
    };
  }, [homeRules, ruleListFilter]);

  const conflictingRuleCount = useMemo(() => {
    if (!ruleBrandId || !ruleBinId || ruleCategoryIds.length === 0) return 0;
    const catSet = new Set(ruleCategoryIds);
    return homeRules.filter(
      (r) => r.brand?.id === ruleBrandId && r.category && catSet.has(r.category.id) && r.bin.id !== ruleBinId
    ).length;
  }, [homeRules, ruleBrandId, ruleBinId, ruleCategoryIds]);

  function openNewBinModal(warehouseId?: string) {
    if (warehouseId) {
      setNewBinWarehouseId(warehouseId);
    } else if (selectedWarehouseId !== "ALL") {
      setNewBinWarehouseId(selectedWarehouseId);
    } else if (warehouses.length > 0) {
      setNewBinWarehouseId(warehouses[0].id);
    }
    setNewBinName("");
    setNewBinFloor("Ground");
    setNewBinIsAssembly(false);
    setNewBinNonAssemblable(false);
    setFormError("");
    setShowAddModal(true);
  }

  function renderBinCard(bin: BinSummary) {
    const counts = bin.unitCounts ?? { total: 0, assembled: 0, unassembled: 0 };
    const hasCycles = counts.total > 0;
    // Q7: capacity warns, never blocks.
    const overCapacity = bin.capacity != null && bin.capacity > 0 && counts.total > bin.capacity;

    return (
      <Card
        key={bin.id}
        className={`relative overflow-hidden transition-all hover:shadow-md ${bin.isAssemblyArea
          ? "border-amber-300/80 bg-amber-50/10"
          : "border-slate-200 bg-white"
          }`}
      >
        <CardContent className="p-4">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <span className="block font-mono text-2xl font-extrabold leading-none tracking-tight text-slate-900 break-all">
                {bin.code}
              </span>
              {extraName(bin) && (
                <div className="mt-1 text-xs text-slate-500 line-clamp-1">{extraName(bin)}</div>
              )}
            </div>

            <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
              {floorLabel(bin.floor) && (
                <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-600">
                  {floorLabel(bin.floor)}
                </span>
              )}
              {bin.isAssemblyArea && (
                <Badge variant="warning" className="gap-1 font-semibold">
                  <Wrench className="h-3 w-3" aria-hidden="true" /> Assembly
                </Badge>
              )}
              {bin.nonAssemblable && (
                <Badge variant="default" className="gap-1 font-semibold">
                  <ShieldOff className="h-3 w-3" aria-hidden="true" /> No assembly
                </Badge>
              )}
            </div>
          </div>

          {/* Inventory Overview */}
          <div className="mt-3 flex flex-col gap-2.5 border-t border-slate-100 pt-3">
            {/* R5 / Q9: Total · Assembled · Unassembled, live items only. A no-assembly bin shows Total only. */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
                <Bike className={`h-4 w-4 shrink-0 ${hasCycles ? "text-emerald-600" : "text-slate-400"}`} />
                <span className={`font-semibold ${hasCycles ? "text-emerald-700" : "text-slate-600"}`}>
                  {counts.total}
                </span>
                <span className="text-[11px] text-slate-500">Total</span>
                {!bin.nonAssemblable && (
                  <>
                    <span className="text-slate-300">·</span>
                    <span className="font-semibold text-slate-700">{counts.assembled}</span>
                    <span className="text-[11px] text-slate-500">Assembled</span>
                    <span className="text-slate-300">·</span>
                    <span className="font-semibold text-slate-700">{counts.unassembled}</span>
                    <span className="text-[11px] text-slate-500">Unassembled</span>
                  </>
                )}
              </div>
              {overCapacity && (
                <span className="text-[11px] font-semibold text-amber-600">
                  {counts.total} / {bin.capacity} — over capacity
                </span>
              )}
            </div>

            <div className="flex items-center justify-end gap-1.5">
              {canEdit("bins") && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => openEditModal(bin)}
                  className="h-8 px-2.5 text-xs font-semibold gap-1 border-slate-200 bg-white text-slate-700 hover:bg-slate-100"
                >
                  <Pencil className="h-3 w-3 text-slate-500" />
                  Edit
                </Button>
              )}
              {canDelete("bins") && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setDeletingBin(bin)}
                  aria-label={`Delete bin ${bin.code}`}
                  className="h-8 px-2 text-xs border-slate-200 bg-white text-red-600 hover:bg-red-50 hover:text-red-700"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              )}
              <Button
                size="sm"
                variant="ghost"
                onClick={() => openBinDetail(bin)}
                className="h-8 px-3 text-xs font-semibold text-blue-600 hover:bg-blue-50 hover:text-blue-700"
              >
                Inspect
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="space-y-6 pb-12">
      {/* Header */}
      <header className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0">
          <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-slate-900">Bins</h1>
          <p className="text-xs sm:text-sm text-slate-500">
            Each bin has one name — it is printed big on its barcode sticker.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            onClick={() =>
              setBinBarcodeSheet({
                warehouseId: selectedWarehouseId !== "ALL" ? selectedWarehouseId : undefined,
              })
            }
            className="min-h-[44px] gap-2 border-slate-300 bg-white text-slate-800 hover:bg-slate-50"
          >
            <Printer className="h-4 w-4 text-[#185ad8]" aria-hidden="true" />
            Print Stickers
          </Button>

          {canEdit("bins") && (
            <Button
              variant="outline"
              onClick={() => {
                if (selectedWarehouseId !== "ALL") {
                  setRulesWarehouseId(selectedWarehouseId);
                } else if (!rulesWarehouseId && warehouses.length > 0) {
                  setRulesWarehouseId(warehouses[0].id);
                }
                setShowRulesModal(true);
              }}
              className="min-h-[44px] gap-2 border-blue-200 bg-blue-50/70 text-blue-800 hover:bg-blue-100/70"
            >
              <Sparkles className="h-4 w-4 text-blue-600" aria-hidden="true" />
              Home Bin Rules
            </Button>
          )}

          {canCreate("bins") && (
            <Button
              variant="primary"
              onClick={() => openNewBinModal()}
              className="min-h-[44px] gap-2 shadow-sm"
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              New Bin
            </Button>
          )}
        </div>
      </header>

      {/* Location chips + search */}
      <search className="block space-y-3 rounded-2xl border border-slate-200/80 bg-white p-3 sm:p-4 shadow-sm">
        <div
          role="group"
          aria-label="Location"
          className="flex gap-2 overflow-x-auto pb-1 [scrollbar-width:thin]"
        >
          {[{ id: "ALL", label: "All locations" }, ...selectableWarehouses.map((w) => ({ id: w.id, label: siteName(w) }))].map(
            (opt) => {
              const active = selectedWarehouseId === opt.id;
              const count =
                opt.id === "ALL" ? bins.length : bins.filter((b) => b.warehouseId === opt.id).length;
              return (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => {
                    setSelectedWarehouseId(opt.id);
                    if (opt.id !== "ALL") {
                      setNewBinWarehouseId(opt.id);
                      setRulesWarehouseId(opt.id);
                    }
                  }}
                  className={`inline-flex min-h-[40px] shrink-0 items-center gap-1.5 rounded-full border px-3.5 text-xs font-semibold transition-colors cursor-pointer focus-ring ${
                    active
                      ? "border-[#185ad8] bg-[#185ad8] text-white"
                      : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
                  }`}
                >
                  {opt.label}
                  <span
                    className={`rounded-full px-1.5 text-[10px] tabular-nums ${
                      active ? "bg-white/20 text-white" : "bg-slate-100 text-slate-500"
                    }`}
                  >
                    {count}
                  </span>
                </button>
              );
            }
          )}
        </div>

        <div className="flex flex-col gap-2 sm:flex-row">
          <div className="relative flex-1">
            <label htmlFor="bin-search" className="sr-only">
              Search bins
            </label>
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" aria-hidden="true" />
            <input
              id="bin-search"
              type="search"
              placeholder="Search bin name…"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              enterKeyHint="search"
              className="min-h-[44px] w-full rounded-xl border border-slate-300 bg-white pl-9 pr-3 text-base sm:text-sm text-slate-900 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            />
          </div>
          <div className="flex gap-2">
            <label htmlFor="bin-sort" className="sr-only">
              Sort bins
            </label>
            <select
              id="bin-sort"
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as "code-asc" | "qty-desc")}
              className="min-h-[44px] flex-1 sm:flex-none rounded-xl border border-slate-300 bg-white px-3 text-sm font-medium text-slate-800 focus:border-blue-500 focus:outline-none"
            >
              <option value="code-asc">Name A–Z</option>
              <option value="qty-desc">Most stock first</option>
            </select>
            <button
              type="button"
              aria-pressed={filterAssemblyOnly}
              onClick={() => setFilterAssemblyOnly((prev) => !prev)}
              className={`inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border px-3 text-sm font-semibold transition-colors cursor-pointer ${
                filterAssemblyOnly
                  ? "border-amber-300 bg-amber-100 text-amber-900"
                  : "border-slate-300 bg-white text-slate-700 hover:bg-slate-50"
              }`}
            >
              <Wrench className="h-4 w-4" aria-hidden="true" />
              Assembly
            </button>
          </div>
        </div>
      </search>

      {/* Summary */}
      <div className="grid grid-cols-3 gap-2 sm:gap-3">
        <div className="rounded-xl border border-slate-200 bg-white p-3">
          <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Bins</div>
          <div className="mt-0.5 text-xl font-bold tabular-nums text-slate-900">{filteredBins.length}</div>
        </div>
        <div className="rounded-xl border border-amber-200 bg-amber-50/60 p-3">
          <div className="text-[11px] font-semibold uppercase tracking-wide text-amber-800">Assembly</div>
          <div className="mt-0.5 text-xl font-bold tabular-nums text-amber-900">{assemblyBinsCount}</div>
        </div>
        <div className="rounded-xl border border-emerald-200 bg-emerald-50/60 p-3">
          <div className="text-[11px] font-semibold uppercase tracking-wide text-emerald-800">Cycles</div>
          <div className="mt-0.5 text-xl font-bold tabular-nums text-emerald-900">{totalUnits}</div>
        </div>
      </div>

      {/* Bins grouped by location / single location */}
      {loading ? (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {[1, 2, 3, 4, 5, 6].map((i) => (
            <div key={i} className="h-36 animate-pulse rounded-xl border border-slate-200 bg-slate-100/80" />
          ))}
        </div>
      ) : selectedWarehouseId === "ALL" ? (
        <div className="space-y-5">
          {warehousesWithBins.length === 0 ? (
            <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-slate-200 bg-slate-50/50 p-10 text-center">
              <Boxes className="h-10 w-10 text-slate-300" aria-hidden="true" />
              <h3 className="mt-3 text-base font-semibold text-slate-800">No locations found</h3>
            </div>
          ) : (
            warehousesWithBins.map(({ warehouse: wh, bins: whBins }) => (
              <section key={wh.id} aria-labelledby={`site-${wh.id}`} className="space-y-3">
                <div className="flex items-center justify-between gap-3">
                  <button
                    type="button"
                    onClick={() => setSelectedWarehouseId(wh.id)}
                    className="flex min-w-0 items-center gap-2 text-left cursor-pointer group"
                  >
                    <Building2 className="h-4 w-4 shrink-0 text-slate-400" aria-hidden="true" />
                    <h2 id={`site-${wh.id}`} className="text-base font-bold text-slate-900 group-hover:text-[#185ad8]">
                      {siteName(wh)}
                    </h2>
                    <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-semibold tabular-nums text-slate-500">
                      {whBins.length}
                    </span>
                  </button>
                  {canCreate("bins") && (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => openNewBinModal(wh.id)}
                      className="min-h-[36px] shrink-0 gap-1 text-xs font-semibold"
                    >
                      <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                      Add Bin
                    </Button>
                  )}
                </div>

                {whBins.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-slate-200 bg-white/60 p-4 text-xs text-slate-500">
                    {searchQuery ? "No bins match your search here." : "No bins yet."}
                  </div>
                ) : (
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                    {whBins.map(renderBinCard)}
                  </div>
                )}
              </section>
            ))
          )}
        </div>
      ) : (
        <div>
          {filteredBins.length === 0 ? (
            <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-slate-200 bg-slate-50/50 p-10 text-center">
              <Boxes className="h-10 w-10 text-slate-300" aria-hidden="true" />
              <h3 className="mt-3 text-base font-semibold text-slate-800">No bins found</h3>
              <p className="mt-1 text-xs text-slate-500 max-w-sm">
                {searchQuery
                  ? "No bins match your search."
                  : `No bins yet in ${selectedWarehouse ? siteName(selectedWarehouse) : "this location"}.`}
              </p>
              {canCreate("bins") && !searchQuery && (
                <Button
                  size="sm"
                  variant="primary"
                  onClick={() => openNewBinModal(selectedWarehouseId)}
                  className="mt-4 min-h-[40px] gap-1.5"
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" /> Add first bin
                </Button>
              )}
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {filteredBins.map(renderBinCard)}
            </div>
          )}
        </div>
      )}

      {/* ── MODAL 1: ADD BIN ── */}
      {showAddModal && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/60 sm:p-4 backdrop-blur-sm">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="new-bin-title"
            className="w-full max-w-md rounded-t-3xl sm:rounded-2xl bg-white shadow-2xl animate-in slide-in-from-bottom-5 sm:zoom-in-95 duration-200 max-h-[92dvh] overflow-y-auto"
          >
            <div className="sticky top-0 z-10 flex items-center justify-between gap-3 border-b border-slate-100 bg-white px-5 py-4">
              <div className="min-w-0">
                <h2 id="new-bin-title" className="text-lg font-bold text-slate-900">New Bin</h2>
                <p className="text-xs text-slate-500">The name you type is printed on the sticker.</p>
              </div>
              <button
                type="button"
                aria-label="Close"
                onClick={() => setShowAddModal(false)}
                className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-xl text-slate-400 hover:bg-slate-100 hover:text-slate-700"
              >
                <X className="h-5 w-5" aria-hidden="true" />
              </button>
            </div>

            <form onSubmit={handleCreateBin} aria-labelledby="new-bin-title" className="space-y-5 px-5 pb-5 pt-4" noValidate>
              {formError && (
                <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-3 text-sm font-medium text-red-700">
                  {formError}
                </div>
              )}

              {/* 1. Bin name = code */}
              <div className="space-y-1.5">
                <label htmlFor="new-bin-name" className="block text-sm font-semibold text-slate-800">
                  Bin name <span aria-hidden="true" className="text-red-600">*</span>
                </label>
                <input
                  id="new-bin-name"
                  name="binName"
                  required
                  autoFocus
                  maxLength={BIN_NAME_MAX}
                  placeholder="e.g. A1"
                  value={newBinName}
                  onChange={(e) => {
                    setNewBinName(e.target.value.toUpperCase());
                    if (formError) setFormError("");
                  }}
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="characters"
                  spellCheck={false}
                  enterKeyHint="done"
                  aria-describedby="new-bin-name-help"
                  aria-invalid={formError && !newBinName.trim() ? true : undefined}
                  className="min-h-[52px] w-full rounded-xl border border-slate-400 bg-white px-4 font-mono text-xl font-bold uppercase tracking-wide text-slate-900 placeholder:font-sans placeholder:text-base placeholder:font-normal placeholder:normal-case placeholder:tracking-normal placeholder:text-slate-400 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-500/25"
                />
                <p id="new-bin-name-help" className="text-xs text-slate-500">
                  Short is best — A, A1, B2, RACK-3. Max {BIN_NAME_MAX} characters.
                </p>
              </div>

              {/* 2. Location */}
              <div className="space-y-1.5">
                <label htmlFor="new-bin-location" className="block text-sm font-semibold text-slate-800">
                  Location <span aria-hidden="true" className="text-red-600">*</span>
                </label>
                <select
                  id="new-bin-location"
                  name="location"
                  required
                  value={newBinWarehouseId}
                  onChange={(e) => setNewBinWarehouseId(e.target.value)}
                  className="min-h-[48px] w-full rounded-xl border border-slate-400 bg-white px-3 text-base font-medium text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-500/25"
                >
                  {warehouses.map((w) => (
                    <option key={w.id} value={w.id}>
                      {siteName(w)}
                    </option>
                  ))}
                </select>
              </div>

              {/* 3. Floor */}
              <div className="space-y-1.5">
                <label htmlFor="new-bin-floor" className="block text-sm font-semibold text-slate-800">
                  Floor <span aria-hidden="true" className="text-red-600">*</span>
                </label>
                <select
                  id="new-bin-floor"
                  name="floor"
                  required
                  value={newBinFloor}
                  onChange={(e) => setNewBinFloor(e.target.value as FloorValue)}
                  className="min-h-[48px] w-full rounded-xl border border-slate-400 bg-white px-3 text-base font-medium text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-500/25"
                >
                  {FLOOR_OPTIONS.map((f) => (
                    <option key={f.value} value={f.value}>
                      {f.label}
                    </option>
                  ))}
                </select>
              </div>

              {/* 4. What goes in this bin */}
              <fieldset className="space-y-1.5">
                <legend className="text-sm font-semibold text-slate-800">What goes in this bin?</legend>
                <div className="grid grid-cols-3 gap-2">
                  {(
                    [
                      { key: "rack", title: "Cycle Rack", sub: "Bicycles", isAsm: false, nonAsm: false, tone: "blue" },
                      { key: "asm", title: "Assembly", sub: "Mechanic bay", isAsm: true, nonAsm: false, tone: "amber" },
                      { key: "parts", title: "Parts", sub: "No assembly", isAsm: false, nonAsm: true, tone: "slate" },
                    ] as const
                  ).map((opt) => {
                    const checked = newBinIsAssembly === opt.isAsm && newBinNonAssemblable === opt.nonAsm;
                    const toneOn =
                      opt.tone === "amber"
                        ? "border-amber-500 bg-amber-50 ring-1 ring-amber-500"
                        : opt.tone === "slate"
                          ? "border-slate-700 bg-slate-100 ring-1 ring-slate-700"
                          : "border-blue-600 bg-blue-50 ring-1 ring-blue-600";
                    return (
                      <label
                        key={opt.key}
                        className={`flex min-h-[64px] cursor-pointer flex-col justify-center rounded-xl border p-2.5 transition-colors has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-blue-600 ${
                          checked ? toneOn : "border-slate-200 bg-white hover:bg-slate-50"
                        }`}
                      >
                        <input
                          type="radio"
                          name="binKind"
                          value={opt.key}
                          checked={checked}
                          onChange={() => {
                            setNewBinIsAssembly(opt.isAsm);
                            setNewBinNonAssemblable(opt.nonAsm);
                          }}
                          className="sr-only"
                        />
                        <span className="text-sm font-bold text-slate-900">{opt.title}</span>
                        <span className="text-[11px] text-slate-500">{opt.sub}</span>
                      </label>
                    );
                  })}
                </div>
                {newBinNonAssemblable && (
                  <p className="rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-xs font-medium text-amber-900">
                    &ldquo;Parts&rdquo; bins stay off the build line. This can&apos;t be changed later.
                  </p>
                )}
              </fieldset>

              {/* Sticker preview */}
              <div className="flex items-center gap-3 rounded-xl border border-dashed border-slate-300 bg-slate-50 p-3">
                <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Sticker</span>
                <span className="font-mono text-2xl font-extrabold text-slate-900">{newBinName.trim() || "—"}</span>
                <span
                  aria-hidden="true"
                  className="ml-auto h-8 w-24 rounded-sm bg-[repeating-linear-gradient(90deg,#0f172a_0_2px,transparent_2px_4px,#0f172a_4px_5px,transparent_5px_8px)] opacity-80"
                />
              </div>

              <div className="flex gap-2 pt-1">
                <Button type="button" variant="outline" onClick={() => setShowAddModal(false)} className="min-h-[48px] flex-1">
                  Cancel
                </Button>
                <Button type="submit" variant="primary" disabled={newBinSaving} className="min-h-[48px] flex-[2]">
                  {newBinSaving ? "Saving…" : "Create Bin"}
                </Button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ── MODAL: EDIT BIN ── */}
      {editingBin && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/60 sm:p-4 backdrop-blur-sm">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="edit-bin-title"
            className="w-full max-w-md rounded-t-3xl sm:rounded-2xl bg-white shadow-2xl animate-in slide-in-from-bottom-5 sm:zoom-in-95 duration-200 max-h-[92dvh] overflow-y-auto"
          >
            <div className="sticky top-0 z-10 flex items-center justify-between gap-3 border-b border-slate-100 bg-white px-5 py-4">
              <div className="min-w-0">
                <h2 id="edit-bin-title" className="text-lg font-bold text-slate-900">Edit Bin</h2>
                <p className="text-xs text-slate-500">{siteName(editingBin.warehouse)}</p>
              </div>
              <button
                type="button"
                aria-label="Close"
                onClick={() => setEditingBin(null)}
                className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-xl text-slate-400 hover:bg-slate-100 hover:text-slate-700"
              >
                <X className="h-5 w-5" aria-hidden="true" />
              </button>
            </div>

            <form onSubmit={handleUpdateBin} aria-labelledby="edit-bin-title" className="space-y-5 px-5 pb-5 pt-4" noValidate>
              {editFormError && (
                <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-3 text-sm font-medium text-red-700">
                  {editFormError}
                </div>
              )}

              <div className="space-y-1.5">
                <label htmlFor="edit-bin-name" className="block text-sm font-semibold text-slate-800">
                  Bin name <span aria-hidden="true" className="text-red-600">*</span>
                </label>
                <input
                  id="edit-bin-name"
                  name="binName"
                  required
                  maxLength={BIN_NAME_MAX}
                  value={editBinName}
                  onChange={(e) => {
                    setEditBinName(e.target.value.toUpperCase());
                    if (editFormError) setEditFormError("");
                  }}
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="characters"
                  spellCheck={false}
                  enterKeyHint="done"
                  aria-describedby="edit-bin-name-help"
                  className="min-h-[52px] w-full rounded-xl border border-slate-400 bg-white px-4 font-mono text-xl font-bold uppercase tracking-wide text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-500/25"
                />
                <p id="edit-bin-name-help" className="text-xs text-slate-500">
                  Changing the name changes the sticker — reprint it after saving.
                </p>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <label htmlFor="edit-bin-floor" className="block text-sm font-semibold text-slate-800">
                    Floor
                  </label>
                  <select
                    id="edit-bin-floor"
                    name="floor"
                    value={editBinFloor}
                    onChange={(e) => setEditBinFloor(e.target.value as FloorValue)}
                    className="min-h-[48px] w-full rounded-xl border border-slate-400 bg-white px-3 text-base font-medium text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-500/25"
                  >
                    {FLOOR_OPTIONS.map((f) => (
                      <option key={f.value} value={f.value}>
                        {f.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="edit-bin-capacity" className="block text-sm font-semibold text-slate-800">
                    Capacity <span className="font-normal text-slate-400">(optional)</span>
                  </label>
                  <input
                    id="edit-bin-capacity"
                    name="capacity"
                    type="text"
                    inputMode="numeric"
                    pattern="[0-9]*"
                    placeholder="Cycles"
                    value={editBinCapacity}
                    onChange={(e) => setEditBinCapacity(e.target.value.replace(/\D/g, ""))}
                    className="min-h-[48px] w-full rounded-xl border border-slate-400 bg-white px-3 text-base text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-500/25"
                  />
                </div>
              </div>

              <label className="flex min-h-[48px] cursor-pointer items-center gap-3 rounded-xl border border-slate-200 p-3">
                <input
                  type="checkbox"
                  checked={editBinIsAssembly}
                  onChange={(e) => setEditBinIsAssembly(e.target.checked)}
                  className="h-5 w-5 rounded border-slate-400 accent-blue-600"
                />
                <span className="text-sm text-slate-700">
                  <strong>Assembly bay</strong> — mechanics build cycles here
                </span>
              </label>

              {/* Read-only: the flag is fixed when the bin is created (R42, P6a). */}
              <div className="flex items-start gap-2 rounded-xl border border-dashed border-slate-200 bg-slate-50 p-3 text-xs text-slate-600">
                <ShieldOff className="mt-0.5 h-4 w-4 shrink-0 text-slate-400" aria-hidden="true" />
                <span>
                  Items here {editingBin.nonAssemblable ? <strong>need no assembly</strong> : <strong>need assembly</strong>}. Set
                  when the bin was created and cannot be changed.
                </span>
              </div>

              <div className="flex gap-2 pt-1">
                <Button type="button" variant="outline" onClick={() => setEditingBin(null)} className="min-h-[48px] flex-1">
                  Cancel
                </Button>
                <Button type="submit" variant="primary" disabled={editBinSaving} className="min-h-[48px] flex-[2]">
                  {editBinSaving ? "Saving…" : "Save Changes"}
                </Button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ── MODAL 2: INSPECT BIN INVENTORY & MOVEMENT TRAIL ── */}
      {selectedBinForDetail && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/60 sm:p-4 backdrop-blur-sm">
          <div className="flex max-h-[92vh] sm:max-h-[88vh] w-full max-w-3xl flex-col rounded-t-3xl sm:rounded-2xl bg-white shadow-2xl animate-in slide-in-from-bottom-5 sm:zoom-in-95 duration-200">
            {/* Header */}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-100 p-4 sm:p-5">
              <div className="flex items-start sm:items-center gap-3 min-w-0">
                <div className="shrink-0 px-3.5 py-1.5 rounded-xl bg-blue-50 font-mono text-sm sm:text-base font-extrabold text-blue-800 border border-blue-200 shadow-sm">
                  {selectedBinForDetail.code}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    {extraName(selectedBinForDetail) && (
                      <h2 className="text-base sm:text-lg font-bold text-slate-900 truncate">
                        {extraName(selectedBinForDetail)}
                      </h2>
                    )}
                    {selectedBinForDetail.isAssemblyArea && (
                      <Badge variant="warning" className="text-[10px] gap-1 font-semibold">
                        <Wrench className="h-3 w-3" /> Assembly Staging
                      </Badge>
                    )}
                    {selectedBinForDetail.nonAssemblable && (
                      <Badge variant="default" className="text-[10px] gap-1 font-semibold">
                        <ShieldOff className="h-3 w-3" /> No assembly
                      </Badge>
                    )}
                    {floorLabel(selectedBinForDetail.floor) && (
                      <span className="text-[11px] font-semibold text-slate-600 bg-slate-100 px-2 py-0.5 rounded-full">
                        {floorLabel(selectedBinForDetail.floor)}
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-slate-500 mt-0.5 flex items-center gap-1.5 flex-wrap">
                    <Building2 className="h-3.5 w-3.5 text-slate-400 shrink-0" aria-hidden="true" />
                    <span>{siteName(selectedBinForDetail.warehouse)}</span>
                  </p>
                  {/* R5 / Q9: live items only; a no-assembly bin shows Total only. */}
                  {detailCounts && (
                    <p className="mt-1 text-xs text-slate-600">
                      <strong>{detailCounts.total}</strong> Total
                      {!selectedBinForDetail.nonAssemblable && (
                        <>
                          {" · "}<strong>{detailCounts.assembled}</strong> Assembled
                          {" · "}<strong>{detailCounts.unassembled}</strong> Unassembled
                        </>
                      )}
                      {selectedBinForDetail.capacity != null &&
                        selectedBinForDetail.capacity > 0 &&
                        detailCounts.total > selectedBinForDetail.capacity && (
                          <span className="ml-2 font-semibold text-amber-600">
                            {detailCounts.total} / {selectedBinForDetail.capacity} — over capacity
                          </span>
                        )}
                    </p>
                  )}
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0 self-end sm:self-center">
                {canEdit("bins") && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => openEditModal(selectedBinForDetail)}
                    className="h-8 gap-1.5 border-slate-200 text-xs text-slate-700 hover:bg-slate-100"
                  >
                    <Pencil className="h-3.5 w-3.5 text-slate-500" /> Edit
                  </Button>
                )}

                {canDelete("bins") && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => setDeletingBin(selectedBinForDetail)}
                    className="h-8 gap-1.5 border-slate-200 text-xs text-red-600 hover:bg-red-50"
                  >
                    <Trash2 className="h-3.5 w-3.5" /> Delete
                  </Button>
                )}

                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => openMoveOut(selectedBinForDetail)}
                  className="h-8 gap-1.5 border-slate-200 text-xs text-slate-700 hover:bg-slate-100"
                >
                  <ArrowRightLeft className="h-3.5 w-3.5 text-blue-600" /> Move Out
                </Button>

                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    setBinBarcodeSheet({
                      binIds: [selectedBinForDetail.id],
                      heading: `Rack sticker for Bin ${selectedBinForDetail.code} · ${selectedBinForDetail.warehouse.name}`,
                    })
                  }
                  className="h-8 gap-1.5 border-slate-200 text-xs text-slate-700 hover:bg-slate-100"
                >
                  <Printer className="h-3.5 w-3.5 text-[#185ad8]" /> Bin sticker
                </Button>

                {/* R46: reprint every label on this shelf. */}
                <Button
                  size="sm"
                  variant="outline"
                  disabled={detailedUnits.length === 0}
                  onClick={() =>
                    setLabelSheet({
                      binId: selectedBinForDetail.id,
                      heading: `Bin ${selectedBinForDetail.code} · ${selectedBinForDetail.warehouse.name}`,
                    })
                  }
                  className="h-8 gap-1.5 border-slate-200 text-xs text-slate-700 hover:bg-slate-100"
                >
                  <Printer className="h-3.5 w-3.5 text-blue-600" /> Item labels
                </Button>

                {/* The bin-level "Generate codes" button was removed (plan 2109, Q24, R31). */}

                <button
                  onClick={() => setSelectedBinForDetail(null)}
                  className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 transition-colors"
                >
                  <X className="h-5 w-5" />
                </button>
              </div>
            </div>

            {/* Content Body */}
            <div className="flex-1 overflow-y-auto p-5 space-y-6">
              {binDetailsLoading ? (
                <div className="py-12 text-center text-xs text-slate-400">Loading contents...</div>
              ) : (
                <>
                  {/* Items in this bin — its bicycles, grouped by product with a count (R4).
                      The separate "Loose Items / Parts" list is gone: every received product
                      is a coded bicycle (D1), so it only repeated these same bicycles. */}
                  <div>
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2 text-xs font-bold uppercase text-slate-900">
                        <Bike className="h-4 w-4 text-emerald-600" />
                        <span>Items in this bin ({detailedUnits.length})</span>
                      </div>
                    </div>

                    {detailedUnits.length === 0 ? (
                      <div className="mt-2 rounded-xl border border-dashed border-slate-200 p-6 text-center text-xs text-slate-400">
                        No items currently in this bin.
                      </div>
                    ) : (
                      <div className="mt-3 space-y-3">
                        {unitsByProduct.map((g) => (
                          <div key={g.product.id} className="rounded-xl border border-slate-200 bg-slate-50/50">
                            <div className="flex items-center justify-between gap-2 border-b border-slate-100 px-3 py-2">
                              <div className="min-w-0">
                                <div className="truncate text-xs font-semibold text-slate-800">
                                  {g.product.name}
                                </div>
                                <div className="font-mono text-[11px] text-slate-400">
                                  {g.product.sku} · {g.product.brand.name} · {g.product.category.name}
                                </div>
                              </div>
                              <Badge variant="default" className="shrink-0 text-[11px]">
                                ×{g.units.length}
                              </Badge>
                            </div>
                            <div className="divide-y divide-slate-100">
                              {g.units.map((u) => (
                                <div key={u.id} className="flex items-center justify-between p-3 text-xs">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <span className="font-mono font-bold text-blue-600">
                                      {u.unitCode}
                                    </span>
                                    <Badge variant="default" className="text-[10px]">
                                      {u.status}
                                    </Badge>
                                    {u.frameNumber && (
                                      <span className="font-mono text-[10px] text-slate-400">
                                        Frame: {u.frameNumber}
                                      </span>
                                    )}
                                    {u.assembledBy && (
                                      <span className="text-[11px] text-slate-400">Built by {u.assembledBy.name}</span>
                                    )}
                                    {u.nonAssemblable && (
                                      <Badge variant="default" className="gap-1 text-[10px]">
                                        <ShieldOff className="h-3 w-3" /> No assembly
                                      </Badge>
                                    )}
                                  </div>

                                  <div className="flex shrink-0 items-center gap-1">
                                    {/* P6b: the correction for an item stamped by mistake — it
                                        cannot otherwise leave a no-assembly bin. */}
                                    {u.nonAssemblable && canEdit("bins") && (
                                      <Button
                                        size="sm"
                                        variant="ghost"
                                        onClick={() => {
                                          setMarkUnit(u);
                                          setMarkReason("");
                                          setMarkError("");
                                        }}
                                        className="h-7 text-xs text-amber-600 hover:bg-amber-50"
                                      >
                                        Needs assembly
                                      </Button>
                                    )}
                                    <Button
                                      size="sm"
                                      variant="ghost"
                                      onClick={() =>
                                        setLabelSheet({ unitIds: [u.id], heading: u.unitCode })
                                      }
                                      className="h-7 text-xs text-slate-500 hover:bg-slate-100"
                                    >
                                      Label
                                    </Button>
                                    <Button
                                      size="sm"
                                      variant="ghost"
                                      onClick={() => {
                                        setMoveUnitId(u.id);
                                        setMoveFromBinId(selectedBinForDetail.id);
                                        setShowMoveModal(true);
                                      }}
                                      className="h-7 text-xs text-blue-600 hover:bg-blue-50"
                                    >
                                      Relocate
                                    </Button>
                                  </div>
                                </div>
                              ))}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Movement Audit Trail */}
                  <div>
                    <div className="flex items-center gap-2 text-xs font-bold uppercase text-slate-900">
                      <History className="h-4 w-4 text-slate-400" />
                      <span>Recent Movements In / Out ({detailedMovements.length})</span>
                    </div>

                    {detailedMovements.length === 0 ? (
                      <div className="mt-2 rounded-xl border border-dashed border-slate-200 p-4 text-center text-xs text-slate-400">
                        No movements logged for this bin.
                      </div>
                    ) : (
                      <div className="mt-2 divide-y divide-slate-100 text-xs">
                        {detailedMovements.map((log) => (
                          <div key={log.id} className="flex items-center justify-between py-2 text-[11px]">
                            <div>
                              <span className="font-semibold text-slate-700">
                                {log.reason}
                              </span>
                              <span className="ml-2 text-slate-400">
                                {log.fromBin ? log.fromBin.code : "Unassigned"} → {log.toBin?.code}
                              </span>
                              {log.unit && (
                                <span className="ml-2 font-mono font-bold text-blue-600">
                                  {log.unit.unitCode}
                                </span>
                              )}
                            </div>
                            <div className="text-slate-400">
                              {new Date(log.createdAt).toLocaleDateString()} by {log.movedBy.name}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ── MODAL 3: INTRA-WAREHOUSE MOVE ── */}
      {showMoveModal && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/60 sm:p-4 backdrop-blur-sm">
          <div className="w-full max-w-md rounded-t-3xl sm:rounded-2xl bg-white p-6 shadow-2xl animate-in slide-in-from-bottom-5 sm:zoom-in-95 duration-200">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <div className="flex items-center gap-2">
                <ArrowRightLeft className="h-5 w-5 text-blue-600" />
                <h2 className="text-base font-bold text-slate-900">
                  {moveSourceBin && !moveUnitId
                    ? `Move everything out of ${moveSourceBin.code}`
                    : "Intra-Warehouse Relocate"}
                </h2>
              </div>
              <button
                onClick={closeMoveModal}
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-100"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <form onSubmit={handleExecuteMove} className="mt-4 space-y-4 text-xs">
              {moveError && (
                <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-xs font-medium text-red-700">
                  {moveError}
                </div>
              )}

              <div className="rounded-lg bg-blue-50 p-3 text-blue-700">
                <div className="flex items-center gap-1.5 font-semibold">
                  <Info className="h-4 w-4" /> Move is Strictly Intra-Warehouse
                </div>
                <p className="mt-0.5 text-[11px] leading-relaxed">
                  Moving items between different stores or warehouses requires an inter-location Stock Transfer.
                </p>
              </div>

              {moveSourceBin && !moveUnitId && (
                <p className="rounded-lg border border-slate-200 bg-slate-50 p-3 leading-relaxed text-slate-700">
                  Every item in <strong>{moveSourceBin.code}</strong>
                  {moveSourceBin.unitCounts ? <> ({moveSourceBin.unitCounts.total} coded)</> : null}, plus any loose
                  stock, moves to the bin you choose. Each one is logged in the movement history.
                </p>
              )}

              <div>
                <label className="font-semibold text-slate-700">Target Bin *</label>
                <select
                  required
                  value={moveToBinId}
                  onChange={(e) => setMoveToBinId(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-white p-2.5 text-xs text-slate-900"
                >
                  <option value="">Select destination bin...</option>
                  {bins
                    // Same warehouse only — the route refuses anything else (plan 0310, §2.2).
                    .filter(
                      (b) =>
                        b.id !== moveFromBinId && (!moveSourceBin || b.warehouseId === moveSourceBin.warehouseId)
                    )
                    .map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.code}
                        {extraName(b) ? ` — ${extraName(b)}` : ""}
                        {floorLabel(b.floor) ? ` · ${floorLabel(b.floor)}` : ""}
                      </option>
                    ))}
                </select>
              </div>

              <div>
                <label className="font-semibold text-slate-700">
                  Reason for Movement *
                </label>
                <Input
                  required
                  placeholder="e.g. Put-away round 1, Relocated for customer viewing, Staged for assembly"
                  value={moveReason}
                  onChange={(e) => setMoveReason(e.target.value)}
                  className="mt-1 text-xs"
                />
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <Button type="button" variant="outline" onClick={closeMoveModal} disabled={moveSaving}>
                  Cancel
                </Button>
                <Button type="submit" variant="primary" disabled={moveSaving}>
                  {moveSaving ? "Moving..." : moveSourceBin && !moveUnitId ? "Move everything" : "Confirm Move"}
                </Button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ── MODAL 4: HOME BIN RULES ── */}
      {showRulesModal && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/60 sm:p-4 backdrop-blur-sm">
          <div className="flex max-h-[92vh] sm:max-h-[90vh] w-full max-w-3xl flex-col rounded-t-3xl sm:rounded-2xl bg-white shadow-2xl animate-in slide-in-from-bottom-5 sm:zoom-in-95 duration-200">
            <div className="flex items-center justify-between border-b border-slate-100 p-4 sm:p-5">
              <div className="flex items-center gap-2.5">
                <span className="p-2 rounded-xl bg-blue-50 text-blue-600 border border-blue-200">
                  <Sparkles className="h-5 w-5" />
                </span>
                <div>
                  <h2 className="text-base sm:text-lg font-bold text-slate-900">
                    Home Bin Rules
                  </h2>
                  <p className="text-xs text-slate-500">
                    Map each Brand + Category once so inbound putaway knows the exact bin automatically.
                  </p>
                </div>
              </div>
              <button
                type="button"
                aria-label="Close Home Bin Rules"
                onClick={() => setShowRulesModal(false)}
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-5 text-xs">
              {/* Step 1: Fast Warehouse Switcher */}
              <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-slate-600">
                    1. Warehouse / Showroom
                  </span>
                  <span className="text-[11px] text-slate-500 tabular-nums">
                    {homeRules.length} rule{homeRules.length === 1 ? "" : "s"} active here
                  </span>
                </div>
                {warehouses.length <= 6 ? (
                  <div className="flex flex-wrap gap-1.5">
                    {warehouses.map((w) => {
                      const active = w.id === rulesWarehouseId;
                      return (
                        <button
                          key={w.id}
                          type="button"
                          onClick={() => setRulesWarehouseId(w.id)}
                          className={`min-h-[34px] rounded-lg px-3 py-1.5 text-xs font-semibold border transition-colors cursor-pointer ${
                            active
                              ? "bg-blue-600 text-white border-blue-600 shadow-2xs"
                              : "bg-white text-slate-700 border-slate-200 hover:bg-slate-100"
                          }`}
                        >
                          {siteName(w)}
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <select
                    value={rulesWarehouseId}
                    onChange={(e) => setRulesWarehouseId(e.target.value)}
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-800 focus:border-blue-500 focus:outline-none"
                  >
                    {warehouses.map((w) => (
                      <option key={w.id} value={w.id}>
                        {siteName(w)}
                      </option>
                    ))}
                  </select>
                )}
              </div>

              {/* Add Rule Form */}
              <form onSubmit={handleSaveRule} className="rounded-xl border border-slate-200 bg-white p-4 space-y-3.5 shadow-2xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-bold text-slate-900">2. Create or Update Rule</div>
                  <div
                    className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium ${
                      ruleBrandId && ruleBinId && ruleCategoryIds.length > 0
                        ? "border-emerald-200 bg-emerald-50 text-emerald-900"
                        : "border-slate-200 bg-slate-50 text-slate-600"
                    }`}
                  >
                    {ruleBrandId && ruleBinId && ruleCategoryIds.length > 0 ? (
                      <>
                        Inbound <strong>{brands.find((b) => b.id === ruleBrandId)?.name}</strong> ·{" "}
                        <strong>{ruleCategoryIds.length}</strong>{" "}
                        {ruleCategoryIds.length === 1 ? "category" : "categories"} →{" "}
                        <strong className="font-mono">
                          {ruleBins.find((b) => b.id === ruleBinId)?.code}
                        </strong>
                      </>
                    ) : (
                      "Pick bin, brand & categories below to preview rule"
                    )}
                  </div>
                </div>

                {ruleError && (
                  <div className="rounded-lg border border-red-200 bg-red-50 p-2.5 text-[11px] font-medium text-red-700">
                    {ruleError}
                  </div>
                )}
                {ruleResult && (
                  <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-2.5 text-[11px] font-medium text-emerald-800">
                    {ruleResult}
                  </div>
                )}
                {conflictingRuleCount > 0 && (
                  <div className="rounded-lg border border-amber-200 bg-amber-50 p-2.5 text-[11px] font-medium text-amber-900">
                    {conflictingRuleCount} selected categor{conflictingRuleCount === 1 ? "y already points" : "ies already point"} to another bin — saving will move {conflictingRuleCount === 1 ? "it" : "them"} here.
                  </div>
                )}

                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                  <div>
                    <label className="text-[11px] font-semibold text-slate-600">Home Bin *</label>
                    <div className="relative mt-1">
                      <select
                        required
                        value={ruleBinId}
                        onChange={(e) => setRuleBinId(e.target.value)}
                        disabled={ruleSaving}
                        className="h-10 min-h-[44px] w-full appearance-none rounded-lg border border-slate-300 bg-white px-3 py-2 pr-9 text-sm text-slate-900 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <option value="">Select destination bin...</option>
                        {ruleBins.map((b) => (
                          <option key={b.id} value={b.id}>
                            {b.code}{extraName(b) ? ` — ${extraName(b)}` : ""}{b.nonAssemblable ? " (no assembly)" : ""}
                          </option>
                        ))}
                      </select>
                      <ChevronDown className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                    </div>
                  </div>

                  {/* R6: searchable, like the category picker. */}
                  <div>
                    <label htmlFor="rule-brand" className="text-[11px] font-semibold text-slate-600">
                      Brand *
                    </label>
                    <SearchableSelect
                      id="rule-brand"
                      options={brands.map((b) => ({ id: b.id, label: b.name }))}
                      value={ruleBrandId || null}
                      onChange={(id) => {
                        setRuleBrandId(id ?? "");
                        setRuleError("");
                      }}
                      placeholder="Search brand…"
                      emptyText="No matching brand"
                      disabled={ruleSaving}
                      className="mt-1"
                    />
                  </div>

                  {/* R5, Q4: tick as many categories as this brand + bin should cover. Only leaf
                      categories are listed, so a rule can never name a parent (P13). */}
                  <div className="md:col-span-2">
                    <label className="text-[11px] font-semibold text-slate-600">Categories *</label>
                    <CategoryMultiSelect
                      categories={categories}
                      value={ruleCategoryIds}
                      onChange={(ids) => {
                        setRuleCategoryIds(ids);
                        setRuleError("");
                      }}
                      disabled={ruleSaving}
                      className="mt-1"
                    />
                  </div>
                </div>

                <div className="flex justify-end">
                  <Button
                    type="submit"
                    variant="success"
                    disabled={ruleSaving || !ruleBrandId || !ruleBinId || ruleCategoryIds.length === 0}
                    size="sm"
                    className="min-h-[38px]"
                  >
                    {ruleSaving
                      ? "Saving..."
                      : ruleCategoryIds.length > 1
                        ? `Save ${ruleCategoryIds.length} Rules`
                        : "Save Rule"}
                  </Button>
                </div>
              </form>

              {/* The "Apply to existing stock" panel was removed (plan 2109, Q21): rules act only
                  when an inbound line is received. */}

              {/* Existing Rules List */}
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-bold text-slate-900">
                    Active Rules ({rulesByBin.filtered.length}{ruleListFilter.trim() ? ` of ${homeRules.length}` : ""})
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      value={ruleListFilter}
                      onChange={(e) => setRuleListFilter(e.target.value)}
                      placeholder="Filter bin, brand, category…"
                      className="h-8 w-44 sm:w-52 rounded-lg border border-slate-200 bg-slate-50 px-2.5 text-xs text-slate-800 focus:border-blue-500 focus:bg-white focus:outline-none"
                    />
                    <div className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5">
                      <button
                        type="button"
                        onClick={() => setRuleViewMode("by_bin")}
                        className={`rounded-md px-2.5 py-1 text-[11px] font-semibold cursor-pointer ${
                          ruleViewMode === "by_bin"
                            ? "bg-blue-600 text-white"
                            : "text-slate-600 hover:text-slate-900"
                        }`}
                      >
                        By Bin
                      </button>
                      <button
                        type="button"
                        onClick={() => setRuleViewMode("all")}
                        className={`rounded-md px-2.5 py-1 text-[11px] font-semibold cursor-pointer ${
                          ruleViewMode === "all"
                            ? "bg-blue-600 text-white"
                            : "text-slate-600 hover:text-slate-900"
                        }`}
                      >
                        All Rows
                      </button>
                    </div>
                  </div>
                </div>

                {rulesLoading ? (
                  <div className="py-6 text-center text-slate-400">Loading rules...</div>
                ) : homeRules.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-slate-200 p-6 text-center text-slate-500">
                    No home bin rules configured for this warehouse yet. Use Step 2 above to map your first Brand + Category.
                  </div>
                ) : rulesByBin.filtered.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-slate-200 p-5 text-center text-slate-500">
                    No active rules match &ldquo;{ruleListFilter}&rdquo;.
                  </div>
                ) : ruleViewMode === "by_bin" ? (
                  <div className="space-y-2.5">
                    {rulesByBin.groups.map(({ bin, rules }) => (
                      <div key={bin.id} className="rounded-xl border border-slate-200 bg-white overflow-hidden">
                        <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-50 px-3.5 py-2.5 border-b border-slate-100">
                          <div className="flex items-center gap-2 min-w-0">
                            <span className="font-mono font-bold text-xs px-2 py-0.5 rounded bg-blue-50 text-blue-800 border border-blue-200">
                              {bin.code}
                            </span>
                            {extraName(bin) && (
                              <span className="font-semibold text-slate-900 truncate">{extraName(bin)}</span>
                            )}
                            {bin.nonAssemblable && (
                              <Badge variant="default" className="gap-1 text-[10px]">
                                <ShieldOff className="h-3 w-3" /> No assembly
                              </Badge>
                            )}
                          </div>
                          <span className="text-[11px] font-medium text-slate-500 tabular-nums">
                            {rules.length} mapping{rules.length === 1 ? "" : "s"}
                          </span>
                        </div>
                        <div className="p-3 flex flex-wrap gap-1.5">
                          {rules.map((r) => (
                            <span
                              key={r.id}
                              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] ${
                                r.incomplete
                                  ? "border-amber-300 bg-amber-50 text-amber-900"
                                  : "border-slate-200 bg-slate-50 text-slate-800"
                              }`}
                            >
                              <span className="font-semibold">{r.brand ? r.brand.name : "All Brands"}</span>
                              <span className="text-slate-400">·</span>
                              <span>{r.categoryPath || r.category?.name || "Needs category"}</span>
                              <button
                                type="button"
                                aria-label={`Delete rule ${r.brand?.name ?? "All Brands"} ${r.category?.name ?? ""}`}
                                onClick={() => handleDeleteRule(r.id)}
                                className="ml-0.5 rounded p-0.5 text-slate-400 hover:bg-red-50 hover:text-red-600 cursor-pointer"
                              >
                                <X className="h-3 w-3" />
                              </button>
                            </span>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="divide-y divide-slate-100 rounded-xl border border-slate-200 bg-white">
                    {rulesByBin.filtered.map((r) => (
                      <div key={r.id} className={`flex items-center justify-between p-3 ${r.incomplete ? "bg-amber-50" : ""}`}>
                        <div>
                          {r.incomplete && (
                            <div className="mb-1 text-[11px] font-medium text-amber-700">
                              Needs a brand and a category — delete it and add it again. Until then it lists nothing in this bin&apos;s audit.
                            </div>
                          )}
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-semibold text-slate-800">
                              {r.brand ? r.brand.name : "All Brands"}
                            </span>
                            <span className="text-slate-400">+</span>
                            <span className="font-semibold text-slate-800">
                              {r.categoryPath || r.category?.name || "All Categories"}
                            </span>
                            <span className="text-slate-400">→</span>
                            <span className="font-mono font-bold text-blue-700">
                              {r.bin.code}
                            </span>
                            {extraName(r.bin) && <span className="text-slate-500">({extraName(r.bin)})</span>}
                            {r.bin.nonAssemblable && (
                              <Badge variant="default" className="gap-1 text-[10px]">
                                <ShieldOff className="h-3 w-3" /> No assembly
                              </Badge>
                            )}
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-1">
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => handleDeleteRule(r.id)}
                            className="h-7 text-red-600 hover:bg-red-50 hover:text-red-700"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* MODAL 5 (Generate unit codes for existing stock) was removed (plan 2109, Q24): codes
          come from the bin audit (R31). */}

      {/* ── MODAL 6: THIS ITEM DOES NEED ASSEMBLY AFTER ALL (P6b) ── */}
      {markUnit && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 backdrop-blur-sm sm:items-center sm:p-4">
          <div className="w-full max-w-md rounded-t-3xl bg-white p-6 shadow-2xl duration-200 animate-in slide-in-from-bottom-5 sm:rounded-2xl sm:zoom-in-95">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <div className="flex items-center gap-2">
                <Wrench className="h-5 w-5 text-amber-600" />
                <h2 className="text-base font-bold text-slate-900">
                  {markUnit.unitCode} needs assembly
                </h2>
              </div>
              <button
                onClick={() => setMarkUnit(null)}
                aria-label="Close"
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="mt-4 space-y-3 text-xs">
              <p className="leading-relaxed text-slate-600">
                This item is in a bin whose contents need no assembly, so it is kept off the build
                line and cannot be moved into a normal bin. Clearing that puts it back on the build
                line. It stays in this bin until you relocate it — and putting it into a no-assembly
                bin again marks it the same way.
              </p>

              {markError && (
                <div className="rounded-lg border border-red-200 bg-red-50 p-3 font-medium text-red-700">
                  {markError}
                </div>
              )}

              <div>
                <label className="font-semibold text-slate-700">Why? *</label>
                <Input
                  autoFocus
                  placeholder="e.g. Put in the spares bin by mistake — it is a cycle"
                  value={markReason}
                  onChange={(e) => setMarkReason(e.target.value)}
                  className="mt-1 text-xs"
                />
              </div>

              <div className="flex justify-end gap-2 pt-1">
                <Button type="button" variant="outline" onClick={() => setMarkUnit(null)} className="h-9 text-xs">
                  Cancel
                </Button>
                <Button
                  type="button"
                  onClick={confirmMarkAssemblable}
                  disabled={markSaving}
                  className="h-9 bg-amber-600 text-xs text-white hover:bg-amber-700"
                >
                  {markSaving ? "Saving…" : "Mark as needing assembly"}
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ── MODAL 8: DELETE BIN (plan 0310, Part A) ── */}
      {deletingBin && (
        <DeleteBinDialog
          bin={deletingBin}
          onClose={() => setDeletingBin(null)}
          onDeleted={() => handleBinDeleted(deletingBin)}
          onMoveOut={
            canEdit("bins")
              ? () => {
                  setReopenDeleteFor(deletingBin.id);
                  setDeletingBin(null);
                  openMoveOut(deletingBin);
                }
              : undefined
          }
        />
      )}

      {/* ── MODAL 7: PRINTABLE LABELS (R46) ── */}
      {labelSheet && (
        <UnitLabelSheet
          unitIds={labelSheet.unitIds}
          binId={labelSheet.binId}
          heading={labelSheet.heading}
          onClose={() => setLabelSheet(null)}
        />
      )}

      {/* ── MODAL 8: PRINTABLE BIN BARCODE LABELS (plan 0212, R9) ── */}
      {binBarcodeSheet && (
        <BinLabelSheet
          warehouseId={binBarcodeSheet.warehouseId}
          binIds={binBarcodeSheet.binIds}
          heading={binBarcodeSheet.heading}
          onClose={() => setBinBarcodeSheet(null)}
        />
      )}
    </div>
  );
}

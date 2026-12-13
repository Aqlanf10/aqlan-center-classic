"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Archive,
  Boxes,
  Building2,
  Calculator,
  Check,
  ClipboardCheck,
  Download,
  Edit3,
  FileSpreadsheet,
  Layers,
  PackagePlus,
  Printer,
  RefreshCw,
  RotateCcw,
  Search,
  Truck,
  X,
} from "lucide-react";
import { useSession } from "@/components/SessionProvider";
import { OwnerRecordActionMenu } from "@/components/owner/OwnerRecordActionMenu";
import { CLINIC_BASE_CURRENCY, CURRENCIES, formatMoney, type Currency } from "@/lib/money";
import { PageHeader } from "@/components/PageHeader";
import {
  DENTAL_SUPPLY_PRESETS,
  EXPIRY_SOON_DAYS,
  MOVEMENT_LABEL,
  STOCK_STATUS_LABEL,
  calculateInventoryHealth,
  expiryState,
  itemCategoryLabel,
  stockStatus,
  type BatchRemaining,
  type MovementKind,
  type StockStatus,
} from "@/lib/inventory";
import { useDurablePurchaseAttempt } from "./useDurablePurchaseAttempt";
import { purchaseDocument, PURCHASE_UNCERTAIN } from "@/lib/inventory-purchase-command";
import { friendlyDateLong } from "@/lib/reminders";

interface InventoryItemView {
  id: number;
  name: string;
  category: string;
  unit: string;
  minLevel: number;
  note: string | null;
  isActive: boolean;
  balance: number;
  status: StockStatus;
}

interface Alerts {
  lowItems: { id: number; name: string; balance: number; minLevel: number; status: StockStatus }[];
  expired: { itemId: number; itemName: string; batchId: number; expiryDate: string; remaining: number }[];
  soon: { itemId: number; itemName: string; batchId: number; expiryDate: string; remaining: number }[];
}

interface MovementView {
  id: number;
  kind: MovementKind;
  qty: number;
  expiryDate: string | null;
  reason: string | null;
  visitId: number | null;
  patientId: number | null;
  createdBy: string;
  createdAt: string;
}

interface Detail {
  item: InventoryItemView;
  movements: MovementView[];
  batches: { batches: BatchRemaining[]; adjustTotal: number };
}

interface SupplierParty {
  id: number;
  name: string;
  kind?: string;
  phone?: string | null;
  note?: string | null;
  isActive: boolean;
}

interface SupplierBalanceBucket {
  partyId: number;
  name: string;
  kind: string;
  currency: Currency;
  dueMinor: number;
}

interface SupplierStatementView {
  party: { id: number; name: string; kind: string; phone: string | null };
  totals: {
    currency: Currency;
    owedMinor: number;
    settledMinor: number;
    remainingMinor: number;
    paidMinor: number;
    unlinkedPaidMinor: number;
    openingAdvanceMinor: number;
    openingOwedMinor: number;
  }[];
  payables: {
    id: number;
    description: string;
    amountMinor: number;
    settledMinor: number;
    remainingMinor: number;
    currency: Currency;
    dueDate: string | null;
    createdAt: string;
  }[];
}

type WorkspaceView = "stock" | "reorder" | "suppliers" | "stocktake";

const CATEGORIES = [
  { key: "all", label: "الكل" },
  { key: "anesthesia", label: "تخدير وبنج" },
  { key: "filling", label: "حشوات وجذور" },
  { key: "impression", label: "طبعات ومقاسات" },
  { key: "ortho", label: "مستلزمات تقويم" },
  { key: "surgical", label: "جراحة وزراعة" },
  { key: "hygiene", label: "تعقيم ووقاية" },
  { key: "lab_supply", label: "مستلزمات معمل" },
  { key: "office", label: "قرطاسية وإدارة" },
  { key: "other", label: "أخرى" },
];

const STATUS_TEXT_CLASS: Record<StockStatus, string> = {
  out: "text-red-700 font-bold",
  low: "text-amber-700 font-bold",
  ok: "text-emerald-700 font-semibold",
};

const fmt = (n: number): string =>
  Number.isInteger(n) ? String(n) : String(Math.round(n * 1000) / 1000);

export function suggestedReorderQuantity(balance: number, minLevel: number): number {
  const safeBalance = Math.max(0, balance);
  const target = minLevel > 0 ? minLevel * 2 : 5;
  const deficit = Math.ceil((target - safeBalance) * 1000) / 1000;
  return deficit > 0 ? deficit : Math.max(1, minLevel);
}

function downloadCsvFile(filename: string, headers: string[], rows: (string | number)[][]) {
  const escapeCsv = (val: string | number) => {
    const str = String(val ?? "");
    if (/[",\n\r]/.test(str)) return `"${str.replace(/"/g, '""')}"`;
    return str;
  };
  const csv = "\uFEFF" + [headers.map(escapeCsv).join(","), ...rows.map((r) => r.map(escapeCsv).join(","))].join("\r\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

export default function InventoryOverview({ integrationEnabled = false }: { integrationEnabled?: boolean }) {
  const session = useSession();
  // Drop draft values and private recovery views on a principal/role switch.
  return (
    <InventoryOverviewContent
      key={`${session?.username ?? "none"}:${session?.role ?? "none"}`}
      integrationEnabled={integrationEnabled}
    />
  );
}

function InventoryOverviewContent({ integrationEnabled }: { integrationEnabled: boolean }) {
  const session = useSession();
  const base: Currency = CLINIC_BASE_CURRENCY;
  const isCanonical = session?.canonical === true;
  const canonicalCaps = new Set(session?.capabilities ?? []);
  const isAdmin = isCanonical
    ? session?.isOwner === true || canonicalCaps.has("inventory.costs.view")
    : session?.role === "admin";
  const canBill = isCanonical ? false : (session?.role === "admin" || session?.role === "reception");

  const [workspaceView, setWorkspaceView] = useState<WorkspaceView>("stock");

  const [suppliers, setSuppliers] = useState<SupplierParty[]>([]);
  const [suppliersError, setSuppliersError] = useState(false);

  const loadSuppliers = useCallback(async () => {
    if (!canBill) return;
    try {
      const response = await fetch("/api/parties?kind=supplier", { cache: "no-store" });
      if (!response.ok) throw new Error("supplier_read_failed");
      const rows = (await response.json()) as SupplierParty[];
      if (Array.isArray(rows)) {
        setSuppliers(rows);
        setSuppliersError(false);
      }
    } catch {
      setSuppliers([]);
      setSuppliersError(true);
    }
  }, [canBill]);

  useEffect(() => {
    if (!canBill) return;
    let alive = true;
    fetch("/api/parties?kind=supplier", { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error("supplier_read_failed");
        return response.json();
      })
      .then((rows: SupplierParty[]) => {
        if (alive && Array.isArray(rows)) {
          setSuppliers(rows);
          setSuppliersError(false);
        }
      })
      .catch(() => {
        if (alive) {
          setSuppliers([]);
          setSuppliersError(true);
        }
      });
    return () => {
      alive = false;
    };
  }, [canBill]);

  const [items, setItems] = useState<InventoryItemView[]>([]);
  const [alerts, setAlerts] = useState<Alerts>({ lowItems: [], expired: [], soon: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const movementInFlight = useRef(false);
  const [message, setMessage] = useState<string | null>(null);

  // Filters
  const [activeCategory, setActiveCategory] = useState("all");
  const [statusFilter, setStatusFilter] = useState<"all" | StockStatus>("all");
  const [lifecycleFilter, setLifecycleFilter] = useState<"all" | "active" | "inactive">("all");
  const [search, setSearch] = useState("");

  // New item form
  const [showAdd, setShowAdd] = useState(false);
  const [name, setName] = useState("");
  const [category, setCategory] = useState("filling");
  const [unit, setUnit] = useState("علبة");
  const [minLevel, setMinLevel] = useState("3");
  const [newItemNote, setNewItemNote] = useState("");
  const [initialQty, setInitialQty] = useState("");
  const [initialExpiry, setInitialExpiry] = useState("");

  // Open item detail & movement form
  const [detail, setDetail] = useState<Detail | null>(null);
  const [editingMeta, setEditingMeta] = useState(false);
  const [editName, setEditName] = useState("");
  const [editCategory, setEditCategory] = useState("filling");
  const [editUnit, setEditUnit] = useState("");
  const [editMinLevel, setEditMinLevel] = useState("0");
  const [editNote, setEditNote] = useState("");
  const [editMetaError, setEditMetaError] = useState<string | null>(null);

  const [kind, setKind] = useState<MovementKind>("out");
  const [unitCost, setUnitCost] = useState("");
  const [supplierId, setSupplierId] = useState("");
  const [supplierDue, setSupplierDue] = useState("");
  const [valuePanel, setValuePanel] = useState<{
    totalMinor: number | null;
    knownTotalMinor: number;
    estimated: number;
    withoutCost: number;
    items: {
      id: number;
      name: string;
      qty: number;
      valueMinor: number | null;
      unitCostMinor: number | null;
      costStatus: "known" | "estimated" | "missing";
    }[];
  } | null>(null);
  const [qty, setQty] = useState("");
  const [expiry, setExpiry] = useState("");
  const [reason, setReason] = useState("");
  const purchase = useDurablePurchaseAttempt(detail?.item.id ?? null);
  const savedPurchase = purchase.attempt ? purchaseDocument(purchase.attempt.command.body) : null;
  const movementKind = savedPurchase ? "in" : kind;
  const savedText = (field: string, draft: string) => (savedPurchase ? String(savedPurchase[field] ?? "") : draft);
  const movementLocked = busy || !!purchase.attempt;

  // Smart Reorder tab state
  const [reorderOverrides, setReorderOverrides] = useState<Record<number, string>>({});

  // Suppliers & Payables tab state (lazy loaded ONLY when workspaceView === "suppliers")
  const [supplierBalances, setSupplierBalances] = useState<SupplierBalanceBucket[]>([]);
  const [supplierBalancesLoading, setSupplierBalancesLoading] = useState(false);
  const [supplierBalancesError, setSupplierBalancesError] = useState<string | null>(null);
  const [supplierSearch, setSupplierSearch] = useState("");
  const [showAddSupplier, setShowAddSupplier] = useState(false);
  const [newSupplierName, setNewSupplierName] = useState("");
  const [newSupplierPhone, setNewSupplierPhone] = useState("");
  const [newSupplierNote, setNewSupplierNote] = useState("");
  const [editingSupplierId, setEditingSupplierId] = useState<number | null>(null);
  const [editSupplierName, setEditSupplierName] = useState("");
  const [editSupplierPhone, setEditSupplierPhone] = useState("");
  const [editSupplierNote, setEditSupplierNote] = useState("");
  const [selectedStatement, setSelectedStatement] = useState<SupplierStatementView | null>(null);
  const [statementLoading, setStatementLoading] = useState(false);

  // Stocktake tab state
  const [countedMap, setCountedMap] = useState<Record<number, string>>({});
  const [stocktakeReason, setStocktakeReason] = useState("مطابقة جرد فعلي دوري للمخزن");
  const [stocktakeFilter, setStocktakeFilter] = useState("");
  const [stocktakeBusyId, setStocktakeBusyId] = useState<number | null>(null);

  const today = useMemo(() => {
    const now = new Date();
    const local = new Date(now.getTime() - now.getTimezoneOffset() * 60000);
    return local.toISOString().slice(0, 10);
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const response = await fetch("/api/inventory", { cache: "no-store" });
      const payload = await response.json().catch(() => null);
      if (!response.ok || !payload || !Array.isArray(payload.items)) {
        throw new Error(typeof payload?.message === "string" ? payload.message : "تعذّر تحميل المخزون.");
      }
      setItems((payload as { items: InventoryItemView[] }).items);
      setAlerts((payload as { alerts: Alerts }).alerts ?? { lowItems: [], expired: [], soon: [] });
      setError(null);
    } catch (loadError) {
      setItems([]);
      setAlerts({ lowItems: [], expired: [], soon: [] });
      setDetail(null);
      setError(loadError instanceof Error ? loadError.message : "تعذّر تحميل المخزون.");
    } finally {
      setLoading(false);
    }
  }, []);

  const loadValue = useCallback(async () => {
    try {
      const response = await fetch("/api/inventory/value", { cache: "no-store" });
      if (!response.ok) {
        const payload = await response.json().catch(() => null);
        setValuePanel(null);
        setMessage(payload?.message ?? "تعذّر حساب قيمة المخزون.");
        return;
      }
      setValuePanel(await response.json());
    } catch {
      setValuePanel(null);
      setMessage("تعذّر الاتصال بالخادم.");
    }
  }, []);

  const loadSupplierBalances = useCallback(async () => {
    if (!canBill) return;
    setSupplierBalancesLoading(true);
    setSupplierBalancesError(null);
    try {
      const response = await fetch("/api/payables?view=party-balances-v1", { cache: "no-store" });
      const payload = await response.json().catch(() => null);
      if (!response.ok || !payload || !Array.isArray(payload.balancesByCurrency)) {
        throw new Error(payload?.message ?? "تعذّر تحميل أرصدة الموردين.");
      }
      setSupplierBalances(
        (payload.balancesByCurrency as SupplierBalanceBucket[]).filter((b) => b.kind === "supplier"),
      );
    } catch (err) {
      setSupplierBalances([]);
      setSupplierBalancesError(err instanceof Error ? err.message : "تعذّر تحميل أرصدة الموردين.");
    } finally {
      setSupplierBalancesLoading(false);
    }
  }, [canBill]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (workspaceView === "suppliers" && canBill) {
      void loadSupplierBalances();
    }
  }, [workspaceView, canBill, loadSupplierBalances]);

  const openDetail = useCallback(
    async (id: number, presetMovement?: { kind: MovementKind; qty?: string }) => {
      setDetail(null);
      setEditingMeta(false);
      setEditMetaError(null);
      setKind(presetMovement?.kind ?? "out");
      setQty(presetMovement?.qty ?? "");
      setExpiry("");
      setReason("");
      setUnitCost("");
      setSupplierId("");
      setSupplierDue("");
      try {
        const response = await fetch(`/api/inventory/${id}`, { cache: "no-store" });
        const payload = await response.json();
        if (!response.ok) throw new Error(payload?.message ?? "تعذّر فتح البند.");
        const loaded = payload as Detail;
        setDetail(loaded);
        setEditName(loaded.item.name);
        setEditCategory(loaded.item.category);
        setEditUnit(loaded.item.unit);
        setEditMinLevel(String(loaded.item.minLevel));
        setEditNote(loaded.item.note ?? "");
      } catch (detailError) {
        setMessage(detailError instanceof Error ? detailError.message : "تعذّر فتح البند.");
      }
    },
    [],
  );

  const addItem = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || !name.trim()) return;
    setBusy(true);
    setMessage(null);
    try {
      const response = await fetch("/api/inventory", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: name.trim(),
          category,
          unit: unit.trim() || "وحدة",
          minLevel: Number(minLevel) || 0,
          note: newItemNote.trim() || null,
        }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload?.message ?? "تعذّر الإنشاء.");

      let openingFailed: string | null = null;
      if (initialQty && Number(initialQty) > 0 && payload?.id) {
        const opening = await fetch(`/api/inventory/${payload.id}/movements`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            kind: "in",
            qty: Number(initialQty),
            expiryDate: initialExpiry || null,
            reason: "رصيد افتتاحي عند الإنشاء",
          }),
        }).catch(() => null);
        if (!opening || !opening.ok) {
          const detailErr = opening ? await opening.json().catch(() => null) : null;
          openingFailed = detailErr?.message ?? "تعذّر الاتصال.";
        }
      }

      setShowAdd(false);
      setName("");
      setMinLevel("3");
      setNewItemNote("");
      setInitialQty("");
      setInitialExpiry("");
      setMessage(
        openingFailed
          ? `أُنشئ البند، لكن الرصيد الافتتاحي لم يُسجَّل (${openingFailed}) — سجّله «إدخال» من تفاصيل البند.`
          : "تم إنشاء البند بنجاح.",
      );
      await load();
    } catch (addError) {
      setMessage(addError instanceof Error ? addError.message : "تعذّر الإنشاء.");
    } finally {
      setBusy(false);
    }
  };

  const saveItemMetadata = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detail || busy || !editName.trim()) return;
    setBusy(true);
    setEditMetaError(null);
    setMessage(null);
    try {
      const patchBody: Record<string, unknown> = {
        name: editName.trim(),
        category: editCategory,
        minLevel: Number(editMinLevel) || 0,
        note: editNote.trim() || null,
      };
      if (editUnit.trim() && editUnit.trim() !== detail.item.unit) {
        patchBody.unit = editUnit.trim();
      }
      const response = await fetch(`/api/inventory/${detail.item.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patchBody),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        throw new Error(payload?.message ?? "تعذّر تعديل بيانات البند.");
      }
      setEditingMeta(false);
      setMessage("تم تحديث بيانات المادة بنجاح.");
      await Promise.all([load(), openDetail(detail.item.id)]);
    } catch (err) {
      setEditMetaError(err instanceof Error ? err.message : "تعذّر تعديل بيانات البند.");
    } finally {
      setBusy(false);
    }
  };

  const toggleItemActive = async () => {
    if (!detail || busy) return;
    setBusy(true);
    setMessage(null);
    try {
      const nextActive = !detail.item.isActive;
      const response = await fetch(`/api/inventory/${detail.item.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isActive: nextActive }),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok) throw new Error(payload?.message ?? "تعذّر تغيير حالة البند.");
      setMessage(nextActive ? "تمت إعادة تفعيل المادة للشراء والصرف." : "تم إيقاف المادة من التوريد الجديد.");
      await Promise.all([load(), openDetail(detail.item.id)]);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "تعذّر تغيير حالة البند.");
    } finally {
      setBusy(false);
    }
  };

  const submitPurchase = async (document?: Record<string, unknown>) => {
    if (!detail || movementInFlight.current) return;
    movementInFlight.current = true;
    setBusy(true);
    setMessage(null);
    try {
      const result = await purchase.run(document);
      if (!result || result.kind === "busy") return;
      if (result.kind !== "settled") {
        setMessage(result.message);
        return;
      }
      const receipt = result.receipt;
      if (receipt.status === "rejected") {
        const original = purchaseDocument(result.attempt.command.body)!;
        setKind("in");
        setQty(String(original.qty ?? ""));
        setExpiry(String(original.expiryDate ?? ""));
        setUnitCost(String(original.unitCost ?? ""));
        setSupplierId(String(original.supplierPartyId ?? ""));
        setSupplierDue(String(original.supplierDueDate ?? ""));
        setReason(String(original.reason ?? ""));
        purchase.consume(result.attempt);
        setMessage(receipt.message);
        return;
      }
      purchase.consume(result.attempt);
      setQty("");
      setExpiry("");
      setUnitCost("");
      setReason("");
      setSupplierId("");
      setSupplierDue("");
      const success = receipt.payableCreated
        ? "تم تسجيل الإدخال وسُجّلت فاتورة المورّد في المستحقات."
        : "تم تسجيل حركة المخزون بنجاح.";
      setMessage(success);
      await Promise.all([load(), openDetail(receipt.itemId)]);
    } finally {
      movementInFlight.current = false;
      setBusy(false);
    }
  };

  const addMovement = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || movementInFlight.current || purchase.attempt || !detail || !qty) return;
    const document = {
      kind,
      qty: Number(qty),
      expiryDate: kind === "in" && expiry ? expiry : null,
      unitCost: kind === "in" && unitCost.trim() !== "" ? unitCost : undefined,
      supplierPartyId: kind === "in" && supplierId ? Number(supplierId) : undefined,
      supplierDueDate: kind === "in" && supplierId && supplierDue ? supplierDue : undefined,
      reason: reason.trim() || null,
    };
    if (kind === "in") {
      if (!detail.item.isActive) {
        setMessage("البند موقوف؛ أعد تفعيله قبل الشراء.");
        return;
      }
      if (
        supplierId &&
        (suppliersError || !suppliers.some((supplier) => supplier.isActive && String(supplier.id) === supplierId))
      ) {
        setMessage("تحقّق من اختيار مورّد نشط قبل الشراء.");
        return;
      }
      await submitPurchase(document);
      return;
    }
    movementInFlight.current = true;
    setBusy(true);
    setMessage(null);
    try {
      const response = await fetch(`/api/inventory/${detail.item.id}/movements`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(document),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload?.message ?? "تعذّر تسجيل الحركة.");
      setQty("");
      setExpiry("");
      setUnitCost("");
      setReason("");
      setSupplierId("");
      setSupplierDue("");
      setMessage("تم تسجيل حركة المخزون بنجاح.");
      await Promise.all([load(), openDetail(detail.item.id)]);
    } catch (moveError) {
      setMessage(moveError instanceof Error ? moveError.message : "تعذّر تسجيل الحركة.");
    } finally {
      movementInFlight.current = false;
      setBusy(false);
    }
  };

  const handleCreateSupplier = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isAdmin || busy || !newSupplierName.trim()) return;
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch("/api/parties", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: newSupplierName.trim(),
          kind: "supplier",
          phone: newSupplierPhone.trim() || null,
          note: newSupplierNote.trim() || null,
          commissionPercent: 0,
        }),
      });
      const payload = await res.json().catch(() => null);
      if (!res.ok) throw new Error(payload?.message ?? "تعذّر إضافة المورّد.");
      setNewSupplierName("");
      setNewSupplierPhone("");
      setNewSupplierNote("");
      setShowAddSupplier(false);
      setMessage("تمت إضافة المورّد إلى دليل جهات التوريد.");
      await Promise.all([loadSuppliers(), loadSupplierBalances()]);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "تعذّر إضافة المورّد.");
    } finally {
      setBusy(false);
    }
  };

  const handleUpdateSupplier = async (id: number, patch: Record<string, unknown>) => {
    if (!isAdmin || busy) return;
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch(`/api/parties/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      const payload = await res.json().catch(() => null);
      if (!res.ok) throw new Error(payload?.message ?? "تعذّر تعديل بيانات المورّد.");
      setEditingSupplierId(null);
      setMessage("تم تحديث بيانات المورّد.");
      await Promise.all([loadSuppliers(), loadSupplierBalances()]);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "تعذّر تعديل بيانات المورّد.");
    } finally {
      setBusy(false);
    }
  };

  const openSupplierStatement = async (partyId: number) => {
    if (!canBill) return;
    setStatementLoading(true);
    try {
      const res = await fetch(`/api/payables?partyId=${partyId}`, { cache: "no-store" });
      const payload = await res.json().catch(() => null);
      if (!res.ok || !payload) throw new Error(payload?.message ?? "تعذّر تحميل كشف حساب المورّد.");
      setSelectedStatement(payload as SupplierStatementView);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "تعذّر تحميل كشف حساب المورّد.");
    } finally {
      setStatementLoading(false);
    }
  };

  const applySingleStocktakeAdjustment = async (item: InventoryItemView) => {
    const raw = countedMap[item.id];
    if (raw === undefined || raw.trim() === "") return;
    const counted = Number(raw);
    if (!Number.isFinite(counted) || counted < 0) {
      setMessage("أدخل عددًا فعليًا صالحًا لا يقل عن صفر.");
      return;
    }
    const delta = Math.round((counted - item.balance) * 1000) / 1000;
    if (delta === 0) {
      setMessage(`رصيد «${item.name}» مطابق للجرد الفعلي تمامًا؛ لا حاجة لتسوية.`);
      return;
    }
    if (!stocktakeReason.trim()) {
      setMessage("اكتب مبرر الجرد الموثّق قبل اعتماد التسوية.");
      return;
    }
    setStocktakeBusyId(item.id);
    setMessage(null);
    try {
      const res = await fetch(`/api/inventory/${item.id}/movements`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "adjust",
          qty: delta,
          reason: `${stocktakeReason.trim()} (الفعلي: ${fmt(counted)}، الدفتري السابق: ${fmt(item.balance)})`,
        }),
      });
      const payload = await res.json().catch(() => null);
      if (!res.ok) throw new Error(payload?.message ?? "تعذّر قيد تسوية الجرد.");
      setCountedMap((prev) => {
        const next = { ...prev };
        delete next[item.id];
        return next;
      });
      setMessage(`تم قيد تسوية الجرد لمادة «${item.name}» بفرق (${delta > 0 ? `+${fmt(delta)}` : fmt(delta)} ${item.unit}).`);
      await load();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "تعذّر قيد تسوية الجرد.");
    } finally {
      setStocktakeBusyId(null);
    }
  };

  const nearestExpiry = (id: number): string | null => {
    const expiries = alerts.expired
      .filter((a) => a.itemId === id)
      .map((a) => a.expiryDate)
      .concat(alerts.soon.filter((a) => a.itemId === id).map((a) => a.expiryDate));
    return expiries.length ? expiries.sort()[0] : null;
  };

  const filteredItems = useMemo(() => {
    return items.filter((item) => {
      const matchCat = activeCategory === "all" || item.category === activeCategory;
      const status = stockStatus(item.balance, item.minLevel);
      const matchStatus = statusFilter === "all" || status === statusFilter;
      const matchLifecycle =
        lifecycleFilter === "all" || (lifecycleFilter === "active" ? item.isActive : !item.isActive);
      const matchSearch =
        !search.trim() ||
        item.name.toLowerCase().includes(search.toLowerCase().trim()) ||
        itemCategoryLabel(item.category).toLowerCase().includes(search.toLowerCase().trim()) ||
        (item.note ?? "").toLowerCase().includes(search.toLowerCase().trim());
      return matchCat && matchStatus && matchLifecycle && matchSearch;
    });
  }, [items, activeCategory, statusFilter, lifecycleFilter, search]);

  const reorderQueue = useMemo(() => {
    return items
      .filter((item) => item.isActive && stockStatus(item.balance, item.minLevel) !== "ok")
      .sort((a, b) => {
        const sa = stockStatus(a.balance, a.minLevel);
        const sb = stockStatus(b.balance, b.minLevel);
        if (sa !== sb) return sa === "out" ? -1 : 1;
        return a.balance - a.minLevel - (b.balance - b.minLevel);
      });
  }, [items]);

  const healthSummary = useMemo(
    () => calculateInventoryHealth(items, alerts.expired.length, alerts.soon.length),
    [items, alerts],
  );

  const filteredSuppliers = useMemo(() => {
    const q = supplierSearch.trim().toLowerCase();
    if (!q) return suppliers;
    return suppliers.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        (s.phone ?? "").toLowerCase().includes(q) ||
        (s.note ?? "").toLowerCase().includes(q),
    );
  }, [suppliers, supplierSearch]);

  const stocktakeRows = useMemo(() => {
    const q = stocktakeFilter.trim().toLowerCase();
    return items.filter(
      (item) =>
        item.isActive &&
        (!q ||
          item.name.toLowerCase().includes(q) ||
          itemCategoryLabel(item.category).toLowerCase().includes(q)),
    );
  }, [items, stocktakeFilter]);

  const exportStockCsv = () => {
    downloadCsvFile(
      `inventory-stock-${today}.csv`,
      ["رقم البند", "المادة", "التصنيف", "الرصيد الفعلي", "الوحدة", "حد الطلب", "الحالة", "أقرب صلاحية", "الفعالية"],
      filteredItems.map((item) => {
        const st = stockStatus(item.balance, item.minLevel);
        return [
          item.id,
          item.name,
          itemCategoryLabel(item.category),
          fmt(item.balance),
          item.unit,
          fmt(item.minLevel),
          STOCK_STATUS_LABEL[st],
          nearestExpiry(item.id) ?? "",
          item.isActive ? "نشط" : "موقوف",
        ];
      }),
    );
  };

  const exportReorderCsv = () => {
    downloadCsvFile(
      `inventory-reorder-${today}.csv`,
      ["رقم البند", "المادة", "التصنيف", "الرصيد الحالي", "حد الطلب", "الكمية المقترحة للتوريد", "الوحدة", "الحالة"],
      reorderQueue.map((item) => {
        const suggested = reorderOverrides[item.id] ?? String(suggestedReorderQuantity(item.balance, item.minLevel));
        const st = stockStatus(item.balance, item.minLevel);
        return [
          item.id,
          item.name,
          itemCategoryLabel(item.category),
          fmt(item.balance),
          fmt(item.minLevel),
          suggested,
          item.unit,
          STOCK_STATUS_LABEL[st],
        ];
      }),
    );
  };

  return (
    <div className="mx-auto max-w-7xl px-4 py-6 pb-24">
      <PageHeader
        title="إدارة المخزون والمشتريات السنية"
        subtitle="تتبع الأرصدة المشتقة، دفعات الصلاحية (FEFO)، نواقص التوريد الذكي، الموردين، والجرد الفعلي الموثّق"
        links={[
          { href: "/inventory", label: "المخزون", current: true },
          ...(integrationEnabled
            ? [
                ...(!isCanonical || session?.isOwner === true || canonicalCaps.has("inventory.requests.view")
                  ? [{ href: "/inventory/procurement", label: "طلبات شراء المواد" }]
                  : []),
                ...(isCanonical
                  ? session?.isOwner === true || canonicalCaps.has("inventory.custody.view")
                    ? [{ href: "/inventory/custody", label: "عهد المواد للأطباء" }]
                    : []
                  : ["admin", "doctor"].includes(session?.role ?? "")
                    ? [{ href: "/inventory/custody", label: "عهد المواد للأطباء" }]
                    : []),
                ...(isCanonical && (session?.isOwner === true || canonicalCaps.has("inventory.references.view"))
                  ? [{ href: "/inventory/procurement/setup", label: "تهيئة المواد والمواقع" }]
                  : []),
              ]
            : []),
          ...(isAdmin ? [{ href: "/inventory/review", label: "التقييم والطباعة · English" }] : []),
        ]}
      >
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void load()}
            disabled={loading || busy}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-bold text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap shrink-0 disabled:opacity-50"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            تحديث
          </button>
          {canBill ? (
            <button
              type="button"
              onClick={() => {
                setWorkspaceView("stock");
                setShowAdd((v) => !v);
              }}
              className="inline-flex items-center gap-1.5 rounded-xl bg-navy-800 px-4 py-2 text-xs font-bold text-white transition-colors hover:bg-navy-900 whitespace-nowrap shrink-0"
            >
              {showAdd ? <X className="h-3.5 w-3.5" /> : <PackagePlus className="h-3.5 w-3.5" />}
              {showAdd ? "✕ إغلاق النموذج" : "+ إضافة مادة جديدة للمخزن"}
            </button>
          ) : null}
        </div>
      </PageHeader>

      {message ? (
        <div
          role="status"
          className="mb-4 flex items-center justify-between gap-3 rounded-xl border border-sky-200 bg-sky-50 px-4 py-2.5 text-xs font-bold text-sky-900"
        >
          <span>{message}</span>
          <button
            type="button"
            onClick={() => setMessage(null)}
            className="text-sky-700 hover:text-sky-950 whitespace-nowrap shrink-0"
          >
            إغلاق
          </button>
        </div>
      ) : null}
      {error ? (
        <div role="alert" className="mb-4 rounded-xl border border-red-200 bg-red-50 px-4 py-2.5 text-xs font-bold text-red-700">
          {error}
        </div>
      ) : null}

      {/* شريط التنقل بين مساحات المخزون والمشتريات */}
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-slate-100/80 p-1.5 print:hidden">
        <div role="tablist" aria-label="أقسام المخزون والمشتريات" className="flex flex-wrap items-center gap-1">
          <button
            type="button"
            role="tab"
            aria-selected={workspaceView === "stock"}
            onClick={() => setWorkspaceView("stock")}
            className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-bold transition-colors whitespace-nowrap shrink-0 ${
              workspaceView === "stock"
                ? "bg-white text-navy-900 shadow-xs"
                : "text-slate-600 hover:text-navy-900"
            }`}
          >
            <Boxes className="h-3.5 w-3.5" />
            <span>الأرصدة والدفعات ({items.length})</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={workspaceView === "reorder"}
            onClick={() => setWorkspaceView("reorder")}
            className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-bold transition-colors whitespace-nowrap shrink-0 ${
              workspaceView === "reorder"
                ? "bg-white text-navy-900 shadow-xs"
                : "text-slate-600 hover:text-navy-900"
            }`}
          >
            <AlertTriangle className="h-3.5 w-3.5" />
            <span>نواقص التوريد والشراء ({reorderQueue.length})</span>
          </button>
          {canBill ? (
            <button
              type="button"
              role="tab"
              aria-selected={workspaceView === "suppliers"}
              onClick={() => setWorkspaceView("suppliers")}
              className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-bold transition-colors whitespace-nowrap shrink-0 ${
                workspaceView === "suppliers"
                  ? "bg-white text-navy-900 shadow-xs"
                  : "text-slate-600 hover:text-navy-900"
              }`}
            >
              <Truck className="h-3.5 w-3.5" />
              <span>الموردون والمستحقات ({suppliers.length})</span>
            </button>
          ) : null}
          {canBill ? (
            <button
              type="button"
              role="tab"
              aria-selected={workspaceView === "stocktake"}
              onClick={() => setWorkspaceView("stocktake")}
              className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-bold transition-colors whitespace-nowrap shrink-0 ${
                workspaceView === "stocktake"
                  ? "bg-white text-navy-900 shadow-xs"
                  : "text-slate-600 hover:text-navy-900"
              }`}
            >
              <ClipboardCheck className="h-3.5 w-3.5" />
              <span>الجرد الفعلي والمطابقة</span>
            </button>
          ) : null}
        </div>

        <div className="flex items-center gap-2 px-2 text-xs text-slate-600">
          <span>سلامة الوفرة والصلاحية:</span>
          <span className="font-mono font-bold tabular-nums text-navy-900">
            {loading || error ? "—" : `${healthSummary.healthScore}%`}
          </span>
        </div>
      </div>

      {/* قيمة المخزون للمدير */}
      {isAdmin && workspaceView === "stock" ? (
        <div className="mb-5 rounded-xl border border-slate-200 bg-white p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-extrabold text-navy-900">التقييم المالي للمخزون الحالي</h3>
              <p className="text-xs text-slate-500">
                قيمة مشتقّة بالمتوسّط المرجّح من أثمان الشراء المسجَّلة مع حركات الاستلام
                {valuePanel ? ` · ${valuePanel.items.length} بندًا` : ""}
              </p>
            </div>
            {valuePanel ? (
              <div className="text-left">
                <p className="font-mono text-xl font-black tabular-nums text-emerald-700">
                  {valuePanel.totalMinor === null ? "التقييم غير مكتمل" : formatMoney(valuePanel.totalMinor, base)}
                </p>
                {valuePanel.totalMinor === null ? (
                  <p className="text-xs text-slate-600 tabular-nums">
                    القيمة المعلومة فقط: {formatMoney(valuePanel.knownTotalMinor, base)} · {valuePanel.estimated} بند تقديري
                  </p>
                ) : null}
                {valuePanel.withoutCost > 0 ? (
                  <p className="text-xs font-semibold text-amber-700 tabular-nums">
                    {valuePanel.withoutCost} بندًا بلا ثمن مسجَّل
                  </p>
                ) : null}
              </div>
            ) : (
              <button
                type="button"
                onClick={() => void loadValue()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-700 px-4 py-2 text-xs font-bold text-white transition-colors hover:bg-emerald-800 whitespace-nowrap shrink-0"
              >
                <Calculator className="h-3.5 w-3.5" />
                احسب قيمة المخزون
              </button>
            )}
          </div>
          {valuePanel && valuePanel.items.length > 0 ? (
            <details className="mt-3 border-t border-slate-100 pt-2.5">
              <summary className="cursor-pointer text-xs font-bold text-navy-800">
                البنود الأعلى قيمة في المستودع
              </summary>
              <ul className="mt-2 divide-y divide-slate-100">
                {valuePanel.items.slice(0, 10).map((item) => (
                  <li key={item.id} className="flex items-center justify-between gap-2 py-1.5 text-xs">
                    <span className="font-semibold text-slate-800">{item.name}</span>
                    <span className="flex items-center gap-3 tabular-nums">
                      <span className="text-slate-500">{fmt(item.qty)} وحدة</span>
                      <span className="font-mono font-bold text-navy-900">
                        {item.valueMinor === null ? "تكلفة مجهولة" : formatMoney(item.valueMinor, base)}
                        {item.costStatus === "estimated" ? " · تقديرية" : ""}
                      </span>
                      {item.unitCostMinor == null ? (
                        <span className="text-amber-700 font-semibold">بلا ثمن</span>
                      ) : null}
                    </span>
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </div>
      ) : null}

      {/* مؤشرات الأداء السريعة والتصفية المباشرة */}
      <div className="mb-5 grid grid-cols-2 gap-3 sm:grid-cols-4 print:hidden">
        <button
          type="button"
          onClick={() => {
            setWorkspaceView("stock");
            setStatusFilter("all");
          }}
          className="rounded-xl border border-slate-200 bg-white p-3.5 text-right transition-colors hover:border-navy-300"
        >
          <p className="text-xs text-slate-500">إجمالي المواد المسجلة</p>
          <p className="mt-1 font-mono text-2xl font-extrabold tabular-nums text-navy-900">
            {loading || error ? "—" : healthSummary.totalItems}
          </p>
        </button>
        <button
          type="button"
          onClick={() => {
            setWorkspaceView("stock");
            setStatusFilter("out");
          }}
          className="rounded-xl border border-slate-200 bg-white p-3.5 text-right transition-colors hover:border-red-300"
        >
          <p className="text-xs text-slate-500">مواد نافدة (صفر)</p>
          <p
            className={`mt-1 font-mono text-2xl font-extrabold tabular-nums ${
              !loading && !error && healthSummary.outOfStockCount > 0 ? "text-red-700" : "text-navy-900"
            }`}
          >
            {loading || error ? "—" : healthSummary.outOfStockCount}
          </p>
        </button>
        <button
          type="button"
          onClick={() => {
            setWorkspaceView("reorder");
          }}
          className="rounded-xl border border-slate-200 bg-white p-3.5 text-right transition-colors hover:border-amber-300"
        >
          <p className="text-xs text-slate-500">وصل حد الطلب</p>
          <p
            className={`mt-1 font-mono text-2xl font-extrabold tabular-nums ${
              !loading && !error && healthSummary.lowStockCount > 0 ? "text-amber-700" : "text-navy-900"
            }`}
          >
            {loading || error ? "—" : healthSummary.lowStockCount}
          </p>
        </button>
        <button
          type="button"
          onClick={() => {
            setWorkspaceView("stock");
            if (alerts.expired[0]) void openDetail(alerts.expired[0].itemId);
          }}
          className="rounded-xl border border-slate-200 bg-white p-3.5 text-right transition-colors hover:border-red-300"
        >
          <p className="text-xs text-slate-500">دفعات منتهية الصلاحية</p>
          <p
            className={`mt-1 font-mono text-2xl font-extrabold tabular-nums ${
              !loading && !error && healthSummary.expiredCount > 0 ? "text-red-700" : "text-navy-900"
            }`}
          >
            {loading || error ? "—" : healthSummary.expiredCount}
          </p>
        </button>
      </div>

      {/* نموذج إضافة بند جديد */}
      {showAdd && workspaceView === "stock" ? (
        <form onSubmit={addItem} className="mb-5 rounded-xl border border-slate-200 bg-white p-5">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
            <h3 className="text-sm font-extrabold text-navy-900">+ إضافة مادة / مستهلك جديد للمخزن</h3>
            <div className="flex items-center gap-2">
              <span className="text-xs font-semibold text-slate-500">قالب جاهز:</span>
              <select
                onChange={(e) => {
                  const val = e.target.value;
                  if (!val) return;
                  const preset = DENTAL_SUPPLY_PRESETS.find((p) => p.name === val);
                  if (preset) {
                    setName(preset.name);
                    setCategory(preset.category);
                    setUnit(preset.unit);
                    setMinLevel(String(preset.minLevel));
                    setNewItemNote(preset.description);
                  }
                }}
                className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-semibold text-navy-900 outline-none"
              >
                <option value="">اختر من المستهلكات السنية الشائعة</option>
                {DENTAL_SUPPLY_PRESETS.map((p) => (
                  <option key={p.name} value={p.name}>
                    {p.name} ({p.unit})
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div className="grid gap-3 sm:grid-cols-2 md:grid-cols-3">
            <label className="text-xs">
              <span className="mb-1 block font-bold text-slate-700">اسم المادة أو البند *</span>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
                className="w-full rounded-xl border border-slate-200 px-3 py-2 text-xs outline-none focus:border-navy-800"
                placeholder="مثال: حشوة كمبوزيت A2"
              />
            </label>
            <label className="text-xs">
              <span className="mb-1 block font-bold text-slate-700">التصنيف *</span>
              <select
                value={category}
                onChange={(e) => setCategory(e.target.value)}
                className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs outline-none focus:border-navy-800"
              >
                {CATEGORIES.filter((c) => c.key !== "all").map((c) => (
                  <option key={c.key} value={c.key}>
                    {c.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-xs">
              <span className="mb-1 block font-bold text-slate-700">وحدة القياس</span>
              <input
                value={unit}
                onChange={(e) => setUnit(e.target.value)}
                className="w-full rounded-xl border border-slate-200 px-3 py-2 text-xs outline-none focus:border-navy-800"
                placeholder="علبة / سرنجة / كيس / طقم"
              />
            </label>
            <label className="text-xs">
              <span className="mb-1 block font-bold text-slate-700">حد الطلب (تنبيه عند الوصول له)</span>
              <input
                value={minLevel}
                onChange={(e) => setMinLevel(e.target.value)}
                inputMode="decimal"
                className="w-full rounded-xl border border-slate-200 px-3 py-2 text-xs tabular-nums outline-none focus:border-navy-800"
                placeholder="3"
              />
            </label>
            <label className="text-xs">
              <span className="mb-1 block font-bold text-slate-700">الكمية الافتتاحية الحالية</span>
              <input
                value={initialQty}
                onChange={(e) => setInitialQty(e.target.value)}
                inputMode="decimal"
                className="w-full rounded-xl border border-slate-200 px-3 py-2 text-xs tabular-nums outline-none focus:border-navy-800"
                placeholder="0"
              />
            </label>
            <label className="text-xs">
              <span className="mb-1 block font-bold text-slate-700">تاريخ الصلاحية الافتتاحي</span>
              <input
                type="date"
                value={initialExpiry}
                onChange={(e) => setInitialExpiry(e.target.value)}
                className="w-full rounded-xl border border-slate-200 px-3 py-2 text-xs tabular-nums outline-none focus:border-navy-800"
              />
            </label>
            <label className="text-xs sm:col-span-2 md:col-span-3">
              <span className="mb-1 block font-bold text-slate-700">مواصفة التخزين أو ملاحظة المادة (اختياري)</span>
              <input
                value={newItemNote}
                onChange={(e) => setNewItemNote(e.target.value)}
                maxLength={300}
                className="w-full rounded-xl border border-slate-200 px-3 py-2 text-xs outline-none focus:border-navy-800"
                placeholder="مثال: يحفظ في درجة حرارة باردة بعيدًا عن الضوء المباشر"
              />
            </label>
          </div>
          <div className="mt-4 flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowAdd(false)}
              className="rounded-xl border border-slate-200 px-4 py-2 text-xs font-bold text-slate-600 whitespace-nowrap shrink-0"
            >
              إلغاء
            </button>
            <button
              type="submit"
              disabled={busy || !name.trim()}
              className="rounded-xl bg-navy-800 px-5 py-2 text-xs font-bold text-white transition-opacity hover:opacity-90 disabled:opacity-40 whitespace-nowrap shrink-0"
            >
              حفظ البند في المخزن
            </button>
          </div>
        </form>
      ) : null}

      {/* ═══════════════════════ التبويب ١: الأرصدة والدفعات ═══════════════════════ */}
      {workspaceView === "stock" ? (
        <>
          {/* التنبيهات الفورية */}
          {alerts.expired.length > 0 || alerts.soon.length > 0 || alerts.lowItems.length > 0 ? (
            <section className="mb-5 grid gap-3 md:grid-cols-3">
              {alerts.expired.length > 0 ? (
                <div className="rounded-xl border border-red-200 bg-red-50/70 p-3.5 text-xs">
                  <p className="font-extrabold text-red-800">
                    دفعات منتهية الصلاحية ({alerts.expired.length})
                  </p>
                  <ul className="mt-2 space-y-1.5 text-red-800">
                    {alerts.expired.slice(0, 4).map((a) => (
                      <li key={a.batchId} className="flex items-center justify-between gap-2">
                        <button
                          type="button"
                          onClick={() => void openDetail(a.itemId)}
                          className="font-bold hover:underline text-right truncate"
                        >
                          {a.itemName}
                        </button>
                        <span className="font-mono tabular-nums text-[11px] shrink-0">
                          {a.expiryDate} · متبقي {fmt(a.remaining)}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {alerts.soon.length > 0 ? (
                <div className="rounded-xl border border-amber-200 bg-amber-50/70 p-3.5 text-xs">
                  <p className="font-extrabold text-amber-900">
                    تقارب الانتهاء خلال {EXPIRY_SOON_DAYS} يوم ({alerts.soon.length})
                  </p>
                  <ul className="mt-2 space-y-1.5 text-amber-900">
                    {alerts.soon.slice(0, 4).map((a) => (
                      <li key={a.batchId} className="flex items-center justify-between gap-2">
                        <button
                          type="button"
                          onClick={() => void openDetail(a.itemId)}
                          className="font-bold hover:underline text-right truncate"
                        >
                          {a.itemName}
                        </button>
                        <span className="font-mono tabular-nums text-[11px] shrink-0">
                          {a.expiryDate} · متبقي {fmt(a.remaining)}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {alerts.lowItems.length > 0 ? (
                <div className="rounded-xl border border-sky-200 bg-sky-50/70 p-3.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <p className="font-extrabold text-sky-900">تحت حد الطلب ({alerts.lowItems.length})</p>
                    <button
                      type="button"
                      onClick={() => setWorkspaceView("reorder")}
                      className="font-bold text-sky-800 underline whitespace-nowrap shrink-0"
                    >
                      فتح خطة التوريد
                    </button>
                  </div>
                  <ul className="mt-2 space-y-1.5 text-sky-900">
                    {alerts.lowItems.slice(0, 4).map((i) => (
                      <li key={i.id} className="flex items-center justify-between gap-2">
                        <button
                          type="button"
                          onClick={() => void openDetail(i.id, { kind: "in" })}
                          className="font-bold hover:underline text-right truncate"
                        >
                          {i.name}
                        </button>
                        <span className="font-mono tabular-nums text-[11px] shrink-0">
                          الرصيد {fmt(i.balance)} / الحد {fmt(i.minLevel)}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </section>
          ) : null}

          {/* شريط الفلترة والبحث والتصنيفات */}
          <div className="mb-4 space-y-2.5">
            <div className="flex flex-wrap items-center gap-1.5 overflow-x-auto pb-1">
              {CATEGORIES.map((cat) => {
                const count =
                  cat.key === "all" ? items.length : items.filter((i) => i.category === cat.key).length;
                const isSelected = activeCategory === cat.key;
                return (
                  <button
                    key={cat.key}
                    type="button"
                    onClick={() => setActiveCategory(cat.key)}
                    className={`rounded-lg px-3 py-1.5 text-xs font-bold transition-colors whitespace-nowrap shrink-0 ${
                      isSelected
                        ? "bg-navy-800 text-white"
                        : "border border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
                    }`}
                  >
                    {cat.label} ({count})
                  </button>
                );
              })}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <select
                  value={statusFilter}
                  onChange={(e) => setStatusFilter(e.target.value as "all" | StockStatus)}
                  aria-label="تصفية حالة التوفر"
                  className="rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-bold text-slate-700 outline-none"
                >
                  <option value="all">كل حالات التوفر ({items.length})</option>
                  <option value="ok">متوفر</option>
                  <option value="low">وصل حد الطلب</option>
                  <option value="out">منتهي (نفد)</option>
                </select>

                <select
                  value={lifecycleFilter}
                  onChange={(e) => setLifecycleFilter(e.target.value as "all" | "active" | "inactive")}
                  aria-label="تصفية فعالية البنود"
                  className="rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-bold text-slate-700 outline-none"
                >
                  <option value="all">النشطة والموقوفة</option>
                  <option value="active">النشطة فقط</option>
                  <option value="inactive">الموقوفة فقط</option>
                </select>

                <div className="relative">
                  <Search className="pointer-events-none absolute right-3 top-2.5 h-3.5 w-3.5 text-slate-400" />
                  <input
                    type="search"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="بحث بالاسم أو التصنيف أو الملاحظة…"
                    className="w-full sm:w-64 rounded-xl border border-slate-200 bg-white py-1.5 pr-8 pl-3 text-xs outline-none focus:border-navy-800"
                  />
                </div>
              </div>

              <button
                type="button"
                onClick={exportStockCsv}
                disabled={filteredItems.length === 0}
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-40 whitespace-nowrap shrink-0"
              >
                <Download className="h-3.5 w-3.5" />
                تصدير CSV
              </button>
            </div>
          </div>

          {/* جدول بنود المخزون */}
          <section className="overflow-hidden rounded-xl border border-slate-200 bg-white">
            {loading ? (
              <p className="p-8 text-center text-xs text-slate-400">جارٍ التحميل…</p>
            ) : error ? (
              <div role="alert" className="p-8 text-center text-xs text-red-700 space-y-3">
                <p className="font-bold">
                  تعذّر تحميل بيانات المخزون من قاعدة البيانات — لا يُعتبر الرصيد صفرًا أو المخزن فارغًا.
                </p>
                <button
                  type="button"
                  onClick={() => void load()}
                  className="rounded-xl border border-red-200 bg-red-50 px-4 py-1.5 text-xs font-bold text-red-800 hover:bg-red-100"
                >
                  إعادة المحاولة
                </button>
              </div>
            ) : items.length === 0 ? (
              <div className="p-10 text-center space-y-2">
                <p className="text-sm font-bold text-slate-600">لا توجد مواد مسجلة بالمخزن بعد.</p>
                {canBill ? (
                  <button
                    type="button"
                    onClick={() => setShowAdd(true)}
                    className="rounded-xl bg-navy-800 px-4 py-2 text-xs font-bold text-white"
                  >
                    + إضافة أول مادة للمخزن
                  </button>
                ) : null}
              </div>
            ) : filteredItems.length === 0 ? (
              <p className="p-8 text-center text-xs text-slate-400">
                لا توجد نتائج مطابقة للبحث أو التصنيف المحدد.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-right text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50 font-bold text-slate-600">
                      <th className="px-4 py-3">المادة / البند</th>
                      <th className="px-4 py-3">التصنيف</th>
                      <th className="px-4 py-3">الرصيد الفعلي</th>
                      <th className="px-4 py-3">حد الطلب</th>
                      <th className="px-4 py-3">الحالة</th>
                      <th className="px-4 py-3">أقرب صلاحية</th>
                      <th className="px-4 py-3 text-center">إجراء</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {filteredItems.map((item) => {
                      const nearExp = nearestExpiry(item.id);
                      const expiryClass = nearExp ? expiryState(nearExp, today) : null;
                      const currentStatus = stockStatus(item.balance, item.minLevel);
                      const isSelected = detail?.item.id === item.id;

                      return (
                        <tr
                          key={item.id}
                          onClick={() => void openDetail(item.id)}
                          className={`cursor-pointer transition-colors hover:bg-slate-50 ${
                            isSelected ? "bg-sky-50/70" : item.isActive ? "" : "opacity-55"
                          }`}
                        >
                          <td className="px-4 py-3">
                            <div className="font-bold text-navy-900">
                              {item.name}
                              {!item.isActive ? (
                                <span className="mr-2 text-[11px] font-normal text-slate-500">· موقوف</span>
                              ) : null}
                            </div>
                            {item.note ? (
                              <p className="mt-0.5 text-[11px] text-slate-400 truncate max-w-xs">{item.note}</p>
                            ) : null}
                          </td>
                          <td className="px-4 py-3 text-slate-600">{itemCategoryLabel(item.category)}</td>
                          <td className="px-4 py-3 font-mono font-extrabold tabular-nums text-navy-900">
                            {fmt(item.balance)}{" "}
                            <span className="font-sans text-[11px] font-normal text-slate-500">{item.unit}</span>
                          </td>
                          <td className="px-4 py-3 font-mono tabular-nums text-slate-600">{fmt(item.minLevel)}</td>
                          <td className="px-4 py-3">
                            <span className={`text-xs ${STATUS_TEXT_CLASS[currentStatus]}`}>
                              {STOCK_STATUS_LABEL[currentStatus]}
                            </span>
                          </td>
                          <td
                            className={`px-4 py-3 font-mono tabular-nums ${
                              expiryClass === "expired"
                                ? "font-bold text-red-700"
                                : expiryClass === "soon"
                                  ? "font-bold text-amber-700"
                                  : "text-slate-600"
                            }`}
                          >
                            {nearExp ?? "—"}
                          </td>
                          <td className="px-4 py-3 text-center">
                            <div className="flex items-center justify-center gap-1.5">
                              <button
                                type="button"
                                className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-bold text-navy-800 hover:bg-slate-50 whitespace-nowrap shrink-0"
                              >
                                سجل الحركات
                              </button>
                              <OwnerRecordActionMenu
                                entityKind="inventory_item"
                                entityId={item.id}
                                entityLabel={item.name}
                              />
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* لوحة تفاصيل البند المفتوح، دفعات FEFO، تعديل الوصف، وتسجيل الحركات */}
          {detail ? (
            <section className="mt-5 rounded-xl border border-navy-800 bg-white p-5">
              <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-100 pb-4">
                <div>
                  <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
                    <span>{itemCategoryLabel(detail.item.category)}</span>
                    <span aria-hidden="true">·</span>
                    <span>الوحدة: {detail.item.unit}</span>
                    <span aria-hidden="true">·</span>
                    <span>{detail.item.isActive ? "نشط للتوريد والصرف" : "موقوف عن التوريد"}</span>
                  </div>
                  <h3 className="mt-1 text-base font-extrabold text-navy-900">{detail.item.name}</h3>
                  <p className="mt-1 text-xs text-slate-600">
                    الرصيد المشتق الحالي:{" "}
                    <span className="font-mono font-extrabold tabular-nums text-navy-900">
                      {fmt(detail.item.balance)} {detail.item.unit}
                    </span>
                    {detail.item.minLevel > 0 ? (
                      <span className="tabular-nums"> · حد الطلب: {fmt(detail.item.minLevel)}</span>
                    ) : null}
                    {detail.item.note ? <span> · {detail.item.note}</span> : null}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {canBill ? (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          setEditingMeta((v) => !v);
                          setEditMetaError(null);
                        }}
                        disabled={busy}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
                      >
                        <Edit3 className="h-3.5 w-3.5" />
                        {editingMeta ? "إلغاء التعديل" : "تعديل بيانات المادة"}
                      </button>
                      <button
                        type="button"
                        onClick={() => void toggleItemActive()}
                        disabled={busy}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
                      >
                        {detail.item.isActive ? (
                          <>
                            <Archive className="h-3.5 w-3.5" />
                            إيقاف المادة
                          </>
                        ) : (
                          <>
                            <RotateCcw className="h-3.5 w-3.5" />
                            إعادة تفعيل
                          </>
                        )}
                      </button>
                      <OwnerRecordActionMenu
                        entityKind="inventory_item"
                        entityId={detail.item.id}
                        entityLabel={detail.item.name}
                        triggerLabel="إجراء المالك"
                        onTriggerAlternative={detail.item.isActive ? () => void toggleItemActive() : undefined}
                      />
                    </>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => setDetail(null)}
                    className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-bold text-slate-500 hover:bg-slate-50 whitespace-nowrap shrink-0"
                  >
                    ✕ إغلاق
                  </button>
                </div>
              </div>

              {/* نموذج تعديل البيانات الوصفية للبند */}
              {editingMeta && canBill ? (
                <form
                  onSubmit={saveItemMetadata}
                  className="mt-4 rounded-xl border border-slate-200 bg-slate-50 p-4 space-y-3"
                >
                  <h4 className="text-xs font-extrabold text-navy-900">
                    تحديث البيانات الوصفية للمادة (الرصيد لا يُعدّل إلا بحركة موثّقة)
                  </h4>
                  {editMetaError ? (
                    <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs font-bold text-red-700">
                      {editMetaError}
                    </p>
                  ) : null}
                  <div className="grid gap-3 sm:grid-cols-2 md:grid-cols-4">
                    <label className="text-xs">
                      <span className="mb-1 block font-bold text-slate-700">اسم المادة *</span>
                      <input
                        value={editName}
                        onChange={(e) => setEditName(e.target.value)}
                        required
                        className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs"
                      />
                    </label>
                    <label className="text-xs">
                      <span className="mb-1 block font-bold text-slate-700">التصنيف</span>
                      <select
                        value={editCategory}
                        onChange={(e) => setEditCategory(e.target.value)}
                        className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs"
                      >
                        {CATEGORIES.filter((c) => c.key !== "all").map((c) => (
                          <option key={c.key} value={c.key}>
                            {c.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="text-xs">
                      <span className="mb-1 block font-bold text-slate-700">وحدة القياس</span>
                      <input
                        value={editUnit}
                        onChange={(e) => setEditUnit(e.target.value)}
                        className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs"
                      />
                    </label>
                    <label className="text-xs">
                      <span className="mb-1 block font-bold text-slate-700">حد الطلب</span>
                      <input
                        value={editMinLevel}
                        onChange={(e) => setEditMinLevel(e.target.value)}
                        inputMode="decimal"
                        className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs tabular-nums"
                      />
                    </label>
                    <label className="text-xs sm:col-span-2 md:col-span-4">
                      <span className="mb-1 block font-bold text-slate-700">ملاحظة التخزين أو الوصف</span>
                      <input
                        value={editNote}
                        onChange={(e) => setEditNote(e.target.value)}
                        maxLength={300}
                        className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs"
                      />
                    </label>
                  </div>
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setEditingMeta(false)}
                      className="rounded-lg border border-slate-200 bg-white px-3.5 py-1.5 text-xs font-bold text-slate-600"
                    >
                      إلغاء
                    </button>
                    <button
                      type="submit"
                      disabled={busy || !editName.trim()}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-navy-800 px-4 py-1.5 text-xs font-bold text-white disabled:opacity-40"
                    >
                      <Check className="h-3.5 w-3.5" />
                      حفظ التعديلات
                    </button>
                  </div>
                </form>
              ) : null}

              <div className="mt-4 grid gap-6 lg:grid-cols-2">
                {/* نموذج تسجيل حركة جديدة */}
                <form
                  onSubmit={addMovement}
                  className="space-y-3 rounded-xl border border-slate-200 bg-slate-50 p-4"
                >
                  <h4 className="text-xs font-extrabold text-navy-900">تسجيل حركة جديدة على البند</h4>
                  {purchase.attempt ? (
                    <div
                      role="status"
                      data-testid="purchase-recovery"
                      className="space-y-2 rounded-xl border border-amber-300 bg-amber-50 p-3 text-xs"
                    >
                      <p>
                        {purchase.attempt.phase === "sending"
                          ? "جارٍ إرسال طلب الشراء المحفوظ…"
                          : PURCHASE_UNCERTAIN}
                      </p>
                      <p>
                        مرجع الطلب: <bdi>{purchase.attempt.command.key}</bdi>
                      </p>
                      <button
                        type="button"
                        onClick={() => void submitPurchase()}
                        disabled={busy || !purchase.ready || purchase.attempt.phase === "sending"}
                        className="rounded-lg bg-navy-800 px-3 py-2 font-bold text-white disabled:opacity-40"
                      >
                        إعادة محاولة الشراء المحفوظ
                      </button>
                    </div>
                  ) : null}
                  {purchase.error ? (
                    <div role="alert" className="text-xs text-red-700">
                      <p>{purchase.error}</p>
                      <button type="button" onClick={() => void purchase.refresh()} className="underline">
                        إعادة فحص الحفظ الآمن
                      </button>
                    </div>
                  ) : null}

                  <fieldset disabled={movementLocked} className="space-y-3">
                    <div className="grid grid-cols-3 gap-1.5">
                      {(["out", "in", "adjust"] as const).map((k) => (
                        <button
                          key={k}
                          type="button"
                          onClick={() => setKind(k)}
                          className={`rounded-lg py-2 px-2 text-xs font-bold transition-colors whitespace-nowrap truncate ${
                            movementKind === k
                              ? "bg-navy-800 text-white"
                              : "border border-slate-200 bg-white text-slate-600 hover:bg-slate-100"
                          }`}
                        >
                          {MOVEMENT_LABEL[k]}
                        </button>
                      ))}
                    </div>

                    <div className="grid gap-2.5 sm:grid-cols-2">
                      <label className="text-xs">
                        <span className="mb-1 block font-bold text-slate-700">
                          الكمية ({detail.item.unit}) *
                        </span>
                        <input
                          type="number"
                          min={movementKind === "adjust" ? undefined : "0.001"}
                          step="any"
                          value={savedText("qty", qty)}
                          onChange={(e) => setQty(e.target.value)}
                          required
                          placeholder={movementKind === "adjust" ? "مثال: -2 للنقص أو 2 للزيادة" : ""}
                          className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs tabular-nums"
                        />
                      </label>

                      {movementKind === "in" ? (
                        <>
                          <label className="text-xs">
                            <span className="mb-1 block font-bold text-slate-700">تاريخ الصلاحية</span>
                            <input
                              type="date"
                              value={savedText("expiryDate", expiry)}
                              onChange={(e) => setExpiry(e.target.value)}
                              className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs tabular-nums"
                            />
                          </label>
                          <label className="text-xs">
                            <span className="mb-1 block font-bold text-slate-700">
                              ثمن الوحدة للشراء {isAdmin ? "" : "(اختياري)"}
                            </span>
                            <input
                              value={savedText("unitCost", unitCost)}
                              onChange={(e) => setUnitCost(e.target.value)}
                              inputMode="decimal"
                              dir="ltr"
                              placeholder="مثال: 2500"
                              className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs tabular-nums"
                            />
                            <span className="mt-1 block text-[10px] text-slate-400">
                              بالعملة الأساسية ({base}) لحظة الشراء — يُشتق منه المتوسط المرجح للقيمة.
                            </span>
                          </label>
                          {canBill ? (
                            <>
                              <label className="text-xs">
                                <span className="mb-1 block font-bold text-slate-700">المورّد (اختياري)</span>
                                <select
                                  value={savedText("supplierPartyId", supplierId)}
                                  onChange={(e) => setSupplierId(e.target.value)}
                                  aria-label="المورّد"
                                  className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs"
                                >
                                  <option value="">بلا فاتورة مورّد</option>
                                  {suppliers
                                    .filter((s) => s.isActive)
                                    .map((s) => (
                                      <option key={s.id} value={s.id}>
                                        {s.name}
                                      </option>
                                    ))}
                                </select>
                                {suppliersError ? (
                                  <span role="alert" className="mt-1 block text-[10px] font-bold text-red-600">
                                    تعذّر تحميل قائمة الموردين؛ أعد المحاولة قبل ربط فاتورة مورد.
                                  </span>
                                ) : null}
                                <span className="mt-1 block text-[10px] text-slate-400">
                                  اختياره يسجّل فاتورته في المستحقات تلقائيًا (الثمن × الكمية).
                                </span>
                              </label>
                              {savedText("supplierPartyId", supplierId) ? (
                                <label className="text-xs">
                                  <span className="mb-1 block font-bold text-slate-700">استحقاق فاتورة المورّد</span>
                                  <input
                                    type="date"
                                    value={savedText("supplierDueDate", supplierDue)}
                                    onChange={(e) => setSupplierDue(e.target.value)}
                                    className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs tabular-nums"
                                  />
                                </label>
                              ) : null}
                            </>
                          ) : null}
                        </>
                      ) : null}

                      <label className="text-xs sm:col-span-2">
                        <span className="mb-1 block font-bold text-slate-700">
                          {movementKind === "adjust" ? "سبب التسوية (إلزامي) *" : "السبب أو الملاحظة"}
                        </span>
                        <input
                          value={savedText("reason", reason)}
                          onChange={(e) => setReason(e.target.value)}
                          required={movementKind === "adjust"}
                          placeholder={
                            movementKind === "out"
                              ? "مثال: استهلاك عيادة أو علاج مريض"
                              : movementKind === "in"
                                ? "مثال: فاتورة شراء رقم #123"
                                : "مثال: نقص بعد الجرد الدوري"
                          }
                          className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs"
                        />
                      </label>
                    </div>

                    <button
                      type="submit"
                      disabled={
                        movementLocked ||
                        !qty ||
                        (movementKind === "in" && !purchase.ready) ||
                        (movementKind === "adjust" && !reason.trim())
                      }
                      className="w-full rounded-xl bg-navy-800 py-2.5 text-xs font-bold text-white transition-opacity hover:opacity-90 disabled:opacity-40"
                    >
                      تأكيد وقيد الحركة
                    </button>
                  </fieldset>
                </form>

                {/* دفعات الصلاحية FEFO وسجل الحركات */}
                <div className="space-y-4">
                  {/* جدول الدفعات المتبقية FEFO */}
                  <div className="rounded-xl border border-slate-200 bg-white p-3.5">
                    <div className="flex items-center justify-between gap-2 border-b border-slate-100 pb-2">
                      <h4 className="flex items-center gap-1.5 text-xs font-extrabold text-navy-900">
                        <Layers className="h-3.5 w-3.5 text-slate-500" />
                        دفعات الصلاحية المتبقية (الصرف بالأقرب انتهاءً FEFO)
                      </h4>
                      {detail.batches.adjustTotal !== 0 ? (
                        <span className="font-mono text-[11px] text-slate-500 tabular-nums">
                          صافي تسويات الجرد: {detail.batches.adjustTotal > 0 ? `+${fmt(detail.batches.adjustTotal)}` : fmt(detail.batches.adjustTotal)}
                        </span>
                      ) : null}
                    </div>
                    {detail.batches.batches.filter((b) => b.remaining > 0).length === 0 ? (
                      <p className="py-3 text-center text-xs text-slate-400">
                        لا توجد دفعات متبقية مسجلة حاليًا لهذه المادة.
                      </p>
                    ) : (
                      <div className="mt-2 max-h-40 overflow-y-auto">
                        <table className="w-full text-right text-xs">
                          <thead>
                            <tr className="text-[11px] text-slate-500 border-b border-slate-100">
                              <th className="py-1.5">دفعة الاستلام</th>
                              <th className="py-1.5">تاريخ الصلاحية</th>
                              <th className="py-1.5">المتبقي / الوارد</th>
                              <th className="py-1.5">حالة الصلاحية</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-50">
                            {detail.batches.batches
                              .filter((b) => b.remaining > 0)
                              .map((b) => {
                                const st = b.expiryDate ? expiryState(b.expiryDate, today) : null;
                                return (
                                  <tr key={b.id}>
                                    <td className="py-1.5 font-mono tabular-nums text-slate-600">#{b.id}</td>
                                    <td className="py-1.5 font-mono tabular-nums text-navy-900">
                                      {b.expiryDate ?? "بلا صلاحية"}
                                    </td>
                                    <td className="py-1.5 font-mono font-bold tabular-nums text-navy-900">
                                      {fmt(b.remaining)} / {fmt(b.inQty)} {detail.item.unit}
                                    </td>
                                    <td className="py-1.5">
                                      {st === "expired" ? (
                                        <span className="font-bold text-red-700">منتهية</span>
                                      ) : st === "soon" ? (
                                        <span className="font-bold text-amber-700">تقارب الانتهاء</span>
                                      ) : b.expiryDate ? (
                                        <span className="text-emerald-700">سارية</span>
                                      ) : (
                                        <span className="text-slate-400">—</span>
                                      )}
                                    </td>
                                  </tr>
                                );
                              })}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>

                  {/* سجل الحركات السابقة */}
                  <div>
                    <h4 className="mb-2 text-xs font-extrabold text-navy-900">
                      سجل الحركات السابقة ({detail.movements.length})
                    </h4>
                    <div className="max-h-60 space-y-2 overflow-y-auto pr-1">
                      {detail.movements.length === 0 ? (
                        <p className="py-4 text-center text-xs text-slate-400">لا توجد حركات مسجلة بعد</p>
                      ) : (
                        detail.movements.map((m) => (
                          <div
                            key={m.id}
                            className="flex items-center justify-between gap-2 rounded-xl border border-slate-200 bg-white p-2.5 text-xs"
                          >
                            <div>
                              <div className="flex items-center gap-2">
                                <span
                                  className={`font-bold ${
                                    m.kind === "in"
                                      ? "text-emerald-700"
                                      : m.kind === "out"
                                        ? "text-amber-700"
                                        : "text-sky-700"
                                  }`}
                                >
                                  {MOVEMENT_LABEL[m.kind]}
                                </span>
                                <span aria-hidden="true" className="text-slate-300">
                                  ·
                                </span>
                                <span className="font-mono font-extrabold tabular-nums text-navy-900">
                                  {m.kind === "out" ? "-" : m.qty >= 0 ? "+" : ""}
                                  {fmt(m.qty)} {detail.item.unit}
                                </span>
                                {m.expiryDate ? (
                                  <span className="font-mono text-[11px] tabular-nums text-slate-500">
                                    · صلاحية {m.expiryDate}
                                  </span>
                                ) : null}
                              </div>
                              {m.reason ? <p className="mt-0.5 text-[11px] text-slate-500">{m.reason}</p> : null}
                            </div>
                            <div className="text-left text-[11px] text-slate-400 shrink-0">
                              <p>{friendlyDateLong(m.createdAt.slice(0, 10))}</p>
                              <p>{m.createdBy}</p>
                            </div>
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                </div>
              </div>
            </section>
          ) : null}
        </>
      ) : null}

      {/* ═══════════════════════ التبويب ٢: نواقص التوريد والشراء الذكي ═══════════════════════ */}
      {workspaceView === "reorder" ? (
        <section className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4">
            <div>
              <h3 className="text-sm font-extrabold text-navy-900">
                قائمة الاحتياج والتوريد التلقائي ({reorderQueue.length} بندًا)
              </h3>
              <p className="mt-0.5 text-xs text-slate-500">
                المواد النشطة التي بلغت أو نزلت عن حد الطلب المعتمد، مرتبةً بالأشدّ نقصًا لتجهيز طلب الشراء أو الاستلام الفوري.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2 print:hidden">
              {integrationEnabled ? (
                <a
                  href="/inventory/procurement"
                  className="inline-flex items-center gap-1.5 rounded-xl bg-navy-800 px-3.5 py-2 text-xs font-bold text-white hover:bg-navy-900 whitespace-nowrap shrink-0"
                >
                  <FileSpreadsheet className="h-3.5 w-3.5" />
                  فتح دورة طلبات الشراء المعتمدة
                </a>
              ) : null}
              <button
                type="button"
                onClick={exportReorderCsv}
                disabled={reorderQueue.length === 0}
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-40 whitespace-nowrap shrink-0"
              >
                <Download className="h-3.5 w-3.5" />
                تصدير كشف النواقص CSV
              </button>
              <button
                type="button"
                onClick={() => window.print()}
                disabled={reorderQueue.length === 0}
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-40 whitespace-nowrap shrink-0"
              >
                <Printer className="h-3.5 w-3.5" />
                طباعة كشف التوريد
              </button>
            </div>
          </div>

          <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
            {reorderQueue.length === 0 ? (
              <div className="p-10 text-center space-y-1">
                <p className="text-sm font-bold text-emerald-800">
                  جميع المواد النشطة فوق حد الطلب المعتمد حاليًا.
                </p>
                <p className="text-xs text-slate-500">
                  عندما ينخفض رصيد أي مادة إلى حد الطلب أو دونه ستظهر هنا تلقائيًا مع الكمية المقترحة للتوريد.
                </p>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-right text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50 font-bold text-slate-600">
                      <th className="px-4 py-3">المادة</th>
                      <th className="px-4 py-3">التصنيف</th>
                      <th className="px-4 py-3">الرصيد الحالي</th>
                      <th className="px-4 py-3">حد الطلب</th>
                      <th className="px-4 py-3">الأولوية</th>
                      <th className="px-4 py-3">الكمية المقترحة للتوريد</th>
                      <th className="px-4 py-3 text-center print:hidden">إجراء التوريد</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {reorderQueue.map((item) => {
                      const st = stockStatus(item.balance, item.minLevel);
                      const defaultSuggested = String(suggestedReorderQuantity(item.balance, item.minLevel));
                      const orderQty = reorderOverrides[item.id] ?? defaultSuggested;
                      return (
                        <tr key={item.id} className="hover:bg-slate-50">
                          <td className="px-4 py-3 font-bold text-navy-900">{item.name}</td>
                          <td className="px-4 py-3 text-slate-600">{itemCategoryLabel(item.category)}</td>
                          <td className="px-4 py-3 font-mono font-bold tabular-nums text-navy-900">
                            {fmt(item.balance)} {item.unit}
                          </td>
                          <td className="px-4 py-3 font-mono tabular-nums text-slate-600">
                            {fmt(item.minLevel)} {item.unit}
                          </td>
                          <td className="px-4 py-3">
                            <span className={STATUS_TEXT_CLASS[st]}>
                              {st === "out" ? "عاجل — رصيد صفري" : "إعادة طلب اعتيادية"}
                            </span>
                          </td>
                          <td className="px-4 py-3">
                            <div className="flex items-center gap-1.5">
                              <input
                                type="number"
                                min="0.001"
                                step="any"
                                value={orderQty}
                                onChange={(e) =>
                                  setReorderOverrides((prev) => ({ ...prev, [item.id]: e.target.value }))
                                }
                                aria-label={`كمية التوريد المقترحة لمادة ${item.name}`}
                                className="w-24 rounded-lg border border-slate-200 px-2.5 py-1 font-mono text-xs tabular-nums"
                              />
                              <span className="text-slate-500">{item.unit}</span>
                            </div>
                          </td>
                          <td className="px-4 py-3 text-center print:hidden">
                            {canBill ? (
                              <button
                                type="button"
                                onClick={() => {
                                  setWorkspaceView("stock");
                                  void openDetail(item.id, { kind: "in", qty: orderQty });
                                }}
                                className="rounded-lg bg-navy-800 px-3 py-1.5 text-xs font-bold text-white hover:bg-navy-900 whitespace-nowrap shrink-0"
                              >
                                استلام وشراء للمخزن
                              </button>
                            ) : (
                              <span className="text-slate-400">للمدير والاستقبال</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>
      ) : null}

      {/* ═══════════════════════ التبويب ٣: الموردون ومستحقات التوريد ═══════════════════════ */}
      {workspaceView === "suppliers" && canBill ? (
        <section className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4">
            <div>
              <h3 className="text-sm font-extrabold text-navy-900">
                دليل مورّدي المواد السنية ومستحقاتهم المالية ({suppliers.length})
              </h3>
              <p className="mt-0.5 text-xs text-slate-500">
                كل عملةٍ معروضة ومقيدة بمعزلٍ تام عن غيرها دون خلط أو جمع عابر للعملات. السداد النقدي يتم عبر شاشة الصندوق والذمم.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <a
                href="/finance"
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-bold text-navy-900 hover:bg-slate-50 whitespace-nowrap shrink-0"
              >
                <Building2 className="h-3.5 w-3.5" />
                الذهاب للصندوق لسداد مورّد
              </a>
              {isAdmin ? (
                <button
                  type="button"
                  onClick={() => setShowAddSupplier((v) => !v)}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-navy-800 px-3.5 py-2 text-xs font-bold text-white hover:bg-navy-900 whitespace-nowrap shrink-0"
                >
                  {showAddSupplier ? "إغلاق النموذج" : "+ إضافة مورّد جديد"}
                </button>
              ) : null}
            </div>
          </div>

          {showAddSupplier && isAdmin ? (
            <form
              onSubmit={handleCreateSupplier}
              className="rounded-xl border border-slate-200 bg-white p-4 space-y-3"
            >
              <h4 className="text-xs font-extrabold text-navy-900">تسجيل مورّد مواد جديد</h4>
              <div className="grid gap-3 sm:grid-cols-3">
                <label className="text-xs">
                  <span className="mb-1 block font-bold text-slate-700">اسم شركة أو مؤسسة التوريد *</span>
                  <input
                    value={newSupplierName}
                    onChange={(e) => setNewSupplierName(e.target.value)}
                    required
                    maxLength={120}
                    placeholder="مثال: مؤسسة الأفق للمستلزمات السنية"
                    className="w-full rounded-lg border border-slate-200 px-3 py-2 text-xs"
                  />
                </label>
                <label className="text-xs">
                  <span className="mb-1 block font-bold text-slate-700">رقم الهاتف / التواصل</span>
                  <input
                    value={newSupplierPhone}
                    onChange={(e) => setNewSupplierPhone(e.target.value)}
                    maxLength={40}
                    dir="ltr"
                    placeholder="777000000"
                    className="w-full rounded-lg border border-slate-200 px-3 py-2 text-xs tabular-nums"
                  />
                </label>
                <label className="text-xs">
                  <span className="mb-1 block font-bold text-slate-700">ملاحظات التعامل والتوريد</span>
                  <input
                    value={newSupplierNote}
                    onChange={(e) => setNewSupplierNote(e.target.value)}
                    maxLength={300}
                    placeholder="مثال: وكيل مواد حشوات وتخدير"
                    className="w-full rounded-lg border border-slate-200 px-3 py-2 text-xs"
                  />
                </label>
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowAddSupplier(false)}
                  className="rounded-lg border border-slate-200 px-3.5 py-1.5 text-xs font-bold text-slate-600"
                >
                  إلغاء
                </button>
                <button
                  type="submit"
                  disabled={busy || !newSupplierName.trim()}
                  className="rounded-lg bg-navy-800 px-4 py-1.5 text-xs font-bold text-white disabled:opacity-40"
                >
                  حفظ المورّد
                </button>
              </div>
            </form>
          ) : null}

          <div className="flex items-center justify-between gap-2">
            <div className="relative w-full sm:w-72">
              <Search className="pointer-events-none absolute right-3 top-2.5 h-3.5 w-3.5 text-slate-400" />
              <input
                type="search"
                value={supplierSearch}
                onChange={(e) => setSupplierSearch(e.target.value)}
                placeholder="بحث باسم المورّد أو الهاتف…"
                className="w-full rounded-xl border border-slate-200 bg-white py-1.5 pr-8 pl-3 text-xs outline-none focus:border-navy-800"
              />
            </div>
            <button
              type="button"
              onClick={() => void Promise.all([loadSuppliers(), loadSupplierBalances()])}
              disabled={supplierBalancesLoading}
              className="rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
            >
              تحديث الأرصدة
            </button>
          </div>

          {supplierBalancesError ? (
            <div role="alert" className="rounded-xl border border-red-200 bg-red-50 px-4 py-2.5 text-xs font-bold text-red-700">
              {supplierBalancesError}
            </div>
          ) : null}

          <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
            {filteredSuppliers.length === 0 ? (
              <p className="p-8 text-center text-xs text-slate-400">لا يوجد موردون مطابقون للبحث الحالي.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-right text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50 font-bold text-slate-600">
                      <th className="px-4 py-3">المورّد</th>
                      <th className="px-4 py-3">الهاتف والملاحظات</th>
                      <th className="px-4 py-3">الحالة</th>
                      {CURRENCIES.map((cur) => (
                        <th key={cur} className="px-4 py-3 font-mono">
                          الرصيد المستحق ({cur})
                        </th>
                      ))}
                      <th className="px-4 py-3 text-center">الإجراءات</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {filteredSuppliers.map((sup) => {
                      const isEditing = editingSupplierId === sup.id;
                      return (
                        <tr key={sup.id} className={!sup.isActive ? "opacity-60" : "hover:bg-slate-50"}>
                          <td className="px-4 py-3 font-bold text-navy-900">
                            {isEditing ? (
                              <input
                                value={editSupplierName}
                                onChange={(e) => setEditSupplierName(e.target.value)}
                                className="w-full rounded border border-slate-300 px-2 py-1 text-xs"
                              />
                            ) : (
                              sup.name
                            )}
                          </td>
                          <td className="px-4 py-3 text-slate-600">
                            {isEditing ? (
                              <div className="flex flex-col gap-1">
                                <input
                                  value={editSupplierPhone}
                                  onChange={(e) => setEditSupplierPhone(e.target.value)}
                                  placeholder="الهاتف"
                                  dir="ltr"
                                  className="rounded border border-slate-300 px-2 py-1 text-xs tabular-nums"
                                />
                                <input
                                  value={editSupplierNote}
                                  onChange={(e) => setEditSupplierNote(e.target.value)}
                                  placeholder="ملاحظة"
                                  className="rounded border border-slate-300 px-2 py-1 text-xs"
                                />
                              </div>
                            ) : (
                              <div>
                                <span className="font-mono tabular-nums">{sup.phone || "—"}</span>
                                {sup.note ? <span className="block text-[11px] text-slate-400">{sup.note}</span> : null}
                              </div>
                            )}
                          </td>
                          <td className="px-4 py-3">
                            <span className={sup.isActive ? "font-semibold text-emerald-700" : "text-slate-500"}>
                              {sup.isActive ? "نشط" : "موقوف"}
                            </span>
                          </td>
                          {CURRENCIES.map((cur) => {
                            const bucket = supplierBalances.find(
                              (b) => b.partyId === sup.id && b.currency === cur,
                            );
                            const due = bucket?.dueMinor ?? 0;
                            return (
                              <td
                                key={cur}
                                className={`px-4 py-3 font-mono tabular-nums ${
                                  due > 0
                                    ? "font-bold text-amber-800"
                                    : due < 0
                                      ? "font-bold text-sky-800"
                                      : "text-slate-400"
                                }`}
                              >
                                {supplierBalancesLoading ? "…" : due === 0 ? "0" : formatMoney(due, cur)}
                              </td>
                            );
                          })}
                          <td className="px-4 py-3 text-center">
                            <div className="flex flex-wrap items-center justify-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => void openSupplierStatement(sup.id)}
                                className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-bold text-navy-800 hover:bg-slate-50 whitespace-nowrap shrink-0"
                              >
                                كشف الحساب
                              </button>
                              {isAdmin ? (
                                isEditing ? (
                                  <>
                                    <button
                                      type="button"
                                      onClick={() =>
                                        void handleUpdateSupplier(sup.id, {
                                          name: editSupplierName,
                                          phone: editSupplierPhone,
                                          note: editSupplierNote,
                                        })
                                      }
                                      disabled={busy || !editSupplierName.trim()}
                                      className="rounded-lg bg-navy-800 px-2.5 py-1 text-[11px] font-bold text-white whitespace-nowrap shrink-0"
                                    >
                                      حفظ
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setEditingSupplierId(null)}
                                      className="rounded-lg border border-slate-200 px-2 py-1 text-[11px] text-slate-600"
                                    >
                                      إلغاء
                                    </button>
                                  </>
                                ) : (
                                  <>
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setEditingSupplierId(sup.id);
                                        setEditSupplierName(sup.name);
                                        setEditSupplierPhone(sup.phone ?? "");
                                        setEditSupplierNote(sup.note ?? "");
                                      }}
                                      className="rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
                                    >
                                      تعديل
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => void handleUpdateSupplier(sup.id, { isActive: !sup.isActive })}
                                      disabled={busy}
                                      className="rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
                                    >
                                      {sup.isActive ? "إيقاف" : "تفعيل"}
                                    </button>
                                  </>
                                )
                              ) : null}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* كشف حساب المورّد المحدد */}
          {statementLoading ? (
            <p className="p-4 text-center text-xs text-slate-500">جارٍ تحميل كشف حساب المورّد…</p>
          ) : selectedStatement ? (
            <div className="rounded-xl border border-navy-800 bg-white p-5 space-y-4">
              <div className="flex items-center justify-between gap-2 border-b border-slate-100 pb-3">
                <div>
                  <h4 className="text-sm font-extrabold text-navy-900">
                    كشف حساب المورّد: {selectedStatement.party.name}
                  </h4>
                  <p className="text-xs text-slate-500">
                    {selectedStatement.party.phone ? `هاتف: ${selectedStatement.party.phone} · ` : ""}
                    إجمالي الفواتير المسجلة: {selectedStatement.payables.length}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setSelectedStatement(null)}
                  className="rounded-lg border border-slate-200 px-3 py-1 text-xs font-bold text-slate-600"
                >
                  ✕ إغلاق الكشف
                </button>
              </div>

              {selectedStatement.totals.length === 0 ? (
                <p className="text-xs text-slate-500">لا توجد حركات مالية مسجلة لهذا المورّد بعد.</p>
              ) : (
                <div className="grid gap-3 sm:grid-cols-3">
                  {selectedStatement.totals.map((tot) => (
                    <div key={tot.currency} className="rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs space-y-1">
                      <p className="font-mono font-extrabold text-navy-900">ملخص عملة {tot.currency}</p>
                      <div className="flex justify-between tabular-nums">
                        <span className="text-slate-500">إجمالي الفواتير:</span>
                        <span className="font-mono font-bold">{formatMoney(tot.owedMinor, tot.currency)}</span>
                      </div>
                      <div className="flex justify-between tabular-nums">
                        <span className="text-slate-500">المسدّد منها:</span>
                        <span className="font-mono font-bold text-emerald-700">
                          {formatMoney(tot.settledMinor, tot.currency)}
                        </span>
                      </div>
                      <div className="flex justify-between tabular-nums border-t border-slate-200 pt-1">
                        <span className="font-bold text-slate-700">المتبقي على الفواتير:</span>
                        <span className="font-mono font-extrabold text-amber-800">
                          {formatMoney(tot.remainingMinor, tot.currency)}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {selectedStatement.payables.length > 0 ? (
                <div className="max-h-64 overflow-y-auto border-t border-slate-100 pt-3">
                  <table className="w-full text-right text-xs">
                    <thead>
                      <tr className="border-b border-slate-100 text-slate-500">
                        <th className="py-2">البيان</th>
                        <th className="py-2">قيمة الفاتورة</th>
                        <th className="py-2">المتبقي</th>
                        <th className="py-2">تاريخ الاستحقاق</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-50">
                      {selectedStatement.payables.slice(0, 25).map((p) => (
                        <tr key={p.id}>
                          <td className="py-2 font-semibold text-navy-900">{p.description}</td>
                          <td className="py-2 font-mono tabular-nums">{formatMoney(p.amountMinor, p.currency)}</td>
                          <td className="py-2 font-mono font-bold tabular-nums text-amber-800">
                            {formatMoney(p.remainingMinor, p.currency)}
                          </td>
                          <td className="py-2 font-mono tabular-nums text-slate-500">
                            {p.dueDate ?? p.createdAt.slice(0, 10)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : null}
            </div>
          ) : null}
        </section>
      ) : null}

      {/* ═══════════════════════ التبويب ٤: الجرد الفعلي والمطابقة ═══════════════════════ */}
      {workspaceView === "stocktake" && canBill ? (
        <section className="space-y-4">
          <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-extrabold text-navy-900">
                  ورقة عمل الجرد الفعلي ومطابقة الأرصدة
                </h3>
                <p className="mt-0.5 text-xs text-slate-500">
                  أدخل العدد الفعلي الموجود على الرف لحساب الفارق آليًا وقيد حركة تسوية موثّقة بالسبب واسم القائم بالجرد.
                </p>
              </div>
              <button
                type="button"
                onClick={() => window.print()}
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50 print:hidden whitespace-nowrap shrink-0"
              >
                <Printer className="h-3.5 w-3.5" />
                طباعة استمارة الجرد
              </button>
            </div>

            <div className="grid gap-3 sm:grid-cols-2 print:hidden">
              <label className="text-xs">
                <span className="mb-1 block font-bold text-slate-700">سبب ومستند الجرد الموحّد (إلزامي للتسوية) *</span>
                <input
                  value={stocktakeReason}
                  onChange={(e) => setStocktakeReason(e.target.value)}
                  placeholder="مثال: جرد فعلي نهاية الشهر — محضر رقم 4"
                  className="w-full rounded-xl border border-slate-200 px-3 py-2 text-xs"
                />
              </label>
              <label className="text-xs">
                <span className="mb-1 block font-bold text-slate-700">تصفية سريعة في ورقة الجرد</span>
                <input
                  type="search"
                  value={stocktakeFilter}
                  onChange={(e) => setStocktakeFilter(e.target.value)}
                  placeholder="ابحث باسم المادة أو التصنيف…"
                  className="w-full rounded-xl border border-slate-200 px-3 py-2 text-xs"
                />
              </label>
            </div>
          </div>

          <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
            {stocktakeRows.length === 0 ? (
              <p className="p-8 text-center text-xs text-slate-400">لا توجد مواد نشطة مطابقة للعرض في استمارة الجرد.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-right text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50 font-bold text-slate-600">
                      <th className="px-4 py-3">المادة</th>
                      <th className="px-4 py-3">التصنيف</th>
                      <th className="px-4 py-3">الرصيد الدفتري المشتق</th>
                      <th className="px-4 py-3">العدد الفعلي على الرف</th>
                      <th className="px-4 py-3">الفارق المحسوب</th>
                      <th className="px-4 py-3 text-center print:hidden">اعتماد التسوية</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {stocktakeRows.map((item) => {
                      const rawCount = countedMap[item.id] ?? "";
                      const hasEntry = rawCount.trim() !== "" && Number.isFinite(Number(rawCount));
                      const delta = hasEntry
                        ? Math.round((Number(rawCount) - item.balance) * 1000) / 1000
                        : null;
                      return (
                        <tr key={item.id} className="hover:bg-slate-50">
                          <td className="px-4 py-3 font-bold text-navy-900">{item.name}</td>
                          <td className="px-4 py-3 text-slate-600">{itemCategoryLabel(item.category)}</td>
                          <td className="px-4 py-3 font-mono font-bold tabular-nums text-navy-900">
                            {fmt(item.balance)} {item.unit}
                          </td>
                          <td className="px-4 py-3">
                            <input
                              type="number"
                              min="0"
                              step="any"
                              value={rawCount}
                              onChange={(e) =>
                                setCountedMap((prev) => ({ ...prev, [item.id]: e.target.value }))
                              }
                              placeholder={fmt(item.balance)}
                              aria-label={`العدد الفعلي لمادة ${item.name}`}
                              className="w-28 rounded-lg border border-slate-200 px-2.5 py-1 font-mono text-xs tabular-nums"
                            />
                          </td>
                          <td className="px-4 py-3 font-mono font-bold tabular-nums">
                            {delta === null ? (
                              <span className="text-slate-400">—</span>
                            ) : delta === 0 ? (
                              <span className="text-emerald-700">مطابق (0)</span>
                            ) : delta > 0 ? (
                              <span className="text-sky-700">+{fmt(delta)} زيادة</span>
                            ) : (
                              <span className="text-red-700">{fmt(delta)} عجز</span>
                            )}
                          </td>
                          <td className="px-4 py-3 text-center print:hidden">
                            <button
                              type="button"
                              disabled={
                                !hasEntry ||
                                delta === 0 ||
                                !stocktakeReason.trim() ||
                                stocktakeBusyId !== null
                              }
                              onClick={() => void applySingleStocktakeAdjustment(item)}
                              className="rounded-lg bg-navy-800 px-3 py-1.5 text-[11px] font-bold text-white hover:bg-navy-900 disabled:opacity-35 whitespace-nowrap shrink-0"
                            >
                              {stocktakeBusyId === item.id ? "جارٍ القيد…" : "قيد التسوية"}
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>
      ) : null}
    </div>
  );
}

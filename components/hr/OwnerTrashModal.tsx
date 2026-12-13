"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { RefreshCw, RotateCcw, Search, ShieldAlert, Trash2, X } from "lucide-react";
import {
  OWNER_RECORD_POLICY_CATALOG,
  OWNER_TRASH_MODULES,
  type OwnerTrashModuleKey,
} from "@/lib/owner-trash-policy";
import type {
  OwnerHrTrashBinView,
  OwnerHrTrashEntityKind,
  OwnerHrTrashImpactPreview,
} from "@/lib/owner-hr-trash";

function formatDateTime(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("ar-YE", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function makeIdempotencyKey(prefix: string): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

const ALL_ENTITY_KINDS = Object.values(OWNER_RECORD_POLICY_CATALOG);

export function OwnerTrashModal({
  open = true,
  onClose,
  onChanged,
  refreshTrigger = 0,
}: {
  open?: boolean;
  onClose: () => void;
  onChanged?: () => void | Promise<void>;
  refreshTrigger?: number;
}) {
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [bin, setBin] = useState<OwnerHrTrashBinView | null>(null);

  const [selectedModule, setSelectedModule] = useState<OwnerTrashModuleKey | "all">("hr");
  const [entityKind, setEntityKind] = useState<OwnerHrTrashEntityKind>("hr_contract");
  const [selectedEntityId, setSelectedEntityId] = useState("");
  const [preview, setPreview] = useState<OwnerHrTrashImpactPreview | null>(null);
  const [moveReason, setMoveReason] = useState("");

  const [binModuleFilter, setBinModuleFilter] = useState<OwnerTrashModuleKey | "all">("all");
  const [binSearch, setBinSearch] = useState("");

  const [restoreTargetId, setRestoreTargetId] = useState<string | null>(null);
  const [restoreReason, setRestoreReason] = useState("");
  const [allowExpiredOverride, setAllowExpiredOverride] = useState(false);

  const loadBin = useCallback(async () => {
    setLoading(true);
    setError(null);
    setPreview(null);
    setRestoreTargetId(null);
    setMessage(null);
    try {
      const res = await fetch("/api/owner/trash", { cache: "no-store" });
      const data = await res.json();
      if (!res.ok) {
        setError(data.message ?? "تعذّر تحميل سلة محذوفات المالك.");
        return;
      }
      setBin(data as OwnerHrTrashBinView);
    } catch {
      setError("حدث خطأ في الاتصال أثناء تحميل سلة محذوفات المالك.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    fetch("/api/owner/trash", { cache: "no-store" })
      .then(async (res) => {
        const data = await res.json();
        if (cancelled) return;
        if (!res.ok) {
          setError(data.message ?? "تعذّر تحميل سلة محذوفات المالك.");
          return;
        }
        setError(null);
        setPreview(null);
        setRestoreTargetId(null);
        setMessage(null);
        setBin(data as OwnerHrTrashBinView);
      })
      .catch(() => {
        if (!cancelled) {
          setError("حدث خطأ في الاتصال أثناء تحميل سلة محذوفات المالك.");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [open, refreshTrigger]);

  const kindsForSelectedModule = useMemo(() => {
    if (selectedModule === "all") return ALL_ENTITY_KINDS;
    return ALL_ENTITY_KINDS.filter((k) => k.moduleKey === selectedModule);
  }, [selectedModule]);

  const activeEntityKind = kindsForSelectedModule.some((k) => k.entityKind === entityKind)
    ? entityKind
    : (kindsForSelectedModule[0]?.entityKind ?? "hr_contract");

  const candidateOptions = useMemo(() => {
    if (!bin) return [] as Array<{ id: number; label: string }>;
    if (activeEntityKind === "hr_contract") {
      return bin.candidates.draftContracts.map((c) => ({
        id: c.id,
        label: `#${c.id} · ${c.contractNumber} — ${c.title} (${c.staffName})`,
      }));
    }
    if (activeEntityKind === "hr_staff") {
      return bin.candidates.staffProfiles.map((st) => ({
        id: st.id,
        label: `#${st.id} · ${st.fullName}${st.jobTitle ? ` — ${st.jobTitle}` : ""}${st.hasLinkedAccount ? " [مرتبط بحساب]" : ""}`,
      }));
    }
    if (activeEntityKind === "patient") {
      return bin.candidates.patients.map((p) => ({
        id: p.id,
        label: `#${p.id} · ${p.patientNumber ?? "بدون رقم"} — ${p.fullName}${p.phone ? ` (${p.phone})` : ""}`,
      }));
    }
    if (activeEntityKind === "appointment") {
      return bin.candidates.appointments.map((a) => ({
        id: a.id,
        label: `#${a.id} · ${a.scheduledDate} ${a.scheduledTime} — ${a.patientName} [${a.status}]`,
      }));
    }
    if (activeEntityKind === "visit") {
      return bin.candidates.visits.map((v) => ({
        id: v.id,
        label: `#${v.id} · ${v.visitDate} — ${v.patientName} [${v.status}]`,
      }));
    }
    if (activeEntityKind === "lab_order") {
      return bin.candidates.labOrders.map((l) => ({
        id: l.id,
        label: `#${l.id} · ${l.workType} (${l.labName}) — ${l.patientName} [${l.status}]`,
      }));
    }
    return [];
  }, [bin, activeEntityKind]);

  const matchesSearchAndModule = useCallback(
    (item: OwnerHrTrashBinView["activeItems"][number]) => {
      if (binModuleFilter !== "all" && item.moduleKey !== binModuleFilter) return false;
      const q = binSearch.trim().toLowerCase();
      if (!q) return true;
      return (
        item.entityLabel.toLowerCase().includes(q)
        || item.entityLabelAr.toLowerCase().includes(q)
        || String(item.entityId).includes(q)
        || `#${item.entityId}`.includes(q)
        || item.trashId.toLowerCase().includes(q)
        || item.reason.toLowerCase().includes(q)
        || (item.restoreReason ?? "").toLowerCase().includes(q)
      );
    },
    [binModuleFilter, binSearch],
  );

  const filteredActiveItems = useMemo(
    () => (bin?.activeItems ?? []).filter(matchesSearchAndModule),
    [bin, matchesSearchAndModule],
  );

  const filteredRestoredHistory = useMemo(
    () => (bin?.restoredHistory ?? []).filter(matchesSearchAndModule),
    [bin, matchesSearchAndModule],
  );

  async function handlePreviewImpact() {
    const numericId = Number(selectedEntityId);
    if (!Number.isInteger(numericId) || numericId <= 0) {
      setError("اختر سجلًا أو أدخل معرّفه الرقمي (#ID) أولًا لمعاينة الأثر.");
      return;
    }
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const res = await fetch("/api/owner/trash", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          operation: "preview",
          entityKind: activeEntityKind,
          entityId: numericId,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.message ?? "تعذّرت معاينة أثر النقل إلى السلة.");
        return;
      }
      setPreview(data as OwnerHrTrashImpactPreview);
    } catch {
      setError("حدث خطأ أثناء معاينة الأثر.");
    } finally {
      setBusy(false);
    }
  }

  async function handleMoveToTrash() {
    if (!preview?.eligible) return;
    if (moveReason.trim().length < 3) {
      setError("أدخل سببًا توثيقيًا (3 أحرف فأكثر) قبل النقل إلى سلة المحذوفات.");
      return;
    }
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const res = await fetch("/api/owner/trash", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          operation: "trash",
          entityKind: preview.entityKind,
          entityId: preview.entityId,
          reason: moveReason.trim(),
          expectedPreviewDigest: preview.previewDigest,
          idempotencyKey: makeIdempotencyKey("trash"),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.message ?? "تعذّر نقل السجل إلى سلة المحذوفات.");
        if (data.code === "stale_preview") {
          setPreview(null);
        }
        return;
      }
      setMessage(data.summaryAr ?? "نُقل السجل إلى سلة المحذوفات.");
      setPreview(null);
      setMoveReason("");
      setSelectedEntityId("");
      await loadBin();
      await onChanged?.();
    } catch {
      setError("حدث خطأ أثناء النقل إلى سلة المحذوفات.");
    } finally {
      setBusy(false);
    }
  }

  async function handleRestore(trashId: string, expired: boolean) {
    if (restoreReason.trim().length < 3) {
      setError("أدخل سببًا توثيقيًا للاستعادة (3 أحرف فأكثر).");
      return;
    }
    if (expired && !allowExpiredOverride) {
      setError("تجاوزت مهلة 30 يومًا؛ فعّل تأكيد الاستعادة الاستثنائية قبل المتابعة.");
      return;
    }
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const res = await fetch("/api/owner/trash", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          operation: "restore",
          trashId,
          reason: restoreReason.trim(),
          allowExpiredOverride: expired ? allowExpiredOverride : false,
          idempotencyKey: makeIdempotencyKey("restore"),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.message ?? "تعذّرت استعادة السجل من سلة المحذوفات.");
        return;
      }
      setMessage(data.summaryAr ?? "تمت استعادة السجل بمعرّفه الأصلي بنجاح.");
      setRestoreTargetId(null);
      setRestoreReason("");
      setAllowExpiredOverride(false);
      await loadBin();
      await onChanged?.();
    } catch {
      setError("حدث خطأ أثناء الاستعادة من سلة المحذوفات.");
    } finally {
      setBusy(false);
    }
  }

  if (!open) return null;

  const activeCount = bin?.activeItems.length ?? 0;

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-slate-900/50 p-3 sm:items-center sm:p-4">
      <div
        className="max-h-[90vh] w-full max-w-4xl min-w-0 space-y-4 overflow-y-auto overflow-x-hidden rounded-2xl border border-slate-200 bg-white p-4 text-xs shadow-xl sm:p-5"
        dir="rtl"
        data-testid="owner-hr-trash-modal"
      >
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-100 pb-3">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2 font-black text-sm text-navy-950">
              <Trash2 className="h-4 w-4 shrink-0 text-amber-700" />
              <span>سلة محذوفات واستعادة المالك الموحدة (مهلة 30 يومًا دون مسح تلقائي)</span>
            </div>
            <p className="text-[11px] leading-5 text-slate-600">
              سلة واحدة وسياسة مختلفة حسب السجل: السجلات النظيفة غير المرتبطة تُنقل وتُستعاد بنفس معرّفها الأصلي،
              بينما الفواتير وسندات القبض والصرف والبيانات التاريخية محمية وتُدار بالإبطال العكسي أو الأرشفة فقط.
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => void loadBin()}
              disabled={loading || busy}
              className="inline-flex min-h-9 items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
              تحديث
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="إغلاق"
              className="rounded-lg border border-slate-200 p-1.5 text-slate-500 hover:bg-slate-50"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {error && (
          <div className="rounded-xl border border-red-200 bg-red-50 px-3 py-2 font-bold text-red-700">
            {error}
          </div>
        )}
        {message && (
          <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 font-bold text-emerald-800">
            {message}
          </div>
        )}

        {/* Step 1: Impact Preview & Move to Trash */}
        <section className="min-w-0 space-y-3 rounded-xl border border-slate-200 bg-slate-50/70 p-3.5">
          <h3 className="font-black text-navy-950">
            1) معاينة الأثر قبل النقل إلى السلة أو التحقق من السياسة المحاسبية والسريرية
          </h3>

          <div className="grid min-w-0 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
            <label className="grid min-w-0 gap-1 font-bold text-slate-700">
              الوحدة
              <select
                value={selectedModule}
                onChange={(e) => {
                  const nextMod = e.target.value as OwnerTrashModuleKey | "all";
                  setSelectedModule(nextMod);
                  const nextKinds = nextMod === "all" ? ALL_ENTITY_KINDS : ALL_ENTITY_KINDS.filter((k) => k.moduleKey === nextMod);
                  if (nextKinds[0]) {
                    setEntityKind(nextKinds[0].entityKind);
                  }
                  setSelectedEntityId("");
                  setPreview(null);
                  setError(null);
                }}
                className="min-h-10 min-w-0 w-full max-w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-normal"
              >
                <option value="all">جميع الوحدات</option>
                {OWNER_TRASH_MODULES.map((m) => (
                  <option key={m.key} value={m.key}>
                    {m.labelAr}
                  </option>
                ))}
              </select>
            </label>

            <label className="grid min-w-0 gap-1 font-bold text-slate-700">
              نوع السجل
              <select
                value={activeEntityKind}
                onChange={(e) => {
                  setEntityKind(e.target.value as OwnerHrTrashEntityKind);
                  setSelectedEntityId("");
                  setPreview(null);
                  setError(null);
                }}
                className="min-h-10 min-w-0 w-full max-w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-normal"
              >
                {kindsForSelectedModule.map((k) => (
                  <option key={k.entityKind} value={k.entityKind}>
                    {k.entityLabelAr} {k.supportsSoftTrashWhenClean ? "(قابل للسلة)" : "(محمي/أرشفة)"}
                  </option>
                ))}
              </select>
            </label>

            <div className="grid min-w-0 gap-1 font-bold text-slate-700 sm:col-span-2">
              <label htmlFor={candidateOptions.length > 0 ? "owner-trash-entity-select" : "owner-trash-entity-id-input"}>
                اختر السجل بالمعرّف لمعاينة أثره
              </label>
              <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-center">
                {candidateOptions.length > 0 ? (
                  <select
                    id="owner-trash-entity-select"
                    value={selectedEntityId}
                    onChange={(e) => {
                      setSelectedEntityId(e.target.value);
                      setPreview(null);
                      setError(null);
                    }}
                    className="min-h-10 min-w-0 w-full max-w-full flex-1 rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-normal"
                  >
                    <option value="">اختر من السجلات النشطة...</option>
                    {candidateOptions.map((c) => (
                      <option key={c.id} value={String(c.id)}>
                        {c.label}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    id="owner-trash-entity-id-input"
                    type="number"
                    min={1}
                    value={selectedEntityId}
                    onChange={(e) => {
                      setSelectedEntityId(e.target.value);
                      setPreview(null);
                      setError(null);
                    }}
                    placeholder="أدخل المعرّف الرقمي للسجل (#ID)..."
                    className="min-h-10 min-w-0 w-full max-w-full flex-1 rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-normal"
                  />
                )}
                <button
                  type="button"
                  onClick={() => void handlePreviewImpact()}
                  disabled={busy || !selectedEntityId}
                  data-testid="owner-trash-preview-button"
                  className="min-h-10 w-full shrink-0 rounded-lg bg-navy-900 px-3.5 py-2 font-bold text-white hover:bg-navy-800 disabled:opacity-50 sm:w-auto"
                >
                  معاينة الأثر
                </button>
              </div>
              {candidateOptions.length > 0 && (
                <div className="flex min-w-0 flex-wrap items-center gap-2 pt-0.5 text-[11px] font-normal text-slate-600">
                  <span>أو أدخل معرّفًا مباشرًا (#ID):</span>
                  <input
                    type="number"
                    min={1}
                    value={selectedEntityId}
                    onChange={(e) => {
                      setSelectedEntityId(e.target.value);
                      setPreview(null);
                    }}
                    placeholder="مثال: 42"
                    className="min-h-8 w-28 rounded-lg border border-slate-300 bg-white px-2 py-1"
                  />
                </div>
              )}
            </div>
          </div>

          {preview && (
            <div
              className={`min-w-0 space-y-2.5 rounded-xl border p-3 ${
                preview.eligible
                  ? "border-amber-200 bg-amber-50/70"
                  : "border-red-200 bg-red-50/70"
              }`}
              data-testid="owner-trash-impact-preview"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0 font-black text-navy-950">
                  {preview.moduleLabelAr} · {preview.entityLabelAr}: {preview.entityLabel} (#{preview.entityId})
                </div>
                <span
                  className={`shrink-0 rounded-full px-2.5 py-0.5 font-bold ${
                    preview.eligible
                      ? "bg-amber-100 text-amber-900"
                      : "bg-red-100 text-red-800"
                  }`}
                >
                  {preview.actionLabelAr}
                </span>
              </div>

              <div className="grid gap-2 sm:grid-cols-2">
                <div className="rounded-lg border border-white/80 bg-white/80 p-2 text-[11px] text-slate-700">
                  <div className="font-bold text-slate-900">ما سيختفي:</div>
                  <p className="mt-0.5 leading-5">{preview.willDisappearSummaryAr}</p>
                </div>
                <div className="rounded-lg border border-white/80 bg-white/80 p-2 text-[11px] text-slate-700">
                  <div className="font-bold text-slate-900">ما سيبقى محفوظًا:</div>
                  <p className="mt-0.5 leading-5">{preview.willRemainSummaryAr}</p>
                </div>
              </div>

              <div className="flex flex-wrap gap-3 text-[11px] text-slate-600">
                <span>الحالة الحالية: {preview.impactSnapshot.status}</span>
                {preview.impactSnapshot.childDraftContractIds.length > 0 && (
                  <span>
                    ملاحق/مسودات مرتبطة ستُنقل معًا: {preview.impactSnapshot.childDraftContractIds.length}
                  </span>
                )}
              </div>

              {!preview.eligible ? (
                <ul className="list-disc space-y-1 pr-5 text-[11px] font-bold text-red-800">
                  {preview.blockers.map((b) => (
                    <li key={b.code}>{b.message}</li>
                  ))}
                </ul>
              ) : (
                <div className="space-y-2 border-t border-amber-200 pt-2">
                  <label className="grid min-w-0 gap-1 font-bold text-slate-800">
                    سبب النقل إلى سلة المحذوفات (يُحفظ في السجل والتدقيق)
                    <input
                      value={moveReason}
                      onChange={(e) => setMoveReason(e.target.value)}
                      placeholder="مثال: مسودة تجريبية مكررة أو ملف إدخال خاطئ غير مستخدم..."
                      className="min-h-9 w-full rounded-lg border border-amber-300 bg-white px-3 py-1.5 font-normal"
                    />
                  </label>
                  <button
                    type="button"
                    onClick={() => void handleMoveToTrash()}
                    disabled={busy}
                    data-testid="owner-trash-confirm-move"
                    className="inline-flex min-h-9 items-center gap-1.5 rounded-lg bg-amber-700 px-3.5 py-2 font-bold text-white hover:bg-amber-800 disabled:opacity-50"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    تأكيد النقل إلى سلة المالك (30 يومًا)
                  </button>
                </div>
              )}
            </div>
          )}
        </section>

        {/* Step 2: Active Items in Trash Bin + Search & Module Filter */}
        <section className="min-w-0 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-black text-navy-950">
              2) السجلات في السلة حاليًا ({filteredActiveItems.length} من {activeCount})
            </h3>
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-0">
                <Search className="pointer-events-none absolute right-2.5 top-2.5 h-3.5 w-3.5 text-slate-400" />
                <input
                  value={binSearch}
                  onChange={(e) => setBinSearch(e.target.value)}
                  placeholder="بحث بالاسم، #ID أو السبب..."
                  className="min-h-8 w-52 rounded-lg border border-slate-200 bg-white pr-8 pl-2.5 text-[11px]"
                />
              </div>
              <select
                value={binModuleFilter}
                onChange={(e) => setBinModuleFilter(e.target.value as OwnerTrashModuleKey | "all")}
                className="min-h-8 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px]"
              >
                <option value="all">كل الوحدات</option>
                {OWNER_TRASH_MODULES.map((m) => (
                  <option key={m.key} value={m.key}>
                    {m.labelAr}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {filteredActiveItems.length === 0 ? (
            <div className="rounded-xl border border-dashed border-slate-200 px-4 py-6 text-center text-slate-500">
              لا توجد سجلات مطابقة في سلة المحذوفات حاليًا.
            </div>
          ) : (
            <div className="space-y-2.5">
              {filteredActiveItems.map((item) => {
                const isExpired = item.windowStatus === "expired";
                const confirming = restoreTargetId === item.trashId;
                return (
                  <div
                    key={item.trashId}
                    className="min-w-0 space-y-2 rounded-xl border border-slate-200 p-3"
                    data-testid={`owner-trash-item-${item.entityKind}-${item.entityId}`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5 font-black text-navy-950">
                          <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-bold text-slate-700">
                            {item.moduleLabelAr}
                          </span>
                          <span className="rounded bg-indigo-50 px-1.5 py-0.5 text-[10px] font-bold text-indigo-800">
                            {item.entityLabelAr}
                          </span>
                          <span className="truncate">{item.entityLabel}</span>
                          <span className="text-[11px] font-bold text-slate-500">(#{item.entityId})</span>
                        </div>
                        <div className="text-[11px] text-slate-600">
                          سبب النقل: <span className="font-bold text-slate-800">{item.reason}</span> ·
                          بتاريخ {formatDateTime(item.trashedAt)} بواسطة {item.trashedByUsername}
                        </div>
                        <div className="text-[11px]">
                          {isExpired ? (
                            <span className="inline-flex items-center gap-1 font-bold text-amber-800">
                              <ShieldAlert className="h-3.5 w-3.5" />
                              انتهت مهلة 30 يومًا — محفوظ بلا مسح تلقائي ويتطلب تأكيدًا استثنائيًا من المالك
                            </span>
                          ) : (
                            <span className="font-bold text-emerald-700">
                              متبقي {item.daysRemaining} يومًا للاستعادة العادية (ينتهي في {formatDateTime(item.expiresAt)})
                            </span>
                          )}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setRestoreTargetId(confirming ? null : item.trashId);
                          setRestoreReason("");
                          setAllowExpiredOverride(false);
                          setError(null);
                        }}
                        disabled={busy}
                        className="inline-flex min-h-8 shrink-0 items-center gap-1 rounded-lg bg-emerald-700 px-3 py-1.5 font-bold text-white hover:bg-emerald-800 disabled:opacity-50"
                      >
                        <RotateCcw className="h-3.5 w-3.5" />
                        استعادة بنفس المعرّف
                      </button>
                    </div>

                    {confirming && (
                      <div className="space-y-2 rounded-lg border border-emerald-200 bg-emerald-50/70 p-2.5">
                        <label className="grid gap-1 font-bold text-slate-800">
                          سبب الاستعادة من السلة
                          <input
                            value={restoreReason}
                            onChange={(e) => setRestoreReason(e.target.value)}
                            placeholder="مثال: تم التحقق من الحاجة للسجل أو الخطأ في التحديد..."
                            className="min-h-8 w-full rounded-lg border border-emerald-300 bg-white px-2.5 py-1 font-normal"
                          />
                        </label>
                        {isExpired && (
                          <label className="flex items-center gap-2 font-bold text-amber-900">
                            <input
                              type="checkbox"
                              checked={allowExpiredOverride}
                              onChange={(e) => setAllowExpiredOverride(e.target.checked)}
                            />
                            تأكيد استعادة استثنائية من المالك المحمي بعد انتهاء مهلة الـ30 يومًا
                          </label>
                        )}
                        <div className="flex gap-2">
                          <button
                            type="button"
                            onClick={() => void handleRestore(item.trashId, isExpired)}
                            disabled={busy}
                            className="min-h-8 rounded-lg bg-emerald-700 px-3 py-1 font-bold text-white hover:bg-emerald-800 disabled:opacity-50"
                          >
                            تنفيذ الاستعادة النهائية
                          </button>
                          <button
                            type="button"
                            onClick={() => setRestoreTargetId(null)}
                            className="min-h-8 rounded-lg border border-slate-200 bg-white px-3 py-1 font-bold text-slate-600"
                          >
                            إلغاء
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Step 3: Restored History */}
        {filteredRestoredHistory.length > 0 && (
          <section className="space-y-2 border-t border-slate-100 pt-3">
            <h3 className="font-black text-slate-700">
              سجل العناصر المستعادة ({filteredRestoredHistory.length})
            </h3>
            <div className="max-h-40 space-y-1.5 overflow-y-auto">
              {filteredRestoredHistory.map((item) => (
                <div
                  key={item.trashId}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-slate-50 px-3 py-2 text-[11px] text-slate-600"
                >
                  <span className="font-bold text-slate-800">
                    [{item.moduleLabelAr}] {item.entityLabel} (#{item.entityId}) — سبب الحذف: {item.reason}
                  </span>
                  <span>
                    استعيد في {formatDateTime(item.restoredAt)} — {item.restoreReason}
                  </span>
                </div>
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}

"use client";

import { useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, MoreHorizontal, ShieldAlert, Trash2, X } from "lucide-react";
import { useSession } from "@/components/SessionProvider";
import type { OwnerHrTrashImpactPreview, OwnerPolicyActionType, OwnerRecordEntityKind } from "@/lib/owner-hr-trash";
import { OWNER_RECORD_POLICY_CATALOG } from "@/lib/owner-trash-policy";

function makeIdempotencyKey(prefix: string): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export interface OwnerRecordActionMenuProps {
  entityKind: OwnerRecordEntityKind;
  entityId: number;
  entityLabel?: string;
  compact?: boolean;
  triggerLabel?: string;
  onCompleted?: () => void | Promise<void>;
  onTriggerAlternative?: (action: OwnerPolicyActionType, preview: OwnerHrTrashImpactPreview) => void;
  alternativeButtonLabel?: string;
  isOwner?: boolean;
}

export function OwnerRecordActionMenu({
  entityKind,
  entityId,
  entityLabel,
  compact = true,
  triggerLabel,
  onCompleted,
  onTriggerAlternative,
  alternativeButtonLabel,
  isOwner: isOwnerOverride,
}: OwnerRecordActionMenuProps) {
  const session = useSession();
  const isOwner = isOwnerOverride ?? (session?.isOwner === true);

  const [menuOpen, setMenuOpen] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [preview, setPreview] = useState<OwnerHrTrashImpactPreview | null>(null);
  const [reason, setReason] = useState("");
  const mounted = useSyncExternalStore(
    () => () => {},
    () => true,
    () => false,
  );

  if (!isOwner || !Number.isInteger(entityId) || entityId <= 0) {
    return null;
  }

  const spec = OWNER_RECORD_POLICY_CATALOG[entityKind];

  async function openPreviewModal() {
    setMenuOpen(false);
    setModalOpen(true);
    setLoading(true);
    setError(null);
    setSuccessMsg(null);
    setPreview(null);
    setReason("");
    try {
      const res = await fetch("/api/owner/trash", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          operation: "preview",
          entityKind,
          entityId,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.message ?? "تعذّرت معاينة أثر السجل.");
        return;
      }
      setPreview(data as OwnerHrTrashImpactPreview);
    } catch {
      setError("تعذّر الاتصال بالخادم لمعاينة السجل.");
    } finally {
      setLoading(false);
    }
  }

  async function confirmMoveToTrash() {
    if (!preview?.eligible) return;
    if (reason.trim().length < 3) {
      setError("أدخل سببًا توثيقيًا (3 أحرف على الأقل) قبل النقل إلى سلة المالك.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/owner/trash", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          operation: "trash",
          entityKind: preview.entityKind,
          entityId: preview.entityId,
          reason: reason.trim(),
          expectedPreviewDigest: preview.previewDigest,
          idempotencyKey: makeIdempotencyKey(`menu_${preview.entityKind}`),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.message ?? "تعذّر نقل السجل إلى سلة المحذوفات.");
        return;
      }
      setSuccessMsg(data.summaryAr ?? "نُقل السجل إلى سلة محذوفات المالك (30 يومًا).");
      await onCompleted?.();
      setTimeout(() => {
        setModalOpen(false);
      }, 650);
    } catch {
      setError("حدث خطأ أثناء تنفيذ النقل إلى السلة.");
    } finally {
      setBusy(false);
    }
  }

  const modalNode =
    modalOpen && mounted
      ? createPortal(
          <div
            className="fixed inset-0 z-[70] flex items-start justify-center overflow-y-auto bg-slate-900/55 p-3 sm:items-center sm:p-4"
            dir="rtl"
          >
            <div
              className="w-full max-w-lg min-w-0 space-y-3 overflow-x-hidden rounded-2xl border border-slate-200 bg-white p-4 text-xs shadow-2xl sm:p-5"
              data-testid={`owner-record-modal-${entityKind}-${entityId}`}
            >
              <div className="flex items-start justify-between gap-3 border-b border-slate-100 pb-3">
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5 font-black text-sm text-navy-950">
                    <Trash2 className="h-4 w-4 shrink-0 text-amber-700" />
                    <span>إجراء المالك: {spec.entityLabelAr}</span>
                  </div>
                  <div className="truncate text-[11px] font-bold text-slate-600">
                    {preview?.entityLabel ?? entityLabel ?? `#${entityId}`} (#{entityId})
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setModalOpen(false)}
                  aria-label="إغلاق"
                  className="shrink-0 rounded-lg border border-slate-200 p-1.5 text-slate-500 hover:bg-slate-50"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              {loading && (
                <div className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-4 text-center font-bold text-slate-600">
                  جارٍ فحص حالة السجل والروابط والقيود المحاسبية والسريرية...
                </div>
              )}

              {error && (
                <div className="rounded-xl border border-red-200 bg-red-50 px-3 py-2 font-bold text-red-700">
                  {error}
                </div>
              )}

              {successMsg && (
                <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 font-bold text-emerald-800">
                  {successMsg}
                </div>
              )}

              {preview && (
                <div className="space-y-3">
                  <div
                    className={`rounded-xl border p-3 ${
                      preview.eligible
                        ? "border-amber-200 bg-amber-50/70"
                        : "border-slate-200 bg-slate-50"
                    }`}
                  >
                    <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                      <span className="font-bold text-slate-700">{preview.moduleLabelAr}</span>
                      <span
                        className={`rounded-full px-2.5 py-0.5 font-bold ${
                          preview.eligible
                            ? "bg-amber-100 text-amber-900"
                            : "bg-slate-200 text-slate-800"
                        }`}
                      >
                        {preview.actionLabelAr}
                      </span>
                    </div>

                    <div className="space-y-2 text-[11px] leading-5 text-slate-700">
                      <div className="rounded-lg bg-white/90 p-2">
                        <span className="font-bold text-slate-900">ما سيختفي: </span>
                        {preview.willDisappearSummaryAr}
                      </div>
                      <div className="rounded-lg bg-white/90 p-2">
                        <span className="font-bold text-slate-900">ما سيبقى محفوظًا: </span>
                        {preview.willRemainSummaryAr}
                      </div>
                    </div>

                    {preview.blockers.length > 0 && (
                      <ul className="mt-2.5 list-disc space-y-1 pr-5 text-[11px] font-bold text-red-800">
                        {preview.blockers.map((b) => (
                          <li key={b.code}>{b.message}</li>
                        ))}
                      </ul>
                    )}
                  </div>

                  {preview.eligible ? (
                    <div className="space-y-2">
                      <label className="grid gap-1 font-bold text-slate-800">
                        سبب النقل إلى سلة المالك (إلزامي للتدقيق)
                        <input
                          value={reason}
                          onChange={(e) => setReason(e.target.value)}
                          placeholder="اكتب السبب الواضح للحفظ في سجل التدقيق..."
                          className="min-h-9 w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-normal"
                        />
                      </label>
                      <div className="flex flex-wrap justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => setModalOpen(false)}
                          className="min-h-9 rounded-lg border border-slate-200 px-3 py-1.5 font-bold text-slate-700"
                        >
                          إلغاء
                        </button>
                        <button
                          type="button"
                          onClick={() => void confirmMoveToTrash()}
                          disabled={busy}
                          className="inline-flex min-h-9 items-center gap-1.5 rounded-lg bg-amber-700 px-3.5 py-1.5 font-bold text-white hover:bg-amber-800 disabled:opacity-50"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          نقل إلى سلة المالك (30 يومًا)
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                      <div className="inline-flex items-center gap-1.5 text-[11px] font-bold text-slate-600">
                        <ShieldAlert className="h-4 w-4 shrink-0 text-amber-700" />
                        <span>الحذف الصلب ممنوع؛ استخدم البديل النظامي أدناه.</span>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {onTriggerAlternative && preview.recommendedAlternative !== "protected_immutable" && (
                          <button
                            type="button"
                            onClick={() => {
                              setModalOpen(false);
                              onTriggerAlternative(preview.recommendedAlternative as OwnerPolicyActionType, preview);
                            }}
                            className="inline-flex min-h-9 items-center gap-1.5 rounded-lg bg-navy-900 px-3.5 py-1.5 font-bold text-white hover:bg-navy-800"
                          >
                            <AlertTriangle className="h-3.5 w-3.5" />
                            {alternativeButtonLabel ?? preview.actionLabelAr}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => setModalOpen(false)}
                          className="min-h-9 rounded-lg border border-slate-200 px-3 py-1.5 font-bold text-slate-700"
                        >
                          إغلاق
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>,
          document.body,
        )
      : null;

  return (
    <div className="relative inline-block">
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          setMenuOpen((prev) => !prev);
        }}
        data-testid={`owner-record-menu-${entityKind}-${entityId}`}
        aria-label={`إجراءات المالك لـ ${spec.entityLabelAr}`}
        title="إجراءات المالك (حذف / أرشفة / إبطال)"
        className={
          triggerLabel
            ? "inline-flex min-h-8 items-center gap-1.5 rounded-lg border border-amber-200 bg-amber-50/70 px-2.5 py-1 text-xs font-bold text-amber-900 hover:bg-amber-100"
            : compact
              ? "inline-flex h-7 w-7 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-600 hover:border-amber-300 hover:bg-amber-50 hover:text-amber-900"
              : "inline-flex min-h-8 items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs font-bold text-slate-700 hover:bg-amber-50"
        }
      >
        <MoreHorizontal className="h-3.5 w-3.5" />
        {triggerLabel && <span>{triggerLabel}</span>}
      </button>

      {menuOpen && (
        <>
          <div
            className="fixed inset-0 z-40"
            onClick={(e) => {
              e.stopPropagation();
              setMenuOpen(false);
            }}
          />
          <div
            className="absolute left-0 top-full z-50 mt-1 w-56 rounded-xl border border-slate-200 bg-white p-1.5 text-right text-xs shadow-lg"
            dir="rtl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="border-b border-slate-100 px-2.5 py-1.5 text-[10px] font-bold text-slate-500">
              {spec.entityLabelAr} #{entityId}
            </div>
            <button
              type="button"
              onClick={() => void openPreviewModal()}
              className="mt-1 flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-right font-bold text-slate-800 hover:bg-amber-50 hover:text-amber-900"
            >
              <Trash2 className="h-3.5 w-3.5 shrink-0 text-amber-700" />
              <span>
                {spec.supportsSoftTrashWhenClean
                  ? "معاينة النقل للسلة / البديل"
                  : spec.defaultActionLabelAr}
              </span>
            </button>
          </div>
        </>
      )}

      {modalNode}
    </div>
  );
}

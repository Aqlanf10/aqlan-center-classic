"use client";

import { useEffect, useState } from "react";
import { Modal } from "@/components/Modal";
import { CLINIC_ZONE_FALLBACK } from "@/lib/clinicZone";
import { clinicDateString } from "@/lib/schedule";
import type { StaffServiceTerminationView } from "@/lib/staff-lifecycle";

export function StaffServiceLifecycleModal({
  staffId,
  fullName,
  onClose,
  onSaved,
}: {
  staffId: number;
  fullName: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [termination, setTermination] = useState<StaffServiceTerminationView | null>(null);
  const [loading, setLoading] = useState(true);
  const [timingMode, setTimingMode] = useState<"immediate" | "scheduled_date">("immediate");
  const [effectiveDate, setEffectiveDate] = useState(() => clinicDateString(new Date(), CLINIC_ZONE_FALLBACK));
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const abort = new AbortController();
    setLoading(true);
    void (async () => {
      try {
        const res = await fetch(`/api/hr/staff/${staffId}/lifecycle`, {
          cache: "no-store",
          signal: abort.signal,
        });
        const data = await res.json().catch(() => null);
        if (!res.ok) throw new Error(data?.message ?? "تعذّر قراءة حالة الخدمة.");
        if (!abort.signal.aborted) {
          setTermination((data?.termination as StaffServiceTerminationView | null) ?? null);
        }
      } catch (err) {
        if (!abort.signal.aborted) {
          setError(err instanceof Error ? err.message : "تعذّر قراءة حالة الخدمة.");
        }
      } finally {
        if (!abort.signal.aborted) setLoading(false);
      }
    })();
    return () => abort.abort();
  }, [staffId]);

  const submitAction = async (action: "terminate" | "reactivate") => {
    setBusy(true);
    setError(null);
    try {
      const payload =
        action === "reactivate"
          ? { action: "reactivate", reason: reason.trim() }
          : timingMode === "immediate"
            ? { action: "terminate", immediate: true, reason: reason.trim() }
            : { action: "terminate", effectiveDate, reason: reason.trim() };
      const res = await fetch(`/api/hr/staff/${staffId}/lifecycle`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.message ?? "تعذّر حفظ قرار الخدمة.");
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : "تعذّر حفظ قرار الخدمة.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal onClose={onClose} label={`إدارة خدمة ${fullName}`} alignTop>
      <div
        data-testid="staff-service-lifecycle-modal"
        className="mx-auto w-full max-w-lg rounded-2xl bg-white p-5 shadow-raised"
        dir="rtl"
      >
        <h2 className="text-lg font-bold text-navy-900">إنهاء الخدمة أو إعادة التفعيل: {fullName} (#{staffId})</h2>
        <p className="mt-1 text-xs leading-6 text-navy-600">
          إنهاء الخدمة إجراء موارد بشرية مستقل عن تعليق الدخول الأمني: عند حلول وقت السريان بتوقيت المركز يرفض الخادم الدخول والجلسات المفتوحة والإسناد السريري الجديد لحظيًا حتى دون Cron، مع حفظ جميع المستحقات والعمولات السابقة وعدم حذف الجهة المالية.
        </p>

        {loading ? (
          <p className="py-6 text-center text-sm text-navy-500">جارٍ قراءة حالة الخدمة…</p>
        ) : (
          <div className="mt-4 space-y-4 text-sm">
            {termination ? (
              <div className="rounded-xl border border-amber-300 bg-amber-50 p-3.5 text-xs leading-6 text-amber-950">
                <p className="font-bold">
                  {termination.isEffectiveNow
                    ? "حالة الخدمة: منتهية وسارية الآن"
                    : "حالة الخدمة: إنهاء خدمة مجدول بتاريخ مستقبلي (الوصول مستمر حتى حلول السريان)"}
                </p>
                <p>تاريخ السريان بتوقيت المركز: <strong dir="ltr">{termination.effectiveDate}</strong> ({termination.effectiveAt})</p>
                <p>السبب المسجّل: {termination.reason}</p>
                <p className="mt-1 text-[11px] text-amber-800">
                  إعادة التفعيل قرار مخوّل ومدقّق ولا تعيد منح صلاحيات قديمة تلقائيًا.
                </p>
              </div>
            ) : (
              <div className="space-y-3 rounded-xl border border-navy-100 p-3.5">
                <div className="flex flex-wrap gap-3 text-xs font-semibold text-navy-900">
                  <label className="flex items-center gap-1.5">
                    <input
                      type="radio"
                      name="terminationTiming"
                      checked={timingMode === "immediate"}
                      onChange={() => setTimingMode("immediate")}
                    />
                    إنهاء خدمة فوري الآن
                  </label>
                  <label className="flex items-center gap-1.5">
                    <input
                      type="radio"
                      name="terminationTiming"
                      checked={timingMode === "scheduled_date"}
                      onChange={() => setTimingMode("scheduled_date")}
                    />
                    إنهاء خدمة بتاريخ سريان محدد (توقيت المركز)
                  </label>
                </div>
                {timingMode === "scheduled_date" && (
                  <label className="grid gap-1 text-xs font-semibold text-navy-800">
                    تاريخ سريان إنهاء الخدمة
                    <input
                      type="date"
                      value={effectiveDate}
                      onChange={(e) => setEffectiveDate(e.target.value)}
                      className="rounded-xl border border-navy-200 px-3 py-2 text-sm font-normal ltr-nums"
                    />
                  </label>
                )}
              </div>
            )}

            <label className="grid gap-1 text-xs font-semibold text-navy-800">
              السبب الإلزامي (يُسجّل في سجل التدقيق) *
              <input
                aria-label="سبب قرار الخدمة"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder={termination ? "سبب إعادة التفعيل المخوّلة" : "سبب إنهاء الخدمة"}
                className="rounded-xl border border-navy-200 px-3 py-2 text-sm font-normal"
              />
            </label>

            {error && (
              <p role="alert" className="rounded-xl bg-danger-50 p-3 text-xs font-bold text-danger-700">
                {error}
              </p>
            )}

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={onClose}
                className="rounded-xl bg-navy-100 px-4 py-2 text-xs font-semibold text-navy-800"
              >
                إلغاء
              </button>
              {termination ? (
                <button
                  type="button"
                  data-testid="confirm-staff-reactivate"
                  disabled={busy || reason.trim().length < 3}
                  onClick={() => void submitAction("reactivate")}
                  className="rounded-xl bg-emerald-700 px-4 py-2 text-xs font-bold text-white disabled:opacity-50"
                >
                  {busy ? "جارٍ التفعيل…" : "تأكيد إعادة التفعيل"}
                </button>
              ) : (
                <button
                  type="button"
                  data-testid="confirm-staff-terminate"
                  disabled={busy || reason.trim().length < 3}
                  onClick={() => void submitAction("terminate")}
                  className="rounded-xl bg-danger-700 px-4 py-2 text-xs font-bold text-white disabled:opacity-50"
                >
                  {busy ? "جارٍ الحفظ…" : "تأكيد إنهاء الخدمة"}
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}

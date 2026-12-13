"use client";

import { useEffect, useState } from "react";
import { X } from "lucide-react";

type AgreementPayload = {
  partyId: number;
  labName: string;
  currency: "YER" | "SAR" | "USD" | null;
  workTurnaroundDays: number;
  tryInTurnaroundDays: number;
  adjustmentTurnaroundDays: number;
  glazeTurnaroundDays: number;
  remakePolicy: "free_if_lab_fault" | "shared_50_50" | "full_charge_clinic_fault" | "warranty_window";
  remakeWarrantyDays: number;
  statementCadence: "weekly" | "monthly";
  statementDay: number | null;
  notes: string | null;
};

export function LabAgreementModal({
  partyId,
  labName,
  onClose,
  onSaved,
}: {
  partyId: number;
  labName: string;
  onClose: () => void;
  onSaved?: () => void;
}) {
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [hasCurrencyAccess, setHasCurrencyAccess] = useState(false);

  const [workTurnaroundDays, setWorkTurnaroundDays] = useState("7");
  const [tryInTurnaroundDays, setTryInTurnaroundDays] = useState("3");
  const [adjustmentTurnaroundDays, setAdjustmentTurnaroundDays] = useState("2");
  const [glazeTurnaroundDays, setGlazeTurnaroundDays] = useState("2");
  const [remakePolicy, setRemakePolicy] = useState<AgreementPayload["remakePolicy"]>("free_if_lab_fault");
  const [initialRemakePolicy, setInitialRemakePolicy] = useState<AgreementPayload["remakePolicy"]>("free_if_lab_fault");
  const [remakeWarrantyDays, setRemakeWarrantyDays] = useState("90");
  const [statementCadence, setStatementCadence] = useState<AgreementPayload["statementCadence"]>("monthly");
  const [statementDay, setStatementDay] = useState("1");
  const [currency, setCurrency] = useState<"YER" | "SAR" | "USD">("YER");
  const [initialCurrency, setInitialCurrency] = useState<"YER" | "SAR" | "USD" | null>(null);
  const [notes, setNotes] = useState("");

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    void (async () => {
      try {
        const res = await fetch(`/api/laboratories/${partyId}/agreement`, { cache: "no-store" });
        const json = (await res.json().catch(() => null)) as { agreement?: AgreementPayload; message?: string } | null;
        if (!active) return;
        if (!res.ok || !json?.agreement) {
          setError(json?.message ?? "تعذّر تحميل اتفاقية المعمل.");
          return;
        }
        const a = json.agreement;
        setWorkTurnaroundDays(String(a.workTurnaroundDays ?? 7));
        setTryInTurnaroundDays(String(a.tryInTurnaroundDays ?? 3));
        setAdjustmentTurnaroundDays(String(a.adjustmentTurnaroundDays ?? 2));
        setGlazeTurnaroundDays(String(a.glazeTurnaroundDays ?? 2));
        setRemakePolicy(a.remakePolicy ?? "free_if_lab_fault");
        setInitialRemakePolicy(a.remakePolicy ?? "free_if_lab_fault");
        setRemakeWarrantyDays(String(a.remakeWarrantyDays ?? 90));
        setStatementCadence(a.statementCadence ?? "monthly");
        setStatementDay(a.statementDay ? String(a.statementDay) : "1");
        if (a.currency) {
          setHasCurrencyAccess(true);
          setCurrency(a.currency);
          setInitialCurrency(a.currency);
        } else {
          setHasCurrencyAccess(false);
          setInitialCurrency(null);
        }
        setNotes(a.notes ?? "");
      } catch {
        if (active) setError("تعذّر الاتصال بالخادم.");
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [partyId]);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const payload: Record<string, unknown> = {
        workTurnaroundDays: Number(workTurnaroundDays) || 7,
        tryInTurnaroundDays: Number(tryInTurnaroundDays) || 3,
        adjustmentTurnaroundDays: Number(adjustmentTurnaroundDays) || 2,
        glazeTurnaroundDays: Number(glazeTurnaroundDays) || 2,
        remakeWarrantyDays: Number(remakeWarrantyDays) || 0,
        statementCadence,
        statementDay: Number(statementDay) || 1,
        notes: notes.trim() || null,
      };
      if (hasCurrencyAccess && currency !== initialCurrency) {
        payload.currency = currency;
      }
      if (remakePolicy !== initialRemakePolicy) {
        payload.remakePolicy = remakePolicy;
      }
      const res = await fetch(`/api/laboratories/${partyId}/agreement`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = (await res.json().catch(() => null)) as { agreement?: AgreementPayload; message?: string } | null;
      if (!res.ok) {
        setError(json?.message ?? "تعذّر حفظ اتفاقية المعمل.");
        return;
      }
      setMessage("تم حفظ اتفاقية المعمل (المدد، سياسة الإعادة، ودورية كشف الحساب) للأوامر الجديدة دون المساس بتسعير الأعمال القديمة.");
      onSaved?.();
    } catch {
      setError("تعذّر الاتصال بالخادم.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      dir="rtl"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4 backdrop-blur-xs"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div className="w-full max-w-lg rounded-3xl border border-slate-200 bg-white p-5 shadow-2xl">
        <header className="flex items-start justify-between border-b border-slate-100 pb-3">
          <div>
            <h2 className="text-base font-black text-navy-900">اتفاقية وشروط العمل — {labName}</h2>
            <p className="text-xs text-slate-600">المدد القياسية، سياسة الإعادة، ودورية كشف الحساب (لا تعيد تسعير الأعمال القديمة)</p>
          </div>
          <button type="button" onClick={onClose} aria-label="إغلاق" className="rounded-xl p-1.5 text-slate-500 hover:bg-slate-100">
            <X className="h-5 w-5" />
          </button>
        </header>

        {loading ? (
          <p className="py-8 text-center text-xs text-slate-500">جارٍ تحميل الاتفاقية…</p>
        ) : (
          <form onSubmit={(e) => void save(e)} className="mt-4 space-y-3 text-xs">
            {error ? <p role="alert" className="rounded-xl border border-rose-200 bg-rose-50 p-2.5 font-bold text-rose-800">{error}</p> : null}
            {message ? <p role="status" className="rounded-xl border border-emerald-200 bg-emerald-50 p-2.5 font-bold text-emerald-800">{message}</p> : null}

            <div className="grid grid-cols-2 gap-2.5">
              <label className="font-bold text-slate-700">مدة العمل القياسية (أيام)
                <input type="number" min={1} max={90} value={workTurnaroundDays} onChange={(e) => setWorkTurnaroundDays(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 text-xs" />
              </label>
              <label className="font-bold text-slate-700">مدة التجربة (أيام)
                <input type="number" min={0} max={60} value={tryInTurnaroundDays} onChange={(e) => setTryInTurnaroundDays(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 text-xs" />
              </label>
              <label className="font-bold text-slate-700">مدة التعديل (أيام)
                <input type="number" min={0} max={60} value={adjustmentTurnaroundDays} onChange={(e) => setAdjustmentTurnaroundDays(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 text-xs" />
              </label>
              <label className="font-bold text-slate-700">مدة التلميع النهائي (أيام)
                <input type="number" min={0} max={60} value={glazeTurnaroundDays} onChange={(e) => setGlazeTurnaroundDays(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 text-xs" />
              </label>
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              <label className="font-bold text-slate-700">سياسة الإعادة
                <select value={remakePolicy} onChange={(e) => setRemakePolicy(e.target.value as AgreementPayload["remakePolicy"])}
                  className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-2.5 py-2 text-xs">
                  <option value="free_if_lab_fault">مجانية عند خطأ المعمل</option>
                  <option value="shared_50_50">مناصفة 50% / 50%</option>
                  <option value="full_charge_clinic_fault">تحتسب عند خطأ العيادة</option>
                  <option value="warranty_window">ضمن فترة الضمان المتفق عليها</option>
                </select>
              </label>
              <label className="font-bold text-slate-700">فترة الضمان (أيام)
                <input type="number" min={0} max={3650} value={remakeWarrantyDays} onChange={(e) => setRemakeWarrantyDays(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 text-xs" />
              </label>
            </div>

            <div className="grid grid-cols-3 gap-2.5">
              <label className="font-bold text-slate-700">دورية كشف الحساب
                <select value={statementCadence} onChange={(e) => setStatementCadence(e.target.value as AgreementPayload["statementCadence"])}
                  className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-2.5 py-2 text-xs">
                  <option value="weekly">أسبوعي</option>
                  <option value="monthly">شهري</option>
                </select>
              </label>
              <label className="font-bold text-slate-700">يوم الإقفال
                <input type="number" min={1} max={31} value={statementDay} onChange={(e) => setStatementDay(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 text-xs" />
              </label>
              {hasCurrencyAccess ? (
                <label className="font-bold text-slate-700">عملة الاتفاق
                  <select value={currency} onChange={(e) => setCurrency(e.target.value as "YER" | "SAR" | "USD")}
                    className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-2.5 py-2 text-xs">
                    <option value="YER">YER</option>
                    <option value="SAR">SAR</option>
                    <option value="USD">USD</option>
                  </select>
                </label>
              ) : (
                <div className="flex items-end text-[11px] font-semibold text-slate-500">العملة محجوبة حسب الصلاحية</div>
              )}
            </div>

            <label className="block font-bold text-slate-700">ملاحظات الاتفاق
              <textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)}
                placeholder="شروط التوصيل، التغليف، اعتماد اللون..."
                className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 text-xs" />
            </label>

            <div className="flex justify-end gap-2 border-t border-slate-100 pt-3">
              <button type="button" onClick={onClose} className="rounded-xl border border-slate-300 px-4 py-2 font-bold text-slate-700">
                إغلاق
              </button>
              <button type="submit" disabled={busy} className="rounded-xl bg-navy-900 px-4 py-2 font-bold text-white disabled:opacity-50">
                {busy ? "جارٍ الحفظ…" : "حفظ الاتفاقية"}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}

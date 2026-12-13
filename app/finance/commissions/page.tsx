"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { CLINIC_BASE_CURRENCY, formatMoney, isCurrency, type Currency } from "@/lib/money";
import { friendlyDateLong } from "@/lib/reminders";
import { addDays } from "@/lib/schedule";
import { CommissionDetailPanel } from "@/components/finance/CommissionDetailPanel";
import { CommissionOverridesPanel } from "@/components/finance/CommissionOverridesPanel";
import { useSession } from "@/components/SessionProvider";
import { useClinicToday } from "@/components/SettingsProvider";

/**
 * عمولات الأطباء.
 *
 * الشاشة تعرض ثلاثة أرقام لكل طبيب لأن الخلط بينها هو ما يجعل صاحب العيادة يدفع من
 * جيبه:
 *
 * - **على الفواتير**: نسبته من قيمة ما عمله، حُصّل أو لم يُحصَّل.
 * - **المستحق**: نسبته من المال الذي دخل الصندوق فعلًا — وهو المعتمد للصرف.
 * - **المصروف**: ما دُفع له في هذه المدة.
 *
 * الفرق بين الأول والثاني هو المرضى الذين لم يدفعوا. وصرفُ العمولة على الأول يعني
 * أن تدفع عن مريض لم يدفع، ثم تطارده وحدك.
 */

interface CommissionRow {
  doctorId: number; doctorName: string; commissionPercent: number;
  /* (P-01 owner review — تصحيح ٢) عملة الصف: استحقاقه ومصروفه ودَينه كلها بها —
     الطبيب الواحد يظهر بعدة صفوف، صفٍّ لكل عملة، ولا يُجمع بينها. */
  currency: Currency;
  accruedMinor: number; earnedMinor: number; paidMinor: number; dueMinor: number;
  /** الرصيد التراكمي حتى نهاية التقرير: موجب = للطبيب، سالب = مديونية عليه. */
  balanceMinor: number;
  /* إهلاك المواد بنسب التخصصات (من مستودع الوكيل الآخر) — بعملة الصف — تُعرض
     دائمًا، وتُخصم من المستحق إذا فعّلها المالك من إعدادات نسب الإهلاك. */
  materialRateCostMinor: number;
  unratedCoveredMinor: number;
  netEarnedMinor: number;
  materialRateApplied: boolean;
}

export default function CommissionsPage() {
  // (TD-05) الأساس دستوري من الكود.
  const baseSetting = CLINIC_BASE_CURRENCY;
  const today = useClinicToday();
  const monthStart = `${today.slice(0, 7)}-01`;

  const [base, setBase] = useState<Currency>(baseSetting);
  const [from, setFrom] = useState(monthStart);
  const [to, setTo] = useState(today);
  const [rows, setRows] = useState<CommissionRow[]>([]);
  const [isPersonalOnly, setIsPersonalOnly] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const session = useSession();

  const load = useCallback(async (start: string, end: string) => {
    setLoading(true);
    try {
      const response = await fetch(`/api/finance/commissions?from=${start}&to=${end}`, { cache: "no-store" });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload?.message ?? "تعذّر التحميل.");
      setRows(payload.rows as CommissionRow[]);
      setIsPersonalOnly(Boolean(payload.isPersonalOnly));
      if (isCurrency(payload.baseCurrency)) setBase(payload.baseCurrency);
      setError(null);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "تعذّر التحميل.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(from, to); }, [from, to, load]);

  /* (تصحيح ٢) الإجمالي لكل عملة على حدة — لا رقمًا واحدًا يمزج عملات. */
  const totalDueByCurrency = useMemo(() => {
    const totals = new Map<Currency, number>();
    for (const row of rows) {
      if (row.balanceMinor > 0) totals.set(row.currency, (totals.get(row.currency) ?? 0) + row.balanceMinor);
    }
    return [...totals.entries()];
  }, [rows]);
  const totalDebtByCurrency = useMemo(() => {
    const totals = new Map<Currency, number>();
    for (const row of rows) {
      if (row.balanceMinor < 0) totals.set(row.currency, (totals.get(row.currency) ?? 0) + (-row.balanceMinor));
    }
    return [...totals.entries()];
  }, [rows]);
  const lastMonthStart = `${addDays(monthStart, -1).slice(0, 7)}-01`;

  return (
    <main className="mx-auto max-w-3xl p-4 pb-24">
      <header className="mb-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h1 className="text-xl font-extrabold leading-tight">
              {isPersonalOnly ? "مستحقاتي وعمولاتي" : "عمولات الأطباء"}
            </h1>
            <p className="text-xs text-slate-500">
              {isPersonalOnly
                ? "المستحق يُحسب على المحصّل الفعلي من حالاتك المعالجة"
                : "المستحق يُحسب على المحصّل لا على المفوتر"}
            </p>
          </div>
          {isPersonalOnly && (
            <div className="inline-flex items-center gap-1.5 rounded-xl border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs font-black text-amber-900 shadow-xs">
              <span>🔒</span>
              <span>المالية المخفية: مستحقاتك الشخصية فقط</span>
            </div>
          )}
        </div>

        {!isPersonalOnly && (
          <nav className="mt-2 flex flex-wrap gap-1.5">
            <a href="/finance" className="rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-bold text-navy-800">الصندوق</a>
            <a href="/finance/parties" className="rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-bold text-navy-800">الأطباء والنسب</a>
            <a href="/finance/reports" className="rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-bold text-navy-800">التقرير</a>
          </nav>
        )}
      </header>

      <div className="mb-3 flex flex-wrap gap-1.5">
        {([["هذا الشهر", monthStart, today], ["الشهر الماضي", lastMonthStart, addDays(monthStart, -1)]] as [string, string, string][]).map(
          ([label, start, end]) => (
            <button key={label} onClick={() => { setFrom(start); setTo(end); }}
              className={`rounded-xl border px-3 py-1.5 text-xs font-bold ${
                from === start && to === end ? "border-navy-800 bg-navy-800 text-white" : "border-slate-200 bg-white text-slate-600"
              }`}>
              {label}
            </button>
          ))}
      </div>

      <div className="mb-4 flex flex-wrap gap-2">
        <label className="min-w-[8rem] flex-1">
          <span className="mb-1 block text-[11px] font-bold text-slate-500">من</span>
          <input type="date" value={from} onChange={(event) => setFrom(event.target.value)}
            className="w-full rounded-xl border border-slate-200 px-3 py-2 text-sm" />
        </label>
        <label className="min-w-[8rem] flex-1">
          <span className="mb-1 block text-[11px] font-bold text-slate-500">إلى</span>
          <input type="date" value={to} onChange={(event) => setTo(event.target.value)}
            className="w-full rounded-xl border border-slate-200 px-3 py-2 text-sm" />
        </label>
      </div>

      {error ? (
        <p role="alert" className="mb-4 rounded-xl border border-red-200 bg-red-50 px-4 py-2 text-sm text-red-700">{error}</p>
      ) : null}

      <section className="mb-4 rounded-2xl border-2 border-brand-blue bg-white p-4 text-center">
        {totalDueByCurrency.length === 0 ? (
          <p className="text-2xl font-extrabold">—</p>
        ) : totalDueByCurrency.map(([currency, total]) => (
          <p key={currency} className="text-2xl font-extrabold">
            {formatMoney(total, currency)}
          </p>
        ))}
        <p className="mt-1 text-[11px] font-bold text-slate-500">
          {isPersonalOnly
            ? `رصيد مستحق لك حتى ${friendlyDateLong(to)} — بعد ترحيل أي زيادة أو مديونية سابقة`
            : `رصيد مستحق للأطباء حتى ${friendlyDateLong(to)} — بعد ترحيل الأرصدة السابقة`}
        </p>
      </section>

      {totalDebtByCurrency.length > 0 ? (
        <section className="mb-4 rounded-2xl border-2 border-red-300 bg-red-50 p-4 text-center">
          {totalDebtByCurrency.map(([currency, total]) => (
            <p key={currency} className="text-xl font-extrabold text-red-800">
              {formatMoney(total, currency)}
            </p>
          ))}
          <p className="mt-1 text-[11px] font-bold text-red-700">
            {isPersonalOnly ? "مديونية عليك للمركز حتى نهاية الفترة" : "إجمالي مديونيات الأطباء للمركز حتى نهاية الفترة"}
          </p>
        </section>
      ) : null}

      {loading && rows.length === 0 ? (
        <p className="rounded-2xl border border-slate-200 bg-white p-6 text-center text-sm text-slate-400">جارٍ التحميل…</p>
      ) : rows.length === 0 ? (
        <p className="rounded-2xl border border-slate-200 bg-white p-6 text-center text-sm text-slate-400">
          {isPersonalOnly
            ? "لا توجد مستحقات مسجلة لحسابك في هذه المدة."
            : "لا عمولات في هذه المدة. تأكد من إسناد بنود الفواتير إلى الأطباء ومن ضبط نسبهم."}
        </p>
      ) : (
        <ul className="space-y-2">
          {rows.map((row) => (
            <li key={`${row.doctorId}-${row.currency}`} className="rounded-2xl border border-slate-200 bg-white p-3">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <span className="text-base font-extrabold">
                  {row.doctorName}
                  <span className="ms-2 rounded-full bg-navy-50 px-2 py-0.5 text-[11px] font-bold text-navy-800">{row.currency}</span>
                </span>
                <span className="rounded-full bg-slate-100 px-2.5 py-1 text-xs font-bold text-slate-600">
                  {row.commissionPercent}%
                </span>
              </div>
              <div className="grid grid-cols-3 gap-2 text-center">
                <div className="rounded-xl bg-slate-50 p-2">
                  <p className="text-sm font-bold">{formatMoney(row.accruedMinor, row.currency)}</p>
                  <p className="text-[11px] text-slate-500">على الفواتير</p>
                </div>
                <div className="rounded-xl bg-emerald-50 p-2">
                  <p className="text-sm font-extrabold text-emerald-800">
                    {formatMoney(row.materialRateApplied ? row.netEarnedMinor : row.earnedMinor, row.currency)}
                  </p>
                  <p className="text-[11px] text-emerald-700">
                    {row.materialRateApplied ? "الصافي بعد إهلاك المواد" : "المستحق"}
                  </p>
                </div>
                <div className="rounded-xl bg-slate-50 p-2">
                  <p className="text-sm font-bold">{formatMoney(row.paidMinor, row.currency)}</p>
                  <p className="text-[11px] text-slate-500">صُرف</p>
                </div>
              </div>
              {/*
                * إهلاك المواد (من مستودع الوكيل الآخر): تقديرٌ متّفقٌ عليه يُقرأ
                * ولا يُطبَّق صامتًا — والتفعيل قرار المالك من إعدادات النسب.
                */}
              {row.materialRateCostMinor > 0 || row.unratedCoveredMinor > 0 ? (
                <p className="mt-2 rounded-xl bg-amber-50 border border-amber-200 px-3 py-1.5 text-center text-[11px] font-bold text-amber-800">
                  إهلاك مواد مقدَّر (نسب التخصصات): {formatMoney(row.materialRateCostMinor, row.currency)}
                  {row.unratedCoveredMinor > 0
                    ? ` · محصَّلٌ بلا نسبةٍ محدَّدة: ${formatMoney(row.unratedCoveredMinor, row.currency)}` : ""}
                  {row.materialRateApplied ? " — خُصم من المستحق" : " — يُعرض ولا يُخصم (الخصم مغلق)"}
                </p>
              ) : null}
              <p className={`mt-2 text-center text-sm font-extrabold ${
                row.balanceMinor > 0 ? "text-brand-blue" : row.balanceMinor < 0 ? "text-red-700" : "text-slate-400"
              }`}>
                {row.balanceMinor > 0
                  ? `الرصيد التراكمي له: ${formatMoney(row.balanceMinor, row.currency)}`
                  : row.balanceMinor < 0
                    ? `مديونية على الطبيب للمركز: ${formatMoney(-row.balanceMinor, row.currency)}`
                    : "الرصيد التراكمي مسدّد"}
              </p>
              {row.dueMinor !== row.balanceMinor ? (
                <p className="mt-1 text-center text-[11px] text-slate-500">
                  نتيجة الفترة فقط: {row.dueMinor > 0
                    ? `له ${formatMoney(row.dueMinor, row.currency)}`
                    : row.dueMinor < 0
                      ? `زيادة مصروفة ${formatMoney(-row.dueMinor, row.currency)}`
                      : "صفر"}
                </p>
              ) : null}
              {row.balanceMinor > 0 ? (
                isPersonalOnly ? (
                  <div className="mt-2 rounded-xl bg-slate-50 py-2 text-center text-xs font-bold text-slate-600">
                    يُصرف من الاستقبال أو الإدارة بسند صرف عمولة
                  </div>
                ) : (
                  <a href="/finance" className="mt-2 block rounded-xl bg-brand-orange py-2 text-center text-xs font-bold text-white">
                    اصرف من الصندوق بسند عمولة
                  </a>
                )
              ) : null}
            </li>
          ))}
        </ul>
      )}

      {/* (COMM-DETAIL-1) التفصيل من المحرّك نفسه — والنسب الخاصة بالحالات للمدير وحده. */}
      <CommissionDetailPanel from={from} to={to} base={base} />
      {session?.role === "admin" ? <CommissionOverridesPanel today={today} /> : null}

      <p className="mt-4 text-center text-[11px] leading-relaxed text-slate-400">
        الفرق بين «على الفواتير» و«المستحق» هو المرضى الذين لم يدفعوا. الرصيد التراكمي
        يرحّل أي زيادة صُرفت للطبيب من الفترات السابقة؛ فلا تُدفع عمولة جديدة قبل تغطية
        مديونيته للمركز في العملة نفسها.
      </p>
    </main>
  );
}

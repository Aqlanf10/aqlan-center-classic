"use client";

import { useEffect, useState } from "react";
import { CLINIC_BASE_CURRENCY, CURRENCIES, CURRENCY_LABEL, formatMoney, type Currency } from "@/lib/money";
import { EXPENSE_CATEGORIES, EXPENSE_CATEGORY_LABEL, type ExpenseCategory } from "@/lib/expenses";
import { PrintMetadata } from "@/components/PrintDocument";
import { ReportPrintHeader, ReportPrintFooter } from "@/components/ReportPrintHeader";
import { PrintButton } from "@/components/PrintButton";
import { friendlyDateLong } from "@/lib/reminders";
import { addDays } from "@/lib/schedule";
import { PageHeader } from "@/components/PageHeader";
import { financeLinks } from "@/components/financeLinks";
import { useClinicToday } from "@/components/SettingsProvider";
import type { VisibleFinanceSummary } from "@/lib/finance-report-visibility";

/**
 * التقرير المالي — يومي وشهري بنفس الشاشة.
 *
 * الفرق بينهما تاريخان لا منطقان. وبناء شاشتين كان يعني رقمين مختلفين لنفس اليوم
 * حين يختلف الحسابان بسطر — وهو ما يجعل صاحب العيادة لا يصدّق أيًّا منهما.
 *
 * الصافي يظهر لمن يملك صلاحية الإيرادات والمصروفات والأرباح فقط: المقبوض ناقص المسترد ناقص المصروف. «الدخل»
 * وحده رقمٌ يخدع: عيادة قبضت مليونًا وصرفت تسعمئة ألف لم تربح مليونًا.
 */

export default function FinanceReportsPage() {
  // (TD-05) الأساس دستوري من الكود.
  const base: Currency = CLINIC_BASE_CURRENCY;
  const today = useClinicToday();
  const monthStart = `${today.slice(0, 7)}-01`;

  const [from, setFrom] = useState(today);
  const [to, setTo] = useState(today);
  const [loadedReport, setLoadedReport] = useState<{
    requestedFrom: string;
    requestedTo: string;
    summary: VisibleFinanceSummary;
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    async function load() {
      // An old report must not remain visible/printable during a new access check.
      setLoadedReport(null);
      setError(null);
      setLoading(true);
      try {
        const response = await fetch(`/api/finance/report?from=${from}&to=${to}`, {
          cache: "no-store", signal: controller.signal,
        });
        if (!active) return;
        if (response.status === 401 || response.status === 403) setLoadedReport(null);
        const payload = await response.json();
        if (!active) return;
        if (!response.ok) throw new Error(payload?.message ?? "تعذّر التحميل.");
        setLoadedReport({ requestedFrom: from, requestedTo: to, summary: payload as VisibleFinanceSummary });
      } catch (loadError) {
        if (!active) return;
        setLoadedReport(null);
        setError(loadError instanceof Error ? loadError.message : "تعذّر التحميل.");
      } finally {
        if (active) setLoading(false);
      }
    }
    void load();
    return () => { active = false; controller.abort(); };
  }, [from, to]);

  // A new date selection renders before its effect clears the previous result.
  // Bind values (including the print view) to the request that produced them,
  // rather than the server-normalized dates inside the response.
  const summary = loadedReport?.requestedFrom === from && loadedReport.requestedTo === to
    ? loadedReport.summary : null;
  const waitingForPeriod = loading || (loadedReport !== null && summary === null);
  const expenses = summary?.expenses;

  const presets: [string, string, string][] = [
    ["اليوم", today, today],
    ["أمس", addDays(today, -1), addDays(today, -1)],
    ["آخر ٧ أيام", addDays(today, -6), today],
    ["هذا الشهر", monthStart, today],
    ["الشهر الماضي", `${addDays(monthStart, -1).slice(0, 7)}-01`, addDays(monthStart, -1)],
  ];

  return (
    <main data-testid="finance-report" className="print-document-on-print mx-auto max-w-3xl p-4 pb-24 print:max-w-none print:p-0 print:bg-white">
      {/* ترويسة الطباعة: التقرير المالي كان يُطبع بلا اسمٍ ولا شعار — والورقة
          المالية أشد الأوراق حاجةً إلى هويةٍ تحمّل مسؤولية أرقامها. */}
      <div className="mb-3 hidden print:block" dir="rtl">
        <ReportPrintHeader title="التقرير المالي" subtitle="البيانات المالية المصرّح بعرضها" />
      </div>

      <div className="print:hidden"><PageHeader
        title="التقرير المالي"
        subtitle="البيانات المالية المصرّح بعرضها"
        links={[...financeLinks("/finance/reports"), { href: "/finance/commissions", label: "العمولات" }]}
      >
        {summary ? <PrintButton /> : null}
      </PageHeader></div>

      <div className="mb-3 flex flex-wrap gap-1.5 print:hidden">
        {presets.map(([label, start, end]) => (
          <button key={label} onClick={() => { setFrom(start); setTo(end); }}
            className={`rounded-xl border px-3 py-1.5 text-xs font-bold ${
              from === start && to === end ? "border-navy-800 bg-navy-800 text-white" : "border-slate-200 bg-white text-slate-600"
            }`}>
            {label}
          </button>
        ))}
      </div>

      <div className="mb-4 flex flex-wrap gap-2 print:hidden">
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

      {waitingForPeriod && !summary ? (
        <p className="rounded-2xl border border-slate-200 bg-white p-6 text-center text-sm text-slate-400">جارٍ التحميل…</p>
      ) : summary ? (
        <>
          <PrintMetadata printOnly className="mb-3 text-sm font-bold text-slate-600">
            <div className="line mb-3"><span className="hidden print:inline">الفترة</span><span>{summary.from === summary.to
              ? friendlyDateLong(summary.from)
              : `${friendlyDateLong(summary.from)} — ${friendlyDateLong(summary.to)}`}</span></div>
          </PrintMetadata>

          {/* (P-01/D-1) الصافي بالعملة الأساسية — المقبوض والمصروف مكافئان مسجّلان بسعر يومهما. */}
          {summary.netMinor !== undefined ? <section data-testid="finance-net" className={`mb-4 rounded-2xl border-2 p-4 text-center ${
            summary.netMinor >= 0 ? "border-emerald-300 bg-emerald-50" : "border-red-300 bg-red-50"
          }`}>
            <p className="text-2xl font-extrabold">{formatMoney(summary.netMinor, base)}</p>
            <p className="mt-1 text-[11px] font-bold text-slate-600">
              الصافي — المقبوض ناقص المسترد ناقص المصروف{summary.openingSettlements?.count ? " ناقص سداد الديون السابقة" : ""}
            </p>
          </section> : null}

          <section className="mb-4 grid grid-cols-2 gap-2" aria-label="الأرقام الرئيسية">
            <Stat label="قُبض (مكافئ أساسي)" value={formatMoney(summary.income.baseTotalMinor, base)} tone="good" />
            {expenses ? <Stat label="صُرف" value={formatMoney(expenses.baseTotalMinor, base)} tone="bad" /> : null}
          </section>
          {summary.openingSettlements && summary.openingSettlements.count > 0 ? (
            <p className="mb-4 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-bold text-amber-900" data-testid="opening-settlements">
              سداد ديون سابقة لبدء النظام: {formatMoney(summary.openingSettlements.baseTotalMinor, base)}
              {" "}({summary.openingSettlements.count} سند) — خرج من الصندوق (في الصافي) ولا يُحسب مصروفًا لهذه الفترة.
            </p>
          ) : null}

          {/* (P-01/D-1) المفوتر بكل عملة على حدة — الدلو هو الرقم، لا مكافئ ولا مزج. */}
          <section className="mb-4 rounded-2xl border border-slate-200 bg-white p-4">
            <h2 className="mb-2 text-sm font-bold">المفوتر بكل عملة</h2>
            <div className="grid gap-2 sm:grid-cols-3">
              {CURRENCIES.map((currency) => (
                <div key={currency} className="rounded-xl border border-slate-200 p-2 text-center">
                  <p className="text-sm font-extrabold">{formatMoney(summary.invoicedByCurrency[currency], currency)}</p>
                  <p className="text-[11px] text-slate-500">{CURRENCY_LABEL[currency]}</p>
                </div>
              ))}
            </div>
            <p className="mt-2 text-[11px] text-slate-400">
              {summary.invoiceCount} فاتورة لـ{summary.patientCount} مريضًا — كل عملة بدلوها، بلا تحويل بسعر اليوم
            </p>
          </section>

          <section className="mb-4 rounded-2xl border border-slate-200 bg-white p-4">
            <h2 className="mb-2 text-sm font-bold">المقبوض بكل عملة</h2>
            <div className="grid gap-2 sm:grid-cols-3">
              {CURRENCIES.map((currency) => (
                <div key={currency} className="rounded-xl border border-slate-200 p-2 text-center">
                  <p className="text-sm font-extrabold">{formatMoney(summary.income.byCurrency[currency], currency)}</p>
                  <p className="text-[11px] text-slate-500">{CURRENCY_LABEL[currency]}</p>
                </div>
              ))}
            </div>
            <p className="mt-2 text-[11px] text-slate-400">
              {summary.income.count} سند قبض · {summary.refunds.count} استرداد
              {summary.refunds.baseTotalMinor > 0 ? ` بقيمة ${formatMoney(summary.refunds.baseTotalMinor, base)}` : ""}
            </p>
          </section>

          {expenses ? <section data-testid="finance-expenses" className="mb-4 rounded-2xl border border-slate-200 bg-white p-4">
            <h2 className="mb-2 text-sm font-bold">المصروف حسب البند</h2>
            {expenses.count === 0 ? (
              <p className="text-center text-sm text-slate-400">لا مصروفات في هذه المدة.</p>
            ) : (
              <ul className="space-y-1">
                {EXPENSE_CATEGORIES.filter((category) => (expenses.byCategory[category] ?? 0) > 0)
                  .sort((a, b) => (expenses.byCategory[b] ?? 0) - (expenses.byCategory[a] ?? 0))
                  .map((category) => (
                    <li key={category} className="flex justify-between gap-3 text-sm">
                      <span className="text-slate-600">{EXPENSE_CATEGORY_LABEL[category as ExpenseCategory]}</span>
                      <span className="font-bold">{formatMoney(expenses.byCategory[category], base)}</span>
                    </li>
                  ))}
              </ul>
            )}
          </section> : null}

          <section className="rounded-2xl border border-slate-200 bg-white p-4">
            <h2 className="mb-2 text-sm font-bold">أكثر الخدمات دخلًا</h2>
            {summary.topServices.length === 0 ? (
              <p className="text-center text-sm text-slate-400">لا فواتير في هذه المدة.</p>
            ) : (
              <ul className="space-y-1">
                {summary.topServices.map((service) => (
                  <li key={`${service.name}-${service.currency}`} className="flex justify-between gap-3 text-sm">
                    <span className="truncate text-slate-600 print:whitespace-normal print:overflow-visible print:text-clip print:[overflow-wrap:anywhere] print:min-w-0">
                      {service.name} × {service.count} <span className="text-[10px] text-slate-400">({service.currency})</span>
                    </span>
                    <span className="shrink-0 font-bold">{formatMoney(service.totalMinor, service.currency)}</span>
                  </li>
                ))}
              </ul>
            )}
            <p className="mt-2 text-[11px] text-slate-400">
              {summary.invoiceCount} فاتورة لـ{summary.patientCount} مريضًا — مرتّبة داخل كل عملة، والخدمة نفسها بعملتين سطران
            </p>
          </section>
        </>
      ) : null}
      {summary ? <div className="hidden print:block"><ReportPrintFooter /></div> : null}
    </main>
  );
}

function Stat({ label, value, tone = "calm" }: { label: string; value: string; tone?: "calm" | "good" | "bad" }) {
  const tones = {
    calm: "border-slate-200 bg-white text-navy-900",
    good: "border-emerald-200 bg-emerald-50 text-emerald-800",
    bad: "border-red-200 bg-red-50 text-red-700",
  } as const;
  return (
    <div className={`rounded-2xl border p-3 text-center ${tones[tone]}`}>
      <p className="text-sm font-extrabold">{value}</p>
      <p className="text-[11px] font-bold opacity-70">{label}</p>
    </div>
  );
}

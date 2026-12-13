"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { CURRENCIES, formatMoney, type Currency } from "@/lib/money";
import { toWhatsAppNumber } from "@/lib/reminders";
import type { LabDeliveryRisk } from "@/lib/lab-reconciliation";
import { useSession } from "@/components/SessionProvider";
import { pageVisibleToRole } from "@/lib/role-routes";
import { sumLabNetBalances, type LabBalanceReadState } from "@/lib/lab-balance-overview";
import { LabNetAmounts } from "./LabNetAmounts";

export interface DebtPatientRow {
  patientId: number;
  patientName: string;
  phone: string | null;
  /** (P-01/D-1) عملة الصف — دلو واحد؛ المريض بعملتين يظهر صفين. */
  currency: Currency;
  billedMinor: number;
  openingMinor: number;
  collectedMinor: number;
  dueMinor: number;
  oldestUnpaidDate: string | null;
  ageDays: number;
}

export interface LabSummaryRow {
  partyId: number;
  partyName: string;
  currency: Currency;
  phone: string | null;
  activeOrdersCount: number;
  unsettledOrdersCount: number;
}

interface ReceivablesLabsTabProps {
  canMutate: boolean;
  canCollect?: boolean;
  canReconcile?: boolean;
  debtRows: DebtPatientRow[];
  baseCurrency: Currency;
  clinicName: string;
  clinicPhone?: string | null;
  labSummaries: LabSummaryRow[];
  labBalanceState: LabBalanceReadState;
  onReloadLabBalances: () => void;
  labRisks: LabDeliveryRisk[];
  onOpenCollectForPatient: (patient: { id: number; name: string; dueMinor: number; currency: Currency }) => void;
  onOpenLabReconcileForParty: (partyId: number) => void;
}

const AGING_BUCKETS: [string, number, number][] = [
  ["أقل من شهر", 0, 30],
  ["١ – ٣ أشهر", 31, 90],
  ["٣ – ٦ أشهر", 91, 180],
  ["أكثر من ٦ أشهر", 181, Number.MAX_SAFE_INTEGER],
];

export function ReceivablesLabsTab({
  canMutate,
  canCollect = canMutate,
  canReconcile = canMutate,
  debtRows,
  clinicName,
  clinicPhone,
  labSummaries,
  labBalanceState,
  onReloadLabBalances,
  labRisks,
  onOpenCollectForPatient,
  onOpenLabReconcileForParty,
}: ReceivablesLabsTabProps) {
  const [agingFilter, setAgingFilter] = useState<number | null>(null);
  const [patientSearch, setPatientSearch] = useState("");
  const [showRiskBanner, setShowRiskBanner] = useState(true);

  // (P-01/D-1) إجماليات أعمار الديون داخل كل عملة — لا رقمٌ واحد يمزج الدلاء.
  const agingTotals = useMemo(() => {
    const bucketTotals = AGING_BUCKETS.map(
      () => ({ YER: 0, SAR: 0, USD: 0 }) as Record<Currency, number>,
    );
    const total = { YER: 0, SAR: 0, USD: 0 } as Record<Currency, number>;
    for (const row of debtRows) {
      total[row.currency] += row.dueMinor;
      const idx = AGING_BUCKETS.findIndex(
        ([, min, max]) => row.ageDays >= min && row.ageDays <= max
      );
      if (idx >= 0) bucketTotals[idx][row.currency] += row.dueMinor;
    }
    return { bucketTotals, total };
  }, [debtRows]);

  const recordText = (record: Record<Currency, number>): string =>
    CURRENCIES.filter((currency) => record[currency] !== 0)
      .map((currency) => formatMoney(record[currency], currency))
      .join(" · ") || "—";

  // تصفية المرضى المدينين
  const filteredPatients = useMemo(() => {
    return debtRows.filter((row) => {
      if (agingFilter !== null) {
        const [, min, max] = AGING_BUCKETS[agingFilter];
        if (row.ageDays < min || row.ageDays > max) return false;
      }
      if (patientSearch.trim()) {
        const q = patientSearch.toLowerCase();
        const matchesName = row.patientName.toLowerCase().includes(q);
        const matchesPhone = row.phone && row.phone.includes(q);
        if (!matchesName && !matchesPhone) return false;
      }
      return true;
    });
  }, [debtRows, agingFilter, patientSearch]);


  return (
    <div className="space-y-6">
      {/* ⚠️ إنذار مبكر: تضارب مواعيد المرضى مع أعمال المعامل غير المستلمة */}
      {labRisks.length > 0 && showRiskBanner ? (
        <section
          aria-label="إنذار استباقي لتكامل المعمل والمواعيد"
          className="overflow-hidden rounded-3xl border border-amber-300 bg-gradient-to-r from-amber-50/95 via-orange-50/90 to-rose-50/95 p-4 sm:p-5 shadow-xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-amber-200/80 pb-3">
            <div className="flex items-center gap-3">
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-amber-500 text-white text-xl shadow-xs animate-bounce">
                🚨
              </span>
              <div>
                <div className="flex items-center gap-2">
                  <h3 className="text-sm sm:text-base font-black text-slate-900">
                    إنذار سريري مالي مبكر: مواعيد قادمة لمرضى وأعمال المعمل لم تصل بعد!
                  </h3>
                  <span className="rounded-full bg-rose-600 px-2.5 py-0.5 text-[11px] font-black text-white">
                    {labRisks.length} حالات في النافذة المحمّلة
                  </span>
                </div>
                <p className="text-xs text-slate-600 font-medium mt-0.5">
                  المخاطر من نافذة تصل إلى 300 أمر على مستوى المركز؛ ليست حصراً كاملاً لمخاطر التسليم.
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <Link
                href="/lab"
                prefetch={false}
                className="rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-50"
              >
                سجل المختبر السريري 🦷
              </Link>
              <button
                type="button"
                onClick={() => setShowRiskBanner(false)}
                className="rounded-xl p-1.5 text-slate-400 hover:bg-slate-200/60 hover:text-slate-600 font-bold"
                title="إخفاء التنبيه مؤقتاً"
              >
                ✕
              </button>
            </div>
          </div>

          <div className="mt-3.5 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {labRisks.map((risk) => (
              <div
                key={`${risk.labOrderId}-${risk.appointmentId}`}
                className="flex flex-col justify-between rounded-2xl border border-amber-200/90 bg-white/95 p-3.5 shadow-2xs"
              >
                <div>
                  <div className="flex items-start justify-between gap-2 mb-1.5">
                    <Link
                      href={`/patients/${risk.patientId}`}
                      prefetch={false}
                      className="font-black text-xs text-slate-900 hover:text-brand-orange truncate underline decoration-slate-200"
                    >
                      👤 {risk.patientName}
                    </Link>
                    <span
                      className={`rounded-md px-1.5 py-0.5 text-[10px] font-extrabold ${
                        risk.riskLevel === "critical"
                          ? "bg-rose-100 text-rose-800"
                          : "bg-amber-100 text-amber-800"
                      }`}
                    >
                      {risk.riskLevel === "critical" ? "حرج: اليوم/غداً" : "تنبيه تسليم"}
                    </span>
                  </div>

                  <p className="text-xs font-bold text-slate-800 mb-1">
                    🦷 {risk.workType} · معمل {risk.labName}
                  </p>

                  <div className="flex items-center justify-between text-[10px] text-slate-500 mb-2 font-mono">
                    <span>📅 الموعد: {risk.appointmentDate} ({risk.appointmentTime})</span>
                    <span>المطلوب: {risk.dueDate}</span>
                  </div>

                  <p className="text-[11px] font-medium text-amber-950 bg-amber-50/80 rounded-xl p-2 mb-2 border border-amber-200/60">
                    {risk.riskMessage}
                  </p>
                </div>

                <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-100">
                  {risk.labPhone ? (
                    <a
                      href={`tel:${risk.labPhone}`}
                      className="text-[11px] font-bold text-sky-700 hover:underline"
                    >
                      اتصال بالمعمل 📞
                    </a>
                  ) : (
                    <span />
                  )}
                  {canReconcile ? <button
                    type="button"
                    onClick={() => {
                      const lab = labSummaries.find((l) => l.partyName === risk.labName);
                      if (lab) onOpenLabReconcileForParty(lab.partyId);
                    }}
                    className="text-[10px] font-black text-navy-900 bg-slate-100 hover:bg-slate-200 px-2.5 py-1.5 rounded-lg transition-colors"
                  >
                    تسوية كشف المعمل 📑
                  </button> : null}
                </div>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {/* القسم الأول: ذمم وديون المرضى (Accounts Receivable) */}
      <section className="rounded-3xl border border-slate-200 bg-white p-5 shadow-xs">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-3">
          <div>
            <div className="flex items-center gap-2">
              <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-blue-100 text-blue-800 text-sm font-black">
                👥
              </span>
              <h3 className="text-base font-black text-navy-900">
                مديونيات المرضى ودورة التحصيل (AR)
              </h3>
            </div>
            <p className="text-xs text-slate-500 mt-0.5">
              متابعة أرصدة المرضى، أعمار الديون، والتحصيل المباشر بنقرة واحدة
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Link
              href="/finance/debts"
              prefetch={false}
              className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-bold text-navy-900 hover:bg-slate-100"
            >
              أعمار الديون التفصيلية ↗
            </Link>
            <Link
              href="/finance/plans"
              prefetch={false}
              className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-bold text-navy-900 hover:bg-slate-100"
            >
              خطط الأقساط العلاجية ↗
            </Link>
          </div>
        </div>

        {/* فلاتر أعمار الديون الأربعة */}
        <div className="mb-4 grid grid-cols-2 gap-2 sm:grid-cols-5">
          <button
            type="button"
            onClick={() => setAgingFilter(null)}
            className={`rounded-2xl border p-2.5 text-right transition-all ${
              agingFilter === null
                ? "border-navy-900 bg-navy-900 text-white shadow-xs"
                : "border-slate-200 bg-slate-50/80 hover:bg-slate-100 text-slate-700"
            }`}
          >
            <span className="block text-[10px] font-medium opacity-80">كافة المديونيات</span>
            <span className="block text-sm font-mono font-black">
              {recordText(agingTotals.total)}
            </span>
            <span className="text-[10px] font-bold">({debtRows.length} صفًا)</span>
          </button>

          {AGING_BUCKETS.map(([label], idx) => {
            const isSelected = agingFilter === idx;
            return (
              <button
                key={label}
                type="button"
                onClick={() => setAgingFilter(idx)}
                className={`rounded-2xl border p-2.5 text-right transition-all ${
                  isSelected
                    ? "border-brand-orange bg-brand-orange text-white shadow-xs"
                    : "border-slate-200 bg-slate-50/80 hover:bg-slate-100 text-slate-700"
                }`}
              >
                <span className="block text-[10px] font-medium opacity-80">{label}</span>
                <span className="block text-sm font-mono font-black">
                  {recordText(agingTotals.bucketTotals[idx])}
                </span>
                <span className="text-[10px] font-bold">
                  ({debtRows.filter((r) => {
                    const [, min, max] = AGING_BUCKETS[idx];
                    return r.ageDays >= min && r.ageDays <= max;
                  }).length} مريض)
                </span>
              </button>
            );
          })}
        </div>

        {/* حقل البحث بالاسم أو الهاتف */}
        <div className="mb-3">
          <input
            value={patientSearch}
            onChange={(e) => setPatientSearch(e.target.value)}
            placeholder="بحث باسم المريض أو رقم الهاتف…"
            className="w-full rounded-xl border border-slate-200 bg-slate-50/50 px-3 py-2 text-xs font-medium outline-none focus:border-blue-500 focus:bg-white"
          />
        </div>

        {/* جدول المرضى المدينين */}
        {filteredPatients.length === 0 ? (
          <div className="rounded-2xl border border-slate-100 bg-slate-50 p-6 text-center text-xs text-slate-400">
            {patientSearch || agingFilter !== null
              ? "لا توجد مديونيات مطابقة لمعايير البحث المحددة."
              : "لا توجد مديونيات معلقة على المرضى حالياً."}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-right text-xs">
              <thead>
                <tr className="border-b border-slate-200/80 text-slate-500 font-bold">
                  <th className="pb-2.5 ps-2">المريض</th>
                  <th className="pb-2.5">المفوتر</th>
                  <th className="pb-2.5">المحصل</th>
                  <th className="pb-2.5">المستحق (الدين)</th>
                  <th className="pb-2.5">عمر الدين</th>
                  <th className="pb-2.5 text-center">الإجراء المالي المباشر</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredPatients.slice(0, 15).map((row) => {
                  const waPhone = toWhatsAppNumber(row.phone);
                  const waText = encodeURIComponent(
                    `مرحبًا ${row.patientName}، تحية طيبة من ${clinicName}.\nنود تذكيركم بلطف بوجود رصيد مستحق بقيمة ${formatMoney(
                      row.dueMinor,
                      row.currency
                    )} عن الخدمات المقدمة لكم.\nيسعدنا تواصلكم لترتيب السداد، ودمتم بصحة وعافية.${
                      clinicPhone ? `\nللتواصل: ${clinicPhone}` : ""
                    }`
                  );

                  return (
                    <tr key={`${row.patientId}-${row.currency}`} className="hover:bg-slate-50/80 transition-colors">
                      <td className="py-2.5 ps-2">
                        <PatientRowName patientId={row.patientId} patientName={row.patientName} />
                        {row.phone ? (
                          <span className="block text-[10px] text-slate-500 font-mono">
                            {row.phone}
                          </span>
                        ) : null}
                      </td>
                      <td className="py-2.5 font-mono text-slate-600">
                        {formatMoney(row.billedMinor, row.currency)}
                      </td>
                      <td className="py-2.5 font-mono text-emerald-700 font-bold">
                        {formatMoney(row.collectedMinor, row.currency)}
                      </td>
                      <td className="py-2.5 font-mono text-rose-700 font-black">
                        {formatMoney(row.dueMinor, row.currency)}
                      </td>
                      <td className="py-2.5 font-mono text-[11px] text-slate-500">
                        <span
                          className={`rounded-md px-1.5 py-0.5 text-[10px] font-bold ${
                            row.ageDays > 90
                              ? "bg-rose-100 text-rose-800"
                              : row.ageDays > 30
                              ? "bg-amber-100 text-amber-800"
                              : "bg-slate-100 text-slate-700"
                          }`}
                        >
                          {row.ageDays} يوم
                        </span>
                      </td>
                      <td className="py-2.5 text-center">
                        <div className="flex items-center justify-center gap-1.5">
                          {/* زر التحصيل بنقرة واحدة */}
                          {canCollect ? <button
                            type="button"
                            onClick={() =>
                              onOpenCollectForPatient({
                                id: row.patientId,
                                name: row.patientName,
                                dueMinor: row.dueMinor,
                                currency: row.currency,
                              })
                            }
                            className="flex items-center gap-1 rounded-xl bg-emerald-600 px-2.5 py-1 text-[11px] font-black text-white hover:bg-emerald-700 shadow-2xs transition-colors"
                          >
                            <span>💳</span>
                            <span>تحصيل</span>
                          </button> : null}

                          {/* زر واتساب */}
                          {waPhone ? (
                            <a
                              href={`https://wa.me/${waPhone}?text=${waText}`}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="flex items-center gap-1 rounded-xl border border-emerald-300 bg-emerald-50 px-2 py-1 text-[11px] font-bold text-emerald-800 hover:bg-emerald-100 transition-colors"
                            >
                              <span>💬</span>
                              <span>تذكير</span>
                            </a>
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
      </section>

      {/* Canonical whole-party net balances are independent of loaded clinical counts. */}
      {labBalanceState.phase !== "unavailable" ? <section aria-label="أرصدة المختبرات" className="rounded-3xl border border-slate-200 bg-white p-5 shadow-xs">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-3">
          <div>
            <h3 className="text-base font-black text-navy-900">صافي أرصدة المختبرات بكل عملة</h3>
            <p className="mt-1 text-xs text-slate-600">الموجب علينا للمختبر؛ السالب رصيد لنا لديه. هذه أرصدة حساب الجهة كاملة وليست اقتراح دفع للأوامر المحددة.</p>
            <p className="mt-1 text-xs text-slate-600">قد تتقابل الديون والأرصدة بين المختبرات فيصبح الصافي صفراً؛ راجع كل مختبر أدناه.</p>
          </div>
          <div className="flex items-center gap-2">
            <button type="button" onClick={onReloadLabBalances} disabled={labBalanceState.phase === "loading"}
              className="rounded-xl border border-purple-200 px-3 py-2 text-xs font-bold text-purple-900 disabled:opacity-50">تحديث أرصدة المختبرات</button>
            <Link href="/finance/lab-accounting" prefetch={false} className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-bold text-navy-900 hover:bg-slate-100">
              كشوفات المختبرات الموسعة ↗
            </Link>
          </div>
        </div>
        {labBalanceState.phase !== "ready" ? <p role="status" className="rounded-xl bg-slate-50 p-4 text-sm">
          {labBalanceState.phase === "loading" ? "جارٍ التحقق من أرصدة المختبرات…" : "تعذّر التحقق من أرصدة المختبرات؛ هذا لا يعني أن الرصيد صفر."}
        </p> : <>
          <div className="mb-4 rounded-xl bg-purple-50 p-3 text-sm text-purple-950">
            <p className="mb-1 font-bold">إجمالي صافي الأرصدة بكل عملة</p>
            <LabNetAmounts buckets={sumLabNetBalances(labBalanceState.data.labs)} />
          </div>
          {labBalanceState.data.labs.length === 0 ? <p className="text-sm text-slate-600">لا توجد مختبرات في القائمة المقروءة.</p> :
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {labBalanceState.data.labs.map((lab) => {
                const clinical = labSummaries.find((row) => row.partyId === lab.partyId);
                return <div key={lab.partyId} className="flex flex-col justify-between rounded-2xl border border-slate-200 bg-slate-50/50 p-4">
                  <div>
                    <h4 className="text-sm font-black text-navy-900">{lab.partyName}</h4>
                    {lab.phone ? <a href={`tel:${lab.phone}`} className="text-xs text-slate-500">{lab.phone}</a> : null}
                    <p className="mb-1 mt-3 text-xs text-slate-600">صافي رصيد حساب المختبر بكل عملة</p>
                    <LabNetAmounts buckets={lab.partyNetBalance.byCurrency} />
                    {clinical ? <div className="mt-3 space-y-1 text-[11px] text-slate-500">
                      <p>الأعمال النشطة ضمن النافذة المحمّلة: {clinical.activeOrdersCount}</p>
                      <p>علامات غير «مدفوع» ضمن النافذة المحمّلة: {clinical.unsettledOrdersCount}</p>
                      <p>نافذة حتى 300 أمر على مستوى المركز؛ هذه حالات مسجلة ولا تثبت وجود دين أو سداده.</p>
                    </div> : null}
                  </div>
                  {canReconcile ? <button type="button" onClick={() => onOpenLabReconcileForParty(lab.partyId)}
                    className="mt-3 w-full rounded-xl bg-purple-700 py-2 text-xs font-bold text-white hover:bg-purple-800">مقارنة أوامر المختبر</button> : null}
                </div>;
              })}
            </div>}
        </>}
      </section> : <div>
        <Link href="/finance/lab-accounting" prefetch={false} className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-bold text-navy-900 hover:bg-slate-100">
          كشوفات المختبرات الموسعة ↗
        </Link>
      </div>}

      {/* القسم الثالث: بنود المصروفات التشغيلية والجهات */}
      <section className="rounded-3xl border border-slate-200 bg-white p-5 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h4 className="text-xs font-black text-navy-900">
              بنود المصروفات التشغيلية والموازنات (OPEX)
            </h4>
            <p className="text-[11px] text-slate-500">
              رقابة الموازنات التقديرية التشغيلية الشهرية ونسب الانحراف وسجلات الموردين
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Link
              href="/finance/expense-categories"
              prefetch={false}
              className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-bold text-navy-900 hover:bg-slate-100"
            >
              بنود وموازنات المصروفات ↗
            </Link>
            <Link
              href="/finance/parties"
              prefetch={false}
              className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-bold text-navy-900 hover:bg-slate-100"
            >
              سجل الجهات والموردين ↗
            </Link>
          </div>
        </div>
      </section>
    </div>
  );
}

function PatientRowName({ patientId, patientName }: { patientId: number; patientName: string }) {
  const session = useSession();
  if (!pageVisibleToRole(session?.role, `/patients/${patientId}`, session?.permissions?.financeAccess)) {
    return <span className="font-black text-navy-900">{patientName}</span>;
  }
  return (
    <Link
      href={`/patients/${patientId}`}
      prefetch={false}
      className="font-black text-navy-900 hover:text-brand-orange underline decoration-slate-200"
    >
      {patientName}
    </Link>
  );
}

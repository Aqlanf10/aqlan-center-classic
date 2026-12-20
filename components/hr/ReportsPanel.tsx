"use client";

import { quotedCsvCell } from "@/lib/csv";
import { useCallback, useEffect, useRef, useState } from "react";
import { Download, Printer, RefreshCw } from "lucide-react";
import { useHrReadEpoch } from "./useHrReadEpoch";
import { formatAmount, CURRENCY_SHORT, type Currency } from "@/lib/money";
import { HR_DEPARTMENT_LABEL, type HrDepartment } from "@/lib/hr-shared";

interface HrReportData {
  staffSummary: {
    totalStaff: number;
    activeStaff: number;
    suspendedStaff?: number;
    endedStaff?: number;
    departmentBreakdown: Record<string, number>;
    departmentActiveBreakdown?: Record<string, number>;
  };
  contractsSummary?: {
    activeContractsCount: number;
    futureApprovedContractsCount?: number;
    draftContractsCount: number;
    endedContractsCount?: number;
  };
  expiringContracts: {
    id: string;
    staffId: string;
    staffName: string;
    contractNumber: string;
    endDate: string;
    daysRemaining: number;
  }[];
  attendanceExceptions: {
    date: string;
    presentTodayCount?: number;
    latePunchesCount: number;
    incompletePunchesCount: number;
    pendingCorrectionsCount?: number;
    totalOvertimeHours: number;
  };
  leaveSummary: {
    totalApprovedLeaves: number;
    pendingRequestsCount: number;
    onLeaveTodayCount?: number;
    consumedDaysThisYear: number;
  };
  payrollSummaryByCurrency?: {
    currency: string;
    totalNetDue: number;
    totalDisbursed: number;
    totalRemainingPayable: number;
  }[] | null;
}

export const METRIC_UNAVAILABLE_LABEL = "غير متاح";

/** يميّز بين الصفر الفعلي (0) والقيمة غير المتوفرة أو غير المصرّح بعرضها (null/undefined). */
export function formatHrReportMetric(value: number | null | undefined, unit?: string): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return METRIC_UNAVAILABLE_LABEL;
  return unit ? `${value} ${unit}` : String(value);
}

function departmentLabel(code: string): string {
  return (HR_DEPARTMENT_LABEL as Record<string, string>)[code as HrDepartment] || code;
}

export function HrReportsPanel() {
  const readEpoch = useHrReadEpoch();
  const sequence = useRef(0);
  const [report, setReport] = useState<HrReportData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadReport = useCallback(async () => {
    const current = ++sequence.current;
    setLoading(true);
    try {
      const res = await fetch("/api/hr/reports", { cache: "no-store" });
      if (!res.ok) throw new Error("تعذّر استخراج تقارير الموارد البشرية.");
      const data = await res.json();
      if (current !== sequence.current) return;
      setReport(data);
      setError(null);
    } catch (err: any) {
      if (current !== sequence.current) return;
      setError(err?.message || "حدث خطأ أثناء تحميل التقارير.");
    } finally {
      if (current === sequence.current) setLoading(false);
    }
  }, []);

  const invalidateRead = useCallback(() => {
    sequence.current++;
  }, []);

  useEffect(() => {
    void loadReport();
    return invalidateRead;
  }, [loadReport, readEpoch, invalidateRead]);

  const exportSummaryCsv = () => {
    if (!report) return;
    const payrollRows: string[][] = Array.isArray(report.payrollSummaryByCurrency)
      ? report.payrollSummaryByCurrency.flatMap((p) => {
          const curr = p.currency as Currency;
          return [
            ["مسير الرواتب", "إجمالي المستحق الصافي", formatAmount(p.totalNetDue, curr), curr],
            ["مسير الرواتب", "إجمالي المصروف نقدًا", formatAmount(p.totalDisbursed, curr), curr],
            ["مسير الرواتب", "المتبقي ذمة دائنة", formatAmount(p.totalRemainingPayable, curr), curr],
          ];
        })
      : [["مسير الرواتب", "ملخص الرواتب والذمم", METRIC_UNAVAILABLE_LABEL, "—"]];

    const rows: string[][] = [
      ["القسم / البند", "المؤشر", "القيمة", "العملة"],
      ["الطاقم", "إجمالي الطاقم", formatHrReportMetric(report.staffSummary.totalStaff), "—"],
      ["الطاقم", "نشط على رأس العمل", formatHrReportMetric(report.staffSummary.activeStaff), "—"],
      ["الطاقم", "موقوف مؤقتًا", formatHrReportMetric(report.staffSummary.suspendedStaff), "—"],
      ["الطاقم", "منتهي الخدمة", formatHrReportMetric(report.staffSummary.endedStaff), "—"],
      ["العقود", "العقود السارية الآن", formatHrReportMetric(report.contractsSummary?.activeContractsCount), "—"],
      ["العقود", "عقود معتمدة مستقبلية", formatHrReportMetric(report.contractsSummary?.futureApprovedContractsCount), "—"],
      ["العقود", "مسودات العقود", formatHrReportMetric(report.contractsSummary?.draftContractsCount), "—"],
      ["العقود", "عقود منتهية أو مُنهاة", formatHrReportMetric(report.contractsSummary?.endedContractsCount), "—"],
      ["العقود", "عقود تنتهي خلال 30 يومًا", formatHrReportMetric(report.expiringContracts.length), "—"],
      ["الحضور", `حضور اليوم (${report.attendanceExceptions.date})`, formatHrReportMetric(report.attendanceExceptions.presentTodayCount), "—"],
      ["الحضور", "بصمات ناقصة اليوم", formatHrReportMetric(report.attendanceExceptions.incompletePunchesCount), "—"],
      ["الحضور", "حالات تأخير اليوم", formatHrReportMetric(report.attendanceExceptions.latePunchesCount), "—"],
      ["الحضور", "طلبات تصحيح معلقة", formatHrReportMetric(report.attendanceExceptions.pendingCorrectionsCount), "—"],
      ["الإجازات", "طلبات إجازة قيد المراجعة", formatHrReportMetric(report.leaveSummary.pendingRequestsCount), "—"],
      ["الإجازات", "مجازون اليوم", formatHrReportMetric(report.leaveSummary.onLeaveTodayCount), "—"],
      ["الإجازات", "الأيام المستهلكة هذا العام", formatHrReportMetric(report.leaveSummary.consumedDaysThisYear), "—"],
      ...payrollRows,
    ];
    const csv =
      "\uFEFF" + rows.map((row) => row.map(quotedCsvCell).join(",")).join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `hr-executive-report-${report.attendanceExceptions.date}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  if (loading) {
    return <div className="py-12 text-center text-sm text-navy-500">جاري استخراج بيانات التقارير...</div>;
  }

  if (error || !report) {
    return (
      <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-700">
        {error || "تعذّر تحميل التقارير."}
      </div>
    );
  }

  const departmentEntries = Object.entries(report.staffSummary.departmentBreakdown || {}).sort(
    (a, b) => b[1] - a[1],
  );
  const totalStaffSafe = Math.max(report.staffSummary.totalStaff, 1);

  return (
    <section aria-label="تقارير الموارد البشرية الشاملة" className="space-y-6">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-bold text-navy-900">التقرير التنفيذي للموارد البشرية والالتزامات</h2>
          <p className="text-xs text-navy-500">
            تاريخ الرصد التشغيلي: <span className="font-mono tabular-nums" dir="ltr">{report.attendanceExceptions.date}</span>
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void loadReport()}
            className="inline-flex items-center gap-1.5 rounded-xl border border-navy-200 bg-white px-3 py-2 text-xs font-semibold whitespace-nowrap shrink-0 text-navy-700 hover:bg-navy-50"
          >
            <RefreshCw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>تحديث البيانات</span>
          </button>
          <button
            type="button"
            onClick={exportSummaryCsv}
            className="inline-flex items-center gap-1.5 rounded-xl border border-navy-200 bg-white px-3 py-2 text-xs font-semibold whitespace-nowrap shrink-0 text-navy-700 hover:bg-navy-50"
          >
            <Download className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>تصدير CSV</span>
          </button>
          <button
            type="button"
            onClick={() => window.print()}
            className="inline-flex items-center gap-1.5 rounded-xl bg-navy-800 px-3.5 py-2 text-xs font-semibold whitespace-nowrap shrink-0 text-white hover:bg-navy-700"
          >
            <Printer className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>طباعة التقرير</span>
          </button>
        </div>
      </div>

      {/* 1. Executive Summary Cards */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div className="rounded-2xl border border-navy-100 bg-white p-4 shadow-sm">
          <div className="text-xs font-semibold text-navy-500">إجمالي الطاقم</div>
          <div className="mt-1 text-2xl font-bold tabular-nums text-navy-900">{report.staffSummary.totalStaff}</div>
          <div className="mt-1 text-xs tabular-nums text-emerald-700">
            {report.staffSummary.activeStaff} نشط على رأس العمل
            {(report.staffSummary.suspendedStaff ?? 0) > 0 && ` · ${report.staffSummary.suspendedStaff} موقوف`}
          </div>
        </div>

        <div className="rounded-2xl border border-amber-100 bg-amber-50/50 p-4 shadow-sm">
          <div className="text-xs font-semibold text-amber-800">عقود تنتهي قريباً (30 يوماً)</div>
          <div className="mt-1 text-2xl font-bold tabular-nums text-amber-900">{report.expiringContracts.length}</div>
          <div className="mt-1 text-xs tabular-nums text-amber-700">
            {report.contractsSummary
              ? `${report.contractsSummary.activeContractsCount} سارٍ الآن · ${formatHrReportMetric(report.contractsSummary.futureApprovedContractsCount)} مستقبلي · ${report.contractsSummary.draftContractsCount} مسودة`
              : METRIC_UNAVAILABLE_LABEL}
          </div>
        </div>

        <div className="rounded-2xl border border-navy-100 bg-white p-4 shadow-sm">
          <div className="text-xs font-semibold text-navy-500">استثناءات الدوام اليوم</div>
          <div className="text-xs font-mono tabular-nums text-navy-500" dir="ltr">
            {report.attendanceExceptions.date}
          </div>
          <div className="mt-1 text-2xl font-bold tabular-nums text-navy-900">
            {report.attendanceExceptions.incompletePunchesCount}
          </div>
          <div className="mt-1 text-xs tabular-nums text-rose-600">
            بصمة ناقصة ({report.attendanceExceptions.latePunchesCount} تأخير)
          </div>
        </div>

        <div className="rounded-2xl border border-navy-100 bg-white p-4 shadow-sm">
          <div className="text-xs font-semibold text-navy-500">طلبات إجازة قيد الانتظار</div>
          <div className="mt-1 text-2xl font-bold tabular-nums text-navy-900">
            {report.leaveSummary.pendingRequestsCount}
          </div>
          <div className="mt-1 text-xs tabular-nums text-navy-500">
            إجمالي الأيام المستهلكة: {report.leaveSummary.consumedDaysThisYear}
          </div>
        </div>
      </div>

      {/* 2. Workforce Distribution & Operational Pulse */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {/* Department Breakdown */}
        <div className="rounded-2xl border border-navy-100 bg-white p-4 shadow-sm">
          <h3 className="mb-3 font-bold text-navy-900">توزيع القوى العاملة حسب القسم</h3>
          {departmentEntries.length === 0 ? (
            <div className="p-4 text-center text-xs text-navy-400">لا توجد بيانات أقسام مسجلة بعد.</div>
          ) : (
            <div className="space-y-3">
              {departmentEntries.map(([dept, total]) => {
                const activeInDept = report.staffSummary.departmentActiveBreakdown?.[dept];
                const pct = Math.min(100, Math.round((total / totalStaffSafe) * 100));
                return (
                  <div key={dept} className="space-y-1">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-semibold text-navy-800">{departmentLabel(dept)}</span>
                      <span className="tabular-nums text-navy-600">
                        {typeof activeInDept === "number" ? (
                          <>
                            <strong className="text-navy-900">{activeInDept}</strong> نشط من {total} ({pct}%)
                          </>
                        ) : (
                          <>
                            {total} موظف ({pct}%) · النشط: {METRIC_UNAVAILABLE_LABEL}
                          </>
                        )}
                      </span>
                    </div>
                    <div className="h-2 w-full overflow-hidden rounded-full bg-slate-100">
                      <div
                        className="h-full rounded-full bg-navy-800 transition-opacity duration-150"
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Daily Operational Attendance & Leave Pulse */}
        <div className="rounded-2xl border border-navy-100 bg-white p-4 shadow-sm">
          <h3 className="mb-3 font-bold text-navy-900">النبض التشغيلي للدوام والإجازات</h3>
          <dl className="divide-y divide-navy-100 text-xs">
            <div className="flex items-center justify-between py-2.5">
              <dt className="text-navy-600">الحاضرون المسجلون اليوم</dt>
              <dd className="font-mono font-bold tabular-nums text-emerald-700">
                {formatHrReportMetric(report.attendanceExceptions.presentTodayCount, "موظف")}
              </dd>
            </div>
            <div className="flex items-center justify-between py-2.5">
              <dt className="text-navy-600">المجازون في تاريخ اليوم</dt>
              <dd className="font-mono font-bold tabular-nums text-blue-700">
                {formatHrReportMetric(report.leaveSummary.onLeaveTodayCount, "موظف")}
              </dd>
            </div>
            <div className="flex items-center justify-between py-2.5">
              <dt className="text-navy-600">طلبات تصحيح البصمة المعلقة للمراجعة</dt>
              <dd className="font-mono font-bold tabular-nums text-amber-700">
                {formatHrReportMetric(report.attendanceExceptions.pendingCorrectionsCount, "طلب")}
              </dd>
            </div>
            <div className="flex items-center justify-between py-2.5">
              <dt className="text-navy-600">إجمالي الساعات الإضافية اليوم</dt>
              <dd className="font-mono font-bold tabular-nums text-navy-900">
                {report.attendanceExceptions.totalOvertimeHours} ساعة
              </dd>
            </div>
            <div className="flex items-center justify-between py-2.5">
              <dt className="text-navy-600">إجمالي طلبات الإجازات المعتمدة</dt>
              <dd className="font-mono font-bold tabular-nums text-navy-900">
                {report.leaveSummary.totalApprovedLeaves} إجازة
              </dd>
            </div>
          </dl>
        </div>
      </div>

      {/* 3. Expiring Contracts Table */}
      <div className="rounded-2xl border border-navy-100 bg-white p-4 shadow-sm">
        <div className="mb-3 flex items-center justify-between">
          <h3 className="font-bold text-navy-900">العقود التي تنتهي خلال 30 يوماً</h3>
          <span className="text-xs font-bold tabular-nums text-amber-800">
            {report.expiringContracts.length} عقد
          </span>
        </div>

        {report.expiringContracts.length === 0 ? (
          <div className="p-4 text-center text-xs text-navy-400">لا توجد عقود تقترب من الانتهاء حالياً.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-right text-xs">
              <thead className="border-b border-navy-100 bg-navy-50/50 font-semibold text-navy-600">
                <tr>
                  <th className="px-3 py-2">الموظف</th>
                  <th className="px-3 py-2">رقم العقد</th>
                  <th className="px-3 py-2">تاريخ الانتهاء</th>
                  <th className="px-3 py-2">الأيام المتبقية</th>
                  <th className="px-3 py-2 text-center">إجراء</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-navy-100 tabular-nums">
                {report.expiringContracts.map((c) => (
                  <tr key={c.id}>
                    <td className="px-3 py-2 font-medium text-navy-900">{c.staffName}</td>
                    <td className="px-3 py-2 font-mono text-navy-700">{c.contractNumber}</td>
                    <td className="px-3 py-2 font-mono text-navy-600">{c.endDate}</td>
                    <td className="px-3 py-2 font-bold text-amber-700">{c.daysRemaining} يوم</td>
                    <td className="px-3 py-2 text-center">
                      <a
                        href={`/print/hr/contracts/${c.id}`}
                        className="rounded-lg border border-navy-200 px-2.5 py-1 font-semibold whitespace-nowrap shrink-0 text-navy-700 hover:bg-navy-50"
                      >
                        معاينة
                      </a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* 4. Multi-Currency Payroll Liabilities Report */}
      <div className="rounded-2xl border border-navy-100 bg-white p-4 shadow-sm">
        <h3 className="mb-3 font-bold text-navy-900">ملخص الرواتب والذمم الدائنة (مفصول حسب العملة)</h3>
        {!Array.isArray(report.payrollSummaryByCurrency) ? (
          <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 text-center text-xs text-slate-600">
            ملخص مبالغ الرواتب والذمم الدائنة غير متاح لصلاحية هذا الحساب ({METRIC_UNAVAILABLE_LABEL}).
          </div>
        ) : (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          {report.payrollSummaryByCurrency.map((p) => {
            const curr = p.currency as Currency;
            return (
              <div key={p.currency} className="rounded-xl border border-navy-100 bg-navy-50/40 p-4">
                <div className="flex items-center justify-between border-b border-navy-100 pb-2">
                  <span className="font-bold text-navy-900">عملة {p.currency}</span>
                  <span className="text-xs font-semibold text-navy-500">
                    {CURRENCY_SHORT[curr] || p.currency}
                  </span>
                </div>
                <div className="mt-3 space-y-2 text-xs tabular-nums">
                  <div className="flex justify-between">
                    <span className="text-navy-600">إجمالي المستحق (الصافي):</span>
                    <span className="font-mono font-bold text-navy-900">{formatAmount(p.totalNetDue, curr)}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-navy-600">إجمالي المصروف (نقداً):</span>
                    <span className="font-mono font-bold text-emerald-800">{formatAmount(p.totalDisbursed, curr)}</span>
                  </div>
                  <div className="flex justify-between border-t border-navy-100 pt-2 font-bold">
                    <span className="text-rose-700">المتبقي كذمة دائنة:</span>
                    <span className="font-mono text-rose-800">{formatAmount(p.totalRemainingPayable, curr)}</span>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
        )}
      </div>
    </section>
  );
}

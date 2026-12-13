"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { AlertTriangle, Percent, Settings2, ShieldCheck, X } from "lucide-react";
import { CURRENCY_LABEL, formatMoney, parseAmount, toInputAmount, type Currency } from "@/lib/money";
import { ACCOUNT_BY_CODE } from "@/lib/accounting";
import { suggestedCoverageMinor, type InsuranceCompany } from "@/lib/insurance";

interface Props {
  invoiceId: number;
  invoiceNumber: string;
  invoiceNetMinor: number;
  alreadyApprovedMinor: number;
  currency: Currency;
  todayIso: string;
  onClose: () => void;
  onSuccess: (message: string) => void;
}

export function InsuranceApprovalDialog({
  invoiceId,
  invoiceNumber,
  invoiceNetMinor,
  alreadyApprovedMinor,
  currency,
  todayIso,
  onClose,
  onSuccess,
}: Props) {
  const [companies, setCompanies] = useState<InsuranceCompany[]>([]);
  const [loadingCompanies, setLoadingCompanies] = useState(true);
  const [companyId, setCompanyId] = useState("");
  const [approvalNumber, setApprovalNumber] = useState("");
  const [approvalDate, setApprovalDate] = useState(todayIso);
  const [amountInput, setAmountInput] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const attemptRef = useRef<{ key: string; body: string } | null>(null);

  const maxApprovableMinor = Math.max(0, invoiceNetMinor - alreadyApprovedMinor);
  const selectedCompany = companies.find((c) => String(c.id) === companyId) ?? null;
  const suggestedMinor = selectedCompany
    ? suggestedCoverageMinor(maxApprovableMinor, selectedCompany)
    : 0;
  const receivableAccount = selectedCompany
    ? ACCOUNT_BY_CODE.get(selectedCompany.receivableAccountCode)
    : null;
  const settlementAssetAccount = selectedCompany
    ? ACCOUNT_BY_CODE.get(selectedCompany.settlementAssetAccountCode)
    : null;

  useEffect(() => {
    let active = true;
    fetch("/api/insurance/companies?activeOnly=true")
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error("failed"))))
      .then((data: { companies?: InsuranceCompany[] }) => {
        if (!active) return;
        const list = data.companies ?? [];
        setCompanies(list);
        if (list.length === 1) setCompanyId(String(list[0].id));
      })
      .catch(() => {
        if (active) setError("تعذّر تحميل قائمة شركات التأمين.");
      })
      .finally(() => {
        if (active) setLoadingCompanies(false);
      });
    return () => {
      active = false;
    };
  }, []);

  function applyCompanyCoverageSuggestion() {
    if (!selectedCompany || suggestedMinor <= 0) return;
    setAmountInput(toInputAmount(suggestedMinor, currency));
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    setError(null);

    const parsedCompany = Number(companyId);
    if (!Number.isSafeInteger(parsedCompany) || parsedCompany <= 0) {
      setError("اختر شركة التأمين.");
      return;
    }
    const trimmedNumber = approvalNumber.trim();
    if (trimmedNumber.length < 2) {
      setError("أدخل رقم الموافقة الموثّقة الصادر من شركة التأمين.");
      return;
    }
    const approvedMinor = parseAmount(amountInput, currency);
    if (approvedMinor === null || !Number.isSafeInteger(approvedMinor) || approvedMinor <= 0) {
      setError("أدخل مبلغ الموافقة بشكل صحيح.");
      return;
    }
    if (approvedMinor > maxApprovableMinor) {
      setError(`المبلغ يتجاوز المتبقي القابل للتغطية على هذه الفاتورة (${formatMoney(maxApprovableMinor, currency)}).`);
      return;
    }

    const body = JSON.stringify({
      insuranceCompanyId: parsedCompany,
      invoiceId,
      approvalNumber: trimmedNumber,
      approvalDate,
      approvedMinor,
      currency,
      note: note.trim() || null,
    });

    if (!attemptRef.current || attemptRef.current.body !== body) {
      attemptRef.current = { key: crypto.randomUUID(), body };
    }

    setBusy(true);
    try {
      const response = await fetch("/api/insurance/approvals", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": attemptRef.current.key,
        },
        body: attemptRef.current.body,
      });
      const data = await response.json();
      if (!response.ok) {
        if (response.status < 500) attemptRef.current = null;
        setError(data.message ?? "تعذّر تسجيل موافقة التأمين.");
        return;
      }
      attemptRef.current = null;
      const alertInfo = data.creditBalanceAlert
        ? ` — تنبيه رصيد دائن للمريض بقيمة ${formatMoney(data.creditBalanceAlert.creditMinor, currency)} لتجاوز دفعاته السابقة حصته.`
        : "";
      onSuccess(
        `تم تسجيل موافقة التأمين رقم ${trimmedNumber} بمبلغ ${formatMoney(approvedMinor, currency)} على الفاتورة ${invoiceNumber}${alertInfo}`,
      );
    } catch {
      setError("تعذّر الاتصال بالخادم؛ أعد المحاولة بنفس البيانات لمنع التكرار.");
    } finally {
      setBusy(false);
    }
  }

  const parsedEnteredMinor = parseAmount(amountInput, currency);
  const previewPatientShareMinor =
    parsedEnteredMinor !== null && parsedEnteredMinor >= 0 && parsedEnteredMinor <= maxApprovableMinor
      ? Math.max(0, invoiceNetMinor - alreadyApprovedMinor - parsedEnteredMinor)
      : null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-label="تسجيل موافقة تأمين موثّقة"
      data-testid="insurance-approval-dialog"
    >
      <div className="w-full max-w-lg rounded-2xl border border-slate-200 bg-white p-5 shadow-xl" dir="rtl">
        <div className="mb-4 flex items-start justify-between gap-3 border-b border-slate-100 pb-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-navy-900 text-white">
              <ShieldCheck className="h-5 w-5" />
            </div>
            <div>
              <h3 className="text-base font-extrabold text-navy-900">تسجيل موافقة تأمين موثّقة</h3>
              <p className="text-xs text-slate-500">
                فاتورة <span className="font-mono font-bold text-slate-700" dir="ltr">{invoiceNumber}</span> · الصافي{" "}
                <span className="font-bold tabular-nums text-navy-900">{formatMoney(invoiceNetMinor, currency)}</span>
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
            aria-label="إغلاق"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <p className="mb-4 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs leading-5 text-slate-600">
          تُنقل الحصة الموافق عليها إلى حساب ذمم الشركة المرتبط (
          <span className="font-mono font-bold text-slate-800">
            {selectedCompany?.receivableAccountCode ?? "1202"}
          </span>
          ) فقط بعد استلام موافقة موثّقة برقم وتاريخ رسميين، ويُطالب المريض بحصته فقط دون تسجيل نقد أو إيراد إضافي.
        </p>

        <form onSubmit={(e) => void submit(e)} className="space-y-3">
          <div>
            <div className="mb-1 flex items-center justify-between gap-2">
              <label className="block text-xs font-bold text-slate-700">شركة التأمين</label>
              <Link
                href="/finance/insurance/settings"
                className="inline-flex items-center gap-1 text-[11px] font-bold text-navy-700 hover:text-navy-900 hover:underline"
              >
                <Settings2 className="h-3 w-3" />
                إعدادات الشركات والتغطية
              </Link>
            </div>
            <select
              className="input w-full"
              value={companyId}
              onChange={(e) => setCompanyId(e.target.value)}
              disabled={busy || loadingCompanies}
              required
            >
              <option value="">{loadingCompanies ? "جارٍ التحميل..." : "اختر شركة التأمين"}</option>
              {companies.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}{c.code ? ` (${c.code})` : ""} — تغطية مرجعية {c.defaultCoveragePercent}%
                </option>
              ))}
            </select>
            {!loadingCompanies && companies.length === 0 ? (
              <p className="mt-1 text-[11px] font-bold text-amber-800">
                لا توجد شركات تأمين مفعّلة بعد؛ يمكن للإدارة إضافتها وتحديد نسب التغطية والربط المالي من{" "}
                <Link href="/finance/insurance/settings" className="underline">
                  إعدادات شركات التأمين
                </Link>
                .
              </p>
            ) : null}
          </div>

          {selectedCompany ? (
            <div
              data-testid="selected-company-policy-card"
              className="rounded-xl border border-slate-200 bg-slate-50/90 p-3 text-xs text-slate-700"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="space-y-0.5">
                  <p className="font-bold text-navy-900 tabular-nums">
                    نسبة التغطية المرجعية: {selectedCompany.defaultCoveragePercent}%
                    {selectedCompany.maxCoverageMinor !== null
                      ? ` · سقف الفاتورة ${formatMoney(selectedCompany.maxCoverageMinor, currency)}`
                      : ""}
                  </p>
                  <p className="text-[11px] text-slate-500">
                    الذمم:{" "}
                    <span className="font-mono font-bold text-slate-700">{selectedCompany.receivableAccountCode}</span>{" "}
                    {receivableAccount ? `(${receivableAccount.name})` : ""} · التحصيل:{" "}
                    <span className="font-mono font-bold text-slate-700">
                      {selectedCompany.settlementAssetAccountCode}
                    </span>{" "}
                    {settlementAssetAccount ? `(${settlementAssetAccount.name})` : ""}
                  </p>
                </div>
                {suggestedMinor > 0 ? (
                  <button
                    type="button"
                    onClick={applyCompanyCoverageSuggestion}
                    disabled={busy}
                    data-testid="apply-company-coverage-btn"
                    className="inline-flex items-center gap-1 rounded-lg border border-navy-200 bg-white px-2.5 py-1.5 text-[11px] font-bold text-navy-900 hover:bg-navy-50 tabular-nums"
                  >
                    <Percent className="h-3 w-3" />
                    تطبيق {selectedCompany.defaultCoveragePercent}% ({formatMoney(suggestedMinor, currency)})
                  </button>
                ) : null}
              </div>
              <p className="mt-1.5 text-[10px] text-slate-500">
                النسبة المرجعية مساعدة للإدخال فقط؛ يُعتمد المبلغ المثبت في خطاب موافقة شركة التأمين الفعلي.
              </p>
            </div>
          ) : null}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-xs font-bold text-slate-700">رقم الموافقة الموثّقة</label>
              <input
                type="text"
                className="input w-full font-mono"
                dir="ltr"
                value={approvalNumber}
                onChange={(e) => setApprovalNumber(e.target.value)}
                placeholder="APR-2026-001"
                disabled={busy}
                required
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-bold text-slate-700">تاريخ الموافقة</label>
              <input
                type="date"
                className="input w-full"
                value={approvalDate}
                onChange={(e) => setApprovalDate(e.target.value)}
                disabled={busy}
                required
              />
            </div>
          </div>

          <div>
            <label className="mb-1 block text-xs font-bold text-slate-700">
              المبلغ الموافق عليه ({CURRENCY_LABEL[currency]})
            </label>
            <input
              type="text"
              inputMode="decimal"
              className="input w-full tabular-nums"
              value={amountInput}
              onChange={(e) => setAmountInput(e.target.value)}
              placeholder={`الحد الأقصى ${formatMoney(maxApprovableMinor, currency)}`}
              disabled={busy}
              required
            />
            <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 tabular-nums">
              <span>
                العملة مقفلة على عملة الفاتورة ({CURRENCY_LABEL[currency]}) · المتاح:{" "}
                <strong className="text-slate-700">{formatMoney(maxApprovableMinor, currency)}</strong>
              </span>
              {previewPatientShareMinor !== null ? (
                <span className="font-bold text-navy-900">
                  حصة المريض المتبقية: {formatMoney(previewPatientShareMinor, currency)}
                </span>
              ) : null}
            </div>
          </div>

          <div>
            <label className="mb-1 block text-xs font-bold text-slate-700">ملاحظة مرجعية (اختياري)</label>
            <input
              type="text"
              className="input w-full"
              maxLength={300}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="رقم الوثيقة أو مرجع البوليصة..."
              disabled={busy}
            />
          </div>

          {error ? (
            <div role="alert" className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs font-bold text-red-800">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{error}</span>
            </div>
          ) : null}

          <div className="flex items-center justify-end gap-2 border-t border-slate-100 pt-3">
            <button
              type="button"
              onClick={onClose}
              disabled={busy}
              className="rounded-xl border border-slate-200 px-4 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50"
            >
              إلغاء
            </button>
            <button
              type="submit"
              disabled={busy || loadingCompanies || companies.length === 0}
              className="btn-primary rounded-xl px-4 py-2 text-xs font-bold disabled:opacity-50"
            >
              {busy ? "جارٍ التوثيق..." : "تثبيت الموافقة ونقل الحصة للتأمين"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

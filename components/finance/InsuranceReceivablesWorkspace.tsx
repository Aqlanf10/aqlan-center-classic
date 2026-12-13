"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Building2,
  CheckCircle2,
  Plus,
  RefreshCw,
  RotateCcw,
  Settings2,
  ShieldCheck,
  Wallet,
  XCircle,
} from "lucide-react";
import { ACCOUNT_BY_CODE } from "@/lib/accounting";
import { CURRENCIES, CURRENCY_LABEL, formatMoney, parseAmount, type Currency } from "@/lib/money";
import type {
  InsuranceApproval,
  InsuranceCompany,
  InsurancePayment,
  InsurerCurrencySummary,
  InsurerReceivableStatement,
} from "@/lib/insurance";

interface Props {
  isAdmin: boolean;
  todayIso: string;
}

export function InsuranceReceivablesWorkspace({ isAdmin, todayIso }: Props) {
  const [statements, setStatements] = useState<InsurerReceivableStatement[]>([]);
  const [totalsByCurrency, setTotalsByCurrency] = useState<InsurerCurrencySummary[]>([]);
  const [selectedCompanyId, setSelectedCompanyId] = useState<string>("");
  const [selectedCurrency, setSelectedCurrency] = useState<string>("");
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  // Add company state
  const [showAddCompany, setShowAddCompany] = useState(false);
  const [companyName, setCompanyName] = useState("");
  const [companyCode, setCompanyCode] = useState("");
  const [companyPhone, setCompanyPhone] = useState("");
  const [companyContact, setCompanyContact] = useState("");
  const [companyCurrency, setCompanyCurrency] = useState<Currency>("YER");
  const [savingCompany, setSavingCompany] = useState(false);

  // Insurer payment modal state
  const [payingApproval, setPayingApproval] = useState<InsuranceApproval | null>(null);
  const [payAmount, setPayAmount] = useState("");
  const [payMethod, setPayMethod] = useState<"transfer" | "cash">("transfer");
  const [payDate, setPayDate] = useState(todayIso);
  const [payReference, setPayReference] = useState("");
  const [payNote, setPayNote] = useState("");
  const [savingPay, setSavingPay] = useState(false);
  const payAttemptRef = useRef<{ key: string; body: string } | null>(null);

  // Insurer refund modal state
  const [refundingPayment, setRefundingPayment] = useState<InsurancePayment | null>(null);
  const [refundAmount, setRefundAmount] = useState("");
  const [refundDate, setRefundDate] = useState(todayIso);
  const [refundNote, setRefundNote] = useState("");
  const [savingRefund, setSavingRefund] = useState(false);
  const refundAttemptRef = useRef<{ key: string; body: string } | null>(null);

  // Void approval modal state
  const [voidingApproval, setVoidingApproval] = useState<InsuranceApproval | null>(null);
  const [voidReason, setVoidReason] = useState("");
  const [savingVoid, setSavingVoid] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (selectedCompanyId) params.set("companyId", selectedCompanyId);
      if (selectedCurrency) params.set("currency", selectedCurrency);
      const query = params.toString() ? `?${params.toString()}` : "";
      const res = await fetch(`/api/insurance/receivables${query}`, { cache: "no-store" });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setNotice({ tone: "error", text: data.message ?? "تعذّر تحميل كشف ذمم شركات التأمين." });
        return;
      }
      const data: {
        statements: InsurerReceivableStatement[];
        totalsByCurrency: InsurerCurrencySummary[];
      } = await res.json();
      setStatements(data.statements);
      setTotalsByCurrency(data.totalsByCurrency);
    } catch {
      setNotice({ tone: "error", text: "تعذّر الاتصال بالخادم أثناء تحميل بيانات التأمين." });
    } finally {
      setLoading(false);
    }
  }, [selectedCompanyId, selectedCurrency]);

  useEffect(() => {
    void load();
  }, [load]);

  async function handleCreateCompany(event: React.FormEvent) {
    event.preventDefault();
    if (!isAdmin || savingCompany) return;
    setSavingCompany(true);
    setNotice(null);
    try {
      const res = await fetch("/api/insurance/companies", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: companyName,
          code: companyCode || null,
          phone: companyPhone || null,
          contactPerson: companyContact || null,
          defaultCurrency: companyCurrency,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setNotice({ tone: "error", text: data.message ?? "تعذّر إضافة شركة التأمين." });
        return;
      }
      setCompanyName("");
      setCompanyCode("");
      setCompanyPhone("");
      setCompanyContact("");
      setShowAddCompany(false);
      setNotice({ tone: "ok", text: `تمت إضافة شركة التأمين «${data.company.name}».` });
      await load();
    } catch {
      setNotice({ tone: "error", text: "تعذّر حفظ شركة التأمين." });
    } finally {
      setSavingCompany(false);
    }
  }

  async function handleRecordInsurerPayment(event: React.FormEvent) {
    event.preventDefault();
    if (!isAdmin || !payingApproval || savingPay) return;
    setNotice(null);
    const amountMinor = parseAmount(payAmount, payingApproval.currency);
    if (amountMinor === null || !Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
      setNotice({ tone: "error", text: "أدخل مبلغ التحصيل بشكل صحيح." });
      return;
    }
    const body = JSON.stringify({
      approvalId: payingApproval.id,
      kind: "payment",
      amountMinor,
      currency: payingApproval.currency,
      method: payMethod,
      paymentDate: payDate,
      referenceNumber: payReference.trim() || null,
      note: payNote.trim() || null,
    });
    if (!payAttemptRef.current || payAttemptRef.current.body !== body) {
      payAttemptRef.current = { key: crypto.randomUUID(), body };
    }
    setSavingPay(true);
    try {
      const res = await fetch("/api/insurance/payments", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": payAttemptRef.current.key,
        },
        body: payAttemptRef.current.body,
      });
      const data = await res.json();
      if (!res.ok) {
        if (res.status < 500) payAttemptRef.current = null;
        setNotice({ tone: "error", text: data.message ?? "تعذّر تسجيل تحصيل شركة التأمين." });
        return;
      }
      payAttemptRef.current = null;
      setPayingApproval(null);
      setPayAmount("");
      setPayReference("");
      setPayNote("");
      setNotice({
        tone: "ok",
        text: `تم تسجيل سند تحصيل التأمين ${data.payment.receiptNumber} بمبلغ ${formatMoney(data.payment.amountMinor, data.payment.currency)}.`,
      });
      await load();
    } catch {
      setNotice({ tone: "error", text: "تعذّر تأكيد تحصيل التأمين؛ أعد المحاولة بنفس القيم لمنع التكرار." });
    } finally {
      setSavingPay(false);
    }
  }

  async function handleRecordInsurerRefund(event: React.FormEvent) {
    event.preventDefault();
    if (!isAdmin || !refundingPayment || savingRefund) return;
    setNotice(null);
    const amountMinor = parseAmount(refundAmount, refundingPayment.currency);
    if (amountMinor === null || !Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
      setNotice({ tone: "error", text: "أدخل مبلغ المرتجع بشكل صحيح." });
      return;
    }
    const body = JSON.stringify({
      approvalId: refundingPayment.approvalId,
      kind: "refund",
      reversalOfId: refundingPayment.id,
      amountMinor,
      currency: refundingPayment.currency,
      method: refundingPayment.method,
      paymentDate: refundDate,
      note: refundNote.trim() || null,
    });
    if (!refundAttemptRef.current || refundAttemptRef.current.body !== body) {
      refundAttemptRef.current = { key: crypto.randomUUID(), body };
    }
    setSavingRefund(true);
    try {
      const res = await fetch("/api/insurance/payments", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": refundAttemptRef.current.key,
        },
        body: refundAttemptRef.current.body,
      });
      const data = await res.json();
      if (!res.ok) {
        if (res.status < 500) refundAttemptRef.current = null;
        setNotice({ tone: "error", text: data.message ?? "تعذّر تسجيل مرتجع شركة التأمين." });
        return;
      }
      refundAttemptRef.current = null;
      setRefundingPayment(null);
      setRefundAmount("");
      setRefundNote("");
      setNotice({
        tone: "ok",
        text: `تم تسجيل سند مرتجع التأمين ${data.payment.receiptNumber} بمبلغ ${formatMoney(data.payment.amountMinor, data.payment.currency)}.`,
      });
      await load();
    } catch {
      setNotice({ tone: "error", text: "تعذّر تسجيل مرتجع التأمين." });
    } finally {
      setSavingRefund(false);
    }
  }

  async function handleVoidApproval(event: React.FormEvent) {
    event.preventDefault();
    if (!isAdmin || !voidingApproval || savingVoid) return;
    setSavingVoid(true);
    setNotice(null);
    try {
      const res = await fetch(`/api/insurance/approvals/${voidingApproval.id}/void`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: voidReason }),
      });
      const data = await res.json();
      if (!res.ok) {
        setNotice({ tone: "error", text: data.message ?? "تعذّر إلغاء موافقة التأمين." });
        return;
      }
      setVoidingApproval(null);
      setVoidReason("");
      setNotice({
        tone: "ok",
        text: `تم إلغاء موافقة التأمين ${data.approval.approvalNumber} وعكس قيدها محاسبيًا.`,
      });
      await load();
    } catch {
      setNotice({ tone: "error", text: "تعذّر إلغاء الموافقة." });
    } finally {
      setSavingVoid(false);
    }
  }

  const allCompanies: InsuranceCompany[] = statements.map((s) => s.company);

  return (
    <div className="space-y-6" data-testid="insurance-receivables-workspace">
      {/* Header & Actions */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 pb-4">
        <div>
          <h1 className="text-xl font-black text-navy-900">ذمم شركات التأمين ومطابقة التحصيلات</h1>
          <p className="mt-1 text-xs text-slate-600">
            حساب ذمم التأمين (<span className="font-mono font-bold">1202</span>) مستقل عن ذمم المرضى (<span className="font-mono font-bold">1201</span>)، مع إبقاء العملات منفصلة ومطابقة كل تحصيل بموافقته الموثّقة.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select
            className="input text-xs"
            value={selectedCompanyId}
            onChange={(e) => setSelectedCompanyId(e.target.value)}
            aria-label="تصفية حسب شركة التأمين"
          >
            <option value="">كل شركات التأمين</option>
            {allCompanies.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
          <select
            className="input text-xs"
            value={selectedCurrency}
            onChange={(e) => setSelectedCurrency(e.target.value)}
            aria-label="تصفية حسب العملة"
          >
            <option value="">كل العملات (منفصلة)</option>
            {CURRENCIES.map((cur) => (
              <option key={cur} value={cur}>
                {CURRENCY_LABEL[cur]}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={() => void load()}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            تحديث
          </button>
          <Link
            href="/finance/insurance/settings"
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-bold text-navy-900 hover:bg-slate-50"
          >
            <Settings2 className="h-3.5 w-3.5" />
            إعدادات الشركات والتغطية
          </Link>
          {isAdmin ? (
            <button
              type="button"
              onClick={() => setShowAddCompany((prev) => !prev)}
              className="btn-primary inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-bold"
            >
              <Plus className="h-3.5 w-3.5" />
              إضافة سريعة
            </button>
          ) : null}
        </div>
      </div>

      {notice ? (
        <div
          role={notice.tone === "error" ? "alert" : "status"}
          className={`flex items-center justify-between gap-2 rounded-xl border px-4 py-3 text-xs font-bold ${
            notice.tone === "error"
              ? "border-red-200 bg-red-50 text-red-800"
              : "border-emerald-200 bg-emerald-50 text-emerald-900"
          }`}
        >
          <span>{notice.text}</span>
          <button type="button" onClick={() => setNotice(null)} className="text-current opacity-70 hover:opacity-100">
            إغلاق
          </button>
        </div>
      ) : null}

      {/* Add Company Form (Admin only) */}
      {isAdmin && showAddCompany ? (
        <form
          onSubmit={(e) => void handleCreateCompany(e)}
          className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs"
        >
          <h2 className="mb-3 flex items-center gap-2 text-sm font-extrabold text-navy-900">
            <Building2 className="h-4 w-4 text-brand-orange" />
            إضافة شركة تأمين جديدة
          </h2>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
            <input
              type="text"
              className="input text-xs"
              placeholder="اسم شركة التأمين *"
              value={companyName}
              onChange={(e) => setCompanyName(e.target.value)}
              required
            />
            <input
              type="text"
              className="input font-mono text-xs"
              dir="ltr"
              placeholder="الرمز (مثال: YEM-INS)"
              value={companyCode}
              onChange={(e) => setCompanyCode(e.target.value)}
            />
            <input
              type="text"
              className="input text-xs"
              placeholder="مسؤول التواصل"
              value={companyContact}
              onChange={(e) => setCompanyContact(e.target.value)}
            />
            <input
              type="text"
              className="input text-xs"
              placeholder="رقم الهاتف"
              value={companyPhone}
              onChange={(e) => setCompanyPhone(e.target.value)}
            />
            <select
              className="input text-xs"
              value={companyCurrency}
              onChange={(e) => setCompanyCurrency(e.target.value as Currency)}
            >
              {CURRENCIES.map((c) => (
                <option key={c} value={c}>
                  العملة الافتراضية: {CURRENCY_LABEL[c]}
                </option>
              ))}
            </select>
          </div>
          <div className="mt-3 flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowAddCompany(false)}
              className="rounded-xl border border-slate-200 px-3.5 py-2 text-xs font-bold text-slate-600"
            >
              إلغاء
            </button>
            <button
              type="submit"
              disabled={savingCompany}
              className="btn-primary rounded-xl px-4 py-2 text-xs font-bold disabled:opacity-50"
            >
              {savingCompany ? "جارٍ الحفظ..." : "حفظ الشركة"}
            </button>
          </div>
        </form>
      ) : null}

      {/* Per-Currency Summary KPI Strip (Strictly Separate Currencies) */}
      <section aria-label="ملخص ذمم شركات التأمين حسب العملة">
        {totalsByCurrency.length === 0 ? (
          <div className="rounded-2xl border border-slate-200 bg-white p-6 text-center text-xs text-slate-500">
            لا توجد موافقات تأمين موثّقة بعد. تُسجَّل الموافقات من فاتورة المريض أو عند اعتماد خطة العلاج.
          </div>
        ) : (
          <div className="grid gap-4 md:grid-cols-3">
            {totalsByCurrency.map((bucket) => (
              <div
                key={bucket.currency}
                className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs"
                data-testid={`insurer-summary-${bucket.currency}`}
              >
                <div className="flex items-center justify-between border-b border-slate-100 pb-2">
                  <span className="text-xs font-black text-navy-900">{CURRENCY_LABEL[bucket.currency]}</span>
                  <span className="font-mono text-[11px] font-bold text-slate-500">
                    {bucket.approvalCount} موافقة نشطة
                  </span>
                </div>
                <dl className="mt-3 space-y-2 text-xs">
                  <div className="flex justify-between">
                    <dt className="text-slate-500">إجمالي الموافقات المعتمدة</dt>
                    <dd className="font-bold tabular-nums text-navy-900">
                      {formatMoney(bucket.approvedMinor, bucket.currency)}
                    </dd>
                  </div>
                  <div className="flex justify-between">
                    <dt className="text-slate-500">صافي المحصّل من الشركات</dt>
                    <dd className="font-bold tabular-nums text-emerald-700">
                      {formatMoney(bucket.netCollectedMinor, bucket.currency)}
                    </dd>
                  </div>
                  <div className="flex justify-between border-t border-slate-100 pt-2">
                    <dt className="font-extrabold text-navy-900">المتبقي في ذمة الشركات</dt>
                    <dd className="text-sm font-black tabular-nums text-navy-900">
                      {formatMoney(bucket.remainingMinor, bucket.currency)}
                    </dd>
                  </div>
                </dl>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Per-Company Statements */}
      <section className="space-y-5" aria-label="كشف ذمم كل شركة ومطابقة تحصيلاتها">
        {statements.map((stmt) => (
          <article
            key={stmt.company.id}
            className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xs"
            data-testid={`insurer-statement-${stmt.company.id}`}
          >
            <header className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 bg-slate-50 px-5 py-3.5">
              <div>
                <div className="flex items-center gap-2">
                  <h2 className="text-base font-black text-navy-900">{stmt.company.name}</h2>
                  {stmt.company.code ? (
                    <span className="font-mono text-xs font-bold text-slate-500" dir="ltr">
                      [{stmt.company.code}]
                    </span>
                  ) : null}
                  {!stmt.company.isActive ? (
                    <span className="text-[11px] font-bold text-slate-500">موقوفة</span>
                  ) : null}
                </div>
                <p className="mt-0.5 text-[11px] text-slate-500 tabular-nums">
                  تغطية مرجعية {stmt.company.defaultCoveragePercent}% · ذمم{" "}
                  <span className="font-mono font-bold text-slate-700">{stmt.company.receivableAccountCode}</span>{" "}
                  ({ACCOUNT_BY_CODE.get(stmt.company.receivableAccountCode)?.name ?? "ذمم التأمين"}) · أصل التحصيل{" "}
                  <span className="font-mono font-bold text-slate-700">{stmt.company.settlementAssetAccountCode}</span>
                  {stmt.company.contactPerson ? ` · ${stmt.company.contactPerson}` : ""}
                  {stmt.company.phone ? ` · ${stmt.company.phone}` : ""}
                </p>
              </div>
              <div className="flex flex-wrap gap-3">
                {stmt.byCurrency.map((cur) => (
                  <div
                    key={cur.currency}
                    className="rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs"
                  >
                    <span className="font-bold text-slate-500">{CURRENCY_LABEL[cur.currency]}: </span>
                    <span className="font-black tabular-nums text-navy-900">
                      المتبقي {formatMoney(cur.remainingMinor, cur.currency)}
                    </span>
                    <span className="mr-2 text-[11px] text-slate-500 tabular-nums">
                      (معتمد {formatMoney(cur.approvedMinor, cur.currency)} · محصّل {formatMoney(cur.netCollectedMinor, cur.currency)})
                    </span>
                  </div>
                ))}
              </div>
            </header>

            <div className="p-5 space-y-5">
              {/* Approvals Table */}
              <div>
                <h3 className="mb-2.5 flex items-center gap-1.5 text-xs font-extrabold text-navy-900">
                  <ShieldCheck className="h-4 w-4 text-emerald-700" />
                  الموافقات الموثّقة ({stmt.approvals.length})
                </h3>
                {stmt.approvals.length === 0 ? (
                  <p className="rounded-xl border border-slate-100 bg-slate-50/70 p-3 text-xs text-slate-500">
                    لا توجد موافقات مسجّلة لهذه الشركة ضمن الفلتر الحالي.
                  </p>
                ) : (
                  <div className="overflow-x-auto rounded-xl border border-slate-200">
                    <table className="w-full text-right text-xs">
                      <thead className="border-b border-slate-200 bg-slate-50 text-[11px] font-bold text-slate-600">
                        <tr>
                          <th className="px-3 py-2.5">رقم الموافقة</th>
                          <th className="px-3 py-2.5">التاريخ</th>
                          <th className="px-3 py-2.5">المريض</th>
                          <th className="px-3 py-2.5">الفاتورة</th>
                          <th className="px-3 py-2.5">المبلغ المعتمد</th>
                          <th className="px-3 py-2.5">المحصّل</th>
                          <th className="px-3 py-2.5">المتبقي على الشركة</th>
                          <th className="px-3 py-2.5">سجّلها</th>
                          <th className="px-3 py-2.5">الحالة / إجراء</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {stmt.approvals.map((apr) => (
                          <tr key={apr.id} className={apr.status === "voided" ? "bg-slate-50 opacity-60" : "bg-white"}>
                            <td className="px-3 py-2.5 font-mono font-bold text-navy-900" dir="ltr">
                              {apr.approvalNumber}
                            </td>
                            <td className="px-3 py-2.5 tabular-nums text-slate-600">{apr.approvalDate}</td>
                            <td className="px-3 py-2.5 font-bold text-slate-800">{apr.patientName ?? `#${apr.patientId}`}</td>
                            <td className="px-3 py-2.5 font-mono text-slate-700" dir="ltr">
                              {apr.invoiceNumber ?? `#${apr.invoiceId}`}
                            </td>
                            <td className="px-3 py-2.5 font-bold tabular-nums text-navy-900">
                              {formatMoney(apr.approvedMinor, apr.currency)}
                            </td>
                            <td className="px-3 py-2.5 font-bold tabular-nums text-emerald-700">
                              {formatMoney(apr.insurerCollectedMinor, apr.currency)}
                            </td>
                            <td className="px-3 py-2.5 font-black tabular-nums text-navy-900">
                              {formatMoney(apr.insurerRemainingMinor, apr.currency)}
                            </td>
                            <td className="px-3 py-2.5 text-slate-500">{apr.recordedBy}</td>
                            <td className="px-3 py-2.5">
                              {apr.status === "voided" ? (
                                <span className="text-[11px] font-bold text-red-700">
                                  ملغاة ({apr.voidReason})
                                </span>
                              ) : apr.insurerRemainingMinor === 0 ? (
                                <span className="inline-flex items-center gap-1 text-[11px] font-bold text-emerald-700">
                                  <CheckCircle2 className="h-3.5 w-3.5" />
                                  مسدّدة بالكامل
                                </span>
                              ) : isAdmin ? (
                                <div className="flex flex-wrap gap-1.5">
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setPayingApproval(apr);
                                      setPayAmount("");
                                      setPayDate(todayIso);
                                      setPayMethod("transfer");
                                      setPayReference("");
                                      setPayNote("");
                                    }}
                                    className="inline-flex items-center gap-1 rounded-lg bg-navy-900 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-navy-800"
                                  >
                                    <Wallet className="h-3 w-3" />
                                    تحصيل
                                  </button>
                                  {apr.insurerCollectedMinor === 0 ? (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setVoidingApproval(apr);
                                        setVoidReason("");
                                      }}
                                      className="inline-flex items-center gap-1 rounded-lg border border-red-200 px-2 py-1 text-[11px] font-bold text-red-700 hover:bg-red-50"
                                    >
                                      <XCircle className="h-3 w-3" />
                                      إلغاء
                                    </button>
                                  ) : null}
                                </div>
                              ) : (
                                <span className="text-[11px] font-bold text-slate-500">قائمة للمطابقة</span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              {/* Insurer Payments & Refunds Table */}
              {stmt.payments.length > 0 ? (
                <div>
                  <h3 className="mb-2.5 flex items-center gap-1.5 text-xs font-extrabold text-navy-900">
                    <Wallet className="h-4 w-4 text-navy-700" />
                    حركات تحصيل ومرتجعات الشركة ({stmt.payments.length})
                  </h3>
                  <div className="overflow-x-auto rounded-xl border border-slate-200">
                    <table className="w-full text-right text-xs">
                      <thead className="border-b border-slate-200 bg-slate-50 text-[11px] font-bold text-slate-600">
                        <tr>
                          <th className="px-3 py-2">رقم السند</th>
                          <th className="px-3 py-2">التاريخ</th>
                          <th className="px-3 py-2">النوع</th>
                          <th className="px-3 py-2">الموافقة / الفاتورة</th>
                          <th className="px-3 py-2">الطريقة / المرجع</th>
                          <th className="px-3 py-2">المبلغ</th>
                          <th className="px-3 py-2">سجّلها</th>
                          {isAdmin ? <th className="px-3 py-2">إجراء</th> : null}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {stmt.payments.map((pay) => (
                          <tr key={pay.id} className={pay.kind === "refund" ? "bg-red-50/40" : "bg-white"}>
                            <td className="px-3 py-2 font-mono font-bold text-navy-900" dir="ltr">
                              {pay.receiptNumber}
                            </td>
                            <td className="px-3 py-2 tabular-nums text-slate-600">{pay.paymentDate}</td>
                            <td className="px-3 py-2 font-bold">
                              {pay.kind === "refund" ? (
                                <span className="text-red-700">مرتجع للشركة</span>
                              ) : (
                                <span className="text-emerald-700">تحصيل من الشركة</span>
                              )}
                            </td>
                            <td className="px-3 py-2 font-mono text-slate-700" dir="ltr">
                              {pay.approvalNumber ?? `#${pay.approvalId}`} · {pay.invoiceNumber ?? `#${pay.invoiceId}`}
                            </td>
                            <td className="px-3 py-2 text-slate-600">
                              {pay.method === "cash" ? "نقدًا" : "تحويل بنكي"}
                              {pay.referenceNumber ? ` · ${pay.referenceNumber}` : ""}
                            </td>
                            <td className="px-3 py-2 font-bold tabular-nums text-navy-900">
                              {pay.kind === "refund" ? "− " : ""}
                              {formatMoney(pay.amountMinor, pay.currency)}
                            </td>
                            <td className="px-3 py-2 text-slate-500">{pay.recordedBy}</td>
                            {isAdmin ? (
                              <td className="px-3 py-2">
                                {pay.kind === "payment" ? (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setRefundingPayment(pay);
                                      setRefundAmount("");
                                      setRefundDate(todayIso);
                                      setRefundNote("");
                                    }}
                                    className="inline-flex items-center gap-1 rounded-lg border border-red-200 px-2 py-1 text-[11px] font-bold text-red-700 hover:bg-red-50"
                                  >
                                    <RotateCcw className="h-3 w-3" />
                                    مرتجع
                                  </button>
                                ) : (
                                  <span className="text-[11px] text-slate-400">مرتبط بسند #{pay.reversalOfId}</span>
                                )}
                              </td>
                            ) : null}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              ) : null}
            </div>
          </article>
        ))}
      </section>

      {/* Record Insurer Payment Modal */}
      {payingApproval ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4" role="dialog" aria-modal="true">
          <form
            onSubmit={(e) => void handleRecordInsurerPayment(e)}
            className="w-full max-w-md space-y-3 rounded-2xl border border-slate-200 bg-white p-5 shadow-xl"
            dir="rtl"
          >
            <h3 className="text-base font-extrabold text-navy-900">تحصيل دفعة من شركة التأمين</h3>
            <p className="text-xs text-slate-600">
              {payingApproval.insurerName} · موافقة <span className="font-mono font-bold">{payingApproval.approvalNumber}</span> · المتبقي{" "}
              <span className="font-black tabular-nums text-navy-900">
                {formatMoney(payingApproval.insurerRemainingMinor, payingApproval.currency)}
              </span>
            </p>
            <div>
              <label className="mb-1 block text-xs font-bold text-slate-700">
                مبلغ التحصيل ({CURRENCY_LABEL[payingApproval.currency]})
              </label>
              <input
                type="text"
                inputMode="decimal"
                className="input w-full tabular-nums"
                value={payAmount}
                onChange={(e) => setPayAmount(e.target.value)}
                placeholder="يدعم التحصيل الكامل أو الجزئي"
                required
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="mb-1 block text-xs font-bold text-slate-700">الطريقة</label>
                <select
                  className="input w-full"
                  value={payMethod}
                  onChange={(e) => setPayMethod(e.target.value as "transfer" | "cash")}
                >
                  <option value="transfer">تحويل بنكي</option>
                  <option value="cash">نقدًا بالصندوق</option>
                </select>
              </div>
              <div>
                <label className="mb-1 block text-xs font-bold text-slate-700">تاريخ التحصيل</label>
                <input
                  type="date"
                  className="input w-full"
                  value={payDate}
                  onChange={(e) => setPayDate(e.target.value)}
                  required
                />
              </div>
            </div>
            <div>
              <label className="mb-1 block text-xs font-bold text-slate-700">رقم الحوالة / المرجع البنكي</label>
              <input
                type="text"
                className="input w-full font-mono"
                dir="ltr"
                value={payReference}
                onChange={(e) => setPayReference(e.target.value)}
                placeholder="REF-001"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-bold text-slate-700">ملاحظة</label>
              <input
                type="text"
                className="input w-full"
                value={payNote}
                onChange={(e) => setPayNote(e.target.value)}
              />
            </div>
            <div className="flex justify-end gap-2 border-t border-slate-100 pt-3">
              <button
                type="button"
                onClick={() => setPayingApproval(null)}
                className="rounded-xl border border-slate-200 px-3.5 py-2 text-xs font-bold text-slate-600"
              >
                إلغاء
              </button>
              <button
                type="submit"
                disabled={savingPay}
                className="btn-primary rounded-xl px-4 py-2 text-xs font-bold disabled:opacity-50"
              >
                {savingPay ? "جارٍ الحفظ..." : "تثبيت السند وتخفيض ذمة الشركة"}
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {/* Record Insurer Refund Modal */}
      {refundingPayment ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4" role="dialog" aria-modal="true">
          <form
            onSubmit={(e) => void handleRecordInsurerRefund(e)}
            className="w-full max-w-md space-y-3 rounded-2xl border border-slate-200 bg-white p-5 shadow-xl"
            dir="rtl"
          >
            <h3 className="text-base font-extrabold text-red-800">تسجيل مرتجع إلى شركة التأمين</h3>
            <p className="text-xs text-slate-600">
              عكس جزئي أو كامل لسند التحصيل <span className="font-mono font-bold">{refundingPayment.receiptNumber}</span> بمبلغ{" "}
              <span className="font-bold tabular-nums">{formatMoney(refundingPayment.amountMinor, refundingPayment.currency)}</span>.
            </p>
            <div>
              <label className="mb-1 block text-xs font-bold text-slate-700">
                مبلغ المرتجع ({CURRENCY_LABEL[refundingPayment.currency]})
              </label>
              <input
                type="text"
                inputMode="decimal"
                className="input w-full tabular-nums"
                value={refundAmount}
                onChange={(e) => setRefundAmount(e.target.value)}
                required
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-bold text-slate-700">تاريخ المرتجع</label>
              <input
                type="date"
                className="input w-full"
                value={refundDate}
                onChange={(e) => setRefundDate(e.target.value)}
                required
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-bold text-slate-700">السبب / الملاحظة</label>
              <input
                type="text"
                className="input w-full"
                value={refundNote}
                onChange={(e) => setRefundNote(e.target.value)}
                required
              />
            </div>
            <div className="flex justify-end gap-2 border-t border-slate-100 pt-3">
              <button
                type="button"
                onClick={() => setRefundingPayment(null)}
                className="rounded-xl border border-slate-200 px-3.5 py-2 text-xs font-bold text-slate-600"
              >
                إلغاء
              </button>
              <button
                type="submit"
                disabled={savingRefund}
                className="rounded-xl bg-red-700 px-4 py-2 text-xs font-bold text-white hover:bg-red-800 disabled:opacity-50"
              >
                {savingRefund ? "جارٍ الحفظ..." : "تأكيد المرتجع"}
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {/* Void Approval Modal */}
      {voidingApproval ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4" role="dialog" aria-modal="true">
          <form
            onSubmit={(e) => void handleVoidApproval(e)}
            className="w-full max-w-md space-y-3 rounded-2xl border border-slate-200 bg-white p-5 shadow-xl"
            dir="rtl"
          >
            <h3 className="text-base font-extrabold text-red-800">إلغاء موافقة التأمين</h3>
            <p className="text-xs text-slate-600">
              سيُحفظ سجل الموافقة في التاريخ ويُدرج قيد عكسي يُعيد المبلغ ({formatMoney(voidingApproval.approvedMinor, voidingApproval.currency)}) إلى ذمة المريض.
            </p>
            <div>
              <label className="mb-1 block text-xs font-bold text-slate-700">سبب الإلغاء (مطلوب)</label>
              <textarea
                className="input w-full"
                rows={3}
                minLength={3}
                maxLength={300}
                value={voidReason}
                onChange={(e) => setVoidReason(e.target.value)}
                required
              />
            </div>
            <div className="flex justify-end gap-2 border-t border-slate-100 pt-3">
              <button
                type="button"
                onClick={() => setVoidingApproval(null)}
                className="rounded-xl border border-slate-200 px-3.5 py-2 text-xs font-bold text-slate-600"
              >
                تراجع
              </button>
              <button
                type="submit"
                disabled={savingVoid || voidReason.trim().length < 3}
                className="rounded-xl bg-red-700 px-4 py-2 text-xs font-bold text-white hover:bg-red-800 disabled:opacity-50"
              >
                {savingVoid ? "جارٍ الإلغاء..." : "تأكيد الإلغاء وعكس القيد"}
              </button>
            </div>
          </form>
        </div>
      ) : null}
    </div>
  );
}

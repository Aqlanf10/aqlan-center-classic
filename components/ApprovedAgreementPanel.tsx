"use client";
import Link from "next/link";
import { AgreementAmendmentPanel } from "./AgreementAmendmentPanel";
import { useEffect, useRef, useState } from "react";
import { formatMoney, parseAmount, toInputAmount, type Currency } from "@/lib/money";
import { ACCOUNT_BY_CODE } from "@/lib/accounting";
import type { approvedAgreementPosition } from "@/lib/approved-agreements";
import { suggestedCoverageMinor, type InsuranceCompany } from "@/lib/insurance";
import { clinicTodayYmd } from "@/lib/clinicZone";

type Position = Awaited<ReturnType<typeof approvedAgreementPosition>>;
export function ApprovedAgreementPanel({ planId, totalMinor, currency, position, canApprove, isAdmin, onChanged }: {
  planId: number; totalMinor: number; currency: Currency; position: Position; canApprove: boolean; isAdmin: boolean; onChanged: () => Promise<void>;
}) {
  const [expanded, setExpanded] = useState(false);
  const [kind, setKind] = useState("new");
  const [invoiceId, setInvoiceId] = useState("");
  const [historical, setHistorical] = useState("");
  const [reason, setReason] = useState("");
  const [withInsurance, setWithInsurance] = useState(false);
  const [companies, setCompanies] = useState<InsuranceCompany[]>([]);
  const [companyId, setCompanyId] = useState("");
  const [approvalNumber, setApprovalNumber] = useState("");
  const [approvalDate, setApprovalDate] = useState(() => clinicTodayYmd());
  const [approvedAmount, setApprovedAmount] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [uncertain, setUncertain] = useState(false);
  const attempt = useRef<{ body: string; key: string } | null>(null);

  const selectedCompany = companies.find((c) => String(c.id) === companyId) ?? null;
  const suggestedMinor = selectedCompany ? suggestedCoverageMinor(totalMinor, selectedCompany) : 0;
  const linkedArAccount = selectedCompany ? ACCOUNT_BY_CODE.get(selectedCompany.receivableAccountCode) : null;

  useEffect(() => {
    if (!expanded || !withInsurance || companies.length > 0) return;
    let active = true;
    fetch("/api/insurance/companies?activeOnly=true")
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { companies?: InsuranceCompany[] } | null) => {
        if (!active || !data?.companies) return;
        setCompanies(data.companies);
        if (data.companies.length === 1) setCompanyId(String(data.companies[0].id));
      })
      .catch(() => {});
    return () => { active = false; };
  }, [expanded, withInsurance, companies.length]);

  async function submit() {
    if (busy) return;
    if (!attempt.current) {
      const source = kind === "invoice"
        ? { kind, invoiceId: Number(invoiceId) }
        : kind === "opening"
          ? { kind, historicalPaidMinor: parseAmount(historical, currency) }
          : { kind };
      const payload: Record<string, unknown> = { expectedTotalMinor: totalMinor, currency, source, reason };
      if (withInsurance && kind !== "opening") {
        const parsedInsurerMinor = parseAmount(approvedAmount, currency);
        const parsedCompanyId = Number(companyId);
        if (!Number.isInteger(parsedCompanyId) || parsedCompanyId <= 0) {
          setMessage("اختر شركة التأمين للموافقة الموثّقة.");
          return;
        }
        if (approvalNumber.trim().length < 2) {
          setMessage("أدخل رقم موافقة التأمين.");
          return;
        }
        if (parsedInsurerMinor === null || parsedInsurerMinor <= 0 || parsedInsurerMinor > totalMinor) {
          setMessage("مبلغ موافقة التأمين يجب أن يكون موجبًا ولا يتجاوز إجمالي الاتفاق.");
          return;
        }
        payload.insuranceApproval = {
          insuranceCompanyId: parsedCompanyId,
          approvalNumber: approvalNumber.trim(),
          approvalDate,
          approvedMinor: parsedInsurerMinor,
        };
      }
      attempt.current = { body: JSON.stringify(payload), key: crypto.randomUUID() };
    }
    setBusy(true); setMessage(null);
    try {
      const response = await fetch(`/api/plans/${planId}/financial-approval`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": attempt.current.key },
        body: attempt.current.body,
      });
      const result = await response.json();
      if (!response.ok) {
        if (response.status < 500 && !uncertain) attempt.current = null; else setUncertain(true);
        setMessage(result.message ?? "تعذّر تأكيد الاعتماد. حدّث الخطة للتحقق."); return;
      }
      await onChanged(); attempt.current = null; setUncertain(false); setExpanded(false);
    } catch {
      setUncertain(true); setMessage("تعذّر تأكيد النتيجة. أعد الطلب نفسه أو حدّث الخطة للتحقق؛ لا تُدخل أصلًا بديلًا.");
    } finally { setBusy(false); }
  }

  if (position) return <section data-testid="approved-agreement" className="mb-3 rounded-xl border border-emerald-200 p-3 text-sm">
    {!position.available || position.currency !== currency ? <p role="alert">الرصيد الحالي غير متاح؛ تغيّر المصدر ويلزم مراجعة مالية قبل التحصيل.</p> : <>
      <p className="font-bold">التزام مالي معتمد · {formatMoney(position.totalMinor, currency)}</p>
      <dl className="my-2 grid grid-cols-2 gap-2 sm:grid-cols-3 tabular-nums">
        <div><dt>كامل المتبقي على المريض</dt><dd className="font-bold">{formatMoney(position.remainingMinor, currency)}</dd></div>
        <div><dt>المستحق حتى اليوم</dt><dd className="font-bold">{formatMoney(position.dueNowMinor, currency)}</dd></div>
        {(position.insuranceApprovedMinor ?? 0) > 0 ? (
          <div><dt>حصة التأمين المعتمدة</dt><dd className="font-bold text-sky-900">{formatMoney(position.insuranceApprovedMinor ?? 0, currency)}</dd></div>
        ) : null}
      </dl>
      <p className="text-xs">المصدر: {position.invoiceId ? `فاتورة #${position.invoiceId}` : `رصيد افتتاحي ${currency}`} · التحصيل يخفض هذا المصدر.</p>
      {position.deltaInvoiceIds?.length ? <p className="text-xs">فواتير فروق التعديل: {position.deltaInvoiceIds.map(id => `#${id}`).join("، ")}. الإجمالي الحالي يشمل الأصل والفروق؛ البنود الأصلية محفوظة كتاريخ.</p> : null}
    </>}
    <a className="mt-2 inline-block underline" href={`/print/plan/${planId}`} target="_blank" rel="noreferrer">طباعة الاتفاق ورصيده</a>
    {isAdmin ? <AgreementAmendmentPanel planId={planId} onChanged={onChanged} /> : null}
  </section>;
  if (!canApprove) return null;
  return <section className="mb-3 rounded-xl border border-slate-200 p-3 text-sm">
    <button type="button" className="font-bold underline" onClick={() => setExpanded(!expanded)}>اعتماد أصل الاتفاق المالي</button>
    {expanded ? <div className="mt-3 space-y-3">
      <p>اعتماد كامل {formatMoney(totalMinor, currency)} كالتزام مستقل عن مواعيد الأقساط. راجع المصدر؛ الموافقة العلاجية وحدها لا تثبت هذا الأصل.</p>
      <fieldset disabled={busy || uncertain} className="space-y-2">
        <label className="block">مصدر الأصل<select className="input mt-1 w-full" value={kind} onChange={e => setKind(e.target.value)}><option value="new">اتفاق جديد — إصدار فاتورة بكامل الأصل</option>{isAdmin ? <><option value="invoice">مطابقة فاتورة كاملة قائمة — دون أصل جديد</option><option value="opening">مطابقة رصيد افتتاحي — دون أصل جديد</option></> : null}</select></label>
        {kind === "invoice" ? <label className="block">رقم الفاتورة المطابقة<input className="input w-full" inputMode="numeric" value={invoiceId} onChange={e => setInvoiceId(e.target.value)} /></label> : null}
        {kind === "opening" ? <label className="block">مدفوع تاريخي قبل الافتتاحي ({currency})<input className="input w-full" inputMode="decimal" value={historical} onChange={e => setHistorical(e.target.value)} /><span className="text-xs">يجب أن يساوي الافتتاحي كامل الاتفاق ناقص هذا المدفوع. لا يُسجّل سند قبض تاريخي.</span></label> : null}
        {kind !== "opening" ? (
          <div className="rounded-lg border border-sky-200 bg-sky-50/50 p-2.5 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="flex items-center gap-2 text-xs font-bold text-sky-950">
                <input type="checkbox" checked={withInsurance} onChange={e => setWithInsurance(e.target.checked)} />
                توثيق موافقة شركة تأمين معتمدة مع هذا الاعتماد (لا تُنقل ذمة للتأمين قبل الموافقة الموثّقة)
              </label>
              {isAdmin ? (
                <Link href="/finance/insurance/settings" className="text-[11px] font-bold text-navy-700 underline">
                  إعدادات شركات التأمين
                </Link>
              ) : null}
            </div>
            {withInsurance ? (
              <div className="space-y-2">
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <label className="block text-xs">
                    شركة التأمين
                    <select className="input mt-1 w-full" value={companyId} onChange={e => setCompanyId(e.target.value)}>
                      <option value="">اختر شركة التأمين…</option>
                      {companies.map(c => (
                        <option key={c.id} value={c.id}>
                          {c.name} — تغطية مرجعية {c.defaultCoveragePercent}%
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="block text-xs">
                    رقم الموافقة
                    <input className="input mt-1 w-full font-mono" dir="ltr" value={approvalNumber} onChange={e => setApprovalNumber(e.target.value)} placeholder="APR-2026-1001" />
                  </label>
                  <label className="block text-xs">
                    تاريخ الموافقة
                    <input type="date" className="input mt-1 w-full" value={approvalDate} onChange={e => setApprovalDate(e.target.value)} />
                  </label>
                  <label className="block text-xs">
                    المبلغ الموافق عليه ({currency})
                    <input className="input mt-1 w-full tabular-nums" dir="ltr" inputMode="decimal" value={approvedAmount} onChange={e => setApprovedAmount(e.target.value)} />
                  </label>
                </div>
                {selectedCompany ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] text-slate-600">
                    <span>
                      حساب الذمم: <strong className="font-mono text-navy-900">{selectedCompany.receivableAccountCode}</strong>{" "}
                      {linkedArAccount ? `(${linkedArAccount.name})` : ""}
                      {" · "}تغطية مرجعية <strong className="tabular-nums">{selectedCompany.defaultCoveragePercent}%</strong>
                    </span>
                    {suggestedMinor > 0 ? (
                      <button
                        type="button"
                        onClick={() => setApprovedAmount(toInputAmount(suggestedMinor, currency))}
                        className="rounded-md border border-navy-200 bg-slate-50 px-2 py-0.5 font-bold text-navy-900 hover:bg-navy-50 tabular-nums"
                      >
                        تطبيق {selectedCompany.defaultCoveragePercent}% ({formatMoney(suggestedMinor, currency)})
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
        <label className="block">سبب الاعتماد أو دليل المطابقة<textarea className="input w-full" maxLength={300} value={reason} onChange={e => setReason(e.target.value)} /></label>
      </fieldset>
      {message ? <p role="alert">{message}</p> : null}
      <button type="button" className="btn-primary" disabled={busy || !uncertain && reason.trim().length < 3} onClick={() => void submit()}>{busy ? "جارٍ الاعتماد…" : uncertain ? "إعادة الطلب نفسه" : "تأكيد المبلغ والمصدر واعتماد الالتزام"}</button>
      <button type="button" className="ms-3 underline" disabled={busy} onClick={() => void onChanged()}>تحديث الخطة</button>
    </div> : null}
  </section>;
}

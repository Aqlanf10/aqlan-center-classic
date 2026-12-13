"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { CURRENCY_LABEL, formatMoney, isCurrency } from "@/lib/money";
import type { ReceptionHandoffStatus } from "@/lib/reception-handoff";
import type { CheckoutCurrencyLine } from "@/lib/checkout-summary";
import type { BillingClassification } from "@/lib/billing-classification";
import { WALKOUT_CLASS_LABEL as CLASS_LABEL, adjustmentLabel, lineNeedsReview, walkoutNeedsReview } from "@/lib/walkout-presentation";
import { useSession } from "../SessionProvider";
import { CheckoutDueSummary } from "./CheckoutDueSummary";
import type { CheckoutDueRecommendation } from "@/lib/checkout-due-recommendation";
import { friendlyDateLong, friendlyTime } from "@/lib/reminders";
import { addDays, clinicDateString } from "@/lib/schedule";
import { CLINIC_ZONE_FALLBACK } from "@/lib/clinicZone";
import type { VisitWalkout, WalkoutLine } from "@/lib/db";
import type { Currency } from "@/lib/money";

interface WalkoutInsuranceApprovalItem {
  id: number;
  insurerName: string;
  approvalNumber: string;
  approvalDate: string;
  approvedMinor: number;
  currency: Currency;
}
interface WalkoutInsuranceSummary {
  visitInvoice: {
    invoiceId: number;
    invoiceNumber: string;
    currency: Currency;
    invoiceNetMinor: number;
    insuranceApprovedMinor: number;
    patientShareMinor: number;
    patientSettledMinor: number;
    patientRemainingMinor: number;
    patientCreditMinor: number;
    hasCreditBalanceAlert: boolean;
    approvals: WalkoutInsuranceApprovalItem[];
  } | null;
  creditBalanceAlerts: {
    invoiceId: number;
    invoiceNumber: string;
    currency: Currency;
    patientShareMinor: number;
    patientPaidMinor: number;
    creditMinor: number;
  }[];
}

/** (P0-G) ملخّص المغادرة كما يعيده الخادم مع ملخّصه المالي بكل عملة. */
type CheckoutWalkout = Pick<VisitWalkout, "visitId" | "patientId" | "patientName" | "lines" | "orthoAdjustment" | "deferred" | "nextAppointment"> & {
  summary?: CheckoutCurrencyLine[];
  signedAt?: string | null;
  receptionHandoff?: { status: ReceptionHandoffStatus; handledReason: string | null };
  insurance?: WalkoutInsuranceSummary;
};

/** تسميات التصنيف القانوني — المصدر في الخادم، والواجهة تعرضه فقط. */
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const integer = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value);
const positiveId = (value: unknown): value is number => integer(value) && value > 0;
const billingClass = (value: unknown): value is BillingClassification => typeof value === "string" && Object.hasOwn(CLASS_LABEL, value);
/** Validate consumed fields only, without inventing defaults or financial evidence. */
export function isCheckoutWalkout(value: unknown, visitId: number): value is CheckoutWalkout {
  if (!record(value) || value.visitId !== visitId || !positiveId(value.visitId)
    || !(value.patientId === null || positiveId(value.patientId)) || typeof value.patientName !== "string"
    || typeof value.deferred !== "boolean" || !Array.isArray(value.lines)) return false;
  if (!value.lines.every((line) => record(line) && typeof line.description === "string"
    && (line.toothCode === null || integer(line.toothCode)) && integer(line.quantity) && line.quantity > 0
    && integer(line.unitPriceMinor) && isCurrency(line.currency) && typeof line.included === "boolean"
    && billingClass(line.billingClass) && typeof line.financialReviewRequired === "boolean")) return false;
  if (value.orthoAdjustment !== null && (!record(value.orthoAdjustment) || !positiveId(value.orthoAdjustment.id)
    || !billingClass(value.orthoAdjustment.billingClass) || typeof value.orthoAdjustment.pendingDecision !== "boolean")) return false;
  if (value.nextAppointment !== null && (!record(value.nextAppointment)
    || typeof value.nextAppointment.date !== "string" || typeof value.nextAppointment.time !== "string")) return false;
  if (value.receptionHandoff !== undefined && (!record(value.receptionHandoff)
    || typeof value.receptionHandoff.status !== "string"
    || !["pending", "collected", "deferred", "handled"].includes(value.receptionHandoff.status)
    || !(value.receptionHandoff.handledReason === null || typeof value.receptionHandoff.handledReason === "string")
    || typeof value.signedAt !== "string" || !Number.isFinite(Date.parse(value.signedAt)))) return false;
  const fields = ["previousBalanceMinor", "newBillableMinor", "paymentsTodayMinor", "currentBalanceMinor", "todayRemainingMinor",
    "legacySuggestedMinor", "legacyRemainingMinor", "dueNowMinor"];
  return value.summary === undefined || (Array.isArray(value.summary)
    && value.summary.every((line) => record(line) && isCurrency(line.currency) && fields.every((field) => integer(line[field]))));
}

/** Review evidence takes precedence over historical generic billing classification. */
export function WalkoutLineBilling({ line }: { line: WalkoutLine }) {
  if (lineNeedsReview(line)) return (
    <span role="status" data-testid="walkout-line-financial-review"
      className="rounded-full bg-amber-100 px-2 py-0.5 font-black text-amber-900">
      يحتاج مراجعة مالية — التغطية غير محسومة
    </span>
  );
  return (
    <span className="flex items-center gap-1.5">
      <span className={`rounded-full px-2 py-0.5 font-black ${CLASS_LABEL[line.billingClass].tone}`}>{CLASS_LABEL[line.billingClass].text}</span>
      <span className="font-extrabold text-navy-900">
        {formatMoney(line.billingClass === "NEW_BILLABLE" ? line.unitPriceMinor * line.quantity : 0, line.currency)}
      </span>
    </span>
  );
}

/**
 * (CHAIR-1 Slice 5) إكمال الشبّاك بعد التوقيع — فوق الشبّاك القائم لا بدلًا عنه:
 *
 * - أسطر «مشمول بالخطة» (BILL-1: سعر صفر وعلامة) كما وُقّعت.
 * - «تأجيل الدفع»: لا سند ولا فاتورة — الرصيد يبقى على المريض، والقرار يُدقَّق باسم من اتّخذه.
 * - «ملخّص المغادرة» للطباعة من بياناتٍ قائمة.
 * - حجز الجلسة القادمة هنا بمسار حجز الجلسة القادمة نفسه (`/api/visits/[id]/next`) وحارس سعته.
 *
 * «بلا رسوم» ليس مسارًا جديدًا: يُعدَّل سعر الإجراء قبل التوقيع إلى صفر بسببٍ مكتوب (مسار تعديل
 * السعر القائم). والتحصيل نفسه يبقى في نافذة التحصيل بشرط الوردية المفتوحة.
 */
interface CheckoutExtrasProps {
  visitId: number;
  expectedPatientId?: number;
  financialVerified?: boolean;
  financialRevision?: number;
  dueRecommendation?: CheckoutDueRecommendation | null;
  /** Finance belongs to the parent walkout snapshot, never this child's clinical refresh. */
  financialSummary?: CheckoutCurrencyLine[] | null;
  collected: boolean;
  suggestedDate: string | null;
  durationMinutes: number | null;
  onChanged: () => void;
  onFinancialReadChange?: (read: { visitId: number; reviewRequired: boolean | null }) => void;
}

/** Remount all form/read/command state when the visit or current principal changes. */
export function CheckoutExtras(props: CheckoutExtrasProps) {
  const session = useSession();
  if (!session) return null;
  const owner = JSON.stringify([props.visitId, props.expectedPatientId, session.username, session.role, session.permissions ?? null]);
  return <OwnedCheckoutExtras key={owner} {...props} hideWalkoutPrint={session.role === "reception"} />;
}
function OwnedCheckoutExtras({ visitId, expectedPatientId, financialVerified = true, financialRevision = 0, dueRecommendation = null, financialSummary = null, collected, suggestedDate, durationMinutes, onChanged, onFinancialReadChange, hideWalkoutPrint = false }: CheckoutExtrasProps & { hideWalkoutPrint?: boolean }) {
  const mounted = useRef(true);
  const command = useRef(false);
  const [walkoutRead, setWalkout] = useState<CheckoutWalkout | null>(null);
  const walkout = walkoutRead?.visitId === visitId ? walkoutRead : null;
  const readRequest = useRef<AbortController | null>(null);
  const financialReviewRequired = walkout ? walkoutNeedsReview(walkout) : false;
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [date, setDate] = useState(() => suggestedDate ?? addDays(clinicDateString(new Date(), CLINIC_ZONE_FALLBACK), 28));
  const [time, setTime] = useState("10:00");
  const [booked, setBooked] = useState<string | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; readRequest.current?.abort(); };
  }, []);
  const load = useCallback(async () => {
    if (!mounted.current) return;
    setWalkout(null);
    onFinancialReadChange?.({ visitId, reviewRequired: null });
    readRequest.current?.abort();
    const request = new AbortController();
    readRequest.current = request;
    try {
      const walkoutQuery = expectedPatientId !== undefined ? `?patientId=${expectedPatientId}` : "";
      const response = await fetch(`/api/visits/${visitId}/walkout${walkoutQuery}`, { cache: "no-store", signal: request.signal });
      const payload: unknown = await response.json().catch(() => null);
      if (!mounted.current || request.signal.aborted || readRequest.current !== request) return;
      const verified = response.ok && isCheckoutWalkout(payload, visitId)
        && (expectedPatientId === undefined || payload.patientId === expectedPatientId) ? payload : null;
      setWalkout(verified);
      onFinancialReadChange?.({ visitId, reviewRequired: verified ? walkoutNeedsReview(verified) : null });
    } catch { if (mounted.current && !request.signal.aborted && readRequest.current === request) setWalkout(null); }
  }, [visitId, expectedPatientId, onFinancialReadChange]);

  useEffect(() => {
    const first = setTimeout(() => { void load(); }, 0);
    return () => { clearTimeout(first); readRequest.current?.abort(); };
  }, [load, collected, financialRevision]);

  const defer = async () => {
    if (busy || command.current || !mounted.current || !walkout) return;
    /* (P0-G) التأجيل بسببٍ مكتوب — يُحفظ في التدقيق مع اسم من قرّره. */
    const reason = window.prompt("سبب تأجيل الدفع (يُسجَّل في التدقيق):", "")?.trim() ?? "";
    if (reason.length < 3) {
      setMessage({ tone: "error", text: "اكتب سبب التأجيل (ثلاثة أحرف على الأقل)." });
      return;
    }
    command.current = true;
    setBusy(true);
    try {
      const response = await fetch(`/api/visits/${visitId}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "defer", reason }),
      });
      const payload = await response.json().catch(() => null);
      if (!mounted.current) return;
      setMessage({ tone: response.ok ? "ok" : "error", text: payload?.message ?? (response.ok ? "أُجِّل الدفع." : "تعذّر التأجيل.") });
      await load();
      if (response.ok && mounted.current) onChanged();
    } catch {
      if (mounted.current) setMessage({ tone: "error", text: "تعذّر الاتصال بالخادم." });
    } finally {
      if (mounted.current) { command.current = false; setBusy(false); }
    }
  };

  const book = async () => {
    if (busy || command.current || !mounted.current) return;
    command.current = true;
    setBusy(true);
    try {
      const response = await fetch(`/api/visits/${visitId}/next`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ date, time, durationMinutes: durationMinutes ?? 30 }),
      });
      const payload = await response.json().catch(() => null);
      if (!mounted.current) return;
      if (!response.ok) {
        setMessage({ tone: "error", text: [payload?.message, payload?.suggestionMessage].filter(Boolean).join(" ") || "تعذّر الحجز." });
        if (typeof payload?.suggestion === "string") setTime(payload.suggestion);
        return;
      }
      setBooked(`${friendlyDateLong(date)} — ${friendlyTime(time)}`);
      setMessage(null);
      await load();
      if (mounted.current) onChanged();
    } catch {
      if (mounted.current) setMessage({ tone: "error", text: "تعذّر الاتصال بالخادم." });
    } finally {
      if (mounted.current) { command.current = false; setBusy(false); }
    }
  };

  const completeHandoff = async () => {
    if (busy || command.current || !mounted.current || !walkout?.patientId || !walkout.signedAt
      || !financialVerified || walkout.receptionHandoff?.status !== "pending") return;
    const reason = window.prompt("سبب إتمام معالجة الاستقبال (لا يسقط دين المريض):", "")?.trim() ?? "";
    if (reason.length < 3 || reason.length > 300) {
      setMessage({ tone: "error", text: "اكتب سبب المعالجة من 3 إلى 300 حرف." });
      return;
    }
    command.current = true;
    setBusy(true);
    const expected = { visitId, patientId: walkout.patientId, signedAt: walkout.signedAt };
    try {
      const response = await fetch(`/api/visits/${visitId}/reception-handoff`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ patientId: expected.patientId, signedAt: expected.signedAt, reason }),
      });
      const payload: unknown = await response.json().catch(() => null);
      if (!mounted.current) return;
      const accepted = response.ok && record(payload) && payload.ok === true && payload.visitId === expected.visitId
        && payload.patientId === expected.patientId && payload.signedAt === expected.signedAt && payload.status === "handled";
      setMessage({ tone: accepted ? "ok" : "error", text: accepted
        ? "تمت المعالجة — تبقى الأرصدة والالتزامات المالية كما هي."
        : "تعذّر تأكيد معالجة الزيارة. حدّث البيانات قبل إعادة المحاولة." });
      await load();
      if (accepted && mounted.current) onChanged();
    } catch {
      if (mounted.current) {
        setMessage({ tone: "error", text: "لم يتأكد حفظ المعالجة؛ أعد تحميل الحالة قبل المحاولة." });
        await load();
      }
    } finally {
      if (mounted.current) { command.current = false; setBusy(false); }
    }
  };

  const deferred = walkout?.deferred === true;
  const parentFinanceAvailable = financialVerified && dueRecommendation !== null && dueRecommendation.patientId === expectedPatientId;
  const summary = parentFinanceAvailable ? financialSummary ?? [] : [];

  return (
    <div className="mt-3 space-y-2">
      {!walkout ? <p role="status" className="text-xs font-bold text-slate-500">ملخص المغادرة غير متحقق؛ لا تُستنتج منه حالة تغطية أو مبلغ للتحصيل.</p> : null}
      {/* (P0-G) «أُنجز اليوم» بتصنيف الخادم لكل سطر — لا حساب فوترة في الواجهة. */}
      {walkout && (walkout.lines.length > 0 || walkout.orthoAdjustment) ? (
        <section className="rounded-xl border border-slate-200 bg-white px-3 py-2" aria-label="أُنجز اليوم">
          <h4 className="mb-1 text-xs font-extrabold text-navy-900">أُنجز اليوم</h4>
          <ul className="space-y-1 text-[11px]">
            {walkout.orthoAdjustment ? (
              <li className="flex items-center justify-between gap-2">
                <span className="font-bold text-slate-800">شدّة تقويم</span>
                <span className={`rounded-full px-2 py-0.5 font-black ${CLASS_LABEL[walkout.orthoAdjustment.billingClass].tone}`}>
                  {adjustmentLabel(walkout.orthoAdjustment)}
                </span>
              </li>
            ) : null}
            {walkout.lines.map((line, index) => (
              <li key={index} className="flex items-center justify-between gap-2">
                <span className="font-bold text-slate-800">{line.description}{line.toothCode ? ` ${line.toothCode}` : ""}</span>
                <WalkoutLineBilling line={line} />
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {financialReviewRequired ? <p role="status" data-testid="walkout-financial-review"
        className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-xs font-bold text-amber-900">
        توجد بنود تحتاج مراجعة مالية؛ لا تُعامل كمشمولة أو مجانية أو كمبلغ جديد للتحصيل. مبالغ الفواتير والأرصدة المثبتة أدناه مستقلة عن هذه المراجعة.
      </p> : null}
      {financialVerified && dueRecommendation && dueRecommendation.patientId === expectedPatientId
        ? <CheckoutDueSummary recommendation={dueRecommendation} /> : null}
      {walkout?.insurance?.visitInvoice && walkout.insurance.visitInvoice.insuranceApprovedMinor > 0 ? (
        <section
          data-testid="walkout-insurance-summary"
          aria-label="المطلوب من المريض بعد موافقة التأمين"
          className="rounded-xl border border-sky-200 bg-sky-50/70 p-3 text-xs text-slate-800"
        >
          <p className="font-extrabold text-sky-950">
            تغطية التأمين الموثّقة للفاتورة {walkout.insurance.visitInvoice.invoiceNumber}
          </p>
          <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-3 tabular-nums">
            <div className="rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1.5">
              <span className="block text-[10px] font-bold text-amber-800">المطلوب من المريض الآن</span>
              <strong className="text-sm font-black text-amber-950">
                {formatMoney(walkout.insurance.visitInvoice.patientRemainingMinor, walkout.insurance.visitInvoice.currency)}
              </strong>
            </div>
            <div className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5">
              <span className="block text-[10px] text-slate-500">حصة التأمين المعتمدة</span>
              <strong className="text-xs font-extrabold text-sky-900">
                {formatMoney(walkout.insurance.visitInvoice.insuranceApprovedMinor, walkout.insurance.visitInvoice.currency)}
              </strong>
            </div>
            <div className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5">
              <span className="block text-[10px] text-slate-500">حصة المريض الكاملة</span>
              <strong className="text-xs font-extrabold text-slate-900">
                {formatMoney(walkout.insurance.visitInvoice.patientShareMinor, walkout.insurance.visitInvoice.currency)}
              </strong>
            </div>
          </div>
          {walkout.insurance.visitInvoice.approvals.length > 0 ? (
            <p className="mt-1.5 text-[11px] font-semibold text-sky-900">
              {walkout.insurance.visitInvoice.approvals
                .map((a) => `${a.insurerName} · رقم الموافقة ${a.approvalNumber} (${a.approvalDate})`)
                .join(" | ")}
            </p>
          ) : null}
        </section>
      ) : null}
      {walkout?.insurance && walkout.insurance.creditBalanceAlerts.length > 0 ? (
        <div
          role="alert"
          data-testid="walkout-credit-balance-alert"
          className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-xs font-bold text-amber-950 tabular-nums"
        >
          تنبيه رصيد دائن للمريض بعد موافقة التأمين:{" "}
          {walkout.insurance.creditBalanceAlerts
            .map((a) => `فاتورة ${a.invoiceNumber} (${formatMoney(a.creditMinor, a.currency)})`)
            .join("، ")}{" "}
          — يُراجع مع الإدارة دون تعديل السندات السابقة.
        </div>
      ) : null}
      {summary.filter(line => line.paymentsTodayMinor > 0).map(line => (
        <p key={line.currency} className="text-xs text-slate-600">مدفوع يوم الزيارة · {CURRENCY_LABEL[line.currency]}: {formatMoney(line.paymentsTodayMinor, line.currency)}</p>
      ))}
      <div className="flex flex-wrap gap-2">
        {walkout?.receptionHandoff?.status === "pending" && typeof walkout.signedAt === "string"
          && Number.isFinite(Date.parse(walkout.signedAt)) ? (
          <button type="button" onClick={() => void completeHandoff()} disabled={busy || !financialVerified}
            title="إنهاء مهمة الاستقبال بسبب موثّق؛ لا يُسقط أي دين أو مراجعة مالية"
            className="rounded-xl border border-emerald-300 bg-white px-3 py-2 text-xs font-bold text-emerald-800 disabled:opacity-40">
            تمت المعالجة
          </button>
        ) : walkout?.receptionHandoff?.status === "handled" ? (
          <span className="rounded-xl bg-emerald-50 px-3 py-2 text-xs font-bold text-emerald-900">تمت المعالجة — لا تعني سداد الرصيد{walkout.receptionHandoff.handledReason ? ` · ${walkout.receptionHandoff.handledReason}` : ""}</span>
        ) : null}
        {!collected ? (
          deferred ? (
            <span className="rounded-xl bg-slate-100 px-3 py-2 text-xs font-bold text-slate-700">أُجِّل الدفع — الرصيد باقٍ على المريض</span>
          ) : (
            <button type="button" onClick={() => void defer()} disabled={busy || !walkout}
              title="لا سند ولا فاتورة — يبقى الرصيد على المريض ويُسجَّل القرار"
              className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-bold text-slate-700 disabled:opacity-40">
              تأجيل الدفع
            </button>
          )
        ) : null}
        {!hideWalkoutPrint ? (
          <a href={`/print/walkout/${visitId}`} target="_blank" rel="noopener"
            className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-bold text-navy-800">
            🖨️ ملخّص المغادرة
          </a>
        ) : null}
      </div>

      {booked || walkout?.nextAppointment ? (
        <p className="rounded-xl bg-emerald-100 px-3 py-2 text-xs font-bold text-emerald-900">
          الموعد القادم: {booked ?? (walkout?.nextAppointment
            ? `${friendlyDateLong(walkout.nextAppointment.date)} — ${friendlyTime(walkout.nextAppointment.time)}` : "")}
        </p>
      ) : (
        <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-navy-200 bg-white px-3 py-2">
          <span className="text-xs font-extrabold text-navy-900">احجز القادمة:</span>
          <input type="date" value={date} onChange={(event) => setDate(event.target.value)} aria-label="تاريخ الجلسة القادمة"
            className="rounded-lg border border-slate-200 px-2 py-1 text-xs" />
          <input type="time" value={time} onChange={(event) => setTime(event.target.value)} aria-label="وقت الجلسة القادمة"
            className="rounded-lg border border-slate-200 px-2 py-1 text-xs" />
          <button type="button" onClick={() => void book()} disabled={busy || !date || !time}
            className="rounded-lg bg-navy-800 px-3 py-1 text-xs font-bold text-white disabled:opacity-40">
            احجز
          </button>
        </div>
      )}

      {message ? (
        <p role={message.tone === "error" ? "alert" : "status"}
          className={`text-[11px] font-bold ${message.tone === "error" ? "text-red-700" : "text-emerald-700"}`}>{message.text}</p>
      ) : null}
      {walkout && !financialReviewRequired ? <p className="text-[10px] text-slate-400">بلا رسوم؟ يُعدَّل سعر الإجراء قبل التوقيع إلى صفر بسببٍ مكتوب.</p> : null}

    </div>
  );
}

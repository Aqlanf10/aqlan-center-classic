import { CURRENCIES, type Currency } from "./money";

/**
 * منطق التأمين الصحي والفوترة — دوال خالصة بلا قاعدة بيانات.
 *
 * القاعدة الحاكمة (قرار مالك المركز):
 * 1. لا تُنقل أي ذمة إلى شركة تأمين بناءً على تقدير؛ لا تنشأ ذمة التأمين إلا بعد
 *    تسجيل «موافقة تأمين موثّقة» برقم موافقة وتاريخ ومبلغ وعملة مطابقة للفاتورة.
 * 2. عند تسجيل الموافقة الموثّقة:
 *    - تبقى قيمة الفاتورة والإيراد كما هي (مرة واحدة بلا تكرار).
 *    - تُعاد تصنيف الحصة الموافق عليها من ذمم المرضى (1201) إلى ذمم شركات التأمين (1202).
 *    - يُطالب المريض بحصته فقط = صافي الفاتورة − مجموع الموافقات النشطة عليها.
 * 3. إذا كان المريض قد دفع مسبقًا أكثر من حصته المتبقية بعد وصول الموافقة، يظهر
 *    «تنبيه رصيد دائن للمريض» بالمبلغ الفائض، دون مسح أو تعديل أي سند سابق.
 * 4. العملات منفصلة تمامًا (YER / SAR / USD) — لا جمع عابر للعملات أبدًا.
 */

export interface InsuranceCompany {
  id: number;
  name: string;
  code: string | null;
  phone: string | null;
  email: string | null;
  contactPerson: string | null;
  defaultCurrency: Currency;
  /** نسبة التغطية المرجعية % (إرشادية فقط — لا تنشئ ذمة دون موافقة موثّقة). */
  defaultCoveragePercent: number;
  /** سقف التغطية الاختياري للفاتورة الواحدة بالوحدة الصغرى (null = بلا سقف). */
  maxCoverageMinor: number | null;
  /** حساب الذمم المدينة المرتبط بالشركة في دليل الحسابات (افتراضيًا 1202). */
  receivableAccountCode: string;
  /** حساب الأصل النقدي/البنكي الافتراضي لتحصيل مستحقات الشركة (افتراضيًا 1111). */
  settlementAssetAccountCode: string;
  isActive: boolean;
  note: string | null;
  createdBy: string;
  createdAt: string;
}

export type InsuranceApprovalStatus = "active" | "voided";
export type InsurancePaymentKind = "payment" | "refund";
export type InsurancePaymentMethod = "cash" | "transfer";

export interface InsuranceApproval {
  id: number;
  insuranceCompanyId: number;
  insurerName: string;
  patientId: number;
  patientName?: string;
  patientNumber?: string;
  invoiceId: number;
  invoiceNumber?: string;
  invoiceNetMinor?: number;
  planId: number | null;
  approvalNumber: string;
  approvalDate: string;
  approvedMinor: number;
  currency: Currency;
  status: InsuranceApprovalStatus;
  voidReason: string | null;
  voidedBy: string | null;
  voidedAt: string | null;
  note: string | null;
  recordedBy: string;
  createdAt: string;
  insurerCollectedMinor: number;
  insurerRemainingMinor: number;
}

export interface InsurancePayment {
  id: number;
  receiptNumber: string;
  insuranceCompanyId: number;
  insurerName: string;
  approvalId: number;
  approvalNumber?: string;
  invoiceId: number;
  invoiceNumber?: string;
  patientId: number;
  patientName?: string;
  kind: InsurancePaymentKind;
  reversalOfId: number | null;
  amountMinor: number;
  currency: Currency;
  method: InsurancePaymentMethod;
  paymentDate: string;
  referenceNumber: string | null;
  shiftId: number | null;
  note: string | null;
  recordedBy: string;
  createdAt: string;
}

export interface InvoiceInsuranceSplit {
  invoiceNetMinor: number;
  insuranceApprovedMinor: number;
  patientShareMinor: number;
  patientSettledMinor: number;
  patientRemainingMinor: number;
  patientCreditMinor: number;
  hasCreditBalanceAlert: boolean;
  insurerCollectedMinor: number;
  insurerRemainingMinor: number;
}

export interface PatientInsuranceInvoiceBreakdown extends InvoiceInsuranceSplit {
  invoiceId: number;
  invoiceNumber: string;
  currency: Currency;
  approvals: InsuranceApproval[];
}

export interface PatientInsuranceCurrencySummary {
  currency: Currency;
  approvedMinor: number;
  insurerCollectedMinor: number;
  insurerRemainingMinor: number;
  creditBalanceMinor: number;
  hasCreditBalanceAlert: boolean;
}

export interface PatientInsuranceSummary {
  approvals: InsuranceApproval[];
  byInvoice: Record<number, PatientInsuranceInvoiceBreakdown>;
  byCurrency: Record<Currency, PatientInsuranceCurrencySummary>;
  creditBalanceAlerts: Array<{
    invoiceId: number;
    invoiceNumber: string;
    currency: Currency;
    creditMinor: number;
    patientShareMinor: number;
    patientPaidMinor: number;
    insuranceApprovedMinor: number;
  }>;
}

export interface InsurerCurrencySummary {
  currency: Currency;
  approvalCount: number;
  approvedMinor: number;
  collectedMinor: number;
  refundedMinor: number;
  netCollectedMinor: number;
  remainingMinor: number;
}

export interface InsurerReceivableStatement {
  company: InsuranceCompany;
  byCurrency: InsurerCurrencySummary[];
  approvals: InsuranceApproval[];
  payments: InsurancePayment[];
}

/**
 * حساب تقسيم فاتورة واحدة بين حصة التأمين الموافق عليها وحصة المريض.
 * لا يخلط عملات، ولا يسمح برصيد سالب في الحصص، ويكشف الرصيد الدائن للمريض بدقة.
 */
export function computeInvoiceInsuranceSplit(input: {
  invoiceNetMinor: number;
  insuranceApprovedMinor: number;
  patientSettledMinor: number;
  insurerCollectedMinor: number;
}): InvoiceInsuranceSplit {
  const invoiceNetMinor = Math.max(0, Math.trunc(input.invoiceNetMinor));
  const insuranceApprovedMinor = Math.min(invoiceNetMinor, Math.max(0, Math.trunc(input.insuranceApprovedMinor)));
  const patientShareMinor = Math.max(0, invoiceNetMinor - insuranceApprovedMinor);
  const patientSettledMinor = Math.trunc(input.patientSettledMinor);
  const patientRemainingMinor = Math.max(0, patientShareMinor - patientSettledMinor);
  const patientCreditMinor = Math.max(0, patientSettledMinor - patientShareMinor);
  const insurerCollectedMinor = Math.max(0, Math.trunc(input.insurerCollectedMinor));
  const insurerRemainingMinor = Math.max(0, insuranceApprovedMinor - insurerCollectedMinor);
  return {
    invoiceNetMinor,
    insuranceApprovedMinor,
    patientShareMinor,
    patientSettledMinor,
    patientRemainingMinor,
    patientCreditMinor,
    hasCreditBalanceAlert: patientCreditMinor > 0,
    insurerCollectedMinor,
    insurerRemainingMinor,
  };
}

export function emptyPatientInsuranceSummary(): PatientInsuranceSummary {
  const byCurrency = {} as Record<Currency, PatientInsuranceCurrencySummary>;
  for (const currency of CURRENCIES) {
    byCurrency[currency] = {
      currency,
      approvedMinor: 0,
      insurerCollectedMinor: 0,
      insurerRemainingMinor: 0,
      creditBalanceMinor: 0,
      hasCreditBalanceAlert: false,
    };
  }
  return {
    approvals: [],
    byInvoice: {},
    byCurrency,
    creditBalanceAlerts: [],
  };
}

export function isIsoDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/**
 * احتساب مبلغ التغطية المقترح بناءً على نسبة التغطية المرجعية وسقف الشركة (إن وُجد).
 * يُستخدم كمساعد إدخال فقط عند توثيق موافقة التأمين؛ ولا يرحّل أي ذمة من تلقاء نفسه.
 */
export function suggestedCoverageMinor(
  remainingApprovableMinor: number,
  company: Pick<InsuranceCompany, "defaultCoveragePercent" | "maxCoverageMinor">,
): number {
  const base = Math.max(0, Math.trunc(remainingApprovableMinor));
  const pct = Math.min(100, Math.max(0, Math.round(company.defaultCoveragePercent)));
  let suggested = Math.round((base * pct) / 100);
  if (company.maxCoverageMinor !== null && company.maxCoverageMinor >= 0) {
    suggested = Math.min(suggested, Math.trunc(company.maxCoverageMinor));
  }
  return Math.min(base, Math.max(0, suggested));
}

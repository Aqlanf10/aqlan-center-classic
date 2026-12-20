import { readVisitFinancialContexts } from "./visit-financial-context-db";
import { VISIT_SOURCE_SUMMARY, type VisitFinancialContext } from "./visit-financial-context";
import { UNVERIFIED_VISIT_INVOICE_LABEL } from "./visit-financial-presentation";
import { invoiceSettlementLineage } from "./invoice-settlement-lineage";
import {withFinancialReadSnapshot} from "./financial-read-snapshot";
import {usesSharedLocalDatabaseConnection,type DbClient,type DbPool} from "./db";
import {readCurrencyReclassificationEvidence} from "./invoice-currency-evidence";
import { isDisbursementReport, type DisbursementReportId } from "./report-access";
import { loadDisbursementReport } from "./report-disbursements";
/**
 * محرك التقارير — كل الحساب يجري هنا على الخادم.
 *
 * القاعدة المحاسبية التي يقوم عليها كله (وثيقة المتطلبات، البند ١٧):
 *
 *   رصيد المريض = الرصيد الافتتاحي + صافي الفواتير − الدفعات (والاسترداد يعكس)
 *
 * لا «قيمة الخطة ناقص المدفوع»: الخطة اتفاق قد يتغيّر، والفاتورة واقعة. وكل رقم
 * في هذه التقارير مشتق من حركات مسجّلة فعلًا — لا يُحذف منها شيء بصمت (الاسترداد
 * يُسجَّل حركة معاكسة لا محوًا).
 *
 * ولأعمار الديون وتصنيف التحصيل (جديد/سابق) نستخدم **FIFO**: الدفعة تُغطّي أقدم
 * دين أولًا — وهو العرف المحاسبي، وهو ما يفعله من يقبض المال على المكشوف.
 *
 * ملاحظة بنية: كل الحالة تُمرَّر داخل `ReportContext` — لا خزّانات على مستوى
 * الوحدة، لأن عملية Next واحدة تخدم طلبات متزامنة، وخزان مشترك يعني تقريرًا
 * يختلط ببيانات طلبٍ آخر بلا أثر في السجلات.
 */

import { payableAmountSql, payableSettledTotalSql, PLAN_FUNDED_BY_AGREEMENT_SQL, getPool, ensureSchema, getSettings, getSettingsWith, listParties, listPartiesWith, listServices, listServicesWith, commissionReport, listOpenPastAppointments, listOpenPastAppointmentsWith, listMissedAppointments, listMissedAppointmentsWith, listLapsedPatients, listLapsedPatientsWith, materialRateAsOf, materialRateTimeline, listOrthoDuplicateAdjustments, listOrthoDuplicateAdjustmentsWith, commissionDetailReport, commissionDetailReportWith, computeDebtRows, CLINIC_TIME_ZONE, type CommissionRow } from "./db";
import { CHAIR_EVENT_ROW_CAP, REFERRAL_HISTORY_ROW_CAP, loadChairFlowWith, loadInternalReferralsWith } from "./reports-ops";
import { REFERRAL_SPECIALTY_LABEL, WORKFLOW_STATE_LABEL, type ReferralSpecialty, type WorkflowState } from "./referrals";
import { CATEGORY_LABEL } from "./services-catalog";
import { CURRENCIES, formatMoney, isCurrency, requireCurrency, settlementTargetCurrency, settlePaymentMinor, FinancialCurrencyIntegrityError, type Currency, type DocumentCurrencyRef, CLINIC_BASE_CURRENCY } from "./money";
import type {
  ReportFilters, ReportResult, ReportRow, KpiItem, ReportColumn, ComparisonEntry,
  PeriodPreset, DebtMode, PatientStatusFilter, DebtStatusFilter,
  CurrencyFilter, CompareMode, ReportOptions,
} from "./reports-types";
import { PATIENT_STATUS_LABEL, PAYMENT_METHOD_LABEL, COMMON_COLUMNS } from "./reports-types";
import { attributeByKey, attributeCollections, collectedParts, type AttributionInput, type OpeningsByCurrency } from "./report-attribution";

/** خط نسب المواد الزمني لكل تخصص — كما يقرؤه محرّك العمولات. */
type MaterialRateTimeline = Awaited<ReturnType<typeof materialRateTimeline>>;
import { loadCapacityContextWith } from "./capacity-context";
import {
  activityBySpecialty, emptyRecord as emptySpecialtyRecord, labCostBySpecialty,
  parseSpecialtyDoctorKey, proceduresBySpecialtyDoctor, specialtyDoctorKey,
  type SpecialtyLabCost, type SpecialtyProcedure,
} from "./specialty-activity";

// ─── حساب التواريخ بتوقيت العيادة ───────────────────────────────────────────

function clinicTodayISO(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: CLINIC_TIME_ZONE }).format(now);
}

function toUTC(iso: string): number {
  return Date.parse(`${iso}T00:00:00Z`);
}

function fromUTC(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function addDays(iso: string, days: number): string {
  return fromUTC(toUTC(iso) + days * 86_400_000);
}

function addMonths(iso: string, months: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  const total = y * 12 + (m - 1) + months;
  const year = Math.floor(total / 12);
  const month = (total % 12) + 1;
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${year}-${String(month).padStart(2, "0")}-${String(Math.min(d, lastDay)).padStart(2, "0")}`;
}

function addYears(iso: string, years: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  const lastDay = new Date(Date.UTC(y + years, m, 0)).getUTCDate();
  return `${y + years}-${String(m).padStart(2, "0")}-${String(Math.min(d, lastDay)).padStart(2, "0")}`;
}

function startOfMonth(iso: string): string {
  return `${iso.slice(0, 7)}-01`;
}

function endOfMonth(iso: string): string {
  const [y, m] = iso.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${iso.slice(0, 7)}-${String(last).padStart(2, "0")}`;
}

/** الأسبوع في اليمن يبدأ السبت. */
function startOfWeek(iso: string): string {
  const dow = new Date(Date.parse(`${iso}T12:00:00Z`)).getUTCDay(); // الأحد=0 … السبت=6
  const back = (dow + 1) % 7; // السبت → 0
  return addDays(iso, -back);
}

function startOfQuarter(iso: string): string {
  const [y, m] = iso.split("-").map(Number);
  const q = Math.floor((m - 1) / 3) * 3 + 1;
  return `${y}-${String(q).padStart(2, "0")}-01`;
}

function endOfQuarter(iso: string): string {
  return addDays(addMonths(startOfQuarter(iso), 3), -1);
}

/** يقرأ الفترة ويحلّها إلى مدى فعلي. مصدَّر للاختبارات. */
export function resolvePeriod(
  preset: PeriodPreset,
  from?: string | null,
  to?: string | null,
  today: string = clinicTodayISO(),
): { from: string; to: string } {
  switch (preset) {
    case "today":
      return { from: today, to: today };
    case "yesterday": {
      const y = addDays(today, -1);
      return { from: y, to: y };
    }
    case "this_week":
      return { from: startOfWeek(today), to: today };
    case "this_month":
      return { from: startOfMonth(today), to: endOfMonth(today) };
    case "prev_month": {
      const pm = addMonths(startOfMonth(today), -1);
      return { from: pm, to: endOfMonth(pm) };
    }
    case "this_quarter":
      return { from: startOfQuarter(today), to: endOfQuarter(today) };
    case "this_year":
      return { from: `${today.slice(0, 4)}-01-01`, to: `${today.slice(0, 4)}-12-31` };
    case "prev_year": {
      const y = String(Number(today.slice(0, 4)) - 1);
      return { from: `${y}-01-01`, to: `${y}-12-31` };
    }
    case "custom": {
      const f = /^\d{4}-\d{2}-\d{2}$/.test(from ?? "") ? (from as string) : startOfMonth(today);
      const t = /^\d{4}-\d{2}-\d{2}$/.test(to ?? "") ? (to as string) : today;
      return f <= t ? { from: f, to: t } : { from: t, to: f };
    }
  }
}

/** فترة المقارنة: السابقة بالطول نفسه، أو نفس الفترة قبل سنة. */
function comparisonRange(from: string, to: string, mode: CompareMode): { from: string; to: string; label: string } | null {
  if (mode === "none") return null;
  if (mode === "prev_year") {
    return {
      from: addYears(from, -1),
      to: addYears(to, -1),
      label: `نفس الفترة قبل سنة (${addYears(from, -1)} → ${addYears(to, -1)})`,
    };
  }
  const lengthDays = Math.round((toUTC(to) - toUTC(from)) / 86_400_000);
  return {
    from: addDays(from, -(lengthDays + 1)),
    to: addDays(from, -1),
    label: `الفترة السابقة (${addDays(from, -(lengthDays + 1))} → ${addDays(from, -1)})`,
  };
}

const num = (value: string | number | null | undefined): number => Number(value ?? 0);

/**
 * تاريخ اليوم **كما تراه القاعدة نفسها** — هو المعيار الذي حُسبت به تواريخ الحركات.
 *
 * لماذا من القاعدة لا من Intl؟ لأن PGlite المحلي يتجاهل `AT TIME ZONE` (المكيّف في
 * db.ts يحذفها فيُحسب كل شيء بتوقيت UTC)، بينما Postgres الحقيقي يحترم توقيت
 * العيادة. ومن يحسب «اليوم» بطريقة غير التي حُسبت بها تواريخ الفواتير والدفعات
 * يرى تقرير اليوم فارغًا مع بيانات موجودة — بلا خطأ ظاهر.
 */
export async function dbTodayISO(): Promise<string> {
  await ensureSchema();
  return dbTodayISOWith(getPool());
}

export async function dbTodayISOWith(q: Pick<DbClient, "query">): Promise<string> {
  const { rows } = await q.query<{ today: string }>(
    `SELECT (NOW() AT TIME ZONE $1)::date::text AS today`,
    [CLINIC_TIME_ZONE],
  );
  return rows[0]?.today ?? clinicTodayISO();
}

function monthName(month: number): string {
  return [
    "يناير", "فبراير", "مارس", "أبريل", "مايو", "يونيو",
    "يوليو", "أغسطس", "سبتمبر", "أكتوبر", "نوفمبر", "ديسمبر",
  ][month - 1] ?? "—";
}

function formatArabicDate(iso: string | null): string {
  if (!iso) return "—";
  const [y, m, d] = iso.split("-");
  return `${d}/${m}/${y}`;
}

// ─── تحميل حركات المرضى (الأساس لكل تقارير المديونية) ────────────────────────

/**
 * (P-01/D-1) فاتورةٌ تعرف عملتها — `base_currency` تُقرأ من الصف نفسه وتسري معه
 * إلى كل مجمِّعٍ بعده. لا تُجمع فاتورتان بعملتين في رقمٍ واحد أبدًا.
 */
interface MovementInvoice {
  id: number; date: string; totalMinor: number; discountMinor: number; netMinor: number;
  currency: Currency; planId: number | null; categories: string[]; doctorIds: number[]; items: string[];
  /** (تقارير R1) بنود الفاتورة كما هي — الكمية والقيمة والطبيب والخدمة لكل بند. `netMinor`
   * نصيب البند من صافي الفاتورة بعد الخصم (توزيعٌ تناسبي بالباقي الأكبر). */
  lines: MovementLine[];
}

interface MovementLine {
  serviceId: number | null; description: string; quantity: number;
  totalMinor: number; netMinor: number; doctorId: number | null; category: string | null;
}

/**
 * (تقارير R1) زيارةٌ من سجل الزيارات نفسه — مصدر حقيقة «من زار المركز».
 * كانت الأعداد تُشتق من «تاريخ آخر زيارة» للمريض فتضيع كل زيارةٍ قبلها.
 */
export interface ReportVisit {
  id: number;
  patientId: number | null;
  patientName: string;
  patientNumber: string | null;
  phone: string | null;
  date: string;
  arrivedAt: string;
  calledAt: string | null;
  seatedAt: string | null;
  finishedAt: string | null;
  status: string;
  doctorId: number | null;
  invoiceId: number | null;
  appointmentId: number | null;
  chair: number | null;
  /** أول زيارة مسجّلة لهذا المريض (مراجعٌ جديد). */
  firstVisit: boolean;
  /** Recorded clinical work, independent of invoicing or payment. */
  procedures?: { serviceId: number; description: string; category: string | null }[];
}

/**
 * (P-01/D-1) دفعةٌ تحمل هدف تسويتها (عقد money.ts): عملة فاتورتها، أو عملة
 * خطتها للدفعة المقدَّمة قبل الفوترة، أو الأساس لمن لا فاتورة له ولا خطة.
 * `settlementMinor` قيمةُ تسويتها بدلوها: بمبلغها إن كانت بعملة الدلو، وبمكافئها
 * المسجَّل بسعر يومها إن كانت بعملة أخرى عن فاتورةٍ أساسية — العقد القائم نفسه.
 */
interface MovementPayment {
  allocation?:import("./invoice-currency-evidence").SettlementReclassification;
  id: number; date: string; kind: string; amountMinor: number; currency: Currency;
  /** (RPT-SPEC) لحظة الدفعة (ISO) — لنسبة المواد السارية وقت الحدث. */
  at?: string;
  baseMinor: number; method: string; invoiceId: number | null; planId: number | null;
  /** (P1-5ب) دفعةٌ تسدّد الرصيد الافتتاحي بهذه العملة. */
  openingCurrency: Currency | null;
  settlementCurrency: Currency; settlementMinor: number;
  createdBy: string | null; note: string | null;
}

/** (P-01/D-1) خطةٌ تعرف عملة اتفاقها — قيمتها بعملتها لا بعملة الدفاتر. */
interface MovementPlan {
  id: number; title: string; totalMinor: number; currency: Currency; status: string; startDate: string;
  categories: string[]; paidMinor: number;
  /** (Reports R4) قيمة الخطة موزّعةً على تخصصات بنودها (الباقي الأكبر) — فلا تتكرر في تخصصين. */
  categoryShares: { category: string | null; minor: number }[];
}

interface PatientMovement {
  currencyCorrections?:{invoiceId:number;invoiceNumber:string;issuedDate:string;date:string;minor:number;currency:Currency}[];
  insuranceApprovals?: {
    id: number;
    invoiceId: number;
    invoiceNumber: string;
    insurerName: string;
    approvalNumber: string;
    date: string;
    voidedDate: string | null;
    currency: Currency;
    approvedMinor: number;
  }[];
  patientId: number; patientNumber: string; name: string; phone: string | null;
  createdDate: string | null; lastVisitDate: string | null;
  status: keyof typeof PATIENT_STATUS_LABEL;
  /** (P3-8ب) من أين جاء، ومن أحاله. */
  referralSource: string | null; referredBy: string | null;
  /** (P1-5ب) الرصيد الافتتاحي بعملته. */
  openings: OpeningsByCurrency;
  invoices: MovementInvoice[];
  payments: MovementPayment[];
  plans: MovementPlan[];
  visitDoctorIds: number[];
}

async function loadMovements(opts: {
  asOf?:string;
  patientId?: number | null;
  patientStatus?: PatientStatusFilter;
}): Promise<PatientMovement[]> {
  await ensureSchema();
  return withFinancialReadSnapshot(getPool(),runner=>loadMovementsInSnapshot(opts,runner),usesSharedLocalDatabaseConnection());
}
async function loadMovementsInSnapshot(opts:Parameters<typeof loadMovements>[0],pool:DbClient|DbPool):Promise<PatientMovement[]>{
  // حالة المريض مشتقّة: آخر خطة علاج، فإن لم توجد فحداثة آخر زيارة.
  const statusExpr = `
    COALESCE(
      (SELECT tp.status FROM treatment_plans tp
        WHERE tp.patient_id = p.id ORDER BY tp.start_date DESC, tp.id DESC LIMIT 1),
      CASE WHEN (SELECT MAX(v.arrived_at) FROM visits v WHERE v.patient_id = p.id) > NOW() - INTERVAL '180 days'
        THEN 'active' ELSE 'unknown' END
    )`;

  const patientsResult = await pool.query<{
    id: number; patient_number: string; full_name: string; phone: string | null;
    created_date: string | null; last_visit: string | null; status: string;
    referral_source: string | null; referred_by: string | null;
  }>(
    `SELECT p.id, p.patient_number, p.full_name, p.phone, p.referral_source, p.referred_by,
            (p.created_at AT TIME ZONE $1)::date::text AS created_date,
            (SELECT MAX((v.arrived_at AT TIME ZONE $1)::date)::text FROM visits v WHERE v.patient_id = p.id) AS last_visit,
            (${statusExpr}) AS status
       FROM patients p
      WHERE ($2::int IS NULL OR p.id = $2::int)
        AND ($3::text IS NULL OR (${statusExpr}) = $3::text)
      ORDER BY p.id`,
    [CLINIC_TIME_ZONE, opts.patientId ?? null, opts.patientStatus && opts.patientStatus !== "all" ? opts.patientStatus : null],
  );

  if (patientsResult.rows.length === 0) return [];
  const ids = patientsResult.rows.map((row) => row.id);

  const [
    invoicesRes, paymentsRes, openingRes, plansRes, invoiceCurrenciesRes, visitDoctorsRes, linesRes,
  ] = await Promise.all([
    // (P-01/D-1) عملة الفاتورة تُقرأ مع صفّها — أساس كل تجميع لاحق.
    pool.query<{
      id: number; patient_id: number; date: string; total: string; discount: string;
      base_currency: string; plan_id: number | null;
      categories: string[] | null; doctor_ids: number[] | null; items: string[] | null;
    }>(
      `SELECT i.id, i.patient_id, (i.created_at AT TIME ZONE $1)::date::text AS date,
              i.total_minor::text AS total, i.discount_minor::text AS discount, i.base_currency, i.plan_id,
              (SELECT COALESCE(json_agg(DISTINCT s.category) FILTER (WHERE s.category IS NOT NULL), '[]'::json)
                 FROM invoice_items it LEFT JOIN services s ON s.id = it.service_id
                WHERE it.invoice_id = i.id) AS categories,
              (SELECT COALESCE(json_agg(DISTINCT it.doctor_id) FILTER (WHERE it.doctor_id IS NOT NULL), '[]'::json)
                 FROM invoice_items it WHERE it.invoice_id = i.id) AS doctor_ids,
              (SELECT COALESCE(json_agg(DISTINCT it.description) FILTER (WHERE it.description IS NOT NULL), '[]'::json)
                 FROM invoice_items it WHERE it.invoice_id = i.id) AS items
         FROM invoices i
        WHERE (i.status <> 'cancelled' OR EXISTS(SELECT 1 FROM invoice_corrections c JOIN invoice_settlement_reclassifications d ON d.correction_id=c.id
          WHERE c.original_invoice_id=i.id AND (d.created_at AT TIME ZONE $1)::date>$3::date)) AND i.patient_id = ANY($2::int[])`,
      [CLINIC_TIME_ZONE, ids,opts.asOf??clinicTodayISO()],
    ),
    pool.query<{
      id: number; patient_id: number; date: string; kind: string; amount: string; currency: string;
      base: string; method: string; invoice_id: number | null; plan_id: number | null;
      opening_currency: string | null;
      created_by: string | null; note: string | null; created_at: Date;
    }>(
      `SELECT id, patient_id, (created_at AT TIME ZONE $1)::date::text AS date, kind, created_at,
              amount_minor::text AS amount, currency, base_amount_minor::text AS base,
              method, invoice_id, plan_id, opening_currency, created_by, note
         FROM payments WHERE patient_id = ANY($2::int[])`,
      [CLINIC_TIME_ZONE, ids],
    ),
    pool.query<{ patient_id: number; currency: string; as_of: string; amount: string }>(
      `SELECT patient_id, currency, as_of_date::text AS as_of, amount_minor::text AS amount
         FROM patient_opening_balances WHERE patient_id = ANY($1::int[])`,
      [ids],
    ),
    // (P-01/D-1) عملة اتفاق الخطة مع صفّها — قيمة الخطة بعملتها.
    pool.query<{
      id: number; patient_id: number; title: string; total: string; base_currency: string;
      status: string; start_date: string; categories: string[] | null;
      category_weights: { category: string | null; weight: string }[] | null;
    }>(
      `SELECT tp.id, tp.patient_id, tp.title, tp.total_minor::text AS total,
              tp.base_currency, tp.status,
              tp.start_date::text AS start_date,
              (SELECT COALESCE(json_agg(DISTINCT pi.category) FILTER (WHERE pi.category IS NOT NULL), '[]'::json)
                 FROM plan_items pi WHERE pi.plan_id = tp.id) AS categories,
              (SELECT COALESCE(json_agg(json_build_object('category', w.category, 'weight', w.weight::text)), '[]'::json)
                 FROM (SELECT pi.category, SUM(GREATEST(pi.quantity, 0) * GREATEST(pi.unit_price_minor, 0)) AS weight
                         FROM plan_items pi WHERE pi.plan_id = tp.id AND pi.status <> 'cancelled'
                        GROUP BY pi.category) w) AS category_weights
         FROM treatment_plans tp WHERE tp.patient_id = ANY($1::int[])`,
      [ids],
    ),
    /* (المراجعة النهائية ٢) الخريطة المرجعية الشاملة لعملة كل فاتورة —
     * الملغاة معها ومع مالكها: الدفعة واقعة تاريخية، وهدف تسويتها عملة
     * فاتورتها وإن أُلغيت لاحقًا. والمرجع الذي لا تحلّه هذه الخريطة هو
     * فساد الربط الحقيقي. (المراجعة النهائية للمال ٢) المالك يُقرأ مع
     * العملة: مرجع مريضٍ آخر داخل النطاق ربطٌ عابر يُقال لا يُستعار. */
    pool.query<{ id: number; patient_id: number; base_currency: string }>(
      `SELECT id, patient_id, base_currency FROM invoices WHERE patient_id = ANY($1::int[])`,
      [ids],
    ),
    pool.query<{ patient_id: number; doctor_id: number }>(
      `SELECT DISTINCT patient_id, doctor_id FROM visits
        WHERE doctor_id IS NOT NULL AND patient_id = ANY($1::int[])`,
      [ids],
    ),
    // (تقارير R1) بنود الفواتير — الكمية والقيمة والطبيب والخدمة لكل بند.
    pool.query<{
      invoice_id: number; service_id: number | null; description: string; quantity: string;
      total_minor: string; doctor_id: number | null; category: string | null;
    }>(
      `SELECT it.invoice_id, it.service_id, it.description, it.quantity::text AS quantity,
              it.total_minor::text AS total_minor, it.doctor_id, s.category
         FROM invoice_items it
         JOIN invoices i ON i.id = it.invoice_id
         LEFT JOIN services s ON s.id = it.service_id
        WHERE (i.status <> 'cancelled' OR EXISTS(SELECT 1 FROM invoice_corrections c
          JOIN invoice_settlement_reclassifications d ON d.correction_id=c.id
          WHERE c.original_invoice_id=i.id AND (d.created_at AT TIME ZONE $3)::date>$2::date))
          AND i.patient_id = ANY($1::int[])
        ORDER BY it.invoice_id, it.id`,
      [ids,opts.asOf??clinicTodayISO(),CLINIC_TIME_ZONE],
    ),
  ]);

  const byId = new Map<number, PatientMovement>();
  for (const row of patientsResult.rows) {
    byId.set(row.id, {
      patientId: row.id,
      patientNumber: row.patient_number,
      name: row.full_name,
      phone: row.phone,
      createdDate: row.created_date,
      lastVisitDate: row.last_visit,
      referralSource: row.referral_source ?? null,
      referredBy: row.referred_by ?? null,
      status: (PATIENT_STATUS_LABEL[row.status] ? row.status : "unknown") as keyof typeof PATIENT_STATUS_LABEL,
      openings: {},
      invoices: [],
      payments: [],
      plans: [],
      visitDoctorIds: [],
    });
  }

  for (const row of invoicesRes.rows) {
    byId.get(row.patient_id)?.invoices.push({
      id: row.id,
      date: row.date,
      totalMinor: num(row.total),
      discountMinor: num(row.discount),
      netMinor: Math.max(0, num(row.total) - num(row.discount)),
      // (P-01 owner review — تصحيح ٣) عملة الفاتورة تُتحقَّق — fail-closed:
      // المجهولة ترفع التقرير ولا تُوسَم أساسًا فتمزج الأرصدة.
      currency: requireCurrency(row.base_currency, "فاتورة", row.id),
      planId: row.plan_id,
      categories: row.categories ?? [],
      doctorIds: row.doctor_ids ?? [],
      items: row.items ?? [],
      lines: [],
    });
  }
  {
    const invoiceById = new Map<number, MovementInvoice>();
    for (const patient of byId.values()) for (const invoice of patient.invoices) invoiceById.set(invoice.id, invoice);
    for (const row of linesRes.rows) {
      invoiceById.get(row.invoice_id)?.lines.push({
        serviceId: row.service_id,
        description: row.description,
        quantity: Math.max(0, Number(row.quantity) || 0),
        totalMinor: num(row.total_minor),
        netMinor: 0,
        doctorId: row.doctor_id,
        category: row.category,
      });
    }
    for (const invoice of invoiceById.values()) allocateLineNet(invoice);
  }
  for (const row of paymentsRes.rows) {
    byId.get(row.patient_id)?.payments.push({
      id: row.id,
      date: row.date,
      at: new Date(row.created_at).toISOString(),
      kind: row.kind,
      amountMinor: num(row.amount),
      // (P-01 owner review — تصحيح ٣) عملة الدفعة تُتحقَّق — fail-closed.
      currency: requireCurrency(row.currency, "دفعة", row.id),
      baseMinor: num(row.base),
      method: row.method,
      invoiceId: row.invoice_id,
      planId: row.plan_id,
      openingCurrency: row.opening_currency === null ? null : requireCurrency(row.opening_currency, "دفعة رصيد سابق", row.id),
      // (P-01/D-1) هدف التسوية يُحسب هنا مرة واحدة (عقد money.ts): عملة فاتورتها
      // أو خطتها أو الأساس، والقيمة بمبلغها إن وافقت الدلو وبمكافئها المسجَّل وإلا.
      settlementCurrency: "YER",
      settlementMinor: 0,
      createdBy: row.created_by,
      note: row.note,
    });
  }
  for (const row of openingRes.rows) {
    const patient = byId.get(row.patient_id);
    if (patient) {
      patient.openings[requireCurrency(row.currency, "رصيد افتتاحي", row.patient_id)] = { date: row.as_of, minor: num(row.amount) };
    }
  }
  for (const row of plansRes.rows) {
    byId.get(row.patient_id)?.plans.push({
      id: row.id,
      title: row.title,
      totalMinor: num(row.total),
      // (P-01 owner review — تصحيح ٣) عملة الخطة تُتحقَّق — fail-closed.
      currency: requireCurrency(row.base_currency, "خطة علاج", row.id),
      status: row.status,
      startDate: row.start_date,
      categories: row.categories ?? [],
      paidMinor: 0,
      categoryShares: splitByWeights(
        num(row.total),
        (row.category_weights ?? []).map((item) => ({ category: item.category, weight: num(item.weight) })),
      ),
    });
  }
  for (const row of visitDoctorsRes.rows) {
    byId.get(row.patient_id)?.visitDoctorIds.push(row.doctor_id);
  }

  // (P-01/D-1) أهداف التسوية: خرائط عملة الفواتير والخطط لكل مريض، ثم توقيع كل
  // دفعة بدلوها وقيمة تسويتها — قبل أي تجميع، لا داخله.
  // (P-01 owner review — تصحيح ٣) المرجع الضائع يُقال ولا يُفترض أساسًا: الدفعة
  // المرتبطة بفاتورةٍ أو خطةٍ لا تُوجد في حركات مريضها = فسادُ ربطٍ يرفع خطأ
  // سلامةٍ مالية، لا تسويةٌ صامتة بدلو الأساس.
  /* (المراجعة النهائية ٢) الخريطة المرجعية الشاملة — الملغاة معها — هي مرجع
   * حلّ عملة الفاتورة المربوطة: الدفعة واقعة تاريخية تسوّي دلو عملة فاتورتها
   * وإن أُلغيت لاحقًا (المحركات المالية كلها على هذا العقد). وما لا تحلّه
   * الخريطة هو فساد الربط الحقيقي فيُقال (fail-closed). (المراجعة النهائية
   * للمال ٢) والمرجع يحمل مالكه: الخريطة عبر مجموعة مرضى فالملكية شرط. */
  const authoritativeInvoiceRefById = new Map<number, DocumentCurrencyRef>();
  for (const row of invoiceCurrenciesRes.rows) {
    authoritativeInvoiceRefById.set(row.id, {
      patientId: row.patient_id,
      currency: requireCurrency(row.base_currency, "فاتورة", row.id),
    });
  }

  const currencyAllocations=new Map<number,import("./invoice-currency-evidence").SettlementReclassification>();
  for(const event of await readCurrencyReclassificationEvidence({query:pool.query.bind(pool)},ids)){
    if(clinicTodayISO(new Date(event.createdAt))<=(opts.asOf??clinicTodayISO()))currencyAllocations.set(event.paymentId,event);
  }
  for (const patient of byId.values()) {
    const planById = new Map(patient.plans.map((plan) => [plan.id, plan]));
    for (const payment of patient.payments) {
      let target: Currency;
      if (payment.invoiceId != null) {
        const invoiceRef = authoritativeInvoiceRefById.get(payment.invoiceId);
        if (invoiceRef === undefined) {
          throw new FinancialCurrencyIntegrityError(
            "دفعة مرتبطة بفاتورة لا تُحلّ عملتها",
            `#${payment.id} → فاتورة #${payment.invoiceId}`,
            "مرجع غير محلول",
          );
        }
        /* (المراجعة النهائية للمال ٢) ملكية المرجع شرطٌ لا مجرد وجوده في
         * نطاق التقرير: فاتورة مريضٍ آخر داخل النطاق تُقال ربطًا عابرًا، ولا
         * يُستعار هدفها لتسوية دفعة غيرها. */
        if (invoiceRef.patientId !== patient.patientId) {
          throw new FinancialCurrencyIntegrityError(
            "دفعة مرتبطة بفاتورة مريضٍ آخر",
            `#${payment.id} → فاتورة #${payment.invoiceId} (لمريض #${invoiceRef.patientId})`,
            "مرجع عابر للمرضى",
          );
        }
        target = invoiceRef.currency;
      } else if (payment.planId != null) {
        /* خريطة الخطط من حركات مريض الدفعة وحده (planById أعلاه) — فالمرجع
         * العابر للمرضى لا يُحلّ أصلًا وفساد الربط يُقال. */
        const plan = planById.get(payment.planId);
        if (!plan) {
          throw new FinancialCurrencyIntegrityError(
            "دفعة مقيدة على خطة ليست من حركات مريضها",
            `#${payment.id} → خطة #${payment.planId}`,
            "مرجع ضائع",
          );
        }
        target = plan.currency;
      } else if (payment.openingCurrency) {
        // (P1-5ب) سداد رصيدٍ سابق بعملته — يسوّي دلو تلك العملة.
        target = payment.openingCurrency;
      } else {
        target = settlementTargetCurrency(
          { kind: payment.kind, currency: payment.currency },
          null,
        );
      }
      const allocation=currencyAllocations.get(payment.id);
      if(allocation){target=allocation.targetCurrency;payment.allocation=allocation;}
      payment.settlementCurrency = target;
      /* (المراجعة النهائية للمال ٣) قاعدة التسوية الواحدة: بمبلغها بعملة
       * الهدف، وبمكافئها الأساسي المسجَّل إن كان الهدف الأساس — والعابر بين
       * أجنبيين لا سعر تاريخيًّا يحوّله فيُقال (fail-closed). */
      payment.settlementMinor = settlePaymentMinor(
        { amountMinor: payment.amountMinor, currency: payment.currency, baseAmountMinor: payment.baseMinor, id: payment.id },
        target,
      );
    }
  }

  const {rows:currencyCorrections}=await pool.query<{patient_id:number;invoice_id:number;invoice_number:string;issued_date:string;date:string;minor:string;currency:Currency}>(`
    SELECT d.patient_id,i.id AS invoice_id,i.invoice_number,(i.created_at AT TIME ZONE $1)::date::text AS issued_date,d.source_currency AS currency,
      (d.created_at AT TIME ZONE $1)::date::text AS date,(i.total_minor-i.discount_minor)::text AS minor
    FROM invoice_settlement_reclassifications d JOIN invoice_corrections c ON c.id=d.correction_id JOIN invoices i ON i.id=c.original_invoice_id
    WHERE d.patient_id=ANY($2::int[]) AND (d.created_at AT TIME ZONE $1)::date<=$3::date`,[CLINIC_TIME_ZONE,ids,opts.asOf??clinicTodayISO()]);
  for(const row of currencyCorrections){const patient=byId.get(row.patient_id);if(patient)(patient.currencyCorrections??=[]).push({invoiceId:row.invoice_id,invoiceNumber:row.invoice_number,issuedDate:row.issued_date,date:row.date,minor:num(row.minor),currency:row.currency});}

  let hasInsuranceTables = false;
  try {
    const { rows: insTableCheck } = await pool.query<{ present: boolean }>(
      "SELECT to_regclass('insurance_approvals') IS NOT NULL AND to_regclass('insurance_companies') IS NOT NULL AS present",
    );
    hasInsuranceTables = Boolean(insTableCheck[0]?.present);
  } catch {
    hasInsuranceTables = false;
  }
  const { rows: insuranceApprovalRows } = hasInsuranceTables
    ? await pool.query<{
        id: number;
        patient_id: number;
        invoice_id: number;
        invoice_number: string;
        insurer_name: string;
        approval_number: string;
        approval_date: string;
        voided_date: string | null;
        currency: Currency;
        approved_minor: string;
      }>(
        `SELECT ia.id, ia.patient_id, ia.invoice_id, i.invoice_number,
                COALESCE(NULLIF(ia.insurer_name_snapshot, ''), ic.name) AS insurer_name,
                ia.approval_number, ia.approval_date::text AS approval_date,
                CASE WHEN ia.voided_at IS NULL THEN NULL ELSE (ia.voided_at AT TIME ZONE $1)::date::text END AS voided_date,
                ia.currency, ia.approved_minor::text
         FROM insurance_approvals ia
         JOIN insurance_companies ic ON ic.id = ia.insurance_company_id
         JOIN invoices i ON i.id = ia.invoice_id
         WHERE ia.patient_id = ANY($2::int[])
           AND i.status <> 'cancelled'
           AND ia.approval_date <= $3::date`,
        [CLINIC_TIME_ZONE, ids, opts.asOf ?? clinicTodayISO()],
      )
    : { rows: [] };
  for (const row of insuranceApprovalRows) {
    const patient = byId.get(row.patient_id);
    if (patient) {
      (patient.insuranceApprovals ??= []).push({
        id: row.id,
        invoiceId: row.invoice_id,
        invoiceNumber: row.invoice_number,
        insurerName: row.insurer_name,
        approvalNumber: row.approval_number,
        date: row.approval_date,
        voidedDate: row.voided_date,
        currency: requireCurrency(row.currency, "موافقة تأمين", row.id),
        approvedMinor: num(row.approved_minor),
      });
    }
  }

  // Explicit approved sources affect current reference progress only, never add
  // a second ledger principal. Opening history is already net of prior cash.
  const { rows: approvedSources } = await pool.query<{plan_id:number;patient_id:number;invoice_id:number|null;opening_currency:string|null;historical_paid_minor:string;currency:Currency}>(
    "SELECT plan_id,patient_id,invoice_id,opening_currency,historical_paid_minor::text,currency FROM approved_agreement_principals WHERE patient_id=ANY($1::int[])",[ids]);
  // مدفوعات الخطة: الدفعة المرتبطة بالخطة مباشرة أو بفاتورة من الخطة — بعملة
  // الخطة نفسها (P-01/D-1): تقدُّم الخطة يُقاس بعملة اتفاقها لا بمكافئ الدفاتر.
  for (const patient of byId.values()) {
    const planById = new Map(patient.plans.map((plan) => [plan.id, plan]));
    const approved = approvedSources.filter(source=>source.patient_id===patient.patientId);
    const approvedInvoicePlans=new Map<number,number>();
    for(const source of approved){
      const plan=planById.get(source.plan_id);if(plan)plan.paidMinor=num(source.historical_paid_minor);
      if(source.invoice_id!==null)for(const invoiceId of await invoiceSettlementLineage(pool,source.invoice_id,patient.patientId,source.currency)){
        if(approvedInvoicePlans.has(invoiceId))throw new Error("Overlapping approved invoice lineage");
        approvedInvoicePlans.set(invoiceId,source.plan_id);
      }
    }
    for (const payment of patient.payments) {
      const allocation=approved.find(source=>source.invoice_id!==null?source.invoice_id===payment.invoiceId:source.opening_currency===payment.openingCurrency);
      let targetPlanId = (payment.invoiceId!==null?approvedInvoicePlans.get(payment.invoiceId):undefined) ?? allocation?.plan_id ?? payment.planId;
      if (targetPlanId == null && payment.invoiceId != null) {
        targetPlanId = patient.invoices.find((inv) => inv.id === payment.invoiceId)?.planId ?? null;
      }
      if (targetPlanId != null) {
        const plan = planById.get(targetPlanId);
        if (plan) {
          const inPlanCurrency = payment.settlementCurrency === plan.currency
            ? payment.settlementMinor
            : 0;
          plan.paidMinor += payment.kind === "refund" ? -inPlanCurrency : inPlanCurrency;
        }
      }
    }
    // ترتيب زمني — FIFO يفترضه.
    patient.invoices.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id - b.id));
    patient.payments.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id - b.id));
  }

  return [...byId.values()];
}

// ─── حسابات الأرصدة (المنطق الخالص — قابل للاختبار) ─────────────────────────

/**
 * (P-01/D-1) حركةٌ مالية موسومة بالعملة — كل حساب رصيدٍ بعدها بعملة على حدة.
 *
 * الفاتورة بعملتها (لا سعر صرف لها)، والدفعة بدلو تسويتها (بمبلغها إن وافقت
 * وبمكافئها المسجَّل بسعر يومها إن خالفت فاتورةً أساسية)، والافتتاحي بدلو
 * العملة الأساسية وحده. لا يجمع الرصيد بين الدلاء أبدًا.
 */
export interface CurrencyAwareMovement {
  currencyCorrections?:{invoiceId:number;issuedDate:string;date:string;minor:number;currency:Currency}[];
  insuranceApprovals?: {
    id: number;
    invoiceId: number;
    invoiceNumber: string;
    insurerName: string;
    approvalNumber: string;
    date: string;
    voidedDate: string | null;
    currency: Currency;
    approvedMinor: number;
  }[];
  /** (P1-5ب) الرصيد الافتتاحي بدلو عملته. */
  openings: OpeningsByCurrency;
  invoices: { date: string; netMinor: number; currency: Currency }[];
  payments: { date: string; settlementCurrency: Currency; settlementMinor: number; kind: string;allocation?:import("./invoice-currency-evidence").SettlementReclassification }[];
}

/**
 * (تقارير R1) صافي الفاتورة موزَّعًا على بنودها بنسبة قيمها (الباقي الأكبر) — فمجموع
 * أنصبة البنود = صافي الفاتورة حرفيًّا، ولا يُقسَم على عدد الأوصاف المختلفة كما كان.
 */
function allocateLineNet(invoice: MovementInvoice): void {
  const gross = invoice.lines.reduce((sum, line) => sum + Math.max(0, line.totalMinor), 0);
  if (gross <= 0) {
    for (const line of invoice.lines) line.netMinor = 0;
    return;
  }
  let assigned = 0;
  const parts = invoice.lines.map((line, index) => {
    const exact = (Math.max(0, line.totalMinor) * invoice.netMinor) / gross;
    const floor = Math.floor(exact);
    assigned += floor;
    return { index, floor, remainder: exact - floor };
  });
  let left = invoice.netMinor - assigned;
  for (const part of [...parts].sort((a, b) => b.remainder - a.remainder || a.index - b.index)) {
    if (left <= 0) break;
    part.floor += 1;
    left -= 1;
  }
  for (const part of parts) invoice.lines[part.index].netMinor = part.floor;
}

/** (Reports R4) توزيع مبلغٍ على أوزانٍ بالباقي الأكبر — المجموع = المبلغ حرفيًّا. */
function splitByWeights<T extends { weight: number }>(
  amount: number,
  items: T[],
): (Omit<T, "weight"> & { minor: number })[] {
  const gross = items.reduce((sum, item) => sum + Math.max(0, item.weight), 0);
  if (items.length === 0 || gross <= 0) {
    return [{ ...({ category: null } as unknown as Omit<T, "weight">), minor: amount }];
  }
  let assigned = 0;
  const parts = items.map((item, index) => {
    const exact = (Math.max(0, item.weight) * amount) / gross;
    const floor = Math.floor(exact);
    assigned += floor;
    return { index, floor, remainder: exact - floor };
  });
  let left = amount - assigned;
  for (const part of [...parts].sort((a, b) => b.remainder - a.remainder || a.index - b.index)) {
    if (left <= 0) break;
    part.floor += 1;
    left -= 1;
  }
  return parts.map((part) => {
    const { weight: _weight, ...rest } = items[part.index];
    return { ...(rest as Omit<T, "weight">), minor: part.floor };
  });
}

/** (Reports R4) حركة المريض بصيغة محرّك الإسناد — البند بطبيبه وتخصصه وخدمته. */
function attributionInputOf(m: PatientMovement): AttributionInput {
  const payments: AttributionInput["payments"] = m.payments.map((payment) => ({
    id: payment.id,
    date: payment.date,
    ...(payment.at ? { at: payment.at } : {}),
    kind: payment.kind,
    settlementCurrency: payment.settlementCurrency,
    settlementMinor: payment.settlementMinor,
  }));
  // رصيدٌ افتتاحي دائن (سالب) يسوّي الفواتير اللاحقة كما في الرصيد، ولا يُعدّ تحصيلًا — بدلو عملته.
  const positiveOpenings: OpeningsByCurrency = {};
  for (const currency of CURRENCIES) {
    const opening = m.openings[currency];
    if (!opening) continue;
    if (opening.minor < 0) {
      payments.unshift({
        id: -1 - CURRENCIES.indexOf(currency), date: opening.date, kind: "payment",
        settlementCurrency: currency, settlementMinor: -opening.minor, synthetic: true,
      });
    } else if (opening.minor > 0) {
      positiveOpenings[currency] = opening;
    }
  }
  return {
    openings: positiveOpenings,
    invoices: m.invoices.map((invoice) => ({
      id: invoice.id,
      date: invoice.date,
      currency: invoice.currency,
      netMinor: invoice.netMinor,
      lines: invoice.lines.map((line) => ({
        doctorId: line.doctorId, category: line.category, serviceId: line.serviceId, netMinor: line.netMinor,
      })),
    })),
    payments,
  };
}

function emptyCurrencyRecord(): Record<Currency, number> {
  return { YER: 0, SAR: 0, USD: 0 };
}

/** تسوية الدفعة بمبلغها الموقَّع داخل دلوها. */
function signedSettlement(payment: CurrencyAwareMovement["payments"][number]): number {
  return payment.kind === "refund" ? -payment.settlementMinor : payment.settlementMinor;
}

/* ─── (P-01 owner review — تصحيح ١) نماذج القراءة المالية للوحة التنفيذية ─────
 *
 * الدفاتر المشتقة (journalEntries) تقيد أرجل الفواتير بعملتها الخام وأرجل
 * الدفعات بمكافئها الأساسي، فرصيد الإيراد أو الذمم منها رقمٌ ممزوج لا معنى
 * مالي له (TD-REG-028 يبقى مفتوحًا لإعادة تمثيل الدفتر نفسه). حتى ذلك التصميم
 * العميق تقرأ غرفة القيادة الفواتير والذمم من **مراجعها القانونية لكل عملة** —
 * نفس حركات هذا المحرك ونفس عقود التسوية، لا استعلامًا موازيًا ولا إعادة اشتقاق:
 *
 *  - الفواتير لكل عملة: من حركات الفواتير بعملة كل فاتورة (خصمٌ محدود بصافيها
 *    كما في قيد الفاتورة نفسه).
 *  - الذمم لكل عملة: مجموع أرصدة المرضى بدلائل عملاتهم حتى نهاية الفترة —
 *    نفس دالة الرصيد التي تخدم تقارير المديونية.
 * والصندوق والدفعات والمصروفات تبقى بمحاسبة المكافئ الأساسي المسجَّل كما كانت:
 * قيودها أساسيةٌ خالصة فلا مزج فيها أصلًا.
 */
export interface ExecutiveBillingRow {
  currency: Currency;
  /** إجمالي الفواتير قبل الخصم — بعملة الفاتورة. */
  grossMinor: number;
  discountMinor: number;
  netMinor: number;
}

export interface ExecutiveReceivableRow {
  currency: Currency;
  /** صافي ما على المرضى بعملتهم حتى نهاية الفترة — من مرجع الأرصدة القانوني. */
  dueMinor: number;
}

export async function executiveFinancialReadModels(
  from: string,
  to: string,
): Promise<{
  billingByCurrency: ExecutiveBillingRow[];
  receivableByCurrency: ExecutiveReceivableRow[];
}> {
  const movements = await loadMovements({asOf:to});
  return buildExecutiveFinancialReadModels(movements, from, to);
}

export async function executiveFinancialReadModelsWith(
  q: Pick<DbClient, "query">,
  from: string,
  to: string,
): Promise<{
  billingByCurrency: ExecutiveBillingRow[];
  receivableByCurrency: ExecutiveReceivableRow[];
}> {
  const movements = await loadMovementsInSnapshot({ asOf: to }, q as DbClient);
  return buildExecutiveFinancialReadModels(movements, from, to);
}

function buildExecutiveFinancialReadModels(
  movements: PatientMovement[],
  from: string,
  to: string,
): {
  billingByCurrency: ExecutiveBillingRow[];
  receivableByCurrency: ExecutiveReceivableRow[];
} {
  const gross = emptyCurrencyRecord();
  const discount = emptyCurrencyRecord();
  const net = emptyCurrencyRecord();
  const receivable = emptyCurrencyRecord();

  for (const patient of movements) {
    for (const invoice of patient.invoices) {
      if (invoice.date < from || invoice.date > to) continue;
      gross[invoice.currency] += invoice.totalMinor;
      const clamped = Math.min(Math.max(0, invoice.discountMinor), invoice.totalMinor);
      discount[invoice.currency] += clamped;
      net[invoice.currency] += invoice.totalMinor - clamped;
    }
    const balances = balancesByCurrencyAt(patient, to);
    for (const currency of CURRENCIES) {
      receivable[currency] += balances[currency];
    }
  }

  const billingByCurrency: ExecutiveBillingRow[] = [];
  const receivableByCurrency: ExecutiveReceivableRow[] = [];
  for (const currency of CURRENCIES) {
    if (gross[currency] !== 0 || discount[currency] !== 0) {
      billingByCurrency.push({
        currency,
        grossMinor: gross[currency],
        discountMinor: discount[currency],
        netMinor: net[currency],
      });
    }
    if (receivable[currency] !== 0) {
      receivableByCurrency.push({ currency, dueMinor: receivable[currency] });
    }
  }
  return { billingByCurrency, receivableByCurrency };
}

/** الرصيد بتاريخٍ لكل عملة على حدة: الافتتاحي (أساس) + فواتير الدلو − تسوياته. */
export function balancesByCurrencyAt(m: CurrencyAwareMovement, date: string): Record<Currency, number> {
  const balances = emptyCurrencyRecord();
  for (const currency of CURRENCIES) {
    const opening = m.openings[currency];
    if (opening && opening.date <= date) balances[currency] += opening.minor;
  }
  for (const invoice of m.invoices) {
    if (invoice.date <= date) balances[invoice.currency] += invoice.netMinor;
  }
  for (const payment of m.payments) {
    if (payment.date <= date) {
      const prior=payment.allocation&&clinicTodayISO(new Date(payment.allocation.createdAt))>date;
      balances[prior?payment.allocation!.sourceCurrency:payment.settlementCurrency]-=(payment.kind==="refund"?-1:1)*(prior?payment.allocation!.sourceMinor:payment.settlementMinor);
    }
  }
  // The original invoice stays owed in its own currency until the dated correction (0063/0069).
  for(const correction of m.currencyCorrections??[])if(correction.issuedDate<=date&&date<correction.date)balances[correction.currency]+=correction.minor;
  // Documented insurer approvals reclassify the approved share from patient AR (1201) to insurer AR (1202).
  for (const approval of m.insuranceApprovals ?? []) {
    if (approval.date <= date) balances[approval.currency] -= approval.approvedMinor;
    if (approval.voidedDate && approval.voidedDate <= date) balances[approval.currency] += approval.approvedMinor;
  }
  return balances;
}

/** أقدم دين غير مغطّى حتى تاريخه (FIFO داخل كل دلو) وعمره بالأيام. */
export function oldestUnpaidByCurrency(
  m: CurrencyAwareMovement,
  asOf: string,
): Record<Currency, { date: string | null; ageDays: number }> {
  const result = {} as Record<Currency, { date: string | null; ageDays: number }>;
  for (const currency of CURRENCIES) {
    const paidUpTo = m.payments.reduce((sum,p)=>{
      if(p.date>asOf)return sum;
      const prior=p.allocation&&clinicTodayISO(new Date(p.allocation.createdAt))>asOf;
      const target=prior?p.allocation!.sourceCurrency:p.settlementCurrency;
      const amount=prior?p.allocation!.sourceMinor:p.settlementMinor;
      return target===currency?sum+(p.kind==="refund"?-amount:amount):sum;
    },0);

    const debts: { date: string; amount: number }[] = [];
    const opening = m.openings[currency];
    if (opening && opening.date <= asOf && opening.minor > 0) {
      debts.push({ date: opening.date, amount: opening.minor });
    }
    for (const invoice of m.invoices) {
      if (invoice.currency === currency && invoice.date <= asOf && invoice.netMinor > 0) {
        debts.push({ date: invoice.date, amount: invoice.netMinor });
      }
    }
    for(const correction of m.currencyCorrections??[]){
      if(correction.currency===currency&&correction.issuedDate<=asOf&&asOf<correction.date&&correction.minor>0)debts.push({date:correction.issuedDate,amount:correction.minor});
    }
    debts.sort((a, b) => (a.date < b.date ? -1 : 1));

    let cumulative = 0;
    let oldest: string | null = null;
    for (const debt of debts) {
      cumulative += debt.amount;
      if (cumulative > paidUpTo) {
        oldest = debt.date;
        break;
      }
    }
    result[currency] = {
      date: oldest,
      ageDays: oldest ? Math.max(0, Math.round((toUTC(asOf) - toUTC(oldest)) / 86_400_000)) : 0,
    };
  }
  return result;
}

/**
 * تصنيف دفعات الفترة (FIFO داخل كل دلو): ما يغطّي رصيدًا سابقًا لبداية الفترة
 * = تحصيل مديونية سابقة، وما زيده = تحصيل جديد — لكل عملة على حدة.
 */
export function classifyPaymentsByCurrency(
  m: CurrencyAwareMovement,
  from: string,
  to: string,
): Record<Currency, { oldMinor: number; newMinor: number }> {
  const balancesAtStartByCurrency = balancesByCurrencyAt(m, addDays(from, -1));
  const result = {} as Record<Currency, { oldMinor: number; newMinor: number }>;
  for (const currency of CURRENCIES) {
    let remainingOld = Math.max(0, balancesAtStartByCurrency[currency]);
    let oldMinor = 0;
    let newMinor = 0;
    for (const payment of m.payments) {
      if (payment.date < from || payment.date > to) continue;
      if (payment.settlementCurrency !== currency) continue;
      const signed = signedSettlement(payment);
      if (signed >= 0) {
        const oldPart = Math.min(signed, Math.max(0, remainingOld));
        remainingOld -= oldPart;
        oldMinor += oldPart;
        newMinor += signed - oldPart;
      } else {
        // الاسترداد يُخصم من الأحدث أولًا.
        newMinor += signed;
        if (newMinor < 0) {
          oldMinor += newMinor;
          newMinor = 0;
        }
      }
    }
    result[currency] = { oldMinor, newMinor: Math.max(0, newMinor) };
  }
  return result;
}

// ─── العرض الأحادي القديم: دلو العملة الأساسية وحده ─────────────────────────
// (P-01/D-1) بقيت للتوافق — رصيد الأساس فقط، لا مزج. أي رقمٍ آخر يحتاج عملات
// المريض كلها يقرأ النسخ الموسومة أعلاه.

/** الرصيد بتاريخ: الافتتاحي (إن كان سابقًا) + فواتير الأساس حتى التاريخ − تسويات الأساس. */
export function balanceAt(m: {
  opening: { date: string; minor: number } | null;
  invoices: { date: string; netMinor: number; currency?: Currency }[];
  payments: { date: string; baseMinor: number; kind: string; settlementCurrency?: Currency; settlementMinor?: number }[];
}, date: string): number {
  let balance = 0;
  if (m.opening && m.opening.date <= date) balance += m.opening.minor;
  for (const invoice of m.invoices) {
    if (invoice.date <= date && (invoice.currency ?? CLINIC_BASE_CURRENCY) === CLINIC_BASE_CURRENCY) {
      balance += invoice.netMinor;
    }
  }
  for (const payment of m.payments) {
    if (payment.date <= date) {
      const settlesBase = payment.settlementCurrency
        ? payment.settlementCurrency === CLINIC_BASE_CURRENCY
        : true; // بلا هدفٍ محسوب: مكافئ الأساس المسجَّل — عقد الدفعات القائم.
      if (settlesBase) {
        const value = payment.settlementMinor ?? payment.baseMinor;
        balance -= payment.kind === "refund" ? -value : value;
      }
    }
  }
  return balance;
}

/** أقدم دين غير مغطّى (FIFO) بدلو العملة الأساسية وحده. */
export function oldestUnpaid(
  m: {
    opening: { date: string; minor: number } | null;
    invoices: { date: string; netMinor: number; currency?: Currency }[];
    payments: { date: string; baseMinor: number; kind: string; settlementCurrency?: Currency; settlementMinor?: number }[];
  },
  asOf: string,
): { date: string | null; ageDays: number } {
  return oldestUnpaidByCurrency(toCurrencyAware(m, asOf), asOf)[CLINIC_BASE_CURRENCY];
}

/** تصنيف دفعات الفترة (FIFO) بدلو العملة الأساسية وحده. */
export function classifyPayments(
  m: {
    opening: { date: string; minor: number } | null;
    invoices: { date: string; netMinor: number; currency?: Currency }[];
    payments: { date: string; baseMinor: number; kind: string; settlementCurrency?: Currency; settlementMinor?: number }[];
  },
  from: string,
  to: string,
): { oldMinor: number; newMinor: number } {
  const byCurrency = classifyPaymentsByCurrency(toCurrencyAware(m, to), from, to);
  return byCurrency[CLINIC_BASE_CURRENCY];
}

/** تحويل الشكل الأحادي القديم إلى حركةٍ موسومة بالعملة.
 *
 * (P-01 owner review — تصحيح ٣) الغائب legacy أساسٌ بالعقد القديم — أما الموجودُ
 * الفاسد فخطأ سلامةٍ يُقال: لا تمرّ عملةٌ نصيةٌ غير معروفة إلى الأرصدة بصمت.
 */
function toCurrencyAware(
  m: {
    opening: { date: string; minor: number } | null;
    invoices: { date: string; netMinor: number; currency?: Currency }[];
    payments: { date: string; baseMinor: number; kind: string; settlementCurrency?: Currency; settlementMinor?: number }[];
  },
  _asOf: string,
): CurrencyAwareMovement {
  return {
    // الشكل القديم: رصيدٌ واحد بالعملة الأساسية.
    openings: m.opening ? { [CLINIC_BASE_CURRENCY]: m.opening } : {},
    invoices: m.invoices.map((invoice) => ({
      date: invoice.date,
      netMinor: invoice.netMinor,
      currency: requireCurrency(invoice.currency ?? CLINIC_BASE_CURRENCY, "حركة فاتورة (شكل قديم)", invoice.date),
    })),
    payments: m.payments.map((payment) => ({
      date: payment.date,
      kind: payment.kind,
      settlementCurrency: requireCurrency(
        payment.settlementCurrency ?? CLINIC_BASE_CURRENCY,
        "حركة دفعة (شكل قديم)",
        payment.date,
      ),
      settlementMinor: payment.settlementMinor ?? payment.baseMinor,
    })),
  };
}

// ─── سياق التقرير: كل الحالة تمرّ هنا ────────────────────────────────────────

interface ExpenseEntry { date: string; minor: number; category: string; payee: string | null }

interface ReportContext {
  q?: Pick<DbClient, "query">;
  filters: ReportFilters;
  base: Currency;
  doctors: Map<number, string>;
  commissions: Map<number, number>;
  expenses: ExpenseEntry[];
  movements: PatientMovement[];
  /** (تقارير R1) سجل الزيارات حتى نهاية المدى — مصدر أعداد الزيارات وتقريرها. */
  visits: ReportVisit[];
  visitSources?: Map<number, VisitFinancialContext>;
  /** (P0-1) مخرجات محرّك العمولات نفسه للمدى — لتقرير الطبيب وحده. */
  commissionRows?: CommissionRow[];
  /** (RPT-SPEC) الإجراءات وتكاليف المختبر ونسب المواد — للتقرير حسب التخصص وحده. */
  specialty?: { procedures: SpecialtyProcedure[]; labCosts: SpecialtyLabCost[]; materialTimeline: MaterialRateTimeline };
}

interface DbReportContext extends ReportContext {
  q: Pick<DbClient, "query">;
}

/**
 * (RPT-SPEC) إجراءات الزيارات **الموقّعة** وتكاليف المختبر **المُرسَل** في المدى، وخط نسب المواد الزمني.
 * مرشّح المريض يسري عليها كما يسري على المالية.
 */
async function loadSpecialtyExtras(filters: ReportFilters, pool: Pick<DbClient, "query"> = getPool()): Promise<NonNullable<ReportContext["specialty"]>> {
  const procedures = await pool.query<{
    date: string; visit_id: number; patient_id: number | null; doctor_id: number | null; category: string | null; quantity: number;
  }>(
    `SELECT (v.arrived_at AT TIME ZONE $1)::date::text AS date, vp.visit_id, v.patient_id,
            COALESCE(vp.doctor_id, v.doctor_id) AS doctor_id, s.category, GREATEST(vp.quantity, 1) AS quantity
       FROM visit_procedures vp
       JOIN visits v ON v.id = vp.visit_id
       LEFT JOIN services s ON s.id = vp.service_id
      WHERE (v.arrived_at AT TIME ZONE $1)::date BETWEEN $2::date AND $3::date
        -- الإجراء منجزٌ بتوقيع زيارته؛ بنود الزيارة المفتوحة مسودة قابلة للتعديل.
        AND v.signed_at IS NOT NULL
        AND ($4::int IS NULL OR v.patient_id = $4::int)`,
    [CLINIC_TIME_ZONE, filters.from, filters.to, filters.patientId ?? null],
  );
  const labs = await pool.query<{
    date: string; doctor_id: number | null; lab_category: string | null; work_type: string | null;
    visit_category: string | null; cost_minor: string; cost_currency: string;
  }>(
    /* بتاريخ الإرسال كتقارير المختبر كلها: أمر «مطلوب» آليٌّ يُنشأ مع الزيارة ويُرسل لاحقًا —
       تكلفته في فترة إرساله، وما لم يُرسل بعد لا تكلفة له. والطبيب من الأمر، وإلا من زيارته
       (الأوامر الآلية بلا طبيب) كما يفعل محرّك العمولات. */
    `SELECT lo.sent_date::text AS date, COALESCE(lo.doctor_id, v.doctor_id) AS doctor_id, ls.category AS lab_category,
            lo.work_type, lo.cost_minor::text AS cost_minor, lo.cost_currency,
            (SELECT CASE WHEN COUNT(DISTINCT s.category) = 1 THEN MIN(s.category) END
               FROM visit_procedures vp JOIN services s ON s.id = vp.service_id
              WHERE vp.visit_id = lo.visit_id AND s.category IS NOT NULL) AS visit_category
       FROM lab_orders lo
       LEFT JOIN lab_services ls ON ls.id = lo.lab_service_id
       LEFT JOIN visits v ON v.id = lo.visit_id
      WHERE lo.sent_date BETWEEN $1::date AND $2::date
        AND lo.status NOT IN ('cancelled', 'needed') AND COALESCE(lo.cost_minor, 0) > 0
        AND ($3::int IS NULL OR lo.patient_id = $3::int)`,
    [filters.from, filters.to, filters.patientId ?? null],
  );
  const materialTimeline = await materialRateTimeline(pool);
  return {
    procedures: procedures.rows.map((row) => ({
      date: row.date, visitId: row.visit_id, patientId: row.patient_id, doctorId: row.doctor_id,
      category: row.category, quantity: Number(row.quantity),
    })),
    labCosts: labs.rows
      .filter((row) => isCurrency(row.cost_currency))
      .map((row) => ({
        date: row.date, doctorId: row.doctor_id, labCategory: row.lab_category, workType: row.work_type ?? "",
        visitCategory: row.visit_category, costMinor: num(row.cost_minor), currency: row.cost_currency as Currency,
      })),
    materialTimeline,
  };
}

async function loadContext(
  filters: ReportFilters,
  needMovements: boolean,
  expenseComparison: { from: string; to: string } | null = null,
  runner?: Pick<DbClient, "query">,
): Promise<DbReportContext> {
  if (!runner) await ensureSchema();
  const pool = runner ?? getPool();
  const doctorParties = runner ? await listPartiesWith(runner, "doctor") : await listParties("doctor");
  // (TD-05) الأساس دستوري من الكود — التقارير كلها تعرض مكافئاتها به.
  const base = CLINIC_BASE_CURRENCY;
  const doctors = new Map(doctorParties.map((party) => [party.id, party.name]));
  const commissions = new Map(doctorParties.map((party) => [party.id, party.commissionPercent]));

  const expensesRes = await pool.query<{ date: string; base: string; category: string; payee: string | null }>(
    `SELECT (created_at AT TIME ZONE $1)::date::text AS date,
            base_amount_minor::text AS base, category, payee_text AS payee
       FROM expenses
      WHERE (created_at AT TIME ZONE $1)::date BETWEEN $2::date AND $3::date
         OR ($4::date IS NOT NULL AND (created_at AT TIME ZONE $1)::date BETWEEN $4::date AND $5::date)`,
    [CLINIC_TIME_ZONE, filters.from, filters.to, expenseComparison?.from ?? null, expenseComparison?.to ?? null],
  );
  const expenses: ExpenseEntry[] = expensesRes.rows.map((row) => ({
    date: row.date, minor: num(row.base), category: row.category, payee: row.payee,
  }));

  const movements = needMovements
    ? (runner
      ? await loadMovementsInSnapshot({ patientId: filters.patientId, patientStatus: filters.patientStatus, asOf: filters.to }, runner as DbClient)
      : await loadMovements({ patientId: filters.patientId, patientStatus: filters.patientStatus, asOf: filters.to }))
    : [];
  const visits = needMovements ? await loadVisits(filters, pool) : [];

  return { q: pool, filters, base, doctors, commissions, expenses, movements, visits };
}

/**
 * (تقارير R1) سجل الزيارات حتى نهاية المدى (والمقارنة قد ترجع قبله) — بتاريخ العيادة
 * المحلي، مع «أول زيارة للمريض» من السجل كله لا من المدى.
 */
async function loadVisits(filters: ReportFilters, q: Pick<DbClient, "query"> = getPool()): Promise<ReportVisit[]> {
  const { rows } = await q.query<{
    id: number; patient_id: number | null; patient_name: string; patient_number: string | null;
    phone: string | null; date: string; arrived_at: Date; called_at: Date | null; seated_at: Date | null;
    finished_at: Date | null; status: string; doctor_id: number | null; invoice_id: number | null;
    appointment_id: number | null; chair: number | null; first_visit: boolean;
    procedures: NonNullable<ReportVisit["procedures"]>;
  }>(
    `SELECT v.id, v.patient_id, COALESCE(p.full_name, v.patient_name) AS patient_name,
            p.patient_number, COALESCE(p.phone, v.patient_phone) AS phone,
            (v.arrived_at AT TIME ZONE $1)::date::text AS date,
            v.arrived_at, v.called_at, v.seated_at, v.finished_at, v.status, v.doctor_id,
            direct_invoice.id AS invoice_id, v.appointment_id, v.chair,
            COALESCE((SELECT jsonb_agg(jsonb_build_object(
              'serviceId', vp.service_id, 'description', s.name, 'category', s.category) ORDER BY vp.id)
              FROM visit_procedures vp JOIN services s ON s.id = vp.service_id
              WHERE vp.visit_id = v.id), '[]'::jsonb) AS procedures,
            (v.patient_id IS NOT NULL AND NOT EXISTS (
               SELECT 1 FROM visits earlier
                WHERE earlier.patient_id = v.patient_id
                  AND (earlier.arrived_at < v.arrived_at OR (earlier.arrived_at = v.arrived_at AND earlier.id < v.id))
            )) AS first_visit
       FROM visits v
       LEFT JOIN patients p ON p.id = v.patient_id
       LEFT JOIN invoices direct_invoice ON direct_invoice.id = v.invoice_id
         AND direct_invoice.patient_id = v.patient_id AND direct_invoice.status <> 'cancelled'
      WHERE (v.arrived_at AT TIME ZONE $1)::date <= $2::date
        AND ($3::int IS NULL OR v.patient_id = $3::int)
      ORDER BY v.arrived_at, v.id`,
    [CLINIC_TIME_ZONE, filters.to, filters.patientId ?? null],
  );
  return rows.map((row) => ({
    id: row.id,
    patientId: row.patient_id,
    patientName: row.patient_name,
    patientNumber: row.patient_number,
    phone: row.phone,
    date: row.date,
    arrivedAt: row.arrived_at.toISOString(),
    calledAt: row.called_at ? row.called_at.toISOString() : null,
    seatedAt: row.seated_at ? row.seated_at.toISOString() : null,
    finishedAt: row.finished_at ? row.finished_at.toISOString() : null,
    status: row.status,
    doctorId: row.doctor_id,
    invoiceId: row.invoice_id,
    appointmentId: row.appointment_id,
    chair: row.chair,
    firstVisit: row.first_visit,
    procedures: row.procedures,
  }));
}

/** يبني التقرير كاملًا وفق نوعه وفلاتره. */
export async function buildReport(report: string, filters: ReportFilters): Promise<ReportResult> {
  return buildReportInternal(report, filters);
}

export async function buildReportWith(
  q: Pick<DbClient, "query">,
  report: string,
  filters: ReportFilters,
): Promise<ReportResult> {
  return buildReportInternal(report, filters, q);
}

async function buildReportInternal(
  report: string,
  filters: ReportFilters,
  runner?: Pick<DbClient, "query">,
): Promise<ReportResult> {
  if (isDisbursementReport(report)) {
    validateDisbursementDays(report, filters.from, filters.to);
    if (runner) return loadDisbursementReport(report, filters, CLINIC_TIME_ZONE, runner);
    return withFinancialReadSnapshot(getPool(), q =>
      loadDisbursementReport(report, filters, CLINIC_TIME_ZONE, q), usesSharedLocalDatabaseConnection());
  }
  const range = validateReportMonthRange(report, filters.debtMode, filters.from, filters.to);
  if (range) {
    filters = { ...filters, from: range.from, to: range.to };
  }

  const needsMovements = [
    "daily", "monthly", "annual", "debt", "aging",
    "specialty", "doctor", "collections", "services", "patients", "patient-statement", "visits",
    // (Reports R4) ذكاء العيادة: يقرأ الحركات والزيارات نفسها التي تخدم التقارير التفصيلية.
    "practice-overview", "provider-utilization", "practice-trends",
  ].includes(report);

  // المقارنة المالية في الشهري فقط؛ اليومي يجمع مصروفات السياق كلها.
  // اتحاد المدَيَيْن يُبقي الفجوة خارجهما ولا يكرر الحركة إن تداخلا.
  const expenseComparison = report === "monthly"
    ? comparisonRange(filters.from, filters.to, filters.compare)
    : null;
  const ctx = await loadContext(filters, needsMovements, expenseComparison, runner);
  /* (P0-1) «مستحق الطبيب» في تقرير الطبيب يأتي من محرّك العمولات الواحد (التحصيل
     الفعلي، خصم المختبر، النسبة السارية وقت التحصيل) — لا من صيغةٍ ثانية كانت تضرب
     قيمة الفاتورة كاملةً في نسبة اليوم فتناقض شاشة العمولات. */
  if (report === "doctor" || report === "doctor-commission") {
    ctx.commissionRows = runner
      ? await commissionReport(filters.from, filters.to, undefined, runner as DbClient)
      : await commissionReport(filters.from, filters.to);
  }
  if (report === "specialty") ctx.specialty = await loadSpecialtyExtras(filters, ctx.q);

  if (report === "visits") {
    const visitRefs = visitsInRange(ctx, filters.from, filters.to).map(visit => ({ visitId: visit.id, expectedPatientId: visit.patientId }));
    ctx.visitSources = runner
      ? await readVisitFinancialContexts(runner as DbClient, visitRefs)
      : await withFinancialReadSnapshot(getPool(), r => readVisitFinancialContexts(r, visitRefs), usesSharedLocalDatabaseConnection());
  }
  switch (report) {
    case "daily": return dailyReport(ctx);
    case "monthly": return monthlyReport(ctx);
    case "annual": return annualReport(ctx);
    case "debt": return debtReport(ctx);
    case "aging": return agingReport(ctx);
    case "specialty": return specialtyReport(ctx);
    case "doctor": return doctorReport(ctx);
    case "doctor-commission": return doctorCommissionStatementReport(ctx);
    case "plan-double-billing": return planDoubleBillingReport(ctx);
    case "pre-system-receipts": return preSystemReceiptsReport(ctx);
    case "ortho-duplicate-adjustments": return orthoDuplicateAdjustmentsReport(ctx);
    case "commission-detail": return commissionDetailCenterReport(ctx);
    case "internal-referrals": return internalReferralsReport(ctx);
    case "chair-flow": return chairFlowReport(ctx);
    case "collections": return collectionsReport(ctx);
    case "services": return servicesReport(ctx);
    case "visits": return visitsReport(ctx);
    case "appointments": return appointmentsReport(ctx);
    case "treatment-plans": return treatmentPlansReport(ctx);
    case "lab": return labReport(ctx);
    case "inventory": return inventoryReport(ctx);
    case "suppliers": return suppliersReport(ctx);
    case "recall": return recallReport(ctx);
    case "patients": return patientsReport(ctx);
    case "patient-statement": return patientStatementReport(ctx);
    case "practice-overview": return practiceOverviewReport(ctx);
    case "provider-utilization": return providerUtilizationReport(ctx);
    case "chair-utilization": return chairUtilizationReport(ctx);
    case "appointment-performance": return appointmentPerformanceReport(ctx);
    case "plan-intelligence": return planIntelligenceReport(ctx);
    case "unscheduled-treatment": return unscheduledTreatmentReport(ctx);
    case "lab-intelligence": return labIntelligenceReport(ctx);
    case "new-patient-intelligence": return newPatientIntelligenceReport(ctx);
    case "recall-intelligence": return recallIntelligenceReport(ctx);
    case "practice-trends": return practiceTrendsReport(ctx);
    default: throw new ReportInputError("نوع تقرير غير معروف.");
  }
}

// ─── مساعدات النتائج ────────────────────────────────────────────────────────

function moneyKpi(key: string, label: string, minor: number, base: Currency, tone?: KpiItem["tone"], hint?: string): KpiItem {
  return { key, label, minor, currency: base, tone, hint };
}

/**
 * (P-01/D-1) بطاقات مالية بكل عملة على حدة — الأساس أولًا بمفتاحه التاريخي
 * (`invoiced` مثلًا — توافقًا مع ما يقرأه verify-reports والشاشات)، ثم لكل عملة
 * اتفاقٍ نشطة بطاقة موسومة بمفتاحٍ يحمل العملة (`invoiced-SAR`) وبعملتها
 * نفسها في الرمز. لا تجميع ولا مقارنة عبر العملات.
 */
function moneyKpis(
  key: string,
  label: string,
  byCurrency: Record<Currency, number>,
  tone?: KpiItem["tone"],
  hint?: string,
): KpiItem[] {
  const kpis: KpiItem[] = [];
  for (const currency of CURRENCIES) {
    const value = byCurrency[currency];
    if (currency !== CLINIC_BASE_CURRENCY && value === 0) continue;
    kpis.push({
      key: currency === CLINIC_BASE_CURRENCY ? key : `${key}-${currency}`,
      label: currency === CLINIC_BASE_CURRENCY ? label : `${label} (${currency})`,
      minor: value,
      currency,
      tone,
      hint,
    });
  }
  return kpis;
}

/** جمع سجلَّي عملات بالجمع داخل الدلو نفسه فقط. */
function addCurrencyRecords(a: Record<Currency, number>, b: Record<Currency, number>): Record<Currency, number> {
  const result = emptyCurrencyRecord();
  for (const currency of CURRENCIES) result[currency] = a[currency] + b[currency];
  return result;
}

function countKpi(key: string, label: string, count: number, tone?: KpiItem["tone"], hint?: string): KpiItem {
  return { key, label, count, tone, hint };
}

function filtersLabelOf(filters: ReportFilters, doctors: Map<number, string>): string {
  const parts: string[] = ["الفرع: الرئيسي"];
  if (filters.specialty) parts.push(`التخصص: ${CATEGORY_LABEL[filters.specialty] ?? filters.specialty}`);
  if (filters.doctorId) parts.push(`الطبيب: ${doctors.get(filters.doctorId) ?? filters.doctorId}`);
  if (filters.patientId) parts.push("مريض محدد");
  if (filters.serviceId) parts.push("خدمة محددة");
  if (filters.currency !== "all") parts.push(`العملة: ${filters.currency}`);
  if (filters.patientStatus !== "all") parts.push(`حالة المريض: ${PATIENT_STATUS_LABEL[filters.patientStatus]}`);
  if (filters.debtStatus !== "all") {
    parts.push(`حالة المديونية: ${filters.debtStatus === "indebted" ? "عليه مديونية" : filters.debtStatus === "settled" ? "مسدّد" : "متأخر"}`);
  }
  if (filters.method) parts.push(`طريقة الدفع: ${PAYMENT_METHOD_LABEL[filters.method] ?? filters.method}`);
  if (filters.receivedBy) parts.push(`المستلِم: ${filters.receivedBy}`);
  return parts.join(" · ");
}

function patientHasSpecialty(m: PatientMovement, specialty: string): boolean {
  return m.invoices.some((inv) => inv.categories.includes(specialty))
    || m.plans.some((plan) => plan.categories.includes(specialty));
}

function patientHasDoctor(m: PatientMovement, doctorId: number): boolean {
  return m.invoices.some((inv) => inv.doctorIds.includes(doctorId))
    || m.visitDoctorIds.includes(doctorId);
}

/** One source precedence for visit display and filters; no patient-history inference. */
function visitReportWork(visit: ReportVisit, invoice: MovementInvoice | undefined) {
  return visit.procedures?.length ? visit.procedures : invoice?.lines ?? [];
}

/**
 * (تقارير R1) زيارات السجل داخل مدى وفلاتر التقرير. الطبيب بطبيب الزيارة نفسها لا
 * بعلاقة المريض التاريخية؛ وحالة المريض بفلتر المريض كما في بقية التقارير؛
 * والتخصص والخدمة بإجراءات الزيارة المسجلة، أو بنود فاتورتها عند غيابها.
 */
function visitsInRange(ctx: ReportContext, from: string, to: string): ReportVisit[] {
  const { filters } = ctx;
  const byPatient = movementIndex(ctx);
  const invoiceById = invoiceIndex(ctx);
  const statusFiltered = filters.patientStatus && filters.patientStatus !== "all";
  return ctx.visits.filter((visit) => {
    if (visit.date < from || visit.date > to) return false;
    if (filters.doctorId && visit.doctorId !== filters.doctorId) return false;
    const patient = visit.patientId !== null ? byPatient.get(visit.patientId) : undefined;
    if (statusFiltered && !patient) return false;
    const invoice = visit.invoiceId !== null ? invoiceById.get(visit.invoiceId) : undefined;
    const work = visitReportWork(visit, invoice);
    if (filters.specialty && !work.some((line) => line.category === filters.specialty)) return false;
    if (filters.serviceId && !work.some((line) => line.serviceId === filters.serviceId)) return false;
    return true;
  });
}

const movementIndexCache = new WeakMap<ReportContext, Map<number, PatientMovement>>();
function movementIndex(ctx: ReportContext): Map<number, PatientMovement> {
  let index = movementIndexCache.get(ctx);
  if (!index) {
    index = new Map(ctx.movements.map((movement) => [movement.patientId, movement]));
    movementIndexCache.set(ctx, index);
  }
  return index;
}

const invoiceIndexCache = new WeakMap<ReportContext, Map<number, MovementInvoice>>();
function invoiceIndex(ctx: ReportContext): Map<number, MovementInvoice> {
  let index = invoiceIndexCache.get(ctx);
  if (!index) {
    index = new Map();
    for (const movement of ctx.movements) for (const invoice of movement.invoices) index.set(invoice.id, invoice);
    invoiceIndexCache.set(ctx, index);
  }
  return index;
}

/** (تقارير R1) عدد الخدمات المنجزة = مجموع كميات بنود الفاتورة (لا عدد الأوصاف المختلفة). */
function invoiceServiceUnits(invoice: MovementInvoice, serviceId: number | null): number {
  return invoice.lines
    .filter((line) => serviceId === null || line.serviceId === serviceId)
    .reduce((sum, line) => sum + line.quantity, 0);
}

function debtStatusOfBucket(m: PatientMovement, currency: Currency, asOf: string): DebtStatusFilter {
  const balances = balancesByCurrencyAt(m, asOf);
  if (balances[currency] <= 0) return "settled";
  return oldestUnpaidByCurrency(m, asOf)[currency].ageDays >= 30 ? "overdue" : "indebted";
}

/**
 * (P-01/D-1) صف مديونية = مريض × دلو عملة. المريض باتفاقين بعملتين صفّان،
 * كلٌّ برصيده وعمره، ولا يُجمَع بينها.
 */
interface DebtBucketRow {
  movement: PatientMovement;
  currency: Currency;
  balanceMinor: number;
  oldestDate: string | null;
  ageDays: number;
  lastPayment: { date: string; minor: number } | null;
}

/** أرصدة المرضى بعد الفلاتر الجانبية — أساس المديونية والعمر والتجميعات، بكل دلو. */
function filteredDebtRows(ctx: ReportContext, asOf: string): DebtBucketRow[] {
  const { filters } = ctx;
  const rows: DebtBucketRow[] = [];
  for (const patient of ctx.movements) {
    if (filters.patientId && patient.patientId !== filters.patientId) continue;
    if (filters.specialty && !patientHasSpecialty(patient, filters.specialty)) continue;
    if (filters.doctorId && !patientHasDoctor(patient, filters.doctorId)) continue;

    const balances = balancesByCurrencyAt(patient, asOf);
    const oldest = oldestUnpaidByCurrency(patient, asOf);
    const payments = patient.payments.filter((p) => p.date <= asOf && p.kind !== "refund");

    for (const currency of CURRENCIES) {
      const bucketBalance = balances[currency];
      if (bucketBalance === 0) continue;
      const status = debtStatusOfBucket(patient, currency, asOf);
      if (filters.debtStatus !== "all" && filters.debtStatus !== status) continue;

      const bucketPayments = payments.filter((p) => p.settlementCurrency === currency);
      const last = bucketPayments.length > 0 ? bucketPayments[bucketPayments.length - 1] : null;

      rows.push({
        movement: patient,
        currency,
        balanceMinor: bucketBalance,
        oldestDate: oldest[currency].date,
        ageDays: oldest[currency].ageDays,
        lastPayment: last ? { date: last.date, minor: last.settlementMinor } : null,
      });
    }
  }
  return rows;
}

function pickPlan(patient: PatientMovement, specialty: string | null, currency: CurrencyFilter = "all"): MovementPlan | null {
  const plans = currency === "all" ? patient.plans : patient.plans.filter(plan => plan.currency === currency);
  if (plans.length === 0) return null;
  if (specialty) {
    const match = plans.find((plan) => plan.categories.includes(specialty));
    if (match) return match;
  }
  return plans[plans.length - 1];
}

function mainDoctorName(patient: PatientMovement, doctors: Map<number, string>): string {
  const counts = new Map<number, number>();
  for (const invoice of patient.invoices) {
    for (const doctorId of invoice.doctorIds) {
      counts.set(doctorId, (counts.get(doctorId) ?? 0) + 1);
    }
  }
  let bestId: number | null = null;
  let bestCount = 0;
  for (const [doctorId, count] of counts) {
    if (count > bestCount) { bestId = doctorId; bestCount = count; }
  }
  if (bestId == null && patient.visitDoctorIds.length > 0) bestId = patient.visitDoctorIds[0];
  return bestId != null ? (doctors.get(bestId) ?? "—") : "—";
}

function patientSpecialtyLabel(patient: PatientMovement): string {
  const categories = new Set<string>();
  for (const invoice of patient.invoices) for (const category of invoice.categories) categories.add(category);
  for (const plan of patient.plans) for (const category of plan.categories) categories.add(category);
  return categories.size > 0 ? [...categories].map((c) => CATEGORY_LABEL[c] ?? c).join("، ") : "عام";
}

// ─── التقرير اليومي ──────────────────────────────────────────────────────────

function dailyReport(ctx: ReportContext): ReportResult {
  const { filters, base, doctors, expenses } = ctx;
  const { from, to } = filters;

  let visits = 0;
  let newPatients = 0;
  let servicesCount = 0;
  let invoicesCount = 0;
  // (P-01/D-1) كل رقمٍ مالي بالعملات على حدة — لا يجوز جمعها في رقمٍ واحد.
  let invoicedByCurrency = emptyCurrencyRecord();
  let collectedByCurrency = emptyCurrencyRecord();
  let oldDebtByCurrency = emptyCurrencyRecord();
  const bySpecialty = new Map<string, number>();
  const rows: ReportRow[] = [];

  for (const patient of ctx.movements) {
    if (filters.specialty && !patientHasSpecialty(patient, filters.specialty)) continue;
    if (filters.doctorId && !patientHasDoctor(patient, filters.doctorId)) continue;

    if (patient.createdDate && patient.createdDate >= from && patient.createdDate <= to) newPatients++;

    const dayInvoices = patient.invoices.filter((inv) => inv.date >= from && inv.date <= to);
    const dayPayments = patient.payments.filter((p) => p.date >= from && p.date <= to);
    const classified = classifyPaymentsByCurrency(patient, from, to);
    const oldDebtToday = emptyCurrencyRecord();
    for (const currency of CURRENCIES) oldDebtToday[currency] = classified[currency].oldMinor;
    oldDebtByCurrency = addCurrencyRecords(oldDebtByCurrency, oldDebtToday);

    // تسويات اليوم بدلوها — لكل عملة ما سُدِّد من دلوها فقط.
    const dayPaidByCurrency = emptyCurrencyRecord();
    for (const payment of dayPayments) {
      dayPaidByCurrency[payment.settlementCurrency] += payment.kind === "refund"
        ? -payment.settlementMinor
        : payment.settlementMinor;
    }
    collectedByCurrency = addCurrencyRecords(collectedByCurrency, dayPaidByCurrency);

    const dayInvoicedByCurrency = emptyCurrencyRecord();
    for (const invoice of dayInvoices) {
      dayInvoicedByCurrency[invoice.currency] += invoice.netMinor;
      invoicesCount++;
      servicesCount += invoiceServiceUnits(invoice, filters.serviceId);
      for (const category of invoice.categories) {
        bySpecialty.set(category, (bySpecialty.get(category) ?? 0) + 1);
      }
    }
    invoicedByCurrency = addCurrencyRecords(invoicedByCurrency, dayInvoicedByCurrency);

    const balancesAtEnd = balancesByCurrencyAt(patient, to);
    const dayInvoicesByCurrency = new Map<Currency, MovementInvoice[]>();
    for (const invoice of dayInvoices) {
      const list = dayInvoicesByCurrency.get(invoice.currency) ?? [];
      list.push(invoice);
      dayInvoicesByCurrency.set(invoice.currency, list);
    }

    if (dayInvoices.length > 0) {
      for (const [currency, invoiceList] of dayInvoicesByCurrency) {
        let paidForBucket = dayPaidByCurrency[currency];
        for (const invoice of invoiceList) {
          const doctorId = invoice.doctorIds[0] ?? null;
          rows.push({
            patientId: patient.patientId,
            patientName: patient.name,
            patientNumber: patient.patientNumber,
            currency,
            doctorName: doctorId ? (doctors.get(doctorId) ?? "—") : "—",
            specialtyLabel: invoice.categories.length
              ? invoice.categories.map((c) => CATEGORY_LABEL[c] ?? c).join("، ")
              : "عام",
            serviceNames: invoice.items.join("، ") || "—",
            totalMinor: invoice.netMinor,
            discountMinor: invoice.discountMinor,
            paidMinor: paidForBucket,
            remainingMinor: Math.max(0, balancesAtEnd[currency]),
          });
          paidForBucket = 0; // تُنسب تسويات الدلو لأول فاتورة به — إجماليات اليوم تبقى صحيحة.
        }
      }
    } else {
      // لا فواتير اليوم: تسويات كل دلوٍ نشط سطر «تحصيل» بعملته.
      for (const currency of CURRENCIES) {
        if (dayPaidByCurrency[currency] === 0) continue;
        rows.push({
          patientId: patient.patientId,
          patientName: patient.name,
          patientNumber: patient.patientNumber,
          currency,
          doctorName: "—",
          specialtyLabel: "تحصيل",
          serviceNames: "تحصيل مديونية سابقة",
          totalMinor: 0,
          discountMinor: 0,
          paidMinor: dayPaidByCurrency[currency],
          remainingMinor: Math.max(0, balancesAtEnd[currency]),
        });
      }
    }
  }

  // (تقارير R1) الزيارات من سجل الزيارات نفسه — كل زيارةٍ في المدى، لا «آخر زيارة».
  const periodVisits = visitsInRange(ctx, from, to);
  visits = periodVisits.length;
  const visitedPatients = new Set(periodVisits.map((visit) => visit.patientId ?? -visit.id)).size;
  const expensesMinor = expenses.reduce((sum, e) => sum + e.minor, 0);
  // الآجل الجديد داخل كل دلو: ما فُوتر به اليوم ولم يسدَّد منه (سوى ما غطّى
  // رصيدًا سابقًا) — بلا اقتراضٍ بين الدلاء.
  const newDeferredByCurrency = emptyCurrencyRecord();
  for (const currency of CURRENCIES) {
    const newCollected = Math.max(0, collectedByCurrency[currency] - oldDebtByCurrency[currency]);
    newDeferredByCurrency[currency] = Math.max(0, invoicedByCurrency[currency] - newCollected);
  }

  const specialtyKpis: KpiItem[] = [...bySpecialty.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([code, count]) => countKpi(`sp-${code}`, `حالات ${CATEGORY_LABEL[code] ?? code}`, count, "calm"));

  const singleDay = from === to;
  return {
    report: "daily",
    title: singleDay ? "التقرير اليومي" : "التقرير التشغيلي للفترة",
    subtitle: singleDay ? `يوم ${formatArabicDate(from)}` : `${formatArabicDate(from)} → ${formatArabicDate(to)}`,
    periodLabel: singleDay ? formatArabicDate(from) : `${formatArabicDate(from)} → ${formatArabicDate(to)}`,
    from, to, baseCurrency: base,
    kpis: [
      countKpi("visits", "الزيارات", visits),
      countKpi("visitedPatients", "المرضى المراجعون", visitedPatients),
      countKpi("new", "مرضى جدد", newPatients, "good"),
      countKpi("services", "خدمات مسجلة", servicesCount),
      countKpi("invoices", "فواتير", invoicesCount),
      ...moneyKpis("invoiced", "قيمة الفواتير", invoicedByCurrency),
      ...moneyKpis("collected", "المحصّل", collectedByCurrency, "good"),
      ...moneyKpis("deferred", "آجل جديد (صافي)", newDeferredByCurrency, "warn"),
      ...moneyKpis("oldDebt", "تحصيل مديونيات سابقة", oldDebtByCurrency, "info"),
      moneyKpi("expenses", "المصروفات", expensesMinor, base, "bad"),
      moneyKpi("net", "صافي التدفق النقدي (الأساس)", collectedByCurrency[base] - expensesMinor, base, collectedByCurrency[base] - expensesMinor >= 0 ? "good" : "bad"),
      ...specialtyKpis,
    ],
    columns: [
      { key: "patientName", label: "المريض", type: "link", patientKey: "patientId" },
      { key: "patientNumber", label: "رقم الملف" },
      { key: "doctorName", label: "الطبيب" },
      { key: "specialtyLabel", label: "التخصص" },
      { key: "serviceNames", label: "الخدمة" },
      { key: "currency", label: "العملة" },
      { key: "totalMinor", label: "قيمة الخدمة", type: "money", currencyKey: "currency" },
      { key: "discountMinor", label: "الخصم", type: "money", currencyKey: "currency" },
      { key: "paidMinor", label: "المدفوع", type: "money", currencyKey: "currency" },
      { key: "remainingMinor", label: "المتبقي", type: "money", currencyKey: "currency" },
    ],
    rows,
    filtersLabel: filtersLabelOf(filters, doctors),
    notes: [
      "«المتبقي» هو رصيد المريض بدلو عملة الصف بتاريخ التقرير — لا متبقي الفاتورة وحدها.",
      "دفعات اليوم تُصنَّف FIFO داخل كل عملة: ما يغطّي رصيدًا سابقًا يظهر في «تحصيل مديونيات سابقة».",
      "كل عملة ببطاقتها ودلوها — لا يُجمع بين عملاتٍ ولا يقترض دلوٌ من آخر.",
    ],
  };
}

// ─── ملخص فترة (يخدم الشهري والسنوي) ────────────────────────────────────────

/**
 * (P-01/D-1) ملخص الفترة بالعملات — كل رقمٍ مالي سجلٌّ بثلاثة دلاء، والخدمات
 * تُرتَّب وتُجمَع داخل عملتها. لا يوجد هنا رقمٌ ماليٌّ واحد عبر العملات.
 */
function periodSummary(ctx: ReportContext, from: string, to: string) {
  const { filters, expenses } = ctx;
  let patients = 0;
  let newPatients = 0;
  let services = 0;
  const invoicedByCurrency = emptyCurrencyRecord();
  // (تقارير R1) الزيارات من سجلها — وكل مريضٍ زار في الفترة نشطٌ فيها.
  const periodVisits = visitsInRange(ctx, from, to);
  const visits = periodVisits.length;
  const visitedIds = new Set(periodVisits.map((visit) => visit.patientId).filter((id): id is number => id !== null));
  const collectedByCurrency = emptyCurrencyRecord();
  const oldDebtByCurrency = emptyCurrencyRecord();
  const topServices = new Map<string, { name: string; currency: Currency; count: number; totalMinor: number }>();

  for (const patient of ctx.movements) {
    if (filters.specialty && !patientHasSpecialty(patient, filters.specialty)) continue;
    if (filters.doctorId && !patientHasDoctor(patient, filters.doctorId)) continue;

    const periodInvoices = patient.invoices.filter((inv) => inv.date >= from && inv.date <= to);
    const periodPayments = patient.payments.filter((p) => p.date >= from && p.date <= to);

    let active = false;
    if (patient.createdDate && patient.createdDate >= from && patient.createdDate <= to) { newPatients++; active = true; }
    if (visitedIds.has(patient.patientId)) active = true;
    if (periodInvoices.length > 0 || periodPayments.length > 0) active = true;
    if (active) patients++;

    for (const invoice of periodInvoices) {
      invoicedByCurrency[invoice.currency] += invoice.netMinor;
      services += invoiceServiceUnits(invoice, filters.serviceId);
      // (Reports R4) من البنود نفسها: العدد = الكمية، والقيمة = نصيب البند من صافي الفاتورة
      // بعملتها — كانت الفاتورة تُقسم بالتساوي على أوصافها المختلفة.
      for (const line of invoice.lines) {
        const key = `${line.description}::${invoice.currency}`;
        const entry = topServices.get(key) ?? { name: line.description, currency: invoice.currency, count: 0, totalMinor: 0 };
        entry.count += line.quantity;
        entry.totalMinor += line.netMinor;
        topServices.set(key, entry);
      }
    }
    for (const payment of periodPayments) {
      collectedByCurrency[payment.settlementCurrency] += payment.kind === "refund"
        ? -payment.settlementMinor
        : payment.settlementMinor;
    }
    const classified = classifyPaymentsByCurrency(patient, from, to);
    for (const currency of CURRENCIES) oldDebtByCurrency[currency] += classified[currency].oldMinor;
  }

  // المديونية الجديدة داخل كل دلو على حدة.
  const newDebtByCurrency = emptyCurrencyRecord();
  for (const currency of CURRENCIES) {
    const newCollected = Math.max(0, collectedByCurrency[currency] - oldDebtByCurrency[currency]);
    newDebtByCurrency[currency] = Math.max(0, invoicedByCurrency[currency] - newCollected);
  }

  // المستحقات بنهاية الفترة: موجب كل دلوٍ على حدة.
  const outstandingEnd = emptyCurrencyRecord();
  for (const row of filteredDebtRows(ctx, to)) {
    outstandingEnd[row.currency] += Math.max(0, row.balanceMinor);
  }
  const expensesMinor = expenses.filter((e) => e.date >= from && e.date <= to).reduce((sum, e) => sum + e.minor, 0);

  // (P-01/D-1) أكثر الخدمات داخل كل عملة: ترتيبًا داخليًّا وعشرة لكل دلو.
  const topServicesList = [...topServices.values()].sort((a, b) => {
    if (a.currency !== b.currency) {
      return CURRENCIES.indexOf(a.currency) - CURRENCIES.indexOf(b.currency);
    }
    return b.totalMinor - a.totalMinor;
  });
  const topServicesByCurrency = new Map<Currency, typeof topServicesList>();
  for (const entry of topServicesList) {
    const list = topServicesByCurrency.get(entry.currency) ?? [];
    if (list.length < 10) list.push(entry);
    topServicesByCurrency.set(entry.currency, list);
  }
  const topServicesSliced: typeof topServicesList = [];
  for (const currency of CURRENCIES) {
    topServicesSliced.push(...(topServicesByCurrency.get(currency) ?? []));
  }

  // زائرٌ بلا ملفٍ مالي (تصفية الحالة أسقطته من الحركات) لا يُعدّ مريضًا نشطًا مرتين.
  const byPatient = movementIndex(ctx);
  for (const id of visitedIds) {
    if (!byPatient.has(id)) patients++;
  }
  return {
    patients, newPatients, visits, services, invoicedByCurrency, collectedByCurrency,
    oldDebtByCurrency, newDebtByCurrency, outstandingEnd, expensesMinor,
    topServices: topServicesSliced,
  };
}

// ─── التقرير الشهري (مع المقارنة) ────────────────────────────────────────────

function monthlyReport(ctx: ReportContext): ReportResult {
  const { filters, base, doctors } = ctx;
  const { from, to } = filters;
  const summary = periodSummary(ctx, from, to);

  const kpis: KpiItem[] = [
    countKpi("patients", "إجمالي المرضى", summary.patients),
    countKpi("new", "مرضى جدد", summary.newPatients, "good"),
    countKpi("visits", "الزيارات", summary.visits),
    ...moneyKpis("invoiced", "صافي الفواتير بعد الخصم", summary.invoicedByCurrency),
    ...moneyKpis("collected", "التحصيل بعملة التسوية", summary.collectedByCurrency, "good"),
    ...moneyKpis("newDebt", "مديونية جديدة (صافي)", summary.newDebtByCurrency, "warn"),
    ...moneyKpis("oldDebt", "تحصيل ديون قديمة", summary.oldDebtByCurrency, "info"),
    moneyKpi("expenses", "سندات الصرف (المكافئ الأساسي)", summary.expensesMinor, base, "bad",
      "صافي السندات وعكسها حسب تاريخ التسجيل، بالقيمة الأساسية المحفوظة"),
    ...moneyKpis("outstanding", "المستحقات بنهاية الفترة", summary.outstandingEnd, "warn"),
    // Historical key and arithmetic retained for consumers; this mixed-source
    // difference is neither accrual profit nor net cash flow.
    moneyKpi("net", "فرق الفواتير وسندات الصرف (الأساس)", summary.invoicedByCurrency[base] - summary.expensesMinor, base, "info",
      "صافي الفواتير بالعملة الأساسية ناقص مكافئ سندات الصرف؛ ليس صافي ربح أو تدفق نقدي"),
  ];

  let comparison: ReportResult["comparison"];
  const compare = comparisonRange(from, to, filters.compare);
  if (compare) {
    const prev = periodSummary(ctx, compare.from, compare.to);
    // (P-01/D-1) المقارنة داخل كل عملة — لا تُطرح عملةٌ من عملة.
    const entry = (label: string, currentByCurrency: Record<Currency, number>, previousByCurrency: Record<Currency, number>) => {
      const entries: NonNullable<ReportResult["comparison"]>["entries"] = [];
      for (const currency of CURRENCIES) {
        const current = currentByCurrency[currency];
        const previous = previousByCurrency[currency];
        if (currency !== CLINIC_BASE_CURRENCY && current === 0 && previous === 0) continue;
        entries.push({
          label: currency === CLINIC_BASE_CURRENCY ? label : `${label} (${currency})`,
          currentMinor: current,
          previousMinor: previous,
          currency,
          changePercent: previous === 0 ? null : Math.round(((current - previous) / previous) * 1000) / 10,
        });
      }
      return entries;
    };
    comparison = {
      title: compare.label,
      entries: [
        ...entry("التحصيل بعملة التسوية", summary.collectedByCurrency, prev.collectedByCurrency),
        ...entry("صافي الفواتير بعد الخصم", summary.invoicedByCurrency, prev.invoicedByCurrency),
        ...entry("سندات الصرف (المكافئ الأساسي)", { YER: summary.expensesMinor, SAR: 0, USD: 0 }, { YER: prev.expensesMinor, SAR: 0, USD: 0 }),
        ...entry("المستحقات", summary.outstandingEnd, prev.outstandingEnd),
      ],
    };
  }

  return {
    report: "monthly",
    title: "التقرير الشهري",
    subtitle: `${monthName(Number(from.slice(5, 7)))} ${from.slice(0, 4)}`,
    periodLabel: `${formatArabicDate(from)} → ${formatArabicDate(to)}`,
    from, to, baseCurrency: base,
    kpis,
    comparison,
    columns: [
      { key: "serviceName", label: "أكثر الخدمات" },
      { key: "count", label: "العدد", type: "count" },
      { key: "currency", label: "العملة" },
      { key: "totalMinor", label: "القيمة", type: "money", currencyKey: "currency" },
    ],
    rows: summary.topServices.map((service) => ({
      serviceName: service.name,
      count: service.count,
      currency: service.currency,
      totalMinor: service.totalMinor,
    })),
    filtersLabel: filtersLabelOf(filters, doctors),
    notes: [
      "الفرق مؤشر مختلط المصادر، وليس صافي ربح على أساس الاستحقاق أو صافي تدفق نقدي؛ مستحقات الموردين غير المدفوعة لا تدخل فيه.",
      `تُحدّد الفترة بتواريخ التسجيل في منطقة العيادة الزمنية (${CLINIC_TIME_ZONE}): تاريخ الفاتورة للفواتير، وتاريخ الدفعة أو الاسترداد للتحصيل، وتاريخ سند الصرف للصرف؛ وليس تاريخ استحقاق المورد.`,
      "الفواتير بعد الخصم بعملة الفاتورة؛ التحصيل هو الدفعات ناقص الاستردادات بعملة التسوية وبالدليل المحفوظ، وليس بالضرورة عملة النقد المقبوض. الاسترداد يخفض التحصيل ولا يُطرح مرة أخرى من الفواتير أو يُضاف للصرف.",
      `الفرق يستخدم فواتير ${base} وحدها ومكافئ سندات الصرف المحفوظ بعملة ${base}؛ لا يضم فواتير العملات الأخرى ولا يعيد تحويلها بسعر اليوم.`,
      "أكثر الخدمات مرتَّب داخل كل عملة — الخدمة نفسها بعملتين سطران بعملتيهما.",
    ],
  };
}

// ─── التقرير السنوي ──────────────────────────────────────────────────────────

function annualReport(ctx: ReportContext): ReportResult {
  const { filters, base, doctors } = ctx;
  const { from, to, firstMonth, lastMonth } = validateAnnualReportRange(filters.from, filters.to);
  const year = Number(from.slice(0, 4));
  const endYear = Number(to.slice(0, 4));
  const spansYears = year !== endYear;

  const monthlyRows: ReportRow[] = [];
  // (P-01/D-1) الأشرطة بدلو العملة الأساسية وحده — معنونة بذلك؛ بقية الدلاء في الجدول.
  const bars: { label: string; minor: number }[] = [];
  let totalCollectedByCurrency = emptyCurrencyRecord();
  let totalInvoicedByCurrency = emptyCurrencyRecord();
  let totalExpenses = 0;
  let totalNewPatients = 0;
  const bestMonthByCurrency = new Map<Currency, { label: string; minor: number }>();
  const yearPatients = new Set<number>();

  // كل شهر يمسّ المدى، ولو عبر سنة؛ الطرفان داخل حدود الفترة المطلوبة.
  for (let monthIndex = firstMonth; monthIndex <= lastMonth; monthIndex++) {
    const month = monthIndex % 12 + 1;
    const monthStart = `${String(Math.floor(monthIndex / 12)).padStart(4, "0")}-${String(month).padStart(2, "0")}-01`;
    const mFrom = monthStart < from ? from : monthStart;
    const monthEnd = endOfMonth(monthStart);
    const mTo = monthEnd > to ? to : monthEnd;
    const monthLabel = spansYears ? `${monthName(month)} ${monthStart.slice(0, 4)}` : monthName(month);
    // وجود الحركة هو المعيار، حتى إن تعادل المصروف مع عكسه فكان صافي الشهر صفرًا.
    const hasExpenses = ctx.expenses.some((expense) => expense.date >= mFrom && expense.date <= mTo);

    const summary = periodSummary(ctx, mFrom, mTo);
    totalCollectedByCurrency = addCurrencyRecords(totalCollectedByCurrency, summary.collectedByCurrency);
    totalInvoicedByCurrency = addCurrencyRecords(totalInvoicedByCurrency, summary.invoicedByCurrency);
    totalExpenses += summary.expensesMinor;
    totalNewPatients += summary.newPatients;
    for (const currency of CURRENCIES) {
      const best = bestMonthByCurrency.get(currency);
      if (summary.collectedByCurrency[currency] > (best?.minor ?? 0)) {
        bestMonthByCurrency.set(currency, { label: monthLabel, minor: summary.collectedByCurrency[currency] });
      }
    }

    for (const patient of ctx.movements) {
      const active = (patient.createdDate && patient.createdDate >= mFrom && patient.createdDate <= mTo)
        || patient.invoices.some((inv) => inv.date >= mFrom && inv.date <= mTo)
        || patient.payments.some((p) => p.date >= mFrom && p.date <= mTo);
      if (active) yearPatients.add(patient.patientId);
    }
    // (تقارير R1) من زار في الشهر نشطٌ فيه وإن لم تكن له حركة مالية.
    for (const visit of visitsInRange(ctx, mFrom, mTo)) {
      if (visit.patientId !== null) yearPatients.add(visit.patientId);
    }

    // (P-01/D-1) صفٌّ لكل (شهر × عملة نشطة) — لا عمود مالي واحد يمزج الدلاء.
    const monthActivity = new Map<Currency, {
      invoiced: number; collected: number; newDebt: number; outstanding: number;
    }>();
    for (const currency of CURRENCIES) {
      const invoiced = summary.invoicedByCurrency[currency];
      const collected = summary.collectedByCurrency[currency];
      if (invoiced === 0 && collected === 0 && summary.outstandingEnd[currency] === 0
          && !(currency === base && hasExpenses)) continue;
      monthActivity.set(currency, {
        invoiced, collected,
        newDebt: summary.newDebtByCurrency[currency],
        outstanding: summary.outstandingEnd[currency],
      });
    }
    // شهرٌ فيه زيارات أو مرضى بلا حركة مالية يبقى له صفّ (بعملة الأساس، أصفار مالية).
    if (monthActivity.size === 0 && (summary.visits > 0 || summary.patients > 0 || summary.services > 0)) {
      monthActivity.set(base, { invoiced: 0, collected: 0, newDebt: 0, outstanding: 0 });
    }
    for (const [currency, activity] of monthActivity) {
      monthlyRows.push({
        monthLabel,
        currency,
        patients: summary.patients,
        visits: summary.visits,
        // (تقارير R1) كان هذا العمود يعرض عدد الزيارات تحت عنوان «الخدمات».
        services: summary.services,
        servicesMinor: activity.invoiced,
        collectedMinor: activity.collected,
        debtMinor: activity.newDebt,
        expensesMinor: currency === base ? summary.expensesMinor : 0,
        outstandingMinor: activity.outstanding,
      });
    }
    bars.push({ label: monthLabel, minor: summary.collectedByCurrency[base] });
  }

  const outstandingEnd = emptyCurrencyRecord();
  for (const row of filteredDebtRows(ctx, to)) {
    outstandingEnd[row.currency] += Math.max(0, row.balanceMinor);
  }
  const topSpecialty = topSpecialtyOf(ctx, from, to);
  const bestMonthBase = bestMonthByCurrency.get(base);
  const avgMonthlyByCurrency = emptyCurrencyRecord();
  for (const currency of CURRENCIES) {
    const monthsWithCurrency = monthlyRows.filter((row) => row.currency === currency).length || 1;
    avgMonthlyByCurrency[currency] = Math.round(totalCollectedByCurrency[currency] / monthsWithCurrency);
  }

  return {
    report: "annual",
    title: "التقرير السنوي",
    subtitle: spansYears ? `السنوات ${year} → ${endYear}` : `سنة ${year}`,
    periodLabel: `${formatArabicDate(from)} → ${formatArabicDate(to)}`,
    from, to, baseCurrency: base,
    kpis: [
      ...moneyKpis("revenue", "إجمالي إيرادات السنة", totalInvoicedByCurrency),
      ...moneyKpis("collected", "إجمالي التحصيل", totalCollectedByCurrency, "good"),
      ...moneyKpis("debt", "إجمالي المديونية (نهاية السنة)", outstandingEnd, "warn"),
      moneyKpi("expenses", "إجمالي المصروفات", totalExpenses, base, "bad"),
      countKpi("patients", "مرضى السنة", yearPatients.size),
      countKpi("new", "مرضى جدد", totalNewPatients, "good"),
      ...moneyKpis("avgMonthly", "متوسط التحصيل الشهري", avgMonthlyByCurrency, "info"),
      { key: "best", label: "أعلى شهر تحصيل (الأساس)", text: bestMonthBase?.label ?? "—" },
      { key: "topSpecialty", label: "أعلى تخصص إيرادًا", text: topSpecialty },
    ],
    monthly: {
      columns: [
        { key: "monthLabel", label: "الشهر" },
        { key: "currency", label: "العملة" },
        { key: "patients", label: "المرضى", type: "count" },
        { key: "visits", label: "الزيارات", type: "count" },
        { key: "services", label: "الخدمات", type: "count" },
        { key: "servicesMinor", label: "قيمة الخدمات", type: "money", currencyKey: "currency" },
        { key: "collectedMinor", label: "المحصّل", type: "money", currencyKey: "currency" },
        { key: "debtMinor", label: "المديونية", type: "money", currencyKey: "currency" },
        { key: "expensesMinor", label: "المصروفات", type: "money", currencyKey: "currency" },
        { key: "outstandingMinor", label: "مديونية آخر الشهر", type: "money", currencyKey: "currency", aggregate: "none" },
      ],
      rows: monthlyRows,
      barKey: "collectedMinor",
    },
    bars,
    filtersLabel: filtersLabelOf(filters, doctors),
    notes: [
      "(P-01) كل شهرٍ بصفوفٍ لعملاته النشطة — لا يُجمع شهرٌ عملاته في رقمٍ واحد.",
      "الأشرطة البيانية بدلو العملة الأساسية وحده؛ تفصيل بقية العملات في الجدول.",
      "كل صف شهري محصور بالفترة المختارة؛ مديونية نهايته رصيد لحظي لا يُجمع عبر الأشهر.",
    ],
  };
}

function topSpecialtyOf(ctx: ReportContext, from: string, to: string): string {
  // (P-01/D-1) أعلى تخصص داخل كل عملة على حدة — والنص يعرض الأعلى بالأساس
  // أولًا ثم أعلى كل عملةٍ أخرى نشطة. لا مقارنة بين عملاتٍ بوحداتها الصغرى.
  const totalsByCurrency = new Map<Currency, Map<string, number>>();
  for (const patient of ctx.movements) {
    for (const invoice of patient.invoices) {
      if (invoice.date < from || invoice.date > to) continue;
      const totals = totalsByCurrency.get(invoice.currency) ?? new Map<string, number>();
      for (const category of invoice.categories) {
        totals.set(category, (totals.get(category) ?? 0) + invoice.netMinor);
      }
      totalsByCurrency.set(invoice.currency, totals);
    }
  }
  const topPerCurrency: { currency: Currency; label: string }[] = [];
  for (const currency of CURRENCIES) {
    const totals = totalsByCurrency.get(currency);
    if (!totals) continue;
    let best = "";
    let bestValue = 0;
    for (const [category, value] of totals) {
      if (value > bestValue) { best = CATEGORY_LABEL[category] ?? category; bestValue = value; }
    }
    if (best && bestValue > 0) {
      topPerCurrency.push({ currency, label: best });
    }
  }
  if (topPerCurrency.length === 0) return "—";
  return topPerCurrency
    .map((entry) => entry.currency === CLINIC_BASE_CURRENCY ? entry.label : `${entry.label} (${entry.currency})`)
    .join(" · ");
}

// ─── تقارير المديونية ────────────────────────────────────────────────────────

function debtReport(ctx: ReportContext): ReportResult {
  const { filters, base, doctors } = ctx;
  const mode: DebtMode = filters.debtMode;

  if (mode === "movement") return debtMovementReport(ctx);
  if (mode === "collected") return collectionsReport(ctx, "debt");

  if (mode === "accrued") {
    // الديون الناشئة: فواتير الفترة − دفعات الفترة، على مستوى (المريض × العملة).
    const rows: ReportRow[] = [];
    const totalAccruedByCurrency = emptyCurrencyRecord();
    const totalBilledByCurrency = emptyCurrencyRecord();
    const totalPaidByCurrency = emptyCurrencyRecord();
    for (const patient of ctx.movements) {
      if (filters.specialty && !patientHasSpecialty(patient, filters.specialty)) continue;
      if (filters.doctorId && !patientHasDoctor(patient, filters.doctorId)) continue;
      const periodInvoices = patient.invoices
        .filter((inv) => inv.date >= filters.from && inv.date <= filters.to);
      const periodPayments = patient.payments
        .filter((p) => p.date >= filters.from && p.date <= filters.to);
      if (periodInvoices.length === 0 && periodPayments.length === 0) continue;

      const balancesAtEnd = balancesByCurrencyAt(patient, filters.to);
      const activityByCurrency = new Map<Currency, { billed: number; paid: number }>();
      for (const invoice of periodInvoices) {
        const entry = activityByCurrency.get(invoice.currency) ?? { billed: 0, paid: 0 };
        entry.billed += invoice.netMinor;
        activityByCurrency.set(invoice.currency, entry);
      }
      for (const payment of periodPayments) {
        const entry = activityByCurrency.get(payment.settlementCurrency) ?? { billed: 0, paid: 0 };
        entry.paid += payment.kind === "refund" ? -payment.settlementMinor : payment.settlementMinor;
        activityByCurrency.set(payment.settlementCurrency, entry);
      }

      const plan = pickPlan(patient, filters.specialty, filters.currency);
      for (const [currency, activity] of activityByCurrency) {
        if (filters.currency !== "all" && currency !== filters.currency) continue;
        if (activity.billed === 0 && activity.paid === 0) continue;
        // (P-01/D-1) الناشئة داخل الدلو: فواتير العملة − تسوياتها — لا يُقترض من دلوٍ آخر.
        const accrued = activity.billed - activity.paid;
        if (filters.debtStatus === "indebted" && accrued <= 0) continue;
        if (filters.debtStatus === "settled" && accrued !== 0) continue;
        totalAccruedByCurrency[currency] += accrued;
        totalBilledByCurrency[currency] += activity.billed;
        totalPaidByCurrency[currency] += activity.paid;
        rows.push({
          patientId: patient.patientId,
          patientName: patient.name,
          patientNumber: patient.patientNumber,
          currency,
          doctorName: mainDoctorName(patient, doctors),
          specialtyLabel: patientSpecialtyLabel(patient),
          planStart: plan ? formatArabicDate(plan.startDate) : "—",
          planTitle: plan?.title ?? "—",
          planCurrency: plan ? plan.currency : currency,
          planTotalMinor: plan?.totalMinor ?? 0,
          billedMinor: activity.billed,
          paidMinor: activity.paid,
          accruedMinor: accrued,
          balanceMinor: Math.max(0, balancesAtEnd[currency]),
        });
      }
    }
    // (P-01/D-1) الترتيب داخل العملة ثم العملات بترتيب الدلاء — لا مزج.
    rows.sort((a, b) => {
      const currencyOrder = CURRENCIES.indexOf(a.currency as Currency) - CURRENCIES.indexOf(b.currency as Currency);
      if (currencyOrder !== 0) return currencyOrder;
      return Number(b.accruedMinor) - Number(a.accruedMinor);
    });
    return {
      report: "debt",
      title: "المديونية الناشئة خلال الفترة",
      subtitle: "الديون الناتجة عن خدمات تمّت خلال الفترة — لكل عملة دلوها",
      periodLabel: `${formatArabicDate(filters.from)} → ${formatArabicDate(filters.to)}`,
      from: filters.from, to: filters.to, baseCurrency: base,
      kpis: [
        ...debtKpis(ctx, "accrued", "صافي المديونية الناشئة", totalAccruedByCurrency,
          totalAccruedByCurrency[filters.currency === "all" ? base : filters.currency] > 0 ? "warn" : "good"),
        ...debtKpis(ctx, "billed", "فواتير الفترة", totalBilledByCurrency),
        ...debtKpis(ctx, "paid", "دفعات الفترة", totalPaidByCurrency, "info"),
      ],
      columns: [
        { key: "patientName", label: "المريض", type: "link", patientKey: "patientId" },
        { key: "patientNumber", label: "رقم الملف" },
        { key: "currency", label: "العملة" },
        { key: "doctorName", label: "الطبيب" },
        { key: "specialtyLabel", label: "التخصص" },
        { key: "planStart", label: "بداية العلاج" },
        { key: "planTitle", label: "الخطة" },
        { key: "planCurrency", label: "عملة الخطة" },
        { key: "planTotalMinor", label: "إجمالي الخطة", type: "money", currencyKey: "planCurrency" },
        { key: "billedMinor", label: "فواتير الفترة", type: "money", currencyKey: "currency" },
        { key: "paidMinor", label: "مدفوع الفترة", type: "money", currencyKey: "currency" },
        { key: "accruedMinor", label: "الناشئة", type: "money", currencyKey: "currency" },
        { key: "balanceMinor", label: "رصيده الكلي", type: "money", currencyKey: "currency" },
      ],
      rows,
      filtersLabel: filtersLabelOf(filters, doctors),
      notes: [
        "«الناشئة» = فواتير العملة − تسوياتها داخل دلوها. سالبها يعني أن المريض دفع أكثر مما فوّتره خلالها.",
        "المريض باتفاقين بعملتين يظهر سطرين — كلٌّ بعملته، ولا يُقترض دلوٌ من آخر.",
      ],
    };
  }

  // الوضع الافتراضي: الرصيد المستحق في نهاية الفترة — صفٌّ لكل (مريض × عملة).
  const asOf = filters.to;
  const rows: ReportRow[] = [];
  const totalDueByCurrency = emptyCurrencyRecord();
  for (const row of filteredDebtRows(ctx, asOf)) {
    if (row.balanceMinor <= 0) continue;
    const patient = row.movement;
    const currency = row.currency;
    const plan = pickPlan(patient, filters.specialty);
    totalDueByCurrency[currency] += row.balanceMinor;
    // (P-01/D-1) مفوتر الدلو = فواتير عملته (+ الافتتاحي بعملته — P1-5ب)؛
    // محصّله = تسويات دلوها — كلٌّ داخل عملته، لا يُقترض من دلوٍ آخر.
    const opening = patient.openings[currency];
    const billedMinor = patient.invoices
      .filter((inv) => inv.currency === currency && inv.date <= asOf)
      .reduce((sum, inv) => sum + inv.netMinor, 0)
      + (opening && opening.date <= asOf ? opening.minor : 0);
    const paidMinor = patient.payments
      .filter((p) => p.settlementCurrency === currency && p.date <= asOf)
      .reduce((sum, p) => sum + (p.kind === "refund" ? -p.settlementMinor : p.settlementMinor), 0);
    rows.push({
      patientId: patient.patientId,
      patientName: patient.name,
      patientNumber: patient.patientNumber,
      phone: patient.phone ?? "—",
      currency,
      doctorName: mainDoctorName(patient, doctors),
      specialtyLabel: patientSpecialtyLabel(patient),
      statusLabel: PATIENT_STATUS_LABEL[patient.status],
      planStart: plan ? formatArabicDate(plan.startDate) : "—",
      planTitle: plan?.title ?? "—",
      planCurrency: plan ? plan.currency : currency,
      planTotalMinor: plan?.totalMinor ?? 0,
      planPaidMinor: plan?.paidMinor ?? 0,
      billedMinor,
      paidMinor,
      balanceMinor: row.balanceMinor,
      lastPaymentDate: row.lastPayment ? formatArabicDate(row.lastPayment.date) : "—",
      ageDays: row.ageDays,
      oldestDate: row.oldestDate ? formatArabicDate(row.oldestDate) : "—",
    });
  }
  // (P-01/D-1) الترتيب داخل كل عملة (الأكبر رصيدًا بدلوها) — العملات بترتيب الدلاء.
  rows.sort((a, b) => {
    const currencyOrder = CURRENCIES.indexOf(a.currency as Currency) - CURRENCIES.indexOf(b.currency as Currency);
    if (currencyOrder !== 0) return currencyOrder;
    return Number(b.balanceMinor) - Number(a.balanceMinor);
  });

  const debtRowCounts = emptyCurrencyRecord();
  for (const row of rows) {
    const currency = CURRENCIES.find((candidate) => candidate === row.currency) ?? base;
    debtRowCounts[currency] += 1;
  }
  const avgByCurrency = emptyCurrencyRecord();
  for (const currency of CURRENCIES) {
    const count = debtRowCounts[currency];
    avgByCurrency[currency] = count > 0 ? Math.round(totalDueByCurrency[currency] / count) : 0;
  }

  return {
    report: "debt",
    title: "المديونية المستحقة",
    subtitle: "أرصدة المرضى بتاريخ نهاية الفترة — من حركات الحساب المسجّلة، بكل عملة دلوها",
    periodLabel: `كما في ${formatArabicDate(asOf)}`,
    from: filters.from, to: filters.to, baseCurrency: base,
    kpis: [
      ...moneyKpis("total", "إجمالي المديونية", totalDueByCurrency, "warn"),
      countKpi("count", "عدد صفوف المديونية", rows.length),
      ...moneyKpis("avg", "متوسط المديونية", avgByCurrency, "info"),
    ],
    columns: [
      { key: "patientName", label: "المريض", type: "link", patientKey: "patientId" },
      { key: "patientNumber", label: "رقم الملف" },
      { key: "phone", label: "الهاتف" },
      { key: "currency", label: "العملة" },
      { key: "doctorName", label: "الطبيب" },
      { key: "specialtyLabel", label: "التخصص" },
      { key: "statusLabel", label: "حالة المريض" },
      { key: "planStart", label: "بداية العلاج" },
      { key: "planTitle", label: "الخطة" },
      { key: "planCurrency", label: "عملة الخطة" },
      { key: "planTotalMinor", label: "إجمالي الخطة الحالي (مرجعي)", type: "money", currencyKey: "planCurrency" },
      { key: "planPaidMinor", label: "مدفوع الخطة الحالي (مرجعي)", type: "money", currencyKey: "planCurrency" },
      { key: "billedMinor", label: "المفوتر والافتتاحي حتى نهاية الفترة", type: "money", currencyKey: "currency" },
      { key: "paidMinor", label: "صافي المدفوع حتى نهاية الفترة", type: "money", currencyKey: "currency" },
      { key: "balanceMinor", label: "المتبقي", type: "money", currencyKey: "currency" },
      { key: "lastPaymentDate", label: "آخر دفعة" },
      { key: "ageDays", label: "أيام التأخير", type: "count" },
    ],
    rows,
    filtersLabel: filtersLabelOf(filters, doctors),
    notes: [
      "الرصيد = الافتتاحي بعملته + صافي فواتير الدلو − تسوياته (+ الاستردادات)، وكلها حتى نهاية الفترة شاملًا بتوقيت العيادة؛ لا يحدّها تاريخ بداية الفترة.",
      "قيم الخطة ومدفوعها مراجع حالية من كامل السجل وليست لقطة تاريخية، ولا تُستخدم لاشتقاق المديونية.",
      "المريض باتفاقاتٍ بعملاتٍ متعددة يظهر صفًّا لكل عملة — لا يُجمع ولا يُطرح بين الدلاء.",
      "اضغط اسم المريض لفتح كشف حسابه.",
    ],
  };
}

function debtKpis(
  { filters, base }: ReportContext, key: string, label: string, amounts: Record<Currency, number>, tone?: KpiItem["tone"],
) {
  const { currency } = filters;
  if (currency === "all") return moneyKpis(key, label, amounts, tone);
  const suffix = currency === base ? "" : `-${currency}`;
  return [moneyKpi(key + suffix, suffix ? `${label} (${currency})` : label, amounts[currency], currency, tone)];
}

/** حركة المديونية الشهرية ضمن حدود الفترة المختارة. */
function debtMovementReport(ctx: ReportContext): ReportResult {
  const { filters, base, doctors } = ctx;
  // The opening, activity and closing figures describe the same patients.
  const patients = ctx.movements.filter(patient =>
    (!filters.specialty || patientHasSpecialty(patient, filters.specialty))
    && (!filters.doctorId || patientHasDoctor(patient, filters.doctorId)));
  const currency = filters.currency;
  const visibleCurrencies = currency === "all" ? CURRENCIES : [currency];
  // The report's chart uses the base currency; never show it for another bucket.
  const showBaseChart = currency === "all" || currency === base;
  const firstYear = filters.from.slice(0, 4);
  const lastYear = filters.to.slice(0, 4);
  const spansYears = firstYear !== lastYear;
  const yearLabel = spansYears ? `${firstYear} – ${lastYear}` : `سنة ${firstYear}`;
  const monthlyRows: ReportRow[] = [];
  // (P-01/D-1) الأشرطة بدلو العملة الأساسية وحده — التفصيل الكامل بكل عملة في الجدول.
  const bars: { label: string; minor: number }[] = [];

  const cursor = new Date(toUTC(startOfMonth(filters.from)));
  const end = toUTC(filters.to);
  for (; cursor.getTime() <= end; cursor.setUTCMonth(cursor.getUTCMonth() + 1)) {
    const monthStart = fromUTC(cursor.getTime());
    const monthEnd = endOfMonth(monthStart);
    const mFrom = monthStart < filters.from ? filters.from : monthStart;
    const mTo = monthEnd > filters.to ? filters.to : monthEnd;
    const name = monthName(cursor.getUTCMonth() + 1);
    const monthLabel = spansYears ? `${name} ${monthStart.slice(0, 4)}` : name;

    const newDebtByCurrency = emptyCurrencyRecord();
    const collectedByCurrency = emptyCurrencyRecord();
    const refundsByCurrency = emptyCurrencyRecord();
    for (const patient of patients) {
      for (const invoice of patient.invoices) {
        if (invoice.date >= mFrom && invoice.date <= mTo) newDebtByCurrency[invoice.currency] += invoice.netMinor;
      }
      for (const payment of patient.payments) {
        if (payment.date < mFrom || payment.date > mTo) continue;
        if (payment.kind === "refund") refundsByCurrency[payment.settlementCurrency] += payment.settlementMinor;
        else collectedByCurrency[payment.settlementCurrency] += payment.settlementMinor;
      }
    }
    const openingByCurrency = balanceAsOf(patients, addDays(mFrom, -1));
    const closingByCurrency = balanceAsOf(patients, mTo);

    // (P-01/D-1) صفٌّ لكل (شهر × عملة نشطة) — لا عمود يمزج الدلاء.
    for (const currency of visibleCurrencies) {
      const active = newDebtByCurrency[currency] !== 0 || collectedByCurrency[currency] !== 0
        || refundsByCurrency[currency] !== 0 || openingByCurrency[currency] !== 0
        || closingByCurrency[currency] !== 0;
      if (!active) continue;
      monthlyRows.push({
        monthLabel,
        currency,
        openingMinor: openingByCurrency[currency],
        newDebtMinor: newDebtByCurrency[currency],
        collectedMinor: collectedByCurrency[currency],
        adjustmentsMinor: refundsByCurrency[currency],
        closingMinor: closingByCurrency[currency],
      });
    }
    if (showBaseChart) bars.push({ label: monthLabel, minor: closingByCurrency[base] });
  }

  const periodOpening = balanceAsOf(patients, addDays(filters.from, -1));
  const periodClosing = balanceAsOf(patients, filters.to);
  const sumByCurrency = (key: string): Record<Currency, number> => {
    // نجمع داخل الدلو فقط: كل صفٍّ يحمل عملته فتُضاف قيمته إلى دلوها.
    const result = emptyCurrencyRecord();
    for (const row of monthlyRows) {
      const currency = row.currency as Currency;
      result[currency] += Number(row[key] ?? 0);
    }
    return result;
  };

  return {
    report: "debt",
    title: "حركة المديونية الكاملة",
    subtitle: `${yearLabel} — رصيد أول المدة، ديون جديدة، تحصيل، تسويات، رصيد آخرها — لكل عملة دلوها`,
    periodLabel: `${formatArabicDate(filters.from)} → ${formatArabicDate(filters.to)}`,
    from: filters.from, to: filters.to, baseCurrency: base,
    kpis: [
      ...debtKpis(ctx, "opening", "مديونية أول الفترة", periodOpening),
      ...debtKpis(ctx, "new", "ديون جديدة", sumByCurrency("newDebtMinor"), "warn"),
      ...debtKpis(ctx, "collected", "تحصيل ديون", sumByCurrency("collectedMinor"), "good"),
      ...debtKpis(ctx, "adj", "تسويات (استردادات)", sumByCurrency("adjustmentsMinor"), "bad"),
      ...debtKpis(ctx, "closing", "مديونية آخر الفترة", periodClosing, "warn"),
    ],
    monthly: {
      columns: [
        { key: "monthLabel", label: "الشهر" },
        { key: "currency", label: "العملة" },
        { key: "openingMinor", label: "مديونية أول المدة", type: "money", currencyKey: "currency", aggregate: "none" },
        { key: "newDebtMinor", label: "ديون جديدة", type: "money", currencyKey: "currency" },
        { key: "collectedMinor", label: "تحصيل ديون", type: "money", currencyKey: "currency" },
        { key: "adjustmentsMinor", label: "تسويات", type: "money", currencyKey: "currency" },
        { key: "closingMinor", label: "مديونية آخر المدة", type: "money", currencyKey: "currency", aggregate: "none" },
      ],
      rows: monthlyRows,
      barKey: "closingMinor",
    },
    bars,
    filtersLabel: filtersLabelOf(filters, doctors),
    notes: [
      "حركات كل شهر ضمن الأيام المختارة. الافتتاح رصيد نهاية اليوم السابق لأول يوم معروض، والإقفال رصيد نهاية آخر يوم معروض.",
      "«التسويات» هنا = الاستردادات؛ قيود التسوية اليدوية على ذمم المرضى تُقرأ من دفتر اليومية.",
      "فلتر العملة في حركة المديونية يختار عملة تسوية الحساب، وقد تختلف عن عملة السند.",
      showBaseChart
        ? "(P-01) الأشرطة بدلو العملة الأساسية وحده."
        : "أُخفي الرسم لأن العملة المختارة تختلف عن العملة الأساسية.",
    ],
  };
}

/** مجموع أرصدة المرضى (الموجبة فقط) بتاريخ معيّن — داخل كل دلو على حدة. */
function balanceAsOf(patients: readonly PatientMovement[], date: string): Record<Currency, number> {
  const result = emptyCurrencyRecord();
  for (const patient of patients) {
    const balances = balancesByCurrencyAt(patient, date);
    for (const currency of CURRENCIES) {
      result[currency] += Math.max(0, balances[currency]);
    }
  }
  return result;
}

// ─── تقرير أعمار الديون (Aging) ──────────────────────────────────────────────

const AGING_BUCKETS: { key: string; label: string; min: number; max: number }[] = [
  { key: "b0", label: "حالي (٠–٣٠)", min: 0, max: 30 },
  { key: "b31", label: "٣١–٦٠", min: 31, max: 60 },
  { key: "b61", label: "٦١–٩٠", min: 61, max: 90 },
  { key: "b91", label: "٩١–١٨٠", min: 91, max: 180 },
  { key: "b181", label: "أكثر من ١٨٠", min: 181, max: Number.MAX_SAFE_INTEGER },
];

function agingReport(ctx: ReportContext): ReportResult {
  const { filters, base, doctors } = ctx;
  const asOf = filters.to;
  const rows: ReportRow[] = [];
  // (P-01/D-1) فئات العمر بكل عملة على حدة — لا يُصنَّف دلوٌ بدلوٍ آخر.
  const bucketTotalsByCurrency = new Map<Currency, number[]>();
  for (const currency of CURRENCIES) bucketTotalsByCurrency.set(currency, AGING_BUCKETS.map(() => 0));
  const totalByCurrency = emptyCurrencyRecord();

  for (const row of filteredDebtRows(ctx, asOf)) {
    if (row.balanceMinor <= 0) continue;
    const currency = row.currency;
    totalByCurrency[currency] += row.balanceMinor;
    const bucketTotals = bucketTotalsByCurrency.get(currency) ?? AGING_BUCKETS.map(() => 0);
    const bucketIndex = AGING_BUCKETS.findIndex((b) => row.ageDays >= b.min && row.ageDays <= b.max);
    if (bucketIndex >= 0) bucketTotals[bucketIndex] += row.balanceMinor;
    const cells: Record<string, number> = {};
    for (const bucket of AGING_BUCKETS) cells[bucket.key] = 0;
    if (bucketIndex >= 0) cells[AGING_BUCKETS[bucketIndex].key] = row.balanceMinor;

    const patient = row.movement;
    rows.push({
      patientId: patient.patientId,
      patientName: patient.name,
      patientNumber: patient.patientNumber,
      phone: patient.phone ?? "—",
      currency,
      specialtyLabel: patientSpecialtyLabel(patient),
      statusLabel: PATIENT_STATUS_LABEL[patient.status],
      balanceMinor: row.balanceMinor,
      ...cells,
      ageDays: row.ageDays,
      oldestDate: row.oldestDate ? formatArabicDate(row.oldestDate) : "—",
    });
  }
  // (P-01/D-1) الترتيب داخل كل عملة (الأقدم دلوًّا) — العملات بترتيب الدلاء.
  rows.sort((a, b) => {
    const currencyOrder = CURRENCIES.indexOf(a.currency as Currency) - CURRENCIES.indexOf(b.currency as Currency);
    if (currencyOrder !== 0) return currencyOrder;
    return Number(b.ageDays) - Number(a.ageDays);
  });

  const kpis: KpiItem[] = [...moneyKpis("total", "إجمالي المديونية", totalByCurrency, "warn")];
  for (let i = 0; i < AGING_BUCKETS.length; i++) {
    const byCurrency = emptyCurrencyRecord();
    for (const currency of CURRENCIES) {
      byCurrency[currency] = bucketTotalsByCurrency.get(currency)?.[i] ?? 0;
    }
    kpis.push(...moneyKpis(AGING_BUCKETS[i].key, AGING_BUCKETS[i].label, byCurrency, i >= 3 ? "bad" : i >= 2 ? "warn" : "calm"));
  }

  return {
    report: "aging",
    title: "أعمار الديون",
    subtitle: "توزيع المديونية على أعمارها — من عمر أقدم دين غير مغطّى (FIFO داخل كل عملة)",
    periodLabel: `كما في ${formatArabicDate(asOf)}`,
    from: filters.from, to: filters.to, baseCurrency: base,
    kpis,
    columns: [
      { key: "patientName", label: "المريض", type: "link", patientKey: "patientId" },
      { key: "patientNumber", label: "رقم الملف" },
      { key: "phone", label: "الهاتف" },
      { key: "currency", label: "العملة" },
      { key: "specialtyLabel", label: "التخصص" },
      { key: "statusLabel", label: "حالة المريض" },
      { key: "balanceMinor", label: "الرصيد", type: "money", currencyKey: "currency" },
      { key: "b0", label: "٠–٣٠", type: "money", currencyKey: "currency" },
      { key: "b31", label: "٣١–٦٠", type: "money", currencyKey: "currency" },
      { key: "b61", label: "٦١–٩٠", type: "money", currencyKey: "currency" },
      { key: "b91", label: "٩١–١٨٠", type: "money", currencyKey: "currency" },
      { key: "b181", label: "+١٨٠", type: "money", currencyKey: "currency" },
      { key: "ageDays", label: "أيام التأخير", type: "count" },
    ],
    rows,
    filtersLabel: filtersLabelOf(filters, doctors),
    notes: [
      "رصيد المريض كله في فترة عمر أقدم دين غير مغطّى بدلو عملته — العرف المحاسبي في أعمار الديون.",
      "(P-01) كل صفٍّ دلو عملة: المريض بعملتين يظهر صفين، لكلٍّ عمره ورصيده.",
    ],
  };
}

// ─── التقرير حسب التخصص ──────────────────────────────────────────────────────

function specialtyReport(ctx: ReportContext): ReportResult {
  const { filters, base, doctors } = ctx;
  const selected = filters.specialty;

  const money = attributeContext<string>(ctx, (line) => line.category);

  if (!selected) {
    const rows: ReportRow[] = [];
    const totalDebtByCurrency = emptyCurrencyRecord();
    const entries: [string | null, string][] = [...Object.entries(CATEGORY_LABEL), [null, "بنود بلا تخصص"]];
    const extras = specialtyExtrasOf(ctx);
    const totalNetByCurrency = emptyCurrencyRecord();
    for (const [code, label] of entries) {
      const sub = specialtyStats(ctx, code, money);
      const invoiced = extras.invoiced.get(code) ?? emptySpecialtyRecord();
      const lab = extras.lab.get(code) ?? emptySpecialtyRecord();
      const material = extras.material.get(code) ?? emptySpecialtyRecord();
      for (const currency of CURRENCIES) {
        const plansValue = sub.plansValueByCurrency[currency];
        const collected = sub.collectedByCurrency[currency];
        const debt = sub.debtByCurrency[currency];
        if (plansValue === 0 && collected === 0 && debt === 0 && invoiced[currency] === 0 && lab[currency] === 0) continue;
        totalDebtByCurrency[currency] += debt;
        const net = collected - lab[currency] - material[currency];
        totalNetByCurrency[currency] += net;
        rows.push({
          specialtyCode: code,
          specialtyLabel: label,
          currency,
          patients: sub.patients,
          activePatients: sub.activePatients,
          newPatients: sub.newPatients,
          plansValueMinor: plansValue,
          invoicedMinor: invoiced[currency],
          collectedMinor: collected,
          debtMinor: debt,
          avgDebtMinor: sub.patients ? Math.round(debt / sub.patients) : 0,
          labCostMinor: lab[currency],
          materialCostMinor: material[currency],
          netMinor: net,
          completedPlans: sub.completedPlans,
          stoppedPlans: sub.stoppedPlans,
        });
      }
    }
    // (P-01/D-1) الترتيب داخل كل عملة — لا مقارنة بين عملات.
    rows.sort((a, b) => {
      const currencyOrder = CURRENCIES.indexOf(a.currency as Currency) - CURRENCIES.indexOf(b.currency as Currency);
      if (currencyOrder !== 0) return currencyOrder;
      return Number(b.collectedMinor) - Number(a.collectedMinor);
    });

    return {
      report: "specialty",
      title: "التقرير حسب التخصص",
      subtitle: "نشاط كل تخصص وما له من تحصيل ومديونية — لكل عملة دلوها",
      periodLabel: `${formatArabicDate(filters.from)} → ${formatArabicDate(filters.to)}`,
      from: filters.from, to: filters.to, baseCurrency: base,
      kpis: [
        countKpi("specialties", "تخصصات نشطة", new Set(rows.map((row) => row.specialtyCode)).size),
        ...moneyKpis("debt", "إجمالي المتبقي على الخدمات", totalDebtByCurrency, "warn",
          "مجموع المتبقي على بنود التخصصات — كل دينٍ في تخصص بنده وحده، بلا تكرار"),
        ...moneyKpis("unattributed", "تحصيل غير منسوب لبند", money.unattributedCollected, "info",
          "دفعات سدّدت رصيدًا افتتاحيًّا أو بقيت رصيدًا دائنًا للمريض"),
        countKpi("procedures", "إجراءات منجزة", [...extras.activity.values()].reduce((sum, a) => sum + a.procedures, 0), "good"),
        ...moneyKpis("net", "صافي التخصصات بعد المختبر والمواد", totalNetByCurrency, "good",
          "التحصيل ناقص تكاليف المختبر والمواد — كل عملةٍ في دلوها"),
      ],
      columns: [
        { key: "specialtyLabel", label: "التخصص" },
        { key: "currency", label: "العملة" },
        { key: "patients", label: "المرضى", type: "count" },
        { key: "activePatients", label: "نشطون", type: "count" },
        { key: "newPatients", label: "جدد", type: "count" },
        { key: "plansValueMinor", label: "قيمة الخطط", type: "money", currencyKey: "currency" },
        { key: "invoicedMinor", label: "المفوتر", type: "money", currencyKey: "currency" },
        { key: "collectedMinor", label: "التحصيل", type: "money", currencyKey: "currency" },
        { key: "debtMinor", label: "المديونية", type: "money", currencyKey: "currency" },
        { key: "avgDebtMinor", label: "متوسط مديونية المريض", type: "money", currencyKey: "currency" },
        { key: "labCostMinor", label: "تكلفة المختبر", type: "money", currencyKey: "currency" },
        { key: "materialCostMinor", label: "تكلفة المواد", type: "money", currencyKey: "currency" },
        { key: "netMinor", label: "الصافي", type: "money", currencyKey: "currency" },
        { key: "completedPlans", label: "خطط منتهية", type: "count" },
        { key: "stoppedPlans", label: "خطط متوقفة", type: "count" },
      ],
      rows,
      sections: [activitySection(extras, entries), doctorSection(ctx, extras, null)],
      filtersLabel: filtersLabelOf(filters, doctors),
      notes: [
        "المرضى = من له بندٌ من التخصص في فواتير الفترة أو خطةٌ منه بدأت في الفترة.",
        "التحصيل والمديونية نصيب بنود التخصص وحدها (FIFO داخل كل عملة ثم بنسبة صافي البند) — مريضٌ بتقويم وعلاج عصب لا يُحسب دفعُه للعصب في التقويم.",
        "قيمة الخطط = نصيب بنود التخصص من خطط بدأت في الفترة؛ والمكتملة والمتوقفة من هذه الخطط.",
        "(P-01) التخصص بعملتين يظهر سطرين — قيمة خططه وتحصيله ومديونيته داخل كل عملة.",
        ...SPECIALTY_EXTRA_NOTES,
      ],
    };
  }

  // تخصص واحد: إحصاءاته + مرضاه (صفٌّ لكل مريض × عملة نشطة).
  const sub = specialtyStats(ctx, selected, money);
  const patientRows: ReportRow[] = [];
  const byId = movementIndex(ctx);
  for (const [patientId, remaining] of money.remainingByPatient) {
    const record = remaining.get(selected);
    const patient = byId.get(patientId);
    if (!record || !patient) continue;
    const { coveredByInvoice } = attributeCollections(attributionInputOf(patient), filters.to);
    for (const currency of CURRENCIES) {
      if (record[currency] <= 0) continue;
      // عمر الدين: أقدم فاتورةٍ فيها بندٌ من التخصص وما زال عليها متبقٍّ بهذه العملة.
      const oldest = patient.invoices
        .filter((invoice) => invoice.currency === currency && invoice.date <= filters.to
          && invoice.lines.some((line) => line.category === selected)
          && invoice.netMinor - (coveredByInvoice.get(invoice.id) ?? 0) > 0)
        .map((invoice) => invoice.date)
        .sort()[0];
      patientRows.push({
        patientId: patient.patientId,
        patientName: patient.name,
        patientNumber: patient.patientNumber,
        currency,
        statusLabel: PATIENT_STATUS_LABEL[patient.status],
        balanceMinor: record[currency],
        ageDays: oldest ? Math.max(0, Math.round((toUTC(filters.to) - toUTC(oldest)) / 86_400_000)) : 0,
      });
    }
  }
  patientRows.sort((a, b) => {
    const currencyOrder = CURRENCIES.indexOf(a.currency as Currency) - CURRENCIES.indexOf(b.currency as Currency);
    if (currencyOrder !== 0) return currencyOrder;
    return Number(b.balanceMinor) - Number(a.balanceMinor);
  });
  const avgDebtByCurrency = emptyCurrencyRecord();
  for (const currency of CURRENCIES) {
    avgDebtByCurrency[currency] = sub.patients ? Math.round(sub.debtByCurrency[currency] / sub.patients) : 0;
  }
  const extras = specialtyExtrasOf(ctx);
  const selectedActivity = extras.activity.get(selected);
  const selectedNet = emptyCurrencyRecord();
  for (const currency of CURRENCIES) {
    selectedNet[currency] = sub.collectedByCurrency[currency]
      - (extras.lab.get(selected)?.[currency] ?? 0) - (extras.material.get(selected)?.[currency] ?? 0);
  }

  return {
    report: "specialty",
    title: `تقرير تخصص ${CATEGORY_LABEL[selected] ?? selected}`,
    subtitle: `${formatArabicDate(filters.from)} → ${formatArabicDate(filters.to)}`,
    periodLabel: `${formatArabicDate(filters.from)} → ${formatArabicDate(filters.to)}`,
    from: filters.from, to: filters.to, baseCurrency: base,
    kpis: [
      countKpi("patients", "المرضى", sub.patients),
      countKpi("active", "نشطون", sub.activePatients, "good"),
      countKpi("new", "جدد بالفترة", sub.newPatients, "info"),
      ...moneyKpis("plans", "قيمة خطط العلاج", sub.plansValueByCurrency),
      ...moneyKpis("collected", "التحصيل", sub.collectedByCurrency, "good"),
      ...moneyKpis("debt", "المديونية", sub.debtByCurrency, "warn"),
      ...moneyKpis("avgDebt", "متوسط مديونية المريض", avgDebtByCurrency),
      countKpi("completed", "حالات انتهت", sub.completedPlans),
      countKpi("stopped", "حالات متوقفة", sub.stoppedPlans, "bad"),
      countKpi("procedures", "إجراءات منجزة", selectedActivity?.procedures ?? 0, "good"),
      countKpi("visits", "زيارات", selectedActivity?.visits ?? 0),
      ...moneyKpis("invoiced", "المفوتر", extras.invoiced.get(selected) ?? emptySpecialtyRecord()),
      ...moneyKpis("lab", "تكلفة المختبر", extras.lab.get(selected) ?? emptySpecialtyRecord(), "warn"),
      ...moneyKpis("material", "تكلفة المواد", extras.material.get(selected) ?? emptySpecialtyRecord(), "warn"),
      ...moneyKpis("net", "الصافي بعد المختبر والمواد", selectedNet, "good"),
    ],
    sections: [doctorSection(ctx, extras, selected)],
    notes: SPECIALTY_EXTRA_NOTES,
    columns: [
      { key: "patientName", label: "المريض", type: "link", patientKey: "patientId" },
      { key: "patientNumber", label: "رقم الملف" },
      { key: "currency", label: "العملة" },
      { key: "statusLabel", label: "الحالة" },
      { key: "balanceMinor", label: "المتبقي على خدمات التخصص", type: "money", currencyKey: "currency" },
      { key: "ageDays", label: "أيام التأخير", type: "count" },
    ],
    rows: patientRows,
    filtersLabel: filtersLabelOf(filters, doctors),
  };
}

// ─── (RPT-SPEC) النشاط والتكاليف والأطباء داخل التخصص ────────────────────────

const SPECIALTY_EXTRA_NOTES = [
  "الإجراءات = بنود الزيارات الموقّعة بتخصص خدمتها (بالكمية)، والزيارات والمرضى من الزيارات نفسها في الفترة — بنود الزيارة المفتوحة لا تُعدّ.",
  "المفوتر = نصيب بنود التخصص من صافي فواتير الفترة بعد الخصم — بعملة الفاتورة.",
  "تكلفة المختبر بعملتها كما سُجّلت (بلا تحويل) في فترة إرسال الأمر — وما لم يُرسل بعد لا يُحسب؛ ويُنسب لتخصص زيارته إن كان واحدًا وإلا لنوع العمل، وما لا يُعرف تخصصه يبقى «بلا تخصص».",
  "تكلفة المواد = نسبة مواد التخصص السارية لحظة كل تحصيل × ذلك التحصيل — كما يحلّها محرّك العمولات؛ تعديل النسبة لا يعيد تسعير ما قبله.",
  "الصافي = التحصيل − المختبر − المواد، داخل كل عملة.",
];

interface SpecialtyExtras {
  activity: Map<string | null, ReturnType<typeof activityBySpecialty> extends Map<unknown, infer V> ? V : never>;
  invoiced: Map<string | null, Record<Currency, number>>;
  lab: Map<string | null, Record<Currency, number>>;
  material: Map<string | null, Record<Currency, number>>;
  /** (تخصص × طبيب) → مفوتر وتحصيل بعملاتهما، وعدد الإجراءات. */
  byDoctor: Map<string, { invoiced: Record<Currency, number>; collected: Record<Currency, number>; procedures: number }>;
}

function specialtyExtrasOf(ctx: ReportContext): SpecialtyExtras {
  const { from, to, doctorId } = ctx.filters;
  const extra = ctx.specialty ?? { procedures: [], labCosts: [], materialTimeline: new Map() as MaterialRateTimeline };
  const activity = activityBySpecialty(extra.procedures, from, to, doctorId ?? null);
  const lab = labCostBySpecialty(extra.labCosts, from, to, doctorId ?? null);

  const invoiced = new Map<string | null, Record<Currency, number>>();
  const byDoctor: SpecialtyExtras["byDoctor"] = new Map();
  const doctorEntry = (key: string) => {
    const entry = byDoctor.get(key) ?? { invoiced: emptySpecialtyRecord(), collected: emptySpecialtyRecord(), procedures: 0 };
    byDoctor.set(key, entry);
    return entry;
  };
  for (const patient of ctx.movements) {
    for (const invoice of patient.invoices) {
      if (invoice.date < from || invoice.date > to) continue;
      for (const line of invoice.lines) {
        const record = invoiced.get(line.category) ?? emptySpecialtyRecord();
        record[invoice.currency] += line.netMinor;
        invoiced.set(line.category, record);
        doctorEntry(specialtyDoctorKey(line.category, line.doctorId)).invoiced[invoice.currency] += line.netMinor;
      }
    }
  }
  const collectedByDoctor = attributeContext<string>(ctx, (line) => specialtyDoctorKey(line.category, line.doctorId)).collected;
  for (const [key, record] of collectedByDoctor) {
    if (key === null) continue;
    const entry = doctorEntry(key);
    for (const currency of CURRENCIES) entry.collected[currency] += record[currency];
  }
  for (const [key, count] of proceduresBySpecialtyDoctor(extra.procedures, from, to)) doctorEntry(key).procedures += count;

  /* نسبة المواد السارية **لحظة كل تحصيل** (كمحرّك العمولات): تعديلها منتصف الفترة لا يعيد
     تسعير ما قبله. ويومٌ بلا لحظةٍ معروفة يُحلّ بآخره بتوقيت المركز. */
  const material = new Map<string | null, Record<Currency, number>>();
  for (const patient of ctx.movements) {
    for (const part of collectedParts(attributionInputOf(patient), from, to, (line) => line.category)) {
      if (part.unattributed || part.key === null) continue;
      const rateBp = materialRateAsOf(extra.materialTimeline, part.key, part.at ?? `${part.date}T23:59:59+03:00`) ?? 0;
      if (!rateBp) continue;
      const record = material.get(part.key) ?? emptySpecialtyRecord();
      record[part.currency] += Math.round((part.amount * rateBp) / 10_000);
      material.set(part.key, record);
    }
  }
  return { activity, invoiced, lab, material, byDoctor };
}

function activitySection(extras: SpecialtyExtras, entries: [string | null, string][]) {
  const rows: ReportRow[] = [];
  for (const [code, label] of entries) {
    const activity = extras.activity.get(code);
    if (!activity) continue;
    rows.push({ specialtyLabel: label, procedures: activity.procedures, visits: activity.visits, patients: activity.patients, doctors: activity.doctors });
  }
  rows.sort((a, b) => Number(b.procedures) - Number(a.procedures));
  return {
    title: "النشاط حسب التخصص — الإجراءات والزيارات",
    columns: [
      { key: "specialtyLabel", label: "التخصص" },
      { key: "procedures", label: "الإجراءات", type: "count" as const },
      { key: "visits", label: "الزيارات", type: "count" as const },
      { key: "patients", label: "المرضى", type: "count" as const },
      { key: "doctors", label: "الأطباء", type: "count" as const },
    ],
    rows,
  };
}

function doctorSection(ctx: ReportContext, extras: SpecialtyExtras, onlySpecialty: string | null) {
  const rows: ReportRow[] = [];
  for (const [key, entry] of extras.byDoctor) {
    const { category, doctorId } = parseSpecialtyDoctorKey(key);
    if (onlySpecialty !== null && category !== onlySpecialty) continue;
    if (ctx.filters.doctorId && doctorId !== ctx.filters.doctorId) continue;
    const label = category ? CATEGORY_LABEL[category] ?? category : "بلا تخصص";
    const doctorName = doctorId !== null ? ctx.doctors.get(doctorId) ?? `#${doctorId}` : "بلا طبيب";
    let first = true;
    for (const currency of CURRENCIES) {
      if (entry.invoiced[currency] === 0 && entry.collected[currency] === 0 && !(first && entry.procedures > 0 && currency === CURRENCIES[0])) continue;
      rows.push({
        specialtyLabel: label,
        doctorName,
        currency,
        // الإجراءات لا عملة لها: تُكتب مرةً في أول سطرٍ للطبيب داخل التخصص.
        procedures: first ? entry.procedures : 0,
        invoicedMinor: entry.invoiced[currency],
        collectedMinor: entry.collected[currency],
      });
      first = false;
    }
  }
  rows.sort((a, b) => String(a.specialtyLabel).localeCompare(String(b.specialtyLabel), "ar")
    || Number(b.collectedMinor) - Number(a.collectedMinor));
  return {
    title: onlySpecialty ? "الأطباء في هذا التخصص" : "الأطباء داخل كل تخصص",
    columns: [
      { key: "specialtyLabel", label: "التخصص" },
      { key: "doctorName", label: "الطبيب" },
      { key: "currency", label: "العملة" },
      { key: "procedures", label: "الإجراءات", type: "count" as const },
      { key: "invoicedMinor", label: "المفوتر", type: "money" as const, currencyKey: "currency" },
      { key: "collectedMinor", label: "التحصيل", type: "money" as const, currencyKey: "currency" },
    ],
    rows,
  };
}

/**
 * (Reports R4 — RPT-12…14) إحصاءات تخصصٍ من بنوده لا من «المريض لديه هذا التخصص».
 * المرضى = من له بندٌ من التخصص في فواتير الفترة أو خطةٌ منه بدأت في الفترة؛ والتحصيل
 * والمتبقي نصيب بنود التخصص وحدها؛ وقيمة الخطة نصيب بنودها من التخصص.
 */
function specialtyStats(ctx: ReportContext, code: string | null, money?: LineAttribution<string>) {
  const { filters } = ctx;
  const { from, to } = filters;
  const attribution = money ?? attributeContext<string>(ctx, (line) => line.category);
  const patients = new Set<number>();
  const plansValueByCurrency = emptyCurrencyRecord();
  let completedPlans = 0;
  let stoppedPlans = 0;

  for (const patient of ctx.movements) {
    const hasLine = patient.invoices.some((invoice) => invoice.date >= from && invoice.date <= to
      && invoice.lines.some((line) => line.category === code));
    let hasPlan = false;
    for (const plan of patient.plans) {
      if (plan.startDate < from || plan.startDate > to) continue;
      const share = plan.categoryShares.filter((item) => item.category === code).reduce((sum, item) => sum + item.minor, 0);
      if (share <= 0 && !(code !== null && plan.categories.includes(code))) continue;
      hasPlan = true;
      // (P-01/D-1) قيمة الخطة بعملة اتفاقها — ونصيب التخصص منها فقط.
      plansValueByCurrency[plan.currency] += share;
      if (plan.status === "completed") completedPlans++;
      if (plan.status === "stopped") stoppedPlans++;
    }
    if (hasLine || hasPlan) patients.add(patient.patientId);
  }
  const byId = movementIndex(ctx);
  const members = [...patients].map((id) => byId.get(id)).filter((patient): patient is PatientMovement => Boolean(patient));
  return {
    patients: members.length,
    activePatients: members.filter((patient) => patient.status === "active").length,
    newPatients: members.filter((patient) => patient.createdDate !== null && patient.createdDate >= from && patient.createdDate <= to).length,
    plansValueByCurrency,
    collectedByCurrency: attribution.collected.get(code) ?? emptyCurrencyRecord(),
    debtByCurrency: attribution.remaining.get(code) ?? emptyCurrencyRecord(),
    completedPlans,
    stoppedPlans,
  };
}

// ─── التقرير حسب الطبيب ──────────────────────────────────────────────────────

/**
 * (Reports R4 — RPT-08…11) إسناد المال لكل مفتاحٍ على مستوى البند، مرةً لكل سياق.
 * الطبيب والتخصص والخدمة كلها من البند نفسه — لا من «علاقة المريض التاريخية».
 */
interface LineAttribution<K> {
  collected: Map<K | null, Record<Currency, number>>;
  remaining: Map<K | null, Record<Currency, number>>;
  unattributedCollected: Record<Currency, number>;
  openingRemaining: number;
  /** المتبقي لكل مريض × مفتاح — لصفوف المرضى في تقرير التخصص. */
  remainingByPatient: Map<number, Map<K | null, Record<Currency, number>>>;
}

function attributeContext<K>(ctx: ReportContext, keyOf: (line: AttributionInput["invoices"][number]["lines"][number]) => K | null): LineAttribution<K> {
  const { from, to } = ctx.filters;
  const collected = new Map<K | null, Record<Currency, number>>();
  const remaining = new Map<K | null, Record<Currency, number>>();
  const remainingByPatient = new Map<number, Map<K | null, Record<Currency, number>>>();
  const unattributedCollected = emptyCurrencyRecord();
  let openingRemaining = 0;
  const merge = (target: Map<K | null, Record<Currency, number>>, source: Map<K | null, Record<Currency, number>>) => {
    for (const [key, record] of source) {
      const into = target.get(key) ?? emptyCurrencyRecord();
      for (const currency of CURRENCIES) into[currency] += record[currency];
      target.set(key, into);
    }
  };
  for (const patient of ctx.movements) {
    const totals = attributeByKey(attributionInputOf(patient), from, to, keyOf);
    merge(collected, totals.collected);
    merge(remaining, totals.remaining);
    if (totals.remaining.size > 0) remainingByPatient.set(patient.patientId, totals.remaining);
    for (const currency of CURRENCIES) unattributedCollected[currency] += totals.unattributedCollected[currency];
    openingRemaining += Math.max(0, totals.openingRemaining);
  }
  return { collected, remaining, unattributedCollected, openingRemaining, remainingByPatient };
}

function doctorReport(ctx: ReportContext): ReportResult {
  const { filters, base, doctors, commissions } = ctx;
  const { from, to } = filters;
  const rows: ReportRow[] = [];
  const engineRow = (doctorId: number, currency: Currency) =>
    ctx.commissionRows?.find((row) => row.doctorId === doctorId && row.currency === currency);
  const inSpecialty = (category: string | null) => !filters.specialty || category === filters.specialty;

  /* التحصيل والمتبقي من البنود (قاعدة FIFO لمحرك العمولات) — ما ليس في التخصص المختار
     يُسند إلى مفتاحٍ مهمل فلا يدخل صفَّ أي طبيب. */
  const OUTSIDE = -1;
  const money = attributeContext<number>(ctx, (line) => (inSpecialty(line.category) ? line.doctorId : OUTSIDE));

  // مرضى الطبيب في الفترة: من عمل لهم (بند في فاتورة الفترة) أو زاروه (زيارة الفترة) — RPT-08.
  const patientsOf = new Map<number, Set<number>>();
  const workOf = new Map<number, Record<Currency, number>>();
  const proceduresOf = new Map<number, number>();
  const touch = (doctorId: number, patientId: number) => {
    const set = patientsOf.get(doctorId) ?? new Set<number>();
    set.add(patientId);
    patientsOf.set(doctorId, set);
  };
  const createdById = new Map(ctx.movements.map((patient) => [patient.patientId, patient.createdDate]));
  for (const patient of ctx.movements) {
    for (const invoice of patient.invoices) {
      if (invoice.date < from || invoice.date > to) continue;
      for (const line of invoice.lines) {
        if (line.doctorId === null || !inSpecialty(line.category)) continue;
        touch(line.doctorId, patient.patientId);
        const work = workOf.get(line.doctorId) ?? emptyCurrencyRecord();
        work[invoice.currency] += line.netMinor; // RPT-11: نصيب بنده من الصافي لا الفاتورة كاملة
        workOf.set(line.doctorId, work);
        proceduresOf.set(line.doctorId, (proceduresOf.get(line.doctorId) ?? 0) + line.quantity);
      }
    }
  }
  if (!filters.specialty) {
    for (const visit of ctx.visits) {
      if (visit.date < from || visit.date > to || visit.doctorId === null || visit.patientId === null) continue;
      if (!createdById.has(visit.patientId)) continue; // خارج فلتر حالة المريض
      touch(visit.doctorId, visit.patientId);
    }
  }

  for (const [doctorId, doctorName] of doctors) {
    if (filters.doctorId && doctorId !== filters.doctorId) continue;
    const patients = patientsOf.get(doctorId) ?? new Set<number>();
    const newPatients = [...patients].filter((id) => {
      const created = createdById.get(id);
      return created !== null && created !== undefined && created >= from && created <= to;
    }).length;
    const procedures = proceduresOf.get(doctorId) ?? 0;
    const work = workOf.get(doctorId) ?? emptyCurrencyRecord();
    const collected = money.collected.get(doctorId) ?? emptyCurrencyRecord();
    const debt = money.remaining.get(doctorId) ?? emptyCurrencyRecord();
    if (patients.size === 0 && procedures === 0 && CURRENCIES.every((currency) => collected[currency] === 0 && debt[currency] === 0)) continue;

    // صفٌّ لكل (طبيب × عملة نشطة) — والمستحق من محرّك العمولات داخل العملة نفسها.
    let wrote = false;
    for (const currency of CURRENCIES) {
      const fromEngine = engineRow(doctorId, currency);
      if (work[currency] === 0 && collected[currency] === 0 && debt[currency] === 0 && !fromEngine) continue;
      wrote = true;
      rows.push({
        doctorId,
        doctorName,
        currency,
        patients: patients.size,
        newPatients,
        procedures,
        workMinor: work[currency],
        collectedMinor: collected[currency],
        debtMinor: debt[currency],
        commissionPercent: fromEngine?.commissionPercent ?? commissions.get(doctorId) ?? 0,
        duesMinor: fromEngine?.netEarnedMinor ?? 0,
      });
    }
    if (!wrote) {
      rows.push({
        doctorId, doctorName, currency: base, patients: patients.size, newPatients, procedures,
        workMinor: 0, collectedMinor: 0, debtMinor: 0,
        commissionPercent: commissions.get(doctorId) ?? 0, duesMinor: 0,
      });
    }
  }

  // ما لا طبيب له (بندٌ بلا طبيب) يظهر صفًّا صريحًا لحفظ مجموع التسويات بعملة الحساب.
  if (!filters.doctorId) {
    const orphanCollected = money.collected.get(null) ?? emptyCurrencyRecord();
    const orphanDebt = money.remaining.get(null) ?? emptyCurrencyRecord();
    for (const currency of CURRENCIES) {
      if (orphanCollected[currency] === 0 && orphanDebt[currency] === 0) continue;
      rows.push({
        doctorId: null, doctorName: "بنود بلا طبيب محدد", currency,
        patients: null, newPatients: null, procedures: null,
        workMinor: 0, collectedMinor: orphanCollected[currency], debtMinor: orphanDebt[currency],
        commissionPercent: null, duesMinor: 0,
      });
    }
  }

  // (P-01/D-1) الترتيب داخل كل عملة — العملات بترتيب الدلاء.
  rows.sort((a, b) => {
    const currencyOrder = CURRENCIES.indexOf(a.currency as Currency) - CURRENCIES.indexOf(b.currency as Currency);
    if (currencyOrder !== 0) return currencyOrder;
    if (a.doctorId === null) return 1;
    if (b.doctorId === null) return -1;
    return Number(b.workMinor) - Number(a.workMinor);
  });

  const sumColumn = (key: string): Record<Currency, number> => {
    // نجمع داخل الدلو: كل صفٍّ يحمل عملته.
    const result = emptyCurrencyRecord();
    for (const row of rows) result[row.currency as Currency] += Number(row[key] ?? 0);
    return result;
  };

  return {
    report: "doctor",
    title: "التقرير حسب الطبيب",
    subtitle: "إنتاجية كل طبيب من بنوده، وما حُصّل من أعماله وما بقي عليها — لكل عملة دلوها",
    periodLabel: `${formatArabicDate(from)} → ${formatArabicDate(to)}`,
    from, to, baseCurrency: base,
    kpis: [
      countKpi("doctors", "أطباء نشطون", new Set(rows.filter((row) => row.doctorId !== null).map((row) => row.doctorId)).size),
      ...moneyKpis("work", "قيمة الأعمال", sumColumn("workMinor")),
      ...moneyKpis("collected", "المحصّل من الأعمال", sumColumn("collectedMinor"), "good"),
      ...moneyKpis("unattributed", "تحصيل غير منسوب لبند", money.unattributedCollected, "info",
        "دفعات سدّدت رصيدًا افتتاحيًّا أو بقيت رصيدًا دائنًا للمريض — لا طبيب لها"),
      ...moneyKpis("dues", "مستحقات الأطباء (عمولات)", sumColumn("duesMinor"), "info",
        "من محرّك العمولات: التحصيل الفعلي بعد خصم المختبر، بالنسبة السارية وقت التحصيل"),
    ],
    columns: [
      { key: "doctorName", label: "الطبيب" },
      { key: "currency", label: "العملة" },
      { key: "patients", label: "مرضاه في الفترة", type: "count" },
      { key: "newPatients", label: "جدد", type: "count" },
      { key: "procedures", label: "إجراءاته", type: "count" },
      { key: "workMinor", label: "قيمة أعماله", type: "money", currencyKey: "currency" },
      { key: "collectedMinor", label: "المحصّل من أعماله", type: "money", currencyKey: "currency" },
      { key: "debtMinor", label: "المتبقي على أعماله", type: "money", currencyKey: "currency" },
      { key: "commissionPercent", label: "نسبة العمولة", type: "percent" },
      { key: "duesMinor", label: "مستحق الطبيب", type: "money", currencyKey: "currency" },
    ],
    rows,
    filtersLabel: filtersLabelOf(filters, doctors),
    notes: [
      "مرضاه = من عمل لهم بندًا في فواتير الفترة أو زاروه في الفترة — لا علاقةٌ تاريخية سابقة.",
      "قيمة أعماله = نصيب بنوده من صافي الفاتورة بعد الخصم؛ فاتورة بطبيبين تُقسم على بنود كلٍّ منهما.",
      "المحصّل والمتبقي يُسندان إلى البنود بقاعدة محرّك العمولات: FIFO داخل كل عملة، والرصيد الافتتاحي أولًا، ثم يُقسم على البنود بنسبة صافيها.",
      "المحصّل من الأعمال والتحصيل غير المنسوب مقاسان بعملة تسوية الحساب؛ تقرير التحصيل يعرض مبالغ السندات بعملتها الأصلية، وقد تختلف القيم عند اختلاف العملتين.",
    ],
  };
}

// ─── تقرير التحصيل ──────────────────────────────────────────────────────────

/** Pure report projection; exported so its real rows/KPIs can be tested without a database. */
export function collectionsReport(ctx: ReportContext, caller = "collections"): ReportResult {
  const { filters, base, doctors } = ctx;
  const { from, to } = filters;
  const nativeByCurrency = emptyCurrencyRecord();
  const refundsByCurrency = emptyCurrencyRecord();
  const nativeCurrencies = new Set<Currency>();
  const refundCurrencies = new Set<Currency>();
  const orderedReceipts: { row: ReportRow; sourceAt: string; id: number }[] = [];

  for (const patient of ctx.movements) {
    if (filters.specialty && !patientHasSpecialty(patient, filters.specialty)) continue;
    if (filters.doctorId && !patientHasDoctor(patient, filters.doctorId)) continue;

    for (const payment of patient.payments) {
      if (payment.date < from || payment.date > to) continue;
      if (filters.currency !== "all" && payment.currency !== filters.currency) continue;
      if (filters.method && payment.method !== filters.method) continue;
      if (filters.receivedBy && payment.createdBy !== filters.receivedBy) continue;

      const nativeMinor = payment.kind === "refund" ? -payment.amountMinor : payment.amountMinor;
      nativeByCurrency[payment.currency] += nativeMinor;
      nativeCurrencies.add(payment.currency);
      if (payment.kind === "refund") {
        refundsByCurrency[payment.currency] += payment.amountMinor;
        refundCurrencies.add(payment.currency);
      }

      // loadMovements already resolved and validated the linked target (including
      // cancelled invoices). A fallback account bucket is not evidence of an
      // agreement: never borrow a patient's current plan or invent an allocation.
      const targetLabel = payment.invoiceId != null ? `فاتورة #${payment.invoiceId}`
        : payment.planId != null ? `اتفاق #${payment.planId}`
          : payment.openingCurrency ? `رصيد افتتاحي (${payment.openingCurrency})`
            : "غير محدد في السند";
      const hasRecordedTarget = payment.invoiceId != null || payment.planId != null || payment.openingCurrency != null;
      const crossCurrency = hasRecordedTarget && payment.settlementCurrency !== payment.currency;

      const row: ReportRow = {
        receiptId: payment.id,
        date: formatArabicDate(payment.date),
        patientId: patient.patientId,
        patientName: patient.name,
        patientNumber: patient.patientNumber,
        // The stored refund kind also covers accounting reversals of wrong receipts.
        kindLabel: payment.kind === "refund" ? "استرداد / عكس" : "قبض",
        currency: payment.currency,
        nativeMinor,
        // Legacy payload compatibility only. Not an available report column:
        // every rendered/exported refund uses signed nativeMinor instead.
        amountText: formatMoney(payment.amountMinor, payment.currency),
        targetLabel,
        // This is the canonical recorded settlement, not a new FX calculation.
        // Unknown targets and same-currency receipts do not acquire YER figures.
        settlementText: crossCurrency ? formatMoney(signedSettlement(payment), payment.settlementCurrency) : "—",
        methodLabel: PAYMENT_METHOD_LABEL[payment.method] ?? payment.method,
        receiver: payment.createdBy ?? "—",
        note: payment.note ?? "",
      };
      orderedReceipts.push({ row, sourceAt: payment.at ?? payment.date, id: payment.id });
    }
  }
  // Source instants are normalized ISO UTC by the movement loader. Keep the
  // internal sort facts out of the public rows and use receipt ID for exact ties.
  const rows = orderedReceipts.sort((a, b) =>
    a.sourceAt === b.sourceAt ? b.id - a.id : a.sourceAt < b.sourceAt ? 1 : -1,
  ).map(({ row }) => row);

  const visibleCurrencies = CURRENCIES.filter((currency) => nativeCurrencies.has(currency)
    || filters.currency === currency || (rows.length === 0 && filters.currency === "all"));
  const kpis: KpiItem[] = [
    ...visibleCurrencies.map((currency) => moneyKpi(`cur-${currency}`, `صافي التحصيل (${currency})`,
      nativeByCurrency[currency], currency, "good",
      "مبالغ السندات المعروضة بعملتها الأصلية بعد الاستردادات والعكس؛ تشمل النقد والتحويل")),
    ...CURRENCIES.filter((currency) => refundCurrencies.has(currency)).map((currency) =>
      moneyKpi(`refunds-${currency}`, `استردادات (${currency})`, refundsByCurrency[currency], currency, "bad",
        "الاستردادات والعكس بعملة السند الأصلية؛ مخصومة بالفعل من صافي التحصيل")),
  ];

  return {
    report: caller === "debt" ? "debt" : "collections",
    title: caller === "debt" ? "تحصيل المديونيات خلال الفترة" : "تقرير التحصيل",
    subtitle: "التحصيل بعملة كل سند؛ وتظهر التسوية المسجّلة فقط عندما تختلف عملة الهدف المرتبط",
    periodLabel: `${formatArabicDate(from)} → ${formatArabicDate(to)}`,
    from, to, baseCurrency: base,
    kpis,
    columns: [
      { key: "date", label: "التاريخ" },
      { key: "patientName", label: "المريض", type: "link", patientKey: "patientId" },
      { key: "patientNumber", label: "رقم الملف" },
      { key: "kindLabel", label: "النوع" },
      { key: "nativeMinor", label: "مبلغ السند", type: "money", currencyKey: "currency", stackCurrencyTotals: true },
      { key: "targetLabel", label: "مرجع السند" },
      { key: "settlementText", label: "التسوية بعملة أخرى" },
      { key: "methodLabel", label: "طريقة الدفع" },
      { key: "receiver", label: "المستلِم" },
      { key: "note", label: "ملاحظة" },
    ],
    rows,
    filtersLabel: filtersLabelOf(filters, doctors),
    notes: [
      "فلتر العملة يختار عملة السند الأصلية؛ جميع إجماليات التحصيل والاستردادات تخص السندات المعروضة وطريقة الدفع والمستلِم المختارين.",
      "فلتر الطبيب أو التخصص يختار مجموعة مرضى وفق ارتباطاتهم المسجّلة، ثم يعرض حركاتهم خلال الفترة؛ ولا ينسب كل سند إلى الطبيب أو التخصص المختار.",
      "التسوية بعملة مختلفة تظهر فقط لسند مرتبط بفاتورة أو اتفاق أو رصيد افتتاحي؛ وتستخدم قيمة التسوية المسجّلة، لا سعر صرف اليوم. لا تُجمع مع مبلغ السند أو بين العملات.",
      "«غير محدد في السند» تعني عدم وجود هدف صريح؛ لا تُستنتج عملة الاتفاق من خطة المريض الحالية، ولا تُخصّص الدفعة لدين بافتراض FIFO.",
      "الاسترداد والعكس يظهران بالسالب ويُخصمان من صافي العملة نفسها. السندات تعرض الحركات المسجّلة، ولا تُثبت وحدها أن نقدًا دخل الدرج أو خرج منه.",
    ],
  };
}


// ─── تقارير الخدمات والإجراءات ──────────────────────────────────────────────

function servicesReport(ctx: ReportContext): ReportResult {
  const { filters, base, doctors } = ctx;
  /* (تقارير R1) من بنود الفاتورة نفسها: العدد = مجموع الكميات، والقيمة = نصيب البند
     من صافي الفاتورة. كانت تُقسم الفاتورة على «أوصافها المختلفة» فيضيع بندٌ متكرر
     وتُوزَّع القيمة بالتساوي. والطبيب والتخصص والخدمة بفلاتر البند نفسه. */
  const totals = new Map<string, {
    name: string; currency: Currency; count: number; totalMinor: number; patients: Set<number>;
  }>();

  for (const patient of ctx.movements) {
    for (const invoice of patient.invoices) {
      if (invoice.date < filters.from || invoice.date > filters.to) continue;
      for (const line of invoice.lines) {
        if (filters.doctorId && line.doctorId !== filters.doctorId) continue;
        if (filters.specialty && line.category !== filters.specialty) continue;
        if (filters.serviceId && line.serviceId !== filters.serviceId) continue;
        const key = `${line.serviceId ?? `d:${line.description}`}::${invoice.currency}`;
        const entry = totals.get(key) ?? {
          name: line.description, currency: invoice.currency, count: 0, totalMinor: 0, patients: new Set<number>(),
        };
        entry.count += line.quantity;
        entry.totalMinor += line.netMinor;
        entry.patients.add(patient.patientId);
        totals.set(key, entry);
      }
    }
  }

  const rows: ReportRow[] = [...totals.values()]
    .map((entry) => ({
      serviceName: entry.name,
      currency: entry.currency,
      count: entry.count,
      patients: entry.patients.size,
      totalMinor: entry.totalMinor,
    }))
    // (P-01/D-1) الترتيب داخل العملة — العملات بترتيب الدلاء، لا مقارنة بينها.
    .sort((a, b) => {
      const currencyOrder = CURRENCIES.indexOf(a.currency as Currency) - CURRENCIES.indexOf(b.currency as Currency);
      if (currencyOrder !== 0) return currencyOrder;
      return Number(b.totalMinor) - Number(a.totalMinor);
    });

  const valueByCurrency = emptyCurrencyRecord();
  for (const row of rows) valueByCurrency[row.currency as Currency] += Number(row.totalMinor);

  return {
    report: "services",
    title: "تقارير الخدمات والإجراءات",
    subtitle: "ما أُنجز فعلًا من خدمات خلال الفترة وقيمته — لكل عملة دلوها",
    periodLabel: `${formatArabicDate(filters.from)} → ${formatArabicDate(filters.to)}`,
    from: filters.from, to: filters.to, baseCurrency: base,
    kpis: [
      countKpi("services", "خدمات منجزة", rows.reduce((s, r) => s + Number(r.count), 0)),
      ...moneyKpis("value", "قيمة الخدمات", valueByCurrency),
    ],
    columns: [
      { key: "serviceName", label: "الخدمة" },
      { key: "currency", label: "العملة" },
      { key: "count", label: "العدد", type: "count" },
      { key: "patients", label: "المرضى", type: "count" },
      { key: "totalMinor", label: "القيمة", type: "money", currencyKey: "currency" },
    ],
    rows,
    filtersLabel: filtersLabelOf(filters, doctors),
    notes: [
      "العدد مجموع كميات البنود، والقيمة نصيب البند من صافي فاتورته بعد الخصم.",
      "الخدمة نفسها بعملتين سطران بعملتيهما — لا يُجمع ولا يُرتَّب عبر العملات.",
    ],
  };
}

// ─── سجل الزيارات (تقارير R1) ──────────────────────────────────────────────

const VISIT_STATUS_LABEL: Record<string, string> = {
  waiting: "في الانتظار", called: "نودي", in_chair: "على الكرسي", done: "منتهية",
};

function clinicTime(iso: string | null): string {
  if (!iso) return "—";
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: CLINIC_TIME_ZONE, hour: "2-digit", minute: "2-digit", hour12: false,
  }).format(new Date(iso));
}

function minutesBetween(from: string | null, to: string | null): number | null {
  if (!from || !to) return null;
  const minutes = Math.round((Date.parse(to) - Date.parse(from)) / 60_000);
  return minutes >= 0 ? minutes : null;
}

function moneyRecordText(record: Record<Currency, number>): string {
  const parts = CURRENCIES.filter((currency) => record[currency] !== 0)
    .map((currency) => formatMoney(record[currency], currency));
  return parts.length > 0 ? parts.join(" · ") : "—";
}

/**
 * (تقارير R1 — RPT-03) «من زار المركز»: كل زيارةٍ من سجل الزيارات نفسه، بفاتورةٍ أو
 * بدونها — بأوقات الوصول والنداء والجلوس والانتهاء، ومدة الانتظار والجلسة، والطبيب،
 * وهل فُوترت وحُصّلت. يعمل ليومٍ أو أسبوعٍ أو شهرٍ أو فترةٍ مخصّصة.
 */
function visitsReport(ctx: ReportContext): ReportResult {
  const { filters, base, doctors } = ctx;
  const visits = visitsInRange(ctx, filters.from, filters.to);
  const invoiceById = invoiceIndex(ctx);
  const byPatient = movementIndex(ctx);
  const rows: ReportRow[] = [];
  let waitTotal = 0; let waitCount = 0;
  let sessionTotal = 0; let sessionCount = 0;
  let invoiced = 0; let completed = 0; let firstVisits = 0;

  for (const visit of visits) {
    const invoice = visit.invoiceId !== null ? invoiceById.get(visit.invoiceId) : undefined;
    const patient = visit.patientId !== null ? byPatient.get(visit.patientId) : undefined;
    const waitMinutes = minutesBetween(visit.arrivedAt, visit.seatedAt);
    const sessionMinutes = minutesBetween(visit.seatedAt, visit.finishedAt);
    if (waitMinutes !== null) { waitTotal += waitMinutes; waitCount++; }
    if (sessionMinutes !== null) { sessionTotal += sessionMinutes; sessionCount++; }
    if (invoice) invoiced++;
    if (visit.status === "done") completed++;
    if (visit.firstVisit) firstVisits++;

    let collection = "—";
    if (invoice && patient) {
      const paid = patient.payments
        .filter((payment) => payment.invoiceId === invoice.id && payment.settlementCurrency === invoice.currency)
        .reduce((sum, payment) => sum + (payment.kind === "refund" ? -payment.settlementMinor : payment.settlementMinor), 0);
      collection = invoice.netMinor === 0 ? "بلا قيمة"
        : paid >= invoice.netMinor ? "مسدَّدة"
          : paid > 0 ? `جزئي (${formatMoney(paid, invoice.currency)})` : "غير محصّلة";
    }
    const work = visitReportWork(visit, invoice);
    const categories = [...new Set(work.map((line) => line.category).filter(Boolean))] as string[];

    rows.push({
      patientId: visit.patientId,
      visitDate: formatArabicDate(visit.date),
      arrivedTime: clinicTime(visit.arrivedAt),
      patientNumber: visit.patientNumber ?? "—",
      patientName: visit.patientName,
      phone: visit.phone ?? "—",
      kind: visit.firstVisit ? "مراجع جديد" : visit.patientId === null ? "بلا ملف" : "مراجع سابق",
      doctorName: visit.doctorId ? (doctors.get(visit.doctorId) ?? "—") : "—",
      specialtyLabel: categories.length ? categories.map((c) => CATEGORY_LABEL[c] ?? c).join("، ") : "—",
      appointment: visit.appointmentId ? "بموعد" : "بدون موعد",
      calledTime: clinicTime(visit.calledAt),
      seatedTime: clinicTime(visit.seatedAt),
      finishedTime: clinicTime(visit.finishedAt),
      waitMinutes: waitMinutes ?? "—",
      sessionMinutes: sessionMinutes ?? "—",
      statusLabel: VISIT_STATUS_LABEL[visit.status] ?? visit.status,
      services: work.length ? work.map((line) => line.description).join("، ") : "—",
      invoiceText: invoice ? formatMoney(invoice.netMinor, invoice.currency) : UNVERIFIED_VISIT_INVOICE_LABEL,
      workSource: VISIT_SOURCE_SUMMARY[ctx.visitSources?.get(visit.id)?.summary ?? "unresolved"],
      collection,
    });
  }

  return {
    report: "visits",
    title: "سجل الزيارات",
    subtitle: "كل زيارةٍ للمركز من سجل الزيارات نفسه — بفاتورةٍ أو بدونها",
    periodLabel: filters.from === filters.to
      ? formatArabicDate(filters.from)
      : `${formatArabicDate(filters.from)} → ${formatArabicDate(filters.to)}`,
    from: filters.from, to: filters.to, baseCurrency: base,
    kpis: [
      countKpi("visits", "الزيارات", visits.length),
      countKpi("visitedPatients", "المرضى المراجعون", new Set(visits.map((visit) => visit.patientId ?? -visit.id)).size),
      countKpi("firstVisits", "مراجعون جدد", firstVisits, "good"),
      countKpi("completed", "زيارات منتهية", completed),
      countKpi("invoiced", "زيارات بفاتورة مباشرة", invoiced),
      countKpi("notInvoiced", "زيارات دون فاتورة مباشرة مثبتة", visits.length - invoiced, visits.length - invoiced > 0 ? "warn" : "calm"),
      { key: "avgWait", label: "متوسط الانتظار (دقيقة)", text: waitCount ? String(Math.round(waitTotal / waitCount)) : "—" },
      { key: "avgSession", label: "متوسط الجلسة (دقيقة)", text: sessionCount ? String(Math.round(sessionTotal / sessionCount)) : "—" },
    ],
    columns: [
      { key: "visitDate", label: "التاريخ" },
      { key: "arrivedTime", label: "الوصول" },
      { key: "patientNumber", label: "رقم الملف" },
      { key: "patientName", label: "المريض", type: "link", patientKey: "patientId" },
      { key: "phone", label: "الهاتف" },
      { key: "kind", label: "جديد/سابق" },
      { key: "doctorName", label: "الطبيب" },
      { key: "specialtyLabel", label: "التخصص" },
      { key: "appointment", label: "الموعد" },
      { key: "calledTime", label: "النداء" },
      { key: "seatedTime", label: "الجلوس" },
      { key: "finishedTime", label: "الانتهاء" },
      { key: "waitMinutes", label: "الانتظار (د)" },
      { key: "sessionMinutes", label: "الجلسة (د)" },
      { key: "statusLabel", label: "الحالة" },
      { key: "services", label: "الخدمات" },
      { key: "workSource", label: "مصادر العمل — تحقق حالي" },
      { key: "invoiceText", label: "الفاتورة" },
      { key: "collection", label: "التحصيل" },
    ],
    rows,
    filtersLabel: filtersLabelOf(filters, doctors),
    notes: [
      "الطبيب طبيب الزيارة نفسها؛ و«مراجع جديد» أول زيارةٍ مسجّلة للمريض في السجل كله.",
      "الخدمات من إجراءات الزيارة المسجلة؛ عند غيابها تُعرض بنود الفاتورة المباشرة إن وجدت.",
      "مصادر العمل تحقق حالي للروابط المسجلة، لا حالة السداد ولا رصيدًا موزعًا على الزيارة. التفاصيل في صفحة الزيارة؛ المصادر غير المحسومة تبقى للمراجعة.",
      "غياب فاتورة مباشرة لا يثبت دينًا أو مجانية أو تغطية باتفاق سابق؛ يلزم التحقق من المصدر المالي للعمل.",
      "التحصيل: ما سُدّد من فاتورة الزيارة المباشرة بعملتها، وليس حالة سداد تغطية سابقة.",
    ],
  };
}

// ─── تقارير المرضى ──────────────────────────────────────────────────────────

/**
 * (تقارير R1 — RPT-01) المرضى الجدد: **كل** مريضٍ سُجّل في الفترة (patients.created_at)
 * — دفع أو لم يدفع، فُوتر أو لم يُفوتر. كان المريض بلا فاتورةٍ ولا دفعة يُسقَط.
 * والأعمدة المالية معلومةٌ إضافية بعملاتها، لا شرطٌ للظهور.
 */
function doctorCommissionStatementReport(ctx: ReportContext): ReportResult {
  const { filters, base, doctors } = ctx;
  const source = ctx.commissionRows ?? [];
  const filtered = filters.doctorId
    ? source.filter((row) => row.doctorId === filters.doctorId)
    : source;

  const accrued = emptyCurrencyRecord();
  const earned = emptyCurrencyRecord();
  const paid = emptyCurrencyRecord();
  const due = emptyCurrencyRecord();
  const rows: ReportRow[] = [];

  for (const row of filtered) {
    accrued[row.currency] += row.accruedMinor;
    earned[row.currency] += row.earnedMinor;
    paid[row.currency] += row.paidMinor;
    due[row.currency] += row.dueMinor;
    rows.push({
      doctorId: row.doctorId,
      doctorName: row.doctorName,
      currency: row.currency,
      commissionPercent: row.commissionPercent,
      accruedMinor: row.accruedMinor,
      earnedMinor: row.earnedMinor,
      paidMinor: row.paidMinor,
      dueMinor: row.dueMinor,
      statusLabel: row.dueMinor > 0 ? "مستحق للصرف" : row.dueMinor < 0 ? "مصروف بزيادة" : "مسدّد",
    });
  }

  rows.sort((a, b) =>
    String(a.doctorName).localeCompare(String(b.doctorName), "ar")
    || String(a.currency).localeCompare(String(b.currency)));

  return {
    report: "doctor-commission",
    title: filters.doctorId ? "كشف عمولة الطبيب" : "كشف عمولات الأطباء",
    subtitle: "من محرك العمولات الكانوني: التحصيل الفعلي، التكلفة، المصروف، وصافي المستحق — دون صيغة حساب موازية",
    periodLabel: `${formatArabicDate(filters.from)} → ${formatArabicDate(filters.to)}`,
    from: filters.from,
    to: filters.to,
    baseCurrency: base,
    kpis: [
      ...moneyKpis("accrued", "العمولة على المفوتر", accrued, undefined,
        "نسبة الطبيب من قيمة أعماله المفوترة — قبل التحصيل"),
      ...moneyKpis("earned", "العمولة المكتسبة", earned, "good"),
      ...moneyKpis("paid", "المصروف للأطباء", paid, "info"),
      ...moneyKpis("due", "صافي المستحق", due, "warn"),
      countKpi("doctors", "الأطباء", new Set(filtered.map((row) => row.doctorId)).size),
    ],
    columns: [
      { key: "doctorName", label: "الطبيب" },
      { key: "currency", label: "العملة" },
      { key: "commissionPercent", label: "النسبة %", type: "percent" },
      { key: "accruedMinor", label: "العمولة على المفوتر", type: "money", currencyKey: "currency" },
      { key: "earnedMinor", label: "العمولة المكتسبة", type: "money", currencyKey: "currency" },
      { key: "paidMinor", label: "المصروف", type: "money", currencyKey: "currency" },
      { key: "dueMinor", label: "الصافي المستحق", type: "money", currencyKey: "currency" },
      { key: "statusLabel", label: "الحالة" },
    ],
    rows,
    filtersLabel: filtersLabelOf(filters, doctors),
    notes: [
      "المبالغ لا تُجمع بين العملات؛ كل عملة دفتر مستقل.",
      "المصدر هو commissionReport نفسه المستخدم في شاشة المالية، لذلك لا توجد معادلة عمولة ثانية داخل مركز التقارير.",
      "القيمة السالبة في صافي المستحق تعني أن الطبيب صُرف له أكثر من المستحق وتبقى كمديونية عليه ولا تُصفّر.",
    ],
    actions: [
      { label: "إدارة عمولات الأطباء", href: "/finance/commissions" },
    ],
  };
}

// ─── (LEGACY-AUDIT) سندات مدفوعات ما قبل النظام داخل الورديات ─────────────────

/** نصّ ملاحظة سند يدلّ على تسوية مالٍ دُفع قبل النظام. */
export const PRE_SYSTEM_NOTE_PATTERN =
  "(قبل[[:space:]]*(ال)?نظام|(ال)?نظام[[:space:]]*(ال)?قديم|تسوية|مدفوعات[[:space:]]*سابق|دفع(ة|ات)?[[:space:]]*سابق|رصيد[[:space:]]*سابق)";

/**
 * كشفٌ **للقراءة فقط**: عند نقل ملفات المرضى من النظام القديم سُجّل لكلٍّ منهم رصيدٌ افتتاحيٌّ
 * بكامل قيمة العلاج، ثم **سند قبض** بما دفعه قبل النظام — من شاشة القبض وداخل وردية مفتوحة.
 * رصيد المريض صحيح بذلك، لكن الوردية تعدّ هذا المال نقدًا دخل الصندوق يومها وهو لم يدخل:
 * فيتضخّم تحصيل اليوم وإقفال الوردية وتقرير التحصيل.
 *
 * يُعلَّم السند إن:
 * 1. ملاحظته تقول ذلك («قبل النظام»، «تسوية»، «دفعات سابقة»…)؛ أو
 * 2. سُجّل في يوم العيادة نفسه الذي ضُبط فيه رصيدٌ افتتاحيٌّ للمريض بالعملة نفسها، وهو دفعةٌ
 *    على الحساب (لا فاتورة ولا خطة) — نمط الإدخال عند نقل الملف.
 * لا يُعدَّل شيء: القرار في طريقة التصحيح للمالك. كل الفترات، وبعملة كل سند.
 */
async function preSystemReceiptsReport(ctx: DbReportContext): Promise<ReportResult> {
  const { filters, base, doctors } = ctx;
  const { rows } = await ctx.q.query<{
    payment_id: number; patient_id: number; full_name: string; patient_number: string;
    receipt_number: string; clinic_date: string; shift_id: number; shift_opened: string;
    method: string; currency: string; gross_minor: string; refunded_minor: string; net_minor: string;
    created_at: Date; note: string | null;
    by_note: boolean; by_opening: boolean; created_by: string | null;
  }>(
    `WITH refund_totals AS (
       SELECT reversal_of_id, currency, SUM(amount_minor)::bigint AS refunded_minor
         FROM payments
        WHERE kind = 'refund' AND reversal_of_id IS NOT NULL
        GROUP BY reversal_of_id, currency
     ), candidates AS (
       SELECT y.id, y.patient_id, y.receipt_number, y.shift_id, y.method, y.currency, y.note, y.created_by,
              y.created_at, y.amount_minor,
              (y.created_at AT TIME ZONE $1)::date AS clinic_day,
              COALESCE(y.note, '') ~* $2 AS by_note,
              (y.invoice_id IS NULL AND y.plan_id IS NULL AND EXISTS (
                 SELECT 1 FROM patient_opening_balance_history h
                  WHERE h.patient_id = y.patient_id AND h.action = 'set'
                    AND COALESCE(h.currency, 'YER') = y.currency
                    AND (h.created_at AT TIME ZONE $1)::date = (y.created_at AT TIME ZONE $1)::date
               )) AS by_opening
         FROM payments y
        WHERE y.kind = 'payment'
     )
     SELECT c.id AS payment_id, p.id AS patient_id, p.full_name, p.patient_number, c.receipt_number,
            c.clinic_day::text AS clinic_date, c.shift_id,
            (s.opened_at AT TIME ZONE $1)::date::text AS shift_opened,
            c.method, c.currency, c.created_by, c.created_at, c.amount_minor::text AS gross_minor,
            COALESCE(rt.refunded_minor, 0)::text AS refunded_minor,
            (c.amount_minor - COALESCE(rt.refunded_minor, 0))::text AS net_minor,
            c.note, c.by_note, c.by_opening
       FROM candidates c
       JOIN patients p ON p.id = c.patient_id
       JOIN cashier_shifts s ON s.id = c.shift_id
       LEFT JOIN refund_totals rt ON rt.reversal_of_id = c.id AND rt.currency = c.currency
      WHERE c.by_note OR c.by_opening
      ORDER BY c.created_at, c.id`,
    [CLINIC_TIME_ZONE, PRE_SYSTEM_NOTE_PATTERN],
  );

  const { rows: openingRows } = await ctx.q.query<{
    patient_id: number; full_name: string; patient_number: string; currency: string;
    amount_minor: string; as_of_date: string; created_at: Date; created_by: string | null; note: string | null;
  }>(
    `SELECT o.patient_id, p.full_name, p.patient_number, o.currency, o.amount_minor::text,
            o.as_of_date::text, o.created_at, o.created_by, o.note
       FROM patient_opening_balances o JOIN patients p ON p.id = o.patient_id
      WHERE ($1::int IS NULL OR o.patient_id = $1)
        AND ($2::text = 'all' OR o.currency = $2)
      ORDER BY p.full_name, o.currency`,
    [filters.patientId, filters.currency],
  );
  const { rows: openingHistoryRows } = await ctx.q.query<{
    patient_id: number; full_name: string; patient_number: string; currency: string;
    action: string; before_amount_minor: string | null; after_amount_minor: string | null;
    before_as_of_date: string | null; after_as_of_date: string | null;
    actor: string; reason: string | null; created_at: Date;
  }>(
    `SELECT h.patient_id, p.full_name, p.patient_number, h.currency, h.action,
            h.before_amount_minor::text, h.after_amount_minor::text,
            h.before_as_of_date::text, h.after_as_of_date::text,
            h.actor, h.reason, h.created_at
       FROM patient_opening_balance_history h JOIN patients p ON p.id = h.patient_id
      WHERE ($1::int IS NULL OR h.patient_id = $1)
        AND ($2::text = 'all' OR h.currency = $2)
      ORDER BY h.created_at, h.id`,
    [filters.patientId, filters.currency],
  );
  const openingPatients = new Set(openingRows.map((row) => row.patient_id));
  const { rows: orthoRows } = openingPatients.size === 0 ? { rows: [] as {
    patient_id: number; full_name: string; patient_number: string; currency: string; case_id: number;
    case_start: string; case_created: Date; case_note: string | null; financial_mode: string | null;
    evidence: string;
  }[] } : await ctx.q.query<{
    patient_id: number; full_name: string; patient_number: string; currency: string; case_id: number;
    case_start: string; case_created: Date; case_note: string | null; financial_mode: string | null;
    evidence: string;
  }>(
    `SELECT o.patient_id, p.full_name, p.patient_number, o.currency, c.id AS case_id,
            c.start_date::text AS case_start, c.created_at AS case_created,
            c.note AS case_note, c.legacy_financial_mode AS financial_mode,
            CASE WHEN c.start_date <= (c.created_at AT TIME ZONE $3)::date - 30
                   THEN 'تاريخ بداية العلاج يسبق إدخال الحالة بـ٣٠ يومًا أو أكثر'
                 ELSE 'ملاحظة الحالة تشير إلى علاج سابق' END AS evidence
       FROM ortho_cases c
       JOIN patient_opening_balances o ON o.patient_id = c.patient_id
       JOIN patients p ON p.id = c.patient_id
      WHERE c.status IN ('active', 'retention') AND c.baseline_kind IS DISTINCT FROM 'legacy'
        AND (c.start_date <= (c.created_at AT TIME ZONE $3)::date - 30
             OR COALESCE(c.note, '') ~* $4)
        AND ($1::int IS NULL OR c.patient_id = $1)
        AND ($2::text = 'all' OR o.currency = $2)
      ORDER BY p.full_name, c.id, o.currency`,
    [filters.patientId, filters.currency, CLINIC_TIME_ZONE, PRE_SYSTEM_NOTE_PATTERN],
  );
  const { rows: billingRows } = openingPatients.size === 0 ? { rows: [] as {
    patient_id: number; full_name: string; patient_number: string; currency: string;
    invoice_id: number; invoice_number: string; invoice_created: Date; item_id: number;
    description: string; line_minor: string; kind: string;
  }[] } : await ctx.q.query<{
    patient_id: number; full_name: string; patient_number: string; currency: string;
    invoice_id: number; invoice_number: string; invoice_created: Date; item_id: number;
    description: string; line_minor: string; kind: string;
  }>(
    `SELECT o.patient_id, p.full_name, p.patient_number, o.currency,
            i.id AS invoice_id, i.invoice_number, i.created_at AS invoice_created,
            ii.id AS item_id, ii.description, ii.total_minor::text AS line_minor,
            CASE WHEN i.plan_id IS NOT NULL THEN 'قسط خطة تقويم بجانب الرصيد الافتتاحي'
                 ELSE 'بند تقويم مسعّر بعد إدخال الرصيد الافتتاحي' END AS kind
       FROM invoices i
       JOIN patient_opening_balances o ON o.patient_id = i.patient_id AND o.currency = i.base_currency
       JOIN patients p ON p.id = i.patient_id
       JOIN invoice_items ii ON ii.invoice_id = i.id
       LEFT JOIN services s ON s.id = ii.service_id
       LEFT JOIN treatment_plans t ON t.id = i.plan_id
      WHERE i.status <> 'cancelled' AND ii.total_minor > 0 AND i.created_at >= o.created_at
        AND ($1::int IS NULL OR i.patient_id = $1)
        AND ($2::text = 'all' OR o.currency = $2)
        AND (s.category = 'ortho'
             OR (i.plan_id IS NOT NULL AND (t.specialty = 'ortho' OR EXISTS (
                  SELECT 1 FROM ortho_cases c WHERE c.plan_id = i.plan_id AND c.patient_id = i.patient_id))))
      ORDER BY p.full_name, i.created_at, i.id, ii.id`,
    [filters.patientId, filters.currency],
  );

  const totals = emptyCurrencyRecord();
  const reportRows: ReportRow[] = [];
  const patients = new Set<number>();
  const byShift = new Map<string, { shiftId: number; opened: string; currency: Currency; count: number; flaggedMinor: number; patients: Set<number> }>();
  const flaggedPaymentIds: number[] = [];
  for (const row of rows) {
    const currency = requireCurrency(row.currency, "دفعة", row.payment_id);
    if (filters.currency !== "all" && filters.currency !== currency) continue;
    if (filters.currency !== "all" && filters.currency !== currency) continue;
    // The shift total includes every patient. Its historical adjustment must too,
    // even when the detail and KPI rows are narrowed to one patient.
    flaggedPaymentIds.push(row.payment_id);
    const key = `${row.shift_id}:${currency}`;
    const shift = byShift.get(key) ?? { shiftId: row.shift_id, opened: row.shift_opened, currency, count: 0, flaggedMinor: 0, patients: new Set<number>() };
    shift.count += 1;
    shift.flaggedMinor += Number(row.gross_minor);
    shift.patients.add(row.patient_id);
    byShift.set(key, shift);
    if (filters.patientId && filters.patientId !== row.patient_id) continue;
    const amount = Number(row.net_minor);
    patients.add(row.patient_id);
    totals[currency] += amount;
    reportRows.push({
      receiptId: row.payment_id,
      patientId: row.patient_id,
      patientName: row.full_name,
      patientNumber: row.patient_number,
      receiptNumber: row.receipt_number,
      date: row.clinic_date,
      shiftId: `#${row.shift_id}`,
      method: PAYMENT_METHOD_LABEL[row.method] ?? row.method,
      currency,
      grossMinor: Number(row.gross_minor),
      refundedMinor: Number(row.refunded_minor),
      amountMinor: amount,
      recordedAt: row.created_at.toISOString(),
      note: row.note ?? "",
      reason: [row.by_note ? "الملاحظة" : null, row.by_opening ? "رصيد افتتاحي في اليوم نفسه" : null]
        .filter(Boolean).join(" + "),
      createdBy: row.created_by ?? "",
    });
  }

  // A refund belongs to the shift in which it was made, not the receipt's shift.
  // A later shift can therefore have a negative historical impact (its recorded
  // collection includes a refund of money that was never collected in-system).
  if (flaggedPaymentIds.length > 0) {
    const { rows: refunds } = await ctx.q.query<{
      shift_id: number; shift_opened: string; currency: string; refunded_minor: string;
      patient_ids: number[];
    }>(
      `SELECT r.shift_id, (s.opened_at AT TIME ZONE $2)::date::text AS shift_opened,
              r.currency, SUM(r.amount_minor)::text AS refunded_minor,
              ARRAY_AGG(DISTINCT original.patient_id) AS patient_ids
         FROM payments r JOIN payments original ON original.id = r.reversal_of_id AND original.currency = r.currency
         JOIN cashier_shifts s ON s.id = r.shift_id
        WHERE r.kind = 'refund' AND r.reversal_of_id = ANY($1::int[])
        GROUP BY r.shift_id, s.opened_at, r.currency`,
      [flaggedPaymentIds, CLINIC_TIME_ZONE],
    );
    for (const refund of refunds) {
      const currency = requireCurrency(refund.currency, "مردود", refund.shift_id);
      const key = `${refund.shift_id}:${currency}`;
      const shift = byShift.get(key) ?? { shiftId: refund.shift_id, opened: refund.shift_opened, currency, count: 0, flaggedMinor: 0, patients: new Set<number>() };
      shift.flaggedMinor -= Number(refund.refunded_minor);
      for (const patientId of refund.patient_ids) shift.patients.add(patientId);
      byShift.set(key, shift);
    }
  }

  /* ما تحصّله كل وردية معلَّمة بعملتها — ليُرى حجم التضخّم من إجماليها. */
  const shiftIds = [...new Set([...byShift.values()].map((shift) => shift.shiftId))];
  const shiftTotals = new Map<string, number>();
  if (shiftIds.length > 0) {
    const { rows: sums } = await ctx.q.query<{ shift_id: number; currency: string; total_minor: string }>(
      `SELECT shift_id, currency,
              SUM(CASE WHEN kind = 'refund' THEN -amount_minor ELSE amount_minor END)::text AS total_minor
         FROM payments WHERE shift_id = ANY($1::int[])
        GROUP BY shift_id, currency`,
      [shiftIds],
    );
    for (const sum of sums) shiftTotals.set(`${sum.shift_id}:${sum.currency}`, Number(sum.total_minor));
  }
  const shiftRows: ReportRow[] = [...byShift.entries()]
    .sort(([, a], [, b]) => a.shiftId - b.shiftId)
    .map(([key, shift]) => {
      const total = shiftTotals.get(key) ?? 0;
      return {
        shiftId: `#${shift.shiftId}`, opened: shift.opened, currency: shift.currency, count: shift.count,
        patientCount: shift.patients.size,
        flaggedMinor: shift.flaggedMinor, shiftTotalMinor: total, realMinor: total - shift.flaggedMinor,
      };
    });

  // Same canonical balance engine used by the patient ledger and debt report.
  // Include zero/credit buckets: a settled legacy patient must remain visible in this audit.
  const affectedIds = [...new Set([...openingPatients, ...openingHistoryRows.map((row) => row.patient_id), ...patients])];
  const affectedPatientIds = new Set(affectedIds);
  const balanceRows = affectedIds.length === 0 ? [] : await computeDebtRows(affectedIds, true);
  const balances = new Map(balanceRows.map((row) => [`${row.patientId}:${row.currency}`, row]));
  const flaggedIds = new Set(rows.map((row) => row.payment_id));
  const firstMigrationSignal = new Map<number, number>();
  for (const row of openingRows) {
    const previous = firstMigrationSignal.get(row.patient_id) ?? Infinity;
    firstMigrationSignal.set(row.patient_id, Math.min(previous, row.created_at.getTime()));
  }
  for (const row of rows) {
    if (!affectedPatientIds.has(row.patient_id)) continue;
    const previous = firstMigrationSignal.get(row.patient_id) ?? Infinity;
    firstMigrationSignal.set(row.patient_id, Math.min(previous, row.created_at.getTime()));
  }
  const receiptParts = new Map<string, { historical: number; laterOther: number }>();
  if (affectedIds.length > 0) {
    const { rows: movements } = await ctx.q.query<{
      id: number; patient_id: number; invoice_id: number | null; invoice_patient_id: number | null;
      invoice_currency: string | null; plan_id: number | null; plan_patient_id: number | null;
      plan_currency: string | null; opening_currency: string | null; kind: string;
      currency: string; amount_minor: string; base_amount_minor: string;
      reversal_of_id: number | null; created_at: Date;
    }>(
      `SELECT y.id, y.patient_id, y.invoice_id, i.patient_id AS invoice_patient_id,
              i.base_currency AS invoice_currency, y.plan_id, t.patient_id AS plan_patient_id,
              t.base_currency AS plan_currency, y.opening_currency, y.kind, y.currency,
              y.amount_minor::text, y.base_amount_minor::text, y.reversal_of_id, y.created_at
         FROM payments y
         LEFT JOIN invoices i ON i.id = y.invoice_id
         LEFT JOIN treatment_plans t ON t.id = y.plan_id
        WHERE y.patient_id = ANY($1::int[])
        ORDER BY y.created_at, y.id`,
      [affectedIds],
    );
    for (const movement of movements) {
      const paymentCurrency = requireCurrency(movement.currency, "دفعة", movement.id);
      if (movement.invoice_id !== null && movement.invoice_patient_id !== movement.patient_id) {
        throw new Error(`دفعة #${movement.id} مرتبطة بفاتورة مريض آخر.`);
      }
      if (movement.plan_id !== null && movement.plan_patient_id !== movement.patient_id) {
        throw new Error(`دفعة #${movement.id} مرتبطة بخطة مريض آخر.`);
      }
      const target = movement.invoice_currency !== null
        ? requireCurrency(movement.invoice_currency, "فاتورة", movement.invoice_id ?? movement.id)
        : movement.plan_currency !== null
          ? requireCurrency(movement.plan_currency, "خطة", movement.plan_id ?? movement.id)
          : movement.opening_currency !== null
            ? requireCurrency(movement.opening_currency, "رصيد افتتاحي", movement.patient_id)
            : settlementTargetCurrency({ kind: movement.kind, currency: paymentCurrency }, null);
      const value = settlePaymentMinor({
        id: movement.id, currency: paymentCurrency, amountMinor: Number(movement.amount_minor),
        baseAmountMinor: Number(movement.base_amount_minor),
      }, target) * (movement.kind === "refund" ? -1 : 1);
      const key = `${movement.patient_id}:${target}`;
      const part = receiptParts.get(key) ?? { historical: 0, laterOther: 0 };
      if (flaggedIds.has(movement.id)
        || (movement.reversal_of_id !== null && flaggedIds.has(movement.reversal_of_id))) {
        part.historical += value;
      } else if (movement.created_at.getTime() >= (firstMigrationSignal.get(movement.patient_id) ?? Infinity)) {
        part.laterOther += value;
      }
      receiptParts.set(key, part);
    }
  }

  const openingSectionRows: ReportRow[] = openingRows.map((row) => {
    const currency = requireCurrency(row.currency, "رصيد افتتاحي", row.patient_id);
    return {
      patientName: row.full_name, patientNumber: row.patient_number, patientId: row.patient_id,
      currency, openingMinor: Number(row.amount_minor), asOfDate: row.as_of_date,
      recordedAt: row.created_at.toISOString(), createdBy: row.created_by ?? "",
      note: row.note ?? "", currentDueMinor: balances.get(`${row.patient_id}:${currency}`)?.dueMinor ?? 0,
    };
  });
  const openingHistorySectionRows: ReportRow[] = openingHistoryRows.map((row) => ({
    patientName: row.full_name, patientNumber: row.patient_number, patientId: row.patient_id,
    currency: requireCurrency(row.currency, "تاريخ افتتاحي", row.patient_id),
    action: row.action === "clear" ? "إزالة مع توثيق" : "تعيين / تعديل",
    beforeMinor: row.before_amount_minor === null ? null : Number(row.before_amount_minor),
    afterMinor: row.after_amount_minor === null ? null : Number(row.after_amount_minor),
    beforeAsOfDate: row.before_as_of_date ?? "",
    afterAsOfDate: row.after_as_of_date ?? "",
    actor: row.actor, reason: row.reason ?? "", recordedAt: row.created_at.toISOString(),
  }));
  const orthoSectionRows: ReportRow[] = orthoRows.map((row) => ({
    patientName: row.full_name, patientNumber: row.patient_number, patientId: row.patient_id,
    currency: requireCurrency(row.currency, "رصيد افتتاحي", row.patient_id),
    caseId: `#${row.case_id}`, caseStart: row.case_start, caseRecorded: row.case_created.toISOString(),
    financialMode: row.financial_mode ?? "غير محدد", evidence: row.evidence,
    reviewState: "مراجعة بشرية — لا تصنيف آلي كخطأ",
  }));
  const billingSectionRows: ReportRow[] = billingRows.map((row) => ({
    patientName: row.full_name, patientNumber: row.patient_number, patientId: row.patient_id,
    invoiceNumber: row.invoice_number, invoiceDate: row.invoice_created.toISOString(),
    description: row.description, currency: requireCurrency(row.currency, "فاتورة", row.invoice_id),
    lineMinor: Number(row.line_minor), reason: row.kind,
    reviewState: "مرشح للمراجعة — قد يكون عملًا جديدًا مشروعًا",
  }));
  const positionRows: ReportRow[] = balanceRows
    .filter((row) => filters.currency === "all" || filters.currency === row.currency)
    .filter((row) => row.openingMinor !== 0 || row.billedMinor !== 0 || row.collectedMinor !== 0)
    .map((row) => {
      const part = receiptParts.get(`${row.patientId}:${row.currency}`) ?? { historical: 0, laterOther: 0 };
      return {
        patientName: row.patientName, patientId: row.patientId, currency: row.currency,
        openingMinor: row.openingMinor, historicalMinor: part.historical,
        laterOtherMinor: part.laterOther,
        otherMinor: row.collectedMinor - part.historical - part.laterOther,
        invoicedMinor: row.billedMinor, collectedMinor: row.collectedMinor,
        currentDueMinor: row.dueMinor,
      };
    });
  const openingTotals = emptyCurrencyRecord();
  for (const row of openingSectionRows) openingTotals[row.currency as Currency] += Number(row.openingMinor);
  const billingCandidateTotals = emptyCurrencyRecord();
  for (const row of billingSectionRows) billingCandidateTotals[row.currency as Currency] += Number(row.lineMinor);

  return {
    report: "pre-system-receipts",
    title: "تدقيق المرضى السابقين على النظام",
    subtitle: "كشف للمراجعة فقط: الأرصدة الافتتاحية، السندات السابقة، أثر الورديات، التقويم والفواتير المرشحة",
    periodLabel: "كل الفترات",
    from: filters.from,
    to: filters.to,
    baseCurrency: base,
    kpis: [
      ...moneyKpis("opening", "أرصدة افتتاحية", openingTotals, "info"),
      ...moneyKpis("presystem", "صافي سندات معلّمة كسابقة", totals, "warn"),
      ...moneyKpis("billing-candidates", "فواتير تقويم للمراجعة", billingCandidateTotals, "warn"),
      countKpi("receipts", "سندات للمراجعة", reportRows.length),
      countKpi("shifts", "ورديات تأثّرت", shiftIds.length),
      countKpi("patients", "المرضى المتأثرون", affectedIds.length),
      countKpi("ortho-review", "حالات تقويم للمراجعة", orthoSectionRows.length),
      countKpi("billing-review", "سطور فوترة للمراجعة", billingSectionRows.length),
    ],
    columns: [
      { key: "patientName", label: "المريض" },
      { key: "patientNumber", label: "رقم الملف" },
      { key: "receiptId", label: "معرّف السند" },
      { key: "receiptNumber", label: "السند" },
      { key: "date", label: "التاريخ", type: "date" },
      { key: "shiftId", label: "الوردية" },
      { key: "method", label: "الطريقة" },
      { key: "currency", label: "العملة" },
      { key: "grossMinor", label: "المبلغ الأصلي", type: "money", currencyKey: "currency" },
      { key: "refundedMinor", label: "المردود", type: "money", currencyKey: "currency" },
      { key: "amountMinor", label: "الصافي", type: "money", currencyKey: "currency" },
      { key: "recordedAt", label: "وقت القيد" },
      { key: "note", label: "الملاحظة" },
      { key: "reason", label: "سبب التعليم" },
      { key: "createdBy", label: "المستخدم" },
    ],
    rows: reportRows,
    sections: [{
      title: "أثرها على كل وردية",
      columns: [
        { key: "shiftId", label: "الوردية" },
        { key: "opened", label: "فُتحت", type: "date" },
        { key: "currency", label: "العملة" },
        { key: "count", label: "السندات" },
        { key: "patientCount", label: "المرضى" },
        { key: "flaggedMinor", label: "أثر السندات السابقة", type: "money", currencyKey: "currency" },
        { key: "shiftTotalMinor", label: "تحصيل الوردية المسجَّل", type: "money", currencyKey: "currency" },
        { key: "realMinor", label: "التحصيل المقدّر بعد الاستبعاد", type: "money", currencyKey: "currency" },
      ],
      rows: shiftRows,
    }, {
      title: "الأرصدة الافتتاحية الحالية",
      columns: [
        { key: "patientName", label: "المريض", patientKey: "patientId" },
        { key: "patientNumber", label: "رقم الملف" },
        { key: "currency", label: "العملة" },
        { key: "openingMinor", label: "الرصيد الافتتاحي", type: "money", currencyKey: "currency" },
        { key: "asOfDate", label: "تاريخ السريان", type: "date" },
        { key: "recordedAt", label: "وقت الإدخال" },
        { key: "createdBy", label: "المستخدم" },
        { key: "currentDueMinor", label: "رصيد المريض الحالي", type: "money", currencyKey: "currency" },
        { key: "note", label: "الملاحظة" },
      ],
      rows: openingSectionRows,
    }, {
      title: "حالات تقويم تبدو سابقة على إدخالها — مراجعة بشرية",
      columns: [
        { key: "patientName", label: "المريض", patientKey: "patientId" },
        { key: "patientNumber", label: "رقم الملف" },
        { key: "caseId", label: "الحالة" },
        { key: "currency", label: "عملة الافتتاحي" },
        { key: "caseStart", label: "بداية العلاج", type: "date" },
        { key: "caseRecorded", label: "وقت إنشاء الحالة" },
        { key: "financialMode", label: "وضعها المالي" },
        { key: "evidence", label: "قرينة المراجعة" },
        { key: "reviewState", label: "الحكم" },
      ],
      rows: orthoSectionRows,
    }, {
      title: "فواتير تقويم قد تكون فوق الرصيد الافتتاحي",
      columns: [
        { key: "patientName", label: "المريض", patientKey: "patientId" },
        { key: "patientNumber", label: "رقم الملف" },
        { key: "invoiceNumber", label: "الفاتورة" },
        { key: "invoiceDate", label: "وقت الفوترة" },
        { key: "description", label: "البند" },
        { key: "currency", label: "العملة" },
        { key: "lineMinor", label: "المبلغ", type: "money", currencyKey: "currency" },
        { key: "reason", label: "سبب الترشيح" },
        { key: "reviewState", label: "الحكم" },
      ],
      rows: billingSectionRows,
    }, {
      title: "موقف حساب المريض الحالي حسب العملة",
      columns: [
        { key: "patientName", label: "المريض", patientKey: "patientId" },
        { key: "currency", label: "عملة الرصيد" },
        { key: "openingMinor", label: "الافتتاحي", type: "money", currencyKey: "currency" },
        { key: "historicalMinor", label: "سندات معلّمة كسابقة (صافي)", type: "money", currencyKey: "currency" },
        { key: "laterOtherMinor", label: "تحصيل آخر بعد أول إشارة نقل", type: "money", currencyKey: "currency" },
        { key: "otherMinor", label: "حركات تحصيل أخرى", type: "money", currencyKey: "currency" },
        { key: "invoicedMinor", label: "صافي الفواتير", type: "money", currencyKey: "currency" },
        { key: "collectedMinor", label: "صافي التحصيل الكانوني", type: "money", currencyKey: "currency" },
        { key: "currentDueMinor", label: "الرصيد الحالي (+ مستحق / − دائن)", type: "money", currencyKey: "currency" },
      ],
      rows: positionRows,
    }, {
      title: "سجل تغييرات الأرصدة الافتتاحية — للقراءة فقط",
      columns: [
        { key: "patientName", label: "المريض", patientKey: "patientId" },
        { key: "patientNumber", label: "رقم الملف" },
        { key: "currency", label: "العملة" },
        { key: "action", label: "الإجراء" },
        { key: "beforeMinor", label: "قبل", type: "money", currencyKey: "currency" },
        { key: "afterMinor", label: "بعد", type: "money", currencyKey: "currency" },
        { key: "beforeAsOfDate", label: "تاريخ السريان قبل", type: "date" },
        { key: "afterAsOfDate", label: "تاريخ السريان بعد", type: "date" },
        { key: "recordedAt", label: "وقت التغيير" },
        { key: "actor", label: "المستخدم" },
        { key: "reason", label: "السبب" },
      ],
      rows: openingHistorySectionRows,
    }],
    filtersLabel: filtersLabelOf(filters, doctors),
    notes: [
      "التعليم والفوترة المرشحة تقديران للمراجعة البشرية؛ لا يعنيان أن كل سند سابق أو فاتورة مكررة، ولا يغيّر هذا الكشف أي حركة.",
      "أرقام موقف المريض من محرك الرصيد الكانوني. الدفعة بعملة مختلفة عن هدفها تُعرض في كشف السند بعملة القبض وفي الموقف بعملة التسوية المسجلة.",
      "التحصيل المقدّر للوردية = التحصيل المسجل ناقص أثر السندات المعلّمة فيها؛ المردود في وردية لاحقة يُنسب إلى وردية المردود.",
      "عند تصفية مريض واحد تبقى أرقام الورديات شاملةً لجميع المرضى، بينما تُصفّى تفاصيل السندات والمؤشرات.",
      "تحصيل ما بعد النقل يُقدَّر من أول تاريخ قيد رصيد افتتاحي أو سند معلّم؛ الحركات الأسبق تُعرض منفصلة حتى لا تُخفى.",
    ],
  };
}

// ─── (BILL-1) جلسات خطط أقساطٍ فُوترت مرتين ─────────────────────────────────

/**
 * كشفٌ **للقراءة فقط** (قرار المالك D3): قبل BILL-1 كان توقيع جلسةٍ من خطةٍ ممولة بالأقساط
 * يُصدر فاتورةً للجلسة فوق فاتورة القسط — المال نفسه مرتين. الإصلاح يمنعه من الآن؛ وما سبقه
 * يُعرض هنا سطرًا سطرًا ليراجعه المالك ويصحّحه بزر «تصحيح» الفاتورة (FIN-2) — لا تعديل تلقائي.
 * كل الفترات (المشكلة تاريخية)، وبعملة كل فاتورة، ولا جمع بين العملات.
 */
async function planDoubleBillingReport(ctx: DbReportContext): Promise<ReportResult> {
  const { filters, base, doctors } = ctx;
  const pool = ctx.q;
  const { rows } = await pool.query<{
    patient_id: number; full_name: string; patient_number: string; plan_id: number; plan_title: string;
    invoice_id: number; invoice_number: string; clinic_date: string; description: string;
    line_minor: string; currency: string;
  }>(
    `SELECT p.id AS patient_id, p.full_name, p.patient_number, t.id AS plan_id, t.title AS plan_title,
            i.id AS invoice_id, i.invoice_number, (i.created_at AT TIME ZONE $1)::date::text AS clinic_date,
            ii.description, ii.total_minor::text AS line_minor, i.base_currency AS currency
       FROM invoice_items ii
       JOIN invoices i ON i.id = ii.invoice_id AND i.status <> 'cancelled'
       JOIN visit_procedures vp ON ii.source_type = 'visit_procedure' AND vp.id = ii.source_id
       JOIN plan_items pli ON pli.id = vp.plan_item_id
       JOIN treatment_plans t ON t.id = pli.plan_id
       JOIN patients p ON p.id = t.patient_id
      WHERE ${PLAN_FUNDED_BY_AGREEMENT_SQL}
        AND ii.total_minor > 0
      ORDER BY p.full_name, i.created_at, ii.id`,
    [CLINIC_TIME_ZONE],
  );
  /* ما فوترته أقساط كل خطة بعملتها — سياقٌ للمراجِع: الجلسة فوق قسطها لا بديلًا عنه. */
  const planIds = [...new Set(rows.map((row) => row.plan_id))];
  const installmentsByPlan = new Map<string, number>();
  if (planIds.length > 0) {
    const { rows: planInvoices } = await pool.query<{ plan_id: number; base_currency: string; total_minor: string; discount_minor: string }>(
      `SELECT plan_id, base_currency, total_minor::text, discount_minor::text
         FROM invoices WHERE plan_id = ANY($1::int[]) AND status <> 'cancelled'`,
      [planIds],
    );
    for (const invoice of planInvoices) {
      const key = `${invoice.plan_id}:${invoice.base_currency}`;
      installmentsByPlan.set(key, (installmentsByPlan.get(key) ?? 0)
        + Math.max(0, Number(invoice.total_minor) - Number(invoice.discount_minor)));
    }
  }

  /* (R-P0-1) القسم الثاني: دفعاتٌ قُيّدت على خطة أقساطٍ **بلا فاتورة** (باب القبض العام قبل
     الجسر). جلسات هذه الخطط صارت مشمولة، فهذه الدفعات لا تقابلها فاتورة — تُراجع ويُصدر لها
     قسطٌ أو تُصحَّح يدويًا. للقراءة فقط. */
  const { rows: unbilled } = await pool.query<{
    patient_id: number; full_name: string; patient_number: string; plan_title: string;
    receipt_number: string; clinic_date: string; amount_minor: string; currency: string; payment_id: number;
  }>(
    `SELECT p.id AS patient_id, p.full_name, p.patient_number, t.title AS plan_title, y.id AS payment_id,
            y.receipt_number, (y.created_at AT TIME ZONE $1)::date::text AS clinic_date,
            (y.amount_minor - COALESCE(SUM(r.amount_minor), 0))::text AS amount_minor, y.currency
       FROM payments y
       JOIN treatment_plans t ON t.id = y.plan_id
       JOIN patients p ON p.id = y.patient_id
       LEFT JOIN payments r ON r.reversal_of_id = y.id AND r.kind = 'refund'
      WHERE y.kind = 'payment' AND y.invoice_id IS NULL AND ${PLAN_FUNDED_BY_AGREEMENT_SQL}
      GROUP BY p.id, p.full_name, p.patient_number, t.title, y.id, y.receipt_number, y.created_at, y.amount_minor, y.currency
      -- المردود جزئيًا يبقى بصافيه؛ المردود كله لا يبقى فيه ما يُراجع.
     HAVING y.amount_minor - COALESCE(SUM(r.amount_minor), 0) > 0
      ORDER BY p.full_name, y.created_at, y.id`,
    [CLINIC_TIME_ZONE],
  );
  const unbilledRows: ReportRow[] = [];
  for (const row of unbilled) {
    const currency = requireCurrency(row.currency, "دفعة", row.payment_id);
    if (filters.currency !== "all" && filters.currency !== currency) continue;
    if (filters.patientId && filters.patientId !== row.patient_id) continue;
    unbilledRows.push({
      patientName: row.full_name, patientNumber: row.patient_number, planTitle: row.plan_title,
      receiptNumber: row.receipt_number, date: row.clinic_date, currency, amountMinor: Number(row.amount_minor),
    });
  }

  const totals = emptyCurrencyRecord();
  const reportRows: ReportRow[] = [];
  const reportPatients = new Set<number>();
  for (const row of rows) {
    const currency = requireCurrency(row.currency, "فاتورة", row.invoice_id);
    if (filters.currency !== "all" && filters.currency !== currency) continue;
    if (filters.patientId && filters.patientId !== row.patient_id) continue;
    reportPatients.add(row.patient_id);
    const amount = Number(row.line_minor);
    totals[currency] += amount;
    reportRows.push({
      patientName: row.full_name,
      patientNumber: row.patient_number,
      planTitle: row.plan_title,
      invoiceNumber: row.invoice_number,
      date: row.clinic_date,
      description: row.description,
      currency,
      lineMinor: amount,
      installmentsMinor: installmentsByPlan.get(`${row.plan_id}:${currency}`) ?? 0,
    });
  }

  return {
    report: "plan-double-billing",
    title: "جلسات خطط أقساط فُوترت مرتين",
    subtitle: "للمراجعة فقط — لا يُعدَّل شيء تلقائيًا. صحّح كل حالة من حساب المريض بزر «تصحيح» على الفاتورة",
    periodLabel: "كل الفترات",
    from: filters.from,
    to: filters.to,
    baseCurrency: base,
    kpis: [
      ...moneyKpis("double", "مبالغ جلسات فُوترت فوق الأقساط", totals, "warn"),
      countKpi("lines", "سطور للمراجعة", reportRows.length),
      countKpi("patients", "المرضى", reportPatients.size),
    ],
    columns: [
      { key: "patientName", label: "المريض" },
      { key: "patientNumber", label: "رقم الملف" },
      { key: "planTitle", label: "الخطة" },
      { key: "invoiceNumber", label: "الفاتورة" },
      { key: "date", label: "التاريخ", type: "date" },
      { key: "description", label: "الجلسة المفوترة" },
      { key: "currency", label: "العملة" },
      { key: "lineMinor", label: "مبلغ الجلسة", type: "money", currencyKey: "currency" },
      { key: "installmentsMinor", label: "ما فوترته أقساط الخطة", type: "money", currencyKey: "currency" },
    ],
    rows: reportRows,
    sections: [{
      title: "دفعات على خطط أقساط بلا فاتورة قسط (للمراجعة)",
      columns: [
        { key: "patientName", label: "المريض" },
        { key: "patientNumber", label: "رقم الملف" },
        { key: "planTitle", label: "الخطة" },
        { key: "receiptNumber", label: "السند" },
        { key: "date", label: "التاريخ", type: "date" },
        { key: "currency", label: "العملة" },
        { key: "amountMinor", label: "المبلغ", type: "money", currencyKey: "currency" },
      ],
      rows: unbilledRows,
    }],
    filtersLabel: filtersLabelOf(filters, doctors),
    notes: [
      "القسم الثاني: دفعات قُيّدت على خطة أقساط من باب القبض العام بلا فاتورة قسط — من الآن يسجّلها الباب قسطًا بفاتورته.",
      "كل سطر جلسةٌ من خطةٍ ممولة بالأقساط فُوترت عند التوقيع فوق فاتورة القسط — قبل إصلاح BILL-1.",
      "من الآن جلسات هذه الخطط مشمولة ولا تُفوتر؛ هذا الكشف للحالات السابقة فقط.",
      "التصحيح يدوي ومسبَّب من حساب المريض (تصحيح الفاتورة) — لا حذف ولا تعديل صامت.",
      "المبالغ لا تُجمع بين العملات.",
    ],
    actions: [],
  };
}

// ─── (CASE-1) شدّات تقويم مكررة لزيارةٍ واحدة ─────────────────────────────────

/**
 * كشفٌ **للقراءة فقط**: قبل CASE-1 كان تسجيل الشدّة يُدرج بلا بحث، فقد تحمل القاعدة أكثر من شدّة
 * لـ(حالة، زيارة) واحدة. يُعرض كل زوجٍ بأرقام صفوفه ليسوّيه المالك — ولا فهرس فريد قبل أن يصير العدد صفرًا.
 * كل الفترات، ويحترم مرشّح المريض. لا حذف ولا دمج تلقائي.
 */
async function orthoDuplicateAdjustmentsReport(ctx: DbReportContext): Promise<ReportResult> {
  const { filters, base, doctors } = ctx;
  const duplicates = await listOrthoDuplicateAdjustmentsWith(ctx.q, filters.patientId ?? null);
  const patients = new Set(duplicates.map((row) => row.patientId));
  const extra = duplicates.reduce((sum, row) => sum + row.count - 1, 0);
  return {
    report: "ortho-duplicate-adjustments",
    title: "شدّات تقويم مكررة لزيارة واحدة",
    subtitle: "للمراجعة فقط — لا يُحذف ولا يُدمج شيء تلقائيًا",
    periodLabel: "كل الفترات",
    from: filters.from,
    to: filters.to,
    baseCurrency: base,
    kpis: [
      countKpi("pairs", "أزواج (حالة، زيارة) مكررة", duplicates.length, duplicates.length > 0 ? "warn" : undefined),
      countKpi("extra", "صفوف زائدة", extra),
      countKpi("patients", "المرضى", patients.size),
    ],
    columns: [
      { key: "patientName", label: "المريض", type: "link", patientKey: "patientId" },
      { key: "patientNumber", label: "رقم الملف" },
      { key: "caseId", label: "رقم الحالة" },
      { key: "visitId", label: "رقم الزيارة" },
      { key: "date", label: "تاريخ أول شدّة", type: "date" },
      { key: "count", label: "عدد الشدّات", type: "count" },
      { key: "adjustmentIds", label: "أرقام الشدّات" },
      { key: "recordedBy", label: "سجّلها" },
    ],
    rows: duplicates.map((row) => ({
      patientId: row.patientId,
      patientName: row.patientName,
      patientNumber: row.patientNumber,
      caseId: row.caseId,
      visitId: row.visitId,
      date: row.firstDoneOn,
      count: row.count,
      adjustmentIds: row.adjustmentIds.join("، "),
      recordedBy: row.recordedBy,
    })),
    filtersLabel: filtersLabelOf(filters, doctors),
    notes: [
      "كل سطر زيارةٌ واحدة سُجّلت عليها أكثر من شدّة للحالة نفسها — غالبًا نقرة مزدوجة قبل CASE-1.",
      "من الآن تُسجَّل الشدّة مرةً واحدة لكل (حالة، زيارة) — من تبويب التقويم أو داخل توقيع الزيارة.",
      "التسوية يدوية وبقرار المالك؛ والقيد الفريد في القاعدة يُضاف فقط حين يصبح هذا الكشف فارغًا.",
    ],
    actions: [],
  };
}

// ─── تقرير المرضى الجدد ─────────────────────────────────────────────────────

function patientsReport(ctx: ReportContext): ReportResult {
  const { filters, base, doctors } = ctx;
  const rows: ReportRow[] = [];
  const billedByCurrency = emptyCurrencyRecord();
  const balanceByCurrency = emptyCurrencyRecord();
  let withoutFinance = 0;
  let withVisit = 0;
  const bySource = new Map<string, number>();
  const visitsByPatient = new Map<number, ReportVisit[]>();
  for (const visit of visitsInRange(ctx, filters.from, filters.to)) {
    if (visit.patientId === null) continue;
    const list = visitsByPatient.get(visit.patientId) ?? [];
    list.push(visit);
    visitsByPatient.set(visit.patientId, list);
  }

  for (const patient of ctx.movements) {
    if (filters.specialty && !patientHasSpecialty(patient, filters.specialty)) continue;
    if (filters.doctorId && !patientHasDoctor(patient, filters.doctorId)) continue;
    if (!patient.createdDate || patient.createdDate < filters.from || patient.createdDate > filters.to) continue;
    if (filters.serviceId && !patient.invoices.some((invoice) =>
      invoice.date >= filters.from && invoice.date <= filters.to
      && invoice.lines.some((line) => line.serviceId === filters.serviceId))) continue;

    const billed = emptyCurrencyRecord();
    const paid = emptyCurrencyRecord();
    for (const invoice of patient.invoices) billed[invoice.currency] += invoice.netMinor;
    for (const payment of patient.payments) {
      paid[payment.settlementCurrency] += payment.kind === "refund" ? -payment.settlementMinor : payment.settlementMinor;
    }
    const balances = balancesByCurrencyAt(patient, filters.to);
    const balance = emptyCurrencyRecord();
    for (const currency of CURRENCIES) {
      balance[currency] = Math.max(0, balances[currency]);
      billedByCurrency[currency] += billed[currency];
      balanceByCurrency[currency] += balance[currency];
    }
    const hasFinance = patient.invoices.length > 0 || patient.payments.length > 0;
    if (!hasFinance) withoutFinance++;
    const periodVisits = visitsByPatient.get(patient.patientId) ?? [];
    if (periodVisits.length > 0) withVisit++;
    const firstVisit = periodVisits[0];

    rows.push({
      patientId: patient.patientId,
      patientName: patient.name,
      patientNumber: patient.patientNumber,
      phone: patient.phone ?? "—",
      createdDate: formatArabicDate(patient.createdDate),
      createdSort: patient.createdDate,
      statusLabel: PATIENT_STATUS_LABEL[patient.status],
      visits: periodVisits.length,
      firstVisit: firstVisit ? formatArabicDate(firstVisit.date) : "—",
      doctorName: firstVisit?.doctorId ? (doctors.get(firstVisit.doctorId) ?? "—") : mainDoctorName(patient, doctors),
      specialtyLabel: patientSpecialtyLabel(patient),
      billedText: moneyRecordText(billed),
      paidText: moneyRecordText(paid),
      balanceText: moneyRecordText(balance),
      financeLabel: hasFinance ? "نعم" : "لا حركة مالية بعد",
      sourceLabel: patient.referralSource
        ? `${patient.referralSource}${patient.referredBy ? ` (${patient.referredBy})` : ""}`
        : "غير محدد",
    });
    const sourceKey = patient.referralSource ?? "غير محدد";
    bySource.set(sourceKey, (bySource.get(sourceKey) ?? 0) + 1);
  }
  rows.sort((a, b) => String(b.createdSort).localeCompare(String(a.createdSort)));
  /* (P3-8ب) من أين جاء المرضى الجدد — الأكثر أولًا، و«غير محدد» يُعدّ ولا يُخفى. */
  const sourceSummary = [...bySource.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "ar"))
    .map(([source, count]) => `${source}: ${count}`)
    .join(" · ");

  return {
    report: "patients",
    title: "تقارير المرضى — المرضى الجدد",
    subtitle: "كل مريضٍ سُجّل خلال الفترة — دفع أو لم يدفع",
    periodLabel: `${formatArabicDate(filters.from)} → ${formatArabicDate(filters.to)}`,
    from: filters.from, to: filters.to, baseCurrency: base,
    kpis: [
      countKpi("new", "مرضى جدد", rows.length, "good"),
      countKpi("newWithVisit", "زاروا المركز في الفترة", withVisit),
      countKpi("newWithoutFinance", "بلا حركة مالية بعد", withoutFinance, withoutFinance > 0 ? "info" : "calm"),
      ...moneyKpis("billed", "قيمة تعاملهم", billedByCurrency),
      ...moneyKpis("balance", "أرصدتهم الآن", balanceByCurrency, "warn"),
    ],
    columns: [
      { key: "patientName", label: "المريض", type: "link", patientKey: "patientId" },
      { key: "patientNumber", label: "رقم الملف" },
      { key: "phone", label: "الهاتف" },
      { key: "createdDate", label: "تاريخ التسجيل" },
      { key: "statusLabel", label: "الحالة" },
      { key: "visits", label: "زيارات الفترة", type: "count" },
      { key: "firstVisit", label: "أول زيارة" },
      { key: "doctorName", label: "الطبيب" },
      { key: "specialtyLabel", label: "التخصص" },
      { key: "billedText", label: "قيمة التعامل" },
      { key: "paidText", label: "المدفوع" },
      { key: "balanceText", label: "الرصيد" },
      { key: "financeLabel", label: "حركة مالية" },
      { key: "sourceLabel", label: "المصدر" },
    ],
    rows,
    filtersLabel: filtersLabelOf(filters, doctors),
    notes: [
      "الأعمدة المالية بعملاتها — لا يُجمع بين عملات. والمريض يظهر وإن لم تكن له حركة مالية.",
      ...(sourceSummary ? [`من أين جاؤوا: ${sourceSummary}`] : []),
    ],
  };
}

// ─── كشف حساب مريض (داخل المركز) ─────────────────────────────────────────────

/** Pure projection of the canonical patient movements; exported for cutoff regression tests. */
export function patientStatementReport(ctx: ReportContext): ReportResult {
  const { filters, base } = ctx;
  const patient = ctx.movements.find((p) => p.patientId === filters.patientId);
  if (!patient) throw new ReportInputError("المريض غير موجود.");

  // A statement runs from file opening through the selected clinic-date cutoff.
  // Keep rows and every activity KPI on that same boundary as balancesByCurrencyAt.
  const invoices = patient.invoices.filter((invoice) => invoice.date <= filters.to);
  const payments = patient.payments.filter((payment) => payment.date <= filters.to);
  const lastVisit = ctx.visits
    .filter((visit) => visit.patientId === patient.patientId && visit.date <= filters.to)
    .reduce<string | null>((latest, visit) => !latest || visit.date > latest ? visit.date : latest, null);

  // (P-01/D-1) كشف الحساب دفاترُ فرعية بكل عملة: مدين/دائن/رصيد جارٍ داخل
  // الدلو — لا يُطرح دفعُ دلوٍ من فواتير دلوٍ آخر.
  const grossByCurrency = emptyCurrencyRecord();
  const billedByCurrency = emptyCurrencyRecord();
  const paidByCurrency = emptyCurrencyRecord();
  const refundsByCurrency = emptyCurrencyRecord();
  const balanceByCurrency = emptyCurrencyRecord();
  for (const invoice of invoices) {
    grossByCurrency[invoice.currency] += invoice.totalMinor;
    billedByCurrency[invoice.currency] += invoice.netMinor;
  }
  for (const payment of payments) {
    if (payment.kind === "refund") refundsByCurrency[payment.settlementCurrency] += payment.settlementMinor;
    else paidByCurrency[payment.settlementCurrency] += payment.settlementMinor;
  }
  const discountsByCurrency = emptyCurrencyRecord();
  for (const currency of CURRENCIES) {
    discountsByCurrency[currency] = grossByCurrency[currency] - billedByCurrency[currency];
    balanceByCurrency[currency] = balancesByCurrencyAt(patient, filters.to)[currency];
  }
  const lastPayment = payments.filter((p) => p.kind !== "refund").reduce<MovementPayment | null>((latest, payment) =>
    !latest || payment.date > latest.date || (payment.date === latest.date && payment.id > latest.id) ? payment : latest, null);

  // أحداث الكشف موسومة بدلو عملتها — رصيدٌ جارٍ لكل دلوٍ على حدة.
  const events: { date: string; description: string; currency: Currency; debit: number; credit: number }[] = [];
  for (const currency of CURRENCIES) {
    const opening = patient.openings[currency];
    if (!opening || opening.date > filters.to) continue;
    events.push({
      date: opening.date, description: "رصيد افتتاحي (قبل تشغيل النظام)",
      currency, debit: opening.minor, credit: 0,
    });
  }
  for (const invoice of invoices) {
    events.push({
      date: invoice.date,
      description: invoice.items.length > 0 ? invoice.items.join("، ") : `فاتورة #${invoice.id}`,
      currency: invoice.currency,
      debit: invoice.netMinor,
      credit: 0,
    });
  }
  for(const correction of patient.currencyCorrections??[]){
    events.push({date:correction.issuedDate,description:`الفاتورة الأصلية ${correction.invoiceNumber}`,currency:correction.currency,debit:correction.minor,credit:0});
    events.push({date:correction.date,description:`إبطال عملة الفاتورة ${correction.invoiceNumber}`,currency:correction.currency,debit:0,credit:correction.minor});
  }
  for (const approval of patient.insuranceApprovals ?? []) {
    if (approval.date <= filters.to) {
      events.push({
        date: approval.date,
        description: `موافقة تأمين موثّقة — ${approval.insurerName} (رقم ${approval.approvalNumber}) على فاتورة ${approval.invoiceNumber}`,
        currency: approval.currency,
        debit: 0,
        credit: approval.approvedMinor,
      });
    }
    if (approval.voidedDate && approval.voidedDate <= filters.to) {
      events.push({
        date: approval.voidedDate,
        description: `إلغاء موافقة تأمين — ${approval.insurerName} (رقم ${approval.approvalNumber}) على فاتورة ${approval.invoiceNumber}`,
        currency: approval.currency,
        debit: approval.approvedMinor,
        credit: 0,
      });
    }
  }
  for (const payment of payments) {
    if(payment.allocation){
      const a=payment.allocation,refund=payment.kind==="refund",date=clinicTodayISO(new Date(a.createdAt));
      events.push({date:payment.date,description:`${refund?"استرداد":"سند"} #${payment.id}: ${formatMoney(payment.amountMinor,payment.currency)} — تسوية الأصل`,currency:"YER",debit:refund?a.sourceMinor:0,credit:refund?0:a.sourceMinor});
      events.push({date,description:`إعادة تصنيف تسوية السند #${payment.id} — عكس الأثر اليمني دون نقد`,currency:"YER",debit:refund?0:a.sourceMinor,credit:refund?a.sourceMinor:0});
      events.push({date,description:`إعادة تصنيف تسوية السند #${payment.id} — الأثر السعودي دون نقد`,currency:"SAR",debit:refund?a.targetMinor:0,credit:refund?0:a.targetMinor});
      continue;
    }
    if (payment.kind === "refund") {
      events.push({
        date: payment.date, description: `استرداد ${formatMoney(payment.amountMinor, payment.currency)}`,
        currency: payment.settlementCurrency, debit: payment.settlementMinor, credit: 0,
      });
    } else {
      events.push({
        date: payment.date,
        description: `دفعة ${formatMoney(payment.amountMinor, payment.currency)}${payment.method === "transfer" ? " (حوالة)" : ""}`,
        currency: payment.settlementCurrency,
        debit: 0,
        credit: payment.settlementMinor,
      });
    }
  }
  // ترتيب: العملة أولًا (الأساس ثم البقية) ثم التاريخ داخل الدلو — دفترٌ لكل عملة.
  events.sort((a, b) => {
    const currencyOrder = CURRENCIES.indexOf(a.currency) - CURRENCIES.indexOf(b.currency);
    if (currencyOrder !== 0) return currencyOrder;
    if (a.date < b.date) return -1;
    if (a.date > b.date) return 1;
    return a.description.localeCompare(b.description);
  });

  const runningByCurrency = emptyCurrencyRecord();
  const ledgerRows: ReportRow[] = events.map((event) => {
    runningByCurrency[event.currency] += event.debit - event.credit;
    return {
      currency: event.currency,
      date: formatArabicDate(event.date),
      description: event.description,
      debitMinor: event.debit,
      creditMinor: event.credit,
      balanceMinor: runningByCurrency[event.currency],
    };
  });

  return {
    report: "patient-statement",
    title: "كشف حساب المريض",
    subtitle: `${patient.name} — ملف ${patient.patientNumber}${patient.phone ? ` — ${patient.phone}` : ""}`,
    periodLabel: `من فتح الملف حتى ${formatArabicDate(filters.to)}`,
    from: filters.from, to: filters.to, baseCurrency: base,
    kpis: [
      ...moneyKpis("treatment", "إجمالي قيمة العلاج", grossByCurrency),
      ...moneyKpis("discounts", "إجمالي الخصومات", discountsByCurrency, "info"),
      ...moneyKpis("paid", "إجمالي ما دُفع", paidByCurrency, "good"),
      ...moneyKpis("refunds", "المرتجعات", refundsByCurrency, "bad"),
      ...moneyKpis("balance", "الرصيد المتبقي", balanceByCurrency, balanceByCurrency[base] > 0 ? "warn" : "good"),
      { key: "lastPayment", label: "آخر دفعة", text: lastPayment ? formatArabicDate(lastPayment.date) : "—" },
      { key: "lastVisit", label: "آخر زيارة", text: formatArabicDate(lastVisit) },
    ],
    columns: [
      { key: "currency", label: "العملة" },
      { key: "date", label: "التاريخ" },
      { key: "description", label: "البيان" },
      { key: "debitMinor", label: "مدين", type: "money", currencyKey: "currency" },
      { key: "creditMinor", label: "دائن", type: "money", currencyKey: "currency" },
      { key: "balanceMinor", label: "الرصيد", type: "money", currencyKey: "currency", aggregate: "none" },
    ],
    rows: ledgerRows,
    actions: [
      { label: "نسخة الطباعة الرسمية", href: `/print/statement/${patient.patientId}?${new URLSearchParams({ from: filters.from, to: filters.to })}` },
      { label: "ملف المريض الكامل", href: `/patients/${patient.patientId}` },
    ],
    filtersLabel: "حساب المريض كاملًا حتى التاريخ المحدد · جميع العملات، كل عملة على حدة",
    notes: [
      "الرصيد = الافتتاحي بعملة الدلو + صافي فواتيره − تسوياته حتى التاريخ المحدد. الخصم داخل صافي الفاتورة.",
      "الكشف من فتح الملف؛ بداية الفترة ومرشّحات الطبيب والتخصص والخدمة وطريقة الدفع لا تستبعد حركات من حساب المريض.",
      "(P-01) الكشف دفاتر فرعية بكل عملة — رصيدٌ جارٍ لكل دلو، لا يمتد لدلوٍ آخر.",
    ],
  };
}



// ─── المواعيد ────────────────────────────────────────────────────────────────

const APPOINTMENT_STATUS_LABEL: Record<string, string> = {
  booked: "محجوز",
  arrived: "وصل",
  done: "تمّت",
  cancelled: "ملغي",
  no_show: "لم يحضر",
};

async function appointmentsReport(ctx: DbReportContext): Promise<ReportResult> {
  const { filters, base, doctors } = ctx;
  const { rows } = await ctx.q.query<{
    id: number; patient_id: number; patient_name: string; patient_number: string;
    date: string; time: string; duration_minutes: number; status: string;
    doctor_name: string | null; service_name: string | null; specialty: string | null;
    patient_confirmed: boolean;
  }>(
    `SELECT a.id, a.patient_id, p.full_name AS patient_name, p.patient_number,
            a.scheduled_date::text AS date, LEFT(a.scheduled_time::text, 5) AS time,
            a.duration_minutes, a.status, d.name AS doctor_name,
            COALESCE(s.name_ar, a.appointment_type) AS service_name,
            s.specialty,
            (a.patient_confirmed_at IS NOT NULL) AS patient_confirmed
       FROM appointments a
       JOIN patients p ON p.id = a.patient_id
       LEFT JOIN parties d ON d.id = a.doctor_id
       LEFT JOIN appointment_services s ON s.id = a.service_id
      WHERE a.scheduled_date BETWEEN $1::date AND $2::date
        AND ($3::int IS NULL OR a.doctor_id = $3::int)
        AND ($4::int IS NULL OR a.patient_id = $4::int)
        AND ($5::text IS NULL OR s.specialty = $5::text)
      ORDER BY a.scheduled_date, a.scheduled_time, a.id`,
    [filters.from, filters.to, filters.doctorId, filters.patientId, filters.specialty],
  );

  const done = rows.filter((row) => row.status === "done").length;
  // (Reports R4) قاعدةٌ واحدة لنتيجة الموعد ونسبه — تقرير المواعيد وأداء المواعيد والملخّص.
  const attended = rows.filter((row) => appointmentOutcome(row.status) === "attended").length;
  const noShow = rows.filter((row) => row.status === "no_show").length;
  const cancelled = rows.filter((row) => row.status === "cancelled").length;
  const confirmed = rows.filter((row) => row.patient_confirmed).length;
  const attendanceRate = appointmentRates({ total: rows.length, attended, noShow, cancelled }).attendanceRate;

  return {
    report: "appointments",
    title: "تقرير المواعيد",
    subtitle: "الحجوزات وحالات الحضور وعدم الحضور خلال الفترة",
    periodLabel: `${formatArabicDate(filters.from)} → ${formatArabicDate(filters.to)}`,
    from: filters.from, to: filters.to, baseCurrency: base,
    kpis: [
      countKpi("appointments", "إجمالي المواعيد", rows.length),
      countKpi("done", "تمّت", done, "good"),
      countKpi("attended", "حضروا (وصل أو تمّت)", attended, "good"),
      countKpi("no-show", "لم يحضر", noShow, noShow > 0 ? "warn" : "calm"),
      countKpi("cancelled", "ملغاة", cancelled),
      countKpi("confirmed", "أكدها المريض", confirmed, "calm"),
      { key: "attendance-rate", label: "نسبة الحضور", text: rateText(attendanceRate), tone: attendanceRate === null || attendanceRate >= 80 ? "good" : "warn" },
    ],
    columns: [
      COMMON_COLUMNS.patient,
      { key: "date", label: "التاريخ", type: "date" },
      { key: "time", label: "الوقت" },
      { key: "doctorName", label: "الطبيب" },
      { key: "serviceName", label: "نوع الموعد" },
      { key: "durationMinutes", label: "المدة (دقيقة)", type: "count" },
      { key: "statusLabel", label: "الحالة" },
      { key: "confirmedLabel", label: "تأكيد المريض" },
    ],
    rows: rows.map((row) => ({
      patientId: row.patient_id,
      patientName: row.patient_name,
      patientNumber: row.patient_number,
      date: row.date,
      time: row.time,
      doctorName: row.doctor_name ?? "—",
      serviceName: row.service_name ?? "—",
      durationMinutes: row.duration_minutes,
      statusLabel: APPOINTMENT_STATUS_LABEL[row.status] ?? row.status,
      confirmedLabel: row.patient_confirmed ? "نعم" : "لا",
    })),
    filtersLabel: filtersLabelOf(filters, doctors),
    notes: [
      "نسبة الحضور = حضر («وصل» أو «تمّت») ÷ (حضر + لم يحضر). الإلغاء والمواعيد المفتوحة خارج المقام.",
      filters.serviceId ? "فلتر «الخدمة» السريري لا يطبّق على خدمات الحجز لأنها دليل مستقل؛ استخدم التخصص والطبيب هنا." : "",
    ].filter(Boolean),
  };
}

// ─── خطط العلاج ───────────────────────────────────────────────────────────────

async function treatmentPlansReport(ctx: DbReportContext): Promise<ReportResult> {
  const { filters, base, doctors } = ctx;
  const { rows } = await ctx.q.query<{
    id: number; patient_id: number; patient_name: string; patient_number: string;
    title: string; status: string; start_date: string; specialty: string | null;
    doctor_name: string | null; base_currency: string; total_minor: string;
    consent_at: Date | null; items_count: string; done_items: string;
  }>(
    `SELECT tp.id, tp.patient_id, p.full_name AS patient_name, p.patient_number,
            tp.title, tp.status, tp.start_date::text AS start_date, tp.specialty,
            d.name AS doctor_name, tp.base_currency, tp.total_minor::text,
            tp.consent_at,
            (SELECT COUNT(*)::text FROM plan_items pi WHERE pi.plan_id = tp.id) AS items_count,
            (SELECT COUNT(*)::text FROM plan_items pi WHERE pi.plan_id = tp.id AND pi.status = 'done') AS done_items
       FROM treatment_plans tp
       JOIN patients p ON p.id = tp.patient_id
       LEFT JOIN parties d ON d.id = tp.primary_doctor_id
      WHERE tp.start_date BETWEEN $1::date AND $2::date
        AND ($3::int IS NULL OR tp.patient_id = $3::int)
        AND ($4::int IS NULL OR tp.primary_doctor_id = $4::int
             OR EXISTS (SELECT 1 FROM plan_items pi WHERE pi.plan_id = tp.id AND pi.doctor_id = $4::int))
        AND ($5::text IS NULL OR tp.specialty = $5::text
             OR EXISTS (SELECT 1 FROM plan_items pi WHERE pi.plan_id = tp.id AND pi.category = $5::text))
        AND ($6::int IS NULL OR EXISTS (SELECT 1 FROM plan_items pi WHERE pi.plan_id = tp.id AND pi.service_id = $6::int))
      ORDER BY tp.start_date DESC, tp.id DESC`,
    [filters.from, filters.to, filters.patientId, filters.doctorId, filters.specialty, filters.serviceId],
  );

  const normalized = rows
    .map((row) => {
      const currency = requireCurrency(row.base_currency, "خطة علاج", row.id);
      const totalMinor = num(row.total_minor);
      const itemsCount = num(row.items_count);
      const doneItems = num(row.done_items);
      return { ...row, currency, totalMinor, itemsCount, doneItems };
    })
    .filter((row) => filters.currency === "all" || row.currency === filters.currency);
  const valueByCurrency = emptyCurrencyRecord();
  for (const row of normalized) valueByCurrency[row.currency] += row.totalMinor;

  return {
    report: "treatment-plans",
    title: "تقرير خطط العلاج",
    subtitle: "الخطط التي بدأت خلال الفترة وتقدمها وموافقة المريض",
    periodLabel: `${formatArabicDate(filters.from)} → ${formatArabicDate(filters.to)}`,
    from: filters.from, to: filters.to, baseCurrency: base,
    kpis: [
      countKpi("plans", "خطط بدأت", normalized.length),
      countKpi("active", "جارية", normalized.filter((row) => row.status === "active").length, "calm"),
      countKpi("completed", "مكتملة", normalized.filter((row) => row.status === "completed").length, "good"),
      countKpi("consented", "بموافقة موثقة", normalized.filter((row) => row.consent_at !== null).length, "good"),
      ...moneyKpis("plans-value", "قيمة الاتفاقات", valueByCurrency, "calm"),
    ],
    columns: [
      COMMON_COLUMNS.patient,
      { key: "title", label: "الخطة" },
      { key: "startDate", label: "تاريخ البدء", type: "date" },
      { key: "doctorName", label: "الطبيب" },
      { key: "specialtyLabel", label: "التخصص" },
      { key: "statusLabel", label: "الحالة" },
      { key: "progress", label: "التقدم" },
      { key: "currency", label: "العملة" },
      { key: "totalMinor", label: "قيمة الخطة", type: "money", currencyKey: "currency" },
      { key: "consentLabel", label: "الموافقة" },
    ],
    rows: normalized.map((row) => ({
      patientId: row.patient_id,
      patientName: row.patient_name,
      patientNumber: row.patient_number,
      title: row.title,
      startDate: row.start_date,
      doctorName: row.doctor_name ?? "—",
      specialtyLabel: row.specialty ? (CATEGORY_LABEL[row.specialty] ?? row.specialty) : "عام",
      statusLabel: row.status === "active" ? "جارية" : row.status === "completed" ? "مكتملة" : row.status === "cancelled" ? "ملغاة" : row.status,
      progress: `${row.doneItems}/${row.itemsCount}`,
      currency: row.currency,
      totalMinor: row.totalMinor,
      consentLabel: row.consent_at ? "موثقة" : "غير موثقة",
    })),
    filtersLabel: filtersLabelOf(filters, doctors),
    notes: ["الفترة هنا هي تاريخ بدء الخطة؛ قيمة الخطة اتفاق وليست مديونية مستحقة."],
  };
}

// ─── المختبر ─────────────────────────────────────────────────────────────────

async function labReport(ctx: DbReportContext): Promise<ReportResult> {
  const { filters, base, doctors } = ctx;
  const { rows } = await ctx.q.query<{
    id: number; patient_id: number; patient_name: string; patient_number: string;
    work_type: string; status: string; sent_date: string; due_date: string;
    lab_name: string; doctor_name: string | null; cost_minor: string | null;
    cost_currency: string | null; remake_original_id: number | null;
  }>(
    `SELECT l.id, l.patient_id, p.full_name AS patient_name, p.patient_number,
            COALESCE(ls.name, l.work_type) AS work_type, l.status,
            l.sent_date::text AS sent_date, l.due_date::text AS due_date,
            l.lab_name, d.name AS doctor_name,
            l.cost_minor::text, l.cost_currency, l.remake_original_id
       FROM lab_orders l
       JOIN patients p ON p.id = l.patient_id
       LEFT JOIN parties d ON d.id = l.doctor_id
       LEFT JOIN lab_services ls ON ls.id = l.lab_service_id
      WHERE l.sent_date BETWEEN $1::date AND $2::date
        AND ($3::int IS NULL OR l.patient_id = $3::int)
        AND ($4::int IS NULL OR l.doctor_id = $4::int)
      ORDER BY l.due_date, l.id`,
    [filters.from, filters.to, filters.patientId, filters.doctorId],
  );

  const normalized = rows.map((row) => {
    const currency = row.cost_currency && isCurrency(row.cost_currency) ? row.cost_currency : base;
    const costMinor = row.cost_minor === null ? 0 : num(row.cost_minor);
    const open = !["received", "delivered", "cancelled"].includes(row.status);
    const daysLate = open && row.due_date < filters.to
      ? Math.max(0, Math.round((toUTC(filters.to) - toUTC(row.due_date)) / 86_400_000))
      : 0;
    return { ...row, currency, costMinor, daysLate };
  }).filter((row) => filters.currency === "all" || row.currency === filters.currency);
  const costByCurrency = emptyCurrencyRecord();
  for (const row of normalized) costByCurrency[row.currency] += row.costMinor;

  const statusLabel: Record<string, string> = {
    needed: "لم يُرسل بعد", sent: "عند المختبر", in_progress: "قيد التصنيع",
    received: "وصل العيادة", delivered: "رُكّب للمريض", remake: "إعادة تصنيع", cancelled: "ملغى",
  };

  return {
    report: "lab",
    title: "تقرير أعمال المختبر",
    subtitle: "الأعمال المرسلة خلال الفترة ومواعيدها وإعادات التصنيع وتكاليفها",
    periodLabel: `${formatArabicDate(filters.from)} → ${formatArabicDate(filters.to)}`,
    from: filters.from, to: filters.to, baseCurrency: base,
    kpis: [
      countKpi("lab-orders", "أعمال المختبر", normalized.length),
      countKpi("lab-late", "متأخرة حتى نهاية الفترة", normalized.filter((row) => row.daysLate > 0).length, "warn"),
      countKpi("lab-open-overdue", "كل المتأخر المفتوح (أيًّا كان الإرسال)", await openLabOverdueCount(ctx.q, filters.to, filters.doctorId), "bad"),
      countKpi("lab-remakes", "إعادة تصنيع", normalized.filter((row) => row.status === "remake" || row.remake_original_id !== null).length, "warn"),
      countKpi("lab-delivered", "رُكبت للمريض", normalized.filter((row) => row.status === "delivered").length, "good"),
      ...moneyKpis("lab-cost", "تكلفة المختبر", costByCurrency, "calm"),
    ],
    columns: [
      COMMON_COLUMNS.patient,
      { key: "workType", label: "العمل" },
      { key: "labName", label: "المختبر" },
      { key: "doctorName", label: "الطبيب" },
      { key: "sentDate", label: "أُرسل", type: "date" },
      { key: "dueDate", label: "الاستحقاق", type: "date" },
      { key: "statusLabel", label: "الحالة" },
      { key: "daysLate", label: "أيام التأخير", type: "count" },
      { key: "currency", label: "العملة" },
      { key: "costMinor", label: "التكلفة", type: "money", currencyKey: "currency" },
    ],
    rows: normalized.map((row) => ({
      patientId: row.patient_id,
      patientName: row.patient_name,
      patientNumber: row.patient_number,
      workType: row.work_type,
      labName: row.lab_name,
      doctorName: row.doctor_name ?? "—",
      sentDate: row.sent_date,
      dueDate: row.due_date,
      statusLabel: statusLabel[row.status] ?? row.status,
      daysLate: row.daysLate,
      currency: row.currency,
      costMinor: row.costMinor,
    })),
    filtersLabel: filtersLabelOf(filters, doctors),
    notes: [
      "التأخير يُقاس حتى نهاية الفترة المختارة للأعمال التي لم تصل/تُركب/تُلغَ.",
      "لا تُطرح تكلفة المختبر من إيراد بعملة أخرى؛ كل تكلفة تبقى في دلو عملتها.",
    ],
  };
}

// ─── المخزون ─────────────────────────────────────────────────────────────────

async function inventoryReport(ctx: DbReportContext): Promise<ReportResult> {
  const { filters, base, doctors } = ctx;
  const { rows } = await ctx.q.query<{
    id: number; name: string; unit: string; category: string; min_level: string;
    balance: string; period_in: string; period_out: string; period_adjust: string;
    movements_count: string; nearest_expiry: string | null;
  }>(
    `SELECT i.id, i.name, i.unit, i.category, i.min_level::text,
            COALESCE(SUM(CASE
              WHEN m.kind = 'out' THEN -ABS(m.qty)
              WHEN m.kind = 'adjust' THEN m.qty
              ELSE ABS(m.qty) END), 0)::text AS balance,
            COALESCE(SUM(CASE WHEN (m.created_at AT TIME ZONE $1)::date BETWEEN $2::date AND $3::date AND m.kind = 'in'
              THEN ABS(m.qty) ELSE 0 END), 0)::text AS period_in,
            COALESCE(SUM(CASE WHEN (m.created_at AT TIME ZONE $1)::date BETWEEN $2::date AND $3::date AND m.kind = 'out'
              THEN ABS(m.qty) ELSE 0 END), 0)::text AS period_out,
            COALESCE(SUM(CASE WHEN (m.created_at AT TIME ZONE $1)::date BETWEEN $2::date AND $3::date AND m.kind = 'adjust'
              THEN m.qty ELSE 0 END), 0)::text AS period_adjust,
            COUNT(m.id) FILTER (WHERE (m.created_at AT TIME ZONE $1)::date BETWEEN $2::date AND $3::date)::text AS movements_count,
            MIN(CASE WHEN m.expiry_date IS NOT NULL AND m.expiry_date >= $3::date THEN m.expiry_date::text END) AS nearest_expiry
       FROM inventory_items i
       LEFT JOIN inventory_movements m ON m.item_id = i.id
      WHERE i.is_active
      GROUP BY i.id, i.name, i.unit, i.category, i.min_level
      ORDER BY i.name`,
    [CLINIC_TIME_ZONE, filters.from, filters.to],
  );

  const normalized = rows.map((row) => {
    const balance = Number(row.balance);
    const minLevel = Number(row.min_level);
    const status = balance <= 0 ? "out" : minLevel > 0 && balance < minLevel ? "low" : "ok";
    return { ...row, balance, minLevel, status };
  });

  return {
    report: "inventory",
    title: "تقرير المخزون",
    subtitle: "الأرصدة المشتقة من الحركات وحدود إعادة الطلب وحركة الفترة",
    periodLabel: `${formatArabicDate(filters.from)} → ${formatArabicDate(filters.to)}`,
    from: filters.from, to: filters.to, baseCurrency: base,
    kpis: [
      countKpi("items", "الأصناف النشطة", normalized.length),
      countKpi("out", "منتهية", normalized.filter((row) => row.status === "out").length, "bad"),
      countKpi("low", "تحت حد الطلب", normalized.filter((row) => row.status === "low").length, "warn"),
      countKpi("moved", "أصناف تحركت بالفترة", normalized.filter((row) => num(row.movements_count) > 0).length, "calm"),
    ],
    columns: [
      { key: "name", label: "الصنف" },
      { key: "category", label: "الفئة" },
      { key: "unit", label: "الوحدة" },
      { key: "balance", label: "الرصيد", type: "count" },
      { key: "minLevel", label: "حد الطلب", type: "count" },
      { key: "statusLabel", label: "الحالة" },
      { key: "periodIn", label: "إدخال الفترة", type: "count" },
      { key: "periodOut", label: "صرف الفترة", type: "count" },
      { key: "periodAdjust", label: "تسوية الفترة", type: "count" },
      { key: "nearestExpiry", label: "أقرب صلاحية", type: "date" },
    ],
    rows: normalized.map((row) => ({
      name: row.name,
      category: row.category,
      unit: row.unit,
      balance: row.balance,
      minLevel: row.minLevel,
      statusLabel: row.status === "out" ? "منتهي" : row.status === "low" ? "تحت حد الطلب" : "متوفر",
      periodIn: Number(row.period_in),
      periodOut: Number(row.period_out),
      periodAdjust: Number(row.period_adjust),
      nearestExpiry: row.nearest_expiry ?? "",
    })),
    filtersLabel: filtersLabelOf(filters, doctors),
    notes: [
      "الرصيد ليس حقلًا مخزنًا؛ هو مجموع حركات الإدخال − الصرف + التسويات.",
      "لا نجمع كميات أصناف بوحدات مختلفة في KPI واحد حتى لا نخلط علبةً بملليلتر.",
    ],
  };
}

// ─── الموردون والمختبرات الدائنة ─────────────────────────────────────────────

async function suppliersReport(ctx: DbReportContext): Promise<ReportResult> {
  const { filters, base, doctors } = ctx;
  const { rows } = await ctx.q.query<{
    id: number; party_id: number; party_name: string; party_kind: string;
    description: string; due_date: string | null; currency: string; amount_minor: string;
    settled_minor: string; created_date: string;
  }>(
    `SELECT b.id, b.party_id, p.name AS party_name, p.kind AS party_kind,
            b.description, b.due_date::text, b.currency,
            ${payableAmountSql("b", { timeZoneParam: "$1", dateParam: "$2" })}::text AS amount_minor,
            ${payableSettledTotalSql("b", { timeZoneParam: "$1", dateParam: "$2" })}::text AS settled_minor,
            (b.created_at AT TIME ZONE $1)::date::text AS created_date
       FROM payables b
       JOIN parties p ON p.id = b.party_id
      WHERE p.kind IN ('supplier', 'lab')
        AND (b.created_at AT TIME ZONE $1)::date <= $2::date
      ORDER BY COALESCE(b.due_date, DATE '9999-12-31'), b.id`,
    [CLINIC_TIME_ZONE, filters.to],
  );

  const normalized = rows.map((row) => {
    const currency = requireCurrency(row.currency, "التزام مورد", row.id);
    const amountMinor = num(row.amount_minor);
    const settledMinor = num(row.settled_minor);
    const remainingMinor = Math.max(0, amountMinor - settledMinor);
    const overdue = remainingMinor > 0 && row.due_date !== null && row.due_date < filters.to;
    return { ...row, currency, amountMinor, settledMinor, remainingMinor, overdue };
  }).filter((row) => (filters.currency === "all" || row.currency === filters.currency) && row.remainingMinor > 0);
  const outstandingByCurrency = emptyCurrencyRecord();
  for (const row of normalized) outstandingByCurrency[row.currency] += row.remainingMinor;

  return {
    report: "suppliers",
    title: "تقرير الموردين والذمم الدائنة",
    subtitle: "الالتزامات القائمة حتى نهاية الفترة للموردين والمختبرات",
    periodLabel: `حتى ${formatArabicDate(filters.to)}`,
    from: filters.from, to: filters.to, baseCurrency: base,
    kpis: [
      countKpi("payables", "التزامات مفتوحة", normalized.length),
      countKpi("overdue", "متأخرة", normalized.filter((row) => row.overdue).length, "warn"),
      countKpi("suppliers", "جهات دائنة", new Set(normalized.map((row) => row.party_id)).size),
      ...moneyKpis("outstanding", "المتبقي المستحق", outstandingByCurrency, "bad"),
    ],
    columns: [
      { key: "partyName", label: "الجهة" },
      { key: "partyKind", label: "النوع" },
      { key: "description", label: "البيان" },
      { key: "createdDate", label: "تاريخ القيد", type: "date" },
      { key: "dueDate", label: "الاستحقاق", type: "date" },
      { key: "currency", label: "العملة" },
      { key: "amountMinor", label: "الأصل", type: "money", currencyKey: "currency" },
      { key: "settledMinor", label: "المسدّد", type: "money", currencyKey: "currency" },
      { key: "remainingMinor", label: "المتبقي", type: "money", currencyKey: "currency" },
      { key: "statusLabel", label: "الحالة" },
    ],
    rows: normalized.map((row) => ({
      partyName: row.party_name,
      partyKind: row.party_kind === "lab" ? "مختبر" : "مورّد",
      description: row.description,
      createdDate: row.created_date,
      dueDate: row.due_date ?? "",
      currency: row.currency,
      amountMinor: row.amountMinor,
      settledMinor: row.settledMinor,
      remainingMinor: row.remainingMinor,
      statusLabel: row.overdue ? "متأخر" : "مستحق",
    })),
    filtersLabel: filtersLabelOf(filters, doctors),
    notes: [
      "المتبقي = أصل الالتزام وتصحيحاته المسجّلة − تسوياته حتى نهاية الفترة، بما فيها القيود العكسية.",
      "هذا تقرير الالتزامات المفتوحة، وليس صافي كشف الجهة: لا يطرح الدفعات غير الموزّعة أو الأرصدة المقدّمة.",
      "الموردون والمختبرات يظهرون هنا؛ مستحقات الأطباء لها محرك العمولات المستقل.",
    ],
  };
}

// ─── المتابعة والاستدعاء ─────────────────────────────────────────────────────

async function recallReport(ctx: DbReportContext): Promise<ReportResult> {
  const { filters, base, doctors } = ctx;
  const openPast = await listOpenPastAppointmentsWith(ctx.q, filters.doctorId ?? null);
  const missed = await listMissedAppointmentsWith(ctx.q, filters.doctorId ?? null);
  const lapsed = await listLapsedPatientsWith(ctx.q, 6, filters.doctorId ?? null);

  const patientAllowed = (patientId: number) => !filters.patientId || filters.patientId === patientId;
  const rows: ReportRow[] = [
    ...openPast.filter((row) => patientAllowed(row.patientId)).map((row) => ({
      patientId: row.patientId,
      patientName: row.patientName,
      kind: "موعد مضى ولم يُغلق",
      referenceDate: row.scheduledDate,
      phone: row.patientPhone ?? "—",
      doctorName: row.doctorName ?? "—",
      statusLabel: `متأخر ${row.daysLate} يوم`,
    })),
    ...missed.filter((row) => patientAllowed(row.patientId)).map((row) => ({
      patientId: row.patientId,
      patientName: row.patientName,
      kind: "لم يحضر",
      referenceDate: row.referenceDate,
      phone: row.patientPhone ?? "—",
      doctorName: "—",
      statusLabel: "ينتظر متابعة",
    })),
    ...lapsed.filter((row) => patientAllowed(row.patientId)).map((row) => ({
      patientId: row.patientId,
      patientName: row.patientName,
      kind: "منقطع عن العلاج",
      referenceDate: row.referenceDate,
      phone: row.patientPhone ?? "—",
      doctorName: "—",
      statusLabel: "أكثر من ٦ أسابيع",
    })),
  ];

  return {
    report: "recall",
    title: "تقرير المتابعة والاستدعاء",
    subtitle: "قائمة العمل الحالية للمرضى الذين يحتاجون تواصلًا",
    periodLabel: "لقطة تشغيلية حالية",
    from: filters.from, to: filters.to, baseCurrency: base,
    kpis: [
      countKpi("open-past", "مواعيد معلقة", openPast.filter((row) => patientAllowed(row.patientId)).length, "warn"),
      countKpi("missed", "لم يحضروا", missed.filter((row) => patientAllowed(row.patientId)).length, "warn"),
      countKpi("lapsed", "منقطعون +٦ أسابيع", lapsed.filter((row) => patientAllowed(row.patientId)).length, "calm"),
      countKpi("recall-total", "إجمالي يحتاج متابعة", rows.length),
    ],
    columns: [
      COMMON_COLUMNS.patient,
      { key: "kind", label: "السبب" },
      { key: "referenceDate", label: "التاريخ المرجعي", type: "date" },
      { key: "phone", label: "الهاتف" },
      { key: "doctorName", label: "الطبيب" },
      { key: "statusLabel", label: "الحالة" },
    ],
    rows,
    actions: [{ label: "فتح شاشة المتابعة", href: "/recall" }],
    filtersLabel: filtersLabelOf(filters, doctors),
    notes: [
      "هذا التقرير لقطة تشغيلية حالية ويستخدم نفس مصدر شاشة المتابعة؛ فلاتر الفترة لا تعيد كتابة تاريخ المتابعة.",
      "المنقطع = مضى على آخر نشاطه أكثر من ٦ أسابيع ولا يملك موعدًا قادمًا، مع مهلة عدم الإزعاج بعد الاستدعاء.",
    ],
  };
}

// ─── (Reports R4) ذكاء العيادة ───────────────────────────────────────────────
//
// كل تقرير هنا من بيانات النظام الحالية فقط: لا حقلٌ مخترع ولا مقامٌ وهمي. ما لا
// يمكن حسابه بدقة يُعرض «—» مع ملاحظة، لا رقمًا يبدو صحيحًا. والمال بدلو عملته دائمًا.

const WEEKDAY_LABEL = ["الأحد", "الإثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"];

/** نتيجة الموعد — قاعدةٌ واحدة لتقرير المواعيد وأداء المواعيد وملخّص العيادة. */
export type AppointmentOutcome = "attended" | "no_show" | "cancelled" | "open";

export function appointmentOutcome(status: string): AppointmentOutcome {
  if (status === "done" || status === "arrived") return "attended";
  if (status === "no_show") return "no_show";
  if (status === "cancelled") return "cancelled";
  return "open";
}

function percentOf(part: number, whole: number): number | null {
  return whole > 0 ? Math.round((part / whole) * 1000) / 10 : null;
}

/**
 * نسب المواعيد:
 * - الحضور = حضر ÷ (حضر + لم يحضر) — الإلغاء والمواعيد المفتوحة خارج المقام.
 * - عدم الحضور = لم يحضر ÷ (حضر + لم يحضر).
 * - الإلغاء = ملغي ÷ كل المواعيد.
 */
export function appointmentRates(counts: { total: number; attended: number; noShow: number; cancelled: number }) {
  const decided = counts.attended + counts.noShow;
  return {
    attendanceRate: percentOf(counts.attended, decided),
    noShowRate: percentOf(counts.noShow, decided),
    cancellationRate: percentOf(counts.cancelled, counts.total),
  };
}

function rateText(value: number | null): string {
  return value === null ? "—" : `${value}٪`;
}

/** رابط التقرير التفصيلي لنفس الفترة وفلاتر الطبيب/التخصص — Drill-down من بطاقة. */
function drillHref(ctx: ReportContext, section: string, report: string, extra: Record<string, string> = {}): string {
  const params = new URLSearchParams({ section, report, preset: "custom", from: ctx.filters.from, to: ctx.filters.to });
  if (ctx.filters.doctorId) params.set("doctorId", String(ctx.filters.doctorId));
  if (ctx.filters.specialty) params.set("specialty", ctx.filters.specialty);
  for (const [key, value] of Object.entries(extra)) params.set(key, value);
  return `/reports?${params.toString()}`;
}

function kpiOf(result: ReportResult, key: string): KpiItem | undefined {
  return result.kpis.find((kpi) => kpi.key === key);
}

function withHref(kpis: KpiItem[], href: string): KpiItem[] {
  return kpis.map((kpi) => ({ ...kpi, href }));
}

/** عدد أعمال المختبر المفتوحة المتأخرة حتى يومٍ ما — لتقرير المختبر وملخّص العيادة معًا. */
async function openLabOverdueCount(q: Pick<DbClient, "query">, asOf: string, doctorId: number | null): Promise<number> {
  const { rows } = await q.query<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM lab_orders l
      WHERE l.status NOT IN ('received', 'delivered', 'cancelled')
        AND l.due_date < $1::date
        AND ($2::int IS NULL OR l.doctor_id = $2::int)`,
    [asOf, doctorId],
  );
  return num(rows[0]?.n);
}

// ─── 1. ملخّص العيادة ───────────────────────────────────────────────────────

async function practiceOverviewReport(ctx: DbReportContext): Promise<ReportResult> {
  const { filters, base, doctors } = ctx;
  const { from, to } = filters;
  /* كل رقمٍ هنا من المُنشئ نفسه الذي يخدم تقريره التفصيلي — فالبطاقة وتقريرها لا يختلفان. */
  const summary = periodSummary(ctx, from, to);
  const [patients, appointments, plans, recall, labOverdue] = await Promise.all([
    Promise.resolve(patientsReport(ctx)),
    appointmentsReport(ctx),
    treatmentPlansReport(ctx),
    recallReport(ctx),
    openLabOverdueCount(ctx.q, to, filters.doctorId),
  ]);

  const count = (result: ReportResult, key: string) => kpiOf(result, key)?.count ?? 0;
  const kpis: KpiItem[] = [
    { ...countKpi("new", "مرضى جدد", count(patients, "new"), "good"), href: drillHref(ctx, "operational", "patients") },
    { ...countKpi("visits", "الزيارات", summary.visits), href: drillHref(ctx, "operational", "visits") },
    { ...countKpi("appointments", "المواعيد", count(appointments, "appointments")), href: drillHref(ctx, "operational", "appointments") },
    { ...countKpi("attended", "حضروا", count(appointments, "attended"), "good"), href: drillHref(ctx, "operational", "appointments", { group: "statusLabel" }) },
    { ...countKpi("no-show", "لم يحضروا", count(appointments, "no-show"), count(appointments, "no-show") > 0 ? "warn" : "calm"), href: drillHref(ctx, "operational", "appointments", { group: "statusLabel" }) },
    { ...countKpi("cancelled", "مواعيد ملغاة", count(appointments, "cancelled")), href: drillHref(ctx, "operational", "appointments", { group: "statusLabel" }) },
    ...withHref(moneyKpis("production", "الإنتاج (قيمة الخدمات)", summary.invoicedByCurrency), drillHref(ctx, "financial", "services")),
    ...withHref(moneyKpis("collected", "التسويات بعملة الحساب", summary.collectedByCurrency, "good",
      "التفاصيل تفتح سندات التحصيل بعملتها الأصلية؛ قد تختلف عن عملة تسوية الحساب"), drillHref(ctx, "financial", "collections")),
    ...withHref(moneyKpis("outstanding", "المستحقات القائمة", summary.outstandingEnd, "warn"), drillHref(ctx, "receivables", "debt", { debtMode: "outstanding" })),
    { ...countKpi("plans", "خطط علاج بدأت", count(plans, "plans")), href: drillHref(ctx, "clinical", "treatment-plans") },
    { ...countKpi("plans-active", "خطط جارية منها", count(plans, "active"), "calm"), href: drillHref(ctx, "clinical", "treatment-plans", { group: "statusLabel" }) },
    { ...countKpi("lab-overdue", "أعمال مختبر متأخرة", labOverdue, labOverdue > 0 ? "bad" : "calm"), href: drillHref(ctx, "clinical", "lab", { sort: "daysLate:desc" }) },
    { ...countKpi("recall", "يحتاجون متابعة", count(recall, "recall-total"), "warn"), href: drillHref(ctx, "operational", "recall") },
  ];

  let comparison: ReportResult["comparison"];
  const previous = comparisonRange(from, to, filters.compare);
  if (previous) {
    const before = periodSummary(ctx, previous.from, previous.to);
    const change = (current: number, prior: number) => (prior === 0 ? null : Math.round(((current - prior) / Math.abs(prior)) * 1000) / 10);
    const entries: ComparisonEntry[] = [
      { label: "الزيارات", currentMinor: summary.visits, previousMinor: before.visits, changePercent: change(summary.visits, before.visits), count: true },
      { label: "مرضى جدد (بحركة مالية أو زيارة)", currentMinor: summary.newPatients, previousMinor: before.newPatients, changePercent: change(summary.newPatients, before.newPatients), count: true },
    ];
    for (const currency of CURRENCIES) {
      if (summary.invoicedByCurrency[currency] !== 0 || before.invoicedByCurrency[currency] !== 0) {
        entries.push({ label: `الإنتاج (${currency})`, currency, currentMinor: summary.invoicedByCurrency[currency], previousMinor: before.invoicedByCurrency[currency], changePercent: change(summary.invoicedByCurrency[currency], before.invoicedByCurrency[currency]) });
      }
      if (summary.collectedByCurrency[currency] !== 0 || before.collectedByCurrency[currency] !== 0) {
        entries.push({ label: `التحصيل (${currency})`, currency, currentMinor: summary.collectedByCurrency[currency], previousMinor: before.collectedByCurrency[currency], changePercent: change(summary.collectedByCurrency[currency], before.collectedByCurrency[currency]) });
      }
    }
    comparison = { title: previous.label, entries };
  }

  // الاتجاه اليومي داخل الفترة (بحدٍّ أعلى ٩٢ يومًا) — من الأحداث نفسها لا من «آخر زيارة».
  const { rows: daily } = await ctx.q.query<{
    day: string; new_patients: string; visits: string; appointments: string; attended: string; no_show: string; cancelled: string;
  }>(
    `WITH days AS (
       SELECT d::date AS day FROM generate_series($2::date, LEAST($3::date, $2::date + 91), INTERVAL '1 day') d
     )
     SELECT days.day::text AS day,
            (SELECT COUNT(*) FROM patients p WHERE (p.created_at AT TIME ZONE $1)::date = days.day)::text AS new_patients,
            (SELECT COUNT(*) FROM visits v WHERE (v.arrived_at AT TIME ZONE $1)::date = days.day
               AND ($4::int IS NULL OR v.doctor_id = $4::int))::text AS visits,
            (SELECT COUNT(*) FROM appointments a WHERE a.scheduled_date = days.day
               AND ($4::int IS NULL OR a.doctor_id = $4::int))::text AS appointments,
            (SELECT COUNT(*) FROM appointments a WHERE a.scheduled_date = days.day AND a.status IN ('done', 'arrived')
               AND ($4::int IS NULL OR a.doctor_id = $4::int))::text AS attended,
            (SELECT COUNT(*) FROM appointments a WHERE a.scheduled_date = days.day AND a.status = 'no_show'
               AND ($4::int IS NULL OR a.doctor_id = $4::int))::text AS no_show,
            (SELECT COUNT(*) FROM appointments a WHERE a.scheduled_date = days.day AND a.status = 'cancelled'
               AND ($4::int IS NULL OR a.doctor_id = $4::int))::text AS cancelled
       FROM days ORDER BY days.day`,
    [CLINIC_TIME_ZONE, from, to, filters.doctorId],
  );

  return {
    report: "practice-overview",
    title: "ملخّص العيادة",
    subtitle: "أهم مؤشرات الفترة — اضغط أي بطاقة لفتح تقريرها التفصيلي بنفس الفترة",
    periodLabel: `${formatArabicDate(from)} → ${formatArabicDate(to)}`,
    from, to, baseCurrency: base,
    kpis,
    comparison,
    columns: [
      { key: "day", label: "اليوم", type: "date" },
      { key: "weekday", label: "اليوم من الأسبوع" },
      { key: "newPatients", label: "مرضى جدد", type: "count" },
      { key: "visits", label: "زيارات", type: "count" },
      { key: "appointments", label: "مواعيد", type: "count" },
      { key: "attended", label: "حضروا", type: "count" },
      { key: "noShow", label: "لم يحضروا", type: "count" },
      { key: "cancelled", label: "ملغاة", type: "count" },
    ],
    rows: daily.map((row) => ({
      day: row.day,
      weekday: WEEKDAY_LABEL[new Date(`${row.day}T12:00:00Z`).getUTCDay()],
      newPatients: num(row.new_patients),
      visits: num(row.visits),
      appointments: num(row.appointments),
      attended: num(row.attended),
      noShow: num(row.no_show),
      cancelled: num(row.cancelled),
    })),
    filtersLabel: filtersLabelOf(filters, doctors),
    notes: [
      "كل بطاقة محسوبة بالمُنشئ نفسه الذي يخدم تقريرها التفصيلي — فالرقمان متطابقان دائمًا.",
      "الإنتاج = صافي الفواتير بعد الخصم لكل عملة؛ التحصيل والمستحقات لكل عملة على حدة ولا تُجمع العملات.",
      "أعمال المختبر المتأخرة: كل عملٍ لم يصل ولم يُركّب ولم يُلغَ وتجاوز تاريخ استحقاقه حتى نهاية الفترة.",
      "الاتجاه اليومي يعرض حتى ٩٢ يومًا من بداية الفترة؛ للفترات الأطول استخدم تقرير الاتجاهات الشهري.",
    ],
  };
}

// ─── 2. استغلال الأطباء ─────────────────────────────────────────────────────

async function providerUtilizationReport(ctx: DbReportContext): Promise<ReportResult> {
  const { filters, base, doctors } = ctx;
  const { from, to } = filters;
  const { rows: appointmentRows } = await ctx.q.query<{
    doctor_id: number; total: string; attended: string; no_show: string; cancelled: string;
    booked_minutes: string; patients: string;
  }>(
    `SELECT a.doctor_id,
            COUNT(*)::text AS total,
            COUNT(*) FILTER (WHERE a.status IN ('done', 'arrived'))::text AS attended,
            COUNT(*) FILTER (WHERE a.status = 'no_show')::text AS no_show,
            COUNT(*) FILTER (WHERE a.status = 'cancelled')::text AS cancelled,
            COALESCE(SUM(a.duration_minutes) FILTER (WHERE a.status <> 'cancelled'), 0)::text AS booked_minutes,
            COUNT(DISTINCT a.patient_id)::text AS patients
       FROM appointments a
      WHERE a.doctor_id IS NOT NULL AND a.scheduled_date BETWEEN $1::date AND $2::date
      GROUP BY a.doctor_id`,
    [from, to],
  );
  const appointmentsBy = new Map(appointmentRows.map((row) => [row.doctor_id, row]));

  // الزيارات من سجلها: دقائق الكرسي الفعلية = الجلوس → الانتهاء حين يُسجَّلان كلاهما.
  const visitsBy = new Map<number, { visits: number; timed: number; chairMinutes: number; patients: Set<number> }>();
  for (const visit of ctx.visits) {
    if (visit.date < from || visit.date > to || visit.doctorId === null) continue;
    const entry = visitsBy.get(visit.doctorId) ?? { visits: 0, timed: 0, chairMinutes: 0, patients: new Set<number>() };
    entry.visits += 1;
    if (visit.patientId !== null) entry.patients.add(visit.patientId);
    const minutes = minutesBetween(visit.seatedAt, visit.finishedAt);
    if (minutes !== null && minutes > 0 && minutes <= 720) {
      entry.timed += 1;
      entry.chairMinutes += minutes;
    }
    visitsBy.set(visit.doctorId, entry);
  }

  // الإنتاج من بنوده (RPT-11) والتحصيل من إسناد البنود — القاعدتان نفسهما في تقرير الطبيب.
  const production = new Map<number, Record<Currency, number>>();
  for (const patient of ctx.movements) {
    for (const invoice of patient.invoices) {
      if (invoice.date < from || invoice.date > to) continue;
      for (const line of invoice.lines) {
        if (line.doctorId === null) continue;
        const record = production.get(line.doctorId) ?? emptyCurrencyRecord();
        record[invoice.currency] += line.netMinor;
        production.set(line.doctorId, record);
      }
    }
  }
  const money = attributeContext<number>(ctx, (line) => line.doctorId);

  const rows: ReportRow[] = [];
  for (const [doctorId, doctorName] of doctors) {
    if (filters.doctorId && doctorId !== filters.doctorId) continue;
    const appointments = appointmentsBy.get(doctorId);
    const visits = visitsBy.get(doctorId);
    const produced = production.get(doctorId) ?? emptyCurrencyRecord();
    const collected = money.collected.get(doctorId) ?? emptyCurrencyRecord();
    if (!appointments && !visits && CURRENCIES.every((currency) => produced[currency] === 0 && collected[currency] === 0)) continue;
    const total = num(appointments?.total);
    const attended = num(appointments?.attended);
    const noShow = num(appointments?.no_show);
    const cancelled = num(appointments?.cancelled);
    const rates = appointmentRates({ total, attended, noShow, cancelled });
    rows.push({
      doctorId,
      doctorName,
      appointments: total,
      attended,
      noShow,
      noShowRate: rates.noShowRate,
      visits: visits?.visits ?? 0,
      patients: visits ? visits.patients.size : num(appointments?.patients),
      bookedMinutes: num(appointments?.booked_minutes),
      chairMinutes: visits?.chairMinutes ?? 0,
      avgVisitMinutes: visits && visits.timed > 0 ? Math.round(visits.chairMinutes / visits.timed) : null,
      productionText: moneyRecordText(produced),
      collectedText: moneyRecordText(collected),
      utilization: "—",
    });
  }
  rows.sort((a, b) => Number(b.visits) - Number(a.visits));

  const sum = (key: string) => rows.reduce((total, row) => total + Number(row[key] ?? 0), 0);
  return {
    report: "provider-utilization",
    title: "استغلال الأطباء",
    subtitle: "المواعيد والزيارات ودقائق الكرسي والإنتاج والتحصيل لكل طبيب",
    periodLabel: `${formatArabicDate(from)} → ${formatArabicDate(to)}`,
    from, to, baseCurrency: base,
    kpis: [
      countKpi("doctors", "أطباء عملوا", rows.length),
      countKpi("appointments", "مواعيد", sum("appointments")),
      countKpi("visits", "زيارات", sum("visits")),
      countKpi("booked-minutes", "دقائق محجوزة", sum("bookedMinutes")),
      countKpi("chair-minutes", "دقائق كرسي فعلية", sum("chairMinutes"), "good"),
    ],
    columns: [
      { key: "doctorName", label: "الطبيب" },
      { key: "appointments", label: "مواعيد", type: "count" },
      { key: "attended", label: "حضروا", type: "count" },
      { key: "noShow", label: "لم يحضروا", type: "count" },
      { key: "noShowRate", label: "عدم الحضور", type: "percent" },
      { key: "visits", label: "زيارات", type: "count" },
      { key: "patients", label: "مرضى", type: "count" },
      { key: "bookedMinutes", label: "دقائق محجوزة", type: "count" },
      { key: "chairMinutes", label: "دقائق كرسي فعلية", type: "count" },
      { key: "avgVisitMinutes", label: "متوسط الزيارة (د)", type: "count" },
      { key: "productionText", label: "الإنتاج" },
      { key: "collectedText", label: "المحصّل من أعماله" },
      { key: "utilization", label: "نسبة الاستغلال" },
    ],
    rows,
    actions: [{ label: "إنتاجية الأطباء المالية", href: drillHref(ctx, "doctors", "doctor") }],
    filtersLabel: filtersLabelOf(filters, doctors),
    notes: [
      "نسبة الاستغلال لا تُحسب: النظام لا يسجّل ساعات عمل لكل طبيب، ولن نخترع مقامًا. استغلال الكراسي في تقريره المستقل بساعات المركز.",
      "دقائق الكرسي الفعلية = من الجلوس إلى الانتهاء في الزيارات التي سُجّل فيها الوقتان (حتى ١٢ ساعة للزيارة).",
      "الإنتاج نصيب بنوده من صافي الفواتير؛ والمحصّل من أعماله بقاعدة FIFO لمحرك العمولات — كل عملة على حدة.",
      "عدم الحضور = لم يحضر ÷ (حضر + لم يحضر)؛ والمواعيد المفتوحة والملغاة خارج المقام.",
    ],
  };
}

// ─── 3. استغلال الكراسي ─────────────────────────────────────────────────────

function minutesOfShift(start: string, end: string): number {
  const toMinutes = (value: string) => {
    const [hours, minutes] = value.split(":").map(Number);
    return Number.isFinite(hours) && Number.isFinite(minutes) ? hours * 60 + minutes : NaN;
  };
  const span = toMinutes(end) - toMinutes(start);
  return Number.isFinite(span) && span > 0 ? span : 0;
}

async function chairUtilizationReport(ctx: DbReportContext): Promise<ReportResult> {
  const { filters, base, doctors } = ctx;
  const { from, to } = filters;
  const capacity = await loadCapacityContextWith(ctx.q);
  const dailyMinutes = capacity.shifts.reduce((sum, shift) => sum + minutesOfShift(shift.start, shift.end), 0);

  const pool = ctx.q;
  const [operatingDays, booked, occupied] = await Promise.all([
    pool.query<{ days: string }>(
      `SELECT COUNT(*)::text AS days FROM (
         SELECT a.scheduled_date AS day FROM appointments a
          WHERE a.scheduled_date BETWEEN $2::date AND $3::date AND a.status <> 'cancelled'
         UNION
         SELECT (v.arrived_at AT TIME ZONE $1)::date FROM visits v
          WHERE (v.arrived_at AT TIME ZONE $1)::date BETWEEN $2::date AND $3::date
       ) d`,
      [CLINIC_TIME_ZONE, from, to],
    ),
    pool.query<{ chair: number | null; minutes: string; appointments: string }>(
      `SELECT a.chair_no AS chair, COALESCE(SUM(a.duration_minutes), 0)::text AS minutes, COUNT(*)::text AS appointments
         FROM appointments a
        WHERE a.scheduled_date BETWEEN $1::date AND $2::date
          AND a.status <> 'cancelled' AND a.occupies_chair
        GROUP BY a.chair_no`,
      [from, to],
    ),
    pool.query<{ chair: number | null; minutes: string; visits: string; timed: string }>(
      `SELECT v.chair,
              COALESCE(SUM(LEAST(EXTRACT(EPOCH FROM (v.finished_at - v.seated_at)) / 60, 720))
                FILTER (WHERE v.seated_at IS NOT NULL AND v.finished_at > v.seated_at), 0)::text AS minutes,
              COUNT(*)::text AS visits,
              COUNT(*) FILTER (WHERE v.seated_at IS NOT NULL AND v.finished_at > v.seated_at)::text AS timed
         FROM visits v
        WHERE (v.arrived_at AT TIME ZONE $1)::date BETWEEN $2::date AND $3::date
        GROUP BY v.chair`,
      [CLINIC_TIME_ZONE, from, to],
    ),
  ]);
  const days = num(operatingDays.rows[0]?.days);
  const available = dailyMinutes * days;
  const bookedBy = new Map(booked.rows.map((row) => [row.chair, row]));
  const occupiedBy = new Map(occupied.rows.map((row) => [row.chair, row]));

  const rows: ReportRow[] = [];
  let untimed = 0;
  const chairs = [...Array.from({ length: capacity.chairs }, (_, index) => index + 1)];
  for (const chair of [...chairs, null]) {
    const bookedRow = bookedBy.get(chair);
    const occupiedRow = occupiedBy.get(chair);
    if (chair === null && !bookedRow && !occupiedRow) continue;
    const occupiedMinutes = Math.round(num(occupiedRow?.minutes));
    const bookedMinutes = num(bookedRow?.minutes);
    untimed += num(occupiedRow?.visits) - num(occupiedRow?.timed);
    const hasDenominator = chair !== null && available > 0;
    rows.push({
      chair: chair === null ? "غير مسند لكرسي" : `كرسي ${chair}`,
      availableMinutes: hasDenominator ? available : null,
      bookedMinutes,
      occupiedMinutes,
      idleMinutes: hasDenominator ? Math.max(0, available - occupiedMinutes) : null,
      bookedRate: hasDenominator ? percentOf(bookedMinutes, available) : null,
      utilization: hasDenominator ? percentOf(occupiedMinutes, available) : null,
      appointments: num(bookedRow?.appointments),
      visits: num(occupiedRow?.visits),
    });
  }

  const totalOccupied = rows.filter((row) => row.availableMinutes !== null).reduce((sum, row) => sum + Number(row.occupiedMinutes), 0);
  const totalAvailable = available * capacity.chairs;
  return {
    report: "chair-utilization",
    title: "استغلال الكراسي",
    subtitle: "الدقائق المتاحة والمحجوزة والمشغولة فعلًا والفارغة لكل كرسي",
    periodLabel: `${formatArabicDate(from)} → ${formatArabicDate(to)}`,
    from, to, baseCurrency: base,
    kpis: [
      countKpi("chairs", "الكراسي", capacity.chairs),
      countKpi("operating-days", "أيام تشغيل", days),
      countKpi("daily-minutes", "دقائق الدوام اليومي", dailyMinutes),
      { key: "utilization", label: "استغلال المركز", text: rateText(percentOf(totalOccupied, totalAvailable)), tone: "info" },
      countKpi("untimed", "زيارات بلا وقت جلوس/انتهاء", untimed, untimed > 0 ? "warn" : "calm",
        "لا تدخل دقائق الإشغال — سجّل الجلوس والانتهاء من شاشة الصالة"),
    ],
    columns: [
      { key: "chair", label: "الكرسي" },
      { key: "availableMinutes", label: "دقائق متاحة", type: "count" },
      { key: "bookedMinutes", label: "دقائق محجوزة", type: "count" },
      { key: "occupiedMinutes", label: "دقائق مشغولة فعلًا", type: "count" },
      { key: "idleMinutes", label: "دقائق فارغة", type: "count" },
      { key: "bookedRate", label: "نسبة الحجز", type: "percent" },
      { key: "utilization", label: "نسبة الاستغلال", type: "percent" },
      { key: "appointments", label: "مواعيد", type: "count" },
      { key: "visits", label: "زيارات", type: "count" },
    ],
    rows,
    filtersLabel: filtersLabelOf(filters, doctors),
    notes: [
      "المتاح = دقائق الدوام من الإعدادات (الوردية الأولى + الثانية إن وُجدت) × أيام التشغيل الفعلية.",
      "يوم التشغيل = يومٌ فيه موعدٌ غير ملغى أو زيارة مسجّلة — فأيام العطلة لا تُحسب فراغًا وهميًّا.",
      "المشغول فعلًا = الجلوس → الانتهاء في الزيارات المسجّلة على الكرسي؛ الزيارة بلا وقتين لا تُخمَّن.",
      "«غير مسند لكرسي» بلا نسبة: لا مقام له.",
    ],
  };
}

// ─── 4. أداء المواعيد ───────────────────────────────────────────────────────

async function appointmentPerformanceReport(ctx: DbReportContext): Promise<ReportResult> {
  const { filters, base, doctors } = ctx;
  const { from, to } = filters;
  const { rows } = await ctx.q.query<{
    status: string; doctor_name: string | null; service_name: string | null; weekday: number; hour: number;
  }>(
    `SELECT a.status, d.name AS doctor_name, COALESCE(s.name_ar, a.appointment_type) AS service_name,
            EXTRACT(DOW FROM a.scheduled_date)::int AS weekday, EXTRACT(HOUR FROM a.scheduled_time)::int AS hour
       FROM appointments a
       LEFT JOIN parties d ON d.id = a.doctor_id
       LEFT JOIN appointment_services s ON s.id = a.service_id
      WHERE a.scheduled_date BETWEEN $1::date AND $2::date
        AND ($3::int IS NULL OR a.doctor_id = $3::int)
        AND ($4::int IS NULL OR a.patient_id = $4::int)
        AND ($5::text IS NULL OR s.specialty = $5::text)`,
    [from, to, filters.doctorId, filters.patientId, filters.specialty],
  );

  type Bucket = { total: number; attended: number; noShow: number; cancelled: number; open: number };
  const empty = (): Bucket => ({ total: 0, attended: 0, noShow: 0, cancelled: 0, open: 0 });
  const add = (bucket: Bucket, outcome: AppointmentOutcome) => {
    bucket.total += 1;
    if (outcome === "attended") bucket.attended += 1;
    else if (outcome === "no_show") bucket.noShow += 1;
    else if (outcome === "cancelled") bucket.cancelled += 1;
    else bucket.open += 1;
  };
  const overall = empty();
  const dims = new Map<string, Map<string, Bucket>>();
  const dimensionOrder = ["الطبيب", "الخدمة", "يوم الأسبوع", "الفترة الزمنية"];
  for (const dimension of dimensionOrder) dims.set(dimension, new Map());
  for (const row of rows) {
    const outcome = appointmentOutcome(row.status);
    add(overall, outcome);
    const band = Math.floor(row.hour / 2) * 2;
    const keys: [string, string][] = [
      ["الطبيب", row.doctor_name ?? "بلا طبيب"],
      ["الخدمة", row.service_name ?? "غير محددة"],
      ["يوم الأسبوع", `${row.weekday}:${WEEKDAY_LABEL[row.weekday] ?? "—"}`],
      ["الفترة الزمنية", `${String(band).padStart(2, "0")}:00–${String(band + 2).padStart(2, "0")}:00`],
    ];
    for (const [dimension, value] of keys) {
      const map = dims.get(dimension)!;
      const bucket = map.get(value) ?? empty();
      add(bucket, outcome);
      map.set(value, bucket);
    }
  }

  const output: ReportRow[] = [];
  for (const dimension of dimensionOrder) {
    const entries = [...dims.get(dimension)!.entries()];
    entries.sort(([a], [b]) => (dimension === "الطبيب" || dimension === "الخدمة" ? a.localeCompare(b, "ar") : a.localeCompare(b)));
    for (const [value, bucket] of entries) {
      const rates = appointmentRates(bucket);
      output.push({
        dimension,
        value: dimension === "يوم الأسبوع" ? value.split(":")[1] : value,
        total: bucket.total,
        attended: bucket.attended,
        noShow: bucket.noShow,
        cancelled: bucket.cancelled,
        open: bucket.open,
        attendanceRate: rates.attendanceRate,
        noShowRate: rates.noShowRate,
        cancellationRate: rates.cancellationRate,
      });
    }
  }
  const rates = appointmentRates(overall);
  return {
    report: "appointment-performance",
    title: "أداء المواعيد",
    subtitle: "الحضور وعدم الحضور والإلغاء — حسب الطبيب والخدمة ويوم الأسبوع والفترة الزمنية",
    periodLabel: `${formatArabicDate(from)} → ${formatArabicDate(to)}`,
    from, to, baseCurrency: base,
    kpis: [
      countKpi("booked", "مواعيد الفترة", overall.total),
      countKpi("attended", "حضروا", overall.attended, "good"),
      countKpi("no-show", "لم يحضروا", overall.noShow, overall.noShow > 0 ? "warn" : "calm"),
      countKpi("cancelled", "ملغاة", overall.cancelled),
      countKpi("open", "مفتوحة (لم تُغلق بعد)", overall.open, "info"),
      { key: "attendance-rate", label: "نسبة الحضور", text: rateText(rates.attendanceRate), tone: "good" },
      { key: "no-show-rate", label: "نسبة عدم الحضور", text: rateText(rates.noShowRate), tone: "warn" },
      { key: "cancellation-rate", label: "نسبة الإلغاء", text: rateText(rates.cancellationRate) },
    ],
    columns: [
      { key: "dimension", label: "البُعد" },
      { key: "value", label: "القيمة" },
      { key: "total", label: "المواعيد", type: "count" },
      { key: "attended", label: "حضروا", type: "count" },
      { key: "noShow", label: "لم يحضروا", type: "count" },
      { key: "cancelled", label: "ملغاة", type: "count" },
      { key: "open", label: "مفتوحة", type: "count" },
      { key: "attendanceRate", label: "الحضور", type: "percent" },
      { key: "noShowRate", label: "عدم الحضور", type: "percent" },
      { key: "cancellationRate", label: "الإلغاء", type: "percent" },
    ],
    rows: output,
    actions: [{ label: "قائمة المواعيد", href: drillHref(ctx, "operational", "appointments") }],
    filtersLabel: filtersLabelOf(filters, doctors),
    notes: [
      "حضر = «وصل» أو «تمّت». الحضور وعدم الحضور ÷ (حضر + لم يحضر)؛ الإلغاء ÷ كل المواعيد.",
      "«مفتوحة» = محجوزة لم تُغلق بعد (مستقبلية أو فائتة لم تُسجَّل نتيجتها) — خارج مقام الحضور.",
      "جمّع حسب «البُعد» لعرض كل تقسيمٍ منفصلًا. تحليل أسباب الإلغاء مؤجل حتى يُسجَّل سبب إلغاء معتمد.",
    ],
  };
}

// ─── 5. ذكاء خطط العلاج ─────────────────────────────────────────────────────

interface PlanIntelligenceRow {
  id: number; status: string; consented: boolean; currency: Currency; totalMinor: number; executedMinor: number;
  doctorName: string; specialty: string;
}

async function loadPlanIntelligence(ctx: DbReportContext): Promise<PlanIntelligenceRow[]> {
  const { filters } = ctx;
  const { rows } = await ctx.q.query<{
    id: number; status: string; consent_at: Date | null; base_currency: string; total_minor: string;
    executed_minor: string; doctor_name: string | null; specialty: string | null;
  }>(
    `SELECT tp.id, tp.status, tp.consent_at, tp.base_currency, tp.total_minor::text,
            COALESCE((SELECT SUM(GREATEST(pi.quantity, 0) * GREATEST(pi.unit_price_minor, 0))
                        FROM plan_items pi WHERE pi.plan_id = tp.id AND pi.status = 'done'), 0)::text AS executed_minor,
            d.name AS doctor_name, tp.specialty
       FROM treatment_plans tp
       LEFT JOIN parties d ON d.id = tp.primary_doctor_id
      WHERE tp.start_date BETWEEN $1::date AND $2::date
        AND ($3::int IS NULL OR tp.patient_id = $3::int)
        AND ($4::int IS NULL OR tp.primary_doctor_id = $4::int
             OR EXISTS (SELECT 1 FROM plan_items pi WHERE pi.plan_id = tp.id AND pi.doctor_id = $4::int))
        AND ($5::text IS NULL OR tp.specialty = $5::text
             OR EXISTS (SELECT 1 FROM plan_items pi WHERE pi.plan_id = tp.id AND pi.category = $5::text))`,
    [filters.from, filters.to, filters.patientId, filters.doctorId, filters.specialty],
  );
  return rows.map((row) => {
    const totalMinor = num(row.total_minor);
    return {
      id: row.id,
      status: row.status,
      consented: row.consent_at !== null,
      currency: requireCurrency(row.base_currency, "خطة علاج", row.id),
      totalMinor,
      // المنفّذ = بنود «تمّت» بسعرها، ولا يتجاوز قيمة الخطة المتفق عليها.
      executedMinor: Math.min(totalMinor, num(row.executed_minor)),
      doctorName: row.doctor_name ?? "بلا طبيب رئيسي",
      specialty: row.specialty ? (CATEGORY_LABEL[row.specialty] ?? row.specialty) : "عام",
    };
  }).filter((row) => filters.currency === "all" || row.currency === filters.currency);
}

async function planIntelligenceReport(ctx: DbReportContext): Promise<ReportResult> {
  const { filters, base, doctors } = ctx;
  const plans = await loadPlanIntelligence(ctx);
  const unscheduled = await unscheduledTreatmentRows(ctx);
  const byStatus = (status: string) => plans.filter((plan) => plan.status === status).length;
  const approved = plans.filter((plan) => plan.consented).length;
  const value = emptyCurrencyRecord();
  const executed = emptyCurrencyRecord();
  for (const plan of plans) {
    value[plan.currency] += plan.totalMinor;
    executed[plan.currency] += plan.executedMinor;
  }
  const remaining = emptyCurrencyRecord();
  for (const currency of CURRENCIES) remaining[currency] = value[currency] - executed[currency];

  const rows: ReportRow[] = [];
  for (const [dimension, keyOf] of [
    ["الطبيب", (plan: PlanIntelligenceRow) => plan.doctorName],
    ["التخصص", (plan: PlanIntelligenceRow) => plan.specialty],
  ] as const) {
    const groups = new Map<string, PlanIntelligenceRow[]>();
    for (const plan of plans) {
      const key = `${keyOf(plan)}::${plan.currency}`;
      groups.set(key, [...(groups.get(key) ?? []), plan]);
    }
    for (const [key, group] of [...groups.entries()].sort(([a], [b]) => a.localeCompare(b, "ar"))) {
      const [name, currency] = key.split("::");
      const groupValue = group.reduce((sum, plan) => sum + plan.totalMinor, 0);
      const groupExecuted = group.reduce((sum, plan) => sum + plan.executedMinor, 0);
      rows.push({
        dimension,
        name,
        currency,
        plans: group.length,
        approved: group.filter((plan) => plan.consented).length,
        acceptanceRate: percentOf(group.filter((plan) => plan.consented).length, group.length),
        active: group.filter((plan) => plan.status === "active").length,
        completed: group.filter((plan) => plan.status === "completed").length,
        stopped: group.filter((plan) => plan.status === "stopped").length,
        valueMinor: groupValue,
        executedMinor: groupExecuted,
        remainingMinor: groupValue - groupExecuted,
      });
    }
  }

  return {
    report: "plan-intelligence",
    title: "ذكاء خطط العلاج",
    subtitle: "الخطط الجديدة وقبولها وتنفيذها وما بقي منها — حسب الطبيب والتخصص",
    periodLabel: `${formatArabicDate(filters.from)} → ${formatArabicDate(filters.to)}`,
    from: filters.from, to: filters.to, baseCurrency: base,
    kpis: [
      { ...countKpi("created", "خطط أُنشئت", plans.length), href: drillHref(ctx, "clinical", "treatment-plans") },
      countKpi("approved", "بموافقة موثقة", approved, "good"),
      { key: "acceptance", label: "نسبة القبول", text: rateText(percentOf(approved, plans.length)), tone: "info" },
      countKpi("active", "جارية", byStatus("active"), "calm"),
      countKpi("completed", "مكتملة", byStatus("completed"), "good"),
      countKpi("stopped", "متوقفة", byStatus("stopped"), "bad"),
      { ...countKpi("unscheduled", "علاج بلا موعد قادم", unscheduled.length, unscheduled.length > 0 ? "warn" : "calm"), href: drillHref(ctx, "intelligence", "unscheduled-treatment") },
      ...moneyKpis("value", "قيمة الخطط", value),
      ...moneyKpis("executed", "المنفّذ منها", executed, "good"),
      ...moneyKpis("remaining", "المتبقي للتنفيذ", remaining, "warn"),
    ],
    columns: [
      { key: "dimension", label: "البُعد" },
      { key: "name", label: "الاسم" },
      { key: "currency", label: "العملة" },
      { key: "plans", label: "خطط", type: "count" },
      { key: "approved", label: "موافَق عليها", type: "count" },
      { key: "acceptanceRate", label: "القبول", type: "percent" },
      { key: "active", label: "جارية", type: "count" },
      { key: "completed", label: "مكتملة", type: "count" },
      { key: "stopped", label: "متوقفة", type: "count" },
      { key: "valueMinor", label: "القيمة", type: "money", currencyKey: "currency" },
      { key: "executedMinor", label: "المنفّذ", type: "money", currencyKey: "currency" },
      { key: "remainingMinor", label: "المتبقي", type: "money", currencyKey: "currency" },
    ],
    rows,
    filtersLabel: filtersLabelOf(filters, doctors),
    notes: [
      "الخطط = التي بدأت في الفترة. القبول = موافقة موثّقة ÷ الخطط.",
      "المنفّذ = بنود «تمّت» × سعرها، بحدٍّ أعلى قيمة الخطة؛ المتبقي = القيمة − المنفّذ. كل عملة على حدة.",
      "«علاج بلا موعد قادم» قائمة عملٍ حالية في تقريرها المستقل.",
    ],
  };
}

// ─── 5ب. علاج غير مجدول (قائمة عمل) ─────────────────────────────────────────

async function unscheduledTreatmentRows(ctx: DbReportContext): Promise<ReportRow[]> {
  const { filters } = ctx;
  const today = await dbTodayISO();
  const { rows } = await ctx.q.query<{
    plan_id: number; patient_id: number; patient_name: string; patient_number: string; phone: string | null;
    title: string; doctor_name: string | null; specialty: string | null; start_date: string; consent_at: Date | null;
    base_currency: string; pending_items: string; pending_minor: string; last_visit: string | null;
  }>(
    `SELECT tp.id AS plan_id, p.id AS patient_id, p.full_name AS patient_name, p.patient_number, p.phone,
            tp.title, d.name AS doctor_name, tp.specialty, tp.start_date::text AS start_date, tp.consent_at,
            tp.base_currency,
            COUNT(pi.id)::text AS pending_items,
            COALESCE(SUM(GREATEST(pi.quantity, 0) * GREATEST(pi.unit_price_minor, 0)), 0)::text AS pending_minor,
            (SELECT MAX((v.arrived_at AT TIME ZONE $1)::date)::text FROM visits v WHERE v.patient_id = p.id) AS last_visit
       FROM treatment_plans tp
       JOIN patients p ON p.id = tp.patient_id
       JOIN plan_items pi ON pi.plan_id = tp.id AND pi.status IN ('planned', 'in_progress')
       LEFT JOIN parties d ON d.id = tp.primary_doctor_id
      WHERE tp.status = 'active'
        AND NOT EXISTS (SELECT 1 FROM appointments a
                         WHERE a.patient_id = tp.patient_id AND a.status = 'booked' AND a.scheduled_date >= $2::date)
        AND ($3::int IS NULL OR tp.patient_id = $3::int)
        AND ($4::int IS NULL OR tp.primary_doctor_id = $4::int OR pi.doctor_id = $4::int)
        AND ($5::text IS NULL OR tp.specialty = $5::text OR pi.category = $5::text)
      GROUP BY tp.id, p.id, d.name
      ORDER BY last_visit NULLS FIRST, tp.start_date`,
    [CLINIC_TIME_ZONE, today, filters.patientId, filters.doctorId, filters.specialty],
  );
  return rows.map((row) => ({
    patientId: row.patient_id,
    patientName: row.patient_name,
    patientNumber: row.patient_number,
    phone: row.phone ?? "—",
    planTitle: row.title,
    doctorName: row.doctor_name ?? "—",
    specialtyLabel: row.specialty ? (CATEGORY_LABEL[row.specialty] ?? row.specialty) : "عام",
    startDate: row.start_date,
    consentLabel: row.consent_at ? "موثقة" : "غير موثقة",
    pendingItems: num(row.pending_items),
    currency: requireCurrency(row.base_currency, "خطة علاج", row.plan_id),
    pendingMinor: num(row.pending_minor),
    lastVisit: row.last_visit ?? "",
  }));
}

async function unscheduledTreatmentReport(ctx: DbReportContext): Promise<ReportResult> {
  const { filters, base, doctors } = ctx;
  const rows = await unscheduledTreatmentRows(ctx);
  const pending = emptyCurrencyRecord();
  for (const row of rows) pending[row.currency as Currency] += Number(row.pendingMinor);
  return {
    report: "unscheduled-treatment",
    title: "علاج غير مجدول",
    subtitle: "خطط جارية لها بنود لم تُنفّذ ولا موعد قادم للمريض — قائمة اتصال",
    periodLabel: "لقطة تشغيلية حالية",
    from: filters.from, to: filters.to, baseCurrency: base,
    kpis: [
      countKpi("plans", "خطط تحتاج جدولة", rows.length, rows.length > 0 ? "warn" : "calm"),
      countKpi("patients", "مرضى", new Set(rows.map((row) => row.patientId)).size),
      countKpi("items", "بنود معلّقة", rows.reduce((sum, row) => sum + Number(row.pendingItems), 0)),
      ...moneyKpis("pending", "قيمة البنود المعلّقة", pending, "info"),
    ],
    columns: [
      COMMON_COLUMNS.patient,
      { key: "patientNumber", label: "رقم الملف" },
      { key: "phone", label: "الهاتف" },
      { key: "planTitle", label: "الخطة" },
      { key: "doctorName", label: "الطبيب" },
      { key: "specialtyLabel", label: "التخصص" },
      { key: "startDate", label: "بدء الخطة", type: "date" },
      { key: "consentLabel", label: "الموافقة" },
      { key: "pendingItems", label: "بنود معلّقة", type: "count" },
      { key: "currency", label: "العملة" },
      { key: "pendingMinor", label: "قيمتها", type: "money", currencyKey: "currency" },
      { key: "lastVisit", label: "آخر زيارة", type: "date" },
    ],
    rows,
    actions: [{ label: "فتح شاشة المتابعة", href: "/recall" }],
    filtersLabel: filtersLabelOf(filters, doctors),
    notes: [
      "اللقطة حالية (اليوم): خطة جارية فيها بنود «مخطط/قيد التنفيذ» ولا موعد محجوز للمريض من اليوم فصاعدًا.",
      "قيمة البنود بسعر البند في الخطة وبعملة الخطة — ليست مديونية.",
      "الأقدم زيارةً أولًا: من لم يزر أبدًا ثم الأبعد عهدًا.",
    ],
  };
}

// ─── 6. ذكاء المختبر ───────────────────────────────────────────────────────

async function labIntelligenceReport(ctx: DbReportContext): Promise<ReportResult> {
  const { filters, base, doctors } = ctx;
  const { from, to } = filters;
  const { rows } = await ctx.q.query<{
    lab: string; doctor_name: string | null; status: string; sent_date: string; due_date: string;
    received_date: string | null; remake: boolean; cost_minor: string | null; cost_currency: string | null;
  }>(
    `SELECT COALESCE(pa.name, l.lab_name) AS lab, d.name AS doctor_name, l.status,
            l.sent_date::text AS sent_date, l.due_date::text AS due_date,
            (l.received_at AT TIME ZONE $1)::date::text AS received_date,
            (l.remake_original_id IS NOT NULL OR l.status = 'remake') AS remake,
            l.cost_minor::text, l.cost_currency
       FROM lab_orders l
       LEFT JOIN parties pa ON pa.id = l.party_id
       LEFT JOIN parties d ON d.id = l.doctor_id
      WHERE l.sent_date BETWEEN $2::date AND $3::date
        AND ($4::int IS NULL OR l.doctor_id = $4::int)
        AND ($5::int IS NULL OR l.patient_id = $5::int)`,
    [CLINIC_TIME_ZONE, from, to, filters.doctorId, filters.patientId],
  );

  type Bucket = {
    total: number; open: number; dueInPeriod: number; overdue: number; delivered: number; remakes: number;
    turnaroundDays: number; received: number; onTime: number; cost: Record<Currency, number>;
  };
  const empty = (): Bucket => ({
    total: 0, open: 0, dueInPeriod: 0, overdue: 0, delivered: 0, remakes: 0,
    turnaroundDays: 0, received: 0, onTime: 0, cost: emptyCurrencyRecord(),
  });
  const buckets = new Map<string, Bucket>();
  const overall = empty();
  for (const row of rows) {
    const open = !["received", "delivered", "cancelled"].includes(row.status);
    const keys = [`المختبر::${row.lab}`, `الطبيب × المختبر::${row.doctor_name ?? "بلا طبيب"} ← ${row.lab}`];
    for (const bucket of [overall, ...keys.map((key) => {
      const existing = buckets.get(key) ?? empty();
      buckets.set(key, existing);
      return existing;
    })]) {
      bucket.total += 1;
      if (open) bucket.open += 1;
      if (row.due_date >= from && row.due_date <= to) bucket.dueInPeriod += 1;
      if (open && row.due_date < to) bucket.overdue += 1;
      if (row.status === "delivered") bucket.delivered += 1;
      if (row.remake) bucket.remakes += 1;
      if (row.received_date) {
        bucket.received += 1;
        bucket.turnaroundDays += Math.max(0, Math.round((toUTC(row.received_date) - toUTC(row.sent_date)) / 86_400_000));
        if (row.received_date <= row.due_date) bucket.onTime += 1;
      }
      if (row.cost_minor !== null && row.cost_currency && isCurrency(row.cost_currency)) {
        bucket.cost[row.cost_currency] += num(row.cost_minor);
      }
    }
  }

  const output: ReportRow[] = [...buckets.entries()]
    .sort(([a], [b]) => a.localeCompare(b, "ar"))
    .map(([key, bucket]) => {
      const [dimension, name] = key.split("::");
      return {
        dimension,
        name,
        total: bucket.total,
        open: bucket.open,
        dueInPeriod: bucket.dueInPeriod,
        overdue: bucket.overdue,
        delivered: bucket.delivered,
        remakes: bucket.remakes,
        remakeRate: percentOf(bucket.remakes, bucket.total),
        avgTurnaround: bucket.received > 0 ? Math.round((bucket.turnaroundDays / bucket.received) * 10) / 10 : null,
        onTimeRate: percentOf(bucket.onTime, bucket.received),
        costText: moneyRecordText(bucket.cost),
      };
    });

  return {
    report: "lab-intelligence",
    title: "ذكاء المختبر",
    subtitle: "أداء كل مختبر: الحالات والتأخير والإعادات ومدة التسليم والالتزام بالموعد والتكلفة",
    periodLabel: `${formatArabicDate(from)} → ${formatArabicDate(to)}`,
    from, to, baseCurrency: base,
    kpis: [
      { ...countKpi("cases", "حالات أُرسلت", overall.total), href: drillHref(ctx, "clinical", "lab") },
      countKpi("open", "مفتوحة", overall.open, "calm"),
      { ...countKpi("overdue", "متأخرة", overall.overdue, overall.overdue > 0 ? "bad" : "calm"), href: drillHref(ctx, "clinical", "lab", { sort: "daysLate:desc" }) },
      countKpi("delivered", "رُكّبت للمريض", overall.delivered, "good"),
      countKpi("remakes", "إعادات", overall.remakes, overall.remakes > 0 ? "warn" : "calm"),
      { key: "turnaround", label: "متوسط أيام التسليم", text: overall.received > 0 ? String(Math.round((overall.turnaroundDays / overall.received) * 10) / 10) : "—" },
      { key: "on-time", label: "الالتزام بالموعد", text: rateText(percentOf(overall.onTime, overall.received)), tone: "info" },
      ...moneyKpis("cost", "التكلفة", overall.cost, "calm"),
    ],
    columns: [
      { key: "dimension", label: "البُعد" },
      { key: "name", label: "الاسم" },
      { key: "total", label: "حالات", type: "count" },
      { key: "open", label: "مفتوحة", type: "count" },
      { key: "dueInPeriod", label: "تستحق في الفترة", type: "count" },
      { key: "overdue", label: "متأخرة", type: "count" },
      { key: "delivered", label: "رُكّبت", type: "count" },
      { key: "remakes", label: "إعادات", type: "count" },
      { key: "remakeRate", label: "نسبة الإعادة", type: "percent" },
      { key: "avgTurnaround", label: "متوسط أيام التسليم", type: "count" },
      { key: "onTimeRate", label: "الالتزام بالموعد", type: "percent" },
      { key: "costText", label: "التكلفة" },
    ],
    rows: output,
    filtersLabel: filtersLabelOf(filters, doctors),
    notes: [
      "الحالات = الأعمال المرسلة في الفترة. المتأخرة = مفتوحة وتجاوزت الاستحقاق قبل نهاية الفترة.",
      "مدة التسليم والالتزام بالموعد تُحسب فقط للأعمال التي سُجّل وصولها (تاريخ الوصول مقابل الإرسال والاستحقاق).",
      "التكلفة لكل عملة على حدة ولا تُجمع العملات. جمّع حسب «البُعد» لفصل المختبرات عن جدول الطبيب × المختبر.",
    ],
  };
}

// ─── 7. ذكاء المرضى الجدد ──────────────────────────────────────────────────

async function newPatientIntelligenceReport(ctx: DbReportContext): Promise<ReportResult> {
  const { filters, base, doctors } = ctx;
  const { from, to } = filters;
  const { rows } = await ctx.q.query<{
    cohort: string; patients: string; visited: string; planned: string; consented: string; started: string;
  }>(
    `SELECT to_char((p.created_at AT TIME ZONE $1)::date, 'YYYY-MM') AS cohort,
            COUNT(*)::text AS patients,
            COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM visits v WHERE v.patient_id = p.id))::text AS visited,
            COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM treatment_plans tp WHERE tp.patient_id = p.id))::text AS planned,
            COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM treatment_plans tp WHERE tp.patient_id = p.id AND tp.consent_at IS NOT NULL))::text AS consented,
            COUNT(*) FILTER (WHERE EXISTS (
              SELECT 1 FROM plan_items pi JOIN treatment_plans tp ON tp.id = pi.plan_id
               WHERE tp.patient_id = p.id AND (pi.status IN ('done', 'in_progress') OR pi.started_at IS NOT NULL)
            ))::text AS started
       FROM patients p
      WHERE (p.created_at AT TIME ZONE $1)::date BETWEEN $2::date AND $3::date
        AND ($4::int IS NULL OR p.id = $4::int)
      GROUP BY cohort
      ORDER BY cohort`,
    [CLINIC_TIME_ZONE, from, to, filters.patientId],
  );
  const total = { patients: 0, visited: 0, planned: 0, consented: 0, started: 0 };
  const output = rows.map((row) => {
    const values = {
      patients: num(row.patients), visited: num(row.visited), planned: num(row.planned),
      consented: num(row.consented), started: num(row.started),
    };
    for (const key of Object.keys(total) as (keyof typeof total)[]) total[key] += values[key];
    const [year, month] = row.cohort.split("-").map(Number);
    return {
      cohort: `${monthName(month)} ${year}`,
      ...values,
      visitRate: percentOf(values.visited, values.patients),
      planRate: percentOf(values.planned, values.patients),
      consentRate: percentOf(values.consented, values.patients),
      startRate: percentOf(values.started, values.patients),
    };
  });
  return {
    report: "new-patient-intelligence",
    title: "ذكاء المرضى الجدد",
    subtitle: "من التسجيل إلى الزيارة الأولى ثم خطة العلاج ثم بدء العلاج — لكل شهر تسجيل",
    periodLabel: `${formatArabicDate(from)} → ${formatArabicDate(to)}`,
    from, to, baseCurrency: base,
    kpis: [
      { ...countKpi("new", "مرضى جدد", total.patients, "good"), href: drillHref(ctx, "operational", "patients") },
      { key: "visit-rate", label: "زاروا المركز", text: `${total.visited} · ${rateText(percentOf(total.visited, total.patients))}` },
      { key: "plan-rate", label: "لهم خطة علاج", text: `${total.planned} · ${rateText(percentOf(total.planned, total.patients))}` },
      { key: "consent-rate", label: "وافقوا على خطة", text: `${total.consented} · ${rateText(percentOf(total.consented, total.patients))}` },
      { key: "start-rate", label: "بدأوا العلاج", text: `${total.started} · ${rateText(percentOf(total.started, total.patients))}`, tone: "good" },
    ],
    columns: [
      { key: "cohort", label: "شهر التسجيل" },
      { key: "patients", label: "جدد", type: "count" },
      { key: "visited", label: "زاروا", type: "count" },
      { key: "visitRate", label: "٪ الزيارة", type: "percent" },
      { key: "planned", label: "لهم خطة", type: "count" },
      { key: "planRate", label: "٪ الخطة", type: "percent" },
      { key: "consented", label: "وافقوا", type: "count" },
      { key: "consentRate", label: "٪ الموافقة", type: "percent" },
      { key: "started", label: "بدأوا العلاج", type: "count" },
      { key: "startRate", label: "٪ البدء", type: "percent" },
    ],
    rows: output,
    filtersLabel: filtersLabelOf(filters, doctors),
    notes: [
      "الأفواج بشهر تسجيل المريض؛ والتحويل يُقاس حتى اليوم (زيارة/خطة/موافقة/بند بدأ أو تمّ في أي وقت بعد التسجيل).",
      "بدء العلاج = بندٌ من خطته «قيد التنفيذ» أو «تمّ» أو له وقت بدء مسجّل.",
      "مصدر الإحالة غير متاح بعد: يحتاج حقل «مصدر الإحالة» في ملف المريض — مؤجّل ولا يُخمَّن.",
    ],
  };
}

// ─── 8. ذكاء المتابعة والاستدعاء ───────────────────────────────────────────

async function recallIntelligenceReport(ctx: DbReportContext): Promise<ReportResult> {
  const { filters, base, doctors } = ctx;
  const { from, to } = filters;
  const recall = await recallReport(ctx);
  // مسارٌ مثبت من الأحداث: موعد «لم يحضر» في الفترة ← موعد جديد أُنشئ بعده ← زيارة بعده.
  const { rows } = await ctx.q.query<{
    appointment_id: number; patient_id: number; patient_name: string; patient_number: string; phone: string | null;
    scheduled_date: string; doctor_name: string | null; rebooked_on: string | null; returned_on: string | null;
  }>(
    `SELECT a.id AS appointment_id, p.id AS patient_id, p.full_name AS patient_name, p.patient_number, p.phone,
            a.scheduled_date::text AS scheduled_date, d.name AS doctor_name,
            (SELECT MIN((b.created_at AT TIME ZONE $1)::date)::text FROM appointments b
              WHERE b.patient_id = a.patient_id AND b.id <> a.id
                AND (b.created_at AT TIME ZONE $1)::date >= a.scheduled_date) AS rebooked_on,
            (SELECT MIN((v.arrived_at AT TIME ZONE $1)::date)::text FROM visits v
              WHERE v.patient_id = a.patient_id AND (v.arrived_at AT TIME ZONE $1)::date > a.scheduled_date) AS returned_on
       FROM appointments a
       JOIN patients p ON p.id = a.patient_id
       LEFT JOIN parties d ON d.id = a.doctor_id
      WHERE a.status = 'no_show' AND a.scheduled_date BETWEEN $2::date AND $3::date
        AND ($4::int IS NULL OR a.doctor_id = $4::int)
        AND ($5::int IS NULL OR a.patient_id = $5::int)
      ORDER BY a.scheduled_date, a.id`,
    [CLINIC_TIME_ZONE, from, to, filters.doctorId, filters.patientId],
  );
  const rebooked = rows.filter((row) => row.rebooked_on !== null).length;
  const returned = rows.filter((row) => row.returned_on !== null).length;
  const count = (key: string) => kpiOf(recall, key)?.count ?? 0;
  return {
    report: "recall-intelligence",
    title: "ذكاء المتابعة والاستدعاء",
    subtitle: "من لم يحضر: هل أُعيد حجزه؟ هل عاد فعلًا؟ + قائمة المتابعة الحالية",
    periodLabel: `${formatArabicDate(from)} → ${formatArabicDate(to)}`,
    from, to, baseCurrency: base,
    kpis: [
      { ...countKpi("due-now", "يحتاجون متابعة الآن", count("recall-total"), "warn"), href: drillHref(ctx, "operational", "recall") },
      countKpi("open-past", "مواعيد فائتة لم تُغلق", count("open-past"), "warn"),
      countKpi("lapsed", "منقطعون", count("lapsed"), "calm"),
      countKpi("no-show", "لم يحضروا في الفترة", rows.length),
      { key: "rebooked", label: "أُعيد حجزهم", text: `${rebooked} · ${rateText(percentOf(rebooked, rows.length))}`, tone: "info" },
      { key: "returned", label: "عادوا فعلًا", text: `${returned} · ${rateText(percentOf(returned, rows.length))}`, tone: "good" },
    ],
    columns: [
      COMMON_COLUMNS.patient,
      { key: "patientNumber", label: "رقم الملف" },
      { key: "phone", label: "الهاتف" },
      { key: "scheduledDate", label: "الموعد الفائت", type: "date" },
      { key: "doctorName", label: "الطبيب" },
      { key: "rebookedOn", label: "أُعيد الحجز في", type: "date" },
      { key: "returnedOn", label: "عاد في", type: "date" },
      { key: "stage", label: "المرحلة" },
    ],
    rows: rows.map((row) => ({
      patientId: row.patient_id,
      patientName: row.patient_name,
      patientNumber: row.patient_number,
      phone: row.phone ?? "—",
      scheduledDate: row.scheduled_date,
      doctorName: row.doctor_name ?? "—",
      rebookedOn: row.rebooked_on ?? "",
      returnedOn: row.returned_on ?? "",
      stage: row.returned_on ? "عاد" : row.rebooked_on ? "أُعيد حجزه" : "لم يُتواصل بعد",
    })),
    actions: [{ label: "فتح شاشة المتابعة", href: "/recall" }],
    filtersLabel: filtersLabelOf(filters, doctors),
    notes: [
      "التحويل هنا مثبت من الأحداث: موعد «لم يحضر» في الفترة ← موعدٌ جديد أُنشئ في يومه أو بعده ← زيارةٌ مسجّلة بعده.",
      "قائمة المتابعة الحالية (الفائتة، لم يحضروا، المنقطعون) من مصدر شاشة المتابعة نفسه.",
      "لا يوجد في النظام «موعد استدعاء دوري مستحق» مستقل؛ لذلك لا تُعرض نسبة تحويل استدعاءات دورية.",
    ],
  };
}

// ─── 9. الاتجاهات ───────────────────────────────────────────────────────────

async function practiceTrendsReport(ctx: DbReportContext): Promise<ReportResult> {
  const { filters, base, doctors } = ctx;
  const from = startOfMonth(filters.from);
  // حدٌّ أعلى ٢٤ شهرًا — لا تحميل لتاريخ المركز كله.
  const to = filters.to < addMonths(from, 24) ? filters.to : addDays(addMonths(from, 24), -1);
  const months: string[] = [];
  for (let month = from; month <= to; month = addMonths(month, 1)) months.push(month.slice(0, 7));
  const monthOf = (date: string) => date.slice(0, 7);
  const label = (key: string) => {
    const [year, month] = key.split("-").map(Number);
    return `${monthName(month)} ${year}`;
  };

  type Cell = { visits: number; newPatients: number; appointments: number; noShow: number; labCases: number; services: number; production: Record<Currency, number>; collected: Record<Currency, number> };
  const cell = (): Cell => ({ visits: 0, newPatients: 0, appointments: 0, noShow: 0, labCases: 0, services: 0, production: emptyCurrencyRecord(), collected: emptyCurrencyRecord() });
  const grid = new Map<string, Cell>();
  const at = (dimension: string, name: string, month: string) => {
    const key = `${dimension}::${name}::${month}`;
    const existing = grid.get(key) ?? cell();
    grid.set(key, existing);
    return existing;
  };

  for (const visit of ctx.visits) {
    if (visit.date < from || visit.date > to) continue;
    if (filters.doctorId && visit.doctorId !== filters.doctorId) continue;
    at("المركز", "المركز", monthOf(visit.date)).visits += 1;
    if (visit.doctorId !== null) at("الطبيب", doctors.get(visit.doctorId) ?? `#${visit.doctorId}`, monthOf(visit.date)).visits += 1;
  }
  const serviceNames = new Map((await listServicesWith(ctx.q)).map((service) => [service.id, service.name]));
  for (const patient of ctx.movements) {
    if (patient.createdDate && patient.createdDate >= from && patient.createdDate <= to) at("المركز", "المركز", monthOf(patient.createdDate)).newPatients += 1;
    for (const invoice of patient.invoices) {
      if (invoice.date < from || invoice.date > to) continue;
      for (const line of invoice.lines) {
        if (filters.doctorId && line.doctorId !== filters.doctorId) continue;
        const month = monthOf(invoice.date);
        at("المركز", "المركز", month).production[invoice.currency] += line.netMinor;
        at("المركز", "المركز", month).services += line.quantity;
        if (line.doctorId !== null) at("الطبيب", doctors.get(line.doctorId) ?? `#${line.doctorId}`, month).production[invoice.currency] += line.netMinor;
        const serviceName = line.serviceId !== null ? (serviceNames.get(line.serviceId) ?? line.description) : line.description;
        const service = at("الخدمة", serviceName, month);
        service.services += line.quantity;
        service.production[invoice.currency] += line.netMinor;
      }
    }
    if (!filters.doctorId) {
      for (const payment of patient.payments) {
        if (payment.date < from || payment.date > to) continue;
        at("المركز", "المركز", monthOf(payment.date)).collected[payment.settlementCurrency] += payment.kind === "refund" ? -payment.settlementMinor : payment.settlementMinor;
      }
    }
  }
  const [appointments, labs] = await Promise.all([
    ctx.q.query<{ month: string; total: string; no_show: string }>(
      `SELECT to_char(a.scheduled_date, 'YYYY-MM') AS month, COUNT(*)::text AS total,
              COUNT(*) FILTER (WHERE a.status = 'no_show')::text AS no_show
         FROM appointments a
        WHERE a.scheduled_date BETWEEN $1::date AND $2::date AND ($3::int IS NULL OR a.doctor_id = $3::int)
        GROUP BY month`,
      [from, to, filters.doctorId],
    ),
    ctx.q.query<{ month: string; lab: string; cases: string }>(
      `SELECT to_char(l.sent_date, 'YYYY-MM') AS month, COALESCE(pa.name, l.lab_name) AS lab, COUNT(*)::text AS cases
         FROM lab_orders l LEFT JOIN parties pa ON pa.id = l.party_id
        WHERE l.sent_date BETWEEN $1::date AND $2::date AND ($3::int IS NULL OR l.doctor_id = $3::int)
        GROUP BY month, lab`,
      [from, to, filters.doctorId],
    ),
  ]);
  for (const row of appointments.rows) {
    const center = at("المركز", "المركز", row.month);
    center.appointments += num(row.total);
    center.noShow += num(row.no_show);
  }
  for (const row of labs.rows) {
    at("المختبر", row.lab, row.month).labCases += num(row.cases);
    at("المركز", "المركز", row.month).labCases += num(row.cases);
  }
  for (const month of months) at("المركز", "المركز", month); // كل شهرٍ يظهر ولو كان صفرًا

  const order = ["المركز", "الطبيب", "الخدمة", "المختبر"];
  const rows: ReportRow[] = [...grid.entries()]
    .map(([key, value]) => {
      const [dimension, name, month] = key.split("::");
      return { dimension, name, month, value };
    })
    .sort((a, b) => order.indexOf(a.dimension) - order.indexOf(b.dimension) || a.name.localeCompare(b.name, "ar") || a.month.localeCompare(b.month))
    .map(({ dimension, name, month, value }) => ({
      dimension,
      name,
      monthKey: month,
      month: label(month),
      visits: dimension === "المركز" || dimension === "الطبيب" ? value.visits : null,
      newPatients: dimension === "المركز" ? value.newPatients : null,
      appointments: dimension === "المركز" ? value.appointments : null,
      noShow: dimension === "المركز" ? value.noShow : null,
      services: dimension === "المركز" || dimension === "الخدمة" ? value.services : null,
      labCases: dimension === "المركز" || dimension === "المختبر" ? value.labCases : null,
      productionText: dimension === "المختبر" ? "" : moneyRecordText(value.production),
      collectedText: dimension === "المركز" && !filters.doctorId ? moneyRecordText(value.collected) : "",
    }));

  const centerRows = rows.filter((row) => row.dimension === "المركز");
  let comparison: ReportResult["comparison"];
  const previous = comparisonRange(filters.from, filters.to, filters.compare);
  if (previous) {
    const now = periodSummary(ctx, filters.from, filters.to);
    const before = periodSummary(ctx, previous.from, previous.to);
    const change = (current: number, prior: number) => (prior === 0 ? null : Math.round(((current - prior) / Math.abs(prior)) * 1000) / 10);
    const entries: ComparisonEntry[] = [
      { label: "الزيارات", currentMinor: now.visits, previousMinor: before.visits, changePercent: change(now.visits, before.visits), count: true },
    ];
    for (const currency of CURRENCIES) {
      if (now.invoicedByCurrency[currency] !== 0 || before.invoicedByCurrency[currency] !== 0) {
        entries.push({ label: `الإنتاج (${currency})`, currency, currentMinor: now.invoicedByCurrency[currency], previousMinor: before.invoicedByCurrency[currency], changePercent: change(now.invoicedByCurrency[currency], before.invoicedByCurrency[currency]) });
      }
    }
    comparison = { title: previous.label, entries };
  }

  return {
    report: "practice-trends",
    title: "الاتجاهات الشهرية",
    subtitle: "المركز والأطباء والخدمات والمختبرات شهرًا بشهر",
    periodLabel: `${formatArabicDate(from)} → ${formatArabicDate(to)}`,
    from, to, baseCurrency: base,
    kpis: [
      countKpi("months", "أشهر", months.length),
      countKpi("visits", "زيارات", centerRows.reduce((sum, row) => sum + Number(row.visits ?? 0), 0)),
      countKpi("new", "مرضى جدد", centerRows.reduce((sum, row) => sum + Number(row.newPatients ?? 0), 0), "good"),
      countKpi("lab", "حالات مختبر", centerRows.reduce((sum, row) => sum + Number(row.labCases ?? 0), 0)),
    ],
    comparison,
    columns: [
      { key: "dimension", label: "البُعد" },
      { key: "name", label: "الاسم" },
      { key: "month", label: "الشهر" },
      { key: "visits", label: "زيارات", type: "count" },
      { key: "newPatients", label: "مرضى جدد", type: "count" },
      { key: "appointments", label: "مواعيد", type: "count" },
      { key: "noShow", label: "لم يحضروا", type: "count" },
      { key: "services", label: "خدمات", type: "count" },
      { key: "labCases", label: "حالات مختبر", type: "count" },
      { key: "productionText", label: "الإنتاج" },
      { key: "collectedText", label: "التحصيل" },
    ],
    rows,
    filtersLabel: filtersLabelOf(filters, doctors),
    notes: [
      "المدى يبدأ من أول شهر الفترة، بحدٍّ أعلى ٢٤ شهرًا. جمّع حسب «البُعد» أو «الاسم» لعرض اتجاه طبيبٍ أو خدمةٍ أو مختبر.",
      "الإنتاج نصيب البنود من صافي الفواتير، والتحصيل تسوية الدفعات — لكل عملة على حدة ولا تُجمع العملات.",
      "للمقارنة بالفترة السابقة أو نفس الفترة قبل سنة اختر «المقارنة» في الفلاتر.",
    ],
  };
}

// ─── خيارات الفلاتر ─────────────────────────────────────────────────────────

export async function reportOptions(): Promise<ReportOptions> {
  await ensureSchema();
  return reportOptionsWith(getPool());
}

export async function reportOptionsWith(q: Pick<DbClient, "query">): Promise<ReportOptions> {
  const doctors = await listPartiesWith(q, "doctor");
  const services = await listServicesWith(q);
  const settings = await getSettingsWith(q);
  const receiversRes = await q.query<{ receiver: string | null }>(
    `SELECT DISTINCT created_by AS receiver FROM payments WHERE created_by IS NOT NULL ORDER BY created_by`,
  );
  return {
    doctors: doctors.map((party) => ({ id: party.id, name: party.name })),
    specialties: Object.entries(CATEGORY_LABEL).map(([value, label]) => ({ value, label })),
    services: services.map((service) => ({ id: service.id, name: service.name })),
    methods: Object.entries(PAYMENT_METHOD_LABEL).map(([value, label]) => ({ value, label })),
    receivers: receiversRes.rows.map((row) => row.receiver ?? "").filter(Boolean),
    baseCurrency: CLINIC_BASE_CURRENCY,
    clinicName: String(settings["clinic.name"] ?? "مركز الأسنان"),
  };
}

// ─── تحويل معاملات الطلب إلى فلاتر ──────────────────────────────────────────

/**
 * (P1-2) خطأ مدخلات التقرير — رسالته عربية مكتوبة للمستخدم، فيعيدها المسار كما هي
 * (400). أي استثناءٍ آخر (قاعدة بيانات، برمجة) لا تُكشف تفاصيله: 500 برسالةٍ عامة.
 */
export class ReportInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReportInputError";
  }
}

/**
 * سقف تقني لحجم الطلب الواحد، لا حد للاحتفاظ بالتاريخ المالي.
 * يمكن طلب تاريخ أطول في نوافذ منفصلة؛ 120 شهرًا ميزانية محافظة لا ضمان أداء.
 */
const MAX_REPORT_MONTHS = 120;

/** يتحقق من التقويم والمدى قبل تحميل المالية؛ لا يقتطع أي جزء منه بصمت. */
function validateMonthRange(from: string | null | undefined, to: string | null | undefined, kind: "annual" | "movement") {
  const title = kind === "annual" ? "التقرير السنوي" : "تقرير حركة المديونية";
  const forReport = kind === "annual" ? "للتقرير السنوي" : "لتقرير حركة المديونية";
  const parseDate = (value: string | null | undefined): { date: string; month: number } => {
    const invalid = () => new ReportInputError(`أدخل تاريخي بداية ونهاية صالحين ${forReport} بصيغة YYYY-MM-DD.`);
    if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000-")) throw invalid();
    const instant = toUTC(value);
    if (!Number.isFinite(instant) || fromUTC(instant) !== value) throw invalid();
    const [year, month] = value.split("-").map(Number);
    return { date: value, month: year * 12 + month - 1 };
  };
  const first = parseDate(from);
  const last = parseDate(to);
  const firstMonth = Math.min(first.month, last.month);
  const lastMonth = Math.max(first.month, last.month);
  if (lastMonth - firstMonth + 1 > MAX_REPORT_MONTHS) {
    throw new ReportInputError(
      `${title} يدعم حتى ${MAX_REPORT_MONTHS} شهرًا في الطلب الواحد. اختر فترة أقصر، ويمكن عرض التاريخ الأطول على فترات منفصلة.`,
    );
  }
  return {
    from: first.date <= last.date ? first.date : last.date,
    to: first.date <= last.date ? last.date : first.date,
    firstMonth,
    lastMonth,
  };
}

export function validateAnnualReportRange(from: string | null | undefined, to: string | null | undefined) {
  return validateMonthRange(from, to, "annual");
}

function validateReportMonthRange(
  report: string | null, debtMode: string | null, from: string | null, to: string | null,
) {
  if (report === "annual") return validateAnnualReportRange(from, to);
  if (report === "debt" && debtMode === "movement") return validateMonthRange(from, to, "movement");
}

const EXPENSE_SELECTOR = /^[0-9a-f]{64}$/;
function validateDisbursementDays(report: DisbursementReportId, from: string | null, to: string | null): void {
  const date = (value: string | null) => {
    if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000-")) return NaN;
    const instant = toUTC(value);
    return Number.isFinite(instant) && fromUTC(instant) === value ? instant : NaN;
  };
  const first = date(from), last = date(to);
  if (!Number.isFinite(first) || !Number.isFinite(last) || first > last) {
    throw new ReportInputError("اختر تاريخي بداية ونهاية صحيحين بالترتيب.");
  }
  // Count both clinic dates; two calendar years can include one leap day.
  const inclusiveDays = (last - first) / 86_400_000 + 1;
  const maxDays = report === "expense-payees" ? 731 : 366;
  if (inclusiveDays > maxDays) {
    const limit = maxDays.toLocaleString("ar-YE-u-nu-arab", { useGrouping: false });
    throw new ReportInputError(`اختر فترة لا تتجاوز ${limit} يومًا. يمكنك تصدير فترات أطول على دفعات.`);
  }
}

export function validateCustomReportRange(params: URLSearchParams): CurrencyFilter {
  // A mistyped or ambiguous currency must not silently widen a financial report.
  if (params.getAll("currency").length > 1) throw new ReportInputError("الفلاتر المكررة غير صالحة.");
  const selected = params.get("currency") ?? "all";
  if (selected !== "all" && !isCurrency(selected)) throw new ReportInputError("اختر عملة صحيحة.");

  const report = params.get("report");
  if (isDisbursementReport(report)) {
    for (const key of ["report", "preset", "from", "to", "expenseRecipient", "expenseCategory"]) {
      if (params.getAll(key).length > 1) throw new ReportInputError("الفلاتر المكررة غير صالحة.");
    }
    if (report === "expense-payees") {
      for (const key of ["expenseRecipient", "expenseCategory"]) {
        const value = params.get(key);
        if (value !== null && !EXPENSE_SELECTOR.test(value)) throw new ReportInputError("اختيار المستفيد أو البند غير صالح.");
      }
    }
    if (params.get("preset") === "custom") validateDisbursementDays(report, params.get("from"), params.get("to"));
    return selected;
  }

  if (params.get("preset") === "custom") {
    validateReportMonthRange(report, params.get("debtMode"), params.get("from"), params.get("to"));
  }
  return selected;
}

export function parseFilters(params: URLSearchParams, today?: string): ReportFilters {
  const presetRaw = params.get("preset") ?? (isDisbursementReport(params.get("report")) ? "today" : "this_month");
  const preset = (["today", "yesterday", "this_week", "this_month", "prev_month", "this_quarter", "this_year", "prev_year", "custom"] as const)
    .includes(presetRaw as PeriodPreset) ? (presetRaw as PeriodPreset) : "this_month";
  // فحص تواريخ الرابط الخام قبل أن يستبدل محلّل الفلاتر القيم الناقصة.
  const currency = validateCustomReportRange(params);
  const { from, to } = resolvePeriod(preset, params.get("from"), params.get("to"), today);

  const doctorIdRaw = params.get("doctorId");
  const doctorId = doctorIdRaw && /^\d+$/.test(doctorIdRaw) && Number(doctorIdRaw) > 0 ? Number(doctorIdRaw) : null;
  const patientIdRaw = params.get("patientId");
  const patientId = patientIdRaw && /^\d+$/.test(patientIdRaw) && Number(patientIdRaw) > 0 ? Number(patientIdRaw) : null;
  const serviceIdRaw = params.get("serviceId");
  const serviceId = serviceIdRaw && /^\d+$/.test(serviceIdRaw) && Number(serviceIdRaw) > 0 ? Number(serviceIdRaw) : null;

  const debtModeRaw = params.get("debtMode") ?? "outstanding";
  const debtMode = (["outstanding", "accrued", "collected", "movement"] as const).includes(debtModeRaw as DebtMode)
    ? (debtModeRaw as DebtMode) : "outstanding";

  const patientStatusRaw = params.get("patientStatus") ?? "all";
  const patientStatus = (["all", "active", "completed", "stopped"] as const).includes(patientStatusRaw as PatientStatusFilter)
    ? (patientStatusRaw as PatientStatusFilter) : "all";

  const debtStatusRaw = params.get("debtStatus") ?? "all";
  const debtStatus = (["all", "indebted", "settled", "overdue"] as const).includes(debtStatusRaw as DebtStatusFilter)
    ? (debtStatusRaw as DebtStatusFilter) : "all";

  const compareRaw = params.get("compare") ?? "none";
  const compare = (["none", "prev_period", "prev_year"] as const).includes(compareRaw as CompareMode)
    ? (compareRaw as CompareMode) : "none";

  return {
    preset, from, to,
    specialty: params.get("specialty") || null,
    doctorId, patientId, serviceId,
    currency, patientStatus, debtStatus, debtMode, compare,
    method: params.get("method") || null,
    receivedBy: params.get("receivedBy") || null,
    ...(params.get("report") === "expense-payees" ? {
      expenseRecipient: params.get("expenseRecipient"),
      expenseCategory: params.get("expenseCategory"),
    } : {}),
  };
}

// ─── (Slice 7) تقارير سير العمل الجديد: تفصيل العمولات، الإحالات الداخلية، جريان الكرسي ────────────

/**
 * تفصيل العمولات سطرًا سطرًا — من محرّك العمولات الواحد نفسه (`commissionDetailReport`) لا من صيغةٍ ثانية:
 * مجموع السطور = كشف العمولة. مرشّحات الطبيب والتخصص والعملة تسري.
 */
async function commissionDetailCenterReport(ctx: DbReportContext): Promise<ReportResult> {
  const { filters, base, doctors } = ctx;
  const detail = await commissionDetailReportWith(ctx.q as DbClient, filters.from, filters.to, {
    doctorId: filters.doctorId,
    currency: filters.currency === "all" ? null : (filters.currency as Currency),
    category: filters.specialty,
  });
  const accrued = Object.fromEntries(CURRENCIES.map((code) => [code, 0])) as Record<Currency, number>;
  const earned = Object.fromEntries(CURRENCIES.map((code) => [code, 0])) as Record<Currency, number>;
  for (const line of detail.lines) {
    accrued[line.currency] += line.accruedMinor;
    earned[line.currency] += line.earnedMinor;
  }
  return {
    report: "commission-detail",
    title: "تفصيل العمولات",
    subtitle: "كل حصة طبيب من كل فاتورة — من محرّك العمولات المعتمد نفسه",
    periodLabel: `${formatArabicDate(filters.from)} → ${formatArabicDate(filters.to)}`,
    from: filters.from,
    to: filters.to,
    baseCurrency: base,
    kpis: [
      countKpi("lines", "سطور العمولة", detail.lines.length),
      ...moneyKpis("accrued", "على الفواتير", accrued),
      ...moneyKpis("earned", "المستحق على المحصّل", earned, "good"),
      countKpi("unallocated", "مواد غير منسوبة", detail.unallocatedMaterials.length, detail.unallocatedMaterials.length > 0 ? "warn" : undefined),
      countKpi("findings", "قواعد خدمات تحتاج مراجعة", detail.serviceRateFindings.length, detail.serviceRateFindings.length > 0 ? "warn" : undefined),
    ],
    columns: [
      { key: "date", label: "التاريخ", type: "date" },
      { key: "patientName", label: "المريض", type: "link", patientKey: "patientId" },
      { key: "invoice", label: "الفاتورة" },
      { key: "doctorName", label: "الطبيب" },
      { key: "serviceName", label: "الخدمة" },
      { key: "context", label: "التخصص / الحالة" },
      { key: "amountMinor", label: "الحصة", type: "money", currencyKey: "currency" },
      { key: "labMinor", label: "مختبر مخصوم", type: "money", currencyKey: "currency" },
      { key: "materialMinor", label: "مواد مخصومة", type: "money", currencyKey: "currency" },
      { key: "percent", label: "النسبة", type: "percent" },
      { key: "source", label: "مصدر النسبة" },
      { key: "accruedMinor", label: "على الفاتورة", type: "money", currencyKey: "currency" },
      { key: "earnedMinor", label: "المستحق", type: "money", currencyKey: "currency" },
    ],
    rows: detail.lines.map((line) => ({
      date: line.clinicDate,
      patientId: line.patientId,
      patientName: line.patientName,
      invoice: line.invoiceNumber ?? `#${line.invoiceId}`,
      doctorName: line.doctorName,
      serviceName: line.serviceName ?? "—",
      context: [line.categoryLabel, line.caseTitle ?? line.planTitle].filter(Boolean).join(" · ") || "—",
      currency: line.currency,
      amountMinor: line.amountMinor,
      labMinor: line.labDeducted ? line.labCostMinor : 0,
      materialMinor: line.materialDeducted ? line.materialCostMinor : 0,
      percent: line.percent,
      source: line.ruleSourceLabel,
      accruedMinor: line.accruedMinor,
      earnedMinor: line.earnedMinor,
    })),
    sections: detail.unallocatedMaterials.length > 0 ? [{
      title: "مواد صُرفت ولم تُنسب إلى حصة طبيب",
      columns: [
        { key: "patientName", label: "المريض" },
        { key: "invoice", label: "الفاتورة" },
        { key: "itemName", label: "المادة" },
        { key: "costMinor", label: "التكلفة", type: "money" },
        { key: "reason", label: "السبب" },
      ],
      rows: detail.unallocatedMaterials.map((row) => ({
        patientName: row.patientName ?? "—", invoice: `#${row.invoiceId}`, itemName: row.itemName,
        costMinor: row.costMinor, reason: row.reasonLabel,
      })),
    }] : undefined,
    filtersLabel: filtersLabelOf(filters, doctors),
    notes: [
      "«على الفاتورة» بنسبة وقت الفاتورة؛ «المستحق» على المحصّل فعلًا بنسبة وقت كل دفعة — كما في كشف العمولة.",
      "النسبة الخاصة بحالة أو خطة (إلحاقية ومسبَّبة) تغلب على قواعد الخدمة والتخصص والنسبة العامة.",
    ],
    actions: filters.doctorId
      ? [{ label: "كشف عمولة الطبيب للطباعة", href: commissionStatementHref(filters) }]
      : undefined,
  };
}

/** رابط الكشف المطبوع بمرشّحات التقرير نفسها (الفترة، والعملة والتخصص إن اختيرا) — فيطابق ما على الشاشة. */
export function commissionStatementHref(filters: Pick<ReportFilters, "doctorId" | "from" | "to" | "currency" | "specialty">): string {
  const params = new URLSearchParams({ from: filters.from, to: filters.to });
  if (filters.currency !== "all") params.set("currency", filters.currency);
  if (filters.specialty) params.set("specialty", filters.specialty);
  return `/print/commission-statement/${filters.doctorId}?${params.toString()}`;
}

/** الإحالات الداخلية: إحالات الفترة وكل مفتوحةٍ منها أيًّا كان تاريخها — التراكم ظاهرٌ دائمًا. */
async function internalReferralsReport(ctx: DbReportContext): Promise<ReportResult> {
  const { filters, base, doctors } = ctx;
  const { rows, totals, historyCapped } = await loadInternalReferralsWith(ctx.q, filters);
  /* المجاميع من الاستعلام التجميعي بلا سقف — لا من صفوف التفصيل. */
  const count = (states: string[]) => states.reduce((sum, state) => sum + (totals.byState[state] ?? 0), 0);
  const averageDays = totals.averageDaysToComplete;
  const waitingBooking = count(["accepted"]);
  return {
    report: "internal-referrals",
    title: "الإحالات الداخلية",
    subtitle: "بين أطباء المركز — ما ينتظر القبول أو الحجز، وما قيد العلاج، وما عاد إلى المحيل",
    periodLabel: `${formatArabicDate(filters.from)} → ${formatArabicDate(filters.to)} (والمفتوحة كلها)`,
    from: filters.from,
    to: filters.to,
    baseCurrency: base,
    kpis: [
      countKpi("open", "مفتوحة الآن", totals.open),
      countKpi("requested", "بانتظار قبول الزميل", count(["requested"]), count(["requested"]) > 0 ? "warn" : undefined),
      countKpi("waiting_booking", "قُبلت وتنتظر الحجز", waitingBooking, waitingBooking > 0 ? "warn" : undefined),
      countKpi("scheduled", "محجوزة", count(["scheduled", "arrived"])),
      countKpi("in_progress", "قيد العلاج", count(["in_progress"])),
      countKpi("returned", "اكتملت وعادت", count(["completed", "returned_to_referrer"]), "good"),
      averageDays === null
        ? { key: "avg_days", label: "متوسط أيام الإكمال", text: "—" }
        : countKpi("avg_days", "متوسط أيام الإكمال", averageDays),
    ],
    columns: [
      { key: "date", label: "طُلبت", type: "date" },
      { key: "patientName", label: "المريض", type: "link", patientKey: "patientId" },
      { key: "from", label: "من" },
      { key: "to", label: "إلى" },
      { key: "specialty", label: "التخصص" },
      { key: "teeth", label: "الأسنان" },
      { key: "state", label: "الحالة" },
      { key: "days", label: "الأيام", type: "count", hint: "من الطلب إلى الإكمال، أو عمر المفتوحة حتى اليوم" },
      { key: "blocks", label: "توقف عليها" },
    ],
    rows: rows.map((row) => ({
      date: row.createdOn,
      patientId: row.patientId,
      patientName: row.patientName,
      from: row.fromName ?? "—",
      to: row.toName,
      specialty: REFERRAL_SPECIALTY_LABEL[row.toSpecialty as ReferralSpecialty] ?? row.toSpecialty,
      teeth: row.teeth ?? "—",
      state: WORKFLOW_STATE_LABEL[row.workflowState as WorkflowState] ?? row.workflowState,
      days: row.days,
      blocks: row.blocksCaseTitle ?? "—",
    })),
    filtersLabel: filtersLabelOf(filters, doctors),
    notes: [
      "مرشّح الطبيب يشمل الإحالات منه وإليه.",
      "«قُبلت وتنتظر الحجز» تشمل ما سقط موعده (أُلغي أو لم يحضر) فعاد لانتظار الحجز.",
      ...(historyCapped ? [`التفصيل يعرض المفتوحة كلها وأحدث ${REFERRAL_HISTORY_ROW_CAP} من المغلقة؛ المجاميع أعلاه تشمل الكل.`] : []),
    ],
  };
}

/** جريان الكرسي: جاهزية زيارات الفترة، وتجاوزات البوابة الطارئة بأسبابها، وتأجيلات الدفع — من سجل التدقيق. */
async function chairFlowReport(ctx: DbReportContext): Promise<ReportResult> {
  const { filters, base, doctors } = ctx;
  const flow = await loadChairFlowWith(ctx.q, filters);
  const { bypasses, deferred } = flow;
  return {
    report: "chair-flow",
    title: "جريان الكرسي والخروج",
    subtitle: "إقرار الجاهزية قبل الكرسي، والتجاوز الطارئ، وتأجيل الدفع",
    periodLabel: `${formatArabicDate(filters.from)} → ${formatArabicDate(filters.to)}`,
    from: filters.from,
    to: filters.to,
    baseCurrency: base,
    kpis: [
      countKpi("arrived", "زيارات الفترة", flow.arrived),
      countKpi("cleared", "أُقِرّت جاهزيتها", flow.cleared, "good"),
      { key: "cleared_rate", label: "نسبة الإقرار", text: flow.arrived === 0 ? "—" : `${Math.round((flow.cleared / flow.arrived) * 100)}٪` },
      countKpi("bypasses", "تجاوز طارئ للبوابة", bypasses, bypasses > 0 ? "warn" : undefined),
      countKpi("deferred", "دفعٌ مؤجَّل", deferred, deferred > 0 ? "info" : undefined),
    ],
    columns: [
      { key: "at", label: "الوقت (توقيت العيادة)" },
      { key: "kind", label: "الحدث" },
      { key: "patientName", label: "المريض", type: "link", patientKey: "patientId" },
      { key: "visit", label: "الزيارة" },
      { key: "detail", label: "التفصيل" },
      { key: "actor", label: "بواسطة" },
    ],
    rows: flow.events.map((event) => ({
      at: event.at,
      kind: event.kind === "bypass" ? "تجاوز طارئ للبوابة" : "تأجيل الدفع",
      patientId: event.patientId,
      patientName: event.patientName,
      visit: `#${event.visitId}`,
      detail: event.detail,
      actor: event.actor,
    })),
    filtersLabel: filtersLabelOf(filters, doctors),
    notes: [
      "البوابة تحذيرٌ فقط ما لم يُفعَّل المنع من الإعدادات (ops.require_clearance_before_call)؛ التجاوز يُسجَّل بسببه دائمًا.",
      "تأجيل الدفع لا يكتب مالًا: الرصيد يبقى على المريض كما هو.",
      ...(flow.eventsCapped ? [`التفصيل يعرض أحدث ${CHAIR_EVENT_ROW_CAP} حدثًا؛ المجاميع أعلاه تشمل الكل.`] : []),
    ],
  };
}

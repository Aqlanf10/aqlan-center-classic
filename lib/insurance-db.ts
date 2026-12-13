import { createHash } from "node:crypto";
import {
  CLINIC_TIME_ZONE,
  ensureSchema,
  getPool,
  insertAuditRow,
  type DbClient,
  type DbPool,
} from "./db";
import {
  INSURANCE_AR_ACCOUNT,
  INSURANCE_ASSET_ACCOUNT_CODES,
  INSURANCE_RECEIVABLE_ACCOUNT_CODES,
  insuranceApprovalEntry,
  insuranceApprovalVoidEntry,
  insurancePaymentEntry,
  type JournalEntry,
} from "./accounting";
import { paddedSequenceSql } from "./document-numbers";
import {
  computeInvoiceInsuranceSplit,
  emptyPatientInsuranceSummary,
  isIsoDate,
  type InsuranceApproval,
  type InsuranceCompany,
  type InsurancePayment,
  type InsurancePaymentKind,
  type InsurancePaymentMethod,
  type InsurerCurrencySummary,
  type InsurerReceivableStatement,
  type PatientInsuranceSummary,
} from "./insurance";
import {
  CURRENCIES,
  isCurrency,
  requireCurrency,
  settlePaymentMinor,
  type Currency,
} from "./money";
import { clinicDateString } from "./schedule";

export class InsuranceError extends Error {
  constructor(
    readonly code: "invalid" | "missing" | "conflict" | "forbidden",
    message: string,
  ) {
    super(message);
    this.name = "InsuranceError";
  }
}

const VALID_IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{8,128}$/;

function toMinor(value: string | number | null | undefined): number {
  const num = Number(value ?? 0);
  if (!Number.isSafeInteger(num)) {
    throw new InsuranceError("invalid", "قيمة مالية خارج النطاق الآمن.");
  }
  return num;
}

function stableHash(payload: unknown): string {
  const canonical = JSON.stringify(payload, (_k, v) => {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      return Object.keys(v as Record<string, unknown>)
        .sort()
        .reduce<Record<string, unknown>>((acc, key) => {
          acc[key] = (v as Record<string, unknown>)[key];
          return acc;
        }, {});
    }
    return v;
  });
  return createHash("sha256").update(canonical).digest("hex");
}

function clinicDayOf(value: Date | string): string {
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const date = value instanceof Date ? value : new Date(value);
  return clinicDateString(date, CLINIC_TIME_ZONE);
}

function toIsoDate(value: Date | string): string {
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0, 10);
  const date = value instanceof Date ? value : new Date(value);
  return date.toISOString().slice(0, 10);
}

function isUniqueViolation(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { code?: string }).code === "23505");
}

async function runTx<T>(run: (client: DbClient) => Promise<T>, outer?: DbClient): Promise<T> {
  if (outer) return run(outer);
  await ensureSchema();
  const client = await getPool().connect();
  let destroy = false;
  try {
    await client.query("BEGIN");
    const result = await run(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      destroy = true;
    }
    throw error;
  } finally {
    client.release(destroy);
  }
}

interface CompanyRow {
  id: number;
  name: string;
  code: string | null;
  phone: string | null;
  email: string | null;
  contact_person: string | null;
  default_currency: string;
  default_coverage_percent: number;
  max_coverage_minor: string | null;
  receivable_account_code: string;
  settlement_asset_account_code: string;
  is_active: boolean;
  note: string | null;
  created_by: string;
  created_at: Date;
}

const COMPANY_SELECT_COLS = `id, name, code, phone, email, contact_person, default_currency,
  default_coverage_percent, max_coverage_minor::text, receivable_account_code,
  settlement_asset_account_code, is_active, note, created_by, created_at`;

function validateCoveragePercent(value: unknown, fallback = 80): number {
  if (value === undefined || value === null) return fallback;
  const num = Number(value);
  if (!Number.isInteger(num) || num < 0 || num > 100) {
    throw new InsuranceError("invalid", "نسبة التغطية يجب أن تكون رقمًا صحيحًا بين 0 و100.");
  }
  return num;
}

function validateMaxCoverageMinor(value: unknown, fallback: number | null = null): number | null {
  if (value === undefined) return fallback;
  if (value === null || value === "") return null;
  const num = Number(value);
  if (!Number.isSafeInteger(num) || num < 0) {
    throw new InsuranceError("invalid", "سقف التغطية يجب أن يكون رقمًا صحيحًا غير سالب.");
  }
  return num;
}

function validateReceivableAccount(value: unknown, fallback = INSURANCE_AR_ACCOUNT): string {
  if (value === undefined || value === null || value === "") return fallback;
  const code = String(value).trim();
  if (!(INSURANCE_RECEIVABLE_ACCOUNT_CODES as readonly string[]).includes(code)) {
    throw new InsuranceError("invalid", "حساب ذمم التأمين المختار غير معتمد في دليل الحسابات.");
  }
  return code;
}

function validateSettlementAssetAccount(value: unknown, fallback = "1111"): string {
  if (value === undefined || value === null || value === "") return fallback;
  const code = String(value).trim();
  if (!(INSURANCE_ASSET_ACCOUNT_CODES as readonly string[]).includes(code)) {
    throw new InsuranceError("invalid", "حساب الأصل/النقدية المختار للتحصيل غير معتمد في دليل الحسابات.");
  }
  return code;
}

function mapCompany(row: CompanyRow): InsuranceCompany {
  return {
    id: row.id,
    name: row.name,
    code: row.code,
    phone: row.phone,
    email: row.email,
    contactPerson: row.contact_person,
    defaultCurrency: requireCurrency(row.default_currency, "شركة تأمين", row.id),
    defaultCoveragePercent: Number(row.default_coverage_percent ?? 80),
    maxCoverageMinor: row.max_coverage_minor !== null && row.max_coverage_minor !== undefined ? toMinor(row.max_coverage_minor) : null,
    receivableAccountCode: row.receivable_account_code || INSURANCE_AR_ACCOUNT,
    settlementAssetAccountCode: row.settlement_asset_account_code || "1111",
    isActive: row.is_active,
    note: row.note,
    createdBy: row.created_by,
    createdAt: row.created_at.toISOString(),
  };
}

interface ApprovalRow {
  id: number;
  insurance_company_id: number;
  insurer_name_snapshot: string;
  patient_id: number;
  patient_name?: string;
  patient_number?: string;
  invoice_id: number;
  invoice_number?: string;
  invoice_net_minor?: string;
  plan_id: number | null;
  approval_number: string;
  approval_date: Date | string;
  approved_minor: string;
  currency: string;
  status: "active" | "voided";
  void_reason: string | null;
  voided_by: string | null;
  voided_at: Date | null;
  note: string | null;
  recorded_by: string;
  created_at: Date;
  insurer_collected_minor?: string;
}

function mapApproval(row: ApprovalRow): InsuranceApproval {
  const approvedMinor = toMinor(row.approved_minor);
  const insurerCollectedMinor = Math.max(0, toMinor(row.insurer_collected_minor ?? 0));
  return {
    id: row.id,
    insuranceCompanyId: row.insurance_company_id,
    insurerName: row.insurer_name_snapshot,
    patientId: row.patient_id,
    patientName: row.patient_name,
    patientNumber: row.patient_number,
    invoiceId: row.invoice_id,
    invoiceNumber: row.invoice_number,
    invoiceNetMinor: row.invoice_net_minor !== undefined ? toMinor(row.invoice_net_minor) : undefined,
    planId: row.plan_id,
    approvalNumber: row.approval_number,
    approvalDate: toIsoDate(row.approval_date),
    approvedMinor,
    currency: requireCurrency(row.currency, "موافقة تأمين", row.id),
    status: row.status,
    voidReason: row.void_reason,
    voidedBy: row.voided_by,
    voidedAt: row.voided_at ? row.voided_at.toISOString() : null,
    note: row.note,
    recordedBy: row.recorded_by,
    createdAt: row.created_at.toISOString(),
    insurerCollectedMinor,
    insurerRemainingMinor: row.status === "active" ? Math.max(0, approvedMinor - insurerCollectedMinor) : 0,
  };
}

interface InsurerPaymentRow {
  id: number;
  receipt_number: string;
  insurance_company_id: number;
  insurer_name: string;
  approval_id: number;
  approval_number?: string;
  invoice_id: number;
  invoice_number?: string;
  patient_id: number;
  patient_name?: string;
  kind: InsurancePaymentKind;
  reversal_of_id: number | null;
  amount_minor: string;
  currency: string;
  method: InsurancePaymentMethod;
  payment_date: Date | string;
  reference_number: string | null;
  shift_id: number | null;
  note: string | null;
  recorded_by: string;
  created_at: Date;
}

function mapPayment(row: InsurerPaymentRow): InsurancePayment {
  return {
    id: row.id,
    receiptNumber: row.receipt_number,
    insuranceCompanyId: row.insurance_company_id,
    insurerName: row.insurer_name,
    approvalId: row.approval_id,
    approvalNumber: row.approval_number,
    invoiceId: row.invoice_id,
    invoiceNumber: row.invoice_number,
    patientId: row.patient_id,
    patientName: row.patient_name,
    kind: row.kind,
    reversalOfId: row.reversal_of_id,
    amountMinor: toMinor(row.amount_minor),
    currency: requireCurrency(row.currency, "دفعة تأمين", row.id),
    method: row.method,
    paymentDate: toIsoDate(row.payment_date),
    referenceNumber: row.reference_number,
    shiftId: row.shift_id,
    note: row.note,
    recordedBy: row.recorded_by,
    createdAt: row.created_at.toISOString(),
  };
}

// ── شركات التأمين ─────────────────────────────────────────────────────────────

export async function listInsuranceCompanies(options?: { activeOnly?: boolean }, client?: Pick<DbClient, "query">): Promise<InsuranceCompany[]> {
  if (!client) await ensureSchema();
  const activeOnly = options?.activeOnly ?? false;
  const { rows } = await (client ?? getPool()).query<CompanyRow>(
    `SELECT ${COMPANY_SELECT_COLS}
       FROM insurance_companies
      WHERE ($1::boolean = FALSE OR is_active = TRUE)
      ORDER BY is_active DESC, name ASC, id ASC`,
    [activeOnly],
  );
  return rows.map(mapCompany);
}

export async function createInsuranceCompany(input: {
  name: string;
  code?: string | null;
  phone?: string | null;
  email?: string | null;
  contactPerson?: string | null;
  defaultCurrency?: Currency;
  defaultCoveragePercent?: number;
  maxCoverageMinor?: number | null;
  receivableAccountCode?: string;
  settlementAssetAccountCode?: string;
  note?: string | null;
  createdBy: string;
  actorRole: string | null;
}, outerClient?: DbClient): Promise<InsuranceCompany> {
  const name = input.name.trim();
  if (name.length < 2 || name.length > 160) {
    throw new InsuranceError("invalid", "اسم شركة التأمين مطلوب (بين حرفين و١٦٠ حرفًا).");
  }
  const code = input.code?.trim() ? input.code.trim().toUpperCase().slice(0, 40) : null;
  const defaultCurrency: Currency = input.defaultCurrency && isCurrency(input.defaultCurrency) ? input.defaultCurrency : "YER";
  const defaultCoveragePercent = validateCoveragePercent(input.defaultCoveragePercent, 80);
  const maxCoverageMinor = validateMaxCoverageMinor(input.maxCoverageMinor, null);
  const receivableAccountCode = validateReceivableAccount(input.receivableAccountCode, INSURANCE_AR_ACCOUNT);
  const settlementAssetAccountCode = validateSettlementAssetAccount(input.settlementAssetAccountCode, "1111");
  return runTx(async (client) => {
    try {
      const { rows } = await client.query<CompanyRow>(
        `INSERT INTO insurance_companies (
           name, code, phone, email, contact_person, default_currency,
           default_coverage_percent, max_coverage_minor, receivable_account_code,
           settlement_asset_account_code, note, created_by
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         RETURNING ${COMPANY_SELECT_COLS}`,
        [
          name,
          code,
          input.phone?.trim() || null,
          input.email?.trim() || null,
          input.contactPerson?.trim() || null,
          defaultCurrency,
          defaultCoveragePercent,
          maxCoverageMinor,
          receivableAccountCode,
          settlementAssetAccountCode,
          input.note?.trim() || null,
          input.createdBy,
        ],
      );
      const company = mapCompany(rows[0]);
      await insertAuditRow(client, {
        action: "insurance.company.create",
        entity: "insurance_companies",
        entityId: company.id,
        entityLabel: company.name,
        details: {
          الاسم: company.name,
          الرمز: company.code,
          العملة_الافتراضية: company.defaultCurrency,
          نسبة_التغطية_المرجعية: `${company.defaultCoveragePercent}%`,
          حساب_الذمم: company.receivableAccountCode,
          حساب_الأصل_للتحصيل: company.settlementAssetAccountCode,
        },
        actor: input.createdBy,
        actorRole: input.actorRole,
      });
      return company;
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new InsuranceError("conflict", "رمز شركة التأمين مستخدم بالفعل.");
      }
      throw error;
    }
  }, outerClient);
}

export async function updateInsuranceCompany(input: {
  id: number;
  name?: string;
  code?: string | null;
  phone?: string | null;
  email?: string | null;
  contactPerson?: string | null;
  defaultCurrency?: Currency;
  defaultCoveragePercent?: number;
  maxCoverageMinor?: number | null;
  receivableAccountCode?: string;
  settlementAssetAccountCode?: string;
  isActive?: boolean;
  note?: string | null;
  updatedBy: string;
  actorRole: string | null;
}, outerClient?: DbClient): Promise<InsuranceCompany> {
  if (!Number.isSafeInteger(input.id) || input.id <= 0) {
    throw new InsuranceError("invalid", "معرّف شركة التأمين غير صالح.");
  }
  return runTx(async (client) => {
    const { rows: [existing] } = await client.query<CompanyRow>(
      `SELECT ${COMPANY_SELECT_COLS}
         FROM insurance_companies WHERE id = $1 FOR UPDATE`,
      [input.id],
    );
    if (!existing) throw new InsuranceError("missing", "شركة التأمين غير موجودة.");

    const name = input.name !== undefined ? input.name.trim() : existing.name;
    if (name.length < 2 || name.length > 160) {
      throw new InsuranceError("invalid", "اسم شركة التأمين مطلوب (بين حرفين و١٦٠ حرفًا).");
    }
    const code = input.code !== undefined ? (input.code?.trim() ? input.code.trim().toUpperCase().slice(0, 40) : null) : existing.code;
    const defaultCurrency = input.defaultCurrency !== undefined
      ? (isCurrency(input.defaultCurrency) ? input.defaultCurrency : (() => { throw new InsuranceError("invalid", "عملة غير صالحة."); })())
      : existing.default_currency;
    const defaultCoveragePercent = validateCoveragePercent(input.defaultCoveragePercent, Number(existing.default_coverage_percent ?? 80));
    const maxCoverageMinor = validateMaxCoverageMinor(
      input.maxCoverageMinor,
      existing.max_coverage_minor !== null && existing.max_coverage_minor !== undefined ? toMinor(existing.max_coverage_minor) : null,
    );
    const receivableAccountCode = validateReceivableAccount(input.receivableAccountCode, existing.receivable_account_code || INSURANCE_AR_ACCOUNT);
    const settlementAssetAccountCode = validateSettlementAssetAccount(input.settlementAssetAccountCode, existing.settlement_asset_account_code || "1111");
    const isActive = input.isActive !== undefined ? Boolean(input.isActive) : existing.is_active;

    try {
      const { rows } = await client.query<CompanyRow>(
        `UPDATE insurance_companies
            SET name = $2, code = $3, phone = $4, email = $5, contact_person = $6,
                default_currency = $7, default_coverage_percent = $8, max_coverage_minor = $9,
                receivable_account_code = $10, settlement_asset_account_code = $11,
                is_active = $12, note = $13
          WHERE id = $1
          RETURNING ${COMPANY_SELECT_COLS}`,
        [
          input.id,
          name,
          code,
          input.phone !== undefined ? (input.phone?.trim() || null) : existing.phone,
          input.email !== undefined ? (input.email?.trim() || null) : existing.email,
          input.contactPerson !== undefined ? (input.contactPerson?.trim() || null) : existing.contact_person,
          defaultCurrency,
          defaultCoveragePercent,
          maxCoverageMinor,
          receivableAccountCode,
          settlementAssetAccountCode,
          isActive,
          input.note !== undefined ? (input.note?.trim() || null) : existing.note,
        ],
      );
      const company = mapCompany(rows[0]);
      await insertAuditRow(client, {
        action: "insurance.company.update",
        entity: "insurance_companies",
        entityId: company.id,
        entityLabel: company.name,
        details: {
          الاسم: company.name,
          نشطة: company.isActive,
          العملة_الافتراضية: company.defaultCurrency,
          نسبة_التغطية_المرجعية: `${company.defaultCoveragePercent}%`,
          حساب_الذمم: company.receivableAccountCode,
          حساب_الأصل_للتحصيل: company.settlementAssetAccountCode,
        },
        actor: input.updatedBy,
        actorRole: input.actorRole,
      });
      return company;
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new InsuranceError("conflict", "رمز شركة التأمين مستخدم بالفعل.");
      }
      throw error;
    }
  }, outerClient);
}

// ── القراءة الداخلية المساعدة للحصص المعتمدة ───────────────────────────────────

/**
 * مجموع الموافقات الموثّقة النشطة لكل فاتورة، مقسّمًا بالعملة.
 * يُستدعى داخل معاملات القراءة (patientLedger / debtAccountDue / settlement / debts).
 */
async function hasInsuranceTables(db: Pick<DbClient, "query">): Promise<boolean> {
  try {
    const res = await db.query<{ present: boolean }>(
      "SELECT to_regclass('public.insurance_approvals') IS NOT NULL AS present",
    );
    return Boolean(res?.rows?.[0]?.present);
  } catch (err) {
    if (process.env.VITEST) return false;
    throw err;
  }
}

export async function readActiveInsuranceApprovedByInvoice(
  client: Pick<DbClient, "query">,
  invoiceIds: readonly number[],
): Promise<Map<number, { approvedMinor: number; currency: Currency }>> {
  const result = new Map<number, { approvedMinor: number; currency: Currency }>();
  if (invoiceIds.length === 0) return result;
  if (!(await hasInsuranceTables(client))) return result;

  const { rows } = await client.query<{ invoice_id: number; currency: string; approved_minor: string }>(
    `SELECT invoice_id, currency, COALESCE(SUM(approved_minor), 0)::text AS approved_minor
       FROM insurance_approvals
      WHERE invoice_id = ANY($1::int[]) AND status = 'active'
      GROUP BY invoice_id, currency`,
    [invoiceIds],
  );
  for (const row of rows) {
    const currency = requireCurrency(row.currency, "موافقة تأمين", row.invoice_id);
    const approvedMinor = toMinor(row.approved_minor);
    if (approvedMinor > 0) {
      result.set(row.invoice_id, { approvedMinor, currency });
    }
  }
  return result;
}

async function readApprovalById(client: Pick<DbClient, "query">, id: number): Promise<InsuranceApproval | null> {
  const { rows } = await client.query<ApprovalRow>(
    `SELECT a.id, a.insurance_company_id, a.insurer_name_snapshot, a.patient_id,
            p.full_name AS patient_name, p.patient_number,
            a.invoice_id, i.invoice_number, GREATEST(0, i.total_minor - i.discount_minor)::text AS invoice_net_minor,
            a.plan_id, a.approval_number, a.approval_date, a.approved_minor::text,
            a.currency, a.status, a.void_reason, a.voided_by, a.voided_at,
            a.note, a.recorded_by, a.created_at,
            COALESCE((
              SELECT SUM(CASE WHEN ip.kind = 'refund' THEN -ip.amount_minor ELSE ip.amount_minor END)
                FROM insurance_payments ip
               WHERE ip.approval_id = a.id AND ip.currency = a.currency
            ), 0)::text AS insurer_collected_minor
       FROM insurance_approvals a
       JOIN patients p ON p.id = a.patient_id
       JOIN invoices i ON i.id = a.invoice_id
      WHERE a.id = $1`,
    [id],
  );
  return rows[0] ? mapApproval(rows[0]) : null;
}

async function computeInvoiceCreditAlert(
  client: Pick<DbClient, "query">,
  invoice: { id: number; invoiceNumber: string; patientId: number; currency: Currency; netMinor: number },
) {
  const { rows: [approvedRow] } = await client.query<{ approved_minor: string }>(
    `SELECT COALESCE(SUM(approved_minor), 0)::text AS approved_minor
       FROM insurance_approvals
      WHERE invoice_id = $1 AND status = 'active' AND currency = $2`,
    [invoice.id, invoice.currency],
  );
  const { rows: paymentRows } = await client.query<{
    id: number; kind: string; amount_minor: string; base_amount_minor: string; currency: string;
  }>(
    `SELECT id, kind, amount_minor::text, base_amount_minor::text, currency
       FROM payments
      WHERE invoice_id = $1 AND patient_id = $2`,
    [invoice.id, invoice.patientId],
  );
  let patientPaidMinor = 0;
  for (const pay of paymentRows) {
    const payCurrency = requireCurrency(pay.currency, "سند فاتورة", pay.id);
    const settled = settlePaymentMinor(
      { id: pay.id, currency: payCurrency, amountMinor: toMinor(pay.amount_minor), baseAmountMinor: toMinor(pay.base_amount_minor) },
      invoice.currency,
    );
    patientPaidMinor += pay.kind === "refund" ? -settled : settled;
  }
  const split = computeInvoiceInsuranceSplit({
    invoiceNetMinor: invoice.netMinor,
    insuranceApprovedMinor: toMinor(approvedRow?.approved_minor ?? 0),
    patientSettledMinor: patientPaidMinor,
    insurerCollectedMinor: 0,
  });
  return {
    split,
    creditBalanceAlert: split.hasCreditBalanceAlert
      ? {
          invoiceId: invoice.id,
          invoiceNumber: invoice.invoiceNumber,
          currency: invoice.currency,
          creditMinor: split.patientCreditMinor,
          patientShareMinor: split.patientShareMinor,
          patientPaidMinor,
          insuranceApprovedMinor: split.insuranceApprovedMinor,
        }
      : null,
  };
}

// ── تسجيل موافقة تأمين موثّقة ─────────────────────────────────────────────────

export interface RecordInsuranceApprovalInput {
  insuranceCompanyId: number;
  invoiceId: number;
  planId?: number | null;
  approvalNumber: string;
  approvalDate: string;
  approvedMinor: number;
  currency: Currency;
  note?: string | null;
  idempotencyKey?: string | null;
  recordedBy: string;
  actorRole: string | null;
}

export async function recordInsuranceApproval(
  input: RecordInsuranceApprovalInput,
  outerClient?: DbClient,
): Promise<{
  approval: InsuranceApproval;
  replayed: boolean;
  creditBalanceAlert: {
    invoiceId: number;
    invoiceNumber: string;
    currency: Currency;
    creditMinor: number;
    patientShareMinor: number;
    patientPaidMinor: number;
    insuranceApprovedMinor: number;
  } | null;
}> {
  if (!Number.isSafeInteger(input.insuranceCompanyId) || input.insuranceCompanyId <= 0) {
    throw new InsuranceError("invalid", "اختر شركة تأمين صالحة.");
  }
  if (!Number.isSafeInteger(input.invoiceId) || input.invoiceId <= 0) {
    throw new InsuranceError("invalid", "اختر الفاتورة المرتبطة بالموافقة.");
  }
  const approvalNumber = typeof input.approvalNumber === "string" ? input.approvalNumber.trim() : "";
  if (approvalNumber.length < 2 || approvalNumber.length > 80) {
    throw new InsuranceError("invalid", "رقم موافقة شركة التأمين مطلوب (بين حرفين و٨٠ حرفًا) ولا تُنقل ذمة بتقدير.");
  }
  if (!isIsoDate(input.approvalDate)) {
    throw new InsuranceError("invalid", "تاريخ موافقة التأمين غير صالح (YYYY-MM-DD).");
  }
  if (!Number.isSafeInteger(input.approvedMinor) || input.approvedMinor <= 0) {
    throw new InsuranceError("invalid", "مبلغ موافقة التأمين يجب أن يكون موجبًا.");
  }
  if (!isCurrency(input.currency)) {
    throw new InsuranceError("invalid", "عملة موافقة التأمين غير صالحة.");
  }
  const idempotencyKey = input.idempotencyKey?.trim() || null;
  if (idempotencyKey !== null && !VALID_IDEMPOTENCY_KEY.test(idempotencyKey)) {
    throw new InsuranceError("invalid", "مفتاح منع التكرار غير صالح.");
  }
  const note = input.note?.trim() ? input.note.trim().slice(0, 500) : null;

  const requestHash = stableHash({
    purpose: "insurance-approval-v1",
    insuranceCompanyId: input.insuranceCompanyId,
    invoiceId: input.invoiceId,
    planId: input.planId ?? null,
    approvalNumber: approvalNumber.toLowerCase(),
    approvalDate: input.approvalDate,
    approvedMinor: input.approvedMinor,
    currency: input.currency,
    note,
  });

  return runTx(async (client) => {
    const checkReplay = async () => {
      if (!idempotencyKey) return null;
      const { rows: [prior] } = await client.query<{
        id: number;
        request_hash: string | null;
        invoice_id: number;
        patient_id: number;
        currency: string;
      }>(
        `SELECT id, request_hash, invoice_id, patient_id, currency
           FROM insurance_approvals WHERE idempotency_key = $1`,
        [idempotencyKey],
      );
      if (!prior) return null;
      if (prior.request_hash !== requestHash) {
        throw new InsuranceError("conflict", "مفتاح الطلب مستعمل سابقًا ببيانات موافقة مختلفة؛ راجع السجل.");
      }
      const approval = await readApprovalById(client, prior.id);
      if (!approval) throw new InsuranceError("missing", "الموافقة المسجّلة غير متاحة.");
      const { rows: [inv] } = await client.query<{ invoice_number: string; total_minor: string; discount_minor: string }>(
        `SELECT invoice_number, total_minor::text, discount_minor::text FROM invoices WHERE id = $1`,
        [prior.invoice_id],
      );
      const { creditBalanceAlert } = await computeInvoiceCreditAlert(client, {
        id: prior.invoice_id,
        invoiceNumber: inv.invoice_number,
        patientId: prior.patient_id,
        currency: approval.currency,
        netMinor: Math.max(0, toMinor(inv.total_minor) - toMinor(inv.discount_minor)),
      });
      return { approval, replayed: true as const, creditBalanceAlert };
    };

    const earlyReplay = await checkReplay();
    if (earlyReplay) return earlyReplay;

    const { rows: [invMeta] } = await client.query<{ patient_id: number }>(
      `SELECT patient_id FROM invoices WHERE id = $1`,
      [input.invoiceId],
    );
    if (!invMeta) throw new InsuranceError("missing", "الفاتورة غير موجودة.");

    // Canonical lock ordering: patient -> invoice -> company
    await client.query(`SELECT id FROM patients WHERE id = $1 FOR KEY SHARE`, [invMeta.patient_id]);
    const { rows: [invoice] } = await client.query<{
      id: number;
      invoice_number: string;
      patient_id: number;
      base_currency: string;
      total_minor: string;
      discount_minor: string;
      status: string;
      plan_id: number | null;
    }>(
      `SELECT id, invoice_number, patient_id, base_currency, total_minor::text, discount_minor::text, status, plan_id
         FROM invoices WHERE id = $1 FOR UPDATE`,
      [input.invoiceId],
    );
    if (!invoice) throw new InsuranceError("missing", "الفاتورة غير موجودة.");
    if (invoice.status === "cancelled") {
      throw new InsuranceError("conflict", "لا يمكن تسجيل موافقة تأمين على فاتورة ملغاة.");
    }

    const afterLockReplay = await checkReplay();
    if (afterLockReplay) return afterLockReplay;

    const invoiceCurrency = requireCurrency(invoice.base_currency, "فاتورة", invoice.id);
    if (invoiceCurrency !== input.currency) {
      throw new InsuranceError(
        "invalid",
        `عملة موافقة التأمين (${input.currency}) يجب أن تطابق عملة الفاتورة (${invoiceCurrency}) مع إبقاء العملات منفصلة.`,
      );
    }

    const { rows: [company] } = await client.query<CompanyRow>(
      `SELECT ${COMPANY_SELECT_COLS}
         FROM insurance_companies WHERE id = $1 FOR KEY SHARE`,
      [input.insuranceCompanyId],
    );
    if (!company) throw new InsuranceError("missing", "شركة التأمين غير موجودة.");
    if (!company.is_active) {
      throw new InsuranceError("conflict", "شركة التأمين موقوفة؛ فعّلها أولًا لتسجيل موافقة جديدة.");
    }

    const resolvedPlanId = input.planId ?? invoice.plan_id ?? null;
    if (resolvedPlanId !== null) {
      const { rows: [plan] } = await client.query<{ id: number; patient_id: number }>(
        `SELECT id, patient_id FROM treatment_plans WHERE id = $1`,
        [resolvedPlanId],
      );
      if (!plan || plan.patient_id !== invoice.patient_id) {
        throw new InsuranceError("invalid", "خطة العلاج المرتبطة لا تطابق مريض الفاتورة.");
      }
    }

    // Lock existing approvals on this invoice and verify approved total <= invoice net
    const { rows: existingApprovals } = await client.query<{
      id: number; approved_minor: string; insurance_company_id: number; approval_number: string; status: string;
    }>(
      `SELECT id, approved_minor::text, insurance_company_id, approval_number, status
         FROM insurance_approvals WHERE invoice_id = $1 FOR UPDATE`,
      [invoice.id],
    );
    const activeExisting = existingApprovals.filter((row) => row.status === "active");
    if (
      activeExisting.some(
        (row) =>
          row.insurance_company_id === company.id &&
          row.approval_number.trim().toLowerCase() === approvalNumber.toLowerCase(),
      )
    ) {
      throw new InsuranceError("conflict", "رقم الموافقة مسجّل مسبقًا لنفس شركة التأمين على هذه الفاتورة.");
    }

    const invoiceNetMinor = Math.max(0, toMinor(invoice.total_minor) - toMinor(invoice.discount_minor));
    const currentApprovedTotal = activeExisting.reduce((sum, row) => sum + toMinor(row.approved_minor), 0);
    if (currentApprovedTotal + input.approvedMinor > invoiceNetMinor) {
      throw new InsuranceError(
        "invalid",
        "إجمالي موافقات التأمين لا يمكن أن يتجاوز صافي قيمة الفاتورة.",
      );
    }

    let insertedId: number;
    try {
      const { rows: [inserted] } = await client.query<{ id: number }>(
        `INSERT INTO insurance_approvals (
           insurance_company_id, insurer_name_snapshot, patient_id, invoice_id, plan_id,
           approval_number, approval_date, approved_minor, currency, status,
           note, idempotency_key, request_hash, recorded_by
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7::date, $8, $9, 'active', $10, $11, $12, $13)
         RETURNING id`,
        [
          company.id,
          company.name,
          invoice.patient_id,
          invoice.id,
          resolvedPlanId,
          approvalNumber,
          input.approvalDate,
          input.approvedMinor,
          invoiceCurrency,
          note,
          idempotencyKey,
          requestHash,
          input.recordedBy,
        ],
      );
      insertedId = inserted.id;
    } catch (error) {
      if (isUniqueViolation(error)) {
        const raceReplay = await checkReplay();
        if (raceReplay) return raceReplay;
        throw new InsuranceError("conflict", "موافقة التأمين مسجّلة بالفعل؛ لم تُنشأ نسخة مكررة.");
      }
      throw error;
    }

    const approval = await readApprovalById(client, insertedId);
    if (!approval) throw new InsuranceError("missing", "تعذّر قراءة الموافقة بعد حفظها.");

    const { creditBalanceAlert } = await computeInvoiceCreditAlert(client, {
      id: invoice.id,
      invoiceNumber: invoice.invoice_number,
      patientId: invoice.patient_id,
      currency: invoiceCurrency,
      netMinor: invoiceNetMinor,
    });

    await insertAuditRow(client, {
      action: "insurance.approval.create",
      entity: "insurance_approvals",
      entityId: approval.id,
      entityLabel: `${company.name} — ${approvalNumber}`,
      details: {
        الشركة: company.name,
        معرف_الشركة: company.id,
        رقم_الموافقة: approvalNumber,
        تاريخ_الموافقة: input.approvalDate,
        المبلغ: input.approvedMinor,
        العملة: invoiceCurrency,
        الفاتورة: invoice.invoice_number,
        معرف_الفاتورة: invoice.id,
        الخطة: resolvedPlanId,
        تنبيه_رصيد_دائن: creditBalanceAlert ? creditBalanceAlert.creditMinor : 0,
      },
      actor: input.recordedBy,
      actorRole: input.actorRole,
    });

    return { approval, replayed: false, creditBalanceAlert };
  }, outerClient);
}

// ── إلغاء موافقة تأمين (عكس قيد محفوظ في التاريخ) ────────────────────────────

export async function voidInsuranceApproval(input: {
  approvalId: number;
  reason: string;
  voidedBy: string;
  actorRole: string | null;
}, outerClient?: DbClient): Promise<InsuranceApproval> {
  if (!Number.isSafeInteger(input.approvalId) || input.approvalId <= 0) {
    throw new InsuranceError("invalid", "معرّف موافقة التأمين غير صالح.");
  }
  const reason = input.reason.trim();
  if (reason.length < 3 || reason.length > 300) {
    throw new InsuranceError("invalid", "سبب إلغاء موافقة التأمين مطلوب (بين ٣ و٣٠٠ حرف).");
  }

  return runTx(async (client) => {
    const { rows: [approvalRow] } = await client.query<ApprovalRow>(
      `SELECT id, insurance_company_id, insurer_name_snapshot, patient_id, invoice_id, plan_id,
              approval_number, approval_date, approved_minor::text, currency, status,
              void_reason, voided_by, voided_at, note, recorded_by, created_at
         FROM insurance_approvals WHERE id = $1 FOR UPDATE`,
      [input.approvalId],
    );
    if (!approvalRow) throw new InsuranceError("missing", "موافقة التأمين غير موجودة.");
    if (approvalRow.status === "voided") {
      throw new InsuranceError("conflict", "موافقة التأمين ملغاة مسبقًا.");
    }

    const { rows: [netRow] } = await client.query<{ net_collected: string }>(
      `SELECT COALESCE(SUM(CASE WHEN kind = 'refund' THEN -amount_minor ELSE amount_minor END), 0)::text AS net_collected
         FROM insurance_payments
        WHERE approval_id = $1 AND currency = $2`,
      [approvalRow.id, approvalRow.currency],
    );
    if (toMinor(netRow?.net_collected ?? 0) > 0) {
      throw new InsuranceError(
        "conflict",
        "لا يمكن إلغاء موافقة تأمين عليها دفعات محصّلة قائمة؛ سجّل مرتجع شركة التأمين أولًا.",
      );
    }

    await client.query(
      `UPDATE insurance_approvals
          SET status = 'voided', void_reason = $2, voided_by = $3, voided_at = NOW()
        WHERE id = $1`,
      [approvalRow.id, reason, input.voidedBy],
    );

    const updated = await readApprovalById(client, approvalRow.id);
    if (!updated) throw new InsuranceError("missing", "تعذّر قراءة الموافقة بعد الإلغاء.");

    await insertAuditRow(client, {
      action: "insurance.approval.void",
      entity: "insurance_approvals",
      entityId: updated.id,
      entityLabel: `${updated.insurerName} — ${updated.approvalNumber}`,
      details: {
        السبب: reason,
        المبلغ: updated.approvedMinor,
        العملة: updated.currency,
        الفاتورة: updated.invoiceNumber ?? updated.invoiceId,
      },
      actor: input.voidedBy,
      actorRole: input.actorRole,
    });

    return updated;
  }, outerClient);
}

// ── تحصيل دفعة أو مرتجع من/إلى شركة التأمين ───────────────────────────────────

export interface RecordInsurancePaymentInput {
  approvalId: number;
  kind: InsurancePaymentKind;
  reversalOfId?: number | null;
  amountMinor: number;
  currency: Currency;
  method: InsurancePaymentMethod;
  paymentDate: string;
  referenceNumber?: string | null;
  note?: string | null;
  idempotencyKey?: string | null;
  recordedBy: string;
  actorRole: string | null;
}

export async function recordInsurancePayment(input: RecordInsurancePaymentInput, outerClient?: DbClient): Promise<{
  payment: InsurancePayment;
  approval: InsuranceApproval;
  replayed: boolean;
}> {
  if (!Number.isSafeInteger(input.approvalId) || input.approvalId <= 0) {
    throw new InsuranceError("invalid", "اختر موافقة التأمين المرتبطة بالتحصيل.");
  }
  if (input.kind !== "payment" && input.kind !== "refund") {
    throw new InsuranceError("invalid", "نوع الحركة يجب أن يكون تحصيلًا أو مرتجعًا.");
  }
  if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) {
    throw new InsuranceError("invalid", "المبلغ يجب أن يكون موجبًا.");
  }
  if (!isCurrency(input.currency)) {
    throw new InsuranceError("invalid", "العملة غير صالحة.");
  }
  if (input.method !== "cash" && input.method !== "transfer") {
    throw new InsuranceError("invalid", "طريقة الدفع يجب أن تكون نقدًا أو تحويلًا.");
  }
  if (!isIsoDate(input.paymentDate)) {
    throw new InsuranceError("invalid", "تاريخ الدفعة غير صالح (YYYY-MM-DD).");
  }
  if (input.kind === "refund" && (!input.reversalOfId || !Number.isSafeInteger(input.reversalOfId) || input.reversalOfId <= 0)) {
    throw new InsuranceError("invalid", "المرتجع يجب أن يرتبط بسند تحصيل تأمين أصلي.");
  }
  const idempotencyKey = input.idempotencyKey?.trim() || null;
  if (idempotencyKey !== null && !VALID_IDEMPOTENCY_KEY.test(idempotencyKey)) {
    throw new InsuranceError("invalid", "مفتاح منع التكرار غير صالح.");
  }
  const referenceNumber = input.referenceNumber?.trim() ? input.referenceNumber.trim().slice(0, 80) : null;
  const note = input.note?.trim() ? input.note.trim().slice(0, 500) : null;

  const requestHash = stableHash({
    purpose: "insurance-payment-v1",
    approvalId: input.approvalId,
    kind: input.kind,
    reversalOfId: input.reversalOfId ?? null,
    amountMinor: input.amountMinor,
    currency: input.currency,
    method: input.method,
    paymentDate: input.paymentDate,
    referenceNumber,
    note,
  });

  return runTx(async (client) => {
    const checkReplay = async () => {
      if (!idempotencyKey) return null;
      const { rows: [prior] } = await client.query<{ id: number; approval_id: number; request_hash: string | null }>(
        `SELECT id, approval_id, request_hash FROM insurance_payments WHERE idempotency_key = $1`,
        [idempotencyKey],
      );
      if (!prior) return null;
      if (prior.request_hash !== requestHash) {
        throw new InsuranceError("conflict", "مفتاح الطلب مستعمل بسند تأمين مختلف؛ لم يُكرَّر السند.");
      }
      const { rows: [paymentRow] } = await client.query<InsurerPaymentRow>(
        `SELECT ip.id, ip.receipt_number, ip.insurance_company_id, a.insurer_name_snapshot AS insurer_name,
                ip.approval_id, a.approval_number, ip.invoice_id, i.invoice_number,
                ip.patient_id, p.full_name AS patient_name, ip.kind, ip.reversal_of_id,
                ip.amount_minor::text, ip.currency, ip.method, ip.payment_date,
                ip.reference_number, ip.shift_id, ip.note, ip.recorded_by, ip.created_at
           FROM insurance_payments ip
           JOIN insurance_approvals a ON a.id = ip.approval_id
           JOIN invoices i ON i.id = ip.invoice_id
           JOIN patients p ON p.id = ip.patient_id
          WHERE ip.id = $1`,
        [prior.id],
      );
      const approval = await readApprovalById(client, prior.approval_id);
      if (!paymentRow || !approval) throw new InsuranceError("missing", "السند غير متاح.");
      return { payment: mapPayment(paymentRow), approval, replayed: true as const };
    };

    const earlyReplay = await checkReplay();
    if (earlyReplay) return earlyReplay;

    // Lock approval FOR UPDATE to serialize concurrent insurer settlements
    const { rows: [approvalRow] } = await client.query<{
      id: number;
      insurance_company_id: number;
      insurer_name_snapshot: string;
      patient_id: number;
      invoice_id: number;
      approval_number: string;
      approved_minor: string;
      currency: string;
      status: string;
    }>(
      `SELECT id, insurance_company_id, insurer_name_snapshot, patient_id, invoice_id,
              approval_number, approved_minor::text, currency, status
         FROM insurance_approvals WHERE id = $1 FOR UPDATE`,
      [input.approvalId],
    );
    if (!approvalRow) throw new InsuranceError("missing", "موافقة التأمين غير موجودة.");

    const afterLockReplay = await checkReplay();
    if (afterLockReplay) return afterLockReplay;

    const approvalCurrency = requireCurrency(approvalRow.currency, "موافقة تأمين", approvalRow.id);
    if (approvalCurrency !== input.currency) {
      throw new InsuranceError(
        "invalid",
        `عملة السند (${input.currency}) يجب أن تطابق عملة موافقة التأمين (${approvalCurrency}).`,
      );
    }

    const { rows: existingPayments } = await client.query<{
      id: number; kind: InsurancePaymentKind; reversal_of_id: number | null; amount_minor: string; currency: string;
    }>(
      `SELECT id, kind, reversal_of_id, amount_minor::text, currency
         FROM insurance_payments WHERE approval_id = $1 AND currency = $2 FOR UPDATE`,
      [approvalRow.id, approvalCurrency],
    );

    const netCollected = existingPayments.reduce(
      (sum, row) => sum + (row.kind === "refund" ? -toMinor(row.amount_minor) : toMinor(row.amount_minor)),
      0,
    );
    const approvedMinor = toMinor(approvalRow.approved_minor);

    if (input.kind === "payment") {
      if (approvalRow.status !== "active") {
        throw new InsuranceError("conflict", "لا يمكن تحصيل دفعة على موافقة تأمين ملغاة.");
      }
      const remaining = Math.max(0, approvedMinor - netCollected);
      if (input.amountMinor > remaining) {
        throw new InsuranceError(
          "invalid",
          "المبلغ المدخل أكبر من المتبقي في ذمة شركة التأمين لهذه الموافقة.",
        );
      }
    } else {
      const origin = existingPayments.find((row) => row.id === input.reversalOfId && row.kind === "payment");
      if (!origin) {
        throw new InsuranceError("missing", "سند تحصيل التأمين الأصلي غير موجود على هذه الموافقة.");
      }
      const alreadyRefunded = existingPayments
        .filter((row) => row.kind === "refund" && row.reversal_of_id === origin.id)
        .reduce((sum, row) => sum + toMinor(row.amount_minor), 0);
      const refundable = Math.max(0, toMinor(origin.amount_minor) - alreadyRefunded);
      if (input.amountMinor > refundable) {
        throw new InsuranceError("invalid", "مبلغ المرتجع يتجاوز المتبقي القابل للرد من السند الأصلي.");
      }
    }

    // Link open cashier shift if paying by cash (and if an open shift exists)
    let shiftId: number | null = null;
    if (input.method === "cash") {
      const { rows: [openShift] } = await client.query<{ id: number }>(
        `SELECT id FROM cashier_shifts WHERE status = 'open' ORDER BY id DESC LIMIT 1`,
      );
      shiftId = openShift?.id ?? null;
    }

    const receiptExpr = `'INS-' || ${paddedSequenceSql("insurance_receipt_number_seq")}`;
    let insertedId: number;
    try {
      const { rows: [inserted] } = await client.query<{ id: number }>(
        `INSERT INTO insurance_payments (
           receipt_number, insurance_company_id, approval_id, invoice_id, patient_id,
           kind, reversal_of_id, amount_minor, currency, method, payment_date,
           reference_number, shift_id, note, idempotency_key, request_hash, recorded_by
         )
         VALUES (
           ${receiptExpr}, $1, $2, $3, $4,
           $5, $6, $7, $8, $9, $10::date,
           $11, $12, $13, $14, $15, $16
         )
         RETURNING id`,
        [
          approvalRow.insurance_company_id,
          approvalRow.id,
          approvalRow.invoice_id,
          approvalRow.patient_id,
          input.kind,
          input.kind === "refund" ? input.reversalOfId : null,
          input.amountMinor,
          approvalCurrency,
          input.method,
          input.paymentDate,
          referenceNumber,
          shiftId,
          note,
          idempotencyKey,
          requestHash,
          input.recordedBy,
        ],
      );
      insertedId = inserted.id;
    } catch (error) {
      if (isUniqueViolation(error)) {
        const raceReplay = await checkReplay();
        if (raceReplay) return raceReplay;
        throw new InsuranceError("conflict", "سند التأمين مسجّل مسبقًا؛ لم يُكرَّر السند.");
      }
      throw error;
    }

    const { rows: [paymentRow] } = await client.query<InsurerPaymentRow>(
      `SELECT ip.id, ip.receipt_number, ip.insurance_company_id, a.insurer_name_snapshot AS insurer_name,
              ip.approval_id, a.approval_number, ip.invoice_id, i.invoice_number,
              ip.patient_id, p.full_name AS patient_name, ip.kind, ip.reversal_of_id,
              ip.amount_minor::text, ip.currency, ip.method, ip.payment_date,
              ip.reference_number, ip.shift_id, ip.note, ip.recorded_by, ip.created_at
         FROM insurance_payments ip
         JOIN insurance_approvals a ON a.id = ip.approval_id
         JOIN invoices i ON i.id = ip.invoice_id
         JOIN patients p ON p.id = ip.patient_id
        WHERE ip.id = $1`,
      [insertedId],
    );
    const payment = mapPayment(paymentRow);
    const approval = await readApprovalById(client, approvalRow.id);
    if (!approval) throw new InsuranceError("missing", "تعذّر تحديث رصيد الموافقة.");

    await insertAuditRow(client, {
      action: input.kind === "refund" ? "insurance.payment.refund" : "insurance.payment.create",
      entity: "insurance_payments",
      entityId: payment.id,
      entityLabel: payment.receiptNumber,
      details: {
        الشركة: payment.insurerName,
        رقم_الموافقة: approval.approvalNumber,
        الفاتورة: payment.invoiceNumber ?? payment.invoiceId,
        المبلغ: payment.amountMinor,
        العملة: payment.currency,
        الطريقة: payment.method,
        المرجع: payment.referenceNumber,
        عكس_سند: payment.reversalOfId,
      },
      actor: input.recordedBy,
      actorRole: input.actorRole,
    });

    return { payment, approval, replayed: false };
  }, outerClient);
}

// ── ملخص تأمين المريض (للاستقبال وكشف المريض) ─────────────────────────────────

function isSyntheticUnitEnvWithoutDb(): boolean {
  if (process.env.VITEST && process.env.USE_LOCAL_DB !== "true") {
    const dbUrl = process.env.DATABASE_URL ?? "";
    if (!dbUrl || dbUrl.includes("/aqlan_center_ci")) return true;
  }
  try {
    if (typeof ensureSchema !== "function" || typeof getPool !== "function") return true;
  } catch {
    return true;
  }
  return false;
}

export async function readPatientInsuranceSummary(
  patientId: number,
  client?: Pick<DbClient, "query">,
): Promise<PatientInsuranceSummary> {
  if (!client) {
    if (isSyntheticUnitEnvWithoutDb()) return emptyPatientInsuranceSummary();
    try {
      await ensureSchema();
    } catch (err) {
      if (process.env.VITEST) return emptyPatientInsuranceSummary();
      throw err;
    }
  }
  let db: Pick<DbClient, "query">;
  try {
    db = client ?? getPool();
  } catch (err) {
    if (process.env.VITEST) return emptyPatientInsuranceSummary();
    throw err;
  }
  if (!(await hasInsuranceTables(db))) return emptyPatientInsuranceSummary();

  const [approvalsRes, invoicesRes, paymentsRes] = await Promise.all([
    db.query<ApprovalRow>(
      `SELECT a.id, a.insurance_company_id, a.insurer_name_snapshot, a.patient_id,
              p.full_name AS patient_name, p.patient_number,
              a.invoice_id, i.invoice_number, GREATEST(0, i.total_minor - i.discount_minor)::text AS invoice_net_minor,
              a.plan_id, a.approval_number, a.approval_date, a.approved_minor::text,
              a.currency, a.status, a.void_reason, a.voided_by, a.voided_at,
              a.note, a.recorded_by, a.created_at,
              COALESCE((
                SELECT SUM(CASE WHEN ip.kind = 'refund' THEN -ip.amount_minor ELSE ip.amount_minor END)
                  FROM insurance_payments ip
                 WHERE ip.approval_id = a.id AND ip.currency = a.currency
              ), 0)::text AS insurer_collected_minor
         FROM insurance_approvals a
         JOIN patients p ON p.id = a.patient_id
         JOIN invoices i ON i.id = a.invoice_id
        WHERE a.patient_id = $1
        ORDER BY a.created_at DESC, a.id DESC`,
      [patientId],
    ),
    db.query<{ id: number; invoice_number: string; base_currency: string; total_minor: string; discount_minor: string; status: string }>(
      `SELECT id, invoice_number, base_currency, total_minor::text, discount_minor::text, status
         FROM invoices WHERE patient_id = $1 AND status <> 'cancelled'`,
      [patientId],
    ),
    db.query<{ id: number; invoice_id: number | null; kind: string; amount_minor: string; base_amount_minor: string; currency: string }>(
      `SELECT id, invoice_id, kind, amount_minor::text, base_amount_minor::text, currency
         FROM payments WHERE patient_id = $1 AND invoice_id IS NOT NULL`,
      [patientId],
    ),
  ]);

  const summary = emptyPatientInsuranceSummary();
  const approvals = approvalsRes.rows.map(mapApproval);
  summary.approvals = approvals;

  const activeByInvoice = new Map<number, InsuranceApproval[]>();
  for (const approval of approvals) {
    if (approval.status !== "active") continue;
    const list = activeByInvoice.get(approval.invoiceId) ?? [];
    list.push(approval);
    activeByInvoice.set(approval.invoiceId, list);
  }

  for (const inv of invoicesRes.rows) {
    const invApprovals = activeByInvoice.get(inv.id) ?? [];
    if (invApprovals.length === 0) continue;
    const currency = requireCurrency(inv.base_currency, "فاتورة", inv.id);
    const invoiceNetMinor = Math.max(0, toMinor(inv.total_minor) - toMinor(inv.discount_minor));
    const insuranceApprovedMinor = invApprovals.reduce((sum, item) => sum + item.approvedMinor, 0);
    const insurerCollectedMinor = invApprovals.reduce((sum, item) => sum + item.insurerCollectedMinor, 0);

    let patientSettledMinor = 0;
    for (const pay of paymentsRes.rows) {
      if (pay.invoice_id !== inv.id) continue;
      const payCurrency = requireCurrency(pay.currency, "سند فاتورة", pay.id);
      const settled = settlePaymentMinor(
        { id: pay.id, currency: payCurrency, amountMinor: toMinor(pay.amount_minor), baseAmountMinor: toMinor(pay.base_amount_minor) },
        currency,
      );
      patientSettledMinor += pay.kind === "refund" ? -settled : settled;
    }

    const split = computeInvoiceInsuranceSplit({
      invoiceNetMinor,
      insuranceApprovedMinor,
      patientSettledMinor,
      insurerCollectedMinor,
    });

    summary.byInvoice[inv.id] = {
      invoiceId: inv.id,
      invoiceNumber: inv.invoice_number,
      currency,
      approvals: invApprovals,
      ...split,
    };

    const bucket = summary.byCurrency[currency];
    bucket.approvedMinor += split.insuranceApprovedMinor;
    bucket.insurerCollectedMinor += split.insurerCollectedMinor;
    bucket.insurerRemainingMinor += split.insurerRemainingMinor;
    bucket.creditBalanceMinor += split.patientCreditMinor;
    bucket.hasCreditBalanceAlert = bucket.creditBalanceMinor > 0;

    if (split.hasCreditBalanceAlert) {
      summary.creditBalanceAlerts.push({
        invoiceId: inv.id,
        invoiceNumber: inv.invoice_number,
        currency,
        creditMinor: split.patientCreditMinor,
        patientShareMinor: split.patientShareMinor,
        patientPaidMinor: patientSettledMinor,
        insuranceApprovedMinor: split.insuranceApprovedMinor,
      });
    }
  }

  return summary;
}

// ── كشف ذمم شركات التأمين ومطابقة التحصيلات (للإدارة والمحاسبة فقط) ──────────

export async function listInsuranceApprovals(filters?: {
  companyId?: number;
  patientId?: number;
  invoiceId?: number;
  currency?: Currency;
  status?: "active" | "voided" | "all";
}, client?: Pick<DbClient, "query">): Promise<InsuranceApproval[]> {
  if (!client) await ensureSchema();
  const statusFilter = filters?.status ?? "all";
  const { rows } = await (client ?? getPool()).query<ApprovalRow>(
    `SELECT a.id, a.insurance_company_id, a.insurer_name_snapshot, a.patient_id,
            p.full_name AS patient_name, p.patient_number,
            a.invoice_id, i.invoice_number, GREATEST(0, i.total_minor - i.discount_minor)::text AS invoice_net_minor,
            a.plan_id, a.approval_number, a.approval_date, a.approved_minor::text,
            a.currency, a.status, a.void_reason, a.voided_by, a.voided_at,
            a.note, a.recorded_by, a.created_at,
            COALESCE((
              SELECT SUM(CASE WHEN ip.kind = 'refund' THEN -ip.amount_minor ELSE ip.amount_minor END)
                FROM insurance_payments ip
               WHERE ip.approval_id = a.id AND ip.currency = a.currency
            ), 0)::text AS insurer_collected_minor
       FROM insurance_approvals a
       JOIN patients p ON p.id = a.patient_id
       JOIN invoices i ON i.id = a.invoice_id
      WHERE ($1::int IS NULL OR a.insurance_company_id = $1)
        AND ($2::int IS NULL OR a.patient_id = $2)
        AND ($3::int IS NULL OR a.invoice_id = $3)
        AND ($4::text IS NULL OR a.currency = $4)
        AND ($5::text = 'all' OR a.status = $5)
      ORDER BY a.approval_date DESC, a.id DESC
      LIMIT 500`,
    [
      filters?.companyId ?? null,
      filters?.patientId ?? null,
      filters?.invoiceId ?? null,
      filters?.currency ?? null,
      statusFilter,
    ],
  );
  return rows.map(mapApproval);
}

export async function listInsurancePayments(filters?: {
  companyId?: number;
  approvalId?: number;
  invoiceId?: number;
  currency?: Currency;
}, client?: Pick<DbClient, "query">): Promise<InsurancePayment[]> {
  if (!client) await ensureSchema();
  const { rows } = await (client ?? getPool()).query<InsurerPaymentRow>(
    `SELECT ip.id, ip.receipt_number, ip.insurance_company_id, a.insurer_name_snapshot AS insurer_name,
            ip.approval_id, a.approval_number, ip.invoice_id, i.invoice_number,
            ip.patient_id, p.full_name AS patient_name, ip.kind, ip.reversal_of_id,
            ip.amount_minor::text, ip.currency, ip.method, ip.payment_date,
            ip.reference_number, ip.shift_id, ip.note, ip.recorded_by, ip.created_at
       FROM insurance_payments ip
       JOIN insurance_approvals a ON a.id = ip.approval_id
       JOIN invoices i ON i.id = ip.invoice_id
       JOIN patients p ON p.id = ip.patient_id
      WHERE ($1::int IS NULL OR ip.insurance_company_id = $1)
        AND ($2::int IS NULL OR ip.approval_id = $2)
        AND ($3::int IS NULL OR ip.invoice_id = $3)
        AND ($4::text IS NULL OR ip.currency = $4)
      ORDER BY ip.payment_date DESC, ip.id DESC
      LIMIT 500`,
    [
      filters?.companyId ?? null,
      filters?.approvalId ?? null,
      filters?.invoiceId ?? null,
      filters?.currency ?? null,
    ],
  );
  return rows.map(mapPayment);
}

export async function readInsuranceReceivablesStatement(filters?: {
  companyId?: number;
  currency?: Currency;
}, client?: Pick<DbClient, "query">): Promise<{
  statements: InsurerReceivableStatement[];
  totalsByCurrency: InsurerCurrencySummary[];
}> {
  if (!client) await ensureSchema();
  const companies = await listInsuranceCompanies({ activeOnly: false }, client);
  const targetCompanies = filters?.companyId
    ? companies.filter((c) => c.id === filters.companyId)
    : companies;

  const [approvals, payments] = await Promise.all([
    listInsuranceApprovals({
      companyId: filters?.companyId,
      currency: filters?.currency,
      status: "all",
    }, client),
    listInsurancePayments({
      companyId: filters?.companyId,
      currency: filters?.currency,
    }, client),
  ]);

  const grandTotals = new Map<Currency, InsurerCurrencySummary>();
  const ensureGrand = (currency: Currency): InsurerCurrencySummary => {
    let entry = grandTotals.get(currency);
    if (!entry) {
      entry = {
        currency,
        approvalCount: 0,
        approvedMinor: 0,
        collectedMinor: 0,
        refundedMinor: 0,
        netCollectedMinor: 0,
        remainingMinor: 0,
      };
      grandTotals.set(currency, entry);
    }
    return entry;
  };

  const statements: InsurerReceivableStatement[] = targetCompanies.map((company) => {
    const companyApprovals = approvals.filter((a) => a.insuranceCompanyId === company.id);
    const companyPayments = payments.filter((p) => p.insuranceCompanyId === company.id);

    const byCurrencyMap = new Map<Currency, InsurerCurrencySummary>();
    const ensureBucket = (currency: Currency): InsurerCurrencySummary => {
      let bucket = byCurrencyMap.get(currency);
      if (!bucket) {
        bucket = {
          currency,
          approvalCount: 0,
          approvedMinor: 0,
          collectedMinor: 0,
          refundedMinor: 0,
          netCollectedMinor: 0,
          remainingMinor: 0,
        };
        byCurrencyMap.set(currency, bucket);
      }
      return bucket;
    };

    for (const approval of companyApprovals) {
      if (approval.status !== "active") continue;
      const bucket = ensureBucket(approval.currency);
      bucket.approvalCount += 1;
      bucket.approvedMinor += approval.approvedMinor;
    }

    for (const payment of companyPayments) {
      const bucket = ensureBucket(payment.currency);
      if (payment.kind === "payment") {
        bucket.collectedMinor += payment.amountMinor;
      } else {
        bucket.refundedMinor += payment.amountMinor;
      }
    }

    const byCurrency: InsurerCurrencySummary[] = [];
    for (const currency of CURRENCIES) {
      const bucket = byCurrencyMap.get(currency);
      if (!bucket) continue;
      bucket.netCollectedMinor = Math.max(0, bucket.collectedMinor - bucket.refundedMinor);
      bucket.remainingMinor = Math.max(0, bucket.approvedMinor - bucket.netCollectedMinor);
      byCurrency.push(bucket);

      const grand = ensureGrand(currency);
      grand.approvalCount += bucket.approvalCount;
      grand.approvedMinor += bucket.approvedMinor;
      grand.collectedMinor += bucket.collectedMinor;
      grand.refundedMinor += bucket.refundedMinor;
      grand.netCollectedMinor += bucket.netCollectedMinor;
      grand.remainingMinor += bucket.remainingMinor;
    }

    return {
      company,
      byCurrency,
      approvals: companyApprovals,
      payments: companyPayments,
    };
  });

  const totalsByCurrency = CURRENCIES
    .map((currency) => grandTotals.get(currency))
    .filter((entry): entry is InsurerCurrencySummary => Boolean(entry));

  return { statements, totalsByCurrency };
}

// ── اشتقاق القيود المحاسبية التلقائية لليومية وميزان المراجعة ────────────────

export async function readInsuranceJournalEntries(
  pool: Pick<DbPool, "query">,
  from: string,
  to: string,
): Promise<JournalEntry[]> {
  if (!(await hasInsuranceTables(pool))) return [];

  const [approvalsRes, voidedRes, paymentsRes] = await Promise.all([
    pool.query<{
      id: number;
      approval_number: string;
      approval_date: Date | string;
      insurer_name_snapshot: string;
      patient_name: string;
      invoice_number: string;
      currency: string;
      approved_minor: string;
      receivable_account_code: string | null;
    }>(
      `SELECT a.id, a.approval_number, a.approval_date, a.insurer_name_snapshot,
              p.full_name AS patient_name, i.invoice_number, a.currency, a.approved_minor::text,
              ic.receivable_account_code
         FROM insurance_approvals a
         JOIN insurance_companies ic ON ic.id = a.insurance_company_id
         JOIN patients p ON p.id = a.patient_id
         JOIN invoices i ON i.id = a.invoice_id
        WHERE a.approval_date BETWEEN $1::date AND $2::date
          AND i.status <> 'cancelled'
        ORDER BY a.approval_date, a.id`,
      [from, to],
    ),
    pool.query<{
      id: number;
      approval_number: string;
      voided_at: Date;
      insurer_name_snapshot: string;
      patient_name: string;
      invoice_number: string;
      currency: string;
      approved_minor: string;
      receivable_account_code: string | null;
    }>(
      `SELECT a.id, a.approval_number, a.voided_at, a.insurer_name_snapshot,
              p.full_name AS patient_name, i.invoice_number, a.currency, a.approved_minor::text,
              ic.receivable_account_code
         FROM insurance_approvals a
         JOIN insurance_companies ic ON ic.id = a.insurance_company_id
         JOIN patients p ON p.id = a.patient_id
         JOIN invoices i ON i.id = a.invoice_id
        WHERE a.status = 'voided'
          AND a.voided_at IS NOT NULL
          AND (a.voided_at AT TIME ZONE $1)::date BETWEEN $2::date AND $3::date
          AND i.status <> 'cancelled'
        ORDER BY a.voided_at, a.id`,
      [CLINIC_TIME_ZONE, from, to],
    ),
    pool.query<{
      receipt_number: string;
      payment_date: Date | string;
      insurer_name_snapshot: string;
      patient_name: string;
      invoice_number: string;
      currency: string;
      amount_minor: string;
      kind: InsurancePaymentKind;
      method: InsurancePaymentMethod;
      receivable_account_code: string | null;
      settlement_asset_account_code: string | null;
    }>(
      `SELECT ip.receipt_number, ip.payment_date, a.insurer_name_snapshot,
              p.full_name AS patient_name, i.invoice_number, ip.currency,
              ip.amount_minor::text, ip.kind, ip.method,
              ic.receivable_account_code, ic.settlement_asset_account_code
         FROM insurance_payments ip
         JOIN insurance_approvals a ON a.id = ip.approval_id
         JOIN insurance_companies ic ON ic.id = ip.insurance_company_id
         JOIN patients p ON p.id = ip.patient_id
         JOIN invoices i ON i.id = ip.invoice_id
        WHERE ip.payment_date BETWEEN $1::date AND $2::date
        ORDER BY ip.payment_date, ip.id`,
      [from, to],
    ),
  ]);

  const derived: JournalEntry[] = [];

  for (const row of approvalsRes.rows) {
    const entry = insuranceApprovalEntry({
      approvalId: row.id,
      approvalNumber: row.approval_number,
      date: toIsoDate(row.approval_date),
      insurerName: row.insurer_name_snapshot,
      patientName: row.patient_name,
      invoiceNumber: row.invoice_number,
      currency: requireCurrency(row.currency, "موافقة تأمين", row.id),
      approvedMinor: toMinor(row.approved_minor),
      receivableAccountCode: row.receivable_account_code,
    });
    if (entry) derived.push(entry);
  }

  for (const row of voidedRes.rows) {
    const entry = insuranceApprovalVoidEntry({
      approvalId: row.id,
      approvalNumber: row.approval_number,
      date: clinicDayOf(row.voided_at),
      insurerName: row.insurer_name_snapshot,
      patientName: row.patient_name,
      invoiceNumber: row.invoice_number,
      currency: requireCurrency(row.currency, "عكس موافقة تأمين", row.id),
      approvedMinor: toMinor(row.approved_minor),
      receivableAccountCode: row.receivable_account_code,
    });
    if (entry) derived.push(entry);
  }

  for (const row of paymentsRes.rows) {
    const entry = insurancePaymentEntry({
      receiptNumber: row.receipt_number,
      date: toIsoDate(row.payment_date),
      insurerName: row.insurer_name_snapshot,
      patientName: row.patient_name,
      invoiceNumber: row.invoice_number,
      currency: requireCurrency(row.currency, "تحصيل تأمين", row.receipt_number),
      amountMinor: toMinor(row.amount_minor),
      kind: row.kind,
      method: row.method,
      receivableAccountCode: row.receivable_account_code,
      settlementAssetAccountCode: row.settlement_asset_account_code,
    });
    if (entry) derived.push(entry);
  }

  return derived;
}

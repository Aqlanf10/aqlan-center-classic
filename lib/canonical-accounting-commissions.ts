import "server-only";
import {
  CLINIC_TIME_ZONE,
  caseOverrideTargetsWith,
  commissionDetailReportWith,
  commissionReport,
  createCaseOverrideOn,
  createManualEntryOn,
  doctorOwnsPatient,
  financeSummaryWith,
  getPool,
  insertAuditRow,
  isPeriodLockedWith,
  journalEntries,
  listCaseOverridesWith,
  patientIdsInDoctorScopeWith,
  patientInDoctorScopeWith,
  type DbClient,
  type ManualEntryLine,
} from "./db";
import { LEDGER_CURRENCIES, POSTABLE_ACCOUNTS } from "./accounting";
import { LEDGER_HISTORY_START, accountLedger, accountingPeriod } from "./accounting-reports";
import { CanonicalFinanceRefusal } from "./canonical-finance-http";
import { runCanonicalReadSnapshot } from "./canonical-read-snapshot";
import { mergeCommissionBalances } from "./commission-balance";
import { parseCaseOverrideRequest } from "./commission-override-input";
import { projectFinanceSummary, type FinanceReportAccess } from "./finance-report-visibility";
import { CLINIC_BASE_CURRENCY, isCurrency, parseAmount, type Currency } from "./money";
import { clinicDateString } from "./schedule";
import type { VerifiedDurableSession } from "./staff-durable-session";
import {
  staffOperationIdentity,
  staffOperationPatientScope,
  withStaffOperation,
} from "./staff-operation-runtime";

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const CATEGORY_PATTERN = /^[a-z_]{1,40}$/;
const COMMISSION_BALANCE_EPOCH = "1970-01-01";
const MAX_BYTES = 8 * 1024 * 1024;
const SCOPE_CONFLICT_MESSAGE = "تعذّر تثبيت نطاق المريض. احتفظ بالطلب نفسه وأعد المحاولة.";

const badRequest = (code: string, message: string) => new CanonicalFinanceRefusal(code, 400, message);
const conflict = (code: string, message: string) => new CanonicalFinanceRefusal(code, 409, message);

// ─── Accounting Journal (GET & POST /api/accounting) ────────────────────────

export async function readCanonicalAccounting(session: VerifiedDurableSession, params: URLSearchParams) {
  const today = clinicDateString(new Date(), CLINIC_TIME_ZONE);
  const monthStart = `${today.slice(0, 7)}-01`;
  const from = DATE_PATTERN.test(params.get("from") ?? "") ? params.get("from")! : monthStart;
  const to = DATE_PATTERN.test(params.get("to") ?? "") ? params.get("to")! : today;
  const [start, end] = from <= to ? [from, to] : [to, from];
  const account = params.get("account");
  const accountCurrency = params.get("currency");
  const base = CLINIC_BASE_CURRENCY;

  return runCanonicalReadSnapshot(session, "reports.financial.view", async (query, scope) => {
    if (scope.role === "reception" && !scope.isProtectedOwner()) throw new Error("STAFF_OPERATION_CAPABILITY_DENIED");
    const entries = await journalEntries(LEDGER_HISTORY_START, end, query as DbClient);
    const report = accountingPeriod(entries, start, end);
    if (account) {
      const currency: Currency = isCurrency(accountCurrency) ? accountCurrency : base;
      return {
        from: start,
        to: end,
        account,
        currency,
        ...accountLedger(report, account, currency),
        baseCurrency: base,
      };
    }
    return {
      from: start,
      to: end,
      accounts: POSTABLE_ACCOUNTS,
      currencies: LEDGER_CURRENCIES,
      balances: report.balances,
      cumulativeBalances: report.cumulativeBalances,
      accountSummaries: report.accountSummaries,
      statements: report.statements,
      entryCount: report.entryCount,
      baseCurrency: base,
    };
  }, { errorPrefix: "STAFF_READ", maxBytes: MAX_BYTES });
}

export async function commandCanonicalManualJournalPost(
  session: VerifiedDurableSession,
  source: Record<string, unknown>,
  pool = getPool(),
): Promise<{ id: number }> {
  const date = typeof source.date === "string" && DATE_PATTERN.test(source.date) ? source.date : "";
  if (!date) throw badRequest("invalid_date", "تاريخ غير صالح.");
  const description = typeof source.description === "string" ? source.description.trim() : "";
  if (!description || description.length > 200) throw badRequest("invalid_description", "اكتب بيان القيد.");
  const rawLines = Array.isArray(source.lines) ? source.lines : [];
  if (rawLines.length < 2 || rawLines.length > 20) {
    throw badRequest("invalid_line_count", "القيد يحتاج طرفين على الأقل.");
  }

  const postable = new Set(POSTABLE_ACCOUNTS.map((account) => account.code));
  const lines: ManualEntryLine[] = [];
  for (const raw of rawLines as Record<string, unknown>[]) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw badRequest("invalid_line", "اختر حسابًا تفصيليًا لكل طرف.");
    }
    const accountCode = typeof raw.accountCode === "string" ? raw.accountCode : "";
    if (!postable.has(accountCode)) {
      throw badRequest("invalid_account_code", "اختر حسابًا تفصيليًا لكل طرف.");
    }
    if (!isCurrency(raw.currency)) {
      throw badRequest("invalid_currency", "حدّد عملة كل سطر في القيد.");
    }
    const currency = raw.currency;
    const amountMinor = parseAmount(String(raw.amount ?? ""), currency);
    if (amountMinor === null || amountMinor <= 0) {
      throw badRequest("invalid_amount", "اكتب مبلغًا أكبر من صفر لكل طرف.");
    }
    const side = raw.side === "credit" ? "credit" : "debit";
    lines.push({ accountCode, currency, amountMinor, side });
  }

  const ACTION = "finance.journal.post" as const;
  return withStaffOperation(pool, session, ACTION, async (client, handle) => {
    if (await isPeriodLockedWith(client, date)) {
      throw conflict("period_locked", "الفترة مقفلة. غيّر تاريخ القفل من الإعدادات إن كان القيد لازمًا.");
    }
    const identity = await staffOperationIdentity(client, handle, ACTION);
    const id = await createManualEntryOn(client, {
      date,
      description,
      lines,
      createdBy: identity.username,
    });
    await insertAuditRow(client, {
      action: "journal.manual",
      entity: "journal",
      entityId: id,
      entityLabel: description,
      details: {
        التاريخ: date,
        البيان: description,
        الأسطر: lines
          .map((line) => `${line.side === "debit" ? "مدين" : "دائن"} ${line.accountCode} ${line.amountMinor} ${line.currency}`)
          .join(" | "),
      },
      actor: identity.username,
      actorRole: identity.role,
    });
    return { id };
  });
}

// ─── Financial Summary Report (GET /api/finance/report) ─────────────────────

export function canonicalFinanceReportAccess(grants: {
  canViewExpenses: boolean;
  canViewProfits: boolean;
}): FinanceReportAccess {
  const expenses = grants.canViewExpenses;
  const profit = expenses && grants.canViewProfits;
  return { revenue: true, expenses, profit };
}

export async function readCanonicalFinanceReport(session: VerifiedDurableSession, params: URLSearchParams) {
  const today = clinicDateString(new Date(), CLINIC_TIME_ZONE);
  const from = DATE_PATTERN.test(params.get("from") ?? "") ? params.get("from")! : today;
  const to = DATE_PATTERN.test(params.get("to") ?? "") ? params.get("to")! : today;
  const [start, end] = from <= to ? [from, to] : [to, from];

  return runCanonicalReadSnapshot(session, "reports.financial.view", async (query, scope) => {
    if (scope.role === "reception" && !scope.isProtectedOwner()) throw new Error("STAFF_OPERATION_CAPABILITY_DENIED");
    const summary = await financeSummaryWith(query, start, end);
    const access = canonicalFinanceReportAccess({
      canViewExpenses: scope.granted("finance.expenses.view"),
      canViewProfits: scope.granted("finance.profits.view"),
    });
    return projectFinanceSummary(summary, access);
  }, { errorPrefix: "STAFF_READ", maxBytes: MAX_BYTES });
}

// ─── Commissions Report (GET /api/finance/commissions) ──────────────────────

export async function readCanonicalCommissions(session: VerifiedDurableSession, params: URLSearchParams) {
  const today = clinicDateString(new Date(), CLINIC_TIME_ZONE);
  const monthStart = `${today.slice(0, 7)}-01`;
  const from = DATE_PATTERN.test(params.get("from") ?? "") ? params.get("from")! : monthStart;
  const to = DATE_PATTERN.test(params.get("to") ?? "") ? params.get("to")! : today;
  const [start, end] = from <= to ? [from, to] : [to, from];
  const base = CLINIC_BASE_CURRENCY;

  return runCanonicalReadSnapshot(session, "read:finance.commissions", async (query, scope) => {
    const viewAll = scope.granted("finance.commissions.view-all");
    const isPersonalOnly = !viewAll;
    const ownPartyId = isPersonalOnly ? scope.clinicianPartyId : null;

    if (params.get("detail") === "1") {
      if (isPersonalOnly && ownPartyId === null) {
        return {
          from: start,
          to: end,
          rows: [],
          lines: [],
          unallocatedMaterials: [],
          serviceRateFindings: [],
          baseCurrency: base,
          isPersonalOnly,
        };
      }
      const requestedDoctor = Number(params.get("doctorId"));
      const doctorId = isPersonalOnly
        ? ownPartyId
        : Number.isSafeInteger(requestedDoctor) && requestedDoctor > 0
          ? requestedDoctor
          : null;
      const currencyParam = params.get("currency");
      const categoryParam = params.get("specialty");
      const report = await commissionDetailReportWith(query as DbClient, start, end, {
        doctorId,
        currency: currencyParam && isCurrency(currencyParam) ? currencyParam : null,
        category: categoryParam && CATEGORY_PATTERN.test(categoryParam) ? categoryParam : null,
      });
      return {
        ...report,
        unallocatedMaterials: isPersonalOnly ? [] : report.unallocatedMaterials,
        baseCurrency: base,
        isPersonalOnly,
      };
    }

    if (isPersonalOnly && ownPartyId === null) {
      return {
        from: start,
        to: end,
        rows: [],
        baseCurrency: isCurrency(base) ? base : "YER",
        isPersonalOnly,
      };
    }

    const periodRows = await commissionReport(start, end, undefined, query as DbClient);
    const cumulativeRows = start === COMMISSION_BALANCE_EPOCH
      ? periodRows
      : await commissionReport(COMMISSION_BALANCE_EPOCH, end, undefined, query as DbClient);
    const allRows = mergeCommissionBalances(periodRows, cumulativeRows);
    const rows = isPersonalOnly
      ? allRows.filter((r) => ownPartyId !== null && r.doctorId === ownPartyId)
      : allRows;

    return {
      from: start,
      to: end,
      rows,
      baseCurrency: isCurrency(base) ? base : "YER",
      isPersonalOnly,
    };
  }, { errorPrefix: "STAFF_READ", maxBytes: MAX_BYTES });
}

// ─── Commission Case Overrides (GET & POST /api/finance/commission-overrides) ──

export async function readCanonicalCommissionOverrides(session: VerifiedDurableSession, params: URLSearchParams) {
  const raw = params.get("patientId");
  const patientId = raw && /^\d{1,9}$/.test(raw) ? Number(raw) : null;
  return runCanonicalReadSnapshot(session, "finance.commissions.manage-rates", async (query, scope) => {
    if (scope.patientScope.kind === "none") throw new Error("STAFF_OPERATION_RECORD_SCOPE_DENIED");
    if (patientId && patientId > 0) {
      if (scope.patientScope.kind === "own"
        && !(await patientInDoctorScopeWith(query, scope.patientScope.clinicianPartyId, patientId))) {
        return { overrides: [], targets: null };
      }
      const [overrides, targets] = await Promise.all([
        listCaseOverridesWith(query, { patientId }),
        caseOverrideTargetsWith(query, patientId),
      ]);
      return { overrides, targets };
    }
    let overrides = await listCaseOverridesWith(query, { patientId: null });
    if (scope.patientScope.kind === "own") {
      const owned = new Set(await patientIdsInDoctorScopeWith(query, scope.patientScope.clinicianPartyId));
      overrides = overrides.filter((row) => row.patientId !== null && owned.has(row.patientId));
    }
    return { overrides, targets: null };
  }, { errorPrefix: "STAFF_READ", maxBytes: MAX_BYTES });
}

export async function commandCanonicalCommissionOverrideCreate(
  session: VerifiedDurableSession,
  rawBody: unknown,
  pool = getPool(),
) {
  const parsed = parseCaseOverrideRequest(rawBody);
  if (!parsed.ok) throw badRequest("invalid_case_override", parsed.message);

  const ACTION = "finance.commissions.manage-rates" as const;
  return withStaffOperation(pool, session, ACTION, async (client, handle) => {
    const early = await staffOperationPatientScope(client, handle, ACTION);
    if (early.kind === "none") throw new Error("STAFF_OPERATION_RECORD_SCOPE_DENIED");
    const identity = await staffOperationIdentity(client, handle, ACTION);
    const result = await createCaseOverrideOn(
      client,
      {
        ...parsed.value,
        actor: identity.username,
        actorRole: identity.role,
      },
      async (patientId) => {
        const scope = await staffOperationPatientScope(client, handle, ACTION);
        if (scope.kind === "none") throw new Error("STAFF_OPERATION_RECORD_SCOPE_DENIED");
        if (scope.kind === "all") return true;
        try {
          return await doctorOwnsPatient(scope.clinicianPartyId, patientId, client, "nowait");
        } catch (error) {
          if (error && typeof error === "object" && "code" in error && error.code === "55P03") {
            throw conflict("patient_scope_conflict", SCOPE_CONFLICT_MESSAGE);
          }
          throw error;
        }
      },
    );
    if (!result.ok) {
      throw new CanonicalFinanceRefusal("case_override_refused", result.status, result.message);
    }
    return { override: result.override };
  });
}

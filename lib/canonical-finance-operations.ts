import "server-only";
import { NextResponse } from "next/server";
import {
  CLINIC_TIME_ZONE,
  adjustPartyOpeningPayableOn,
  batchUpdateExpenseCategoriesOn,
  batchUpdateLabAccountingMappingsWith,
  clearPatientOpeningBalanceOn,
  createExpenseCategoryOn,
  createPartyOn,
  createPartyOpeningAdvanceOn,
  createPartyOpeningPayableOn,
  createPayableInTransaction,
  deleteExpenseCategoryOn,
  doctorOwnsPatient,
  fxReportWith,
  getExpenseAttachmentWith,
  getExpenseWith,
  getLaboratoryWith,
  getOpenShiftWith,
  getPartyWith,
  getPatientOpeningBalanceWith,
  getPool,
  getSettingsWith,
  insertAuditRow,
  isPeriodLockedWith,
  listAppointmentsByDateWith,
  listExpenseAttachmentsWith,
  listExpenseCategoriesWith,
  listExpensesBetweenWith,
  listLabAccountingMappingsWith,
  listLabOrdersWith,
  listOpeningBalanceHistoryWith,
  listOpeningBalancesWith,
  listPartiesWith,
  listPartyOpeningsWith,
  listShiftExpensesWith,
  listShiftPaymentsWith,
  listShiftsWith,
  loadPartyDueByCurrency,
  loadPartyNativeBalanceSnapshot,
  partyBalancesWith,
  partyStatementWith,
  patientIdsInDoctorScopeWith,
  patientInDoctorScopeWith,
  postRevaluationOn,
  previewOpeningCorrectionWith,
  quoteExpenseWith,
  ratesFromSettings,
  recordExpenseAttachmentWith,
  recordExpenseOn,
  setPatientOpeningBalanceOn,
  settleLabOrdersBatchOn,
  shiftDrawerBreakdown,
  syncExpenseCategoriesAccountingMappingOn,
  updateExpenseCategoryOn,
  updateLabAccountingMappingWith,
  updatePartyOn,
  voidExpenseOn,
  voidPartyOpeningAdvanceOn,
  type CashierShift,
  type DbClient,
  type Expense,
  type ExpenseAttachment,
  type OpeningBalance,
  type Party,
  type PartyOpeningAdvance,
  type Payable,
} from "./db";
import {
  STANDARD_EXPENSE_ACCOUNTS,
  STANDARD_LAB_EXPENSE_ACCOUNTS,
  STANDARD_LAB_PAYABLE_ACCOUNTS,
  getAccountName,
} from "./accounting";
import { PARTY_AUDIT_FIELDS, auditChanges, auditSnapshot } from "./audit-diff";
import {
  loadDoctorEffectiveCommissionPoliciesWith,
  type DoctorEffectiveCommissionPolicyView,
} from "./doctor-commission-policy-view";
import { CanonicalFinanceRefusal } from "./canonical-finance-http";
import { NO_STORE } from "./canonical-patient-http";
import { runCanonicalReadSnapshot } from "./canonical-read-snapshot";
import { projectExpenseCategories } from "./expense-catalogue-visibility";
import { parseExpenseRequest, refusalStatus, type ParseResult } from "./expense-request";
import { isPartyKind, type PartyKind } from "./expenses";
import { putFile, readFileByKey, storageStatus } from "./files";
import { LAB_BALANCE_VIEW, projectLabBalanceOverview } from "./lab-balance-overview";
import { detectLabAppointmentMismatches, parseLabReconciliationParty } from "./lab-reconciliation";
import { contentMatchesMimeType, SIGNATURE_MISMATCH_MESSAGE } from "./magic-bytes";
import { CLINIC_BASE_CURRENCY, isCurrency, parseAmount, type Currency } from "./money";
import { addDays, clinicDateString } from "./schedule";
import { rateFromSettings } from "./settings";
import { DEFAULT_MAX_BYTES, validateUpload } from "./storage";
import { rateOf, refusalMessage, type RateMap, type SupplierPaymentRefusal } from "./supplier-payments";
import type { VerifiedDurableSession } from "./staff-durable-session";
import {
  staffOperationCapabilities,
  staffOperationIdentity,
  staffOperationPatientScope,
  withStaffOperation,
  type StaffOperationHandle,
  type StaffRuntimeAction,
} from "./staff-operation-runtime";

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MAX_PG_INT = 2_147_483_647;
const MAX_BYTES = 4 * 1024 * 1024;
const SCOPE_CONFLICT_MESSAGE = "تعذّر تثبيت نطاق المريض. احتفظ بالطلب نفسه وأعد المحاولة.";

const badRequest = (code: string, message: string) => new CanonicalFinanceRefusal(code, 400, message);
const forbidden = (code: string, message: string) => new CanonicalFinanceRefusal(code, 403, message);
const notFound = (code: string, message: string) => new CanonicalFinanceRefusal(code, 404, message);
const conflict = (code: string, message: string, extra?: Record<string, unknown>) =>
  new CanonicalFinanceRefusal(code, 409, message, extra);

function positiveId(raw: unknown): number | null {
  const n = typeof raw === "number"
    ? raw
    : typeof raw === "string" && /^[1-9][0-9]{0,9}$/.test(raw.trim())
      ? Number(raw.trim())
      : NaN;
  return Number.isSafeInteger(n) && n > 0 && n <= MAX_PG_INT ? n : null;
}

const optionalText = (value: unknown, max: number): string | null =>
  typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null;

async function preparePatientScopeGuard(
  client: DbClient,
  handle: StaffOperationHandle,
  action: StaffRuntimeAction,
  patientId: number,
  missingMessage: string,
): Promise<(lockedPatientId: number) => Promise<void>> {
  const early = await staffOperationPatientScope(client, handle, action);
  if (early.kind === "none") throw new Error("STAFF_OPERATION_RECORD_SCOPE_DENIED");
  const { rows: [exists] } = await client.query<{ id: number }>("SELECT id FROM patients WHERE id = $1", [patientId]);
  if (!exists || (early.kind === "own" && !(await patientInDoctorScopeWith(client, early.clinicianPartyId, patientId)))) {
    throw notFound("patient_not_found", missingMessage);
  }
  return async (lockedPatientId: number) => {
    const scope = await staffOperationPatientScope(client, handle, action);
    if (scope.kind === "none") throw new Error("STAFF_OPERATION_RECORD_SCOPE_DENIED");
    if (scope.kind === "all") return;
    let inside: boolean;
    try {
      inside = await doctorOwnsPatient(scope.clinicianPartyId, lockedPatientId, client, "nowait");
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "55P03") {
        throw conflict("patient_scope_conflict", SCOPE_CONFLICT_MESSAGE);
      }
      throw error;
    }
    if (!inside) throw notFound("patient_not_found", missingMessage);
  };
}

// ─── Expenses & Quote ───────────────────────────────────────────────────────

export function parseCanonicalExpenseInput(
  source: Record<string, unknown>,
  settingsRates: RateMap,
  grants: { canOverrideRate: boolean; canPrepay: boolean },
): ParseResult {
  const baseCheck = parseExpenseRequest({ ...source, prepayment: false }, settingsRates, grants.canOverrideRate);
  if (!baseCheck.ok) return baseCheck;
  if (source.prepayment === true && !grants.canPrepay) {
    return { ok: false, status: 403, message: "الدفعة المقدمة فوق رصيد المورد للمدير وحده." };
  }
  return parseExpenseRequest(source, settingsRates, true);
}

export async function readCanonicalExpenses(session: VerifiedDurableSession, params: URLSearchParams) {
  const today = clinicDateString(new Date(), CLINIC_TIME_ZONE);
  const from = DATE_PATTERN.test(params.get("from") ?? "") ? params.get("from")! : today;
  const to = DATE_PATTERN.test(params.get("to") ?? "") ? params.get("to")! : today;
  return runCanonicalReadSnapshot(session, "finance.expenses.view", async (query) => ({
    from,
    to,
    expenses: await listExpensesBetweenWith(query, from, to),
  }), { errorPrefix: "STAFF_READ", maxBytes: MAX_BYTES });
}

export async function readCanonicalExpenseQuote(session: VerifiedDurableSession, source: Record<string, unknown>) {
  return runCanonicalReadSnapshot(session, "finance.expenses.create", async (query, scope) => {
    const settingsRates = ratesFromSettings(await getSettingsWith(query));
    const parsed = parseCanonicalExpenseInput(source, settingsRates, {
      canOverrideRate: scope.granted("finance.fx.manage"),
      canPrepay: scope.granted("finance.reconciliation.manage"),
    });
    if (!parsed.ok) {
      throw new CanonicalFinanceRefusal("invalid_expense_quote", parsed.status as 400 | 403 | 409, parsed.message);
    }
    const value = parsed.value;
    const { reason, quote } = await quoteExpenseWith(query as DbClient, {
      category: value.category,
      partyId: value.partyId,
      payeeText: value.payeeText,
      amountMinor: value.amountMinor,
      currency: value.currency,
      baseCurrency: CLINIC_BASE_CURRENCY,
      exchangeRate: value.exchangeRate,
      payableId: value.payableId,
      note: value.note,
      createdBy: "quote",
      rates: settingsRates,
      payableExchangeRate: value.payableExchangeRate,
      rateOverrideReason: value.rateOverrideReason,
      prepaymentReason: value.prepaymentReason,
      quoteOnly: true,
    }, settingsRates);
    return {
      ok: reason === null,
      code: reason,
      message: reason ? refusalMessage(reason, quote) : null,
      status: reason ? refusalStatus(reason) : 200,
      quote,
      settingsRates,
    };
  }, { errorPrefix: "STAFF_READ", maxBytes: MAX_BYTES });
}

export async function commandCanonicalExpenseCreate(
  session: VerifiedDurableSession,
  source: Record<string, unknown>,
  pool = getPool(),
): Promise<Expense> {
  const ACTION = "finance.expenses.create" as const;
  return withStaffOperation(pool, session, ACTION, async (client, handle) => {
    const settingsRates = ratesFromSettings(await getSettingsWith(client));
    const extra = await staffOperationCapabilities(client, handle, ACTION, [
      "finance.fx.manage",
      "finance.reconciliation.manage",
    ] as const);
    const parsed = parseCanonicalExpenseInput(source, settingsRates, {
      canOverrideRate: extra.has("finance.fx.manage"),
      canPrepay: extra.has("finance.reconciliation.manage"),
    });
    if (!parsed.ok) {
      throw new CanonicalFinanceRefusal("invalid_expense", parsed.status as 400 | 403 | 409, parsed.message);
    }
    const req = parsed.value;
    const identity = await staffOperationIdentity(client, handle, ACTION);
    const { expense, reason, quote } = await recordExpenseOn(client, {
      category: req.category,
      partyId: req.partyId,
      payeeText: req.payeeText,
      amountMinor: req.amountMinor,
      currency: req.currency,
      baseCurrency: CLINIC_BASE_CURRENCY,
      exchangeRate: req.exchangeRate,
      payableId: req.payableId,
      note: req.note,
      createdBy: identity.username,
      actorRole: identity.role,
      rates: settingsRates,
      payableExchangeRate: req.payableExchangeRate,
      rateOverrideReason: req.rateOverrideReason,
      prepaymentReason: req.prepaymentReason,
      expectedQuote: req.expectedQuote,
    }, settingsRates);
    if (reason || !expense) {
      const code = reason ?? "no_shift";
      throw new CanonicalFinanceRefusal(
        code,
        refusalStatus(code) as 400 | 404 | 409,
        refusalMessage(code, quote),
        { quote },
      );
    }
    return expense;
  });
}

export async function commandCanonicalExpenseVoid(
  session: VerifiedDurableSession,
  id: number,
  reason: string | null,
  pool = getPool(),
): Promise<{ message: string }> {
  if (!Number.isSafeInteger(id) || id <= 0 || id > MAX_PG_INT) {
    throw badRequest("invalid_expense_id", "رقم السند غير صالح.");
  }
  const ACTION = "finance.expenses.void" as const;
  return withStaffOperation(pool, session, ACTION, async (client, handle) => {
    const identity = await staffOperationIdentity(client, handle, ACTION);
    const result = await voidExpenseOn(client, id, {
      actor: identity.username,
      actorRole: identity.role,
      reason,
    });
    if (!result.ok) {
      if (result.reason === "missing_reason") {
        throw badRequest("missing_reason", "اكتب سبب الإبطال — تصحيح مالي بلا سبب مُوثَّق غير مقبول.");
      }
      if (result.reason === "already_voided") {
        throw conflict("already_voided", "السند مُبطَل أصلًا — لا يُبطَل قيد الإبطال نفسه.");
      }
      if (result.reason === "closed_shift") {
        throw conflict("closed_shift", "وردية السند مقفلة ومجرودة — لا يُبطَل منها شيء بعد الاعتماد؛ القيد التصحيحي يُسجَّل في وردية مفتوحة.");
      }
      if (result.reason === "no_shift") {
        throw conflict("no_shift", "لا توجد وردية مفتوحة. إبطال سداد المورد قيدٌ في وردية اليوم — افتح الوردية أولًا.");
      }
      throw notFound("expense_not_found", "السند غير موجود.");
    }
    return {
      message: `أُبطل السند بقيد معاكس (${result.voidedVoucherNumber ?? ""}) وسُجِّل الإبطال في التدقيق — الأصل باقٍ بلا تعديل.`,
    };
  });
}

// ─── Expense Attachments ────────────────────────────────────────────────────

export async function readCanonicalExpenseAttachments(session: VerifiedDurableSession, rawExpenseId: string) {
  const expenseId = positiveId(rawExpenseId);
  if (!expenseId) throw badRequest("invalid_expense_id", "رقم السند غير صالح.");
  return runCanonicalReadSnapshot(session, "finance.expenses.view", async (query) => ({
    attachments: await listExpenseAttachmentsWith(query, expenseId),
  }), { errorPrefix: "STAFF_READ", maxBytes: MAX_BYTES });
}

export async function commandCanonicalExpenseAttachmentUpload(
  session: VerifiedDurableSession,
  rawExpenseId: string,
  form: FormData,
  pool = getPool(),
): Promise<ExpenseAttachment> {
  const expenseId = positiveId(rawExpenseId);
  if (!expenseId) throw badRequest("invalid_expense_id", "رقم السند غير صالح.");
  const file = form.get("file");
  if (!(file instanceof File)) throw badRequest("missing_file", "اختر ملفًّا.");
  const rawTitle = typeof form.get("title") === "string" ? String(form.get("title")).trim() : "";
  const title = (rawTitle || file.name || "إيصال").slice(0, 120);
  const bytes = Buffer.from(await file.arrayBuffer());
  if (!contentMatchesMimeType(bytes, file.type)) {
    throw badRequest("signature_mismatch", SIGNATURE_MISMATCH_MESSAGE);
  }
  const ACTION = "finance.expenses.create" as const;
  return withStaffOperation(pool, session, ACTION, async (client, handle) => {
    const expense = await getExpenseWith(client, expenseId);
    if (!expense) throw notFound("expense_not_found", "سند الصرف غير موجود.");
    const settings = await getSettingsWith(client);
    const configured = Number(settings["documents.max_megabytes"]);
    const maxBytes = Number.isFinite(configured) && configured > 0
      ? Math.round(configured * 1024 * 1024)
      : DEFAULT_MAX_BYTES;
    const check = validateUpload({ mimeType: file.type, sizeBytes: file.size, maxBytes });
    if (!check.ok) throw badRequest("invalid_upload", check.message);
    const storage = await storageStatus();
    if (!storage.ready) throw new CanonicalFinanceRefusal("storage_not_ready", 503, storage.message);
    const identity = await staffOperationIdentity(client, handle, ACTION);
    const stored = await putFile(bytes, check.extension);
    const attachment = await recordExpenseAttachmentWith(client, {
      expenseId,
      title,
      mimeType: file.type,
      sizeBytes: stored.sizeBytes,
      sha256: stored.sha256,
      storageKey: stored.key,
      uploadedBy: identity.username,
    });
    if (!attachment) throw notFound("expense_not_found", "سند الصرف غير موجود.");
    await insertAuditRow(client, {
      action: "expense.attachment",
      entity: "expense",
      entityId: expenseId,
      entityLabel: expense.voucherNumber,
      details: { السند: expense.voucherNumber, الملف: title, الحجم: attachment.sizeBytes },
      actor: identity.username,
      actorRole: identity.role,
    });
    return attachment;
  });
}

export async function readCanonicalExpenseAttachmentBinary(
  session: VerifiedDurableSession,
  rawId: string,
  download: boolean,
): Promise<NextResponse> {
  const id = positiveId(rawId);
  if (!id) throw badRequest("invalid_attachment_id", "رقم المرفق غير صالح.");
  const found = await runCanonicalReadSnapshot(
    session,
    "finance.expenses.view",
    async (query) => getExpenseAttachmentWith(query, id),
    { errorPrefix: "STAFF_READ", maxBytes: MAX_BYTES },
  );
  if (!found) throw notFound("attachment_not_found", "المرفق غير موجود.");
  const bytes = await readFileByKey(found.storageKey);
  if (!bytes) {
    throw new CanonicalFinanceRefusal(
      "attachment_file_missing",
      410,
      "وصف المرفق موجود وملفّه مفقود من التخزين. راجع القرص الملحق.",
    );
  }
  const name = encodeURIComponent(found.attachment.title);
  return new NextResponse(new Uint8Array(bytes), {
    headers: {
      ...NO_STORE,
      "Content-Type": found.attachment.mimeType,
      "Content-Length": String(bytes.length),
      "Content-Disposition": `${download ? "attachment" : "inline"}; filename*=UTF-8''${name}`,
      "X-Content-Type-Options": "nosniff",
    },
  });
}

// ─── Expense Categories ─────────────────────────────────────────────────────

export async function readCanonicalExpenseCategories(session: VerifiedDurableSession, params: URLSearchParams) {
  const month = params.get("month") || undefined;
  const includeInactive = params.get("includeInactive") === "true";
  return runCanonicalReadSnapshot(session, "finance.expenses.view", async (query) => {
    const { categories, summary } = await listExpenseCategoriesWith(query, { month, includeInactive });
    return projectExpenseCategories(
      {
        categories,
        summary,
        standardExpenseAccounts: STANDARD_EXPENSE_ACCOUNTS,
        baseCurrency: CLINIC_BASE_CURRENCY,
      },
      "full",
    );
  }, { errorPrefix: "STAFF_READ", maxBytes: MAX_BYTES });
}

export async function commandCanonicalExpenseCategoryCreateOrSync(
  session: VerifiedDurableSession,
  body: Record<string, unknown>,
  pool = getPool(),
) {
  const ACTION = "settings.finance.edit" as const;
  if (body.action === "sync_accounting" || body.action === "ensure_all_linked") {
    return withStaffOperation(pool, session, ACTION, async (client, handle) => {
      const identity = await staffOperationIdentity(client, handle, ACTION);
      const syncResult = await syncExpenseCategoriesAccountingMappingOn(client);
      await insertAuditRow(client, {
        actor: identity.username,
        actorRole: identity.role,
        action: "settings.update",
        entity: "expense_categories",
        entityLabel: "ضبط الربط المحاسبي التلقائي لبنود المصروفات",
        details: {
          action: "sync_accounting",
          fixedCount: syncResult.fixedCount,
          totalSynced: syncResult.totalSynced,
        },
      });
      return {
        ok: true,
        message: `تم ضبط وتأكيد الربط المحاسبي لـ ${syncResult.totalSynced} بنداً مع تفعيل الترحيل التلقائي.`,
        fixedCount: syncResult.fixedCount,
        totalSynced: syncResult.totalSynced,
        categories: syncResult.categories,
      };
    });
  }

  const name = typeof body.name === "string" ? body.name.trim() : "";
  const accountCode = typeof body.accountCode === "string" ? body.accountCode.trim() : "";
  if (!name) throw badRequest("missing_name", "اسم بند المصروف مطلوب.");
  if (!accountCode) throw badRequest("missing_account_code", "كود الحساب بدليل الحسابات مطلوب.");
  const budgetCurrency = isCurrency(body.budgetCurrency) ? body.budgetCurrency : CLINIC_BASE_CURRENCY;

  return withStaffOperation(pool, session, ACTION, async (client, handle) => {
    const identity = await staffOperationIdentity(client, handle, ACTION);
    const created = await createExpenseCategoryOn(client, {
      key: typeof body.key === "string" ? body.key : undefined,
      name,
      categoryGroup: typeof body.categoryGroup === "string" ? body.categoryGroup : undefined,
      accountCode,
      monthlyBudgetMinor: Number(body.monthlyBudgetMinor) || 0,
      annualBudgetMinor: Number(body.annualBudgetMinor) || 0,
      budgetCurrency,
      autoPostJournal: body.autoPostJournal !== false,
      description: typeof body.description === "string" ? body.description : null,
      displayOrder: Number(body.displayOrder) || 50,
    });
    await insertAuditRow(client, {
      actor: identity.username,
      actorRole: identity.role,
      action: "settings.update",
      entity: "expense_categories",
      entityLabel: created.name,
      details: {
        operation: "create",
        name: created.name,
        accountCode: created.accountCode,
        autoPostJournal: created.autoPostJournal,
        monthlyBudgetMinor: created.monthlyBudgetMinor,
      },
    });
    return { ok: true, category: created };
  });
}

export async function commandCanonicalExpenseCategoryUpdate(
  session: VerifiedDurableSession,
  body: Record<string, unknown>,
  pool = getPool(),
) {
  const ACTION = "settings.finance.edit" as const;
  if (Array.isArray(body.updates)) {
    const updates = body.updates
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && !Array.isArray(item)))
      .map((item) => ({
        id: Number(item.id),
        name: typeof item.name === "string" ? item.name : undefined,
        categoryGroup: typeof item.categoryGroup === "string" ? item.categoryGroup : undefined,
        accountCode: typeof item.accountCode === "string" ? item.accountCode : undefined,
        monthlyBudgetMinor: item.monthlyBudgetMinor !== undefined ? Number(item.monthlyBudgetMinor) : undefined,
        annualBudgetMinor: item.annualBudgetMinor !== undefined ? Number(item.annualBudgetMinor) : undefined,
        isActive: typeof item.isActive === "boolean" ? item.isActive : undefined,
        autoPostJournal: typeof item.autoPostJournal === "boolean" ? item.autoPostJournal : undefined,
      }))
      .filter((item) => Number.isSafeInteger(item.id) && item.id > 0);
    return withStaffOperation(pool, session, ACTION, async (client, handle) => {
      const identity = await staffOperationIdentity(client, handle, ACTION);
      const result = await batchUpdateExpenseCategoriesOn(client, updates);
      await insertAuditRow(client, {
        actor: identity.username,
        actorRole: identity.role,
        action: "settings.update",
        entity: "expense_categories",
        entityLabel: `تحديث ${result.updatedCount} بنداً`,
        details: { batchCount: result.updatedCount },
      });
      return { ok: true, updatedCount: result.updatedCount };
    });
  }

  const id = positiveId(body.id);
  if (!id) throw badRequest("invalid_category_id", "معرف البند غير صحيح.");
  return withStaffOperation(pool, session, ACTION, async (client, handle) => {
    const identity = await staffOperationIdentity(client, handle, ACTION);
    const success = await updateExpenseCategoryOn(client, id, {
      name: typeof body.name === "string" ? body.name : undefined,
      categoryGroup: typeof body.categoryGroup === "string" ? body.categoryGroup : undefined,
      accountCode: typeof body.accountCode === "string" ? body.accountCode : undefined,
      monthlyBudgetMinor: body.monthlyBudgetMinor !== undefined ? Number(body.monthlyBudgetMinor) : undefined,
      annualBudgetMinor: body.annualBudgetMinor !== undefined ? Number(body.annualBudgetMinor) : undefined,
      budgetCurrency: isCurrency(body.budgetCurrency) ? body.budgetCurrency : undefined,
      isActive: typeof body.isActive === "boolean" ? body.isActive : undefined,
      autoPostJournal: typeof body.autoPostJournal === "boolean" ? body.autoPostJournal : undefined,
      description: typeof body.description === "string" ? body.description : body.description === null ? null : undefined,
      displayOrder: body.displayOrder !== undefined ? Number(body.displayOrder) : undefined,
    });
    if (!success) throw notFound("category_not_found", "لم يتم العثور على البند المطلوب تحديثه.");
    await insertAuditRow(client, {
      actor: identity.username,
      actorRole: identity.role,
      action: "settings.update",
      entity: "expense_categories",
      entityId: id,
      entityLabel: typeof body.name === "string" && body.name.trim() ? body.name.trim() : `بند #${id}`,
      details: {
        id,
        name: body.name,
        accountCode: body.accountCode,
        autoPostJournal: body.autoPostJournal,
        monthlyBudgetMinor: body.monthlyBudgetMinor,
      },
    });
    return { ok: true };
  });
}

export async function commandCanonicalExpenseCategoryDelete(
  session: VerifiedDurableSession,
  rawId: string | null,
  pool = getPool(),
) {
  const id = positiveId(rawId);
  if (!id) throw badRequest("invalid_category_id", "معرف البند غير صحيح.");
  const ACTION = "settings.finance.edit" as const;
  return withStaffOperation(pool, session, ACTION, async (client, handle) => {
    const identity = await staffOperationIdentity(client, handle, ACTION);
    const result = await deleteExpenseCategoryOn(client, id);
    if (!result.success) throw notFound("category_not_found", "تعذّر حذف أو تعطيل البند.");
    await insertAuditRow(client, {
      actor: identity.username,
      actorRole: identity.role,
      action: "settings.update",
      entity: "expense_categories",
      entityId: id,
      entityLabel: `بند #${id}`,
      details: { deactivated: result.deactivated },
    });
    return { ok: true, deactivated: result.deactivated };
  });
}

// ─── Payables ───────────────────────────────────────────────────────────────

export async function readCanonicalPayables(session: VerifiedDurableSession, params: URLSearchParams) {
  const nativeView = params.has("view");
  if (nativeView && (params.getAll("view").length !== 1 || params.get("view") !== "party-balances-v1"
    || [...params.keys()].some((key) => key !== "view"))) {
    throw badRequest("invalid_payables_view", "نطاق أرصدة الجهات غير صالح.");
  }
  const partyId = Number(params.get("partyId"));
  return runCanonicalReadSnapshot(session, "finance.suppliers.view", async (query) => {
    if (nativeView) {
      const snapshot = await loadPartyNativeBalanceSnapshot(query);
      return {
        view: "party-balances-v1" as const,
        partyIdentities: snapshot.partyIdentities,
        balancesByCurrency: snapshot.balancesByCurrency,
        observedAt: new Date().toISOString(),
      };
    }
    const baseCurrency = CLINIC_BASE_CURRENCY;
    if (Number.isSafeInteger(partyId) && partyId > 0 && partyId <= MAX_PG_INT) {
      const [party, statement] = await Promise.all([getPartyWith(query, partyId), partyStatementWith(query, partyId)]);
      if (!party) throw notFound("party_not_found", "الجهة غير موجودة.");
      return {
        ...statement,
        baseCurrency,
        party: { id: party.id, name: party.name, kind: party.kind, phone: party.phone },
      };
    }
    return { balances: await partyBalancesWith(query), baseCurrency };
  }, { errorPrefix: "STAFF_READ", maxBytes: MAX_BYTES });
}

export async function commandCanonicalPayableCreate(
  session: VerifiedDurableSession,
  source: Record<string, unknown>,
  pool = getPool(),
): Promise<Payable> {
  const partyId = positiveId(source.partyId);
  if (!partyId) throw badRequest("invalid_party", "اختر الجهة.");
  const description = typeof source.description === "string" ? source.description.trim() : "";
  if (!description || description.length > 200) throw badRequest("invalid_description", "اكتب بيان الالتزام.");
  const currency = isCurrency(source.currency) ? source.currency : null;
  if (!currency) throw badRequest("invalid_currency", "اختر العملة.");
  const amountMinor = parseAmount(String(source.amount ?? ""), currency);
  if (amountMinor === null || amountMinor === 0) throw badRequest("invalid_amount", "اكتب مبلغًا أكبر من صفر.");
  const dueDate = typeof source.dueDate === "string" && DATE_PATTERN.test(source.dueDate) ? source.dueDate : null;
  const requestedCategory = typeof source.category === "string" && source.category.trim()
    ? source.category.trim().slice(0, 40)
    : null;

  const ACTION = "finance.payables.record" as const;
  return withStaffOperation(pool, session, ACTION, async (client, handle) => {
    const { rows: [party] } = await client.query<{ id: number; name: string; kind: string }>(
      "SELECT id, name, kind FROM parties WHERE id = $1 FOR SHARE",
      [partyId],
    );
    if (!party) throw notFound("party_not_found", "الجهة غير موجودة.");
    const settings = await getSettingsWith(client);
    const base = CLINIC_BASE_CURRENCY;
    const exchangeRate = rateFromSettings(settings, currency, base);
    if (exchangeRate === null) throw conflict("missing_rate", "سعر الصرف غير مضبوط في الإعدادات.");
    const identity = await staffOperationIdentity(client, handle, ACTION);
    const category = requestedCategory ?? (party.kind === "lab" ? "lab" : "supplier");
    const payable = await createPayableInTransaction(client, {
      partyId,
      category,
      description,
      amountMinor,
      currency,
      baseCurrency: base,
      exchangeRate,
      labOrderId: null,
      dueDate,
      createdBy: identity.username,
    });
    if (!payable) throw new Error("Failed to insert payable row");
    await insertAuditRow(client, {
      action: "payable.create",
      entity: "payable",
      entityId: payable.id,
      entityLabel: payable.description,
      details: {
        الجهة: payable.partyName,
        البيان: payable.description,
        المبلغ: payable.amountMinor,
        العملة: payable.currency,
        سعر_الصرف: payable.exchangeRate,
        المكافئ: payable.baseAmountMinor,
        الاستحقاق: payable.dueDate,
        التصنيف: payable.category,
      },
      actor: identity.username,
      actorRole: identity.role,
    });
    return payable;
  });
}

// ─── Parties Directory & Management ─────────────────────────────────────────

export type ProjectedParty = Omit<Party, "commissionPercent"> & {
  commissionPercent?: number;
  effectiveCommissionPolicy?: DoctorEffectiveCommissionPolicyView | null;
};

/**
 * Explicit allowlist projection for `/api/parties` (Owner Money Rule 6615124926):
 * `commissionPercent` is included only for actors granted commission-rate visibility
 * (or `finance.commissions.view-own` on their own clinician party row).
 * When unauthorized, `commissionPercent` is omitted — never zeroed.
 */
export function projectCanonicalParty(
  party: Party,
  authority: {
    canViewAllCommissions: boolean;
    canViewOwnCommissions: boolean;
    clinicianPartyId: number | null;
    canManageParties: boolean;
  },
): ProjectedParty {
  const showCommission = party.kind === "doctor"
    ? authority.canViewAllCommissions
      || authority.canManageParties
      || (authority.canViewOwnCommissions && authority.clinicianPartyId !== null && party.id === authority.clinicianPartyId)
    : authority.canManageParties;

  const out: ProjectedParty = {
    id: party.id,
    name: party.name,
    kind: party.kind,
    phone: party.phone,
    note: party.note,
    isActive: party.isActive,
  };
  if (party.whatsapp !== undefined) out.whatsapp = party.whatsapp;
  if (party.address !== undefined) out.address = party.address;
  if (party.contactPerson !== undefined) out.contactPerson = party.contactPerson;
  if (party.currency !== undefined) out.currency = party.currency;
  if (party.deliveryDays !== undefined) out.deliveryDays = party.deliveryDays;
  if (showCommission) out.commissionPercent = party.commissionPercent;
  return out;
}

export async function readCanonicalParties(session: VerifiedDurableSession, params: URLSearchParams): Promise<ProjectedParty[]> {
  const rawKind = params.get("kind");
  const kind: PartyKind | undefined = isPartyKind(rawKind) ? rawKind : undefined;
  return runCanonicalReadSnapshot(session, "read:parties.directory", async (query, scope) => {
    const [parties, commissionPolicies] = await Promise.all([
      listPartiesWith(query, kind),
      kind && kind !== "doctor"
        ? Promise.resolve(new Map<number, DoctorEffectiveCommissionPolicyView>())
        : loadDoctorEffectiveCommissionPoliciesWith(query),
    ]);
    const authority = {
      canViewAllCommissions: scope.granted("finance.commissions.view-all") || scope.granted("finance.commissions.manage-rates"),
      canViewOwnCommissions: scope.granted("finance.commissions.view-own"),
      clinicianPartyId: scope.clinicianPartyId,
      canManageParties: scope.granted("finance.parties.manage"),
    };
    return parties.map((party) => {
      const projected = projectCanonicalParty(party, authority);
      if (party.kind === "doctor" && projected.commissionPercent !== undefined) {
        projected.effectiveCommissionPolicy = commissionPolicies.get(party.id) ?? null;
      }
      return projected;
    });
  }, { errorPrefix: "STAFF_READ", maxBytes: MAX_BYTES });
}

function parseCommissionPercent(raw: unknown): number {
  const value = Number(String(raw ?? 0).replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660)));
  if (!Number.isFinite(value) || value < 0 || value > 100) {
    throw badRequest("invalid_commission_percent", "النسبة بين 0 و100.");
  }
  return value;
}

export async function commandCanonicalPartyCreate(
  session: VerifiedDurableSession,
  source: Record<string, unknown>,
  pool = getPool(),
): Promise<Party> {
  const name = typeof source.name === "string" ? source.name.trim() : "";
  if (!name || name.length > 120) throw badRequest("invalid_party_name", "اكتب اسم الجهة.");
  if (!isPartyKind(source.kind)) throw badRequest("invalid_party_kind", "اختر نوع الجهة.");
  const kind: PartyKind = source.kind;
  const commissionPercent = parseCommissionPercent(source.commissionPercent ?? 0);
  const phone = optionalText(source.phone, 40);
  const note = optionalText(source.note, 300);

  const ACTION = "finance.parties.manage" as const;
  return withStaffOperation(pool, session, ACTION, async (client, handle) => {
    const identity = await staffOperationIdentity(client, handle, ACTION);
    const party = await createPartyOn(
      client,
      { name, kind, phone, commissionPercent, note },
      { actor: identity.username, actorRole: identity.role, reason: "إنشاء جهة" },
    );
    await insertAuditRow(client, {
      action: "party.create",
      entity: "party",
      entityId: party.id,
      entityLabel: party.name,
      details: auditSnapshot(party as unknown as Record<string, unknown>, PARTY_AUDIT_FIELDS),
      actor: identity.username,
      actorRole: identity.role,
    });
    return party;
  });
}

export async function commandCanonicalExternalPartyCreate(
  session: VerifiedDurableSession,
  source: Record<string, unknown>,
  pool = getPool(),
): Promise<Party> {
  const ACTION = "finance.parties.manage" as const;
  await withStaffOperation(pool, session, ACTION, async (client, handle) => {
    await staffOperationIdentity(client, handle, ACTION);
  });
  if (source.kind === "doctor" || source.kind === "employee") {
    throw conflict(
      "internal_party_requires_hr_onboarding",
      "إضافة طبيب أو موظف داخلي تتم عبر المسار الموحّد في الموارد البشرية (/hr?tab=staff&onboarding=1) لمنع تكرار الجهات وفقدان الربط.",
      { redirectHref: "/hr?tab=staff&onboarding=1" },
    );
  }
  return commandCanonicalPartyCreate(session, source, pool);
}

export async function commandCanonicalPartyUpdate(
  session: VerifiedDurableSession,
  rawId: string,
  source: Record<string, unknown>,
  pool = getPool(),
): Promise<Party> {
  const id = positiveId(rawId);
  if (!id) throw badRequest("invalid_party_id", "رقم الجهة غير صالح.");

  const patch: {
    name?: string;
    phone?: string | null;
    commissionPercent?: number;
    note?: string | null;
    isActive?: boolean;
  } = {};
  if (typeof source.name === "string") {
    const name = source.name.trim();
    if (!name || name.length > 120) throw badRequest("invalid_party_name", "اكتب اسم الجهة.");
    patch.name = name;
  }
  if (typeof source.phone === "string") patch.phone = source.phone.trim().slice(0, 40) || null;
  if (typeof source.note === "string") patch.note = source.note.trim().slice(0, 300) || null;
  if (typeof source.isActive === "boolean") patch.isActive = source.isActive;
  if (source.commissionPercent !== undefined) patch.commissionPercent = parseCommissionPercent(source.commissionPercent);
  if (Object.keys(patch).length === 0) throw badRequest("empty_party_patch", "لا يوجد ما يُحدَّث.");

  const reason = optionalText(source.reason, 300);
  const ACTION = "finance.parties.manage" as const;
  return withStaffOperation(pool, session, ACTION, async (client, handle) => {
    const { rows: [locked] } = await client.query<{ id: number }>("SELECT id FROM parties WHERE id = $1 FOR UPDATE", [id]);
    if (!locked) throw notFound("party_not_found", "الجهة غير موجودة.");
    const before = await getPartyWith(client, id);
    const identity = await staffOperationIdentity(client, handle, ACTION);
    const updated = await updatePartyOn(client, id, patch, {
      actor: identity.username,
      actorRole: identity.role,
      reason,
    });
    if (!before || !updated) throw notFound("party_not_found", "الجهة غير موجودة.");
    const changes = auditChanges(
      before as unknown as Record<string, unknown>,
      updated as unknown as Record<string, unknown>,
      PARTY_AUDIT_FIELDS,
    );
    if (Object.keys(changes).length > 0) {
      await insertAuditRow(client, {
        action: "party.update",
        entity: "party",
        entityId: id,
        entityLabel: updated.name,
        details: { ...changes, ...(reason ? { السبب: reason } : {}) },
        actor: identity.username,
        actorRole: identity.role,
      });
    }
    return updated;
  });
}

// ─── Patient Opening Balances ───────────────────────────────────────────────

export async function readCanonicalOpeningBalances(session: VerifiedDurableSession, search: URLSearchParams) {
  if (search.get("preview") === "1") {
    const patientId = positiveId(search.get("patientId"));
    const currency = search.get("currency") || CLINIC_BASE_CURRENCY;
    const clear = search.get("clear") === "1";
    if (!patientId) throw badRequest("invalid_patient_id", "رقم المريض غير صالح.");
    if (!isCurrency(currency)) throw badRequest("invalid_currency", "عملة الرصيد غير صالحة.");
    const amountMinor = clear ? null : parseAmount(search.get("amount") ?? "", currency);
    if (!clear && (amountMinor === null || amountMinor <= 0)) {
      throw badRequest("invalid_amount", "اكتب المبلغ المصحّح لمعاينة أثره.");
    }
    return runCanonicalReadSnapshot(session, "finance.reconciliation.view", async (query, scope) => {
    if (scope.role === "reception" && !scope.isProtectedOwner()) throw new Error("STAFF_OPERATION_CAPABILITY_DENIED");
      if (scope.patientScope.kind === "none") throw new Error("STAFF_OPERATION_RECORD_SCOPE_DENIED");
      const { rows: [exists] } = await query.query<{ id: number }>("SELECT id FROM patients WHERE id = $1", [patientId]);
      if (!exists || (scope.patientScope.kind === "own"
        && !(await patientInDoctorScopeWith(query, scope.patientScope.clinicianPartyId, patientId)))) {
        throw notFound("patient_not_found", "المريض غير موجود.");
      }
      return { preview: await previewOpeningCorrectionWith(query as DbClient, patientId, currency, clear ? null : amountMinor) };
    }, { errorPrefix: "STAFF_READ", maxBytes: MAX_BYTES });
  }

  const historyRaw = search.get("history");
  if (historyRaw !== null && historyRaw !== "") {
    const historyFor = positiveId(historyRaw);
    if (historyFor) {
      return runCanonicalReadSnapshot(session, "finance.reconciliation.view", async (query, scope) => {
    if (scope.role === "reception" && !scope.isProtectedOwner()) throw new Error("STAFF_OPERATION_CAPABILITY_DENIED");
        if (scope.patientScope.kind === "none") throw new Error("STAFF_OPERATION_RECORD_SCOPE_DENIED");
        const { rows: [exists] } = await query.query<{ id: number }>("SELECT id FROM patients WHERE id = $1", [historyFor]);
        if (!exists || (scope.patientScope.kind === "own"
          && !(await patientInDoctorScopeWith(query, scope.patientScope.clinicianPartyId, historyFor)))) {
          throw notFound("patient_not_found", "المريض غير موجود.");
        }
        return { history: await listOpeningBalanceHistoryWith(query, historyFor) };
      }, { errorPrefix: "STAFF_READ", maxBytes: MAX_BYTES });
    }
  }

  return runCanonicalReadSnapshot(session, "finance.reconciliation.view", async (query, scope) => {
    if (scope.patientScope.kind === "none") throw new Error("STAFF_OPERATION_RECORD_SCOPE_DENIED");
    let balances = await listOpeningBalancesWith(query);
    if (scope.patientScope.kind === "own") {
      const owned = new Set(await patientIdsInDoctorScopeWith(query, scope.patientScope.clinicianPartyId));
      balances = balances.filter((row) => owned.has(row.patientId));
    }
    const totalsByCurrency: Record<string, number> = {};
    for (const row of balances) totalsByCurrency[row.currency] = (totalsByCurrency[row.currency] ?? 0) + row.amountMinor;
    return {
      balances,
      baseCurrency: CLINIC_BASE_CURRENCY,
      totalMinor: totalsByCurrency[CLINIC_BASE_CURRENCY] ?? 0,
      totalsByCurrency,
    };
  }, { errorPrefix: "STAFF_READ", maxBytes: MAX_BYTES });
}

export async function commandCanonicalOpeningBalanceSet(
  session: VerifiedDurableSession,
  source: Record<string, unknown>,
  pool = getPool(),
): Promise<OpeningBalance> {
  const patientId = positiveId(source.patientId);
  if (!patientId) throw badRequest("invalid_patient_id", "اختر المريض أولًا.");
  const currency = source.currency === undefined || source.currency === null || source.currency === ""
    ? CLINIC_BASE_CURRENCY
    : source.currency;
  if (!isCurrency(currency)) throw badRequest("invalid_currency", "عملة الرصيد غير صالحة.");
  const amountMinor = parseAmount(String(source.amount ?? ""), currency);
  if (amountMinor === null || amountMinor <= 0) {
    throw badRequest("invalid_amount", "اكتب المبلغ الذي كان على المريض قبل بدء النظام.");
  }
  const today = clinicDateString(new Date(), CLINIC_TIME_ZONE);
  const asOfDate = typeof source.asOfDate === "string" && DATE_PATTERN.test(source.asOfDate) ? source.asOfDate : today;
  if (asOfDate > today) throw badRequest("future_date", "تاريخ الرصيد الافتتاحي لا يكون في المستقبل.");
  const note = optionalText(source.note, 300);
  const reason = optionalText(source.reason, 300);

  const ACTION = "finance.opening-balances.manage" as const;
  return withStaffOperation(pool, session, ACTION, async (client, handle) => {
    const provePatient = await preparePatientScopeGuard(client, handle, ACTION, patientId, "المريض غير موجود.");
    if (await isPeriodLockedWith(client, asOfDate)) {
      throw conflict("period_locked", "الفترة مقفلة. اختر تاريخًا بعد تاريخ الإقفال.");
    }
    const before = await getPatientOpeningBalanceWith(client, patientId, currency);
    if (before && !reason) {
      throw badRequest("missing_reason", "للمريض رصيدٌ افتتاحي مسجّل. اكتب سبب تعديله.");
    }
    if (before && (await isPeriodLockedWith(client, before.asOfDate))) {
      throw conflict("period_locked", "الرصيد الحالي في فترة مقفلة. لا يُعدَّل.");
    }
    const identity = await staffOperationIdentity(client, handle, ACTION);
    const balance = await setPatientOpeningBalanceOn(
      client,
      {
        patientId,
        currency,
        amountMinor,
        asOfDate,
        note,
        createdBy: identity.username,
        reason,
        addOnly: false,
        expectedBefore: before ? { amountMinor: before.amountMinor, asOfDate: before.asOfDate } : null,
      },
      provePatient,
    );
    if (!balance) throw notFound("patient_not_found", "المريض غير موجود.");
    await insertAuditRow(client, {
      action: "opening_balance.set",
      entity: "patient",
      entityId: patientId,
      entityLabel: balance.patientName,
      details: {
        المبلغ: amountMinor,
        العملة: currency,
        التاريخ: asOfDate,
        ملاحظة: note,
        ...(before ? { المبلغ_السابق: before.amountMinor, التاريخ_السابق: before.asOfDate, السبب: reason } : {}),
      },
      actor: identity.username,
      actorRole: identity.role,
    });
    return balance;
  });
}

export async function commandCanonicalOpeningBalanceDelete(
  session: VerifiedDurableSession,
  params: URLSearchParams,
  pool = getPool(),
): Promise<{ ok: true }> {
  const patientId = positiveId(params.get("patientId"));
  if (!patientId) throw badRequest("invalid_patient_id", "رقم المريض غير صالح.");
  const reason = (params.get("reason") ?? "").trim().slice(0, 300);
  const currencyParam = params.get("currency") || CLINIC_BASE_CURRENCY;
  if (!isCurrency(currencyParam)) throw badRequest("invalid_currency", "عملة الرصيد غير صالحة.");
  if (reason.length < 3) throw badRequest("missing_reason", "اكتب سبب حذف الرصيد الافتتاحي.");

  const ACTION = "finance.opening-balances.manage" as const;
  return withStaffOperation(pool, session, ACTION, async (client, handle) => {
    const provePatient = await preparePatientScopeGuard(client, handle, ACTION, patientId, "لا رصيد افتتاحي لهذا المريض.");
    const existing = await getPatientOpeningBalanceWith(client, patientId, currencyParam);
    if (!existing) throw notFound("opening_not_found", "لا رصيد افتتاحي لهذا المريض.");
    if (await isPeriodLockedWith(client, existing.asOfDate)) {
      throw conflict("period_locked", "الفترة مقفلة. لا يُحذف رصيد افتتاحي داخلها.");
    }
    const identity = await staffOperationIdentity(client, handle, ACTION);
    const cleared = await clearPatientOpeningBalanceOn(
      client,
      patientId,
      identity.username,
      reason,
      currencyParam,
      { amountMinor: existing.amountMinor, asOfDate: existing.asOfDate },
      provePatient,
    );
    if (!cleared) throw notFound("opening_not_found", "لا رصيد افتتاحي لهذا المريض.");
    await insertAuditRow(client, {
      action: "opening_balance.clear",
      entity: "patient",
      entityId: patientId,
      entityLabel: existing.patientName,
      details: {
        المبلغ_المحذوف: existing.amountMinor,
        العملة: currencyParam,
        التاريخ: existing.asOfDate,
        السبب: reason,
      },
      actor: identity.username,
      actorRole: identity.role,
    });
    return { ok: true };
  });
}

// ─── Party Opening Balances & Advances ──────────────────────────────────────

export async function readCanonicalPartyOpenings(session: VerifiedDurableSession) {
  return runCanonicalReadSnapshot(session, "finance.opening-balances.manage", async (query) => {
    const [openings, labs, suppliers] = await Promise.all([
      listPartyOpeningsWith(query),
      listPartiesWith(query, "lab"),
      listPartiesWith(query, "supplier"),
    ]);
    const parties = [...labs, ...suppliers].map((party) => ({
      id: party.id,
      name: party.name,
      kind: party.kind,
    }));
    return { ...openings, parties, canEdit: true };
  }, { errorPrefix: "STAFF_READ", maxBytes: MAX_BYTES });
}

export async function commandCanonicalPartyOpeningCreate(
  session: VerifiedDurableSession,
  source: Record<string, unknown>,
  pool = getPool(),
): Promise<Payable | PartyOpeningAdvance> {
  const kind = source.kind === "advance" ? "advance" : source.kind === "payable" ? "payable" : null;
  if (!kind) throw badRequest("invalid_kind", "حدّد النوع: دَينٌ علينا أم رصيدٌ مقدَّم لنا.");
  const partyId = positiveId(source.partyId);
  if (!partyId) throw badRequest("invalid_party_id", "اختر المختبر أو المورّد.");
  const currency = source.currency === undefined || source.currency === "" ? CLINIC_BASE_CURRENCY : source.currency;
  if (!isCurrency(currency)) throw badRequest("invalid_currency", "العملة يجب أن تكون YER أو SAR أو USD.");
  const amountMinor = parseAmount(String(source.amount ?? ""), currency);
  if (amountMinor === null || amountMinor <= 0) {
    throw badRequest("invalid_amount", "اكتب المبلغ السابق بعملته — أكبر من صفر.");
  }
  const today = clinicDateString(new Date(), CLINIC_TIME_ZONE);
  const asOfDate = typeof source.asOfDate === "string" && DATE_PATTERN.test(source.asOfDate) ? source.asOfDate : null;
  if (!asOfDate) throw badRequest("invalid_as_of_date", "اكتب تاريخ الرصيد (حتى تاريخ).");
  if (asOfDate > today) throw badRequest("future_as_of_date", "تاريخ الرصيد السابق لا يكون في المستقبل.");
  const dueDate = typeof source.dueDate === "string" && DATE_PATTERN.test(source.dueDate) ? source.dueDate : null;
  const reason = optionalText(source.reason, 300);
  if (!reason || reason.length < 3) {
    throw badRequest("missing_reason", "اكتب سبب الإدخال — مثل: كشف حساب ورقي قبل بدء النظام.");
  }

  const ACTION = "finance.opening-balances.manage" as const;
  return withStaffOperation(pool, session, ACTION, async (client, handle) => {
    if (await isPeriodLockedWith(client, asOfDate)) {
      throw conflict("period_locked", "الفترة مقفلة. اختر تاريخًا بعد تاريخ الإقفال.");
    }
    const exchangeRate = rateFromSettings(await getSettingsWith(client), currency, CLINIC_BASE_CURRENCY);
    if (exchangeRate === null) {
      throw conflict("missing_rate", "سعر الصرف غير مضبوط. اضبطه في الإعدادات أولًا.");
    }
    const identity = await staffOperationIdentity(client, handle, ACTION);
    const common = {
      partyId,
      currency,
      amountMinor,
      exchangeRate,
      asOfDate,
      reference: optionalText(source.reference, 120),
      note: optionalText(source.note, 300),
      reason,
      actor: identity.username,
      actorRole: identity.role,
    };
    const result = kind === "payable"
      ? await createPartyOpeningPayableOn(client, { ...common, dueDate })
      : await createPartyOpeningAdvanceOn(client, common);
    if (!result.ok) {
      throw new CanonicalFinanceRefusal("party_opening_refused", result.status as 400 | 404 | 409, result.message);
    }
    return result.value;
  });
}

export async function commandCanonicalPartyOpeningPatch(
  session: VerifiedDurableSession,
  source: Record<string, unknown>,
  pool = getPool(),
): Promise<Payable | PartyOpeningAdvance> {
  const reason = optionalText(source.reason, 300);
  if (!reason || reason.length < 3) {
    throw badRequest("missing_reason", "اكتب سبب التصحيح — يبقى في السجل مع القيمتين.");
  }
  const ACTION = "finance.opening-balances.manage" as const;
  if (source.action === "adjust") {
    const payableId = positiveId(source.payableId);
    if (!payableId) throw badRequest("invalid_payable_id", "الرصيد الافتتاحي غير محدد.");
    if (source.currency !== undefined && !isCurrency(source.currency)) {
      throw badRequest("invalid_currency", "العملة يجب أن تكون YER أو SAR أو USD.");
    }
    const expectedCurrency = source.currency !== undefined && isCurrency(source.currency) ? source.currency : undefined;
    return withStaffOperation(pool, session, ACTION, async (client, handle) => {
      const identity = await staffOperationIdentity(client, handle, ACTION);
      const result = await adjustPartyOpeningPayableOn(client, {
        payableId,
        amount: String(source.amount ?? ""),
        expectedCurrency,
        reason,
        actor: identity.username,
        actorRole: identity.role,
      });
      if (!result.ok) {
        throw new CanonicalFinanceRefusal("party_opening_adjust_refused", result.status as 400 | 404 | 409, result.message);
      }
      return result.value;
    });
  }
  if (source.action === "void_advance") {
    const id = positiveId(source.id);
    if (!id) throw badRequest("invalid_advance_id", "الرصيد المقدَّم غير محدد.");
    return withStaffOperation(pool, session, ACTION, async (client, handle) => {
      const identity = await staffOperationIdentity(client, handle, ACTION);
      const result = await voidPartyOpeningAdvanceOn(client, {
        id,
        reason,
        actor: identity.username,
        actorRole: identity.role,
      });
      if (!result.ok) {
        throw new CanonicalFinanceRefusal("party_advance_void_refused", result.status as 400 | 404 | 409, result.message);
      }
      return result.value;
    });
  }
  throw badRequest("unknown_action", "إجراءٌ غير معروف.");
}

// ─── FX Translation & Revaluation ───────────────────────────────────────────

export async function readCanonicalFxReport(session: VerifiedDurableSession, params: URLSearchParams) {
  const today = clinicDateString(new Date(), CLINIC_TIME_ZONE);
  const raw = params.get("asOf");
  const asOf = raw && DATE_PATTERN.test(raw) && raw <= today ? raw : today;
  return runCanonicalReadSnapshot(
    session,
    "finance.reconciliation.view",
    async (query) => fxReportWith(query as DbClient, asOf),
    { errorPrefix: "STAFF_READ", maxBytes: MAX_BYTES },
  );
}

export async function commandCanonicalFxRevaluation(
  session: VerifiedDurableSession,
  source: Record<string, unknown>,
  pool = getPool(),
): Promise<never> {
  if (!isCurrency(source.currency)) throw badRequest("invalid_currency", "اختر العملة.");
  const currency = source.currency;
  const today = clinicDateString(new Date(), CLINIC_TIME_ZONE);
  const asOf = typeof source.asOf === "string" && DATE_PATTERN.test(source.asOf) && source.asOf <= today
    ? source.asOf
    : today;

  const ACTION = "finance.fx.manage" as const;
  return withStaffOperation(pool, session, ACTION, async (client, handle) => {
    const identity = await staffOperationIdentity(client, handle, ACTION);
    const { reason } = await postRevaluationOn(client, {
      currency,
      asOf,
      createdBy: identity.username,
    });
    if (reason === "locked") {
      throw conflict("period_locked", "الفترة مقفلة. لا يُرحَّل فيها قيد.");
    }
    throw conflict(
      "native_ledger",
      "الدفاتر بعملاتها الأصلية — لا يُرحَّل قيد إعادة تقييم. قيمة ما نملكه من كل عملة بسعر اليوم معروضةٌ للعلم في هذه الشاشة.",
      { reason: "native_ledger" },
    );
  });
}

// ─── Shift Reconciliation ───────────────────────────────────────────────────

type ReconcileShiftSummary = Omit<CashierShift, "note" | "differenceReason"> &
  Partial<Pick<CashierShift, "note" | "differenceReason">>;

export async function readCanonicalFinanceReconciliation(session: VerifiedDurableSession) {
  return runCanonicalReadSnapshot(session, "finance.reconciliation.view", async (query, scope) => {
    if (scope.role === "reception" && !scope.isProtectedOwner()) throw new Error("STAFF_OPERATION_CAPABILITY_DENIED");
    const canSeeNotes = scope.granted("finance.payments.view")
      && scope.granted("finance.expenses.view")
      && scope.patientScope.kind === "all";
    const projectShift = ({ note, differenceReason, ...rest }: CashierShift): ReconcileShiftSummary =>
      canSeeNotes ? { ...rest, note, differenceReason } : rest;

    const baseCurrency: Currency = CLINIC_BASE_CURRENCY;
    const openShift = await getOpenShiftWith(query);
    let currentShiftSummary = null;
    if (openShift) {
      const [payments, expenses, drawer] = await Promise.all([
        listShiftPaymentsWith(query, openShift.id, { doctorPartyId: null, limit: 100_000 }),
        listShiftExpensesWith(query, openShift.id),
        shiftDrawerBreakdown(openShift, query),
      ]);
      currentShiftSummary = {
        shift: projectShift(openShift),
        paymentsCount: payments.length,
        expensesCount: expenses.length,
        income: drawer.cashIn,
        refunds: drawer.cashRefunds,
        nonCashIn: drawer.nonCashIn,
        nonCashRefunds: drawer.nonCashRefunds,
        expenses: drawer.spent,
        expected: drawer.expected,
      };
    }
    const pastShifts = (await listShiftsWith(query, 30)).map(projectShift);
    return {
      clinicTimeZone: CLINIC_TIME_ZONE,
      baseCurrency,
      openShift: currentShiftSummary,
      shifts: pastShifts,
    };
  }, { errorPrefix: "STAFF_READ", maxBytes: MAX_BYTES });
}

// ─── Lab Accounting Mappings ────────────────────────────────────────────────

export async function readCanonicalLabAccountingMappings(session: VerifiedDurableSession) {
  return runCanonicalReadSnapshot(session, "finance.reconciliation.view", async (query) => {
    const mappings = await listLabAccountingMappingsWith(query);
    const summary = {
      totalLabs: mappings.length,
      activeLabs: mappings.filter((m) => m.isActive).length,
      totalOwedMinor: mappings.reduce((sum, m) => sum + m.totalOwedMinor, 0),
      totalPaidMinor: mappings.reduce((sum, m) => sum + m.totalPaidMinor, 0),
      totalDueMinor: mappings.reduce((sum, m) => sum + m.dueMinor, 0),
      activeOrdersTotal: mappings.reduce((sum, m) => sum + m.activeOrdersCount, 0),
      customMappedCount: mappings.filter(
        (m) => m.expenseAccountCode !== "5101" || m.payableAccountCode !== "2101",
      ).length,
    };
    return {
      mappings,
      standardExpenseAccounts: STANDARD_LAB_EXPENSE_ACCOUNTS,
      standardPayableAccounts: STANDARD_LAB_PAYABLE_ACCOUNTS,
      summary,
    };
  }, { errorPrefix: "STAFF_READ", maxBytes: MAX_BYTES });
}

export async function commandCanonicalLabAccountingMappingsUpdate(
  session: VerifiedDurableSession,
  source: Record<string, unknown>,
  pool = getPool(),
) {
  const ACTION = "finance.reconciliation.manage" as const;
  if (Array.isArray(source.updates)) {
    const updates = source.updates
      .filter((u): u is Record<string, unknown> => Boolean(u && typeof u === "object" && !Array.isArray(u)))
      .map((u) => ({
        id: Number(u.id),
        expenseAccountCode: typeof u.expenseAccountCode === "string" ? u.expenseAccountCode.trim() : undefined,
        payableAccountCode: typeof u.payableAccountCode === "string" ? u.payableAccountCode.trim() : undefined,
        autoPostJournal: typeof u.autoPostJournal === "boolean" ? u.autoPostJournal : undefined,
        customAccountName: typeof u.customAccountName === "string"
          ? u.customAccountName.trim()
          : u.customAccountName === null
            ? null
            : undefined,
      }))
      .filter((u) => Number.isSafeInteger(u.id) && u.id > 0);
    if (updates.length === 0) throw badRequest("empty_updates", "لا توجد تعديلات صالحة للتطبيق.");
    return withStaffOperation(pool, session, ACTION, async (client, handle) => {
      const identity = await staffOperationIdentity(client, handle, ACTION);
      const result = await batchUpdateLabAccountingMappingsWith(client, updates);
      await insertAuditRow(client, {
        action: "settings.update",
        actor: identity.username,
        actorRole: identity.role,
        details: {
          entity: "lab_accounting_mappings",
          count: result.updatedCount,
          message: `تحديث جماعي لربط الحسابات لعدد ${result.updatedCount} مختبر`,
        },
      });
      const refreshed = await listLabAccountingMappingsWith(client);
      return { ok: true, updatedCount: result.updatedCount, mappings: refreshed };
    });
  }

  const id = positiveId(source.id);
  if (!id) throw badRequest("invalid_lab_id", "معرّف المختبر غير صالح.");
  const expenseCode = typeof source.expenseAccountCode === "string" ? source.expenseAccountCode.trim() : undefined;
  const payableCode = typeof source.payableAccountCode === "string" ? source.payableAccountCode.trim() : undefined;
  const autoPost = typeof source.autoPostJournal === "boolean" ? source.autoPostJournal : undefined;
  const customName = typeof source.customAccountName === "string"
    ? source.customAccountName.trim()
    : source.customAccountName === null
      ? null
      : undefined;

  return withStaffOperation(pool, session, ACTION, async (client, handle) => {
    const lab = await getLaboratoryWith(client, id);
    if (!lab) throw notFound("lab_not_found", "المختبر غير موجود.");
    const identity = await staffOperationIdentity(client, handle, ACTION);
    const success = await updateLabAccountingMappingWith(client, id, {
      expenseAccountCode: expenseCode,
      payableAccountCode: payableCode,
      autoPostJournal: autoPost,
      customAccountName: customName,
    });
    if (!success) throw new Error("Failed to update lab accounting mapping");
    await insertAuditRow(client, {
      action: "settings.update",
      actor: identity.username,
      actorRole: identity.role,
      details: {
        entity: "lab_accounting_mapping",
        id,
        labName: lab.name,
        expenseAccount: expenseCode ? `${expenseCode} (${getAccountName(expenseCode)})` : undefined,
        payableAccount: payableCode ? `${payableCode} (${getAccountName(payableCode)})` : undefined,
        autoPostJournal: autoPost,
        message: `تحديث ربط الحسابات للمختبر: ${lab.name} (حساب المصروف: ${expenseCode ?? lab.expenseAccountCode})`,
      },
    });
    const refreshed = await listLabAccountingMappingsWith(client);
    return { ok: true, mappings: refreshed };
  });
}

// ─── Lab Statement Reconciliation & Batch Settlement ────────────────────────

export async function readCanonicalLabReconciliation(session: VerifiedDurableSession, searchParams: URLSearchParams) {
  if (searchParams.has("view")) {
    if (searchParams.getAll("view").length !== 1 || searchParams.get("view") !== LAB_BALANCE_VIEW
      || [...searchParams.keys()].some((key) => key !== "view")) {
      throw badRequest("invalid_lab_balance_view", "نمط قراءة أرصدة المختبرات غير صالح.");
    }
    return runCanonicalReadSnapshot(session, "finance.reconciliation.view", async (query, scope) => {
      if (!scope.granted("finance.suppliers.view")) {
        throw forbidden("suppliers_view_required", "أرصدة المختبرات تتطلب صلاحية عرض حسابات الموردين والمختبرات.");
      }
      const catalog = await listPartiesWith(query, "lab");
      const balances = await loadPartyDueByCurrency(query);
      return projectLabBalanceOverview(catalog, balances, new Date().toISOString());
    }, { errorPrefix: "STAFF_READ", maxBytes: MAX_BYTES });
  }

  const selection = parseLabReconciliationParty(searchParams);

  return runCanonicalReadSnapshot(session, "finance.reconciliation.view", async (query, scope) => {
    if (scope.patientScope.kind === "none") throw new Error("STAFF_OPERATION_RECORD_SCOPE_DENIED");
    if ("error" in selection) throw badRequest("invalid_party", selection.error);
    const targetPartyId = selection.partyId;
    const scopeDoctorId = scope.patientScope.kind === "own" ? scope.patientScope.clinicianPartyId : null;
    const canViewCosts = scope.granted("finance.cost-prices.view");
    const todayStr = clinicDateString(new Date(), CLINIC_TIME_ZONE);
    const tomorrowStr = addDays(todayStr, 1);
    const afterTomorrowStr = addDays(todayStr, 2);

    const [labPartiesRaw, allOrders, todayAppts, tomorrowAppts, afterAppts] = await Promise.all([
      listPartiesWith(query, "lab"),
      listLabOrdersWith(query, { limit: 300 }, scopeDoctorId),
      listAppointmentsByDateWith(query, todayStr, scopeDoctorId),
      listAppointmentsByDateWith(query, tomorrowStr, scopeDoctorId),
      listAppointmentsByDateWith(query, afterTomorrowStr, scopeDoctorId),
    ]);
    const labParties = labPartiesRaw.map((party) =>
      projectCanonicalParty(party, {
        canViewAllCommissions: false,
        canViewOwnCommissions: false,
        clinicianPartyId: null,
        canManageParties: scope.granted("finance.parties.manage"),
      }));

    const upcomingAppts = [...todayAppts, ...tomorrowAppts, ...afterAppts];
    const risks = detectLabAppointmentMismatches(upcomingAppts, allOrders, todayStr);

    if (targetPartyId !== null) {
      const party = labParties.find((p) => p.id === targetPartyId);
      if (!party) throw notFound("lab_not_found", "المختبر غير موجود.");
      const partyOrders = allOrders.filter((o) => o.partyId === targetPartyId || o.labName === party.name);
      const orders = partyOrders.map((o) => ({
        orderId: o.id,
        orderReference: `RX-${o.id}`,
        patientName: o.patientName,
        patientNumber: o.patientNumber,
        workType: o.workType,
        teeth: o.toothNumbers,
        sentDate: o.sentDate,
        dueDate: o.dueDate,
        ...(canViewCosts ? { systemCostMinor: o.costMinor || 0 } : {}),
        currency: (o.costCurrency as Currency) || (party.currency as Currency) || "YER",
        status: o.status,
        financialStatus: o.financialStatus || "pending_delivery",
        notes: o.details,
      }));
      const { getLabAgreementOn } = await import("./lab-operations-custody");
      const agreement = await getLabAgreementOn(query, targetPartyId, { includeCurrency: canViewCosts });
      return {
        party,
        agreement,
        orders,
        unsettledCount: orders.filter((i) => i.financialStatus !== "paid").length,
        risks: risks.filter((r) => r.labName === party.name),
      };
    }

    const labStats = labParties.map((party) => {
      const partyOrders = allOrders.filter((o) => o.partyId === party.id || o.labName === party.name);
      const unsettled = partyOrders.filter((o) => o.financialStatus !== "paid");
      return {
        partyId: party.id,
        partyName: party.name,
        currency: party.currency,
        phone: party.phone,
        activeOrdersCount: partyOrders.filter(
          (o) => o.status === "sent" || o.status === "in_progress" || o.status === "received",
        ).length,
        unsettledOrdersCount: unsettled.length,
      };
    });

    return {
      labs: labStats,
      financialSummary: { state: "unavailable" as const, reason: "use_authorized_financial_read" as const },
      clinicalScope: { kind: scopeDoctorId === null ? "loaded_global_window" : "loaded_clinician_window", limit: 300 },
      risks,
      totalRisksCount: risks.length,
    };
  }, { errorPrefix: "STAFF_READ", maxBytes: MAX_BYTES });
}

export async function commandCanonicalLabReconciliationSettle(
  session: VerifiedDurableSession,
  source: Record<string, unknown>,
  pool = getPool(),
) {
  const positiveSafeInteger = (value: unknown, maximum = Number.MAX_SAFE_INTEGER): number | null => {
    if (typeof value !== "number" && (typeof value !== "string" || !/^[0-9]+$/.test(value))) return null;
    const parsed = typeof value === "number" ? value : Number(value);
    return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= maximum ? parsed : null;
  };
  const partyId = positiveSafeInteger(source.partyId, MAX_PG_INT);
  if (partyId === null) throw badRequest("invalid_party_id", "يرجى تحديد المختبر.");
  if (!Array.isArray(source.orderIds) || source.orderIds.length === 0) {
    throw badRequest("empty_orders", "يرجى تحديد أمر عمل واحد على الأقل للمطابقة والتسوية.");
  }
  const orderIds: number[] = [];
  for (const value of source.orderIds) {
    const id = positiveSafeInteger(value, MAX_PG_INT);
    if (id === null) throw badRequest("invalid_order_ids", "أرقام أوامر المختبر غير صالحة.");
    orderIds.push(id);
  }
  const amountMinor = positiveSafeInteger(source.amountMinor);
  if (amountMinor === null) throw badRequest("invalid_amount", "مبلغ التسوية غير صالح.");
  if (!isCurrency(source.currency)) throw badRequest("invalid_currency", "اختر عملة التسوية.");
  const currency: Currency = source.currency;
  if (source.exchangeRate !== undefined && (typeof source.exchangeRate !== "number"
    || !Number.isFinite(source.exchangeRate) || source.exchangeRate <= 0)) {
    throw badRequest("invalid_exchange_rate", "سعر الصرف غير صالح.");
  }
  const monthLabel = typeof source.monthLabel === "string" ? source.monthLabel.trim() : undefined;
  const note = optionalText(source.note, 300);
  const prepaymentReason = source.prepayment === true && typeof source.prepaymentReason === "string"
    && source.prepaymentReason.trim().length >= 3
    ? source.prepaymentReason.trim().slice(0, 300)
    : null;
  if (source.prepayment === true && !prepaymentReason) {
    throw badRequest("missing_prepayment_reason", "اكتب سبب الدفعة المقدمة — يُحفظ في السند ويُدقَّق.");
  }

  const ACTION = "finance.reconciliation.manage" as const;
  return withStaffOperation(pool, session, ACTION, async (client, handle) => {
    const settingsRates = ratesFromSettings(await getSettingsWith(client));
    const settingsRate = rateOf(currency, settingsRates);
    const overrideRaw = typeof source.exchangeRate === "number" ? source.exchangeRate : null;
    const overridden = currency !== CLINIC_BASE_CURRENCY && overrideRaw !== null && overrideRaw > 0
      && overrideRaw !== settingsRate;
    const rateOverrideReason = typeof source.rateOverrideReason === "string" && source.rateOverrideReason.trim().length >= 3
      ? source.rateOverrideReason.trim().slice(0, 300)
      : null;
    if (overridden) {
      const fxGrants = await staffOperationCapabilities(client, handle, ACTION, ["finance.fx.manage"] as const);
      if (!fxGrants.has("finance.fx.manage")) {
        throw forbidden("fx_override_forbidden", "تعديل سعر الصرف عن سعر الإعدادات يتطلب صلاحية إدارة فروق العملة.");
      }
      if (!rateOverrideReason) {
        throw badRequest("missing_rate_override_reason", "اكتب سبب اختلاف سعر الصرف عن سعر الإعدادات — يُحفظ في السند ويُدقَّق.");
      }
    }
    const exchangeRate = overridden ? overrideRaw! : settingsRate;
    if (exchangeRate === null) {
      throw conflict("missing_rate", "سعر الصرف غير مضبوط. اضبطه في الإعدادات قبل الصرف بعملة أجنبية.");
    }

    const identity = await staffOperationIdentity(client, handle, ACTION);
    const result = await settleLabOrdersBatchOn(
      client,
      {
        partyId,
        orderIds,
        amountMinor,
        currency,
        baseCurrency: CLINIC_BASE_CURRENCY,
        exchangeRate,
        note,
        monthLabel,
        createdBy: identity.username,
        actorRole: identity.role,
        rates: settingsRates,
        rateOverrideReason: overridden ? rateOverrideReason : null,
        prepaymentReason,
      },
      settingsRates,
    );

    if (!result.ok) {
      if (result.reason === "batch_link_invalid" || result.reason === "batch_currency_mismatch"
        || result.reason === "batch_requires_full_allocation" || result.reason === "batch_busy") {
        const batchMessages = {
          batch_link_invalid: "تعذّرت مطابقة التزامات الأوامر. حدّث البيانات واستخدم سداد الفاتورة منفردة عند الحاجة.",
          batch_currency_mismatch: "التسوية المجمّعة تتطلب عملة واحدة مطابقة للدفع. استخدم سداد الفاتورة منفردة للعملات المختلفة.",
          batch_requires_full_allocation: "التسوية المجمّعة تتطلب كامل المتبقي للأوامر المحددة بالضبط. حدّث البيانات أو استخدم سداد الفاتورة منفردة.",
          batch_busy: "توجد عملية أخرى على بيانات التسوية. حدّث البيانات وتحقّق من الحالة قبل إعادة المحاولة.",
        };
        throw conflict(result.reason, batchMessages[result.reason], { quote: null });
      }
      const ids = result.orderIds?.map((id) => `RX-${id}`).join("، ") ?? "";
      const byReason: Record<string, [404 | 409, string]> = {
        not_lab: [404, "جهة المختبر غير مسجلة بالنظام."],
        orders_invalid: [409, `أوامر لا تخص هذا المختبر أو غير موجودة: ${ids}.`],
        orders_cancelled: [409, `أوامر ملغاة لا تُسدَّد: ${ids}.`],
        orders_already_paid: [409, `أوامر مسدّدة من قبل — لا تُسدَّد مرتين: ${ids}.`],
      };
      const [status, message] = byReason[result.reason]
        ?? [refusalStatus(result.reason) as 400 | 404 | 409, refusalMessage(result.reason as SupplierPaymentRefusal, result.quote)];
      throw new CanonicalFinanceRefusal(result.reason, status, message, {
        orderIds: result.orderIds,
        quote: result.quote,
      });
    }

    const expense = result.expense;
    await insertAuditRow(client, {
      action: "expense.create",
      actor: identity.username,
      actorRole: identity.role,
      entity: "expense",
      entityId: expense.id,
      entityLabel: expense.voucherNumber,
      details: {
        type: "lab_batch_reconciliation",
        partyId,
        partyName: result.partyName,
        voucherNumber: expense.voucherNumber,
        settledOrdersCount: result.orderIds.length,
        orderIds: result.orderIds,
        amountMinor,
        currency,
        سعر_الدفع: expense.exchangeRate,
        المكافئ: expense.baseAmountMinor,
      },
    });
    if (expense.rateOverrideReason) {
      await insertAuditRow(client, {
        action: "expense.rate_override",
        entity: "expense",
        entityId: expense.id,
        entityLabel: expense.voucherNumber,
        details: {
          العملة: currency,
          سعر_الإعدادات: settingsRate,
          السعر_المستعمل: expense.exchangeRate,
          السبب: expense.rateOverrideReason,
        },
        actor: identity.username,
        actorRole: identity.role,
      });
    }
    if (result.quote?.party?.prepayment) {
      await insertAuditRow(client, {
        action: "expense.prepayment",
        entity: "expense",
        entityId: expense.id,
        entityLabel: expense.voucherNumber,
        details: {
          الجهة: partyId,
          المبلغ: amountMinor,
          العملة: currency,
          المستحق_قبل: result.quote.party.outstandingBeforeMinor,
          السبب: prepaymentReason,
        },
        actor: identity.username,
        actorRole: identity.role,
      });
    }

    return {
      ok: true,
      voucherNumber: expense.voucherNumber,
      expenseId: expense.id,
      settledCount: result.orderIds.length,
      totalPaidMinor: amountMinor,
      currency,
      message: `تم بنجاح سداد وتسوية ${result.orderIds.length} أمر مختبر بسند صرف رقم ${expense.voucherNumber}.`,
    };
  });
}

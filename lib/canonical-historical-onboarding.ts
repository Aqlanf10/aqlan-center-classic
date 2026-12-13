import "server-only";
import { NextResponse } from "next/server";
import {
  CLINIC_TIME_ZONE,
  doctorOwnsPatient,
  getPool,
  getSettingsInTransaction,
  patientInDoctorScopeWith,
  patientLegacyClinicalHistoryWith,
  patientLegacyHistoryWith,
  type DbClient,
} from "./db";
import { NO_STORE, canonicalPatientReadFailure } from "./canonical-patient-http";
import { CanonicalPatientReadRefusal, readCanonicalPatientRecord } from "./canonical-patient-reads";
import { runCanonicalReadSnapshot } from "./canonical-read-snapshot";
import { canonicalDebtActor, DebtRepaymentError } from "./debt-installments-db";
import { bodyErrorResponse, readJsonBody } from "./http-body";
import { isLegacyArrangementCadence } from "./legacy-balance-arrangements";
import {
  cancelLegacyBalanceArrangementOn,
  createLegacyBalanceArrangementOn,
} from "./legacy-balance-arrangements-db";
import { patientLegacyOnboardingOn } from "./legacy-onboarding-db";
import {
  LEGACY_TREATMENT_MESSAGE,
  LEGACY_TREATMENT_STATUS,
  parseLegacyTreatmentRequest,
} from "./legacy-treatment";
import {
  createLegacyTreatmentOn,
  getLegacyVoidPreviewOn,
  LegacyTreatmentWriteError,
  listLegacyClinicalTreatmentsWith,
  listLegacyTreatmentsWith,
  previewLegacyTreatmentOn,
  voidLegacyTreatmentOn,
} from "./legacy-treatment-db";
import {
  correctHistoricalDocumentOn,
  createHistoricalDocumentOn,
  listHistoricalClinicalDocumentsOn,
  listHistoricalDocumentsOn,
  previewHistoricalDocumentOn,
  type HistoricalDocumentCanonicalAuthority,
} from "./legacy-treatment-document-db";
import { isLegacyVoidMode, parseLegacyVoidRequest } from "./legacy-treatment-void";
import { isCurrency, parseAmount } from "./money";
import { clinicDateString } from "./schedule";
import { JSON_BODY_LIMIT_BYTES } from "./security-limits";
import { effectiveTemplates } from "./specialty-templates";
import type { VerifiedDurableSession } from "./staff-durable-session";
import {
  staffOperationCapabilities,
  staffOperationIdentity,
  staffOperationPatientScope,
  withStaffOperation,
  type StaffOperationHandle,
  type StaffRuntimeAction,
} from "./staff-operation-runtime";
import { selectRequestStaffEnvelope } from "./staff-session-admission";

/**
 * Historical onboarding, pre-system balance arrangements, pre-system treatment
 * agreements and multi-line historical documents on the canonical runtime
 * (M2 slice 95; owner decisions G4-1, G4-2, G4-6, G4-8; contract section 15 of
 * docs/review/financial-group4-contract-design-20261104.md).
 */
export class CanonicalHistoricalOnboardingRefusal extends Error {
  constructor(
    readonly code: string,
    readonly status: 400 | 403 | 404 | 409,
    message: string,
    readonly reason?: string,
  ) {
    super(message);
    this.name = "CanonicalHistoricalOnboardingRefusal";
  }
}

const SESSION_ENDED = "انتهت الجلسة. سجّل الدخول من جديد.";
const SCOPE_CONFLICT_MESSAGE = "تعذّر تثبيت نطاق المريض. احتفظ بالطلب نفسه وأعد المحاولة.";
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MAX_PG_INT = 2_147_483_647;

function parsePositiveId(raw: unknown): number | null {
  const n = typeof raw === "string"
    ? (/^[1-9][0-9]{0,9}$/.test(raw) ? Number(raw) : NaN)
    : typeof raw === "number" ? raw : NaN;
  return Number.isSafeInteger(n) && n > 0 && n <= MAX_PG_INT ? n : null;
}

/** Early unlocked look followed by authoritative post-patient-lock admission (FOR SHARE NOWAIT for `own`). */
async function preparePatientWriteScope(
  client: DbClient,
  handle: StaffOperationHandle,
  action: StaffRuntimeAction,
  patientId: number,
  refuse: { missing: () => Error; conflict: () => Error },
): Promise<(lockedPatientId: number) => Promise<void>> {
  const early = await staffOperationPatientScope(client, handle, action);
  if (early.kind === "none") throw new Error("STAFF_OPERATION_RECORD_SCOPE_DENIED");
  const { rows: [exists] } = await client.query<{ id: number }>("SELECT id FROM patients WHERE id = $1", [patientId]);
  if (!exists || (early.kind === "own" && !await patientInDoctorScopeWith(client, early.clinicianPartyId, patientId))) {
    throw refuse.missing();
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
        throw refuse.conflict();
      }
      throw error;
    }
    if (!inside) throw refuse.missing();
  };
}

export function canonicalHistoricalOnboardingFailure(error: unknown, fallback: string): NextResponse {
  if (error instanceof CanonicalHistoricalOnboardingRefusal) {
    return NextResponse.json(
      { code: error.code, ...(error.reason ? { reason: error.reason } : {}), message: error.message },
      { status: error.status, headers: NO_STORE },
    );
  }
  const bounded = bodyErrorResponse(error);
  if (bounded) return bounded;
  if (typeof LegacyTreatmentWriteError === "function" && error instanceof LegacyTreatmentWriteError) {
    return NextResponse.json({ code: "conflict", message: LEGACY_TREATMENT_MESSAGE[error.reason] }, { status: 409, headers: NO_STORE });
  }
  if (typeof DebtRepaymentError === "function" && error instanceof DebtRepaymentError) {
    const status = error.code === "unauthorized" ? 403 : error.code === "missing" ? 404 : error.code === "invalid" ? 400 : 409;
    return NextResponse.json({ code: error.code, message: error.message }, { status, headers: NO_STORE });
  }
  if ((error as { code?: string } | null)?.code === "55P03") {
    return NextResponse.json({ code: "busy", message: "يجري تحديث البيانات؛ أعد الطلب نفسه بعد لحظة." }, { status: 409, headers: NO_STORE });
  }
  return canonicalPatientReadFailure(error, fallback);
}

/** Shared canonical envelope selector for JSON POST/PATCH routes in slice 95. */
export async function canonicalHistoricalJsonRoute<T>(
  request: Request,
  work: (handle: VerifiedDurableSession, body: unknown) => Promise<{ body: T; status?: number }>,
  fallback: string,
): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  if (selected.kind !== "canonical") return null;
  try {
    const json = await readJsonBody(request, JSON_BODY_LIMIT_BYTES);
    const out = await work(selected.handle, json);
    return NextResponse.json(out.body, { status: out.status ?? 200, headers: NO_STORE });
  } catch (error) {
    return canonicalHistoricalOnboardingFailure(error, fallback);
  }
}

/* ---------------------------------------------------------------------------
 * 15.1 Reads (`GET /api/patients/[id]/legacy`, `legacy-onboarding`,
 * `legacy-treatments`, `historical-documents`)
 * ------------------------------------------------------------------------- */

/** `GET /api/patients/[id]/legacy`: clinical archive under `read:patients.record`, money only with `finance.patient-ledger.view`. */
export async function readCanonicalPatientLegacyArchive(session: VerifiedDurableSession, patientId: number) {
  if (patientId > MAX_PG_INT) throw new CanonicalPatientReadRefusal("invalid_patient_query", "رقم المريض غير صالح.");
  return readCanonicalPatientRecord(session, "read:patients.record", patientId, async (query, scope) => {
    const financialIncluded = scope.isProtectedOwner() || scope.granted("finance.patient-ledger.view");
    if (financialIncluded) {
      const history = await patientLegacyHistoryWith(query, patientId);
      return { financialIncluded: true as const, treatments: history.treatments, orphanPayments: history.orphanPayments };
    }
    const history = await patientLegacyClinicalHistoryWith(query, patientId);
    return { financialIncluded: false as const, treatments: history.treatments };
  }, 4 * 1024 * 1024);
}

/** `GET /api/patients/[id]/legacy-onboarding`: clinical baseline + signing classifier; financial reference only with `finance.patient-ledger.view`. */
export async function readCanonicalPatientLegacyOnboarding(
  session: VerifiedDurableSession,
  patientId: number,
  rawCaseId: string | null,
) {
  if (patientId > MAX_PG_INT) throw new CanonicalPatientReadRefusal("invalid_patient_query", "رقم المريض غير صالح.");
  let caseId: number | undefined;
  if (rawCaseId !== null) {
    const parsed = parsePositiveId(rawCaseId);
    if (parsed === null) throw new CanonicalPatientReadRefusal("invalid_patient_query", "رقم المريض غير صالح.");
    caseId = parsed;
  }
  return readCanonicalPatientRecord(session, "read:patients.record", patientId, async (query, scope) => {
    const includeFinancial = scope.isProtectedOwner() || scope.granted("finance.patient-ledger.view");
    const onboarding = await patientLegacyOnboardingOn(query, patientId, caseId, { includeFinancial });
    return { onboarding };
  }, 1024 * 1024);
}

/** `GET /api/patients/[id]/legacy-treatments`: clinical agreement identities/statuses under `read:patients.record`, money only with `finance.patient-ledger.view`. */
export async function readCanonicalPatientLegacyTreatments(session: VerifiedDurableSession, patientId: number) {
  if (patientId > MAX_PG_INT) throw new CanonicalPatientReadRefusal("invalid_patient_query", "رقم المريض غير صالح.");
  return readCanonicalPatientRecord(session, "read:patients.record", patientId, async (query, scope) => {
    const owner = scope.isProtectedOwner();
    const financialIncluded = owner || scope.granted("finance.patient-ledger.view");
    const access = {
      add: owner || scope.granted("finance.legacy.record"),
      edit: owner || scope.granted("finance.opening-balances.manage"),
      void: owner || scope.granted("finance.legacy.void"),
    };
    if (financialIncluded) {
      const agreements = (await listLegacyTreatmentsWith(query, patientId)).filter(agreement => agreement.documentId === null);
      return { financialIncluded: true as const, agreements, access };
    }
    const agreements = (await listLegacyClinicalTreatmentsWith(query, patientId)).filter(agreement => agreement.documentId === null);
    return { financialIncluded: false as const, agreements, access };
  }, 2 * 1024 * 1024);
}

/** `GET /api/patients/[id]/historical-documents`: clinical document lines & revision metadata under `read:patients.record`, money only with `finance.patient-ledger.view`. */
export async function readCanonicalPatientHistoricalDocuments(session: VerifiedDurableSession, patientId: number) {
  if (patientId > MAX_PG_INT) throw new CanonicalPatientReadRefusal("invalid_patient_query", "رقم المريض غير صالح.");
  return readCanonicalPatientRecord(session, "read:patients.record", patientId, async (query, scope) => {
    const owner = scope.isProtectedOwner();
    const financialIncluded = owner || scope.granted("finance.patient-ledger.view");
    const canCorrect = owner || scope.granted("patients.history.correct");
    if (financialIncluded) {
      const documents = await listHistoricalDocumentsOn(query as DbClient, patientId);
      return { financialIncluded: true as const, canCorrect, documents };
    }
    const documents = await listHistoricalClinicalDocumentsOn(query, patientId);
    return { financialIncluded: false as const, canCorrect, documents };
  }, 4 * 1024 * 1024);
}

/* ---------------------------------------------------------------------------
 * 15.2 Pre-system balance arrangements (`POST` and `PATCH /api/patients/[id]/legacy-balance-arrangement`)
 * ------------------------------------------------------------------------- */

/** `POST /api/patients/[id]/legacy-balance-arrangement`: `finance.legacy.record` inside patient scope, atomic audit in transaction. */
export async function commandCanonicalLegacyBalanceArrangementCreate(
  session: VerifiedDurableSession,
  rawPatientId: unknown,
  body: unknown,
  pool = getPool(),
) {
  return withStaffOperation(pool, session, "finance.legacy.record", async (client, handle) => {
    const patientId = parsePositiveId(rawPatientId);
    if (patientId === null) throw new CanonicalHistoricalOnboardingRefusal("invalid_patient_input", 400, "رقم المريض غير صالح.");
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new CanonicalHistoricalOnboardingRefusal("invalid_arrangement_input", 400, "طلب غير صالح.");
    }
    const source = body as Record<string, unknown>;
    if (!isCurrency(source.currency)) {
      throw new CanonicalHistoricalOnboardingRefusal("invalid_currency", 400, "اختر عملة الرصيد السابق.");
    }
    if (!isLegacyArrangementCadence(source.cadence)) {
      throw new CanonicalHistoricalOnboardingRefusal("invalid_cadence", 400, "اختر طريقة القسط: مع كل زيارة أو شهري.");
    }
    const installmentMinor = parseAmount(String(source.installmentAmount ?? ""), source.currency);
    if (installmentMinor === null || installmentMinor <= 0) {
      throw new CanonicalHistoricalOnboardingRefusal("invalid_installment", 400, "اكتب قيمة القسط المقترح.");
    }
    const today = clinicDateString(new Date(), CLINIC_TIME_ZONE);
    let firstDueDate: string | null = null;
    if (source.cadence === "monthly") {
      firstDueDate = typeof source.firstDueDate === "string" && DATE_PATTERN.test(source.firstDueDate)
        ? source.firstDueDate
        : today;
      if (firstDueDate < today) {
        throw new CanonicalHistoricalOnboardingRefusal(
          "invalid_first_due_date",
          400,
          "بداية الترتيب الشهري لا تكون قبل اليوم؛ هذا ترتيب تحصيل جديد لا إعادة كتابة للتاريخ.",
        );
      }
    }
    const note = typeof source.note === "string" && source.note.trim() ? source.note.trim().slice(0, 300) : null;
    const identity = await staffOperationIdentity(client, handle, "finance.legacy.record");
    const afterLock = await preparePatientWriteScope(client, handle, "finance.legacy.record", patientId, {
      missing: () => new CanonicalHistoricalOnboardingRefusal("patient_not_found", 404, "المريض غير موجود."),
      conflict: () => new CanonicalHistoricalOnboardingRefusal("patient_scope_conflict", 409, SCOPE_CONFLICT_MESSAGE),
    });
    const result = await createLegacyBalanceArrangementOn(client, {
      patientId,
      currency: source.currency,
      cadence: source.cadence,
      installmentMinor,
      firstDueDate,
      note,
      createdBy: identity.username,
      actorRole: identity.role,
      today,
      auditInTx: true,
    }, afterLock);
    if (!result.ok) {
      const messages = {
        patient_not_found: "المريض غير موجود.",
        no_opening_balance: "لا يوجد رصيد سابق بهذه العملة.",
        opening_settled: "الرصيد السابق بهذه العملة مسدّد بالفعل.",
        already_active: "يوجد ترتيب تحصيل نشط لهذه العملة. ألغِه أولًا إذا أردت تغييره.",
        installment_exceeds_remaining: "قيمة القسط أكبر من المتبقي من الرصيد السابق.",
      } as const;
      const status = result.reason === "patient_not_found" || result.reason === "no_opening_balance" ? 404 : 409;
      throw new CanonicalHistoricalOnboardingRefusal(result.reason, status, messages[result.reason]);
    }
    return result.arrangement;
  });
}

/** `PATCH /api/patients/[id]/legacy-balance-arrangement`: `finance.legacy.record` inside patient scope, atomic audit in transaction. */
export async function commandCanonicalLegacyBalanceArrangementCancel(
  session: VerifiedDurableSession,
  rawPatientId: unknown,
  body: unknown,
  pool = getPool(),
) {
  return withStaffOperation(pool, session, "finance.legacy.record", async (client, handle) => {
    const patientId = parsePositiveId(rawPatientId);
    if (patientId === null) throw new CanonicalHistoricalOnboardingRefusal("invalid_patient_input", 400, "رقم المريض غير صالح.");
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new CanonicalHistoricalOnboardingRefusal("invalid_arrangement_input", 400, "طلب غير صالح.");
    }
    const source = body as Record<string, unknown>;
    const arrangementId = parsePositiveId(source.arrangementId);
    if (arrangementId === null) {
      throw new CanonicalHistoricalOnboardingRefusal("invalid_arrangement_id", 400, "ترتيب الرصيد غير صالح.");
    }
    const reason = typeof source.reason === "string" ? source.reason.trim().slice(0, 300) : "";
    if (reason.length < 3) {
      throw new CanonicalHistoricalOnboardingRefusal("invalid_cancel_reason", 400, "اكتب سبب إلغاء أو تغيير ترتيب القسط.");
    }
    const identity = await staffOperationIdentity(client, handle, "finance.legacy.record");
    const afterLock = await preparePatientWriteScope(client, handle, "finance.legacy.record", patientId, {
      missing: () => new CanonicalHistoricalOnboardingRefusal("not_found", 404, "ترتيب الرصيد غير موجود."),
      conflict: () => new CanonicalHistoricalOnboardingRefusal("patient_scope_conflict", 409, SCOPE_CONFLICT_MESSAGE),
    });
    const result = await cancelLegacyBalanceArrangementOn(client, {
      patientId,
      arrangementId,
      actor: identity.username,
      actorRole: identity.role,
      reason,
      auditInTx: true,
    }, afterLock);
    if (!result.ok) {
      const message = result.reason === "already_cancelled" ? "هذا الترتيب ملغى مسبقًا." : "ترتيب الرصيد غير موجود.";
      throw new CanonicalHistoricalOnboardingRefusal(result.reason, 404, message);
    }
    return { ok: true as const };
  });
}

/* ---------------------------------------------------------------------------
 * 15.2 Pre-system treatment agreements (`preview`, `POST`, `void` GET & POST)
 * ------------------------------------------------------------------------- */

/** `POST /api/patients/[id]/legacy-treatments/preview`: `read:legacy-treatments.preview` on one read-only snapshot. */
export async function readCanonicalLegacyTreatmentPreview(
  session: VerifiedDurableSession,
  rawPatientId: unknown,
  body: unknown,
) {
  return runCanonicalReadSnapshot(session, "read:legacy-treatments.preview", async (query, scope) => {
    const patientId = parsePositiveId(rawPatientId);
    if (patientId === null) throw new CanonicalHistoricalOnboardingRefusal("invalid_patient_input", 400, "رقم المريض غير صالح.");
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new CanonicalHistoricalOnboardingRefusal("bad_request", 400, "طلب غير صالح.");
    }
    const parsed = parseLegacyTreatmentRequest(body as Record<string, unknown>, clinicDateString(new Date(), CLINIC_TIME_ZONE));
    if (!parsed.ok) throw new CanonicalHistoricalOnboardingRefusal("bad_request", 400, parsed.message);
    const exists = (await query.query<{ found: boolean }>("SELECT EXISTS (SELECT 1 FROM patients WHERE id = $1) AS found", [patientId])).rows[0]?.found === true;
    const inside = exists && (scope.patientScope.kind === "all"
      || (scope.patientScope.kind === "own" && await patientInDoctorScopeWith(query, scope.patientScope.clinicianPartyId, patientId)));
    if (!inside) throw new CanonicalHistoricalOnboardingRefusal("no_patient", 404, LEGACY_TREATMENT_MESSAGE.no_patient);
    const canEditOpening = scope.isProtectedOwner() || scope.granted("finance.opening-balances.manage");
    const result = await previewLegacyTreatmentOn(query, { patientId, request: parsed.value, canEditOpening });
    if (!result.ok) {
      if (result.reason === "no_patient") throw new CanonicalHistoricalOnboardingRefusal("no_patient", 404, LEGACY_TREATMENT_MESSAGE.no_patient);
      return { refusal: result.reason, refusalMessage: LEGACY_TREATMENT_MESSAGE[result.reason], preview: null };
    }
    return { refusal: null, refusalMessage: null, replayed: result.replayed, preview: result.preview };
  }, { errorPrefix: "STAFF_READ", maxBytes: 1024 * 1024 });
}

/** `POST /api/patients/[id]/legacy-treatments`: `finance.legacy.record` inside patient scope; existing opening needs `finance.opening-balances.manage`. */
export async function commandCanonicalLegacyTreatmentCreate(
  session: VerifiedDurableSession,
  rawPatientId: unknown,
  body: unknown,
  pool = getPool(),
) {
  return withStaffOperation(pool, session, "finance.legacy.record", async (client, handle) => {
    const patientId = parsePositiveId(rawPatientId);
    if (patientId === null) throw new CanonicalHistoricalOnboardingRefusal("invalid_patient_input", 400, "رقم المريض غير صالح.");
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new CanonicalHistoricalOnboardingRefusal("bad_request", 400, "طلب غير صالح.");
    }
    const parsed = parseLegacyTreatmentRequest(body as Record<string, unknown>, clinicDateString(new Date(), CLINIC_TIME_ZONE));
    if (!parsed.ok) throw new CanonicalHistoricalOnboardingRefusal("bad_request", 400, parsed.message);

    const identity = await staffOperationIdentity(client, handle, "finance.legacy.record");
    const loadCaps = (current: DbClient) =>
      staffOperationCapabilities(current, handle, "finance.legacy.record", ["finance.legacy.record", "finance.opening-balances.manage"] as const);
    const held = await loadCaps(client);
    const canEditOpening = held.has("finance.opening-balances.manage");
    const afterPatientLock = await preparePatientWriteScope(client, handle, "finance.legacy.record", patientId, {
      missing: () => new CanonicalHistoricalOnboardingRefusal("no_patient", 404, LEGACY_TREATMENT_MESSAGE.no_patient),
      conflict: () => new CanonicalHistoricalOnboardingRefusal("patient_scope_conflict", 409, SCOPE_CONFLICT_MESSAGE),
    });
    const actor = canonicalDebtActor(identity, async (current) => {
      if (current !== client) return false;
      const caps = await loadCaps(current);
      return caps.has("finance.legacy.record") && (!canEditOpening || caps.has("finance.opening-balances.manage"));
    });
    const settings = await getSettingsInTransaction(client);
    const result = await createLegacyTreatmentOn(client, {
      patientId,
      request: parsed.value,
      actor: identity.username,
      actorRole: identity.role,
      canEditOpening,
      session: actor,
      templates: effectiveTemplates(settings["plans.specialty_templates"]).templates,
    }, afterPatientLock);
    if (!result.ok) {
      throw new CanonicalHistoricalOnboardingRefusal(
        result.reason,
        LEGACY_TREATMENT_STATUS[result.reason] as 400 | 403 | 404 | 409,
        LEGACY_TREATMENT_MESSAGE[result.reason],
      );
    }
    return { agreement: result.agreement, replayed: result.replayed, caseCreated: result.caseCreated };
  });
}

/** `GET /api/patients/[id]/legacy-treatments/[agreementId]/void`: `read:legacy-treatments.void` (`finance.legacy.void` inside patient scope). */
export async function readCanonicalLegacyTreatmentVoidPreview(
  session: VerifiedDurableSession,
  rawPatientId: string,
  rawAgreementId: string,
  rawModes: readonly string[],
) {
  return runCanonicalReadSnapshot(session, "read:legacy-treatments.void", async (query, scope) => {
    const patientId = parsePositiveId(rawPatientId);
    const agreementId = parsePositiveId(rawAgreementId);
    const mode = rawModes[0] ?? "ordinary";
    if (patientId === null || agreementId === null || rawModes.length > 1 || !isLegacyVoidMode(mode)) {
      throw new CanonicalHistoricalOnboardingRefusal("bad_void_request", 400, LEGACY_TREATMENT_MESSAGE.bad_void_request, "bad_void_request");
    }
    const exists = (await query.query<{ found: boolean }>("SELECT EXISTS (SELECT 1 FROM patients WHERE id = $1) AS found", [patientId])).rows[0]?.found === true;
    const inside = exists && (scope.patientScope.kind === "all"
      || (scope.patientScope.kind === "own" && await patientInDoctorScopeWith(query, scope.patientScope.clinicianPartyId, patientId)));
    if (!inside) {
      throw new CanonicalHistoricalOnboardingRefusal("not_found", 404, LEGACY_TREATMENT_MESSAGE.not_found, "not_found");
    }
    const result = await getLegacyVoidPreviewOn(query, {
      patientId,
      agreementId,
      mode,
      actor: scope.username,
      actorRole: scope.role,
    });
    if (!result.ok) {
      throw new CanonicalHistoricalOnboardingRefusal(
        result.reason,
        LEGACY_TREATMENT_STATUS[result.reason] as 400 | 403 | 404 | 409,
        LEGACY_TREATMENT_MESSAGE[result.reason],
        result.reason,
      );
    }
    return { preview: result.preview };
  }, { errorPrefix: "STAFF_READ", maxBytes: 1024 * 1024 });
}

/** `POST /api/patients/[id]/legacy-treatments/[agreementId]/void`: `finance.legacy.void` inside patient scope. */
export async function commandCanonicalLegacyTreatmentVoid(
  session: VerifiedDurableSession,
  rawPatientId: string,
  rawAgreementId: string,
  body: unknown,
  pool = getPool(),
) {
  return withStaffOperation(pool, session, "finance.legacy.void", async (client, handle) => {
    const patientId = parsePositiveId(rawPatientId);
    const agreementId = parsePositiveId(rawAgreementId);
    if (patientId === null || agreementId === null) {
      throw new CanonicalHistoricalOnboardingRefusal("bad_void_request", 400, LEGACY_TREATMENT_MESSAGE.bad_void_request, "bad_void_request");
    }
    const parsed = parseLegacyVoidRequest(body);
    if (!parsed.ok) {
      throw new CanonicalHistoricalOnboardingRefusal(
        parsed.reason,
        LEGACY_TREATMENT_STATUS[parsed.reason] as 400 | 403 | 404 | 409,
        LEGACY_TREATMENT_MESSAGE[parsed.reason],
        parsed.reason,
      );
    }
    const identity = await staffOperationIdentity(client, handle, "finance.legacy.void");
    const afterPatientLock = await preparePatientWriteScope(client, handle, "finance.legacy.void", patientId, {
      missing: () => new CanonicalHistoricalOnboardingRefusal("not_found", 404, LEGACY_TREATMENT_MESSAGE.not_found, "not_found"),
      conflict: () => new CanonicalHistoricalOnboardingRefusal("patient_scope_conflict", 409, SCOPE_CONFLICT_MESSAGE),
    });
    const result = await voidLegacyTreatmentOn(client, {
      patientId,
      agreementId,
      ...parsed.value,
      actor: identity.username,
      actorRole: identity.role,
    }, afterPatientLock);
    if (!result.ok) {
      throw new CanonicalHistoricalOnboardingRefusal(
        result.reason,
        LEGACY_TREATMENT_STATUS[result.reason] as 400 | 403 | 404 | 409,
        LEGACY_TREATMENT_MESSAGE[result.reason],
        result.reason,
      );
    }
    return { agreement: result.agreement };
  });
}

/* ---------------------------------------------------------------------------
 * 15.2 Multi-line historical documents (`preview`, `POST`, `correct` POST)
 * ------------------------------------------------------------------------- */

const HISTORICAL_DOCUMENT_CAPS = [
  "patients.history.record",
  "finance.opening-balances.manage",
  "finance.discounts.apply",
  "finance.discounts.override",
  "finance.price-increases.apply",
] as const;

/** `POST /api/patients/[id]/historical-documents/preview`: `read:historical-documents.preview` on one read-only snapshot. */
export async function readCanonicalHistoricalDocumentPreview(
  session: VerifiedDurableSession,
  rawPatientId: unknown,
  body: unknown,
) {
  return runCanonicalReadSnapshot(session, "read:historical-documents.preview", async (query, scope) => {
    const patientId = parsePositiveId(rawPatientId);
    if (patientId === null) throw new DebtRepaymentError("invalid", "رقم المريض غير صالح.");
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new DebtRepaymentError("invalid", "طلب غير صالح.");
    const source = body as Record<string, unknown>;
    if (source.patientId !== patientId) throw new DebtRepaymentError("invalid", "هوية المريض لا تطابق الطلب.");
    const exists = (await query.query<{ found: boolean }>("SELECT EXISTS (SELECT 1 FROM patients WHERE id = $1) AS found", [patientId])).rows[0]?.found === true;
    const inside = exists && (scope.patientScope.kind === "all"
      || (scope.patientScope.kind === "own" && await patientInDoctorScopeWith(query, scope.patientScope.clinicianPartyId, patientId)));
    if (!inside) throw new DebtRepaymentError("missing", "المريض غير موجود.");
    const has = (cap: typeof HISTORICAL_DOCUMENT_CAPS[number]) => scope.isProtectedOwner() || scope.granted(cap);
    const authority: HistoricalDocumentCanonicalAuthority = {
      canEditOpening: has("finance.opening-balances.manage"),
      priceGrants: {
        discount: has("finance.discounts.apply"),
        discountOverride: has("finance.discounts.override"),
        increase: has("finance.price-increases.apply"),
      },
    };
    return previewHistoricalDocumentOn(query as DbClient, patientId, source, { role: scope.role }, authority);
  }, { errorPrefix: "STAFF_READ", maxBytes: 2 * 1024 * 1024 });
}

/** `POST /api/patients/[id]/historical-documents`: `patients.history.record` inside patient scope + G4-1 price grants + `finance.opening-balances.manage`. */
export async function commandCanonicalHistoricalDocumentCreate(
  session: VerifiedDurableSession,
  rawPatientId: unknown,
  body: unknown,
  pool = getPool(),
) {
  return withStaffOperation(pool, session, "patients.history.record", async (client, handle) => {
    const patientId = parsePositiveId(rawPatientId);
    if (patientId === null) throw new DebtRepaymentError("invalid", "رقم المريض غير صالح.");
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new DebtRepaymentError("invalid", "طلب غير صالح.");
    const source = body as Record<string, unknown>;
    if (typeof source.idempotencyKey !== "string" || !/^[A-Za-z0-9._:-]{8,128}$/.test(source.idempotencyKey) || source.patientId !== patientId) {
      throw new DebtRepaymentError("invalid", "هوية المريض ومفتاح الاتفاق مطلوبان.");
    }
    const identity = await staffOperationIdentity(client, handle, "patients.history.record");
    const loadAuthority = async (current: DbClient) => {
      const held = await staffOperationCapabilities(current, handle, "patients.history.record", HISTORICAL_DOCUMENT_CAPS);
      return {
        record: held.has("patients.history.record"),
        canEditOpening: held.has("finance.opening-balances.manage"),
        priceGrants: {
          discount: held.has("finance.discounts.apply"),
          discountOverride: held.has("finance.discounts.override"),
          increase: held.has("finance.price-increases.apply"),
        },
      };
    };
    const initial = await loadAuthority(client);
    const afterPatientLock = await preparePatientWriteScope(client, handle, "patients.history.record", patientId, {
      missing: () => new DebtRepaymentError("missing", "المريض غير موجود."),
      conflict: () => new CanonicalHistoricalOnboardingRefusal("patient_scope_conflict", 409, SCOPE_CONFLICT_MESSAGE),
    });
    const actor = canonicalDebtActor(identity, async (current) => {
      if (current !== client) return false;
      const now = await loadAuthority(current);
      return now.record
        && (!initial.canEditOpening || now.canEditOpening)
        && (!initial.priceGrants.discount || now.priceGrants.discount)
        && (!initial.priceGrants.discountOverride || now.priceGrants.discountOverride)
        && (!initial.priceGrants.increase || now.priceGrants.increase);
    });
    return createHistoricalDocumentOn(client, patientId, source, actor, {
      canonicalAuthority: async (current) => {
        const now = await loadAuthority(current);
        return { canEditOpening: now.canEditOpening, priceGrants: now.priceGrants };
      },
      afterPatientLock,
    });
  });
}

const HISTORICAL_CORRECTION_PRICE = Object.freeze({
  discount: "finance.discounts.apply",
  discountOverride: "finance.discounts.override",
  increase: "finance.price-increases.apply",
} as const);
const HISTORICAL_CORRECTION_CAPS = Object.freeze([
  "patients.history.correct",
  HISTORICAL_CORRECTION_PRICE.discount,
  HISTORICAL_CORRECTION_PRICE.discountOverride,
  HISTORICAL_CORRECTION_PRICE.increase,
] as const);

/** `POST /api/patients/[id]/historical-documents/[documentId]/correct`: `patients.history.correct` inside patient scope + G4-1 price grants for changed prices/discounts. */
export async function commandCanonicalHistoricalDocumentCorrect(
  session: VerifiedDurableSession,
  rawPatientId: unknown,
  rawDocumentId: unknown,
  body: unknown,
  pool = getPool(),
) {
  return withStaffOperation(pool, session, "patients.history.correct", async (client, handle) => {
    const patientId = parsePositiveId(rawPatientId);
    const documentId = parsePositiveId(rawDocumentId);
    if (patientId === null || documentId === null) throw new DebtRepaymentError("invalid", "هوية الاتفاق غير صالحة.");
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new DebtRepaymentError("invalid", "طلب غير صالح.");
    const identity = await staffOperationIdentity(client, handle, "patients.history.correct");
    const held = await staffOperationCapabilities(client, handle, "patients.history.correct", HISTORICAL_CORRECTION_CAPS);
    const grants = {
      discount: held.has(HISTORICAL_CORRECTION_PRICE.discount),
      discountOverride: held.has(HISTORICAL_CORRECTION_PRICE.discountOverride),
      increase: held.has(HISTORICAL_CORRECTION_PRICE.increase),
    };
    let used: Array<keyof typeof HISTORICAL_CORRECTION_PRICE> = [];
    const afterPatientLock = await preparePatientWriteScope(client, handle, "patients.history.correct", patientId, {
      missing: () => new DebtRepaymentError("missing", "الاتفاق غير موجود لهذا المريض."),
      conflict: () => new CanonicalHistoricalOnboardingRefusal("patient_scope_conflict", 409, SCOPE_CONFLICT_MESSAGE),
    });
    const actor = canonicalDebtActor(identity, async (current) => {
      if (current !== client) return false;
      const now = await staffOperationCapabilities(current, handle, "patients.history.correct", HISTORICAL_CORRECTION_CAPS);
      return now.has("patients.history.correct") && used.every((grant) => now.has(HISTORICAL_CORRECTION_PRICE[grant]));
    });
    return correctHistoricalDocumentOn(client, patientId, documentId, body as Record<string, unknown>, actor, afterPatientLock, {
      grants,
      used: (list) => { used = list; },
    });
  });
}

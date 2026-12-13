import "server-only";
import { NextResponse } from "next/server";
import { MAX_DURATION, MIN_DURATION } from "./appointment-services";
import { doctorAvailabilitySuggestions } from "./appointment-availability-advisory";
import { NO_STORE } from "./canonical-patient-http";
import { runCanonicalReadSnapshot } from "./canonical-read-snapshot";
import { loadCapacityContextWith, loadProviderBlockWindows, resolveServiceWith } from "./capacity-context";
import { isIssuingClinician } from "./clinical-identity";
import {
  CLINIC_TIME_ZONE,
  createOrthoCaseOn,
  doctorOwnsPatient,
  getPartyWith,
  getPatientWith,
  getPool,
  listAppointmentsByDateWith,
  listPatientPrescriptionsWith,
  patientInDoctorScopeWith,
  prescribedBeforeWith,
  recordAdjustmentOn,
  recordOrthoBaselineOn,
  savePrescriptionOn,
  voidPrescriptionOn,
  type DbClient,
} from "./db";
import { readDoctorAvailabilityAdvisoryWith } from "./doctor-availability-advisory";
import { bodyErrorResponse, readJsonBody } from "./http-body";
import { evaluatePrescriptionSafety } from "./medication-safety";
import { type Appliance, type Arches, type SlotSize } from "./ortho";
import { checkBaselineDraft, checkOrthoSessionDraft } from "./ortho-baseline";
import { checkPrescriptionDraft, checkVoidReason } from "./prescription";

const APPLIANCES: readonly Appliance[] = ["fixed_metal", "fixed_ceramic", "aligners", "removable", "functional"];
const ARCHES: readonly Arches[] = ["upper", "lower", "both"];
const SLOTS: readonly SlotSize[] = ["018", "022"];
import {
  buildSafetyAcknowledgementToken,
  verifySafetyAcknowledgementToken,
} from "./prescription-safety-ack";
import { completeReceptionHandoffOn, isHandoffSignature } from "./reception-handoff-db";
import { clinicDateString, toMinutes } from "./schedule";
import { JSON_BODY_LIMIT_BYTES } from "./security-limits";
import { staffAdmissionRefusal } from "./staff-capability-editor";
import {
  assertStaffOperation,
  staffOperationCapabilities,
  staffOperationClinician,
  staffOperationIdentity,
  staffOperationIsProtectedOwner,
  staffOperationPatientScope,
  withStaffOperation,
} from "./staff-operation-runtime";
import { selectRequestStaffEnvelope } from "./staff-session-admission";

const MAX_BYTES = 2 * 1024 * 1024;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const SESSION_ENDED = "انتهت الجلسة. سجّل الدخول من جديد.";

class CanonicalClinicalRefusal extends Error {
  constructor(
    readonly code: string,
    readonly status: 400 | 401 | 403 | 404 | 409,
    message: string,
    readonly extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "CanonicalClinicalRefusal";
  }
}

function clinicalFailure(error: unknown, fallback: string): NextResponse {
  if (error instanceof CanonicalClinicalRefusal) {
    return NextResponse.json(
      { code: error.code, message: error.message, ...(error.extra ?? {}) },
      { status: error.status, headers: NO_STORE },
    );
  }
  const pgCode = (error as { code?: string })?.code;
  if (pgCode === "55P03" || pgCode === "40P01" || pgCode === "40001") {
    return NextResponse.json(
      { code: "concurrent_conflict", message: "السجل قيد التحديث من عملية أخرى. أعد المحاولة." },
      { status: 409, headers: NO_STORE },
    );
  }
  const refusal = staffAdmissionRefusal(error);
  if (refusal) {
    return NextResponse.json({ code: refusal.code, message: refusal.message }, { status: refusal.status, headers: NO_STORE });
  }
  return NextResponse.json({ message: fallback }, { status: 500, headers: NO_STORE });
}

function validCalendarDate(date: string): boolean {
  if (!DATE_PATTERN.test(date)) return false;
  const parsed = new Date(`${date}T00:00:00Z`);
  return date >= "0001-01-01" && Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

async function assertPatientInWriteScope(
  client: DbClient,
  patientScope: { kind: "none" } | { kind: "all" } | { kind: "own"; clinicianPartyId: number },
  patientId: number,
  notFoundMessage = "لا يوجد مريض بهذا الرقم.",
): Promise<void> {
  if (patientScope.kind === "none") {
    throw new CanonicalClinicalRefusal("STAFF_OPERATION_RECORD_SCOPE_DENIED", 403, "لا تملك نطاق الوصول لملفات المرضى.");
  }
  const { rows } = await client.query<{ id: number }>(
    `SELECT id FROM patients WHERE id = $1 FOR NO KEY UPDATE`,
    [patientId],
  );
  if (!rows[0]) {
    throw new CanonicalClinicalRefusal("patient_not_found", 404, notFoundMessage);
  }
  if (patientScope.kind === "own") {
    const inside = await doctorOwnsPatient(patientScope.clinicianPartyId, patientId, client, "nowait");
    if (!inside) {
      throw new CanonicalClinicalRefusal("patient_not_found", 404, notFoundMessage);
    }
  }
}

/* ── 1) GET /api/appointments/availability ───────────────────────────────── */

export async function canonicalAppointmentAvailabilityGet(request: Request): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  const params = new URL(request.url).searchParams;
  const date = params.get("date") ?? "";
  const doctorId = Number(params.get("doctorId"));
  const durationMinutes = Number(params.get("durationMinutes") ?? 30);
  const serviceId = params.has("serviceId") ? Number(params.get("serviceId")) : null;
  const appointmentType = params.get("appointmentType");
  const chairNo = params.has("chairNo") ? Number(params.get("chairNo")) : null;
  const isNewPatient = params.get("isNewPatient") === "true";

  try {
    const payload = await runCanonicalReadSnapshot(
      selected.handle,
      "read:appointments.availability",
      async (q, scope) => {
        if (
          !validCalendarDate(date)
          || !Number.isInteger(doctorId)
          || doctorId <= 0
          || !Number.isInteger(durationMinutes)
          || durationMinutes < MIN_DURATION
          || durationMinutes > MAX_DURATION
          || (serviceId !== null && (!Number.isInteger(serviceId) || serviceId <= 0))
          || (chairNo !== null && (!Number.isInteger(chairNo) || chairNo <= 0))
        ) {
          throw new CanonicalClinicalRefusal(
            "invalid_availability_query",
            400,
            "حدّد طبيبًا وتاريخًا ومدة صحيحة.",
          );
        }
        const apptScope = scope.appointmentScope;
        if (apptScope.kind === "own" && apptScope.clinicianPartyId !== doctorId) {
          throw new CanonicalClinicalRefusal("own_doctor_only", 403, "يمكنك عرض أوقاتك فقط.");
        }
        const doctor = await getPartyWith(q, doctorId);
        if (!doctor || doctor.kind !== "doctor" || !doctor.isActive) {
          throw new CanonicalClinicalRefusal("doctor_not_available", 404, "الطبيب غير متاح للحجز.");
        }
        const context = await loadCapacityContextWith(q);
        if (chairNo !== null && chairNo > context.chairs) {
          throw new CanonicalClinicalRefusal("invalid_chair", 400, "الكرسي المختار غير موجود.");
        }
        const service = await resolveServiceWith(q, { serviceId, appointmentType });
        const appointments = await listAppointmentsByDateWith(q, date, null);
        const blocks = await loadProviderBlockWindows(doctorId, date, q);
        const roster = await readDoctorAvailabilityAdvisoryWith(q, doctorId, date, CLINIC_TIME_ZONE);
        const now = new Date();
        const clinicTime = new Intl.DateTimeFormat("en-GB", {
          timeZone: CLINIC_TIME_ZONE,
          hour: "2-digit",
          minute: "2-digit",
          hourCycle: "h23",
        }).format(now);
        return doctorAvailabilitySuggestions({
          date,
          doctorId,
          durationMinutes,
          service,
          context,
          appointments,
          blocks,
          chairNo,
          isNewPatient,
          roster,
          timeZone: CLINIC_TIME_ZONE,
          today: clinicDateString(now, CLINIC_TIME_ZONE),
          nowMinutes: toMinutes(clinicTime) ?? 0,
        });
      },
      { errorPrefix: "CANONICAL_APPOINTMENTS_AVAILABILITY", maxBytes: MAX_BYTES },
    );
    return NextResponse.json(payload, { headers: NO_STORE });
  } catch (error) {
    return clinicalFailure(error, "تعذّر التحقق من أوقات الطبيب.");
  }
}

/* ── 2) POST /api/visits/[id]/reception-handoff ──────────────────────────── */

export async function canonicalReceptionHandoffPost(request: Request, rawId: string): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  const visitId = Number(rawId);
  if (!/^[1-9]\d*$/.test(rawId) || !Number.isSafeInteger(visitId)) {
    return NextResponse.json({ message: "رقم الزيارة غير صالح." }, { status: 400, headers: NO_STORE });
  }

  let source: Record<string, unknown>;
  try {
    const body = await readJsonBody<unknown>(request, JSON_BODY_LIMIT_BYTES);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
    }
    source = body as Record<string, unknown>;
  } catch (error) {
    const bounded = bodyErrorResponse(error);
    if (bounded) {
      bounded.headers.set("Cache-Control", "private, no-store");
      return bounded;
    }
    return NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
  }

  try {
    const result = await withStaffOperation(getPool(), selected.handle, "visits.manage", async (client, opHandle) => {
      const patientScope = await staffOperationPatientScope(client, opHandle, "visits.manage");
      if (patientScope.kind === "none") {
        throw new CanonicalClinicalRefusal("STAFF_OPERATION_RECORD_SCOPE_DENIED", 403, "لا تملك نطاق الوصول لملفات المرضى.");
      }
      if (
        Object.keys(source).some((key) => !["patientId", "signedAt", "reason"].includes(key))
        || typeof source.patientId !== "number"
        || !Number.isSafeInteger(source.patientId)
        || source.patientId <= 0
        || !isHandoffSignature(source.signedAt)
        || typeof source.reason !== "string"
        || source.reason.trim().length < 3
        || source.reason.trim().length > 300
      ) {
        throw new CanonicalClinicalRefusal(
          "invalid_handoff_input",
          400,
          "حدّد المريض والتوقيع وسبب إنهاء المتابعة (من ٣ إلى ٣٠٠ حرف).",
        );
      }
      const patientId = source.patientId;
      const signedAt = source.signedAt;
      const reason = source.reason.trim();
      const identity = await staffOperationIdentity(client, opHandle, "visits.manage");
      const out = await completeReceptionHandoffOn(
        client,
        { visitId, patientId, signedAt, reason },
        { actor: identity.username, actorRole: identity.role },
        async (visit) => {
          await assertStaffOperation(client, opHandle, "visits.manage");
          const freshScope = await staffOperationPatientScope(client, opHandle, "visits.manage");
          if (freshScope.kind === "none") return false;
          if (freshScope.kind === "all") return true;
          if (visit.doctorId === freshScope.clinicianPartyId) return true;
          if (visit.patientId === null) return false;
          return doctorOwnsPatient(freshScope.clinicianPartyId, visit.patientId, client, "nowait");
        },
      );
      if (!out.ok) {
        const status = out.reason === "forbidden" ? 403 : out.reason === "not_found" ? 404 : out.reason === "invalid" ? 400 : 409;
        throw new CanonicalClinicalRefusal(
          out.reason,
          status,
          status === 409 ? "تغيّرت الزيارة أو توقيعها. حدّث الصفحة قبل إنهاء المتابعة." : "تعذّر إنهاء متابعة الزيارة.",
        );
      }
      return out;
    });
    return NextResponse.json(result, { headers: NO_STORE });
  } catch (error) {
    return clinicalFailure(error, "تعذّر حفظ إنهاء المتابعة. حدّث القائمة للتحقّق ثم أعد المحاولة.");
  }
}

/* ── 3) Ortho Writes: POST /api/ortho, /[id], /baseline ──────────────────── */

export async function canonicalOrthoCasePost(request: Request): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  let source: Record<string, unknown>;
  try {
    const raw = await readJsonBody(request, JSON_BODY_LIMIT_BYTES);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
    }
    source = raw as Record<string, unknown>;
  } catch (error) {
    const bounded = bodyErrorResponse(error);
    if (bounded) {
      bounded.headers.set("Cache-Control", "private, no-store");
      return bounded;
    }
    return NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
  }

  try {
    const created = await withStaffOperation(getPool(), selected.handle, "clinical.ortho.edit", async (client, opHandle) => {
      const patientId = Number(source.patientId);
      if (!Number.isInteger(patientId) || patientId <= 0) {
        throw new CanonicalClinicalRefusal("invalid_patient_id", 400, "اختر المريض أولًا.");
      }
      const appliance = typeof source.appliance === "string" && (APPLIANCES as readonly string[]).includes(source.appliance)
        ? (source.appliance as Appliance)
        : "fixed_metal";
      const arches = typeof source.arches === "string" && (ARCHES as readonly string[]).includes(source.arches)
        ? (source.arches as Arches)
        : "both";
      const slot = typeof source.slot === "string" && (SLOTS as readonly string[]).includes(source.slot)
        ? (source.slot as SlotSize)
        : "022";
      const plannedMonths = Math.round(Number(source.plannedMonths ?? 18));
      if (!Number.isFinite(plannedMonths) || plannedMonths < 1 || plannedMonths > 120) {
        throw new CanonicalClinicalRefusal("invalid_planned_months", 400, "المدة المتوقعة بين شهر و120 شهرًا.");
      }
      const today = clinicDateString(new Date(), CLINIC_TIME_ZONE);
      const startDate = typeof source.startDate === "string" && DATE_PATTERN.test(source.startDate) ? source.startDate : today;
      const rawPlan = Number(source.planId);
      const planId = Number.isInteger(rawPlan) && rawPlan > 0 ? rawPlan : null;

      const patientScope = await staffOperationPatientScope(client, opHandle, "clinical.ortho.edit");
      await assertPatientInWriteScope(client, patientScope, patientId, "ملف المريض غير موجود.");
      const freshScope = await staffOperationPatientScope(client, opHandle, "clinical.ortho.edit");
      if (freshScope.kind === "none") {
        throw new CanonicalClinicalRefusal("STAFF_OPERATION_RECORD_SCOPE_DENIED", 403, "لا تملك نطاق الوصول لملفات المرضى.");
      }
      if (freshScope.kind === "own" && !(await doctorOwnsPatient(freshScope.clinicianPartyId, patientId, client, "nowait"))) {
        throw new CanonicalClinicalRefusal("patient_not_found", 404, "ملف المريض غير موجود.");
      }
      if (planId !== null) {
        const planCaps = await staffOperationCapabilities(client, opHandle, "clinical.ortho.edit", ["clinical.plans.view", "clinical.plans.edit"]);
        if (!planCaps.has("clinical.plans.view") || !planCaps.has("clinical.plans.edit")) {
          throw new CanonicalClinicalRefusal("STAFF_OPERATION_CAPABILITY_DENIED", 403, "ربط حالة التقويم بخطة علاج يتطلب صلاحية تعديل خطط العلاج.");
        }
      }
      const identity = await staffOperationIdentity(client, opHandle, "clinical.ortho.edit");
      const out = await createOrthoCaseOn(client, {
        patientId,
        appliance,
        arches,
        slot,
        bracketSystem: typeof source.bracketSystem === "string" ? source.bracketSystem.slice(0, 80) : null,
        startDate,
        plannedMonths,
        planId,
        note: typeof source.note === "string" ? source.note.slice(0, 300) : null,
        createdBy: identity.username,
        actorRole: identity.role,
      });
      if (!out.ok) {
        throw new CanonicalClinicalRefusal("ortho_case_refused", out.status, out.message);
      }
      return { id: out.id };
    });
    return NextResponse.json(created, { status: 201, headers: NO_STORE });
  } catch (error) {
    return clinicalFailure(error, "تعذّر فتح الحالة. تأكد من المريض.");
  }
}

export async function canonicalOrthoAdjustmentPost(request: Request, rawId: string): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  const caseId = Number(rawId);
  if (!Number.isInteger(caseId) || caseId <= 0) {
    return NextResponse.json({ message: "رقم الحالة غير صالح." }, { status: 400, headers: NO_STORE });
  }

  let source: Record<string, unknown>;
  try {
    const raw = await readJsonBody(request, JSON_BODY_LIMIT_BYTES);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
    }
    source = raw as Record<string, unknown>;
  } catch (error) {
    const bounded = bodyErrorResponse(error);
    if (bounded) {
      bounded.headers.set("Cache-Control", "private, no-store");
      return bounded;
    }
    return NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
  }

  try {
    const result = await withStaffOperation(getPool(), selected.handle, "clinical.ortho.edit", async (client, opHandle) => {
      const today = clinicDateString(new Date(), CLINIC_TIME_ZONE);
      const doneOn = typeof source.doneOn === "string" && DATE_PATTERN.test(source.doneOn) ? source.doneOn : today;
      const checked = checkOrthoSessionDraft({ ...source, caseId });
      if (!checked.ok || !checked.value) {
        throw new CanonicalClinicalRefusal(
          "invalid_ortho_session",
          400,
          checked.ok ? "بيانات جلسة التقويم غير صالحة." : checked.message,
        );
      }
      const visitId = Number.isInteger(Number(source.visitId)) && Number(source.visitId) > 0 ? Number(source.visitId) : null;
      const draftValue = checked.value;

      const patientScope = await staffOperationPatientScope(client, opHandle, "clinical.ortho.edit");
      if (patientScope.kind === "none") {
        throw new CanonicalClinicalRefusal("STAFF_OPERATION_RECORD_SCOPE_DENIED", 403, "لا تملك نطاق الوصول لملفات المرضى.");
      }
      const { rows: [orthoRow] } = await client.query<{ patient_id: number }>(
        `SELECT patient_id FROM ortho_cases WHERE id = $1`,
        [caseId],
      );
      if (!orthoRow) {
        throw new CanonicalClinicalRefusal("case_not_found", 404, "الحالة غير موجودة.");
      }
      await assertPatientInWriteScope(client, patientScope, orthoRow.patient_id, "الحالة غير موجودة.");
      const freshScope = await staffOperationPatientScope(client, opHandle, "clinical.ortho.edit");
      if (freshScope.kind === "none") {
        throw new CanonicalClinicalRefusal("STAFF_OPERATION_RECORD_SCOPE_DENIED", 403, "لا تملك نطاق الوصول لملفات المرضى.");
      }
      if (freshScope.kind === "own" && !(await doctorOwnsPatient(freshScope.clinicianPartyId, orthoRow.patient_id, client, "nowait"))) {
        throw new CanonicalClinicalRefusal("case_not_found", 404, "الحالة غير موجودة.");
      }
      if (visitId !== null) {
        const { rows: [vRow] } = await client.query<{ patient_id: number | null }>(
          `SELECT patient_id FROM visits WHERE id = $1`,
          [visitId],
        );
        if (!vRow || vRow.patient_id !== orthoRow.patient_id) {
          throw new CanonicalClinicalRefusal("visit_mismatch", 400, "الزيارة لا تخص مريض هذه الحالة.");
        }
      }
      const identity = await staffOperationIdentity(client, opHandle, "clinical.ortho.edit");
      const out = await recordAdjustmentOn(client, {
        ...draftValue,
        visitId,
        doneOn,
        recordedBy: identity.username,
        actorRole: identity.role,
      });
      if (!out.ok) {
        throw new CanonicalClinicalRefusal("adjustment_refused", out.status, out.message);
      }
      return out;
    });

    return result.created
      ? NextResponse.json(
          { id: result.id, visitId: result.visitId, attachedToToday: result.attachedToToday },
          { status: 201, headers: NO_STORE },
        )
      : NextResponse.json(
          { id: result.id, existing: true, visitId: result.visitId, attachedToToday: result.attachedToToday },
          { status: 200, headers: NO_STORE },
        );
  } catch (error) {
    return clinicalFailure(error, "تعذّر تسجيل الشدّة.");
  }
}

export async function canonicalOrthoBaselinePost(request: Request): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  let source: Record<string, unknown>;
  try {
    const raw = await readJsonBody(request, JSON_BODY_LIMIT_BYTES);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
    }
    source = raw as Record<string, unknown>;
  } catch (error) {
    const bounded = bodyErrorResponse(error);
    if (bounded) {
      bounded.headers.set("Cache-Control", "private, no-store");
      return bounded;
    }
    return NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
  }

  try {
    const created = await withStaffOperation(getPool(), selected.handle, "clinical.ortho.edit", async (client, opHandle) => {
      const clinician = await staffOperationClinician(client, opHandle, "clinical.ortho.edit");
      const isOwner = await staffOperationIsProtectedOwner(client, opHandle, "clinical.ortho.edit");
      if (clinician === null && !isOwner) {
        throw new CanonicalClinicalRefusal(
          "clinician_or_owner_required",
          403,
          "تسجيل الحالة السابقة للطبيب المرتبط أو المالك فقط.",
        );
      }
      const patientId = Number(source.patientId);
      if (!Number.isInteger(patientId) || patientId <= 0) {
        throw new CanonicalClinicalRefusal("invalid_patient_id", 400, "اختر المريض أولًا.");
      }
      const today = clinicDateString(new Date(), CLINIC_TIME_ZONE);
      const draft = checkBaselineDraft(source, today);
      if (!draft.ok) {
        throw new CanonicalClinicalRefusal("invalid_baseline_draft", 400, draft.message);
      }
      if (draft.value.planId !== null) {
        const planCaps = await staffOperationCapabilities(client, opHandle, "clinical.ortho.edit", ["clinical.plans.view", "clinical.plans.edit"]);
        if (!planCaps.has("clinical.plans.view") || !planCaps.has("clinical.plans.edit")) {
          throw new CanonicalClinicalRefusal("STAFF_OPERATION_CAPABILITY_DENIED", 403, "ربط الحالة السابقة بخطة علاج يتطلب صلاحية تعديل خطط العلاج.");
        }
      }
      const responsibleDoctorId = draft.value.responsibleDoctorId ?? clinician ?? null;
      if (responsibleDoctorId !== null && !isOwner && responsibleDoctorId !== clinician) {
        throw new CanonicalClinicalRefusal("responsible_doctor_not_allowed", 403, "يمكن للطبيب إسناد المسؤولية الأولى لنفسه فقط.");
      }

      const patientScope = await staffOperationPatientScope(client, opHandle, "clinical.ortho.edit");
      await assertPatientInWriteScope(client, patientScope, patientId, "لا يوجد مريض بهذا الرقم.");
      const freshScope = await staffOperationPatientScope(client, opHandle, "clinical.ortho.edit");
      if (freshScope.kind === "none") {
        throw new CanonicalClinicalRefusal("STAFF_OPERATION_RECORD_SCOPE_DENIED", 403, "لا تملك نطاق الوصول لملفات المرضى.");
      }
      if (freshScope.kind === "own" && !(await doctorOwnsPatient(freshScope.clinicianPartyId, patientId, client, "nowait"))) {
        throw new CanonicalClinicalRefusal("patient_not_found", 404, "لا يوجد مريض بهذا الرقم.");
      }

      const identity = await staffOperationIdentity(client, opHandle, "clinical.ortho.edit");
      const out = await recordOrthoBaselineOn(client, {
        ...draft.value,
        responsibleDoctorId,
        patientId,
        actor: identity.username,
        actorRole: identity.role,
      });
      if (!out.ok) {
        const messages = {
          no_patient: ["لا يوجد مريض بهذا الرقم.", 404],
          open_case: ["للمريض حالة تقويم مفتوحة سلفًا — اللقطة السابقة تُسجَّل لمريضٍ بلا حالة جارية.", 409],
          bad_doctor: ["الطبيب المسؤول يجب أن يكون طبيبًا مسجّلًا نشطًا.", 400],
          bad_plan: ["الخطة لا تخص هذا المريض.", 400],
          bridge_conflict: ["للمريض حالة تقويم أولية (فاتورة أو علاج بدأ قبل النظام) بموضعٍ مختلف أو متعدّدة — راجعها قبل تسجيل اللقطة السابقة.", 409],
        } as const;
        const [message, status] = messages[out.reason];
        throw new CanonicalClinicalRefusal(out.reason, status, message);
      }
      return { id: out.id };
    });
    return NextResponse.json(created, { status: 201, headers: NO_STORE });
  } catch (error) {
    return clinicalFailure(error, "تعذّر تسجيل الحالة السابقة. أعد المحاولة.");
  }
}

/* ── 4) Prescriptions (GET patient list, POST create, POST void) ─────────── */

export async function canonicalPatientPrescriptionsGet(rawPatientId: string): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  const patientId = Number(rawPatientId);
  if (!Number.isInteger(patientId) || patientId <= 0) {
    return NextResponse.json({ message: "رقم الملف غير صالح." }, { status: 400, headers: NO_STORE });
  }

  try {
    const payload = await runCanonicalReadSnapshot(
      selected.handle,
      "read:prescriptions.patient",
      async (q, scope) => {
        const patient = await getPatientWith(q, patientId);
        if (!patient) {
          throw new CanonicalClinicalRefusal("patient_not_found", 404, "ملف المريض غير موجود.");
        }
        if (scope.patientScope.kind === "own") {
          const inside = await patientInDoctorScopeWith(q, scope.patientScope.clinicianPartyId, patientId);
          if (!inside) {
            throw new CanonicalClinicalRefusal("patient_not_found", 404, "ملف المريض غير موجود.");
          }
        }
        const prescriptions = await listPatientPrescriptionsWith(q, patientId);
        const suggestions = await prescribedBeforeWith(q, patientId);
        return { prescriptions, suggestions };
      },
      { errorPrefix: "CANONICAL_PATIENT_PRESCRIPTIONS", maxBytes: MAX_BYTES },
    );
    return NextResponse.json(payload, { headers: NO_STORE });
  } catch (error) {
    return clinicalFailure(error, "تعذّرت قراءة الوصفات.");
  }
}

export async function canonicalPrescriptionsPost(request: Request): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  let body: Record<string, unknown>;
  try {
    const raw = await readJsonBody<unknown>(request, JSON_BODY_LIMIT_BYTES);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
    }
    body = raw as Record<string, unknown>;
  } catch (error) {
    const bounded = bodyErrorResponse(error);
    if (bounded) {
      bounded.headers.set("Cache-Control", "private, no-store");
      return bounded;
    }
    return NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
  }

  try {
    const outcome = await withStaffOperation(
      getPool(),
      selected.handle,
      "clinical.prescriptions.write",
      async (client, opHandle) => {
        // P0.8 Clinical prescriber invariant: must hold a validated active clinician party link!
        const doctorPartyId = await staffOperationClinician(client, opHandle, "clinical.prescriptions.write");
        if (doctorPartyId === null) {
          throw new CanonicalClinicalRefusal(
            "clinician_link_required",
            403,
            "إصدار الوصفات يتطلب ربط الحساب بجهة طبيب سريرية فاعلة.",
          );
        }
        const patientId = Number(body.patientId);
        const rawVisit = Number(body.visitId);
        const visitId = Number.isInteger(rawVisit) && rawVisit > 0 ? rawVisit : null;
        const acknowledgedSafetyToken =
          typeof body.acknowledgedSafetyToken === "string" && body.acknowledgedSafetyToken.length > 0
            ? body.acknowledgedSafetyToken
            : null;
        const draft = checkPrescriptionDraft({
          patientId,
          visitId,
          diagnosis: body.diagnosis,
          notes: body.notes,
          instructionsLang: body.instructionsLang,
          items: body.items,
        });
        if (!draft.ok) {
          throw new CanonicalClinicalRefusal("invalid_prescription_draft", 400, draft.message);
        }

        const patientScope = await staffOperationPatientScope(client, opHandle, "clinical.prescriptions.write");
        if (patientScope.kind === "none") {
          throw new CanonicalClinicalRefusal("STAFF_OPERATION_RECORD_SCOPE_DENIED", 403, "لا تملك نطاق الوصول لملفات المرضى.");
        }
        const { rows: [patientRow] } = await client.query<{ id: number; medical_alert: string | null }>(
          `SELECT id, medical_alert FROM patients WHERE id = $1 FOR SHARE`,
          [draft.value.patientId],
        );
        if (!patientRow) {
          throw new CanonicalClinicalRefusal("patient_not_found", 404, "ملف المريض غير موجود.");
        }
        if (patientScope.kind === "own") {
          const inside = await doctorOwnsPatient(patientScope.clinicianPartyId, draft.value.patientId, client, "nowait");
          if (!inside) {
            throw new CanonicalClinicalRefusal("patient_not_found", 404, "ملف المريض غير موجود.");
          }
        }

        if (draft.value.visitId != null) {
          const { rows: [visitRow] } = await client.query<{ patient_id: number | null }>(
            `SELECT patient_id FROM visits WHERE id = $1 FOR SHARE NOWAIT`,
            [draft.value.visitId],
          );
          if (!visitRow) {
            throw new CanonicalClinicalRefusal("visit_not_found", 400, "الزيارة المذكورة غير موجودة.");
          }
          if (visitRow.patient_id !== draft.value.patientId) {
            throw new CanonicalClinicalRefusal(
              "visit_patient_mismatch",
              400,
              "الزيارة المذكورة تخص مريضًا آخر — لا تُربط وصفة مريض بزيارة غيره.",
            );
          }
        }

        const identity = await staffOperationIdentity(client, opHandle, "clinical.prescriptions.write");
        const alerts = evaluatePrescriptionSafety(
          draft.value.items.map((item) => ({ name: item.name, dose: item.dose })),
          patientRow.medical_alert,
        );
        const critical = alerts.filter((alert) => alert.severity === "critical");
        if (critical.length > 0) {
          throw new CanonicalClinicalRefusal(
            "critical_medication_safety",
            409,
            "تعارض دوائي حرج مع التنبيهات الطبية المسجلة في ملف المريض — لا تُحفظ الوصفة ولا تُطبَع رسمية.",
            { safetyAlerts: critical, blockReason: "critical_medication_safety" },
          );
        }

        const warnings = alerts.filter((alert) => alert.severity !== "critical");
        if (warnings.length > 0 || acknowledgedSafetyToken) {
          if (!acknowledgedSafetyToken) {
            return {
              status: 200 as const,
              payload: {
                requiresAcknowledgement: true,
                safetyWarnings: warnings,
                acknowledgementToken: buildSafetyAcknowledgementToken({
                  username: identity.username,
                  draft: draft.value,
                  warnings,
                }),
              },
            };
          }
          const verdict = verifySafetyAcknowledgementToken(acknowledgedSafetyToken, {
            username: identity.username,
            draft: draft.value,
            warnings,
          });
          if (!verdict.ok) {
            if (verdict.failure === "warning_fingerprint_changed" && warnings.length > 0) {
              return {
                status: 200 as const,
                payload: {
                  requiresAcknowledgement: true,
                  ackRejected: true,
                  ackReason: "warning_fingerprint_changed",
                  message:
                    "تحذيرات السلامة تغيّرت منذ عرضها عليك (تحديثٌ في ملف المريض) — راجع التحذيرات الحالية أدناه وأقرّها من جديد قبل الحفظ.",
                  safetyWarnings: warnings,
                  acknowledgementToken: buildSafetyAcknowledgementToken({
                    username: identity.username,
                    draft: draft.value,
                    warnings,
                  }),
                },
              };
            }
            const message =
              verdict.failure === "expired"
                ? "انتهت صلاحية إقرار التحذيرات (١٠ دقائق) — أعد الحفظ من جديد لتُعرض التحذيرات الحالية ثم أقرّها."
                : verdict.failure === "warning_fingerprint_changed"
                  ? "التحذيرات التي أقررتَها تغيّرت ولم يعد لتحذيراتٍ موجودة في الملف الحالي — لا يُحفظ بإقرارٍ قديم. أعد الحفظ من جديد."
                  : "الوصفة التي تُقرّها ليست الوصفة المعروضة عند التحذيرات (تغيّرت الأدوية/البيانات أو الرمز لا يخصّك) — راجع التحذيرات وأقرّها من جديد.";
            throw new CanonicalClinicalRefusal("ack_rejected", 409, message, {
              ackRejected: true,
              ackReason: verdict.failure,
            });
          }

          const record = await savePrescriptionOn(client, draft.value, identity.username, identity.role, doctorPartyId);
          return {
            status: 201 as const,
            payload: { id: record.id, createdAt: record.createdAt, safetyWarnings: warnings, acknowledged: true },
          };
        }

        const record = await savePrescriptionOn(client, draft.value, identity.username, identity.role, doctorPartyId);
        return {
          status: 201 as const,
          payload: { id: record.id, createdAt: record.createdAt },
        };
      },
    );
    return NextResponse.json(outcome.payload, { status: outcome.status, headers: NO_STORE });
  } catch (error) {
    return clinicalFailure(error, "تعذّر حفظ الوصفة.");
  }
}

export async function canonicalPrescriptionVoidPost(request: Request, rawId: string): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  const id = Number(rawId);
  if (!Number.isInteger(id) || id <= 0) {
    return NextResponse.json({ message: "رقم وصفة غير صالح." }, { status: 400, headers: NO_STORE });
  }

  let body: Record<string, unknown>;
  try {
    const raw = await readJsonBody<unknown>(request, JSON_BODY_LIMIT_BYTES);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
    }
    body = raw as Record<string, unknown>;
  } catch (error) {
    const bounded = bodyErrorResponse(error);
    if (bounded) {
      bounded.headers.set("Cache-Control", "private, no-store");
      return bounded;
    }
    return NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
  }

  try {
    const result = await withStaffOperation(
      getPool(),
      selected.handle,
      "clinical.prescriptions.write",
      async (client, opHandle) => {
        const doctorPartyId = await staffOperationClinician(client, opHandle, "clinical.prescriptions.write");
        if (doctorPartyId === null) {
          throw new CanonicalClinicalRefusal(
            "clinician_link_required",
            403,
            "إبطال الوصفات يقتضي هوية مُصدر سريرية فاعلة.",
          );
        }
        const check = checkVoidReason(body.reason);
        if (!check.ok) {
          throw new CanonicalClinicalRefusal("invalid_void_reason", 400, check.reason);
        }
        const patientScope = await staffOperationPatientScope(client, opHandle, "clinical.prescriptions.write");
        if (patientScope.kind === "none") {
          throw new CanonicalClinicalRefusal("STAFF_OPERATION_RECORD_SCOPE_DENIED", 403, "لا تملك نطاق الوصول لملفات المرضى.");
        }

        const { rows: [row] } = await client.query<{
          id: number;
          status: string;
          patient_id: number;
          doctor_party_id: number | null;
          created_by: string;
        }>(
          `SELECT id, status, patient_id, doctor_party_id, created_by FROM prescriptions WHERE id = $1 FOR UPDATE`,
          [id],
        );
        if (!row) {
          throw new CanonicalClinicalRefusal("prescription_not_found", 404, "الوصفة غير موجودة.");
        }
        if (patientScope.kind === "own") {
          const inside = await doctorOwnsPatient(patientScope.clinicianPartyId, row.patient_id, client, "nowait");
          if (!inside) {
            throw new CanonicalClinicalRefusal("prescription_not_found", 404, "الوصفة غير موجودة.");
          }
        }

        const identity = await staffOperationIdentity(client, opHandle, "clinical.prescriptions.write");
        if (!isIssuingClinician({ doctorPartyId: row.doctor_party_id, createdBy: row.created_by }, { partyId: doctorPartyId, username: identity.username })) {
          const issuedBy =
            row.doctor_party_id != null
              ? `أصدرها طبيب آخر (جهة #${row.doctor_party_id})`
              : `أصدرها حساب «${row.created_by}»`;
          throw new CanonicalClinicalRefusal(
            "issuer_only",
            403,
            `لا يُبطل وصفةً إلا مُصدرها — هذه الوصفة ${issuedBy}. الوصول إلى المريض لا يمنح حق إبطال وصفة زميل.`,
          );
        }

        const out = await voidPrescriptionOn(client, {
          id,
          reason: check.reason,
          actor: identity.username,
          actorRole: identity.role,
          patientId: row.patient_id,
          issuingDoctorPartyId: row.doctor_party_id ?? null,
          voidingDoctorPartyId: doctorPartyId,
        });
        if (!out.ok) {
          throw new CanonicalClinicalRefusal("void_refused", out.status, out.message);
        }
        return { ok: true };
      },
    );
    return NextResponse.json(result, { headers: NO_STORE });
  } catch (error) {
    return clinicalFailure(error, "تعذّر إبطال الوصفة.");
  }
}

import "server-only";
import { getPool, patientInDoctorScopeWith, type DbClient } from "./db";
import { runCanonicalReadSnapshot } from "./canonical-read-snapshot";
import type { VerifiedDurableSession } from "./staff-durable-session";
import {
  staffOperationCapabilities,
  staffOperationClinician,
  staffOperationIdentity,
  staffOperationIsProtectedOwner,
  staffOperationPatientScope,
  withStaffOperation,
} from "./staff-operation-runtime";
import {
  LabOperationsCustodyError,
  assignLabResponsibilitiesOn,
  bookLabLinkedAppointmentOn,
  getLabAgreementOn,
  getLabOrderCustodyDetailOn,
  readLabOperationsDashboardOn,
  recordLabContactAttemptOn,
  recordLabCustodyHandoffOn,
  recordLabHandoverOn,
  submitDailyLabPieceAuditOn,
  syncLabExceptionsOn,
  updateLabExceptionOn,
  upsertLabAgreementOn,
  type LabCustodyActor,
} from "./lab-operations-custody";
import type {
  LabAgreementCadence,
  LabAgreementRemakePolicy,
  LabAppointmentPurpose,
  LabContactChannel,
  LabContactOutcome,
  LabCustodyStageCode,
  LabHandoffProofKind,
  LabResponsibilityRole,
} from "./lab-operations-custody-types";

export function parsePositiveLabId(raw: unknown): number | null {
  if (typeof raw === "number") return Number.isSafeInteger(raw) && raw > 0 && raw <= 2147483647 ? raw : null;
  if (typeof raw === "string" && /^[1-9][0-9]{0,9}$/.test(raw.trim())) {
    const n = Number(raw.trim());
    return Number.isSafeInteger(n) && n > 0 && n <= 2147483647 ? n : null;
  }
  return null;
}

export async function dispatchLabOperationOn(
  client: DbClient,
  source: Record<string, unknown>,
  actor: LabCustodyActor,
) {
  const action = typeof source.action === "string" ? source.action.trim() : "";
  if (!action) {
    throw new LabOperationsCustodyError("invalid_lab_operation", 400, "حدّد نوع العملية المطلوبة في إدارة المعمل.");
  }

  if (action === "record_handoff") {
    const orderId = parsePositiveLabId(source.orderId);
    const stageCode = typeof source.stageCode === "string" ? source.stageCode.trim() : "";
    const validStages = [
      "clinic_dispatch", "lab_receive", "try_in_dispatch", "try_in_receive",
      "adjustment_dispatch", "adjustment_receive", "final_dispatch", "final_receive", "doctor_close",
    ];
    if (!orderId || !validStages.includes(stageCode)) {
      throw new LabOperationsCustodyError("invalid_handoff_payload", 400, "رقم الطلب أو مرحلة التسليم غير صالحة.");
    }
    return await recordLabCustodyHandoffOn(
      client,
      {
        orderId,
        stageCode: stageCode as LabCustodyStageCode,
        applicability: source.applicability === "not_applicable" ? "not_applicable" : "recorded",
        proofKind: typeof source.proofKind === "string" ? (source.proofKind as LabHandoffProofKind) : undefined,
        storageDrawer: typeof source.storageDrawer === "string" ? source.storageDrawer : null,
        storageSlot: typeof source.storageSlot === "string" ? source.storageSlot : null,
        handedByUserId: parsePositiveLabId(source.handedByUserId),
        handedByLabel: typeof source.handedByLabel === "string" ? source.handedByLabel : null,
        receivedByUserId: parsePositiveLabId(source.receivedByUserId),
        receivedByLabel: typeof source.receivedByLabel === "string" ? source.receivedByLabel : null,
        paperReceiptRef: typeof source.paperReceiptRef === "string" ? source.paperReceiptRef : null,
        courierName: typeof source.courierName === "string" ? source.courierName : null,
        notes: typeof source.notes === "string" ? source.notes : null,
        idempotencyKey: typeof source.idempotencyKey === "string" ? source.idempotencyKey : null,
      },
      actor,
    );
  }

  if (action === "assign_owners") {
    const orderId = parsePositiveLabId(source.orderId);
    if (!orderId) throw new LabOperationsCustodyError("invalid_order_id", 400, "رقم أمر المعمل غير صالح.");
    const detail = await assignLabResponsibilitiesOn(
      client,
      {
        orderId,
        custodyNurseUserId: source.custodyNurseUserId === null ? null : (source.custodyNurseUserId !== undefined ? parsePositiveLabId(source.custodyNurseUserId) : undefined),
        coordinatorUserId: source.coordinatorUserId === null ? null : (source.coordinatorUserId !== undefined ? parsePositiveLabId(source.coordinatorUserId) : undefined),
        closingDoctorUserId: source.closingDoctorUserId === null ? null : (source.closingDoctorUserId !== undefined ? parsePositiveLabId(source.closingDoctorUserId) : undefined),
        nextActionOwnerUserId: source.nextActionOwnerUserId === null ? null : (source.nextActionOwnerUserId !== undefined ? parsePositiveLabId(source.nextActionOwnerUserId) : undefined),
        requiresTryIn: typeof source.requiresTryIn === "boolean" ? source.requiresTryIn : undefined,
      },
      actor,
    );
    return { detail };
  }

  if (action === "record_handover") {
    const roleKind = typeof source.roleKind === "string" ? source.roleKind : "";
    const primaryUserId = parsePositiveLabId(source.primaryUserId);
    const substituteUserId = parsePositiveLabId(source.substituteUserId);
    if (!["custody_nurse", "coordinator", "closing_doctor"].includes(roleKind) || !primaryUserId || !substituteUserId) {
      throw new LabOperationsCustodyError("invalid_handover_payload", 400, "بيانات تحويل المسؤولية للبديل غير مكتملة.");
    }
    return await recordLabHandoverOn(
      client,
      {
        roleKind: roleKind as LabResponsibilityRole,
        orderId: parsePositiveLabId(source.orderId),
        primaryUserId,
        substituteUserId,
        effectiveTo: typeof source.effectiveTo === "string" ? source.effectiveTo : null,
        reason: typeof source.reason === "string" ? source.reason : "",
      },
      actor,
    );
  }

  if (action === "book_lab_appointment") {
    const orderId = parsePositiveLabId(source.orderId);
    const purpose = typeof source.purpose === "string" ? source.purpose : "";
    if (!orderId || !["try_in", "final_delivery", "adjustment_check"].includes(purpose)) {
      throw new LabOperationsCustodyError("invalid_appointment_payload", 400, "بيانات حجز الموعد المرتبط بأمر المعمل غير صالحة.");
    }
    return await bookLabLinkedAppointmentOn(
      client,
      {
        orderId,
        purpose: purpose as LabAppointmentPurpose,
        date: typeof source.date === "string" ? source.date : "",
        time: typeof source.time === "string" ? source.time : "",
        durationMinutes: typeof source.durationMinutes === "number" ? source.durationMinutes : undefined,
        doctorId: parsePositiveLabId(source.doctorId),
        note: typeof source.note === "string" ? source.note : null,
        idempotencyKey: typeof source.idempotencyKey === "string" ? source.idempotencyKey : null,
      },
      actor,
    );
  }

  if (action === "record_contact_attempt") {
    const orderId = parsePositiveLabId(source.orderId);
    const targetKind = source.targetKind === "lab" ? "lab" : source.targetKind === "patient" ? "patient" : null;
    const channel = typeof source.channel === "string" && ["phone_call", "whatsapp_manual", "in_person", "sms_manual"].includes(source.channel)
      ? (source.channel as LabContactChannel) : null;
    const outcome = typeof source.outcome === "string" && [
      "answered_booked", "answered_needs_followup", "no_answer", "busy_unreachable",
      "patient_absent_reschedule", "doctor_absent_reschedule", "lab_confirmed_eta", "lab_delayed",
    ].includes(source.outcome) ? (source.outcome as LabContactOutcome) : null;
    if (!orderId || !targetKind || !channel || !outcome) {
      throw new LabOperationsCustodyError("invalid_contact_attempt", 400, "بيانات محاولة التواصل غير مكتملة.");
    }
    return await recordLabContactAttemptOn(
      client,
      {
        orderId,
        appointmentId: parsePositiveLabId(source.appointmentId),
        targetKind,
        channel,
        outcome,
        nextAttemptAt: typeof source.nextAttemptAt === "string" ? source.nextAttemptAt : null,
        notes: typeof source.notes === "string" ? source.notes : null,
        idempotencyKey: typeof source.idempotencyKey === "string" ? source.idempotencyKey : null,
      },
      actor,
    );
  }

  if (action === "submit_daily_piece_audit") {
    const itemsRaw = Array.isArray(source.items) ? source.items : null;
    if (!itemsRaw) throw new LabOperationsCustodyError("invalid_audit_items", 400, "قائمة القطع للمطابقة مطلوبة.");
    const items = itemsRaw.flatMap((entry) => {
      if (!entry || typeof entry !== "object") return [];
      const row = entry as Record<string, unknown>;
      const oid = parsePositiveLabId(row.orderId);
      const observedStatus = typeof row.observedStatus === "string" && ["present_matched", "present_wrong_drawer", "missing", "unexpected_piece"].includes(row.observedStatus)
        ? (row.observedStatus as "present_matched" | "present_wrong_drawer" | "missing" | "unexpected_piece")
        : null;
      if (!oid || !observedStatus) return [];
      return [{
        orderId: oid,
        observedStatus,
        observedDrawer: typeof row.observedDrawer === "string" ? row.observedDrawer : null,
        observedSlot: typeof row.observedSlot === "string" ? row.observedSlot : null,
        notes: typeof row.notes === "string" ? row.notes : null,
      }];
    });
    return await submitDailyLabPieceAuditOn(
      client,
      {
        auditDate: typeof source.auditDate === "string" ? source.auditDate : undefined,
        items,
        notes: typeof source.notes === "string" ? source.notes : null,
        idempotencyKey: typeof source.idempotencyKey === "string" ? source.idempotencyKey : null,
      },
      actor,
    );
  }

  if (action === "acknowledge_exception" || action === "resolve_exception") {
    const exceptionId = parsePositiveLabId(source.exceptionId);
    if (!exceptionId) throw new LabOperationsCustodyError("invalid_exception_id", 400, "معرّف الاستثناء غير صالح.");
    return await updateLabExceptionOn(
      client,
      {
        exceptionId,
        action: action === "resolve_exception" ? "resolve" : "acknowledge",
        resolutionNote: typeof source.resolutionNote === "string" ? source.resolutionNote : null,
      },
      actor,
    );
  }

  if (action === "sync_exceptions") {
    return await syncLabExceptionsOn(client);
  }

  throw new LabOperationsCustodyError("unknown_lab_operation", 400, "عملية المعمل المطلوبة غير معروفة.");
}

export async function readCanonicalLabOperations(handle: VerifiedDurableSession, orderId: number | null) {
  return await runCanonicalReadSnapshot(handle, "read:lab.orders", async (query, scope) => {
    if (scope.patientScope.kind === "none") throw new Error("STAFF_OPERATION_RECORD_SCOPE_DENIED");
    const clinician = scope.patientScope.kind === "own" ? scope.patientScope.clinicianPartyId : null;
    if (orderId !== null) {
      const detail = await getLabOrderCustodyDetailOn(query, orderId);
      if (!detail || (clinician !== null && !(await patientInDoctorScopeWith(query, clinician, detail.patientId)))) {
        throw new LabOperationsCustodyError("lab_order_not_found", 404, "أمر المعمل غير موجود.");
      }
      return { detail };
    }
    return await readLabOperationsDashboardOn(query, clinician);
  }, { errorPrefix: "STAFF_READ", maxBytes: 2 * 1024 * 1024 });
}

export async function commandCanonicalLabOperation(handle: VerifiedDurableSession, source: Record<string, unknown>) {
  return await withStaffOperation(getPool(), handle, "clinical.lab.order", async (client, operationHandle) => {
    const [scope, identity, isOwner, clinician, caps] = await Promise.all([
      staffOperationPatientScope(client, operationHandle, "clinical.lab.order"),
      staffOperationIdentity(client, operationHandle, "clinical.lab.order"),
      staffOperationIsProtectedOwner(client, operationHandle, "clinical.lab.order"),
      staffOperationClinician(client, operationHandle, "clinical.lab.order"),
      staffOperationCapabilities(client, operationHandle, "clinical.lab.order", [
        "clinical.visits.document",
        "appointments.create",
      ] as const),
    ]);
    if (scope.kind === "none") throw new Error("STAFF_OPERATION_RECORD_SCOPE_DENIED");
    const actor: LabCustodyActor = {
      userId: identity.userId,
      username: identity.username,
      displayName: null,
      role: identity.role,
      isOwner,
      mayCloseClinical: isOwner || caps.has("clinical.visits.document") || clinician !== null,
      mayBookAppointment: isOwner || caps.has("appointments.create"),
      mayResolveOwnerExceptions: isOwner,
      canAccessPatient: async (patientId) =>
        scope.kind === "all" || (scope.clinicianPartyId !== null && patientInDoctorScopeWith(client, scope.clinicianPartyId, patientId)),
    };
    return await dispatchLabOperationOn(client, source, actor);
  });
}

export async function readCanonicalLabAgreement(handle: VerifiedDurableSession, partyId: number) {
  return await runCanonicalReadSnapshot(handle, "clinical.lab.view", async (query, scope) => {
    const includeCurrency = scope.granted("finance.cost-prices.view") || scope.granted("finance.payables.record");
    const agreement = await getLabAgreementOn(query, partyId, { includeCurrency });
    if (!agreement) throw new LabOperationsCustodyError("laboratory_not_found", 404, "المختبر غير موجود.");
    return { agreement };
  }, { errorPrefix: "STAFF_READ", maxBytes: 512 * 1024 });
}

export async function commandCanonicalLabAgreement(
  handle: VerifiedDurableSession,
  partyId: number,
  input: {
    workTurnaroundDays?: number;
    tryInTurnaroundDays?: number;
    adjustmentTurnaroundDays?: number;
    glazeTurnaroundDays?: number;
    remakePolicy?: LabAgreementRemakePolicy;
    remakeWarrantyDays?: number;
    statementCadence?: LabAgreementCadence;
    statementDay?: number;
    currency?: "YER" | "SAR" | "USD";
    notes?: string | null;
  },
) {
  return await withStaffOperation(getPool(), handle, "clinical.laboratories.manage", async (client, operationHandle) => {
    const [identity, isOwner, caps] = await Promise.all([
      staffOperationIdentity(client, operationHandle, "clinical.laboratories.manage"),
      staffOperationIsProtectedOwner(client, operationHandle, "clinical.laboratories.manage"),
      staffOperationCapabilities(client, operationHandle, "clinical.laboratories.manage", [
        "finance.lab-prices.edit", "finance.cost-prices.view", "finance.payables.record",
      ] as const),
    ]);
    if ((input.currency !== undefined || input.remakePolicy !== undefined) && !isOwner && !caps.has("finance.lab-prices.edit")) {
      throw new LabOperationsCustodyError("lab_agreement_pricing_forbidden", 403, "تعديل العملة أو سياسة الإعادة يتطلب صلاحية تسعير المعامل.");
    }
    const agreement = await upsertLabAgreementOn(
      client,
      partyId,
      input,
      { userId: identity.userId, username: identity.username, displayName: null, role: identity.role, isOwner },
      { includeCurrency: caps.has("finance.cost-prices.view") || caps.has("finance.payables.record") },
    );
    return { agreement };
  });
}

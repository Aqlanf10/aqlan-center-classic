import { getAssistantPatientFile } from "@/lib/assistant-patient-file";
import { receptionRead } from "./reception-read";
import { NextResponse } from "next/server";
import { studioAppointmentDoctorFilter } from "@/lib/studio-appointment-scope";
import { patientAppointmentsResponse } from "@/lib/patient-appointments-response";
import { JSON_BODY_LIMIT_BYTES } from "@/lib/security-limits";
import { bodyErrorResponse, readJsonBody } from "@/lib/http-body";
import {
  CLINIC_TIME_ZONE,
  deletePatientCascade,
  doctorOwnsPatient, patientHasVisitToday,
  getPatientFile,
  getSettings,
  recordAudit,
  updatePatient,
} from "@/lib/db";
import { PATIENT_AUDIT_FIELDS, auditChanges } from "@/lib/audit-diff";
import { validatePatient } from "@/lib/patient";
import { isPreferredChannel, normalizePatientEmail, normalizePatientFlags, parseFlagList } from "@/lib/patient-identity";
import { clinicDateString } from "@/lib/schedule";
import { requireSession } from "@/lib/session";
import { hasLiveCapability, resolveLiveStaffAccess } from "@/lib/staff-access-server";
import { selectRequestStaffEnvelope } from "@/lib/staff-session-admission";
import { readCanonicalPatientFile } from "@/lib/canonical-patient-reads";
import { canonicalPatientReadFailure, NO_STORE, canonicalPatientWriteFailure } from "@/lib/canonical-patient-http";
import { commandCanonicalPatientUpdate } from "@/lib/canonical-patient-writes";
import { canonicalPatientLifecycleRoute, commandCanonicalPatientDelete, parseCanonicalDelete } from "@/lib/canonical-patient-lifecycle";


export const dynamic = "force-dynamic";

const denied = () =>
  NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401 });

function readId(raw: string): number | null {
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
}

/** عزل الطبيب (§٣٩): طبيبٌ مربوطٌ لا يفتح ملفًا ليس من مرضاه — والفحص في الخادم.
 * يقرأ نطاق الملفات الحي (patientScope) وجهة الطبيب النشطة (clinicianPartyId) مباشرة. */
async function doctorBlocked(
  patientId: number,
  skipAllGrant = false,
  resolvedAccess?: Awaited<ReturnType<typeof resolveLiveStaffAccess>>,
): Promise<string | null> {
  let liveAccess = resolvedAccess;
  if (liveAccess === undefined) {
    const session = await requireSession();
    if (!session) return "انتهت الجلسة. سجّل الدخول من جديد.";
    liveAccess = await resolveLiveStaffAccess(session);
  }
  if (!liveAccess || !liveAccess.isActive) return "الحساب غير نشط أو غير مخوّل.";
  if (liveAccess.isOwner) return null;
  if (liveAccess.patientScope === "none") return "نطاق الوصول إلى ملفات المرضى مغلق لحسابك.";
  /* (P0-F) المساعد السريري: ملفات مرضى زيارات اليوم وحدها ما لم يُمنح نطاق الكل. */
  if (liveAccess.role === "assistant" && liveAccess.patientScope !== "all") {
    return (await patientHasVisitToday(patientId).catch(() => false)) ? null : "المساعد السريري يرى مرضى زيارات اليوم وحدهم.";
  }
  if (liveAccess.patientScope === "own" || (skipAllGrant && liveAccess.role === "doctor")) {
    if (!liveAccess.clinicianPartyId) return liveAccess.role === "doctor"
      ? "حساب الطبيب غير مرتبط بجهة سريرية نشطة. تواصل مع إدارة المركز." : "الحساب غير مرتبط بجهة سريرية نشطة.";
    const owns = await doctorOwnsPatient(liveAccess.clinicianPartyId, patientId).catch(() => false);
    if (!owns) return "هذا الملف ليس من مرضاك.";
  }
  return null;
}

export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") return denied();
  if (selected.kind === "canonical") {
    // Canonical identity (M2 slice 2): one owning snapshot, patient inside the scope,
    // projection by grant. The bounded appointments projection mode is not canonical yet.
    const id = readId((await context.params).id);
    if (id === null) return NextResponse.json({ message: "رقم المريض غير صالح." }, { status: 400 });
    if (new URL(_request.url).searchParams.has("projection")) {
      return NextResponse.json({ code: "projection_not_canonical", message: "هذا العرض لم يُنقل بعد إلى الهوية الموحّدة." }, { status: 409, headers: { "Cache-Control": "private, no-store" } });
    }
    try {
      return NextResponse.json(await readCanonicalPatientFile(selected.handle, id), { headers: { "Cache-Control": "private, no-store" } });
    } catch (error) {
      return canonicalPatientReadFailure(error, "تعذّر تحميل ملف المريض.");
    }
  }

  const privateHeaders = { "Cache-Control": "private, no-store" };
  const session = await requireSession();
  if (!session) return NextResponse.json({ message: "انتهت الجلسة." }, { status: 401, headers: privateHeaders });
  const liveAccess = await resolveLiveStaffAccess(session);
  if (!liveAccess) return NextResponse.json({ message: "انتهت الجلسة." }, { status: 401, headers: privateHeaders });

  const { id: rawId } = await context.params;
  const query = new URL(_request.url).searchParams;
  const mode = query.get("projection");
  if (mode === "reception" || mode === "reception-money" || mode === "reception-booking") {
    const capability = mode === "reception-money" ? "finance.patient_balance.view" : "patients.view";
    if (!liveAccess.isOwner && !liveAccess.effective[capability]) {
      return NextResponse.json({ message: "لا تملك صلاحية عرض بيانات المريض." }, { status: 403, headers: privateHeaders });
    }
    return receptionRead(_request, session, rawId, liveAccess);
  }
  const id = readId(rawId);
  if (id === null) return NextResponse.json({ message: "رقم المريض غير صالح." }, { status: 400, headers: privateHeaders });

  const projectionRequested = query.has("projection");
  if (projectionRequested && liveAccess.patientScope === "none") {
    return NextResponse.json({ message: "الملف غير موجود أو لا تملك صلاحية عرضه." }, { status: 404, headers: privateHeaders });
  }
  const blocked = await doctorBlocked(id, false, liveAccess);
  if (blocked) return NextResponse.json({ message: blocked }, { status: 403, headers: privateHeaders });

  if (!projectionRequested && session.role === "assistant") {
    if (!liveAccess.effective["patients.view"] || !liveAccess.effective["clinical.record.view"]) {
      return NextResponse.json({ message: "لا تملك صلاحية عرض ملف المريض." }, { status: 403, headers: privateHeaders });
    }
    try {
      const shell = await getAssistantPatientFile(id);
      return NextResponse.json(
        shell ?? { message: "المساعد السريري يرى مرضى زيارات اليوم وحدهم." },
        { status: shell ? 200 : 403, headers: privateHeaders },
      );
    } catch {
      return NextResponse.json({ message: "تعذّر التحقق من ملف زيارة اليوم." }, { status: 500, headers: privateHeaders });
    }
  }
  if (!projectionRequested && (!liveAccess.effective["patients.view"] || !liveAccess.effective["clinical.record.view"])) {
    return NextResponse.json(
      { message: "الملف السريري الكامل متاح فقط للطبيب المخوّل والإدارة؛ استخدم واجهات المواعيد أو التحصيل المصرّح بها." },
      { status: 403, headers: privateHeaders },
    );
  }

  if (projectionRequested) {
    return patientAppointmentsResponse(_request, session, rawId, liveAccess);
  }

  try {
    const appointmentFilter = studioAppointmentDoctorFilter(liveAccess);
    const file = appointmentFilter === "all" ? await getPatientFile(id) : await getPatientFile(id, appointmentFilter);
    if (!file) return NextResponse.json({ message: "لا يوجد مريض بهذا الرقم." }, { status: 404, headers: privateHeaders });
    return NextResponse.json(file, { headers: privateHeaders });
  } catch {
    return NextResponse.json({ message: "تعذّر تحميل ملف المريض." }, { status: 500, headers: privateHeaders });
  }
}

export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  // Canonical identity (M2 slice 8): one admitted `patients.edit` transaction, the patient
  // inside the current scope, field groups by grant, audit atomic with the change.
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") return denied();
  if (selected.kind === "canonical") {
    const canonicalId = readId((await context.params).id);
    if (canonicalId === null) return NextResponse.json({ code: "invalid_patient_input", message: "رقم المريض غير صالح." }, { status: 400, headers: NO_STORE });
    let canonicalBody: unknown;
    try { canonicalBody = await readJsonBody(request, JSON_BODY_LIMIT_BYTES); } catch (error) { const bounded = bodyErrorResponse(error); if (bounded) return bounded;
      return NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
    }
    if (!canonicalBody || typeof canonicalBody !== "object" || Array.isArray(canonicalBody)) return NextResponse.json({ code: "invalid_patient_input", message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
    try {
      return NextResponse.json(await commandCanonicalPatientUpdate(selected.handle, canonicalId, canonicalBody as Record<string, unknown>), { headers: NO_STORE });
    } catch (error) {
      return canonicalPatientWriteFailure(error, "تعذّر حفظ التعديل. أعد المحاولة.");
    }
  }

  const session = await requireSession();
  if (!session) return denied();
  const { id: rawId } = await context.params;
  const id = readId(rawId);
  if (id === null) return NextResponse.json({ message: "رقم المريض غير صالح." }, { status: 400 });

  const liveAccess = await resolveLiveStaffAccess(session);
  if (!liveAccess) return denied();
  if (!liveAccess.isOwner && !liveAccess.effective["patients.edit"]) {
    return NextResponse.json(
      { message: "تعديل بيانات المرضى غير مصرّح به بحسب صلاحياتك." },
      { status: 403 },
    );
  }

  const blocked = await doctorBlocked(id, true, liveAccess);
  if (blocked) {
    return NextResponse.json({ message: blocked }, { status: blocked.includes("جلسة") ? 401 : 403 });
  }

  let body: unknown;
  try { body = await readJsonBody(request, JSON_BODY_LIMIT_BYTES); } catch (error) { const bounded = bodyErrorResponse(error); if (bounded) return bounded;
    return NextResponse.json({ message: "طلب غير صالح." }, { status: 400 });
  }
  const source = (body ?? {}) as Record<string, unknown>;

  // التعديل يمرّ من نفس تحقّق الإنشاء: قاعدتان مختلفتان للاسم أو سنة الميلاد تعنيان
  // أن ما يُرفض عند الإنشاء يدخل من باب التعديل.
  const today = clinicDateString(new Date(), CLINIC_TIME_ZONE);
  const current = await getPatientFile(id).catch(() => null);
  if (!current) return NextResponse.json({ message: "لا يوجد مريض بهذا الرقم." }, { status: 404 });

  const merged = {
    fullName: source.fullName ?? current.patient.fullName,
    phone: source.phone ?? current.patient.phone ?? "",
    altPhone: source.altPhone ?? current.patient.altPhone ?? "",
    gender: source.gender ?? current.patient.gender,
    birthYear: source.birthYear ?? current.patient.birthYear ?? "",
    address: source.address ?? current.patient.address ?? "",
    medicalAlert: source.medicalAlert ?? current.patient.medicalAlert ?? "",
    note: source.note ?? current.patient.note ?? "",
    /* (P2-8) تعديل سنة الميلاد وحدها يُسقط تاريخًا كاملًا لم يعد يوافقها — لا يُترك
       الملف بتاريخين متناقضين ولا يُرفض تعديلٌ صحيح. */
    birthDate: source.birthDate !== undefined
      ? source.birthDate
      : source.birthYear !== undefined && current.patient.birthDate
        && Number(current.patient.birthDate.slice(0, 4)) !== Number(source.birthYear)
        ? "" : current.patient.birthDate ?? "",
    guardianName: source.guardianName ?? current.patient.guardianName ?? "",
    guardianPhone: source.guardianPhone ?? current.patient.guardianPhone ?? "",
    nationalId: source.nationalId ?? current.patient.nationalId ?? "",
    referralSource: source.referralSource ?? current.patient.referralSource ?? "",
    referredBy: source.referredBy ?? current.patient.referredBy ?? "",
  };

  const validation = validatePatient(merged, today);
  if (!validation.ok) {
    return NextResponse.json({ message: validation.message, field: validation.field }, { status: 400 });
  }

  /* (PAT-3) البريد والقناة المفضّلة والأعلام — تُحدَّث فقط إن أُرسلت. */
  const identity: { email?: string | null; preferredChannel?: "whatsapp" | "sms" | "email" | "call" | null; flags?: string[] } = {};
  if (source.email !== undefined) {
    const email = normalizePatientEmail(source.email);
    if (!email.ok) return NextResponse.json({ message: email.message, field: "email" }, { status: 400 });
    identity.email = email.email;
  }
  if (source.preferredChannel !== undefined) {
    if (source.preferredChannel !== null && source.preferredChannel !== "" && !isPreferredChannel(source.preferredChannel)) {
      return NextResponse.json({ message: "القناة المفضّلة: واتساب أو رسالة نصية أو بريد أو اتصال.", field: "preferredChannel" }, { status: 400 });
    }
    identity.preferredChannel = isPreferredChannel(source.preferredChannel) ? source.preferredChannel : null;
  }
  if (source.flags !== undefined) {
    const settings = await getSettings().catch(() => null);
    if (!settings) return NextResponse.json({ message: "تعذّر قراءة قائمة الأعلام. أعد المحاولة." }, { status: 500 });
    const flags = normalizePatientFlags(source.flags, parseFlagList(settings["patients.flags"]), current.patient.flags ?? []);
    if (!flags.ok) return NextResponse.json({ message: flags.message, field: "flags" }, { status: 400 });
    identity.flags = flags.flags;
  }

  try {
    const updated = await updatePatient(id, { ...validation.value, ...identity });
    if (!updated) return NextResponse.json({ message: "لا يوجد مريض بهذا الرقم." }, { status: 404 });
    // (P1-4) ما تغيّر فقط، بقيمته قبل وبعد — «من غيّر هاتف هذا المريض؟» له جواب.
    const changes = auditChanges(
      current.patient as unknown as Record<string, unknown>,
      updated as unknown as Record<string, unknown>,
      PATIENT_AUDIT_FIELDS,
    );
    if (Object.keys(changes).length > 0) {
      await recordAudit({
        action: "patient.update",
        entity: "patient", entityId: id, entityLabel: `${updated.fullName} (${updated.patientNumber})`,
        details: changes,
        actor: session.username, actorRole: session.role,
      });
    }
    if (session.role === "reception") {
      const { id: patientId, fullName, patientNumber, phone, email, preferredChannel, flags, referralSource, referredBy } = updated;
      return NextResponse.json(
        { id: patientId, fullName, patientNumber, phone, email, preferredChannel, flags, referralSource, referredBy },
        { headers: { "Cache-Control": "private, no-store" } },
      );
    }
    return NextResponse.json(updated);
  } catch {
    return NextResponse.json({ message: "تعذّر حفظ التعديل. أعد المحاولة." }, { status: 500 });
  }
}

/* حذف ملف المريض نهائيًا بكل سجلاته — المدير وحده: يمحو الزيارات والمواعيد
 * والفواتير والدفعات والخطط والأشعة وأعمال المعمل في معاملة واحدة، ويترك
 * صورةً كاملة في سجل التدقيق. التأكيد بالإجابة برقم الملف نفسه من الواجهة. */
export async function DELETE(request: Request, context: { params: Promise<{ id: string }> }) {
  /* M2 slice 79: one admitted patients.delete transaction inside the patient scope; the
     confirmation on the locked row; the legacy guards and cascade with their audit. */
  const canonical = await canonicalPatientLifecycleRoute(request, async (handle, body) =>
    commandCanonicalPatientDelete(handle, (await context.params).id, parseCanonicalDelete(body)), "تعذّر حذف الملف — أعد المحاولة أو راجع سجل التدقيق.", { emptyBody: true });
  if (canonical) return canonical;

  const session = await requireSession();
  if (!session) return denied();
  if (!(await hasLiveCapability(session, "patients.archive"))) {
    return NextResponse.json(
      { message: "حذف أو أرشفة ملفات المرضى غير مصرّح بها لحسابك." },
      { status: 403 },
    );
  }
  const { id: rawId } = await context.params;
  const id = readId(rawId);
  if (id === null) return NextResponse.json({ message: "رقم المريض غير صالح." }, { status: 400 });

  /* عزلة الطبيب تسري حتى على العرض، فتسري على الحذف من باب أولى — لكن الحذف
   * مديريّ أصلًا، والفحص صمّام إضافي. */
  const blocked = await doctorBlocked(id, true);
  if (blocked) {
    return NextResponse.json({ message: blocked }, { status: blocked.includes("جلسة") ? 401 : 403 });
  }

  let reason: string | null = null;
  let confirmNumber: string | null = null;
  try {
    const body = await readJsonBody(request, JSON_BODY_LIMIT_BYTES);
    const source = (body ?? {}) as Record<string, unknown>;
    if (typeof source.reason === "string" && source.reason.trim()) {
      reason = source.reason.trim().slice(0, 300);
    }
    if (typeof source.confirmPatientNumber === "string") {
      confirmNumber = source.confirmPatientNumber.trim();
    }
  } catch (error) { const bounded = bodyErrorResponse(error); if (bounded) return bounded;
    /* الجسم فارغ — يُرفض التحذير أدناه */
  }

  /* تأكيد صارم: رقم الملف نفسه — حذف سجلٍ كامل بضغطة عابرة كارثةٌ لا تُدار. */
  const file = await getPatientFile(id).catch(() => null);
  if (!file) return NextResponse.json({ message: "لا يوجد مريض بهذا الرقم." }, { status: 404 });
  if (confirmNumber !== file.patient.patientNumber) {
    return NextResponse.json(
      { message: "تأكيد الحذف يتطلب كتابة رقم ملف المريض نفسه." },
      { status: 400 },
    );
  }

  try {
    const result = await deletePatientCascade(id, {
      actor: session.username,
      actorRole: session.role,
      reason,
    });
    if (!result.ok) {
      if (result.reason === "has_financial_history") {
        return NextResponse.json({
          message: "هذا الملف له أثر مالي (دفعات/فواتير/رصيد افتتاحي/حركات مخزون/التزامات أعمال معمل أو صرفها) لا يجوز محوه — السجل المالي يبقى شاهدًا، والتصحيح بأحداث معاكسة، وأي محو قانوني/GDPR مستقبلًا workflow منفصل مصرَّح ومدقَّق.",
          counts: result.counts ?? {},
        }, { status: 409 });
      }
      if (result.reason === "has_clinical_history") {
        return NextResponse.json({
          message: "هذا الملف يحمل سجلًّا طبيًّا (زيارات موقّعة/أشعة ومستندات/سيفالو/تقويم/تشخيصات/وصفات/إحالات/تاريخ طبي وعلامات حيوية) يجب حفظه — لا يُحذف. الحذف متاحٌ فقط لملفٍّ سُجّل خطأً بلا سجلٍّ طبي.",
          counts: result.counts ?? {},
        }, { status: 409 });
      }
      return NextResponse.json({ message: "لا يوجد مريض بهذا الرقم." }, { status: 404 });
    }
    return NextResponse.json({
      message: `حُذف ملف «${file.patient.fullName}» بكل سجلاته وسُجّل الحذف في التدقيق.`,
      counts: result.counts ?? {},
    });
  } catch {
    return NextResponse.json(
      { message: "تعذّر حذف الملف — أعد المحاولة أو راجع سجل التدقيق." },
      { status: 500 },
    );
  }
}

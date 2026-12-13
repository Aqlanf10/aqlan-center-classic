import { NextResponse } from "next/server";
import { JSON_BODY_LIMIT_BYTES } from "@/lib/security-limits";
import { bodyErrorResponse, readJsonBody } from "@/lib/http-body";
import { contactConsentStates, getSettingsSafe, listContactConsents, recordAudit, recordContactConsent } from "@/lib/db";
import {
  CONSENT_CHANNEL_LABEL, MANUAL_CONSENT_SOURCES, isConsentChannel, parseConsentMode, type ConsentSource,
} from "@/lib/patient-identity";
import { canAccessPatient } from "@/lib/patient-access";
import { requireSession } from "@/lib/session";
import { canonicalPatientGet, NO_STORE, canonicalPatientWriteFailure } from "@/lib/canonical-patient-http";
import { readCanonicalContactConsents } from "@/lib/canonical-patient-reads";
import { selectRequestStaffEnvelope } from "@/lib/staff-session-admission";
import { parseContactConsentInput, commandCanonicalContactConsent } from "@/lib/canonical-patient-writes";


export const dynamic = "force-dynamic";

const denied = () => NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401 });

/** تسجيل الموافقة للإدارة والاستقبال — من يتعامل مع المريض على الهاتف وفي الاستقبال. */
const RECORDERS = new Set(["admin", "reception"]);

const patientIdFrom = async (context: { params: Promise<{ id: string }> }) => {
  const value = Number((await context.params).id);
  return Number.isInteger(value) && value > 0 ? value : null;
};

/** (PAT-3) موافقات التواصل: الحالة لكل قناة، ووضع المركز، والسجل المؤرَّخ. */
export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  // Canonical identity (M2 slice 4): owning snapshot, patient inside the scope, projection by grant.
  const canonical = await canonicalPatientGet((await context.params).id, readCanonicalContactConsents, "تعذّر تحميل موافقات التواصل.");
  if (canonical) return canonical;

  const session = await requireSession();
  if (!session) return denied();
  const patientId = await patientIdFrom(context);
  if (!patientId) return NextResponse.json({ message: "رقم الملف غير صالح." }, { status: 400 });
  if (!(await canAccessPatient(session, patientId))) {
    return NextResponse.json({ message: "هذا الملف ليس من مرضاك." }, { status: 403 });
  }
  try {
    const [history, states, settings] = await Promise.all([
      listContactConsents(patientId), contactConsentStates([patientId]), getSettingsSafe(),
    ]);
    return NextResponse.json({
      mode: parseConsentMode(settings["messaging.consent_mode"]),
      states: states.get(patientId),
      history,
      canRecord: RECORDERS.has(session.role),
    });
  } catch {
    return NextResponse.json({ message: "تعذّر تحميل موافقات التواصل." }, { status: 500 });
  }
}

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  // Canonical identity (M2 slice 8): `patients.edit`, the patient inside the scope, audit atomic.
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") return denied();
  if (selected.kind === "canonical") {
    const canonicalId = await patientIdFrom(context);
    if (!canonicalId) return NextResponse.json({ code: "invalid_patient_input", message: "رقم الملف غير صالح." }, { status: 400, headers: NO_STORE });
    let raw: unknown;
    try { raw = await readJsonBody(request, JSON_BODY_LIMIT_BYTES); } catch (error) {
      return bodyErrorResponse(error) ?? NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
    }
    try {
      const input = parseContactConsentInput((raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>);
      return NextResponse.json(await commandCanonicalContactConsent(selected.handle, canonicalId, input), { status: 201, headers: NO_STORE });
    } catch (error) {
      return canonicalPatientWriteFailure(error, "تعذّر حفظ الموافقة.");
    }
  }

  const session = await requireSession();
  if (!session) return denied();
  if (!RECORDERS.has(session.role)) {
    return NextResponse.json({ message: "تسجيل موافقة التواصل للإدارة والاستقبال." }, { status: 403 });
  }
  const patientId = await patientIdFrom(context);
  if (!patientId) return NextResponse.json({ message: "رقم الملف غير صالح." }, { status: 400 });
  let body: Record<string, unknown>;
  try {
    const raw = await readJsonBody(request, JSON_BODY_LIMIT_BYTES);
    body = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  } catch (error) {
    return bodyErrorResponse(error) ?? NextResponse.json({ message: "طلب غير صالح." }, { status: 400 });
  }
  if (!isConsentChannel(body.channel)) {
    return NextResponse.json({ message: "اختر القناة: واتساب أو رسائل نصية أو بريد." }, { status: 400 });
  }
  if (typeof body.granted !== "boolean") {
    return NextResponse.json({ message: "حدّد: موافق أو غير موافق." }, { status: 400 });
  }
  if (!MANUAL_CONSENT_SOURCES.includes(body.source as ConsentSource)) {
    return NextResponse.json({ message: "حدّد كيف أُخذت الموافقة: في المركز، هاتفيًّا، إقرار مكتوب، أو البوابة." }, { status: 400 });
  }
  const note = typeof body.note === "string" ? body.note.trim().slice(0, 300) || null : null;
  try {
    const saved = await recordContactConsent({
      patientId, channel: body.channel, granted: body.granted, source: body.source as ConsentSource,
      note, actor: session.username,
    });
    if (!saved) return NextResponse.json({ message: "المريض غير موجود." }, { status: 404 });
    await recordAudit({
      action: "patient.contact_consent", entity: "patient", entityId: patientId,
      details: { القناة: CONSENT_CHANNEL_LABEL[saved.channel], الموافقة: saved.granted ? "منح" : "سحب", المصدر: saved.source },
      actor: session.username, actorRole: session.role,
    });
    return NextResponse.json(saved, { status: 201 });
  } catch {
    return NextResponse.json({ message: "تعذّر حفظ الموافقة." }, { status: 500 });
  }
}

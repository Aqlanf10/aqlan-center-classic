import { canAccessPatient } from "@/lib/patient-access";
import { selectRequestStaffEnvelope } from "@/lib/staff-session-admission";
import { NO_STORE, canonicalWaitingFailure } from "@/lib/canonical-patient-http";
import { CanonicalAppointmentRefusal, CanonicalBookingConflict, commandCanonicalBooking, parseCanonicalBooking, readCanonicalAppointmentDay } from "@/lib/canonical-appointments";
import { NextResponse } from "next/server";
import { JSON_BODY_LIMIT_BYTES } from "@/lib/security-limits";
import { bodyErrorResponse, readJsonBody } from "@/lib/http-body";
import {
  CLINIC_TIME_ZONE, labWorkForPatients, listAppointmentsByDate,
} from "@/lib/db";
import { labReadinessFor, type LabReadinessItem } from "@/lib/lab-readiness";
import { clinicDateString, type Appointment } from "@/lib/schedule";
import { bookAppointment } from "@/lib/book-appointment";
import { requireSession } from "@/lib/session";
import { studioAppointmentDoctorFilter } from "@/lib/studio-appointment-scope";
import { resolveLiveStaffAccess } from "@/lib/staff-access-server";

export const dynamic = "force-dynamic";

const denied = () =>
  NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401 });

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** Keep the existing array contract while carrying the canonical display zone. */
const appointmentListResponse = (list: Appointment[]) => NextResponse.json(list, {
  headers: { "X-Clinic-Time-Zone": CLINIC_TIME_ZONE },
});

/**
 * جاهزية أعمال المختبر بجانب كل موعد — «هل وصلت التركيبة؟» (lib/lab-readiness.ts).
 *
 * إضافةٌ لا تكسر القائمة: فشل استعلام المختبر يُرجع المواعيد بلا الحقل، فقائمة
 * اليوم لا تسقط أبدًا بسبب معلومةٍ مساعدة. وتُحسب بعد فلترة الطبيب فلا تكشف
 * أعمال مريضٍ لا يراه.
 */
async function withLabReadiness(list: Appointment[], date: string): Promise<(Appointment & { labReadiness?: LabReadinessItem[] })[]> {
  const works = await labWorkForPatients(list.map((appointment) => appointment.patientId)).catch(() => null);
  if (!works || works.length === 0) return list;
  const today = clinicDateString(new Date(), CLINIC_TIME_ZONE);
  return list.map((appointment) => {
    const own = works.filter((work) => work.patientId === appointment.patientId);
    return own.length === 0 ? appointment : { ...appointment, labReadiness: labReadinessFor(own, date, today) };
  });
}

export async function GET(request: Request) {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  if (selected.kind === "canonical") {
    // Canonical identity (M2 slice 15): one day inside the appointment scope; lab
    // readiness with the operational summary.
    try {
      return NextResponse.json(await readCanonicalAppointmentDay(selected.handle, new URL(request.url).searchParams.get("date") ?? ""),
        { headers: { ...NO_STORE, "X-Clinic-Time-Zone": CLINIC_TIME_ZONE } });
    } catch (error) {
      return canonicalWaitingFailure(error, "تعذّر تحميل مواعيد اليوم.");
    }
  }
  const session = await requireSession();
  if (!session) return denied();
  const liveAccess = await resolveLiveStaffAccess(session);
  if (!liveAccess || !liveAccess.effective["appointments.view"] || liveAccess.appointmentScope === "none") {
    return NextResponse.json({ message: "لا تملك صلاحية عرض جدول المواعيد." }, { status: 403 });
  }
  const date = new URL(request.url).searchParams.get("date") ?? "";
  if (!DATE_PATTERN.test(date)) {
    return NextResponse.json({ message: "تاريخ غير صالح." }, { status: 400 });
  }
  try {
    const doctor = studioAppointmentDoctorFilter(liveAccess);
    if (doctor === "none") return appointmentListResponse([]);
    const list = doctor === "all" ? await listAppointmentsByDate(date) : await listAppointmentsByDate(date, doctor);
    const canReadLab = liveAccess.isOwner || liveAccess.effective["lab.orders.view"] || liveAccess.effective["clinical.record.view"];
    return appointmentListResponse(canReadLab ? await withLabReadiness(list, date) : list);
  } catch {
    return NextResponse.json({ message: "تعذّر تحميل مواعيد اليوم." }, { status: 500 });
  }
}

export async function POST(request: Request) {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  if (selected.kind === "canonical") {
    // Canonical identity (M2 slice 16): one admitted appointments.create transaction
    // through the same capacity engine; refusals answer as below.
    let canonicalBody: unknown;
    try { canonicalBody = await readJsonBody(request, JSON_BODY_LIMIT_BYTES); } catch (error) { const bounded = bodyErrorResponse(error); if (bounded) return bounded; return NextResponse.json({ code: "invalid_booking_input", message: "طلب غير صالح." }, { status: 400, headers: NO_STORE }); }
    try {
      const result = await commandCanonicalBooking(selected.handle, parseCanonicalBooking(canonicalBody));
      return NextResponse.json(result.warning ? { ...result.appointment, warning: result.warning } : result.appointment, { status: 201, headers: NO_STORE });
    } catch (error) {
      if (error instanceof CanonicalBookingConflict) return NextResponse.json(error.conflict, { status: 409, headers: NO_STORE });
      if (error instanceof CanonicalAppointmentRefusal && error.engineCode) {
        return NextResponse.json({ code: error.engineCode, message: error.message }, { status: error.status, headers: NO_STORE });
      }
      return canonicalWaitingFailure(error, "تعذّر حجز الموعد. أعد المحاولة.");
    }
  }
  const session = await requireSession();
  if (!session) return denied();
  const liveAccess = await resolveLiveStaffAccess(session);
  if (!liveAccess || !liveAccess.effective["appointments.create"]) {
    return NextResponse.json({ message: "لا تملك صلاحية حجز موعد جديد." }, { status: 403 });
  }
  let body: unknown;
  try { body = await readJsonBody(request, JSON_BODY_LIMIT_BYTES); } catch (error) { const bounded = bodyErrorResponse(error); if (bounded) return bounded; return NextResponse.json({ message: "طلب غير صالح." }, { status: 400 }); }

  const source = (body ?? {}) as Record<string, unknown>;
  const text = (key: string, max: number): string | null => {
    const value = source[key];
    return typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null;
  };
  const integer = (key: string): number | null => {
    const value = Number(source[key]);
    return Number.isInteger(value) && value > 0 ? value : null;
  };

  try {
    if (Number.isInteger(Number(source.patientId)) && Number(source.patientId) > 0 && !await canAccessPatient(session, Number(source.patientId))) {
      return NextResponse.json({ message: "غير مصرّح لك بحجز موعد لهذا المريض." }, { status: 403 });
    }
    /* التجاوز يُقرأ من الصلاحيات الحية في القاعدة لا من الجلسة. */
    const result = await bookAppointment({
      patientId: Number(source.patientId),
      date: typeof source.date === "string" ? source.date : "",
      time: typeof source.time === "string" ? source.time : "",
      durationMinutes: source.durationMinutes == null ? null : Number(source.durationMinutes),
      serviceId: integer("serviceId"),
      appointmentType: text("appointmentType", 60),
      bookingIntent: source.bookingIntent === "ortho_follow_up" ? "ortho_follow_up" : undefined,
      note: text("note", 300),
      doctorId: integer("doctorId"),
      chairNo: source.chairNo == null || source.chairNo === "" ? null : Number(source.chairNo),
      overrideReason: text("overrideReason", 300),
      isNewPatient: source.isNewPatient === true,
      nearbyAppointmentConfirmation: text("nearbyAppointmentConfirmation", 4096),
      returnBookingSource: (source.returnBookingSource ?? null) as never,
      returnBookingFingerprint: text("returnBookingFingerprint", 128),
      returnBookingOrigin: (source.returnBookingOrigin ?? null) as never,
    }, {
      username: session.username, userId: session.userId,
      role: session.role,
      doctorPartyId: liveAccess.clinicianPartyId,
      canOverrideCapacity: liveAccess.effective["appointments.override_capacity"] === true,
      channel: "ui",
    });

    if (!result.ok) {
      return result.status === 409
        ? NextResponse.json(result.conflict, { status: 409 })
        : NextResponse.json({ message: result.message, ...(result.code ? { code: result.code } : {}) }, { status: 400 });
    }
    /* تنبيهٌ لا خطأ: الموعد حُجز، والاستقبال تُخبَر لتتأكّد قبل أن تَعِد المريض. */
    return NextResponse.json(
      result.warning ? { ...result.appointment, warning: result.warning } : result.appointment,
      { status: 201 },
    );
  } catch {
    return NextResponse.json({ message: "تعذّر حجز الموعد. أعد المحاولة." }, { status: 500 });
  }
}

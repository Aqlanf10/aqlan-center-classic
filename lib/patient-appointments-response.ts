import { NextResponse } from "next/server";
import type { SessionPayload } from "./auth";
import { canAccessPatient } from "@/lib/patient-access";
import { CLINIC_TIME_ZONE } from "@/lib/db";
import { clinicDateString } from "@/lib/schedule";
import { readPatientAppointments } from "@/lib/patient-appointments-reader";
import type { LiveStaffAccessSnapshot } from "./staff-access-server";
import { studioAppointmentDoctorFilter } from "./studio-appointment-scope";
import { canRemindPatientRole, patientAppointmentId, readPatientAppointmentsPage, readPatientAppointmentsQuery } from "@/lib/patient-appointments-contract";

const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { "Cache-Control": "private, no-store" } });

/** Called only after the existing patient GET has authenticated and authorized its patient. */
export async function patientAppointmentsResponse(request: Request, session: SessionPayload, rawId: string, access: LiveStaffAccessSnapshot) {
  const patientId = patientAppointmentId(rawId);
  if (patientId === null) return json({ message: "رقم المريض غير صالح." }, 400);
  const params = new URL(request.url).searchParams;
  if (params.getAll("projection").length !== 1 || params.get("projection") !== "appointments") return json({ message: "عرض المواعيد غير صالح." }, 400);
  params.delete("projection");
  const query = readPatientAppointmentsQuery(params, patientId);
  if (!query) return json({ message: "طلب قائمة المواعيد غير صالح." }, 400);
  try {
    // Same patient-file guard; an assistant can read today's patients, never mutate here.
    if (!(await canAccessPatient(session, patientId))) return json({ message: "الملف غير موجود أو لا تملك صلاحية عرضه." }, 404);
    const doctor = studioAppointmentDoctorFilter(access);
    if (doctor === "none") return json({ message: "لا تملك صلاحية عرض المواعيد." }, 403);
    const now = new Date();
    const today = clinicDateString(now, CLINIC_TIME_ZONE);
    const result = doctor === "all"
      ? await readPatientAppointments(patientId, query, today)
      : await readPatientAppointments(patientId, query, today, doctor);
    if (!result) return json({ message: "الملف غير موجود أو لا تملك صلاحية عرضه." }, 404);
    const payload = {
      patientId,
      view: query.view,
      requestCursor: query.requestCursor,
      today: result.today,
      nextCursor: result.nextCursor,
      appointments: session.role === "reception"
        ? result.appointments.map((a) => ({
            id: a.id,
            patientId: a.patientId,
            patientName: a.patientName,
            patientPhone: a.patientPhone,
            scheduledDate: a.scheduledDate,
            scheduledTime: a.scheduledTime,
            durationMinutes: a.durationMinutes,
            status: a.status,
            doctorId: a.doctorId,
            doctorName: a.doctorName,
            reminderSentAt: a.reminderSentAt,
            cancelReason: a.cancelReason,
            note: null,
          }))
        : result.appointments,
      timeZone: CLINIC_TIME_ZONE,
      generatedAt: now.toISOString(),
      canRemind: canRemindPatientRole(session.role),
    };
    if (!readPatientAppointmentsPage(payload, patientId, query.view, query.requestCursor)) throw new Error("Invalid appointment data");
    return json(payload);
  } catch {
    return json({ message: "تعذّر التحقق من مواعيد المريض. أعد المحاولة." }, 500);
  }
}

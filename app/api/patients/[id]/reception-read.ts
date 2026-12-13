import { NextResponse } from "next/server";
import type { SessionPayload } from "@/lib/auth";
import { clinicDateString } from "@/lib/schedule";
import { projectPlannedVisitRebooking } from "@/lib/planned-visit-projection";
import { CLINIC_TIME_ZONE, getPool, listPatientPlannedVisits } from "@/lib/db";
import { canAccessPatient } from "@/lib/patient-access";
import type { LiveStaffAccessSnapshot } from "@/lib/staff-access-server";
import { readReceptionPatientAccount } from "@/lib/reception-patient-account";
import { studioAppointmentDoctorFilter, type AppointmentDoctorFilter } from "@/lib/studio-appointment-scope";
import { patientAppointmentId } from "@/lib/patient-appointments-contract";

interface DeskPatient { id: number; fullName: string; patientNumber: string; phone: string | null }

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "private, no-store" } });
}

async function activeVisit(id: number, today: string, filter: AppointmentDoctorFilter) {
  const doctorClause = filter === "all" ? "" : filter === "none" ? "AND FALSE" :
    `AND v.doctor_id = $4 AND (v.appointment_id IS NULL OR EXISTS (
       SELECT 1 FROM appointments a WHERE a.id = v.appointment_id AND a.doctor_id = $4))`;
  const { rows } = await getPool().query<{ openVisitId: number | null }>(
        `SELECT (SELECT v.id FROM visits v WHERE v.patient_id = p.id AND v.signed_at IS NULL
          ${doctorClause} AND v.status NOT IN ('done', 'cancelled') AND (v.arrived_at AT TIME ZONE $2)::date = $3::date
          ORDER BY v.id DESC LIMIT 1) AS "openVisitId" FROM patients p WHERE p.id = $1`, typeof filter === "number" ? [id, CLINIC_TIME_ZONE, today, filter] : [id, CLINIC_TIME_ZONE, today]);
  return rows[0];
}

export async function receptionRead(
  request: Request,
  session: SessionPayload,
  rawId: string,
  access: LiveStaffAccessSnapshot,
) {
  const params = new URL(request.url).searchParams;
  const mode = params.get("projection");
  const id = patientAppointmentId(rawId);
  if (id === null || params.size !== 1 || (mode !== "reception" && mode !== "reception-money" && mode !== "reception-booking"))
    return json({ message: "طلب غير صالح." }, 400);
  if (session.role !== "reception") return json({ message: "هذه الواجهة للاستقبال." }, 403);
  const missing = () => json({ message: "الملف غير متاح." }, 404);
  try {
    if (!access.isActive || access.patientScope === "none") return missing();
    if (!access.isOwner && access.patientScope === "own" && !(await canAccessPatient(session, id))) return missing();
    const doctor = studioAppointmentDoctorFilter(access);
    const pool = getPool();
    if (mode === "reception") {
      const { rows: [row] } = await pool.query<DeskPatient>(
        'SELECT id, full_name AS "fullName", patient_number AS "patientNumber", phone FROM patients WHERE id = $1', [id]);
      if (!row || row.id !== id) return missing();
      const { fullName, patientNumber, phone } = row;
      return json({ id, fullName, patientNumber, phone });
    }
    if (mode === "reception-booking") {
      const today = clinicDateString(new Date(), CLINIC_TIME_ZONE);
      if (doctor === "none") return json({ message: "لا تملك صلاحية عرض المواعيد." }, 403);
      const patient = await activeVisit(id, today, doctor);
      if (!patient) return missing();
      const visits = patient.openVisitId !== null ? []
        : doctor === "all" ? await listPatientPlannedVisits(id) : await listPatientPlannedVisits(id, doctor);
      const plannedVisits = visits.map(visit => {
        const { id, sequence, title, doctorName, durationMinutes, status, appointmentId, appointmentStatus,
          canRebook, rebookBlockedReason, rebookGeneration, appointmentDate, appointmentTime } = projectPlannedVisitRebooking(visit, session);
        return { id, sequence, title, doctorName, durationMinutes, status, appointmentId, appointmentStatus,
          canRebook, rebookBlockedReason, rebookGeneration, appointmentDate, appointmentTime, note: null, planTitle: null };
      });
      return json({ id, plannedVisits, openVisitId: patient.openVisitId, today, timeZone: CLINIC_TIME_ZONE });
    }
    const allowedMoney = access.isOwner || (access.effective["finance.patient_balance.view"] &&
      (access.patientScope !== "own" || await canAccessPatient(session, id, "canViewPatientPayments")));
    if (!allowedMoney) return json({ message: "الرصيد غير متاح." }, 403);
    const patient = await activeVisit(id, clinicDateString(new Date(), CLINIC_TIME_ZONE), doctor);
    if (!patient) return missing();
    const account = await readReceptionPatientAccount(id);
    return json({ ...account, openVisitId: patient.openVisitId, canCollect: access.isOwner || access.effective["finance.payments.collect"] });
  } catch {
    return json({ message: "تعذّر التحقق من بيانات المريض." }, 500);
  }
}

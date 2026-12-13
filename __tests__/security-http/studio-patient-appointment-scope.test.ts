import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { hashPassword } from "../../lib/auth";
import { httpTestCredential } from "./_credentials";
import { authedGet, harness, loginStaff } from "./_server";

let db: Client;
const label = randomUUID().slice(0, 8);
const appointmentDate = "2090-09-12";
type Actor = { id: number; session: Awaited<ReturnType<typeof loginStaff>> };
let doctor: Actor, reception: Actor, assistant: Actor;
let doctorId: number, otherDoctorId: number, patient: number, otherPatient: number;
let ownAppointment: number, ownPlan: number;

async function createActor(role: "doctor" | "reception" | "assistant", partyId: number | null): Promise<Actor> {
  const username = `scope-${role}-${label}`;
  const password = httpTestCredential(username);
  const { rows: [user] } = await db.query<{ id: number }>(
    "INSERT INTO users(username,display_name,password_hash,role,party_id) VALUES ($1,$1,$2,$3,$4) RETURNING id",
    [username, await hashPassword(password), role, partyId]);
  return { id: user.id, session: await loginStaff(username, password) };
}

async function profile(
  actor: Actor, patients: "none" | "own" | "all", appointments: "none" | "own" | "all",
  grants: Record<string, boolean> = {},
) {
  await db.query(`INSERT INTO staff_access_profiles(user_id, grants_json, patient_scope, appointment_scope)
    VALUES ($1,$2,$3,$4) ON CONFLICT (user_id) DO UPDATE SET grants_json=excluded.grants_json,
    patient_scope=excluded.patient_scope, appointment_scope=excluded.appointment_scope,
    version=staff_access_profiles.version+1`, [actor.id, JSON.stringify({ "appointments.view": true, ...grants }), patients, appointments]);
}

const file = (actor: Actor, patientId: number, projection?: string) =>
  authedGet(`/api/patients/${patientId}${projection ? `?projection=${projection}` : ""}`, actor.session);

beforeAll(async () => {
  const h = await harness();
  db = new Client({ connectionString: h.seeded.dbUrl, ssl: false });
  await db.connect();
  async function addDoctor(name: string) {
    const { rows: [row] } = await db.query<{id: number}>("INSERT INTO parties(name,kind) VALUES ($1,'doctor') RETURNING id", [`طبيب ${name} ${label}`]);
    return row.id;
  }
  doctorId = await addDoctor("نطاق");
  otherDoctorId = await addDoctor("آخر");
  doctor = await createActor("doctor", doctorId);
  reception = await createActor("reception", doctorId);
  assistant = await createActor("assistant", null);
  async function newPatient(name: string, party: number) {
    const { rows: [row] } = await db.query<{ id: number }>("INSERT INTO patients(patient_number,full_name,primary_doctor_id) VALUES($1,$2,$3) RETURNING id",
      [`scope-${name}-${label}`, `مريض ${name} ${label}`, party]);
    return row.id;
  }
  patient = await newPatient("مشترك", doctorId);
  otherPatient = await newPatient("خارجي", otherDoctorId);
  // Foreign and unassigned dates precede the authorized row in the upcoming page.
  await db.query(`INSERT INTO appointments(patient_id,doctor_id,scheduled_date,scheduled_time,duration_minutes,status)
    SELECT $1, CASE WHEN n % 2 = 0 THEN $2::int ELSE NULL END, $3::date, '08:00'::time + n * interval '1 minute', 10, 'booked'
    FROM generate_series(1,35) n`, [patient, otherDoctorId, appointmentDate]);
  const { rows: [appointment] } = await db.query<{ id: number }>(`INSERT INTO appointments(patient_id,doctor_id,scheduled_date,scheduled_time,duration_minutes,status)
    VALUES($1,$2,$3,'11:30',10,'booked') RETURNING id`, [patient, doctorId, appointmentDate]);
  ownAppointment = appointment.id;
  await db.query("INSERT INTO lab_orders(patient_id,lab_name,work_type,due_date,status) VALUES($1,'مختبر وهمي','تاج بروفة',$2::date,'received')", [patient, appointmentDate]);
  const { rows: [plan] } = await db.query<{ id: number }>("INSERT INTO planned_visits(patient_id,doctor_id,sequence,title) VALUES($1,$2,1,'خطة ظاهرة') RETURNING id", [patient, doctorId]);
  ownPlan = plan.id;
  await db.query("INSERT INTO planned_visits(patient_id,doctor_id,sequence,title) VALUES($1,$2,2,'خطة خارج النطاق')", [patient, otherDoctorId]);
  await db.query("INSERT INTO visits(patient_id,patient_name,doctor_id,status) VALUES($1,'اسم اصطناعي',$2,'waiting')", [patient, otherDoctorId]);
}, 180_000);
afterAll(async () => { await db?.end(); });

it("returns only appointments assigned to the actor across the day's schedule, history and clinical file", async () => {
  await profile(doctor, "own", "own");
  const day = await authedGet(`/api/appointments?date=${appointmentDate}`, doctor.session);
  expect(day.status).toBe(200);
  expect(await day.json()).toMatchObject([{ id: ownAppointment, labReadiness: [{ level: "ready" }] }]);
  await profile(doctor, "own", "own", { "lab.orders.view": false, "clinical.record.view": false });
  const withoutLab = await authedGet(`/api/appointments?date=${appointmentDate}`, doctor.session);
  expect(withoutLab.status).toBe(200);
  const rows = await withoutLab.json();
  expect(rows.map((r: {id: number}) => r.id)).toEqual([ownAppointment]);
  expect(rows[0]).not.toHaveProperty("labReadiness");
  await profile(doctor, "own", "own");
  const bounded = await file(doctor, patient, "appointments");
  expect(bounded.status).toBe(200);
  expect(await bounded.json()).toMatchObject({ nextCursor: null, appointments: [{ id: ownAppointment, doctorId }] });
  const full = await file(doctor, patient);
  expect(full.status).toBe(200);
  expect((await full.json()).appointments.map((r: {id:number}) => r.id)).toEqual([ownAppointment]);
  await profile(doctor, "all", "none");
  expect((await file(doctor, patient, "appointments")).status).toBe(403);
  const noAppointments = await file(doctor, patient);
  expect(noAppointments.status).toBe(200);
  expect((await noAppointments.json()).appointments).toEqual([]);
  await profile(doctor, "none", "all");
  expect((await file(doctor, patient, "appointments")).status).toBe(404);
  expect((await file(doctor, patient)).status).toBe(403);
});

it("keeps scoped reception identity, planned bookings and open visit controls on the authorized clinician", async () => {
  await profile(reception, "own", "own");
  expect((await file(reception, patient, "reception")).status).toBe(200);
  for (const projection of ["reception", "reception-booking", "reception-money"]) {
    expect((await file(reception, otherPatient, projection)).status).toBe(404);
  }
  const booking = await file(reception, patient, "reception-booking");
  expect(booking.status).toBe(200);
  expect(await booking.json()).toMatchObject({ id: patient, openVisitId: null, plannedVisits: [{ id: ownPlan, note: null }] });
  await profile(reception, "own", "none");
  expect((await file(reception, patient, "reception-booking")).status).toBe(403);
  const identity = await file(reception, patient, "reception");
  expect(identity.status).toBe(200);
  expect(Object.keys(await identity.json()).sort()).toEqual(["fullName", "id", "patientNumber", "phone"]);
});

it("enforces patient scope on the assistant's same-day file before disclosing any clinical data", async () => {
  // The patient has a visit today. Chairside access by itself gives no appointment grant.
  const allowed = await file(assistant, patient);
  expect(allowed.status).toBe(200);
  const payload = await allowed.json();
  expect(payload.patient.id).toBe(patient);
  expect(payload.visits.length).toBeGreaterThan(0);
  expect(payload.appointments).toEqual([]);
  expect((await file(assistant, patient, "appointments")).status).toBe(403);
  await profile(assistant, "own", "all");
  const granted = await file(assistant, patient, "appointments");
  expect(granted.status).toBe(200);
  expect((await granted.json()).canRemind).toBe(false);
  await profile(assistant, "none", "all");
  expect((await file(assistant, patient)).status).toBe(403);
  const hidden = await file(assistant, patient, "appointments");
  expect(hidden.status).toBe(404);
  expect(await hidden.json()).not.toHaveProperty("appointments");
});

import { createSessionToken, readSessionToken, sessionCredentialVersion, type SessionPayload } from "../../lib/auth";
import { responsibilityAdminFixture } from "./_responsibility-admin-fixture";
let responsibilityFixtureSequence = 0;
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  assertPostgres18VersionNum,
} from "../../scripts/verify-schema-ownership";
import { validatePostgresTestTarget } from "./_safe-target";

/**
 * A referral appointment belongs to the receiving doctor, both when first
 * linked and when rescheduled through the ordinary reception booking writer.
 * Only synthetic fixtures in a new, guarded, loopback PostgreSQL 18 database.
 * The real booking, referral, rescheduling and arrival writers are not mocked.
 */
const database = `aqlan_referral_move_${randomUUID().replace(/-/g, "")}`;
let maintenanceUrl: string;
let created = false;
let db: typeof import("../../lib/db");
let booking: typeof import("../../lib/book-appointment");
let appointmentRoute: typeof import("../../app/api/appointments/[id]/route");
let referringDoctor = 0;
let receivingDoctor = 0;
let otherDoctor = 0;
let sequence = 0;
let receptionSession: SessionPayload | null = null;

const reception = { username: "synthetic-reception", role: "reception" as const, channel: "ui" as const };

// Supply only the request-session boundary. Resource authorization, request
// parsing and every application/SQL writer remain real. This is an ordinary
// authorized reception flow, not an authentication or access-control probe.
vi.mock("../../lib/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/session")>()),
  requireSession: async () => receptionSession,
}));

async function q<T = Record<string, unknown>>(sql: string, parameters: unknown[] = []): Promise<T[]> {
  return (await db.getPool().query(sql, parameters)).rows as T[];
}

beforeAll(async () => {
  // Validate before changing environment or creating/dropping any database.
  const target = validatePostgresTestTarget();
  if (!/^aqlan_referral_move_[a-f0-9]{32}$/.test(database)) throw new Error("Unsafe fixture database name.");
  maintenanceUrl = target.maintenanceUrl.toString();
  const admin = new Client({ connectionString: maintenanceUrl, ssl: false });
  await admin.connect();
  try {
    const { rows: [version] } = await admin.query<{ version: string }>(
      "SELECT current_setting('server_version_num') AS version",
    );
    assertPostgres18VersionNum(version.version);
    await admin.query(`CREATE DATABASE ${database}`);
    created = true;
  } finally {
    await admin.end();
  }
  target.testUrl.pathname = `/${database}`;
  vi.stubEnv("DATABASE_URL", target.testUrl.toString());
  vi.stubEnv("DATABASE_ENVIRONMENT", "test");
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("USE_LOCAL_DB", "false");
  vi.stubEnv("SKIP_SEED", "true");
  db = await import("../../lib/db");
  booking = await import("../../lib/book-appointment");
  appointmentRoute = await import("../../app/api/appointments/[id]/route");
  await db.resetPoolForTesting();
  await db.ensureSchema();
  const unusedPasswordHash = "synthetic-referral-reception-fixture-unused";
  const [staff] = await q<{ id: number }>(
    "INSERT INTO users(username,display_name,password_hash,role,is_active) VALUES($1,'Synthetic referral receptionist',$2,'reception',TRUE) RETURNING id",
    [reception.username, unusedPasswordHash],
  );
  receptionSession = readSessionToken(createSessionToken({
    userId: staff.id, username: reception.username, role: reception.role,
    credentialVersion: sessionCredentialVersion(unusedPasswordHash), expiresAt: Date.now() + 3_600_000,
  }));
  if (!receptionSession) throw new Error("Synthetic reception session verification failed");
  await db.saveSettings({ "clinic.chairs": "4", "clinic.day_start": "08:00", "clinic.day_end": "20:00" });
  db.invalidateSettingsCache();
  const doctor = async (name: string) => (await q<{ id: number }>(
    "INSERT INTO parties (kind, name) VALUES ('doctor', $1) RETURNING id", [name],
  ))[0].id;
  referringDoctor = await doctor("Synthetic referring doctor");
  receivingDoctor = await doctor("Synthetic receiving doctor");
  otherDoctor = await doctor("Synthetic other doctor");
});

afterAll(async () => {
  try {
    await db?.resetPoolForTesting();
  } finally {
    vi.unstubAllEnvs();
    if (created) {
      const admin = new Client({ connectionString: maintenanceUrl, ssl: false });
      await admin.connect();
      try { await admin.query(`DROP DATABASE ${database} WITH (FORCE)`); }
      finally { await admin.end(); }
    }
  }
});

type ReferralAction = "accept" | "schedule" | "complete" | "acknowledge";
function step(referralId: number, action: ReferralAction, appointmentId: number | null = null) {
  return db.transitionInternalReferral({
    id: referralId, action, appointmentId, note: null,
    procedurePerformed: action === "complete" ? "Synthetic completed treatment" : null,
    followupRequired: null, mayReturn: null,
    actor: action === "schedule" ? reception.username : "synthetic-doctor",
    actorRole: action === "schedule" ? "reception" : "doctor",
  });
}

async function book(patientId: number, date: string, time: string, doctorId: number | null) {
  const result = await booking.bookAppointment({ patientId, date, time, doctorId, durationMinutes: 30 }, reception);
  expect(result.ok, "Synthetic appointment should book without an override").toBe(true);
  if (!result.ok) throw new Error(JSON.stringify(result));
  return Number(result.appointment.id);
}

async function fixture(options: { linked?: boolean; today?: boolean; time?: string } = {}) {
  const seq = ++sequence;
  const [patient] = await q<{ id: number }>(
    "INSERT INTO patients (patient_number, full_name, primary_doctor_id) VALUES ($1, $2, $3) RETURNING id",
    [`SYN-REF-MOVE-${seq}`, `Synthetic referral patient ${seq}`, referringDoctor],
  );
  const [dates] = await q<{ date: string; next_date: string }>(
    `SELECT ((NOW() AT TIME ZONE $1)::date + $2::int)::text AS date,
            ((NOW() AT TIME ZONE $1)::date + $2::int + 1)::text AS next_date`,
    [db.CLINIC_TIME_ZONE, options.today ? 0 : seq * 3],
  );
  const clinicalCase = await db.createClinicalCase({
    patientId: patient.id, specialty: "endodontics", title: "Synthetic referral case",
    site: "21", problem: null, responsiblePartyId: receivingDoctor, orthoCaseId: null,
    actor: "synthetic-referrer",
  });
  if (!clinicalCase.ok) throw new Error(clinicalCase.reason);
  const referral = await db.createInternalReferral({
    patientId: patient.id, doctorPartyId: referringDoctor, toPartyId: receivingDoctor,
    toSpecialty: "endodontics", reason: "Synthetic referral treatment", teeth: "21", urgency: "routine",
    caseId: clinicalCase.case.id!, blocksCaseId: null, planItemId: null, requestedServiceId: null,
    actor: "synthetic-referrer", actorRole: "doctor",
  });
  if (!referral.ok) throw new Error(referral.reason);
  expect(await step(referral.referral.id, "accept")).toMatchObject({ ok: true });
  const time = options.time ?? "09:00";
  const appointmentId = await book(patient.id, dates.date, time, receivingDoctor);
  if (options.linked !== false) {
    expect(await step(referral.referral.id, "schedule", appointmentId)).toMatchObject({ ok: true });
  }
  return {
    patientId: patient.id, appointmentId, referralId: referral.referral.id,
    caseId: clinicalCase.case.id!, date: dates.date, nextDate: dates.next_date, time,
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

type TransferIntent = Pick<import("../../lib/book-appointment").RescheduleInput,
  "transferToCurrentResponsibleDoctor" | "returnBookingSource" | "returnBookingFingerprint">;

/** Administrative responsibility changes and appointment transfers are separate
 * commands. Use the real settings boundary; never rewrite historical doctors. */
async function transferIntent(f: Fixture): Promise<TransferIntent> {
  const { patientResponsibilitySettings } = await import("../../lib/patient-responsibility-settings");
  const { readReturnBookingContext } = await import("../../lib/return-booking-context");
  const admin = await responsibilityAdminFixture(`referral-transfer-admin-${++responsibilityFixtureSequence}`);
  const target = { patientId: f.patientId, kind: "clinical" as const, sourceId: f.caseId };
  const before = await patientResponsibilitySettings(target, admin);
  await patientResponsibilitySettings(target, admin, { expectedSourceFingerprint: before.sourceFingerprint,
    doctorId: otherDoctor, reason: "Synthetic administrative care handover" });
  const source = { kind: "clinical_case" as const, id: f.caseId };
  const preview = await readReturnBookingContext(db.getPool(), f.patientId, source);
  if (!preview.ok) throw new Error(preview.message);
  return { transferToCurrentResponsibleDoctor: true, returnBookingSource: source, returnBookingFingerprint: preview.fingerprint };
}

/** Null-doctor legacy mutations are no longer public booking commands. Keep
 * testing the SQL referral invariant below that policy boundary, on the real
 * transaction/day/move writer, without weakening the public refusal. */
async function legacyMove(f: Fixture, doctorId: number | null): Promise<import("../../lib/book-appointment").RescheduleResult> {
  const result = await db.writeAppointmentAcrossDays({
    fromDate: f.date, toDate: f.nextDate, judge: () => ({ ok: true as const }),
    commit: client => db.moveAppointmentOnClient(client, {
      id: f.appointmentId, fromDate: f.date, fromTime: f.time, toDate: f.nextDate, toTime: "11:00",
      durationMinutes: 30, serviceId: null, appointmentType: null,
      bufferBeforeMinutes: 0, bufferAfterMinutes: 0, occupiesChair: true, chairNo: null, doctorId,
    }),
  });
  if (!result.ok || !result.value) return { ok: false, status: 409, message: "Synthetic lower-level referral refusal" };
  return { ok: true, appointment: result.value, overridden: false, warning: null,
    verdict: { state: "AVAILABLE", occupiedChairs: 0, chairs: 4, dayPercent: 0, outsideHours: false, message: "Synthetic", reasons: [] } };
}

async function explicitMove(f: Fixture, transfer: TransferIntent, date = f.nextDate, time = "11:00") {
  const input = { appointmentId: f.appointmentId, date, time, doctorId: otherDoctor,
    reason: "Synthetic explicit responsible-doctor transfer", ...transfer };
  const result = await booking.rescheduleAppointment(input, reception);
  if (!result.ok && result.conflict?.kind === "nearby_patient_appointments") {
    return booking.rescheduleAppointment({ ...input, nearbyAppointmentConfirmation: result.conflict.confirmationToken }, reception);
  }
  return result;
}

async function patchReschedule(f: Fixture, doctor: "omitted" | "unchanged" | "other" | "none", transfer: TransferIntent = {}) {
  return appointmentRoute.PATCH(new Request(`http://localhost/api/appointments/${f.appointmentId}`, {
    method: "PATCH", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      action: "reschedule", date: f.nextDate, time: "11:00", reason: "Synthetic reception request", ...transfer,
      ...(doctor === "omitted" ? {} : { doctorId: doctor === "unchanged" ? receivingDoctor : doctor === "other" ? otherDoctor : null }),
    }),
  }), { params: Promise.resolve({ id: String(f.appointmentId) }) });
}

async function snapshot(f: Fixture) {
  return {
    appointment: (await q<{ row: Record<string, unknown> }>(
      "SELECT to_jsonb(a) AS row FROM appointments a WHERE id = $1", [f.appointmentId],
    ))[0],
    referral: (await q("SELECT to_jsonb(r) AS row FROM patient_referrals r WHERE id = $1", [f.referralId]))[0],
    visits: await q("SELECT to_jsonb(v) AS row FROM visits v WHERE patient_id = $1 ORDER BY id", [f.patientId]),
    audit: await q(
      `SELECT to_jsonb(a) AS row FROM audit_log a
       WHERE (entity = 'appointment' AND entity_id = $1) OR (entity = 'patient' AND entity_id = $2)
       ORDER BY id`, [String(f.appointmentId), String(f.patientId)],
    ),
  };
}

/** Observe an actual PostgreSQL wait edge, rather than guessing that an
 * application request has reached its lock after an arbitrary sleep. The small
 * polling interval only yields between catalog observations; it is not proof. */
async function waitForBlockedWriter(blockerPid: number, queryFragment: string): Promise<number> {
  const deadline = Date.now() + 10_000;
  let observed: { pid: number; query: string; blockers: number[] }[] = [];
  do {
    observed = await q<{ pid: number; query: string; blockers: number[] }>(
      `SELECT pid, query, pg_blocking_pids(pid) AS blockers FROM pg_stat_activity
       WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'`,
    );
    const matching = observed.filter((row) => row.blockers.includes(blockerPid) && row.query.includes(queryFragment));
    if (matching.length === 1) return matching[0].pid;
    if (matching.length > 1) throw new Error("Ambiguous PostgreSQL writer wait edge.");
    await new Promise((resolve) => setTimeout(resolve, 10));
  } while (Date.now() < deadline);
  throw new Error(`Expected writer blocked by PID ${blockerPid}: ${queryFragment}; observed ${JSON.stringify(observed)}`);
}

async function concurrentLinkAndMove(f: Fixture, doctorId: number | null, first: "link" | "move") {
  const transfer = doctorId === otherDoctor ? await transferIntent(f) : {};
  if (doctorId === null) expect(await booking.rescheduleAppointment({ appointmentId: f.appointmentId,
    date: f.nextDate, time: "11:00", doctorId: null, reason: "Synthetic forbidden public clearing" }, reception)).toMatchObject({ ok: false, status: 400, code: "return_booking_context_required" });
  const gate = new Client({ connectionString: process.env.DATABASE_URL, ssl: false });
  let linking: ReturnType<typeof step> | undefined;
  let moving: ReturnType<typeof booking.rescheduleAppointment> | undefined;
  const startLink = () => {
    linking = step(f.referralId, "schedule", f.appointmentId);
    void linking.catch(() => {}); // Both outcomes are awaited after releasing the gate.
  };
  const startMove = () => {
    moving = doctorId === null ? legacyMove(f, null) : booking.rescheduleAppointment({
      appointmentId: f.appointmentId, date: f.nextDate, time: "11:00", doctorId,
      reason: "Synthetic concurrent doctor reassignment", ...transfer,
    }, reception);
    void moving.catch(() => {});
  };
  await gate.connect();
  try {
    await gate.query("BEGIN");
    const { rows: [backend] } = await gate.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    if (first === "link") {
      // The real scheduling writer locks appointments first, then this referral.
      // Holding only the referral therefore parks it AFTER its appointment lock.
      await gate.query("SELECT id FROM patient_referrals WHERE id = $1 FOR UPDATE", [f.referralId]);
      startLink();
      const linkerPid = await waitForBlockedWriter(backend.pid, "FROM patient_referrals WHERE id = $1 FOR UPDATE");
      startMove();
      // Plain initial reads see the still-unlinked appointment. The move's
      // appointment lock must wait behind the linker before linking may commit.
      await waitForBlockedWriter(linkerPid, "appointments");
    } else {
      await gate.query("SELECT id FROM appointments WHERE id = $1 FOR UPDATE", [f.appointmentId]);
      startMove();
      const moverPid = await waitForBlockedWriter(backend.pid, "appointments");
      startLink();
      // PostgreSQL reports the queued move as a blocker of the later link. This
      // proves queue order before the coordinator releases the appointment.
      await waitForBlockedWriter(moverPid, "SELECT id FROM appointments WHERE id = $1 OR referral_id = $2");
    }
    expect(await q("SELECT doctor_id, referral_id FROM appointments WHERE id = $1", [f.appointmentId]))
      .toEqual([{ doctor_id: receivingDoctor, referral_id: null }]);
  } finally {
    // The coordinator never writes fixture data and never requests the other
    // row lock. Always release it before draining either application operation.
    try { await gate.query("ROLLBACK"); }
    finally {
      try { await gate.end(); }
      finally { await Promise.allSettled([linking, moving]); }
    }
  }
  if (!linking || !moving) throw new Error("Both application writers must have started.");
  return Promise.all([linking, moving]);
}

describe("internal-referral rescheduling consistency", () => {
  it.each(["other", "none"] as const)("initial linking already rejects a %s receiving doctor", async (doctor) => {
    const f = await fixture({ linked: false });
    const unlinked = await book(f.patientId, f.nextDate, "11:00", doctor === "other" ? otherDoctor : null);
    expect(await step(f.referralId, "schedule", unlinked)).toEqual({ ok: false, reason: "bad_appointment" });
    expect(await db.getReferral(f.referralId)).toMatchObject({ workflowState: "accepted", appointmentId: null });
    expect(await q("SELECT referral_id FROM appointments WHERE id = $1", [unlinked])).toEqual([{ referral_id: null }]);
  });

  it.each(["omitted", "unchanged"] as const)("time changes with the doctor %s preserve the referral", async (doctor) => {
    const f = await fixture();
    const before = await snapshot(f);
    const result = await booking.rescheduleAppointment({
      appointmentId: f.appointmentId, date: f.nextDate, time: "11:00", reason: "Synthetic patient request",
      ...(doctor === "unchanged" ? { doctorId: receivingDoctor } : {}),
    }, reception);
    expect(result).toMatchObject({ ok: true, appointment: { doctorId: receivingDoctor, scheduledDate: f.nextDate } });
    expect(await q("SELECT doctor_id, referral_id FROM appointments WHERE id = $1", [f.appointmentId]))
      .toEqual([{ doctor_id: receivingDoctor, referral_id: f.referralId }]);
    expect((await snapshot(f)).referral).toEqual(before.referral);
    expect(await db.getReferral(f.referralId)).toMatchObject({ workflowState: "scheduled", appointmentId: f.appointmentId });
  });

  it.each(["other", "none"] as const)("unlinked %s changes require verified transfer or lower-level legacy compatibility", async (doctor) => {
    const f = await fixture({ linked: false });
    const doctorId = doctor === "other" ? otherDoctor : null;
    expect(await booking.rescheduleAppointment({
      appointmentId: f.appointmentId, date: f.nextDate, time: "11:00", doctorId, reason: "Synthetic unverified reassignment",
    }, reception)).toMatchObject({ ok: false, status: 400, code: "return_booking_context_required" });
    const moved = doctor === "other" ? await explicitMove(f, await transferIntent(f)) : await legacyMove(f, null);
    expect(moved).toMatchObject({ ok: true, appointment: { doctorId } });
    expect(await q("SELECT referral_id FROM appointments WHERE id = $1", [f.appointmentId])).toEqual([{ referral_id: null }]);
  });

  it.each(["other", "none"] as const)("rejects linked appointment reassignment to %s and preserves every row", async (doctor) => {
    const f = await fixture();
    expect(await db.markReminderSent(f.appointmentId)).toBe(true);
    const transfer = doctor === "other" ? await transferIntent(f) : {};
    const before = await snapshot(f);
    const result = await booking.rescheduleAppointment({
      appointmentId: f.appointmentId, date: f.nextDate, time: "11:00",
      doctorId: doctor === "other" ? otherDoctor : null, reason: "Synthetic reassignment", ...transfer,
    }, reception);
    expect.soft(result, "The same receiver rule used at initial linking must hold during rescheduling")
      .toMatchObject({ ok: false, status: doctor === "other" ? 409 : 400 });
    expect(await snapshot(f), "Refusal must preserve appointment, referral, visits and audit rows").toEqual(before);
  });

  it.each(["omitted", "unchanged"] as const)("ordinary reception PATCH accepts a time change with doctor %s", async (doctor) => {
    const f = await fixture();
    const response = await patchReschedule(f, doctor);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, appointment: { doctorId: receivingDoctor } });
    expect(await q("SELECT referral_id FROM appointments WHERE id = $1", [f.appointmentId])).toEqual([{ referral_id: f.referralId }]);
  });

  it.each(["other", "none"] as const)("ordinary reception PATCH rejects linked doctor reassignment to %s atomically", async (doctor) => {
    const f = await fixture();
    expect(await db.markReminderSent(f.appointmentId)).toBe(true);
    const transfer = doctor === "other" ? await transferIntent(f) : {};
    const before = await snapshot(f);
    const response = await patchReschedule(f, doctor, transfer);
    expect.soft(response.status).toBe(doctor === "other" ? 409 : 400);
    expect(await snapshot(f)).toEqual(before);
  });

  it.each(["other", "none"] as const)("the transactional move writer rejects a linked doctor change to %s", async (doctor) => {
    const f = await fixture();
    const before = await snapshot(f);
    const result = await db.writeAppointmentAcrossDays({
      fromDate: f.date, toDate: f.nextDate, judge: () => ({ ok: true as const }),
      commit: (client) => db.moveAppointmentOnClient(client, {
        id: f.appointmentId, fromDate: f.date, fromTime: f.time, toDate: f.nextDate, toTime: "11:00",
        durationMinutes: 30, serviceId: null, appointmentType: null,
        bufferBeforeMinutes: 0, bufferAfterMinutes: 0, occupiesChair: true, chairNo: null,
        doctorId: doctor === "other" ? otherDoctor : null,
      }),
    });
    expect.soft(result).toEqual({ ok: true, value: null });
    expect(await snapshot(f)).toEqual(before);
  });

  it("arrival after a refused doctor change retains the receiving doctor and the referral case", async () => {
    const f = await fixture({ today: true, time: "09:00" });
    const transfer = await transferIntent(f);
    const result = await booking.rescheduleAppointment({
      appointmentId: f.appointmentId, date: f.date, time: "10:00",
      doctorId: otherDoctor, reason: "Synthetic reassignment before arrival", ...transfer,
    }, reception);
    expect.soft(result).toMatchObject({ ok: false, status: 409 });
    expect(await db.arriveAppointment(f.appointmentId, { actor: reception.username, actorRole: reception.role })).toBe(true);
    expect(await db.getReferral(f.referralId)).toMatchObject({ workflowState: "arrived" });
    expect(await q("SELECT doctor_id, case_id FROM visits WHERE appointment_id = $1", [f.appointmentId]))
      .toEqual([{ doctor_id: receivingDoctor, case_id: f.caseId }]);
  });

  it("a legitimate time-only move still arrives in the receiving doctor's case", async () => {
    const f = await fixture({ today: true, time: "13:00" });
    expect(await booking.rescheduleAppointment({
      appointmentId: f.appointmentId, date: f.date, time: "14:00", reason: "Synthetic later arrival",
    }, reception)).toMatchObject({ ok: true });
    expect(await db.arriveAppointment(f.appointmentId, { actor: reception.username, actorRole: reception.role })).toBe(true);
    expect(await q("SELECT doctor_id, case_id FROM visits WHERE appointment_id = $1", [f.appointmentId]))
      .toEqual([{ doctor_id: receivingDoctor, case_id: f.caseId }]);
  });

  it("rebooking releases the old appointment for ordinary doctor reassignment", async () => {
    const f = await fixture();
    const replacement = await book(f.patientId, f.nextDate, "11:00", receivingDoctor);
    expect(await step(f.referralId, "schedule", replacement)).toMatchObject({ ok: true });
    expect(await explicitMove(f, await transferIntent(f), f.date, "12:00")).toMatchObject({ ok: true });
    expect(await q("SELECT referral_id FROM appointments WHERE id = $1", [f.appointmentId])).toEqual([{ referral_id: null }]);
    expect(await db.getReferral(f.referralId)).toMatchObject({ workflowState: "scheduled", appointmentId: replacement });
  });

  it("a valid move preserves no-show, rebooking, completion and acknowledgement", async () => {
    const f = await fixture();
    expect(await booking.rescheduleAppointment({
      appointmentId: f.appointmentId, date: f.date, time: "11:00", reason: "Synthetic time change",
    }, reception)).toMatchObject({ ok: true });
    // The real move above is future-dated. Advance this synthetic fixture to
    // its missed-appointment phase without weakening the production time guard.
    await q(`UPDATE appointments SET scheduled_date = (NOW() AT TIME ZONE $2)::date - 1 WHERE id = $1`,
      [f.appointmentId, db.CLINIC_TIME_ZONE]);
    expect(await db.closeBookedAppointment(f.appointmentId, "no_show", {
      actor: reception.username, actorRole: reception.role,
    })).toBe(true);
    expect(await db.getReferral(f.referralId)).toMatchObject({ workflowState: "accepted", missedAppointment: "no_show" });
    const replacement = await book(f.patientId, f.nextDate, "12:00", receivingDoctor);
    expect(await step(f.referralId, "schedule", replacement)).toMatchObject({ ok: true });
    expect(await step(f.referralId, "complete")).toMatchObject({ ok: true, referral: { workflowState: "completed" } });
    expect(await step(f.referralId, "acknowledge")).toMatchObject({ ok: true, referral: { workflowState: "returned_to_referrer" } });
  });

  describe.each(["link", "move"] as const)("concurrent serialization with %s first", (first) => {
    it.each(["other", "none"] as const)("never persists an internal referral with a %s doctor", async (doctor) => {
      const f = await fixture({ linked: false });
      const doctorId = doctor === "other" ? otherDoctor : null;
      const [linked, moved] = await concurrentLinkAndMove(f, doctorId, first);
      const [persisted] = await q<{ doctor_id: number | null; referral_id: number | null; to_party_id: number | null }>(
        `SELECT a.doctor_id, a.referral_id, r.to_party_id FROM appointments a
         LEFT JOIN patient_referrals r ON r.id = a.referral_id WHERE a.id = $1`, [f.appointmentId],
      );
      expect.soft(persisted.referral_id === null || persisted.doctor_id === persisted.to_party_id,
        "The committed appointment/referral pair must obey the receiving-doctor invariant").toBe(true);
      if (first === "link") {
        expect(linked).toMatchObject({ ok: true });
        expect.soft(moved).toMatchObject({ ok: false, status: 409 });
        expect(persisted).toEqual({ doctor_id: receivingDoctor, referral_id: f.referralId, to_party_id: receivingDoctor });
      } else {
        expect(moved).toMatchObject({ ok: true });
        expect(linked).toEqual({ ok: false, reason: "bad_appointment" });
        expect(persisted).toEqual({ doctor_id: doctorId, referral_id: null, to_party_id: null });
        expect(await db.getReferral(f.referralId)).toMatchObject({ workflowState: "accepted", appointmentId: null });
      }
    });
  });

  it.each(["other", "none"] as const)("sees a newly committed referral after waiting before a %s doctor move", async (doctor) => {
    const f = await fixture({ linked: false });
    await q("UPDATE appointments SET reminder_sent_at = NOW(), patient_confirmed_at = NOW() WHERE id = $1", [f.appointmentId]);
    const transfer = doctor === "other" ? await transferIntent(f) : {};
    if (doctor === "none") expect(await booking.rescheduleAppointment({ appointmentId: f.appointmentId,
      date: f.nextDate, time: "11:00", doctorId: null, reason: "Synthetic public null refusal" }, reception)).toMatchObject({ ok: false, status: 400, code: "return_booking_context_required" });
    const before = await snapshot(f);
    const gate = new Client({ connectionString: process.env.DATABASE_URL, ssl: false });
    let moving: ReturnType<typeof booking.rescheduleAppointment> | undefined;
    let newReferralId: number | undefined;
    await gate.connect();
    try {
      await gate.query("BEGIN");
      const { rows: [backend] } = await gate.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      await gate.query("SELECT id FROM appointments WHERE id = $1 FOR UPDATE", [f.appointmentId]);
      moving = doctor === "none" ? legacyMove(f, null) : booking.rescheduleAppointment({
        appointmentId: f.appointmentId, date: f.nextDate, time: "11:00", doctorId: otherDoctor,
        reason: "Synthetic fresh-snapshot reassignment", ...transfer,
      }, reception);
      void moving.catch(() => {});
      await waitForBlockedWriter(backend.pid, "appointments");

      // SQL serialization contract: this synthetic fixture writer creates and
      // links a referral only after the real mover's lock wait is observed.
      // There is no combined create/link application API being simulated here.
      // This prevents a single-statement/CTE implementation from relying on a
      // pre-wait snapshot, even if it avoids flattening NOT EXISTS to an anti join.
      const { rows: [created] } = await gate.query<{ id: number }>(
        `INSERT INTO patient_referrals
           (patient_id, to_name, to_specialty, reason, teeth, urgency, doctor_party_id,
            doctor_name, created_by, kind, to_party_id, workflow_state, case_id,
            blocks_case_id, plan_item_id, return_to_party_id, requested_service_id)
         SELECT patient_id, to_name, to_specialty, reason, teeth, urgency, doctor_party_id,
                doctor_name, created_by, kind, to_party_id, 'scheduled', case_id,
                blocks_case_id, plan_item_id, return_to_party_id, requested_service_id
         FROM patient_referrals WHERE id = $1 RETURNING id`, [f.referralId],
      );
      newReferralId = created.id;
      await gate.query("UPDATE appointments SET referral_id = $2 WHERE id = $1", [f.appointmentId, newReferralId]);
      await gate.query("COMMIT");
    } finally {
      try { await gate.query("ROLLBACK"); }
      finally {
        try { await gate.end(); }
        finally { await Promise.allSettled([moving]); }
      }
    }
    if (!moving || newReferralId === undefined) throw new Error("The concurrent fixture must commit a new referral.");
    expect.soft(await moving).toMatchObject({ ok: false, status: 409 });
    expect(await snapshot(f), "Only the fixture's referral link may change; the refused move must preserve every row").toEqual({
      ...before,
      appointment: { row: { ...before.appointment.row, referral_id: newReferralId } },
    });
    expect(await db.getReferral(newReferralId)).toMatchObject({
      kind: "internal", toPartyId: receivingDoctor, workflowState: "scheduled", appointmentId: f.appointmentId,
    });
  });
});

describe("referral move backward-compatibility controls", () => {
  it.each(["other", "none"] as const)("external-referral %s compatibility cannot bypass the public transfer policy", async (doctor) => {
    const f = await fixture({ linked: false });
    const external = await db.createReferral({
      patientId: f.patientId, doctorPartyId: referringDoctor, actor: "synthetic-referrer",
      toName: "Synthetic outside specialist", toSpecialty: "other", reason: "Synthetic external referral",
      teeth: null, urgency: "routine",
    });
    if (!external) throw new Error("Expected synthetic external referral");
    // This is deliberately a legacy-data compatibility fixture. The internal
    // scheduling API does not create external links, but the FK permits them.
    await q("UPDATE appointments SET referral_id = $2 WHERE id = $1", [f.appointmentId, external.id]);
    const doctorId = doctor === "other" ? otherDoctor : null;
    expect(await booking.rescheduleAppointment({
      appointmentId: f.appointmentId, date: f.nextDate, time: "11:00", doctorId,
      reason: "Synthetic unverified external appointment reassignment",
    }, reception)).toMatchObject({ ok: false, status: 400, code: "return_booking_context_required" });
    const moved = doctor === "other" ? await explicitMove(f, await transferIntent(f)) : await legacyMove(f, null);
    expect(moved).toMatchObject({ ok: true, appointment: { doctorId } });
    expect(await q("SELECT referral_id FROM appointments WHERE id = $1", [f.appointmentId]))
      .toEqual([{ referral_id: external.id }]);
    expect(await db.getReferral(external.id)).toMatchObject({ kind: "external", workflowState: null });
  });

  it("a same-doctor move waiting behind linking succeeds with context, reminder reset and one audit", async () => {
    const f = await fixture({ linked: false });
    await q("UPDATE appointments SET reminder_sent_at = NOW(), patient_confirmed_at = NOW() WHERE id = $1", [f.appointmentId]);
    const [linked, moved] = await concurrentLinkAndMove(f, receivingDoctor, "link");
    expect(linked).toMatchObject({ ok: true });
    expect(moved).toMatchObject({ ok: true, appointment: { doctorId: receivingDoctor, scheduledDate: f.nextDate } });
    expect(await q("SELECT doctor_id, referral_id, reminder_sent_at, patient_confirmed_at FROM appointments WHERE id = $1", [f.appointmentId]))
      .toEqual([{ doctor_id: receivingDoctor, referral_id: f.referralId, reminder_sent_at: null, patient_confirmed_at: null }]);
    expect(await db.getReferral(f.referralId)).toMatchObject({ workflowState: "scheduled", appointmentId: f.appointmentId, caseId: f.caseId });
    expect(await q("SELECT action FROM audit_log WHERE entity = 'appointment' AND entity_id = $1 AND action = 'appointment.reschedule'", [String(f.appointmentId)]))
      .toEqual([{ action: "appointment.reschedule" }]);
    expect(await q("SELECT id FROM visits WHERE patient_id = $1", [f.patientId])).toEqual([]);
  });

  it("a move waiting behind actual arrival preserves arrived status, referral case and arrival audit", async () => {
    const f = await fixture({ today: true, time: "17:00" });
    const gate = new Client({ connectionString: process.env.DATABASE_URL, ssl: false });
    let arriving: ReturnType<typeof db.arriveAppointment> | undefined;
    let moving: ReturnType<typeof booking.rescheduleAppointment> | undefined;
    await gate.connect();
    try {
      await gate.query("BEGIN");
      const { rows: [backend] } = await gate.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      await gate.query("SELECT id FROM patient_referrals WHERE id = $1 FOR UPDATE", [f.referralId]);
      arriving = db.arriveAppointment(f.appointmentId, { actor: reception.username, actorRole: reception.role });
      void arriving.catch(() => {});
      const arrivalPid = await waitForBlockedWriter(backend.pid, "FROM patient_referrals");
      moving = booking.rescheduleAppointment({
        appointmentId: f.appointmentId, date: f.nextDate, time: "11:00",
        reason: "Synthetic stale reception move during arrival",
      }, reception);
      void moving.catch(() => {});
      await waitForBlockedWriter(arrivalPid, "appointments");
      expect(await q("SELECT status FROM appointments WHERE id = $1", [f.appointmentId])).toEqual([{ status: "booked" }]);
    } finally {
      try { await gate.query("ROLLBACK"); }
      finally {
        try { await gate.end(); }
        finally { await Promise.allSettled([arriving, moving]); }
      }
    }
    if (!arriving || !moving) throw new Error("Both application writers must have started");
    expect(await arriving).toBe(true);
    expect(await moving).toMatchObject({ ok: false, status: 409 });
    expect(await q("SELECT status, scheduled_date::text, scheduled_time::text, doctor_id, referral_id FROM appointments WHERE id = $1", [f.appointmentId]))
      .toEqual([{ status: "arrived", scheduled_date: f.date, scheduled_time: "17:00:00", doctor_id: receivingDoctor, referral_id: f.referralId }]);
    expect(await db.getReferral(f.referralId)).toMatchObject({ workflowState: "arrived" });
    expect(await q("SELECT doctor_id, case_id FROM visits WHERE appointment_id = $1", [f.appointmentId]))
      .toEqual([{ doctor_id: receivingDoctor, case_id: f.caseId }]);
    expect(await q("SELECT action FROM audit_log WHERE entity = 'appointment' AND entity_id = $1 AND action = 'appointment.reschedule'", [String(f.appointmentId)]))
      .toEqual([]);
    expect(await q("SELECT action FROM audit_log WHERE entity = 'patient' AND entity_id = $1 AND action = 'referral.arrive'", [String(f.patientId)]))
      .toEqual([{ action: "referral.arrive" }]);
  });
});

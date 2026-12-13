/** PG18 integration tests for Lab Operations, Chain of Custody, Drawer Audits,
 * Read-Only Canonical Snapshot compatibility, Appointment Uniqueness, and Owner Exceptions.
 * Synthetic data only. */
vi.mock("server-only", () => ({}));
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertRealPostgresUrl, stubPostgresEnv } from "./_setup";
import { openCanonicalInventoryDatabase, type CanonicalInventoryDatabase } from "./_canonical-inventory-fixture";

assertRealPostgresUrl();
stubPostgresEnv();
vi.stubEnv("SESSION_SECRET", "synthetic-lab-custody-pg18-2026-xyz");

const db = await import("../../lib/db");
const custody = await import("../../lib/lab-operations-custody");

const ACCOUNTS = {
  owner: { username: "SYN-LCO-OWNER", role: "admin" },
  coordinator: {
    username: "SYN-LCO-COORD",
    role: "reception",
    patientScope: "all",
    appointmentScope: "all",
    grants: { "clinical.lab.view": true, "clinical.lab.order": true, "appointments.create": true },
  },
  nurse: {
    username: "SYN-LCO-NURSE",
    role: "assistant",
    patientScope: "all",
    grants: { "clinical.lab.view": true, "clinical.lab.order": true },
  },
  doctor: {
    username: "SYN-LCO-DOC",
    role: "doctor",
    doctor: true,
    patientScope: "own",
    grants: { "clinical.lab.view": true, "clinical.lab.order": true, "clinical.visits.document": true },
  },
  cashier: {
    username: "SYN-LCO-CASH",
    role: "cashier",
    patientScope: "all",
    grants: {},
  },
} as const;

type Key = keyof typeof ACCOUNTS;
let fx: CanonicalInventoryDatabase<Key>;
const q = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => (await fx.pool.query(sql, args)).rows as T[];

async function withTx<T>(fn: (client: import("../../lib/db").DbClient) => Promise<T>): Promise<T> {
  const client = await fx.pool.connect();
  try {
    await client.query("BEGIN");
    const res = await fn(client);
    await client.query("COMMIT");
    return res;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

const ctx = { patientId: 0, labPartyId: 0, orderId: 0 };

beforeAll(async () => {
  fx = await openCanonicalInventoryDatabase(db, ACCOUNTS, "owner");
  ctx.patientId = (
    await q<{ id: number }>(
      `INSERT INTO patients (patient_number, full_name, phone, primary_doctor_id)
       VALUES ('SYN-PG18-LCO-1', 'مريض PG18 اصطناعي', '0500001801', $1)
       RETURNING id`,
      [fx.parties.doctor!],
    )
  )[0].id;
  ctx.labPartyId = (
    await q<{ id: number }>(
      `INSERT INTO parties (name, kind, currency, delivery_days)
       VALUES ('مختبر PG18 الاصطناعي', 'lab', 'YER', 5)
       RETURNING id`,
    )
  )[0].id;

  const createdId = await withTx((client) => db.createLabOrderOn(client, {
    patientId: ctx.patientId,
    partyId: ctx.labPartyId,
    doctorId: fx.parties.doctor!,
    labName: "مختبر PG18 الاصطناعي",
    labPhone: null,
    workType: "تاج إيماكس",
    details: null,
    note: null,
    sentDate: "2031-07-01",
    dueDate: "2031-07-06",
    priority: "urgent",
    requiresTryIn: true,
    costMinor: 35000,
    costCurrency: "YER",
    baseCurrency: "YER",
    exchangeRate: 1,
    createdBy: ACCOUNTS.doctor.username,
  }));
  ctx.orderId = createdId!;
}, 180_000);

afterAll(async () => {
  await fx?.close();
});

function actor(key: Key): import("../../lib/lab-operations-custody").LabCustodyActor {
  return {
    userId: fx.ids[key],
    username: ACCOUNTS[key].username,
    displayName: ACCOUNTS[key].username,
    role: ACCOUNTS[key].role,
    isOwner: key === "owner",
    mayCloseClinical: key === "owner" || key === "doctor",
    mayBookAppointment: key === "owner" || key === "coordinator",
    mayResolveOwnerExceptions: key === "owner",
  };
}

describe("Lab Operations Custody on Real PG18", () => {
  it("enforces append-only triggers on lab_custody_handoffs and idempotent concurrent handoffs/bookings", async () => {
    const nurseActor = actor("nurse");
    const coordActor = actor("coordinator");
    const docActor = actor("doctor");

    const idemHandoff = `pg18-h-${randomUUID()}`;
    const [a, b] = await Promise.all([
      withTx((client) => custody.recordLabCustodyHandoffOn(client, {
        orderId: ctx.orderId,
        stageCode: "clinic_dispatch",
        proofKind: "clinic_user_ack",
        idempotencyKey: idemHandoff,
      }, nurseActor)),
      withTx((client) => custody.recordLabCustodyHandoffOn(client, {
        orderId: ctx.orderId,
        stageCode: "clinic_dispatch",
        proofKind: "clinic_user_ack",
        idempotencyKey: idemHandoff,
      }, nurseActor)),
    ]);
    expect([a.replayed, b.replayed].filter(Boolean)).toHaveLength(1);

    const handoffId = a.detail.handoffs[0].id;
    await expect(q(`UPDATE lab_custody_handoffs SET notes = 'tamper' WHERE id = $1`, [handoffId])).rejects.toThrow();
    await expect(q(`DELETE FROM lab_custody_handoffs WHERE id = $1`, [handoffId])).rejects.toThrow();

    await withTx((client) => custody.recordLabCustodyHandoffOn(client, {
      orderId: ctx.orderId,
      stageCode: "try_in_receive",
      proofKind: "clinic_user_ack",
      storageDrawer: "A1",
      storageSlot: "S2",
    }, nurseActor));

    // Concurrent idempotent try-in booking produces only 1 active appointment
    const apptKey = `pg18-appt-${randomUUID()}`;
    const [b1, b2] = await Promise.all([
      withTx((client) => custody.bookLabLinkedAppointmentOn(client, {
        orderId: ctx.orderId,
        purpose: "try_in",
        date: "2031-07-08",
        time: "10:30",
        doctorId: fx.parties.doctor!,
        idempotencyKey: apptKey,
      }, coordActor)),
      withTx((client) => custody.bookLabLinkedAppointmentOn(client, {
        orderId: ctx.orderId,
        purpose: "try_in",
        date: "2031-07-08",
        time: "10:30",
        doctorId: fx.parties.doctor!,
        idempotencyKey: apptKey,
      }, coordActor)),
    ]);
    expect(b1.appointmentId).toBe(b2.appointmentId);
    const beforeOrder = await q("SELECT id, status, payable_id FROM lab_orders WHERE id = $1", [ctx.orderId]);
    expect(await withTx((client) => db.deleteLabOrderOn(client, ctx.orderId, "synthetic correction")))
      .toEqual({ ok: false, reason: "operations_linked" });
    expect(await q("SELECT id, status, payable_id FROM lab_orders WHERE id = $1", [ctx.orderId])).toEqual(beforeOrder);
    expect(await q("SELECT id FROM appointments WHERE id = $1 AND lab_order_id = $2", [b1.appointmentId, ctx.orderId])).toHaveLength(1);
    expect(await q("SELECT id FROM lab_custody_handoffs WHERE id = $1", [handoffId])).toHaveLength(1);


    // Repeatable adjustment cycle leaves payable count unchanged
    const payablesBefore = (await q<{ id: number }>(`SELECT id FROM payables WHERE lab_order_id = $1`, [ctx.orderId])).length;
    await withTx((client) => custody.recordLabCustodyHandoffOn(client, {
      orderId: ctx.orderId,
      stageCode: "adjustment_dispatch",
      proofKind: "clinic_user_ack",
    }, docActor));
    const payablesAfter = (await q<{ id: number }>(`SELECT id FROM payables WHERE lab_order_id = $1`, [ctx.orderId])).length;
    expect(payablesAfter).toBe(payablesBefore);
  });

  it("reads operations dashboard cleanly inside REPEATABLE READ READ ONLY snapshot without any SQL write", async () => {
    const client = await fx.pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const snapshot = await custody.readLabOperationsDashboardOn(client, null);
      await client.query("COMMIT");
      expect(snapshot.today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(Array.isArray(snapshot.queues.overdueAtLab)).toBe(true);
    } finally {
      client.release();
    }
  });

  it("escalates missing drawer piece to Owner and blocks non-owner resolution on PG18", async () => {
    const nurseActor = actor("nurse");
    const coordActor = actor("coordinator");
    const ownerActor = actor("owner");

    await withTx((client) => custody.recordLabCustodyHandoffOn(client, {
      orderId: ctx.orderId,
      stageCode: "final_receive",
      proofKind: "clinic_user_ack",
      storageDrawer: "D9",
      storageSlot: "S1",
    }, nurseActor));

    const audit = await withTx((client) => custody.submitDailyLabPieceAuditOn(client, {
      auditDate: "2031-07-09",
      items: [{ orderId: ctx.orderId, observedStatus: "missing", observedDrawer: "D9" }],
    }, nurseActor));
    expect(audit.discrepancyCount).toBe(1);

    const [exRow] = await q<{ id: string }>(
      `SELECT id::text FROM lab_exceptions WHERE lab_order_id = $1 AND exception_code = 'piece_missing' AND status = 'open'`,
      [ctx.orderId],
    );
    expect(exRow).toBeDefined();

    await expect(withTx((client) => custody.updateLabExceptionOn(client, {
      exceptionId: Number(exRow.id),
      action: "resolve",
      resolutionNote: "إغلاق من غير المالك",
    }, coordActor))).rejects.toMatchObject({ code: "owner_resolution_required", status: 403 });

    const resolved = await withTx((client) => custody.updateLabExceptionOn(client, {
      exceptionId: Number(exRow.id),
      action: "resolve",
      resolutionNote: "تمت المطابقة وإغلاق التنبيه بواسطة المالك",
    }, ownerActor));
    expect(resolved.status).toBe("resolved");
  });
});

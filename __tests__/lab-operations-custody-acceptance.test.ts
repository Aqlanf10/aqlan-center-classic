import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.stubEnv("USE_LOCAL_DB", "true");
vi.stubEnv("NODE_ENV", "test");
vi.stubEnv("RAILWAY_PROJECT_ID", "");
vi.stubEnv("SKIP_SEED", "true");

const db = await import("@/lib/db");
const { LAB_OPERATIONS_CUSTODY_AND_AGREEMENTS_SQL } = await import("@/lib/lab-operations-custody-schema");
const custody = await import("@/lib/lab-operations-custody");

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function makeActor(overrides: Partial<import("@/lib/lab-operations-custody").LabCustodyActor> & { userId: number; username: string; role: string }): import("@/lib/lab-operations-custody").LabCustodyActor {
  return {
    displayName: overrides.username,
    isOwner: overrides.role === "admin",
    mayCloseClinical: overrides.role === "admin" || overrides.role === "doctor",
    mayBookAppointment: true,
    mayResolveOwnerExceptions: overrides.role === "admin",
    ...overrides,
  };
}

describe("Lab Operations, Chain of Custody, Drawer Audits, and Agreements (PGlite Acceptance)", { timeout: 90_000 }, () => {
  let pool: ReturnType<typeof db.getPool>;
  let ownerUserId: number;
  let nurseUserId: number;
  let coordUserId: number;
  let subCoordUserId: number;
  let doctorUserId: number;
  let doctorPartyId: number;
  let labPartyId: number;
  let patientA: number;
  let patientB: number;
  let historicalOrderId: number;

  async function withTx<T>(fn: (client: import("@/lib/db").DbClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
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

  beforeAll(async () => {
    await db.resetPoolForTesting();
    await db.ensureSchema();
    pool = db.getPool();

    const insertUser = async (username: string, displayName: string, role: string, partyId: number | null = null) => {
      const { rows } = await pool.query<{ id: number }>(
        `INSERT INTO users (username, password_hash, role, display_name, party_id, is_active)
         VALUES ($1, 'scrypt:test:hash', $2, $3, $4, TRUE)
         RETURNING id`,
        [username, role, displayName, partyId],
      );
      return rows[0].id;
    };

    doctorPartyId = (
      await pool.query<{ id: number }>(`INSERT INTO parties (name, kind, is_active) VALUES ('د. سامي الاصطناعي', 'doctor', TRUE) RETURNING id`)
    ).rows[0].id;
    labPartyId = (
      await pool.query<{ id: number }>(`INSERT INTO parties (name, kind, currency, delivery_days, is_active) VALUES ('مختبر الدقة الاصطناعي', 'lab', 'YER', 5, TRUE) RETURNING id`)
    ).rows[0].id;

    ownerUserId = await insertUser("syn-owner", "المالك التجريبي", "admin");
    nurseUserId = await insertUser("syn-nurse", "ممرضة الأدراج الاصطناعية", "assistant");
    coordUserId = await insertUser("syn-coord", "منسقة المواعيد الاصطناعية", "reception");
    subCoordUserId = await insertUser("syn-coord-sub", "البديل الاصطناعي", "reception");
    doctorUserId = await insertUser("syn-doctor", "د. سامي الاصطناعي", "doctor", doctorPartyId);

    patientA = (
      await pool.query<{ id: number }>(`INSERT INTO patients (patient_number, full_name, phone, primary_doctor_id) VALUES ('SYN-LAB-101', 'مريض تجربة اصطناعي 1', '0500001001', $1) RETURNING id`, [doctorPartyId])
    ).rows[0].id;
    patientB = (
      await pool.query<{ id: number }>(`INSERT INTO patients (patient_number, full_name, phone, primary_doctor_id) VALUES ('SYN-LAB-102', 'مريض مباشر اصطناعي 2', '0500001002', $1) RETURNING id`, [doctorPartyId])
    ).rows[0].id;

    // Historical pre-0108 order with NULL custody fields — must stay readable without fabricated dates or signatures
    historicalOrderId = (
      await pool.query<{ id: number }>(
        `INSERT INTO lab_orders (patient_id, party_id, doctor_id, lab_name, work_type, status, sent_date, due_date, cost_minor, cost_currency, base_amount_minor)
         VALUES ($1, $2, $3, 'مختبر الدقة الاصطناعي', 'تاج قديم تاريخي', 'sent', '2025-01-10', '2025-01-15', 25000, 'YER', 25000)
         RETURNING id`,
        [patientA, labPartyId, doctorPartyId],
      )
    ).rows[0].id;
  }, 90_000);

  afterAll(async () => {
    await db.resetPoolForTesting();
  });

  it("0108 migration file matches the embedded TypeScript mirror byte-for-byte with LF endings", () => {
    const sqlPath = path.join(process.cwd(), "migrations", "0108_lab_operations_custody_and_agreements.sql");
    const diskSql = readFileSync(sqlPath, "utf8");
    expect(diskSql).not.toContain("\r\n");
    expect(sha256(diskSql)).toBe(sha256(LAB_OPERATIONS_CUSTODY_AND_AGREEMENTS_SQL));
  });

  it("reads historical pre-0108 orders with NULL custody fields and zero fabricated dates or signatures", async () => {
    const detail = await custody.getLabOrderCustodyDetailOn(pool, historicalOrderId);
    expect(detail).not.toBeNull();
    expect(detail!.reference).toBe(`RX-${historicalOrderId}`);
    expect(detail!.requiresTryIn).toBeNull();
    expect(detail!.pieceLocation).toBeNull();
    expect(detail!.tryInReadyAt).toBeNull();
    expect(detail!.finalReadyAt).toBeNull();
    expect(detail!.doctorClosedAt).toBeNull();
    expect(detail!.handoffs).toEqual([]);
    expect(detail!.agreementSnapshot).toBeNull();
  });

  it("executes full 8+1 custody lifecycle with 2 repeatable adjustment cycles, courier/paper proof, try-in gating, and zero duplicate payables", async () => {
    const owner = makeActor({ userId: ownerUserId, username: "syn-owner", role: "admin" });
    const nurse = makeActor({ userId: nurseUserId, username: "syn-nurse", role: "assistant", mayBookAppointment: false, mayCloseClinical: false });
    const coord = makeActor({ userId: coordUserId, username: "syn-coord", role: "reception", mayCloseClinical: false });
    const doc = makeActor({ userId: doctorUserId, username: "syn-doctor", role: "doctor", mayBookAppointment: true, mayCloseClinical: true });

    const createdId = await withTx((client) => db.createLabOrderOn(client, {
      patientId: patientA,
      partyId: labPartyId,
      doctorId: doctorPartyId,
      labName: "مختبر الدقة الاصطناعي",
      labPhone: null,
      workType: "جسر زيركون 3 وحدات",
      details: null,
      note: null,
      toothNumbers: "14,15,16",
      sentDate: "2030-05-01",
      dueDate: "2030-05-06",
      priority: "urgent",
      requiresTryIn: true,
      costMinor: 40000,
      costCurrency: "YER",
      baseCurrency: "YER",
      exchangeRate: 1,
      createdBy: "syn-doctor",
    }));

    expect(createdId).not.toBeNull();
    const orderId = createdId!;
    let detail = (await custody.getLabOrderCustodyDetailOn(pool, orderId))!;
    expect(detail.pieceLocation).toBe("in_transit_to_lab");
    expect(detail.requiresTryIn).toBe(true);
    expect(detail.exceptions.some((e) => e.code === "dispatched_unconfirmed_by_lab" && e.status === "open")).toBe(true);

    // Assign real system account owners (nurse + coordinator + closing doctor)
    detail = await withTx((client) => custody.assignLabResponsibilitiesOn(client, {
      orderId,
      custodyNurseUserId: nurseUserId,
      coordinatorUserId: coordUserId,
      closingDoctorUserId: doctorUserId,
    }, owner));
    expect(detail.responsibilities.custodyNurse.userId).toBe(nurseUserId);
    expect(detail.responsibilities.coordinator.userId).toBe(coordUserId);
    expect(detail.responsibilities.closingDoctor.userId).toBe(doctorUserId);

    // Step 1: clinic_dispatch with idempotency test (replay returns same detail without duplication)
    const r1 = await withTx((client) => custody.recordLabCustodyHandoffOn(client, {
      orderId,
      stageCode: "clinic_dispatch",
      proofKind: "clinic_user_ack",
      handedByUserId: nurseUserId,
      idempotencyKey: "k-dispatch-1",
    }, nurse));
    expect(r1.replayed).toBe(false);
    const r1Replay = await withTx((client) => custody.recordLabCustodyHandoffOn(client, {
      orderId,
      stageCode: "clinic_dispatch",
      idempotencyKey: "k-dispatch-1",
    }, nurse));
    expect(r1Replay.replayed).toBe(true);
    await expect(withTx((client) => custody.recordLabCustodyHandoffOn(client, {
      orderId,
      stageCode: "lab_receive",
      idempotencyKey: "k-dispatch-1",
    }, nurse))).rejects.toMatchObject({ code: "lab_idempotency_conflict", status: 409 });

    // Step 2: lab_receive via paper courier receipt (attributed to recording clinic user, NOT a fake digital lab login)
    const r2 = await withTx((client) => custody.recordLabCustodyHandoffOn(client, {
      orderId,
      stageCode: "lab_receive",
      proofKind: "courier_paper_signed",
      courierName: "مندوب التوصيل أحمد",
      paperReceiptRef: "LAB-PAPER-201",
      receivedByLabel: "فني الاستقبال بالمعمل (إيصال ورقي)",
    }, nurse));
    expect(r2.detail.pieceLocation).toBe("at_lab");
    const labReceiveHandoff = r2.detail.handoffs.find((h) => h.stageCode === "lab_receive");
    expect(labReceiveHandoff?.recordedByUserId).toBe(nurseUserId);
    expect(labReceiveHandoff?.proofKind).toBe("courier_paper_signed");
    expect(r2.detail.exceptions.some((e) => e.code === "dispatched_unconfirmed_by_lab" && e.status === "resolved")).toBe(true);

    // Step 3 & 4: try_in_dispatch -> try_in_receive into clinic drawer D2-S4
    await withTx((client) => custody.recordLabCustodyHandoffOn(client, {
      orderId,
      stageCode: "try_in_dispatch",
      proofKind: "courier_paper_signed",
      courierName: "مندوب المعمل",
      paperReceiptRef: "TRY-88",
    }, nurse));
    const r4 = await withTx((client) => custody.recordLabCustodyHandoffOn(client, {
      orderId,
      stageCode: "try_in_receive",
      proofKind: "clinic_user_ack",
      storageDrawer: "D2",
      storageSlot: "S4",
      receivedByUserId: nurseUserId,
    }, nurse));
    expect(r4.detail.pieceLocation).toBe("clinic_drawer");
    expect(r4.detail.storageDrawer).toBe("D2");
    expect(r4.detail.storageSlot).toBe("S4");
    expect(r4.detail.tryInReadyAt).not.toBeNull();
    expect(r4.detail.finalReadyAt).toBeNull();

    // Arrived without appointment queue should contain RX-orderId
    const dashBeforeAppt = await custody.readLabOperationsDashboardOn(pool, null);
    expect(dashBeforeAppt.queues.arrivedWithoutAppointment.some((row) => row.orderId === orderId)).toBe(true);

    // CRITICAL GATING: final_delivery booking MUST BE REFUSED when only try_in arrived!
    await expect(withTx((client) => custody.bookLabLinkedAppointmentOn(client, {
      orderId,
      purpose: "final_delivery",
      date: "2030-05-07",
      time: "10:00",
      doctorId: doctorPartyId,
    }, coord))).rejects.toMatchObject({ code: "lab_piece_not_final_ready", status: 409 });

    // Booking try_in appointment succeeds and clears arrived_without_appointment
    const tryAppt = await withTx((client) => custody.bookLabLinkedAppointmentOn(client, {
      orderId,
      purpose: "try_in",
      date: "2030-05-07",
      time: "10:00",
      doctorId: doctorPartyId,
      idempotencyKey: "appt-try-1",
    }, coord));
    expect(tryAppt.replayed).toBe(false);
    const tryApptReplay = await withTx((client) => custody.bookLabLinkedAppointmentOn(client, {
      orderId,
      purpose: "try_in",
      date: "2030-05-07",
      time: "10:00",
      doctorId: doctorPartyId,
      idempotencyKey: "appt-try-1",
    }, coord));
    expect(tryApptReplay.replayed).toBe(true);
    expect(tryApptReplay.appointmentId).toBe(tryAppt.appointmentId);

    // Patient absent -> reschedule opens persistent exception & keeps lab order OPEN (not closed/cancelled)
    const absentRes = await withTx((client) => custody.recordLabContactAttemptOn(client, {
      orderId,
      appointmentId: tryAppt.appointmentId,
      targetKind: "patient",
      channel: "phone_call",
      outcome: "patient_absent_reschedule",
      notes: "اعتذر المريض وسيحضر غدًا",
    }, coord));
    expect(["sent", "received", "in_progress"]).toContain(absentRes.detail.status);
    expect(absentRes.detail.exceptions.some((e) => e.code === "patient_absent_needs_reschedule" && e.status === "open")).toBe(true);

    // Re-book try_in after absence
    await withTx((client) => custody.bookLabLinkedAppointmentOn(client, {
      orderId,
      purpose: "try_in",
      date: "2030-05-08",
      time: "11:00",
      doctorId: doctorPartyId,
    }, coord));

    // Count payables before adjustment cycles (must NOT duplicate!)
    const payablesBefore = Number((await pool.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM payables WHERE lab_order_id = $1`, [orderId])).rows[0].cnt);

    // Adjustment Cycle #1 (steps 5 & 6 -> bumps currentCycleNo from 1 to 2)
    const adj1 = await withTx((client) => custody.recordLabCustodyHandoffOn(client, {
      orderId,
      stageCode: "adjustment_dispatch",
      proofKind: "clinic_user_ack",
      notes: "تعديل نقطة التماس - المرة الأولى",
    }, doc));
    expect(adj1.detail.currentCycleNo).toBe(2);
    await withTx((client) => custody.recordLabCustodyHandoffOn(client, {
      orderId,
      stageCode: "adjustment_receive",
      proofKind: "courier_paper_signed",
      courierName: "مندوب المعمل",
      paperReceiptRef: "ADJ-1",
    }, nurse));

    // Adjustment Cycle #2 (repeatable without overwriting cycle 1 or 2 -> bumps currentCycleNo to 3)
    const adj2 = await withTx((client) => custody.recordLabCustodyHandoffOn(client, {
      orderId,
      stageCode: "adjustment_dispatch",
      proofKind: "clinic_user_ack",
      notes: "تعديل اللون - المرة الثانية",
    }, doc));
    expect(adj2.detail.currentCycleNo).toBe(3);
    await withTx((client) => custody.recordLabCustodyHandoffOn(client, {
      orderId,
      stageCode: "adjustment_receive",
      proofKind: "courier_paper_signed",
      courierName: "مندوب المعمل",
      paperReceiptRef: "ADJ-2",
    }, nurse));

    const payablesAfterAdj = Number((await pool.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM payables WHERE lab_order_id = $1`, [orderId])).rows[0].cnt);
    expect(payablesAfterAdj).toBe(payablesBefore);

    // Final Steps 7 & 8: final_dispatch -> final_receive into drawer D1-S1
    await withTx((client) => custody.recordLabCustodyHandoffOn(client, {
      orderId,
      stageCode: "final_dispatch",
      proofKind: "courier_paper_signed",
      paperReceiptRef: "FIN-77",
    }, nurse));
    const finRecv = await withTx((client) => custody.recordLabCustodyHandoffOn(client, {
      orderId,
      stageCode: "final_receive",
      proofKind: "clinic_user_ack",
      storageDrawer: "D1",
      storageSlot: "S1",
      receivedByUserId: nurseUserId,
    }, nurse));
    expect(finRecv.detail.finalReadyAt).not.toBeNull();
    expect(finRecv.detail.pieceLocation).toBe("clinic_drawer");

    // Non-doctor cannot perform doctor_close (9th clinical sign-off)
    await expect(withTx((client) => custody.recordLabCustodyHandoffOn(client, {
      orderId,
      stageCode: "doctor_close",
      proofKind: "doctor_clinical_signoff",
    }, coord))).rejects.toMatchObject({ code: "lab_doctor_close_required", status: 403 });

    // Now final_delivery booking succeeds!
    const finalAppt = await withTx((client) => custody.bookLabLinkedAppointmentOn(client, {
      orderId,
      purpose: "final_delivery",
      date: "2030-05-10",
      time: "15:00",
      doctorId: doctorPartyId,
      idempotencyKey: "final-return-witness",
    }, coord));
    expect(finalAppt.appointmentId).toBeGreaterThan(0);

    // A second final receipt must be recorded after the previously signed piece is sent back.
    const firstFinal = finRecv.detail.handoffs.find(h => h.stageCode === "final_receive")!;
    const payablesAfterFirstFinal = Number((await pool.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM payables WHERE lab_order_id = $1`, [orderId])).rows[0].cnt);
    const returned = await withTx(client => custody.recordLabCustodyHandoffOn(client, {
      orderId, stageCode: "adjustment_dispatch", notes: "إعادة القطعة النهائية للتعديل",
    }, doc));
    expect(returned.detail.handoffs).toContainEqual(firstFinal);
    expect(returned.detail.linkedAppointments.find(a => a.id === finalAppt.appointmentId))
      .toMatchObject({ status: "booked", needsCustodyReview: true });
    expect(returned.detail.contactAttempts).toEqual(finalAppt.detail.contactAttempts);
    await expect(withTx(client => custody.bookLabLinkedAppointmentOn(client, {
      orderId, purpose: "final_delivery", date: "2030-05-10", time: "15:00", doctorId: doctorPartyId,
    }, coord))).rejects.toMatchObject({ code: "lab_piece_not_final_ready" });
    await expect(withTx(client => custody.recordLabCustodyHandoffOn(client, {
      orderId, stageCode: "doctor_close",
    }, doc))).rejects.toMatchObject({ code: "lab_final_not_received" });
    await withTx(client => custody.recordLabCustodyHandoffOn(client, { orderId, stageCode: "adjustment_receive" }, nurse));
    await withTx(client => custody.recordLabCustodyHandoffOn(client, { orderId, stageCode: "final_dispatch" }, nurse));
    const secondFinal = await withTx(client => custody.recordLabCustodyHandoffOn(client, {
      orderId, stageCode: "final_receive", storageDrawer: "D1", storageSlot: "S2",
    }, nurse));
    expect(secondFinal.detail.handoffs).toContainEqual(firstFinal);
    expect(secondFinal.detail.handoffs.filter(h => h.stageCode === "final_receive")).toHaveLength(2);
    expect(secondFinal.detail.linkedAppointments.find(a => a.id === finalAppt.appointmentId))
      .toMatchObject({ status: "booked", needsCustodyReview: false });
    const currentAppt = await withTx(client => custody.bookLabLinkedAppointmentOn(client, {
      orderId, purpose: "final_delivery", date: "2030-05-10", time: "15:00", doctorId: doctorPartyId, idempotencyKey: "final-return-witness",
    }, coord));
    expect(currentAppt.replayed).toBe(true);
    expect(currentAppt.appointmentId).toBe(finalAppt.appointmentId);
    expect(Number((await pool.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM payables WHERE lab_order_id = $1`, [orderId])).rows[0].cnt))
      .toBe(payablesAfterFirstFinal);

    // Step 9: Doctor clinical close
    const closed = await withTx((client) => custody.recordLabCustodyHandoffOn(client, {
      orderId,
      stageCode: "doctor_close",
      proofKind: "doctor_clinical_signoff",
      notes: "إطباق ممتاز وتثبيت نهائي معتمد",
    }, doc));
    expect(closed.detail.status).toBe("delivered");
    expect(closed.detail.pieceLocation).toBe("delivered_to_patient");
    expect(closed.detail.doctorClosedAt).not.toBeNull();
    expect(closed.detail.handoffs.length).toBeGreaterThanOrEqual(10);

    // Append-only trigger rejects UPDATE / DELETE on lab_custody_handoffs
    const handoffId = closed.detail.handoffs[0].id;
    await expect(pool.query(`UPDATE lab_custody_handoffs SET notes = 'tamper' WHERE id = $1`, [handoffId])).rejects.toThrow();
    await expect(pool.query(`DELETE FROM lab_custody_handoffs WHERE id = $1`, [handoffId])).rejects.toThrow();
  });

  it("supports direct orders without try-in (explicit not_applicable stages), substitute handovers, daily drawer audit Owner escalation, and lab agreements without repricing old orders", async () => {
    const owner = makeActor({ userId: ownerUserId, username: "syn-owner", role: "admin" });
    const nurse = makeActor({ userId: nurseUserId, username: "syn-nurse", role: "assistant", mayBookAppointment: false, mayCloseClinical: false });
    const coord = makeActor({ userId: coordUserId, username: "syn-coord", role: "reception", mayCloseClinical: false });

    // Upsert lab agreement (must NOT alter historicalOrderId price)
    const agreement = await withTx((client) => custody.upsertLabAgreementOn(client, labPartyId, {
      workTurnaroundDays: 6,
      tryInTurnaroundDays: 2,
      adjustmentTurnaroundDays: 2,
      glazeTurnaroundDays: 1,
      remakePolicy: "free_if_lab_fault",
      remakeWarrantyDays: 180,
      statementCadence: "weekly",
      statementDay: 1,
    }, owner, { includeCurrency: true }));
    expect(agreement.statementCadence).toBe("weekly");
    expect(agreement.currency).toBe("YER");

    // Verify currency hidden when includeCurrency: false
    const restrictedAgreement = await custody.getLabAgreementOn(pool, labPartyId, { includeCurrency: false });
    expect(restrictedAgreement?.currency).toBeUndefined();

    // Historical order cost untouched
    const histRow = (await pool.query<{ cost_minor: string | number }>(`SELECT cost_minor FROM lab_orders WHERE id = $1`, [historicalOrderId])).rows[0];
    expect(Number(histRow.cost_minor)).toBe(25000);

    // Create direct order without try-in
    const directId = await withTx((client) => db.createLabOrderOn(client, {
      patientId: patientB,
      partyId: labPartyId,
      doctorId: doctorPartyId,
      labName: "مختبر الدقة الاصطناعي",
      labPhone: null,
      workType: "واقي ليلي مباشرة",
      details: null,
      note: null,
      sentDate: "2030-06-01",
      dueDate: "2030-06-05",
      priority: "rush",
      requiresTryIn: false,
      costMinor: null,
      costCurrency: null,
      baseCurrency: "YER",
      exchangeRate: 1,
      createdBy: "syn-doctor",
    }));
    expect(directId).not.toBeNull();
    const directDetail = (await custody.getLabOrderCustodyDetailOn(pool, directId!))!;
    expect(directDetail.requiresTryIn).toBe(false);
    expect(directDetail.agreementSnapshot).toMatchObject({ statementCadence: "weekly", remakePolicy: "free_if_lab_fault" });

    // Record try-in stages explicitly as not_applicable (no fake digital signature)
    await withTx((client) => custody.recordLabCustodyHandoffOn(client, {
      orderId: directId!,
      stageCode: "try_in_dispatch",
      applicability: "not_applicable",
      proofKind: "not_applicable_mark",
      notes: "بدون مرحلة تجربة حسب الخطة",
    }, coord));
    const recvDirect = await withTx((client) => custody.recordLabCustodyHandoffOn(client, {
      orderId: directId!,
      stageCode: "final_receive",
      proofKind: "clinic_user_ack",
      storageDrawer: "D3",
      storageSlot: "S9",
      receivedByUserId: nurseUserId,
    }, nurse));
    expect(recvDirect.detail.handoffs.some((h) => h.stageCode === "try_in_dispatch" && h.applicability === "not_applicable")).toBe(true);

    // Substitute handover during coordinator absence
    await withTx((client) => custody.assignLabResponsibilitiesOn(client, { orderId: directId!, coordinatorUserId: coordUserId, custodyNurseUserId: nurseUserId }, owner));
    await withTx((client) => custody.recordLabHandoverOn(client, {
      roleKind: "coordinator",
      orderId: directId!,
      primaryUserId: coordUserId,
      substituteUserId: subCoordUserId,
      reason: "إجازة المنسقة يوم الخميس",
    }, owner));
    const afterHandover = (await custody.getLabOrderCustodyDetailOn(pool, directId!))!;
    expect(afterHandover.responsibilities.coordinator.effectiveUserId).toBe(subCoordUserId);

    // Daily drawer physical audit marks piece missing -> escalated to Owner, coordinator CANNOT resolve (403)
    const audit = await withTx((client) => custody.submitDailyLabPieceAuditOn(client, {
      auditDate: "2030-06-05",
      items: [{ orderId: directId!, observedStatus: "missing", observedDrawer: "D3", notes: "الدرج فارغ عند نهاية الدوام" }],
      idempotencyKey: "audit-day-1",
    }, nurse));
    expect(audit.discrepancyCount).toBe(1);

    const dashWithMissing = await custody.readLabOperationsDashboardOn(pool, null);
    const missingEx = dashWithMissing.exceptions.find((e) => e.labOrderId === directId! && e.exceptionCode === "piece_missing");
    expect(missingEx).toBeDefined();
    expect(missingEx!.escalatedToOwner).toBe(true);

    await expect(withTx((client) => custody.updateLabExceptionOn(client, {
      exceptionId: missingEx!.id,
      action: "resolve",
      resolutionNote: "محاولة إغلاق غير مخولة",
    }, coord))).rejects.toMatchObject({ code: "owner_resolution_required", status: 403 });

    const resolvedByOwner = await withTx((client) => custody.updateLabExceptionOn(client, {
      exceptionId: missingEx!.id,
      action: "resolve",
      resolutionNote: "تم التحقق وإعادة القطعة للدرج الصحيح بواسطة المالك",
    }, owner));
    expect(resolvedByOwner.status).toBe("resolved");
  });
});

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { hashPassword } from "../lib/auth";
import { listContractsWith } from "../lib/hr-contracts-attendance";
import { migrate } from "../lib/migrations";
import {
  moveHrEntityToOwnerTrashOn,
  previewOwnerHrTrashMoveOn,
  readOwnerHrTrashBinOn,
  restoreHrEntityFromOwnerTrashOn,
} from "../lib/owner-hr-trash";
import { issueDurableStaffSessionIn } from "../lib/staff-durable-issuer";
import { readVerifiedDurableSession, type VerifiedDurableSession } from "../lib/staff-durable-session";
import { bindStaffAccountIncarnation, initializeStaffIdentitySubstrate } from "../lib/staff-identity-substrate.mjs";
import { staffIdentitySubstrateSql } from "../lib/staff-identity-substrate-schema.mjs";
import { staffRuntimeSchemaSql } from "../lib/staff-runtime-schema.mjs";
import { capabilityDocument } from "./postgres/_canonical-ready-fixture";

vi.stubEnv("USE_LOCAL_DB", "true");
vi.stubEnv("NODE_ENV", "test");
vi.stubEnv("RAILWAY_PROJECT_ID", "");
vi.stubEnv("SKIP_SEED", "true");
vi.stubEnv("SESSION_SECRET", "synthetic-cross-module-trash-local-secret-012345");

const db = await import("../lib/db");
const hrContracts = await import("../lib/hr-contracts-attendance");

interface CrossModuleFx {
  ownerSession: VerifiedDurableSession;
  adminDelegateSession: VerifiedDurableSession;
  ownerUserId: number;
  ownerStaffId: number;
  doctorPartyId: number;
  cleanStaffId: number;
  draftContractId: number;
  draftAddendumId: number;
  approvedContractId: number;
  cleanPatientId: number;
  cleanPatientNumber: string;
  clinicalPatientId: number;
  cleanAppointmentId: number;
  slotConflictAppointmentDate: string;
  arrivedAppointmentId: number;
  cleanVisitId: number;
  billedVisitId: number;
  neededLabOrderId: number;
  sentLabOrderId: number;
  invoiceId: number;
  paymentId: number;
  expenseId: number;
  payrollExpenseId: number;
}

let fx: CrossModuleFx;

async function loginCanonicalLocal(username: string, password: string): Promise<VerifiedDurableSession> {
  const outcome = await issueDurableStaffSessionIn(db.getPool(), "public", {
    username,
    password,
    headers: new Headers(),
  });
  expect(outcome.kind).toBe("issued");
  if (outcome.kind !== "issued") throw new Error(`Expected issued session for ${username}`);
  const handle = readVerifiedDurableSession(outcome.token);
  expect(handle).not.toBeNull();
  return handle!;
}

beforeAll(async () => {
  const pool = db.getPool();
  await migrate(pool, { apply: true });
  await db.ensureSchema();
  const c = await pool.connect();
  try {
    const pw = await hashPassword("SynOwnerTrash#2026");

    const { rows: [ownerRow] } = await c.query<{ id: number }>(
      `INSERT INTO users (username, display_name, role, password_hash, is_active, permissions)
       VALUES ('syn.owner.trash', 'SYN Protected Owner', 'admin', $1, true, $2)
       RETURNING id`,
      [pw, JSON.stringify(capabilityDocument({ grants: {} }))],
    );
    const { rows: [delegateRow] } = await c.query<{ id: number }>(
      `INSERT INTO users (username, display_name, role, password_hash, is_active, permissions)
       VALUES ('syn.admin.delegate', 'SYN Delegate Admin', 'admin', $1, true, $2)
       RETURNING id`,
      [
        pw,
        JSON.stringify(
          capabilityDocument({
            patientScope: "all",
            appointmentScope: "all",
            grants: {
              "staff.view": true,
              "staff.accounts.create": true,
              "hr.directory.view": true,
              "hr.staff.manage": true,
              "hr.payroll.manage": true,
            },
          }),
        ),
      ],
    );
    const { rows: [docParty] } = await c.query<{ id: number }>(
      `INSERT INTO parties (name, kind, commission_percent, is_active)
       VALUES ('SYN د. طبيب تقويم', 'doctor', 30, true)
       RETURNING id`,
    );

    const { rows: [ownerStaff] } = await c.query<{ id: number }>(
      `INSERT INTO hr_staff (full_name, job_title, department, work_status, contract_kind, user_id, created_by)
       VALUES ('SYN Protected Owner Staff', 'مدير عام', 'accounting', 'active', 'unspecified', $1, 'syn.owner.trash')
       RETURNING id`,
      [ownerRow!.id],
    );
    const { rows: [cleanStaff] } = await c.query<{ id: number }>(
      `INSERT INTO hr_staff (full_name, job_title, department, work_status, contract_kind, user_id, created_by)
       VALUES ('SYN موظف نظيف طويل الاسم جدًا لاختبار السلة الموحدة والترحيل', 'مساعد', 'assistants', 'unconfirmed', 'unspecified', NULL, 'syn.owner.trash')
       RETURNING id`,
    );
    const { rows: [committedStaff] } = await c.query<{ id: number }>(
      `INSERT INTO hr_staff (full_name, job_title, department, work_status, contract_kind, user_id, created_by)
       VALUES ('SYN د. طبيب معتمد', 'طبيب', 'doctors', 'active', 'commission', NULL, 'syn.owner.trash')
       RETURNING id`,
    );

    const draftContract = await hrContracts.createContractOn(
      c,
      {
        staffId: committedStaff!.id,
        templateKind: "doctor_percentage",
        title: "مسودة عقد أولي",
        startDate: "2026-12-01",
        endDate: null,
        compensationKind: "salary",
        baseSalaryMinor: 100000,
        salaryCurrency: "YER",
        termsPayload: { workingHoursPerWeek: 36 },
      },
      { userId: delegateRow!.id, username: "syn.admin.delegate", role: "admin" },
    );
    const { rows: [draftAddendum] } = await c.query<{ id: number }>(
      `INSERT INTO hr_contracts (staff_id, parent_contract_id, contract_number, template_kind, compensation_kind, title, status, start_date, terms_payload, created_by)
       VALUES ($1, $2, 'SYN-CON-DRAFT-01-A', 'doctor_percentage', 'salary', 'مسودة ملحق عقد', 'draft', '2026-12-02', '{}'::jsonb, 'syn.owner.trash')
       RETURNING id`,
      [committedStaff!.id, Number(draftContract.id)],
    );
    const approvedContract = await hrContracts.createContractOn(
      c,
      {
        staffId: committedStaff!.id,
        templateKind: "doctor_percentage",
        title: "عقد طبيب معتمد",
        startDate: "2026-11-01",
        endDate: null,
        compensationKind: "commission",
        commissionRatePercent: 30,
        doctorPartyId: docParty!.id,
        termsPayload: { workingHoursPerWeek: 40 },
      },
      { userId: delegateRow!.id, username: "syn.admin.delegate", role: "admin" },
    );
    await c.query(
      `UPDATE hr_contracts SET status = 'active', approved_by = 'syn.owner.trash', approved_at = NOW() WHERE id = $1`,
      [Number(approvedContract.id)],
    );

    const { rows: [cleanPatient] } = await c.query<{ id: number; patient_number: string }>(
      `INSERT INTO patients (patient_number, full_name, phone)
       VALUES ('SYN-P-CLEAN-01', 'SYN مريض خالي من أي تاريخ', '770000101')
       RETURNING id, patient_number`,
    );
    const { rows: [clinicalPatient] } = await c.query<{ id: number }>(
      `INSERT INTO patients (patient_number, full_name, phone)
       VALUES ('SYN-P-HIST-01', 'SYN مريض بتاريخ مالي وسريري', '770000102')
       RETURNING id`,
    );

    const apptDate = "2027-01-15";
    const { rows: [cleanAppt] } = await c.query<{ id: number }>(
      `INSERT INTO appointments (patient_id, scheduled_date, scheduled_time, duration_minutes, doctor_id, chair_no, status)
       VALUES ($1, $2, '10:00', 30, $3, 1, 'booked')
       RETURNING id`,
      [clinicalPatient!.id, apptDate, docParty!.id],
    );
    const { rows: [arrivedAppt] } = await c.query<{ id: number }>(
      `INSERT INTO appointments (patient_id, scheduled_date, scheduled_time, duration_minutes, doctor_id, chair_no, status, arrived_at)
       VALUES ($1, $2, '11:00', 30, $3, 1, 'arrived', NOW())
       RETURNING id`,
      [clinicalPatient!.id, apptDate, docParty!.id],
    );

    const { rows: [cleanVisit] } = await c.query<{ id: number }>(
      `INSERT INTO visits (patient_id, patient_name, arrived_at, status, doctor_id)
       VALUES ($1, 'SYN مريض بتاريخ مالي وسريري', NOW(), 'waiting', $2)
       RETURNING id`,
      [clinicalPatient!.id, docParty!.id],
    );
    const { rows: [billedVisit] } = await c.query<{ id: number }>(
      `INSERT INTO visits (patient_id, patient_name, arrived_at, status, doctor_id, signed_at)
       VALUES ($1, 'SYN مريض بتاريخ مالي وسريري', NOW() - INTERVAL '1 day', 'done', $2, NOW())
       RETURNING id`,
      [clinicalPatient!.id, docParty!.id],
    );

    const { rows: [neededLab] } = await c.query<{ id: number }>(
      `INSERT INTO lab_orders (patient_id, lab_name, work_type, details, sent_date, due_date, status, is_posted)
       VALUES ($1, 'SYN معمل', 'تاج خزفي', 'طلب غير مرسل', CURRENT_DATE, CURRENT_DATE + 7, 'needed', FALSE)
       RETURNING id`,
      [clinicalPatient!.id],
    );
    const { rows: [sentLab] } = await c.query<{ id: number }>(
      `INSERT INTO lab_orders (patient_id, lab_name, work_type, details, sent_date, due_date, status)
       VALUES ($1, 'SYN معمل', 'تقويم متحرك', 'طلب مرسل', CURRENT_DATE, CURRENT_DATE + 7, 'sent')
       RETURNING id`,
      [clinicalPatient!.id],
    );

    await c.query(
      readFileSync(new URL("./fixtures/staff-identity/frozen-0076.sql", import.meta.url), "utf8"),
    );
    await c.query(staffIdentitySubstrateSql("public"));
    await c.query("BEGIN");
    let head = await initializeStaffIdentitySubstrate(c as never, "public");
    const allUsers = (await c.query<{ id: number }>("SELECT id FROM users ORDER BY id")).rows;
    for (const u of allUsers) {
      head = await bindStaffAccountIncarnation(
        c as never,
        {
          userId: u.id,
          currentSubjectId: null,
          expected: { generationId: head.generationId, registryRevision: head.registryRevision },
        },
        "public",
      );
    }
    await c.query("COMMIT");
    await c.query(staffRuntimeSchemaSql("public"));
    await c.query("BEGIN");
    await c.query("UPDATE users SET authorization_mode = 'canonical'");
    await c.query(
      `UPDATE staff_authority_control
          SET state = 'prepared',
              pending_owner_user_id = $1,
              conversion_digest = repeat('e', 64),
              recovery_reference = 'synthetic-cross-trash-local'
        WHERE singleton`,
      [ownerRow!.id],
    );
    await c.query(
      `UPDATE staff_authority_control
          SET state = 'active',
              owner_user_id = $1,
              pending_owner_user_id = NULL
        WHERE singleton`,
      [ownerRow!.id],
    );
    await c.query("COMMIT");
    await c.query(
      `UPDATE staff_identity_state
          SET status = 'ready',
              ready_owner_subject_id = (SELECT subject_id FROM staff_identity_current WHERE user_id = $1),
              ready_control_epoch = (SELECT binding_epoch FROM staff_authority_control)
        WHERE singleton`,
      [ownerRow!.id],
    );

    await db.openShift({ openedBy: "syn.owner.trash", opening: { YER: 0, SAR: 0, USD: 0 } });
    const inv = await db.createInvoice({
      patientId: clinicalPatient!.id,
      discountMinor: 0,
      note: "SYN فاتورة اختبارية",
      createdBy: "syn.owner.trash",
      baseCurrency: "YER",
      items: [{ serviceId: null, doctorId: docParty!.id, description: "SYN خدمة", quantity: 1, unitPriceMinor: 10000 }],
    });
    expect(inv).not.toBeNull();
    const payRes = await db.recordPayment({
      patientId: clinicalPatient!.id,
      invoiceId: inv!.id,
      kind: "payment",
      amountMinor: 6000,
      currency: "YER",
      baseCurrency: "YER",
      exchangeRate: 1,
      method: "cash",
      note: "SYN سند قبض",
      createdBy: "syn.owner.trash",
      idempotencyKey: `syn-pay-${randomUUID()}`,
    });
    const expRes = await db.recordExpense({
      category: "supplies" as never,
      partyId: null,
      payeeText: "SYN مورد مستلزمات",
      amountMinor: 2500,
      currency: "YER",
      baseCurrency: "YER",
      exchangeRate: 1,
      payableId: null,
      note: "SYN سند صرف نثري",
      createdBy: "syn.owner.trash",
    });
    const payExpRes = await db.recordExpense({
      category: "salary" as never,
      partyId: null,
      payeeText: "SYN صرف رواتب",
      amountMinor: 4000,
      currency: "YER",
      baseCurrency: "YER",
      exchangeRate: 1,
      payableId: null,
      note: "SYN صرف رواتب مرتبط بمسير",
      createdBy: "syn.owner.trash",
    });
    const { rows: [pPeriod] } = await c.query<{ id: number }>(
      `INSERT INTO hr_payroll_periods (period_key, name, start_date, end_date, status, created_by)
       VALUES ('2026-12', 'SYN فترة 2026-12', '2026-12-01', '2026-12-31', 'approved', 'syn.owner.trash')
       RETURNING id`,
    );
    const { rows: [runRow] } = await c.query<{ id: number }>(
      `INSERT INTO hr_payroll_runs (period_id, currency, total_net_due_minor, total_paid_minor, total_remaining_minor, status, created_by)
       VALUES ($1, 'YER', 4000, 4000, 0, 'approved', 'syn.owner.trash')
       RETURNING id`,
      [pPeriod!.id],
    );
    const { rows: [pItem] } = await c.query<{ id: number }>(
      `INSERT INTO hr_payroll_items (run_id, staff_id, currency, base_salary_minor, net_due_minor, paid_minor, remaining_minor, status)
       VALUES ($1, $2, 'YER', 4000, 4000, 4000, 0, 'fully_paid')
       RETURNING id`,
      [runRow!.id, committedStaff!.id],
    );
    await c.query(
      `INSERT INTO hr_payroll_disbursements (item_id, staff_id, currency, amount_minor, expense_id, disbursed_by)
       VALUES ($1, $2, 'YER', 4000, $3, 'syn.owner.trash')`,
      [pItem!.id, committedStaff!.id, payExpRes.expense!.id],
    );

    const ownerSession = await loginCanonicalLocal("syn.owner.trash", "SynOwnerTrash#2026");
    const adminDelegateSession = await loginCanonicalLocal("syn.admin.delegate", "SynOwnerTrash#2026");

    fx = {
      ownerSession,
      adminDelegateSession,
      ownerUserId: ownerRow!.id,
      ownerStaffId: ownerStaff!.id,
      doctorPartyId: docParty!.id,
      cleanStaffId: cleanStaff!.id,
      draftContractId: Number(draftContract.id),
      draftAddendumId: draftAddendum!.id,
      approvedContractId: Number(approvedContract.id),
      cleanPatientId: cleanPatient!.id,
      cleanPatientNumber: cleanPatient!.patient_number,
      clinicalPatientId: clinicalPatient!.id,
      cleanAppointmentId: cleanAppt!.id,
      slotConflictAppointmentDate: apptDate,
      arrivedAppointmentId: arrivedAppt!.id,
      cleanVisitId: cleanVisit!.id,
      billedVisitId: billedVisit!.id,
      neededLabOrderId: neededLab!.id,
      sentLabOrderId: sentLab!.id,
      invoiceId: inv!.id,
      paymentId: payRes.payment!.id,
      expenseId: expRes.expense!.id,
      payrollExpenseId: payExpRes.expense!.id,
    };
  } finally {
    c.release();
  }
}, 90_000);

afterAll(async () => {
  await db.resetPoolForTesting();
  vi.unstubAllEnvs();
});

describe("Cross-Module Protected Owner Soft-Trash, Alternatives, Stale Preview & Accounting Integrity", () => {
  it("refuses non-owner admins 403 on cross-module preview, trash, and restore", async () => {
    await expect(
      readOwnerHrTrashBinOn(db.getPool(), { canonicalSession: fx.adminDelegateSession }),
    ).rejects.toMatchObject({ status: 403, code: "forbidden_not_protected_owner" });

    await expect(
      previewOwnerHrTrashMoveOn(
        db.getPool(),
        { entityKind: "patient", entityId: fx.cleanPatientId },
        { canonicalSession: fx.adminDelegateSession },
      ),
    ).rejects.toMatchObject({ status: 403, code: "forbidden_not_protected_owner" });

    await expect(
      moveHrEntityToOwnerTrashOn(
        db.getPool(),
        {
          entityKind: "patient",
          entityId: fx.cleanPatientId,
          reason: "رفض غير المالك",
          idempotencyKey: `deny_${randomUUID()}`,
        },
        { canonicalSession: fx.adminDelegateSession },
      ),
    ).rejects.toMatchObject({ status: 403, code: "forbidden_not_protected_owner" });
  });

  it("blocks protected & non-clean entities honestly while soft-trashing & exact-ID restoring all 6 eligible entity types + guarding trashed patients", async () => {
    const pool = db.getPool();

    const ownerPreview = await previewOwnerHrTrashMoveOn(
      pool,
      { entityKind: "hr_staff", entityId: fx.ownerStaffId },
      { canonicalSession: fx.ownerSession },
    );
    expect(ownerPreview.eligible).toBe(false);
    expect(ownerPreview.recommendedAlternative).toBe("protected_immutable");
    await expect(
      moveHrEntityToOwnerTrashOn(
        pool,
        { entityKind: "hr_staff", entityId: fx.ownerStaffId, reason: "اختبار حماية المالك" },
        { canonicalSession: fx.ownerSession },
      ),
    ).rejects.toMatchObject({ status: 403, code: "protected_owner_immutable" });

    const approvedPreview = await previewOwnerHrTrashMoveOn(
      pool,
      { entityKind: "hr_contract", entityId: fx.approvedContractId },
      { canonicalSession: fx.ownerSession },
    );
    expect(approvedPreview.eligible).toBe(false);
    expect(approvedPreview.recommendedAlternative).toBe("archive_or_terminate");

    const histPatientPreview = await previewOwnerHrTrashMoveOn(
      pool,
      { entityKind: "patient", entityId: fx.clinicalPatientId },
      { canonicalSession: fx.ownerSession },
    );
    expect(histPatientPreview.eligible).toBe(false);
    expect(histPatientPreview.recommendedAlternative).toBe("protected_immutable");

    expect(
      (
        await previewOwnerHrTrashMoveOn(
          pool,
          { entityKind: "appointment", entityId: fx.arrivedAppointmentId },
          { canonicalSession: fx.ownerSession },
        )
      ).eligible,
    ).toBe(false);
    expect(
      (
        await previewOwnerHrTrashMoveOn(
          pool,
          { entityKind: "visit", entityId: fx.billedVisitId },
          { canonicalSession: fx.ownerSession },
        )
      ).eligible,
    ).toBe(false);
    expect(
      (
        await previewOwnerHrTrashMoveOn(
          pool,
          { entityKind: "lab_order", entityId: fx.sentLabOrderId },
          { canonicalSession: fx.ownerSession },
        )
      ).eligible,
    ).toBe(false);

    const patStalePreview = await previewOwnerHrTrashMoveOn(
      pool,
      { entityKind: "patient", entityId: fx.cleanPatientId },
      { canonicalSession: fx.ownerSession },
    );
    expect(patStalePreview.eligible).toBe(true);
    await pool.query(`UPDATE patients SET full_name = 'SYN مريض معدل' WHERE id = $1`, [fx.cleanPatientId]);
    await expect(
      moveHrEntityToOwnerTrashOn(
        pool,
        {
          entityKind: "patient",
          entityId: fx.cleanPatientId,
          reason: "رفض معاينة مريض متقادمة",
          expectedPreviewDigest: patStalePreview.previewDigest,
        },
        { canonicalSession: fx.ownerSession },
      ),
    ).rejects.toMatchObject({ status: 409, code: "stale_preview" });

    const patPreview = await previewOwnerHrTrashMoveOn(
      pool,
      { entityKind: "patient", entityId: fx.cleanPatientId },
      { canonicalSession: fx.ownerSession },
    );
    expect(patPreview.eligible).toBe(true);
    const patKey = `idem_pat_${randomUUID()}`;
    const [move1, move2] = await Promise.all([
      moveHrEntityToOwnerTrashOn(
        pool,
        {
          entityKind: "patient",
          entityId: fx.cleanPatientId,
          reason: "نقل ملف مريض خالٍ لاختبار السلة",
          expectedPreviewDigest: patPreview.previewDigest,
          idempotencyKey: patKey,
        },
        { canonicalSession: fx.ownerSession },
      ),
      moveHrEntityToOwnerTrashOn(
        pool,
        {
          entityKind: "patient",
          entityId: fx.cleanPatientId,
          reason: "نقل ملف مريض خالٍ لاختبار السلة",
          expectedPreviewDigest: patPreview.previewDigest,
          idempotencyKey: patKey,
        },
        { canonicalSession: fx.ownerSession },
      ),
    ]);
    expect(move1.item.trashId).toBe(move2.item.trashId);
    expect(move1.idempotentReplay || move2.idempotentReplay).toBe(true);

    await expect(
      moveHrEntityToOwnerTrashOn(
        pool,
        {
          entityKind: "patient",
          entityId: fx.cleanPatientId,
          reason: "سبب مختلف",
          idempotencyKey: patKey,
        },
        { canonicalSession: fx.ownerSession },
      ),
    ).rejects.toMatchObject({ status: 409, code: "idempotency_key_conflict" });

    expect(await db.getPatient(fx.cleanPatientId)).toBeNull();
    const searchRes = await db.searchPatients(fx.cleanPatientNumber);
    expect(searchRes.some((p) => p.id === fx.cleanPatientId)).toBe(false);
    await expect(
      db.createAppointment({
        patientId: fx.cleanPatientId,
        date: "2027-02-01",
        time: "09:00",
        durationMinutes: 30,
        note: null,
      }),
    ).rejects.toThrow("سلة المحذوفات");
    await expect(
      db.addVisit({
        patientName: "SYN",
        patientPhone: null,
        note: null,
        patientId: fx.cleanPatientId,
      }),
    ).rejects.toThrow("سلة المحذوفات");

    const day32 = new Date(Date.now() + 32 * 24 * 60 * 60 * 1000);
    await expect(
      restoreHrEntityFromOwnerTrashOn(
        pool,
        { trashId: move1.item.trashId, reason: "بدون موافقة استثنائية", idempotencyKey: `rest_fail_${randomUUID()}` },
        { canonicalSession: fx.ownerSession, now: day32 },
      ),
    ).rejects.toMatchObject({ status: 409, code: "trash_window_expired" });

    const patRestored = await restoreHrEntityFromOwnerTrashOn(
      pool,
      {
        trashId: move1.item.trashId,
        reason: "استعادة المريض بعد انقضاء المدة لعدم الحذف التلقائي",
        allowExpiredOverride: true,
        idempotencyKey: `rest_ok_${randomUUID()}`,
      },
      { canonicalSession: fx.ownerSession, now: day32 },
    );
    expect(patRestored.restoredEntityId).toBe(fx.cleanPatientId);
    const reloadedPat = await db.getPatient(fx.cleanPatientId);
    expect(reloadedPat?.patientNumber).toBe(fx.cleanPatientNumber);

    const contractPreview = await previewOwnerHrTrashMoveOn(
      pool,
      { entityKind: "hr_contract", entityId: fx.draftContractId },
      { canonicalSession: fx.ownerSession },
    );
    expect(contractPreview.impactSnapshot.childDraftContractIds).toContain(fx.draftAddendumId);
    const trashedContract = await moveHrEntityToOwnerTrashOn(
      pool,
      {
        entityKind: "hr_contract",
        entityId: fx.draftContractId,
        reason: "نقل مسودة مع ملحق مسودة",
        expectedPreviewDigest: contractPreview.previewDigest,
      },
      { canonicalSession: fx.ownerSession },
    );
    expect(await listContractsWith(pool, undefined).then((r) => r.some((c) => Number(c.id) === fx.draftAddendumId))).toBe(false);
    await restoreHrEntityFromOwnerTrashOn(
      pool,
      { trashId: trashedContract.item.trashId, reason: "استعادة العقد والملحق" },
      { canonicalSession: fx.ownerSession },
    );
    expect(await listContractsWith(pool, undefined).then((r) => r.some((c) => Number(c.id) === fx.draftAddendumId))).toBe(true);

    const labPreview = await previewOwnerHrTrashMoveOn(
      pool,
      { entityKind: "lab_order", entityId: fx.neededLabOrderId },
      { canonicalSession: fx.ownerSession },
    );
    expect(labPreview.eligible).toBe(true);
    const movedLab = await moveHrEntityToOwnerTrashOn(
      pool,
      {
        entityKind: "lab_order",
        entityId: fx.neededLabOrderId,
        reason: "طلب مختبر لم يُرسل",
        expectedPreviewDigest: labPreview.previewDigest,
      },
      { canonicalSession: fx.ownerSession },
    );
    expect((await db.listLabOrders()).some((l) => l.id === fx.neededLabOrderId)).toBe(false);
    await restoreHrEntityFromOwnerTrashOn(
      pool,
      { trashId: movedLab.item.trashId, reason: "استعادة طلب المختبر" },
      { canonicalSession: fx.ownerSession },
    );
    expect((await db.listLabOrders()).some((l) => l.id === fx.neededLabOrderId)).toBe(true);

    // Clean uncommitted hr_staff trash & restore
    const staffPrev = await previewOwnerHrTrashMoveOn(
      pool,
      { entityKind: "hr_staff", entityId: fx.cleanStaffId },
      { canonicalSession: fx.ownerSession },
    );
    expect(staffPrev.eligible).toBe(true);
    const movedStaff = await moveHrEntityToOwnerTrashOn(
      pool,
      {
        entityKind: "hr_staff",
        entityId: fx.cleanStaffId,
        reason: "نقل ملف موظف نظيف للسلة",
        expectedPreviewDigest: staffPrev.previewDigest,
      },
      { canonicalSession: fx.ownerSession },
    );
    await restoreHrEntityFromOwnerTrashOn(
      pool,
      { trashId: movedStaff.item.trashId, reason: "استعادة ملف الموظف بالمعرف الأصلي" },
      { canonicalSession: fx.ownerSession },
    );
    const binAfter = await readOwnerHrTrashBinOn(pool, { canonicalSession: fx.ownerSession });
    expect(binAfter.restoredHistory.some((r) => r.entityKind === "hr_staff" && r.entityId === fx.cleanStaffId)).toBe(true);
  });

  it("rejects stale preview digests (409) and enforces live DB restore conflicts for appointment slot and active visit", async () => {
    const pool = db.getPool();

    const draftPrev = await previewOwnerHrTrashMoveOn(
      pool,
      { entityKind: "hr_contract", entityId: fx.draftContractId },
      { canonicalSession: fx.ownerSession },
    );
    const uc = await pool.connect();
    try {
      const { rows: [previous] } = await uc.query<{ updated_at: Date }>(
        "SELECT updated_at FROM hr_contracts WHERE id = $1",
        [fx.draftContractId],
      );
      await hrContracts.updateContractOn(
        uc,
        fx.draftContractId,
        { title: "عنوان محدّث بعد المعاينة" },
        { userId: fx.ownerUserId, username: "syn.owner.trash", role: "admin" },
      );
      // The new label must invalidate the preview even when timestamps are indistinguishable.
      await uc.query("UPDATE hr_contracts SET updated_at = $1 WHERE id = $2", [previous.updated_at, fx.draftContractId]);
    } finally {
      uc.release();
    }
    await expect(
      moveHrEntityToOwnerTrashOn(
        pool,
        {
          entityKind: "hr_contract",
          entityId: fx.draftContractId,
          reason: "محاولة تنفيذ ببصمة قديمة",
          expectedPreviewDigest: draftPrev.previewDigest,
          idempotencyKey: `stale_${randomUUID()}`,
        },
        { canonicalSession: fx.ownerSession },
      ),
    ).rejects.toMatchObject({ status: 409, code: "stale_preview" });

    const apptPrev = await previewOwnerHrTrashMoveOn(
      pool,
      { entityKind: "appointment", entityId: fx.cleanAppointmentId },
      { canonicalSession: fx.ownerSession },
    );
    const trashedAppt = await moveHrEntityToOwnerTrashOn(
      pool,
      {
        entityKind: "appointment",
        entityId: fx.cleanAppointmentId,
        reason: "اختبار تعارض الاستعادة للمواعيد",
        expectedPreviewDigest: apptPrev.previewDigest,
      },
      { canonicalSession: fx.ownerSession },
    );
    await pool.query(
      `INSERT INTO appointments (patient_id, scheduled_date, scheduled_time, duration_minutes, doctor_id, chair_no, status)
       VALUES ($1, $2, '10:00', 30, $3, 1, 'booked')`,
      [fx.cleanPatientId, fx.slotConflictAppointmentDate, fx.doctorPartyId],
    );
    await expect(
      restoreHrEntityFromOwnerTrashOn(
        pool,
        { trashId: trashedAppt.item.trashId, reason: "يجب رفض الاستعادة لوجود تعارض" },
        { canonicalSession: fx.ownerSession },
      ),
    ).rejects.toMatchObject({ status: 409, code: "restore_conflict" });

    const visitPrev = await previewOwnerHrTrashMoveOn(
      pool,
      { entityKind: "visit", entityId: fx.cleanVisitId },
      { canonicalSession: fx.ownerSession },
    );
    const trashedVisit = await moveHrEntityToOwnerTrashOn(
      pool,
      {
        entityKind: "visit",
        entityId: fx.cleanVisitId,
        reason: "اختبار تعارض الاستعادة للزيارة",
        expectedPreviewDigest: visitPrev.previewDigest,
      },
      { canonicalSession: fx.ownerSession },
    );
    await db.addVisit({
      patientName: "SYN مريض بتاريخ مالي وسريري",
      patientPhone: "770000102",
      note: "زيارة بديلة",
      patientId: fx.clinicalPatientId,
      doctorId: fx.doctorPartyId,
    });
    await expect(
      restoreHrEntityFromOwnerTrashOn(
        pool,
        { trashId: trashedVisit.item.trashId, reason: "يجب رفض الاستعادة لوجود زيارة نشطة" },
        { canonicalSession: fx.ownerSession },
      ),
    ).rejects.toMatchObject({ status: 409, code: "restore_conflict" });
  });

  it("enforces separate honest accounting alternatives for invoice, payment (counter-receipt), and expense (counter-voucher + payroll block)", async () => {
    const pool = db.getPool();

    const invPrev = await previewOwnerHrTrashMoveOn(
      pool,
      { entityKind: "invoice", entityId: fx.invoiceId },
      { canonicalSession: fx.ownerSession },
    );
    expect(invPrev.eligible).toBe(false);
    expect(invPrev.recommendedAlternative).toBe("void_or_correct");

    const payPrev = await previewOwnerHrTrashMoveOn(
      pool,
      { entityKind: "payment", entityId: fx.paymentId },
      { canonicalSession: fx.ownerSession },
    );
    expect(payPrev.eligible).toBe(false);
    expect(payPrev.recommendedAlternative).toBe("reverse_counter_entry");

    const expPrev = await previewOwnerHrTrashMoveOn(
      pool,
      { entityKind: "expense", entityId: fx.expenseId },
      { canonicalSession: fx.ownerSession },
    );
    expect(expPrev.eligible).toBe(false);
    expect(expPrev.recommendedAlternative).toBe("void_counter_voucher");

    const payrollExpPrev = await previewOwnerHrTrashMoveOn(
      pool,
      { entityKind: "expense", entityId: fx.payrollExpenseId },
      { canonicalSession: fx.ownerSession },
    );
    expect(payrollExpPrev.eligible).toBe(false);
    expect(payrollExpPrev.blockers.some((b) => b.code === "payroll_expense_must_reverse_via_payroll")).toBe(true);

    const payVoid = await db.correctPayment({
      paymentId: fx.paymentId,
      reason: "إبطال سند قبض بقيد عكسي",
      actor: "syn.owner.trash",
      actorRole: "admin",
      replacement: null,
    });
    expect(payVoid.reason).toBeNull();
    const { rows: payRows } = await pool.query<{ kind: string; amount_minor: string }>(
      `SELECT kind, amount_minor FROM payments WHERE patient_id = $1`,
      [fx.clinicalPatientId],
    );
    const netCashbox = payRows.reduce(
      (sum, r) => sum + (r.kind === "refund" ? -Number(r.amount_minor) : Number(r.amount_minor)),
      0,
    );
    expect(netCashbox).toBe(0);

    const expVoid = await db.voidExpense(fx.expenseId, {
      actor: "syn.owner.trash",
      actorRole: "admin",
      reason: "إبطال صرف نثري تجريبي",
    });
    expect(expVoid.ok).toBe(true);
    const { rows: expRows } = await pool.query<{ amount_minor: string }>(
      `SELECT amount_minor FROM expenses WHERE id IN ($1, $2)`,
      [fx.expenseId, expVoid.voidedId],
    );
    expect(expRows.reduce((s, r) => s + Number(r.amount_minor), 0)).toBe(0);

    await expect(
      db.voidExpense(fx.payrollExpenseId, {
        actor: "syn.owner.trash",
        actorRole: "admin",
        reason: "يجب أن يُرفض إبطال صرف المسير من الصندوق",
      }),
    ).rejects.toThrow("الموظفين");
  });
});

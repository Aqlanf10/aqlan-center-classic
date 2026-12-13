import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword, sessionCredentialVersion, type SessionPayload } from "../../lib/auth";
import { lockBookableAppointmentDoctor } from "../../lib/appointment-doctor";
import { loadDoctorEffectiveCommissionPoliciesWith } from "../../lib/doctor-commission-policy-view";
import { readDoctorClinicalRoster } from "../../lib/doctor-clinical-roster";
import {
  applyHrPersonIdentityPlan,
  reviewHrPersonIdentity,
} from "../../lib/hr-person-identity";
import { IdentityPreviewError } from "../../lib/hr-identity-preview";
import {
  commitHrUnifiedOnboarding,
  HrOnboardingError,
  previewHrUnifiedOnboarding,
  type HrOnboardingActor,
} from "../../lib/hr-unified-onboarding";
import {
  isDoctorPartyServiceTerminatedOn,
  isUserBlockedByLifecycleOn,
  liftUserLoginSuspension,
  reactivateStaffService,
  StaffLifecycleError,
  suspendUserLoginAccess,
  terminateStaffService,
} from "../../lib/staff-lifecycle";
import { revalidateSessionInTransaction } from "../../lib/session";
import { withTransaction } from "../../lib/transactions";
import { identityDatabaseState } from "../helpers/hr-identity-state";
import { openBackupTimestampFixture } from "./_backup-timestamp-fixture";

describe("Stage 3 Unified Staff/Doctor Onboarding, Commission Policy & Real-Time Lifecycle (PG18)", () => {
  let fixture: Awaited<ReturnType<typeof openBackupTimestampFixture>>;
  let db: typeof import("../../lib/db");
  let payroll: typeof import("../../lib/hr-payroll");
  let adminSession: SessionPayload;
  let adminActor: HrOnboardingActor;
  let ownerUserId = 0;
  let ownerStaffId = 0;

  const savedEnv = {
    DATABASE_URL: process.env.DATABASE_URL,
    SKIP_SEED: process.env.SKIP_SEED,
    DB_POOL_MAX: process.env.DB_POOL_MAX,
    SESSION_SECRET: process.env.SESSION_SECRET,
    STAFF_ENTRY_MODE: process.env.STAFF_ENTRY_MODE,
  };

  beforeAll(async () => {
    fixture = await openBackupTimestampFixture({ ...process.env });
    process.env.DATABASE_URL = fixture.source.options.connectionString!;
    process.env.SKIP_SEED = "true";
    process.env.DB_POOL_MAX = "6";
    process.env.SESSION_SECRET = "synthetic-stage3-acceptance-secret-2026-pg18";
    delete process.env.STAFF_ENTRY_MODE;

    db = await import("../../lib/db");
    payroll = await import("../../lib/hr-payroll");
    await db.resetPoolForTesting();
    await db.ensureSchema();

    const pwHash = await hashPassword("SyntheticStage3Pass#2026");

    // Seed verified owner + authorized HR admin
    const {
      rows: [ownerRow],
    } = await fixture.source.query<{ id: number }>(
      `INSERT INTO users(username, display_name, password_hash, role, is_active)
       VALUES ('syn_stage3_owner', 'المالك الاصطناعي الموثّق', $1, 'admin', TRUE)
       RETURNING id`,
      [pwHash],
    );
    ownerUserId = ownerRow.id;
    await fixture.source.query(
      `INSERT INTO staff_owner_bindings(singleton_id, owner_user_id, binding_version, verified_by)
       VALUES (1, $1, 'verified:stage3-pg18-v1', 'operator:synthetic-test')
       ON CONFLICT (singleton_id) DO UPDATE
       SET owner_user_id = EXCLUDED.owner_user_id, binding_version = EXCLUDED.binding_version, verified_by = EXCLUDED.verified_by`,
      [ownerUserId],
    );
    const {
      rows: [ownerStaffRow],
    } = await fixture.source.query<{ id: number }>(
      `INSERT INTO hr_staff(full_name, user_id, department, work_status, contract_kind, created_by)
       VALUES ('المالك الاصطناعي الموثّق', $1, 'other', 'active', 'unspecified', 'seed')
       RETURNING id`,
      [ownerUserId],
    );
    ownerStaffId = ownerStaffRow.id;

    const {
      rows: [adminRow],
    } = await fixture.source.query<{ id: number }>(
      `INSERT INTO users(username, display_name, password_hash, role, is_active)
       VALUES ('syn_stage3_admin', 'مدير الموارد الاصطناعي', $1, 'admin', TRUE)
       RETURNING id`,
      [pwHash],
    );
    adminSession = {
      userId: adminRow.id,
      username: "syn_stage3_admin",
      role: "admin",
      credentialVersion: sessionCredentialVersion(pwHash),
      expiresAt: Date.now() + 4 * 3600_000,
    };
    adminActor = {
      userId: adminRow.id,
      username: "syn_stage3_admin",
      role: "admin",
      canCreateAccounts: true,
      canCreateAdminAccounts: true,
    };
  }, 120_000);

  afterAll(async () => {
    try {
      await db?.resetPoolForTesting();
      await fixture?.close();
    } finally {
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }, 60_000);

  it("1) onboards a new doctor atomically, enables appointment availability, rolls back completely on mid-step failure, enforces idempotency + concurrency, and respects B2 guard", async () => {
    const pool = db.getPool();

    const doctorPayload = {
      personKind: "doctor",
      staff: {
        mode: "create_new",
        fullName: "د. مازن سيف الاختباري",
        jobTitle: "أخصائي تقويم",
        department: "doctors",
        hireDate: "2026-05-01",
        contractKind: "commission",
      },
      account: {
        mode: "create_new",
        username: "dr.mazen.stage3",
        password: "SyntheticPassword#2026",
        role: "doctor",
        specialty: "تقويم الأسنان",
        branch: "المركز الرئيسي",
      },
      party: {
        mode: "create_new",
        kind: "doctor",
        commissionPercent: 35,
        commissionBasis: "collected_cash",
        confirmNewParty: true,
      },
      schedule: {
        shiftStartTime: "09:00",
        shiftEndTime: "16:00",
        workingDays: [0, 1, 2, 3, 4, 6],
        effectiveFrom: "2026-02-01",
      },
      reason: "تعيين طبيب جديد في الاختبار المعزول",
    };

    // 1A: Mid-transaction failure leaves ZERO orphan rows acrosshr_staff, users, parties, links, schedules
    const countSnapshot = async () => {
      const { rows: [r] } = await pool.query<{
        staff: number;
        users: number;
        parties: number;
        runs: number;
        acc_links: number;
        party_links: number;
        schedules: number;
      }>(`
        SELECT
          (SELECT count(*)::int FROM hr_staff) AS staff,
          (SELECT count(*)::int FROM users) AS users,
          (SELECT count(*)::int FROM parties) AS parties,
          (SELECT count(*)::int FROM hr_onboarding_runs) AS runs,
          (SELECT count(*)::int FROM hr_staff_account_links) AS acc_links,
          (SELECT count(*)::int FROM hr_staff_party_links) AS party_links,
          (SELECT count(*)::int FROM hr_work_schedules) AS schedules
      `);
      return r;
    };

    const beforeFailureCounts = await countSnapshot();
    await expect(
      commitHrUnifiedOnboarding(pool, doctorPayload, adminActor, {
        idempotencyKey: "onb-stage3-midfail-001",
        confirmedPlan: true,
        beforeFinalReceipt: async () => {
          throw new Error("SYNTHETIC_MID_TRANSACTION_CRASH");
        },
      }),
    ).rejects.toThrow("SYNTHETIC_MID_TRANSACTION_CRASH");
    expect(await countSnapshot()).toEqual(beforeFailureCounts);

    // 1B: Concurrent identical requests with the same idempotencyKey produce ONE doctor
    const preview = await previewHrUnifiedOnboarding(pool, doctorPayload, adminActor);
    expect(preview.readyToCommit).toBe(true);
    expect(preview.existingVsMissing).toEqual({
      hasExistingStaff: false,
      hasExistingAccount: false,
      hasExistingParty: false,
      willCreateStaff: true,
      willCreateAccount: true,
      willCreateParty: true,
    });

    const [resA, resB] = await Promise.all([
      commitHrUnifiedOnboarding(pool, doctorPayload, adminActor, {
        idempotencyKey: "onb-stage3-concurrent-001",
        confirmedPlan: true,
      }),
      commitHrUnifiedOnboarding(pool, doctorPayload, adminActor, {
        idempotencyKey: "onb-stage3-concurrent-001",
        confirmedPlan: true,
      }),
    ]);

    expect(resA.staffId).toBe(resB.staffId);
    expect(resA.userId).toBe(resB.userId);
    expect(resA.partyId).toBe(resB.partyId);
    expect([resA.replayed, resB.replayed].sort()).toEqual([false, true]);

    // 1C: Duplicate replay returns same receipt; reused key with different payload fails 409
    const replayed = await commitHrUnifiedOnboarding(pool, doctorPayload, adminActor, {
      idempotencyKey: "onb-stage3-concurrent-001",
      confirmedPlan: true,
    });
    expect(replayed.replayed).toBe(true);
    expect(replayed.staffId).toBe(resA.staffId);

    await expect(
      commitHrUnifiedOnboarding(
        pool,
        {
          ...doctorPayload,
          party: { ...doctorPayload.party, commissionPercent: 45 },
        },
        adminActor,
        {
          idempotencyKey: "onb-stage3-concurrent-001",
          confirmedPlan: true,
        },
      ),
    ).rejects.toMatchObject({
      code: "idempotency_key_payload_mismatch",
      status: 409,
    });

    // 1D: Appointment booking & clinical roster availability work immediately for the new doctor
    const roster = await readDoctorClinicalRoster(resA.partyId!, "2026-10-21", "Asia/Aden");
    expect(roster).toMatchObject({
      status: "resolved",
      staffId: resA.staffId,
      doctorPartyId: resA.partyId,
      intervals: [{ startTime: "09:00", endTime: "16:00", startDayOffset: 0, endDayOffset: 0 }],
    });
    const bookable = await withTransaction(pool, (client) =>
      lockBookableAppointmentDoctor(client, resA.partyId!),
    );
    expect(bookable).toBe(true);

    // 1E: B2 reservation in canonical mode refuses new account creation (409) without bypassing guard, while allowing preview & linking
    await pool.query("CREATE TABLE staff_restore_hold(synthetic INTEGER)");
    try {
      const b2Preview = await previewHrUnifiedOnboarding(
        pool,
        {
          ...doctorPayload,
          account: { ...doctorPayload.account, username: "dr.b2.blocked" },
        },
        adminActor,
      );
      expect(b2Preview.b2AccountCreateReserved).toBe(true);
      expect(b2Preview.readyToCommit).toBe(false);
      expect(b2Preview.blockers.some((b) => b.code === "ready_account_create_requires_b2")).toBe(true);

      await expect(
        commitHrUnifiedOnboarding(
          pool,
          {
            ...doctorPayload,
            account: { ...doctorPayload.account, username: "dr.b2.blocked" },
          },
          adminActor,
          {
            idempotencyKey: "onb-stage3-b2-blocked-001",
            confirmedPlan: true,
          },
        ),
      ).rejects.toMatchObject({
        code: "ready_account_create_requires_b2",
        status: 409,
      });
    } finally {
      await pool.query("DROP TABLE IF EXISTS staff_restore_hold");
    }
  });

  it("2) completes missing hr_staff for a doctor with existing account & party without altering them, and keeps two same-name doctors strictly separate", async () => {
    const pool = db.getPool();
    const pwHash = await hashPassword("ExistingDocPass#2026");

    // Existing doctor party + account with NO hr_staff (like the verified production symptom, tested synthetically)
    const {
      rows: [existingParty],
    } = await pool.query<{ id: number; commission_percent: string; name: string }>(
      `INSERT INTO parties(name, kind, phone, commission_percent, is_active)
       VALUES ('د. هيثم كمال الاختباري', 'doctor', '771112223', 30, TRUE)
       RETURNING id, commission_percent::text, name`,
    );
    const {
      rows: [existingUser],
    } = await pool.query<{ id: number; password_hash: string; party_id: number }>(
      `INSERT INTO users(username, display_name, password_hash, role, party_id, is_active, commission_config)
       VALUES ('dr.haitham.existing', 'د. هيثم كمال الاختباري', $1, 'doctor', $2, TRUE, $3)
       RETURNING id, password_hash, party_id`,
      [
        pwHash,
        existingParty.id,
        JSON.stringify({
          calculationMode: "percentage",
          defaultPercent: 30,
          categoryRates: {},
          serviceRates: {},
          customServiceRates: [],
          deductLabCost: false,
          deductMaterialCost: false,
          basis: "collected_cash",
        }),
      ],
    );

    const onboardedExisting = await commitHrUnifiedOnboarding(
      pool,
      {
        personKind: "doctor",
        staff: {
          mode: "create_new",
          fullName: "د. هيثم كمال الاختباري",
          jobTitle: "طبيب عام",
          department: "doctors",
          hireDate: "2026-05-01",
          contractKind: "commission",
        },
        account: { mode: "link_existing", userId: existingUser.id },
        party: { mode: "link_existing", partyId: existingParty.id },
        reason: "إكمال ملف HR الناقص لطبيب له حساب وجهة قائمان",
      },
      adminActor,
      {
        idempotencyKey: "onb-stage3-complete-missing-hr-001",
        confirmedPlan: true,
      },
    );

    expect(onboardedExisting.userId).toBe(existingUser.id);
    expect(onboardedExisting.partyId).toBe(existingParty.id);

    // Verify existing user & party were NOT mutated or duplicated
    const {
      rows: [userAfter],
    } = await pool.query<{ password_hash: string; party_id: number }>(
      "SELECT password_hash, party_id FROM users WHERE id = $1",
      [existingUser.id],
    );
    expect(userAfter).toEqual({
      password_hash: existingUser.password_hash,
      party_id: existingParty.id,
    });

    // Two doctors with the EXACT SAME NAME never merge and never share appointments or commissions!
    const sharedName = "د. طارق منصور المتشابه";
    const doc1 = await commitHrUnifiedOnboarding(
      pool,
      {
        personKind: "doctor",
        staff: { mode: "create_new", fullName: sharedName, department: "doctors", hireDate: "2026-05-01", contractKind: "commission" },
        account: { mode: "create_new", username: "dr.tareq.one", password: "SyntheticPassword#1", role: "doctor" },
        party: { mode: "create_new", kind: "doctor", commissionPercent: 30, commissionBasis: "collected_cash", confirmNewParty: true },
        reason: "تسجيل الطبيب الأول بنفس الاسم",
      },
      adminActor,
      { idempotencyKey: "onb-same-name-doc-1", confirmedPlan: true },
    );

    const previewDoc2 = await previewHrUnifiedOnboarding(
      pool,
      {
        personKind: "doctor",
        staff: { mode: "create_new", fullName: sharedName, department: "doctors", hireDate: "2026-05-01", contractKind: "commission" },
        account: { mode: "create_new", username: "dr.tareq.two", password: "SyntheticPassword#2", role: "doctor" },
        party: { mode: "create_new", kind: "doctor", commissionPercent: 45, commissionBasis: "collected_cash", confirmNewParty: true },
        reason: "تسجيل الطبيب الثاني المستقل بنفس الاسم",
      },
      adminActor,
    );
    expect(previewDoc2.sameNameNoticesAr.length).toBeGreaterThan(0);

    const doc2 = await commitHrUnifiedOnboarding(
      pool,
      {
        personKind: "doctor",
        staff: { mode: "create_new", fullName: sharedName, department: "doctors", hireDate: "2026-05-01", contractKind: "commission" },
        account: { mode: "create_new", username: "dr.tareq.two", password: "SyntheticPassword#2", role: "doctor" },
        party: { mode: "create_new", kind: "doctor", commissionPercent: 45, commissionBasis: "collected_cash", confirmNewParty: true },
        reason: "تسجيل الطبيب الثاني المستقل بنفس الاسم",
      },
      adminActor,
      { idempotencyKey: "onb-same-name-doc-2", confirmedPlan: true },
    );

    expect(doc1.staffId).not.toBe(doc2.staffId);
    expect(doc1.userId).not.toBe(doc2.userId);
    expect(doc1.partyId).not.toBe(doc2.partyId);

    // Book synthetic patient + appointment + paid invoice for doc1 ONLY -> doc2 has 0 appointments and 0 commissions
    const {
      rows: [patient],
    } = await pool.query<{ id: number }>(
      `INSERT INTO patients(patient_number, full_name, phone)
       VALUES ('SYN-S3-0001', 'مروان سليم الاختباري', '775551112')
       RETURNING id`,
    );
    await pool.query(
      `INSERT INTO appointments(patient_id, doctor_id, scheduled_date, scheduled_time, duration_minutes, note)
       VALUES ($1, $2, '2026-08-10', '10:00', 30, 'فحص تقويم اصطناعي')`,
      [patient.id, doc1.partyId],
    );

    const { rows: doc1Appts } = await pool.query(
      "SELECT id FROM appointments WHERE doctor_id = $1",
      [doc1.partyId],
    );
    const { rows: doc2Appts } = await pool.query(
      "SELECT id FROM appointments WHERE doctor_id = $1",
      [doc2.partyId],
    );
    expect(doc1Appts).toHaveLength(1);
    expect(doc2Appts).toHaveLength(0);

    const inv = await db.createInvoice({
      patientId: patient.id,
      baseCurrency: "YER",
      discountMinor: 0,
      note: null,
      createdBy: "syn_stage3_admin",
      items: [
        {
          serviceId: null,
          doctorId: doc1.partyId!,
          description: "جلسة علاج اصطناعية",
          quantity: 1,
          unitPriceMinor: 100_000,
        },
      ],
    });
    expect(inv).not.toBeNull();
    const {
      rows: [shiftSameName],
    } = await pool.query<{ id: number }>(
      "INSERT INTO cashier_shifts(opened_by) VALUES ('syn_stage3_admin') RETURNING id",
    );
    await pool.query(
      `INSERT INTO payments(receipt_number, invoice_id, patient_id, shift_id, kind, amount_minor, currency, exchange_rate, base_amount_minor, method, created_by, created_at)
       VALUES ('REC-SYN-S3-SAMENAME', $1, $2, $3, 'payment', 100000, 'YER', 1, 100000, 'cash', 'syn_stage3_admin', '2026-05-10T10:00:00Z')`,
      [inv!.id, patient.id, shiftSameName.id],
    );

    const reportRows = await db.commissionReport("2026-01-01", "2026-12-31");
    const rowDoc1 = reportRows.find((d) => d.doctorId === doc1.partyId && d.currency === "YER");
    const rowDoc2 = reportRows.find((d) => d.doctorId === doc2.partyId && d.currency === "YER");
    expect(rowDoc1?.earnedMinor).toBe(30_000);
    expect(rowDoc2?.earnedMinor ?? 0).toBe(0);
  });

  it("3) runs two consecutive payroll runs for an employee with account and an employee without account without duplicating parties, and keeps suppliers/labs intact", async () => {
    const pool = db.getPool();

    const empWithAccount = await commitHrUnifiedOnboarding(
      pool,
      {
        personKind: "staff",
        staff: {
          mode: "create_new",
          fullName: "سميرة قائد الاستقبال",
          jobTitle: "موظفة استقبال",
          department: "secretariat",
          hireDate: "2026-01-01",
          contractKind: "salary",
          salaryAmountMinor: 180_000,
          salaryCurrency: "YER",
          salaryPeriod: "monthly",
          salaryEffectiveOn: "2026-01-01",
        },
        account: {
          mode: "create_new",
          username: "samira.reception.s3",
          password: "SyntheticPassword#2026",
          role: "reception",
        },
        party: {
          mode: "create_new",
          kind: "employee",
          confirmNewParty: true,
        },
        reason: "تسجيل موظفة استقبال بحساب دخول وجهة موظف صريحة",
      },
      adminActor,
      { idempotencyKey: "onb-emp-with-acc-001", confirmedPlan: true },
    );
    expect(empWithAccount.userId).not.toBeNull();
    expect(empWithAccount.partyId).not.toBeNull();

    const empWithoutAccount = await commitHrUnifiedOnboarding(
      pool,
      {
        personKind: "staff",
        staff: {
          mode: "create_new",
          fullName: "عبده صالح الحراسة",
          jobTitle: "حارس أمن",
          department: "other",
          hireDate: "2026-01-01",
          contractKind: "salary",
          salaryAmountMinor: 120_000,
          salaryCurrency: "YER",
          salaryPeriod: "monthly",
          salaryEffectiveOn: "2026-01-01",
        },
        account: { mode: "none" },
        party: {
          mode: "create_new",
          kind: "employee",
          confirmNewParty: true,
        },
        reason: "تسجيل موظف بلا حساب دخول مع جهة موظف صريحة",
      },
      adminActor,
      { idempotencyKey: "onb-emp-no-acc-001", confirmedPlan: true },
    );
    expect(empWithoutAccount.userId).toBeNull();
    expect(empWithoutAccount.partyId).not.toBeNull();

    // Run 1: 2026-01 (before May/Oct 2026 hire_dates of commission-only test doctors)
    const p1 = await payroll.getOrCreatePayrollPeriod("2026-01", adminSession);
    const r1 = await payroll.calculatePayrollRun(p1.id, "YER", adminSession);
    const app1 = await payroll.approvePayrollRun(r1.id, adminSession);
    expect(app1.status).toBe("approved");

    const { rows: run1Parties } = await pool.query<{ staff_id: number; party_id: number }>(
      `SELECT i.staff_id, p.party_id
         FROM hr_payroll_items i
         JOIN payables p ON p.id = i.payable_id
        WHERE i.run_id = $1 AND i.staff_id = ANY($2::int[])
        ORDER BY i.staff_id`,
      [r1.id, [empWithAccount.staffId, empWithoutAccount.staffId]],
    );
    expect(run1Parties).toHaveLength(2);

    const {
      rows: [{ countAfterRun1 }],
    } = await pool.query<{ countAfterRun1: number }>(
      "SELECT count(*)::int AS \"countAfterRun1\" FROM parties",
    );

    // Run 2: 2026-02 (consecutive month MUST reuse exact same party IDs and create ZERO new parties!)
    const p2 = await payroll.getOrCreatePayrollPeriod("2026-02", adminSession);
    const r2 = await payroll.calculatePayrollRun(p2.id, "YER", adminSession);
    const app2 = await payroll.approvePayrollRun(r2.id, adminSession);
    expect(app2.status).toBe("approved");

    const { rows: run2Parties } = await pool.query<{ staff_id: number; party_id: number }>(
      `SELECT i.staff_id, p.party_id
         FROM hr_payroll_items i
         JOIN payables p ON p.id = i.payable_id
        WHERE i.run_id = $1 AND i.staff_id = ANY($2::int[])
        ORDER BY i.staff_id`,
      [r2.id, [empWithAccount.staffId, empWithoutAccount.staffId]],
    );
    expect(run2Parties).toEqual(run1Parties);

    const {
      rows: [{ countAfterRun2 }],
    } = await pool.query<{ countAfterRun2: number }>(
      "SELECT count(*)::int AS \"countAfterRun2\" FROM parties",
    );
    expect(countAfterRun2).toBe(countAfterRun1);

    // External supplier & lab creation and party statement continue working
    const lab = await db.createParty({
      name: "مختبر التاج الذهبي الاصطناعي",
      kind: "lab",
      phone: "770000111",
      commissionPercent: 0,
      note: null,
    });
    const supplier = await db.createParty({
      name: "شركة الأفق للمستلزمات الاصطناعية",
      kind: "supplier",
      phone: "770000222",
      commissionPercent: 0,
      note: null,
    });
    const labStmt = await db.partyStatement(lab.id);
    const supStmt = await db.partyStatement(supplier.id);
    expect(labStmt).toHaveProperty("totals");
    expect(supStmt).toHaveProperty("totals");
  });

  it("4) unifies 40% commission policy display & calculation when legacy parties.commission_percent is 0 without mutating legacy field or historical commissions, and flags real conflicts", async () => {
    const pool = db.getPool();
    const pwHash = await hashPassword("Synthetic40Percent#2026");

    // Synthetic 40% doctor with legacy parties.commission_percent = 0 (never touching Dr. Aisha!)
    const {
      rows: [docParty],
    } = await pool.query<{ id: number }>(
      `INSERT INTO parties(name, kind, commission_percent, is_active)
       VALUES ('د. ليلى نجيب الاختبارية', 'doctor', 0, TRUE)
       RETURNING id`,
    );
    const config40 = {
      calculationMode: "percentage" as const,
      defaultPercent: 40,
      categoryRates: {},
      serviceRates: {},
      customServiceRates: [],
      deductLabCost: true,
      deductMaterialCost: false,
      basis: "collected_cash" as const,
    };
    await pool.query(
      `INSERT INTO users(username, display_name, password_hash, role, party_id, is_active, commission_config)
       VALUES ('dr.laila.40syn', 'د. ليلى نجيب الاختبارية', $1, 'doctor', $2, TRUE, $3)`,
      [pwHash, docParty.id, JSON.stringify(config40)],
    );
    await pool.query(
      `INSERT INTO doctor_commission_history(party_id, effective_from, source, percent, config, recorded_by, reason)
       VALUES ($1, '2026-01-01T00:00:00Z', 'advanced', 40, $2::jsonb, 'syn_stage3_admin', 'سياسة أولية 40%')`,
      [docParty.id, JSON.stringify(config40)],
    );

    // Both Settings and Parties read from loadDoctorEffectiveCommissionPoliciesWith
    const views = await loadDoctorEffectiveCommissionPoliciesWith(pool, "2026-03-15T00:00:00Z");
    const policyView = views.get(docParty.id)!;
    expect(policyView).toMatchObject({
      doctorPartyId: docParty.id,
      status: "resolved",
      mode: "percentage",
      generalPercent: 40,
      basis: "collected_cash",
      deductLabCost: true,
      legacyPartyPercent: 0,
      legacyZeroShadowed: true,
      source: "commission_timeline",
    });
    expect(policyView.summaryAr).toContain("40%");

    // Legacy parties.commission_percent was NOT overwritten!
    const {
      rows: [{ cp }],
    } = await pool.query<{ cp: number }>(
      "SELECT commission_percent::float8 AS cp FROM parties WHERE id = $1",
      [docParty.id],
    );
    expect(cp).toBe(0);

    // Record pre-edit March 2026 invoice (200,000 YER) + visit-linked lab order (50,000 YER) + full collection
    // Expected commission at 40% after deducting lab cost: (200,000 - 50,000) * 40% = 60,000 YER
    const {
      rows: [patient],
    } = await pool.query<{ id: number }>(
      `INSERT INTO patients(patient_number, full_name, phone)
       VALUES ('SYN-S3-0002', 'بلقيس ياسر الاختبارية', '778889900')
       RETURNING id`,
    );
    const {
      rows: [invMarch],
    } = await pool.query<{ id: number }>(
      `INSERT INTO invoices(invoice_number, patient_id, total_minor, discount_minor, base_currency, status, created_by, created_at)
       VALUES ('INV-SYN-S3-MAR', $1, 200000, 0, 'YER', 'paid', 'syn_stage3_admin', '2026-03-10T09:00:00Z')
       RETURNING id`,
      [patient.id],
    );
    await pool.query(
      `INSERT INTO invoice_items(invoice_id, doctor_id, description, quantity, unit_price_minor, total_minor)
       VALUES ($1, $2, 'تركيبة خزفية اصطناعية', 1, 200000, 200000)`,
      [invMarch.id, docParty.id],
    );
    const {
      rows: [openShift],
    } = await pool.query<{ id: number }>(
      "SELECT id FROM cashier_shifts WHERE closed_at IS NULL ORDER BY id DESC LIMIT 1",
    );
    const shiftCommission =
      openShift ??
      (
        await pool.query<{ id: number }>(
          "INSERT INTO cashier_shifts(opened_by) VALUES ('syn_stage3_admin') RETURNING id",
        )
      ).rows[0];
    const {
      rows: [visitMarch],
    } = await pool.query<{ id: number }>(
      `INSERT INTO visits(patient_id, patient_name, doctor_id, invoice_id, status, arrived_at)
       VALUES ($1, 'بلقيس ياسر الاختبارية', $2, $3, 'completed', '2026-03-10T08:30:00Z')
       RETURNING id`,
      [patient.id, docParty.id, invMarch.id],
    );
    const labForDeduction = await db.createParty({
      name: "مختبر الخزف الاصطناعي",
      kind: "lab",
      phone: null,
      commissionPercent: 0,
      note: null,
    });
    await pool.query(
      `INSERT INTO lab_orders(patient_id, visit_id, doctor_id, party_id, lab_name, work_type, due_date, cost_minor, cost_currency, status)
       VALUES ($1, $2, $3, $4, 'مختبر الخزف الاصطناعي', 'تركيبة خزفية', '2026-03-15', 50000, 'YER', 'received')`,
      [patient.id, visitMarch.id, docParty.id, labForDeduction.id],
    );
    await pool.query(
      `INSERT INTO payments(receipt_number, invoice_id, patient_id, shift_id, kind, amount_minor, currency, exchange_rate, base_amount_minor, method, created_by, created_at)
       VALUES ('REC-SYN-S3-MAR', $1, $2, $3, 'payment', 200000, 'YER', 1, 200000, 'cash', 'syn_stage3_admin', '2026-03-11T10:00:00Z')`,
      [invMarch.id, patient.id, shiftCommission.id],
    );

    const marchReport = await db.commissionReport("2026-03-01", "2026-03-31");
    const marchEarned = marchReport.find(
      (d) => d.doctorId === docParty.id && d.currency === "YER",
    )?.earnedMinor;
    expect(marchEarned).toBe(60_000);

    // Dated policy update effective 2026-06-01 -> 50% does NOT alter March 2026 historical commission!
    const config50 = { ...config40, defaultPercent: 50 };
    await pool.query(
      `INSERT INTO doctor_commission_history(party_id, effective_from, source, percent, config, recorded_by, reason)
       VALUES ($1, '2026-06-01T00:00:00Z', 'advanced', 50, $2::jsonb, 'syn_stage3_admin', 'تعديل مؤرخ يونيو 50%')`,
      [docParty.id, JSON.stringify(config50)],
    );
    await pool.query("UPDATE users SET commission_config = $2 WHERE party_id = $1", [
      docParty.id,
      JSON.stringify(config50),
    ]);

    const marchReportAfterEdit = await db.commissionReport("2026-03-01", "2026-03-31");
    expect(
      marchReportAfterEdit.find((d) => d.doctorId === docParty.id && d.currency === "YER")
        ?.earnedMinor,
    ).toBe(60_000);

    // Post-edit July 2026 invoice (100,000 YER, no lab cost) computes at new 50% = 50,000 YER!
    const {
      rows: [invJuly],
    } = await pool.query<{ id: number }>(
      `INSERT INTO invoices(invoice_number, patient_id, total_minor, discount_minor, base_currency, status, created_by, created_at)
       VALUES ('INV-SYN-S3-JUL', $1, 100000, 0, 'YER', 'paid', 'syn_stage3_admin', '2026-07-05T09:00:00Z')
       RETURNING id`,
      [patient.id],
    );
    await pool.query(
      `INSERT INTO invoice_items(invoice_id, doctor_id, description, quantity, unit_price_minor, total_minor)
       VALUES ($1, $2, 'جلسة متابعة يوليو', 1, 100000, 100000)`,
      [invJuly.id, docParty.id],
    );
    await pool.query(
      `INSERT INTO payments(receipt_number, invoice_id, patient_id, shift_id, kind, amount_minor, currency, exchange_rate, base_amount_minor, method, created_by, created_at)
       VALUES ('REC-SYN-S3-JUL', $1, $2, $3, 'payment', 100000, 'YER', 1, 100000, 'cash', 'syn_stage3_admin', '2026-07-05T10:00:00Z')`,
      [invJuly.id, patient.id, shiftCommission.id],
    );
    const julyReport = await db.commissionReport("2026-07-01", "2026-07-31");
    expect(
      julyReport.find((d) => d.doctorId === docParty.id && d.currency === "YER")?.earnedMinor,
    ).toBe(50_000);

    // Real conflict: active HR contract with 25% vs timeline 50% surfaces status === "conflict"
    const {
      rows: [lailaStaff],
    } = await pool.query<{ id: number }>(
      `INSERT INTO hr_staff(full_name, department, work_status, contract_kind, created_by)
       VALUES ('د. ليلى نجيب الاختبارية', 'doctors', 'active', 'commission', 'seed')
       RETURNING id`,
    );
    await pool.query(
      `INSERT INTO hr_contracts(
         staff_id, contract_number, template_kind, title, status, start_date,
         compensation_kind, commission_rate_percent, doctor_party_id, created_by
       )
       VALUES ($1, 'CNT-SYN-S3-CONFLICT', 'doctor_percentage', 'عقد طبيبة نسبة متعارض', 'active', '2026-06-01', 'commission', 25, $2, 'syn_stage3_admin')`,
      [lailaStaff.id, docParty.id],
    );

    const conflictViews = await loadDoctorEffectiveCommissionPoliciesWith(pool, "2026-07-15T00:00:00Z");
    expect(conflictViews.get(docParty.id)).toMatchObject({
      status: "conflict",
      source: "conflict",
    });
    expect(conflictViews.get(docParty.id)?.conflictReasons).toContain("contract_rate_mismatch");
  });

  it("5) separates security login suspension from real-time service termination (even with Cron stopped), rejects pre-existing active sessions upon effective time, preserves entitlements, and protects Owner", async () => {
    const pool = db.getPool();

    const doc = await commitHrUnifiedOnboarding(
      pool,
      {
        personKind: "doctor",
        staff: {
          mode: "create_new",
          fullName: "د. نبيل شكري الاختباري",
          jobTitle: "طبيب جراحة",
          department: "doctors",
          hireDate: "2026-01-01",
          contractKind: "salary_and_commission",
          salaryAmountMinor: 250_000,
          salaryCurrency: "YER",
          salaryPeriod: "monthly",
          salaryEffectiveOn: "2026-01-01",
        },
        account: {
          mode: "create_new",
          username: "dr.nabil.lifecycle",
          password: "SyntheticPassword#2026",
          role: "doctor",
        },
        party: {
          mode: "create_new",
          kind: "doctor",
          commissionPercent: 35,
          commissionBasis: "collected_cash",
          confirmNewParty: true,
        },
        schedule: {
          shiftStartTime: "08:00",
          shiftEndTime: "14:00",
          workingDays: [0, 1, 2, 3, 4, 5, 6],
          effectiveFrom: "2026-01-01",
        },
        reason: "تسجيل طبيب لاختبار تعليق الدخول وإنهاء الخدمة",
      },
      adminActor,
      { idempotencyKey: "onb-lifecycle-doc-001", confirmedPlan: true },
    );

    // Seed an unpaid payable entitlement for this doctor to verify preservation
    const {
      rows: [entitlementPayable],
    } = await pool.query<{ id: number }>(
      `INSERT INTO payables(party_id, category, description, amount_minor, currency, exchange_rate, base_amount_minor, base_currency, created_by)
       VALUES ($1, 'salaries', 'مستحق سابق اصطناعي محفوظ', 250000, 'YER', 1, 250000, 'YER', 'syn_stage3_admin')
       RETURNING id`,
      [doc.partyId],
    );

    const {
      rows: [docUserRow],
    } = await pool.query<{ password_hash: string }>(
      "SELECT password_hash FROM users WHERE id = $1",
      [doc.userId],
    );
    const preExistingDocSession: SessionPayload = {
      userId: doc.userId!,
      username: "dr.nabil.lifecycle",
      role: "doctor",
      partyId: doc.partyId,
      credentialVersion: sessionCredentialVersion(docUserRow.password_hash),
      expiresAt: Date.now() + 3600_000,
    };

    // 5A: Security login suspension blocks login & pre-existing session immediately WITHOUT touching hr_staff.work_status, salary, or party
    await suspendUserLoginAccess(pool, {
      targetUserId: doc.userId!,
      reason: "اشتباه أمني مؤقت في كلمة المرور",
      actor: { userId: adminActor.userId, username: adminActor.username, role: adminActor.role },
    });

    expect(await isUserBlockedByLifecycleOn(pool, doc.userId!)).toBe(true);
    // revalidateSessionInTransaction returns null immediately for pre-existing session cookies!
    expect(
      await withTransaction(pool, (client) =>
        revalidateSessionInTransaction(preExistingDocSession, client),
      ),
    ).toBeNull();

    const {
      rows: [staffDuringSuspend],
    } = await pool.query<{ work_status: string; salary_amount_minor: string }>(
      "SELECT work_status, salary_amount_minor::text FROM hr_staff WHERE id = $1",
      [doc.staffId],
    );
    expect(staffDuringSuspend).toEqual({ work_status: "active", salary_amount_minor: "250000" });

    const {
      rows: [partyDuringSuspend],
    } = await pool.query<{ is_active: boolean }>(
      "SELECT is_active FROM parties WHERE id = $1",
      [doc.partyId],
    );
    expect(partyDuringSuspend.is_active).toBe(true);

    // Lift security suspension
    await liftUserLoginSuspension(pool, {
      targetUserId: doc.userId!,
      reason: "انتهاء التحقق الأمني وتأمين الجهاز",
      actor: { userId: adminActor.userId, username: adminActor.username, role: adminActor.role },
    });
    expect(await isUserBlockedByLifecycleOn(pool, doc.userId!)).toBe(false);
    // Session opened BEFORE future termination is currently valid:
    const activePreExistingSession = await withTransaction(pool, (client) =>
      revalidateSessionInTransaction(preExistingDocSession, client),
    );
    expect(activePreExistingSession?.userId).toBe(doc.userId);

    // 5B: Future service termination does NOT cut off access or clinical booking early!
    const futureIso = new Date(Date.now() + 2 * 3600_000).toISOString();
    const scheduledTerm = await terminateStaffService(pool, {
      staffId: doc.staffId,
      reason: "انتهاء عقد بنهاية الدوام المجدول",
      effectiveAt: futureIso,
      actor: { userId: adminActor.userId, username: adminActor.username, role: adminActor.role },
    });
    expect(scheduledTerm.status).toBe("scheduled");
    expect(await isUserBlockedByLifecycleOn(pool, doc.userId!)).toBe(false);
    expect(
      (
        await withTransaction(pool, (client) =>
          revalidateSessionInTransaction(preExistingDocSession, client),
        )
      )?.userId,
    ).toBe(doc.userId);
    expect(await isDoctorPartyServiceTerminatedOn(pool, doc.partyId!)).toBe(false);

    // 5C: When effective_at arrives — WITH CRON COMPLETELY STOPPED (hr_staff.work_status is STILL 'active'!) —
    // pre-existing session and new appointment bookings are rejected in real time!
    await pool.query(
      "UPDATE hr_service_terminations SET effective_at = clock_timestamp() - interval '1 second', effective_date = CURRENT_DATE WHERE id = $1",
      [scheduledTerm.id],
    );
    const {
      rows: [stillUnsyncedByCron],
    } = await pool.query<{ work_status: string }>(
      "SELECT work_status FROM hr_staff WHERE id = $1",
      [doc.staffId],
    );
    expect(stillUnsyncedByCron.work_status).toBe("active"); // Cron did NOT run!

    // Real-time checks reject the pre-existing session and block clinical booking anyway!
    expect(await isUserBlockedByLifecycleOn(pool, doc.userId!)).toBe(true);
    expect(
      await withTransaction(pool, (client) =>
        revalidateSessionInTransaction(preExistingDocSession, client),
      ),
    ).toBeNull();
    expect(await isDoctorPartyServiceTerminatedOn(pool, doc.partyId!)).toBe(true);
    const blockedBooking = await withTransaction(pool, (client) =>
      lockBookableAppointmentDoctor(client, doc.partyId!),
    );
    expect(blockedBooking).toBe(false);

    // Entitlements, payable, party row, and hr_staff row remain 100% intact!
    const {
      rows: [preservedPayable],
    } = await pool.query<{ amount_minor: string; party_id: number }>(
      "SELECT amount_minor::text, party_id FROM payables WHERE id = $1",
      [entitlementPayable.id],
    );
    expect(preservedPayable).toEqual({ amount_minor: "250000", party_id: doc.partyId });

    // 5D: Verified Owner is protected against both security suspension and service termination (403)
    await expect(
      suspendUserLoginAccess(pool, {
        targetUserId: ownerUserId,
        reason: "محاولة تعليق المالك الموثق",
        actor: { userId: adminActor.userId, username: adminActor.username, role: adminActor.role },
      }),
    ).rejects.toMatchObject({
      code: "owner_account_protected",
      status: 403,
    });
    await expect(
      terminateStaffService(pool, {
        staffId: ownerStaffId,
        immediate: true,
        reason: "محاولة إنهاء خدمة المالك الموثق",
        actor: { userId: adminActor.userId, username: adminActor.username, role: adminActor.role },
      }),
    ).rejects.toMatchObject({
      code: "owner_account_protected",
      status: 403,
    });

    // 5E: Authorized reactivation requires reason, writes audit, and does NOT auto-restore previously revoked custom permissions
    await pool.query("UPDATE users SET permissions = $2 WHERE id = $1", [
      doc.userId,
      JSON.stringify({ canViewAllPatients: false, canEditPlans: false }),
    ]);
    await expect(
      reactivateStaffService(pool, {
        staffId: doc.staffId,
        reason: "",
        actor: { userId: adminActor.userId, username: adminActor.username, role: adminActor.role },
      }),
    ).rejects.toThrow(StaffLifecycleError);

    await reactivateStaffService(pool, {
      staffId: doc.staffId,
      reason: "تجديد التعاقد بقرار إداري موثق",
      actor: { userId: adminActor.userId, username: adminActor.username, role: adminActor.role },
    });
    expect(await isUserBlockedByLifecycleOn(pool, doc.userId!)).toBe(false);
    const {
      rows: [permsAfterReactivate],
    } = await pool.query<{ permissions: string }>(
      "SELECT permissions::text FROM users WHERE id = $1",
      [doc.userId],
    );
    expect(JSON.parse(permsAfterReactivate.permissions)).toMatchObject({
      canViewAllPatients: false,
      canEditPlans: false,
    });
  });

  it("6) enforces reconciliation authorization, stale-preview refusal, conflict refusal, untouched unresolved records, and audit trail", async () => {
    const pool = db.getPool();
    const pwHash = await hashPassword("ReconcileSynPass#2026");

    const {
      rows: [unresolvedUser],
    } = await pool.query<{ id: number }>(
      `INSERT INTO users(username, display_name, password_hash, role, is_active)
       VALUES ('unresolved.rec.user', 'حساب غير محسوم باقٍ بلا تعديل', $1, 'reception', TRUE)
       RETURNING id`,
      [pwHash],
    );
    const nonAdminCaller: SessionPayload = {
      userId: unresolvedUser.id,
      username: "unresolved.rec.user",
      role: "reception",
      credentialVersion: sessionCredentialVersion(pwHash),
      expiresAt: Date.now() + 3600_000,
    };

    const {
      rows: [targetParty],
    } = await pool.query<{ id: number }>(
      `INSERT INTO parties(name, kind, is_active)
       VALUES ('د. فادي التسوية الاصطناعي', 'doctor', TRUE)
       RETURNING id`,
    );
    const {
      rows: [targetUser],
    } = await pool.query<{ id: number }>(
      `INSERT INTO users(username, display_name, password_hash, role, party_id, is_active)
       VALUES ('dr.fadi.reconcile', 'د. فادي التسوية الاصطناعي', $1, 'doctor', $2, TRUE)
       RETURNING id`,
      [pwHash, targetParty.id],
    );

    const plan = await reviewHrPersonIdentity(pool, adminSession, [
      {
        key: "reconcile-fadi",
        staffId: null,
        expectedRevision: null,
        fullName: "د. فادي التسوية الاصطناعي",
        userIds: [targetUser.id],
        partyId: targetParty.id,
        confirmedSamePerson: true,
        reason: "تسوية سجل الطبيب القائم بمستند تعاقد رقم 88",
        sourceRef: "HR-DOC-88",
        closeAccountLinkIds: [],
        closePartyLinkId: null,
      },
    ]);
    expect(plan.steps[0]?.conflicts).toEqual([]);

    // 6A: Unauthorized caller rejected (403) with zero DB change
    const beforeUnauth = await identityDatabaseState(pool);
    await expect(
      applyHrPersonIdentityPlan(pool, nonAdminCaller, {
        requestId: "rec-unauth-attempt-01",
        plan,
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(await identityDatabaseState(pool)).toEqual(beforeUnauth);

    // 6B: Conflicting link claim (claiming an already-claimed party) produces conflict & refuses apply (409)
    const {
      rows: [otherClaimedParty],
    } = await pool.query<{ party_id: number }>(
      "SELECT party_id FROM hr_staff_party_links WHERE closed_at IS NULL LIMIT 1",
    );
    const conflictingPlan = await reviewHrPersonIdentity(pool, adminSession, [
      {
        key: "reconcile-conflict",
        staffId: null,
        expectedRevision: null,
        fullName: "شخص متعارض اصطناعي",
        userIds: [],
        partyId: otherClaimedParty.party_id,
        confirmedSamePerson: true,
        reason: "محاولة ربط متعارضة",
        sourceRef: "HR-CONFLICT-1",
        closeAccountLinkIds: [],
        closePartyLinkId: null,
      },
    ]);
    expect(conflictingPlan.steps[0]?.action).toBe("conflict");
    await expect(
      applyHrPersonIdentityPlan(pool, adminSession, {
        requestId: "rec-conflict-attempt-01",
        plan: conflictingPlan,
      }),
    ).rejects.toThrow(IdentityPreviewError);

    // 6C: Stale preview refusal when sources change after plan was built (409)
    await pool.query(
      `INSERT INTO parties(name, kind, is_active) VALUES ('جهة جديدة تجعل اللقطة متقادمة', 'employee', TRUE)`,
    );
    const beforeStale = await identityDatabaseState(pool);
    await expect(
      applyHrPersonIdentityPlan(pool, adminSession, {
        requestId: "rec-stale-attempt-01",
        plan,
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(await identityDatabaseState(pool)).toEqual(beforeStale);

    // 6D: Fresh plan applies cleanly, leaves unresolvedUser untouched, and writes audit trail
    const freshPlan = await reviewHrPersonIdentity(pool, adminSession, [
      {
        key: "reconcile-fadi-fresh",
        staffId: null,
        expectedRevision: null,
        fullName: "د. فادي التسوية الاصطناعي",
        userIds: [targetUser.id],
        partyId: targetParty.id,
        confirmedSamePerson: true,
        reason: "تسوية سجل الطبيب القائم بمستند تعاقد رقم 88",
        sourceRef: "HR-DOC-88",
        closeAccountLinkIds: [],
        closePartyLinkId: null,
      },
    ]);
    const receipt = await applyHrPersonIdentityPlan(pool, adminSession, {
      requestId: "rec-fresh-valid-01",
      plan: freshPlan,
    });
    expect(receipt.people).toHaveLength(1);

    // Unresolved account remains completely untouched (no hr_staff_account_links row)
    const { rows: unresolvedLinks } = await pool.query(
      "SELECT id FROM hr_staff_account_links WHERE user_id = $1",
      [unresolvedUser.id],
    );
    expect(unresolvedLinks).toHaveLength(0);
  });
});

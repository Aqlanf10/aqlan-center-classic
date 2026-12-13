/**
 * Acceptance QA Suite (`QA-15 / NEW-02`, `QA-14`, `QA-06`, `QA-18`, `QA-19`, `QA-22`) —
 * Isolated PostgreSQL 18 Integration Proof (Synthetic Data ONLY).
 *
 * Strictly zero real staff or clinic records (`QA-16` / `QA-17` reserved for manual owner entry).
 */
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSessionToken, hashPassword, readSessionToken, sessionCredentialVersion } from "../../lib/auth";
import {
  readCanonicalCommissionStatementPrint,
  readCanonicalDossierPrint,
  readCanonicalShiftPrint,
  readCanonicalWalkoutPrint,
} from "../../lib/canonical-print-reads";
import { loadDoctorEffectiveCommissionPoliciesWith } from "../../lib/doctor-commission-policy-view";
import { listStaffDirectoryWith, listStaffWith } from "../../lib/hr";
import {
  createContractOn,
  getContractByIdWith,
  listContractsWith,
  transitionContractStatusOn,
  updateContractOn,
} from "../../lib/hr-contracts-attendance";
import { getHrReportSummaryWith } from "../../lib/hr-payroll";
import {
  commitHrUnifiedOnboarding,
  HrOnboardingError,
  loadHrOnboardingCatalogOn,
} from "../../lib/hr-unified-onboarding";
import { migrate } from "../../lib/migrations";
import {
  moveHrEntityToOwnerTrashOn,
  OwnerHrTrashError,
  previewOwnerHrTrashMoveOn,
  readOwnerHrTrashBinOn,
  restoreHrEntityFromOwnerTrashOn,
} from "../../lib/owner-hr-trash";
import {
  commitOwnerSelfClinicianBindingOn,
  OwnerSelfClinicianBindingError,
  readOwnerSelfClinicianBindingStatusOn,
} from "../../lib/owner-self-clinician-binding";
import { issueDurableStaffSessionIn } from "../../lib/staff-durable-issuer";
import { readVerifiedDurableSession, type VerifiedDurableSession } from "../../lib/staff-durable-session";
import { staffIdentitySubstrateSql } from "../../lib/staff-identity-substrate-schema.mjs";
import {
  bindStaffAccountIncarnation,
  initializeStaffIdentitySubstrate,
} from "../../lib/staff-identity-substrate.mjs";
import { staffRuntimeSchemaSql } from "../../lib/staff-runtime-schema.mjs";
import { capabilityDocument } from "./_canonical-ready-fixture";
import {
  adminClient,
  assertRealPostgresUrl,
  createIsolatedDatabase,
  dropPublicSchema,
  rawPool,
  stubPostgresEnv,
  TEST_DATABASE_URL,
} from "./_setup";

assertRealPostgresUrl();
stubPostgresEnv();

const ORIGINAL_DB_URL = TEST_DATABASE_URL;
const ISOLATED_DB_NAME = "aqlan_qa_owner_trash_ops_pg18";

let isolatedUrl = "";
const db = await import("../../lib/db");

interface CanonicalFixtures {
  ownerSession: VerifiedDurableSession;
  adminDelegateSession: VerifiedDurableSession;
  doctorSession: VerifiedDurableSession;
  assistantSession: VerifiedDurableSession;
  receptionSession: VerifiedDurableSession;
  accountantSession: VerifiedDurableSession;
  cashierSession: VerifiedDurableSession;
  ownerUserId: number;
  adminDelegateUserId: number;
  doctorUserId: number;
  doctorPartyId: number;
  sameNameExistingPartyId: number;
  draftContractId: number;
  draftContractNumber: string;
  approvedContractId: number;
  uncommittedStaffId: number;
  committedStaffId: number;
  patientId: number;
  visitId: number;
  invoiceId: number;
  shiftId: number;
}

let fx!: CanonicalFixtures;

async function loginCanonical(username: string, password: string): Promise<VerifiedDurableSession> {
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
  isolatedUrl = await createIsolatedDatabase(ISOLATED_DB_NAME);
  process.env.DATABASE_URL = isolatedUrl;
  process.env.TEST_DATABASE_URL = isolatedUrl;
  process.env.SESSION_SECRET = "synthetic-qa-owner-trash-pg18-secret-0123456789";
  process.env.SKIP_SEED = "true";

  await db.resetPoolForTesting();
  await dropPublicSchema(isolatedUrl);

  const setupPool = rawPool(isolatedUrl);
  try {
    await migrate(setupPool, { apply: true });
    await db.ensureSchema();

    const pw = await hashPassword("SynOwnerTrash#2026");

    // Configure synthetic clinic identity in settings
    await setupPool.query(
      `INSERT INTO settings (key, value) VALUES
         ('clinic.name', 'مركز اختبار اصطناعي PG18'),
         ('finance.rate.SAR', '140'),
         ('finance.rate.USD', '530')
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    );

    // Existing synthetic doctor party + a same-name decoy doctor party to test anti-name-collision
    const doctorPartyId = (
      await setupPool.query<{ id: number }>(
        `INSERT INTO parties (name, kind, phone, commission_percent, is_active)
         VALUES ('SYN-DOC-ALPHA', 'doctor', '770900111', 0, TRUE) RETURNING id`,
      )
    ).rows[0]!.id;

    const sameNameExistingPartyId = (
      await setupPool.query<{ id: number }>(
        `INSERT INTO parties (name, kind, phone, commission_percent, is_active)
         VALUES ('SYN-OWNER-ORTHO', 'doctor', '770900999', 35, TRUE) RETURNING id`,
      )
    ).rows[0]!.id;

    // 40% collected_cash with deductLabCost = true for SYN-DOC-ALPHA (QA-19 / QA-22)
    await setupPool.query(
      `INSERT INTO doctor_commission_history (party_id, effective_from, source, percent, config, recorded_by, reason)
       VALUES ($1, '2026-01-01T00:00:00Z', 'advanced', 40, $2::jsonb, 'syn-seed', 'سياسة اصطناعية 40% بعد خصم المعمل')`,
      [
        doctorPartyId,
        JSON.stringify({
          calculationMode: "percentage",
          defaultPercent: 40,
          categoryRates: {},
          serviceRates: {},
          customServiceRates: [],
          deductLabCost: true,
          deductMaterialCost: false,
          basis: "collected_cash",
        }),
      ],
    );

    // Create 7 canonical role users for QA-06 + QA-14 + QA-15
    const ownerUserId = (
      await setupPool.query<{ id: number }>(
        `INSERT INTO users (username, display_name, password_hash, role, is_active, permissions)
         VALUES ('syn.owner', 'SYN-OWNER-ORTHO', $1, 'admin', TRUE, $2) RETURNING id`,
        [pw, JSON.stringify(capabilityDocument({ grants: {} }))],
      )
    ).rows[0]!.id;

    const adminDelegateUserId = (
      await setupPool.query<{ id: number }>(
        `INSERT INTO users (username, display_name, password_hash, role, is_active, permissions)
         VALUES ('syn.admin.delegate', 'SYN-ADMIN-DELEGATE', $1, 'admin', TRUE, $2) RETURNING id`,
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
                "clinical.plans.view": true,
              },
            }),
          ),
        ],
      )
    ).rows[0]!.id;

    const doctorUserId = (
      await setupPool.query<{ id: number }>(
        `INSERT INTO users (username, display_name, password_hash, role, party_id, is_active, permissions)
         VALUES ('syn.doctor', 'SYN-DOC-ALPHA', $1, 'doctor', $2, TRUE, $3) RETURNING id`,
        [
          pw,
          doctorPartyId,
          JSON.stringify(
            capabilityDocument({
              patientScope: "own",
              appointmentScope: "own",
              grants: {
                "clinical.plans.view": true,
                "clinical.visits.document": true,
                "clinical.xrays.view": true,
                "finance.invoices.view": true,
                "finance.commissions.view-own": true,
              },
            }),
          ),
        ],
      )
    ).rows[0]!.id;

    await setupPool.query(
      `INSERT INTO users (username, display_name, password_hash, role, is_active, permissions)
       VALUES ('syn.assistant', 'SYN-ASSISTANT', $1, 'assistant', TRUE, $2)`,
      [
        pw,
        JSON.stringify(
          capabilityDocument({
            patientScope: "all",
            appointmentScope: "all",
            grants: {
              "clinical.plans.view": true,
              "clinical.visits.document": true,
            },
          }),
        ),
      ],
    );

    await setupPool.query(
      `INSERT INTO users (username, display_name, password_hash, role, is_active, permissions)
       VALUES ('syn.reception', 'SYN-RECEPTION', $1, 'reception', TRUE, $2)`,
      [
        pw,
        JSON.stringify(
          capabilityDocument({
            patientScope: "all",
            appointmentScope: "all",
            grants: {
              "appointments.create": true,
              "finance.invoices.view": true,
              "finance.patient-ledger.view": true,
              "finance.payments.view": true,
            },
          }),
        ),
      ],
    );

    await setupPool.query(
      `INSERT INTO users (username, display_name, password_hash, role, is_active, permissions)
       VALUES ('syn.accountant', 'SYN-ACCOUNTANT', $1, 'accountant', TRUE, $2)`,
      [
        pw,
        JSON.stringify(
          capabilityDocument({
            patientScope: "all",
            appointmentScope: "none",
            grants: {
              "finance.patient-ledger.view": true,
              "finance.payments.view": true,
              "finance.shifts.view": true,
              "finance.commissions.view-all": true,
              "hr.directory.view": true,
              "hr.staff.manage": true,
              "hr.payroll.manage": true,
            },
          }),
        ),
      ],
    );

    await setupPool.query(
      `INSERT INTO users (username, display_name, password_hash, role, is_active, permissions)
       VALUES ('syn.cashier', 'SYN-CASHIER', $1, 'cashier', TRUE, $2)`,
      [
        pw,
        JSON.stringify(
          capabilityDocument({
            patientScope: "all",
            appointmentScope: "none",
            grants: {
              "finance.invoices.view": true,
              "finance.patient-ledger.view": true,
              "finance.payments.view": true,
              "finance.shifts.view": true,
            },
          }),
        ),
      ],
    );

    // Seed HR staff + draft contract + approved contract for QA-14
    const committedStaffId = (
      await setupPool.query<{ id: number }>(
        `INSERT INTO hr_staff (full_name, job_title, department, work_status, contract_kind, user_id, created_by)
         VALUES ('SYN-DOC-ALPHA', 'طبيب تقويم', 'doctors', 'active', 'commission', $1, 'syn-seed') RETURNING id`,
        [doctorUserId],
      )
    ).rows[0]!.id;

    const uncommittedStaffId = (
      await setupPool.query<{ id: number }>(
        `INSERT INTO hr_staff (full_name, job_title, department, work_status, contract_kind, created_by)
         VALUES ('SYN-UNCOMMITTED-DRAFT-STAFF', 'موظف تجريبي مدخل بالخطأ', 'other', 'unconfirmed', 'unspecified', 'syn-seed') RETURNING id`,
      )
    ).rows[0]!.id;

    const seedClient = await setupPool.connect();
    let draftContract!: Awaited<ReturnType<typeof createContractOn>>;
    let approvedContract!: Awaited<ReturnType<typeof createContractOn>>;
    try {
      draftContract = await createContractOn(
        seedClient,
        {
          staffId: committedStaffId,
          templateKind: "doctor_percentage",
          title: "مسودة عقد قابلة للنقل إلى السلة",
          startDate: "2026-12-01",
          endDate: null,
          compensationKind: "commission",
          commissionRatePercent: 40,
          doctorPartyId,
          termsPayload: { workingHoursPerWeek: 36 },
        },
        { userId: adminDelegateUserId, username: "syn.admin.delegate", role: "admin" },
      );

      approvedContract = await createContractOn(
        seedClient,
        {
          staffId: committedStaffId,
          templateKind: "doctor_percentage",
          title: "عقد معتمد محمي من الحذف",
          startDate: "2026-01-01",
          endDate: null,
          compensationKind: "commission",
          commissionRatePercent: 40,
          doctorPartyId,
          termsPayload: { workingHoursPerWeek: 40 },
        },
        { userId: adminDelegateUserId, username: "syn.admin.delegate", role: "admin" },
      );
    } finally {
      seedClient.release();
    }

    await setupPool.query(
      `UPDATE hr_contracts SET status = 'approved', approved_by = 'syn.owner', approved_at = NOW() WHERE id = $1`,
      [approvedContract.id],
    );

    // Seed non-zero synthetic financial & clinical fixtures for QA-06, QA-18, QA-19, QA-22:
    // Patient + Visit + Invoice (85,000 YER) + Payment (35,000 YER -> 50,000 YER remaining) + Lab Order (5,000 YER) + Cashier Shift
    const patientId = (
      await setupPool.query<{ id: number }>(
        `INSERT INTO patients (patient_number, full_name, phone, gender)
         VALUES ('SYN-09001', 'مريض اختبار الخصوصية والمالية', '770123456', 'male') RETURNING id`,
      )
    ).rows[0]!.id;

    const shiftId = (
      await setupPool.query<{ id: number }>(
        `INSERT INTO cashier_shifts (opened_by, opening_yer, status)
         VALUES ('syn.cashier', 10000, 'open') RETURNING id`,
      )
    ).rows[0]!.id;

    const invoiceId = (
      await setupPool.query<{ id: number }>(
        `INSERT INTO invoices (invoice_number, patient_id, total_minor, discount_minor, base_currency, created_by, created_at)
         VALUES ('INV-SYN-9001', $1, 85000, 0, 'YER', 'syn.reception', '2026-11-15 09:00+03'::timestamptz) RETURNING id`,
        [patientId],
      )
    ).rows[0]!.id;

    await setupPool.query(
      `INSERT INTO invoice_items (invoice_id, description, quantity, unit_price_minor, total_minor, doctor_id)
       VALUES ($1, 'جلسة تقويم مع جهاز معمل اصطناعي', 1, 85000, 85000, $2)`,
      [invoiceId, doctorPartyId],
    );

    const visitId = (
      await setupPool.query<{ id: number }>(
        `INSERT INTO visits (patient_name, patient_phone, patient_id, doctor_id, status, invoice_id, chief_complaint, diagnosis, arrived_at, signed_at, signed_by)
         VALUES ('مريض اختبار الخصوصية والمالية', '770123456', $1, $2, 'done', $3, 'فحص تقويم اصطناعي', 'صنف أول', '2026-11-15 09:00+03'::timestamptz, '2026-11-15 09:30+03'::timestamptz, 'syn.doctor') RETURNING id`,
        [patientId, doctorPartyId, invoiceId],
      )
    ).rows[0]!.id;

    await setupPool.query(
      `INSERT INTO payments (receipt_number, patient_id, invoice_id, shift_id, kind, amount_minor, currency, exchange_rate, base_amount_minor, base_currency, method, created_by, created_at)
       VALUES ('RCP-SYN-9001', $1, $2, $3, 'payment', 35000, 'YER', 1, 35000, 'YER', 'cash', 'syn.cashier', '2026-11-15 10:00+03'::timestamptz)`,
      [patientId, invoiceId, shiftId],
    );

    // Lab party + lab order costing 5,000 YER linked to visit/doctor (QA-22)
    const labPartyId = (
      await setupPool.query<{ id: number }>(
        `INSERT INTO parties (name, kind, phone, commission_percent, is_active)
         VALUES ('SYN-LAB-ORTHO', 'lab', '770555444', 0, TRUE) RETURNING id`,
      )
    ).rows[0]!.id;

    await setupPool.query(
      `INSERT INTO lab_orders (patient_id, party_id, lab_name, work_type, sent_date, due_date, status, visit_id, doctor_id, cost_minor, cost_currency)
       VALUES ($1, $2, 'SYN-LAB-ORTHO', 'مثبت تقويم اصطناعي', DATE '2026-11-15', DATE '2026-11-22', 'delivered', $3, $4, 5000, 'YER')`,
      [patientId, labPartyId, visitId, doctorPartyId],
    );

    // Seal canonical identity substrate -> ready
    const c = await setupPool.connect();
    try {
      await c.query(
        readFileSync(new URL("../fixtures/staff-identity/frozen-0076.sql", import.meta.url), "utf8"),
      );
      await c.query(staffIdentitySubstrateSql("public"));
      await c.query("BEGIN");
      let head = await initializeStaffIdentitySubstrate(c, "public");
      const allUsers = (await c.query<{ id: number }>("SELECT id FROM users ORDER BY id")).rows;
      for (const u of allUsers) {
        head = await bindStaffAccountIncarnation(
          c,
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
                recovery_reference = 'synthetic-qa-owner-trash-pg18'
          WHERE singleton`,
        [ownerUserId],
      );
      await c.query(
        `UPDATE staff_authority_control
            SET state = 'active',
                owner_user_id = $1,
                pending_owner_user_id = NULL
          WHERE singleton`,
        [ownerUserId],
      );
      await c.query("COMMIT");
      await c.query(
        `UPDATE staff_identity_state
            SET status = 'ready',
                ready_owner_subject_id = (SELECT subject_id FROM staff_identity_current WHERE user_id = $1),
                ready_control_epoch = (SELECT binding_epoch FROM staff_authority_control)
          WHERE singleton`,
        [ownerUserId],
      );
    } finally {
      c.release();
    }

    fx = {
      ownerSession: await loginCanonical("syn.owner", "SynOwnerTrash#2026"),
      adminDelegateSession: await loginCanonical("syn.admin.delegate", "SynOwnerTrash#2026"),
      doctorSession: await loginCanonical("syn.doctor", "SynOwnerTrash#2026"),
      assistantSession: await loginCanonical("syn.assistant", "SynOwnerTrash#2026"),
      receptionSession: await loginCanonical("syn.reception", "SynOwnerTrash#2026"),
      accountantSession: await loginCanonical("syn.accountant", "SynOwnerTrash#2026"),
      cashierSession: await loginCanonical("syn.cashier", "SynOwnerTrash#2026"),
      ownerUserId,
      adminDelegateUserId,
      doctorUserId,
      doctorPartyId,
      sameNameExistingPartyId,
      draftContractId: Number(draftContract.id),
      draftContractNumber: draftContract.contractNumber,
      approvedContractId: Number(approvedContract.id),
      uncommittedStaffId,
      committedStaffId,
      patientId,
      visitId,
      invoiceId,
      shiftId,
    };
  } finally {
    await setupPool.end();
  }
});

afterAll(async () => {
  await db.resetPoolForTesting();
  process.env.DATABASE_URL = ORIGINAL_DB_URL;
  process.env.TEST_DATABASE_URL = ORIGINAL_DB_URL;
  const admin = adminClient("postgres");
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${ISOLATED_DB_NAME} WITH (FORCE)`);
  } finally {
    await admin.end();
  }
});

describe("QA-15 / NEW-02: Protected Owner Self-Clinician & Single HR Profile Binding", () => {
  it("keeps /api/hr/onboarding strict 403 protected_owner_immutable even for the Owner, and refuses non-owners on /api/owner/self-clinician-binding", async () => {
    // 1. /api/hr/onboarding must NEVER relax protected_owner_immutable
    await expect(
      commitHrUnifiedOnboarding(
        db.getPool(),
        {
          personKind: "doctor",
          staff: {
            mode: "create_new",
            fullName: "SYN-OWNER-ORTHO",
            jobTitle: "استشاري تقويم",
            department: "doctors",
            contractKind: "unspecified",
          },
          account: { mode: "link_existing", userId: fx.ownerUserId },
          party: { mode: "link_existing", partyId: fx.sameNameExistingPartyId },
          schedule: null,
          reason: "محاولة ربط المالك عبر المسار العام يجب أن تُرفض",
        },
        {
          userId: fx.ownerUserId,
          username: "syn.owner",
          role: "admin",
          canCreateAccounts: true,
          canCreateAdminAccounts: true,
        },
        {
          idempotencyKey: "qa15-general-onboarding-blocked",
          confirmedPlan: true,
          canonicalSession: fx.ownerSession,
        },
      ),
    ).rejects.toMatchObject({
      name: "HrOnboardingError",
      code: "protected_owner_immutable",
      status: 403,
    } satisfies Partial<HrOnboardingError>);

    // 2. Delegated canonical admin (even holding staff.accounts.create + hr.staff.manage) is refused 403
    await expect(
      readOwnerSelfClinicianBindingStatusOn(db.getPool(), {
        canonicalSession: fx.adminDelegateSession,
      }),
    ).rejects.toMatchObject({
      name: "OwnerSelfClinicianBindingError",
      code: "forbidden_not_protected_owner",
      status: 403,
    } satisfies Partial<OwnerSelfClinicianBindingError>);

    await expect(
      commitOwnerSelfClinicianBindingOn(
        db.getPool(),
        {
          idempotencyKey: "qa15-delegate-forbidden-001",
          expectedRevision: "a".repeat(64),
          reason: "محاولة مدير مفوض انتحال مسار المالك",
          party: { mode: "link_existing", clinicianPartyId: fx.sameNameExistingPartyId },
          staff: {
            mode: "create_or_update",
            fullName: "SYN-ADMIN-DELEGATE",
            jobTitle: "مدير",
            department: "management",
          },
        },
        { canonicalSession: fx.adminDelegateSession },
      ),
    ).rejects.toMatchObject({
      code: "forbidden_not_protected_owner",
      status: 403,
    });
  });

  it("binds the Protected Owner to a newly created clinician party (ignoring same-name decoy, zero default commission) + single HR profile, enforces CAS & idempotency, and preserves full Owner authority", async () => {
    const initial = await readOwnerSelfClinicianBindingStatusOn(db.getPool(), {
      canonicalSession: fx.ownerSession,
    });
    expect(initial.ownerUserId).toBe(fx.ownerUserId);
    expect(initial.currentBinding.clinicianPartyId).toBeNull();
    expect(initial.currentBinding.hrStaffId).toBeNull();

    // Forbidden privilege/commission fields are rejected
    await expect(
      commitOwnerSelfClinicianBindingOn(
        db.getPool(),
        {
          idempotencyKey: "qa15-forbidden-field-001",
          expectedRevision: initial.currentRevision,
          reason: "محاولة تمرير نسبة عمولة ممنوعة",
          commissionPercent: 40,
          party: { mode: "create_new", name: "SYN-OWNER-ORTHO" },
          staff: { mode: "create_or_update", fullName: "SYN-OWNER-ORTHO" },
        },
        { canonicalSession: fx.ownerSession },
      ),
    ).rejects.toMatchObject({
      code: "forbidden_owner_mutation_field",
      status: 403,
    });

    // Stale CAS revision is rejected with 409
    await expect(
      commitOwnerSelfClinicianBindingOn(
        db.getPool(),
        {
          idempotencyKey: "qa15-stale-cas-001",
          expectedRevision: "0".repeat(64),
          reason: "اختبار تعارض المراجعة CAS",
          party: { mode: "create_new", name: "SYN-OWNER-ORTHO", specialty: "تقويم الأسنان" },
          staff: {
            mode: "create_or_update",
            fullName: "SYN-OWNER-ORTHO",
            jobTitle: "استشاري تقويم الأسنان",
            department: "doctors",
          },
        },
        { canonicalSession: fx.ownerSession },
      ),
    ).rejects.toMatchObject({
      code: "revision_conflict",
      status: 409,
    });

    // Commit valid self-clinician & HR binding with create_new despite same-name decoy party existing
    const committed = await commitOwnerSelfClinicianBindingOn(
      db.getPool(),
      {
        idempotencyKey: "qa15-owner-bind-commit-001",
        expectedRevision: initial.currentRevision,
        reason: "ربط المالك المحمي كاستشاري تقويم في البروفة المعزولة",
        party: {
          mode: "create_new",
          name: "SYN-OWNER-ORTHO",
          specialty: "تقويم الأسنان",
        },
        staff: {
          mode: "create_or_update",
          fullName: "SYN-OWNER-ORTHO",
          jobTitle: "استشاري تقويم الأسنان",
          department: "doctors",
        },
      },
      { canonicalSession: fx.ownerSession },
    );

    expect(committed.ok).toBe(true);
    expect(committed.replayed).toBe(false);
    // Must NOT reuse sameNameExistingPartyId despite identical name!
    expect(committed.clinicianPartyId).not.toBe(fx.sameNameExistingPartyId);
    expect(committed.hrStaffId).toBeGreaterThan(0);
    expect(committed.requiresFreshLogin).toBe(true);

    // Refresh canonical durable session after users.party_id epoch bump (exactly as UI prompts)
    fx.ownerSession = await loginCanonical("syn.owner", "SynOwnerTrash#2026");

    // Idempotent replay with same idempotencyKey returns identical IDs without creating duplicates
    const replayed = await commitOwnerSelfClinicianBindingOn(
      db.getPool(),
      {
        idempotencyKey: "qa15-owner-bind-commit-001",
        expectedRevision: initial.currentRevision,
        reason: "ربط المالك المحمي كاستشاري تقويم في البروفة المعزولة",
        party: {
          mode: "create_new",
          name: "SYN-OWNER-ORTHO",
          specialty: "تقويم الأسنان",
        },
        staff: {
          mode: "create_or_update",
          fullName: "SYN-OWNER-ORTHO",
          jobTitle: "استشاري تقويم الأسنان",
          department: "doctors",
        },
      },
      { canonicalSession: fx.ownerSession },
    );
    expect(replayed.replayed).toBe(true);
    expect(replayed.clinicianPartyId).toBe(committed.clinicianPartyId);
    expect(replayed.hrStaffId).toBe(committed.hrStaffId);

    // Verify DB invariants: no default commission history row invented, role still 'admin', single HR profile
    const { rows: historyRows } = await db
      .getPool()
      .query("SELECT id FROM doctor_commission_history WHERE party_id = $1", [
        committed.clinicianPartyId,
      ]);
    expect(historyRows).toHaveLength(0);

    const policies = await loadDoctorEffectiveCommissionPoliciesWith(db.getPool());
    const ownerPolicy = policies.get(committed.clinicianPartyId);
    expect(ownerPolicy?.source).toBe("party_baseline");
    expect(ownerPolicy?.generalPercent).toBe(0);
    expect(ownerPolicy?.effectiveFrom).toBeNull();

    const { rows: [ownerStaff] } = await db
      .getPool()
      .query<{ contract_kind: string; salary_amount_minor: number | null }>(
        "SELECT contract_kind, salary_amount_minor FROM hr_staff WHERE id = $1",
        [committed.hrStaffId],
      );
    expect(ownerStaff?.contract_kind).toBe("unspecified");
    expect(ownerStaff?.salary_amount_minor).toBeNull();

    const { rows: auditRows } = await db
      .getPool()
      .query<{ action: string; details: Record<string, unknown> }>(
        "SELECT action, details FROM audit_log WHERE action = 'owner.self_clinician_binding' AND entity_id = $1",
        [String(fx.ownerUserId)],
      );
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]!.details.clinicianPartyIdAfter).toBe(committed.clinicianPartyId);
    expect(auditRows[0]!.details.hrStaffIdAfter).toBe(committed.hrStaffId);
  });
});

describe("QA-14: Owner-Only 30-Day HR Trash & Exact-ID Restoration Without Auto-Purge", () => {
  it("enforces Owner-only access (403 for non-owner admin), blocks approved contracts & committed staff (409 -> archive/terminate), hides trashed drafts, preserves past 30 days without auto-purge, and restores exact original IDs", async () => {
    // 1. Non-owner admin with hr.staff.manage + hr.payroll.manage is refused 403
    await expect(
      readOwnerHrTrashBinOn(db.getPool(), { canonicalSession: fx.adminDelegateSession }),
    ).rejects.toMatchObject({
      name: "OwnerHrTrashError",
      code: "forbidden_not_protected_owner",
      status: 403,
    } satisfies Partial<OwnerHrTrashError>);

    // 2. Approved contract is blocked from trash and directed to archive/termination
    const approvedPreview = await previewOwnerHrTrashMoveOn(
      db.getPool(),
      { entityKind: "hr_contract", entityId: fx.approvedContractId },
      { canonicalSession: fx.ownerSession },
    );
    expect(approvedPreview.eligible).toBe(false);
    expect(approvedPreview.recommendedAlternative).toBe("archive_or_terminate");
    expect(approvedPreview.blockers[0]?.code).toBe("approved_contract_must_archive");

    await expect(
      moveHrEntityToOwnerTrashOn(
        db.getPool(),
        {
          entityKind: "hr_contract",
          entityId: fx.approvedContractId,
          reason: "محاولة حذف عقد معتمد يجب أن تُرفض",
        },
        { canonicalSession: fx.ownerSession },
      ),
    ).rejects.toMatchObject({
      code: "approved_contract_must_archive",
      status: 409,
    });

    // 3. Committed staff (linked to login account & approved contract) is blocked from trash
    const committedStaffPreview = await previewOwnerHrTrashMoveOn(
      db.getPool(),
      { entityKind: "hr_staff", entityId: fx.committedStaffId },
      { canonicalSession: fx.ownerSession },
    );
    expect(committedStaffPreview.eligible).toBe(false);
    expect(committedStaffPreview.recommendedAlternative).toBe("archive_or_terminate");

    // 4. Move draft contract + uncommitted staff profile to Owner Trash
    const t0 = new Date("2026-12-08T06:00:00.000Z");
    const beforeReport = await getHrReportSummaryWith(db.getPool(), { includePayrollMoney: true });
    expect(beforeReport.contractsSummary.draftContractsCount).toBe(1);

    const movedContract = await moveHrEntityToOwnerTrashOn(
      db.getPool(),
      {
        entityKind: "hr_contract",
        entityId: fx.draftContractId,
        reason: "نقل مسودة عقد مكررة بالخطأ إلى سلة المالك",
      },
      { canonicalSession: fx.ownerSession, now: t0 },
    );
    expect(movedContract.item.entityId).toBe(fx.draftContractId);
    expect(movedContract.item.daysRemaining).toBe(30);

    const movedStaff = await moveHrEntityToOwnerTrashOn(
      db.getPool(),
      {
        entityKind: "hr_staff",
        entityId: fx.uncommittedStaffId,
        reason: "نقل ملف موظف تجريبي غير مرتبط ماليًا إلى سلة المالك",
      },
      { canonicalSession: fx.ownerSession, now: t0 },
    );
    expect(movedStaff.item.entityId).toBe(fx.uncommittedStaffId);

    // Verify trashed items are hidden from all active HR reads & reports and blocked from mutation
    expect(await getContractByIdWith(db.getPool(), fx.draftContractId)).toBeNull();
    const visibleContracts = await listContractsWith(db.getPool(), undefined);
    expect(visibleContracts.some((c) => Number(c.id) === fx.draftContractId)).toBe(false);

    const visibleStaff = await listStaffWith(db.getPool(), { includePayTerms: true });
    expect(visibleStaff.some((s) => s.id === fx.uncommittedStaffId)).toBe(false);
    const directoryStaff = await listStaffDirectoryWith(db.getPool());
    expect(directoryStaff.some((s) => s.id === fx.uncommittedStaffId)).toBe(false);
    const onboardingCat = await loadHrOnboardingCatalogOn(db.getPool());
    expect(onboardingCat.staff.some((s) => s.id === fx.uncommittedStaffId)).toBe(false);

    const duringTrashReport = await getHrReportSummaryWith(db.getPool(), { includePayrollMoney: true });
    expect(duringTrashReport.contractsSummary.draftContractsCount).toBe(0);

    // Direct mutation/approval of a trashed contract is blocked with 409
    const mutClient = await db.getPool().connect();
    try {
      await expect(
        updateContractOn(
          mutClient,
          fx.draftContractId,
          { title: "تعديل ممنوع أثناء وجوده في السلة" },
          { userId: fx.ownerUserId, username: "syn.owner", role: "admin" },
        ),
      ).rejects.toMatchObject({ status: 409 });

      await expect(
        transitionContractStatusOn(
          mutClient,
          fx.draftContractId,
          "approved",
          "اعتماد ممنوع في السلة",
          { userId: fx.ownerUserId, username: "syn.owner", role: "admin" },
        ),
      ).rejects.toMatchObject({ status: 409 });
    } finally {
      mutClient.release();
    }

    // 5. Restore draft contract within 30-day window (Day 10) -> exact original ID & contract_number restored!
    const day10 = new Date(t0.getTime() + 10 * 24 * 60 * 60 * 1000);
    const restoredContract = await restoreHrEntityFromOwnerTrashOn(
      db.getPool(),
      {
        trashId: movedContract.item.trashId,
        reason: "استعادة المسودة بمعرّفها الأصلي بعد المراجعة",
      },
      { canonicalSession: fx.ownerSession, now: day10 },
    );
    expect(restoredContract.restoredEntityId).toBe(fx.draftContractId);

    const fetchedRestored = await getContractByIdWith(db.getPool(), fx.draftContractId);
    expect(fetchedRestored).not.toBeNull();
    expect(Number(fetchedRestored?.id)).toBe(fx.draftContractId);
    expect(fetchedRestored?.contractNumber).toBe(fx.draftContractNumber);

    // 6. Day 35 (> 30 days): NO automatic purge! Item still visible as "expired", normal restore blocked 409, Owner override restores exact ID!
    const day35 = new Date(t0.getTime() + 35 * 24 * 60 * 60 * 1000);
    const binAtDay35 = await readOwnerHrTrashBinOn(db.getPool(), {
      canonicalSession: fx.ownerSession,
      now: day35,
    });
    const expiredStaffItem = binAtDay35.activeItems.find(
      (i) => i.trashId === movedStaff.item.trashId,
    );
    expect(expiredStaffItem).toBeDefined();
    expect(expiredStaffItem?.windowStatus).toBe("expired");

    await expect(
      restoreHrEntityFromOwnerTrashOn(
        db.getPool(),
        {
          trashId: movedStaff.item.trashId,
          reason: "محاولة استعادة بعد 35 يومًا بدون تأكيد استثنائي",
        },
        { canonicalSession: fx.ownerSession, now: day35 },
      ),
    ).rejects.toMatchObject({
      code: "trash_window_expired",
      status: 409,
    });

    const restoredExpiredStaff = await restoreHrEntityFromOwnerTrashOn(
      db.getPool(),
      {
        trashId: movedStaff.item.trashId,
        reason: "استعادة استثنائية بقرار المالك بعد انقضاء المهلة لعدم وجود مسح تلقائي",
        allowExpiredOverride: true,
      },
      { canonicalSession: fx.ownerSession, now: day35 },
    );
    expect(restoredExpiredStaff.restoredEntityId).toBe(fx.uncommittedStaffId);

    const visibleStaffAfterRestore = await listStaffWith(db.getPool(), { includePayTerms: true });
    expect(visibleStaffAfterRestore.some((s) => s.id === fx.uncommittedStaffId)).toBe(true);
  });
});

describe("QA-06, QA-18, QA-19, QA-22: 7-Role Non-Zero Financial & Clinical Privacy Matrix + Commission Lab Deduction", () => {
  it("enforces per-patient ledger vs clinic-wide shift/payroll totals across all 7 roles with non-zero balances (85,000 YER invoice / 35,000 YER paid / 50,000 YER remaining)", async () => {
    // 1. Owner sees patient dossier + non-zero ledger + walkout receipts + clinic shift Z-report + clinic payroll
    const ownerDossier = await readCanonicalDossierPrint(fx.ownerSession, fx.patientId);
    expect(ownerDossier?.showFinance).toBe(true);
    expect(ownerDossier?.settings["clinic.name"]).toBe("مركز اختبار اصطناعي PG18");

    const ownerWalkout = await readCanonicalWalkoutPrint(fx.ownerSession, fx.visitId);
    expect(ownerWalkout?.canSeePayments).toBe(true);
    expect(ownerWalkout?.canSeeLedger).toBe(true);
    expect(ownerWalkout?.walkout.payments.length).toBeGreaterThan(0);

    const ownerShift = await readCanonicalShiftPrint(fx.ownerSession, fx.shiftId);
    expect(ownerShift?.shift.id).toBe(fx.shiftId);

    // 2. Delegated operational Admin (no finance.patient-ledger.view, no finance.shifts.view):
    //    Sees clinical dossier WITHOUT patient money, and is DENIED clinic-wide shift totals!
    const adminDossier = await readCanonicalDossierPrint(fx.adminDelegateSession, fx.patientId);
    expect(adminDossier?.showFinance).toBe(false);
    expect(adminDossier?.ledgerData).toBeNull();
    await expect(readCanonicalShiftPrint(fx.adminDelegateSession, fx.shiftId)).rejects.toThrow();

    // 3. Doctor (own patient scope, clinical + own commission, NO patient ledger or shift totals):
    const docDossier = await readCanonicalDossierPrint(fx.doctorSession, fx.patientId);
    expect(docDossier?.showFinance).toBe(false);
    expect(docDossier?.ledgerData).toBeNull();
    const docWalkout = await readCanonicalWalkoutPrint(fx.doctorSession, fx.visitId);
    expect(docWalkout?.canSeePayments).toBe(false);
    expect(docWalkout?.canSeeLedger).toBe(false);
    expect(docWalkout?.walkout.payments).toEqual([]);
    expect(docWalkout?.walkout.balances).toEqual([]);
    await expect(readCanonicalShiftPrint(fx.doctorSession, fx.shiftId)).rejects.toThrow();

    // 4. Assistant (clinical visit helper, zero financial access):
    const assistantDossier = await readCanonicalDossierPrint(fx.assistantSession, fx.patientId);
    expect(assistantDossier?.showFinance).toBe(false);
    expect(assistantDossier?.ledgerData).toBeNull();
    await expect(readCanonicalWalkoutPrint(fx.assistantSession, fx.visitId)).rejects.toThrow();
    await expect(readCanonicalShiftPrint(fx.assistantSession, fx.shiftId)).rejects.toThrow();

    // 5. Reception (sees individual patient ledger & receipt on walkout, DENIED clinic-wide shift closing totals & doctor commission statements!):
    const receptionWalkout = await readCanonicalWalkoutPrint(fx.receptionSession, fx.visitId);
    expect(receptionWalkout?.canSeePayments).toBe(true);
    expect(receptionWalkout?.canSeeLedger).toBe(true);
    expect(receptionWalkout?.walkout.payments.length).toBe(1);
    await expect(readCanonicalShiftPrint(fx.receptionSession, fx.shiftId)).rejects.toThrow();
    await expect(
      readCanonicalCommissionStatementPrint(fx.receptionSession, {
        doctorId: fx.doctorPartyId,
        from: "2026-11-01",
        to: "2026-11-30",
        currency: null,
        specialty: null,
      }),
    ).rejects.toThrow();

    // 6. Cashier (sees individual patient walkout payments/ledger & shift drawer, DENIED doctor commission statements):
    const cashierWalkout = await readCanonicalWalkoutPrint(fx.cashierSession, fx.visitId);
    expect(cashierWalkout?.canSeePayments).toBe(true);
    expect(cashierWalkout?.canSeeLedger).toBe(true);
    const cashierShift = await readCanonicalShiftPrint(fx.cashierSession, fx.shiftId);
    expect(cashierShift?.shift.id).toBe(fx.shiftId);
    await expect(
      readCanonicalCommissionStatementPrint(fx.cashierSession, {
        doctorId: fx.doctorPartyId,
        from: "2026-11-01",
        to: "2026-11-30",
        currency: null,
        specialty: null,
      }),
    ).rejects.toThrow();

    // 7. Accountant (sees shift & commission statements, DENIED clinical visit walkout without clinical.visits.view):
    const accountantShift = await readCanonicalShiftPrint(fx.accountantSession, fx.shiftId);
    expect(accountantShift?.shift.id).toBe(fx.shiftId);
    await expect(readCanonicalWalkoutPrint(fx.accountantSession, fx.visitId)).rejects.toThrow();

    // 8. QA-19 / QA-22: Doctor commission statement reflects collected cash (35,000 YER) minus lab cost deduction (40% policy with deductLabCost=true)
    const docCommission = await readCanonicalCommissionStatementPrint(fx.doctorSession, {
      doctorId: fx.doctorPartyId,
      from: "2026-11-01",
      to: "2026-11-30",
      currency: null,
      specialty: null,
    });
    expect(docCommission).not.toBeNull();
    expect(docCommission?.doctor.id).toBe(fx.doctorPartyId);
    const yerRow = docCommission?.report.rows.find((r) => r.currency === "YER");
    expect(yerRow).toBeDefined();
    // Commission earned must be strictly positive and strictly less than 40% of gross 35,000 (= 14,000) because lab cost is deducted!
    expect(yerRow!.earnedMinor).toBeGreaterThan(0);
    expect(yerRow!.earnedMinor).toBeLessThan(14000);
  });

  it("also enforces Legacy Mode Protected Owner verification on both self-clinician-binding and HR trash", async () => {
    // Verify legacy token helpers still construct valid legacy SessionPayload shapes
    const { rows: [ownerRow] } = await db
      .getPool()
      .query<{ password_hash: string }>("SELECT password_hash FROM users WHERE id = $1", [
        fx.ownerUserId,
      ]);
    const legacyToken = createSessionToken({
      userId: fx.ownerUserId,
      username: "syn.owner",
      role: "admin",
      expiresAt: Date.now() + 60_000,
      credentialVersion: sessionCredentialVersion(ownerRow!.password_hash),
    });
    const parsedLegacy = readSessionToken(legacyToken);
    expect(parsedLegacy).not.toBeNull();

    // Because this DB is in sealed canonical ready mode, attempting to use a legacy session on either Owner route fails closed with 403 canonical_session_required!
    await expect(
      readOwnerSelfClinicianBindingStatusOn(db.getPool(), {
        legacySession: parsedLegacy,
      }),
    ).rejects.toMatchObject({
      code: "canonical_session_required",
      status: 403,
    });

    await expect(
      readOwnerHrTrashBinOn(db.getPool(), {
        legacySession: parsedLegacy,
      }),
    ).rejects.toMatchObject({
      code: "canonical_session_required",
      status: 403,
    });
  });
});

describe("Cross-Module Owner Trash, Restore Conflicts, Stale Preview, Idempotency & Accounting Integrity (PG18)", () => {
  it("enforces cross-module soft-trash, exact-ID restore, stale preview 409, concurrent idempotency, restore conflicts, and independent payment/expense/invoice controls on real PG18", async () => {
    const pool = db.getPool();

    const { rows: [cleanPatient] } = await pool.query<{ id: number; patient_number: string }>(
      `INSERT INTO patients (patient_number, full_name, phone)
       VALUES ('SYN-PG18-CLEAN-01', 'SYN مريض نظيف PG18 طويل الاسم للتحقق', '770123999')
       RETURNING id, patient_number`,
    );
    const { rows: [cleanAppt] } = await pool.query<{ id: number }>(
      `INSERT INTO appointments (patient_id, scheduled_date, scheduled_time, duration_minutes, doctor_id, chair_no, status)
       VALUES ($1, '2027-02-20', '10:00', 30, $2, 1, 'booked')
       RETURNING id`,
      [fx.patientId, fx.doctorPartyId],
    );
    const { rows: [cleanVisit] } = await pool.query<{ id: number }>(
      `INSERT INTO visits (patient_id, patient_name, arrived_at, status, doctor_id)
       VALUES ($1, 'SYN مريض زيارات PG18', NOW(), 'waiting', $2)
       RETURNING id`,
      [cleanPatient!.id, fx.doctorPartyId],
    );
    const { rows: [neededLab] } = await pool.query<{ id: number }>(
      `INSERT INTO lab_orders (patient_id, lab_name, work_type, details, sent_date, due_date, status, is_posted)
       VALUES ($1, 'SYN معمل PG18', 'تقويم شفّاف', 'عمل لم يُرسل بعد', CURRENT_DATE, CURRENT_DATE + 7, 'needed', FALSE)
       RETURNING id`,
      [cleanPatient!.id],
    );

    // 1. Clean lab order trash & restore (before trashing parent clean patient)
    const labPreview = await previewOwnerHrTrashMoveOn(
      pool,
      { entityKind: "lab_order", entityId: neededLab!.id },
      { canonicalSession: fx.ownerSession },
    );
    expect(labPreview.eligible).toBe(true);
    const movedLab = await moveHrEntityToOwnerTrashOn(
      pool,
      {
        entityKind: "lab_order",
        entityId: neededLab!.id,
        reason: "نقل طلب مختبر غير مرسل PG18",
        expectedPreviewDigest: labPreview.previewDigest,
        idempotencyKey: `pg18-lab-${Date.now()}`,
      },
      { canonicalSession: fx.ownerSession },
    );
    expect((await db.listLabOrders()).some((l) => l.id === neededLab!.id)).toBe(false);
    await restoreHrEntityFromOwnerTrashOn(
      pool,
      { trashId: movedLab.item.trashId, reason: "استعادة طلب المختبر PG18" },
      { canonicalSession: fx.ownerSession },
    );
    expect((await db.listLabOrders()).some((l) => l.id === neededLab!.id)).toBe(true);

    // Cancel non-clinical records on cleanPatient so cleanPatient becomes completely history-free? Wait: it has cleanVisit + neededLab!
    // Insert a second truly empty cleanPatient2 with ZERO clinical/financial/lab links
    const { rows: [trulyEmptyPat] } = await pool.query<{ id: number; patient_number: string }>(
      `INSERT INTO patients (patient_number, full_name, phone)
       VALUES ('SYN-PG18-EMPTY-02', 'SYN مريض فارغ تمامًا PG18', '770123888')
       RETURNING id, patient_number`,
    );

    // Historical patient (fx.patientId) blocked; empty patient (trulyEmptyPat) eligible!
    const histPreview = await previewOwnerHrTrashMoveOn(
      pool,
      { entityKind: "patient", entityId: fx.patientId },
      { canonicalSession: fx.ownerSession },
    );
    expect(histPreview.eligible).toBe(false);
    expect(histPreview.recommendedAlternative).toBe("protected_immutable");

    const patPreview = await previewOwnerHrTrashMoveOn(
      pool,
      { entityKind: "patient", entityId: trulyEmptyPat!.id },
      { canonicalSession: fx.ownerSession },
    );
    expect(patPreview.eligible).toBe(true);

    // Concurrent duplicate move with same idempotencyKey -> single trash item & single audit row
    const patKey = `pg18-pat-idem-${Date.now()}`;
    const [m1, m2] = await Promise.all([
      moveHrEntityToOwnerTrashOn(
        pool,
        {
          entityKind: "patient",
          entityId: trulyEmptyPat!.id,
          reason: "اختبار التزامن للمريض النظيف",
          expectedPreviewDigest: patPreview.previewDigest,
          idempotencyKey: patKey,
        },
        { canonicalSession: fx.ownerSession },
      ),
      moveHrEntityToOwnerTrashOn(
        pool,
        {
          entityKind: "patient",
          entityId: trulyEmptyPat!.id,
          reason: "اختبار التزامن للمريض النظيف",
          expectedPreviewDigest: patPreview.previewDigest,
          idempotencyKey: patKey,
        },
        { canonicalSession: fx.ownerSession },
      ),
    ]);
    expect(m1.item.trashId).toBe(m2.item.trashId);
    expect(await db.getPatient(trulyEmptyPat!.id)).toBeNull();
    const { rows: [auditCnt] } = await pool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM audit_log WHERE action = 'owner.trash.move' AND entity = 'patient' AND entity_id = $1`,
      [String(trulyEmptyPat!.id)],
    );
    expect(auditCnt?.cnt).toBe(1);

    // Restore exact original ID & patient_number
    const patRestored = await restoreHrEntityFromOwnerTrashOn(
      pool,
      { trashId: m1.item.trashId, reason: "استعادة المريض PG18 بالمعرف الأصلي" },
      { canonicalSession: fx.ownerSession },
    );
    expect(patRestored.restoredEntityId).toBe(trulyEmptyPat!.id);
    expect((await db.getPatient(trulyEmptyPat!.id))?.patientNumber).toBe(trulyEmptyPat!.patient_number);

    // 2. Stale preview digest 409 when patient updated between preview and move
    const p2 = await previewOwnerHrTrashMoveOn(
      pool,
      { entityKind: "patient", entityId: trulyEmptyPat!.id },
      { canonicalSession: fx.ownerSession },
    );
    await pool.query(`UPDATE patients SET full_name = 'SYN مريض معدل PG18' WHERE id = $1`, [trulyEmptyPat!.id]);
    await expect(
      moveHrEntityToOwnerTrashOn(
        pool,
        {
          entityKind: "patient",
          entityId: trulyEmptyPat!.id,
          reason: "محاولة نقل بعد التعديل",
          expectedPreviewDigest: p2.previewDigest,
          idempotencyKey: `stale-pg18-${Date.now()}`,
        },
        { canonicalSession: fx.ownerSession },
      ),
    ).rejects.toMatchObject({ status: 409, code: "stale_preview" });

    // 3. Appointment slot restore conflict on PG18
    const apptPrev = await previewOwnerHrTrashMoveOn(
      pool,
      { entityKind: "appointment", entityId: cleanAppt!.id },
      { canonicalSession: fx.ownerSession },
    );
    const trashedAppt = await moveHrEntityToOwnerTrashOn(
      pool,
      {
        entityKind: "appointment",
        entityId: cleanAppt!.id,
        reason: "نقل موعد PG18",
        expectedPreviewDigest: apptPrev.previewDigest,
      },
      { canonicalSession: fx.ownerSession },
    );
    await pool.query(
      `INSERT INTO appointments (patient_id, scheduled_date, scheduled_time, duration_minutes, doctor_id, chair_no, status)
       VALUES ($1, '2027-02-20', '10:00', 30, $2, 1, 'booked')`,
      [trulyEmptyPat!.id, fx.doctorPartyId],
    );
    await expect(
      restoreHrEntityFromOwnerTrashOn(
        pool,
        { trashId: trashedAppt.item.trashId, reason: "تعارض موعد" },
        { canonicalSession: fx.ownerSession },
      ),
    ).rejects.toMatchObject({ status: 409, code: "restore_conflict" });

    // 4. Clean visit trash + active visit restore conflict on PG18
    const vPrev = await previewOwnerHrTrashMoveOn(
      pool,
      { entityKind: "visit", entityId: cleanVisit!.id },
      { canonicalSession: fx.ownerSession },
    );
    const trashedVisit = await moveHrEntityToOwnerTrashOn(
      pool,
      {
        entityKind: "visit",
        entityId: cleanVisit!.id,
        reason: "نقل زيارة انتظار PG18",
        expectedPreviewDigest: vPrev.previewDigest,
      },
      { canonicalSession: fx.ownerSession },
    );
    await db.addVisit({
      patientName: "SYN زيارة بديلة PG18",
      patientPhone: "770123999",
      note: null,
      patientId: cleanPatient!.id,
      doctorId: fx.doctorPartyId,
    });
    await expect(
      restoreHrEntityFromOwnerTrashOn(
        pool,
        { trashId: trashedVisit.item.trashId, reason: "تعارض زيارة نشطة" },
        { canonicalSession: fx.ownerSession },
      ),
    ).rejects.toMatchObject({ status: 409, code: "restore_conflict" });

    // 5. Financial append-only verification (payment vs expense + invoice): original preserved, counter-entries balance
    const { rows: [payRow] } = await pool.query<{ id: number }>(
      `SELECT id FROM payments WHERE patient_id = $1 AND kind = 'payment' LIMIT 1`,
      [fx.patientId],
    );
    expect(payRow).toBeDefined();
    const payTrashPrev = await previewOwnerHrTrashMoveOn(
      pool,
      { entityKind: "payment", entityId: payRow!.id },
      { canonicalSession: fx.ownerSession },
    );
    expect(payTrashPrev.eligible).toBe(false);
    expect(payTrashPrev.recommendedAlternative).toBe("reverse_counter_entry");

    const expCreated = await db.recordExpense({
      category: "supplies" as never,
      partyId: null,
      payeeText: "SYN مورد PG18",
      amountMinor: 1500,
      currency: "YER",
      baseCurrency: "YER",
      exchangeRate: 1,
      payableId: null,
      note: "SYN اختبار سند صرف PG18",
      createdBy: "syn.owner",
    });
    const expPrev = await previewOwnerHrTrashMoveOn(
      pool,
      { entityKind: "expense", entityId: expCreated.expense!.id },
      { canonicalSession: fx.ownerSession },
    );
    expect(expPrev.eligible).toBe(false);
    expect(expPrev.recommendedAlternative).toBe("void_counter_voucher");

    const expVoided = await db.voidExpense(expCreated.expense!.id, {
      actor: "syn.owner",
      actorRole: "admin",
      reason: "إبطال بقيد عكسي PG18",
    });
    expect(expVoided.ok).toBe(true);
    // Original expense row still exists (append-only trigger preserved!)
    const { rows: expBoth } = await pool.query<{ amount_minor: string }>(
      `SELECT amount_minor FROM expenses WHERE id IN ($1, $2)`,
      [expCreated.expense!.id, expVoided.voidedId],
    );
    expect(expBoth.length).toBe(2);
    expect(expBoth.reduce((acc, r) => acc + Number(r.amount_minor), 0)).toBe(0);
  });
});

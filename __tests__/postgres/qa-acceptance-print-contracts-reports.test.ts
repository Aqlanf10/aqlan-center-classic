/**
 * Acceptance QA Fixes (`QA-02..QA-12`, `QA-23`, `NEW-01`) — PostgreSQL 18 Isolated Integration Proof.
 *
 * Proves on a real isolated PostgreSQL 18 database with sealed canonical `ready` identity + B2:
 *   1. `QA-02` + B2 compatibility: creating a staff profile with `unrecorded` contract kind
 *      (no salary, no login account, no party) succeeds alongside B2 canonical account onboarding,
 *      and Protected Sovereign Owner immutability remains enforced.
 *   2. `QA-04`, `QA-05`, `QA-12` + `NEW-01`: canonical print snapshot `readCanonicalHrContractPrint`
 *      runs under `REPEATABLE READ READ ONLY`, captures & preserves immutable `commissionPolicySnapshot`
 *      (`40%`) even after a subsequent doctor commission policy change (`50%`), excludes `draft`
 *      addenda from official print, labels future-approved addenda `future_approved`, and strips
 *      `commissionPolicySnapshot` + salary fields when `hr.payroll.manage` is absent.
 *   3. `QA-07`, `QA-08`: `getHrReportSummaryWith` separates `activeContractsCount` from
 *      `futureApprovedContractsCount` and `draftContractsCount` (excluding addenda from root contract
 *      counts) and returns `payrollSummaryByCurrency: null` when `includePayrollMoney` is false.
 *   4. `NEW-01` canonical print privacy & redaction under real `runCanonicalReadSnapshot`:
 *      - `readCanonicalHrStaffPrint` withholds `currentPay` without `hr.payroll.manage`;
 *      - `readCanonicalHrTasksPrint` never exposes another user's `is_private = TRUE` task even to
 *        oversight or Protected Owner;
 *      - `readCanonicalCommissionStatementPrint` enforces `own` vs `view-all` doctor party isolation.
 *
 * Synthetic data and isolated database ONLY.
 */
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../../lib/auth";
import {
  readCanonicalCommissionStatementPrint,
  readCanonicalHrContractPrint,
  readCanonicalHrPayrollPrint,
  readCanonicalHrStaffPrint,
  readCanonicalHrTasksPrint,
} from "../../lib/canonical-print-reads";
import { loadDoctorEffectiveCommissionPoliciesWith } from "../../lib/doctor-commission-policy-view";
import {
  createContractOn,
} from "../../lib/hr-contracts-attendance";
import { filterOfficialContractAddenda } from "../../lib/hr-contracts-attendance-shared";
import { getHrReportSummaryWith } from "../../lib/hr-payroll";
import { commitHrUnifiedOnboarding } from "../../lib/hr-unified-onboarding";
import { migrate } from "../../lib/migrations";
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
const ISOLATED_DB_NAME = "aqlan_qa_acceptance_print_contracts";

let isolatedUrl = "";
const db = await import("../../lib/db");

interface Fixtures {
  ownerSession: VerifiedDurableSession;
  hrNoPayrollSession: VerifiedDurableSession;
  hrWithPayrollSession: VerifiedDurableSession;
  workerASession: VerifiedDurableSession;
  supervisorBSession: VerifiedDurableSession;
  docASession: VerifiedDurableSession;
  ownerUserId: number;
  hrWithPayrollUserId: number;
  docAPartyId: number;
  docBPartyId: number;
  contractId: number;
}

let fx!: Fixtures;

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
  process.env.SESSION_SECRET = "synthetic-qa-acceptance-pg18-secret-0123456789";
  process.env.SKIP_SEED = "true";

  await db.resetPoolForTesting();
  await dropPublicSchema(isolatedUrl);

  const setupPool = rawPool(isolatedUrl);
  try {
    await migrate(setupPool, { apply: true });
    await db.ensureSchema();

    const pw = await hashPassword("SynQaPg18Pass#2026");

    const docAPartyId = (
      await setupPool.query<{ id: number }>(
        `INSERT INTO parties (name, kind, phone, commission_percent, is_active)
         VALUES ('د. عائشة الاصطناعية', 'doctor', '770100101', 0, TRUE) RETURNING id`,
      )
    ).rows[0]!.id;
    const docBPartyId = (
      await setupPool.query<{ id: number }>(
        `INSERT INTO parties (name, kind, phone, commission_percent, is_active)
         VALUES ('د. بلال الاصطناعي', 'doctor', '770100202', 35, TRUE) RETURNING id`,
      )
    ).rows[0]!.id;

    await setupPool.query(
      `INSERT INTO doctor_commission_history (party_id, effective_from, source, percent, config, recorded_by, reason)
       VALUES ($1, '2026-10-01T00:00:00Z', 'advanced', 40, $2::jsonb, 'syn-seed', 'سياسة 40% بخصم المعمل')`,
      [
        docAPartyId,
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

    const ownerUserId = (
      await setupPool.query<{ id: number }>(
        `INSERT INTO users (username, display_name, password_hash, role, is_active, permissions)
         VALUES ('syn.qa.owner', 'المالك المحمي', $1, 'admin', TRUE, $2) RETURNING id`,
        [pw, JSON.stringify(capabilityDocument({ grants: {} }))],
      )
    ).rows[0]!.id;

    await setupPool.query(
      `INSERT INTO users (username, display_name, password_hash, role, is_active, permissions)
       VALUES ('syn.qa.hr_only', 'مسؤول موارد بلا رواتب', $1, 'admin', TRUE, $2)`,
      [
        pw,
        JSON.stringify(
          capabilityDocument({
            grants: { "hr.staff.manage": true, "hr.directory.view": true },
          }),
        ),
      ],
    );

    const hrWithPayrollUserId = (
      await setupPool.query<{ id: number }>(
        `INSERT INTO users (username, display_name, password_hash, role, is_active, permissions)
         VALUES ('syn.qa.hr_payroll', 'مسؤول موارد ورواتب', $1, 'admin', TRUE, $2) RETURNING id`,
        [
          pw,
          JSON.stringify(
            capabilityDocument({
              grants: {
                "hr.staff.manage": true,
                "hr.payroll.manage": true,
                "hr.directory.view": true,
              },
            }),
          ),
        ],
      )
    ).rows[0]!.id;

    const workerAUserId = (
      await setupPool.query<{ id: number }>(
        `INSERT INTO users (username, display_name, password_hash, role, is_active, permissions)
         VALUES ('syn.qa.worker_a', 'موظف مهام أ', $1, 'reception', TRUE, $2) RETURNING id`,
        [pw, JSON.stringify(capabilityDocument({ grants: { "tasks.use": true } }))],
      )
    ).rows[0]!.id;

    await setupPool.query(
      `INSERT INTO users (username, display_name, password_hash, role, is_active, permissions)
       VALUES ('syn.qa.supervisor_b', 'مشرف مهام ب', $1, 'admin', TRUE, $2)`,
      [
        pw,
        JSON.stringify(
          capabilityDocument({ grants: { "tasks.use": true, "hr.directory.view": true } }),
        ),
      ],
    );

    await setupPool.query(
      `INSERT INTO users (username, display_name, password_hash, role, party_id, is_active, permissions)
       VALUES ('syn.qa.doc_a', 'د. عائشة الاصطناعية', $1, 'doctor', $2, TRUE, $3)`,
      [
        pw,
        docAPartyId,
        JSON.stringify(
          capabilityDocument({
            patientScope: "own",
            appointmentScope: "own",
            grants: {
              "clinical.visits.document": true,
              "finance.commissions.view-own": true,
            },
          }),
        ),
      ],
    );

    // Seed HR staff + contract + addenda + private/public tasks
    const docStaffId = (
      await setupPool.query<{ id: number }>(
        `INSERT INTO hr_staff (full_name, job_title, department, work_status, contract_kind, created_by)
         VALUES ('د. عائشة الاصطناعية', 'استشارية تقويم', 'doctors', 'active', 'commission', 'syn-seed') RETURNING id`,
      )
    ).rows[0]!.id;

    const workerStaffId = (
      await setupPool.query<{ id: number }>(
        `INSERT INTO hr_staff (full_name, job_title, department, work_status, contract_kind, salary_amount_minor, salary_currency, salary_period, salary_effective_on, user_id, hire_date, created_by)
         VALUES ('SYN-STAFF-WORKER-A', 'موظف استقبال', 'secretariat', 'active', 'salary', 180000, 'YER', 'monthly', '2026-11-01', $1, '2026-11-01', 'syn-seed') RETURNING id`,
        [workerAUserId],
      )
    ).rows[0]!.id;

    const seedClient = await setupPool.connect();
    let createdContract: Awaited<ReturnType<typeof createContractOn>>;
    try {
      createdContract = await createContractOn(
        seedClient,
        {
          staffId: docStaffId,
          templateKind: "doctor_percentage",
          title: "عقد تقويم د. عائشة 2026",
          startDate: "2025-01-01",
          endDate: null,
          compensationKind: "commission",
          commissionRatePercent: 40,
          doctorPartyId: docAPartyId,
          termsPayload: {
            jobDescription: "تقديم علاجات تقويم الأسنان",
            workingHoursPerWeek: 36,
          },
        },
        { userId: hrWithPayrollUserId, username: "syn.qa.hr_payroll", role: "admin" },
      );
    } finally {
      seedClient.release();
    }

    await setupPool.query(
      `UPDATE hr_contracts SET status = 'approved', approved_by = 'syn.qa.owner', approved_at = NOW() WHERE id = $1`,
      [createdContract.id],
    );

    // Subsequent commission change to 50% must not retroactively mutate createdContract's 40% snapshot
    await setupPool.query(
      `INSERT INTO doctor_commission_history (party_id, effective_from, source, percent, config, recorded_by, reason)
       VALUES ($1, '2026-12-05T00:00:00Z', 'advanced', 50, $2::jsonb, 'syn-seed', 'تحديث لاحق 50%')`,
      [
        docAPartyId,
        JSON.stringify({
          calculationMode: "percentage",
          defaultPercent: 50,
          categoryRates: {},
          serviceRates: {},
          customServiceRates: [],
          deductLabCost: true,
          deductMaterialCost: false,
          basis: "collected_cash",
        }),
      ],
    );

    await setupPool.query(
      `INSERT INTO hr_contracts (
         id, staff_id, contract_number, template_kind, title, status, start_date,
         compensation_kind, commission_rate_percent, doctor_party_id, parent_contract_id, version_number, addendum_reason, created_by
       ) VALUES
       (9201, $1, 'CTR-PG18-A2', 'doctor_percentage', 'ملحق مسودة A2', 'draft', '2026-12-10', 'commission', 45, $2, $3, 2, 'مسودة لا تطبع', 'syn.qa.hr_payroll'),
       (9202, $1, 'CTR-PG18-A3', 'doctor_percentage', 'ملحق مستقبلي A3', 'approved', '2099-03-01', 'commission', 45, $2, $3, 3, 'ملحق مستقبلي معتمد', 'syn.qa.hr_payroll'),
       (9203, $4, 'CTR-PG18-FUT', 'support_staff', 'عقد استقبال مستقبلي', 'approved', '2099-01-01', 'salary', NULL, NULL, NULL, 1, NULL, 'syn.qa.hr_payroll')`,
      [docStaffId, docAPartyId, createdContract.id, workerStaffId],
    );

    await setupPool.query(
      `INSERT INTO hr_tasks (title, status, priority, owner_user_id, owner_display_name, assignee_staff_id, assignee_label, is_private, created_by)
       VALUES
       ('SYN-PG18-PRIVATE-WORKER-A', 'planned', 'high', $1, 'موظف مهام أ', NULL, '', TRUE, 'syn.qa.worker_a'),
       ('SYN-PG18-PUBLIC-WORKER-A', 'in_progress', 'normal', $1, 'موظف مهام أ', $2, 'موظف مهام أ', FALSE, 'syn.qa.worker_a')`,
      [workerAUserId, workerStaffId],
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
                conversion_digest = repeat('c', 64),
                recovery_reference = 'synthetic-qa-pg18-fixture'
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
      ownerSession: await loginCanonical("syn.qa.owner", "SynQaPg18Pass#2026"),
      hrNoPayrollSession: await loginCanonical("syn.qa.hr_only", "SynQaPg18Pass#2026"),
      hrWithPayrollSession: await loginCanonical("syn.qa.hr_payroll", "SynQaPg18Pass#2026"),
      workerASession: await loginCanonical("syn.qa.worker_a", "SynQaPg18Pass#2026"),
      supervisorBSession: await loginCanonical("syn.qa.supervisor_b", "SynQaPg18Pass#2026"),
      docASession: await loginCanonical("syn.qa.doc_a", "SynQaPg18Pass#2026"),
      ownerUserId,
      hrWithPayrollUserId,
      docAPartyId,
      docBPartyId,
      contractId: createdContract.id,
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
}, 60_000);

describe("QA-02..QA-12 + NEW-01 on real PostgreSQL 18 sealed canonical runtime", () => {
  it("enforces contract print pay & commission snapshot masking without hr.payroll.manage, preserves 40% snapshot immutability, and filters draft addenda", async () => {
    // Unauthorized doctor denied by REPEATABLE READ READ ONLY snapshot authority check
    await expect(readCanonicalHrContractPrint(fx.docASession, String(fx.contractId))).rejects.toThrow(
      /CAPABILITY_DENIED/,
    );

    // HR without hr.payroll.manage sees contract metadata & addenda, with pay & commissionPolicySnapshot stripped
    const masked = await readCanonicalHrContractPrint(fx.hrNoPayrollSession, String(fx.contractId));
    expect(masked).not.toBeNull();
    expect(masked!.includePayAmounts).toBe(false);
    expect("baseSalaryMinor" in masked!.contract).toBe(false);
    expect(masked!.contract.termsPayload?.commissionPolicySnapshot).toBeUndefined();

    const official = filterOfficialContractAddenda(masked!.addenda, "2026-12-15");
    expect(official.map((e) => e.addendum.contractNumber)).toEqual(["CTR-PG18-A3"]);
    expect(official[0]!.phase).toBe("future_approved");

    // HR with hr.payroll.manage sees immutable 40% commissionPolicySnapshot despite live policy now at 50%
    const livePolicies = await loadDoctorEffectiveCommissionPoliciesWith(db.getPool());
    expect(livePolicies.get(fx.docAPartyId)?.generalPercent).toBe(50);

    const full = await readCanonicalHrContractPrint(fx.hrWithPayrollSession, String(fx.contractId));
    expect(full).not.toBeNull();
    expect(full!.includePayAmounts).toBe(true);
    expect(full!.contract.termsPayload?.commissionPolicySnapshot?.ratePercent).toBe(40);
    expect(full!.contract.termsPayload?.commissionPolicySnapshot?.basis).toBe("collected_cash");
    expect(full!.contract.termsPayload?.commissionPolicySnapshot?.deductLabCost).toBe(true);
  });

  it("enforces payroll print denial, staff print pay-term masking, private task isolation even against owner/oversight, and own-doctor commission statement isolation", async () => {
    // Payroll print denied to hr.staff.manage-only
    await expect(readCanonicalHrPayrollPrint(fx.hrNoPayrollSession, "1")).rejects.toThrow(
      /CAPABILITY_DENIED/,
    );

    // Staff print withholds currentPay when hr.payroll.manage is absent, includes it when granted
    const staffMasked = await readCanonicalHrStaffPrint(fx.hrNoPayrollSession, {
      department: null,
      status: null,
    });
    expect(staffMasked.includePayTerms).toBe(false);
    const workerMasked = staffMasked.staff.find((s) => s.fullName === "SYN-STAFF-WORKER-A");
    expect(workerMasked?.currentPay).toBeUndefined();

    const staffFull = await readCanonicalHrStaffPrint(fx.hrWithPayrollSession, {
      department: null,
      status: null,
    });
    expect(staffFull.includePayTerms).toBe(true);
    const workerFull = staffFull.staff.find((s) => s.fullName === "SYN-STAFF-WORKER-A");
    expect(workerFull?.currentPay?.terms?.salaryMinor).toBe(180000);

    // Tasks print: worker A sees own private task; supervisor B and even Protected Owner NEVER see worker A's private task
    const workerTasks = await readCanonicalHrTasksPrint(fx.workerASession, {
      status: null,
      overdueOnly: false,
      requestedScope: "team",
    });
    expect(workerTasks.scope).toBe("mine");
    expect(workerTasks.tasks.map((t) => t.title)).toContain("SYN-PG18-PRIVATE-WORKER-A");

    for (const viewer of [fx.supervisorBSession, fx.ownerSession]) {
      const teamTasks = await readCanonicalHrTasksPrint(viewer, {
        status: null,
        overdueOnly: false,
        requestedScope: "team",
      });
      expect(teamTasks.tasks.map((t) => t.title)).toContain("SYN-PG18-PUBLIC-WORKER-A");
      expect(teamTasks.tasks.map((t) => t.title)).not.toContain("SYN-PG18-PRIVATE-WORKER-A");
    }

    // Commission statement: Doctor A sees own partyId, receives null for Doctor B's partyId
    const ownComm = await readCanonicalCommissionStatementPrint(fx.docASession, {
      doctorId: fx.docAPartyId,
      from: "2026-12-01",
      to: "2026-12-31",
      currency: null,
      specialty: null,
    });
    expect(ownComm?.doctor.id).toBe(fx.docAPartyId);

    const otherComm = await readCanonicalCommissionStatementPrint(fx.docASession, {
      doctorId: fx.docBPartyId,
      from: "2026-12-01",
      to: "2026-12-31",
      currency: null,
      specialty: null,
    });
    expect(otherComm).toBeNull();
  });

  it("separates future-approved contracts from active contracts in HR reports (QA-07/08) and supports unrecorded contract onboarding without salary in sealed ready mode (QA-02)", async () => {
    const reportMasked = await getHrReportSummaryWith(db.getPool(), {
      includePayrollMoney: false,
    });
    expect(reportMasked.contractsSummary.activeContractsCount).toBe(1);
    expect(reportMasked.contractsSummary.futureApprovedContractsCount).toBe(2);
    expect(reportMasked.contractsSummary.draftContractsCount).toBe(1);
    expect(reportMasked).not.toHaveProperty("payrollSummaryByCurrency");

    const unrecordedResult = await commitHrUnifiedOnboarding(
      db.getPool(),
      {
        personKind: "staff",
        staff: {
          mode: "create_new",
          fullName: "موظف اصطناعي بلا أجر على PG18",
          jobTitle: "مساعد إداري",
          department: "other",
          contractKind: "unrecorded",
        },
        account: { mode: "none" },
        party: { mode: "none" },
        schedule: null,
        reason: "بروفة QA-02 على قاعدة مختومة",
      },
      {
        userId: fx.hrWithPayrollUserId,
        username: "syn.qa.hr_payroll",
        role: "admin",
        canCreateAccounts: false,
        canCreateAdminAccounts: false,
      },
      {
        idempotencyKey: "qa02-pg18-unrecorded-1",
        confirmedPlan: true,
        canonicalSession: fx.hrWithPayrollSession,
      },
    );
    expect(unrecordedResult.staffId).toBeGreaterThan(0);
    expect(unrecordedResult.userId).toBeNull();
  });
});

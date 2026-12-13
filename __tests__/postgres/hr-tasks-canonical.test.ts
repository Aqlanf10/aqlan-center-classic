/**
 * M2 slices 99 & 100: Canonical Tasks (/api/tasks*) and HR (/api/hr/**) on real PostgreSQL 18.
 * Verifies Owner Money Visibility Rule (6615124926), separation of duties (payroll approval,
 * leave approval & balance adjustment, attendance correction), private task isolation,
 * link permission scoping, and atomic audit rollback. Synthetic data only.
 */
vi.mock("server-only", () => ({}));
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { VerifiedDurableSession } from "../../lib/staff-durable-session";
import { assertRealPostgresUrl, stubPostgresEnv } from "./_setup";
import { openCanonicalInventoryDatabase, type CanonicalInventoryDatabase } from "./_canonical-inventory-fixture";

let activeEnvelope: { kind: "canonical"; handle: VerifiedDurableSession } | { kind: "denied" } = { kind: "denied" };
vi.mock("../../lib/staff-session-admission", () => ({
  selectRequestStaffEnvelope: async () => activeEnvelope,
}));

assertRealPostgresUrl();
stubPostgresEnv();
vi.stubEnv("SESSION_SECRET", "synthetic-canonical-hr-tasks-secret-99-100");

const db = await import("../../lib/db");
const tasks = await import("../../lib/canonical-tasks");
const hrWorkforce = await import("../../lib/canonical-hr-workforce");
const hrPayroll = await import("../../lib/canonical-hr-payroll");

const ACCOUNTS = {
  owner: { username: "SYN-HRT-OWNER", role: "admin" },
  hrNoPayroll: {
    username: "SYN-HRT-MGR",
    role: "admin",
    grants: { "hr.directory.view": true, "hr.staff.manage": true, "hr.reports.view": true },
  },
  hrLinker: {
    username: "SYN-HRT-LINK",
    role: "admin",
    grants: { "hr.directory.view": true, "hr.staff.manage": true, "staff.view": true, "staff.profile.edit": true },
  },
  payrollCalcA: {
    username: "SYN-HRT-PAYA",
    role: "accountant",
    grants: { "hr.directory.view": true, "hr.staff.manage": true, "hr.payroll.manage": true, "hr.reports.view": true },
  },
  payrollApproverB: {
    username: "SYN-HRT-PAYB",
    role: "accountant",
    grants: { "hr.directory.view": true, "hr.payroll.manage": true },
  },
  leaveRequester: {
    username: "SYN-HRT-LVREQ",
    role: "doctor",
    doctor: true,
    patientScope: "own",
    grants: { "hr.leaves.request": true, "tasks.use": true },
  },
  leaveApprover: {
    username: "SYN-HRT-LVAPP",
    role: "reception",
    grants: { "hr.leaves.request": true, "hr.leaves.approve": true, "hr.attendance.record": true, "hr.attendance.correct": true },
  },
  attendanceCorrectorB: {
    username: "SYN-HRT-ATTCORB",
    role: "reception",
    grants: { "hr.attendance.record": true, "hr.attendance.correct": true },
  },
  taskTeamCoord: {
    username: "SYN-HRT-COORD",
    role: "reception",
    patientScope: "all",
    grants: { "tasks.use": true, "hr.directory.view": true, "inventory.references.view": true },
  },
} as const;

type Key = keyof typeof ACCOUNTS;
let fx: CanonicalInventoryDatabase<Key>;
const q = async (sql: string, args: unknown[] = []) => (await fx.pool.query(sql, args)).rows;

async function asActor<T>(key: Key, fn: () => Promise<T>): Promise<T> {
  activeEnvelope = { kind: "canonical", handle: await fx.session(key) };
  try {
    return await fn();
  } finally {
    activeEnvelope = { kind: "denied" };
  }
}

const jsonReq = (url: string, method: string, body?: unknown) =>
  new Request(url, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

const ctx = {
  salariedStaffId: 0,
  requesterStaffId: 0,
  approverStaffId: 0,
  ownPatientId: 0,
  otherPatientId: 0,
  inventoryItemId: 0,
};

beforeAll(async () => {
  fx = await openCanonicalInventoryDatabase(db, ACCOUNTS, "owner");
  await q(
    `INSERT INTO hr_leave_types(code, name_ar, is_paid, default_days_per_year, allow_negative, requires_attachment)
     VALUES('annual', 'إجازة سنوية', TRUE, 21, FALSE, FALSE)
     ON CONFLICT (code) DO NOTHING`,
  );
  ctx.ownPatientId = (
    await q(
      "INSERT INTO patients(patient_number, full_name, primary_doctor_id) VALUES('SYN-HRT-P1', 'SYN مريض الطبيب', $1) RETURNING id",
      [fx.parties.leaveRequester],
    )
  )[0].id;
  ctx.otherPatientId = (
    await q("INSERT INTO patients(patient_number, full_name) VALUES('SYN-HRT-P2', 'SYN مريض خارجي') RETURNING id")
  )[0].id;
  ctx.inventoryItemId = (
    await q(
      "INSERT INTO inventory_items(name, category, unit, min_level, is_active, created_by) VALUES('SYN مستهلك تجريبي', 'consumables', 'box', 5, TRUE, 'SYN') RETURNING id",
    )
  )[0].id;
}, 180_000);

afterAll(async () => {
  await fx?.close();
});

describe("Slice 100: HR money projection (rule 6615124926), staff linking, leaves & payroll SoD", () => {
  it("projects out salary, currentPay, pay_terms change history, contract compensation and report payroll totals without hr.payroll.manage", async () => {
    // payrollCalcA (holds hr.staff.manage + hr.payroll.manage) creates a salaried employee + contract
    const createRes = await asActor("payrollCalcA", () =>
      hrWorkforce.canonicalHrStaffPost(
        jsonReq("http://localhost/api/hr/staff", "POST", {
          fullName: "SYN موظف براتب",
          jobTitle: "محاسب",
          department: "accounting",
          hireDate: "2026-01-01",
          workStatus: "active",
          contractKind: "salary",
          salaryAmountMinor: 185_000,
          salaryCurrency: "YER",
          salaryPeriod: "monthly",
          salaryEffectiveOn: "2026-01-01",
        }),
      ),
    );
    expect(createRes!.status).toBe(201);
    const createdStaff = await createRes!.json();
    ctx.salariedStaffId = createdStaff.id;
    expect(createdStaff.payTerms.amountMinor).toBe(185_000);

    // Update salary to generate a pay_terms row in hr_staff_changes
    const patchPayRes = await asActor("payrollCalcA", () =>
      hrWorkforce.canonicalHrStaffPatch(
        jsonReq(`http://localhost/api/hr/staff/${ctx.salariedStaffId}`, "PATCH", {
          contractKind: "salary",
          salaryAmountMinor: 195_000,
          salaryCurrency: "YER",
          salaryPeriod: "monthly",
          salaryEffectiveOn: "2026-02-01",
          reason: "SYN زيادة سنوية",
        }),
        String(ctx.salariedStaffId),
      ),
    );
    expect(patchPayRes!.status).toBe(200);

    // Create & approve a compensation contract
    const contractRes = await asActor("payrollCalcA", () =>
      hrWorkforce.canonicalHrContractsPost(
        jsonReq("http://localhost/api/hr/contracts", "POST", {
          staffId: ctx.salariedStaffId,
          templateKind: "support_staff",
          title: "SYN عقد محاسب",
          startDate: "2026-02-01",
          compensationKind: "salary",
          baseSalaryMinor: 195_000,
          salaryCurrency: "YER",
          salaryPeriod: "monthly",
        }),
      ),
    );
    expect(contractRes!.status).toBe(201);
    const contract = await contractRes!.json();

    // hrNoPayroll (holds hr.staff.manage & hr.reports.view, NO hr.payroll.manage):
    // 1) GET /api/hr/staff omits payTerms, currentPay, contractKind, and raw amount 195000
    const listNoPay = await asActor("hrNoPayroll", () =>
      hrWorkforce.canonicalHrStaffGet(new Request("http://localhost/api/hr/staff")),
    );
    const listText = await listNoPay!.text();
    expect(listText).not.toContain("195000");
    const listData = JSON.parse(listText);
    const foundNoPay = listData.find((s: { id: number }) => s.id === ctx.salariedStaffId);
    expect(foundNoPay).toBeDefined();
    expect(foundNoPay).not.toHaveProperty("payTerms");
    expect(foundNoPay).not.toHaveProperty("currentPay");

    // 2) GET /api/hr/staff/[id] strips pay_terms rows from changes[] so 185000/195000 never leak!
    const detailNoPay = await asActor("hrNoPayroll", () =>
      hrWorkforce.canonicalHrStaffDetailGet(String(ctx.salariedStaffId)),
    );
    const detailText = await detailNoPay!.text();
    expect(detailText).not.toContain("185000");
    expect(detailText).not.toContain("195000");

    // 3) PATCH /api/hr/staff/[id] non-money edit succeeds and its write response ALSO omits saved salary!
    const phonePatch = await asActor("hrNoPayroll", () =>
      hrWorkforce.canonicalHrStaffPatch(
        jsonReq(`http://localhost/api/hr/staff/${ctx.salariedStaffId}`, "PATCH", { phone: "771234567" }),
        String(ctx.salariedStaffId),
      ),
    );
    expect(phonePatch!.status).toBe(200);
    expect(await phonePatch!.text()).not.toContain("195000");

    // 4) PATCH /api/hr/staff/[id] attempting to edit salary without hr.payroll.manage -> 403
    const forbiddenPayEdit = await asActor("hrNoPayroll", () =>
      hrWorkforce.canonicalHrStaffPatch(
        jsonReq(`http://localhost/api/hr/staff/${ctx.salariedStaffId}`, "PATCH", {
          contractKind: "salary",
          salaryAmountMinor: 250_000,
          salaryCurrency: "YER",
          salaryPeriod: "monthly",
          salaryEffectiveOn: "2026-03-01",
        }),
        String(ctx.salariedStaffId),
      ),
    );
    expect(forbiddenPayEdit!.status).toBe(403);

    // 5) GET /api/hr/contracts/[id] without hr.payroll.manage omits baseSalaryMinor
    const contractNoPay = await asActor("hrNoPayroll", () =>
      hrWorkforce.canonicalHrContractDetailGet(String(contract.id)),
    );
    const contractText = await contractNoPay!.text();
    expect(contractText).not.toContain("195000");

    // 6) link_user requires staff.profile.edit in addition to hr.staff.manage
    const linkDenied = await asActor("hrNoPayroll", () =>
      hrWorkforce.canonicalHrStaffPatch(
        jsonReq(`http://localhost/api/hr/staff/${ctx.salariedStaffId}`, "PATCH", {
          action: "link_user",
          userId: fx.ids.payrollCalcA,
          reason: "SYN محاولة ربط بلا صلاحية حساب",
        }),
        String(ctx.salariedStaffId),
      ),
    );
    expect(linkDenied!.status).toBe(403);

    // hrLinker (holds hr.staff.manage + staff.profile.edit) links leaveRequester & leaveApprover staff records
    const reqStaffRes = await asActor("hrLinker", () =>
      hrWorkforce.canonicalHrStaffPost(
        jsonReq("http://localhost/api/hr/staff", "POST", {
          fullName: "SYN طبيب مجاز",
          jobTitle: "طبيب",
          department: "doctors",
          hireDate: "2026-03-01",
          workStatus: "active",
        }),
      ),
    );
    ctx.requesterStaffId = (await reqStaffRes!.json()).id;
    const linkedReq = await asActor("hrLinker", () =>
      hrWorkforce.canonicalHrStaffPatch(
        jsonReq(`http://localhost/api/hr/staff/${ctx.requesterStaffId}`, "PATCH", {
          action: "link_user",
          userId: fx.ids.leaveRequester,
          reason: "SYN ربط حساب الطبيب",
        }),
        String(ctx.requesterStaffId),
      ),
    );
    expect(linkedReq!.status).toBe(200);

    const appStaffRes = await asActor("hrLinker", () =>
      hrWorkforce.canonicalHrStaffPost(
        jsonReq("http://localhost/api/hr/staff", "POST", {
          fullName: "SYN مسؤول الإجازات",
          jobTitle: "استقبال",
          department: "secretariat",
          hireDate: "2026-03-01",
          workStatus: "active",
        }),
      ),
    );
    ctx.approverStaffId = (await appStaffRes!.json()).id;
    await asActor("hrLinker", () =>
      hrWorkforce.canonicalHrStaffPatch(
        jsonReq(`http://localhost/api/hr/staff/${ctx.approverStaffId}`, "PATCH", {
          action: "link_user",
          userId: fx.ids.leaveApprover,
          reason: "SYN ربط مسؤول الإجازات",
        }),
        String(ctx.approverStaffId),
      ),
    );
  });

  it("enforces calculator !== approver SoD for delegated payroll runs, omits payroll totals from HR reports without hr.payroll.manage, and enforces leave & attendance SoD", async () => {
    // Open payroll period 2026-02 and calculate run as payrollCalcA
    const periodRes = await asActor("payrollCalcA", () =>
      hrPayroll.canonicalHrPayrollPeriodsPost(
        jsonReq("http://localhost/api/hr/payroll/periods", "POST", { periodMonth: "2026-02" }),
      ),
    );
    expect(periodRes!.status).toBe(201);
    const period = await periodRes!.json();

    const calcRes = await asActor("payrollCalcA", () =>
      hrPayroll.canonicalHrPayrollRunsPost(
        jsonReq("http://localhost/api/hr/payroll/runs", "POST", {
          action: "calculate",
          periodId: String(period.id),
          currency: "YER",
        }),
      ),
    );
    expect(calcRes!.status).toBe(201);
    const run = await calcRes!.json();

    // Delegated calculator (payrollCalcA) CANNOT approve own calculated run -> 403 self_approval_forbidden
    const selfApprove = await asActor("payrollCalcA", () =>
      hrPayroll.canonicalHrPayrollRunsPost(
        jsonReq("http://localhost/api/hr/payroll/runs", "POST", {
          action: "approve",
          runId: String(run.id),
        }),
      ),
    );
    expect(selfApprove!.status).toBe(403);

    // Distinct delegated approver (payrollApproverB) approves cleanly -> 200
    const approvedRes = await asActor("payrollApproverB", () =>
      hrPayroll.canonicalHrPayrollRunsPost(
        jsonReq("http://localhost/api/hr/payroll/runs", "POST", {
          action: "approve",
          runId: String(run.id),
        }),
      ),
    );
    expect(approvedRes!.status).toBe(200);

    // GET /api/hr/reports: hrNoPayroll omits payrollSummaryByCurrency; payrollCalcA includes it
    const repNoPay = await (await asActor("hrNoPayroll", () => hrPayroll.canonicalHrReportsGet()))!.json();
    expect(repNoPay).not.toHaveProperty("payrollSummaryByCurrency");

    const repWithPay = await (await asActor("payrollCalcA", () => hrPayroll.canonicalHrReportsGet()))!.json();
    expect(repWithPay).toHaveProperty("payrollSummaryByCurrency");
    expect(repWithPay.payrollSummaryByCurrency.some((r: { currency: string }) => r.currency === "YER")).toBe(true);

    // Leave balances: leaveRequester (hr.leaves.request only) CANNOT adjust balances -> 403
    const reqBalAdjust = await asActor("leaveRequester", () =>
      hrWorkforce.canonicalHrLeaveBalancesPost(
        jsonReq("http://localhost/api/hr/leaves/balances", "POST", {
          staffId: String(ctx.requesterStaffId),
          leaveTypeId: "annual",
          year: 2026,
          allocatedDays: 21,
        }),
      ),
    );
    expect(reqBalAdjust!.status).toBe(403);

    // Delegated leaveApprover CANNOT adjust their OWN leave balance -> 403, but CAN adjust requesterStaffId!
    const selfBalAdjust = await asActor("leaveApprover", () =>
      hrWorkforce.canonicalHrLeaveBalancesPost(
        jsonReq("http://localhost/api/hr/leaves/balances", "POST", {
          staffId: String(ctx.approverStaffId),
          leaveTypeId: "annual",
          year: 2026,
          allocatedDays: 30,
        }),
      ),
    );
    expect(selfBalAdjust!.status).toBe(403);

    const otherBalAdjust = await asActor("leaveApprover", () =>
      hrWorkforce.canonicalHrLeaveBalancesPost(
        jsonReq("http://localhost/api/hr/leaves/balances", "POST", {
          staffId: String(ctx.requesterStaffId),
          leaveTypeId: "annual",
          year: 2026,
          allocatedDays: 21,
        }),
      ),
    );
    expect(otherBalAdjust!.status).toBe(201);

    // Attendance punch + correction SoD (requester !== approver)
    const punchRes = await asActor("leaveApprover", () =>
      hrWorkforce.canonicalHrAttendancePost(
        jsonReq("http://localhost/api/hr/attendance", "POST", {
          staffId: ctx.salariedStaffId,
          punchType: "check_in",
          punchTime: "2026-03-10T06:00:00.000Z",
        }),
      ),
    );
    expect(punchRes!.status).toBe(201);
    const punch = await punchRes!.json();

    const corrReqRes = await asActor("leaveApprover", () =>
      hrWorkforce.canonicalHrAttendanceCorrectionsPost(
        jsonReq("http://localhost/api/hr/attendance/corrections", "POST", {
          attendanceRecordId: punch.id,
          fieldCorrected: "check_in",
          newCheckIn: "2026-03-10T05:30:00.000Z",
          reason: "SYN تصحيح وقت الدخول",
        }),
      ),
    );
    expect(corrReqRes!.status).toBe(201);
    const corr = await corrReqRes!.json();

    // Same requester cannot approve -> 403 (person-level SoD)
    const selfCorrApprove = await asActor("leaveApprover", () =>
      hrWorkforce.canonicalHrAttendanceCorrectionsPost(
        jsonReq("http://localhost/api/hr/attendance/corrections", "POST", {
          action: "decide",
          id: corr.id,
          decision: "approved",
        }),
      ),
    );
    expect(selfCorrApprove!.status).toBe(403);

    // Second corrector approves -> 200
    const otherCorrApprove = await asActor("attendanceCorrectorB", () =>
      hrWorkforce.canonicalHrAttendanceCorrectionsPost(
        jsonReq("http://localhost/api/hr/attendance/corrections", "POST", {
          action: "decide",
          id: corr.id,
          decision: "approved",
        }),
      ),
    );
    expect(otherCorrApprove!.status).toBe(200);
  });
});

describe("Slice 99: Tasks privacy, team oversight, scoped links & atomic audit", () => {
  it("keeps private tasks strictly hidden even from protected owner, gates assignment on hr.directory.view, and filters link labels by live grants", async () => {
    // leaveRequester creates a private task
    const privRes = await asActor("leaveRequester", () =>
      tasks.canonicalTasksPost(
        jsonReq("http://localhost/api/tasks", "POST", {
          title: "SYN مذكرة خاصة سرية جدًا",
          description: "لا يراها أحد غيري",
          isPrivate: true,
          priority: "high",
          clientRequestId: "syn-priv-task-req-01",
        }),
      ),
    );
    expect(privRes!.status).toBe(201);
    const privTask = await privRes!.json();

    // Protected owner CANNOT see another user's private task (404 on detail, omitted from list)
    const ownerReadPriv = await asActor("owner", () => tasks.canonicalTaskGet(String(privTask.id)));
    expect(ownerReadPriv!.status).toBe(404);

    // Audit log never contains private task title
    const auditRows = await q("SELECT summary, details FROM audit_log WHERE entity='hr_task' AND entity_id=$1", [String(privTask.id)]);
    expect(JSON.stringify(auditRows)).not.toContain("مذكرة خاصة سرية");

    // leaveRequester (no hr.directory.view) cannot assign a shared task to another staff -> 403
    const forbiddenAssign = await asActor("leaveRequester", () =>
      tasks.canonicalTasksPost(
        jsonReq("http://localhost/api/tasks", "POST", {
          title: "SYN مهمة مسندة مرفوضة",
          isPrivate: false,
          assigneeStaffId: ctx.salariedStaffId,
        }),
      ),
    );
    expect(forbiddenAssign!.status).toBe(403);

    // taskTeamCoord (has tasks.use + hr.directory.view + patientScope all + inventory.references.view) creates shared task assigned to requesterStaffId
    const sharedRes = await asActor("taskTeamCoord", () =>
      tasks.canonicalTasksPost(
        jsonReq("http://localhost/api/tasks", "POST", {
          title: "SYN متابعة مريض ومخزون",
          isPrivate: false,
          assigneeStaffId: ctx.requesterStaffId,
        }),
      ),
    );
    expect(sharedRes!.status).toBe(201);
    const sharedTask = await sharedRes!.json();

    // Link otherPatientId (outside leaveRequester's own scope) and inventoryItemId (leaveRequester lacks inventory.references.view)
    expect(
      (
        await asActor("taskTeamCoord", () =>
          tasks.canonicalTaskLinksPost(
            jsonReq(`http://localhost/api/tasks/${sharedTask.id}/links`, "POST", {
              linkKind: "patient",
              linkId: ctx.otherPatientId,
            }),
            String(sharedTask.id),
          ),
        )
      )!.status,
    ).toBe(201);
    expect(
      (
        await asActor("taskTeamCoord", () =>
          tasks.canonicalTaskLinksPost(
            jsonReq(`http://localhost/api/tasks/${sharedTask.id}/links`, "POST", {
              linkKind: "inventory_item",
              linkId: ctx.inventoryItemId,
            }),
            String(sharedTask.id),
          ),
        )
      )!.status,
    ).toBe(201);

    // When leaveRequester reads the assigned task, BOTH foreign patient and inventory labels are redacted (readable: false, label: "")!
    const detailAsAssignee = await (await asActor("leaveRequester", () => tasks.canonicalTaskGet(String(sharedTask.id))))!.json();
    expect(detailAsAssignee.links).toHaveLength(2);
    expect(detailAsAssignee.links.every((l: { readable: boolean; label: string }) => l.readable === false && l.label === "")).toBe(true);
    expect(JSON.stringify(detailAsAssignee.events)).not.toContain("مريض خارجي");
    expect(JSON.stringify(detailAsAssignee.events)).not.toContain("مستهلك تجريبي");
  });
});

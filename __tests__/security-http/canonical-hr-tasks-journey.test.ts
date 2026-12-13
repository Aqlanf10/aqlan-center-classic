/**
 * M2 slices 99 & 100 — HR & Tasks canonical HTTP security journey on the built application,
 * owned PostgreSQL database and server. Synthetic data only; zero DDL on requests.
 */
import { afterAll, beforeAll, expect, it } from "vitest";
import { openCanonicalJourney, type CanonicalJourney } from "./_canonical-journey-harness";

const ACCOUNTS = {
  owner: {
    username: "canon-hrt100-owner",
    role: "admin",
    display: "المالك التجريبي",
  },
  hrManagerNoPay: {
    username: "canon-hrt100-mgr",
    role: "admin",
    display: "مدير الموارد بدون رواتب",
    grants: {
      "hr.directory.view": true,
      "hr.staff.manage": true,
      "hr.reports.view": true,
      "hr.schedules.manage": true,
      "tasks.use": true,
    },
  },
  payrollOfficer: {
    username: "canon-hrt100-pay",
    role: "accountant",
    display: "مسؤول الرواتب",
    grants: {
      "hr.directory.view": true,
      "hr.staff.manage": true,
      "hr.payroll.manage": true,
      "hr.reports.view": true,
    },
  },
  doctorSelf: {
    username: "canon-hrt100-doc",
    role: "doctor",
    doctor: true,
    patientScope: "own",
    display: "طبيب المهام والإجازات",
    grants: {
      "tasks.use": true,
      "hr.leaves.request": true,
    },
  },
} as const;

type Key = keyof typeof ACCOUNTS;
let journey: CanonicalJourney<Key>;

beforeAll(async () => {
  journey = await openCanonicalJourney({
    portOffset: 152,
    accounts: ACCOUNTS,
    ownerKey: "owner",
    async seed(db) {
      await db.query(
        `INSERT INTO hr_leave_types(code, name_ar, is_paid, default_days_per_year, allow_negative, requires_attachment)
         VALUES('annual', 'إجازة سنوية', TRUE, 21, FALSE, FALSE)
         ON CONFLICT (code) DO NOTHING`,
      );
    },
  });
}, 300_000);

afterAll(async () => {
  await journey?.close();
}, 60_000);

it("HTTP: /api/hr/staff and /api/hr/reports enforce rule 6615124926 (salary & payroll omitted without hr.payroll.manage) with zero DDL", async () => {
  const pay = await journey.login("payrollOfficer");
  const mgr = await journey.login("hrManagerNoPay");

  // payrollOfficer creates salaried staff
  const createdRes = await journey.api("/api/hr/staff", pay.cookie, {
    method: "POST",
    body: JSON.stringify({
      fullName: "موظف تجريبي براتب",
      jobTitle: "فني",
      department: "assistants",
      hireDate: "2026-01-01",
      workStatus: "active",
      contractKind: "salary",
      salaryAmountMinor: 165_000,
      salaryCurrency: "YER",
      salaryPeriod: "monthly",
      salaryEffectiveOn: "2026-01-01",
    }),
  });
  expect(createdRes.status).toBe(201);
  expect(createdRes.headers.get("cache-control") ?? "").toMatch(/no-store/);
  const staff = (await createdRes.json()) as { id: number };

  // hrManagerNoPay reads /api/hr/staff and /api/hr/staff/[id]: zero trace of 165000!
  const mgrListRes = await journey.api("/api/hr/staff", mgr.cookie);
  expect(mgrListRes.status).toBe(200);
  expect(await mgrListRes.text()).not.toContain("165000");

  const mgrDetailRes = await journey.api(`/api/hr/staff/${staff.id}`, mgr.cookie);
  expect(mgrDetailRes.status).toBe(200);
  expect(await mgrDetailRes.text()).not.toContain("165000");

  // hrManagerNoPay reads /api/hr/reports: omits payrollSummaryByCurrency
  const mgrRep = await (await journey.api("/api/hr/reports", mgr.cookie)).json();
  expect(mgrRep).toHaveProperty("staffSummary");
  expect(mgrRep).not.toHaveProperty("payrollSummaryByCurrency");

  // hrManagerNoPay denied /api/hr/payroll/periods -> 403
  expect((await journey.api("/api/hr/payroll/periods", mgr.cookie)).status).toBe(403);
  expect(await journey.ddlLog()).toEqual([]);
});

it("HTTP: /api/tasks isolates private tasks even from owner and enforces atomic checklist/comment writes with zero DDL", async () => {
  const doc = await journey.login("doctorSelf");
  const owner = await journey.login("owner");

  const createPriv = await journey.api("/api/tasks", doc.cookie, {
    method: "POST",
    body: JSON.stringify({
      title: "مهمة خاصة تجريبية للطبيب",
      description: "خاصة",
      isPrivate: true,
      priority: "normal",
      clientRequestId: "canon-hrt-priv-task-01",
    }),
  });
  expect(createPriv.status).toBe(201);
  const privTask = (await createPriv.json()) as { id: number };

  // Owner gets 404 on doctor's private task
  expect((await journey.api(`/api/tasks/${privTask.id}`, owner.cookie)).status).toBe(404);

  // Doctor adds checklist item & comment on own private task
  expect(
    (
      await journey.api(`/api/tasks/${privTask.id}/checklist`, doc.cookie, {
        method: "POST",
        body: JSON.stringify({ op: "add", label: "مراجعة الملاحظات", clientRequestId: "canon-hrt-chk-01" }),
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await journey.api(`/api/tasks/${privTask.id}/comments`, doc.cookie, {
        method: "POST",
        body: JSON.stringify({ body: "تمت المراجعة", clientRequestId: "canon-hrt-cmt-01" }),
      })
    ).status,
  ).toBe(201);

  // Regenerate inventory / check zero DDL on all runtime requests
  expect(await journey.ddlLog()).toEqual([]);
});

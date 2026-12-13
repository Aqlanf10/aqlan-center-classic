/**
 * M2 slices 101–105: Final 50 canonical staff routes on real PostgreSQL 18.
 * Verifies Owner Money Visibility Rule (6615124926) across users, material rates,
 * settings history, audit log, executive KPIs and daily-clinic closing report,
 * plus canonical messaging, display announcements, saved reports, and guarded legacy
 * inventory/account writers. Synthetic data only.
 */
vi.mock("server-only", () => ({}));
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { VerifiedDurableSession } from "../../lib/staff-durable-session";
import { assertRealPostgresUrl, stubPostgresEnv } from "./_setup";
import {
  openCanonicalInventoryDatabase,
  type CanonicalInventoryDatabase,
} from "./_canonical-inventory-fixture";

let activeEnvelope:
  | { kind: "canonical"; handle: VerifiedDurableSession }
  | { kind: "denied" } = { kind: "denied" };
vi.mock("../../lib/staff-session-admission", () => ({
  selectRequestStaffEnvelope: async () => activeEnvelope,
}));

assertRealPostgresUrl();
stubPostgresEnv();
vi.stubEnv("SESSION_SECRET", "synthetic-canonical-m2-final50-secret-101-105");

const db = await import("../../lib/db");
const settingsUsers = await import("../../lib/canonical-settings-users");
const reportsAuditExec = await import("../../lib/canonical-reports-audit-executive");
const messagesMod = await import("../../lib/canonical-messages");
const inventoryMod = await import("../../lib/canonical-inventory-remaining");

const ACCOUNTS = {
  owner: { username: "SYN-F50-OWNER", role: "admin" },
  settingsOps: {
    username: "SYN-F50-OPS",
    role: "reception",
    patientScope: "all",
    grants: {
      "settings.view": true,
      "settings.operational.edit": true,
      "messages.use": true,
      "reports.operational.view": true,
      "inventory.references.view": true,
      "inventory.items.create": true,
    },
  },
  costViewer: {
    username: "SYN-F50-COST",
    role: "accountant",
    grants: {
      "settings.view": true,
      "finance.cost-prices.view": true,
      "reports.financial.view": true,
    },
  },
  auditorNoMoney: {
    username: "SYN-F50-AUD",
    role: "admin",
    grants: {
      "audit.view": true,
      "staff.view": true,
      "staff.profile.edit": true,
    },
  },
  ownCommissionDoctor: {
    username: "SYN-F50-DOC",
    role: "doctor",
    doctor: true,
    patientScope: "own",
    grants: {
      "finance.commissions.view-own": true,
      "messages.use": true,
      "reports.operational.view": true,
    },
  },
} as const;

type Key = keyof typeof ACCOUNTS;
let fx: CanonicalInventoryDatabase<Key>;

async function asHandle(key: Key): Promise<VerifiedDurableSession> {
  return fx.session(key);
}

async function asActor<T>(key: Key, fn: () => Promise<T>): Promise<T> {
  activeEnvelope = { kind: "canonical", handle: await fx.session(key) };
  try {
    return await fn();
  } finally {
    activeEnvelope = { kind: "denied" };
  }
}

beforeAll(async () => {
  fx = await openCanonicalInventoryDatabase(db, ACCOUNTS, "owner");
  // Seed a finance setting audit row and a monetary audit row with synthetic values
  await fx.pool.query(
    `INSERT INTO audit_log (action, entity, entity_id, actor, actor_role, summary, details)
     VALUES
       ('clinic_settings.update', 'clinic_setting', 'finance.rate.USD', 'SYN-F50-OWNER', 'admin', 'تعديل سعر الصرف',
        '{"المفتاح":"finance.rate.USD","الفئة":"finance","قبل":"530","بعد":"545"}'::jsonb),
       ('expense.create', 'expense', '901', 'SYN-F50-OWNER', 'admin', 'سند مصروف اصطناعي',
        '{"المبلغ":77500,"البيان":"SYN قرطاسية"}'::jsonb)`,
  );
  // Seed a synthetic commission_config on ownCommissionDoctor's user row
  await fx.pool.query(
    `UPDATE users SET commission_config = '{"defaultPercent":35}' WHERE username = 'SYN-F50-DOC'`,
  );
}, 180_000);

afterAll(async () => {
  await fx?.close();
}, 60_000);

describe("M2 Slices 101–105 — Real PostgreSQL 18 canonical verification", () => {
  it("enforces finance.cost-prices.view on GET /api/settings/material-rates and allows operational rate updates", async () => {
    const opsHandle = await asHandle("settingsOps");
    const denied = await settingsUsers.canonicalMaterialRatesGet(opsHandle);
    expect(denied.status).toBe(403);

    const written = await settingsUsers.canonicalMaterialRatesPost(
      new Request("http://localhost/api/settings/material-rates", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ category: "ortho", rate: 7.5 }),
      }),
      opsHandle,
    );
    expect(written.status).toBe(200);

    const costHandle = await asHandle("costViewer");
    const allowed = await settingsUsers.canonicalMaterialRatesGet(costHandle);
    expect(allowed.status).toBe(200);
    const body = await allowed.json();
    expect(body.rates.some((r: { category: string; rateBp: number }) => r.category === "ortho" && r.rateBp === 750)).toBe(true);
  });

  it("manages display announcements with pure read-only GET and atomic audited writes", async () => {
    const opsHandle = await asHandle("settingsOps");
    const created = await settingsUsers.canonicalDisplayAnnouncementsPost(
      new Request("http://localhost/api/settings/display/announcements", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "SYN ترحيب", body: "أهلًا بكم في العيادة" }),
      }),
      opsHandle,
    );
    expect(created.status).toBe(201);
    const { announcement } = await created.json();

    const listed = await settingsUsers.canonicalDisplayAnnouncementsGet(opsHandle);
    expect(listed.status).toBe(200);
    const listBody = await listed.json();
    expect(listBody.announcements.some((a: { id: number }) => a.id === announcement.id)).toBe(true);

    const removed = await settingsUsers.canonicalDisplayAnnouncementsIdDelete(
      String(announcement.id),
      opsHandle,
    );
    expect(removed.status).toBe(200);
  });

  it("omits finance setting values in settings/history and money keys in /api/audit when financial grants are absent (rule 6615124926)", async () => {
    const audHandle = await asHandle("auditorNoMoney");
    const histRes = await settingsUsers.canonicalSettingsHistoryGet(
      new Request("http://localhost/api/settings/history?key=finance.rate.USD"),
      audHandle,
    );
    expect(histRes.status).toBe(200);
    const histRows = await histRes.json();
    expect(histRows.length).toBeGreaterThanOrEqual(1);
    expect(histRows[0]).not.toHaveProperty("before");
    expect(histRows[0]).not.toHaveProperty("after");
    expect(JSON.stringify(histRows[0])).not.toContain("545");

    const auditRes = await reportsAuditExec.canonicalAuditGet(
      new Request("http://localhost/api/audit?action=expense.create"),
      audHandle,
    );
    expect(auditRes.status).toBe(200);
    const auditBody = await auditRes.json();
    expect(auditBody.entries.length).toBeGreaterThanOrEqual(1);
    expect(auditBody.entries[0].details).not.toHaveProperty("المبلغ");
    expect(JSON.stringify(auditBody.entries[0].details)).not.toContain("77500");

    const ownerAudit = await reportsAuditExec.canonicalAuditGet(
      new Request("http://localhost/api/audit?action=expense.create"),
      await asHandle("owner"),
    );
    const ownerAuditBody = await ownerAudit.json();
    expect(ownerAuditBody.entries[0].details["المبلغ"]).toBe(77500);
  });

  it("projects commissionConfig on GET /api/users, refuses ready-state POST /api/users with 409, and updates displayName via CAS on PATCH /api/users/[id]", async () => {
    const audHandle = await asHandle("auditorNoMoney");
    const ownerHandle = await asHandle("owner");

    const audList = await (await settingsUsers.canonicalUsersGet(audHandle)).json();
    const docForAud = audList.find((u: { username: string }) => u.username === "SYN-F50-DOC");
    expect(docForAud).toBeTruthy();
    expect(docForAud).not.toHaveProperty("commissionConfig");
    expect(docForAud).not.toHaveProperty("permissions");
    expect(docForAud.version).toMatch(/^[0-9a-f]{64}$/);

    const ownerList = await (await settingsUsers.canonicalUsersGet(ownerHandle)).json();
    const docForOwner = ownerList.find((u: { username: string }) => u.username === "SYN-F50-DOC");
    expect(docForOwner.commissionConfig).toMatchObject({ defaultPercent: 35 });

    // POST /api/users: 403 without staff.accounts.create, 409 ready_account_create_requires_b2 for owner
    const postPayload = {
      username: "syn_new_staff",
      displayName: "SYN موظف جديد",
      password: "Password#1234",
      role: "reception",
    };
    const deniedCreate = await settingsUsers.canonicalUsersPost(
      new Request("http://localhost/api/users", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(postPayload),
      }),
      audHandle,
    );
    expect(deniedCreate.status).toBe(403);

    const heldCreate = await settingsUsers.canonicalUsersPost(
      new Request("http://localhost/api/users", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(postPayload),
      }),
      ownerHandle,
    );
    expect(heldCreate.status).toBe(409);
    expect((await heldCreate.json()).code).toBe("ready_account_create_requires_b2");

    // PATCH /api/users/[id] with expectedVersion CAS: delegate without target's grants refused 403; owner succeeds 200
    const deniedPatch = await settingsUsers.canonicalUsersIdPatch(
      new Request(`http://localhost/api/users/${docForOwner.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          expectedVersion: docForOwner.version,
          displayName: "SYN تعديل مرفوض",
        }),
      }),
      String(docForOwner.id),
      audHandle,
    );
    expect(deniedPatch.status).toBe(403);

    const patched = await settingsUsers.canonicalUsersIdPatch(
      new Request(`http://localhost/api/users/${docForOwner.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          expectedVersion: docForOwner.version,
          displayName: "SYN طبيب محدّث",
        }),
      }),
      String(docForOwner.id),
      ownerHandle,
    );
    expect(patched.status).toBe(200);
    const patchedBody = await patched.json();
    expect(patchedBody.displayName).toBe("SYN طبيب محدّث");
  });

  it("projects executive KPIs and daily-clinic closing report strictly by financial grants", async () => {
    const docHandle = await asHandle("ownCommissionDoctor");
    const opsHandle = await asHandle("settingsOps");
    const ownerHandle = await asHandle("owner");

    // ownCommissionDoctor sees operational + occupancy + ownCommission, never clinic-wide billing/expenses/payables
    const execDoc = await reportsAuditExec.canonicalExecutiveGet(
      new Request("http://localhost/api/executive"),
      docHandle,
    );
    expect(execDoc.status).toBe(200);
    const execDocBody = await execDoc.json();
    expect(execDocBody).toHaveProperty("operational");
    expect(execDocBody).toHaveProperty("ownCommission");
    expect(execDocBody).not.toHaveProperty("billingByCurrency");
    expect(execDocBody).not.toHaveProperty("expensesByCurrency");
    expect(execDocBody).not.toHaveProperty("payableByCurrency");

    // settingsOps (patientScope all, reports.operational.view without reports.financial.view) sees operational daily-clinic only
    const dailyOps = await reportsAuditExec.canonicalDailyClinicReportGet(
      new Request("http://localhost/api/reports/daily-clinic?date=2026-12-01"),
      opsHandle,
    );
    expect(dailyOps.status).toBe(200);
    const dailyOpsBody = await dailyOps.json();
    expect(dailyOpsBody).toHaveProperty("attendees");
    expect(dailyOpsBody).not.toHaveProperty("invoices");
    expect(dailyOpsBody).not.toHaveProperty("receipts");
    expect(dailyOpsBody).not.toHaveProperty("expenses");

    // ownCommissionDoctor (patientScope own) is refused clinic-wide daily-clinic report (403)
    const dailyDoc = await reportsAuditExec.canonicalDailyClinicReportGet(
      new Request("http://localhost/api/reports/daily-clinic?date=2026-12-01"),
      docHandle,
    );
    expect(dailyDoc.status).toBe(403);

    // Owner sees full daily-clinic report including invoices and expenses
    const dailyOwner = await reportsAuditExec.canonicalDailyClinicReportGet(
      new Request("http://localhost/api/reports/daily-clinic?date=2026-12-01"),
      ownerHandle,
    );
    expect(dailyOwner.status).toBe(200);
    const dailyOwnerBody = await dailyOwner.json();
    expect(dailyOwnerBody).toHaveProperty("invoices");
    expect(dailyOwnerBody).toHaveProperty("expenses");
  });

  it("supports canonical colleague messaging, saved reports ownership, and guarded legacy inventory item creation", async () => {
    const ownerList = await (
      await settingsUsers.canonicalUsersGet(await asHandle("owner"))
    ).json();
    const docUser = ownerList.find((u: { username: string }) => u.username === "SYN-F50-DOC");

    // Colleague direct message under messages.use
    const msgRes = await asActor("settingsOps", () =>
      messagesMod.canonicalMessagesPost(
        new Request("http://localhost/api/messages", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ to: { type: "user", id: docUser.id }, body: "SYN رسالة داخلية" }),
        }),
      ),
    );
    expect(msgRes?.status).toBe(201);

    // Saved report: non-owner cannot share (`isShared: true` -> 403), can save private operational report (`201`)
    const opsHandle = await asHandle("settingsOps");
    const shareDenied = await reportsAuditExec.canonicalSavedReportsPost(
      new Request("http://localhost/api/reports/saved", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "SYN تقرير مشترك مرفوض",
          reportId: "visits",
          sectionId: "operational",
          queryString: "report=visits&preset=today",
          isShared: true,
        }),
      }),
      opsHandle,
    );
    expect(shareDenied.status).toBe(403);

    const savedOk = await reportsAuditExec.canonicalSavedReportsPost(
      new Request("http://localhost/api/reports/saved", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "SYN تقريري الخاص",
          reportId: "visits",
          sectionId: "operational",
          queryString: "report=visits&preset=today",
        }),
      }),
      opsHandle,
    );
    expect(savedOk.status).toBe(201);

    // Inventory GET works (200) and legacy POST /api/inventory refuses 409 after proving inventory.items.create
    const invGet = await asActor("settingsOps", () => inventoryMod.canonicalInventoryGet());
    expect(invGet?.status).toBe(200);

    const invPost = await asActor("settingsOps", () =>
      inventoryMod.canonicalInventoryPost(
        new Request("http://localhost/api/inventory", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "SYN قفازات" }),
        }),
      ),
    );
    expect(invPost?.status).toBe(409);
  });
});

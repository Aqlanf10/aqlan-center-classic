/**
 * M2 slices 101–105 — Final 50 routes canonical HTTP security journey on the built application,
 * owned PostgreSQL database and server. Synthetic data only; zero DDL on requests.
 */
import { afterAll, beforeAll, expect, it } from "vitest";
import { openCanonicalJourney, type CanonicalJourney } from "./_canonical-journey-harness";

const ACCOUNTS = {
  owner: {
    username: "canon-f50-owner",
    role: "admin",
    display: "المالك التجريبي",
  },
  opsCoord: {
    username: "canon-f50-ops",
    role: "reception",
    patientScope: "all",
    display: "منسق التشغيل",
    grants: {
      "settings.view": true,
      "settings.operational.edit": true,
      "reports.operational.view": true,
      "messages.use": true,
      "staff.view": true,
      "audit.view": true,
      "inventory.references.view": true,
    },
  },
  ownDoc: {
    username: "canon-f50-doc",
    role: "doctor",
    doctor: true,
    patientScope: "own",
    display: "طبيب بعمولته الخاصة",
    grants: {
      "finance.commissions.view-own": true,
      "messages.use": true,
      "reports.operational.view": true,
    },
  },
} as const;

type Key = keyof typeof ACCOUNTS;
let journey: CanonicalJourney<Key>;

beforeAll(async () => {
  journey = await openCanonicalJourney({
    portOffset: 154,
    accounts: ACCOUNTS,
    ownerKey: "owner",
    async seed(db) {
      await db.query(
        `UPDATE users SET commission_config = '{"defaultPercent":40}' WHERE username = 'canon-f50-doc'`,
      );
    },
  });
}, 300_000);

afterAll(async () => {
  await journey?.close();
}, 60_000);

it("HTTP: enforces money visibility (rule 6615124926) and capability gates across final M2 routes with zero DDL", async () => {
  const owner = await journey.login("owner");
  const ops = await journey.login("opsCoord");
  const doc = await journey.login("ownDoc");

  // 1) /api/users: opsCoord (staff.view without commission grants) sees accounts without commissionConfig; owner sees commissionConfig
  const opsUsersRes = await journey.api("/api/users", ops.cookie);
  expect(opsUsersRes.status).toBe(200);
  expect(opsUsersRes.headers.get("cache-control")).toContain("no-store");
  const opsUsers = await opsUsersRes.json();
  const docInOps = opsUsers.find((u: { username: string }) => u.username === "canon-f50-doc");
  expect(docInOps).toBeTruthy();
  expect(docInOps).not.toHaveProperty("commissionConfig");

  const ownerUsers = await (await journey.api("/api/users", owner.cookie)).json();
  const docInOwner = ownerUsers.find((u: { username: string }) => u.username === "canon-f50-doc");
  expect(docInOwner.commissionConfig).toMatchObject({ defaultPercent: 40 });

  // 2) /api/settings/material-rates: opsCoord refused 403 on GET (missing finance.cost-prices.view), owner 200
  expect((await journey.api("/api/settings/material-rates", ops.cookie)).status).toBe(403);
  expect((await journey.api("/api/settings/material-rates", owner.cookie)).status).toBe(200);

  // 3) /api/executive: ownDoc gets operational + ownCommission only, never clinic-wide billing/expenses
  const execDocRes = await journey.api("/api/executive", doc.cookie);
  expect(execDocRes.status).toBe(200);
  const execDoc = await execDocRes.json();
  expect(execDoc).toHaveProperty("operational");
  expect(execDoc).not.toHaveProperty("billingByCurrency");
  expect(execDoc).not.toHaveProperty("expensesByCurrency");

  // 4) /api/reports/daily-clinic: opsCoord gets operational-only report (no invoices/expenses); ownDoc refused 403
  expect((await journey.api("/api/reports/daily-clinic?date=2026-12-01", doc.cookie)).status).toBe(403);
  const dailyOps = await (
    await journey.api("/api/reports/daily-clinic?date=2026-12-01", ops.cookie)
  ).json();
  expect(dailyOps).toHaveProperty("attendees");
  expect(dailyOps).not.toHaveProperty("invoices");
  expect(dailyOps).not.toHaveProperty("expenses");

  // 5) /api/settings/display/announcements + /api/messages + /api/settings/readiness
  const annCreate = await journey.api("/api/settings/display/announcements", ops.cookie, {
    method: "POST",
    body: JSON.stringify({ title: "SYN إعلان صالة", body: "يرجى الانتظار في الاستراحة" }),
  });
  expect(annCreate.status).toBe(201);

  const msgCreate = await journey.api("/api/messages", ops.cookie, {
    method: "POST",
    body: JSON.stringify({ to: { type: "user", id: docInOps.id }, body: "SYN تحية للطبيب" }),
  });
  expect(msgCreate.status).toBe(201);

  const readinessRes = await journey.api("/api/settings/readiness", ops.cookie);
  expect(readinessRes.status).toBe(200);

  expect(await journey.ddlLog()).toEqual([]);
});

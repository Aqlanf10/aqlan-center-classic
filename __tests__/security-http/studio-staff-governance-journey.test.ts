import { afterAll, beforeAll, expect, it } from "vitest";
import { openCanonicalJourney, type CanonicalJourney } from "./_canonical-journey-harness";
import { STAFF_CAPABILITY_LABELS } from "../../lib/staff-capability-labels";
import { httpTestCredential } from "./_credentials";

const accounts = {
  admin: { username: "studio-admin", display: "مدير التجربة", role: "admin" },
  owner: { username: "studio-owner", display: "مالك التجربة", role: "admin" },
  doctor: { username: "studio-doctor", display: "طبيب التجربة", role: "doctor", doctor: true, patientScope: "own", appointmentScope: "own" },
  accountant: { username: "studio-accountant", display: "محاسب التجربة", role: "accountant" },
  cashier: { username: "studio-cashier", display: "كاشير التجربة", role: "cashier" },
  reception: { username: "studio-reception", display: "استقبال التجربة", role: "reception", grants: { "staff.view": true } },
  assistant: { username: "studio-assistant", display: "مساعد التجربة", role: "assistant" },
} as const;
type Account = keyof typeof accounts;
let journey: CanonicalJourney<Account>;

beforeAll(async () => {
  journey = await openCanonicalJourney({
    portOffset: 156, accounts, ownerKey: "owner",
    async seed(db, ids) {
      await db.query("UPDATE users SET specialty=$1 WHERE id=$2", ["تقويم تجريبي", ids.doctor]);
    },
  });
}, 240_000);
afterAll(async () => { await journey?.close(); }, 60_000);

it("keeps the account label, active doctor link, protected owner and explicit directory grant independent", async () => {
  const keys = Object.keys(accounts) as Account[];
  expect(journey.ids.admin).toBeLessThan(journey.ids.owner);
  for (const key of keys) {
    const { status, cookie } = await journey.login(key);
    expect(status, key).toBe(200);
    const me = await journey.api("/api/auth/me", cookie);
    expect(me.status, key).toBe(200);
    expect(await me.json(), key).toMatchObject({
      username: accounts[key].username, role: accounts[key].role, isOwner: key === "owner",
      doctorPartyId: key === "doctor" ? journey.parties.doctor : null,
      patientScope: key === "owner" ? "all" : key === "doctor" ? "own" : "none",
    });
    expect((await journey.api("/api/staff-access", cookie)).status, key).toBe(key === "owner" || key === "reception" ? 200 : 403);
    expect((await journey.api("/api/settings/patient-numbering", cookie)).status, key).toBe(key === "owner" ? 200 : 403);
  }
});

it("opens Studio's settings entry, filters staff, shows a verified clinician's specialty and preserves the account creation hold", async () => {
  const context = await journey.browser.newContext({ viewport: { width: 390, height: 844 }, locale: "ar" });
  try {
    const page = await context.newPage();
    await journey.browserLogin(page, "owner");
    await page.goto(journey.baseUrl + "/settings/users");
    await page.getByRole("button", { name: "لوحة صلاحيات الوحدات" }).click();
    const directory = page.getByTestId("staff-directory");
    await directory.getByText(accounts.doctor.username).waitFor();
    await page.getByLabel("الدور", { exact: true }).selectOption("doctor");
    await page.getByLabel("حالة الحساب", { exact: true }).selectOption("active");
    await page.getByRole("searchbox", { name: "بحث في دليل الطاقم" }).fill("studio-doc");
    await expect.poll(() => directory.locator("li").count()).toBe(1);
    await page.getByLabel("اختيار الموظف").selectOption(String(journey.ids.doctor));
    const editor = page.getByTestId("capability-editor");
    await editor.getByText("تخصص الطبيب المرتبط: تقويم تجريبي").waitFor();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);

    const owner = await journey.login("owner");
    const request = (role: string) => journey.api("/api/users", owner.cookie, {
      method: "POST",
      body: JSON.stringify({ username: "studio-unbound", displayName: "اختبار تسجيل الحساب", role,
        password: httpTestCredential("studio-isolated-enrolment") }),
    });
    const held = await request("reception");
    expect(held.status).toBe(409);
    expect((await held.json()).code).toBe("ready_account_create_requires_b2");
    expect((await request("service")).status).toBe(400);
    expect((await journey.db.query("SELECT count(*)::int AS n FROM users WHERE username=$1", ["studio-unbound"])).rows[0].n).toBe(0);
  } finally {
    await context.close();
  }
});


it("revokes and grants in the Studio editor, enforces the new directory access, and displays only that employee's audit", async () => {
  const context = await journey.browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "ar" });
  try {
    const page = await context.newPage();
    await journey.browserLogin(page, "owner");
    await page.goto(journey.baseUrl + "/settings/users");
    await page.getByRole("button", { name: "لوحة صلاحيات الوحدات" }).click();
    const row = page.getByTestId("staff-directory").locator("li", { hasText: accounts.reception.username });
    await row.getByRole("button", { name: "الحساب والصلاحيات" }).click();
    const editor = page.getByTestId("capability-editor");
    await editor.getByText(accounts.reception.display, { exact: true }).waitFor();
    const capability = editor.getByRole("checkbox", { name: STAFF_CAPABILITY_LABELS["staff.view"], exact: true });
    const auditPath = `/api/staff-access/audit?userId=${journey.ids.reception}`;
    for (const grant of [false, true]) {
      const before = await journey.login("reception");
      expect((await journey.api("/api/staff-access", before.cookie)).status).toBe(grant ? 403 : 200);
      expect((await journey.api(auditPath, before.cookie)).status).toBe(403);
      await capability.setChecked(grant);
      await editor.getByRole("button", { name: "حفظ الصلاحيات" }).click();
      const preview = editor.getByTestId("change-preview");
      expect(await preview.getByTestId(grant ? "preview-added" : "preview-removed").textContent()).toContain(STAFF_CAPABILITY_LABELS["staff.view"]);
      expect((await journey.api("/api/staff-access", before.cookie)).status).toBe(grant ? 403 : 200);
      await preview.getByRole("button", { name: "تأكيد الحفظ" }).click();
      await expect.poll(() => editor.getByRole("status").textContent()).toMatch(/حُفظت الصلاحيات/);
      expect((await journey.api("/api/staff-access", before.cookie)).status).toBe(401);
      const fresh = await journey.login("reception");
      expect((await journey.api("/api/staff-access", fresh.cookie)).status).toBe(grant ? 200 : 403);
    }
    await page.getByRole("button", { name: "سجل تغييرات الوصول" }).click();
    await page.getByText(`مُنحت: ${STAFF_CAPABILITY_LABELS["staff.view"]}`).waitFor();
    await page.getByText(`سُحبت: ${STAFF_CAPABILITY_LABELS["staff.view"]}`).waitFor();
    const owner = await journey.login("owner");
    const audited = await journey.api(auditPath, owner.cookie);
    expect(audited.status).toBe(200);
    const { entries } = await audited.json();
    expect(entries).toHaveLength(2);
    for (const entry of entries) {
      expect(entry).toMatchObject({ entityId: String(journey.ids.reception), actor: accounts.owner.username });
      expect(entry).not.toHaveProperty("details");
      expect(entry).not.toHaveProperty("sourceIp");
    }
    const unrelated = await journey.api(`/api/staff-access/audit?userId=${journey.ids.doctor}`, owner.cookie);
    expect(await unrelated.json()).toEqual({ entries: [] });
  } finally {
    await context.close();
  }
});

// The retired editor is isolated here for regression coverage of its API contracts.
// The patient page itself is exercised in studio-governed-orthocore-browser.test.ts.
import { openRetiredEditor } from "../helpers/retired-ortho-editors";
import { mkdir, writeFile } from "node:fs/promises";
import { Client } from "pg";
import { chromium, type Browser, type Locator, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { baseUrl, harness } from "./_server";

// CI-only editor regression. All rows are isolated synthetic fixtures;
// browser writes and external requests are blocked before reaching a server.
let h: Awaited<ReturnType<typeof harness>>;
let db: Client; let browser: Browser;
type Fixture = { patientId: number; activeId: number; closedId: number };
const fixtures = new Map<number, Fixture>();
const custom = "وصفة خاصة موثقة";
const objectives = "أهداف خط الأساس الاصطناعي محفوظة";
const planNote = "ملاحظات خطة اصطناعية محفوظة دون تعديل";
beforeAll(async () => {
  h = await harness();
  expect(new URL(h.seeded.dbUrl).pathname).toBe("/aqlan_sec_http");
  expect(new URL(baseUrl).hostname).toBe("127.0.0.1");
  db = new Client({ connectionString: h.seeded.dbUrl, ssl: false }); await db.connect();
  const doctor = (await db.query<{ party_id: number }>("SELECT party_id FROM users WHERE username='secdoctora'")).rows[0].party_id;
  for (const width of [390, 1280]) {
    const patientId = (await db.query<{ id: number }>(
      "INSERT INTO patients (patient_number, full_name, primary_doctor_id) VALUES ($1,$2,$3) RETURNING id",
      [`ORTHO-PRESCRIPTION-${width}-${Date.now()}`, "مريض وصفة تقويم اصطناعي — ليس حقيقياً", doctor],
    )).rows[0].id;
    const activeId = (await db.query<{ id: number }>(
      `INSERT INTO ortho_cases (patient_id, appliance, arches, slot, bracket_system, note, created_by)
       VALUES ($1,'fixed_metal','both','022',NULL,$2,'synthetic-ortho-prescription-ui') RETURNING id`,
      [patientId, planNote],
    )).rows[0].id;
    const closedId = (await db.query<{ id: number }>(
      `INSERT INTO ortho_cases (patient_id, appliance, arches, slot, bracket_system, status, phase,
         baseline_kind, legacy_financial_mode, remaining_objectives, note, created_by)
       VALUES ($1,'fixed_metal','both','022',$2,'completed','retention','legacy','installments',$3,$4,
         'synthetic-ortho-prescription-ui') RETURNING id`,
      [patientId, custom, objectives, planNote],
    )).rows[0].id;
    fixtures.set(width, { patientId, activeId, closedId });
  }
  browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  await mkdir(".settings-ui-artifacts", { recursive: true });
}, 240_000);
afterAll(async () => { await browser?.close(); await db?.end(); });

async function storedState(patientId: number) {
  return (await db.query(`SELECT
    (SELECT COALESCE(jsonb_agg(to_jsonb(c) ORDER BY c.id),'[]'::jsonb) FROM ortho_cases c WHERE c.patient_id=$1) AS cases,
    (SELECT COALESCE(jsonb_agg(to_jsonb(a) ORDER BY a.id),'[]'::jsonb) FROM ortho_adjustments a JOIN ortho_cases c ON c.id=a.case_id WHERE c.patient_id=$1) AS adjustments,
    (SELECT COALESCE(jsonb_agg(to_jsonb(v) ORDER BY v.id),'[]'::jsonb) FROM visits v WHERE v.patient_id=$1) AS visits,
    (SELECT COALESCE(jsonb_agg(to_jsonb(d) ORDER BY d.id),'[]'::jsonb) FROM patient_documents d WHERE d.patient_id=$1) AS documents,
    (SELECT COALESCE(jsonb_agg(to_jsonb(p) ORDER BY p.id),'[]'::jsonb) FROM treatment_plans p WHERE p.patient_id=$1) AS plans,
    (SELECT COALESCE(jsonb_agg(to_jsonb(i) ORDER BY i.id),'[]'::jsonb) FROM plan_installments i JOIN treatment_plans p ON p.id=i.plan_id WHERE p.patient_id=$1) AS installments,
    (SELECT COALESCE(jsonb_agg(to_jsonb(p) ORDER BY p.id),'[]'::jsonb) FROM payments p WHERE p.patient_id=$1) AS payments,
    (SELECT COALESCE(jsonb_agg(to_jsonb(i) ORDER BY i.id),'[]'::jsonb) FROM invoices i WHERE i.patient_id=$1) AS invoices,
    (SELECT COALESCE(jsonb_agg(to_jsonb(a) ORDER BY a.id),'[]'::jsonb) FROM appointments a WHERE a.patient_id=$1) AS appointments`, [patientId])).rows;
}
const workspace = (page: Page) => page.locator('[data-testid="patient-ortho-workspace"]');
const caseCard = (page: Page, caseId: number) => workspace(page).locator(":scope > ul > li")
  .filter({ has: page.getByText(`#${caseId}`, { exact: true }) });
const prescription = (card: Locator) => card.getByText("فلسفة البراكيت", { exact: true }).locator("..").locator(":scope > span").nth(1);
async function ready(page: Page) {
  await expect.poll(() => workspace(page).getAttribute("data-read-state")).toBe("ready");
}
async function openPrescription(card: Locator) {
  // Includes the hidden full label at phone widths, where the visible tab says خطة.
  await card.locator("button").filter({ hasText: "خطة العلاج والميكانيكا" }).click();
  await prescription(card).waitFor({ state: "visible" });
}
async function capture(card: Locator, kind: "unrecorded" | "closed-custom", width: number) {
  const value = prescription(card);
  const financial = card.getByTestId("ortho-financial-context");
  expect(await financial.evaluate(element => element.tagName)).toBe("DETAILS");
  expect(await financial.getAttribute("open")).toBeNull();
  const summary = financial.locator(":scope > summary");
  expect(await summary.innerText()).toBe("مرجع الحالة المالي وشمول الشدّة");
  await summary.focus(); await card.page().keyboard.press("Enter");
  await financial.getByRole("region", { name: "المراجع المالية للعلاج", exact: true }).waitFor();
  expect(await financial.getAttribute("open")).not.toBeNull();
  if (kind === "unrecorded") await financial.getByRole("region", { name: "تهيئة الحالة السابقة", exact: true }).waitFor();
  const summaryBounds = await summary.boundingBox();
  expect(summaryBounds?.height).toBeGreaterThanOrEqual(44);
  expect(summaryBounds?.width).toBeGreaterThanOrEqual(44);
  await summary.focus(); await card.page().keyboard.press("Enter");
  expect(await financial.getAttribute("open")).toBeNull();
  const strategy = card.getByTestId("ortho-strategy-editor");
  const bridgeMessage = "هذه الحالة غير مرتبطة بعد بقائمة المشاكل السريرية. لم يُنشأ رابط تلقائي.";
  await strategy.getByText(bridgeMessage, { exact: true }).waitFor();
  const refresh = strategy.getByRole("button", { name: "تحديث سجل الخطة", exact: true });
  const caseId = (await card.locator("span").filter({ hasText: /^#\d+$/ }).textContent())!.slice(1);
  const [read] = await Promise.all([
    card.page().waitForResponse(response => response.request().method() === "GET"
      && new URL(response.url()).pathname.endsWith(`/ortho/${caseId}/strategy`)),
    refresh.click(),
  ]);
  expect(read.status()).toBe(200);
  await strategy.getByText(bridgeMessage, { exact: true }).waitFor();
  await card.page().evaluate(async () => { await document.fonts.ready; });
  // Keep the complete case card below the app's fixed top bar. Scrolling only
  // its prescription into view allowed the header to cover case identity/status
  // in the first CI screenshots even though the changed value remained readable.
  await card.evaluate((element) => {
    window.scrollTo({ top: Math.max(0, scrollY + element.getBoundingClientRect().top - 80), behavior: "instant" });
  });
  const frame = await card.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const identifier = Array.from(element.querySelectorAll("span")).find((span) => /^#\d+$/.test(span.textContent ?? ""))!;
    const label = identifier.getBoundingClientRect();
    return { top: rect.top, bottom: rect.bottom, viewportHeight: innerHeight, caseLabel: identifier.textContent,
      identityExposed: identifier.contains(document.elementFromPoint(label.left + label.width / 2, label.top + label.height / 2)) };
  });
  expect(frame.top).toBeGreaterThanOrEqual(79);
  expect(frame.bottom).toBeLessThanOrEqual(frame.viewportHeight + 1);
  expect(frame.identityExposed).toBe(true);
  const visibleContent = await card.evaluate(element => {
    const strategy = element.querySelector('[data-testid="ortho-strategy-editor"]')!;
    const specifications = strategy.nextElementSibling!;
    const nodes = [...strategy.querySelectorAll("h4, p, button"), ...specifications.querySelectorAll("h4, span, p")];
    return nodes.map(node => {
      const rect = node.getBoundingClientRect();
      const range = document.createRange(); range.selectNodeContents(node);
      const text = range.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return { text: node.textContent, fontSize: parseFloat(getComputedStyle(node).fontSize),
        visible: getComputedStyle(node).visibility, display: getComputedStyle(node).display,
        left: text.left, right: text.right, top: text.top, bottom: text.bottom,
        exposed: node.contains(hit),
        element: { tag: node.tagName, className: node.className,
          left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom },
        hit: hit ? { tag: hit.tagName, className: hit.getAttribute("class"),
          role: hit.getAttribute("role"), inNavigation: hit.closest("nav") !== null,
          inCard: element.contains(hit) } : null,
        isButton: node.tagName === "BUTTON", width: rect.width, height: rect.height };
    });
  });
  // Preserve the exact synthetic failing scene before fail-closed assertions.
  // Existing CI allowlists already include these paths; no traces or broad upload.
  await card.screenshot({ path: `.settings-ui-artifacts/ortho-prescription-${kind}-${width}.png` });
  await writeFile(`.settings-ui-artifacts/ortho-prescription-${width}-bounds.json`,
    `${JSON.stringify({ phase: "before-visibility-assertions", width, kind, frame, visibleContent }, null, 2)}\n`);
  for (const entry of visibleContent) {
    expect(entry.fontSize).toBeGreaterThanOrEqual(12);
    expect(entry.visible).toBe("visible"); expect(entry.display).not.toBe("none");
    expect(entry.left).toBeGreaterThanOrEqual(-1); expect(entry.right).toBeLessThanOrEqual(width + 1);
    expect(entry.top).toBeGreaterThanOrEqual(79); expect(entry.bottom).toBeLessThanOrEqual(frame.viewportHeight + 1);
    expect(entry.exposed, JSON.stringify({ kind, viewportWidth: width, ...entry })).toBe(true);
    if (entry.isButton) { expect(entry.width).toBeGreaterThanOrEqual(44); expect(entry.height).toBeGreaterThanOrEqual(44); }
  }

  const geometry = await value.evaluate((element) => {
    const box = element.getBoundingClientRect(); const cell = element.parentElement!.getBoundingClientRect();
    const range = document.createRange(); range.selectNodeContents(element); const text = range.getBoundingClientRect();
    const style = getComputedStyle(element);
    return { label: element.textContent, box: { x: box.x, y: box.y, width: box.width, height: box.height },
      cell: { left: cell.left, right: cell.right, top: cell.top, bottom: cell.bottom },
      text: { left: text.left, right: text.right, top: text.top, bottom: text.bottom },
      fontSize: style.fontSize, display: style.display, visibility: style.visibility,
      viewportWidth: innerWidth, documentWidth: document.documentElement.scrollWidth };
  });
  expect(geometry.label).toBe(kind === "unrecorded" ? "غير مسجّلة" : custom);
  expect(geometry.box.width).toBeGreaterThan(0); expect(geometry.box.height).toBeGreaterThan(0);
  expect(geometry.display).not.toBe("none"); expect(geometry.visibility).toBe("visible");
  expect(Number.parseFloat(geometry.fontSize)).toBeGreaterThanOrEqual(12);
  expect(geometry.text.left).toBeGreaterThanOrEqual(geometry.cell.left - 1);
  expect(geometry.text.right).toBeLessThanOrEqual(geometry.cell.right + 1);
  expect(geometry.text.top).toBeGreaterThanOrEqual(geometry.cell.top - 1);
  expect(geometry.text.bottom).toBeLessThanOrEqual(geometry.cell.bottom + 1);
  expect(geometry.cell.left).toBeGreaterThanOrEqual(-1);
  expect(geometry.cell.right).toBeLessThanOrEqual(width + 1);
  expect(geometry.documentWidth).toBeLessThanOrEqual(width + 1);
  await card.screenshot({ path: `.settings-ui-artifacts/ortho-prescription-${kind}-${width}.png` });
  return { ...geometry, frame, visibleContent };
}

describe("isolated orthodontic prescription truth", () => {
  it.each([390, 1280])("retains unrecorded and closed legacy custom prescriptions at %ipx without browser writes", async (width) => {
    const fixture = fixtures.get(width)!;
    const context = await browser.newContext({ viewport: { width, height: width === 390 ? 844 : 1000 },
      locale: "ar-YE", timezoneId: "Asia/Aden", serviceWorkers: "block" });
    const [name, ...value] = h.sessions.admin.cookie.split("=");
    await context.addCookies([{ name, value: value.join("="), url: baseUrl }]);
    const unexpected: string[] = []; const errors: string[] = [];
    await context.route("**/*", async (route) => {
      const request = route.request(); const url = new URL(request.url());
      if (url.origin !== baseUrl || !["GET", "HEAD", "OPTIONS"].includes(request.method())) {
        unexpected.push(`${request.method()} ${url.origin}${url.pathname}`); await route.abort(); return;
      }
      await route.continue();
    });
    const page = await context.newPage(); page.on("pageerror", (error) => errors.push(error.message));
    const waitForOrtho = () => page.waitForResponse((response) => response.request().method() === "GET"
      && new URL(response.url()).pathname === "/api/ortho"
      && new URL(response.url()).searchParams.get("patientId") === String(fixture.patientId));
    const verifyRead = async (response: Awaited<ReturnType<typeof waitForOrtho>>, bracketSystem: string | null) => {
      expect(response.status()).toBe(200);
      const payload = await response.json() as { cases: Array<{ id: number; patientId: number; bracketSystem: string | null }> };
      expect(payload.cases).toHaveLength(2);
      expect(payload.cases.find((row) => row.id === fixture.activeId)).toMatchObject({ patientId: fixture.patientId, bracketSystem });
      expect(payload.cases.find((row) => row.id === fixture.closedId)).toMatchObject({ patientId: fixture.patientId, bracketSystem: custom });
      await ready(page);
    };
    try {
      let before = await storedState(fixture.patientId);
      const [initial] = await Promise.all([waitForOrtho(),
        openRetiredEditor(page, baseUrl, fixture.patientId, "adjustments")]);
      await verifyRead(initial, null);
      const active = caseCard(page, fixture.activeId); const closed = caseCard(page, fixture.closedId);
      await openPrescription(active); await openPrescription(closed);
      expect(await prescription(active).textContent()).toBe("غير مسجّلة");
      expect(await prescription(closed).textContent()).toBe(custom);
      expect(await closed.textContent()).toContain(objectives);
      expect(await closed.textContent()).toContain(planNote);
      expect(await storedState(fixture.patientId)).toEqual(before);

      // Fixture-only edits establish real HTTP round trips for both blank forms
      // and a clinician-recorded literal Roth / MBT. The browser remains read-only.
      for (const recorded of ["", "   ", "Roth / MBT", null]) {
        await db.query("UPDATE ortho_cases SET bracket_system=$1 WHERE id=$2 AND patient_id=$3",
          [recorded, fixture.activeId, fixture.patientId]);
        before = await storedState(fixture.patientId);
        const [response] = await Promise.all([waitForOrtho(),
          workspace(page).getByRole("button", { name: "تحديث كابينة التقويم", exact: true }).click()]);
        await verifyRead(response, recorded);
        expect(await prescription(active).textContent()).toBe(recorded?.trim() ? recorded : "غير مسجّلة");
        expect(await prescription(closed).textContent()).toBe(custom);
        expect(await closed.textContent()).toContain(objectives);
        expect(await storedState(fixture.patientId)).toEqual(before);
      }
      const bounds = { width, active: await capture(active, "unrecorded", width), closed: await capture(closed, "closed-custom", width) };
      await writeFile(`.settings-ui-artifacts/ortho-prescription-${width}-bounds.json`, `${JSON.stringify(bounds, null, 2)}\n`);
      expect(await storedState(fixture.patientId)).toEqual(before);
      expect(unexpected).toEqual([]); expect(errors).toEqual([]);
    } finally { await context.close(); }
  }, 240_000);
});

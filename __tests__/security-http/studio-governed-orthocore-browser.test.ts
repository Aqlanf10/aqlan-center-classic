import { afterAll, beforeAll, expect, it } from "vitest";
import type { Page } from "playwright";
import { openCanonicalJourney, type CanonicalJourney } from "./_canonical-journey-harness";

const accounts = {
  owner: { username: "syn-studio-owner", role: "admin", display: "مالك اختباري" },
  doctor: { username: "syn-studio-doctor", role: "doctor", display: "طبيب تقويم اختباري", doctor: true },
  desk: { username: "syn-studio-desk", role: "reception", display: "استقبال اختباري", patientScope: "all", grants: { "patients.operational-summary.view": true } },
} as const;

let journey: CanonicalJourney<keyof typeof accounts>;
beforeAll(async () => {
  journey = await openCanonicalJourney({ accounts, ownerKey: "owner", portOffset: 161 });
  await journey.db.query(
    `INSERT INTO appointment_services
       (code, name_ar, specialty, legacy_type, default_duration_minutes, created_by)
     VALUES ('ORTHO_FOLLOW_UP', 'متابعة تقويم اصطناعية', 'orthodontics', 'follow_up', 10, 'synthetic')`,
  );
}, 300_000);
afterAll(async () => { await journey?.close(); });

async function syntheticCase(number: string) {
  const { rows: [patient] } = await journey.db.query<{ id: number }>(
    "INSERT INTO patients(patient_number,full_name,primary_doctor_id) VALUES($1,$2,$3) RETURNING id",
    [number, "ملف تقويم اصطناعي", journey.parties.doctor],
  );
  const { rows: [ortho] } = await journey.db.query<{ id: number }>(
    `INSERT INTO ortho_cases(patient_id,appliance,arches,slot,status,phase,start_date,planned_months,responsible_doctor_id,created_by)
     VALUES($1,'fixed_metal','both','022','active','leveling',CURRENT_DATE,18,$2,'synthetic') RETURNING id`,
    [patient.id, journey.parties.doctor],
  );
  return { patientId: patient.id, caseId: ortho.id };
}

async function openUnit(page: Page, patientId: number) {
  await page.goto(`${journey.baseUrl}/patients/${patientId}`);
  await page.getByRole("button", { name: "وحدة التقويم", exact: true }).click();
  const studio = page.getByTestId("unified-ortho-unit");
  await studio.getByRole("button", { name: "الاستبيان", exact: true }).waitFor();
  return studio;
}

it.each([390, 1280])("keeps both questionnaire edits in the same unit during a real save at %ipx", async width => {
  const { patientId, caseId } = await syntheticCase("SYN-SURVEY-" + width);
  const context = await journey.browser.newContext({ viewport: { width, height: 850 }, locale: "ar" });
  const page = await context.newPage();
  const path = `/api/ortho/${caseId}/workspace`;
  let releaseFirst!: () => void;
  const release = new Promise<void>(resolve => { releaseFirst = resolve; });
  const versions: number[] = [];
  try {
    await journey.browserLogin(page, "owner");
    const studio = await openUnit(page, patientId);
    await studio.getByRole("button", { name: "الاستبيان", exact: true }).click();
    const medical = studio.getByRole("group", { name: "التاريخ الطبي والأمراض المزمنة" });
    const dental = studio.getByRole("group", { name: "التاريخ السني والعلاجات السابقة" });
    const originalUrl = page.url();
    // Hold only the first authentic server response. Both edits still pass through
    // the built route and the database version check.
    await page.route("**" + path, async route => {
      if (route.request().method() !== "PUT") return route.continue();
      const response = await route.fetch();
      if (response.status() === 200) {
        versions.push((await response.json()).version);
        if (versions.length === 1) {
          await release;
        }
      }
      await route.fulfill({ response });
    });
    await medical.getByRole("button", { name: "لا يوجد", exact: true }).click();
    await expect.poll(() => versions.length, { timeout: 15_000 }).toBe(1);
    const confirmations: string[] = [];
    page.once("dialog", async dialog => { confirmations.push(dialog.message()); await dialog.dismiss(); });
    await page.getByRole("button", { name: "وحدة التقويم", exact: true }).click();
    expect(confirmations).toEqual(["في تعديل تقويم غير محفوظ. هل تريد مغادرة الحالة؟"]);
    expect(await studio.isVisible()).toBe(true);
    await dental.getByRole("button", { name: "مسجل", exact: true }).click();
    await dental.getByRole("textbox").fill("مراجعة سنية اصطناعية");
    releaseFirst();
    await expect.poll(() => versions.length, { timeout: 12_000 }).toBe(2);
    expect(versions[1]).toBe(versions[0] + 1);
    expect(page.url()).toBe(originalUrl);
    expect(await dental.getByRole("textbox").inputValue()).toBe("مراجعة سنية اصطناعية");
    expect(await medical.getByRole("button", { name: "لا يوجد", exact: true }).getAttribute("aria-pressed")).toBe("true");

    await openUnit(page, patientId);
    await studio.getByRole("button", { name: "الاستبيان", exact: true }).click();
    expect(await medical.getByRole("button", { name: "لا يوجد", exact: true }).getAttribute("aria-pressed")).toBe("true");
    expect(await dental.getByRole("textbox").inputValue()).toBe("مراجعة سنية اصطناعية");
  } finally {
    releaseFirst();
    await context.close();
  }
}, 90_000);

it("records one adjustment and report in the same case, resolves its responsible doctor for booking and protects its media", async () => {
  const { patientId, caseId } = await syntheticCase("SYN-ORTHO-LINKS");
  const context = await journey.browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "ar" });
  try {
    const page = await context.newPage();
    await journey.browserLogin(page, "owner");
    const studio = await openUnit(page, patientId);
    await studio.getByRole("button", { name: "الشدّات والجلسات", exact: true }).click();
    await studio.getByPlaceholder(/تبديل الأسلاك/).fill("مراجعة شدّة اصطناعية");
    await studio.getByRole("button", { name: "حفظ كمسودة للمراجعة", exact: true }).click();
    await expect.poll(async () =>
      (await journey.db.query("SELECT done, is_draft FROM ortho_adjustments WHERE case_id=$1", [caseId])).rows,
    { timeout: 15_000 }).toEqual([{ done: "مراجعة شدّة اصطناعية", is_draft: true }]);

    await studio.getByRole("button", { name: "التقارير والطباعة", exact: true }).click();
    await studio.locator("textarea[rows='14']").fill("تقرير تقويم اصطناعي محفوظ");
    await studio.getByRole("button", { name: "حفظ نسخة التقرير في الملف", exact: true }).click();
    await expect.poll(async () =>
      (await journey.db.query("SELECT workspace_json->'customReports'->0->>'body' AS body FROM ortho_case_workspaces WHERE case_id=$1", [caseId])).rows,
    { timeout: 12_000 }).toEqual([{ body: "تقرير تقويم اصطناعي محفوظ" }]);

    await studio.getByRole("button", { name: "طباعة / حفظ PDF", exact: true }).click();
    const sheet = studio.locator("article.print-sheet");
    await sheet.waitFor();
    expect(await sheet.innerText()).toContain("تقرير تقويم اصطناعي محفوظ");
    const audits = () => journey.db.query(
      "SELECT action FROM audit_log WHERE entity='ortho_report' AND entity_id=$1 AND action='ortho.presentation.export'",
      [String(caseId)],
    );
    expect((await audits()).rows).toHaveLength(0);
    // Headless Chromium leaves window.print() active, preventing a later
    // printToPDF. Observe the app's calls, then render the same sheet as PDF.
    await page.evaluate(() => {
      window.print = () => {
        document.documentElement.dataset.printCalls = String(Number(document.documentElement.dataset.printCalls ?? 0) + 1);
      };
    });
    const print = studio.getByRole("button", { name: "طباعة / حفظ PDF", exact: true }).last();
    for (let copy = 1; copy <= 2; copy++) {
      await print.click();
      await expect.poll(async () => (await audits()).rows.length, { timeout: 10_000 }).toBe(copy);
      await expect.poll(() => page.evaluate(() => Number(document.documentElement.dataset.printCalls ?? 0))).toBe(copy);
    }
    expect((await page.pdf({ format: "A4" })).subarray(0, 5).toString()).toBe("%PDF-");
    await studio.getByRole("button", { name: "Close", exact: true }).click();

    const source = page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === `/api/patients/${patientId}/return-booking-context` &&
        url.searchParams.get("kind") === "ortho_case" && url.searchParams.get("sourceId") === String(caseId);
    });
    const catalogue = page.waitForResponse(response => new URL(response.url()).pathname === "/api/settings/appointment-services");
    await studio.getByRole("button", { name: "حجز موعد شدّة / متابعة", exact: true }).click();
    const catalogueResponse = await catalogue;
    expect(catalogueResponse.status()).toBe(200);
    expect((await catalogueResponse.json()).services).toContainEqual(expect.objectContaining({
      code: "ORTHO_FOLLOW_UP", specialty: "orthodontics", legacyType: "follow_up",
    }));
    const responsibility = await source;
    expect(responsibility.status()).toBe(200);
    expect(await responsibility.json()).toMatchObject({ ok: true, orthoCaseId: caseId, doctorId: journey.parties.doctor });
    await page.getByText(/الطبيب المسؤول الحالي:.*طبيب تقويم اختباري/).waitFor();
    const bookingDay = new Date();
    bookingDay.setUTCDate(bookingDay.getUTCDate() + 14);
    while (bookingDay.getUTCDay() !== 2) bookingDay.setUTCDate(bookingDay.getUTCDate() + 1);
    const date = bookingDay.toISOString().slice(0, 10);
    const dialog = page.getByRole("dialog");
    await dialog.locator('input[type="date"]').fill(date);
    await dialog.locator('input[type="time"]').fill("17:00");
    const booked = page.waitForResponse(response => new URL(response.url()).pathname === "/api/appointments" && response.request().method() === "POST");
    await dialog.getByRole("button", { name: "تأكيد الحجز", exact: true }).click();
    const booking = await booked;
    expect(booking.request().postDataJSON()).toMatchObject({ patientId, returnBookingSource: { kind: "ortho_case", id: caseId } });
    expect(booking.status()).toBe(201);
    expect((await journey.db.query(
      "SELECT a.doctor_id, a.appointment_type, s.code FROM appointments a JOIN appointment_services s ON s.id=a.service_id WHERE a.patient_id=$1 AND a.scheduled_date=$2 AND a.scheduled_time='17:00'",
      [patientId, date],
    )).rows).toEqual([{ doctor_id: journey.parties.doctor, appointment_type: "follow_up", code: "ORTHO_FOLLOW_UP" }]);


    const uploaded = await page.evaluate(async id => {
      const bytes = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+Ff9kAAAAASUVORK5CYII="), char => char.charCodeAt(0));
      const form = new FormData();
      form.set("title", "وسيط تقويم اختباري");
      form.set("file", new File([bytes], "synthetic.png", { type: "image/png" }));
      const response = await fetch(`/api/ortho/${id}/media`, { method: "POST", body: form });
      return { status: response.status, body: await response.json() };
    }, caseId);
    expect(uploaded.status).toBe(201);
    const { documentId } = uploaded.body;
    const media = `/api/documents/${documentId}`;
    expect(await page.evaluate(async path => (await fetch(path)).status, media)).toBe(200);
    const desk = await journey.login("desk");
    expect(desk.status).toBe(200);
    expect((await journey.api(media, desk.cookie)).status).toBe(403);
    expect((await journey.api(`/api/ortho/${caseId}/workspace`, desk.cookie)).status).toBe(403);
    const deniedPrint = await journey.api("/api/settings/ortho-privacy/audit-export", desk.cookie, {
      method: "POST", body: JSON.stringify({ caseId, format: "pdf", anonymized: false, approvedOnly: true }),
    });
    expect(deniedPrint.status).toBe(403);
    expect((await audits()).rows).toHaveLength(2);
    expect(await journey.ddlLog()).toEqual([]);
  } finally {
    await context.close();
  }
}, 90_000);

it.each([390, 1280])("opens a single wide unified workspace on the existing adjustment form at %ipx", async width => {
  const { patientId, caseId } = await syntheticCase("SYN-UNIFIED-ORTHO-" + width);
  const context = await journey.browser.newContext({ viewport: { width, height: 900 }, locale: "ar" });
  try {
    const page = await context.newPage();
    await journey.browserLogin(page, "owner");
    await page.goto(`${journey.baseUrl}/patients/${patientId}?tab=treatment&sub=ortho&orthoCaseId=${caseId}`);
    const unit = page.getByTestId("unified-ortho-unit");
    const form = unit.getByTestId("orthocore-session-tightening-form");
    await form.waitFor();
    expect(await unit.getByRole("button", { name: "الشدّات والجلسات", exact: true }).getAttribute("aria-pressed")).toBe("true");
    expect(await page.getByTestId("canonical-orthocore-studio").count()).toBe(0);
    const fit = await form.evaluate(element => {
      const bounds = element.getBoundingClientRect();
      return bounds.left >= -1 && bounds.right <= window.innerWidth + 1 && bounds.width >= window.innerWidth * (window.innerWidth < 600 ? 0.65 : 0.50);
    });
    expect(fit).toBe(true);
    const count = await journey.db.query("SELECT COUNT(*)::int AS n FROM ortho_cases WHERE patient_id=$1", [patientId]);
    expect(count.rows[0].n).toBe(1);
    await page.goto(`${journey.baseUrl}/patients/${patientId}?tab=ceph&orthoCaseId=${caseId}`);
    const analysis = page.getByTestId("unified-ortho-unit").getByRole("button", { name: "القياسات والتحليلات", exact: true });
    await expect.poll(() => analysis.getAttribute("aria-pressed")).toBe("true");
    expect(await page.getByTestId("canonical-ceph-create").count()).toBe(0);
    expect(await page.getByTestId("orthocore-session-tightening-form").count()).toBe(0);
  } finally { await context.close(); }
}, 90_000);


it("opens scoped bookmarks and saved history in one unit and refuses foreign or ambiguous cases", async () => {
  const { patientId, caseId } = await syntheticCase("SYN-ORTHO-LINK-A");
  const other = await syntheticCase("SYN-ORTHO-LINK-B");
  const context = await journey.browser.newContext({ viewport: { width: 390, height: 850 }, locale: "ar" });
  try {
    const page = await context.newPage();
    await journey.browserLogin(page, "owner");
    const requested: string[] = [];
    page.on("request", req => {
      const { pathname } = new URL(req.url());
      if (/^\/api\/ortho\/\d+\/workspace$/.test(pathname)) requested.push(pathname);
    });
    const url = `${journey.baseUrl}/patients/${patientId}?tab=ortho&orthoCaseId=`;
    const unit = page.getByTestId("unified-ortho-unit");
    const workspace = unit.getByTestId("ortho-case-workspace");
    for (const [query, label] of [
      ["pillar=prescription", "خطة العلاج والأجهزة"], ["pillar=retention", "التثبيت"],
      ["orthoTab=media", "الصور والأشعة"], ["orthoTab=overview", "البيانات"],
    ]) {
      await page.goto(url + caseId + "&" + query);
      await workspace.waitFor();
      expect(await unit.count()).toBe(1);
      expect(await workspace.getAttribute("data-patient-id")).toBe(String(patientId));
      expect(await workspace.getAttribute("data-case-id")).toBe(String(caseId));
      await expect.poll(() => workspace.getByRole("button", { name: label, exact: true }).getAttribute("aria-pressed")).toBe("true");
    }
    await unit.getByRole("button", { name: "عرض حالات التقويم", exact: true }).click();
    await unit.getByRole("button", { name: "عرض تفاصيل الحالة", exact: true }).click();
    await unit.getByTestId("canonical-ortho-detail").waitFor();
    for (const editor of ["canonical-ortho-lifecycle", "canonical-ortho-strategy-editor", "canonical-ceph-create"]) {
      expect(await page.getByTestId(editor).count()).toBe(0);
    }
    expect(new Set(requested)).toEqual(new Set([`/api/ortho/${caseId}/workspace`]));
    requested.length = 0;
    for (const ref of [String(other.caseId), caseId + "&orthoCaseId=" + other.caseId, caseId + "&patientId=" + other.patientId]) {
      await page.goto(url + ref);
      await unit.getByText(/لم تُفتح حالة بديلة/).waitFor();
      expect(await workspace.count()).toBe(0);
    }
    expect(requested).toEqual([]);
  } finally { await context.close(); }
}, 120_000);

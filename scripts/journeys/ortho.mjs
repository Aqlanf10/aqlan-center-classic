#!/usr/bin/env node
import assert from "node:assert/strict";
import { loadChromium, executablePath } from "./playwright.mjs";

/**
 * رحلة التقويم — من فتح الحالة إلى قراءة السلك على الكرسي.
 *
 * وأهمّ خطوةٍ فيها السابعة: أن يرى الطبيب سلكَي المريض **في شاشة الزيارة** بلا أن
 * يفتح تبويبًا آخر. فذلك هو الفرق بين نظامٍ مترابط وشاشاتٍ متجاورة — وهو ما يُقاس
 * بالثواني على كرسيٍّ لا يتوقّف.
 *
 *   الاستعمال: node scripts/journeys/ortho.mjs <مجلد-الصور>
 */

const OUT = process.argv[2] ?? ".";
const BASE = process.env.JOURNEY_BASE ?? "http://127.0.0.1:3000";
const USER = process.env.JOURNEY_USER ?? "shots";
const PASS = process.env.JOURNEY_PASS ?? process.env.LOCAL_DEMO_SHOTS_PASSWORD;
if (!PASS) throw new Error("A password for the synthetic journey account is required.");
const chromium = await loadChromium();

const b = await chromium.launch({ executablePath });
const ctx = await b.newContext({ viewport: { width: 1280, height: 1200 }, locale: "ar" });
const page = await ctx.newPage();
page.on("pageerror", (e) => console.log("[خطأ صفحة]", String(e).slice(0, 160)));
const type = async (locator, text) => { await locator.click(); await locator.pressSequentially(text, { delay: 16 }); };
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

await page.goto(BASE + "/login", { waitUntil: "networkidle" });
await page.waitForTimeout(2500);
await type(page.locator("#username"), USER);
await type(page.locator("#password"), PASS);
await page.waitForFunction(() => !document.querySelector('button[type="submit"]').disabled);
await page.click('button[type="submit"]');
await page.waitForURL((u) => !u.pathname.includes("login"), { timeout: 15000 });
await page.waitForTimeout(4000);

const stamp = Date.now().toString().slice(-6);
const name = "مريضة التقويم " + stamp.slice(-4);
const phone = "77" + stamp.padStart(7, "0");

await page.goto(BASE + "/patients", { waitUntil: "networkidle" });
await page.waitForTimeout(2500);
await page.getByRole("button", { name: "+ مريض جديد" }).click();
await page.waitForTimeout(1200);
await type(page.getByLabel("الاسم الكامل"), name);
await type(page.getByLabel("رقم الجوال"), phone);
await page.waitForFunction(() => {
  const button = [...document.querySelectorAll("button")].find((b) => b.textContent.includes("احفظ وافتح الملف"));
  return button && !button.disabled;
});
await page.getByRole("button", { name: /احفظ وافتح الملف/ }).click();
await page.waitForURL(/\/patients\/\d+/, { timeout: 20000 });
await page.waitForTimeout(3000);
const patientUrl = new URL(page.url());
const patientId = Number(patientUrl.pathname.split("/").pop());
assert.ok(Number.isSafeInteger(patientId) && patientId > 0);
console.log("1) أُنشئ ملف المريضة");
patientUrl.search = "?tab=treatment&sub=ortho";
await page.goto(patientUrl.href);
const unit = page.getByTestId("unified-ortho-unit");
const create = unit.getByRole("form", { name: "فتح حالة تقويم" });
const created = page.waitForResponse(r => new URL(r.url()).pathname === "/api/ortho" && r.request().method() === "POST");
await create.getByRole("button", { name: "فتح حالة التقويم وبدء المساحة السريرية" }).click();
const response = await created;
assert.equal(response.status(), 201);
const { id: caseId } = await response.json();
const workspace = unit.getByTestId("ortho-case-workspace");
const form = workspace.getByTestId("orthocore-session-tightening-form");
await form.waitFor();
assert.equal(await workspace.getAttribute("data-patient-id"), String(patientId));
assert.equal(await workspace.getAttribute("data-case-id"), String(caseId));
console.log("2) فُتحت الحالة في وحدة التقويم");
await page.screenshot({ path: OUT + "/ortho-1-open.png", fullPage: true });

// حالةٌ ثانية ممنوعة — والقاعدة تمنعها لا الشاشة
const second = await page.evaluate(async (base) => {
  const response = await fetch(base + "/api/ortho", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ patientId: Number(location.pathname.split("/").pop()), appliance: "aligners" }),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}, BASE);
console.log("3) حالة ثانية مفتوحة:",
  second.status === 409 ? `مرفوضة ✓ — ${second.body?.message ?? ""}` : `مقبولة ✗ (${second.status})`);

assert.equal(second.status, 409);
const upper = form.getByPlaceholder("0.016×0.022 NiTi", { exact: true });
const lower = form.getByPlaceholder("0.016 NiTi", { exact: true });
const waitForSave = () => page.waitForResponse(r =>
  new URL(r.url()).pathname === `/api/ortho/${caseId}/workspace` && r.request().method() === "PUT");
async function saveAdjustment(note) {
  await form.getByPlaceholder(/تبديل الأسلاك/).fill(note);
  const submit = form.getByRole("button", { name: /حفظ واعتماد الشدّة|حفظ كمسودة للمراجعة/ });
  const draft = (await submit.innerText()).includes("مسودة");
  const saved = waitForSave();
  await submit.click();
  assert.equal((await saved).status(), 200);
  if (draft) {
    // The synthetic account running this end-to-end test must have approval authority for the chairside check.
    const approve = workspace.getByRole("button", { name: "اعتماد المسودة", exact: true });
    await approve.waitFor();
    const approved = waitForSave();
    await approve.click();
    assert.equal((await approved).status(), 200);
  }
  await page.reload();
  await form.waitFor();
  assert.equal(await workspace.getAttribute("data-case-id"), String(caseId));
  assert.ok((await workspace.innerText()).includes(note));
}

assert.equal(await upper.inputValue(), "012 NiTi");
assert.equal(await lower.inputValue(), "012 NiTi");
await saveAdjustment("تركيب وربط");
await form.getByRole("button", { name: /التالي:.*0\.014 NiTi/ }).first().click();
assert.equal(await upper.inputValue(), "0.014 NiTi");
assert.equal(await lower.inputValue(), "012 NiTi");
await saveAdjustment("تبديل العلوي فقط");
assert.equal(await upper.inputValue(), "0.014 NiTi");
assert.equal(await lower.inputValue(), "012 NiTi");
await page.screenshot({ path: OUT + "/ortho-2-wires.png", fullPage: true });

// وهنا الاختبار الحقيقي: هل يراه الطبيب على الكرسي؟
await page.goto(BASE + "/", { waitUntil: "networkidle" });
await page.waitForTimeout(2500);
await type(page.getByLabel("اسم المريض"), name);
await page.waitForTimeout(1800);
const match = page.getByRole("button", { name: new RegExp(escape(phone)) });
if (await match.count() > 0) await match.first().click();
await page.waitForTimeout(800);
await page.getByRole("button", { name: "وصل", exact: true }).click();
await page.waitForTimeout(2200);
await page.getByRole("button", { name: /نادِ · كرسي 1/ }).first().click();
await page.waitForTimeout(1800);
await page.getByRole("button", { name: "دخل الكرسي" }).first().click();
await page.waitForTimeout(2000);
await page.getByRole("link", { name: "وثّق وأغلق" }).first().click();
await page.waitForURL(/\/visits\/\d+/, { timeout: 15000 });
await page.waitForTimeout(2500);
const chairView = await page.locator("body").innerText();
console.log("7) على الكرسي — شريط التقويم:", /مريض تقويم/.test(chairView) ? "ظاهر ✓" : "غائب ✗");
console.log("   والسلكان موسومان:",
  /علوي/.test(chairView) && /سفلي/.test(chairView) && /014 NiTi/.test(chairView) ? "✓" : "ناقصان أو بلا وسم");
console.log("   وآخر ما عُمل:", /تبديل العلوي فقط/.test(chairView) ? "✓" : "غير معروض");
await page.screenshot({ path: OUT + "/ortho-3-chair.png", fullPage: true });

assert.match(chairView, /تبديل العلوي فقط/);
assert.match(chairView, /علوي\s+0\.014 NiTi/);
assert.match(chairView, /سفلي\s+012 NiTi/);
await page.getByRole("link", { name: "عرض ملف التقويم وخط الأساس" }).click();
await form.waitFor();
assert.equal(await workspace.getAttribute("data-patient-id"), String(patientId));
assert.equal(await workspace.getAttribute("data-case-id"), String(caseId));
assert.equal(await unit.count(), 1);
console.log("8) أعاد رابط الزيارة فتح الحالة نفسها");

// الإغلاق يشترط المثبّت
const close = await page.evaluate(async ({ base, caseId }) => {
  const response = await fetch(`${base}/api/ortho/${caseId}`, {
    method: "PATCH", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ status: "completed" }),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}, { base: BASE, caseId });
console.log("9) إكمال بلا مثبّت:",
  close.status === 409 ? `مرفوض ✓ — ${close.body?.message ?? ""}` : `مقبول ✗ (${close.status})`);
await b.close();
assert.equal(close.status, 409);

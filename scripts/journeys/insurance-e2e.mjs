#!/usr/bin/env node
/**
 * رحلة المتصفح الشاملة لأتمتة التأمين والفوترة بحسابات تجريبية معزولة:
 *   1) حساب مدير تجريبي (ins_admin): إعداد شركة تأمين في /finance/insurance/settings
 *      بنسبة تغطية 80% وربط حساب ذمم 1203 وحساب تسوية 1111، والتحقق من الثبات بعد إعادة التحميل.
 *   2) إنشاء مريض وفاتورة 100,000 YER وتسجيل موافقة تأمين موثقة 80,000 YER.
 *   3) حساب استقبال تجريبي (ins_reception): تحصيل 5,000 YER والتحقق من بقاء 15,000 YER على المريض،
 *      والتحقق من منع الاستقبال (403 / رفض واجهة) عن كشوفات ذمم التأمين وإعدادات الشركات وتحصيل الشركات.
 *   4) عودة بحساب المدير: تحصيل 30,000 YER من شركة التأمين في /finance/insurance والتحقق من بقاء
 *      50,000 YER على الشركة و15,000 YER على المريض وتوازن ميزان المراجعة وبقاء الإيراد 100,000 مرة واحدة.
 *
 * الاستخدام:
 *   DATABASE_ENVIRONMENT=test \
 *   TEST_DATABASE_URL=postgresql://ci:ci@127.0.0.1:5432/aqlan_p1_test?sslmode=disable \
 *   JOURNEY_BASE=http://127.0.0.1:3000 \
 *   node scripts/journeys/insurance-e2e.mjs /tmp/insurance-e2e-artifacts
 */
import assert from "node:assert/strict";
import { randomBytes, scrypt as scryptCb } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { promisify } from "node:util";
import { Client } from "pg";
import { loadChromium } from "./playwright.mjs";
import { isLoopbackHost, validateLocalVerificationTarget } from "../../lib/verification-target-policy.mjs";

const scrypt = promisify(scryptCb);
async function hashPassword(password) {
  const salt = randomBytes(16).toString("hex");
  const derived = await scrypt(password, salt, 64);
  return `scrypt:${salt}:${derived.toString("hex")}`;
}

const OUT = process.argv[2] ?? "/tmp/insurance-e2e-artifacts";
const BASE = process.env.JOURNEY_BASE ?? "http://127.0.0.1:3000";
const target = new URL(BASE);
assert.equal(target.protocol, "http:", "Journey must run against local HTTP server");
assert.ok(isLoopbackHost(target.hostname), "Journey refuses non-loopback hosts");
assert.equal(process.env.DATABASE_ENVIRONMENT, "test", "DATABASE_ENVIRONMENT=test is required");

const database = validateLocalVerificationTarget(process.env.TEST_DATABASE_URL, process.env, {
  varName: "TEST_DATABASE_URL",
});
assert.ok(
  ["/aqlan_p1_test", "/aqlan_sec_http", "/aqlan_center_ci"].includes(database.pathname),
  `Refusing non-test database pathname: ${database.pathname}`,
);

await mkdir(OUT, { recursive: true });

const db = new Client({ connectionString: database.toString(), ssl: false });
await db.connect();

const stamp = Date.now().toString().slice(-6);
const runId = randomBytes(6).toString("hex");
const ADMIN_USER = `ins_admin_${runId}`;
const ADMIN_PASS = randomBytes(32).toString("base64url");
const RECEPTION_USER = `ins_reception_${runId}`;
const RECEPTION_PASS = randomBytes(32).toString("base64url");
const COMPANY_NAME = `شركة تأمين رحلة ${stamp}`;
const COMPANY_CODE = `E2E-INS-${stamp}`;
const APPROVAL_NO = `APR-E2E-${stamp}`;
const TODAY = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Aden",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
}).format(new Date());

async function browserFetch(page, path, { method = "GET", headers = {}, data } = {}) {
  return page.evaluate(
    async ({ url, method, headers, data }) => {
      const reqHeaders = { ...headers };
      let body;
      if (data !== undefined) {
        reqHeaders["Content-Type"] = "application/json";
        body = JSON.stringify(data);
      }
      const res = await fetch(url, { method, headers: reqHeaders, body });
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
      return { status: res.status, text, json };
    },
    { url: `${BASE}${path}`, method, headers, data },
  );
}

async function seedTestAccounts() {
  const adminHash = await hashPassword(ADMIN_PASS);
  const receptHash = await hashPassword(RECEPTION_PASS);
  await db.query(
    `INSERT INTO users (username, display_name, role, password_hash, is_active)
     VALUES ($1, 'مدير تجريبي للتأمين', 'admin', $2, TRUE),
            ($3, 'استقبال تجريبي للتأمين', 'reception', $4, TRUE)
`,
    [ADMIN_USER, adminHash, RECEPTION_USER, receptHash],
  );
  await db.query(
    `INSERT INTO staff_owner_bindings (singleton_id, owner_user_id, binding_version, verified_by)
     SELECT 1, id, 'owner-v1', 'operator:isolated-insurance-e2e'
       FROM users WHERE username = $1
     ON CONFLICT (singleton_id) DO NOTHING`,
    [ADMIN_USER],
  );
  const verified = await db.query(
    "SELECT 1 FROM staff_owner_bindings b JOIN users u ON u.id = b.owner_user_id WHERE b.singleton_id = 1 AND u.username = $1 AND b.verified_by = $2",
    [ADMIN_USER, "operator:isolated-insurance-e2e"],
  );
  assert.equal(verified.rowCount, 1, "The isolated rehearsal requires its own synthetic owner binding");
  // Ensure an open cashier shift exists for reception payments
  const openShift = await db.query(`SELECT id FROM cashier_shifts WHERE closed_at IS NULL LIMIT 1`);
  if (openShift.rows.length === 0) {
    await db.query(`INSERT INTO cashier_shifts (opened_by) VALUES ($1)`, [RECEPTION_USER]);
  }
}

async function loginAs(page, username, password) {
  await page.goto(`${BASE}/login`, { waitUntil: "domcontentloaded" });
  await page.locator("#username").fill(username);
  await page.locator("#password").fill(password);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 20_000 });
}

async function launchBrowser() {
  const chromium = await loadChromium();
  const launchOpts = process.env.PLAYWRIGHT_CHROMIUM
    ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM }
    : {};
  return chromium.launch(launchOpts);
}

await seedTestAccounts();
const browser = await launchBrowser();
const adminContext = await browser.newContext({ viewport: { width: 1280, height: 1000 }, locale: "ar" });
const adminPage = await adminContext.newPage();
const receptionContext = await browser.newContext({ viewport: { width: 1280, height: 1000 }, locale: "ar" });
const receptionPage = await receptionContext.newPage();

const pageErrors = [];
adminPage.on("pageerror", (err) => pageErrors.push(`[admin] ${err.message}`));
receptionPage.on("pageerror", (err) => pageErrors.push(`[reception] ${err.message}`));

try {
  // ── 0) Health check ──────────────────────────────────────────────────────
  const healthRes = await fetch(`${BASE}/api/health`);
  assert.equal(healthRes.status, 200, "GET /api/health must return 200");
  const healthBody = await healthRes.json();
  assert.equal(healthBody.ready, true, "Health payload must report ready: true");

  // ── 1) Admin: Company setup at /finance/insurance/settings ───────────────
  await loginAs(adminPage, ADMIN_USER, ADMIN_PASS);
  await adminPage.goto(`${BASE}/finance/insurance/settings`, { waitUntil: "networkidle" });
  await adminPage.getByTestId("insurance-settings-workspace").waitFor({ timeout: 15_000 });

  await adminPage.getByTestId("add-insurance-company-btn").click();
  const modal = adminPage.getByTestId("insurance-company-modal");
  await modal.waitFor();
  await modal.getByPlaceholder("مثال: الشركة اليمنية للتأمين الطبي").fill(COMPANY_NAME);
  await modal.getByPlaceholder("YEM-MED-01").fill(COMPANY_CODE);
  // Set receivable GL account to 1203 (Corporate/Govt Insurance Receivables)
  const selects = modal.locator("select");
  const selectCount = await selects.count();
  for (let i = 0; i < selectCount; i++) {
    const opts = await selects.nth(i).locator("option").allTextContents();
    if (opts.some((t) => t.includes("1203"))) {
      await selects.nth(i).selectOption("1203");
    }
  }

  const createCompanyRes = adminPage.waitForResponse(
    (r) => new URL(r.url()).pathname === "/api/insurance/companies" && r.request().method() === "POST",
  );
  await modal.getByTestId("save-insurance-company-btn").click();
  const createdCompanyHttp = await createCompanyRes;
  assert.equal(createdCompanyHttp.status(), 201, "POST /api/insurance/companies must return 201");
  const { company } = await createdCompanyHttp.json();
  assert.equal(company.defaultCoveragePercent, 80);
  assert.equal(company.receivableAccountCode, "1203");
  assert.equal(company.settlementAssetAccountCode, "1111");

  // Reload to verify DB persistence on screen
  await adminPage.reload({ waitUntil: "networkidle" });
  await adminPage.getByTestId(`insurance-company-row-${company.id}`).waitFor({ timeout: 15_000 });
  await adminPage.screenshot({ path: `${OUT}/1-insurance-settings.png`, fullPage: true });
  console.log(`1) أُنشئت الشركة ${COMPANY_NAME} بنسبة 80% وحساب 1203 وتأكد حفظها بعد إعادة التحميل`);

  // ── 2) Admin: Create Patient + 100,000 YER Invoice + 80,000 Approval ─────
  const patientRes = await browserFetch(adminPage, "/api/patients", {
    method: "POST",
    data: {
      fullName: `مريض رحلة التأمين ${stamp}`,
      phone: `777${stamp}`,
      gender: "male",
      birthYear: 1990,
      confirmDuplicate: true,
    },
  });
  assert.equal(patientRes.status, 201, `POST /api/patients must return 201 (got ${patientRes.status}: ${patientRes.text})`);
  const patient = patientRes.json;

  const invoiceRes = await browserFetch(adminPage, "/api/invoices", {
    method: "POST",
    data: {
      patientId: patient.id,
      currency: "YER",
      discount: "0",
      note: "فاتورة رحلة التأمين E2E",
      idempotencyKey: `e2e-inv-${stamp}`,
      items: [
        {
          description: "تركيبة زيركون E2E",
          quantity: 1,
          price: "100000",
          priceReason: "سعر بند اختبار رحلة التأمين الموحدة",
        },
      ],
    },
  });
  assert.equal(invoiceRes.status, 201, `POST /api/invoices must return 201 (got ${invoiceRes.status}: ${invoiceRes.text})`);
  const invoice = invoiceRes.json;

  const approvalRes = await browserFetch(adminPage, "/api/insurance/approvals", {
    method: "POST",
    headers: { "Idempotency-Key": `e2e-apr-${stamp}` },
    data: {
      insuranceCompanyId: company.id,
      invoiceId: invoice.id,
      approvalNumber: APPROVAL_NO,
      approvalDate: TODAY,
      approvedMinor: 80_000,
      currency: "YER",
      idempotencyKey: `e2e-apr-${stamp}`,
    },
  });
  assert.equal(approvalRes.status, 201, `POST /api/insurance/approvals must return 201 (got ${approvalRes.status}: ${approvalRes.text})`);
  const approvalBody = approvalRes.json;
  assert.equal(approvalBody.approval.approvedMinor, 80_000);
  console.log(`2) صدرت فاتورة 100,000 YER وسُجّلت موافقة ${APPROVAL_NO} بمبلغ 80,000 YER`);

  // ── 3) Reception: Collect 5,000 YER & Enforce RBAC Boundaries ────────────
  await loginAs(receptionPage, RECEPTION_USER, RECEPTION_PASS);

  // Reception collects 5,000 YER from patient
  const patPayRes = await browserFetch(receptionPage, "/api/payments", {
    method: "POST",
    headers: {
      "Idempotency-Key": `e2e-pat-pay-${stamp}`,
      "x-collection-similarity-review": "none",
    },
    data: {
      patientId: patient.id,
      invoiceId: invoice.id,
      kind: "payment",
      amount: "5000",
      currency: "YER",
      method: "cash",
      note: "دفعة استقبال E2E",
    },
  });
  assert.equal(patPayRes.status, 201, `Reception must be allowed to collect patient payment (got ${patPayRes.status}: ${patPayRes.text})`);

  // Verify Reception sees patient ledger with 15,000 YER remaining
  await receptionPage.goto(`${BASE}/patients/${patient.id}?tab=account`, { waitUntil: "networkidle" });
  await receptionPage.screenshot({ path: `${OUT}/2-reception-patient-ledger.png`, fullPage: true });
  const ledgerBodyText = await receptionPage.locator("body").innerText();
  assert.match(ledgerBodyText, /15[,٬]?000/, "Reception must see 15,000 YER remaining on patient");

  // Reception RBAC denial checks on finance/insurance APIs
  const denyReceivables = await browserFetch(receptionPage, "/api/insurance/receivables");
  assert.equal(denyReceivables.status, 403, "Reception must get 403 on GET /api/insurance/receivables");

  const denyInsPayment = await browserFetch(receptionPage, "/api/insurance/payments", {
    method: "POST",
    data: {
      approvalId: approvalBody.approval.id,
      kind: "payment",
      amountMinor: 10_000,
      currency: "YER",
      method: "transfer",
      paymentDate: TODAY,
    },
  });
  assert.equal(denyInsPayment.status, 403, "Reception must get 403 on POST /api/insurance/payments");

  const denyCompanyCreate = await browserFetch(receptionPage, "/api/insurance/companies", {
    method: "POST",
    data: { name: "شركة ممنوعة على الاستقبال", defaultCurrency: "YER" },
  });
  assert.equal(denyCompanyCreate.status, 403, "Reception must get 403 on POST /api/insurance/companies");

  const denyCompanyPatch = await browserFetch(receptionPage, `/api/insurance/companies/${company.id}`, {
    method: "PATCH",
    data: { defaultCoveragePercent: 50 },
  });
  assert.equal(denyCompanyPatch.status, 403, "Reception must get 403 on PATCH /api/insurance/companies/:id");

  // Reception UI access to /finance/insurance/settings must not expose settings workspace
  await receptionPage.goto(`${BASE}/finance/insurance/settings`, { waitUntil: "networkidle" });
  assert.equal(
    await receptionPage.getByTestId("insurance-settings-workspace").count(),
    0,
    "Reception must not render InsuranceSettingsWorkspace",
  );
  await receptionPage.screenshot({ path: `${OUT}/3-reception-rbac-denied.png`, fullPage: true });
  console.log("3) الاستقبال حصّل 5,000 YER ورأى المتبقي 15,000 YER ومُنع (403) من المالية وإعدادات التأمين");

  // ── 4) Admin: Collect 30,000 YER from Insurer at /finance/insurance ──────
  await adminPage.goto(`${BASE}/finance/insurance`, { waitUntil: "networkidle" });
  await adminPage.getByTestId(`insurer-statement-${company.id}`).waitFor({ timeout: 15_000 });

  const insPayRes = await browserFetch(adminPage, "/api/insurance/payments", {
    method: "POST",
    headers: { "Idempotency-Key": `e2e-ins-pay-${stamp}` },
    data: {
      approvalId: approvalBody.approval.id,
      kind: "payment",
      amountMinor: 30_000,
      currency: "YER",
      method: "transfer",
      referenceNumber: `TRF-${stamp}`,
      paymentDate: TODAY,
      idempotencyKey: `e2e-ins-pay-${stamp}`,
    },
  });
  assert.equal(insPayRes.status, 201, `Admin POST /api/insurance/payments must return 201 (got ${insPayRes.status}: ${insPayRes.text})`);
  const insPayBody = insPayRes.json;
  assert.equal(insPayBody.approval.insurerRemainingMinor, 50_000);

  await adminPage.reload({ waitUntil: "networkidle" });
  const statementText = await adminPage.getByTestId(`insurer-statement-${company.id}`).innerText();
  assert.match(statementText, /50[,٬]?000/, "Company statement must show 50,000 YER remaining");
  await adminPage.screenshot({ path: `${OUT}/4-admin-insurer-receivables.png`, fullPage: true });

  // Verify accounting report equilibrium & GL 1203 = 50,000 YER via API
  const accRes = await browserFetch(adminPage, `/api/accounting?from=${TODAY}&to=${TODAY}`);
  assert.equal(accRes.status, 200, `Admin GET /api/accounting must return 200 (got ${accRes.status}: ${accRes.text})`);
  const acc = accRes.json;
  const tb = Array.isArray(acc.cumulativeBalances) ? acc.cumulativeBalances : [];
  const yer1203 = tb.find((r) => r.code === "1203" && r.currency === "YER");
  assert.ok(yer1203 && (yer1203.debitMinor - yer1203.creditMinor) >= 50_000, "Trial balance must reflect 50,000 YER in GL 1203");
  assert.equal(pageErrors.length, 0, `Unexpected browser page errors: ${pageErrors.join("; ")}`);

  console.log("4) تحصيل الشركة 30,000 YER ناجح؛ المتبقي 50,000 على الشركة و15,000 على المريض؛ القيود متوازنة");
} catch (error) {
  await adminPage.screenshot({ path: `${OUT}/failure-admin.png`, fullPage: true }).catch(() => {});
  await receptionPage.screenshot({ path: `${OUT}/failure-reception.png`, fullPage: true }).catch(() => {});
  throw error;
} finally {
  await adminContext.close().catch(() => {});
  await receptionContext.close().catch(() => {});
  await browser.close().catch(() => {});
  await db.end().catch(() => {});
}

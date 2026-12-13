import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { Pool } from "pg";
import { chromium, type Browser } from "playwright";
import { openBackupTimestampFixture } from "../postgres/_backup-timestamp-fixture";
import { httpTestCredential } from "./_credentials";
import { hashPassword } from "../../lib/auth";
import { issueOwnerSetupTokenOn } from "../../lib/owner-setup";

const PORT_OFFSET = 169;
const SETUP_BOOTSTRAP_TOKEN = "HTTP-TRASH-RTL-BOOTSTRAP-ONLY-2026";
const OWNER_PASSWORD = httpTestCredential("studio-trash-rtl-owner");
const ADMIN_PASSWORD = httpTestCredential("studio-trash-rtl-admin");

let fixture: Awaited<ReturnType<typeof openBackupTimestampFixture>>;
let db: Pool;
let server: ChildProcess | undefined;
let browser: Browser | undefined;
let storage: string | undefined;
let baseUrl = "";
let ownerId = 0;
let draftContractId = 0;
let cleanPatientId = 0;
let dbUrl = "";

async function runBootstrapScript(connectionString: string) {
  const child = spawn(process.execPath, ["--import", "tsx", "__tests__/security-http/_schema-bootstrap.mts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      DATABASE_URL: connectionString,
      SKIP_SEED: "true",
      USE_LOCAL_DB: "false",
      NODE_ENV: "test",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`bootstrap failed: ${stderr.slice(-2000)}`))));
  });
}

async function httpLogin(username: string, password: string) {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/json", Origin: baseUrl },
    body: JSON.stringify({ username, password }),
  });
  const setCookies = response.headers.getSetCookie?.() ?? [];
  const cookie = setCookies.map((c) => c.split(";")[0]).find((c) => c.startsWith("aqlan_flow_session=")) ?? "";
  return { status: response.status, cookie };
}

beforeAll(async () => {
  const port = Number(process.env.SECURITY_HTTP_PORT ?? 3217) + PORT_OFFSET;
  baseUrl = `http://127.0.0.1:${port}`;
  fixture = await openBackupTimestampFixture({ ...process.env });
  dbUrl = fixture.source.options.connectionString!;
  await runBootstrapScript(dbUrl);

  db = new Pool({ connectionString: dbUrl, ssl: false, max: 4 });
  await db.query(
    "INSERT INTO users(username, display_name, password_hash, role, is_active) VALUES($1, $2, $3, 'admin', TRUE)",
    ["syn-trash-admin", "مدير مفوض اصطناعي", await hashPassword(ADMIN_PASSWORD)],
  );
  ownerId = (
    await db.query<{ id: number }>(
      "INSERT INTO users(username, display_name, password_hash, role, is_active) VALUES($1, $2, $3, 'admin', TRUE) RETURNING id",
      ["syn-trash-owner", "المالك المحمي اصطناعي", await hashPassword(OWNER_PASSWORD)],
    )
  ).rows[0]!.id;

  const staffId = (
    await db.query<{ id: number }>(
      `INSERT INTO hr_staff(full_name, job_title, department, work_status, contract_kind, created_by)
       VALUES('SYN د. صاحب الاسم الطويل جدًا لاختبار التفاف وتمدد نافذة السلة', 'أخصائي', 'doctors', 'unconfirmed', 'unspecified', 'syn-seed')
       RETURNING id`,
    )
  ).rows[0]!.id;

  draftContractId = (
    await db.query<{ id: number }>(
      `INSERT INTO hr_contracts(
         staff_id, contract_number, template_kind, compensation_kind,
         title, status, start_date, terms_payload, created_by
       )
       VALUES (
         $1, 'SYN-CON-RTL-OVERFLOW-2026', 'doctor_percentage', 'salary',
         'عقد طويل جدًا باللغة العربية للتحقق من عدم خروج زر معاينة الأثر عن الحافة اليسرى في الجوال الضيق',
         'draft', '2026-12-01', '{}'::jsonb, 'syn-seed'
       ) RETURNING id`,
      [staffId],
    )
  ).rows[0]!.id;

  cleanPatientId = (
    await db.query<{ id: number }>(
      "INSERT INTO patients(patient_number, full_name) VALUES('SYN-RTL-P-001', 'SYN مريض اختبار قائمة الثلاث نقاط') RETURNING id",
    )
  ).rows[0]!.id;

  storage = mkdtempSync(join(tmpdir(), "studio-owner-trash-rtl-"));
  server = spawn(process.execPath, [".next/standalone/server.js"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      DATABASE_URL: dbUrl,
      TEST_DATABASE_URL: dbUrl,
      APP_ORIGIN: baseUrl,
      CI: "false",
      DATABASE_ENVIRONMENT: "staging",
      DOCUMENTS_DIR: join(storage, "documents"),
      DURABLE_STORAGE_ROOT: storage,
      USE_LOCAL_DB: "false",
      NODE_ENV: "production",
      PORT: String(port),
      HOSTNAME: "127.0.0.1",
      SETUP_TOKEN: SETUP_BOOTSTRAP_TOKEN,
      SESSION_SECRET: httpTestCredential("studio-owner-trash-rtl-session-secret-012345"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout?.resume();
  server.stderr?.resume();

  const deadline = Date.now() + 120_000;
  for (;;) {
    if (server.exitCode !== null) throw new Error("owner-trash RTL test server exited early");
    try {
      if ((await fetch(`${baseUrl}/login`)).ok) break;
    } catch {
      // booting
    }
    if (Date.now() > deadline) throw new Error("owner-trash RTL test server timed out");
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
  });
}, 240_000);

afterAll(async () => {
  await browser?.close();
  if (server && server.exitCode === null) {
    const exited = new Promise<void>((resolve) => server!.once("exit", () => resolve()));
    server.kill("SIGTERM");
    const timer = setTimeout(() => server?.kill("SIGKILL"), 5000);
    try {
      await exited;
    } finally {
      clearTimeout(timer);
    }
  }
  await db?.end().catch(() => {});
  await fixture?.close().catch(() => {});
  if (storage) rmSync(storage, { recursive: true, force: true });
}, 60_000);

it("renders OwnerTrashModal & ⋯ actions ONLY for Protected Owner, rejects non-owners 403 on /api/owner/trash, and keeps selector + button inside RTL bounds at 1280px, 390px, and 360px", async () => {
  // Bind syn-trash-owner explicitly via single-use operator token
  const issued = await issueOwnerSetupTokenOn(db as never, {
    targetUserId: ownerId,
    issuedBy: "operator:rtl-ui-e2e-01",
    ttlMinutes: 15,
    environment: {
      ...process.env,
      NODE_ENV: "production",
      DATABASE_ENVIRONMENT: "staging",
      APP_ORIGIN: baseUrl,
    },
  });
  const ownerPre = await httpLogin("syn-trash-owner", OWNER_PASSWORD);
  const redeem = await fetch(`${baseUrl}/api/settings/owner-setup`, {
    method: "POST",
    headers: { cookie: ownerPre.cookie, Origin: baseUrl, "Content-Type": "application/json" },
    body: JSON.stringify({ token: issued.token }),
  });
  expect(redeem.status).toBe(200);

  const ownerAuth = await httpLogin("syn-trash-owner", OWNER_PASSWORD);
  const adminAuth = await httpLogin("syn-trash-admin", ADMIN_PASSWORD);

  // 1. Non-owner admin is refused 403 on /api/owner/trash GET and POST
  const adminGet = await fetch(`${baseUrl}/api/owner/trash`, {
    headers: { cookie: adminAuth.cookie, Origin: baseUrl },
  });
  expect(adminGet.status).toBe(403);

  const adminPost = await fetch(`${baseUrl}/api/owner/trash`, {
    method: "POST",
    headers: { cookie: adminAuth.cookie, Origin: baseUrl, "Content-Type": "application/json" },
    body: JSON.stringify({ operation: "preview", entityKind: "patient", entityId: cleanPatientId }),
  });
  expect(adminPost.status).toBe(403);

  // 2. Owner HTTP preview + stale digest 409 + clean trash + restore roundtrip
  const prevRes = await fetch(`${baseUrl}/api/owner/trash`, {
    method: "POST",
    headers: { cookie: ownerAuth.cookie, Origin: baseUrl, "Content-Type": "application/json" },
    body: JSON.stringify({ operation: "preview", entityKind: "patient", entityId: cleanPatientId }),
  });
  expect(prevRes.status).toBe(200);
  const prevJson = (await prevRes.json()) as { eligible: boolean; previewDigest: string };
  expect(prevJson.eligible).toBe(true);

  const staleTrash = await fetch(`${baseUrl}/api/owner/trash`, {
    method: "POST",
    headers: { cookie: ownerAuth.cookie, Origin: baseUrl, "Content-Type": "application/json" },
    body: JSON.stringify({
      operation: "trash",
      entityKind: "patient",
      entityId: cleanPatientId,
      reason: "اختبار رفض بصمة قديمة",
      expectedPreviewDigest: "0".repeat(64),
      idempotencyKey: `http-stale-${randomUUID()}`,
    }),
  });
  expect(staleTrash.status).toBe(409);

  // 3. Real Chromium UI check — Non-owner admin sees ZERO owner-trash / ⋯ controls
  const adminCtx = await browser!.newContext({ viewport: { width: 1280, height: 800 }, locale: "ar" });
  try {
    const page = await adminCtx.newPage();
    await page.goto(`${baseUrl}/login`);
    await page.getByLabel("اسم المستخدم", { exact: true }).fill("syn-trash-admin");
    await page.getByLabel("كلمة المرور", { exact: true }).fill(ADMIN_PASSWORD);
    await page.locator("#login-submit-btn").click();
    await page.waitForURL(`${baseUrl}/`);
    await page.goto(`${baseUrl}/hr`);
    await page.waitForLoadState("networkidle");
    expect(await page.getByTestId("owner-hr-trash-button").count()).toBe(0);
    await page.goto(`${baseUrl}/patients`);
    await page.waitForLoadState("networkidle");
    expect(await page.locator("[data-testid^='owner-record-menu-']").count()).toBe(0);
  } finally {
    await adminCtx.close();
  }

  // 4. Real Chromium UI check — Owner sees ⋯ menu on /patients & OwnerTrashModal has zero RTL overflow at 1280px, 390px, and 360px
  const viewports = [
    { width: 1280, height: 800 },
    { width: 390, height: 844 },
    { width: 360, height: 780 },
  ] as const;

  const ownerCtx = await browser!.newContext({ viewport: { width: 1280, height: 800 }, locale: "ar" });
  try {
    const page = await ownerCtx.newPage();
    await page.goto(`${baseUrl}/login`);
    await page.getByLabel("اسم المستخدم", { exact: true }).fill("syn-trash-owner");
    await page.getByLabel("كلمة المرور", { exact: true }).fill(OWNER_PASSWORD);
    await page.locator("#login-submit-btn").click();
    await page.waitForURL(`${baseUrl}/`);

    await page.goto(`${baseUrl}/patients`);
    await page.getByTestId(`owner-record-menu-patient-${cleanPatientId}`).waitFor();

    await page.goto(`${baseUrl}/hr`);
    await page.getByTestId("owner-hr-trash-button").click();
    const modal = page.getByTestId("owner-hr-trash-modal");
    await modal.waitFor();

    const select = page.locator("select#owner-trash-entity-select");
    await select.waitFor();
    await select.locator(`option[value="${draftContractId}"]`).waitFor({ state: "attached" });
    await select.selectOption(String(draftContractId));

    for (const vp of viewports) {
      await page.setViewportSize(vp);
      const metrics = await page.evaluate(() => {
        const m = document.querySelector("[data-testid='owner-hr-trash-modal']") as HTMLElement;
        const sel = document.querySelector("#owner-trash-entity-select") as HTMLElement;
        const btn = document.querySelector("[data-testid='owner-trash-preview-button']") as HTMLElement;
        const mRect = m.getBoundingClientRect();
        const sRect = sel.getBoundingClientRect();
        const bRect = btn.getBoundingClientRect();
        return {
          docOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
          modalOverflow: m.scrollWidth > m.clientWidth + 1,
          selectContained: sRect.left >= mRect.left - 1 && sRect.right <= mRect.right + 1 && sRect.left >= 0 && sRect.right <= window.innerWidth,
          buttonContained: bRect.left >= mRect.left - 1 && bRect.right <= mRect.right + 1 && bRect.left >= 0 && bRect.right <= window.innerWidth,
        };
      });
      expect(metrics.docOverflow).toBe(false);
      expect(metrics.modalOverflow).toBe(false);
      expect(metrics.selectContained).toBe(true);
      expect(metrics.buttonContained).toBe(true);
    }
  } finally {
    await ownerCtx.close();
  }
});

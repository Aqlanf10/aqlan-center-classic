import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { Pool } from "pg";
import { chromium, type Browser } from "playwright";
import { openBackupTimestampFixture } from "../postgres/_backup-timestamp-fixture";
import { httpTestCredential } from "./_credentials";
import { hashPassword } from "../../lib/auth";
import { issueOwnerSetupTokenOn } from "../../lib/owner-setup";

const PORT_OFFSET = 163;
const SETUP_BOOTSTRAP_TOKEN = "HTTP-TEST-BOOTSTRAP-ONLY-DO-NOT-REUSE-2026";
const OWNER_PASSWORD = httpTestCredential("studio-owner-setup-candidate");
const ADMIN_PASSWORD = httpTestCredential("studio-owner-setup-admin");

let fixture: Awaited<ReturnType<typeof openBackupTimestampFixture>>;
let db: Pool;
let server: ChildProcess | undefined;
let browser: Browser | undefined;
let storage: string | undefined;
let baseUrl = "";
let adminId = 0;
let ownerId = 0;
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
  return { status: response.status, cookie, body: (await response.json()) as Record<string, unknown> };
}

beforeAll(async () => {
  const port = Number(process.env.SECURITY_HTTP_PORT ?? 3217) + PORT_OFFSET;
  baseUrl = `http://127.0.0.1:${port}`;
  fixture = await openBackupTimestampFixture({ ...process.env });
  dbUrl = fixture.source.options.connectionString!;
  await runBootstrapScript(dbUrl);

  db = new Pool({ connectionString: dbUrl, ssl: false, max: 4 });
  await db.query("INSERT INTO patients(patient_number, full_name) VALUES('P-00062', 'مريض اصطناعي محفوظ')");
  adminId = (
    await db.query<{ id: number }>(
      "INSERT INTO users(username, display_name, password_hash, role, is_active) VALUES($1, $2, $3, 'admin', TRUE) RETURNING id",
      ["syn-http-admin", "مدير تجريبي", await hashPassword(ADMIN_PASSWORD)],
    )
  ).rows[0]!.id;
  ownerId = (
    await db.query<{ id: number }>(
      "INSERT INTO users(username, display_name, password_hash, role, is_active) VALUES($1, $2, $3, 'admin', TRUE) RETURNING id",
      ["syn-http-owner", "مالك تجريبي", await hashPassword(OWNER_PASSWORD)],
    )
  ).rows[0]!.id;

  storage = mkdtempSync(join(tmpdir(), "studio-owner-setup-http-"));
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
      SESSION_SECRET: httpTestCredential("studio-owner-setup-session-secret-012345"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout?.resume();
  server.stderr?.resume();

  const deadline = Date.now() + 120_000;
  for (;;) {
    if (server.exitCode !== null) throw new Error("owner-setup HTTP test server exited early");
    try {
      if ((await fetch(`${baseUrl}/login`)).ok) break;
    } catch {
      // booting
    }
    if (Date.now() > deadline) throw new Error("owner-setup HTTP test server timed out");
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

it("binds an existing admin via operator-issued single-use token over HTTP + browser, refuses plain admin and invalid tokens, and leaves 7000 series unactivated", async () => {
  // 1. Both synthetic admins start with isOwner=false and are refused on patient numbering
  const adminLogin = await httpLogin("syn-http-admin", ADMIN_PASSWORD);
  const ownerBeforeLogin = await httpLogin("syn-http-owner", OWNER_PASSWORD);
  expect(adminLogin.status).toBe(200);
  expect(ownerBeforeLogin.status).toBe(200);
  expect(adminLogin.body.isOwner).toBe(false);
  expect(ownerBeforeLogin.body.isOwner).toBe(false);

  const api = (path: string, cookie: string, init: RequestInit = {}) =>
    fetch(`${baseUrl}${path}`, {
      ...init,
      redirect: "manual",
      headers: {
        cookie,
        Origin: baseUrl,
        "Content-Type": "application/json",
        ...(init.headers as Record<string, string> ?? {}),
      },
    });

  expect((await api("/api/settings/patient-numbering", adminLogin.cookie)).status).toBe(403);
  expect((await api("/api/settings/patient-numbering", ownerBeforeLogin.cookie)).status).toBe(403);

  // 2. Rejects SETUP_TOKEN on /api/settings/owner-setup
  const setupReject = await api("/api/settings/owner-setup", ownerBeforeLogin.cookie, {
    method: "POST",
    body: JSON.stringify({ token: SETUP_BOOTSTRAP_TOKEN }),
  });
  expect(setupReject.status).toBe(403);

  // 3. Operator issues a one-time token for syn-http-owner & staging environment
  const { resetPoolForTesting } = await import(pathToFileURL(join(process.cwd(), "lib/db.ts")).href);
  const serverEnv = {
    ...process.env,
    NODE_ENV: "production",
    DATABASE_ENVIRONMENT: "staging",
    APP_ORIGIN: baseUrl,
  };
  const issued = await issueOwnerSetupTokenOn(db as never, {
    targetUserId: ownerId,
    issuedBy: "operator:http-e2e-01",
    ttlMinutes: 15,
    environment: serverEnv,
  });

  // 4. Plain admin cannot redeem owner candidate's token
  const mismatchAttempt = await api("/api/settings/owner-setup", adminLogin.cookie, {
    method: "POST",
    body: JSON.stringify({ token: issued.token }),
  });
  expect(mismatchAttempt.status).toBe(403);

  // 5. Real browser journey: log in as syn-http-owner, open /settings/owner-setup, submit token, re-login, verify "المالك" + numbering page
  const ownerCtx = await browser!.newContext({ viewport: { width: 1280, height: 900 }, locale: "ar" });
  try {
    const page = await ownerCtx.newPage();
    await page.goto(`${baseUrl}/login`);
    await page.getByLabel("اسم المستخدم", { exact: true }).fill("syn-http-owner");
    await page.getByLabel("كلمة المرور", { exact: true }).fill(OWNER_PASSWORD);
    await page.locator("#login-submit-btn").click();
    await page.waitForURL(`${baseUrl}/`);

    await page.goto(`${baseUrl}/settings/owner-setup`);
    await page.getByTestId("owner-setup-page").waitFor();
    await page.getByLabel("رمز إعداد حساب المالك (لمرة واحدة)").fill(issued.token);
    await page.getByRole("button", { name: "اعتماد وربط هذا الحساب كمالك" }).click();
    await page.getByText("اكتمل ربط حساب المالك").waitFor();

    // Fresh login with the SAME unchanged password
    await page.getByRole("link", { name: "تسجيل الدخول من جديد" }).click();
    await page.waitForURL(`${baseUrl}/login`);
    await page.getByLabel("اسم المستخدم", { exact: true }).fill("syn-http-owner");
    await page.getByLabel("كلمة المرور", { exact: true }).fill(OWNER_PASSWORD);
    await page.locator("#login-submit-btn").click();
    await page.waitForURL(`${baseUrl}/`);

    await page.getByTestId("owner-role-badge").waitFor();
    expect(await page.getByTestId("owner-role-badge").textContent()).toContain("المالك");

    await page.goto(`${baseUrl}/settings/patient-numbering`);
    await page.getByText("ترقيم ملفات المرضى والأرشفة").waitFor();
    await page.getByText("الحالة الحالية للعداد المحمي").waitFor();
  } finally {
    await ownerCtx.close();
  }

  // 6. Verify HTTP state after binding + re-login:
  const ownerAfterLogin = await httpLogin("syn-http-owner", OWNER_PASSWORD);
  expect(ownerAfterLogin.status).toBe(200);
  expect(ownerAfterLogin.body.isOwner).toBe(true);

  const meRes = await api("/api/auth/me", ownerAfterLogin.cookie);
  expect(meRes.status).toBe(200);
  expect(await meRes.json()).toMatchObject({ username: "syn-http-owner", role: "admin", isOwner: true });

  expect((await api("/api/settings/patient-numbering", ownerAfterLogin.cookie)).status).toBe(200);

  // Token reuse is refused (409)
  expect(
    (
      await api("/api/settings/owner-setup", ownerAfterLogin.cookie, {
        method: "POST",
        body: JSON.stringify({ token: issued.token }),
      })
    ).status,
  ).toBe(409);

  // Plain admin still refused on patient numbering, self-promotion, and modifying/disabling owner
  expect((await api("/api/settings/patient-numbering", adminLogin.cookie)).status).toBe(403);
  expect(
    (
      await api("/api/settings/owner-setup", adminLogin.cookie, {
        method: "POST",
        body: JSON.stringify({ token: issued.token }),
      })
    ).status,
  ).toBe(409);
  expect(
    (
      await api(`/api/users/${ownerId}`, adminLogin.cookie, {
        method: "PATCH",
        body: JSON.stringify({ isActive: false }),
      })
    ).status,
  ).toBe(403);
  expect((await db.query("SELECT id FROM users")).rows).toHaveLength(2);
  expect((await db.query("SELECT * FROM patient_numbering_policy")).rows).toEqual([]);
  expect((await db.query("SELECT patient_number FROM patients ORDER BY id")).rows).toEqual([
    { patient_number: "P-00062" },
  ]);
  expect((await db.query("SELECT owner_user_id FROM staff_owner_bindings")).rows).toEqual([
    { owner_user_id: ownerId },
  ]);
  expect(adminId).not.toBe(ownerId);
  await resetPoolForTesting().catch(() => {});
}, 240_000);

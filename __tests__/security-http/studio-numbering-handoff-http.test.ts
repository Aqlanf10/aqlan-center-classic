import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { Pool } from "pg";
import { chromium, type Browser } from "playwright";
import { openBackupTimestampFixture } from "../postgres/_backup-timestamp-fixture";
import { loadMigrationFiles, migrate } from "../../lib/migrations";
import { historicalFiles } from "../fixtures/experimental-registry/lineage-files";
import {
  allocateNextPatientNumber,
  configurePatientNumberingByOwner,
} from "../../lib/patient-numbering-authority";
import { PATIENT_NUMBER_ISSUANCE_HELD_MESSAGE } from "../../lib/patient-numbering-hold-error";
import { httpTestCredential } from "./_credentials";
import { hashPassword } from "../../lib/auth";

const PORT_OFFSET = 165;
const OWNER_PASSWORD = httpTestCredential("studio-handoff-http-owner");
const ADMIN_PASSWORD = httpTestCredential("studio-handoff-http-admin");

let fixture: Awaited<ReturnType<typeof openBackupTimestampFixture>>;
let db: Pool;
let server: ChildProcess | undefined;
let browser: Browser | undefined;
let storage: string | undefined;
let authorityDir: string | undefined;
let baseUrl = "";
let ownerId = 0;

async function httpLogin(username: string, password: string) {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/json", Origin: baseUrl },
    body: JSON.stringify({ username, password }),
  });
  const setCookies = response.headers.getSetCookie?.() ?? [];
  const cookie =
    setCookies.map((c) => c.split(";")[0]).find((c) => c.startsWith("aqlan_flow_session=")) ?? "";
  return {
    status: response.status,
    cookie,
    body: (await response.json()) as Record<string, unknown>,
  };
}

beforeAll(async () => {
  const port = Number(process.env.SECURITY_HTTP_PORT ?? 3217) + PORT_OFFSET;
  baseUrl = `http://127.0.0.1:${port}`;
  fixture = await openBackupTimestampFixture({ ...process.env });
  const dbUrl = fixture.source.options.connectionString!;
  db = new Pool({ connectionString: dbUrl, ssl: false, max: 4 });

  storage = mkdtempSync(join(tmpdir(), "studio-handoff-http-storage-"));
  authorityDir = mkdtempSync(join(tmpdir(), "studio-handoff-http-auth-"));

  // Build authentic Studio 53c4be78 history with custom prefix ST and rolled-back reservation ST-22005
  const allFiles = await loadMigrationFiles();
  await migrate(db, { apply: true, files: await historicalFiles("53c4be78", allFiles) });

  await db.query(
    "INSERT INTO patients(patient_number, full_name) VALUES('P-00077', 'مريض سابق قبل التسليم')",
  );
  await db.query(
    "INSERT INTO users(username, display_name, password_hash, role, is_active, is_owner) VALUES($1, $2, $3, 'admin', TRUE, FALSE)",
    ["syn-handoff-admin", "مدير عادي", await hashPassword(ADMIN_PASSWORD)],
  );
  ownerId = (
    await db.query<{ id: number }>(
      "INSERT INTO users(username, display_name, password_hash, role, is_active, is_owner) VALUES($1, $2, $3, 'admin', TRUE, TRUE) RETURNING id",
      ["syn-handoff-owner", "المالك التجريبي", await hashPassword(OWNER_PASSWORD)],
    )
  ).rows[0]!.id;

  const previousAuthorityDir = process.env.PATIENT_NUMBERING_AUTHORITY_DIR;
  const previousClinicOwner = process.env.CLINIC_OWNER_USER_ID;
  process.env.PATIENT_NUMBERING_AUTHORITY_DIR = authorityDir;
  process.env.CLINIC_OWNER_USER_ID = String(ownerId);
  const client = await db.connect();
  try {
    const cfg = await configurePatientNumberingByOwner(
      client,
      { userId: ownerId, username: "syn-handoff-owner", role: "admin" },
      { prefix: "ST", next: "22000", reason: "ضبط بادئة Studio قبل الترقية" },
    );
    expect(cfg.ok).toBe(true);

    const committed = await allocateNextPatientNumber(client);
    expect(committed).toBe("ST-22000");
    await client.query(
      "INSERT INTO patients(patient_number, full_name) VALUES($1, 'مريض Studio ملتزم')",
      [committed],
    );

    // Reserve through ST-22005 in Studio external state and roll back DB work
    for (const expectedNo of ["ST-22001", "ST-22002", "ST-22003", "ST-22004", "ST-22005"]) {
      await client.query("BEGIN");
      expect(await allocateNextPatientNumber(client)).toBe(expectedNo);
      await client.query("ROLLBACK");
    }
  } finally {
    client.release();
    if (previousAuthorityDir === undefined) delete process.env.PATIENT_NUMBERING_AUTHORITY_DIR;
    else process.env.PATIENT_NUMBERING_AUTHORITY_DIR = previousAuthorityDir;
    if (previousClinicOwner === undefined) delete process.env.CLINIC_OWNER_USER_ID;
    else process.env.CLINIC_OWNER_USER_ID = previousClinicOwner;
  }

  // Upgrade through all registered migrations (0104 places writer into Studio self-handoff hold)
  await migrate(db, { apply: true, files: allFiles });
  await db.query(
    `INSERT INTO staff_owner_bindings(singleton_id, owner_user_id, binding_version, verified_at, verified_by)
     VALUES (1, $1, 'studio-owner-v1', NOW(), 'operator:synthetic-http-handoff')
     ON CONFLICT (singleton_id) DO UPDATE
       SET owner_user_id = EXCLUDED.owner_user_id,
           binding_version = EXCLUDED.binding_version,
           verified_by = EXCLUDED.verified_by`,
    [ownerId],
  );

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
      PATIENT_NUMBERING_AUTHORITY_DIR: authorityDir,
      USE_LOCAL_DB: "false",
      SKIP_SEED: "true",
      NODE_ENV: "production",
      PORT: String(port),
      HOSTNAME: "127.0.0.1",
      SESSION_SECRET: httpTestCredential("studio-handoff-http-session-secret-012345"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout?.resume();
  server.stderr?.resume();

  const deadline = Date.now() + 120_000;
  for (;;) {
    if (server.exitCode !== null) throw new Error("studio-handoff HTTP server exited early");
    try {
      if ((await fetch(`${baseUrl}/login`)).ok) break;
    } catch {
      // booting
    }
    if (Date.now() > deadline) throw new Error("studio-handoff HTTP server timed out");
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
  if (authorityDir) rmSync(authorityDir, { recursive: true, force: true });
}, 60_000);

it("surfaces clear Arabic 409 hold message while preserving form inputs before handoff, refuses plain admin 403, and issues unique numbers above reserved watermark after owner handoff", async () => {
  const adminLogin = await httpLogin("syn-handoff-admin", ADMIN_PASSWORD);
  const ownerLogin = await httpLogin("syn-handoff-owner", OWNER_PASSWORD);
  expect(adminLogin.status).toBe(200);
  expect(ownerLogin.status).toBe(200);
  expect(adminLogin.body.isOwner).toBe(false);
  expect(ownerLogin.body.isOwner).toBe(true);

  const api = (path: string, cookie: string, init: RequestInit = {}) =>
    fetch(`${baseUrl}${path}`, {
      ...init,
      redirect: "manual",
      headers: {
        cookie,
        Origin: baseUrl,
        "Content-Type": "application/json",
        ...((init.headers as Record<string, string>) ?? {}),
      },
    });

  // 1. Plain admin is refused 403 on handoff preview and handoff approval
  expect((await api("/api/settings/patient-numbering/handoff", adminLogin.cookie)).status).toBe(403);
  expect(
    (
      await api("/api/settings/patient-numbering/handoff", adminLogin.cookie, {
        method: "POST",
        body: JSON.stringify({
          lineage: "lineage_any",
          generation: "gen_any",
          sha256: "a".repeat(64),
          reason: "محاولة مدير غير مالك",
        }),
      })
    ).status,
  ).toBe(403);

  // 2. Before handoff: HTTP POST /api/patients returns 409 patient_number_issuance_held (not 500!) with zero orphan rows
  const heldCreateRes = await api("/api/patients", adminLogin.cookie, {
    method: "POST",
    body: JSON.stringify({ fullName: "مريض HTTP أثناء الوقف", phone: "771112223" }),
  });
  expect(heldCreateRes.status).toBe(409);
  const heldCreateBody = await heldCreateRes.json();
  expect(heldCreateBody).toEqual({
    code: "patient_number_issuance_held",
    message: PATIENT_NUMBER_ISSUANCE_HELD_MESSAGE,
  });
  expect(
    (await db.query("SELECT patient_number FROM patients ORDER BY id")).rows.map((r) => r.patient_number),
  ).toEqual(["P-00077", "ST-22000"]);

  // 3. Browser check before handoff: clear Arabic message shown, typed inputs preserved, zero auto-resubmit, zero partial rows
  const ownerCtx = await browser!.newContext({
    viewport: { width: 1280, height: 900 },
    locale: "ar",
  });
  try {
    const page = await ownerCtx.newPage();
    await page.goto(`${baseUrl}/login`);
    await page.getByLabel("اسم المستخدم", { exact: true }).fill("syn-handoff-owner");
    await page.getByLabel("كلمة المرور", { exact: true }).fill(OWNER_PASSWORD);
    await page.locator("#login-submit-btn").click();
    await page.waitForURL(`${baseUrl}/`);

    let postPatientCalls = 0;
    page.on("request", (req) => {
      if (req.method() === "POST" && new URL(req.url()).pathname === "/api/patients") {
        postPatientCalls += 1;
      }
    });

    await page.goto(`${baseUrl}/patients`);
    await page.getByRole("button", { name: "+ مريض جديد" }).click();
    const nameInput = page.getByLabel("الاسم الكامل", { exact: true });
    const phoneInput = page.getByLabel("رقم الجوال", { exact: true });
    await nameInput.fill("مريض متصفح أثناء الوقف");
    await phoneInput.fill("773334445");
    await page.getByRole("button", { name: "احفظ وافتح الملف" }).click();

    await page.getByText(PATIENT_NUMBER_ISSUANCE_HELD_MESSAGE).waitFor();
    expect(await nameInput.inputValue()).toBe("مريض متصفح أثناء الوقف");
    expect(await phoneInput.inputValue()).toBe("773334445");
    expect(postPatientCalls).toBe(1);
    expect(
      (await db.query("SELECT patient_number FROM patients ORDER BY id")).rows.map((r) => r.patient_number),
    ).toEqual(["P-00077", "ST-22000"]);

    // 4. Verified Owner inspects hold panel on /settings/patient-numbering and approves handoff
    await page.goto(`${baseUrl}/settings/patient-numbering`);
    const panel = page.getByTestId("studio-handoff-panel");
    await panel.waitFor();
    await panel.getByText("وقف مؤقت لإصدار أرقام الملفات — معاينة تسليم Studio").waitFor();
    expect(await panel.textContent()).toContain("ST:22005");

    await panel.getByRole("button", { name: "اعتماد تسليم ترقيم Studio ورفع الوقف" }).click();
    await panel
      .getByText("تم ختم مصدر ترقيم Studio وتفعيل جهة إصدار الأرقام بنجاح فوق أعلى رقم مثبت.")
      .waitFor();
    await panel.getByText("جهة إصدار أرقام الملفات نشطة").waitFor();
  } finally {
    await ownerCtx.close();
  }

  // 5. After handoff: create TWO synthetic patients and verify unique numbers above ST-22005 without touching old records
  const createdRes1 = await api("/api/patients", adminLogin.cookie, {
    method: "POST",
    body: JSON.stringify({ fullName: "سامي خالد الاختباري", phone: "774445551" }),
  });
  expect(createdRes1.status).toBe(201);
  const created1 = (await createdRes1.json()) as { id: number; patientNumber: string };

  const createdRes2 = await api("/api/patients", ownerLogin.cookie, {
    method: "POST",
    body: JSON.stringify({ fullName: "نورة فهد التجريبية", phone: "776668882" }),
  });
  expect(createdRes2.status).toBe(201);
  const created2 = (await createdRes2.json()) as { id: number; patientNumber: string };

  expect(created1.patientNumber).toBe("ST-22006");
  expect(created2.patientNumber).toBe("ST-22007");
  expect(created1.patientNumber).not.toBe(created2.patientNumber);

  expect(
    (await db.query("SELECT patient_number FROM patients ORDER BY id")).rows.map((r) => r.patient_number),
  ).toEqual(["P-00077", "ST-22000", "ST-22006", "ST-22007"]);
}, 240_000);

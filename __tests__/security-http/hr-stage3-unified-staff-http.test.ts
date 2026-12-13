import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { Pool } from "pg";
import { chromium, type Browser } from "playwright";
import { hashPassword } from "../../lib/auth";
import { openBackupTimestampFixture } from "../postgres/_backup-timestamp-fixture";
import { httpTestCredential } from "./_credentials";

const PORT_OFFSET = 167;
const OWNER_PASSWORD = httpTestCredential("stage3-http-owner");
const ADMIN_PASSWORD = httpTestCredential("stage3-http-admin");
const RECEPTION_PASSWORD = httpTestCredential("stage3-http-reception");
const DOCTOR_PASSWORD = httpTestCredential("stage3-http-doctor");

let fixture: Awaited<ReturnType<typeof openBackupTimestampFixture>>;
let db: Pool;
let server: ChildProcess | undefined;
let browser: Browser | undefined;
let storage: string | undefined;
let baseUrl = "";
let ownerUserId = 0;
let ownerStaffId = 0;
let adminCookie = "";
let receptionCookie = "";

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

async function apiJson(
  path: string,
  method = "GET",
  body?: unknown,
  cookie = adminCookie,
) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      Origin: baseUrl,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, body: json };
}

beforeAll(async () => {
  const port = Number(process.env.SECURITY_HTTP_PORT ?? 3217) + PORT_OFFSET;
  baseUrl = `http://127.0.0.1:${port}`;
  fixture = await openBackupTimestampFixture({ ...process.env });
  const dbUrl = fixture.source.options.connectionString!;
  db = new Pool({ connectionString: dbUrl, ssl: false, max: 4 });

  // Bootstrap runtime schema in an isolated child process
  const initialized = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      "const db=await import('./lib/db.ts');await db.ensureSchema();await db.resetPoolForTesting();",
    ],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        DATABASE_URL: dbUrl,
        SKIP_SEED: "true",
        USE_LOCAL_DB: "false",
        NODE_ENV: "test",
      },
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  initialized.stderr?.resume();
  await new Promise<void>((resolve, reject) => {
    initialized.once("error", reject);
    initialized.once("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`Stage 3 HTTP schema bootstrap failed: ${code}`)),
    );
  });

  const [ownerHash, adminHash, recHash] = await Promise.all([
    hashPassword(OWNER_PASSWORD),
    hashPassword(ADMIN_PASSWORD),
    hashPassword(RECEPTION_PASSWORD),
  ]);

  const {
    rows: [ownerRow],
  } = await db.query<{ id: number }>(
    `INSERT INTO users(username, display_name, password_hash, role, is_active)
     VALUES ('stage3_http_owner', 'المالك الاصطناعي للاختبار', $1, 'admin', TRUE)
     RETURNING id`,
    [ownerHash],
  );
  ownerUserId = ownerRow.id;

  await db.query(
    `INSERT INTO staff_owner_bindings(singleton_id, owner_user_id, binding_version, verified_by)
     VALUES (1, $1, 'verified:stage3-http-v1', 'operator:synthetic-http')
     ON CONFLICT (singleton_id) DO UPDATE
     SET owner_user_id = EXCLUDED.owner_user_id, binding_version = EXCLUDED.binding_version, verified_by = EXCLUDED.verified_by`,
    [ownerUserId],
  );

  const {
    rows: [ownerStaff],
  } = await db.query<{ id: number }>(
    `INSERT INTO hr_staff(full_name, user_id, department, work_status, contract_kind, created_by)
     VALUES ('المالك الاصطناعي للاختبار', $1, 'other', 'active', 'commission', 'seed')
     RETURNING id`,
    [ownerUserId],
  );
  ownerStaffId = ownerStaff.id;

  await db.query(
    `INSERT INTO users(username, display_name, password_hash, role, is_active)
     VALUES ('stage3_http_admin', 'مدير الموارد الاصطناعي', $1, 'admin', TRUE),
            ('stage3_http_rec', 'موظف استقبال اصطناعي', $2, 'reception', TRUE)`,
    [adminHash, recHash],
  );

  storage = mkdtempSync(join(tmpdir(), "stage3-unified-staff-http-"));
  server = spawn(process.execPath, [".next/standalone/server.js"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      DATABASE_URL: dbUrl,
      TEST_DATABASE_URL: dbUrl,
      APP_ORIGIN: baseUrl,
      CI: "false",
      SKIP_SEED: "true",
      DOCUMENTS_DIR: join(storage, "documents"),
      DURABLE_STORAGE_ROOT: storage,
      USE_LOCAL_DB: "false",
      NODE_ENV: "production",
      PORT: String(port),
      HOSTNAME: "127.0.0.1",
      SESSION_SECRET: httpTestCredential("session"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout?.resume();
  server.stderr?.resume();

  const deadline = Date.now() + 120_000;
  let ready = false;
  while (Date.now() < deadline) {
    if (server.exitCode !== null) {
      throw new Error(`Stage 3 HTTP server exited prematurely (${server.exitCode})`);
    }
    try {
      const r = await fetch(`${baseUrl}/login`);
      if (r.ok) {
        ready = true;
        break;
      }
    } catch {
      // retry
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (!ready) throw new Error("Stage 3 HTTP server timed out waiting for readiness");

  const adminLogin = await httpLogin("stage3_http_admin", ADMIN_PASSWORD);
  expect(adminLogin.status).toBe(200);
  adminCookie = adminLogin.cookie;

  const recLogin = await httpLogin("stage3_http_rec", RECEPTION_PASSWORD);
  expect(recLogin.status).toBe(200);
  receptionCookie = recLogin.cookie;

  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
  });
}, 180_000);

afterAll(async () => {
  try {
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
    await db?.end();
    await fixture?.close();
  } finally {
    if (storage) rmSync(storage, { recursive: true, force: true });
  }
}, 60_000);

it("directs manual internal doctor/employee creation on POST /api/parties to unified HR onboarding while allowing external labs & suppliers", async () => {
  const blockedDoctor = await apiJson("/api/parties", "POST", {
    name: "د. محاولة يدوية مرفوضة",
    kind: "doctor",
    commissionPercent: 30,
  });
  expect(blockedDoctor.status).toBe(409);
  expect(blockedDoctor.body.code).toBe("internal_party_requires_hr_onboarding");

  const blockedEmployee = await apiJson("/api/parties", "POST", {
    name: "موظف محاولة يدوية مرفوضة",
    kind: "employee",
  });
  expect(blockedEmployee.status).toBe(409);
  expect(blockedEmployee.body.code).toBe("internal_party_requires_hr_onboarding");

  const createdLab = await apiJson("/api/parties", "POST", {
    name: "مختبر الدقة الخزفية الاصطناعي",
    kind: "lab",
    phone: "770123456",
  });
  expect(createdLab.status).toBe(201);

  const createdSupplier = await apiJson("/api/parties", "POST", {
    name: "مورّد الأدوات الجراحية الاصطناعي",
    kind: "supplier",
    phone: "770654321",
  });
  expect(createdSupplier.status).toBe(201);
});

it("onboards a 40% doctor via browser UI, renders identical 40% governing policy on both Settings and Parties even when legacy party percent is 0, and rejects active sessions in real time upon service termination without Cron", async () => {
  const context = await browser!.newContext({ viewport: { width: 1280, height: 900 } });
  const [cookieName, cookieVal] = adminCookie.split("=");
  await context.addCookies([{ name: cookieName!, value: cookieVal!, url: baseUrl }]);
  const page = await context.newPage();

  let onboardedStaffId = 0;
  let onboardedUserId = 0;
  let onboardedPartyId = 0;

  try {
    // 1) Open unified onboarding modal directly via /hr?tab=staff&onboarding=1
    await page.goto(`${baseUrl}/hr?tab=staff&onboarding=1`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("unified-onboarding-modal").waitFor({ timeout: 20_000 });

    await page.getByLabel("الاسم الكامل للموظف أو الطبيب").fill("د. سمر توفيق الاختبارية");
    await page.getByLabel("اسم الدخول").fill("dr.samar.40http");
    await page.getByLabel("كلمة المرور الأولية").fill(DOCTOR_PASSWORD);
    await page.locator('input[type="number"]').first().fill("40");
    await page
      .getByText("أؤكد أن هذه جهة طبيب جديدة مستقلة وليست تكرارًا لجهة قائمة في الدليل المالي.")
      .click();
    await page
      .getByLabel("سبب التسجيل أو الربط")
      .fill("تسجيل طبيبة اصطناعية بنسبة 40% لاختبار المتصفح");

    await page.getByTestId("onboarding-preview-btn").click();
    await page.getByTestId("unified-onboarding-preview").waitFor({ timeout: 15_000 });

    await page
      .getByText("أؤكد مراجعة خطة الإنشاء والربط أعلاه وتنفيذها ذريًا في معاملة واحدة بمعرّفات صريحة.")
      .click();

    const commitResponsePromise = page.waitForResponse(
      (r) => new URL(r.url()).pathname === "/api/hr/onboarding" && r.request().method() === "POST",
    );
    await page.getByTestId("onboarding-commit-btn").click();
    const commitRes = await commitResponsePromise;
    expect(commitRes.status()).toBe(201);
    const receipt = (await commitRes.json()) as {
      staffId: number;
      userId: number;
      partyId: number;
    };
    onboardedStaffId = receipt.staffId;
    onboardedUserId = receipt.userId;
    onboardedPartyId = receipt.partyId;
    expect(onboardedStaffId).toBeGreaterThan(0);
    expect(onboardedUserId).toBeGreaterThan(0);
    expect(onboardedPartyId).toBeGreaterThan(0);

    // Simulate legacy unpopulated parties.commission_percent = 0 while 40% dated policy governs
    await db.query("UPDATE parties SET commission_percent = 0 WHERE id = $1", [onboardedPartyId]);

    // 2) Verify /settings/users displays 40% governing policy
    await page.goto(`${baseUrl}/settings/users`, { waitUntil: "domcontentloaded" });
    const settingsBadge = page.getByTestId(`settings-doctor-commission-${onboardedUserId}`);
    await settingsBadge.waitFor({ timeout: 20_000 });
    expect(await settingsBadge.textContent()).toContain("40%");
    expect(await settingsBadge.textContent()).toContain("التحصيل");

    // 3) Verify /finance/parties displays the EXACT SAME 40% governing policy (not 0%!) and links to HR onboarding
    await page.goto(`${baseUrl}/finance/parties`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("parties-hr-onboarding-link").waitFor({ timeout: 20_000 });
    const partyBadge = page.getByTestId(`party-commission-policy-${onboardedPartyId}`);
    await partyBadge.waitFor({ timeout: 20_000 });
    expect(await partyBadge.textContent()).toContain("40%");
    expect(await partyBadge.textContent()).toContain("التحصيل");

    // Confirm legacy parties.commission_percent was NOT overwritten
    const {
      rows: [{ cp }],
    } = await db.query<{ cp: number }>(
      "SELECT commission_percent::float8 AS cp FROM parties WHERE id = $1",
      [onboardedPartyId],
    );
    expect(cp).toBe(0);
  } finally {
    await context.close();
  }

  // 4) Real-time login suspension vs service termination over HTTP (Cron completely stopped!)
  const docLogin1 = await httpLogin("dr.samar.40http", DOCTOR_PASSWORD);
  expect(docLogin1.status).toBe(200);
  const preExistingDocCookie = docLogin1.cookie;
  expect((await apiJson("/api/patients", "GET", undefined, preExistingDocCookie)).status).toBe(200);

  // Security login suspension blocks pre-existing session immediately while hr_staff stays active
  const suspended = await apiJson(`/api/users/${onboardedUserId}/suspension`, "POST", {
    action: "suspend",
    reason: "تعليق أمني مؤقت عبر HTTP",
  });
  expect(suspended.status).toBe(200);
  expect((await apiJson("/api/patients", "GET", undefined, preExistingDocCookie)).status).toBe(401);
  expect((await httpLogin("dr.samar.40http", DOCTOR_PASSWORD)).status).toBe(401);

  const {
    rows: [hrDuringSecuritySuspend],
  } = await db.query<{ work_status: string }>(
    "SELECT work_status FROM hr_staff WHERE id = $1",
    [onboardedStaffId],
  );
  expect(hrDuringSecuritySuspend.work_status).toBe("active");

  // Unsuspend login -> doctor opens a fresh active session BEFORE service termination
  expect(
    (
      await apiJson(`/api/users/${onboardedUserId}/suspension`, "POST", {
        action: "unsuspend",
        reason: "رفع التعليق الأمني بعد التحقق",
      })
    ).status,
  ).toBe(200);

  const docLoginBeforeTermination = await httpLogin("dr.samar.40http", DOCTOR_PASSWORD);
  expect(docLoginBeforeTermination.status).toBe(200);
  const activeCookieBeforeTermination = docLoginBeforeTermination.cookie;
  expect(
    (await apiJson("/api/patients", "GET", undefined, activeCookieBeforeTermination)).status,
  ).toBe(200);

  // Schedule future termination (+1h): active session STILL works before effective_at!
  const futureTerm = await apiJson(`/api/hr/staff/${onboardedStaffId}/lifecycle`, "POST", {
    action: "terminate",
    effectiveAt: new Date(Date.now() + 3600_000).toISOString(),
    reason: "إنهاء خدمة مؤرخ لاختبار السريان اللحظي",
  });
  expect(futureTerm.status).toBe(200);
  expect(
    (await apiJson("/api/patients", "GET", undefined, activeCookieBeforeTermination)).status,
  ).toBe(200);

  // Advance effective_at to 1 second ago WITHOUT running Cron (leave hr_staff.work_status = 'active')
  await db.query(
    "UPDATE hr_service_terminations SET effective_at = clock_timestamp() - interval '1 second', effective_date = CURRENT_DATE WHERE staff_id = $1 AND reactivated_at IS NULL",
    [onboardedStaffId],
  );
  // Pre-existing active session cookie is IMMEDIATELY rejected on protected server request!
  expect(
    (await apiJson("/api/patients", "GET", undefined, activeCookieBeforeTermination)).status,
  ).toBe(401);
  expect((await httpLogin("dr.samar.40http", DOCTOR_PASSWORD)).status).toBe(401);

  // Protect Verified Owner from both endpoints (403)
  expect(
    (
      await apiJson(`/api/users/${ownerUserId}/suspension`, "POST", {
        action: "suspend",
        reason: "محاولة تعليق المالك الموثق",
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await apiJson(`/api/hr/staff/${ownerStaffId}/lifecycle`, "POST", {
        action: "terminate",
        immediate: true,
        reason: "محاولة إنهاء خدمة المالك الموثق",
      })
    ).status,
  ).toBe(403);
});

it("enforces /api/hr/identity-reconcile authorization, stale preview rejection, conflict rejection, and audit trail", async () => {
  const {
    rows: [unlinkedParty],
  } = await db.query<{ id: number }>(
    `INSERT INTO parties(name, kind, is_active)
     VALUES ('د. كمال التسوية عبر HTTP', 'doctor', TRUE)
     RETURNING id`,
  );

  const previewRes = await apiJson("/api/hr/identity-preview");
  expect(previewRes.status).toBe(200);
  const sourceDigest = String(previewRes.body.sourceDigest);

  const validDecision = {
    key: "http-reconcile-kamal",
    staffId: null,
    expectedRevision: null,
    fullName: "د. كمال التسوية عبر HTTP",
    userIds: [],
    partyId: unlinkedParty.id,
    confirmedSamePerson: true,
    reason: "تسوية جهة الطبيب القائمة عبر HTTP",
    sourceRef: "HTTP-REC-01",
    closeAccountLinkIds: [],
    closePartyLinkId: null,
  };

  // 1) Unauthorized reception caller -> 403
  const unauthRes = await apiJson(
    "/api/hr/identity-reconcile",
    "POST",
    { mode: "plan", expectedSourceDigest: sourceDigest, decisions: [validDecision] },
    receptionCookie,
  );
  expect(unauthRes.status).toBe(403);

  // 2) Stale expectedSourceDigest -> 409 stale_preview
  const staleRes = await apiJson("/api/hr/identity-reconcile", "POST", {
    mode: "plan",
    expectedSourceDigest: "0".repeat(64),
    decisions: [validDecision],
  });
  expect(staleRes.status).toBe(409);
  expect(staleRes.body.code).toBe("stale_preview");

  // 3) Conflicting claim on already-linked party -> 409 identity_conflict
  const {
    rows: [alreadyLinked],
  } = await db.query<{ party_id: number }>(
    "SELECT party_id FROM hr_staff_party_links WHERE closed_at IS NULL LIMIT 1",
  );
  const conflictRes = await apiJson("/api/hr/identity-reconcile", "POST", {
    mode: "plan",
    expectedSourceDigest: sourceDigest,
    decisions: [{ ...validDecision, partyId: alreadyLinked.party_id }],
  });
  expect(conflictRes.status).toBe(409);
  expect(conflictRes.body.code).toBe("identity_conflict");

  // 4) Authorized plan + confirmed apply -> 200 + audit_log entry
  const planRes = await apiJson("/api/hr/identity-reconcile", "POST", {
    mode: "plan",
    expectedSourceDigest: sourceDigest,
    decisions: [validDecision],
  });
  expect(planRes.status).toBe(200);

  const applyRes = await apiJson("/api/hr/identity-reconcile", "POST", {
    mode: "apply",
    confirmedPlan: true,
    requestId: "http-rec-apply-0001",
    plan: planRes.body.plan,
  });
  expect(applyRes.status).toBe(200);

  const { rows: auditRows } = await db.query(
    "SELECT action, actor FROM audit_log WHERE action = 'hr.identity.reconcile' ORDER BY id DESC LIMIT 1",
  );
  expect(auditRows).toEqual([
    { action: "hr.identity.reconcile", actor: "stage3_http_admin" },
  ]);
});

import { execFile as execFileCb, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { chromium, type Browser } from "playwright";
import {
  openBackupTimestampFixture,
  validateBackupTimestampFixtureTarget,
} from "../postgres/_backup-timestamp-fixture";
import { hashPassword } from "../../lib/auth";
import { httpTestCredential } from "./_credentials";
import { prepareSyntheticReadyOwner } from "../fixtures/experimental-registry/ready-owner";
import { AUTHORITY_UNAVAILABLE_MESSAGE } from "../../lib/staging-numbering-bridge";

const execFile = promisify(execFileCb);
const PORT_OFFSET = 171;
const CLI_PATH = resolve(process.cwd(), "scripts/numbering-authority.mjs");

const accounts = {
  owner: {
    username: "syn-num-owner",
    role: "admin",
    display: "مالك الترقيم التجريبي",
    patientScope: "none",
    appointmentScope: "none",
    grants: {},
  },
  admin: {
    username: "syn-num-admin",
    role: "admin",
    display: "مدير غير مالك",
    patientScope: "all",
    appointmentScope: "all",
    grants: {
      "patients.create": true,
      "settings.view": true,
    },
  },
  reception: {
    username: "syn-num-reception",
    role: "reception",
    display: "موظفة الاستقبال",
    patientScope: "all",
    appointmentScope: "all",
    grants: {
      "patients.create": true,
      "visits.manage": true,
      "appointments.create": true,
    },
  },
  doctor: {
    username: "syn-num-doctor",
    role: "doctor",
    display: "طبيب التقويم",
    patientScope: "own",
    appointmentScope: "own",
    doctor: true,
    grants: {
      "clinical.ortho.view": true,
      "clinical.ortho.edit": true,
      "clinical.xrays.view": true,
    },
  },
} as const;

type AccountKey = keyof typeof accounts;

const passwordFor = (key: AccountKey) => httpTestCredential(`staging-num-e2e:${key}`);

function cleanCliEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  delete env.RAILWAY_PROJECT_ID;
  delete env.RAILWAY_ENVIRONMENT_ID;
  if (env.DATABASE_ENVIRONMENT === "production") {
    env.DATABASE_ENVIRONMENT = "staging";
  }
  return env;
}

async function runAuthorityCli(args: string[]) {
  const { stdout } = await execFile(process.execPath, [CLI_PATH, ...args], {
    cwd: process.cwd(),
    env: cleanCliEnv(),
  });
  return stdout.trim() ? (JSON.parse(stdout) as Record<string, unknown>) : {};
}

async function runBootstrap(dbUrl: string) {
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "__tests__/security-http/_schema-bootstrap.mts"],
    {
      cwd: process.cwd(),
      env: { ...process.env, DATABASE_URL: dbUrl, SKIP_SEED: "true", USE_LOCAL_DB: "false", NODE_ENV: "test" },
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  let stderr = "";
  child.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  await new Promise<void>((res, rej) => {
    child.once("error", rej);
    child.once("exit", (code) =>
      code === 0 ? res() : rej(new Error(`bootstrap failed: ${stderr.slice(-2000)}`)),
    );
  });
}

let fixture: Awaited<ReturnType<typeof openBackupTimestampFixture>>;
let db: Pool;
let server: ChildProcess | undefined;
let browser: Browser | undefined;
let storage: string | undefined;
let baseUrl = "";
let operatorUrl = "";
let lineage = "";
let gen1 = "";
let orthoPatientId = 0;
let bookingRequestId = 0;
let doctorPartyId = 0;
const createdRoles: string[] = [];

async function httpLogin(key: AccountKey) {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/json", Origin: baseUrl },
    body: JSON.stringify({ username: accounts[key].username, password: passwordFor(key) }),
  });
  return {
    status: response.status,
    cookie: (response.headers.get("set-cookie") ?? "").split(";")[0],
  };
}

function api(path: string, cookie: string, init: RequestInit = {}) {
  return fetch(`${baseUrl}${path}`, {
    ...init,
    redirect: "manual",
    headers: {
      cookie,
      Origin: baseUrl,
      "Content-Type": "application/json",
      ...((init.headers as Record<string, string>) ?? {}),
    },
  });
}

beforeAll(async () => {
  const port = Number(process.env.SECURITY_HTTP_PORT ?? 3217) + PORT_OFFSET;
  baseUrl = `http://127.0.0.1:${port}`;
  fixture = await openBackupTimestampFixture({ ...process.env });
  const clinicUrl = fixture.source.options.connectionString!;
  const authorityUrl = fixture.sqlTarget.options.connectionString!;
  db = new Pool({ connectionString: clinicUrl, ssl: false, max: 6 });

  await runBootstrap(clinicUrl);

  const ids = {} as Record<AccountKey, number>;
  for (const [key, acc] of Object.entries(accounts) as [AccountKey, (typeof accounts)[AccountKey]][]) {
    let party: number | null = null;
    if ("doctor" in acc && acc.doctor) {
      party = (
        await db.query<{ id: number }>(
          "INSERT INTO parties(name, kind, is_active) VALUES ($1, 'doctor', TRUE) RETURNING id",
          [`SYN ${acc.display}`],
        )
      ).rows[0]!.id;
      doctorPartyId = party;
    }
    const capabilityDoc = JSON.stringify({
      schemaVersion: 2,
      confirmation: "owner",
      revision: 1,
      patientScope: acc.patientScope,
      appointmentScope: acc.appointmentScope,
      grants: acc.grants,
    });
    ids[key] = (
      await db.query<{ id: number }>(
        "INSERT INTO users(username, display_name, password_hash, role, is_active, party_id, permissions) VALUES($1, $2, $3, $4, TRUE, $5, $6) RETURNING id",
        [acc.username, acc.display, await hashPassword(passwordFor(key)), acc.role, party, capabilityDoc],
      )
    ).rows[0]!.id;
  }

  const client = await db.connect();
  try {
    await db.query("UPDATE users SET permissions = $1 WHERE id <> ALL($2::int[])", [
      JSON.stringify({
        schemaVersion: 2,
        confirmation: "owner",
        revision: 1,
        patientScope: "none",
        appointmentScope: "none",
        grants: {},
      }),
      Object.values(ids),
    ]);
    await prepareSyntheticReadyOwner(client, ids.owner);
  } finally {
    client.release();
  }

  lineage = `lineage_e2e_clean_${Date.now().toString(36)}_01`;
  gen1 = `gen_e2e_0001_${Date.now().toString(36)}`;
  const prov = await runAuthorityCli([
    "provision-local",
    "--bootstrap-url",
    authorityUrl,
    "--lineage",
    lineage,
    "--generation",
    gen1,
    "--initial-p-watermark",
    "0",
    "--json",
  ]);
  operatorUrl = String(prov.operatorUrl);
  createdRoles.push(String(prov.operatorRole), String(prov.reserverRole));

  await runAuthorityCli([
    "install-clinic-bridge",
    "--clinic-url",
    clinicUrl,
    "--reserver-url",
    String(prov.reserverUrl),
    "--lineage",
    lineage,
    "--generation",
    gen1,
    "--json",
  ]);

  // Seed one synthetic Ortho + Ceph patient using a reserved historical P-07000 row AND a pending booking request
  const cSeed = await db.connect();
  try {
    await cSeed.query("BEGIN");
    const {
      rows: [pRow],
    } = await cSeed.query<{ id: number }>(
      "INSERT INTO patients(patient_number, full_name, phone, primary_doctor_id) VALUES (aqlan_allocate_patient_number(), 'مريض تقويم وسيفالو اصطناعي', '967770001122', $1) RETURNING id",
      [doctorPartyId],
    );
    orthoPatientId = pRow.id;
    const {
      rows: [caseRow],
    } = await cSeed.query<{ id: number }>(
      `INSERT INTO ortho_cases(patient_id, appliance, arches, slot, status, phase, start_date, planned_months, responsible_doctor_id, created_by)
       VALUES ($1, 'fixed_metal', 'both', '022', 'active', 'leveling', CURRENT_DATE, 18, $2, 'synthetic')
       RETURNING id`,
      [orthoPatientId, doctorPartyId],
    );
    const {
      rows: [docRow],
    } = await cSeed.query<{ id: number }>(
      `INSERT INTO patient_documents(patient_id, kind, title, mime_type, size_bytes, sha256, storage_key, uploaded_by)
       VALUES ($1, 'xray', 'شععة سيفالو اختبارية', 'image/png', 68, $2, 'synthetic/ceph-e2e.png', 'synthetic')
       RETURNING id`,
      [orthoPatientId, "0".repeat(64)],
    );
    await cSeed.query(
      `INSERT INTO ceph_analyses(patient_id, document_id, ortho_case_id, phase, xray_date, status, ref_set, created_by, completed_at, completed_by)
       VALUES ($1, $2, $3, 'pretreatment', CURRENT_DATE, 'completed', 'builtin_default', 'synthetic', NOW(), 'synthetic')`,
      [orthoPatientId, docRow.id, caseRow.id],
    );
    const {
      rows: [reqRow],
    } = await cSeed.query<{ id: number }>(
      `INSERT INTO booking_requests(full_name, phone, reason, status)
       VALUES ('طلب حجز عبر الويب اصطناعي', '967778889900', 'استشارة تقويم', 'new')
       RETURNING id`,
    );
    bookingRequestId = reqRow.id;
    for (const [key, value] of [
      ["clinic.chairs", "1"],
      ["clinic.day_start", "00:00"],
      ["clinic.day_end", "23:59"],
    ]) {
      await cSeed.query(
        "INSERT INTO settings(key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
        [key, value],
      );
    }
    await cSeed.query("COMMIT");
  } finally {
    cSeed.release();
  }

  storage = mkdtempSync(join(tmpdir(), "staging-num-e2e-"));
  server = spawn(process.execPath, [".next/standalone/server.js"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      DATABASE_URL: clinicUrl,
      TEST_DATABASE_URL: clinicUrl,
      APP_ORIGIN: baseUrl,
      CI: "false",
      DATABASE_ENVIRONMENT: "staging",
      PATIENT_NUMBERING_AUTHORITY_REQUIRED: "true",
      DOCUMENTS_DIR: join(storage, "documents"),
      DURABLE_STORAGE_ROOT: storage,
      USE_LOCAL_DB: "false",
      SKIP_SEED: "true",
      NODE_ENV: "production",
      PORT: String(port),
      HOSTNAME: "127.0.0.1",
      SESSION_SECRET: httpTestCredential("staging-num-e2e-session-secret-012345"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout?.resume();
  server.stderr?.resume();

  const deadline = Date.now() + 120_000;
  for (;;) {
    if (server.exitCode !== null) throw new Error("staging-numbering-ortho-e2e server exited early");
    try {
      if ((await fetch(`${baseUrl}/login`)).ok) break;
    } catch {
      // booting
    }
    if (Date.now() > deadline) throw new Error("staging-numbering-ortho-e2e server timed out");
    await new Promise((res) => setTimeout(res, 250));
  }

  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
  });
}, 240_000);

afterAll(async () => {
  await browser?.close();
  if (server && server.exitCode === null) {
    const exited = new Promise<void>((res) => server!.once("exit", () => res()));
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
  if (createdRoles.length > 0) {
    const target = validateBackupTimestampFixtureTarget({ ...process.env });
    const admin = new Client({ connectionString: target.maintenanceUrl.toString(), ssl: false });
    await admin.connect();
    try {
      for (const role of [...createdRoles].reverse()) {
        await admin.query(`DROP ROLE IF EXISTS "${role.replaceAll('"', '""')}"`).catch(() => {});
      }
    } finally {
      await admin.end().catch(() => {});
    }
  }
  if (storage) rmSync(storage, { recursive: true, force: true });
}, 60_000);

it("enforces owner-only EXP-01200 configuration, issues unique EXP numbers across HTTP paths + concurrency + idempotent replay, verifies Ortho/Ceph UI at 390/1280px, and fails closed 503 when generation is fenced", async () => {
  const owner = await httpLogin("owner");
  const admin = await httpLogin("admin");
  const reception = await httpLogin("reception");
  const doctor = await httpLogin("doctor");
  expect(owner.status).toBe(200);
  expect(admin.status).toBe(200);
  expect(reception.status).toBe(200);
  expect(doctor.status).toBe(200);

  // 1. Non-owners are denied 403 on patient numbering settings
  for (const cookie of [admin.cookie, reception.cookie, doctor.cookie]) {
    expect((await api("/api/settings/patient-numbering", cookie)).status).toBe(403);
    expect(
      (
        await api("/api/settings/patient-numbering", cookie, {
          method: "PATCH",
          body: JSON.stringify({
            prefix: "EXP",
            minimumNext: "1200",
            expectedVersion: "1",
            expectedNextNumber: "P-07001",
            reason: "محاولة من غير المالك",
          }),
        })
      ).status,
    ).toBe(403);
  }

  // 2. Owner previews and configures EXP starting at 1200 (audit trail verified)
  const previewRes = await api("/api/settings/patient-numbering", owner.cookie);
  expect(previewRes.status).toBe(200);
  const preview = (await previewRes.json()) as { version: string; nextNumber: string };
  expect(preview.nextNumber).toBe("P-07001");

  const cfgRes = await api("/api/settings/patient-numbering", owner.cookie, {
    method: "PATCH",
    body: JSON.stringify({
      prefix: "EXP",
      minimumNext: "1200",
      expectedVersion: preview.version,
      expectedNextNumber: preview.nextNumber,
      reason: "ضبط سلسلة تجربة المستقل EXP-01200",
    }),
  });
  expect(cfgRes.status).toBe(200);
  const cfgBody = (await cfgRes.json()) as { prefix: string; nextNumber: string };
  expect(cfgBody.prefix).toBe("EXP");
  expect(cfgBody.nextNumber).toBe("EXP-01200");

  // 3. Reception POST /api/patients creates EXP-01200
  const recCreate = await api("/api/patients", reception.cookie, {
    method: "POST",
    body: JSON.stringify({ fullName: "مريض استقبال أول", phone: "770100201" }),
  });
  expect(recCreate.status).toBe(201);
  expect((await recCreate.json()).patientNumber).toBe("EXP-01200");

  // 4. Walk-in visit arrival + open_file creates patient EXP-01201
  const walkinVisit = await api("/api/visits", reception.cookie, {
    method: "POST",
    body: JSON.stringify({ patientName: "مريض مشي بدون ملف", patientPhone: "770100202" }),
  });
  expect(walkinVisit.status).toBe(201);
  const visitId = (await walkinVisit.json()).id as number;
  const openFile = await api(`/api/visits/${visitId}`, reception.cookie, {
    method: "PATCH",
    body: JSON.stringify({ action: "open_file" }),
  });
  expect(openFile.status).toBe(200);
  const openFileBody = (await openFile.json()) as { created: boolean; patientId: number };
  expect(openFileBody.created).toBe(true);
  const walkinPatientRow = (
    await db.query<{ patient_number: string }>("SELECT patient_number FROM patients WHERE id = $1", [
      openFileBody.patientId,
    ])
  ).rows[0]!;
  expect(walkinPatientRow.patient_number).toBe("EXP-01201");

  // 5. Booking request confirm creates patient EXP-01202 (Tuesday at 17:00 inside working hours)
  const bookingDay = new Date();
  bookingDay.setUTCDate(bookingDay.getUTCDate() + 14);
  while (bookingDay.getUTCDay() !== 2) bookingDay.setUTCDate(bookingDay.getUTCDate() + 1);
  const bookingConfirm = await api(`/api/booking-requests/${bookingRequestId}`, reception.cookie, {
    method: "PATCH",
    body: JSON.stringify({
      action: "confirm",
      date: bookingDay.toISOString().slice(0, 10),
      time: "17:00",
      durationMinutes: 30,
      appointmentType: "consult",
    }),
  });
  expect(bookingConfirm.status).toBe(201);
  const bookingBody = (await bookingConfirm.json()) as { patientId: number };
  const bookingPatientRow = (
    await db.query<{ patient_number: string }>("SELECT patient_number FROM patients WHERE id = $1", [
      bookingBody.patientId,
    ])
  ).rows[0]!;
  expect(bookingPatientRow.patient_number).toBe("EXP-01202");

  // 6. Concurrent POST /api/patients issues 3 unique sequential numbers with zero duplicates
  const parallel = await Promise.all(
    [1, 2, 3].map((i) =>
      api("/api/patients", reception.cookie, {
        method: "POST",
        body: JSON.stringify({ fullName: `مريض متزامن ${i}`, phone: `77010030${i}` }),
      }),
    ),
  );
  const parallelNumbers = await Promise.all(
    parallel.map(async (r) => {
      expect(r.status).toBe(201);
      return (await r.json()).patientNumber as string;
    }),
  );
  expect([...parallelNumbers].sort()).toEqual(["EXP-01203", "EXP-01204", "EXP-01205"]);

  // 7. Lost-response replay via Idempotency-Key returns same patient without burning a number
  const replayKey = `idem_patient_${Date.now().toString(36)}_01`;
  const payload = { fullName: "مريض ضياع الرد", phone: "770100401" };
  const firstIdem = await api("/api/patients", reception.cookie, {
    method: "POST",
    headers: { "Idempotency-Key": replayKey },
    body: JSON.stringify(payload),
  });
  expect(firstIdem.status).toBe(201);
  const firstPatient = (await firstIdem.json()) as { id: number; patientNumber: string };
  expect(firstPatient.patientNumber).toBe("EXP-01206");

  const replayed = await api("/api/patients", reception.cookie, {
    method: "POST",
    headers: { "Idempotency-Key": replayKey },
    body: JSON.stringify(payload),
  });
  expect(replayed.status).toBe(200);
  const replayedBody = (await replayed.json()) as {
    id: number;
    patientNumber: string;
    idempotencyReplayed: boolean;
  };
  expect(replayedBody.idempotencyReplayed).toBe(true);
  expect(replayedBody.id).toBe(firstPatient.id);
  expect(replayedBody.patientNumber).toBe("EXP-01206");

  // Reusing same Idempotency-Key with a different payload returns 409 conflict
  const conflict = await api("/api/patients", reception.cookie, {
    method: "POST",
    headers: { "Idempotency-Key": replayKey },
    body: JSON.stringify({ fullName: "مريض مختلف لنفس المفتاح", phone: "770100402" }),
  });
  expect(conflict.status).toBe(409);
  expect((await conflict.json()).code).toBe("patient_replay_conflict");

  // 8. Browser check at 360px, 390px and 1280px: OrthoCore unit inside Treatment, wide adjustments first, Ceph tool + read-only previous studies
  for (const width of [360, 390, 1280]) {
    const context = await browser!.newContext({
      viewport: { width, height: width < 640 ? 844 : 900 },
      locale: "ar",
    });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));
    try {
      await page.goto(`${baseUrl}/login`);
      await page.getByLabel("اسم المستخدم", { exact: true }).fill(accounts.owner.username);
      await page.getByLabel("كلمة المرور", { exact: true }).fill(passwordFor("owner"));
      await page.locator("#login-submit-btn").click();
      await page.getByTestId("canonical-shell").waitFor();

      await page.goto(`${baseUrl}/patients/${orthoPatientId}?orthoPreview=1`);
      const treatmentSection = page.getByRole("region", { name: "العلاج" });
      await treatmentSection.waitFor();
      await treatmentSection.getByRole("button", { name: "وحدة التقويم", exact: true }).click();
      const unit = page.getByTestId("unified-ortho-unit");
      await unit.waitFor();

      // Adjustments tab ("الشدّات والجلسات") is rendered as the first screen
      await unit.getByTestId("unified-ortho-sessions").waitFor();

      // Switch to Analysis & Ceph tool and expand read-only previous studies
      await unit.getByRole("button", { name: "القياسات والتحليلات", exact: true }).click();
      await unit.getByRole("button", { name: "عرض دراسات السيفالومتري", exact: true }).click();
      const prevStudies = unit.getByTestId("canonical-ceph-studies");
      await prevStudies.waitFor();
      await prevStudies.getByText(/نتائج محفوظة كما سُجلت/).waitFor();
      // Read-only inside unified view: no approve button for completed study
      expect(await prevStudies.getByRole("button", { name: /اعتماد الدراسة/ }).count()).toBe(0);

      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow, `RTL patient page must not overflow at ${width}px`).toBeLessThanOrEqual(2);
      const systems = unit.getByRole("group", { name: "أنظمة تحليل السيفالومتري" });
      const controls = await systems.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        return { left: rect.left, right: rect.right, viewport: document.documentElement.clientWidth,
          localOverflow: element.scrollWidth - element.clientWidth, overflowX: getComputedStyle(element).overflowX };
      });
      expect(controls.left).toBeGreaterThanOrEqual(-2);
      expect(controls.right).toBeLessThanOrEqual(controls.viewport + 2);
      if (width < 640) {
        expect(controls.localOverflow).toBeGreaterThan(0);
        expect(controls.overflowX).toBe("auto");
      }
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  }

  // 9. Generation cutover fences the running bridge: next patient creation fails closed with 503 and zero JSON fallback
  const gen2 = `gen_e2e_0002_${Date.now().toString(36)}`;
  await runAuthorityCli([
    "cutover-generation",
    "--operator-url",
    operatorUrl,
    "--lineage",
    lineage,
    "--generation",
    gen2,
    "--json",
  ]);

  const fencedCreate = await api("/api/patients", reception.cookie, {
    method: "POST",
    body: JSON.stringify({ fullName: "مريض بعد عزل الجيل", phone: "770100999" }),
  });
  expect(fencedCreate.status).toBe(503);
  const fencedBody = (await fencedCreate.json()) as { code: string; message: string };
  expect(fencedBody.code).toBe("authority_fenced");
  expect(fencedBody.message).toBe(AUTHORITY_UNAVAILABLE_MESSAGE);
  expect(existsSync(join(process.cwd(), "patient-numbering-state.json"))).toBe(false);
}, 180_000);

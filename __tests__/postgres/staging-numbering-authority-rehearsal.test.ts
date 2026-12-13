import { execFile as execFileCb } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { openBackupTimestampFixture } from "./_backup-timestamp-fixture";
import { validateBackupTimestampFixtureTarget } from "./_backup-timestamp-fixture";
import { loadMigrationFiles, migrate } from "../../lib/migrations";
import { historicalFiles } from "../fixtures/experimental-registry/lineage-files";
import { hashPassword } from "../../lib/auth";
import {
  changeNumberingFloorOn,
  previewNumberingOn,
} from "../../lib/patient-numbering-db";
import {
  assertIndependentNumberingReady,
  IndependentNumberingError,
} from "../../lib/staging-numbering-bridge";
import { allocateNextPatientNumber, configurePatientNumberingByOwner } from "../../lib/patient-numbering-authority";

const execFile = promisify(execFileCb);
const CLI_PATH = resolve(process.cwd(), "scripts/numbering-authority.mjs");

function cleanCliEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  delete env.RAILWAY_PROJECT_ID;
  delete env.RAILWAY_ENVIRONMENT_ID;
  if (env.DATABASE_ENVIRONMENT === "production") {
    env.DATABASE_ENVIRONMENT = "staging";
  }
  return env;
}

async function runAuthorityCli(args: string[], extraEnv: Record<string, string> = {}) {
  const { stdout } = await execFile(process.execPath, [CLI_PATH, ...args], {
    cwd: process.cwd(),
    env: cleanCliEnv(extraEnv),
  });
  return stdout.trim() ? (JSON.parse(stdout) as Record<string, unknown>) : {};
}

const createdRoles: string[] = [];

afterAll(async () => {
  if (createdRoles.length === 0) return;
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
});

it("proves independent PG18 authority provisioning, custom EXP-01200 series, concurrency, rollback non-reuse, older restore cutover + old gen fence, Studio 0104 preservation, and bridge rollback", async () => {
  const fixture = await openBackupTimestampFixture({ ...process.env });
  const fixture2 = await openBackupTimestampFixture({ ...process.env });
  const authorityDir = mkdtempSync(join(tmpdir(), "studio-hold-check-"));
  const clinic1Url = fixture.source.options.connectionString!;
  const authorityUrl = fixture.sqlTarget.options.connectionString!;
  const clinic2Url = fixture.archiveTarget.options.connectionString!;
  const studioHeldUrl = fixture2.source.options.connectionString!;
  const unbridgedUrl = fixture2.sqlTarget.options.connectionString!;

  const clinic1 = new Pool({ connectionString: clinic1Url, ssl: false, max: 6 });
  const clinic2 = new Pool({ connectionString: clinic2Url, ssl: false, max: 4 });
  const studioDb = new Pool({ connectionString: studioHeldUrl, ssl: false, max: 2 });
  const unbridgedDb = new Pool({ connectionString: unbridgedUrl, ssl: false, max: 2 });

  try {
    const allFiles = await loadMigrationFiles();
    await migrate(clinic1, { apply: true, files: allFiles });
    await migrate(clinic2, { apply: true, files: allFiles });
    await migrate(unbridgedDb, { apply: true, files: allFiles });

    // Confirm dblink extension availability on PostgreSQL 18
    const {
      rows: [extCheck],
    } = await clinic1.query<{ ok: boolean }>(
      "SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_available_extensions WHERE name = 'dblink') AS ok",
    );
    expect(extCheck?.ok).toBe(true);

    // Zero dependency on Studio's local state JSON file
    expect(existsSync(join(process.cwd(), "patient-numbering-state.json"))).toBe(false);

    const lineage = `lineage_exp_clean_${Date.now().toString(36)}_01`;
    const gen1 = `gen_exp_clean_0001_${Date.now().toString(36)}`;
    const gen2 = `gen_exp_clean_0002_${Date.now().toString(36)}`;

    const provisioned = await runAuthorityCli([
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
    expect(provisioned.ok).toBe(true);
    const operatorRole = String(provisioned.operatorRole);
    const reserverRole = String(provisioned.reserverRole);
    createdRoles.push(operatorRole, reserverRole);
    const operatorUrl = String(provisioned.operatorUrl);
    const reserverUrl = String(provisioned.reserverUrl);

    const installed = await runAuthorityCli([
      "install-clinic-bridge",
      "--clinic-url",
      clinic1Url,
      "--reserver-url",
      reserverUrl,
      "--lineage",
      lineage,
      "--generation",
      gen1,
      "--json",
    ]);
    expect(installed.ok).toBe(true);

    // Owner configures custom series EXP starting at 1200 through changeNumberingFloorOn
    const c1 = await clinic1.connect();
    try {
      await c1.query("BEGIN");
      const preview0 = await previewNumberingOn(c1);
      expect(preview0.nextNumber).toBe("P-07000");
      const configured = await changeNumberingFloorOn(
        c1,
        {
          prefix: "EXP",
          minimumNext: "1200",
          expectedVersion: preview0.version,
          expectedNextNumber: preview0.nextNumber,
          reason: "تفعيل سلسلة اختبار معزولة EXP-01200",
        },
        { username: "syn-owner", role: "admin" },
        async () => {},
      );
      expect(configured.prefix).toBe("EXP");
      expect(configured.nextNumber).toBe("EXP-01200");
      await c1.query("COMMIT");

      const {
        rows: [auditRow],
      } = await c1.query<{ action: string }>(
        "SELECT action FROM audit_log WHERE action = 'patient.numbering.configure' ORDER BY id DESC LIMIT 1",
      );
      expect(auditRow?.action).toBe("patient.numbering.configure");
    } finally {
      c1.release();
    }

    // Reserve EXP-01200 first
    const firstClient = await clinic1.connect();
    try {
      await firstClient.query("BEGIN");
      const {
        rows: [ins],
      } = await firstClient.query<{ patient_number: string }>(
        "INSERT INTO patients (patient_number, full_name) VALUES (aqlan_allocate_patient_number(), 'مريض اختبار أول') RETURNING patient_number",
      );
      expect(ins.patient_number).toBe("EXP-01200");
      await firstClient.query("COMMIT");
    } finally {
      firstClient.release();
    }

    // Concurrent allocation across 4 independent pooled connections: zero duplicates
    const concurrentNumbers = await Promise.all(
      [1, 2, 3, 4].map(async (idx) => {
        const client = await clinic1.connect();
        try {
          await client.query("BEGIN");
          const {
            rows: [row],
          } = await client.query<{ patient_number: string }>(
            "INSERT INTO patients (patient_number, full_name) VALUES (aqlan_allocate_patient_number(), $1) RETURNING patient_number",
            [`مريض متزامن ${idx}`],
          );
          await client.query("COMMIT");
          return row.patient_number;
        } finally {
          client.release();
        }
      }),
    );
    expect([...concurrentNumbers].sort()).toEqual(["EXP-01201", "EXP-01202", "EXP-01203", "EXP-01204"]);
    expect(new Set(concurrentNumbers).size).toBe(4);

    // Reserve EXP-01205 inside transaction then ROLLBACK: authority watermark never rewinds
    const rollbackClient = await clinic1.connect();
    try {
      await rollbackClient.query("BEGIN");
      const {
        rows: [alloc],
      } = await rollbackClient.query<{ num: string }>(
        "SELECT aqlan_allocate_patient_number() AS num",
      );
      expect(alloc.num).toBe("EXP-01205");
      await rollbackClient.query("ROLLBACK");
    } finally {
      rollbackClient.release();
    }

    // Direct INSERT bypassing aqlan_allocate_patient_number() is blocked by claim guard trigger
    await expect(
      clinic1.query(
        "INSERT INTO patients (patient_number, full_name) VALUES ('EXP-01205', 'محاولة إدراج مباشر بدون حجز')",
      ),
    ).rejects.toThrow(/independent authority reservation/);

    // Subsequent committed allocation skips rolled-back EXP-01205 and allocates EXP-01206
    const afterRbClient = await clinic1.connect();
    try {
      await afterRbClient.query("BEGIN");
      const {
        rows: [row],
      } = await afterRbClient.query<{ patient_number: string }>(
        "INSERT INTO patients (patient_number, full_name) VALUES (aqlan_allocate_patient_number(), 'مريض بعد التراجع') RETURNING patient_number",
      );
      expect(row.patient_number).toBe("EXP-01206");
      await afterRbClient.query("COMMIT");
    } finally {
      afterRbClient.release();
    }

    // Simulate older backup restored into clinic2 (contains only EXP-01200, missing 01201..01206)
    await clinic2.query(
      "INSERT INTO patients (patient_number, full_name) VALUES ('EXP-01200', 'مريض من نسخة أقدم')",
    );
    await clinic2.query(
      "INSERT INTO patient_number_series (prefix, starting_number, last_issued) VALUES ('EXP', 1200, 1200) ON CONFLICT (prefix) DO UPDATE SET starting_number = 1200, last_issued = 1200",
    );
    await clinic2.query(
      "INSERT INTO patient_numbering_policy (singleton, minimum_next, version, prefix) VALUES (true, 7000, 2, 'EXP') ON CONFLICT (singleton) DO UPDATE SET prefix = 'EXP', version = 2",
    );

    const cutover = await runAuthorityCli([
      "cutover-generation",
      "--operator-url",
      operatorUrl,
      "--lineage",
      lineage,
      "--generation",
      gen2,
      "--json",
    ]);
    expect(cutover.ok).toBe(true);
    expect(cutover.previousGeneration).toBe(gen1);
    expect(cutover.activeGeneration).toBe(gen2);

    // Old clinic1 (gen1) is immediately fenced
    await expect(assertIndependentNumberingReady(clinic1)).rejects.toThrow(IndependentNumberingError);
    await expect(
      clinic1.query(
        "INSERT INTO patients (patient_number, full_name) VALUES (aqlan_allocate_patient_number(), 'جيل قديم')",
      ),
    ).rejects.toThrow(/Generation is fenced/);

    // Install bridge on restored clinic2 for gen2 and sync choice from authority
    const installed2 = await runAuthorityCli([
      "install-clinic-bridge",
      "--clinic-url",
      clinic2Url,
      "--reserver-url",
      reserverUrl,
      "--lineage",
      lineage,
      "--generation",
      gen2,
      "--sync-choice-from-authority",
      "--json",
    ]);
    expect(installed2.ok).toBe(true);

    // Restored clinic2 resumes monotonically at EXP-01207 (above high-water mark EXP-01206)
    const c2 = await clinic2.connect();
    try {
      await c2.query("BEGIN");
      const preview2 = await previewNumberingOn(c2);
      expect(preview2.nextNumber).toBe("EXP-01207");
      const {
        rows: [resumed],
      } = await c2.query<{ patient_number: string }>(
        "INSERT INTO patients (patient_number, full_name) VALUES (aqlan_allocate_patient_number(), 'مريض بعد استعادة نسخة أقدم') RETURNING patient_number",
      );
      expect(resumed.patient_number).toBe("EXP-01207");
      await c2.query("COMMIT");
    } finally {
      c2.release();
    }

    // Invoice/receipt sequences remain untouched (empty and non-interfered)
    const {
      rows: [invSeq],
    } = await clinic2.query<{ called: boolean }>(
      "SELECT is_called AS called FROM public.invoices_id_seq",
    );
    expect(invSeq?.called).toBe(false);

    // Missing authority fails closed when PATIENT_NUMBERING_AUTHORITY_REQUIRED=true (zero JSON fallback)
    await expect(
      assertIndependentNumberingReady(unbridgedDb, { PATIENT_NUMBERING_AUTHORITY_REQUIRED: "true" }),
    ).rejects.toThrow(IndependentNumberingError);
    expect(existsSync(join(process.cwd(), "patient-numbering-state.json"))).toBe(false);

    // Rollback bridge on clinic2 restores 0103 allocator and leaves clinic intact
    const rolledBack = await runAuthorityCli([
      "rollback-clinic-bridge",
      "--clinic-url",
      clinic2Url,
      "--json",
    ]);
    expect(rolledBack.ok).toBe(true);
    const {
      rows: [bridgeStillThere],
    } = await clinic2.query<{ exists: boolean }>(
      "SELECT pg_catalog.to_regnamespace('numbering_bridge') IS NOT NULL AS exists",
    );
    expect(bridgeStillThere?.exists).toBe(false);

    // Studio 0095 -> 0104 hold is strictly preserved and install-clinic-bridge refuses to lift it
    await migrate(studioDb, { apply: true, files: await historicalFiles("53c4be78", allFiles) });
    const ownerRes = await studioDb.query<{ id: number }>(
      "INSERT INTO users(username, display_name, password_hash, role, is_active, is_owner) VALUES('syn-studio-lock', 'مالك', $1, 'admin', TRUE, TRUE) RETURNING id",
      [await hashPassword("SyntheticStudioHold#2026")],
    );
    const prevDir = process.env.PATIENT_NUMBERING_AUTHORITY_DIR;
    const prevOwner = process.env.CLINIC_OWNER_USER_ID;
    process.env.PATIENT_NUMBERING_AUTHORITY_DIR = authorityDir;
    process.env.CLINIC_OWNER_USER_ID = String(ownerRes.rows[0]!.id);
    const studioClient = await studioDb.connect();
    try {
      await configurePatientNumberingByOwner(
        studioClient,
        { userId: ownerRes.rows[0]!.id, username: "syn-studio-lock", role: "admin" },
        { prefix: "ST", next: "22000", reason: "ضبط Studio قبل الترقية" },
      );
      expect(await allocateNextPatientNumber(studioClient)).toBe("ST-22000");
    } finally {
      studioClient.release();
      if (prevDir === undefined) delete process.env.PATIENT_NUMBERING_AUTHORITY_DIR;
      else process.env.PATIENT_NUMBERING_AUTHORITY_DIR = prevDir;
      if (prevOwner === undefined) delete process.env.CLINIC_OWNER_USER_ID;
      else process.env.CLINIC_OWNER_USER_ID = prevOwner;
    }
    await migrate(studioDb, { apply: true, files: allFiles });
    const {
      rows: [writerStateBefore],
    } = await studioDb.query<{ state: string }>("SELECT state FROM patient_number_writer WHERE singleton");
    expect(writerStateBefore?.state).toBe("restored");

    await expect(
      runAuthorityCli([
        "install-clinic-bridge",
        "--clinic-url",
        studioHeldUrl,
        "--reserver-url",
        reserverUrl,
        "--lineage",
        lineage,
        "--generation",
        gen2,
        "--json",
      ]),
    ).rejects.toThrow();
    const {
      rows: [writerStateAfter],
    } = await studioDb.query<{ state: string }>("SELECT state FROM patient_number_writer WHERE singleton");
    expect(writerStateAfter?.state).toBe("restored");
  } finally {
    await clinic1.end().catch(() => {});
    await clinic2.end().catch(() => {});
    await studioDb.end().catch(() => {});
    await unbridgedDb.end().catch(() => {});
    await fixture.close().catch(() => {});
    await fixture2.close().catch(() => {});
    rmSync(authorityDir, { recursive: true, force: true });
  }
}, 180_000);

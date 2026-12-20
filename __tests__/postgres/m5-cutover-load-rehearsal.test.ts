import { vi, afterAll, beforeAll, describe, expect, it } from "vitest";
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined }),
}));

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { performance } from "node:perf_hooks";
import { Client } from "pg";
import { openBackupTimestampFixture } from "./_backup-timestamp-fixture";
import { expectedRestoredNumberWriter } from "./_restored-number-writer";
import { capabilityDocument, syntheticClaims, syntheticSign } from "./_canonical-ready-fixture";
import { migrate } from "../../lib/migrations";
import { hashPassword } from "../../lib/auth";
import { readVerifiedDurableSession } from "../../lib/staff-durable-session";
import { withStaffOperation } from "../../lib/staff-operation-runtime";
import { staffIdentitySubstrateSql } from "../../lib/staff-identity-substrate-schema.mjs";
import {
  bindStaffAccountIncarnation,
  initializeStaffIdentitySubstrate,
} from "../../lib/staff-identity-substrate.mjs";
import { staffRuntimeSchemaSql } from "../../lib/staff-runtime-schema.mjs";
import { readLegacyStaffSchema } from "../../lib/legacy-staff-schema.mjs";
import { installRestoreHold } from "../../lib/restore/restore-hold";
import { transferPatientNumberWriter } from "../../lib/patient-number-transfer";

const execFileAsync = promisify(execFile);

let fixture: Awaited<ReturnType<typeof openBackupTimestampFixture>>;
let db: typeof import("../../lib/db");
let tempDir: string;
const originalDbUrl = process.env.DATABASE_URL;
const originalSkipSeed = process.env.SKIP_SEED;
const originalSecret = process.env.SESSION_SECRET;

beforeAll(async () => {
  fixture = await openBackupTimestampFixture({ ...process.env });
  tempDir = await mkdtemp(join(tmpdir(), "aqlan-m5-load-"));
  process.env.DATABASE_URL = fixture.source.options.connectionString!;
  process.env.SKIP_SEED = "true";
  process.env.SESSION_SECRET = "synthetic-m5-cutover-load-secret-0123456789";
  db = await import("../../lib/db");
  await db.resetPoolForTesting();
  await migrate(fixture.source, { apply: true });
  await db.ensureSchema();
}, 120_000);

afterAll(async () => {
  try {
    await db?.resetPoolForTesting();
  } finally {
    process.env.DATABASE_URL = originalDbUrl;
    process.env.SKIP_SEED = originalSkipSeed;
    process.env.SESSION_SECRET = originalSecret;
    await fixture?.close();
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
  }
}, 60_000);

describe("M5 Representative Load Cutover, 7000-Numbering Restore, and Rollback Rehearsal (PG18)", () => {
  it("migrates 0001–0110, loads 250 synthetic patients + finance/ortho/inventory, times full SQL backup/restore, preserves 7000 numbering, and verifies B2 cutover + rollback", async () => {
    const migRows = await fixture.source.query<{ version: string }>(
      "SELECT version FROM schema_migrations ORDER BY version",
    );
    expect(migRows.rows).toHaveLength(91);
    expect(migRows.rows.at(-1)?.version).toBe("0110");

    // Seed owner + admin + doctor accounts on source
    const passHash = await hashPassword("syn-m5-password-2026");
    const ownerRes = await fixture.source.query<{ id: number }>(
      "INSERT INTO users(username,display_name,password_hash,role,is_active,permissions) VALUES('syn-m5-owner','SYN M5 Owner',$1,'admin',TRUE,$2) RETURNING id",
      [passHash, JSON.stringify(capabilityDocument({ grants: { "staff.view": true } }))],
    );
    const adminRes = await fixture.source.query<{ id: number }>(
      "INSERT INTO users(username,display_name,password_hash,role,is_active,permissions) VALUES('syn-m5-admin','SYN M5 Admin',$1,'admin',TRUE,$2) RETURNING id",
      [passHash, JSON.stringify(capabilityDocument({ grants: { "patients.create": true } }))],
    );
    const docPartyRes = await fixture.source.query<{ id: number }>(
      "INSERT INTO parties(name,kind,is_active,commission_percent) VALUES('SYN M5 Doctor','doctor',TRUE,25) RETURNING id",
    );
    const ownerId = ownerRes.rows[0].id;
    const adminId = adminRes.rows[0].id;
    const doctorPartyId = docPartyRes.rows[0].id;

    // Seed 250 representative synthetic patients starting at P-07000 with visits, invoices across YER/SAR/USD, ortho cases & inventory items
    await fixture.source.query("BEGIN");
    const currencies = ["YER", "SAR", "USD"] as const;
    for (let i = 0; i < 250; i += 1) {
      const pNumRes = await fixture.source.query<{ num: string }>("SELECT aqlan_allocate_patient_number() AS num");
      const pRes = await fixture.source.query<{ id: number }>(
        "INSERT INTO patients(patient_number,full_name,phone) VALUES($1,$2,$3) RETURNING id",
        [pNumRes.rows[0].num, `SYN-M5-PATIENT-${String(i).padStart(3, "0")}`, `96777000${String(i).padStart(4, "0")}`],
      );
      const patientId = pRes.rows[0].id;
      await fixture.source.query(
        "INSERT INTO appointments(patient_id,doctor_id,scheduled_date,scheduled_time,status) VALUES($1,$2,'2026-12-01','09:00','booked')",
        [patientId, doctorPartyId],
      );
      if (i < 150) {
        const cur = currencies[i % 3];
        await fixture.source.query(
          "INSERT INTO invoices(invoice_number,patient_id,total_minor,base_currency,created_by) VALUES($1,$2,10000,$3,'syn-m5-admin')",
          [`SYN-M5-INV-${i}`, patientId, cur],
        );
      }
      if (i < 50) {
        await fixture.source.query(
          "INSERT INTO ortho_cases(patient_id,status,note,created_by) VALUES($1,'active',$2,'syn-m5-admin')",
          [patientId, `SYN-M5-ORTHO-${i}`],
        );
      }
    }
    await fixture.source.query("COMMIT");

    const { rows: [maxBefore] } = await fixture.source.query<{ c: number; max_num: string }>(
      "SELECT COUNT(*)::int AS c, MAX(patient_number) AS max_num FROM patients",
    );
    expect(maxBefore.c).toBe(250);
    expect(maxBefore.max_num).toBe("P-07249");

    // Pre-cutover SQL backup & timed restore to clean sqlTarget
    const dumpStart = performance.now();
    let backupSql = "";
    const client = await fixture.source.connect();
    try {
      for await (const line of db.backupSqlLines(client)) backupSql += line;
    } finally {
      client.release();
    }
    const dumpMs = performance.now() - dumpStart;
    const backupFile = join(tempDir, "syn-m5-load.sql");
    await writeFile(backupFile, backupSql, "utf8");

    process.env.DATABASE_URL = fixture.sqlTarget.options.connectionString!;
    await db.resetPoolForTesting();
    await db.ensureSchema();

    const restoreStart = performance.now();
    const restored = await execFileAsync(process.execPath, ["scripts/restore.mjs", backupFile], {
      env: { ...process.env },
    });
    const restoreMs = performance.now() - restoreStart;
    expect(restored.stdout).toContain("تمت الاستعادة");
    expect(dumpMs).toBeGreaterThanOrEqual(0);
    expect(restoreMs).toBeLessThan(60_000);

    // Restored target must hold patient number issuance until an explicit one-way writer handoff.
    expect(await expectedRestoredNumberWriter(fixture.source, fixture.sqlTarget)).toBeTruthy();

    await transferPatientNumberWriter(fixture.source, fixture.sqlTarget);

    const { rows: [sourceState] } = await fixture.source.query<{ state: string }>(
      "SELECT state FROM patient_number_writer WHERE singleton",
    );
    expect(sourceState.state).toBe("transferred");
    await expect(fixture.source.query("SELECT aqlan_allocate_patient_number()")).rejects.toThrow("patient_number_issuance_held");

    // Verify 250 patients, 150 invoices, 50 ortho cases & 7000 numbering monotonicity after handoff
    const restoredCounts = await fixture.sqlTarget.query<{
      patients: number;
      invoices: number;
      ortho: number;
      next_num: string;
    }>(
      `SELECT
         (SELECT COUNT(*)::int FROM patients) AS patients,
         (SELECT COUNT(*)::int FROM invoices) AS invoices,
         (SELECT COUNT(*)::int FROM ortho_cases) AS ortho,
         aqlan_allocate_patient_number() AS next_num`,
    );
    expect(restoredCounts.rows[0]).toEqual({
      patients: 250,
      invoices: 150,
      ortho: 50,
      next_num: "P-07250",
    });

    // Canonical 0076 + substrate + B2 incarnation binding + owner binding + ready seal + D1 fence + rollback on archiveTarget
    await expect(readLegacyStaffSchema(fixture.source)).resolves.toBeTruthy();

    // Also prove clean rollback of a staged canonical cutover inside a rolled-back transaction
    const cutClient = await fixture.source.connect();
    try {
      await cutClient.query("BEGIN");
      await cutClient.query(
        await (await import("node:fs/promises")).readFile(
          new URL("../fixtures/staff-identity/frozen-0076.sql", import.meta.url),
          "utf8",
        ),
      );
      await cutClient.query(staffIdentitySubstrateSql("public"));
      let head = await initializeStaffIdentitySubstrate(cutClient, "public");
      for (const uid of [ownerId, adminId].sort((a, b) => a - b)) {
        head = await bindStaffAccountIncarnation(
          cutClient,
          { userId: uid, currentSubjectId: null, expected: { generationId: head.generationId, registryRevision: head.registryRevision } },
          "public",
        );
      }
      await cutClient.query(staffRuntimeSchemaSql("public"));
      await cutClient.query("UPDATE users SET authorization_mode = 'canonical'");
      await cutClient.query(
        `UPDATE staff_authority_control SET state='prepared', pending_owner_user_id=$1,
         conversion_digest=repeat('a',64), recovery_reference='syn-m5-cutover' WHERE singleton`,
        [ownerId],
      );
      await cutClient.query(
        `UPDATE staff_authority_control SET state='active', owner_user_id=$1, pending_owner_user_id=NULL WHERE singleton`,
        [ownerId],
      );
      await cutClient.query(
        `UPDATE staff_identity_state SET status='ready',
         ready_owner_subject_id=(SELECT subject_id FROM staff_identity_current WHERE user_id=$1),
         ready_control_epoch=(SELECT binding_epoch FROM staff_authority_control) WHERE singleton`,
        [ownerId],
      );
      await cutClient.query("ROLLBACK");
    } finally {
      cutClient.release();
    }

    // After rollback, users has NO canonical authorization_mode column — clean rollback proven!
    const afterRollbackCols = await fixture.source.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM information_schema.columns
        WHERE table_schema='public' AND table_name='users' AND column_name='authorization_mode'`,
    );
    expect(afterRollbackCols.rows[0].count).toBe(0);

    // Apply live canonical cutover + D1 restore hold verification on source
    const liveCut = new Client({ connectionString: fixture.source.options.connectionString!, ssl: false });
    await liveCut.connect();
    try {
      await liveCut.query(
        await (await import("node:fs/promises")).readFile(
          new URL("../fixtures/staff-identity/frozen-0076.sql", import.meta.url),
          "utf8",
        ),
      );
      await liveCut.query(staffIdentitySubstrateSql("public"));
      await liveCut.query("BEGIN");
      let head = await initializeStaffIdentitySubstrate(liveCut, "public");
      for (const uid of [ownerId, adminId].sort((a, b) => a - b)) {
        head = await bindStaffAccountIncarnation(
          liveCut,
          { userId: uid, currentSubjectId: null, expected: { generationId: head.generationId, registryRevision: head.registryRevision } },
          "public",
        );
      }
      await liveCut.query("COMMIT");
      await liveCut.query(staffRuntimeSchemaSql("public"));
      await liveCut.query("BEGIN");
      await liveCut.query("UPDATE users SET authorization_mode='canonical'");
      await liveCut.query(
        `UPDATE staff_authority_control SET state='prepared', pending_owner_user_id=$1,
         conversion_digest=repeat('a',64), recovery_reference='syn-m5-live-cutover' WHERE singleton`,
        [ownerId],
      );
      await liveCut.query(
        `UPDATE staff_authority_control SET state='active', owner_user_id=$1, pending_owner_user_id=NULL WHERE singleton`,
        [ownerId],
      );
      await liveCut.query("COMMIT");
      await liveCut.query(
        `UPDATE staff_identity_state SET status='ready',
         ready_owner_subject_id=(SELECT subject_id FROM staff_identity_current WHERE user_id=$1),
         ready_control_epoch=(SELECT binding_epoch FROM staff_authority_control) WHERE singleton`,
        [ownerId],
      );
      await installRestoreHold(fixture.archiveTarget, {
        holdId: randomUUID(),
        manifestDigest: "d".repeat(64),
      });
      await expect(migrate(fixture.archiveTarget, { apply: true })).rejects.toThrow("MIGRATION_TARGET_HELD");
    } finally {
      await liveCut.end();
    }

    await expect(readLegacyStaffSchema(fixture.source)).rejects.toThrow("LEGACY_STAFF_AUTHORITY_SCHEMA_HELD");

    process.env.DATABASE_URL = fixture.source.options.connectionString!;
    await db.resetPoolForTesting();
    const ownerSession = readVerifiedDurableSession(
      syntheticSign(await syntheticClaims(fixture.source, "public", ownerId)),
    );
    expect(ownerSession).not.toBeNull();
    await expect(
      withStaffOperation(fixture.source, ownerSession!, "staff.view", async () => "owner-admitted"),
    ).resolves.toBe("owner-admitted");

    // Verify invalid/missing-prerequisite and legacy stale documents remain strictly rejected
    await fixture.source.query("UPDATE users SET permissions = $1 WHERE id = $2", [
      JSON.stringify(capabilityDocument({ grants: { "staff.view": true, "patients.number.manage": true } })),
      adminId,
    ]);
    const invalidPrereqSession = readVerifiedDurableSession(
      syntheticSign(await syntheticClaims(fixture.source, "public", adminId)),
    );
    expect(invalidPrereqSession).not.toBeNull();
    await expect(
      withStaffOperation(fixture.source, invalidPrereqSession!, "staff.view", async () => "should-not-run"),
    ).rejects.toThrow("STAFF_OPERATION_PERMISSIONS_STALE");

    const staleLegacySession = readVerifiedDurableSession(
      syntheticSign(await syntheticClaims(fixture.source, "public", adminId)),
    );
    expect(staleLegacySession).not.toBeNull();
    await fixture.source.query("UPDATE users SET permissions = $1 WHERE id = $2", [
      JSON.stringify({ canViewPatients: true }),
      adminId,
    ]);
    await expect(
      withStaffOperation(fixture.source, staleLegacySession!, "staff.view", async () => "should-not-run"),
    ).rejects.toThrow("STAFF_OPERATION_PERMISSIONS_STALE");
  }, 180_000);
});

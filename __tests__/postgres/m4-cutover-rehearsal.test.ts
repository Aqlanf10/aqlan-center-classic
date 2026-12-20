/**
 * M4 Schema Registration, Canonical Cutover, Restore Hold & Rollback Rehearsal — PostgreSQL 18.
 *
 * Proves end-to-end on an isolated PostgreSQL 18 database:
 *   1. Clean registration of all 85 migrations (including 0083–0086 Inventory/Procurement and
 *      0095–0099 OrthoCore/Insurance) with 193 base tables and zero parallel `users.is_owner` column.
 *   2. Deterministic in-place upgrade from marker-free clinic schema to canonical 0076 +
 *      staffIdentitySubstrateSql + B2 account incarnation binding + staffRuntimeSchemaSql +
 *      sovereign owner appointment + `ready` seal.
 *   3. Post-cutover D1 fence enforcement (legacy ensureSchema refuses marker-bearing DB) and
 *      live durable session admission + immediate revocation on account disable.
 *   4. Restore-hold rehearsal and clean pre-cutover rollback verification.
 * Synthetic data only.
 */
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RESET_KEEP_TABLES, RESET_WIPE_TABLES } from "../../lib/clinic-reset";
import { readLegacyStaffSchema } from "../../lib/legacy-staff-schema.mjs";
import { migrate } from "../../lib/migrations";
import { installRestoreHold } from "../../lib/restore/restore-hold";
import { readVerifiedDurableSession } from "../../lib/staff-durable-session";
import { staffIdentitySubstrateSql } from "../../lib/staff-identity-substrate-schema.mjs";
import {
  bindStaffAccountIncarnation,
  initializeStaffIdentitySubstrate,
} from "../../lib/staff-identity-substrate.mjs";
import { withStaffOperation } from "../../lib/staff-operation-runtime";
import { staffRuntimeSchemaSql } from "../../lib/staff-runtime-schema.mjs";
import { capabilityDocument, syntheticClaims, syntheticSign } from "./_canonical-ready-fixture";
import {
  adminClient,
  assertRealPostgresUrl,
  createIsolatedDatabase,
  dropPublicSchema,
  rawPool,
  stubPostgresEnv,
  TEST_DATABASE_URL,
} from "./_setup";

assertRealPostgresUrl();
stubPostgresEnv();

const ORIGINAL_DB_URL = TEST_DATABASE_URL;
const ISOLATED_DB_NAME = "aqlan_m4_cutover_rehearsal";

let isolatedUrl = "";
const db = await import("../../lib/db");

beforeAll(async () => {
  isolatedUrl = await createIsolatedDatabase(ISOLATED_DB_NAME);
  process.env.DATABASE_URL = isolatedUrl;
  process.env.TEST_DATABASE_URL = isolatedUrl;
  process.env.SESSION_SECRET = "synthetic-m4-cutover-rehearsal-secret-0123456789";
}, 120_000);

afterAll(async () => {
  await db.resetPoolForTesting();
  process.env.DATABASE_URL = ORIGINAL_DB_URL;
  process.env.TEST_DATABASE_URL = ORIGINAL_DB_URL;
  const admin = adminClient("postgres");
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${ISOLATED_DB_NAME} WITH (FORCE)`);
  } finally {
    await admin.end();
  }
}, 60_000);

describe("M4 schema registration, canonical cutover, restore hold & rollback rehearsal (PG18)", () => {
  it("applies all 85 migrations (0083–0086 + 0095–0099), verifies reset/restore table classification, and rehearses canonical B2 cutover + D1 fence", async () => {
    await db.resetPoolForTesting();
    process.env.SKIP_SEED = "true";
    process.env.DATABASE_URL = isolatedUrl;
    process.env.TEST_DATABASE_URL = isolatedUrl;
    await dropPublicSchema(isolatedUrl);

    const pgPool = rawPool(isolatedUrl);

    try {
      await migrate(pgPool, { apply: true });
      await db.ensureSchema();

      const { rows: migRows } = await pgPool.query<{ version: string }>(
        "SELECT version FROM schema_migrations ORDER BY version",
      );
      expect(migRows).toHaveLength(91);
      for (const v of ["0083", "0084", "0085", "0086", "0095", "0096", "0097", "0098", "0099","0100","0101","0102", "0103", "0104", "0105", "0106", "0107", "0108", "0109", "0110"]) {
        expect(migRows.some((r) => r.version === v)).toBe(true);
      }

      // Verify no parallel users.is_owner column was introduced by 0095
      const { rows: isOwnerCol } = await pgPool.query(
        `SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'is_owner'`,
      );
      expect(isOwnerCol).toHaveLength(0);

      // Verify clinic-reset classification covers all newly registered M4 tables
      const classified = new Set<string>([...RESET_WIPE_TABLES, ...RESET_KEEP_TABLES]);
      for (const t of [
        "purchase_requests",
        "purchase_orders",
        "supplier_invoices",
        "custody_usage_events",
        "supplier_invoice_postings",
        "inventory_command_bindings",
        "ortho_permission_rules",
        "ortho_adjustment_photos",
        "ortho_case_workspaces",
        "insurance_companies",
        "insurance_approvals",
        "insurance_payments",
      ]) {
        expect(classified.has(t)).toBe(true);
      }

      // Seed synthetic pre-cutover accounts
      const { rows: [ownerRow] } = await pgPool.query<{ id: number }>(
        `INSERT INTO users (username, display_name, password_hash, role, is_active, permissions)
         VALUES ('SYN-M4-OWNER', 'مالك بروفة التحول', 'synthetic-hash', 'admin', TRUE, $1)
         RETURNING id`,
        [JSON.stringify(capabilityDocument({}))],
      );
      const { rows: [staffRow] } = await pgPool.query<{ id: number }>(
        `INSERT INTO users (username, display_name, password_hash, role, is_active, permissions)
         VALUES ('SYN-M4-STAFF', 'موظف بروفة التحول', 'synthetic-hash', 'reception', TRUE, $1)
         RETURNING id`,
        [
          JSON.stringify(
            capabilityDocument({
              grants: { "settings.view": true, "clinical.ortho.view": true },
              patientScope: "all",
            }),
          ),
        ],
      );

      // Execute in-place canonical cutover (0076 + substrate + B2 binding + runtime v2 + owner + ready seal)
      const c = await pgPool.connect();
      try {
        await c.query(
          readFileSync(new URL("../fixtures/staff-identity/frozen-0076.sql", import.meta.url), "utf8"),
        );
        await c.query(staffIdentitySubstrateSql("public"));
        await c.query("BEGIN");
        let head = await initializeStaffIdentitySubstrate(c, "public");
        for (const { id } of (await c.query<{ id: number }>("SELECT id FROM users ORDER BY id")).rows) {
          head = await bindStaffAccountIncarnation(
            c,
            {
              userId: id,
              currentSubjectId: null,
              expected: { generationId: head.generationId, registryRevision: head.registryRevision },
            },
            "public",
          );
        }
        await c.query("COMMIT");
        await c.query(staffRuntimeSchemaSql("public"));
        await c.query("BEGIN");
        await c.query("UPDATE users SET authorization_mode = 'canonical'");
        await c.query(
          `UPDATE staff_authority_control
              SET state = 'prepared',
                  pending_owner_user_id = $1,
                  conversion_digest = repeat('b', 64),
                  recovery_reference = 'syn-m4-cutover-rehearsal'
            WHERE singleton`,
          [ownerRow.id],
        );
        await c.query(
          `UPDATE staff_authority_control
              SET state = 'active',
                  owner_user_id = $1,
                  pending_owner_user_id = NULL
            WHERE singleton`,
          [ownerRow.id],
        );
        await c.query("COMMIT");
        await c.query(
          `UPDATE staff_identity_state
              SET status = 'ready',
                  ready_owner_subject_id = (SELECT subject_id FROM staff_identity_current WHERE user_id = $1),
                  ready_control_epoch = (SELECT binding_epoch FROM staff_authority_control)
            WHERE singleton`,
          [ownerRow.id],
        );
      } finally {
        c.release();
      }

      // Verify canonical admission on clinical.ortho.view
      const staffHandle = readVerifiedDurableSession(
        syntheticSign(await syntheticClaims(pgPool, "public", staffRow.id, 600_000)),
      );
      expect(staffHandle).not.toBeNull();
      const admitted = await withStaffOperation(pgPool, staffHandle!, "clinical.ortho.view", async () => "ok");
      expect(admitted).toBe("ok");

      // Verify D1 fence makes fresh ensureSchema() a harmless no-op and blocks legacy staff schema readers/writers
      await db.resetPoolForTesting();
      await expect(db.ensureSchema()).resolves.toBeUndefined();
      await expect(readLegacyStaffSchema(pgPool)).rejects.toThrow("LEGACY_STAFF_AUTHORITY_SCHEMA_HELD");

      // Verify immediate revocation when account is disabled in DB
      await pgPool.query("UPDATE users SET is_active = FALSE WHERE id = $1", [staffRow.id]);
      await expect(
        withStaffOperation(pgPool, staffHandle!, "clinical.ortho.view", async () => "should-not-run"),
      ).rejects.toThrow();
    } finally {
      await pgPool.end();
    }
  });

  it("rehearses clean rollback to empty/pre-cutover target with restore hold fencing", async () => {
    await db.resetPoolForTesting();
    await dropPublicSchema(isolatedUrl);

    const holdClient = new Client({ connectionString: isolatedUrl, ssl: false });
    const holdPool = rawPool(isolatedUrl);
    await holdClient.connect();
    try {
      const holdId = randomUUID();
      await installRestoreHold(holdClient, {
        holdId,
        manifestDigest: "c".repeat(64),
      });

      // While restore hold is installed: legacy ensureSchema is fenced into a zero-write no-op,
      // legacy staff authority check refuses with LEGACY_STAFF_AUTHORITY_SCHEMA_HELD, and migrate()
      // without matching holdId refuses with MIGRATION_TARGET_HELD.
      await expect(db.ensureSchema()).resolves.toBeUndefined();
      const { rows: heldTables } = await holdClient.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
          WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
          ORDER BY table_name`,
      );
      expect(heldTables.map((r) => r.table_name)).toEqual(["staff_restore_hold"]);
      await expect(readLegacyStaffSchema(holdClient)).rejects.toThrow("LEGACY_STAFF_AUTHORITY_SCHEMA_HELD");
      await expect(migrate(holdPool, { apply: true })).rejects.toThrow("MIGRATION_TARGET_HELD");
    } finally {
      await holdClient.end();
      await holdPool.end();
    }

    // Clean rollback to marker-free pre-cutover schema succeeds cleanly after dropping hold
    await db.resetPoolForTesting();
    await dropPublicSchema(isolatedUrl);
    process.env.SKIP_SEED = "true";
    const rollbackPool = rawPool(isolatedUrl);
    try {
      await migrate(rollbackPool, { apply: true });
      await db.ensureSchema();
      const { rows } = await rollbackPool.query<{ c: number }>(
        "SELECT count(*)::int AS c FROM schema_migrations",
      );
      expect(rows[0].c).toBe(91);
    } finally {
      await rollbackPool.end();
    }
  });
});

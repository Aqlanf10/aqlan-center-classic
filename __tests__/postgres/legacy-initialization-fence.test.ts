/**
 * D1 Legacy Initialization Fence — Real PostgreSQL 18 proof suite (P1–P7).
 * Verifies docs/security/staff-cutover/D1_LEGACY_INITIALIZATION_FENCE.md:
 *   P1: Hold first -> initializer blocks on hold PID, then observes canonical hold and writes nothing.
 *   P2: Initializer first -> restore hold blocks on initializer PID, then refuses restore_target_not_empty.
 *   P3: Two concurrent initializers serialize on MIGRATION_ADVISORY_LOCK_KEY with idempotent final state.
 *   P4: Seed fault rolls back that seed whole, frees advisory locks, and clean retry completes.
 *   P5: Backend termination (pg_terminate_backend) frees session advisory locks and retry succeeds.
 *   P6: migrate() refuses held target with MIGRATION_TARGET_HELD unless caller presents matching holdId.
 *   P7: Legacy rerun over existing data preserves exact row counts with zero leaked locks.
 * Synthetic data only.
 */
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { staffLifecycleLockKey } from "../../lib/legacy-staff-schema.mjs";
import { MIGRATION_ADVISORY_LOCK_KEY, migrate } from "../../lib/migrations";
import { installRestoreHold, RestoreHoldError } from "../../lib/restore/restore-hold";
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
const ISOLATED_DB_NAME = "aqlan_d1_fence_test";
const SYNTHETIC_MANIFEST_DIGEST = "a".repeat(64);

let isolatedUrl = "";
const db = await import("../../lib/db");

async function waitFor<T>(
  probe: () => Promise<T | null | false | undefined>,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await probe();
    if (res) return res;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error("Timed out waiting for PostgreSQL lock/activity condition");
}

async function resetTarget(): Promise<void> {
  await db.resetPoolForTesting();
  delete process.env.SKIP_SEED;
  process.env.DATABASE_URL = isolatedUrl;
  process.env.TEST_DATABASE_URL = isolatedUrl;
  await dropPublicSchema(isolatedUrl);
}

async function baseTableNames(connStr: string): Promise<string[]> {
  const c = new Client({ connectionString: connStr, ssl: false });
  await c.connect();
  try {
    const { rows } = await c.query<{ table_name: string }>(
      `SELECT table_name
         FROM information_schema.tables
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
        ORDER BY table_name`,
    );
    return rows.map((r) => r.table_name);
  } finally {
    await c.end();
  }
}

async function activeAdvisoryLockCount(connStr: string): Promise<number> {
  const c = new Client({ connectionString: connStr, ssl: false });
  await c.connect();
  try {
    const { rows } = await c.query<{ cnt: number }>(
      `SELECT count(*)::int AS cnt
         FROM pg_locks l
         JOIN pg_stat_activity a ON a.pid = l.pid
        WHERE l.locktype = 'advisory'
          AND l.granted
          AND a.datname = $1`,
      [ISOLATED_DB_NAME],
    );
    return rows[0]?.cnt ?? 0;
  } finally {
    await c.end();
  }
}

beforeAll(async () => {
  isolatedUrl = await createIsolatedDatabase(ISOLATED_DB_NAME);
  process.env.DATABASE_URL = isolatedUrl;
  process.env.TEST_DATABASE_URL = isolatedUrl;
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

describe("D1 legacy initialization fence (PostgreSQL 18 P1–P7)", () => {
  it("P1: hold first — blocks ensureSchema on hold PID, then skips all legacy DDL and seeds after hold commit", async () => {
    await resetTarget();
    const holdClient = new Client({ connectionString: isolatedUrl, ssl: false });
    const observer = new Client({ connectionString: isolatedUrl, ssl: false });
    await holdClient.connect();
    await observer.connect();
    try {
      const { rows: [hp] } = await holdClient.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      const holdPid = hp.pid;

      await holdClient.query("BEGIN");
      await holdClient.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        staffLifecycleLockKey("public"),
      ]);

      let initSettled = false;
      const initPromise = db.ensureSchema().then(() => {
        initSettled = true;
      });

      // Observe ensureSchema's backend blocked by holdPid on pg_advisory_lock_shared
      await waitFor(async () => {
        const { rows } = await observer.query<{ pid: number; blockers: number[] }>(
          `SELECT pid, pg_blocking_pids(pid) AS blockers
             FROM pg_stat_activity
            WHERE datname = $1 AND pid <> $2 AND pid <> pg_backend_pid()`,
          [ISOLATED_DB_NAME, holdPid],
        );
        return rows.some((r) => r.blockers.includes(holdPid));
      });
      expect(initSettled).toBe(false);

      // Install the restore hold relation inside the same exclusive fence transaction and COMMIT
      await holdClient.query(`
        CREATE TABLE staff_restore_hold (
          singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
          hold_id UUID NOT NULL,
          source_manifest_digest TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
          state TEXT NOT NULL DEFAULT 'held'
        )
      `);
      await holdClient.query(
        "INSERT INTO staff_restore_hold (hold_id, source_manifest_digest) VALUES ($1, $2)",
        [randomUUID(), SYNTHETIC_MANIFEST_DIGEST],
      );
      await holdClient.query("COMMIT");

      await initPromise;
      expect(await baseTableNames(isolatedUrl)).toEqual(["staff_restore_hold"]);
      expect(await activeAdvisoryLockCount(isolatedUrl)).toBe(0);
    } finally {
      await holdClient.query("ROLLBACK").catch(() => undefined);
      await holdClient.end();
      await observer.end();
    }
  }, 120_000);

  it("P2: initialization first — blocks installRestoreHold on initializer PID, then refuses restore_target_not_empty", async () => {
    await resetTarget();
    const barrierClient = new Client({ connectionString: isolatedUrl, ssl: false });
    const holdClient = new Client({ connectionString: isolatedUrl, ssl: false });
    const observer = new Client({ connectionString: isolatedUrl, ssl: false });
    await barrierClient.connect();
    await holdClient.connect();
    await observer.connect();
    try {
      const { rows: [bp] } = await barrierClient.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      const { rows: [hp] } = await holdClient.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      // Pause ensureSchema right after it acquires shared fence S by holding MIGRATION_ADVISORY_LOCK_KEY
      await barrierClient.query("SELECT pg_advisory_lock($1)", [MIGRATION_ADVISORY_LOCK_KEY]);

      const initPromise = db.ensureSchema();
      const initPid = await waitFor(async () => {
        const { rows } = await observer.query<{ pid: number; blockers: number[] }>(
          `SELECT pid, pg_blocking_pids(pid) AS blockers
             FROM pg_stat_activity
            WHERE datname = $1 AND pid NOT IN ($2, $3, pg_backend_pid())`,
          [ISOLATED_DB_NAME, bp.pid, hp.pid],
        );
        const blocked = rows.find((r) => r.blockers.includes(bp.pid));
        return blocked?.pid ?? null;
      });

      // Start installRestoreHold — its exclusive fence request must block on initPid's shared fence!
      const holdPromise = installRestoreHold(holdClient, {
        holdId: randomUUID(),
        manifestDigest: SYNTHETIC_MANIFEST_DIGEST,
      });

      await waitFor(async () => {
        const { rows } = await observer.query<{ blockers: number[] }>(
          "SELECT pg_blocking_pids($1) AS blockers",
          [hp.pid],
        );
        return rows[0]?.blockers.includes(initPid) ?? false;
      });

      // Release migration lock so ensureSchema finishes DDL & seeds
      await barrierClient.query("SELECT pg_advisory_unlock($1)", [MIGRATION_ADVISORY_LOCK_KEY]);
      await initPromise;

      await expect(holdPromise).rejects.toMatchObject({
        code: "restore_target_not_empty",
      } satisfies Partial<RestoreHoldError>);

      const tables = await baseTableNames(isolatedUrl);
      expect(tables).not.toContain("staff_restore_hold");
      expect(tables).toContain("users");
      expect(await activeAdvisoryLockCount(isolatedUrl)).toBe(0);
    } finally {
      await barrierClient.query("SELECT pg_advisory_unlock_all()").catch(() => undefined);
      await barrierClient.end();
      await holdClient.end();
      await observer.end();
    }
  }, 180_000);

  it("P3 & P7: concurrent initializers serialize on MIGRATION_ADVISORY_LOCK_KEY and legacy rerun is idempotent", async () => {
    await resetTarget();
    const secondPool = rawPool(isolatedUrl, 3);
    try {
      await Promise.all([db.ensureSchema(), migrate(secondPool, { apply: false })]);

      const c1 = (await secondPool.query<{ cnt: number }>("SELECT count(*)::int AS cnt FROM expense_categories")).rows[0].cnt;
      const l1 = (await secondPool.query<{ cnt: number }>("SELECT count(*)::int AS cnt FROM hr_leave_types")).rows[0].cnt;
      const a1 = (await secondPool.query<{ cnt: number }>("SELECT count(*)::int AS cnt FROM appointment_services")).rows[0].cnt;
      expect(c1).toBe(13);
      expect(l1).toBe(5);
      expect(a1).toBeGreaterThan(0);

      // P7: Rerun ensureSchema over populated legacy database
      await db.resetPoolForTesting();
      process.env.DATABASE_URL = isolatedUrl;
      process.env.TEST_DATABASE_URL = isolatedUrl;
      await db.ensureSchema();

      const c2 = (await secondPool.query<{ cnt: number }>("SELECT count(*)::int AS cnt FROM expense_categories")).rows[0].cnt;
      const l2 = (await secondPool.query<{ cnt: number }>("SELECT count(*)::int AS cnt FROM hr_leave_types")).rows[0].cnt;
      const a2 = (await secondPool.query<{ cnt: number }>("SELECT count(*)::int AS cnt FROM appointment_services")).rows[0].cnt;
      expect([c2, l2, a2]).toEqual([c1, l1, a1]);
      expect(await activeAdvisoryLockCount(isolatedUrl)).toBe(0);
    } finally {
      await secondPool.end();
    }
  }, 180_000);

  it("P4: multi-statement seed failure rolls back that seed whole, releases locks, and retry completes cleanly", async () => {
    await resetTarget();
    process.env.SKIP_SEED = "true";
    await db.ensureSchema();
    delete process.env.SKIP_SEED;
    await db.resetPoolForTesting();
    process.env.DATABASE_URL = isolatedUrl;
    process.env.TEST_DATABASE_URL = isolatedUrl;

    const faultClient = new Client({ connectionString: isolatedUrl, ssl: false });
    await faultClient.connect();
    try {
      // Fail on the 3rd row of expense_categories INSERT so a non-transactional seed would leave partial rows,
      // whereas runSeedTx rolls back the entire seed transaction to 0 rows.
      await faultClient.query(`
        CREATE OR REPLACE FUNCTION syn_fail_expense_cat_seed() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.key = 'internet' THEN
            RAISE EXCEPTION 'SYN_INJECTED_SEED_FAULT';
          END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER syn_fail_expense_cat_trg
          BEFORE INSERT ON expense_categories
          FOR EACH ROW EXECUTE FUNCTION syn_fail_expense_cat_seed();
      `);

      await expect(db.ensureSchema()).rejects.toThrow(/SYN_INJECTED_SEED_FAULT/);

      // Earlier committed seeds remain intact; failing seed has 0 rows; locks are 0!
      const ecCount = (await faultClient.query<{ cnt: number }>("SELECT count(*)::int AS cnt FROM expense_categories")).rows[0].cnt;
      const hrCount = (await faultClient.query<{ cnt: number }>("SELECT count(*)::int AS cnt FROM hr_leave_types")).rows[0].cnt;
      expect(ecCount).toBe(0);
      expect(hrCount).toBe(5);
      expect(await activeAdvisoryLockCount(isolatedUrl)).toBe(0);

      // Drop fault trigger and retry ensureSchema() -> succeeds completely
      await faultClient.query("DROP TRIGGER syn_fail_expense_cat_trg ON expense_categories");
      await faultClient.query("DROP FUNCTION syn_fail_expense_cat_seed()");

      await db.ensureSchema();
      const ecAfter = (await faultClient.query<{ cnt: number }>("SELECT count(*)::int AS cnt FROM expense_categories")).rows[0].cnt;
      const apptAfter = (await faultClient.query<{ cnt: number }>("SELECT count(*)::int AS cnt FROM appointment_services")).rows[0].cnt;
      expect(ecAfter).toBe(13);
      expect(apptAfter).toBeGreaterThan(0);
      expect(await activeAdvisoryLockCount(isolatedUrl)).toBe(0);
    } finally {
      await faultClient.end();
    }
  }, 180_000);

  it("P5: backend death (pg_terminate_backend) frees session locks immediately and subsequent retry succeeds", async () => {
    await resetTarget();
    const barrierClient = new Client({ connectionString: isolatedUrl, ssl: false });
    const killer = new Client({ connectionString: isolatedUrl, ssl: false });
    await barrierClient.connect();
    await killer.connect();
    try {
      const { rows: [bp] } = await barrierClient.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      const { rows: [kp] } = await killer.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      await barrierClient.query("SELECT pg_advisory_lock($1)", [MIGRATION_ADVISORY_LOCK_KEY]);

      const initPromise = db.ensureSchema();
      const initPid = await waitFor(async () => {
        const { rows } = await killer.query<{ pid: number; blockers: number[] }>(
          `SELECT pid, pg_blocking_pids(pid) AS blockers
             FROM pg_stat_activity
            WHERE datname = $1 AND pid NOT IN ($2, $3)`,
          [ISOLATED_DB_NAME, bp.pid, kp.pid],
        );
        return rows.find((r) => r.blockers.includes(bp.pid))?.pid ?? null;
      });

      await killer.query("SELECT pg_terminate_backend($1)", [initPid]);
      await expect(initPromise).rejects.toThrow();

      await barrierClient.query("SELECT pg_advisory_unlock($1)", [MIGRATION_ADVISORY_LOCK_KEY]);
      await waitFor(async () => (await activeAdvisoryLockCount(isolatedUrl)) === 0);

      // Retry after backend death succeeds cleanly
      await db.ensureSchema();
      expect((await killer.query<{ cnt: number }>("SELECT count(*)::int AS cnt FROM expense_categories")).rows[0].cnt).toBe(13);
    } finally {
      await barrierClient.query("SELECT pg_advisory_unlock_all()").catch(() => undefined);
      await barrierClient.end();
      await killer.end();
    }
  }, 180_000);

  it("P6: migrate() refuses held target with MIGRATION_TARGET_HELD unless matching holdId is presented", async () => {
    await resetTarget();
    const holdClient = new Client({ connectionString: isolatedUrl, ssl: false });
    const migPool = rawPool(isolatedUrl, 2);
    await holdClient.connect();
    try {
      const holdId = randomUUID();
      await installRestoreHold(holdClient, { holdId, manifestDigest: SYNTHETIC_MANIFEST_DIGEST });

      await expect(migrate(migPool, { apply: false })).rejects.toThrow("MIGRATION_TARGET_HELD");
      await expect(migrate(migPool, { apply: false, holdId: randomUUID() })).rejects.toThrow("MIGRATION_TARGET_HELD");

      const allowed = await migrate(migPool, { apply: false, holdId });
      expect(Array.isArray(allowed.appliedVersions)).toBe(true);
      expect(await activeAdvisoryLockCount(isolatedUrl)).toBe(0);
    } finally {
      await holdClient.end();
      await migPool.end();
    }
  }, 120_000);
});

import { afterAll, expect, it, vi } from "vitest";
import { checksumOf, loadMigrationFiles, migrate, migrationStatus } from "@/lib/migrations";

vi.stubEnv("USE_LOCAL_DB", "true");
vi.stubEnv("NODE_ENV", "test");
vi.stubEnv("RAILWAY_PROJECT_ID", "");

const { getPool, ensureSchema, schemaReadyReset, resetPoolForTesting } = await import("@/lib/db");

afterAll(resetPoolForTesting);

it("restarts with the exact historical 0095 without rewriting its ledger, but refuses catalog drift", async () => {
  const files = await loadMigrationFiles();
  const original = files.find((file) => file.version === "0095")!;
  const originalSql = original.sql.replace(
    "CREATE TABLE IF NOT EXISTS ortho_permission_rules",
    "ALTER TABLE users\n  ADD COLUMN IF NOT EXISTS is_owner BOOLEAN NOT NULL DEFAULT FALSE;\n\n"
      + "-- Ownership is attested separately; a role, account order or legacy flag is not evidence.\n\n"
      + "CREATE TABLE IF NOT EXISTS ortho_permission_rules",
  );
  const historicalChecksum = checksumOf(originalSql);
  expect(historicalChecksum).toBe("20c54b375f7e41aaf2f22a2c4038de01c70da9b597b767bfe09e2cf7c7c18667");
  const pool = getPool();
  await migrate(pool, { apply: true, files: files.map((file) => file !== original
    ? file : { ...file, sql: originalSql, checksum: historicalChecksum }) });
  const ledger = () => pool.query("SELECT * FROM schema_migrations WHERE version='0095'");
  const before = (await ledger()).rows;
  const status = await migrationStatus(pool, files);
  expect(status.consistent).toBe(true);
  expect((await migrate(pool, { apply: true, files })).alreadyUpToDate).toBe(true);
  await ensureSchema();
  expect((await ledger()).rows).toEqual(before);
  expect((await pool.query("SELECT count(*)::int AS count FROM users WHERE is_owner")).rows).toEqual([{ count: 0 }]);

  await pool.query("ALTER TABLE users ALTER COLUMN is_owner SET DEFAULT true");
  schemaReadyReset();
  await expect(ensureSchema()).rejects.toThrow("RUNTIME_MIGRATION_REGISTRY_MISMATCH: 0095");
  expect((await migrationStatus(pool, files)).checksumMismatches.map((x) => x.version)).toEqual(["0095"]);
  expect((await ledger()).rows).toEqual(before);
}, 90_000);

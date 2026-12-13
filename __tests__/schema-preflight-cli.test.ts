import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { preflightConnection, runPreflightCli, preflightErrorCode } from "../scripts/db-preflight";
import { loadMigrationFiles } from "../lib/migration-files";
import { inspectSchemaReadOnly, SchemaPreflightError } from "../lib/schema-preflight";
import type { ReadOnlyCatalogClient } from "../lib/schema-manifest";
import {
  AQLAN_CENTER_MINI_DATABASE_NAME,
  AQLAN_CENTER_MINI_RAILWAY_PROJECT_ID,
  AQLAN_TRIAL_DEFAULT_DATABASE_NAME,
} from "../lib/database-scope";

const TRIAL_PROJECT_ID = "11111111-2222-3333-4444-trial0000001";

afterEach(() => vi.restoreAllMocks());

describe("read-only preflight connection contract", () => {
  it("requires an explicit PostgreSQL database and rejects ambiguous remote targets", () => {
    for (const DATABASE_URL of ["", "broken", "https://example.com/db", "postgresql://localhost/"]) {
      expect(() => preflightConnection({ NODE_ENV: "test", DATABASE_URL })).toThrow();
    }
    expect(() => preflightConnection({ NODE_ENV: "test", DATABASE_URL: "postgresql://db.example.test/app" })).toThrow(/DATABASE_ENVIRONMENT/);
    expect(() => preflightConnection({ NODE_ENV: "test", DATABASE_URL: "postgresql://localhost/app", USE_LOCAL_DB: "true" })).toThrow();
    expect(() => preflightConnection({ NODE_ENV: "test", DATABASE_URL: "postgresql://localhost/app", DATABASE_ENVIRONMENT: "typo" })).toThrow();
  });

  it("rejects URL options that could change the intended host or read-only session", () => {
    for (const query of ["host=remote.example.test", "dbname=other", "options=-c%20default_transaction_read_only%3Doff", "ssl=false"]) {
      expect(() => preflightConnection({ NODE_ENV: "test", DATABASE_URL: `postgresql://localhost/app?${query}` })).toThrow();
    }
  });

  it("retains authoritative TLS decisions without URL overrides", () => {
    expect(() => preflightConnection({ NODE_ENV: "test",
      DATABASE_URL: `postgresql://db.example.test/${AQLAN_TRIAL_DEFAULT_DATABASE_NAME}?sslmode=disable`, DATABASE_ENVIRONMENT: "production",
    })).toThrow(expect.objectContaining({ code: "TLS_POLICY_REJECTED" }));
    const connection = preflightConnection({ NODE_ENV: "test", DATABASE_URL: "postgresql://localhost/app?sslmode=disable" });
    expect(connection.ssl).toBe(false);
    expect(connection.connectionString).not.toContain("sslmode");
    expect(connection.environment).toBe("local");
  });

  it("uses the application's trial Railway database resolver and rejects Mini/wrong/unconfigured production targets", () => {
    const env = {
      NODE_ENV: "production" as const,
      DATABASE_ENVIRONMENT: "production",
      DATABASE_URL: "postgresql://db.example.test/railway",
      RAILWAY_PROJECT_ID: TRIAL_PROJECT_ID,
      AQLAN_TRIAL_RAILWAY_PROJECT_ID: TRIAL_PROJECT_ID,
      AQLAN_TRIAL_DATABASE_NAME: AQLAN_TRIAL_DEFAULT_DATABASE_NAME,
    };
    expect(new URL(preflightConnection(env).connectionString).pathname).toBe(`/${AQLAN_TRIAL_DEFAULT_DATABASE_NAME}`);
    expect(() => preflightConnection({ ...env, RAILWAY_PROJECT_ID: AQLAN_CENTER_MINI_RAILWAY_PROJECT_ID })).toThrow(
      expect.objectContaining({ code: "PROJECT_SCOPE_INVALID" }),
    );
    expect(() => preflightConnection({ ...env, AQLAN_TRIAL_RAILWAY_PROJECT_ID: "" })).toThrow(
      expect.objectContaining({ code: "PROJECT_SCOPE_INVALID" }),
    );
    expect(() => preflightConnection({ ...env, AQLAN_TRIAL_DATABASE_NAME: AQLAN_CENTER_MINI_DATABASE_NAME })).toThrow(
      expect.objectContaining({ code: "PROJECT_SCOPE_INVALID" }),
    );
    expect(() => preflightConnection({ ...env, RAILWAY_PROJECT_ID: "" })).toThrow(
      expect.objectContaining({ code: "APPLICATION_DATABASE_REQUIRED" }),
    );
    expect(new URL(preflightConnection({
      ...env, RAILWAY_PROJECT_ID: "", DATABASE_URL: `postgresql://db.example.test/${AQLAN_TRIAL_DEFAULT_DATABASE_NAME}`,
    }).connectionString).pathname).toBe(`/${AQLAN_TRIAL_DEFAULT_DATABASE_NAME}`);
  });

  it("help needs neither a configured database nor a connection; unsupported flags fail", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await runPreflightCli(["--help"], { NODE_ENV: "test" })).toBe(0);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("no writes"));
    await expect(runPreflightCli(["--apply"], { NODE_ENV: "test" })).rejects.toThrow("Unsupported arguments");
    for (const flags of [["--fingerprint-drilldown", "--apply"], ["--fingerprint-drilldown", "--write"],
      ["--fingerprint-drilldown", "--fingerprint-drilldown"], ["--fingerprint-drilldown=all"],
      ["--fingerprint-drilldown=functions:00"], ["--fingerprint-drilldown=columns:40"],
      ["--fingerprint-drilldown=columns:0"], ["--fingerprint-drilldown=columns:3F"],
      ["--fingerprint-drilldown=columns:00", "--write"]]) {
      await expect(runPreflightCli(flags, { NODE_ENV: "test" })).rejects.toThrow("Unsupported arguments");
    }
    await expect(runPreflightCli(["--purchase-receipts-readiness"], { NODE_ENV: "test" })).rejects.toMatchObject({ code: "DATABASE_URL_REQUIRED" });
    await expect(runPreflightCli(["--purchase-receipts-readiness=users"], { NODE_ENV: "test" })).rejects.toThrow("Unsupported arguments");
    await expect(runPreflightCli(["--purchase-receipts-readiness", "--fingerprint-drilldown"], { NODE_ENV: "test" })).rejects.toThrow("Unsupported arguments");
    await expect(runPreflightCli(["--fingerprint-drilldown"], { NODE_ENV: "test" })).rejects.toMatchObject({ code: "DATABASE_URL_REQUIRED" });
    await expect(runPreflightCli(["--fingerprint-drilldown=constraints:3f"], { NODE_ENV: "test" })).rejects.toMatchObject({ code: "DATABASE_URL_REQUIRED" });
  });

  it("uses the immutable filesystem loader without importing the runtime/probe graph", async () => {
    const files = await loadMigrationFiles();
    expect(files[0].version).toBe("0001");
    expect(files).toHaveLength(89);
    expect(files.at(-1)?.filename).toBe("0108_lab_operations_custody_and_agreements.sql");
    expect(files.slice(43).map(file => file.version)).toEqual(['0045', '0046', '0048', '0049', '0050', '0051', '0052', '0056', '0057', '0058', '0059', '0060', '0061', '0063', '0064', '0065', '0066', '0067', '0068', '0069', '0074', '0078', '0079', '0080', '0081', '0082', '0083', '0084', '0085', '0086', '0087', '0089', '0095', '0096', '0097', '0098', '0099', '0100', '0101', '0102', '0103', '0104', '0105', '0106', '0107', '0108']);
    for (const file of ["lib/migration-files.ts", "lib/schema-preflight.ts", "lib/schema-manifest.ts", "lib/schema-fingerprint.ts", "lib/preflight-provenance.ts", "scripts/db-preflight.ts"]) {
      const source = await readFile(file, "utf8");
      const imports = source.split("\n").filter((line) => /^import\b/.test(line)).join("\n");
      expect(imports).not.toMatch(/["'](?:\.\.\/|\.\/)(?:lib\/)?(?:db|migrations|baseline-probe)["']/);
    }
  });

  it.each([
    [{ version: 170000, read_only: "on", isolation: "repeatable read" }, "PG_VERSION_UNSUPPORTED"],
    [{ version: 180000, read_only: "off", isolation: "repeatable read" }, "READ_ONLY_NOT_ENFORCED"],
  ])("reports a stable safety error before catalog reads", async (metadata, code) => {
    const statements: string[] = [];
    const client: ReadOnlyCatalogClient = { query: async <T>(sql: string) => {
      statements.push(sql);
      return { rows: (sql.includes("AS read_only") ? [metadata] : []) as T[] };
    } };
    await expect(inspectSchemaReadOnly(client, [{ version: "0001", name: "baseline_schema", checksum: "0".repeat(64) }]))
      .rejects.toMatchObject({ code });
    expect(statements.at(-1)).toBe("ROLLBACK");
    expect(statements.join("\n")).not.toContain("FROM pg_catalog.pg_class");
  });

  it("retains stable validation/SQLSTATE codes while discarding arbitrary error detail", () => {
    expect(preflightErrorCode(new SchemaPreflightError("REGISTRY_ROWS_INVALID", "private detail"))).toBe("REGISTRY_ROWS_INVALID");
    expect(preflightErrorCode({ code: "42501", message: "private detail" })).toBe("42501");
    expect(preflightErrorCode({ code: "private detail", message: "secret URL" })).toBe("PREFLIGHT_FAILED");
  });
});

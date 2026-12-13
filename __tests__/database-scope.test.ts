import { describe, expect, it } from "vitest";

import {
  AQLAN_CENTER_MINI_DATABASE_NAME,
  AQLAN_CENTER_MINI_RAILWAY_PROJECT_ID,
  AQLAN_TRIAL_DEFAULT_DATABASE_NAME,
  assertCorrectDatabaseProject,
  databaseUrlForProject,
  databaseProjectScope,
  effectiveTrialDatabaseName,
} from "../lib/database-scope";

const TRIAL_PROJECT_ID = "11111111-2222-3333-4444-trial0000001";
const TRIAL_DB_NAME = "aqlan_orthocore_trial";

describe("Railway trial database project isolation", () => {
  it("allows local and CI databases when Railway identity is absent", () => {
    expect(databaseProjectScope({})).toBe("local");
    expect(() => assertCorrectDatabaseProject({})).not.toThrow();
  });

  it("allows only the explicitly configured trial Railway project", () => {
    const environment = {
      RAILWAY_PROJECT_ID: TRIAL_PROJECT_ID,
      AQLAN_TRIAL_RAILWAY_PROJECT_ID: TRIAL_PROJECT_ID,
      AQLAN_TRIAL_DATABASE_NAME: TRIAL_DB_NAME,
    };

    expect(databaseProjectScope(environment)).toBe("correct-project");
    expect(() => assertCorrectDatabaseProject(environment)).not.toThrow();
    expect(effectiveTrialDatabaseName(environment)).toBe(TRIAL_DB_NAME);
  });

  it("rejects Railway connections when AQLAN_TRIAL_RAILWAY_PROJECT_ID is missing", () => {
    const environment = {
      RAILWAY_PROJECT_ID: TRIAL_PROJECT_ID,
    };
    expect(databaseProjectScope(environment)).toBe("unconfigured-project");
    expect(() => assertCorrectDatabaseProject(environment)).toThrow(/AQLAN_TRIAL_RAILWAY_PROJECT_ID/);
  });

  it("blocks Aqlan Center Mini and every other unknown Railway project even if misconfigured", () => {
    const miniEnv = {
      RAILWAY_PROJECT_ID: AQLAN_CENTER_MINI_RAILWAY_PROJECT_ID,
      AQLAN_TRIAL_RAILWAY_PROJECT_ID: AQLAN_CENTER_MINI_RAILWAY_PROJECT_ID,
    };
    expect(databaseProjectScope(miniEnv)).toBe("wrong-project");
    expect(() => assertCorrectDatabaseProject(miniEnv)).toThrow(/Aqlan Center Mini/);

    const otherEnv = {
      RAILWAY_PROJECT_ID: "existing-clinic-project",
      AQLAN_TRIAL_RAILWAY_PROJECT_ID: TRIAL_PROJECT_ID,
    };
    expect(databaseProjectScope(otherEnv)).toBe("wrong-project");
    expect(() => assertCorrectDatabaseProject(otherEnv)).toThrow(/معزول لبيئة التجارب/);
  });

  it("rejects forbidden Mini or default railway database names for trial", () => {
    expect(effectiveTrialDatabaseName({})).toBe(AQLAN_TRIAL_DEFAULT_DATABASE_NAME);
    expect(() =>
      effectiveTrialDatabaseName({ AQLAN_TRIAL_DATABASE_NAME: AQLAN_CENTER_MINI_DATABASE_NAME }),
    ).toThrow(/Mini/);
    expect(() =>
      effectiveTrialDatabaseName({ AQLAN_TRIAL_DATABASE_NAME: "railway" }),
    ).toThrow(/railway/);
  });

  it("routes Railway strictly to the explicit trial database while preserving sslmode=disable for TLS guard", () => {
    const result = databaseUrlForProject(
      "postgresql://user:password@postgres.railway.internal:5432/railway?sslmode=disable",
      {
        RAILWAY_PROJECT_ID: TRIAL_PROJECT_ID,
        AQLAN_TRIAL_RAILWAY_PROJECT_ID: TRIAL_PROJECT_ID,
        AQLAN_TRIAL_DATABASE_NAME: TRIAL_DB_NAME,
      },
    );

    const parsed = new URL(result);
    expect(parsed.pathname).toBe(`/${TRIAL_DB_NAME}`);
    expect(parsed.hostname).toBe("postgres.railway.internal");
    expect(parsed.searchParams.get("sslmode")).toBe("disable");
  });

  it("removes URI SSL overrides when a trusted Railway CA is configured", () => {
    const result = databaseUrlForProject(
      "postgresql://user:password@postgres.railway.internal:5432/railway?sslmode=require&sslrootcert=%2Ftmp%2Fother.crt&sslcert=%2Ftmp%2Fclient.crt&sslkey=%2Ftmp%2Fclient.key&application_name=test",
      {
        RAILWAY_PROJECT_ID: TRIAL_PROJECT_ID,
        AQLAN_TRIAL_RAILWAY_PROJECT_ID: TRIAL_PROJECT_ID,
        AQLAN_TRIAL_DATABASE_NAME: TRIAL_DB_NAME,
        PGSSL_ROOT_CERT_PEM: "-----BEGIN CERTIFICATE-----\nCA\n-----END CERTIFICATE-----",
      },
    );

    const parsed = new URL(result);
    expect(parsed.pathname).toBe(`/${TRIAL_DB_NAME}`);
    expect(parsed.searchParams.has("sslmode")).toBe(false);
    expect(parsed.searchParams.has("sslrootcert")).toBe(false);
    expect(parsed.searchParams.has("sslcert")).toBe(false);
    expect(parsed.searchParams.has("sslkey")).toBe(false);
    expect(parsed.searchParams.get("application_name")).toBe("test");
  });

  it("never strips sslmode=disable, so the production TLS guard can reject it", () => {
    const result = databaseUrlForProject(
      "postgresql://user:password@postgres.railway.internal:5432/railway?sslmode=disable&sslrootcert=%2Ftmp%2Fother.crt",
      {
        RAILWAY_PROJECT_ID: TRIAL_PROJECT_ID,
        AQLAN_TRIAL_RAILWAY_PROJECT_ID: TRIAL_PROJECT_ID,
        AQLAN_TRIAL_DATABASE_NAME: TRIAL_DB_NAME,
        PGSSL_ROOT_CERT_PEM: "-----BEGIN CERTIFICATE-----\nCA\n-----END CERTIFICATE-----",
      },
    );

    const parsed = new URL(result);
    expect(parsed.searchParams.get("sslmode")).toBe("disable");
    expect(parsed.searchParams.get("sslrootcert")).toBe("/tmp/other.crt");
  });

  it("does not rewrite disposable local and CI databases", () => {
    const local = "postgresql://localhost/aqlan_center_test";
    expect(databaseUrlForProject(local, {})).toBe(local);
  });
});

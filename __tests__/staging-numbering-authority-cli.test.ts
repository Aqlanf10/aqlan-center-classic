import { describe, expect, it } from "vitest";
import {
  buildDblinkBridgeSql,
  isValidPgRoleIdentifier,
  quotePgIdent,
  sslConfigFor,
} from "../scripts/numbering-authority.mjs";
import {
  AUTHORITY_PREFIX_LIMIT_MESSAGE,
  AUTHORITY_UNAVAILABLE_MESSAGE,
  IndependentNumberingError,
  classifyBridgeDriverError,
  independentNumberingHttpResponse,
  isIndependentNumberingRequired,
} from "../lib/staging-numbering-bridge";
import { patientNumberIssuanceHeldResponse } from "../lib/patient-numbering-hold-error";

describe("staging independent numbering CLI and bridge helpers", () => {
  it("validates and quotes PostgreSQL role identifiers safely", () => {
    expect(isValidPgRoleIdentifier("recovery_app")).toBe(true);
    expect(isValidPgRoleIdentifier("numbering_op_a1b2c3")).toBe(true);
    expect(isValidPgRoleIdentifier("pg_execute_server_program")).toBe(false);
    expect(isValidPgRoleIdentifier("public")).toBe(false);
    expect(isValidPgRoleIdentifier("1invalid")).toBe(false);
    expect(isValidPgRoleIdentifier("bad-name")).toBe(false);
    expect(quotePgIdent("recovery_app")).toBe('"recovery_app"');
    expect(() => quotePgIdent("pg_stat_scan_tables")).toThrow();
  });

  it("enforces TLS safety rules without weakening remote verification", () => {
    expect(sslConfigFor("postgresql://user:pass@127.0.0.1:5432/clinic")).toBe(false);
    expect(sslConfigFor("postgresql://user:pass@localhost:5432/clinic?sslmode=disable")).toBe(false);
    expect(() =>
      sslConfigFor("postgresql://user:pass@db.example.com:5432/clinic?sslmode=disable", {
        NODE_ENV: "production",
      }),
    ).toThrow(/TLS/);
    expect(() =>
      sslConfigFor("postgresql://user:pass@db.example.com:5432/clinic?sslmode=verify-full", {}),
    ).toThrow(/PGSSL_ROOT_CERT/);
    expect(
      sslConfigFor("postgresql://user:pass@db.example.com:5432/clinic?sslmode=require", {}),
    ).toEqual({ rejectUnauthorized: false });
  });

  it("builds dblink bridge DDL scoped to valid lineage, generation, and sslmode", () => {
    const sql = buildDblinkBridgeSql({
      host: "127.0.0.1",
      port: "5432",
      database: "authority_db",
      lineage: "lineage_clean_staging_01",
      generation: "generation_clean_00001",
      sslmode: "disable",
    });
    expect(sql).toContain("CREATE SERVER numbering_reservation_ledger FOREIGN DATA WRAPPER dblink_fdw");
    expect(sql).toContain("lineage_clean_staging_01");
    expect(sql).toContain("generation_clean_00001");
    expect(sql).toContain("sslmode 'disable'");

    expect(() =>
      buildDblinkBridgeSql({
        host: "127.0.0.1",
        port: "5432",
        database: "authority_db",
        lineage: "short",
        generation: "generation_clean_00001",
      }),
    ).toThrow();

    expect(() =>
      buildDblinkBridgeSql({
        host: "127.0.0.1",
        port: "5432",
        database: "authority_db",
        lineage: "lineage_clean_staging_01",
        generation: "generation_clean_00001",
        sslmode: "allow" as never,
      }),
    ).toThrow();
  });

  it("checks PATIENT_NUMBERING_AUTHORITY_REQUIRED and classifies fail-closed bridge errors", async () => {
    expect(isIndependentNumberingRequired({})).toBe(false);
    expect(isIndependentNumberingRequired({ PATIENT_NUMBERING_AUTHORITY_REQUIRED: "false" })).toBe(false);
    expect(isIndependentNumberingRequired({ PATIENT_NUMBERING_AUTHORITY_REQUIRED: "true" })).toBe(true);
    expect(isIndependentNumberingRequired({ PATIENT_NUMBERING_AUTHORITY_REQUIRED: "1" })).toBe(true);

    const fenced = classifyBridgeDriverError({ code: "55000", message: "Generation is fenced" });
    expect(fenced).toBeInstanceOf(IndependentNumberingError);
    expect(fenced?.code).toBe("authority_fenced");

    const connDown = classifyBridgeDriverError({
      code: "08001",
      message: "could not establish connection",
    });
    expect(connDown?.code).toBe("authority_unavailable");

    const badPrefix = classifyBridgeDriverError({
      code: "22023",
      message: "Invalid numbering prefix for independent authority",
    });
    expect(badPrefix?.code).toBe("invalid_prefix");
    expect(badPrefix?.message).toBe(AUTHORITY_PREFIX_LIMIT_MESSAGE);

    const unavailableResp = independentNumberingHttpResponse(connDown);
    expect(unavailableResp?.status).toBe(503);
    expect(await unavailableResp?.json()).toEqual({
      code: "authority_unavailable",
      message: AUTHORITY_UNAVAILABLE_MESSAGE,
    });

    const delegated = patientNumberIssuanceHeldResponse({ code: "55000", message: "Generation is fenced" });
    expect(delegated?.status).toBe(503);
    expect(await delegated?.json()).toEqual({
      code: "authority_fenced",
      message: AUTHORITY_UNAVAILABLE_MESSAGE,
    });
  });
});

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  PATIENT_NUMBER_ISSUANCE_HELD_CODE,
  PATIENT_NUMBER_ISSUANCE_HELD_MESSAGE,
  isPatientNumberIssuanceHeldError,
  patientNumberIssuanceHeldResponse,
} from "@/lib/patient-numbering-hold-error";
import {
  inspectStudioNumberingAuthority,
  sealStudioNumberingSource,
} from "@/lib/patient-numbering-authority";
import {
  PatientNumberingError,
  numberingDatabaseError,
} from "@/lib/patient-numbering-db";
import { patientNumberingErrorResponse } from "@/lib/patient-numbering-response";
import {
  parseStudioHandoffBody,
  studioHandoffErrorResponse,
} from "@/lib/patient-numbering-owner-route";

const originalAuthorityDir = process.env.PATIENT_NUMBERING_AUTHORITY_DIR;

afterEach(() => {
  if (originalAuthorityDir === undefined) {
    delete process.env.PATIENT_NUMBERING_AUTHORITY_DIR;
  } else {
    process.env.PATIENT_NUMBERING_AUTHORITY_DIR = originalAuthorityDir;
  }
});

describe("patient_number_issuance_held error classification and HTTP contract", () => {
  it("detects PostgreSQL 55000 patient_number_issuance_held without masking unrelated database or validation errors", async () => {
    expect(
      isPatientNumberIssuanceHeldError(
        Object.assign(new Error("patient_number_issuance_held"), { code: "55000" }),
      ),
    ).toBe(true);

    expect(
      isPatientNumberIssuanceHeldError({
        cause: Object.assign(new Error("ERROR: patient_number_issuance_held"), { code: "55000" }),
      }),
    ).toBe(true);

    expect(
      isPatientNumberIssuanceHeldError(
        Object.assign(new Error("duplicate key value violates unique constraint"), { code: "23505" }),
      ),
    ).toBe(false);

    expect(
      isPatientNumberIssuanceHeldError(
        Object.assign(new Error("object_not_in_prerequisite_state"), { code: "55000" }),
      ),
    ).toBe(false);

    expect(isPatientNumberIssuanceHeldError(new Error("generic failure"))).toBe(false);
    expect(patientNumberIssuanceHeldResponse(new Error("generic failure"))).toBeNull();

    const response = patientNumberIssuanceHeldResponse(
      Object.assign(new Error("patient_number_issuance_held"), { code: "55000" }),
    );
    expect(response).not.toBeNull();
    expect(response!.status).toBe(409);
    expect(response!.headers.get("cache-control")).toContain("no-store");
    const body = await response!.json();
    expect(body).toEqual({
      code: PATIENT_NUMBER_ISSUANCE_HELD_CODE,
      message: PATIENT_NUMBER_ISSUANCE_HELD_MESSAGE,
    });
    expect(JSON.stringify(body)).not.toMatch(/postgres|55000|stack|sql/i);
  });

  it("maps patient_number_issuance_held through numberingDatabaseError to 409 without exposing internals", async () => {
    const mapped = numberingDatabaseError(
      Object.assign(new Error("patient_number_issuance_held"), { code: "55000" }),
    );
    expect(mapped).toBeInstanceOf(PatientNumberingError);
    const response = patientNumberingErrorResponse(mapped as PatientNumberingError);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      code: "held",
      message: PATIENT_NUMBER_ISSUANCE_HELD_MESSAGE,
    });
  });
});

describe("inspectStudioNumberingAuthority read-only behavior and witness verification", () => {
  it("reports missing_file without creating directories or files when authority file is absent", async () => {
    const base = await mkdtemp(join(tmpdir(), "studio-handoff-absent-"));
    const nonExistentDir = join(base, "does-not-exist");
    process.env.PATIENT_NUMBERING_AUTHORITY_DIR = nonExistentDir;
    try {
      const inspection = await inspectStudioNumberingAuthority("lineage_synthetic_001", null);
      expect(inspection.status).toBe("missing_file");
      expect(inspection.entryStatus).toBe("absent");
      expect(inspection.witness).toBeNull();
      expect(existsSync(nonExistentDir)).toBe(false);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it("inspects unsealed and sealed Studio records and computes exact witness SHA-256 and mirror parity", async () => {
    const dir = await mkdtemp(join(tmpdir(), "studio-handoff-unit-"));
    process.env.PATIENT_NUMBERING_AUTHORITY_DIR = dir;
    try {
      const lineage = "lineage_synthetic_studio_db";
      const record = {
        lineage,
        generation: "gen_20261201_abc",
        activePrefix: "ST",
        startNumbers: { P: "7000", ST: "22000" },
        reservedThrough: { P: "0", ST: "22005" },
        updatedAt: "2026-12-01T10:00:00.000Z",
        updatedBy: "owner",
      };
      const expectedSha = createHash("sha256").update(JSON.stringify(record)).digest("hex");
      await writeFile(
        join(dir, "patient-numbering-state.json"),
        JSON.stringify({ version: 1, lineages: { [lineage]: record } }, null, 2),
        "utf8",
      );

      const matchingMirror = JSON.stringify({ prefix: "ST", startNumber: "22000" });
      const mismatchedMirror = JSON.stringify({ prefix: "P", startNumber: "7000" });

      const unsealed = await inspectStudioNumberingAuthority(lineage, matchingMirror);
      expect(unsealed).toMatchObject({
        status: "present",
        authorityDirConfigured: true,
        entryStatus: "unsealed",
        transferredTo: null,
        mirrorMatches: true,
        witness: {
          lineage,
          generation: "gen_20261201_abc",
          sha256: expectedSha,
        },
      });
      expect(unsealed.record?.reservedThrough).toEqual({ P: "0", ST: "22005" });

      const mismatch = await inspectStudioNumberingAuthority(lineage, mismatchedMirror);
      expect(mismatch.mirrorMatches).toBe(false);

      const otherLineage = await inspectStudioNumberingAuthority("lineage_other_db", null);
      expect(otherLineage.status).toBe("missing_lineage");

      const writerId = "11111111-2222-4333-8444-555555555555";
      await sealStudioNumberingSource(unsealed.witness!, writerId, matchingMirror);

      const sealed = await inspectStudioNumberingAuthority(lineage, matchingMirror);
      expect(sealed.status).toBe("present");
      expect(sealed.entryStatus).toBe("sealed");
      expect(sealed.transferredTo).toBe(writerId);
      expect(sealed.witness?.sha256).toBe(expectedSha);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("parseStudioHandoffBody and studioHandoffErrorResponse", () => {
  it("validates witness payloads and maps refusal codes cleanly", async () => {
    expect(parseStudioHandoffBody(null)).toBeNull();
    expect(
      parseStudioHandoffBody({
        lineage: "lineage_1",
        generation: "gen_1",
        sha256: "short",
        reason: "اعتماد",
      }),
    ).toBeNull();

    const valid = parseStudioHandoffBody({
      lineage: "lineage_abc123",
      generation: "gen_xyz789",
      sha256: "A".repeat(64),
      reason: "  اعتماد تسليم الترقيم  ",
      expectedEnvironmentFingerprint: "env_fp_01",
    });
    expect(valid).toEqual({
      lineage: "lineage_abc123",
      generation: "gen_xyz789",
      sha256: "a".repeat(64),
      reason: "اعتماد تسليم الترقيم",
      expectedEnvironmentFingerprint: "env_fp_01",
    });

    const missingRes = studioHandoffErrorResponse(new Error("STUDIO_NUMBERING_SOURCE_MISSING"));
    expect(missingRes.status).toBe(409);
    expect((await missingRes.json()).code).toBe("STUDIO_NUMBERING_SOURCE_MISSING");

    const envRes = studioHandoffErrorResponse(new Error("STUDIO_NUMBERING_ENVIRONMENT_MISMATCH"));
    expect(envRes.status).toBe(409);
    expect((await envRes.json()).code).toBe("STUDIO_NUMBERING_ENVIRONMENT_MISMATCH");

    const scopeRes = studioHandoffErrorResponse(
      new Error("تم إيقاف الاتصال بقاعدة البيانات: هذا الفرع معزول لبيئة التجارب فقط"),
    );
    expect(scopeRes.status).toBe(403);
    expect((await scopeRes.json()).code).toBe("database_scope_blocked");
  });
});

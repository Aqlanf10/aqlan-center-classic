import { vi, afterAll, beforeAll, expect, it } from "vitest";
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined }),
}));

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { writeFile } from "node:fs/promises";
import { openBackupTimestampFixture } from "./_backup-timestamp-fixture";
import { loadMigrationFiles, migrate } from "../../lib/migrations";
import { historicalFiles } from "../fixtures/experimental-registry/lineage-files";
import {
  allocateNextPatientNumber,
  configurePatientNumberingByOwner,
} from "../../lib/patient-numbering-authority";
import {
  handoffStudioNumbering,
  inspectStudioNumberingHandoff,
} from "../../lib/studio-numbering-handoff";
import { AQLAN_CENTER_MINI_RAILWAY_PROJECT_ID } from "../../lib/database-scope";
import { isPatientNumberIssuanceHeldError } from "../../lib/patient-numbering-hold-error";
import { fullBackupBlocks } from "../../lib/fullBackup";
import { stagedRestore } from "../../lib/restore/staging";

let fixture: Awaited<ReturnType<typeof openBackupTimestampFixture>>;
const originalDbUrl = process.env.DATABASE_URL;
const originalSkipSeed = process.env.SKIP_SEED;
const originalAuthorityDir = process.env.PATIENT_NUMBERING_AUTHORITY_DIR;

beforeAll(async () => {
  fixture = await openBackupTimestampFixture(process.env);
}, 120_000);

afterAll(async () => {
  const dbMod = await import("../../lib/db");
  await dbMod.resetPoolForTesting().catch(() => {});
  process.env.DATABASE_URL = originalDbUrl;
  process.env.SKIP_SEED = originalSkipSeed;
  if (originalAuthorityDir === undefined) {
    delete process.env.PATIENT_NUMBERING_AUTHORITY_DIR;
  } else {
    process.env.PATIENT_NUMBERING_AUTHORITY_DIR = originalAuthorityDir;
  }
  await fixture?.close().catch(() => {});
}, 60_000);

it("enforces migration 0104 Studio self-hold, blocks missing/tampered/wrong-scope witnesses, completes idempotent concurrent handoff above rolled-back & retired reservations, and keeps restore targets locked", async () => {
  const { source, archiveTarget } = fixture;
  const studioAuthorityDir = await mkdtemp(join(tmpdir(), "studio-handoff-pg18-"));
  const emptyAuthorityDir = await mkdtemp(join(tmpdir(), "studio-handoff-missing-"));

  try {
    const allFiles = await loadMigrationFiles();
    await migrate(source, { apply: true, files: await historicalFiles("53c4be78", allFiles) });

    // Seed pre-existing Studio patients and a verified sovereign owner at Studio baseline 53c4be78
    const ownerRes = await source.query<{ id: number }>(
      "INSERT INTO users(username, display_name, password_hash, role, is_active, is_owner) VALUES('syn-studio-owner', 'مالك تجريبي', 'unused-hash', 'admin', TRUE, TRUE) RETURNING id",
    );
    const ownerId = ownerRes.rows[0]!.id;
    await source.query("INSERT INTO patients(patient_number, full_name) VALUES('P-00041', 'مريض قديم محفوظ')");

    process.env.PATIENT_NUMBERING_AUTHORITY_DIR = studioAuthorityDir;
    const prevClinicOwner = process.env.CLINIC_OWNER_USER_ID;
    process.env.CLINIC_OWNER_USER_ID = String(ownerId);
    const ownerClient = await source.connect();
    try {
      // Configure custom prefix ST starting at 22000 under Studio's file authority
      const configured = await configurePatientNumberingByOwner(
        ownerClient,
        { userId: ownerId, username: "syn-studio-owner", role: "admin" },
        { prefix: "ST", next: "22000", reason: "تهيئة بادئة اختبارية" },
      );
      expect(configured.ok).toBe(true);

      // Commit ST-22000 into patients
      const committedNo = await allocateNextPatientNumber(ownerClient);
      expect(committedNo).toBe("ST-22000");
      await ownerClient.query(
        "INSERT INTO patients(patient_number, full_name) VALUES($1, 'مريض Studio محفوظ')",
        [committedNo],
      );

      // Simulate rolled-back / incomplete Studio patient creation attempts that reserved up to ST-22005
      // in patient-numbering-state.json WITHOUT ever committing rows to PostgreSQL!
      for (const expectedReserved of ["ST-22001", "ST-22002", "ST-22003", "ST-22004", "ST-22005"]) {
        await ownerClient.query("BEGIN");
        const reserved = await allocateNextPatientNumber(ownerClient);
        expect(reserved).toBe(expectedReserved);
        await ownerClient.query("ROLLBACK");
      }
    } finally {
      ownerClient.release();
      if (prevClinicOwner === undefined) delete process.env.CLINIC_OWNER_USER_ID;
      else process.env.CLINIC_OWNER_USER_ID = prevClinicOwner;
    }

    // Upgrade through HEAD (including 0103, 0104_studio_numbering_handoff, 0105, 0106)
    await migrate(source, { apply: true, files: allFiles });

    // Also record a retired patient number ST-22003 in retired_patient_numbers
    await source.query(
      "INSERT INTO retired_patient_numbers(patient_number, patient_id) VALUES('ST-22003', 1) ON CONFLICT DO NOTHING",
    );

    // Point app pool at `source` to exercise real runtime db.createPatient
    process.env.DATABASE_URL = source.options.connectionString!;
    process.env.TEST_DATABASE_URL = source.options.connectionString!;
    process.env.SKIP_SEED = "true";
    const dbMod = await import("../../lib/db");
    await dbMod.resetPoolForTesting();

    const patientsBefore = (
      await source.query<{ id: number; patient_number: string }>(
        "SELECT id, patient_number FROM patients ORDER BY id",
      )
    ).rows;
    expect(patientsBefore.map((r) => r.patient_number)).toEqual(["P-00041", "ST-22000"]);

    const makePatientInput = (fullName: string, phone: string) => ({
      fullName,
      phone,
      altPhone: null,
      gender: "unknown" as const,
      birthYear: null,
      address: null,
      medicalAlert: null,
      note: null,
    });

    // 1. Before handoff: createPatient fails with patient_number_issuance_held (55000) and leaves ZERO orphan rows
    let createErr: unknown;
    try {
      await dbMod.createPatient(makePatientInput("مريض مرفوض أثناء الوقف", "770000001"));
    } catch (err) {
      createErr = err;
    }
    expect(isPatientNumberIssuanceHeldError(createErr)).toBe(true);
    expect(
      (await source.query("SELECT id, patient_number FROM patients ORDER BY id")).rows,
    ).toEqual(patientsBefore);

    // 2. If Studio external file is missing, inspection surfaces STUDIO_NUMBERING_SOURCE_MISSING and keeps hold active
    process.env.PATIENT_NUMBERING_AUTHORITY_DIR = emptyAuthorityDir;
    const missingPreview = await inspectStudioNumberingHandoff(source);
    expect(missingPreview.holdClassification).toBe("studio_handoff_held");
    expect(missingPreview.writer.state).toBe("restored");
    expect(missingPreview.writer.archiveWriterMatchesSelf).toBe(true);
    expect(missingPreview.writer.hasSuccessor).toBe(false);
    expect(missingPreview.readyToHandoff).toBe(false);
    expect(missingPreview.blockerCode).toBe("STUDIO_NUMBERING_SOURCE_MISSING");
    expect(missingPreview.databaseObserved.committedMaxByPrefix).toEqual({ P: "41", ST: "22000" });
    expect(missingPreview.databaseObserved.retiredMaxByPrefix).toEqual({ ST: "22003" });

    // Restore Studio authority dir and inspect proven witness (including rolled-back ST:22005!)
    process.env.PATIENT_NUMBERING_AUTHORITY_DIR = studioAuthorityDir;
    const readyPreview = await inspectStudioNumberingHandoff(source);
    expect(readyPreview.holdClassification).toBe("studio_handoff_held");
    expect(readyPreview.readyToHandoff).toBe(true);
    expect(readyPreview.blockerCode).toBeNull();
    expect(readyPreview.externalStudioAuthority.record?.reservedThrough.ST).toBe("22005");
    const witness = readyPreview.externalStudioAuthority.witness!;
    expect(witness).toBeTruthy();

    // 3. Rejects forbidden clinic production Railway project, wrong environment fingerprint, wrong lineage, and tampered witness
    await expect(
      handoffStudioNumbering(source, witness, {
        environment: {
          ...process.env,
          RAILWAY_PROJECT_ID: AQLAN_CENTER_MINI_RAILWAY_PROJECT_ID,
        },
      }),
    ).rejects.toThrow("ممنوع من الاتصال بمشروع Aqlan Center Mini");

    await expect(
      handoffStudioNumbering(source, witness, {
        expectedEnvironmentFingerprint: "wrong_env_fingerprint_0000",
      }),
    ).rejects.toThrow("STUDIO_NUMBERING_ENVIRONMENT_MISMATCH");

    await expect(
      handoffStudioNumbering(source, { ...witness, lineage: "lineage_wrong_target" }),
    ).rejects.toThrow("STUDIO_NUMBERING_WRITER_MISMATCH");

    await expect(
      handoffStudioNumbering(source, { ...witness, sha256: "f".repeat(64) }),
    ).rejects.toThrow("STUDIO_NUMBERING_SOURCE_MISMATCH");

    // Hold is STILL active after all rejected attempts
    await expect(source.query("SELECT aqlan_allocate_patient_number()")).rejects.toMatchObject({
      code: "55000",
    });

    // 4. Concurrent + repeated handoff requests succeed idempotently and record audit_log
    const handoffOpts = {
      actor: { username: "syn-studio-owner", role: "admin" },
      reason: "اعتماد تسليم ترقيم Studio بعد التحقق من شاهد ST-22005",
      expectedEnvironmentFingerprint: readyPreview.environmentFingerprint,
    };
    const [resA, resB] = await Promise.all([
      handoffStudioNumbering(source, witness, handoffOpts),
      handoffStudioNumbering(source, witness, handoffOpts),
    ]);
    expect([resA.alreadyCompleted, resB.alreadyCompleted].sort()).toEqual([false, true]);

    const replayRes = await handoffStudioNumbering(source, witness, handoffOpts);
    expect(replayRes.alreadyCompleted).toBe(true);
    expect(replayRes.activePrefix).toBe("ST");
    expect(replayRes.reservedThrough.ST).toBe("22005");

    const auditRows = (
      await source.query<{ actor: string; details: Record<string, unknown> | string }>(
        "SELECT actor, details FROM audit_log WHERE action = 'patient.numbering.studio_handoff'",
      )
    ).rows;
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]!.actor).toBe("syn-studio-owner");
    const rawAuditDetails = auditRows[0]!.details;
    const parsedAuditDetails =
      typeof rawAuditDetails === "string" ? JSON.parse(rawAuditDetails) : rawAuditDetails;
    expect(parsedAuditDetails).toMatchObject({
      lineage: witness.lineage,
      activePrefix: "ST",
      witnessSha256: witness.sha256,
      reservedThrough: expect.objectContaining({ ST: "22005" }),
    });

    const activePreview = await inspectStudioNumberingHandoff(source);
    expect(activePreview.holdClassification).toBe("active");
    expect(activePreview.writer.state).toBe("active");

    // 5. Create TWO synthetic patients after handoff: numbers must be unique and > all issued (22000), retired (22003), and reserved (22005)
    const created1 = await dbMod.createPatient(
      makePatientInput("مريض اصطناعي بعد التسليم 1", "770000101"),
    );
    const created2 = await dbMod.createPatient(
      makePatientInput("مريض اصطناعي بعد التسليم 2", "770000102"),
    );
    expect(created1.patientNumber).toBe("ST-22006");
    expect(created2.patientNumber).toBe("ST-22007");
    expect(created1.patientNumber).not.toBe(created2.patientNumber);

    // Pre-existing patient numbers are untouched
    const allPatientsAfter = (
      await source.query<{ id: number; patient_number: string }>(
        "SELECT id, patient_number FROM patients ORDER BY id",
      )
    ).rows;
    expect(allPatientsAfter.slice(0, 2)).toEqual(patientsBefore);
    expect(allPatientsAfter.map((r) => r.patient_number)).toEqual([
      "P-00041",
      "ST-22000",
      "ST-22006",
      "ST-22007",
    ]);

    // 6. Restore-target protection remains strictly intact (archive_writer <> instance_id cannot self-release via Studio handoff)
    const archivePath = join(studioAuthorityDir, "post-handoff-backup.tar.gz");
    const backupClient = await source.connect();
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of fullBackupBlocks({
        source: backupClient,
        readDocument: async () => {
          throw new Error("unexpected synthetic document");
        },
      })) {
        chunks.push(Buffer.from(chunk));
      }
      await writeFile(archivePath, gzipSync(Buffer.concat(chunks)));
    } finally {
      backupClient.release();
    }

    const restored = await stagedRestore({
      archivePath,
      targetUrl: archiveTarget.options.connectionString!,
      stagingDir: join(studioAuthorityDir, "restored-docs"),
    });
    expect(restored.errors).toEqual([]);
    expect(restored.ok).toBe(true);

    const restorePreview = await inspectStudioNumberingHandoff(archiveTarget);
    expect(restorePreview.holdClassification).toBe("restore_target_held");
    expect(restorePreview.blockerCode).toBe("RESTORE_TARGET_PROTECTED");
    expect(restorePreview.readyToHandoff).toBe(false);

    await expect(
      handoffStudioNumbering(archiveTarget, {
        ...witness,
        lineage: restorePreview.lineage,
      }),
    ).rejects.toThrow("STUDIO_NUMBERING_WRITER_MISMATCH");

    await expect(
      archiveTarget.query("SELECT aqlan_allocate_patient_number()"),
    ).rejects.toMatchObject({ code: "55000" });
  } finally {
    await rm(studioAuthorityDir, { recursive: true, force: true });
    await rm(emptyAuthorityDir, { recursive: true, force: true });
  }
}, 180_000);

import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import type { Pool } from "pg";
import { expect, it } from "vitest";
import {transferPatientNumberWriter} from "../../lib/patient-number-transfer";
import {verifyMigratedStartup} from "../../lib/migrated-schema-startup";
import { fullBackupBlocks } from "../../lib/fullBackup";
import { loadMigrationFiles, migrate } from "../../lib/migrations";
import { stagedRestore } from "../../lib/restore/staging";
import { projectDetailedSchemaReadOnly } from "../../lib/schema-manifest";
import { openBackupTimestampFixture } from "./_backup-timestamp-fixture";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

async function fingerprint(pool: Pool) {
  const { registry, mutableSequenceState, ...schema } = await projectDetailedSchemaReadOnly(pool, "public");
  // Sequence positions are data. The source has issued a file and the fresh target has not.
  expect(Array.isArray(mutableSequenceState)).toBe(true);
  return { catalog: digest(schema), registry: digest(registry), registrations: registry.rows.length };
}

it("converges on the explicit PG18 catalog from empty, populated pre-0080, and its full archive", async () => {
  const fixture = await openBackupTimestampFixture(process.env);
  const directory = await mkdtemp(join(tmpdir(), "aqlan-schema-lineage-"));
  try {
    const { source, sqlTarget: fresh, archiveTarget: restored } = fixture;
    const files = await loadMigrationFiles();
    const old = files.filter(file => file.version < "0080");
    const empty = await fingerprint(fresh);
    await expect(verifyMigratedStartup(fresh)).rejects.toThrow("MIGRATED_SCHEMA_NOT_READY");
    expect(await fingerprint(source)).toEqual(empty);
    expect(await fingerprint(restored)).toEqual(empty);
    await migrate(fresh, { apply: true, files });
    await verifyMigratedStartup(fresh);
    const canonical = await fingerprint(fresh);
    expect(canonical.registrations).toBe(files.length);
    expect(canonical.catalog).not.toBe(empty.catalog);

    await migrate(source, { apply: true, files: old });
    await source.query("INSERT INTO patients(patient_number,full_name) VALUES('P-00042','Synthetic schema lineage')");
    const previous = await fingerprint(source);
    await expect(verifyMigratedStartup(source)).rejects.toThrow("MIGRATED_SCHEMA_NOT_READY");
    expect(await fingerprint(source)).toEqual(previous);
    expect(previous.registrations).toBe(old.length);
    expect(previous.catalog).not.toBe(canonical.catalog);
    const archivePath = join(directory, "historical.tar.gz");
    const client = await source.connect();
    try {
      const blocks: Buffer[] = [];
      for await (const block of fullBackupBlocks({ source: client, readDocument: async () => {
        throw new Error("Unexpected document in synthetic historical archive");
      } })) blocks.push(Buffer.from(block));
      await writeFile(archivePath, gzipSync(Buffer.concat(blocks)));
    } finally { client.release(); }

    await migrate(source, { apply: true, files });
    expect(await fingerprint(source)).toEqual(canonical);
    const replay = await stagedRestore({ archivePath, targetUrl: restored.options.connectionString!,
      stagingDir: join(directory, "documents") });
    expect(replay.errors).toEqual([]);
    expect(replay.ok).toBe(true);
    expect(replay.readyForCutover).toBe(false);
    await expect(restored.query("SELECT aqlan_allocate_patient_number()")).rejects.toMatchObject({ code: "55000" });
    expect((await restored.query("SELECT state,archive_writer FROM patient_number_writer")).rows)
      .toEqual([{ state: "restored", archive_writer: null }]);
    await expect(transferPatientNumberWriter(source,restored)).rejects.toThrow("numbering_restore_provenance_missing");
    expect(await fingerprint(restored)).toEqual(canonical);
    for (const pool of [source, restored]) {
      expect((await pool.query("SELECT id, patient_number, full_name FROM patients")).rows)
        .toEqual([{ id: 1, patient_number: "P-00042", full_name: "Synthetic schema lineage" }]);
      await verifyMigratedStartup(pool);
      expect((await migrate(pool, { apply: true, files })).alreadyUpToDate).toBe(true);
      expect(await fingerprint(pool)).toEqual(canonical);
    }
    process.stdout.write("PG18 catalog and registry SHA-256 " + JSON.stringify({ empty, previous, canonical }) + "\n");
  } finally {
    try { await fixture.close(); } finally { await rm(directory, { recursive: true, force: true }); }
  }
}, 120_000);

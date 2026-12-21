import { expect, it, vi } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { Client, Pool } from "pg";
import { adminClient, createIsolatedDatabase, stubPostgresEnv } from "./_setup";

vi.mock("next/headers", () => ({ headers: async () => new Headers(), cookies: async () => ({ get: () => undefined }) }));
stubPostgresEnv();

const { migrate } = await import("../../lib/migrations");
const { fullBackupBlocks } = await import("../../lib/fullBackup");
const { DEVICE_RESTORE_CHUNK_BYTES } = await import("../../lib/restore/device-policy");
const { runDeviceRestore, sendDeviceRestoreChunk, startDeviceRestore } = await import("../../lib/restore/device");

it.each([false, true])("restores a database and byte-identical synthetic attachment, never changing the original (portable=%s)", async portable => {
  const tag = randomBytes(5).toString("hex");
  const sourceName = `aqlan_p1_device_${tag}`;
  const targetName = `aqlan_restore_${tag}`;
  const login = `qa_recovery_${tag}`;
  const root = await mkdtemp(path.join(tmpdir(), "aqlan-device-roundtrip-"));
  const admin = adminClient("postgres");
  await admin.connect();
  let source: Pool | undefined;
  let target: Client | undefined;
  try {
    const sourceUrl = await createIsolatedDatabase(sourceName);
    await admin.query(`CREATE ROLE ${login} LOGIN PASSWORD 'aqlan-synthetic-ci-password' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT`);
    await admin.query(`CREATE DATABASE ${targetName} OWNER ${login}`);
    const url = new URL(sourceUrl);
    url.username = login; url.password = "aqlan-synthetic-ci-password"; url.pathname = `/${targetName}`; url.search = "";
    source = new Pool({ connectionString: sourceUrl });
    target = new Client({ connectionString: url.toString(), ssl: false });
    await target.connect();
    await migrate(source, { apply: true });
    if (portable) await source.query("INSERT INTO users (username,display_name,password_hash,role) VALUES ('qa_restore','Fixture','synthetic','admin')");
    const original = await source.query("INSERT INTO patients (patient_number,full_name) VALUES ('QA-00001','Synthetic fixture') RETURNING id");
    const patientId = original.rows[0].id;
    const file = randomBytes(DEVICE_RESTORE_CHUNK_BYTES + 4096);
    const digest = (value: Buffer) => createHash("sha256").update(value).digest("hex");
    const key = `qa/${digest(file)}.png`;
    await source.query(`INSERT INTO patient_documents (patient_id, kind, title, mime_type, size_bytes, sha256, storage_key, uploaded_by)
      VALUES ($1,'xray','Synthetic X-ray','image/png',$2,$3,$4,'fixture')`, [patientId, file.length, digest(file), key]);
    const client = await source.connect();
    let archive: Buffer;
    try {
      const blocks: Uint8Array[] = [];
      for await (const block of fullBackupBlocks({ source: client, readDocument: async () => file })) blocks.push(block);
      archive = gzipSync(Buffer.concat(blocks));
    } finally { client.release(); }
    expect(archive.length).toBeGreaterThan(DEVICE_RESTORE_CHUNK_BYTES);
    // A pinned legacy archive does not use a configured signing issuer.
    const config = { root, url: url.toString(), portable, bytes: portable ? 0 : archive.length, digest: portable ? "" : digest(archive), trustedKeys: new Map() };
    const { id } = await startDeviceRestore(config, 42, archive.length, undefined, portable ? digest(archive) : undefined);
    for (let i = 0; i < archive.length; i += DEVICE_RESTORE_CHUNK_BYTES) {
      await sendDeviceRestoreChunk(config, 42, id!, i, archive.subarray(i, i + DEVICE_RESTORE_CHUNK_BYTES));
    }
    const reassert = vi.fn(async () => {});
    const result = await runDeviceRestore(config, 42, id!, reassert);
    expect(result).toMatchObject({ phase: "complete", documentsVerified: 1 });
    expect(reassert).toHaveBeenCalledTimes(1);
    if (portable) {
      expect(result).toMatchObject({ patients: 1, invoices: 0, eligible: false });
      expect((await target.query("SELECT is_active,password_hash FROM users WHERE username='qa_restore'")).rows[0])
        .toEqual({ is_active: false, password_hash: "disabled-restore" });
    }
    const query = "SELECT id, patient_number, full_name FROM patients ORDER BY id";
    expect((await target.query(query)).rows).toEqual((await source.query(query)).rows);
    expect(await readFile(path.join(root, `documents-${id}`, key))).toEqual(file);
    expect((await target.query("SELECT state FROM patient_number_writer")).rows[0]?.state).toBe("restored");
    await expect(stat(path.join(root, "incoming.tar.gz"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(startDeviceRestore(config, 42, archive.length, undefined, portable ? digest(archive) : undefined)).rejects.toMatchObject({ status: 409 });
  } finally {
    await source?.end();
    await target?.end().catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS ${targetName} WITH (FORCE)`);
    await admin.query(`DROP DATABASE IF EXISTS ${sourceName} WITH (FORCE)`);
    await admin.query(`DROP ROLE IF EXISTS ${login}`);
    await admin.end();
    await rm(root, { recursive: true, force: true });
  }
});

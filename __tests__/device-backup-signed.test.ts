import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { tarGzBytes } from "./helpers/backup-tar";
import { deviceArchiveChunkEnd, splitDeviceArchive } from "../lib/restore/device-archive-container";
import { wrapTrustedDeviceExport } from "../lib/restore/device-archive-export";
import { deviceRestoreConfig } from "../lib/restore/device-policy";
import { runDeviceRestore, sendDeviceRestoreChunk, startDeviceRestore } from "../lib/restore/device";

vi.mock("pg", () => ({ Client: class {
  async connect() {}
  async query() { return { rows: [{ occupied: false, elevated: false, canBuildSchema: true }] }; }
  async end() {}
} }));

vi.mock("../lib/restore/staging", async () => {
  const { readTarGzEntries } = await import("../lib/restore/archive");
  const { validateBackupArchive } = await import("../lib/restore/validate");
  return { stagedRestore: vi.fn(async ({ archivePath }: { archivePath: string }) => {
    const v = validateBackupArchive(await readTarGzEntries(archivePath));
    if (!v.ok) throw new Error(v.errors.join("; "));
    expect(v.manifest.documents).toHaveLength(0);
    return { ok: true, verification: { tablesCount: 1 }, documentsVerified: 0 };
  }) };
});

const keys = generateKeyPairSync("ed25519");
const key = { source: "classic-test-exporter", keyId: "k1", publicKey: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64url") };
const env = {
  DATABASE_ENVIRONMENT: "test",
  DATABASE_URL: "postgres://owner@127.0.0.1:54355/trial",
  DOCUMENTS_DIR: "/private/documents",
  DEVICE_RESTORE_PRIVATE_TARGET: "true",
  DEVICE_RESTORE_ENABLED: "true",
  DEVICE_RESTORE_TRUSTED_SIGNING_KEYS: JSON.stringify([key]),
  DEVICE_RESTORE_DATABASE_URL: "postgres://restore@127.0.0.1:54356/aqlan_restore_trial",
};
const dirs: string[] = [];
async function fresh() { const root = await mkdtemp(path.join(tmpdir(), "fake-classic-signed-")); dirs.push(root); return root; }
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });
it("selects two genuine signed one-file archives with different dates against the same trust configuration", async () => {
  const out = await fresh();
  for (const date of ["2025-01-01T00:00:00Z", "2026-12-15T01:20:00Z"]) {
    const root = await fresh();
    const config = deviceRestoreConfig({ ...env, DEVICE_RESTORE_PRIVATE_DIR: root })!;
    const sql = Buffer.from("BEGIN;\nCREATE TABLE example (id integer);\nCOMMIT;\n");
    const gz = tarGzBytes([
      { name: "database.sql", data: sql },
      { name: "manifest.json", data: Buffer.from(JSON.stringify({
        format: "aqlan-full-backup", version: 1, createdAt: date, documents: [],
        databaseSha256: createHash("sha256").update(sql).digest("hex"), databaseBytes: sql.byteLength,
      })) },
    ]);
    const source = path.join(out, date.slice(0, 10) + ".tar.gz");
    const bundle = source.replace(".tar.gz", ".aqlanrestore");
    await writeFile(source, gz);
    await wrapTrustedDeviceExport(source, bundle, key, keys.privateKey);
    const picked = await splitDeviceArchive(new File([new Uint8Array(await readFile(bundle))], path.basename(bundle)));
    expect(Buffer.from(await picked.archive.arrayBuffer())).toEqual(gz);
    const started = await startDeviceRestore(config, 12, picked.archive.size, picked.proof);
    // The final chunk is intentionally partial; its end excludes the proof and prefix.
    const end = deviceArchiveChunkEnd(picked.archive, 0, 1024 * 1024);
    expect(end).toBe(gz.byteLength);
    const uploaded = await sendDeviceRestoreChunk(config, 12, started.id!, 0,
      Buffer.from(await picked.archive.slice(0, end).arrayBuffer()));
    expect(uploaded.received).toBe(end);
    const proveOwner = vi.fn(async () => {});
    expect(await runDeviceRestore(config, 12, started.id!, proveOwner)).toMatchObject({ phase: "complete" });
    expect(proveOwner).toHaveBeenCalledOnce();
  }
});

it("requires a recognized source key or an explicitly configured legacy pin", async () => {
  const root = await fresh();
  const settings = { ...env, DEVICE_RESTORE_PRIVATE_DIR: root };
  const config = deviceRestoreConfig(settings)!;
  await expect(startDeviceRestore(config, 12, 48)).rejects.toMatchObject({ status: 422 });
  expect(deviceRestoreConfig({ ...settings, DEVICE_RESTORE_TRUSTED_SIGNING_KEYS: "[]" })).toBeNull();
  expect(deviceRestoreConfig({ ...settings,
    DEVICE_RESTORE_TRUSTED_SIGNING_KEYS: JSON.stringify([key, key]),
  })).toBeNull();
});

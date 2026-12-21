import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { DEVICE_RESTORE_CHUNK_BYTES, deviceRestoreConfig } from "../lib/restore/device-policy";
import { recoveryTargetKey, selectedEnvironment } from "../lib/restore/selection.mjs";
import { approveDeviceSelection, revertDeviceSelection, cancelDeviceRestoreUpload, deviceRestoreStatus, runDeviceRestore, sendDeviceRestoreChunk, startDeviceRestore } from "../lib/restore/device";
import { readTarGzEntries } from "../lib/restore/archive";

const pg = vi.hoisted(() => ({ connect: vi.fn(), query: vi.fn(), end: vi.fn() }));
vi.mock("pg", async (importOriginal) => ({
  ...await importOriginal<typeof import("pg")>(),
  Client: class {
    connect = pg.connect;
    query = pg.query;
    end = pg.end;
  },
}));
beforeEach(() => {
  pg.connect.mockReset().mockResolvedValue(undefined);
  pg.query.mockReset().mockResolvedValue({ rows: [{ occupied: false, elevated: false, canBuildSchema: true }] });
  pg.end.mockReset().mockResolvedValue(undefined);
});

const user = 27;
const sample = Buffer.from("synthetic archive bytes");
const base = {
  DATABASE_ENVIRONMENT: "test", DATABASE_URL: "postgres://owner@127.0.0.1:54355/trial",
  DOCUMENTS_DIR: "/private/documents", RAILWAY_VOLUME_MOUNT_PATH: "/private",
  DEVICE_RESTORE_PRIVATE_TARGET: "true", DEVICE_RESTORE_ENABLED: "true",
  DEVICE_RESTORE_TRUSTED_SHA256: createHash("sha256").update(sample).digest("hex"),
  DEVICE_RESTORE_TRUSTED_BYTES: String(sample.length), DEVICE_RESTORE_DATABASE_URL: "postgres://restore@127.0.0.1:54356/aqlan_restore_trial",
  DEVICE_RESTORE_PRIVATE_DIR: "/private/restore",
};
const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });
async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), "device-restore-qa-"));
  dirs.push(root);
  return deviceRestoreConfig({ ...base, DEVICE_RESTORE_PRIVATE_DIR: root })!;
}

it("fails closed on Production, uncertain targets, URL overrides, missing pins and shared documents", () => {
  expect(deviceRestoreConfig(base)).toBeTruthy();
  for (const bad of [
    { DATABASE_ENVIRONMENT: "production" }, { DEVICE_RESTORE_ENABLED: "false" },
    { DEVICE_RESTORE_TRUSTED_SHA256: "" }, { DEVICE_RESTORE_TRUSTED_BYTES: "0" },
    { DEVICE_RESTORE_PRIVATE_DIR: "/private/documents/restore" }, { DEVICE_RESTORE_PRIVATE_DIR: "/private" },
    { DEVICE_RESTORE_DATABASE_URL: "postgres://restore@127.0.0.1:54355/aqlan_restore_trial" },
    { DEVICE_RESTORE_DATABASE_URL: base.DEVICE_RESTORE_DATABASE_URL + "?sslmode=disable" },
    { DEVICE_RESTORE_DATABASE_URL: base.DEVICE_RESTORE_DATABASE_URL.replace("127.0.0.1", "example.com") },
    { PGHOST: "host" },
  ]) expect(deviceRestoreConfig({ ...base, ...bad })).toBeNull();
});

it("supports the recorded archive size without weakening the per-request limit", () => {
  expect(deviceRestoreConfig({ ...base, DEVICE_RESTORE_TRUSTED_BYTES: "135043129" })?.bytes).toBe(135043129);
  expect(DEVICE_RESTORE_CHUNK_BYTES).toBe(1048576);
});

it("rejects a shared directory", async () => {
  const config = await fixture();
  await chmod(config.root, 0o755);
  await expect(deviceRestoreStatus(config, user)).rejects.toMatchObject({ status: 503 });
});

it.each([
  [{ occupied: true, elevated: false, canBuildSchema: true }, "قاعدة الاستعادة المعزولة ليست فارغة"],
  [{ occupied: false, elevated: true, canBuildSchema: true }, "حساب الاستعادة غير محدود الصلاحيات"],
  [{ occupied: false, elevated: false, canBuildSchema: false }, "حساب الاستعادة لا يستطيع إنشاء مخطط البرنامج"],
] as const)("checks target readiness before creating any upload state", async (target, message) => {
  const config = await fixture();
  pg.query.mockResolvedValue({ rows: [target] });
  await expect(startDeviceRestore(config, user, config.bytes))
    .rejects.toMatchObject({ status: 409, message: expect.stringContaining(message) });
  expect(pg.end).toHaveBeenCalledOnce();
  await expect(deviceRestoreStatus(config, user)).resolves.toEqual({ phase: "idle" });
  await expect(stat(path.join(config.root, "incoming.tar.gz"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("returns a safe retryable message if readiness cannot be checked", async () => {
  const config = await fixture();
  pg.connect.mockRejectedValue(new Error("diagnostic details"));
  await expect(startDeviceRestore(config, user, config.bytes))
    .rejects.toMatchObject({ status: 503, message: expect.not.stringContaining("diagnostic details") });
  expect(pg.query).not.toHaveBeenCalled();
  expect(pg.end).toHaveBeenCalledOnce();
  await expect(deviceRestoreStatus(config, user)).resolves.toEqual({ phase: "idle" });
  pg.connect.mockResolvedValue(undefined);
  await expect(startDeviceRestore(config, user, config.bytes)).resolves.toMatchObject({ phase: "uploading", received: 0 });
});

it("blocks upload creation if the readiness result is missing", async () => {
  const config = await fixture();
  pg.query.mockResolvedValue({ rows: [] });
  await expect(startDeviceRestore(config, user, config.bytes)).rejects.toMatchObject({ status: 503 });
  await expect(deviceRestoreStatus(config, user)).resolves.toEqual({ phase: "idle" });
});

it("rechecks target after upload and before attempting import", async () => {
  const config = await fixture();
  const first = await startDeviceRestore(config, user, config.bytes);
  await sendDeviceRestoreChunk(config, user, first.id!, 0, sample);
  pg.query.mockResolvedValue({ rows: [{ occupied: true, elevated: false, canBuildSchema: true }] });
  const proveOwner = vi.fn();
  await expect(runDeviceRestore(config, user, first.id!, proveOwner)).resolves.toMatchObject({
    phase: "failed", reason: expect.stringContaining("قاعدة الاستعادة المعزولة ليست فارغة"),
  });
  expect(proveOwner).toHaveBeenCalledOnce();
  expect(pg.query).toHaveBeenCalledTimes(2);
  await expect(stat(path.join(config.root, `documents-${first.id}`))).rejects.toMatchObject({ code: "ENOENT" });
});

it("resumes only the same owner's upload and cancels just the temporary input", async () => {
  const config = await fixture();
  const bytes = Buffer.alloc(DEVICE_RESTORE_CHUNK_BYTES, 1);
  config.bytes = bytes.length + sample.length;
  const first = await startDeviceRestore(config, user, config.bytes);
  await expect(startDeviceRestore(config, user + 1, config.bytes)).rejects.toMatchObject({ status: 409 });
  await expect(sendDeviceRestoreChunk(config, user + 1, first.id!, 0, bytes)).rejects.toMatchObject({ status: 409 });
  const multiple = await Promise.allSettled([
    sendDeviceRestoreChunk(config, user, first.id!, 0, bytes),
    sendDeviceRestoreChunk(config, user, first.id!, 0, bytes),
  ]);
  expect(multiple.filter((res) => res.status === "fulfilled")).toHaveLength(1);
  expect(await startDeviceRestore(config, user, config.bytes)).toMatchObject({ id: first.id, received: bytes.length });
  await expect(sendDeviceRestoreChunk(config, user, first.id!, bytes.length, sample.subarray(1))).rejects.toMatchObject({ status: 400 });
  expect(await sendDeviceRestoreChunk(config, user, first.id!, bytes.length, sample)).toEqual({ received: config.bytes });
  expect(await cancelDeviceRestoreUpload(config, user, first.id!)).toEqual({ phase: "idle" });
  await expect(stat(path.join(config.root, "incoming.tar.gz"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("rejects wrong archive bytes before opening the target or rechecking authority", async () => {
  const config = await fixture();
  const first = await startDeviceRestore(config, user, config.bytes);
  await sendDeviceRestoreChunk(config, user, first.id!, 0, Buffer.alloc(config.bytes, 8));
  const proveOwner = vi.fn();
  await expect(runDeviceRestore(config, user, first.id!, proveOwner)).rejects.toMatchObject({ status: 422 });
  expect(proveOwner).not.toHaveBeenCalled();
  expect(await deviceRestoreStatus(config, user)).toMatchObject({ phase: "uploading", received: 0 });
});

it("allows another unpinned file after malformed input without occupying an empty target", async () => {
  const config = { ...await fixture(), portable: true, digest: "", bytes: 0 };
  const digest = createHash("sha256").update(sample).digest("hex");
  const first = await startDeviceRestore(config, user, sample.length, undefined, digest);
  await sendDeviceRestoreChunk(config, user, first.id!, 0, sample);
  await expect(startDeviceRestore(config, user, sample.length, undefined, "1".repeat(64)))
    .rejects.toMatchObject({ status: 409 });
  await expect(runDeviceRestore(config, user, first.id!, async () => {})).rejects.toMatchObject({ status: 422 });
  expect(await deviceRestoreStatus(config, user)).toEqual({ phase: "idle" });
  const next = await startDeviceRestore(config, user, sample.length + 1, undefined, "1".repeat(64));
  expect(next).toMatchObject({ phase: "uploading", received: 0 });
  expect(next.id).not.toBe(first.id);
});

it("bounds expanded archive size", async () => {
  const config = await fixture();
  const archive = path.join(config.root, "synthetic.tar.gz");
  await writeFile(archive, gzipSync(Buffer.alloc(2048)));
  await expect(readTarGzEntries(archive, 1024)).rejects.toThrow("Expanded backup exceeds restore limit.");
});

it("requires a dedicated CA for a separate private hosted restore without changing live TLS", () => {
  const mainCa = "-----BEGIN CERTIFICATE-----\nSYNTHETIC-APP-ANCHOR\n-----END CERTIFICATE-----";
  const restoreCa = "-----BEGIN CERTIFICATE-----\nSYNTHETIC-RESTORE-ANCHOR\n-----END CERTIFICATE-----";
  const hosted = { ...base, DATABASE_ENVIRONMENT: undefined,
    RAILWAY_PROJECT_ID: "experimental-project", AQLAN_TRIAL_RAILWAY_PROJECT_ID: "experimental-project",
    RAILWAY_ENVIRONMENT_ID: "experimental-environment", DEVICE_RESTORE_RAILWAY_ENVIRONMENT_ID: "experimental-environment",
    PGSSL_ROOT_CERT_PEM: mainCa,
    DATABASE_URL: "postgresql://app@active.railway.internal/clinic",
    DEVICE_RESTORE_DATABASE_URL: "postgresql://restore@isolated.railway.internal/aqlan_restore_trial" };
  vi.stubEnv("PGSSL_ROOT_CERT_PEM", mainCa);
  try {
    expect(deviceRestoreConfig(hosted)).toBeNull();
    expect(deviceRestoreConfig({ ...hosted, DEVICE_RESTORE_TLS_ROOT_CERT_PEM: restoreCa })?.tls)
      .toEqual({ rootCertPem: restoreCa });
    for (const wrong of [
      { DEVICE_RESTORE_RAILWAY_ENVIRONMENT_ID: "other-env" },
      { DEVICE_RESTORE_RAILWAY_ENVIRONMENT_ID: undefined },
      { RAILWAY_PROJECT_ID: "other-project" },
      { RAILWAY_PROJECT_ID: "7f3b5a7b-4508-4b7f-be3d-ad268fc5675a", AQLAN_TRIAL_RAILWAY_PROJECT_ID: "7f3b5a7b-4508-4b7f-be3d-ad268fc5675a" },
      { DATABASE_ENVIRONMENT: "production" },
      { DATABASE_ENVIRONMENT: "test" },
      { DEVICE_RESTORE_TLS_ROOT_CERT_PEM: mainCa },
    ]) {
      expect(deviceRestoreConfig({ ...hosted, DEVICE_RESTORE_TLS_ROOT_CERT_PEM: restoreCa, ...wrong })).toBeNull();
    }
    expect(process.env.PGSSL_ROOT_CERT_PEM).toBe(mainCa);
  } finally { vi.unstubAllEnvs(); }
});

it.skipIf(process.platform === "win32")("requires a matching verified owner, persists the decision, and reverses it without a database drop", async () => {
  const { root } = await fixture();
  const project = "2e4d5c88-e954-45b2-b714-b17d497ada4e";
  const trial = "aaa30ab0-259a-4799-949c-49aac83f3f32";
  const env = {
    ...base, RAILWAY_PROJECT_ID: project, AQLAN_TRIAL_RAILWAY_PROJECT_ID: project,
    RAILWAY_ENVIRONMENT_ID: trial, DEVICE_RESTORE_RAILWAY_ENVIRONMENT_ID: trial,
    RAILWAY_SERVICE_ID: "97fafe21-529e-48dd-baa5-b3e5a876362a", RAILWAY_ENVIRONMENT_NAME: "classic-test",
    DATABASE_ENVIRONMENT: "staging", SESSION_SECRET: "x".repeat(44),
    DEVICE_RESTORE_TLS_ROOT_CERT_PEM: "-----BEGIN CERTIFICATE-----\nSYNTHETIC-RESTORE-ANCHOR\n-----END CERTIFICATE-----",
    DATABASE_URL: "postgresql://app@original.railway.internal/clinic",
    DEVICE_RESTORE_DATABASE_URL: "postgresql://restore@isolated.railway.internal/aqlan_restore_trial",
    DEVICE_RESTORE_TRUSTED_BYTES: undefined, DEVICE_RESTORE_TRUSTED_SHA256: undefined,
    DEVICE_RESTORE_PRIVATE_DIR: root, RAILWAY_VOLUME_MOUNT_PATH: path.dirname(root),
  };
  const config = deviceRestoreConfig(env)!;
  expect(config).toMatchObject({ portable: true, bytes: 0 });
  const id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const check = async () => ({ id: user, username: "fixture", password_hash: "fixture", permissions: null });
  const state = { phase: "complete", eligible: true, actorId: user, id, patients: 1, invoices: 2,
    portableBytes: sample.length, archiveSha256: base.DEVICE_RESTORE_TRUSTED_SHA256,
    targetKey: recoveryTargetKey(config.url, config.tls?.rootCertPem) };
  await mkdir(path.join(root, "documents-" + id), { mode: 0o700 });
  await writeFile(path.join(root, "state.json"), JSON.stringify(state));
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  try {
    await expect(approveDeviceSelection(config, user + 1, id, check)).rejects.toMatchObject({ status: 409 });
    expect(pg.connect).not.toHaveBeenCalled();
    const summary = { rows: [{ patients: 1, invoices: 2, extra: false, conflict: false }] };
    pg.query.mockResolvedValueOnce({}).mockResolvedValueOnce({}).mockResolvedValueOnce(summary).mockResolvedValueOnce({ rowCount: 0 });
    await expect(approveDeviceSelection(config, user, id, check)).rejects.toMatchObject({ status: 409 });
    expect(await selectedEnvironment(env)).toBeNull();
    pg.query.mockResolvedValueOnce({}).mockResolvedValueOnce({}).mockResolvedValueOnce(summary).mockResolvedValueOnce({ rowCount: 1 });
    expect(await approveDeviceSelection(config, user, id, check)).toMatchObject({ approved: true });
    expect(await selectedEnvironment(env)).toMatchObject({ DEVICE_RESTORE_ACTIVE_ID: id });
    vi.stubEnv("DEVICE_RESTORE_ACTIVE_ID", id);
    await expect(revertDeviceSelection(user, id, check)).resolves.toEqual({ rollbackPending: true });
    expect(await selectedEnvironment(env)).toBeNull();
    expect(pg.query.mock.calls.map(call => call[0]).join("\n")).not.toMatch(/\b(DROP|TRUNCATE|DELETE)\b/i);
  } finally { vi.unstubAllEnvs(); }
});

it("rechecks failed portable sessions on the same target before retry and preserves any occupied target", async () => {
  const config = { ...await fixture(), portable: true };
  const first = await startDeviceRestore(config, user, sample.length, undefined, config.digest);
  await sendDeviceRestoreChunk(config, user, first.id!, 0, sample);
  pg.query.mockResolvedValue({ rows: [{ occupied: true, elevated: false, canBuildSchema: true }] });
  const result = await runDeviceRestore(config, user, first.id!, async () => {});
  expect(result).toMatchObject({ phase: "failed", reason: expect.stringContaining("ليست فارغة") });
  await expect(startDeviceRestore(config, user, sample.length, undefined, config.digest)).rejects.toMatchObject({ status: 409 });
  pg.query.mockResolvedValue({ rows: [{ occupied: false, elevated: false, canBuildSchema: true }] });
  expect(await deviceRestoreStatus(config, user)).toEqual({ phase: "idle" });
  const next = await startDeviceRestore(config, user, sample.length, undefined, config.digest);
  expect(next).toMatchObject({ phase: "uploading", received: 0 });
  expect(next.id).not.toBe(first.id);
});

import { expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Client } from "pg";
import { insertStatement, sequenceResets } from "../lib/backup";
import { patientNumberSequenceRestoreSql } from "../lib/patient-numbering-backup";
import { portableRows, replayPortableRows } from "../lib/restore/portable";
import { authorizeSelection, selectedEnvironment, recoveryTargetKey } from "../lib/restore/selection.mjs";

const name = "اسم 'تجريبي';\nCOMMIT;\n-- وصف";
const user = insertStatement("users", ["id", "display_name"], { id: 11, display_name: name });
const backup = (body: string) => Buffer.from("BEGIN;\n-- users (1)\n" + user + "\n" + body + "\nCOMMIT;\n");

it("loads the Mini writer format with literal multilingual text and bound parameters", async () => {
  const plan = portableRows(backup(sequenceResets(["users"])[0]));
  const query = vi.fn().mockResolvedValueOnce({ rows: [{ t: "users", c: "id" }, { t: "users", c: "display_name" }] })
    .mockResolvedValue({ rowCount: 1 });
  await replayPortableRows({ query } as unknown as Client, plan);
  expect(query.mock.calls[1][0]).toContain("VALUES ($1,$2)");
  expect(query.mock.calls[1][0]).not.toContain(name);
  expect(query.mock.calls[1][1]).toEqual(["11", name]);
  expect(query.mock.calls[2][0]).toBe(sequenceResets(["users"])[0]);
});

it("recognizes Classic sequence metadata and never infers a writer from a Mini backup", () => {
  const floor = patientNumberSequenceRestoreSql("8001", true);
  const writer = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const plan = portableRows(backup(floor + "\nSELECT aqlan_hold_restored_numbering('" + writer + "'::uuid);"));
  expect(plan).toMatchObject({ floor, writer });
  expect(portableRows(backup(""))).toMatchObject({ floor: "", writer: null });
});

it.each([
  "SELECT 123;",
  "INSERT INTO patients (\"id\") VALUES (1 + 1);",
  "INSERT INTO users (\"is_owner\") VALUES (TRUE);",
  "UPDATE patients SET id = 1 WHERE id = 2;",
  "INSERT INTO patient_number_writer (\"id\") VALUES (1);",
  "INSERT INTO users (\"id\", \"id\") VALUES (1, 2);",
])("rejects commands and unsupported row shapes before replay (%s)", sql => {
  expect(() => portableRows(backup(sql))).toThrow();
});

it.skipIf(process.platform === "win32")("switches one verified database/document pair at startup and can return to the original", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "classic-selection-"));
  const id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const docs = path.join(root, "documents-" + id);
  const project = "2e4d5c88-e954-45b2-b714-b17d497ada4e";
  const trial = "aaa30ab0-259a-4799-949c-49aac83f3f32";
  const url = "postgres://fixture@private.railway.internal/aqlan_restore_test";
  const env = {
    RAILWAY_PROJECT_ID: project, AQLAN_TRIAL_RAILWAY_PROJECT_ID: project,
    RAILWAY_ENVIRONMENT_ID: trial, DEVICE_RESTORE_RAILWAY_ENVIRONMENT_ID: trial,
    RAILWAY_SERVICE_ID: "97fafe21-529e-48dd-baa5-b3e5a876362a", RAILWAY_ENVIRONMENT_NAME: "classic-test",
    DEVICE_RESTORE_PRIVATE_TARGET: "true", DEVICE_RESTORE_ENABLED: "true", SESSION_SECRET: "x".repeat(45),
    DATABASE_URL: "postgres://fixture@original.railway.internal/aqlan_center_trial",
    DOCUMENTS_DIR: path.join(tmpdir(), "original"), RAILWAY_VOLUME_MOUNT_PATH: path.dirname(root),
    DEVICE_RESTORE_PRIVATE_DIR: root, DEVICE_RESTORE_TLS_ROOT_CERT_PEM: "fixture", DEVICE_RESTORE_DATABASE_URL: url,
  };
  const state = { phase: "complete", eligible: true, portableBytes: 12, actorId: 11, id,
    archiveSha256: "0".repeat(64), approvedAt: new Date().toISOString(), targetKey: recoveryTargetKey(url, "fixture") };
  const save = (value: object) => writeFile(path.join(root, "state.json"), JSON.stringify(value));
  try {
    await mkdir(docs, { mode: 0o700 });
    await save(state);
    expect(await selectedEnvironment(env)).toBeNull();
    expect(() => authorizeSelection(env, { ...state, phase: "failed" })).toThrow();
    expect(() => authorizeSelection({ ...env, DATABASE_ENVIRONMENT: "production" }, state)).toThrow();
    const decision = authorizeSelection(env, state);
    await save(decision);
    const active = await selectedEnvironment(env);
    expect(active).toMatchObject({ DATABASE_URL: url, DOCUMENTS_DIR: docs, DEVICE_RESTORE_ACTIVE_ID: id, CLINIC_OWNER_USER_ID: "11" });
    expect(active?.SESSION_SECRET).not.toEqual(env.SESSION_SECRET);
    const launch = () => JSON.parse(execFileSync(process.execPath, ["--import", "./scripts/start-classic-recovery.mjs",
      "-e", "console.log(JSON.stringify([process.env.DATABASE_URL,process.env.DOCUMENTS_DIR,process.env.DATABASE_SCHEMA_MODE]))"],
      { env: { ...env, NODE_ENV: "test" }, encoding: "utf8" }));
    expect(launch()).toEqual([url, docs, "migrations"]);
    expect(await selectedEnvironment({ ...env, DEVICE_RESTORE_FORCE_ORIGINAL: "true" })).toBeNull();
    await expect(selectedEnvironment({ ...env, DEVICE_RESTORE_DATABASE_URL: url + "2" })).rejects.toThrow();
    await save({ ...decision, actorId: 12 });
    await expect(selectedEnvironment(env)).rejects.toThrow();
    await save({ ...decision, approved: false });
    expect(launch()).toEqual([env.DATABASE_URL, env.DOCUMENTS_DIR, null]);
    expect(await selectedEnvironment(env)).toBeNull();
  } finally { await rm(root, { recursive: true, force: true }); }
});

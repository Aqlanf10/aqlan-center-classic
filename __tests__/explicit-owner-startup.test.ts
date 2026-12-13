import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { ensureSchema, getPool, resetPoolForTesting } from "../lib/db";
import { readExplicitOwner } from "../lib/verified-owner-binding";
import { listAllStaffAccessSnapshots, resolveVerifiedOwnerBinding } from "../lib/staff-access-server";
import { isSessionTrueOwner } from "../lib/ortho-privacy-db";
import { verifySovereignOwnerOnClient } from "../lib/patient-numbering-authority";
import { applyRuntimeMigrationFiles, checksumOf, loadMigrationFiles, migrate } from "../lib/migrations";
import { ORTHO_PRIVACY_PERMISSIONS_SQL } from "../lib/ortho-phase2-schema";

const originalDigest = "eca0ea806e0d69ae68b6796afa0f93e597e5cc936b6bb32d0aa58a54eaa7e86e";
const ids: number[] = [];
beforeAll(async () => {
  vi.stubEnv("USE_LOCAL_DB", "true"); vi.stubEnv("NODE_ENV", "test"); vi.stubEnv("RAILWAY_PROJECT_ID", "");
  vi.stubEnv("SKIP_SEED", "true"); vi.stubEnv("CLINIC_OWNER_USER_ID", "");
  const db = getPool();
  const files=await loadMigrationFiles();
  await migrate(db,{apply:true,files:files.filter(file=>file.version<"0095")});
  for (const username of ["fixture_first_admin", "fixture_second_admin"]) {
    const r = await db.query<{id: number}>("INSERT INTO users(username, display_name, role, password_hash, is_active) VALUES ($1,$1,'admin','synthetic',true) RETURNING id", [username]);
    ids.push(r.rows[0].id);
  }
  const original=await readFile("__tests__/fixtures/experimental-registry/original-studio-0095.sql","utf8");
  expect(checksumOf(original)).toBe(originalDigest);
  const canonical=files.find(f=>f.version==="0095")!;
  await applyRuntimeMigrationFiles(db,[{...canonical,sql:original,checksum:checksumOf(original)}]);
  await ensureSchema();
}, 120000);
afterAll(async () => { await resetPoolForTesting(); vi.unstubAllEnvs(); });
const session = (n: number) => ({userId: ids[n], username: ["fixture_first_admin", "fixture_second_admin"][n], role: "admin" as const, expiresAt: 4102444800000});
async function assertState(first: boolean, second: boolean) {
  expect((await listAllStaffAccessSnapshots()).filter(x => x.isOwner).map(x => x.userId)).toEqual(first ? [ids[0]] : second ? [ids[1]] : []);
  for (const [n, allowed] of [first,second].entries()) {
    expect(await verifySovereignOwnerOnClient(getPool(), session(n))).toBe(allowed);
    expect(await isSessionTrueOwner(session(n))).toBe(allowed);
  }
}
it("no existing admin (including the earliest) is elevated; legacy provenance stays inert and history is preserved", async () => {
  const db = getPool();
  const file = (await loadMigrationFiles()).find(f => f.version === "0095")!;
  expect(ORTHO_PRIVACY_PERMISSIONS_SQL).toBe(await readFile("migrations/0095_ortho_privacy_permissions.sql", "utf8"));
  await db.query(ORTHO_PRIVACY_PERMISSIONS_SQL);
  // This historic release wrote the flag. Its genuine receipt and that flag
  // survive the upgrade, while the new server grants neither administrator ownership.
  expect((await db.query("SELECT id FROM users WHERE is_owner IS TRUE")).rows).toEqual([{id:ids[0]}]);
  expect(await resolveVerifiedOwnerBinding()).toBeNull();
  await assertState(false,false);
  expect((await db.query("SELECT * FROM staff_owner_bindings")).rows).toEqual([]);
  await db.query("INSERT INTO staff_owner_bindings (singleton_id,owner_user_id,verified_by) VALUES (1,$1,'bootstrap:earliest_admin')", [ids[0]]);
  const before = (await db.query("SELECT to_jsonb(s)::text AS snapshot FROM staff_owner_bindings s")).rows;
  await assertState(false,false);
  for (const marker of [null, "unknown", "manual", "insurance-e2e", " ", "bootstrap:earliest_admin"]) {
    await db.query("UPDATE staff_owner_bindings SET verified_by=$1", [marker]);
    expect(await readExplicitOwner(db)).toBeNull();
  }
  expect((await db.query("SELECT to_jsonb(s)::text AS snapshot FROM staff_owner_bindings s")).rows).toEqual(before);
  expect(await applyRuntimeMigrationFiles(db, [file])).toEqual([]);
  expect((await db.query("SELECT checksum FROM schema_migrations WHERE version='0095'")).rows[0].checksum).toBe(originalDigest);
  const unexpected=file.sql+"\n-- synthetic unknown release";
  await expect(applyRuntimeMigrationFiles(db,[{...file,sql:unexpected,checksum:checksumOf(unexpected)}])).rejects.toThrow("REGISTRY_MISMATCH");
  expect((await db.query("SELECT checksum FROM schema_migrations WHERE version='0095'")).rows[0].checksum).toBe(originalDigest);
  await db.query("UPDATE staff_owner_bindings SET owner_user_id=$1, verified_by='operator:isolated-insurance-e2e' WHERE singleton_id=1", [ids[1]]);
  await assertState(false,true);
  expect(await verifySovereignOwnerOnClient(db, {...session(0),username:session(1).username})).toBe(false);
  expect(await isSessionTrueOwner({...session(1),username:session(0).username})).toBe(false);
  await db.query("UPDATE users SET is_active=false WHERE id=$1",[ids[1]]);
  await assertState(false,false);
  vi.stubEnv("CLINIC_OWNER_USER_ID", String(ids[0]));
  await assertState(true,false);
  vi.stubEnv("CLINIC_OWNER_USER_ID","not-an-id"); await assertState(false,false);
},120000);

import assert from "node:assert/strict";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { inspectOwnerSetupReceipt } from "./governance-owner-setup-receipt.mjs";

const env = "a".repeat(64);
const no = reasons => ({ receiptMatched: false, cutoverAuthorized: false, reasons });
test("negative prerequisites avoid any inspection", async () => {
  const client = { query() { assert.fail("unexpected database read"); } };
  assert.deepEqual(await inspectOwnerSetupReceipt(client), no(["ISOLATED_TARGET_REQUIRED"]));
  assert.deepEqual(await inspectOwnerSetupReceipt(client, { expectedDatabase: "synthetic" }), no(["VERIFIED_ENVIRONMENT_REQUIRED"]));
});

test("read-only PostgreSQL evidence requires an exact consumed, nonrevoked, target-bound owner receipt", async () => {
  const db = new PGlite();
  try {
    const { rows: [{ database }] } = await db.query("SELECT current_database() AS database");
    const options = { expectedDatabase: database, expectedEnvironmentFingerprint: env };
    const inspect = (overrides = {}) => inspectOwnerSetupReceipt(db, { ...options, ...overrides });
    assert.deepEqual(await inspect({ expectedDatabase: "wrong" }), no(["TARGET_OR_READ_ONLY_MISMATCH"]));
    assert.deepEqual(await inspect(), no(["OWNER_SETUP_SCHEMA_MISSING"]));
    await db.exec(`
      CREATE TABLE public.users (id integer PRIMARY KEY, username text, is_active boolean, role text);
      CREATE TABLE public.staff_owner_bindings (singleton_id integer, owner_user_id integer, binding_version text, verified_at timestamptz, verified_by text);
      CREATE TABLE public.staff_owner_setup_tokens (target_user_id integer, target_username text, consumed_by_user_id integer, environment_fingerprint text, binding_version text, issued_by text, consumed_at timestamptz, created_at timestamptz, expires_at timestamptz, revoked_at timestamptz);
      INSERT INTO public.users VALUES (1,'synthetic-owner',true,'admin'),(2,'synthetic-other',true,'admin');
      INSERT INTO public.staff_owner_bindings VALUES (1,1,'test-v1','2026-12-10 10:02Z','operator:synthetic');
      INSERT INTO public.staff_owner_setup_tokens VALUES (1,'synthetic-owner',1,repeat('a',64),'test-v1','operator:synthetic','2026-12-10 10:02Z','2026-12-10 10:00Z','2026-12-10 10:04Z',NULL);
    `);
    assert.deepEqual(await inspect(), { receiptMatched: true, cutoverAuthorized: false, reasons: [] });
    assert.deepEqual(await inspect({ expectedEnvironmentFingerprint: "b".repeat(64) }), no(["OWNER_SETUP_RECEIPT_UNVERIFIED"]));
    for (const [bad, undo] of [
      ["UPDATE public.staff_owner_setup_tokens SET consumed_by_user_id=2", "UPDATE public.staff_owner_setup_tokens SET consumed_by_user_id=1"],
      ["UPDATE public.staff_owner_setup_tokens SET revoked_at=now()", "UPDATE public.staff_owner_setup_tokens SET revoked_at=NULL"],
      ["UPDATE public.staff_owner_setup_tokens SET expires_at='2026-12-10 10:01Z'", "UPDATE public.staff_owner_setup_tokens SET expires_at='2026-12-10 10:04Z'"],
      ["UPDATE public.staff_owner_setup_tokens SET consumed_at=NULL", "UPDATE public.staff_owner_setup_tokens SET consumed_at='2026-12-10 10:02Z'"],
      ["UPDATE public.staff_owner_bindings SET verified_by='owner-proof:other'", "UPDATE public.staff_owner_bindings SET verified_by='operator:synthetic'"],
      ["UPDATE public.users SET is_active=false WHERE id=1", "UPDATE public.users SET is_active=true WHERE id=1"],
      ["UPDATE public.users SET username='changed' WHERE id=1", "UPDATE public.users SET username='synthetic-owner' WHERE id=1"],
    ]) {
      await db.exec(bad);
      assert.deepEqual(await inspect(), no(["OWNER_SETUP_RECEIPT_UNVERIFIED"]), bad);
      await db.exec(undo); // also proves the preflight did not leave a read-only transaction open
    }
    await db.exec("INSERT INTO public.staff_owner_setup_tokens SELECT * FROM public.staff_owner_setup_tokens");
    assert.deepEqual(await inspect(), no(["OWNER_SETUP_RECEIPT_UNVERIFIED"]));
  } finally {
    await db.close();
  }
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { inspectRehearsalIdentity } from "./governance-rehearsal-gate.mjs";

const target = [{ database: "test_rehearsal", read_only: true }];
const tables = [{ control: true, registry: true, bindings: true, accounts: true }];
const ready = [{ active: true, ready: true, aligned: true, owner_binding_matches: true }];
function fake(...answers) {
  const calls = [];
  return { calls, async query(sql) {
    calls.push(sql);
    if (/^BEGIN/.test(sql)) return { rows: [] };
    if (sql === "ROLLBACK") {
      if (answers[0] instanceof Error) throw answers[0];
      return { rows: [] };
    }
    assert.match(sql, /^SELECT\b/);
    const rows = answers.shift();
    if (rows instanceof Error) throw rows;
    return { rows };
  }};
}

test("requires an explicit isolated target and does not query otherwise", async () => {
  const c = fake();
  assert.deepEqual((await inspectRehearsalIdentity(c, "")).reasons, ["ISOLATED_TARGET_REQUIRED"]);
  assert.equal(c.calls.length, 0);
});

test("wrong destination stops before schema inspection", async () => {
  const c = fake(target);
  assert.deepEqual((await inspectRehearsalIdentity(c, "other")).reasons, ["TARGET_OR_READ_ONLY_MISMATCH"]);
  assert.equal(c.calls.length, 3);
  assert.equal(c.calls.at(-1), "ROLLBACK");
});

test("rejects a session that is not read-only", async () => {
  const c = fake([{ ...target[0], read_only: false }]);
  assert.equal((await inspectRehearsalIdentity(c, "test_rehearsal")).prerequisitesPass, false);
  assert.equal(c.calls.length, 3);
});

test("missing authority tables block without trying to query them", async () => {
  const c = fake(target, [{ control: false, registry: false }]);
  assert.deepEqual((await inspectRehearsalIdentity(c, "test_rehearsal")).reasons, ["CONTROL_MISSING", "REGISTRY_MISSING"]);
  assert.equal(c.calls.length, 4);
});

test("missing singleton blocks", async () => {
  const c = fake(target, tables, []);
  assert.deepEqual((await inspectRehearsalIdentity(c, "test_rehearsal")).reasons, ["CONTROL_OR_REGISTRY_STATE_MISSING"]);
});

test("active flags alone do not excuse mismatched provenance", async () => {
  const c = fake(target, tables, [{ ...ready[0], aligned: false }]);
  assert.deepEqual((await inspectRehearsalIdentity(c, "test_rehearsal")).reasons, ["PROVENANCE_UNALIGNED"]);
});

test("quarantined control and unfinished registry are separate blockers", async () => {
  const c = fake(target, tables, [{ active: false, ready: false, aligned: true }]);
  assert.deepEqual((await inspectRehearsalIdentity(c, "test_rehearsal")).reasons, ["CONTROL_NOT_ACTIVE", "REGISTRY_NOT_READY"]);
});

test("missing owner tables stop before reading identity state", async () => {
  for (const missing of ["bindings", "accounts"]) {
    const c = fake(target, [{ ...tables[0], [missing]: false }]);
    assert.deepEqual((await inspectRehearsalIdentity(c, "test_rehearsal")).reasons, ["OWNER_BINDING_SCHEMA_MISSING"]);
    assert.equal(c.calls.length, 4);
  }
});

test("a coherent ready state still requires the currently sealed active owner binding", async () => {
  for (const owner_binding_matches of [false, null, undefined]) {
    const c = fake(target, tables, [{ ...ready[0], owner_binding_matches }]);
    assert.deepEqual(await inspectRehearsalIdentity(c, "test_rehearsal"), {
      prerequisitesPass: false, cutoverAuthorized: false, reasons: ["OWNER_BINDING_UNVERIFIED"],
    });
  }
});

test("passing prerequisites never grants cutover authority", async () => {
  const c = fake(target, tables, ready);
  assert.deepEqual(await inspectRehearsalIdentity(c, "test_rehearsal"), { prerequisitesPass: true, cutoverAuthorized: false, reasons: [] });
  assert.equal(c.calls.at(-1), "ROLLBACK");
});

test("query errors are withheld and cause rollback", async () => {
  const c = fake(target, new Error("private database details"));
  assert.deepEqual((await inspectRehearsalIdentity(c, "test_rehearsal")).reasons, ["INSPECTION_FAILED"]);
  assert.equal(c.calls.at(-1), "ROLLBACK");
});

test("transaction cleanup failure suppresses positive evidence", async () => {
  const c = fake(target, tables, ready, new Error("connection lost"));
  assert.deepEqual((await inspectRehearsalIdentity(c, "test_rehearsal")).reasons, ["TRANSACTION_CLEANUP_FAILED"]);
});

test("actual SQL verifies the linked owner, denies mismatches and leaves each transaction closed", async () => {
  const db = new PGlite();
  try {
    const { rows: [{ database }] } = await db.query("SELECT current_database() AS database");
    await db.exec(`
      CREATE TABLE public.staff_authority_control (singleton boolean, state text, realm_id text, binding_epoch bigint, owner_user_id integer);
      CREATE TABLE public.staff_identity_state (singleton boolean, status text, realm_id uuid, ready_control_epoch bigint, ready_owner_subject_id uuid);
      CREATE TABLE public.staff_identity_current (user_id integer, subject_id uuid);
      CREATE TABLE public.users (id integer, is_active boolean, role text, authorization_mode text);
      INSERT INTO public.staff_authority_control VALUES (true,'active','d08196ed-d017-47dc-85ea-fbe68b2ffa7e',1,1);
      INSERT INTO public.staff_identity_state VALUES (true,'ready','d08196ed-d017-47dc-85ea-fbe68b2ffa7e',1,'79dd2271-7596-4adc-bad4-d4ad56ecc0d6');
      INSERT INTO public.users VALUES (1,true,'admin','canonical'), (2,true,'admin','canonical');
      INSERT INTO public.staff_identity_current VALUES (2,'79dd2271-7596-4adc-bad4-d4ad56ecc0d6'), (1,'e6b2b24f-a7b9-4be8-b692-e71c15eb98ab');
    `);
    const check = async (pass, reasons) => {
      assert.deepEqual(await inspectRehearsalIdentity(db, database), {
        prerequisitesPass: pass, cutoverAuthorized: false, reasons,
      });
      assert.equal((await db.query("SHOW transaction_read_only")).rows[0].transaction_read_only, "off");
    };
    await check(false, ["OWNER_BINDING_UNVERIFIED"]);
    await db.exec("UPDATE public.staff_identity_current SET user_id=3 WHERE user_id=1; UPDATE public.staff_identity_current SET user_id=1 WHERE user_id=2");
    await check(true, []);
    await db.exec("UPDATE public.users SET is_active=false WHERE id=1");
    await check(false, ["OWNER_BINDING_UNVERIFIED"]);
    await db.exec("UPDATE public.users SET is_active=true, authorization_mode='legacy' WHERE id=1");
    await check(false, ["OWNER_BINDING_UNVERIFIED"]);
    await db.exec("UPDATE public.users SET authorization_mode='canonical', role='doctor' WHERE id=1");
    await check(false, ["OWNER_BINDING_UNVERIFIED"]);
    await db.exec("UPDATE public.users SET role='admin' WHERE id=1; DELETE FROM public.staff_identity_current WHERE user_id=1");
    await check(false, ["OWNER_BINDING_UNVERIFIED"]);
  } finally {
    await db.close();
  }
});

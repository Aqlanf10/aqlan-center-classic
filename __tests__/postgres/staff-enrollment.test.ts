import { afterAll, beforeAll, expect, it } from 'vitest';
import { openBackupTimestampFixture } from './_backup-timestamp-fixture';
import { prepareEnrollment, commitEnrollment, inspectEnrollmentOutcome } from '../../scripts/staff-enrollment/transition.mjs';
import { readStaffEntryMode } from '../../lib/legacy-staff-schema.mjs';
import { ENROLLMENT_TARGET } from '../../scripts/staff-enrollment/approval.mjs';
import { syntheticEnrollmentApproval } from '../fixtures/staff-enrollment-approval';

let owned: Awaited<ReturnType<typeof openBackupTimestampFixture>>;
const permissions = { schemaVersion: 2, confirmation: 'owner', revision: 1, patientScope: 'none', appointmentScope: 'none', grants: {} };
const input = { projectId: ENROLLMENT_TARGET.projectId, environmentId: ENROLLMENT_TARGET.environmentId,
  serviceId: '00000000-0000-4000-8000-000000000001', databaseServiceId: '00000000-0000-4000-8000-000000000002',
  commitSha: 'a'.repeat(40), ownerUserId: 1,
  mapping: [{ userId: 1, providerPartyId: null, hrStaffIds: [1], permissions },
    { userId: 2, providerPartyId: 1, hrStaffIds: [2], permissions },
    { userId: 3, providerPartyId: null, hrStaffIds: [], permissions }],
};
beforeAll(async () => {
  owned = await openBackupTimestampFixture(process.env);
  await owned.source.query(`CREATE TABLE parties(id SERIAL PRIMARY KEY,kind TEXT,name TEXT,is_active BOOLEAN);
    CREATE TABLE users(id SERIAL PRIMARY KEY,username TEXT NOT NULL UNIQUE,display_name TEXT,password_hash TEXT,role TEXT,is_active BOOLEAN,party_id INTEGER,permissions TEXT);
    CREATE TABLE audit_log(id BIGSERIAL PRIMARY KEY,action TEXT NOT NULL,entity TEXT,entity_id TEXT,summary TEXT NOT NULL,details JSONB,actor TEXT NOT NULL,actor_role TEXT,source_ip TEXT,user_agent TEXT,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
    CREATE TABLE hr_staff(id SERIAL PRIMARY KEY,user_id INTEGER,full_name TEXT);
    CREATE TABLE staff_owner_bindings(singleton_id INTEGER,owner_user_id INTEGER,binding_version TEXT);
    CREATE TABLE staff_access_profiles(user_id INTEGER PRIMARY KEY,version INTEGER);
    INSERT INTO parties VALUES(1,'doctor','SYN doctor',TRUE);
    INSERT INTO users VALUES(1,'SYN-owner','Owner','synthetic-only','admin',TRUE,NULL,NULL),
      (2,'SYN-doctor','Doctor','synthetic-only','doctor',TRUE,1,NULL),
      (3,'SYN-reception','Reception','synthetic-only','reception',TRUE,NULL,NULL);
    INSERT INTO hr_staff VALUES(1,1,'SYN owner'),(2,2,'SYN doctor');
    INSERT INTO staff_owner_bindings VALUES(1,1,'synthetic-not-authority');`);
});
afterAll(async () => { await owned?.close(); });

it('read-only preparation retains legacy entry and rejects incomplete or changed links', async () => {
  const c = await owned.source.connect();
  try {
    await expect(prepareEnrollment(c, { ...input, mapping: input.mapping.slice(0, 1) })).rejects.toThrow('COMPLETE_MAPPING');
    await expect(prepareEnrollment(c, { ...input, mapping: input.mapping.map(m => ({ ...m, hrStaffIds: [] })) })).rejects.toThrow('LINK_MAPPING');
    const plan = await prepareEnrollment(c, input);
    expect(plan.expectedControl).toBeNull(); expect(plan.expectedIdentity).toBeNull();
    expect(await readStaffEntryMode(c)).toBe('legacy');
    expect(await inspectEnrollmentOutcome(c, plan)).toEqual({ status: 'not-committed' });
    expect(JSON.stringify(plan)).not.toContain('synthetic-only');
    await expect(commitEnrollment(c, plan, {})).rejects.toThrow('APPROVAL_REQUIRED');
    expect(await readStaffEntryMode(c)).toBe('legacy');
  } finally { c.release(); }
});

it('refuses account incarnation drift without switching entry', async () => {
  const c = await owned.source.connect();
  try {
    const plan = await prepareEnrollment(c, input);
    const approval = await syntheticEnrollmentApproval(plan);
    await c.query("UPDATE users SET display_name='SYN changed' WHERE id=3");
    await expect(commitEnrollment(c, plan, approval)).rejects.toThrow('PLAN_STALE');
    expect(await readStaffEntryMode(c)).toBe('legacy');
  } finally { c.release(); }
});

it('audit failure rolls back DDL, permissions and bindings; a fresh reviewed plan commits atomically and replays once', async () => {
  const c = await owned.source.connect();
  try {
    await c.query(`CREATE FUNCTION synthetic_audit_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic audit failure'; END $$;
      CREATE TRIGGER synthetic_audit_failure BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION synthetic_audit_failure();`);
    let plan = await prepareEnrollment(c, input);
    let approval = await syntheticEnrollmentApproval(plan);
    await expect(commitEnrollment(c, plan, approval)).rejects.toThrow('synthetic audit failure');
    expect(await readStaffEntryMode(c)).toBe('legacy');
    expect((await c.query('SELECT permissions FROM users WHERE id=1')).rows[0].permissions).toBeNull();
    await c.query('DROP TRIGGER synthetic_audit_failure ON audit_log');
    plan = await prepareEnrollment(c, input); approval = await syntheticEnrollmentApproval(plan);
    let loseCommitResponse = true;
    const unreliable = { query: async (sql: string, args?: unknown[]) => {
      const result = await c.query(sql, args);
      if (sql === 'COMMIT' && loseCommitResponse) { loseCommitResponse = false; throw new Error('synthetic lost commit response'); }
      return result;
    } };
    await expect(commitEnrollment(unreliable, plan, approval)).rejects.toThrow('synthetic lost commit response');
    expect((await inspectEnrollmentOutcome(c, plan)).status).toBe('committed');
    const result = await commitEnrollment(c, plan, approval);
    expect(result).toMatchObject({ realm_id: plan.proposedRealmId, owner_user_id: 1, replay: true });
    expect(await readStaffEntryMode(c)).toBe('canonical');
    expect(await commitEnrollment(c, plan, approval)).toEqual({ ...result, replay: true });
    expect((await c.query('SELECT count(*)::int AS n FROM staff_identity_subjects')).rows[0].n).toBe(3);
    expect((await c.query("SELECT count(*)::int AS n FROM audit_log WHERE action='staff.canonical.enroll'")).rows[0].n).toBe(1);
    expect((await c.query('SELECT user_id FROM hr_staff ORDER BY id')).rows).toEqual([{ user_id: 1 }, { user_id: 2 }]);
    expect((await c.query('SELECT party_id FROM users WHERE id=2')).rows[0].party_id).toBe(1);
    await expect(prepareEnrollment(c, input)).rejects.toThrow('MARKER_FREE_TARGET_REQUIRED');
  } finally { c.release(); }
});

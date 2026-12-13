/** Private operator command library. Never import from a route or server action. */
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readStaffEntryMode, staffLifecycleLockKey } from '../../lib/legacy-staff-schema.mjs';
import { staffIdentitySubstrateSql, FROZEN_0076_SHA256 } from '../../lib/staff-identity-substrate-schema.mjs';
import { initializeStaffIdentitySubstrate, bindStaffAccountIncarnation } from '../../lib/staff-identity-substrate.mjs';
import { staffRuntimeSchemaSql } from '../../lib/staff-runtime-schema.mjs';
import { inspectStaffRuntimeSchema } from '../../lib/staff-runtime-probe.mjs';
import { parseStaffCapabilityDocument } from '../../lib/staff-permission-envelope.ts';
import { enrollmentDigest, ENROLLMENT_TARGET, readEnrollmentApproval } from './approval.mjs';

const refuse = reason => { throw new Error(`ENROLLMENT_${reason}`); };
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const TABLES = ['users', 'parties', 'hr_staff', 'staff_owner_bindings', 'staff_access_profiles'];
const OPTIONAL = ['hr_staff_account_links', 'hr_staff_party_links'];
const sha = value => createHash('sha256').update(value).digest('hex');
const migrationLock = parseInt(sha('aqlan-center-mini:schema-migrations:v1').slice(0, 12), 16);

async function databaseIdentity(client) {
  const { rows: [row] } = await client.query(`SELECT current_database() AS name,
    (SELECT oid::text FROM pg_database WHERE datname=current_database()) AS oid,
    (SELECT system_identifier::text FROM pg_control_system()) AS cluster,
    current_setting('server_version_num') AS version`);
  if (!row || Math.floor(Number(row.version) / 10000) !== 18) refuse('POSTGRES_18_REQUIRED');
  return row;
}

/** Private snapshot: opaque digests, never password hashes or session material.
 * xmin binds legacy rows to this target's current incarnation, not just their ID.
 * HR and provider rows are preserved; no inferred or automatic relinking. */
async function snapshot(client) {
  if (await readStaffEntryMode(client) !== 'legacy') refuse('MARKER_FREE_TARGET_REQUIRED');
  const rowsByTable = {};
  for (const table of [...TABLES, ...OPTIONAL]) {
    const { rows: [exists] } = await client.query('SELECT to_regclass($1)::text AS relation', [`public.${table}`]);
    if (!exists.relation) {
      if (TABLES.includes(table)) refuse('BASE_SCHEMA_INCOMPLETE');
      rowsByTable[table] = null;
      continue;
    }
    const { rows } = await client.query(`SELECT to_jsonb(t) AS data, xmin::text AS incarnation FROM public.${table} t ORDER BY to_jsonb(t)::text`);
    rowsByTable[table] = rows;
  }
  const accounts = rowsByTable.users.map(({ data: u, incarnation }) => {
    const legacyHr = rowsByTable.hr_staff.filter(r => r.data.user_id === u.id).map(r => r.data.id);
    const linkedHr = (rowsByTable.hr_staff_account_links ?? []).filter(r => r.data.user_id === u.id && r.data.closed_at === null).map(r => r.data.staff_id);
    const hrStaffIds = [...new Set([...legacyHr, ...linkedHr])].sort((a,b) => a-b);
    if (hrStaffIds.length > 1) refuse('HR_MAPPING_AMBIGUOUS');
    const provider = rowsByTable.parties.find(r => r.data.id === u.party_id)?.data;
    if (u.is_active && u.party_id !== null && (!provider || provider.kind !== 'doctor' || provider.is_active !== true))
      refuse('PROVIDER_MAPPING_UNUSABLE');
    const hrParties = (rowsByTable.hr_staff_party_links ?? []).filter(r => hrStaffIds.includes(r.data.staff_id) && r.data.closed_at === null);
    if (hrParties.some(r => r.data.party_id !== u.party_id)) refuse('HR_PROVIDER_MAPPING_CONFLICT');
    return { userId: u.id, username: u.username, active: u.is_active, role: u.role,
      specialty: u.specialty ?? null, branch: u.branch ?? null,
      accountDigest: enrollmentDigest({ data: u, incarnation }),
      providerPartyId: u.party_id, providerName: provider?.name ?? null, hrStaffIds };
  }).sort((a,b) => a.userId-b.userId);
  if (!accounts.length || new Set(accounts.map(a => a.username.toLowerCase())).size !== accounts.length)
    refuse('ACCOUNTS_AMBIGUOUS');
  return { database: await databaseIdentity(client), accounts,
    sourceDigest: enrollmentDigest(rowsByTable),
    ownerBindings: rowsByTable.staff_owner_bindings.map(r => ({ userId: r.data.owner_user_id, version: r.data.binding_version })),
  };
}

export async function prepareEnrollment(client, input) {
  // Only a read-only transaction: failure or abandonment cannot switch login.
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    const current = await snapshot(client);
    if (input.projectId !== ENROLLMENT_TARGET.projectId || input.environmentId !== ENROLLMENT_TARGET.environmentId
      || !/^[a-f0-9]{40}$/.test(input.commitSha) || !UUID.test(input.serviceId) || !UUID.test(input.databaseServiceId)) refuse('TARGET');
    const owner = current.accounts.find(a => a.userId === input.ownerUserId);
    if (!owner || !owner.active || owner.role !== 'admin' || current.ownerBindings.length !== 1
      || current.ownerBindings[0].userId !== owner.userId) refuse('EXISTING_OWNER_REQUIRED');
    if (!Array.isArray(input.mapping) || input.mapping.length !== current.accounts.length) refuse('COMPLETE_MAPPING_REQUIRED');
    const mapping = [...input.mapping].sort((a,b) => a.userId-b.userId);
    for (let i=0; i<mapping.length; i++) {
      const m = mapping[i], account = current.accounts[i];
      if (m.userId !== account.userId || m.providerPartyId !== account.providerPartyId
        || enrollmentDigest(m.hrStaffIds) !== enrollmentDigest(account.hrStaffIds)) refuse('LINK_MAPPING_MISMATCH');
      const parsed = parseStaffCapabilityDocument(m.permissions);
      if (!parsed.ok || parsed.value.confirmation !== 'owner' || parsed.value.revision !== 1) refuse('EXPLICIT_PERMISSIONS_REQUIRED');
      if ((parsed.value.patientScope === 'own' || parsed.value.appointmentScope === 'own') && account.providerPartyId === null)
        refuse('OWN_SCOPE_REQUIRES_PROVIDER');
      m.permissions = parsed.value;
    }
    const now = Date.now();
    const plan = { version: 1, operationId: randomUUID(), projectId: input.projectId,
      environmentId: input.environmentId, serviceId: input.serviceId, databaseServiceId: input.databaseServiceId,
      commitSha: input.commitSha, railwayOperatorDigest: input.railwayOperatorDigest ?? null,
      ownerUserId: owner.userId, proposedRealmId: randomUUID(),
      expectedControl: null, expectedIdentity: null, current, mapping,
      createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 30 * 60_000).toISOString() };
    await client.query('COMMIT');
    return plan;
  } catch (error) { await client.query('ROLLBACK'); throw error; }
}

async function readyOutcome(client, plan) {
  await inspectStaffRuntimeSchema(client);
  const { rows } = await client.query(`SELECT c.realm_id, c.owner_user_id, c.binding_epoch::text,
    h.generation_id::text, h.registry_revision::text, h.ready_owner_subject_id::text
    FROM staff_authority_control c CROSS JOIN staff_identity_state h
    WHERE c.singleton AND h.singleton AND c.state='active' AND h.status='ready'
      AND c.realm_id=h.realm_id::text AND c.binding_epoch=h.ready_control_epoch`);
  if (rows.length !== 1 || rows[0].realm_id !== plan.proposedRealmId || rows[0].owner_user_id !== plan.ownerUserId)
    refuse('READY_PROOF_FAILED');
  const { rows: [integrity] } = await client.query(`WITH RECURSIVE chain AS (
    SELECT generation_id,previous_generation_id FROM staff_identity_generations WHERE generation_id=$1
    UNION SELECT g.generation_id,g.previous_generation_id FROM staff_identity_generations g JOIN chain c ON g.generation_id=c.previous_generation_id
  ) SELECT
    (SELECT count(*) FROM chain)=(SELECT count(*) FROM staff_identity_generations)
    AND $2::bigint=(SELECT count(*) FROM staff_identity_generations)+(SELECT count(*) FROM staff_identity_binding_events)
    AND EXISTS(SELECT 1 FROM users u JOIN staff_identity_current b ON b.user_id=u.id
      WHERE u.id=$3 AND u.is_active AND u.role='admin' AND b.subject_id=$4::uuid)
    AND NOT EXISTS(SELECT 1 FROM users u LEFT JOIN staff_identity_current b ON b.user_id=u.id
      WHERE u.authorization_mode<>'canonical' OR b.user_id IS NULL)
    AND NOT EXISTS(SELECT 1 FROM staff_identity_generations WHERE realm_id<>$5::uuid)
    AND NOT EXISTS(SELECT 1 FROM staff_identity_subjects p LEFT JOIN staff_identity_binding_events e ON e.registry_revision=p.created_registry_revision
      WHERE p.realm_id<>$5::uuid OR e.new_subject_id IS DISTINCT FROM p.subject_id OR e.user_id IS DISTINCT FROM p.user_id_at_binding OR e.generation_id IS DISTINCT FROM p.created_generation_id)
    AND NOT EXISTS(SELECT 1 FROM (SELECT previous_subject_id,lag(new_subject_id) OVER(PARTITION BY user_id ORDER BY registry_revision) AS previous FROM staff_identity_binding_events) e
      WHERE e.previous_subject_id IS DISTINCT FROM e.previous)
    AND NOT EXISTS(SELECT 1 FROM staff_identity_current b LEFT JOIN staff_identity_subjects p ON p.subject_id=b.subject_id
      LEFT JOIN staff_identity_binding_events e ON e.registry_revision=b.bound_registry_revision
      WHERE p.user_id_at_binding IS DISTINCT FROM b.user_id OR e.new_subject_id IS DISTINCT FROM b.subject_id
        OR e.user_id IS DISTINCT FROM b.user_id OR EXISTS(SELECT 1 FROM staff_identity_binding_events later WHERE later.user_id=b.user_id AND later.registry_revision>e.registry_revision))
    AS valid`, [rows[0].generation_id, rows[0].registry_revision, plan.ownerUserId, rows[0].ready_owner_subject_id, plan.proposedRealmId]);
  if (integrity?.valid !== true) refuse('READY_HISTORY_INVALID');
  const { rows: accounts } = await client.query(`SELECT u.permissions,u.party_id,p.kind,p.is_active AS provider_active
    FROM users u LEFT JOIN parties p ON p.id=u.party_id WHERE u.is_active ORDER BY u.id`);
  for (const account of accounts) {
    if (!parseStaffCapabilityDocument(account.permissions).ok
      || (account.party_id !== null && (account.kind !== 'doctor' || account.provider_active !== true))) refuse('READY_ACCOUNT_INVALID');
  }
  return rows[0];
}

/** Reconcile an uncertain COMMIT without issuing another transition. Works after
 * approval expiry; it is SELECT-only and never returns an issuance credential. */
export async function inspectEnrollmentOutcome(client, plan) {
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    if (enrollmentDigest(await databaseIdentity(client)) !== enrollmentDigest(plan.current.database)) refuse('DATABASE_CHANGED');
    const { rows } = await client.query(`SELECT details FROM audit_log WHERE action='staff.canonical.enroll' AND details->>'operationId'=$1`, [plan.operationId]);
    let result;
    if (rows.length === 0 && await readStaffEntryMode(client) === 'legacy') result = { status: 'not-committed' };
    else {
      if (rows.length !== 1 || rows[0].details.planDigest !== enrollmentDigest(plan)) refuse('OUTCOME_UNRESOLVED');
      const outcome = await readyOutcome(client, plan);
      if (enrollmentDigest(outcome) !== enrollmentDigest(rows[0].details.outcome)) refuse('OUTCOME_STATE_CHANGED');
      result = { status: 'committed', outcome };
    }
    await client.query('COMMIT');
    return result;
  } catch (error) { await client.query('ROLLBACK'); throw error; }
}

/** Entire installation, conversion, seal and audit share one transaction.
 * Requires a private authenticated handle from the independent control plane.
 * No public toggle, callback authority, bootstrap token, or receipt authority. */
export async function commitEnrollment(client, plan, approval) {
  const proof = readEnrollmentApproval(approval, plan);
  if (!UUID.test(plan.operationId) || !UUID.test(plan.proposedRealmId)
    || plan.expectedControl !== null || plan.expectedIdentity !== null) refuse('INITIAL_ENROLLMENT_ONLY');
  await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
  try {
    await client.query("SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s'; SET LOCAL idle_in_transaction_session_timeout='30s'");
    // Same total order as legacy initialization: lifecycle before migrations.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [staffLifecycleLockKey()]);
    await client.query('SELECT pg_advisory_xact_lock($1)', [migrationLock]);
    if (enrollmentDigest(await databaseIdentity(client)) !== enrollmentDigest(plan.current.database)) refuse('DATABASE_CHANGED');
    const { rows: prior } = await client.query(`SELECT details FROM audit_log WHERE action='staff.canonical.enroll' AND details->>'operationId'=$1`, [plan.operationId]);
    if (prior.length) {
      if (prior.length !== 1 || prior[0].details.planDigest !== proof.digest) refuse('REPLAY_CONFLICT');
      const outcome = await readyOutcome(client, plan);
      if (enrollmentDigest(outcome) !== enrollmentDigest(prior[0].details.outcome)) refuse('REPLAY_STATE_CHANGED');
      readEnrollmentApproval(approval, plan);
      await client.query('COMMIT');
      return { ...outcome, replay: true };
    }
    // Drain is an independent operational prerequisite, checked again here.
    const { rows: [activity] } = await client.query(`SELECT count(*)::int AS others FROM pg_stat_activity
      WHERE datname=current_database() AND pid<>pg_backend_pid() AND backend_type='client backend'`);
    if (activity.others !== 0) refuse('APPLICATION_DRAIN_REQUIRED');
    if (await readStaffEntryMode(client) !== 'legacy') refuse('MARKER_FREE_TARGET_REQUIRED');
    // Freeze legacy writers that do not participate in canonical admission yet.
    await client.query(`LOCK TABLE ${TABLES.map(t => `public.${t}`).join(',')} IN ACCESS EXCLUSIVE MODE`);
    for (const table of OPTIONAL) {
      const { rows: [exists] } = await client.query('SELECT to_regclass($1)::text AS relation', [`public.${table}`]);
      if (exists.relation) await client.query(`LOCK TABLE public.${table} IN ACCESS EXCLUSIVE MODE`);
    }
    if (enrollmentDigest(await snapshot(client)) !== enrollmentDigest(plan.current)) refuse('PLAN_STALE');
    const sql = readFileSync(new URL('../../__tests__/fixtures/staff-identity/frozen-0076.sql', import.meta.url), 'utf8');
    if (sha(sql) !== FROZEN_0076_SHA256) refuse('INSTALLER_CHANGED');
    // The initial row is inserted before the immutable guard is installed by the
    // reviewed genesis DDL. There is no existing realm to replace or disable.
    const genesis = sql.replace('INSERT INTO staff_authority_control (singleton) VALUES (TRUE) ON CONFLICT DO NOTHING;',
      `INSERT INTO staff_authority_control (singleton,realm_id) VALUES (TRUE,'${plan.proposedRealmId}');`);
    if (genesis === sql) refuse('INSTALLER_CHANGED');
    await client.query(genesis);
    await client.query(staffIdentitySubstrateSql());
    let state = await initializeStaffIdentitySubstrate(client);
    for (const m of plan.mapping) {
      const parsed = parseStaffCapabilityDocument(m.permissions);
      if (!parsed.ok || parsed.value.confirmation !== 'owner' || parsed.value.revision !== 1) refuse('PERMISSIONS_CHANGED');
      state = await bindStaffAccountIncarnation(client, { userId: m.userId, currentSubjectId: null,
        expected: { generationId: state.generationId, registryRevision: state.registryRevision } });
    }
    await client.query(staffRuntimeSchemaSql());
    for (const m of plan.mapping) await client.query("UPDATE users SET permissions=$2,authorization_mode='canonical' WHERE id=$1", [m.userId, JSON.stringify(m.permissions)]);
    await client.query("UPDATE staff_authority_control SET state='prepared',pending_owner_user_id=$1,conversion_digest=$2,recovery_reference=$3,prepared_at=clock_timestamp() WHERE singleton", [plan.ownerUserId, proof.digest, proof.url]);
    await client.query("UPDATE staff_authority_control SET state='active',owner_user_id=$1,pending_owner_user_id=NULL,activated_at=clock_timestamp() WHERE singleton", [plan.ownerUserId]);
    await client.query(`UPDATE staff_identity_state SET status='ready',ready_owner_subject_id=(SELECT subject_id FROM staff_identity_current WHERE user_id=$1),ready_control_epoch=(SELECT binding_epoch FROM staff_authority_control) WHERE singleton`, [plan.ownerUserId]);
    const outcome = await readyOutcome(client, plan);
    await client.query(`INSERT INTO audit_log(action,entity,entity_id,summary,details,actor,actor_role)
      VALUES('staff.canonical.enroll','staff_authority_control','1','Experimental canonical enrollment',$1,$2,'independent-operator')`,
      [JSON.stringify({ operationId: plan.operationId, planDigest: proof.digest, approvalUrl: proof.url,
        operatorId: proof.actorId, ci: proof.ci, railwayOperatorDigest: plan.railwayOperatorDigest,
        target: { projectId: plan.projectId, environmentId: plan.environmentId,
          serviceId: plan.serviceId, databaseServiceId: plan.databaseServiceId }, outcome }), proof.actorLogin]);
    readEnrollmentApproval(approval, plan);
    await client.query('COMMIT');
    return { ...outcome, replay: false };
  } catch (error) {
    // A connection failure during COMMIT is unknown, not a reported rollback.
    try { await client.query('ROLLBACK'); } catch { /* outcome lookup required */ }
    throw error;
  }
}

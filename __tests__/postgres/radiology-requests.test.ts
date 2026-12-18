import { afterAll, beforeAll, expect, it } from 'vitest';
import { openBackupTimestampFixture } from './_backup-timestamp-fixture';
import { readFileSync } from 'node:fs';
import { RADIOLOGY_REQUESTS_SQL } from '../../lib/clinical-issuance-schema';

let fixture: Awaited<ReturnType<typeof openBackupTimestampFixture>>;
let db: typeof import('../../lib/db');
const originalUrl = process.env.DATABASE_URL, originalSeed = process.env.SKIP_SEED;
beforeAll(async () => {
  fixture = await openBackupTimestampFixture({ ...process.env });
  process.env.DATABASE_URL = fixture.source.options.connectionString!;
  process.env.SKIP_SEED = 'true';
  db = await import('../../lib/db');
  await db.resetPoolForTesting(); await db.ensureSchema();
});
afterAll(async () => {
  try { await db?.resetPoolForTesting(); } finally {
    if (originalUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = originalUrl;
    if (originalSeed === undefined) delete process.env.SKIP_SEED; else process.env.SKIP_SEED = originalSeed;
    await fixture?.close();
  }
});


it('issues once, keeps a stable order independent from referrals and registers print attempts separately', async () => {
  expect(readFileSync('migrations/0110_radiology_requests.sql','utf8')).toBe(RADIOLOGY_REQUESTS_SQL);
  const { radiologyDraft, issueRadiologyRequest, listRadiologyRequests, registerRadiologyPrint } = await import('../../lib/radiology-requests');
  const pool = fixture.source;
  const doctor = (await pool.query("INSERT INTO parties(name,kind) VALUES ('Synthetic A','doctor') RETURNING id")).rows[0].id;
  const patient = (await pool.query("INSERT INTO patients(patient_number,full_name,primary_doctor_id) VALUES ('P-9712','Synthetic patient',$1) RETURNING id", [doctor])).rows[0].id;
  const draft = { center:'Test Center', study:'SYN-RAD', requestKey:crypto.randomUUID() };
  expect(radiologyDraft({ ...draft, study:' ' })).toBeNull();
  expect(radiologyDraft({ ...draft, center:'' })).toBeNull();
  expect(radiologyDraft(draft)).toEqual(draft);
  const issue = () => issueRadiologyRequest(patient,doctor,'synthetic','doctor',draft);
  const [a,b] = await Promise.all([issue(),issue()]);
  expect(a).toMatchObject({ patientId:patient, doctorName:'Synthetic A', center:draft.center, study:draft.study });
  expect(b).toEqual(a);
  await pool.query("UPDATE parties SET name='Synthetic B' WHERE id=$1",[doctor]);
  expect(await listRadiologyRequests(patient)).toEqual([a]);
  expect((await pool.query("SELECT id FROM document_prints WHERE doc_type='radiology'")).rows).toEqual([]);
  const print = () => registerRadiologyPrint(a!.id,'synthetic','doctor');
  const prints = await Promise.all([print(),print()]);
  expect(prints.map(p => p.previous).sort()).toEqual([0,1]);
  expect((await pool.query("SELECT action FROM audit_log WHERE entity='radiology' ORDER BY id")).rows)
    .toEqual([{ action:'radiology.create' }, { action:'document.reprint' }]);
  expect((await pool.query("SELECT id FROM patient_referrals")).rows).toEqual([]);
  expect(await listRadiologyRequests(patient)).toEqual([a]);
});

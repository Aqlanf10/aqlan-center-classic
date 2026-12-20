import { afterAll, beforeAll, expect, it } from 'vitest';
import { openBackupTimestampFixture } from './_backup-timestamp-fixture';
import { readFileSync } from 'node:fs';
import { PRESCRIPTION_DOCTOR_SNAPSHOT_SQL } from '../../lib/clinical-issuance-schema';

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

it('keeps historical names unknown and freezes each new issuer at issuance', async () => {
  expect(readFileSync('migrations/0109_prescription_doctor_snapshot.sql','utf8')).toBe(PRESCRIPTION_DOCTOR_SNAPSHOT_SQL);
  const pool = fixture.source;
  const doctor = (await pool.query("INSERT INTO parties(name,kind) VALUES ('Synthetic A','doctor') RETURNING id")).rows[0].id;
  const patientId = (await pool.query("INSERT INTO patients(patient_number,full_name,primary_doctor_id) VALUES ('P-9711','Synthetic patient',$1) RETURNING id", [doctor])).rows[0].id;
  const draft = { patientId, visitId: null, diagnosis: '', notes: '', instructionsLang: 'both' as const,
    items: [{ name:'SYN', dose:'', form:'', frequency:'', duration:'', instructions:'', instructionsEn:'' }] };
  const old = (await pool.query("INSERT INTO prescriptions(patient_id,items,instructions_lang,status,created_by,doctor_party_id) VALUES ($1,$2::jsonb,'both','active','synthetic',$3) RETURNING id", [patientId, JSON.stringify(draft.items),doctor])).rows[0].id;
  await pool.query(PRESCRIPTION_DOCTOR_SNAPSHOT_SQL);
  const first = await db.savePrescription(draft, 'synthetic', doctor);
  await pool.query("UPDATE parties SET name='Synthetic B' WHERE id=$1", [doctor]);
  const client = await pool.connect();
  try {
    const second = await db.savePrescriptionOn(client, draft, 'synthetic', 'doctor', doctor);
    await client.query("UPDATE parties SET name='Synthetic C' WHERE id=$1", [doctor]);
    expect((await db.getPrescriptionWith(client, second.id))?.prescribingDoctorName).toBe('Synthetic B');
  } finally { client.release(); }
  expect((await db.getPrescription(first.id))?.prescribingDoctorName).toBe('Synthetic A');
  expect((await db.getPrescription(old))?.prescribingDoctorName).toBeNull();
});

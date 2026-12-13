import { createHash } from "node:crypto";
import { allocateNextPatientNumber } from "../../lib/patient-numbering-authority";
import { handoffStudioNumbering } from "../../lib/studio-numbering-handoff";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { openBackupTimestampFixture } from "./_backup-timestamp-fixture";
import { applyRuntimeMigrationFiles, loadMigrationFiles, migrate, migrationStatus } from "../../lib/migrations";
import { matchesNumbered0100 } from "../../lib/experimental-migration-lineage";
import { verifyMigratedStartup } from "../../lib/migrated-schema-startup";
import { prepareSyntheticReadyOwner } from "../fixtures/experimental-registry/ready-owner";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { gzipSync } from "node:zlib";
import { historicalFiles } from "../fixtures/experimental-registry/lineage-files";
import { fullBackupBlocks } from "../../lib/fullBackup";
import { stagedRestore } from "../../lib/restore/staging";
import { transferPatientNumberWriter } from "../../lib/patient-number-transfer";
import { assertStudioOwnerFlagForArchive } from "../../lib/experimental-migration-lineage";
import { checksumOf } from "../../lib/migration-files";

let fixture: Awaited<ReturnType<typeof openBackupTimestampFixture>>;
beforeAll(async () => { fixture = await openBackupTimestampFixture(process.env); });
afterAll(async () => { await fixture?.close(); });

it("preserves a held #52 writer, custom high water and an existing verified owner across competing migrators", async () => {
  const pool = fixture.source;
  const files = await loadMigrationFiles();
  const staff = files.find(f=>f.version==="0100")!;
  const series = files.find(f=>f.version==="0103")!;
  const oldSeries = {...series, version:"0100",filename:"0100_patient_number_series.sql"};
  await migrate(pool,{apply:true,files:files.filter(f=>f.version<="0102").map(f=>f===staff?oldSeries:f)});
  const client = await pool.connect();
  try {
    const owner = (await client.query("INSERT INTO users(username,display_name,password_hash,role) VALUES('synthetic-owner','Synthetic','unused','admin') RETURNING id")).rows[0].id;
    await prepareSyntheticReadyOwner(client,owner);
    await client.query("INSERT INTO patient_number_series(prefix,starting_number,last_issued) VALUES('SYN',250,410)");
    await client.query("SELECT aqlan_hold_restored_numbering(gen_random_uuid())");
  } finally {client.release();}
  const persisted = async () => Promise.all([
    "SELECT * FROM schema_migrations WHERE version='0100'", "SELECT * FROM patient_number_writer",
    "SELECT * FROM patient_number_series", "SELECT * FROM staff_authority_control", "SELECT * FROM staff_identity_state",
  ].map(async sql => (await pool.query(sql)).rows));
  const before = await persisted();
  const original = before[0][0];
  expect(original.checksum).toBe(series.checksum);
  for (const bad of [{...original,adopted:true},{...original,name:staff.name},{...original,checksum:"0".repeat(64)}]) {
    expect(await matchesNumbered0100(pool,bad,staff)).toBe(false);
  }
  // A genuine receipt cannot bless an altered catalog. Roll back the synthetic change.
  const probe = await pool.connect();
  try {
    await probe.query("BEGIN");
    await probe.query("ALTER TABLE patient_number_series ADD COLUMN unexpected boolean");
    await expect(matchesNumbered0100(probe,original,staff)).rejects.toThrow("HISTORICAL_0100_NUMBERING_CATALOG_MISMATCH");
  } finally {await probe.query("ROLLBACK");probe.release();}
  const runtime = new Pool({connectionString:pool.options.connectionString,max:1});
  try {
    await Promise.all([migrate(pool,{apply:true,files}),applyRuntimeMigrationFiles(runtime,[staff,series])]);
  } finally { await runtime.end(); }
  await verifyMigratedStartup(pool);
  expect(await persisted()).toEqual(before);
  expect((await pool.query("SELECT version,name,checksum,adopted FROM schema_migrations WHERE version='0103'")).rows)
    .toEqual([{version:"0103",name:series.name,checksum:series.checksum,adopted:false}]);
  await expect(pool.query("SELECT aqlan_allocate_patient_number()")).rejects.toMatchObject({code:"55000"});
  expect((await pool.query("SELECT owner_user_id FROM staff_owner_bindings")).rows).toEqual([]);
},120_000);

it("requires the historical 0095 and staff catalogs as well as the reviewed SHA-256 on PostgreSQL", async () => {
  const pool = fixture.sqlTarget;
  const files = (await loadMigrationFiles()).filter(f=>f.version<="0095");
  const artifact = await readFile("__tests__/fixtures/experimental-registry/0095_ortho_privacy_permissions.sql","utf8");
  const old = files.map(file=>file.version==="0095"?{...file,sql:artifact,checksum:checksumOf(artifact)}:file);
  await migrate(pool,{apply:true,files:old});
  expect((await migrationStatus(pool,files)).consistent).toBe(true);
  const staff = (await loadMigrationFiles()).find(f=>f.version==="0100")!;
  await applyRuntimeMigrationFiles(pool,[staff]);
  await applyRuntimeMigrationFiles(pool,[staff]);
  await pool.query("ALTER TABLE staff_access_profiles ADD COLUMN unexpected boolean");
  await expect(applyRuntimeMigrationFiles(pool,[staff])).rejects.toThrow("HISTORICAL_0100_STAFF_CATALOG_MISMATCH");
  await pool.query("ALTER TABLE users ALTER COLUMN is_owner DROP NOT NULL");
  await expect(applyRuntimeMigrationFiles(pool,[files.at(-1)!])).rejects.toThrow("RUNTIME_MIGRATION_REGISTRY_MISMATCH: 0095");
  expect((await pool.query("SELECT checksum FROM schema_migrations WHERE version='0095'")).rows)
    .toEqual([{checksum:checksumOf(artifact)}]);
},120_000);

it("restores an upgraded Studio archive without carrying its untrusted owner flag or reissuing later numbers", async () => {
  const fx = await openBackupTimestampFixture(process.env);
  const directory = await mkdtemp(join(tmpdir(),"studio-number-restore-"));
  try {
    const {source,archiveTarget:target} = fx;
    const files = await loadMigrationFiles();
    await migrate(source,{apply:true,files:await historicalFiles("53c4be78",files)});
    const id = (await source.query("INSERT INTO users(username,display_name,password_hash,role,is_owner) VALUES('SYN-STUDIO','Synthetic','unused','reception',true) RETURNING id")).rows[0].id;
    await source.query("INSERT INTO staff_access_profiles(user_id,grants_json) VALUES($1,$2)",[id,'{"settings.view":false}']);
    await source.query("INSERT INTO staff_access_audit(target_user_id,target_username,actor_username,actor_role,version_before,version_after) VALUES($1,'SYN-STUDIO','Synthetic','admin',1,2)",[id]);
    await source.query("INSERT INTO patients(patient_number,full_name) VALUES('P-00087','Synthetic existing file')");
    const previousDir=process.env.PATIENT_NUMBERING_AUTHORITY_DIR;
    process.env.PATIENT_NUMBERING_AUTHORITY_DIR=directory;
    try {
      const reservation=await allocateNextPatientNumber(source);
      expect(reservation).toMatch(/^P-[0-9]+$/);
      const {lineages}=JSON.parse(await readFile(join(directory,"patient-numbering-state.json"),"utf8"));
      const lineage=Object.keys(lineages)[0], record=lineages[lineage];
      const witness={lineage,generation:record.generation,sha256:createHash("sha256").update(JSON.stringify(record)).digest("hex")};
      // An installation upgraded by #53 already has 0103 and valid business data.
      await migrate(source,{apply:true,files:files.filter(f=>f.version<="0103")});
      const oldWriter=(await source.query("SELECT instance_id FROM patient_number_writer")).rows[0];
      await migrate(source,{apply:true,files});
      expect((await source.query("SELECT instance_id FROM patient_number_writer")).rows).toEqual([oldWriter]);
      await expect(source.query("SELECT aqlan_allocate_patient_number()")).rejects.toMatchObject({code:"55000"});
      await expect(handoffStudioNumbering(source,{...witness,generation:"incorrect_synthetic_generation"})).rejects.toThrow("STUDIO_NUMBERING_SOURCE_MISMATCH");
      await expect(source.query("SELECT aqlan_allocate_patient_number()")).rejects.toMatchObject({code:"55000"});
      await handoffStudioNumbering(source,witness);
      await expect(allocateNextPatientNumber(source)).rejects.toThrow();
      expect(Number((await source.query("SELECT aqlan_allocate_patient_number() AS n")).rows[0].n.slice(2))).toBeGreaterThan(Number(reservation.slice(2)));
    } finally {
      if(previousDir===undefined) delete process.env.PATIENT_NUMBERING_AUTHORITY_DIR;
      else process.env.PATIENT_NUMBERING_AUTHORITY_DIR=previousDir;
    }
    const client = await source.connect();
    const archivePath = join(directory,"studio.tar.gz");
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of fullBackupBlocks({source:client,readDocument:async()=>{throw new Error("unexpected synthetic document");}})) chunks.push(Buffer.from(chunk));
      await writeFile(archivePath,gzipSync(Buffer.concat(chunks)));
    } finally {client.release();}
    const issue = async (pool: Pool) => (await pool.query("INSERT INTO patients(patient_number,full_name) VALUES(aqlan_allocate_patient_number(),'Synthetic issued file') RETURNING patient_number")).rows[0].patient_number;
    const later = [await issue(source),await issue(source)];
    const replay = await stagedRestore({archivePath,targetUrl:target.options.connectionString!,stagingDir:join(directory,"documents")});
    expect(replay.errors).toEqual([]);
    expect(replay).toMatchObject({ok:true,readyForCutover:false});
    expect((await target.query("SELECT id,username,role FROM users")).rows).toEqual((await source.query("SELECT id,username,role FROM users")).rows);
    expect((await target.query("SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='users' AND column_name='is_owner'")).rows).toEqual([]);
    expect((await source.query("SELECT is_owner FROM users WHERE id=$1",[id])).rows).toEqual([{is_owner:true}]);
    for(const table of ["staff_access_profiles","staff_access_audit","staff_owner_bindings"]) {
      expect((await target.query(`SELECT * FROM ${table}`)).rows).toEqual((await source.query(`SELECT * FROM ${table}`)).rows);
    }
    expect((await target.query("SELECT patient_number FROM patients")).rows).toEqual([{patient_number:"P-00087"}]);
    await expect(issue(target)).rejects.toMatchObject({code:"55000"});
    await transferPatientNumberWriter(source,target);
    const next = await issue(target);
    expect(Number(next.slice(2))).toBeGreaterThan(Math.max(...later.map(number=>Number(number.slice(2)))));
    await expect(issue(source)).rejects.toMatchObject({code:"55000"});
    await expect(assertStudioOwnerFlagForArchive(target)).rejects.toThrow("BACKUP_UNVERIFIED_STUDIO_OWNER_FLAG");
  } finally {
    try {await fx.close();} finally {await rm(directory,{recursive:true,force:true});}
  }
},120_000);

// Deployment image rehearsal. The fixture only allocates and drops databases it owns on a local PG test service.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { gzipSync } from "node:zlib";
import { fullBackupBlocks } from "../../../lib/fullBackup";
import { stagedRestore } from "../../../lib/restore/staging";
import { handoffStudioNumbering } from "../../../lib/studio-numbering-handoff";
import type { StudioNumberingWitness } from "../../../lib/patient-numbering-authority";
import { transferPatientNumberWriter } from "../../../lib/patient-number-transfer";
import type { Pool } from "pg";
import { openBackupTimestampFixture } from "../../postgres/_backup-timestamp-fixture";
import { withImageServer } from "./image-server";
import { exerciseLabInvoice, reopenLabFromBothScreens, type SavedLabJourney } from "./lab-invoice";
import { historicalFiles } from "./lineage-files";
import { prepareSyntheticReadyOwner } from "./ready-owner";
import { hashPassword } from "../../../lib/auth";
import { checksumOf, loadMigrationFiles, migrate, type MigrationFile } from "../../../lib/migrations";
import { verifyMigratedStartup } from "../../../lib/migrated-schema-startup";

type Lineage = "fresh" | "53c4be78" | "dc281da6" | "9c132cb4";
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const registry = async (pool: Pool) => (await pool.query("SELECT version,name,checksum,adopted FROM public.schema_migrations ORDER BY version")).rows;
const history = async (pool: Pool) => Promise.all(["staff_owner_bindings","staff_access_profiles","staff_access_audit"]
  .map(async table => (await pool.query(`SELECT * FROM public.${table} ORDER BY 1`)).rows));

async function bootStudio(pool: Pool) {
  const checkout = process.env.STUDIO_TEST_CHECKOUT;
  assert.ok(checkout, "Supply the pinned 53c4be78 checkout for the historical runtime proof");
  assert.equal(checksumOf(await readFile(join(checkout,"lib/db.ts"),"utf8")),"8432b99255638d92147531da7a46812807bfed2f716103f562ff468f587b7760");
  await promisify(execFile)(process.execPath,["--require",require.resolve("tsx/cjs"),"-e",
    'const db=require("./lib/db.ts");db.ensureSchema().finally(()=>db.resetPoolForTesting()).catch(()=>{process.exitCode=1})'],
    {cwd:checkout,env:{...process.env,NODE_ENV:"production",SKIP_SEED:"true",USE_LOCAL_DB:"false",CLINIC_TIME_ZONE:"Asia/Aden",
      DATABASE_URL:pool.options.connectionString,TEST_DATABASE_URL:pool.options.connectionString}});
}

async function initializePreviousCandidate(pool: Pool) {
  const checkout = process.env.PR53_TEST_CHECKOUT;
  assert.ok(checkout, "Supply the immutable 9c132cb4 checkout");
  assert.equal(checksumOf(await readFile(join(checkout, "lib/db.ts"), "utf8")),
    "366af230e27010ba16dbac58c374346be0e287317223a216bb3e4564e6fc3004");
  assert.equal(checksumOf(await readFile(join(checkout, "lib/migrations.ts"), "utf8")),
    "8d8e7a9ff59b8870a818232edf3a2698d2d82a774c8509c98e1a9f0c29d83108");
  const program = `
    const db = require("./lib/db.ts");
    const {migrate, loadMigrationFiles} = require("./lib/migrations.ts");
    (async () => {
      try {
        await migrate(db.getPool(), {apply:true, files:await loadMigrationFiles()});
        await db.ensureSchema();
      } finally { await db.resetPoolForTesting(); }
    })().catch(error => {console.error(error.name); process.exitCode = 1;});
  `;
  await promisify(execFile)(process.execPath, ["--require",require.resolve("tsx/cjs"),"-e",program],
    {cwd:checkout,env:{...process.env,NODE_ENV:"production",SKIP_SEED:"true",USE_LOCAL_DB:"false",
      DATABASE_URL:pool.options.connectionString,TEST_DATABASE_URL:pool.options.connectionString}});
}

async function invokeStudioAllocator(pool: Pool, mode: "prepare" | "sealed", owner: {id:number;username:string}) {
  const script = `
    const {Pool}=require("pg"), old=require("./lib/patient-numbering-authority.ts");
    const pool=new Pool({connectionString:process.env.DATABASE_URL,ssl:false,max:1});
    (async()=>{const client=await pool.connect();
      try {
        if(process.argv[1]==="prepare") {
          await client.query("BEGIN");
          const initial=await old.inspectPatientNumbering(client,"ST");
          const policy=await old.configurePatientNumberingByOwner(client,
            {role:"admin",username:process.argv[2],userId:Number(process.argv[3])},
            {prefix:"ST",next:"22000",expectedRevision:initial.revision,reason:"Synthetic Studio transfer"});
          if(!policy.ok) throw Error("historical owner configuration failed: "+policy.code);
          await client.query("COMMIT");
          await client.query("BEGIN");
          const first=await old.allocateNextPatientNumber(client);
          const second=await old.allocateNextPatientNumber(client);
          await client.query("ROLLBACK");
          if(first!=="ST-22000"||second!=="ST-22001") throw Error("historical reservations not observed");
        } else {
          let refused=false;
          try{await old.allocateNextPatientNumber(client)}catch{refused=true}
          if(!refused) throw Error("sealed old writer still issuing");
        }
      } finally {client.release();await pool.end();}
    })().catch(e=>{console.error(e.message);process.exitCode=1});
  `;
  await promisify(execFile)(process.execPath, ["--require",require.resolve("tsx/cjs"),"-e",script,mode,owner.username,String(owner.id)],
    {cwd:process.env.STUDIO_TEST_CHECKOUT,env:{...process.env,DATABASE_URL:pool.options.connectionString}});
}

async function login(base: string, username: string, password: string, expected: number) {
  const response = await fetch(base+"/api/auth/login",{method:"POST",redirect:"manual",
    headers:{"Content-Type":"application/json",Origin:base},body:JSON.stringify({username,password})});
  assert.equal(response.status, expected, "POST /api/auth/login");
  const cookie = response.headers.get("set-cookie");
  if (expected===401) { assert.ok(!cookie,"credential cookie on denied login"); return ""; }
  assert.ok(cookie);
  return cookie.split(";")[0];
}

async function restoreFromImage(source: Pool, account: {username:string;password:string}) {
  const owned=await openBackupTimestampFixture(process.env);
  const target=owned.archiveTarget;
  const directory=await mkdtemp(join(tmpdir(),"aqlan-image-archive-"));
  const archivePath=join(directory,"studio.tar.gz");
  const issue=async(base:string,cookie:string)=>{
    const response=await fetch(base+"/api/patients",{method:"POST",
      headers:{cookie,Origin:base,"Content-Type":"application/json"},
      body:JSON.stringify({fullName:"Synthetic restored file "+randomUUID(),gender:"unknown",confirmDuplicate:true})});
    const body=await response.json();
    assert.equal(response.status,201,"create numbered patient: "+(body.message??""));
    assert.match(body.patientNumber,/^ST-[0-9]+$/);
    return BigInt(body.patientNumber.split("-")[1]);
  };
  try {
    const client=await source.connect();
    try {
      const chunks:Buffer[]=[];
      for await (const block of fullBackupBlocks({source:client,readDocument:async()=>{throw Error("unexpected document in image rehearsal");}})) chunks.push(Buffer.from(block));
      await writeFile(archivePath,gzipSync(Buffer.concat(chunks)));
    } finally {client.release();}
    const later: bigint[]=[];
    await withImageServer(source,async base=>{
      const cookie=await login(base,account.username,account.password,200);
      later.push(await issue(base,cookie),await issue(base,cookie));
    });
    const result=await stagedRestore({archivePath,targetUrl:target.options.connectionString!,stagingDir:join(directory,"documents")});
    assert.deepEqual(result.errors,[]);
    assert.ok(result.ok && !result.readyForCutover);
    const origin=(await source.query("SELECT instance_id FROM patient_number_writer")).rows[0].instance_id;
    const restored=(await target.query("SELECT instance_id,archive_writer,state FROM patient_number_writer")).rows[0];
    assert.notEqual(restored.instance_id,origin);
    assert.equal(restored.archive_writer,origin);
    assert.equal(restored.state,"restored");
    await assert.rejects(target.query("SELECT aqlan_allocate_patient_number()"),{code:"55000"});
    for(const table of ["lab_orders","invoices","payments","staff_access_profiles","staff_access_audit","staff_owner_bindings"]) {
      const rows=async(pool: Pool)=>(await pool.query(`SELECT * FROM ${table} ORDER BY 1`)).rows;
      assert.deepEqual(await rows(target),await rows(source),table);
    }
    await withImageServer(target,async base=>{
      const cookie=await login(base,account.username,account.password,200);
      await transferPatientNumberWriter(source,target);
      const next=await issue(base,cookie);
      assert.ok(later.every(value=>next>value));
      await assert.rejects(source.query("SELECT aqlan_allocate_patient_number()"),{code:"55000"});
      console.log(JSON.stringify({imageRestore:true,distinctWriter:true,heldBeforeTransfer:true,sourceFenced:true,
        afterSnapshot:later.map(String),restoredNext:String(next),financeAndLabRowsEqual:true}));
    });
  } finally {try {await owned.close();} finally {await rm(directory,{recursive:true,force:true});}}
}

async function runLineage(pool: Pool, lineage: Lineage, files: MigrationFile[]) {
  assert.equal((await pool.query("SHOW server_version_num")).rows[0].server_version_num,"180006");
  const accounts = ["employee","verified","flagged"].map(key=>({username:key+"-"+randomUUID().slice(0,8),
    password:randomBytes(24).toString("hex"), id:0}));
  const insertAccounts = async () => {
    for (const [i,account] of accounts.entries()) {
      const permissions = JSON.stringify({canDeletePatient:false});
      account.id=(await pool.query("INSERT INTO users(username,display_name,password_hash,role,is_active,permissions) VALUES($1,$1,$2,$3,true,$4) RETURNING id",
        [account.username,await hashPassword(account.password),i===0?"reception":"admin",permissions])).rows[0].id;
    }
  };
  let previous: Awaited<ReturnType<typeof registry>> = [];
  let historicRows: unknown, originalWriter: unknown;
  let studioWitness: StudioNumberingWitness | undefined;
  if (lineage!=="fresh") {
    const old = await historicalFiles(lineage,files);
    if (lineage === "9c132cb4") await initializePreviousCandidate(pool);
    else await migrate(pool,{files:old,apply:true});
    previous=await registry(pool);
    assert.deepEqual(previous,old.map(({version,name,checksum})=>({version,name,checksum,adopted:false})));
    if (lineage==="53c4be78") {
      await bootStudio(pool);
      assert.deepEqual(await registry(pool),previous);
    }
    await insertAccounts();
    await pool.query("INSERT INTO patients(patient_number,full_name) VALUES('P-00087','Synthetic pre-upgrade')");
    if (lineage==="53c4be78") {
      await pool.query("UPDATE users SET is_owner=true WHERE id=$1",[accounts[2].id]);
      await pool.query("INSERT INTO staff_owner_bindings(singleton_id,owner_user_id,verified_by) VALUES(1,$1,'operator:synthetic-review')",[accounts[1].id]);
      await pool.query("INSERT INTO staff_access_profiles(user_id,version,grants_json) VALUES($1,2,$2)",[accounts[0].id,'{"settings.view":false}']);
      await pool.query("INSERT INTO staff_access_audit(target_user_id,target_username,actor_username,actor_role,version_before,version_after) VALUES($1,$2,'Synthetic historical actor','admin',1,2)",[accounts[0].id,accounts[0].username]);
      historicRows=await history(pool);
      await invokeStudioAllocator(pool,"prepare",accounts[1]);
      const doc=JSON.parse(await readFile(join(process.env.PATIENT_NUMBERING_AUTHORITY_DIR!, "patient-numbering-state.json"),"utf8"));
      const scopes=Object.keys(doc.lineages);
      assert.equal(scopes.length,1);
      const record=doc.lineages[scopes[0]];
      assert.equal(record.reservedThrough.ST,"22001");
      studioWitness={lineage:record.lineage,generation:record.generation,sha256:digest(record)};
    } else {
      originalWriter=(await pool.query("SELECT * FROM patient_number_writer")).rows;
    }
  }
  const promoteTestOwner = async () => {
    const client=await pool.connect();
    try {
      await client.query("UPDATE users SET permissions=$1", [JSON.stringify({
        schemaVersion:2,confirmation:"owner",revision:1,grants:{},patientScope:"none",appointmentScope:"none",
      })]);
      await prepareSyntheticReadyOwner(client,accounts[1].id);
    } finally { client.release(); }
  };
  const authority = async () => Promise.all(["staff_authority_control","staff_identity_current","staff_identity_state"]
    .map(async table => (await pool.query(`SELECT * FROM ${table} ORDER BY 1`)).rows));
  const canonicalUpgrade = lineage === "9c132cb4";
  let previousAuthority: unknown;
  if (canonicalUpgrade) {
    await promoteTestOwner();
    previousAuthority = await authority();
    // An activated installation runs the explicit ordered migrator before the
    // new server. The legacy initialization fence must stay closed.
    await migrate(pool,{files,apply:true});
    assert.deepEqual(await authority(),previousAuthority);
  }
  const checkAccounts = async (base: string, canonical: boolean) => {
    const hasVerifiedOwner = canonical || lineage === "53c4be78";
    await login(base,"absent-"+randomUUID(),randomBytes(24).toString("hex"),401);
    await login(base,accounts[0].username,randomBytes(24).toString("hex"),401);
    for (const [i,account] of accounts.entries()) {
      const cookie=await login(base,account.username,account.password,200);
      const headers={cookie,Origin:base};
      const me=await fetch(base+"/api/auth/me",{headers});
      assert.equal(me.status,200);
      const view=await me.json();
      assert.equal(view.username,account.username);
      assert.equal(view.role,i===0?"reception":"admin");
      assert.equal(view.isOwner,hasVerifiedOwner && i===1);
      assert.equal((await fetch(base+"/api/settings/patient-numbering",{headers})).status,hasVerifiedOwner && i===1?200:403);
    }
  };
  let restartRegistry: Awaited<ReturnType<typeof registry>> = [];
  await withImageServer(pool,async (base,restart)=>{
    // This request triggers the real legacy startup against a pristine or historical database.
    await login(base,"absent-"+randomUUID(),randomBytes(24).toString("hex"),401);
    if (lineage==="fresh") await insertAccounts();
    await checkAccounts(base,canonicalUpgrade);
    const session=await login(base,accounts[0].username,accounts[0].password,200);
    restartRegistry=await registry(pool);
    await restart();
    const admitted=await fetch(base+"/api/auth/me",{headers:{cookie:session}});
    assert.equal(admitted.status,200,"session issued before restart");
    assert.equal((await admitted.json()).username,accounts[0].username);
    await checkAccounts(base,canonicalUpgrade);
  });
  const runtime=await registry(pool);
  const evidence = (await readFile("docs/security/staff-cutover/EXPERIMENTAL_MIGRATION_LINEAGE.tsv","utf8")).trim().split("\n");
  const column = evidence[0].split("\t").indexOf(lineage==="fresh"?"empty_ensure_schema":"upgraded_"+lineage);
  assert.ok(column>0);
  const expectedRegistry = evidence.slice(1).map(line=>line.split("\t")).filter(row=>row[column]!=="-")
    .map(([version,name,checksum])=>({version,name,checksum,adopted:false}));
  assert.deepEqual(runtime,expectedRegistry);
  assert.deepEqual(runtime.filter(row=>previous.some(old=>old.version===row.version)),previous);
  if (historicRows) assert.deepEqual(await history(pool),historicRows);
  if (originalWriter) assert.deepEqual((await pool.query("SELECT * FROM patient_number_writer")).rows,originalWriter);
  if (lineage!=="fresh") assert.deepEqual((await pool.query("SELECT patient_number FROM patients")).rows,[{patient_number:"P-00087"}]);
  if (studioWitness) {
    await assert.rejects(pool.query("SELECT aqlan_allocate_patient_number()"), {code:"55000"});
    await assert.rejects(handoffStudioNumbering(pool,{...studioWitness,sha256:"0".repeat(64)}), /STUDIO_NUMBERING_SOURCE_MISMATCH/);
    await assert.rejects(pool.query("SELECT aqlan_allocate_patient_number()"), {code:"55000"});
    await handoffStudioNumbering(pool,studioWitness);
    await invokeStudioAllocator(pool,"sealed",accounts[1]);
    const first=(await pool.query("SELECT aqlan_allocate_patient_number() AS number")).rows[0].number;
    assert.equal(first,"ST-22002");
  }
  const issued=await Promise.all([1,2].map(()=>pool.query("INSERT INTO patients(patient_number,full_name) VALUES(aqlan_allocate_patient_number(),'Synthetic after upgrade') RETURNING patient_number")));
  assert.equal(new Set(issued.map(result=>result.rows[0].patient_number)).size,2);
  assert.deepEqual(restartRegistry,runtime);
  await migrate(pool,{files,apply:true});
  await verifyMigratedStartup(pool);
  const explicit=await registry(pool);
  assert.equal(explicit.length,files.length);
  assert.deepEqual(explicit.filter(row=>previous.some(old=>old.version===row.version)),previous);
  let savedLab: SavedLabJourney | undefined;
  if (lineage==="53c4be78") {
    await withImageServer(pool,async base=>{
      const admin=await login(base,accounts[1].username,accounts[1].password,200);
      const employee=await login(base,accounts[0].username,accounts[0].password,200);
      savedLab = await exerciseLabInvoice(pool,base,admin,employee);
    });
    await restoreFromImage(pool,accounts[1]);
  }
  if (!canonicalUpgrade) await promoteTestOwner();
  else assert.deepEqual(await authority(),previousAuthority);
  await withImageServer(pool,async (base,restart)=>{
    await checkAccounts(base,true);
    const cookie=await login(base,accounts[1].username,accounts[1].password,200);
    await restart();
    const verified=await fetch(base+"/api/auth/me",{headers:{cookie}});
    assert.equal(verified.status,200,"durable canonical session across container restart");
    assert.equal((await verified.json()).isOwner,true);
    if (lineage === "53c4be78") {
      assert.ok(savedLab, "missing exact Studio lab/invoice proof");
      await reopenLabFromBothScreens(base, cookie, savedLab, "canonical");
    }
  });
  assert.deepEqual(await registry(pool),explicit);
  console.log(JSON.stringify({lineage,pg:"18.6",before:previous.length,beforeSha256:digest(previous),
    builtRuntime:runtime.length,runtimeSha256:digest(runtime),explicit:explicit.length,explicitSha256:digest(explicit),
    sessionAfterRestart:200,health:200,loginPage:200,valid:200,wrong:401,unknown:401,owner:200,employee:403,unboundAdmin:403}));
}

async function main() {
  const files=await loadMigrationFiles();
  const fx=await openBackupTimestampFixture(process.env);
  try {
    await runLineage(fx.source,"fresh",files);
    const studioDirectory = await mkdtemp(join(tmpdir(),"aqlan-image-studio-authority-"));
    const originalDirectory=process.env.PATIENT_NUMBERING_AUTHORITY_DIR;
    try {
      process.env.PATIENT_NUMBERING_AUTHORITY_DIR=studioDirectory;
      await runLineage(fx.sqlTarget,"53c4be78",files);
    } finally {
      if(originalDirectory===undefined) delete process.env.PATIENT_NUMBERING_AUTHORITY_DIR;
      else process.env.PATIENT_NUMBERING_AUTHORITY_DIR=originalDirectory;
      await rm(studioDirectory,{recursive:true,force:true});
    }
    await runLineage(fx.archiveTarget,"dc281da6",files);
  } finally { await fx.close(); }
  const previousCandidate = await openBackupTimestampFixture(process.env);
  try { await runLineage(previousCandidate.source, "9c132cb4", files); }
  finally { await previousCandidate.close(); }
}
main().catch(error=>{ console.error(error); process.exitCode=1; });

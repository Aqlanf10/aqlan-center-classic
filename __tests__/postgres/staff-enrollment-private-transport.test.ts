/** Isolated loopback PostgreSQL/TLS only. Never opens Railway or live SSH. */
import { randomBytes, randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { createServer, connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { runEnrollmentCli } from '../../scripts/staff-enrollment/run.mjs';
import { readStaffEntryMode } from '../../lib/legacy-staff-schema.mjs';
import { ENROLLMENT_TARGET } from '../../scripts/staff-enrollment/approval.mjs';
import { resolvePrivateEnrollmentTarget, withPrivateEnrollmentClient } from '../../scripts/staff-enrollment/private-transport.mjs';

const name = `synthetic-enrollment-tls-${randomUUID()}`;
const hostname = 'synthetic-pg.railway.internal';
const password = randomBytes(32).toString('hex');
const directory = mkdtempSync(join(tmpdir(), 'synthetic-enrollment-tls-'));
let port = 0, ca = '', wrongCa = '';
const docker = (...args: string[]) => execFileSync('docker', args, { encoding:'utf8', stdio:['ignore','pipe','pipe'] }).trim();
beforeAll(async () => {
  const openssl = (...args: string[]) => execFileSync('openssl', args, { cwd:directory, stdio:'pipe' });
  for (const prefix of ['ca','wrong']) openssl('req','-x509','-newkey','rsa:2048','-nodes','-days','1',
    '-subj',`/CN=synthetic-${prefix}`,'-keyout',`${prefix}.key`,'-out',`${prefix}.crt`);
  openssl('req','-newkey','rsa:2048','-nodes','-subj',`/CN=${hostname}`,'-keyout','server.key','-out','server.csr');
  writeFileSync(join(directory,'server.ext'),`subjectAltName=DNS:${hostname}\nextendedKeyUsage=serverAuth\n`);
  openssl('x509','-req','-in','server.csr','-CA','ca.crt','-CAkey','ca.key','-CAcreateserial','-days','1',
    '-extfile','server.ext','-out','server.crt');
  ca = readFileSync(join(directory,'ca.crt'),'utf8'); wrongCa = readFileSync(join(directory,'wrong.crt'),'utf8');
  execFileSync('docker',['create','--name',name,'-p','127.0.0.1::5432',
    '-e','POSTGRES_PASSWORD','-e','POSTGRES_DB=aqlan_center_trial_reset','--entrypoint','/bin/bash','postgres:18.6','-ceu',
    'cp /synthetic-certs/server.crt /synthetic-certs/server.key /tmp/; chown postgres:postgres /tmp/server.key /tmp/server.crt; chmod 600 /tmp/server.key; exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/tmp/server.crt -c ssl_key_file=/tmp/server.key'],
  { env:{...process.env,POSTGRES_PASSWORD:password}, stdio:'pipe' });
  docker('cp',directory,`${name}:/synthetic-certs`); docker('start',name);
  port = Number(docker('port',name,'5432/tcp').split(':').at(-1));
  for (let i=0;i<80;i++) {
    try { docker('exec',name,'pg_isready','-h','127.0.0.1','-U','postgres','-d','aqlan_center_trial_reset'); return; }
    catch { await delay(250); }
  }
  const logs = spawnSync('docker',['logs',name],{encoding:'utf8'});
  const diagnostic = `${logs.stdout} ${logs.stderr}`;
  throw new Error(`Synthetic PostgreSQL did not start: ${diagnostic.replaceAll(password,'[redacted]').slice(-2000)}`);
},60_000);
afterAll(() => {
  try { docker('rm','-fv',name); } finally { rmSync(directory,{recursive:true,force:true}); }
});

function evidence() {
  const input = {projectId:ENROLLMENT_TARGET.projectId,environmentId:ENROLLMENT_TARGET.environmentId,serviceId:'9c707851-4f2a-4cd9-9af9-b34f7564f582',databaseServiceId:'aee07f68-84ac-4939-8301-1a2fe4da635f'};
  const common = { RAILWAY_PROJECT_ID:ENROLLMENT_TARGET.projectId,RAILWAY_ENVIRONMENT_ID:String(ENROLLMENT_TARGET.environmentId) };
  const db = {...common,RAILWAY_SERVICE_ID:input.databaseServiceId,RAILWAY_PRIVATE_DOMAIN:hostname,
    DATABASE_URL:`postgresql://postgres:${password}@${hostname}:5432/railway`};
  const app = {...common,RAILWAY_SERVICE_ID:input.serviceId,AQLAN_TRIAL_RAILWAY_PROJECT_ID:ENROLLMENT_TARGET.projectId,
    AQLAN_TRIAL_DATABASE_NAME:'aqlan_center_trial_reset',DATABASE_URL:db.DATABASE_URL,PGSSL_ROOT_CERT_PEM:ca};
  return {input,actor:{email:'synthetic@example.invalid',workspaces:[]},app,db};
}
function handle(change: (e: ReturnType<typeof evidence>) => void = () => {}) {
  const e=evidence(); change(e); return resolvePrivateEnrollmentTarget(e.input,e.actor,e.app,e.db);
}
function transport(options: { endpointHost?:string; upstreamHost?:string; failOpen?:boolean; failClose?:boolean } = {}) {
  const sockets = new Set<Socket>();
  const server = createServer(incoming => {
    const outgoing = connect({host:'127.0.0.1',port});
    for (const socket of [incoming,outgoing]) {
      sockets.add(socket); socket.on('close',()=>sockets.delete(socket)); socket.on('error',()=>{incoming.destroy();outgoing.destroy();});
    }
    incoming.pipe(outgoing); outgoing.pipe(incoming);
  });
  let closed = 0, requested: unknown;
  const driver = {
    async open(upstream: { hostname:string;port:number }) {
      requested=upstream;
      await new Promise<void>((resolve,reject) => { server.once('error',reject); server.listen(0,'127.0.0.1',resolve); });
      if (options.failOpen) throw new Error('synthetic partially opened transport');
      const address=server.address(); if (!address || typeof address==='string') throw new Error('synthetic listener');
      return {host:options.endpointHost ?? '127.0.0.1',port:address.port,upstreamHost:options.upstreamHost ?? upstream.hostname,upstreamPort:upstream.port};
    },
    async close() {
      closed++;
      for (const socket of sockets) socket.destroy();
      if (server.listening) await new Promise<void>(resolve=>server.close(()=>resolve()));
      if (options.failClose) throw new Error('synthetic sensitive cleanup diagnostic');
    },
  };
  return {driver, drop:()=>{for(const socket of sockets) socket.destroy();}, get closed(){return closed;},get listening(){return server.listening;},get requested(){return requested;}};
}

it('authenticates real PostgreSQL through an owned loopback tunnel using the upstream DNS SAN and CA',async()=>{
  const tunnel=transport();
  const result=await withPrivateEnrollmentClient(handle(),tunnel.driver,async (client: Client)=>(await client.query(
    'SELECT current_database() AS name, ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()')).rows[0]);
  expect(result).toEqual({name:'aqlan_center_trial_reset',ssl:true});
  expect(tunnel.requested).toEqual({hostname,port:5432}); expect(tunnel.closed).toBe(1); expect(tunnel.listening).toBe(false);
});
it('rejects a forged connection handle before opening a transport',async()=>{
  const tunnel=transport(); await expect(withPrivateEnrollmentClient({connectionString:'ignored'},tunnel.driver,async()=>{})).rejects.toThrow('PRIVATE_TARGET_REQUIRED');
  expect(tunnel.requested).toBeUndefined();
});
for (const [label, mutate] of [
  ['wrong CA',(e:ReturnType<typeof evidence>)=>{e.app.PGSSL_ROOT_CERT_PEM=wrongCa;}],
  ['wrong upstream TLS name',(e:ReturnType<typeof evidence>)=>{e.db.RAILWAY_PRIVATE_DOMAIN='other.railway.internal';e.db.DATABASE_URL=e.db.DATABASE_URL.replace(hostname,'other.railway.internal');e.app.DATABASE_URL=e.db.DATABASE_URL;}],
] as const) it(`refuses ${label} with real TLS and closes the tunnel`,async()=>{
  const tunnel=transport(); let entered=false;
  await expect(withPrivateEnrollmentClient(handle(mutate),tunnel.driver,async()=>{entered=true;})).rejects.toThrow('PRIVATE_TLS_REQUIRED');
  expect(entered).toBe(false);expect(tunnel.closed).toBe(1);expect(tunnel.listening).toBe(false);
});
for (const options of [{endpointHost:'example.invalid'},{upstreamHost:'other.railway.internal'},{failOpen:true}])
  it(`closes rejected or partially opened transport ${JSON.stringify(options)}`,async()=>{
    const tunnel=transport(options);
    await expect(withPrivateEnrollmentClient(handle(),tunnel.driver,async()=>{})).rejects.toThrow('PRIVATE_TRANSPORT_FAILED');
    expect(tunnel.closed).toBe(1);expect(tunnel.listening).toBe(false);
  });
it('closes client and transport when the administrative action fails',async()=>{
  const tunnel=transport(); await expect(withPrivateEnrollmentClient(handle(),tunnel.driver,async()=>{throw new Error('synthetic action');})).rejects.toThrow('PRIVATE_TRANSPORT_FAILED');
  expect(tunnel.closed).toBe(1);expect(tunnel.listening).toBe(false);
});
for (const [label, mutate] of [
  ['different logical database',(e:ReturnType<typeof evidence>)=>{e.app.AQLAN_TRIAL_DATABASE_NAME='aqlan_center_trial';}],
  ['another web service',(e:ReturnType<typeof evidence>)=>{e.input.serviceId='00000000-0000-4000-8000-000000000001';e.app.RAILWAY_SERVICE_ID=e.input.serviceId;}],
  ['restore service',(e:ReturnType<typeof evidence>)=>{e.input.databaseServiceId='4de8618e-0877-4146-aae6-122aa352d822';e.db.RAILWAY_SERVICE_ID=e.input.databaseServiceId;}],
  ['DNS mismatch',(e:ReturnType<typeof evidence>)=>{e.db.RAILWAY_PRIVATE_DOMAIN='other.railway.internal';}],
  ['URL redirect',(e:ReturnType<typeof evidence>)=>{e.app.DATABASE_URL+='?host=other';}],
  ['another environment',(e:ReturnType<typeof evidence>)=>{e.db.RAILWAY_ENVIRONMENT_ID='other';}],
] as const) it(`keeps the hard block for ${label}`,()=>expect(()=>handle(mutate)).toThrow('PRIVATE_TARGET_REQUIRED'));

it('does not report success or expose driver diagnostics when teardown fails',async()=>{
  const tunnel=transport({failClose:true});
  await expect(withPrivateEnrollmentClient(handle(),tunnel.driver,async()=>42)).rejects.toThrow('ENROLLMENT_PRIVATE_TRANSPORT_CLOSE_FAILED');
  expect(tunnel.closed).toBe(1);expect(tunnel.listening).toBe(false);
});

it('owns cleanup after an in-flight loopback transport loss',async()=>{
  const tunnel=transport();
  await expect(withPrivateEnrollmentClient(handle(),tunnel.driver,async (client:Client)=>{
    const pending=client.query('SELECT pg_sleep(10)'); tunnel.drop(); return await pending;
  })).rejects.toThrow('PRIVATE_TRANSPORT_FAILED');
  expect(tunnel.closed).toBe(1);expect(tunnel.listening).toBe(false);
});

// Exercise the CLI coordinator with authenticated control-plane test doubles;
// the transport and SQL below remain real, isolated loopback PostgreSQL/TLS.

const sourceSha = 'a'.repeat(40);
function cliFixture() {
  const e = evidence(), tunnel = transport();
  let authentications = 0;
  const adapter = {
    async authenticatedTarget() { authentications++; return e; },
    createDriver: () => tunnel.driver,
    executeSource: async (_command: string, args: string[]) => ({ stdout: args[0] === 'rev-parse' ? sourceSha : '' }),
  };
  const permissions = { schemaVersion:2,confirmation:'owner',revision:1,patientScope:'none',appointmentScope:'none',grants:{} };
  const input = {...e.input,projectId:ENROLLMENT_TARGET.projectId,environmentId:ENROLLMENT_TARGET.environmentId,
    commitSha:sourceSha,ownerUserId:1,mapping:[
      {userId:1,providerPartyId:null,hrStaffIds:[1],permissions},
      {userId:2,providerPartyId:1,hrStaffIds:[2],permissions},
      {userId:3,providerPartyId:null,hrStaffIds:[],permissions}]};
  const inputFile=join(directory,`${randomUUID()}.json`),planFile=join(directory,`${randomUUID()}.json`);
  writeFileSync(inputFile,JSON.stringify(input));
  return {e,tunnel,adapter,input,inputFile,planFile,get authentications(){return authentications;}};
}

it('CLI prepare/status use fresh authenticated evidence, real TLS/SQL, preserve legacy links and close each transport',async()=>{
  const setup=transport();
  await withPrivateEnrollmentClient(handle(),setup.driver,async(client:Client)=>{await client.query(`CREATE TABLE parties(id SERIAL PRIMARY KEY,kind TEXT,name TEXT,is_active BOOLEAN);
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
    INSERT INTO staff_owner_bindings VALUES(1,1,'synthetic-not-authority');`);});
  const f=cliFixture();
  const result=await runEnrollmentCli(['prepare',f.inputFile,f.planFile],f.adapter);
  expect(result.status).toBe('prepared-not-authorizing');
  const plan=JSON.parse(readFileSync(f.planFile,'utf8'));
  expect(plan.current.database).toMatchObject({name:'aqlan_center_trial_reset',version:expect.stringMatching(/^18/),oid:expect.stringMatching(/^\d+$/),cluster:expect.stringMatching(/^\d+$/)});
  expect(JSON.stringify(plan)).not.toContain(password);
  expect(JSON.stringify(plan)).not.toContain('synthetic-only');
  expect(statSync(f.planFile).mode & 0o777).toBe(0o600);
  expect(f.authentications).toBe(1);expect(f.tunnel.closed).toBe(1);expect(f.tunnel.listening).toBe(false);
  const status=cliFixture();
  expect(await runEnrollmentCli(['status',f.planFile],status.adapter)).toEqual({status:'not-committed'});
  expect(status.authentications).toBe(1);expect(status.tunnel.closed).toBe(1);expect(status.tunnel.listening).toBe(false);
  const inspect=transport();
  await withPrivateEnrollmentClient(handle(),inspect.driver,async(client:Client)=>{
    expect(await readStaffEntryMode(client)).toBe('legacy');
    expect((await client.query('SELECT user_id FROM hr_staff ORDER BY id')).rows).toEqual([{user_id:1},{user_id:2}]);
    expect((await client.query('SELECT party_id FROM users WHERE id=2')).rows[0].party_id).toBe(1);
  });
});

it('CLI closes transport on incomplete mapping and exclusive output failure without switching entry',async()=>{
  for (const incomplete of [true,false]) {
    const f=cliFixture();
    if(incomplete) { f.input.mapping=[];writeFileSync(f.inputFile,JSON.stringify(f.input)); }
    else writeFileSync(f.planFile,'preserve existing output');
    await expect(runEnrollmentCli(['prepare',f.inputFile,f.planFile],f.adapter)).rejects.toThrow('PRIVATE_TRANSPORT_FAILED');
    expect(f.tunnel.closed).toBe(1);expect(f.tunnel.listening).toBe(false);
    if(!incomplete) expect(readFileSync(f.planFile,'utf8')).toBe('preserve existing output');
  }
  const inspect=transport();
  await withPrivateEnrollmentClient(handle(),inspect.driver,async(client:Client)=>expect(await readStaffEntryMode(client)).toBe('legacy'));
});

it('CLI rejects stale source, authentication failure and mismatched binding before creating a transport',async()=>{
  for(const failure of ['source','authentication','binding']) {
    const f=cliFixture();
    if(failure==='source') f.adapter.executeSource=async()=>({stdout:'wrong'});
    if(failure==='authentication') f.adapter.authenticatedTarget=async()=>{throw new Error('synthetic auth denied');};
    if(failure==='binding') f.e.app.DATABASE_URL=f.e.app.DATABASE_URL.replace('postgres:', 'another:');
    await expect(runEnrollmentCli(['prepare',f.inputFile,f.planFile],f.adapter)).rejects.toThrow();
    expect(f.tunnel.requested).toBeUndefined();expect(f.tunnel.closed).toBe(0);
  }
});

it('default executable remains hard-denied; JSON/environment endpoints cannot supply a driver',()=>{
  const f=cliFixture();
  writeFileSync(f.inputFile,JSON.stringify({...f.input,endpoint:{host:'127.0.0.1',port},driver:'ignored'}));
  const result=spawnSync(process.execPath,['--import','tsx','scripts/staff-enrollment/run.mjs','prepare',f.inputFile,f.planFile],
    {encoding:'utf8',env:{...process.env,ENROLLMENT_PRIVATE_ENDPOINT:`127.0.0.1:${port}`}});
  expect(result.status).toBe(1);expect(result.stdout).toBe('');
  expect(result.stderr.trim()).toBe('ENROLLMENT_REVIEWED_PRIVATE_ADAPTER_REQUIRED');
});

it('CLI status reconciles an expired plan read-only and refuses a different authenticated operator',async()=>{
  const f=cliFixture();await runEnrollmentCli(['prepare',f.inputFile,f.planFile],f.adapter);
  const plan=JSON.parse(readFileSync(f.planFile,'utf8'));plan.expiresAt='2000-01-01T00:00:00Z';
  writeFileSync(f.planFile,JSON.stringify(plan));
  const status=cliFixture();expect(await runEnrollmentCli(['status',f.planFile],status.adapter)).toEqual({status:'not-committed'});
  expect(status.tunnel.closed).toBe(1);
  const other=cliFixture();other.e.actor.email='different@example.invalid';
  await expect(runEnrollmentCli(['status',f.planFile],other.adapter)).rejects.toThrow('PRIVATE_TARGET_REQUIRED');
  expect(other.tunnel.requested).toBeUndefined();
});
it('CLI does not report prepare success when owned transport cleanup fails',async()=>{
  const f=cliFixture(),failed=transport({failClose:true});f.adapter.createDriver=()=>failed.driver;
  await expect(runEnrollmentCli(['prepare',f.inputFile,f.planFile],f.adapter)).rejects.toThrow('PRIVATE_TRANSPORT_CLOSE_FAILED');
  expect(failed.closed).toBe(1);expect(failed.listening).toBe(false);
  // A plan may already exist: it is still non-authorizing and status reconciles it.
  const status=cliFixture();expect(await runEnrollmentCli(['status',f.planFile],status.adapter)).toEqual({status:'not-committed'});
});

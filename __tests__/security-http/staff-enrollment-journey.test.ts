/** Synthetic legacy -> enrollment -> built application acceptance. No live proof. */
import { beforeAll, afterAll, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser } from 'playwright';
import { openBackupTimestampFixture } from '../postgres/_backup-timestamp-fixture';
import { syntheticEnrollmentApproval } from '../fixtures/staff-enrollment-approval';
import { prepareEnrollment, commitEnrollment } from '../../scripts/staff-enrollment/transition.mjs';
import { ENROLLMENT_TARGET } from '../../scripts/staff-enrollment/approval.mjs';
import { hashPassword } from '../../lib/auth';
import { httpTestCredential } from './_credentials';

const port = Number(process.env.SECURITY_HTTP_PORT ?? 3217) + 17;
const base = `http://127.0.0.1:${port}`;
const secret = httpTestCredential('enrollment-session');
const accounts = ['owner', 'doctor', 'reception'] as const;
type Account = typeof accounts[number];
const ids = { owner: 0, doctor: 0, reception: 0 };
let owned: Awaited<ReturnType<typeof openBackupTimestampFixture>>;
let server: ChildProcess | undefined, browser: Browser, storage: string;
let partyId = 0, mine = 0, other = 0;
const doc = (scope = 'none', grants: Record<string, boolean> = {}) => ({ schemaVersion: 2, confirmation: 'owner', revision: 1, patientScope: scope, appointmentScope: 'none', grants });
const environment = (): NodeJS.ProcessEnv => ({ ...process.env, DATABASE_URL: owned.source.options.connectionString!,
  APP_ORIGIN: base, CI: 'false', USE_LOCAL_DB: 'false', NODE_ENV: 'production', SESSION_SECRET: secret,
  PORT: String(port), HOSTNAME: '127.0.0.1', DOCUMENTS_DIR: join(storage, 'documents'), DURABLE_STORAGE_ROOT: storage });
async function stop() {
  if (!server || server.exitCode !== null) return;
  const exited = new Promise<void>(resolve => server!.once('exit', () => resolve()));
  server.kill('SIGTERM'); const kill = setTimeout(() => server?.kill('SIGKILL'), 5000);
  try { await exited; } finally { clearTimeout(kill); }
}
async function start() {
  server = spawn(process.execPath, ['.next/standalone/server.js'], { env: environment(), stdio: ['ignore','pipe','pipe'] });
  server.stdout?.resume(); server.stderr?.resume();
  const deadline = Date.now()+90_000;
  for (;;) {
    if (server.exitCode !== null) throw new Error('enrollment built server exited');
    try { if ((await fetch(`${base}/login`)).ok) return; } catch { /* starting */ }
    if (Date.now()>deadline) throw new Error('enrollment built server timed out');
    await new Promise(r => setTimeout(r, 250));
  }
}
const api = (path: string, cookie: string, init: RequestInit = {}) => fetch(`${base}${path}`, { ...init, redirect: 'manual',
  headers: { Cookie: cookie, Origin: base, 'Content-Type': 'application/json' } });
async function login(account: Account) {
  const response = await api('/api/auth/login', '', { method: 'POST', body: JSON.stringify({ username: `SYN-enrollment-${account}`, password: httpTestCredential(`enrollment-${account}`) }) });
  expect(response.status).toBe(200);
  return response.headers.get('set-cookie')!.split(';')[0];
}
beforeAll(async () => {
  owned = await openBackupTimestampFixture(process.env);
  storage = mkdtempSync(join(tmpdir(), 'synthetic-enrollment-journey-'));
  const bootstrap = spawn(process.execPath, ['--import','tsx','__tests__/security-http/_schema-bootstrap.mts'],
    { env: { ...environment(), NODE_ENV: 'test', SKIP_SEED: 'true' }, stdio: ['ignore','ignore','pipe'] });
  let diagnostic = ''; bootstrap.stderr?.on('data', data => { diagnostic += String(data); });
  await new Promise<void>((resolve,reject) => { bootstrap.once('error',reject); bootstrap.once('exit',code => code === 0 ? resolve() : reject(new Error(diagnostic.slice(-1000)))); });
  partyId = (await owned.source.query("INSERT INTO parties(kind,name,is_active) VALUES('doctor','SYN enrollment doctor',TRUE) RETURNING id")).rows[0].id;
  for (const account of accounts) ids[account] = (await owned.source.query(`INSERT INTO users(username,display_name,password_hash,role,is_active,party_id)
    VALUES($1,$2,$3,$4,TRUE,$5) RETURNING id`, [`SYN-enrollment-${account}`, `SYN ${account}`, await hashPassword(httpTestCredential(`enrollment-${account}`)), account === 'owner' ? 'admin' : account, account === 'doctor' ? partyId : null])).rows[0].id;
  await owned.source.query("INSERT INTO staff_owner_bindings(singleton_id,owner_user_id,binding_version,verified_by) VALUES(1,$1,'synthetic-v1','operator:synthetic')", [ids.owner]);
  await owned.source.query("INSERT INTO hr_staff(full_name,user_id,created_by) VALUES('SYN owner',$1,'synthetic'),('SYN doctor',$2,'synthetic')", [ids.owner,ids.doctor]);
  mine = (await owned.source.query("INSERT INTO patients(patient_number,full_name,primary_doctor_id) VALUES('SYN-ENROLL-1','SYN own patient',$1) RETURNING id", [partyId])).rows[0].id;
  other = (await owned.source.query("INSERT INTO patients(patient_number,full_name) VALUES('SYN-ENROLL-2','SYN other patient') RETURNING id")).rows[0].id;
  await owned.source.query("INSERT INTO invoices(invoice_number,patient_id,total_minor,discount_minor,base_currency,status,created_by) VALUES('SYN-ENROLL-INVOICE',$1,5000,0,'YER','open','synthetic')",[mine]);
  browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  await start();
}, 300_000);
afterAll(async () => { await browser?.close(); await stop(); await owned?.close(); if (storage) rmSync(storage,{recursive:true,force:true}); },60_000);

it('preserves legacy browser login through failed preparation, then commits and admits all three existing accounts', async () => {
  const legacyCookies: string[] = [];
  for (const account of accounts) {
    const page = await browser.newPage();
    await page.goto(`${base}/login`);
    await page.getByLabel('اسم المستخدم',{exact:true}).fill(`SYN-enrollment-${account}`);
    await page.getByLabel('كلمة المرور',{exact:true}).fill(httpTestCredential(`enrollment-${account}`));
    const response = page.waitForResponse(r => r.url().endsWith('/api/auth/login'));
    await page.locator('#login-submit-btn').click(); expect((await response).status()).toBe(200);
    await page.close(); legacyCookies.push(await login(account));
  }
  const hr = (await owned.source.query('SELECT id,user_id FROM hr_staff ORDER BY id')).rows;
  const linksBefore = (await owned.source.query('SELECT id,party_id,specialty FROM users ORDER BY id')).rows;
  const numbersBefore = (await owned.source.query('SELECT id,patient_number FROM patients ORDER BY id')).rows;
  const mapping = accounts.map(account => ({ userId: ids[account], providerPartyId: account === 'doctor' ? partyId : null,
    hrStaffIds: hr.filter(row => row.user_id===ids[account]).map(row => row.id),
    permissions: account === 'doctor' ? doc('own') : account === 'reception' ? doc('all', { 'finance.invoices.view': true }) : doc(),
  }));
  const input = { projectId: ENROLLMENT_TARGET.projectId, environmentId: ENROLLMENT_TARGET.environmentId,
    serviceId: '00000000-0000-4000-8000-000000000001', databaseServiceId: '00000000-0000-4000-8000-000000000002',
    commitSha:'a'.repeat(40), ownerUserId:ids.owner, mapping };
  const c = await owned.source.connect();
  try { await expect(prepareEnrollment(c,{ ...input,mapping:[] })).rejects.toThrow('COMPLETE_MAPPING'); }
  finally { c.release(); }
  expect((await api('/api/auth/me',legacyCookies[0])).status).toBe(200);
  const connection = await owned.source.connect();
  let plan;
  try { plan = await prepareEnrollment(connection,input); }
  finally { connection.release(); }
  // Preparation itself neither drains nor changes entry. All three still sign in.
  for (const account of accounts) await login(account);
  await stop();
  const operator = await owned.source.connect();
  try {
    // Login may legitimately update private account metadata: re-prepare after
    // drain and review the final exact snapshot instead of silently refreshing it.
    plan = await prepareEnrollment(operator,input);
    const approval = await syntheticEnrollmentApproval(plan);
    expect((await commitEnrollment(operator,plan,approval)).replay).toBe(false);
    expect((await commitEnrollment(operator,plan,approval)).replay).toBe(true);
  } finally { operator.release(); }
  await start();
  for (const cookie of legacyCookies) expect((await api('/api/auth/me',cookie)).status).toBe(401);
  for (const account of accounts) {
    const context = await browser.newContext({ viewport:{width:390,height:844} }); const page = await context.newPage();
    await page.goto(`${base}/login`);
    await page.getByLabel('اسم المستخدم',{exact:true}).fill(`SYN-enrollment-${account}`);
    await page.getByLabel('كلمة المرور',{exact:true}).fill(httpTestCredential(`enrollment-${account}`));
    await page.locator('#login-submit-btn').click(); await page.getByTestId('canonical-shell').waitFor();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth<=window.innerWidth+1), {timeout:5000}).toBe(true);
    await context.close();
    const cookie = await login(account);
    const profile = await (await api('/api/auth/me',cookie)).json();
    expect(profile).toMatchObject({canonical:true,isOwner:account==='owner',id:ids[account],doctorPartyId:account==='doctor'?partyId:null});
  }
  expect((await owned.source.query('SELECT id,party_id,specialty FROM users ORDER BY id')).rows).toEqual(linksBefore);
  expect((await owned.source.query('SELECT id,user_id FROM hr_staff ORDER BY id')).rows).toEqual(hr);
  expect((await owned.source.query('SELECT id,patient_number FROM patients ORDER BY id')).rows).toEqual(numbersBefore);
},240_000);

it('enforces owner settings, doctor record scope, finance visibility and ordinary grant/revocation', async () => {
  const owner = await login('owner'), doctor = await login('doctor'), reception = await login('reception');
  expect((await api('/api/staff-access',owner)).status).toBe(200);
  expect((await api('/api/staff-access',doctor)).status).toBe(403);
  expect((await api('/api/patients/'+mine,doctor)).status).toBe(200);
  expect((await api('/api/patients/'+other,doctor)).status).toBe(404);
  expect((await api('/api/invoices?patientId='+mine,doctor)).status).toBe(403);
  expect((await api('/api/invoices?patientId='+mine,reception)).status).toBe(200);
  const directory = await (await api('/api/patients?page=0&filter=all&sort=name',doctor)).json();
  expect(directory).toMatchObject({total:1,projection:{balances:false}});
  expect(directory.rows[0]).not.toHaveProperty('balances');
  expect((await api('/api/settings',owner)).status).toBe(200);
  expect((await api('/api/settings',doctor)).status).toBe(403);
  expect((await api('/api/settings/owner-setup',owner)).status).toBe(200);
  expect((await api('/api/settings/owner-setup',reception)).status).toBe(403);
  const settings = await (await api('/api/settings',owner)).json();
  const change = {'workflow.doctor_financial_view':'true',__reason:'Synthetic owner-only acceptance',__versions:{'workflow.doctor_financial_view':settings.__versions['workflow.doctor_financial_view']}};
  expect((await api('/api/settings',reception,{method:'PATCH',body:JSON.stringify(change)})).status).toBe(403);
  expect((await api('/api/settings',owner,{method:'PATCH',body:JSON.stringify(change)})).status).toBe(200);
  const body = { expectedRevision:1,patientScope:'own',appointmentScope:'none',grants:{'staff.view':true} };
  expect((await api(`/api/staff-access/${ids.doctor}`,owner,{method:'PATCH',body:JSON.stringify(body)})).status).toBe(200);
  expect((await api('/api/auth/me',doctor)).status).toBe(401);
  const fresh = await login('doctor'); expect((await api('/api/staff-access',fresh)).status).toBe(200);
  expect((await api(`/api/staff-access/${ids.doctor}`,owner,{method:'PATCH',body:JSON.stringify({...body,expectedRevision:2,grants:{}})})).status).toBe(200);
  expect((await api('/api/auth/me',fresh)).status).toBe(401);
  expect((await api('/api/staff-access',await login('doctor'))).status).toBe(403);
});

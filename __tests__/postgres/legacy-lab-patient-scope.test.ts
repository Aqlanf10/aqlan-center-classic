import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { assertRealPostgresUrl, stubPostgresEnv } from "./_setup";
import { openBackupTimestampFixture } from "./_backup-timestamp-fixture";
import { sessionCredentialVersion, type SessionPayload } from "../../lib/auth";

assertRealPostgresUrl();
stubPostgresEnv();
const sessionBoundary = vi.hoisted(() => ({ session: vi.fn() }));
vi.mock("../../lib/session", async importOriginal => ({ ...await importOriginal<object>(), requireSession: sessionBoundary.session }));
const db = await import("../../lib/db");
const { GET } = await import("../../app/api/lab/route");
const oldUrl = process.env.DATABASE_URL;
let fixture: Awaited<ReturnType<typeof openBackupTimestampFixture>>;
let actor: SessionPayload;
let patientId: number;
let unrelatedId: number;
let serviceId: number;
const q = async (sql: string, values: unknown[] = []) => (await db.getPool().query(sql, values)).rows;

beforeAll(async () => {
  fixture = await openBackupTimestampFixture({ ...process.env });
  process.env.DATABASE_URL = fixture.source.options.connectionString;
  await db.resetPoolForTesting();
  await db.ensureSchema();
  expect((await q("SHOW server_version_num"))[0].server_version_num).toBe("180006");
  const username = "lab-reader-" + randomUUID();
  const doctor = (await q("INSERT INTO parties(name,kind) VALUES('Synthetic scoped clinician','doctor') RETURNING id"))[0].id;
  const user = (await q("INSERT INTO users(username,display_name,password_hash,role,party_id) VALUES($1,$1,'synthetic-hash','doctor',$2) RETURNING id", [username, doctor]))[0].id;
  actor = { username, userId: user, role: "doctor", expiresAt: Date.now() + 3600000, credentialVersion: sessionCredentialVersion("synthetic-hash") };
  sessionBoundary.session.mockResolvedValue(actor);
  await q("INSERT INTO staff_access_profiles(user_id,patient_scope,grants_json) VALUES($1,'own',$2)", [user, JSON.stringify({"lab.orders.view": true, "lab.pricing.view": false})]);
  const patient = async (name: string, doctorId: number | null) => (await q("INSERT INTO patients(patient_number,full_name,primary_doctor_id) VALUES($1,$1,$2) RETURNING id", [name, doctorId]))[0].id as number;
  patientId = await patient("SYN-SCOPE-LAB-1", doctor);
  unrelatedId = await patient("SYN-SCOPE-LAB-2", null);
  serviceId = (await q("INSERT INTO lab_services(name) VALUES('Synthetic scoped service') RETURNING id"))[0].id;
  for (const [id, lab] of [[patientId,"Synthetic assigned lab"],[unrelatedId,"Synthetic unrelated lab"]]) {
    await q("INSERT INTO lab_orders(patient_id,lab_name,lab_service_id,work_type,status,sent_date,due_date,cost_minor,cost_currency,base_amount_minor,exchange_rate) VALUES($1,$2,$3,'Synthetic work','sent',CURRENT_DATE,CURRENT_DATE,500,'SAR',60000,120)", [id, lab, serviceId]);
  }
}, 180_000);

afterAll(async () => {
  try { await db.resetPoolForTesting(); }
  finally {
    if (oldUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = oldUrl;
    await fixture?.close();
  }
}, 60_000);

it("restricts rows, service counts, historic lab names and the badge to the assigned patients, then applies revocation to the same native session", async () => {
  const read = async (query: string) => GET(new Request("http://test.invalid/api/lab" + query));
  const current = await read("?services=1");
  expect(current.status).toBe(200);
  const view = await current.json();
  expect(view.orders.map((order: {patientId: number}) => order.patientId)).toEqual([patientId]);
  expect(view.orders[0]).toMatchObject({costMinor: null, costCurrency:null});
  for (const key of ["exchangeRate", "baseAmountMinor", "payableId", "financialStatus"]) expect(view.orders[0]).not.toHaveProperty(key);
  expect(view.labs.map((lab: {labName: string}) => lab.labName)).toEqual(["Synthetic assigned lab"]);
  expect(view.labServices.find((row: {id: number}) => row.id === serviceId)).toMatchObject({activeOrdersCount:1,totalOrdersCount:1});
  const other = await read("?patientId=" + unrelatedId);
  expect((await other.json()).orders).toEqual([]);
  expect(await (await read("?summary=1")).json()).toMatchObject({outstanding:1});
  await q("UPDATE staff_access_profiles SET patient_scope='none', version=version+1 WHERE user_id=$1", [actor.userId]);
  expect((await read("?services=1")).status).toBe(403);
  expect((await read("?summary=1")).status).toBe(403);
});

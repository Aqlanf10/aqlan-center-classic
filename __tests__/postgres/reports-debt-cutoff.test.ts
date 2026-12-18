import { expect, it, vi } from "vitest";
import { assertRealPostgresUrl, createIsolatedDatabase, stubPostgresEnv } from "./_setup";

// Run the identical report fixtures against a fresh PostgreSQL 18 database.
// In particular, validate AT TIME ZONE with a UTC database session.
assertRealPostgresUrl();
stubPostgresEnv();
process.env.TEST_DEBT_CUTOFF_DATABASE_URL = await createIsolatedDatabase("aqlan_reports_debt_cutoff_test");
await import("../reports-debt-cutoff.test");
delete process.env.TEST_DEBT_CUTOFF_DATABASE_URL;

// Exercise the real CSV queries in the same synthetic database, with a test-only session.
vi.mock("@/lib/session", () => ({ requireSession: async () => ({ username: "cutoff", role: "admin" }) }));
vi.mock("@/lib/staff-access-server", () => ({ canExportLiveTable: async () => true }));

it("keeps clinic midnight and both lab dates in their original CSV columns", async () => {
  const { getPool } = await import("../../lib/db");
  const { GET } = await import("../../app/api/export/route");
  const db = getPool();
  const { rows: [patient] } = await db.query("INSERT INTO patients (patient_number,full_name) VALUES ('CUT-DATE','Synthetic') RETURNING id");
  await db.query(`INSERT INTO invoices (invoice_number,patient_id,total_minor,discount_minor,base_currency,created_at,status)
    VALUES ('CUT-DATE', $1, 1256, 0, 'USD', '2031-04-30T21:00:00Z', 'open')`, [patient.id]);
  await db.query(`INSERT INTO lab_orders (patient_id,lab_name,work_type,sent_date,due_date,cost_minor,cost_currency)
    VALUES ($1,'Lab','Test','2031-05-01','2031-05-04',425,'USD')`, [patient.id]);
  const read = async (table: string) => {
    const res = await GET(new Request(`http://localhost/api/export?table=${table}&from=2031-05-01&to=2031-05-01`));
    expect(res.status).toBe(200);
    return (await res.text()).split("\r\n")[1].split(",");
  };
  expect((await read("invoices")).slice(0, 6)).toEqual(["CUT-DATE", "Synthetic", "2031-05-01", "1256", "0", "1256"]);
  expect(await read("lab_orders")).toEqual(["Synthetic", "Lab", "Test", "", "2031-05-01", "2031-05-04", "sent", "425", "USD"]);
});

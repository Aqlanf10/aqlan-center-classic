import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.stubEnv("USE_LOCAL_DB", "true");
vi.stubEnv("NODE_ENV", "test");
vi.stubEnv("RAILWAY_PROJECT_ID", "");
vi.stubEnv("SESSION_SECRET", "finance-lab-commission-secret-0123456789abcdef");

let mockSession: {
  userId: number;
  username: string;
  displayName: string;
  role: "admin" | "reception" | "doctor";
} | null = null;

vi.mock("@/lib/session", () => ({
  requireSession: async () => mockSession,
  readSession: async () => mockSession,
  revalidateSessionInTransaction: async () => mockSession,
}));

const db = await import("../lib/db");
const { commissionForPatientAtEventTime } = await import("../lib/commission");
const { partyStatementTotals } = await import("../lib/party-statement");
const { buildGroupedInvoiceLabPayload } = await import("../components/InvoiceGroupedLabLauncher");
const { parseLabTeeth } = await import("../lib/lab");
const { POST: postInvoicesRoute } = await import("../app/api/invoices/route");
const { GET: getLabRoute, POST: postLabRoute } = await import("../app/api/lab/route");

let patientId = 0;
let activeDoctorId = 0;
let labPartyId = 0;
let crownServiceId = 0;
let consultServiceId = 0;

beforeAll(async () => {
  await db.ensureSchema();
  const pool = db.getPool();

  const pRes = await pool.query<{ id: number }>(
    `INSERT INTO patients (patient_number, full_name, phone)
     VALUES ($1, 'مريض اختبار المالية والمختبر', '772345678')
     RETURNING id`,
    [`P-FIN-${randomUUID().slice(0, 6)}`],
  );
  patientId = Number(pRes.rows[0]!.id);

  const docRes = await pool.query<{ id: number }>(
    `INSERT INTO parties (kind, name, phone, commission_percent, is_active)
     VALUES ('doctor', 'د. اختبار العمولات والمختبر', '773000111', 40, TRUE)
     RETURNING id`,
  );
  activeDoctorId = Number(docRes.rows[0]!.id);

  const labRes = await pool.query<{ id: number }>(
    `INSERT INTO parties (kind, name, phone, is_active)
     VALUES ('lab', 'مختبر النخبة الرقمي', '774000222', TRUE)
     RETURNING id`,
  );
  labPartyId = Number(labRes.rows[0]!.id);

  const srvCrown = await pool.query<{ id: number }>(
    `INSERT INTO services (name, category, price_minor, price_configured, is_active)
     VALUES ($1, 'crown', 20000, TRUE, TRUE)
     RETURNING id`,
    [`تاج زركونيا ${randomUUID().slice(0, 5)}`],
  );
  crownServiceId = Number(srvCrown.rows[0]!.id);

  const srvConsult = await pool.query<{ id: number }>(
    `INSERT INTO services (name, category, price_minor, price_configured, is_active)
     VALUES ($1, 'consultation', 5000, TRUE, TRUE)
     RETURNING id`,
    [`استشارة فحص ${randomUUID().slice(0, 5)}`],
  );
  consultServiceId = Number(srvConsult.rows[0]!.id);
});

afterAll(async () => {
  await db.resetPoolForTesting();
});

describe("Point 5: Invoice Doctor Validation, Commission Material Rate (2400 vs 3200), Party Statement & Grouped 5-Teeth Lab Order (#599)", () => {
  const adminSession = {
    userId: 1,
    username: "admin_finance_test",
    displayName: "الإدارة المالية",
    role: "admin" as const,
  };

  it("computes exact doctor commission: collected 10000, lab cost 2000, material consumption 20%, doctor rate 40% => 2400, and 3200 when material-consumption exempt", () => {
    const eventTime = "2026-11-27T10:00:00.000Z";
    const policyAt = () => ({ percent: 40, config: null });
    // 20% material consumption = 2000 basis points
    const materialRateAt = () => 2000;

    // Case A: Standard clinical procedure (not exempt)
    // Share = 10,000, Lab = 2,000 => shareBase = 8,000
    // Material consumption = 20% of 10,000 = 2,000 => netBase = 8,000 - 2,000 = 6,000
    // Doctor 40% of 6,000 = 2,400!
    const standardResult = commissionForPatientAtEventTime(
      [
        {
          id: 501,
          netMinor: 10000,
          currency: "YER",
          createdAt: eventTime,
          doctorShares: [
            {
              doctorId: activeDoctorId,
              amountMinor: 10000,
              currency: "YER",
              category: "crown",
              labCostMinor: 2000,
              materialConsumptionExempt: false,
            },
          ],
        },
      ],
      [{ invoiceId: 501, amount: 10000, sourceTime: eventTime }],
      policyAt,
      undefined,
      { materialRateAt },
    );

    const standardDoc = standardResult.get(activeDoctorId)!;
    expect(standardDoc.YER.netEarnedAfterMaterialRateMinor).toBe(2400);

    // Case B: Exempt from material consumption (materialConsumptionExempt: true)
    // Share = 10,000, Lab = 2,000 => netBase = 8,000
    // Doctor 40% of 8,000 = 3,200!
    const exemptResult = commissionForPatientAtEventTime(
      [
        {
          id: 502,
          netMinor: 10000,
          currency: "YER",
          createdAt: eventTime,
          doctorShares: [
            {
              doctorId: activeDoctorId,
              amountMinor: 10000,
              currency: "YER",
              category: "crown",
              labCostMinor: 2000,
              materialConsumptionExempt: true,
            },
          ],
        },
      ],
      [{ invoiceId: 502, amount: 10000, sourceTime: eventTime }],
      policyAt,
      undefined,
      { materialRateAt },
    );

    const exemptDoc = exemptResult.get(activeDoctorId)!;
    expect(exemptDoc.YER.netEarnedAfterMaterialRateMinor).toBe(3200);
  });

  it("validates doctor on invoices (allows unassigned consultation invoice, rejects unregistered doctorId) and requires active doctor on POST /api/lab", async () => {
    mockSession = adminSession;

    // 1. Invoice WITHOUT doctorId on non-tooth consultation service -> accepted (201)
    const okInvRes = await postInvoicesRoute(
      new Request("http://localhost/api/invoices", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          patientId,
          currency: "YER",
          discount: "0",
          idempotencyKey: `inv-nodoc-${randomUUID()}`,
          items: [
            {
              serviceId: consultServiceId,
              quantity: 1,
              price: "5000",
            },
          ],
        }),
      }),
    );
    expect(okInvRes.status).toBe(201);

    // 2. Invoice WITH unregistered doctorId -> rejected (400)
    const badDocInvRes = await postInvoicesRoute(
      new Request("http://localhost/api/invoices", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          patientId,
          currency: "YER",
          discount: "0",
          idempotencyKey: `inv-baddoc-${randomUUID()}`,
          items: [
            {
              serviceId: consultServiceId,
              doctorId: 999999,
              quantity: 1,
              price: "5000",
            },
          ],
        }),
      }),
    );
    expect(badDocInvRes.status).toBe(400);

    // 3. Lab order WITHOUT doctorId -> rejected (400)
    const missingDocLabRes = await postLabRoute(
      new Request("http://localhost/api/lab", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          patientId,
          workType: "تاج زركونيا",
          partyId: labPartyId,
          labName: "مختبر النخبة الرقمي",
          sentDate: "2026-11-27",
          dueDate: "2026-12-04",
        }),
      }),
    );
    expect(missingDocLabRes.status).toBe(400);
  });

  it("preserves all beneficiary/party statement vouchers and strictly separates currencies (YER, SAR, USD)", async () => {
    const pool = db.getPool();

    await pool.query(
      `INSERT INTO payables (party_id, description, amount_minor, currency, exchange_rate, base_amount_minor)
       VALUES
         ($1, 'مستحق يمني ١', 80000, 'YER', 1, 80000),
         ($1, 'مستحق سعودي ١', 1500, 'SAR', 140, 210000),
         ($1, 'مستحق دولار ١', 400, 'USD', 530, 212000)`,
      [activeDoctorId],
    );

    const payablesRes = await pool.query<{
      id: number;
      amount_minor: number;
      currency: "YER" | "SAR" | "USD";
    }>(`SELECT id, amount_minor, currency FROM payables WHERE party_id = $1 ORDER BY id ASC`, [activeDoctorId]);
    const [yerPayable, sarPayable, usdPayable] = payablesRes.rows;

    // Open a shift for voucher recording
    const shiftRes = await pool.query<{ id: number }>(
      `INSERT INTO cashier_shifts (opened_by, opening_yer)
       VALUES ('admin', 0)
       RETURNING id`,
    );
    const shiftId = Number(shiftRes.rows[0]!.id);

    // Record 3 separate vouchers across YER, SAR, USD (including an unlinked advance in SAR)
    await pool.query(
      `INSERT INTO expenses (voucher_number, category, party_id, shift_id, amount_minor, currency, exchange_rate, base_amount_minor, payable_id, note, created_by)
       VALUES
         ($4, 'عمولة طبيب', $1, $7, 30000, 'YER', 1, 30000, $2, 'سند صرف يمني ١', 'admin'),
         ($5, 'عمولة طبيب', $1, $7, 500, 'SAR', 140, 70000, NULL, 'سند سلفة سعودي مستقل', 'admin'),
         ($6, 'عمولة طبيب', $1, $7, 400, 'USD', 530, 212000, $3, 'سند صرف دولار كامل', 'admin')`,
      [
        activeDoctorId,
        yerPayable!.id,
        usdPayable!.id,
        `VCH-YER-${randomUUID().slice(0, 6)}`,
        `VCH-SAR-${randomUUID().slice(0, 6)}`,
        `VCH-USD-${randomUUID().slice(0, 6)}`,
        shiftId,
      ],
    );

    const statement = await db.partyStatement(activeDoctorId);
    // All 3 vouchers are preserved intact in statement.expenses
    expect(statement.expenses).toHaveLength(3);
    expect(statement.expenses.map((v) => v.currency).sort()).toEqual(["SAR", "USD", "YER"]);

    expect(statement.totals).toEqual([
      {
        currency: "YER",
        owedMinor: 80000,
        settledMinor: 30000,
        remainingMinor: 50000,
        paidMinor: 30000,
        unlinkedPaidMinor: 0,
        openingAdvanceMinor: 0,
        openingOwedMinor: 0,
      },
      {
        currency: "SAR",
        owedMinor: 1500,
        settledMinor: 0,
        remainingMinor: 1500,
        paidMinor: 500,
        unlinkedPaidMinor: 500,
        openingAdvanceMinor: 0,
        openingOwedMinor: 0,
      },
      {
        currency: "USD",
        owedMinor: 400,
        settledMinor: 400,
        remainingMinor: 0,
        paidMinor: 400,
        unlinkedPaidMinor: 0,
        openingAdvanceMinor: 0,
        openingOwedMinor: 0,
      },
    ]);
    // Also verify pure partyStatementTotals helper parity
    expect(partyStatementTotals(statement.payables, statement.expenses, statement.advances)).toEqual(statement.totals);
    void sarPayable;
  });

  it("enforces #599 draft guard on POST /api/invoices AND creates a single grouped lab order from invoice for 5 teeth across both jaws with shade, lab, and note", async () => {
    mockSession = adminSession;
    const fiveTeethBothJaws = [11, 12, 21, 36, 46]; // 3 upper + 2 lower

    // 1. PR #599 barrier: attempting hidden labOrder bundling inside POST /api/invoices returns 409 without mutating DB
    const guardedRes = await postInvoicesRoute(
      new Request("http://localhost/api/invoices", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          patientId,
          currency: "YER",
          discount: "0",
          idempotencyKey: `inv-guard-${randomUUID()}`,
          labIntent: { teeth: fiveTeethBothJaws },
          items: fiveTeethBothJaws.map((toothCode) => ({
            serviceId: crownServiceId,
            doctorId: activeDoctorId,
            toothCode,
            quantity: 1,
            price: "20000",
          })),
        }),
      }),
    );
    expect(guardedRes.status).toBe(409);

    // 2. Save invoice cleanly for the 5 teeth across both jaws
    const savedInvRes = await postInvoicesRoute(
      new Request("http://localhost/api/invoices", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          patientId,
          currency: "YER",
          discount: "0",
          idempotencyKey: `inv-5teeth-${randomUUID()}`,
          items: fiveTeethBothJaws.map((toothCode) => ({
            serviceId: crownServiceId,
            doctorId: activeDoctorId,
            toothCode,
            episodeTeeth: fiveTeethBothJaws,
            groupId: "grp-5teeth",
            quantity: 1,
            price: "20000",
          })),
        }),
      }),
    );
    expect(savedInvRes.status).toBe(201);

    // 3. Issue ONE grouped lab order from the invoice launcher for all 5 teeth across upper & lower jaws
    const groupedPayload = buildGroupedInvoiceLabPayload({
      patientId,
      teeth: fiveTeethBothJaws,
      workType: "تاج زركونيا",
      partyId: labPartyId,
      labName: "مختبر النخبة الرقمي",
      doctorId: activeDoctorId,
      shade: "A2",
      note: "شفافية قاطعية طبيعية وإطباق متوازن للفكين العلوي والسفلي",
      sentDate: "2026-11-27",
      dueDate: "2026-12-04",
    });

    const createLabRes = await postLabRoute(
      new Request("http://localhost/api/lab", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(groupedPayload),
      }),
    );
    expect(createLabRes.status).toBe(201);
    const createdLab = await createLabRes.json();
    expect(createdLab.id).toBeGreaterThan(0);

    // 4. Re-open / re-query GET /api/lab?patientId=... and verify order count === 1 with all 5 teeth, shade, lab, and note intact!
    const reopenLabRes = await getLabRoute(
      new Request(`http://localhost/api/lab?patientId=${patientId}`),
    );
    expect(reopenLabRes.status).toBe(200);
    const reopenBody = await reopenLabRes.json();
    expect(reopenBody.orders).toHaveLength(1);

    const persistedOrder = reopenBody.orders[0];
    expect(persistedOrder.id).toBe(createdLab.id);
    expect(persistedOrder.partyId).toBe(labPartyId);
    expect(persistedOrder.labName).toBe("مختبر النخبة الرقمي");
    expect(persistedOrder.shade).toBe("A2");
    expect(persistedOrder.note).toBe("شفافية قاطعية طبيعية وإطباق متوازن للفكين العلوي والسفلي");

    const parsedMap = parseLabTeeth(persistedOrder.toothNumbers, persistedOrder.toothCode);
    expect(Object.keys(parsedMap).map(Number).sort((a, b) => a - b)).toEqual([11, 12, 21, 36, 46]);
  });
});

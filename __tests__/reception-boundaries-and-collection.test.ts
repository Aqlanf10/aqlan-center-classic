import { randomUUID } from "node:crypto";
import { sessionCredentialVersion } from "../lib/auth";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const tempDocsDir = await mkdtemp(path.join(os.tmpdir(), "aqlan-reception-docs-"));

vi.stubEnv("USE_LOCAL_DB", "true");
vi.stubEnv("NODE_ENV", "test");
vi.stubEnv("RAILWAY_PROJECT_ID", "");
vi.stubEnv("SESSION_SECRET", "reception-boundary-secret-0123456789abcdef");
vi.stubEnv("DOCUMENTS_DIR", tempDocsDir);

let mockSession: {
  userId: number;
  username: string;
  displayName: string;
  role: "admin" | "reception" | "doctor" | "accountant";
} | null = null;

vi.mock("@/lib/session", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/session")>(),
  requireSession: async () => mockSession,
  readSession: async () => mockSession,
}));

const db = await import("../lib/db");
const { SIMILAR_COLLECTION_REVIEW_HEADER } = await import("../lib/similar-collection");
const { POST: postAppointmentsRoute } = await import("../app/api/appointments/route");
const { GET: getPatientRoute } = await import("../app/api/patients/[id]/route");
const { GET: getLedgerRoute } = await import("../app/api/patients/[id]/ledger/route");
const { GET: getShiftsRoute, POST: postShiftsRoute } = await import("../app/api/shifts/route");
const { GET: getPaymentsRoute, POST: postPaymentsRoute } = await import("../app/api/payments/route");
const { GET: getPatientDocsRoute, POST: postPatientDocsRoute } = await import(
  "../app/api/patients/[id]/documents/route"
);
const { GET: getDocumentRoute, DELETE: hideDocumentRoute } = await import("../app/api/documents/[id]/route");
const { GET: getExpensesRoute } = await import("../app/api/expenses/route");
const { GET: getLabAccountingRoute } = await import("../app/api/finance/lab-accounting/route");
const { GET: getReconciliationRoute } = await import("../app/api/finance/reconciliation/route");
const { GET: getOrthoRoute, POST: postOrthoRoute } = await import("../app/api/ortho/route");
const { GET: getReportsRoute } = await import("../app/api/reports/route");
const { default: ReceiptPrintPage } = await import("../app/print/receipt/[id]/page");
const { default: DossierPrintPage } = await import("../app/print/dossier/[id]/page");
const { default: VoucherPrintPage } = await import("../app/print/voucher/[id]/page");

// 1x1 transparent PNG bytes (valid magic bytes + dimensions)
const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

let patientId = 0;
let planId = 0;
let invoiceId = 0;
let clinicalDocId = 0;
let collectedPaymentId = 0;
const today = "2026-11-29";
const receptionSession = {
    expiresAt: Date.now() + 3_600_000,
    credentialVersion: "",
    userId: 0,
    username: "reception_agent_test",
    displayName: "موظف الاستقبال",
    role: "reception" as const,
  };

beforeAll(async () => {
  await db.ensureSchema();
  const pool = db.getPool();
  const passwordHash = randomUUID();
  receptionSession.credentialVersion = sessionCredentialVersion(passwordHash);
  receptionSession.userId = (await pool.query<{ id: number }>(
    "INSERT INTO users(username,display_name,password_hash,role,is_active) VALUES($1,$2,$3,'reception',TRUE) RETURNING id",
    [receptionSession.username, receptionSession.displayName, passwordHash],
  )).rows[0].id;

  const pRes = await pool.query<{ id: number }>(
    `INSERT INTO patients (patient_number, full_name, phone)
     VALUES ($1, 'مريض اختبار الاستقبال', '771234567')
     RETURNING id`,
    [`P-REC-${randomUUID().slice(0, 6)}`],
  );
  patientId = Number(pRes.rows[0]!.id);

  // Seed treatment plan with due installment + clinical note that reception must NOT see
  const planRes = await pool.query<{ id: number }>(
    `INSERT INTO treatment_plans (patient_id, title, status, total_minor, base_currency, consent_at, note)
     VALUES ($1, 'خطة تقويم سرية للطبيب', 'active', 50000, 'YER', NOW(), 'ملاحظة سريرية داخلية')
     RETURNING id`,
    [patientId],
  );
  planId = Number(planRes.rows[0]!.id);

  await pool.query(
    `INSERT INTO plan_installments (plan_id, number, due_date, amount_minor)
     VALUES ($1, 1, '2026-11-01', 15000),
            ($1, 2, '2027-01-01', 35000)`,
    [planId],
  );

  // Seed open invoice for remaining balance check
  const invRes = await pool.query<{ id: number }>(
    `INSERT INTO invoices (patient_id, invoice_number, status, total_minor, discount_minor, base_currency, note)
     VALUES ($1, $2, 'open', 50000, 0, 'YER', 'ملاحظة فاتورة داخلية')
     RETURNING id`,
    [patientId, `INV-REC-${randomUUID().slice(0, 6)}`],
  );
  invoiceId = Number(invRes.rows[0]!.id);

  await pool.query(
    `INSERT INTO invoice_items (invoice_id, description, quantity, unit_price_minor, total_minor)
     VALUES ($1, 'خدمة علاجية', 1, 50000, 50000)`,
    [invoiceId],
  );

  // Seed clinical photo document that reception must NEVER read
  const docRes = await pool.query<{ id: number }>(
    `INSERT INTO patient_documents (patient_id, kind, title, mime_type, size_bytes, sha256, storage_key, uploaded_by)
     VALUES ($1, 'photo', 'صورة سريرية للمريض', 'image/png', $2, 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', 'test-clinical.png', 'doctor1')
     RETURNING id`,
    [patientId, ONE_PIXEL_PNG.byteLength],
  );
  clinicalDocId = Number(docRes.rows[0]!.id);
}, 120_000);

afterAll(async () => {
  await db.resetPoolForTesting();
  await rm(tempDocsDir, { recursive: true, force: true });
});

describe("Point 4: Reception Workspace Journeys & Server-Side Privacy Boundaries (#606, #610, #611, #612)", () => {


  it("requires a current patient scope for every Studio document grant, including hiding files", async () => {
    const pool = db.getPool();
    const suffix = randomUUID();
    const username = "synthetic-doc-" + suffix.slice(0, 8);
    const party = (await pool.query<{id:number}>("INSERT INTO parties(name,kind,is_active) VALUES($1,'doctor',true) RETURNING id", [username])).rows[0].id;
    const account = (await pool.query<{id:number}>("INSERT INTO users(username,display_name,password_hash,role,party_id) VALUES($1,$1,$2,'doctor',$3) RETURNING id", [username, suffix, party])).rows[0].id;
    const owned = (await pool.query<{id:number}>("INSERT INTO patients(patient_number,full_name,primary_doctor_id) VALUES($1,$2,$3) RETURNING id", [suffix, "مريض بروفة المستند", party])).rows[0].id;
    const granted = { "patients.documents.view": true, "patients.documents.upload": true, "patients.documents.delete": true };
    await pool.query("INSERT INTO staff_access_profiles(user_id,grants_json,patient_scope) VALUES ($1,$2,'own')", [account, JSON.stringify(granted)]);
    mockSession = { userId: account, username, displayName: username, role: "doctor" };
    const context = (id: number) => ({ params: Promise.resolve({ id: String(id) }) });
    const request = () => new Request("http://localhost/api/documents");
    const upload = (id: number) => {
      const form = new FormData();
      form.append("file", new Blob([new Uint8Array(ONE_PIXEL_PNG)], { type: "image/png" }), "synthetic.png");
      form.append("kind", "photo");
      return postPatientDocsRoute(new Request(request(), { method: "POST", body: form }), context(id));
    };
    const hide = (id: number) => hideDocumentRoute(new Request(request(), { method: "DELETE", body: JSON.stringify({ note: "حذف المستند التجريبي" }) }), context(id));
    const stored = await upload(owned);
    expect(stored.status).toBe(201);
    const { id } = await stored.json();
    expect((await getPatientDocsRoute(request(), context(owned))).status).toBe(200);
    expect((await getDocumentRoute(request(), context(id))).status).toBe(200);
    async function checkDenied(patient: number, document: number) {
      expect((await getPatientDocsRoute(request(), context(patient))).status).toBe(403);
      expect((await getDocumentRoute(request(), context(document))).status).toBe(403);
      expect((await upload(patient)).status).toBe(403);
      expect((await hide(document)).status).toBe(403);
    }
    await checkDenied(patientId, clinicalDocId);
    await pool.query("UPDATE staff_access_profiles SET patient_scope='none',version=version+1 WHERE user_id=$1", [account]);
    await checkDenied(owned, id);
    expect((await pool.query("SELECT count(*)::int AS n FROM patient_documents WHERE patient_id=$1 AND removed_at IS NULL", [owned])).rows[0].n).toBe(1);
    await pool.query("UPDATE staff_access_profiles SET patient_scope='own',version=version+1 WHERE user_id=$1", [account]);
    expect((await hide(id)).status).toBe(200);
  });

  it("allows reception to book an appointment, open patient account, and view remaining balance & due installment without leaking clinical notes", async () => {
    mockSession = receptionSession;

    const bookRes = await postAppointmentsRoute(
      new Request("http://localhost/api/appointments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          patientId,
          date: today,
          time: "10:30",
          durationMinutes: 30,
          note: "حجز من شاشة الاستقبال",
        }),
      }),
    );
    expect([200, 201]).toContain(bookRes.status);

    const moneyRes = await getPatientRoute(
      new Request(`http://localhost/api/patients/${patientId}?projection=reception-money`),
      { params: Promise.resolve({ id: String(patientId) }) },
    );
    expect(moneyRes.status).toBe(200);
    const money = await moneyRes.json();
    expect(money.id).toBe(patientId);

    const yerBalance = money.balances.find((b: { currency: string }) => b.currency === "YER");
    expect(yerBalance.dueMinor).toBe(50000);
    expect(money.agreements.length).toBeGreaterThanOrEqual(1);
    const agreement = money.agreements.find((a: { id: number }) => a.id === planId);
    expect(agreement).toBeDefined();
    expect(agreement.dueNowMinor).toBe(15000);
    // Ensure clinical title / notes are redacted
    expect(JSON.stringify(money)).not.toContain("خطة تقويم سرية للطبيب");
    expect(JSON.stringify(money)).not.toContain("ملاحظة سريرية داخلية");

    const ledgerRes = await getLedgerRoute(
      new Request(`http://localhost/api/patients/${patientId}/ledger?view=account`),
      { params: Promise.resolve({ id: String(patientId) }) },
    );
    expect(ledgerRes.status).toBe(200);
    const ledgerPayload = await ledgerRes.json();
    expect(ledgerPayload.balance.dueMinor).toBe(50000);
    expect(JSON.stringify(ledgerPayload)).not.toContain("ملاحظة فاتورة داخلية");
  });

  it("allows reception to open a shift without seeing cash-box totals, and enforces payment retry idempotency (1 movement & 1 receipt)", async () => {
    mockSession = receptionSession;

    const openShiftRes = await postShiftsRoute(
      new Request("http://localhost/api/shifts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ openingCash: "0", note: "وردية استقبال اختبارية" }),
      }),
    );
    expect([200, 201]).toContain(openShiftRes.status);

    const shiftsRes = await getShiftsRoute();
    expect(shiftsRes.status).toBe(200);
    const shiftsBody = await shiftsRes.json();
    expect(shiftsBody.open).toBeTruthy();
    expect(shiftsBody.open.id).toBeGreaterThan(0);
    // Cash-box totals, drawer breakdown, and clinic collections are withheld from reception
    expect(shiftsBody.drawer).toBeUndefined();
    expect(shiftsBody.totals).toBeUndefined();
    expect(shiftsBody.payments).toBeUndefined();
    expect(shiftsBody.expenses).toBeUndefined();

    const idemKey = `pay-rec-retry-${randomUUID()}`;
    const makePaymentRequest = () =>
      new Request("http://localhost/api/payments", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": idemKey,
          [SIMILAR_COLLECTION_REVIEW_HEADER]: "none",
        },
        body: JSON.stringify({
          patientId,
          invoiceId,
          amount: "15000",
          currency: "YER",
          method: "cash",
        }),
      });

    const firstAttempt = await postPaymentsRoute(makePaymentRequest());
    expect(firstAttempt.status).toBe(201);
    const firstReceipt = await firstAttempt.json();
    collectedPaymentId = Number(firstReceipt.id);
    expect(collectedPaymentId).toBeGreaterThan(0);

    // Retry with identical Idempotency-Key -> replays exact receipt (200), no duplicate movement!
    const retryAttempt = await postPaymentsRoute(makePaymentRequest());
    expect(retryAttempt.status).toBe(200);
    const replayedReceipt = await retryAttempt.json();
    expect(replayedReceipt.id).toBe(firstReceipt.id);
    expect(replayedReceipt.receiptNumber).toBe(firstReceipt.receiptNumber);

    const pool = db.getPool();
    const countRows = await pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM payments WHERE patient_id = $1`,
      [patientId],
    );
    expect(Number(countRows.rows[0]!.cnt)).toBe(1);
  });

  it("allows reception to print the collected receipt ONLY with matching ?patientId= and blocks dossier/voucher prints (#610, #612)", async () => {
    mockSession = receptionSession;

    // Missing ?patientId= -> notFound() throws
    await expect(
      ReceiptPrintPage({
        params: Promise.resolve({ id: String(collectedPaymentId) }),
        searchParams: Promise.resolve({}),
      }),
    ).rejects.toThrow();

    // Wrong ?patientId= -> notFound() throws
    await expect(
      ReceiptPrintPage({
        params: Promise.resolve({ id: String(collectedPaymentId) }),
        searchParams: Promise.resolve({ patientId: String(patientId + 999) }),
      }),
    ).rejects.toThrow();

    // Matching ?patientId= -> renders receipt print element
    const renderedReceipt = await ReceiptPrintPage({
      params: Promise.resolve({ id: String(collectedPaymentId) }),
      searchParams: Promise.resolve({ patientId: String(patientId) }),
    });
    expect(renderedReceipt).toBeTruthy();

    // Clinical dossier print (#612) -> denied for reception
    await expect(
      DossierPrintPage({
        params: Promise.resolve({ id: String(patientId) }),
      }),
    ).rejects.toThrow();

    // Expense voucher print (#610) -> denied for reception
    await expect(
      VoucherPrintPage({
        params: Promise.resolve({ id: "1" }),
      }),
    ).rejects.toThrow();
  });

  it("allows reception to upload external xray/report/other documents while blocking reading or downloading patient photos/documents", async () => {
    mockSession = receptionSession;

    const uploadForm = new FormData();
    uploadForm.set("kind", "xray");
    uploadForm.set("title", "أشعة بانوراما خارجية");
    uploadForm.set("file", new File([ONE_PIXEL_PNG], "external-xray.png", { type: "image/png" }));

    const uploadRes = await postPatientDocsRoute(
      new Request(`http://localhost/api/patients/${patientId}/documents`, {
        method: "POST",
        body: uploadForm,
      }),
      { params: Promise.resolve({ id: String(patientId) }) },
    );
    expect(uploadRes.status).toBe(201);
    expect(await uploadRes.json()).toEqual({ uploaded: true });

    // Reception cannot upload clinical 'photo' kind
    const photoForm = new FormData();
    photoForm.set("kind", "photo");
    photoForm.set("file", new File([ONE_PIXEL_PNG], "intraoral.png", { type: "image/png" }));
    const photoUploadRes = await postPatientDocsRoute(
      new Request(`http://localhost/api/patients/${patientId}/documents`, {
        method: "POST",
        body: photoForm,
      }),
      { params: Promise.resolve({ id: String(patientId) }) },
    );
    expect(photoUploadRes.status).toBe(400);

    // Reception cannot list or view/download patient documents or photos
    const listDocsRes = await getPatientDocsRoute(
      new Request(`http://localhost/api/patients/${patientId}/documents`),
      { params: Promise.resolve({ id: String(patientId) }) },
    );
    expect(listDocsRes.status).toBe(403);

    const readDocRes = await getDocumentRoute(
      new Request(`http://localhost/api/documents/${clinicalDocId}`),
      { params: Promise.resolve({ id: String(clinicalDocId) }) },
    );
    expect(readDocRes.status).toBe(403);
  });

  it("enforces server-side denials on clinic revenue, daily payments, expenses (#610), lab accounting/reconciliation (#611), and ortho clinical routes", async () => {
    mockSession = receptionSession;

    const dailyPaymentsRes = await getPaymentsRoute(new Request(`http://localhost/api/payments?date=${today}`));
    expect(dailyPaymentsRes.status).toBe(403);

    const expensesRes = await getExpensesRoute(new Request(`http://localhost/api/expenses?date=${today}`));
    expect(expensesRes.status).toBe(403);

    const labAccRes = await getLabAccountingRoute();
    expect(labAccRes.status).toBe(403);

    const reconRes = await getReconciliationRoute(new NextRequest("http://localhost/api/finance/reconciliation"));
    expect(reconRes.status).toBe(403);

    const orthoGetRes = await getOrthoRoute(new Request("http://localhost/api/ortho"));
    expect(orthoGetRes.status).toBe(403);

    const orthoPostRes = await postOrthoRoute(
      new Request("http://localhost/api/ortho", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ patientId }),
      }),
    );
    expect(orthoPostRes.status).toBe(403);

    // Clinic revenue report (?report=daily) is strictly denied (403) for reception
    const clinicRevRes = await getReportsRoute(
      new Request(`http://localhost/api/reports?report=daily&from=${today}&to=${today}`),
    );
    expect(clinicRevRes.status).toBe(403);

    // Operational appointments report (?report=appointments) is allowed (200) and strips clinic revenue/money fields
    const opsReportRes = await getReportsRoute(
      new Request(`http://localhost/api/reports?report=appointments&period=custom&from=${today}&to=${today}`),
    );
    expect(opsReportRes.status).toBe(200);
    const opsReport = await opsReportRes.json();
    expect(opsReport.result).toBeDefined();
    expect(opsReport.result.revenue).toBeUndefined();
    expect(opsReport.result.expenses).toBeUndefined();
    expect(opsReport.result.cashFlow).toBeUndefined();
  });
  it("revokes patient-specific financial reads and collection when the live patient scope becomes none", async () => {
    mockSession = receptionSession;
    const { resolveLiveStaffAccess } = await import("../lib/staff-access-server");
    const { canViewPatientMoney } = await import("../lib/patient-access");
    const pool = db.getPool();
    const before = await resolveLiveStaffAccess(receptionSession);
    expect(before?.patientScope).toBe("all");
    expect(await canViewPatientMoney(receptionSession, patientId)).toBe(true);
    await pool.query("INSERT INTO staff_access_profiles(user_id,version,grants_json,patient_scope,appointment_scope) VALUES($1,2,'{}','none','all')", [receptionSession.userId]);
    try {
      const restricted = await resolveLiveStaffAccess(receptionSession);
      expect(restricted?.effective["finance.patient_balance.view"]).toBe(true);
      expect(restricted?.patientScope).toBe("none");
      expect(await canViewPatientMoney(receptionSession, patientId)).toBe(false);
      const ledger = await getLedgerRoute(new Request("http://localhost/api/patients/" + patientId + "/ledger"), { params: Promise.resolve({ id: String(patientId) }) });
      expect(ledger.status).toBe(403);
      const { GET: plans } = await import("../app/api/plans/route");
      expect((await plans(new Request("http://localhost/api/plans?patientId=" + patientId))).status).toBe(403);
      const payment = await postPaymentsRoute(new Request("http://localhost/api/payments", { method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
        body: JSON.stringify({ patientId, currency: "YER", amount: "100", method: "cash" }) }));
      expect(payment.status).toBe(403);
    } finally {
      await pool.query("DELETE FROM staff_access_profiles WHERE user_id=$1", [receptionSession.userId]);
    }
  });

});

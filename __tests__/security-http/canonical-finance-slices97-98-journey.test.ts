/**
 * M2 slices 97 & 98 — Finance Group 4 completion on the built application,
 * owned PostgreSQL database and server. Synthetic data only; zero DDL on requests.
 */
import { afterAll, beforeAll, expect, it } from "vitest";
import { openCanonicalJourney, type CanonicalJourney } from "./_canonical-journey-harness";

const ACCOUNTS = {
  owner: {
    username: "canon-g498-owner",
    role: "admin",
    display: "المالك التجريبي",
  },
  reception: {
    username: "canon-g498-front",
    role: "reception",
    display: "استقبال اصطناعي",
    patientScope: "all",
    grants: { "finance.shifts.view": true, "finance.shifts.operate": true, "finance.reconciliation.view": true, "reports.financial.view": true, "finance.expenses.view": true, "finance.suppliers.view": true, "finance.payments.view": true, "finance.payments.collect": true, "finance.receipts.print-own": true, "finance.receipts.print-all": true },
  },
  supplierClerk: {
    username: "canon-g498-supp",
    role: "accountant",
    display: "محاسب الموردين",
    grants: { "finance.suppliers.view": true, "finance.payables.record": true },
  },
  revReporter: {
    username: "canon-g498-rev",
    role: "accountant",
    display: "قارئ الإيرادات",
    grants: { "reports.financial.view": true },
  },
  fullAccountant: {
    username: "canon-g498-acc",
    role: "accountant",
    display: "المحاسب الكامل",
    patientScope: "all",
    grants: {
      "reports.financial.view": true,
      "finance.expenses.view": true,
      "finance.profits.view": true,
      "finance.journal.post": true,
      "finance.reconciliation.view": true,
      "finance.fx.manage": true,
    },
  },
  docOwn: {
    username: "canon-g498-doc",
    role: "doctor",
    doctor: true,
    patientScope: "own",
    display: "الطبيب المرتبط",
    grants: { "finance.commissions.view-own": true, "finance.suppliers.view": true },
  },
} as const;

type Key = keyof typeof ACCOUNTS;
let journey: CanonicalJourney<Key>;
const ctx = { otherDoctorId: 0, supplierId: 0 };

beforeAll(async () => {
  journey = await openCanonicalJourney({
    portOffset: 150,
    accounts: ACCOUNTS,
    ownerKey: "owner",
    async seed(db, _ids, parties) {
      await db.query(
        `INSERT INTO settings(key, value) VALUES
          ('finance.rate.SAR', '140'),
          ('finance.rate.USD', '530')
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      );
      if (parties.docOwn) {
        await db.query("UPDATE parties SET commission_percent = 35 WHERE id = $1", [parties.docOwn]);
      }
      ctx.otherDoctorId = (
        await db.query<{ id: number }>(
          "INSERT INTO parties(name, kind, commission_percent) VALUES('د. تجريبي آخر', 'doctor', 45) RETURNING id",
        )
      ).rows[0].id;
      ctx.supplierId = (
        await db.query<{ id: number }>(
          "INSERT INTO parties(name, kind, currency) VALUES('مورد تجريبي', 'supplier', 'YER') RETURNING id",
        )
      ).rows[0].id;
    },
  });
}, 300_000);

afterAll(async () => {
  await journey?.close();
}, 60_000);

it("HTTP: /api/parties omits commissionPercent without grant; /api/payables records with atomic audit and zero DDL", async () => {
  const supp = await journey.login("supplierClerk");
  const partiesRes = await journey.api("/api/parties?kind=doctor", supp.cookie);
  expect(partiesRes.status).toBe(200);
  expect(partiesRes.headers.get("cache-control") ?? "").toMatch(/no-store/);
  const partiesJson = (await partiesRes.json()) as Record<string, unknown>[];
  expect(partiesJson.length).toBeGreaterThanOrEqual(2);
  for (const row of partiesJson) {
    expect(row).not.toHaveProperty("commissionPercent");
  }

  // Own-commission doctor sees ONLY own commissionPercent, never other doctor's
  const doc = await journey.login("docOwn");
  const docParties = (await (await journey.api("/api/parties?kind=doctor", doc.cookie)).json()) as {
    id: number;
    commissionPercent?: number;
  }[];
  expect(docParties.find((p) => p.id === journey.parties.docOwn)?.commissionPercent).toBe(35);
  expect(docParties.find((p) => p.id === ctx.otherDoctorId)).not.toHaveProperty("commissionPercent");

  // Create payable under finance.payables.record
  const createdPayable = await journey.api("/api/payables", supp.cookie, {
    method: "POST",
    body: JSON.stringify({
      partyId: ctx.supplierId,
      description: "فاتورة توريد تجريبية",
      currency: "YER",
      amount: "25000",
    }),
  });
  expect(createdPayable.status).toBe(201);
  expect((await journey.api("/api/parties", supp.cookie, { method: "POST", body: JSON.stringify({ name: "مرفوض", kind: "supplier" }) })).status).toBe(403);
  expect(await journey.ddlLog()).toEqual([]);
});

it("HTTP: /api/accounting, /api/finance/report, /api/finance/fx and /api/finance/commissions run on RR snapshots with zero DDL", async () => {
  const rev = await journey.login("revReporter");
  const revRepRes = await journey.api("/api/finance/report?from=2026-01-01&to=2026-12-31", rev.cookie);
  expect(revRepRes.status).toBe(200);
  const revRep = await revRepRes.json();
  expect(revRep).toHaveProperty("income");
  expect(revRep).not.toHaveProperty("expenses");
  expect(revRep).not.toHaveProperty("netMinor");

  expect(
    (
      await journey.api("/api/accounting", rev.cookie, {
        method: "POST",
        body: JSON.stringify({
          date: "2026-03-01",
          description: "مرفوض",
          lines: [
            { accountCode: "5901", currency: "YER", amount: "1000", side: "debit" },
            { accountCode: "2101", currency: "YER", amount: "1000", side: "credit" },
          ],
        }),
      })
    ).status,
  ).toBe(403);

  const acc = await journey.login("fullAccountant");
  const posted = await journey.api("/api/accounting", acc.cookie, {
    method: "POST",
    body: JSON.stringify({
      date: "2026-03-01",
      description: "قيد يدوي تجريبي",
      lines: [
        { accountCode: "5901", currency: "YER", amount: "3000", side: "debit" },
        { accountCode: "2101", currency: "YER", amount: "3000", side: "credit" },
      ],
    }),
  });
  expect(posted.status).toBe(201);

  const ledgerRes = await journey.api("/api/accounting?from=2026-03-01&to=2026-03-31", acc.cookie);
  expect(ledgerRes.status).toBe(200);

  const fullRep = await (await journey.api("/api/finance/report?from=2026-01-01&to=2026-12-31", acc.cookie)).json();
  expect(fullRep).toHaveProperty("expenses");
  expect(fullRep).toHaveProperty("netMinor");

  const fxRes = await journey.api("/api/finance/fx", acc.cookie);
  expect(fxRes.status).toBe(200);
  const fxPost = await journey.api("/api/finance/fx", acc.cookie, {
    method: "POST",
    body: JSON.stringify({ currency: "USD" }),
  });
  expect(fxPost.status).toBe(409);

  const doc = await journey.login("docOwn");
  const commRes = await journey.api("/api/finance/commissions?from=2026-01-01&to=2026-12-31", doc.cookie);
  expect(commRes.status).toBe(200);
  expect((await commRes.json()).isPersonalOnly).toBe(true);
  expect((await journey.api("/api/finance/commissions", rev.cookie)).status).toBe(403);
  expect(await journey.ddlLog()).toEqual([]);
});

it("opens Studio leadership and reads the trial balance in all three currencies without posting or acknowledging a check", async () => {
  const financialFootprint = async () => (await journey.db.query(`
    SELECT (SELECT count(*)::int FROM journal_manual) AS journals,
      (SELECT count(*)::int FROM journal_manual_lines) AS lines,
      (SELECT count(*)::int FROM audit_log WHERE action LIKE 'accounting.trial_balance.%') AS checks,
      (SELECT count(*)::int FROM hr_tasks) AS tasks`)).rows[0];
  const context = await journey.browser.newContext({ locale: "ar-YE", viewport: { width: 1280, height: 900 } });
  try {
    const page = await context.newPage();
    await journey.browserLogin(page, "fullAccountant");
    const before = await financialFootprint();
    await page.goto(journey.baseUrl + "/executive");
    const trial = page.getByTestId("leadership-trial-balance");
    await trial.waitFor();
    for (const currency of ["YER", "SAR", "USD"]) await trial.getByText(currency, { exact: true }).waitFor();
    expect(await trial.getByRole("button", { name: "فحص التوازن الآن" }).count()).toBe(0);
    const oldUrl = await page.evaluate(async () => {
      const response = await fetch("/api/accounting/trial-balance-check?ensureDaily=1");
      return { status: response.status, body: await response.json() };
    });
    expect(oldUrl.status).toBe(200);
    expect(oldUrl.body).toMatchObject({ trigger: "status" });
    expect(await financialFootprint()).toEqual(before);
    const front = await journey.login("reception");
    expect((await journey.api("/api/accounting/trial-balance-check", front.cookie)).status).toBe(403);
    expect((await journey.api("/api/reports?report=daily-outflow", front.cookie)).status).toBe(403);
    expect(await financialFootprint()).toEqual(before);
  } finally { await context.close(); }
});

it("lets reception collect, print and reprint its own receipt while withholding another issuer’s receipt, supplier statements and clinic totals", async () => {
  const front = await journey.login("reception");
  const owner = await journey.login("owner");
  const open = await journey.api("/api/shifts", owner.cookie, {
    method: "POST", body: JSON.stringify({ opening: { YER: "0", SAR: "0", USD: "0" } }),
  });
  expect(open.status).toBe(201);
  const patient = (await journey.db.query("INSERT INTO patients(patient_number,full_name) VALUES('SYN-FIN-RECEIPT','مريض سند تجريبي') RETURNING id")).rows[0].id;
  const issue = async (cookie: string, amount: string, idempotencyKey: string) => {
    const response = await journey.api("/api/payments", cookie, {
      method: "POST",
      headers: { "Idempotency-Key": idempotencyKey },
      body: JSON.stringify({ patientId: patient, currency: "YER", kind: "payment", amount, method: "cash" }),
    });
    expect(response.status).toBe(201);
    return (await response.json()) as { id: number; receiptNumber: string };
  };
  const own = await issue(front.cookie, "1000", "synthetic-fin-front-001");
  const shift = await (await journey.api("/api/shifts", front.cookie)).json();
  expect(shift.open.id).toBeGreaterThan(0);
  expect(shift.drawer).toBeNull();
  expect(shift.open).not.toHaveProperty("expected");
  expect(shift).not.toHaveProperty("expenses");
  const refusedClose = await journey.api("/api/shifts", front.cookie, {
    method: "PATCH", body: JSON.stringify({ id: shift.open.id, counted: { YER: "0" } }),
  });
  expect(refusedClose.status).toBe(409);
  const difference = await refusedClose.json();
  expect(difference.code).toBe("difference_reason_required");
  expect(difference).not.toHaveProperty("expected");
  expect(difference).not.toHaveProperty("difference");
  expect((await journey.api("/api/finance/reconciliation", front.cookie)).status).toBe(403);
  expect((await journey.api("/api/finance/report", front.cookie)).status).toBe(403);
  const other = await issue(owner.cookie, "2200", "synthetic-fin-owner-001");
  expect((await journey.api("/print/receipt/" + other.id, front.cookie)).status).toBe(404);
  expect((await journey.api("/api/print-log", front.cookie, {
    method: "POST", body: JSON.stringify({ docType: "receipt", docId: other.id }),
  })).status).toBe(404);
  expect((await journey.api("/print/party/" + ctx.supplierId, front.cookie)).status).toBe(404);
  expect((await journey.api("/api/payments", front.cookie)).status).toBe(403);
  const context = await journey.browser.newContext({ locale: "ar-YE", viewport: { width: 390, height: 844 } });
  try {
    const page = await context.newPage();
    await page.addInitScript(() => { window.print = () => {}; });
    await journey.browserLogin(page, "reception");
    await page.goto(journey.baseUrl + "/print/receipt/" + own.id + "?patientId=" + patient);
    expect(await page.locator(".sheet").innerText()).toContain(own.receiptNumber);
    for (const previous of [0, 1]) {
      const claim = page.waitForResponse(r => r.request().method() === "POST" && new URL(r.url()).pathname === "/api/print-log");
      await page.getByRole("button", { name: "اطبع", exact: true }).click();
      expect(await (await claim).json()).toEqual({ previous, reprint: previous > 0 });
      await page.evaluate(() => window.dispatchEvent(new Event("afterprint")));
    }
    const rows = await journey.db.query("SELECT actor,action FROM audit_log WHERE entity='receipt' AND entity_id=$1 AND action=ANY($2::text[]) ORDER BY id",
      [String(own.id), ["document.print", "document.reprint"]]);
    expect(rows.rows).toEqual([{ actor: ACCOUNTS.reception.username, action: "document.print" }, { actor: ACCOUNTS.reception.username, action: "document.reprint" }]);
  } finally { await context.close(); }
});

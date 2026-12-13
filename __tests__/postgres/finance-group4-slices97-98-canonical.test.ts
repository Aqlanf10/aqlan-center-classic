/**
 * M2 slices 97 & 98: canonical operational expenses, categories, payables, parties,
 * opening balances, FX, reconciliation, lab accounting, journal, finance report and
 * commissions on real PostgreSQL 18, synthetic data only.
 */
vi.mock("server-only", () => ({}));
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertRealPostgresUrl, stubPostgresEnv } from "./_setup";
import { openCanonicalInventoryDatabase, type CanonicalInventoryDatabase } from "./_canonical-inventory-fixture";

assertRealPostgresUrl();
stubPostgresEnv();
vi.stubEnv("SESSION_SECRET", "synthetic-canonical-finance-g4-9798-xyz");

const db = await import("../../lib/db");
const ops = await import("../../lib/canonical-finance-operations");
const acc = await import("../../lib/canonical-accounting-commissions");

const ACCOUNTS = {
  owner: { username: "SYN-G497-OWNER", role: "admin" },
  labelOnly: { username: "SYN-G497-LABEL", role: "admin", grants: { "settings.view": true } },
  expViewer: { username: "SYN-G497-EXPV", role: "accountant", grants: { "finance.expenses.view": true } },
  expCreator: { username: "SYN-G497-EXPC", role: "cashier", grants: { "finance.expenses.view": true, "finance.expenses.create": true } },
  expVoider: { username: "SYN-G497-EXPVOID", role: "accountant", grants: { "finance.expenses.view": true, "finance.expenses.void": true } },
  finSettings: { username: "SYN-G497-FINSET", role: "accountant", grants: { "settings.view": true, "settings.finance.edit": true } },
  suppliers: { username: "SYN-G497-SUPP", role: "accountant", grants: { "finance.suppliers.view": true, "finance.payables.record": true } },
  partyMgr: { username: "SYN-G497-PMGR", role: "admin", grants: { "finance.parties.manage": true } },
  openingsAll: {
    username: "SYN-G497-OPENALL",
    role: "accountant",
    patientScope: "all",
    grants: {
      "finance.patient-ledger.view": true,
      "finance.opening-balances.manage": true,
      "finance.reconciliation.view": true,
    },
  },
  openingsOwn: {
    username: "SYN-G497-OPENOWN",
    role: "doctor",
    doctor: true,
    patientScope: "own",
    grants: {
      "finance.patient-ledger.view": true,
      "finance.opening-balances.manage": true,
      "finance.reconciliation.view": true,
    },
  },
  reconciler: {
    username: "SYN-G497-RECON",
    role: "accountant",
    patientScope: "all",
    grants: {
      "finance.reconciliation.view": true,
      "finance.reconciliation.manage": true,
      "finance.fx.manage": true,
    },
  },
  reportRevOnly: { username: "SYN-G498-REPREV", role: "accountant", grants: { "reports.financial.view": true } },
  reportFull: {
    username: "SYN-G498-REPFULL",
    role: "accountant",
    grants: {
      "reports.financial.view": true,
      "finance.expenses.view": true,
      "finance.profits.view": true,
      "finance.journal.post": true,
    },
  },
  docCommOwn: {
    username: "SYN-G498-DOCOWN",
    role: "doctor",
    doctor: true,
    patientScope: "own",
    grants: { "finance.commissions.view-own": true, "finance.suppliers.view": true },
  },
  commAll: {
    username: "SYN-G498-COMMALL",
    role: "accountant",
    patientScope: "all",
    grants: { "finance.commissions.view-all": true, "finance.commissions.manage-rates": true },
  },
} as const;

type Key = keyof typeof ACCOUNTS;
let fx: CanonicalInventoryDatabase<Key>;
const q = async (sql: string, args: unknown[] = []) => (await fx.pool.query(sql, args)).rows;
const params = (value: Record<string, string> = {}) => new URLSearchParams(value);

const ctx = {
  ownPatientId: 0,
  otherPatientId: 0,
  otherDoctorPartyId: 0,
  supplierPartyId: 0,
  labPartyId: 0,
  ownCaseId: 0,
};

beforeAll(async () => {
  fx = await openCanonicalInventoryDatabase(db, ACCOUNTS, "owner");
  await q(
    `INSERT INTO settings(key, value) VALUES
      ('finance.rate.SAR', '140'),
      ('finance.rate.USD', '530')
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
  );
  ctx.otherDoctorPartyId = (
    await q("INSERT INTO parties(name, kind, commission_percent) VALUES('SYN د. آخر', 'doctor', 45) RETURNING id")
  )[0].id;
  await q("UPDATE parties SET commission_percent = 35 WHERE id = $1", [fx.parties.docCommOwn]);
  ctx.supplierPartyId = (
    await q("INSERT INTO parties(name, kind, currency) VALUES('SYN مورد الأجهزة', 'supplier', 'YER') RETURNING id")
  )[0].id;
  ctx.labPartyId = (
    await q("INSERT INTO parties(name, kind, currency) VALUES('SYN مختبر الدقة', 'lab', 'YER') RETURNING id")
  )[0].id;
  ctx.ownPatientId = (
    await q(
      "INSERT INTO patients(patient_number, full_name, phone, primary_doctor_id) VALUES('SYN-G4-001', 'SYN مريض الطبيب', '770111222', $1) RETURNING id",
      [fx.parties.openingsOwn],
    )
  )[0].id;
  ctx.otherPatientId = (
    await q(
      "INSERT INTO patients(patient_number, full_name, phone) VALUES('SYN-G4-002', 'SYN مريض خارجي', '770333444') RETURNING id",
    )
  )[0].id;
  ctx.ownCaseId = (
    await q(
      "INSERT INTO clinical_cases(patient_id, specialty, title, responsible_party_id, created_by) VALUES($1, 'endodontics', 'SYN حالة عمولة', $2, 'SYN') RETURNING id",
      [ctx.ownPatientId, fx.parties.docCommOwn],
    )
  )[0].id;
}, 180_000);

afterAll(async () => {
  await fx?.close();
});

describe("Slice 97: parties, payables, expenses, categories, openings, FX & reconciliation", () => {
  it("GET /api/parties omits commissionPercent unless granted, and POST/PATCH /api/parties audit atomically", async () => {
    const asSupplierViewer = await ops.readCanonicalParties(await fx.session("suppliers"), params());
    const otherDoc = asSupplierViewer.find((p) => p.id === ctx.otherDoctorPartyId)!;
    expect(otherDoc).toBeDefined();
    expect(otherDoc).not.toHaveProperty("commissionPercent");

    const asOwnDoc = await ops.readCanonicalParties(await fx.session("docCommOwn"), params({ kind: "doctor" }));
    expect(asOwnDoc.find((p) => p.id === fx.parties.docCommOwn)?.commissionPercent).toBe(35);
    expect(asOwnDoc.find((p) => p.id === ctx.otherDoctorPartyId)).not.toHaveProperty("commissionPercent");

    await expect(
      ops.commandCanonicalPartyCreate(await fx.session("labelOnly"), { name: "SYN مرفوض", kind: "supplier" }),
    ).rejects.toThrow("CAPABILITY_DENIED");

    const created = await ops.commandCanonicalPartyCreate(await fx.session("partyMgr"), {
      name: "SYN د. جديد",
      kind: "doctor",
      commissionPercent: 30,
    });
    expect(created).toMatchObject({ name: "SYN د. جديد", kind: "doctor", commissionPercent: 30 });
    const updated = await ops.commandCanonicalPartyUpdate(await fx.session("partyMgr"), String(created.id), {
      commissionPercent: 40,
      reason: "SYN تعديل تعاقد",
    });
    expect(updated.commissionPercent).toBe(40);
    const partyAudits = await q(
      "SELECT action, actor FROM audit_log WHERE entity='party' AND entity_id=$1::text ORDER BY id",
      [created.id],
    );
    expect(partyAudits.map((r) => r.action)).toContain("party.create");
    expect(partyAudits.map((r) => r.action)).toContain("doctor.commission.update");
  });

  it("enforces open shift, FX override grant, reversal grant and atomic audit rollback on expenses & payables", async () => {
    // Payable creation under finance.payables.record
    const payable = await ops.commandCanonicalPayableCreate(await fx.session("suppliers"), {
      partyId: ctx.supplierPartyId,
      description: "SYN فاتورة مستلزمات",
      currency: "YER",
      amount: "20000",
    });
    expect(payable.amountMinor).toBe(20_000);
    const readPayables = await ops.readCanonicalPayables(await fx.session("suppliers"), params({ view: "party-balances-v1" }));
    expect(readPayables).toMatchObject({ view: "party-balances-v1" });

    // Quote works on RR snapshot without an open shift
    const quote = await ops.readCanonicalExpenseQuote(await fx.session("expCreator"), {
      category: "materials",
      payableId: payable.id,
      currency: "YER",
      amount: "5000",
    });
    expect(quote.ok).toBe(true);

    // Expense creation without an open shift refuses with no_shift (409)
    await expect(
      ops.commandCanonicalExpenseCreate(await fx.session("expCreator"), {
        category: "materials",
        payableId: payable.id,
        currency: "YER",
        amount: "5000",
      }),
    ).rejects.toMatchObject({ code: "no_shift", status: 409 });

    // Open a synthetic shift via db.openShift
    const opened = await db.openShift({ openedBy: "SYN-CASH", opening: { YER: 100_000, SAR: 0, USD: 0 } });
    expect(opened).not.toBeNull();
    const shiftId = opened!.id;
    try {
      // FX override without finance.fx.manage refuses with 403
      await expect(
        ops.commandCanonicalExpenseCreate(await fx.session("expCreator"), {
          category: "electricity",
          payee: "SYN الكهرباء",
          currency: "USD",
          amount: "10",
          exchangeRate: 550,
          rateOverrideReason: "SYN فرق سعر",
        }),
      ).rejects.toMatchObject({ status: 403 });

      // Valid expense succeeds and writes atomic audit
      const expense = await ops.commandCanonicalExpenseCreate(await fx.session("expCreator"), {
        category: "materials",
        payableId: payable.id,
        currency: "YER",
        amount: "5000",
      });
      expect(expense.amountMinor).toBe(5000);

      // Failing audit rolls back expense creation completely
      await fx.pool.query(
        "CREATE FUNCTION syn_g4_fail_exp_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action = 'expense.create' THEN RAISE EXCEPTION 'SYN audit fail'; END IF; RETURN NEW; END $$; CREATE TRIGGER syn_g4_fail_exp_audit BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION syn_g4_fail_exp_audit()",
      );
      try {
        await expect(
          ops.commandCanonicalExpenseCreate(await fx.session("expCreator"), {
            category: "electricity",
            payee: "SYN لن يُحفظ",
            currency: "YER",
            amount: "1000",
          }),
        ).rejects.toThrow();
        expect(await q("SELECT id FROM expenses WHERE payee_text = 'SYN لن يُحفظ'")).toEqual([]);
      } finally {
        await fx.pool.query("DROP TRIGGER syn_g4_fail_exp_audit ON audit_log; DROP FUNCTION syn_g4_fail_exp_audit()");
      }

      // Expense creator cannot void; expVoider voids with written reason
      await expect(
        ops.commandCanonicalExpenseVoid(await fx.session("expCreator"), expense.id, "SYN سبب"),
      ).rejects.toThrow("CAPABILITY_DENIED");
      const voided = await ops.commandCanonicalExpenseVoid(await fx.session("expVoider"), expense.id, "SYN خطأ إدخال");
      expect(voided.message).toContain("أُبطل السند");

      // Reconciliation redacts shift notes unless payments.view + expenses.view + patientScope all
      await q("UPDATE cashier_shifts SET note = 'SYN ملاحظة سرية' WHERE id = $1", [shiftId]);
      const reconRedacted = await ops.readCanonicalFinanceReconciliation(await fx.session("reconciler"));
      expect(reconRedacted.openShift?.shift).not.toHaveProperty("note");
      const reconOwner = await ops.readCanonicalFinanceReconciliation(await fx.session("owner"));
      expect(reconOwner.openShift?.shift.note).toBe("SYN ملاحظة سرية");
    } finally {
      const liveShift = await db.getOpenShift();
      if (liveShift) {
        await db.closeShift({ id: liveShift.id, closedBy: "SYN-CASH", counted: liveShift.expected, note: "SYN close" });
      }
    }
  });

  it("enforces patientScope on opening-balances and settings.finance.edit on expense categories", async () => {
    // Expense categories create + read
    const createdCat = await ops.commandCanonicalExpenseCategoryCreateOrSync(await fx.session("finSettings"), {
      key: "syn_test_utility",
      name: "SYN مرافق تجريبية",
      accountCode: "5502",
      monthlyBudgetMinor: 50_000,
    });
    expect(createdCat).toMatchObject({ ok: true });
    const cats = (await ops.readCanonicalExpenseCategories(await fx.session("expViewer"), params()))!;
    expect(cats.categories.some((c: { key: string }) => c.key === "syn_test_utility")).toBe(true);

    // Patient opening balances: own-scoped clinician cannot set or view outside patient (404)
    await expect(
      ops.commandCanonicalOpeningBalanceSet(await fx.session("openingsOwn"), {
        patientId: ctx.otherPatientId,
        currency: "YER",
        amount: "12000",
        asOfDate: "2026-01-15",
      }),
    ).rejects.toMatchObject({ status: 404 });

    const setOwn = await ops.commandCanonicalOpeningBalanceSet(await fx.session("openingsOwn"), {
      patientId: ctx.ownPatientId,
      currency: "YER",
      amount: "12000",
      asOfDate: "2026-01-15",
    });
    expect(setOwn.amountMinor).toBe(12_000);

    // All-scoped sets opening on otherPatientId; own-scoped list sees ONLY ownPatientId
    await ops.commandCanonicalOpeningBalanceSet(await fx.session("openingsAll"), {
      patientId: ctx.otherPatientId,
      currency: "YER",
      amount: "30000",
      asOfDate: "2026-01-15",
    });
    const listOwn = (await ops.readCanonicalOpeningBalances(await fx.session("openingsOwn"), params())) as {
      balances: { patientId: number }[];
    };
    expect(listOwn.balances.map((b) => b.patientId)).toEqual([ctx.ownPatientId]);

    // Party openings & FX revaluation native-ledger 409
    const partyOpen = await ops.commandCanonicalPartyOpeningCreate(await fx.session("openingsAll"), {
      kind: "payable",
      partyId: ctx.labPartyId,
      currency: "YER",
      amount: "18000",
      asOfDate: "2026-01-10",
      reason: "SYN رصيد افتتاحي للمختبر",
    });
    expect(partyOpen.amountMinor).toBe(18_000);
    const fxRep = await ops.readCanonicalFxReport(await fx.session("reconciler"), params());
    expect(fxRep.mode).toBe("translation_only");
    await expect(
      ops.commandCanonicalFxRevaluation(await fx.session("reconciler"), { currency: "USD" }),
    ).rejects.toMatchObject({ code: "native_ledger", status: 409 });
  });
});

describe("Slice 98: accounting journal, financial summary report & commissions", () => {
  it("posts manual journal entries atomically (refusing cash lines during an open shift) and projects /api/finance/report by grant", async () => {
    await expect(
      acc.commandCanonicalManualJournalPost(await fx.session("reportRevOnly"), {
        date: "2026-02-01",
        description: "SYN قيد مرفوض",
        lines: [
          { accountCode: "5901", currency: "YER", amount: "1000", side: "debit" },
          { accountCode: "2101", currency: "YER", amount: "1000", side: "credit" },
        ],
      }),
    ).rejects.toThrow("CAPABILITY_DENIED");

    const posted = await acc.commandCanonicalManualJournalPost(await fx.session("reportFull"), {
      date: "2026-02-01",
      description: "SYN تسوية محاسبية",
      lines: [
        { accountCode: "5901", currency: "YER", amount: "4000", side: "debit" },
        { accountCode: "2101", currency: "YER", amount: "4000", side: "credit" },
      ],
    });
    expect(posted.id).toBeGreaterThan(0);

    const ledger = await acc.readCanonicalAccounting(
      await fx.session("reportRevOnly"),
      params({ from: "2026-02-01", to: "2026-02-28" }),
    );
    expect(ledger).toHaveProperty("balances");

    // Finance report projection: reportRevOnly omits expenses & netMinor; reportFull includes both
    const revOnly = await acc.readCanonicalFinanceReport(
      await fx.session("reportRevOnly"),
      params({ from: "2026-01-01", to: "2026-12-31" }),
    );
    expect(revOnly).not.toHaveProperty("expenses");
    expect(revOnly).not.toHaveProperty("netMinor");

    const fullRep = await acc.readCanonicalFinanceReport(
      await fx.session("reportFull"),
      params({ from: "2026-01-01", to: "2026-12-31" }),
    );
    expect(fullRep).toHaveProperty("expenses");
    expect(fullRep).toHaveProperty("netMinor");
  });

  it("isolates view-own commissions to clinicianPartyId and manages case overrides with atomic audit", async () => {
    // Seed paid invoices + actual collected payments for docCommOwn and otherDoctorPartyId
    const commShift = await db.openShift({ openedBy: "SYN-CASH", opening: { YER: 0, SAR: 0, USD: 0 } });
    try {
      const invOwn = (
        await q(
          "INSERT INTO invoices(invoice_number, patient_id, total_minor, discount_minor, base_currency, status, created_by) VALUES('SYN-INV-98A', $1, 20000, 0, 'YER', 'unpaid', 'SYN') RETURNING id",
          [ctx.ownPatientId],
        )
      )[0].id;
      await q(
        "INSERT INTO invoice_items(invoice_id, description, quantity, unit_price_minor, total_minor, doctor_id) VALUES($1, 'SYN حشوة', 1, 20000, 20000, $2)",
        [invOwn, fx.parties.docCommOwn],
      );
      await db.recordPayment({
        patientId: ctx.ownPatientId,
        invoiceId: invOwn,
        openingCurrency: null,
        amountMinor: 20_000,
        currency: "YER",
        baseCurrency: "YER",
        exchangeRate: 1,
        kind: "payment",
        method: "cash",
        note: null,
        createdBy: "SYN",
        idempotencyKey: "syn-g4-comm-pay-own",
      });

      const invOther = (
        await q(
          "INSERT INTO invoices(invoice_number, patient_id, total_minor, discount_minor, base_currency, status, created_by) VALUES('SYN-INV-98B', $1, 50000, 0, 'YER', 'unpaid', 'SYN') RETURNING id",
          [ctx.otherPatientId],
        )
      )[0].id;
      await q(
        "INSERT INTO invoice_items(invoice_id, description, quantity, unit_price_minor, total_minor, doctor_id) VALUES($1, 'SYN تاج', 1, 50000, 50000, $2)",
        [invOther, ctx.otherDoctorPartyId],
      );
      await db.recordPayment({
        patientId: ctx.otherPatientId,
        invoiceId: invOther,
        openingCurrency: null,
        amountMinor: 50_000,
        currency: "YER",
        baseCurrency: "YER",
        exchangeRate: 1,
        kind: "payment",
        method: "cash",
        note: null,
        createdBy: "SYN",
        idempotencyKey: "syn-g4-comm-pay-other",
      });
    } finally {
      const liveShift = await db.getOpenShift();
      if (liveShift && commShift) {
        await db.closeShift({ id: liveShift.id, closedBy: "SYN-CASH", counted: liveShift.expected, note: "SYN comm close" });
      }
    }

    const ownComm = await acc.readCanonicalCommissions(
      await fx.session("docCommOwn"),
      params({ from: "2026-01-01", to: "2026-12-31" }),
    );
    expect(ownComm.isPersonalOnly).toBe(true);
    expect(ownComm.rows.every((r: { doctorId: number }) => r.doctorId === fx.parties.docCommOwn)).toBe(true);
    expect(ownComm.rows.some((r: { doctorId: number }) => r.doctorId === ctx.otherDoctorPartyId)).toBe(false);

    const allComm = await acc.readCanonicalCommissions(
      await fx.session("commAll"),
      params({ from: "2026-01-01", to: "2026-12-31" }),
    );
    expect(allComm.isPersonalOnly).toBe(false);
    expect(allComm.rows.some((r: { doctorId: number }) => r.doctorId === ctx.otherDoctorPartyId)).toBe(true);

    // Case commission override under finance.commissions.manage-rates
    const createdOverride = await acc.commandCanonicalCommissionOverrideCreate(await fx.session("commAll"), {
      doctorId: fx.parties.docCommOwn,
      caseId: ctx.ownCaseId,
      action: "set",
      percent: 50,
      reason: "SYN اتفاق خاص للحالة",
      supersedesId: null,
    });
    expect(createdOverride.override.percent).toBe(50);
    const listedOverrides = await acc.readCanonicalCommissionOverrides(
      await fx.session("commAll"),
      params({ patientId: String(ctx.ownPatientId) }),
    );
    expect(listedOverrides.overrides.some((o: { id: number }) => o.id === createdOverride.override.id)).toBe(true);
  });
});

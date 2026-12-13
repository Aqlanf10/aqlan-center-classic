import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  adminClient,
  assertRealPostgresUrl,
  createIsolatedDatabase,
  stubPostgresEnv,
} from "./_setup";
import { loadMigrationFiles, migrate, migrationStatus } from "../../lib/migrations";
import { INSURANCE_BILLING_AUTOMATION_SQL, INSURANCE_COMPANY_SETTINGS_SQL } from "../../lib/insurance-schema";
import { checksumOf } from "../../lib/migration-files";

/**
 * Real PostgreSQL 18 integration tests for Billing & Insurance Automation:
 * 1) Migration 0098 -> 0099 upgrade compatibility (zero checksum mismatch, data preserved, CHECKs enforced)
 * 2) Mandatory acceptance scenario (100,000 / 80,000 / 5,000 / 30,000) + Trial Balance equilibrium
 * 3) Multi-connection PostgreSQL concurrency (duplicate approval & insurer payment idempotency)
 * 4) Late approval after partial payment (credit balance alert) + custom GL 1203 + legacy non-insurance patient
 */

const DB_UPGRADE = "aqlan_ins_pg_upgrade";
const DB_RUNTIME = "aqlan_ins_pg_runtime";
const TODAY = "2026-11-28";

async function dropDb(name: string): Promise<void> {
  const admin = adminClient("postgres");
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  } finally {
    await admin.end();
  }
}

describe("PostgreSQL 18 Billing & Insurance Automation", () => {
  beforeAll(() => {
    assertRealPostgresUrl();
    stubPostgresEnv();
  });

  afterAll(async () => {
    const db = await import("../../lib/db");
    await db.resetPoolForTesting().catch(() => {});
    await dropDb(DB_UPGRADE).catch(() => {});
    await dropDb(DB_RUNTIME).catch(() => {});
  });

  it("upgrades a PostgreSQL 18 database with pre-settings 0098 cleanly through 0099 with zero checksum mismatch", async () => {
    const url = await createIsolatedDatabase(DB_UPGRADE);
    const pool = new Pool({ connectionString: url, ssl: false });
    try {
      const allFiles = await loadMigrationFiles();
      const through0098 = allFiles.filter((f) => Number(f.version) <= 98);
      expect(through0098.at(-1)?.version).toBe("0098");

      // Step 1: Apply 0001..0098 on a fresh PostgreSQL 18 database
      const firstRun = await migrate(pool as never, { apply: true, files: through0098 });
      expect(firstRun.appliedVersions).toContain("0098");

      // Insert an existing company row under pre-settings 0098 schema
      await pool.query(
        `INSERT INTO insurance_companies (name, code, default_currency, created_by)
         VALUES ('شركة تأمين قديمة 0098', 'LEGACY-0098', 'YER', 'pg_test')`,
      );

      // Step 2: Apply full migration chain including 0099_insurance_company_settings.sql (and subsequent migrations)
      const secondRun = await migrate(pool as never, { apply: true, files: allFiles });
      expect(secondRun.appliedVersions).toContain("0099");

      // Verify migrationStatus is strictly consistent with zero checksum mismatches
      const status = await migrationStatus(pool as never, allFiles);
      expect(status.consistent).toBe(true);
      expect(status.checksumMismatches).toEqual([]);
      expect(status.pending).toEqual([]);

      // Verify exact checksums for 0098 & 0099
      const row0098 = status.applied.find((r) => r.version === "0098");
      const row0099 = status.applied.find((r) => r.version === "0099");
      expect(row0098?.checksum).toBe(checksumOf(INSURANCE_BILLING_AUTOMATION_SQL));
      expect(row0099?.checksum).toBe(checksumOf(INSURANCE_COMPANY_SETTINGS_SQL));

      // Verify existing company survived with safe default settings & GL codes
      const { rows } = await pool.query<{
        name: string;
        default_coverage_percent: number;
        max_coverage_minor: string | null;
        receivable_account_code: string;
        settlement_asset_account_code: string;
      }>(
        `SELECT name, default_coverage_percent, max_coverage_minor, receivable_account_code, settlement_asset_account_code
         FROM insurance_companies WHERE code = 'LEGACY-0098'`,
      );
      expect(rows).toEqual([
        {
          name: "شركة تأمين قديمة 0098",
          default_coverage_percent: 80,
          max_coverage_minor: null,
          receivable_account_code: "1202",
          settlement_asset_account_code: "1111",
        },
      ]);

      // Verify CHECK constraints added by 0099 reject invalid values
      await expect(
        pool.query(`UPDATE insurance_companies SET default_coverage_percent = 101 WHERE code = 'LEGACY-0098'`),
      ).rejects.toThrow();
      await expect(
        pool.query(`UPDATE insurance_companies SET max_coverage_minor = -500 WHERE code = 'LEGACY-0098'`),
      ).rejects.toThrow();

      // Re-running 0099 SQL directly must be strictly idempotent
      await pool.query(INSURANCE_COMPANY_SETTINGS_SQL);
    } finally {
      await pool.end();
      await dropDb(DB_UPGRADE);
    }
  }, 120_000);

  it("enforces mandatory 100k/80k/5k/30k acceptance, concurrent idempotency, late approval credit alert, custom GL 1203, and legacy non-insurance integrity on PostgreSQL 18", async () => {
    const url = await createIsolatedDatabase(DB_RUNTIME);
    const previousUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = url;
    process.env.DATABASE_ENVIRONMENT = "test";
    process.env.SKIP_SEED = "true";

    const db = await import("../../lib/db");
    await db.resetPoolForTesting();

    // Bootstrap schema via full numbered SQL migrations (exact staging/production path)
    const migratePool = new Pool({ connectionString: url, ssl: false });
    try {
      await migrate(migratePool as never, { apply: true });
    } finally {
      await migratePool.end();
    }

    const {
      createInsuranceCompany,
      recordInsuranceApproval,
      recordInsurancePayment,
      readInsuranceReceivablesStatement,
      readPatientInsuranceSummary,
    } = await import("../../lib/insurance-db");
    const {
      AR_ACCOUNT,
      REVENUE_ACCOUNT,
      trialBalance,
    } = await import("../../lib/accounting");
    const { verifyLedgerEquilibrium } = await import("../../lib/trial-balance-monitor");
    const { ledgerBalancesByCurrency } = db;

    try {
      await db.ensureSchema();
      const shift = await db.openShift({ openedBy: "pg_reception", opening: { YER: 0, SAR: 0, USD: 0 } });
      expect(shift).not.toBeNull();

      // 1) Company with custom receivable GL 1203 + settlement asset 1111 + 80% coverage
      const company = await createInsuranceCompany({
        name: "شركة التأمين الاختبارية PG18",
        code: "PG18-INS-01",
        defaultCurrency: "YER",
        defaultCoveragePercent: 80,
        maxCoverageMinor: 500_000,
        receivableAccountCode: "1203",
        settlementAssetAccountCode: "1111",
        createdBy: "pg_admin",
        actorRole: "admin",
      });
      expect(company.receivableAccountCode).toBe("1203");

      // 2) Mandatory acceptance: Invoice 100,000 → Approval 80,000 → Patient pays 5,000 → Insurer pays 30,000
      const patient = await db.createPatient({
        fullName: "مريض اختبار PG18",
        phone: "777900101",
        gender: "male",
        birthYear: 1990,
        altPhone: null,
        address: null,
        medicalAlert: null,
        note: null,
      });
      const invoice = await db.createInvoice({
        patientId: patient!.id,
        baseCurrency: "YER",
        discountMinor: 0,
        note: "فاتورة قبول PG18",
        createdBy: "pg_reception",
        items: [{ serviceId: null, doctorId: null, description: "علاج عصب", quantity: 1, unitPriceMinor: 100_000 }],
      });

      // Concurrent duplicate approval submissions across real PostgreSQL pool connections
      const [apr1, apr2, apr3] = await Promise.all([
        recordInsuranceApproval({
          insuranceCompanyId: company.id,
          invoiceId: invoice!.id,
          approvalNumber: "PG18-APR-100",
          approvalDate: TODAY,
          approvedMinor: 80_000,
          currency: "YER",
          recordedBy: "pg_reception",
          actorRole: "reception",
          idempotencyKey: "pg18-concurrent-apr-1",
        }),
        recordInsuranceApproval({
          insuranceCompanyId: company.id,
          invoiceId: invoice!.id,
          approvalNumber: "PG18-APR-100",
          approvalDate: TODAY,
          approvedMinor: 80_000,
          currency: "YER",
          recordedBy: "pg_reception",
          actorRole: "reception",
          idempotencyKey: "pg18-concurrent-apr-1",
        }),
        recordInsuranceApproval({
          insuranceCompanyId: company.id,
          invoiceId: invoice!.id,
          approvalNumber: "PG18-APR-100",
          approvalDate: TODAY,
          approvedMinor: 80_000,
          currency: "YER",
          recordedBy: "pg_reception",
          actorRole: "reception",
          idempotencyKey: "pg18-concurrent-apr-1",
        }),
      ]);
      expect(new Set([apr1.approval.id, apr2.approval.id, apr3.approval.id]).size).toBe(1);

      // Patient pays 5,000 YER
      await db.recordPayment({
        patientId: patient!.id,
        invoiceId: invoice!.id,
        kind: "payment",
        amountMinor: 5_000,
        currency: "YER",
        baseCurrency: "YER",
        exchangeRate: 1,
        method: "cash",
        note: "دفعة مريض 5,000",
        createdBy: "pg_reception",
        idempotencyKey: "pg18-patient-pay-5k",
      });

      const emptyPlans = new Map();
      const balMid = ledgerBalancesByCurrency(patient!.id, await db.patientLedger(patient!.id), emptyPlans);
      expect(balMid.YER.dueMinor).toBe(15_000);

      const insMid = await readPatientInsuranceSummary(patient!.id);
      expect(insMid.byInvoice[invoice!.id].patientRemainingMinor).toBe(15_000);
      expect(insMid.byInvoice[invoice!.id].insurerRemainingMinor).toBe(80_000);

      // Concurrent duplicate insurer payment 30,000 YER across pool connections
      const [pay1, pay2] = await Promise.all([
        recordInsurancePayment({
          approvalId: apr1.approval.id,
          kind: "payment",
          amountMinor: 30_000,
          currency: "YER",
          method: "transfer",
          referenceNumber: "PG18-TRF-30K",
          paymentDate: TODAY,
          recordedBy: "pg_admin",
          actorRole: "admin",
          idempotencyKey: "pg18-insurer-pay-30k",
        }),
        recordInsurancePayment({
          approvalId: apr1.approval.id,
          kind: "payment",
          amountMinor: 30_000,
          currency: "YER",
          method: "transfer",
          referenceNumber: "PG18-TRF-30K",
          paymentDate: TODAY,
          recordedBy: "pg_admin",
          actorRole: "admin",
          idempotencyKey: "pg18-insurer-pay-30k",
        }),
      ]);
      expect(pay1.payment.id).toBe(pay2.payment.id);

      // Verify final remaining balances: Patient 15,000 / Insurer 50,000
      const balEnd = ledgerBalancesByCurrency(patient!.id, await db.patientLedger(patient!.id), emptyPlans);
      expect(balEnd.YER.dueMinor).toBe(15_000);

      const report = await readInsuranceReceivablesStatement({ companyId: company.id, currency: "YER" });
      const yerTotals = report.totalsByCurrency.find((t) => t.currency === "YER");
      expect(yerTotals?.approvedMinor).toBe(80_000);
      expect(yerTotals?.netCollectedMinor).toBe(30_000);
      expect(yerTotals?.remainingMinor).toBe(50_000);

      // Verify balanced Trial Balance + single 100,000 revenue + custom GL 1203 = 50,000
      const entries = await db.journalEntries("2000-01-01", "2099-12-31");
      expect(verifyLedgerEquilibrium({ clinicDay: TODAY, entries }).balanced).toBe(true);
      const tb = trialBalance(entries);
      expect(tb.find((r) => r.code === REVENUE_ACCOUNT && r.currency === "YER")?.balanceMinor).toBe(100_000);
      expect(tb.find((r) => r.code === AR_ACCOUNT && r.currency === "YER")?.balanceMinor).toBe(15_000);
      expect(tb.find((r) => r.code === "1203" && r.currency === "YER")?.balanceMinor).toBe(50_000);

      // 3) Late approval after partial payment (30,000 paid -> 80,000 approval -> 10,000 credit balance alert)
      const patientLate = await db.createPatient({
        fullName: "مريض موافقة لاحقة PG18",
        phone: "777900102",
        gender: "female",
        birthYear: 1993,
        altPhone: null,
        address: null,
        medicalAlert: null,
        note: null,
      });
      const invLate = await db.createInvoice({
        patientId: patientLate!.id,
        baseCurrency: "YER",
        discountMinor: 0,
        note: null,
        createdBy: "pg_reception",
        items: [{ serviceId: null, doctorId: null, description: "زراعة", quantity: 1, unitPriceMinor: 100_000 }],
      });
      await db.recordPayment({
        patientId: patientLate!.id,
        invoiceId: invLate!.id,
        kind: "payment",
        amountMinor: 30_000,
        currency: "YER",
        baseCurrency: "YER",
        exchangeRate: 1,
        method: "cash",
        note: "دفعة قبل الموافقة",
        createdBy: "pg_reception",
        idempotencyKey: "pg18-late-pay-30k",
      });
      const lateApr = await recordInsuranceApproval({
        insuranceCompanyId: company.id,
        invoiceId: invLate!.id,
        approvalNumber: "PG18-LATE-80K",
        approvalDate: TODAY,
        approvedMinor: 80_000,
        currency: "YER",
        recordedBy: "pg_reception",
        actorRole: "reception",
        idempotencyKey: "pg18-late-apr-80k",
      });
      expect(lateApr.creditBalanceAlert?.creditMinor).toBe(10_000);

      // 4) Legacy non-insurance patient stays completely intact
      const legacy = await db.createPatient({
        fullName: "مريض بلا تأمين PG18",
        phone: "777900103",
        gender: "male",
        birthYear: 1989,
        altPhone: null,
        address: null,
        medicalAlert: null,
        note: null,
      });
      const legacyInv = await db.createInvoice({
        patientId: legacy!.id,
        baseCurrency: "YER",
        discountMinor: 0,
        note: null,
        createdBy: "pg_reception",
        items: [{ serviceId: null, doctorId: null, description: "فحص عام", quantity: 1, unitPriceMinor: 20_000 }],
      });
      await db.recordPayment({
        patientId: legacy!.id,
        invoiceId: legacyInv!.id,
        kind: "payment",
        amountMinor: 8_000,
        currency: "YER",
        baseCurrency: "YER",
        exchangeRate: 1,
        method: "cash",
        note: null,
        createdBy: "pg_reception",
        idempotencyKey: "pg18-legacy-8k",
      });
      const legacyBal = ledgerBalancesByCurrency(legacy!.id, await db.patientLedger(legacy!.id), emptyPlans);
      expect(legacyBal.YER.dueMinor).toBe(12_000);

      // Confirm direct PostgreSQL row counts (no duplicates)
      const verifyClient = new Client({ connectionString: url, ssl: false });
      await verifyClient.connect();
      try {
        const aprCount = await verifyClient.query<{ c: string }>("SELECT COUNT(*)::text AS c FROM insurance_approvals");
        const payCount = await verifyClient.query<{ c: string }>("SELECT COUNT(*)::text AS c FROM insurance_payments");
        expect(aprCount.rows[0]?.c).toBe("2");
        expect(payCount.rows[0]?.c).toBe("1");
      } finally {
        await verifyClient.end();
      }
    } finally {
      await db.resetPoolForTesting().catch(() => {});
      if (previousUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previousUrl;
      await dropDb(DB_RUNTIME);
    }
  }, 120_000);
});

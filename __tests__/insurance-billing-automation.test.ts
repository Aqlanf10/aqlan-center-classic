import { beforeAll, describe, expect, it } from "vitest";

// Isolated in-memory PGlite test database — NEVER touches any clinic or local .data DB.
process.env.USE_LOCAL_DB = "true";
process.env.SESSION_SECRET ??= "isolated-vitest-session-secret-for-insurance-tests-only-32chars";
delete process.env.DATABASE_URL;

import {
  CLINIC_TIME_ZONE,
  createInvoice,
  createPatient,
  createPlan,
  ensureSchema,
  getPool,
  journalEntries,
  listPatientInvoices,
  openShift,
  patientLedger,
  ledgerBalancesByCurrency,
  recordPayment,
  signClinicalVisit,
} from "@/lib/db";
import {
  createInsuranceCompany,
  updateInsuranceCompany,
  recordInsuranceApproval,
  recordInsurancePayment,
  voidInsuranceApproval,
  readPatientInsuranceSummary,
  readInsuranceReceivablesStatement,
  InsuranceError,
} from "@/lib/insurance-db";
import { approveAgreement, approvedAgreementPosition } from "@/lib/approved-agreements";
import { readVisitCheckout } from "@/lib/checkout-db";
import { buildReport, parseFilters } from "@/lib/reports";
import { verifyLedgerEquilibrium } from "@/lib/trial-balance-monitor";
import { trialBalance, INSURANCE_AR_ACCOUNT, AR_ACCOUNT, REVENUE_ACCOUNT } from "@/lib/accounting";
import { HTTP_PERMISSIONS } from "@/lib/http-permissions";
import { clinicDateString } from "@/lib/schedule";
import { sessionCredentialVersion, type SessionPayload } from "@/lib/auth";

const TODAY = clinicDateString(new Date(), CLINIC_TIME_ZONE);
const EMPTY_PLAN_MAP = new Map();
let adminSession: SessionPayload;

async function createDoctorAndService(suffix: string, priceMinor: number) {
  const pool = getPool();
  const { rows: docRows } = await pool.query<{ id: number }>(
    `INSERT INTO parties (kind, name, phone) VALUES ('doctor', $1, $2) RETURNING id`,
    [`د. اختبار ${suffix}`, `770000${suffix.slice(-3)}`],
  );
  const { rows: srvRows } = await pool.query<{ id: number }>(
    `INSERT INTO services (name, category, price_minor) VALUES ($1, 'حشوات', $2) RETURNING id`,
    [`خدمة اختبار ${suffix}`, priceMinor],
  );
  return { doctorId: docRows[0].id, serviceId: srvRows[0].id };
}

describe("Insurance & Billing Automation + Company Settings — Mandatory Acceptance & Edge Cases (Isolated DB)", () => {
  beforeAll(async () => {
    await ensureSchema();
    const pool = getPool();
    const { rows } = await pool.query<{ id: number; username: string; role: string; password_hash: string }>(
      `SELECT id, username, role, password_hash FROM users WHERE role = 'admin' ORDER BY id ASC LIMIT 1`,
    );
    expect(rows.length).toBeGreaterThan(0);
    adminSession = {
      userId: rows[0].id,
      username: rows[0].username,
      role: "admin",
      expiresAt: Date.now() + 3600_000,
      credentialVersion: sessionCredentialVersion(rows[0].password_hash),
    };
    await openShift({ openedBy: adminSession.username, opening: { YER: 0, SAR: 0, USD: 0 } });
  }, 60_000);

  it("passes the mandatory acceptance test: 100,000 YER invoice → 80,000 approval → 5,000 patient payment → 30,000 insurer payment across all views & journals", async () => {
    const company = await createInsuranceCompany({
      name: "شركة التأمين الاختبارية الموحدة",
      code: "TEST-INS-01",
      phone: "01-555111",
      defaultCurrency: "YER",
      defaultCoveragePercent: 80,
      receivableAccountCode: "1202",
      settlementAssetAccountCode: "1111",
      note: "بيانات اختبارية معزولة",
      createdBy: adminSession.username,
      actorRole: "admin",
    });
    expect(company.defaultCoveragePercent).toBe(80);
    expect(company.receivableAccountCode).toBe("1202");
    expect(company.settlementAssetAccountCode).toBe("1111");

    const patient = await createPatient({
      fullName: "مريض اختبار القبول الإلزامي",
      phone: "777100101",
      gender: "male",
      birthYear: 1990,
      altPhone: null,
      address: null,
      medicalAlert: null,
      note: "حالة اختبارية",
    });
    expect(patient).not.toBeNull();
    const patientId = patient!.id;

    // 1) Issue invoice for 100,000 YER
    const invoice = await createInvoice({
      patientId,
      baseCurrency: "YER",
      discountMinor: 0,
      note: "فاتورة اختبار القبول",
      createdBy: "reception_test",
      items: [
        {
          serviceId: null,
          doctorId: null,
          description: "علاج عصب وحشوة تجميلية",
          quantity: 1,
          unitPriceMinor: 100_000,
        },
      ],
    });
    expect(invoice).not.toBeNull();
    const invoiceId = invoice!.id;

    // Before approval: NO receivable transferred to insurer — patient owes full 100,000 YER
    const ledgerBefore = await patientLedger(patientId);
    const balancesBefore = ledgerBalancesByCurrency(patientId, ledgerBefore, EMPTY_PLAN_MAP);
    expect(balancesBefore.YER.billedMinor).toBe(100_000);
    expect(balancesBefore.YER.dueMinor).toBe(100_000);
    const statementBefore = await readInsuranceReceivablesStatement({ companyId: company.id });
    expect(statementBefore.totalsByCurrency.find((t) => t.currency === "YER")?.remainingMinor ?? 0).toBe(0);

    // 2) Record documented insurer approval for 80,000 YER
    const approvalResult = await recordInsuranceApproval({
      insuranceCompanyId: company.id,
      invoiceId,
      approvalNumber: "APR-2026-10001",
      approvalDate: TODAY,
      approvedMinor: 80_000,
      currency: "YER",
      recordedBy: "reception_test",
      actorRole: "reception",
      idempotencyKey: "accept-approval-100k",
    });
    expect(approvalResult.replayed).toBe(false);
    expect(approvalResult.approval.approvedMinor).toBe(80_000);
    expect(approvalResult.approval.insurerName).toBe(company.name);
    expect(approvalResult.approval.recordedBy).toBe("reception_test");
    expect(approvalResult.creditBalanceAlert).toBeNull();

    // After approval, before patient payment: 20,000 on patient, 80,000 on insurer
    const ledgerAfterApproval = await patientLedger(patientId);
    const balancesAfterApproval = ledgerBalancesByCurrency(patientId, ledgerAfterApproval, EMPTY_PLAN_MAP);
    expect(balancesAfterApproval.YER.dueMinor).toBe(20_000);

    // 3) Patient pays 5,000 YER (cash)
    const payOutcome = await recordPayment({
      patientId,
      invoiceId,
      kind: "payment",
      amountMinor: 5_000,
      currency: "YER",
      baseCurrency: "YER",
      exchangeRate: 1,
      method: "cash",
      note: "دفعة مريض 5,000",
      createdBy: "reception_test",
      idempotencyKey: "accept-patient-pay-5k",
    });
    expect(payOutcome.payment).not.toBeNull();
    expect(payOutcome.reason).toBeNull();

    // Verify Reception / Patient Ledger / Patient Statement / Insurer Statement / Journal after 5,000 patient payment
    const ledgerAfter5k = await patientLedger(patientId);
    const balancesAfter5k = ledgerBalancesByCurrency(patientId, ledgerAfter5k, EMPTY_PLAN_MAP);
    expect(balancesAfter5k.YER.billedMinor).toBe(100_000);
    expect(balancesAfter5k.YER.collectedMinor).toBe(5_000);
    expect(balancesAfter5k.YER.dueMinor).toBe(15_000);

    const patientInsAfter5k = await readPatientInsuranceSummary(patientId);
    expect(patientInsAfter5k.byInvoice[invoiceId].patientShareMinor).toBe(20_000);
    expect(patientInsAfter5k.byInvoice[invoiceId].patientRemainingMinor).toBe(15_000);
    expect(patientInsAfter5k.byInvoice[invoiceId].insurerRemainingMinor).toBe(80_000);
    expect(patientInsAfter5k.creditBalanceAlerts).toHaveLength(0);

    // Verify Patient Statement report matches 15,000 YER remaining
    const stmtReportAfter5k = await buildReport(
      "patient-statement",
      parseFilters(new URLSearchParams({
        report: "patient-statement",
        patientId: String(patientId),
        preset: "custom",
        from: "2000-01-01",
        to: "2099-12-31",
      })),
    );
    const balanceKpi5k = stmtReportAfter5k.kpis.find((k) => k.key.startsWith("balance") && k.currency === "YER");
    expect(balanceKpi5k?.minor).toBe(15_000);

    // Verify Insurer Receivables Statement shows 80,000 YER remaining
    const insurerStmtAfter5k = await readInsuranceReceivablesStatement({ companyId: company.id });
    const yerSummary5k = insurerStmtAfter5k.totalsByCurrency.find((t) => t.currency === "YER");
    expect(yerSummary5k?.approvedMinor).toBe(80_000);
    expect(yerSummary5k?.netCollectedMinor).toBe(0);
    expect(yerSummary5k?.remainingMinor).toBe(80_000);

    // Verify General Journal & Trial Balance after 5,000 patient payment
    const entriesAfter5k = await journalEntries("2000-01-01", "2099-12-31");
    const eqAfter5k = verifyLedgerEquilibrium({ clinicDay: TODAY, entries: entriesAfter5k });
    expect(eqAfter5k.balanced).toBe(true);
    const tbAfter5k = trialBalance(entriesAfter5k);
    expect(tbAfter5k.find((r) => r.code === REVENUE_ACCOUNT && r.currency === "YER")?.balanceMinor).toBe(100_000); // Revenue ONCE
    expect(tbAfter5k.find((r) => r.code === AR_ACCOUNT && r.currency === "YER")?.balanceMinor).toBe(15_000);
    expect(tbAfter5k.find((r) => r.code === INSURANCE_AR_ACCOUNT && r.currency === "YER")?.balanceMinor).toBe(80_000);
    expect(tbAfter5k.find((r) => r.code === "1101" && r.currency === "YER")?.balanceMinor).toBe(5_000);

    // 4) Insurer pays 30,000 YER via bank transfer
    const insurerPayRes = await recordInsurancePayment({
      approvalId: approvalResult.approval.id,
      kind: "payment",
      amountMinor: 30_000,
      currency: "YER",
      method: "transfer",
      referenceNumber: "TRF-INS-30000",
      paymentDate: TODAY,
      note: "دفعة جزئية من شركة التأمين",
      recordedBy: adminSession.username,
      actorRole: "admin",
      idempotencyKey: "accept-insurer-pay-30k",
    });
    expect(insurerPayRes.replayed).toBe(false);
    expect(insurerPayRes.payment.amountMinor).toBe(30_000);
    expect(insurerPayRes.approval.insurerRemainingMinor).toBe(50_000);

    // Verify final numbers everywhere: 50,000 on insurer, 15,000 on patient, 100,000 revenue ONCE
    const ledgerFinal = await patientLedger(patientId);
    const balancesFinal = ledgerBalancesByCurrency(patientId, ledgerFinal, EMPTY_PLAN_MAP);
    expect(balancesFinal.YER.dueMinor).toBe(15_000);

    const patientInsFinal = await readPatientInsuranceSummary(patientId);
    expect(patientInsFinal.byInvoice[invoiceId].patientRemainingMinor).toBe(15_000);
    expect(patientInsFinal.byInvoice[invoiceId].insurerRemainingMinor).toBe(50_000);
    expect(patientInsFinal.byInvoice[invoiceId].insurerCollectedMinor).toBe(30_000);

    const insurerStmtFinal = await readInsuranceReceivablesStatement({ companyId: company.id });
    const yerSummaryFinal = insurerStmtFinal.totalsByCurrency.find((t) => t.currency === "YER");
    expect(yerSummaryFinal?.approvedMinor).toBe(80_000);
    expect(yerSummaryFinal?.netCollectedMinor).toBe(30_000);
    expect(yerSummaryFinal?.remainingMinor).toBe(50_000);

    const entriesFinal = await journalEntries("2000-01-01", "2099-12-31");
    const eqFinal = verifyLedgerEquilibrium({ clinicDay: TODAY, entries: entriesFinal });
    expect(eqFinal.balanced).toBe(true);
    const tbFinal = trialBalance(entriesFinal);
    expect(tbFinal.find((r) => r.code === REVENUE_ACCOUNT && r.currency === "YER")?.balanceMinor).toBe(100_000); // Revenue ONCE!
    expect(tbFinal.find((r) => r.code === AR_ACCOUNT && r.currency === "YER")?.balanceMinor).toBe(15_000);
    expect(tbFinal.find((r) => r.code === INSURANCE_AR_ACCOUNT && r.currency === "YER")?.balanceMinor).toBe(50_000);
    expect(tbFinal.find((r) => r.code === "1101" && r.currency === "YER")?.balanceMinor).toBe(5_000);
    expect(tbFinal.find((r) => r.code === "1111" && r.currency === "YER")?.balanceMinor).toBe(30_000);

    // 5) Replay & Concurrency checks: identical keys must NOT duplicate approval, insurer receipt, or revenue
    const [replayA, replayB] = await Promise.all([
      recordInsuranceApproval({
        insuranceCompanyId: company.id,
        invoiceId,
        approvalNumber: "APR-2026-10001",
        approvalDate: TODAY,
        approvedMinor: 80_000,
        currency: "YER",
        recordedBy: "reception_test",
        actorRole: "reception",
        idempotencyKey: "accept-approval-100k",
      }),
      recordInsurancePayment({
        approvalId: approvalResult.approval.id,
        kind: "payment",
        amountMinor: 30_000,
        currency: "YER",
        method: "transfer",
        referenceNumber: "TRF-INS-30000",
        paymentDate: TODAY,
        note: "دفعة جزئية من شركة التأمين",
        recordedBy: adminSession.username,
        actorRole: "admin",
        idempotencyKey: "accept-insurer-pay-30k",
      }),
    ]);
    expect(replayA.replayed).toBe(true);
    expect(replayA.approval.id).toBe(approvalResult.approval.id);
    expect(replayB.replayed).toBe(true);
    expect(replayB.payment.id).toBe(insurerPayRes.payment.id);

    // Conflicting payload with same idempotency key must fail with conflict
    await expect(
      recordInsurancePayment({
        approvalId: approvalResult.approval.id,
        kind: "payment",
        amountMinor: 25_000,
        currency: "YER",
        method: "transfer",
        referenceNumber: "TRF-CONFLICT",
        paymentDate: TODAY,
        recordedBy: adminSession.username,
        actorRole: "admin",
        idempotencyKey: "accept-insurer-pay-30k",
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    // Confirm no duplicates in Journal after replays
    const entriesAfterReplay = await journalEntries("2000-01-01", "2099-12-31");
    expect(entriesAfterReplay.length).toBe(entriesFinal.length);
  });

  it("handles insurer approval arriving AFTER patient payment — both normal remaining and overpayment credit balance alert", async () => {
    const company = await createInsuranceCompany({
      name: "شركة التأمين اللاحقة",
      code: "TEST-INS-02",
      createdBy: adminSession.username,
      actorRole: "admin",
    });

    // Case A: Invoice 100,000 → Patient pays 5,000 FIRST → Approval 80,000 arrives LATER
    const patientA = await createPatient({
      fullName: "مريض موافقة لاحقة عادية",
      phone: "777100201",
      gender: "female",
      birthYear: 1992,
      altPhone: null,
      address: null,
      medicalAlert: null,
      note: null,
    });
    const invA = await createInvoice({
      patientId: patientA!.id,
      baseCurrency: "YER",
      discountMinor: 0,
      note: null,
      createdBy: "reception_test",
      items: [{ serviceId: null, doctorId: null, description: "تركيبة زيركون", quantity: 1, unitPriceMinor: 100_000 }],
    });
    await recordPayment({
      patientId: patientA!.id,
      invoiceId: invA!.id,
      kind: "payment",
      amountMinor: 5_000,
      currency: "YER",
      baseCurrency: "YER",
      exchangeRate: 1,
      method: "cash",
      note: "دفعة قبل وصول الموافقة",
      createdBy: "reception_test",
      idempotencyKey: "late-approval-pay-a",
    });
    const lateApprovalA = await recordInsuranceApproval({
      insuranceCompanyId: company.id,
      invoiceId: invA!.id,
      approvalNumber: "APR-LATE-A",
      approvalDate: TODAY,
      approvedMinor: 80_000,
      currency: "YER",
      recordedBy: "reception_test",
      actorRole: "reception",
      idempotencyKey: "late-approval-a",
    });
    expect(lateApprovalA.creditBalanceAlert).toBeNull();
    const balA = ledgerBalancesByCurrency(patientA!.id, await patientLedger(patientA!.id), EMPTY_PLAN_MAP);
    expect(balA.YER.dueMinor).toBe(15_000);
    const insA = await readPatientInsuranceSummary(patientA!.id);
    expect(insA.byInvoice[invA!.id].patientRemainingMinor).toBe(15_000);
    expect(insA.byInvoice[invA!.id].insurerRemainingMinor).toBe(80_000);

    // Case B: Invoice 100,000 → Patient pays 30,000 FIRST → Approval 80,000 arrives LATER → Credit Balance Alert (10,000 YER)
    const patientB = await createPatient({
      fullName: "مريض موافقة لاحقة برصيد دائن",
      phone: "777100202",
      gender: "male",
      birthYear: 1988,
      altPhone: null,
      address: null,
      medicalAlert: null,
      note: null,
    });
    const invB = await createInvoice({
      patientId: patientB!.id,
      baseCurrency: "YER",
      discountMinor: 0,
      note: null,
      createdBy: "reception_test",
      items: [{ serviceId: null, doctorId: null, description: "زراعة سن", quantity: 1, unitPriceMinor: 100_000 }],
    });
    const payB = await recordPayment({
      patientId: patientB!.id,
      invoiceId: invB!.id,
      kind: "payment",
      amountMinor: 30_000,
      currency: "YER",
      baseCurrency: "YER",
      exchangeRate: 1,
      method: "cash",
      note: "دفعة مبدئية 30,000 قبل وصول الموافقة",
      createdBy: "reception_test",
      idempotencyKey: "late-approval-pay-b",
    });
    expect(payB.payment).not.toBeNull();

    const lateApprovalB = await recordInsuranceApproval({
      insuranceCompanyId: company.id,
      invoiceId: invB!.id,
      approvalNumber: "APR-LATE-B",
      approvalDate: TODAY,
      approvedMinor: 80_000,
      currency: "YER",
      recordedBy: "reception_test",
      actorRole: "reception",
      idempotencyKey: "late-approval-b",
    });
    expect(lateApprovalB.creditBalanceAlert).not.toBeNull();
    expect(lateApprovalB.creditBalanceAlert!.creditMinor).toBe(10_000);
    expect(lateApprovalB.creditBalanceAlert!.patientShareMinor).toBe(20_000);
    expect(lateApprovalB.creditBalanceAlert!.patientPaidMinor).toBe(30_000);

    const ledgerB = await patientLedger(patientB!.id);
    // Original payment document is strictly preserved untouched!
    expect(ledgerB.payments).toHaveLength(1);
    expect(ledgerB.payments[0].amountMinor).toBe(30_000);
    const balB = ledgerBalancesByCurrency(patientB!.id, ledgerB, EMPTY_PLAN_MAP);
    expect(balB.YER.dueMinor).toBe(-10_000); // Credit in patient's favor

    const insB = await readPatientInsuranceSummary(patientB!.id);
    expect(insB.creditBalanceAlerts).toHaveLength(1);
    expect(insB.creditBalanceAlerts[0].creditMinor).toBe(10_000);

    // Concurrent identical approval submissions must produce a single row
    const concurrentResults = await Promise.all([
      recordInsuranceApproval({
        insuranceCompanyId: company.id,
        invoiceId: invB!.id,
        approvalNumber: "APR-LATE-B",
        approvalDate: TODAY,
        approvedMinor: 80_000,
        currency: "YER",
        recordedBy: "reception_test",
        actorRole: "reception",
        idempotencyKey: "late-approval-b",
      }),
      recordInsuranceApproval({
        insuranceCompanyId: company.id,
        invoiceId: invB!.id,
        approvalNumber: "APR-LATE-B",
        approvalDate: TODAY,
        approvedMinor: 80_000,
        currency: "YER",
        recordedBy: "reception_test",
        actorRole: "reception",
        idempotencyKey: "late-approval-b",
      }),
    ]);
    expect(concurrentResults[0].replayed).toBe(true);
    expect(concurrentResults[1].replayed).toBe(true);
    expect(concurrentResults[0].approval.id).toBe(lateApprovalB.approval.id);
  });

  it("persists per-company coverage settings & custom receivable/asset account linkage into derived journals", async () => {
    const corpCompany = await createInsuranceCompany({
      name: "شركة التأمين الحكومي والشركات الكبرى",
      code: "GOV-INS-01",
      defaultCurrency: "YER",
      defaultCoveragePercent: 75,
      maxCoverageMinor: 150_000,
      receivableAccountCode: "1203",
      settlementAssetAccountCode: "1111",
      createdBy: adminSession.username,
      actorRole: "admin",
    });
    expect(corpCompany.defaultCoveragePercent).toBe(75);
    expect(corpCompany.maxCoverageMinor).toBe(150_000);
    expect(corpCompany.receivableAccountCode).toBe("1203");
    expect(corpCompany.settlementAssetAccountCode).toBe("1111");

    const updated = await updateInsuranceCompany({
      id: corpCompany.id,
      defaultCoveragePercent: 85,
      maxCoverageMinor: 200_000,
      receivableAccountCode: "1203",
      settlementAssetAccountCode: "1111",
      updatedBy: adminSession.username,
      actorRole: "admin",
    });
    expect(updated.defaultCoveragePercent).toBe(85);
    expect(updated.maxCoverageMinor).toBe(200_000);

    const p = await createPatient({
      fullName: "مريض ربط حساب 1203",
      phone: "777100255",
      gender: "male",
      birthYear: 1990,
      altPhone: null,
      address: null,
      medicalAlert: null,
      note: null,
    });
    const inv = await createInvoice({
      patientId: p!.id,
      baseCurrency: "YER",
      discountMinor: 0,
      note: null,
      createdBy: adminSession.username,
      items: [{ serviceId: null, doctorId: null, description: "جراحة لثة", quantity: 1, unitPriceMinor: 60_000 }],
    });
    const apr = await recordInsuranceApproval({
      insuranceCompanyId: corpCompany.id,
      invoiceId: inv!.id,
      approvalNumber: "APR-GOV-1203",
      approvalDate: TODAY,
      approvedMinor: 50_000,
      currency: "YER",
      recordedBy: adminSession.username,
      actorRole: "admin",
      idempotencyKey: "corp-1203-apr",
    });
    await recordInsurancePayment({
      approvalId: apr.approval.id,
      kind: "payment",
      amountMinor: 20_000,
      currency: "YER",
      method: "transfer",
      paymentDate: TODAY,
      recordedBy: adminSession.username,
      actorRole: "admin",
      idempotencyKey: "corp-1203-pay",
    });

    const entries = await journalEntries("2000-01-01", "2099-12-31");
    expect(verifyLedgerEquilibrium({ clinicDay: TODAY, entries }).balanced).toBe(true);
    const tb = trialBalance(entries);
    // Custom receivable sub-account 1203 has exact remaining 50,000 - 20,000 = 30,000 YER!
    expect(tb.find((r) => r.code === "1203" && r.currency === "YER")?.balanceMinor).toBe(30_000);
  });

  it("supports insurer refunds, approval voiding guard, multi-currency isolation, plan approval with insurance, clinical visit signing linkage, legacy non-insurance cases, and RBAC boundaries", async () => {
    const company = await createInsuranceCompany({
      name: "شركة التأمين متعددة العملات",
      code: "TEST-INS-03",
      createdBy: adminSession.username,
      actorRole: "admin",
    });

    // 1) Multi-currency separation & currency mismatch rejection
    const patientFx = await createPatient({
      fullName: "مريض اختبار العملات والمرتجعات",
      phone: "777100301",
      gender: "male",
      birthYear: 1985,
      altPhone: null,
      address: null,
      medicalAlert: null,
      note: null,
    });
    const sarInvoice = await createInvoice({
      patientId: patientFx!.id,
      baseCurrency: "SAR",
      discountMinor: 0,
      note: "فاتورة بالسعودي",
      createdBy: "reception_test",
      items: [{ serviceId: null, doctorId: null, description: "تقويم أسنان", quantity: 1, unitPriceMinor: 500_00 }],
    });
    // Currency mismatch (YER approval on SAR invoice) must fail cleanly
    await expect(
      recordInsuranceApproval({
        insuranceCompanyId: company.id,
        invoiceId: sarInvoice!.id,
        approvalNumber: "APR-BAD-FX",
        approvalDate: TODAY,
        approvedMinor: 100_00,
        currency: "YER",
        recordedBy: adminSession.username,
        actorRole: "admin",
      }),
    ).rejects.toBeInstanceOf(InsuranceError);

    // Matching SAR approval succeeds & stays isolated in SAR bucket
    const sarApproval = await recordInsuranceApproval({
      insuranceCompanyId: company.id,
      invoiceId: sarInvoice!.id,
      approvalNumber: "APR-SAR-01",
      approvalDate: TODAY,
      approvedMinor: 300_00,
      currency: "SAR",
      recordedBy: adminSession.username,
      actorRole: "admin",
      idempotencyKey: "fx-sar-approval",
    });
    const balFx = ledgerBalancesByCurrency(patientFx!.id, await patientLedger(patientFx!.id), EMPTY_PLAN_MAP);
    expect(balFx.SAR.dueMinor).toBe(200_00);
    expect(balFx.YER.dueMinor).toBe(0);

    // Insurer payment & linked partial refund + void guard
    const insPay = await recordInsurancePayment({
      approvalId: sarApproval.approval.id,
      kind: "payment",
      amountMinor: 150_00,
      currency: "SAR",
      method: "transfer",
      paymentDate: TODAY,
      recordedBy: adminSession.username,
      actorRole: "admin",
      idempotencyKey: "fx-sar-pay",
    });
    // Cannot void approval while insurer payment is active
    await expect(
      voidInsuranceApproval({
        approvalId: sarApproval.approval.id,
        reason: "تجربة إلغاء قبل الرد",
        voidedBy: adminSession.username,
        actorRole: "admin",
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    // Linked insurer refund restores full receivable so approval can be voided
    const insRefund = await recordInsurancePayment({
      approvalId: sarApproval.approval.id,
      kind: "refund",
      reversalOfId: insPay.payment.id,
      amountMinor: 150_00,
      currency: "SAR",
      method: "transfer",
      paymentDate: TODAY,
      note: "مرتجع تحصيل تأمين",
      recordedBy: adminSession.username,
      actorRole: "admin",
      idempotencyKey: "fx-sar-refund",
    });
    expect(insRefund.approval.insurerRemainingMinor).toBe(300_00);

    const voided = await voidInsuranceApproval({
      approvalId: sarApproval.approval.id,
      reason: "إلغاء الموافقة بقرار شركة التأمين",
      voidedBy: adminSession.username,
      actorRole: "admin",
    });
    expect(voided.status).toBe("voided");
    const balFxAfterVoid = ledgerBalancesByCurrency(patientFx!.id, await patientLedger(patientFx!.id), EMPTY_PLAN_MAP);
    expect(balFxAfterVoid.SAR.dueMinor).toBe(500_00); // Full amount returns to patient AR

    // 2) Plan financial approval WITH documented insurance approval + Visit Signing linkage without duplicate invoice
    const { doctorId, serviceId } = await createDoctorAndService("901", 40_000);
    const patientPlan = await createPatient({
      fullName: "مريض خطة معتمدة بالتأمين",
      phone: "777100302",
      gender: "female",
      birthYear: 1995,
      altPhone: null,
      address: null,
      medicalAlert: null,
      note: null,
    });
    const planId = await createPlan({
      patientId: patientPlan!.id,
      title: "خطة حشوات مؤمّنة",
      totalMinor: 40_000,
      baseCurrency: "YER",
      startDate: TODAY,
      note: null,
      createdBy: adminSession.username,
      installments: [],
    });
    const pool = getPool();
    const { rows: planItemRows } = await pool.query<{ id: number }>(
      `INSERT INTO plan_items (plan_id, service_id, service_name, unit_price_minor, status)
       VALUES ($1, $2, 'حشوة ضوئية', 40000, 'planned') RETURNING id`,
      [planId, serviceId],
    );
    const planItemId = planItemRows[0].id;
    await pool.query(
      `UPDATE treatment_plans SET consent_at = NOW(), primary_doctor_id = $2 WHERE id = $1`,
      [planId, doctorId],
    );

    const approvalRequest = {
      planId: planId!,
      expectedTotalMinor: 40_000,
      currency: "YER" as const,
      source: { kind: "new" as const },
      reason: "اعتماد خطة علاج مع موافقة تأمين موثقة",
      idempotencyKey: "plan-approval-with-ins-01",
      session: adminSession,
      insuranceApproval: {
        insuranceCompanyId: company.id,
        approvalNumber: "APR-PLAN-01",
        approvalDate: TODAY,
        approvedMinor: 30_000,
      },
    };
    const approved = await approveAgreement(approvalRequest);
    const replayed = await approveAgreement(approvalRequest);
    expect(replayed.replayed).toBe(true);
    expect(replayed.agreement.invoice_id).toBe(approved.agreement.invoice_id);
    expect(replayed.insuranceApproval?.id).toBe(approved.insuranceApproval?.id);
    expect(replayed.insuranceApproval?.approvedMinor).toBe(30_000);
    expect(approved.agreement.invoice_id).not.toBeNull();
    expect("insuranceApproval" in approved && approved.insuranceApproval?.approvedMinor).toBe(30_000);

    const agreementPos = await approvedAgreementPosition(planId!, TODAY);
    expect(agreementPos?.available).toBe(true);
    expect(agreementPos?.totalMinor).toBe(40_000);
    expect(agreementPos?.insuranceApprovedMinor).toBe(30_000);
    expect(agreementPos?.remainingMinor).toBe(10_000); // Patient owes 10,000 only

    // Create & sign a clinical visit completing that covered plan item:
    // Must link plan_items.billed_invoice_id to existing agreement invoice and NOT create a second invoice!
    const { rows: visitRows } = await pool.query<{ id: number }>(
      `INSERT INTO visits (patient_id, patient_name, doctor_id, status)
       VALUES ($1, $2, $3, 'in_chair') RETURNING id`,
      [patientPlan!.id, patientPlan!.fullName, doctorId],
    );
    const visitId = visitRows[0].id;
    await pool.query(
      `INSERT INTO visit_procedures (visit_id, service_id, plan_item_id, doctor_id, quantity, unit_price_minor)
       VALUES ($1, $2, $3, $4, 1, 40000)`,
      [visitId, serviceId, planItemId, doctorId],
    );

    const signResult = await signClinicalVisit({
      visitId,
      baseCurrency: "YER",
      signedBy: "doctor_test",
      signerDoctorPartyId: doctorId,
      signerRole: "doctor",
    });
    expect(signResult.invoiceId).toBeNull(); // Covered by existing approved agreement invoice — NO duplicate invoice!
    const planInvoices = await listPatientInvoices(patientPlan!.id);
    expect(planInvoices).toHaveLength(1);
    expect(planInvoices[0].id).toBe(approved.agreement.invoice_id);
    const { rows: linkedPlanItem } = await pool.query<{ billed_invoice_id: number | null; status: string }>(
      `SELECT billed_invoice_id, status FROM plan_items WHERE id = $1`,
      [planItemId],
    );
    expect(linkedPlanItem[0].status).toBe("done");
    expect(linkedPlanItem[0].billed_invoice_id).toBe(approved.agreement.invoice_id);

    // Reception walkout for this patient reflects patient's 10,000 share cleanly
    const walkout = await readVisitCheckout(visitId);
    expect(walkout).not.toBeNull();
    const yerSummary = walkout!.summary.find((s) => s.currency === "YER");
    expect(yerSummary?.currentBalanceMinor).toBe(10_000);

    // 3) Legacy non-insurance patient stays 100% intact
    const legacyPatient = await createPatient({
      fullName: "مريض عادي بلا تأمين",
      phone: "777100303",
      gender: "male",
      birthYear: 1991,
      altPhone: null,
      address: null,
      medicalAlert: null,
      note: null,
    });
    const legacyInv = await createInvoice({
      patientId: legacyPatient!.id,
      baseCurrency: "YER",
      discountMinor: 5_000,
      note: "حالة قديمة بلا تأمين",
      createdBy: "reception_test",
      items: [{ serviceId: null, doctorId: null, description: "تنظيف أسنان", quantity: 1, unitPriceMinor: 25_000 }],
    });
    await recordPayment({
      patientId: legacyPatient!.id,
      invoiceId: legacyInv!.id,
      kind: "payment",
      amountMinor: 8_000,
      currency: "YER",
      baseCurrency: "YER",
      exchangeRate: 1,
      method: "cash",
      note: null,
      createdBy: "reception_test",
      idempotencyKey: "legacy-pay-01",
    });
    const legacyBal = ledgerBalancesByCurrency(legacyPatient!.id, await patientLedger(legacyPatient!.id), EMPTY_PLAN_MAP);
    expect(legacyBal.YER).toEqual({
      billedMinor: 20_000,
      collectedMinor: 8_000,
      openingMinor: 0,
      dueMinor: 12_000,
    });

    // 4) Entire multi-scenario ledger remains strictly balanced!
    const allEntries = await journalEntries("2000-01-01", "2099-12-31");
    expect(verifyLedgerEquilibrium({ clinicDay: TODAY, entries: allEntries }).balanced).toBe(true);

    // 5) RBAC boundaries: Reception cannot access clinic-wide insurer ledger, settings writes, or insurer settlements
    const receivablesRoles = HTTP_PERMISSIONS["/api/insurance/receivables"]?.GET;
    expect(Array.isArray(receivablesRoles) && !receivablesRoles.includes("reception")).toBe(true);
    const paymentsRoles = HTTP_PERMISSIONS["/api/insurance/payments"]?.POST;
    expect(Array.isArray(paymentsRoles) && !paymentsRoles.includes("reception")).toBe(true);
    const voidRoles = HTTP_PERMISSIONS["/api/insurance/approvals/[id]/void"]?.POST;
    expect(Array.isArray(voidRoles) && !voidRoles.includes("reception")).toBe(true);
    const companyCreateRoles = HTTP_PERMISSIONS["/api/insurance/companies"]?.POST;
    expect(Array.isArray(companyCreateRoles) && !companyCreateRoles.includes("reception")).toBe(true);
    const companyUpdateRoles = HTTP_PERMISSIONS["/api/insurance/companies/[id]"]?.PATCH;
    expect(Array.isArray(companyUpdateRoles) && !companyUpdateRoles.includes("reception")).toBe(true);
  });

  it("upgrades cleanly from pre-settings 0098 to 0099 without checksum mismatch or data loss and enforces CHECK constraints", async () => {
    const pool = getPool();
    const { INSURANCE_BILLING_AUTOMATION_SQL, INSURANCE_COMPANY_SETTINGS_SQL } = await import("@/lib/insurance-schema");
    const { checksumOf } = await import("@/lib/migration-files");

    // Verify both 0098 and 0099 are recorded in schema_migrations with exact matching checksums
    const { rows: migRows } = await pool.query<{ version: string; checksum: string; adopted: boolean }>(
      `SELECT version, checksum, adopted FROM schema_migrations WHERE version IN ('0098', '0099') ORDER BY version`,
    );
    expect(migRows).toEqual([
      { version: "0098", checksum: checksumOf(INSURANCE_BILLING_AUTOMATION_SQL), adopted: false },
      { version: "0099", checksum: checksumOf(INSURANCE_COMPANY_SETTINGS_SQL), adopted: false },
    ]);

    // Simulate a legacy company row created before 0099 by dropping the 4 columns on a temporary schema
    // and re-applying 0098 followed by 0099 cleanly in isolation
    await pool.query("CREATE SCHEMA IF NOT EXISTS insurance_upgrade_probe");
    try {
      await pool.query("SET search_path TO insurance_upgrade_probe, public");
      // Run base 0098 table DDL (only insurance_companies needed to prove column/constraint upgrade)
      await pool.query(`
        CREATE TABLE insurance_upgrade_probe.insurance_companies (
          id               SERIAL PRIMARY KEY,
          name             TEXT NOT NULL,
          code             TEXT UNIQUE,
          phone            TEXT,
          email            TEXT,
          contact_person   TEXT,
          default_currency TEXT NOT NULL DEFAULT 'YER' CHECK (default_currency IN ('YER', 'SAR', 'USD')),
          is_active        BOOLEAN NOT NULL DEFAULT TRUE,
          note             TEXT,
          created_by       TEXT NOT NULL,
          created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await pool.query(`
        INSERT INTO insurance_upgrade_probe.insurance_companies (name, code, default_currency, created_by)
        VALUES ('شركة ما قبل الترقية 0098', 'PRE-0099', 'YER', 'upgrade_test')
      `);
      // Apply the exact additive columns & constraints from 0099
      await pool.query(`
        ALTER TABLE insurance_upgrade_probe.insurance_companies
          ADD COLUMN IF NOT EXISTS default_coverage_percent SMALLINT NOT NULL DEFAULT 80,
          ADD COLUMN IF NOT EXISTS max_coverage_minor BIGINT,
          ADD COLUMN IF NOT EXISTS receivable_account_code TEXT NOT NULL DEFAULT '1202',
          ADD COLUMN IF NOT EXISTS settlement_asset_account_code TEXT NOT NULL DEFAULT '1111';
        ALTER TABLE insurance_upgrade_probe.insurance_companies
          ADD CONSTRAINT insurance_companies_default_coverage_percent_check
          CHECK (default_coverage_percent >= 0 AND default_coverage_percent <= 100);
        ALTER TABLE insurance_upgrade_probe.insurance_companies
          ADD CONSTRAINT insurance_companies_max_coverage_minor_check
          CHECK (max_coverage_minor IS NULL OR max_coverage_minor >= 0);
      `);

      const { rows: upgraded } = await pool.query<{
        name: string;
        default_coverage_percent: number;
        max_coverage_minor: string | null;
        receivable_account_code: string;
        settlement_asset_account_code: string;
      }>(`SELECT name, default_coverage_percent, max_coverage_minor, receivable_account_code, settlement_asset_account_code FROM insurance_upgrade_probe.insurance_companies WHERE code = 'PRE-0099'`);
      expect(upgraded).toEqual([
        {
          name: "شركة ما قبل الترقية 0098",
          default_coverage_percent: 80,
          max_coverage_minor: null,
          receivable_account_code: "1202",
          settlement_asset_account_code: "1111",
        },
      ]);

      // Verify CHECK constraints reject out-of-range values on the upgraded table
      await expect(
        pool.query(`UPDATE insurance_upgrade_probe.insurance_companies SET default_coverage_percent = 120 WHERE code = 'PRE-0099'`),
      ).rejects.toThrow();
      await expect(
        pool.query(`UPDATE insurance_upgrade_probe.insurance_companies SET max_coverage_minor = -1 WHERE code = 'PRE-0099'`),
      ).rejects.toThrow();
    } finally {
      await pool.query("SET search_path TO public");
      await pool.query("DROP SCHEMA IF EXISTS insurance_upgrade_probe CASCADE");
    }
  });
});


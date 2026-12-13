import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoiceEntry, paymentEntry, type JournalEntry } from "../lib/accounting";
import { JournalReadIntegrityError } from "../lib/journal-read-integrity";
import { FinancialCurrencyIntegrityError } from "../lib/money";

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  readStatus: vi.fn(),
  runCheck: vi.fn(),
}));

vi.mock("@/lib/staff-session-admission", () => ({ selectRequestStaffEnvelope: async () => ({ kind: "legacy" }) }));
vi.mock("@/lib/staff-access-server", () => ({
  hasLiveCapability: async (session: { role: string }, cap: string) => cap === "reports.financial.view" && ["admin", "accountant"].includes(session.role),
}));
vi.mock("@/lib/session", () => ({
  requireSession: mocks.session,
}));

vi.mock("@/lib/trial-balance-monitor", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/trial-balance-monitor")>();
  return {
    ...actual,
    readTrialBalanceMonitorStatus: mocks.readStatus,
    runTrialBalanceVerification: mocks.runCheck,
  };
});

import { verifyLedgerEquilibrium } from "../lib/trial-balance-monitor";
import {
  GET as getTrialBalanceCheck,
  POST as postTrialBalanceCheck,
} from "../app/api/accounting/trial-balance-check/route";
import { POST as postInternalCron } from "../app/api/internal/trial-balance/run/route";

describe("verifyLedgerEquilibrium — الفحص اليومي لتوازن الميزانية والقيود المحاسبية", () => {
  it("يثبت توازن ميزان المراجعة والميزانية العمومية لكل عملة على حدة دون جمع بين العملات", () => {
    const entries: JournalEntry[] = [
      invoiceEntry({
        invoiceNumber: "INV-101",
        date: "2026-11-28",
        patientName: "مريض اختباري",
        currency: "YER",
        totalMinor: 50_000,
        discountMinor: 5_000,
        cancelled: false,
      })!,
      paymentEntry({
        receiptNumber: "RC-101",
        date: "2026-11-28",
        patientName: "مريض اختباري",
        currency: "SAR",
        amountMinor: 20_000,
        method: "cash",
        settlementCurrency: "SAR",
        settlementMinor: 20_000,
        kind: "payment",
      })!,
      {
        source: "manual",
        reference: "JM-10",
        date: "2026-11-28",
        description: "قيد افتتاحي بالدولار",
        lines: [
          { accountCode: "1103", currency: "USD", amountMinor: 15_000, side: "debit" },
          { accountCode: "3101", currency: "USD", amountMinor: 15_000, side: "credit" },
        ],
      },
    ];

    const report = verifyLedgerEquilibrium({
      clinicDay: "2026-11-28",
      checkedAt: "2026-11-28T06:00:00.000Z",
      entries,
      rawManualRows: [
        {
          id: 10,
          entryDate: "2026-11-28",
          description: "قيد افتتاحي بالدولار",
          accountCode: "1103",
          currency: "USD",
          amountMinor: 15_000,
          side: "debit",
        },
        {
          id: 10,
          entryDate: "2026-11-28",
          description: "قيد افتتاحي بالدولار",
          accountCode: "3101",
          currency: "USD",
          amountMinor: 15_000,
          side: "credit",
        },
      ],
    });

    expect(report.balanced).toBe(true);
    expect(report.anomalies).toEqual([]);
    expect(report.anomalyFingerprint).toBeNull();
    expect(report.entryCount).toBe(3);

    const yer = report.currencies.find((c) => c.currency === "YER")!;
    const sar = report.currencies.find((c) => c.currency === "SAR")!;
    const usd = report.currencies.find((c) => c.currency === "USD")!;

    expect(yer).toMatchObject({ debitMinor: 50_000, creditMinor: 50_000, differenceMinor: 0, sheetDifferenceMinor: 0, balanced: true });
    expect(sar).toMatchObject({ debitMinor: 20_000, creditMinor: 20_000, differenceMinor: 0, sheetDifferenceMinor: 0, balanced: true });
    expect(usd).toMatchObject({ debitMinor: 15_000, creditMinor: 15_000, differenceMinor: 0, sheetDifferenceMinor: 0, balanced: true });
  });

  it("يرصد فورًا أي قيد يدوي غير متوازن في القاعدة ويحدد العملة والمرجع والفرق بدقة", () => {
    const report = verifyLedgerEquilibrium({
      clinicDay: "2026-11-28",
      rawManualRows: [
        {
          id: 42,
          entryDate: "2026-11-28",
          description: "قيد تسوية معطوب",
          accountCode: "1102",
          currency: "SAR",
          amountMinor: 30_000,
          side: "debit",
        },
        {
          id: 42,
          entryDate: "2026-11-28",
          description: "قيد تسوية معطوب",
          accountCode: "3101",
          currency: "SAR",
          amountMinor: 25_000,
          side: "credit",
        },
      ],
      journalReadError: new JournalReadIntegrityError("unbalanced_journal", "manual", "JM-42"),
    });

    expect(report.balanced).toBe(false);
    expect(report.anomalyFingerprint).toMatch(/^[0-9a-f]{24}$/);
    expect(report.anomalies).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "unbalanced_manual_entry",
          reference: "JM-42",
          currency: "SAR",
          debitMinor: 30_000,
          creditMinor: 25_000,
          differenceMinor: 5_000,
        }),
        expect.objectContaining({
          kind: "journal_integrity_error",
          reference: "JM-42",
          source: "manual",
        }),
      ]),
    );
  });

  it("يرصد القيد غير المتوازن في عملة واحدة مع بقاء العملات السليمة متوازنة بشكل مستقل", () => {
    const entries: JournalEntry[] = [
      {
        source: "manual",
        reference: "JM-77",
        date: "2026-11-28",
        description: "خلل متعمّد لاختبار الرصد",
        lines: [
          { accountCode: "1101", currency: "YER", amountMinor: 10_000, side: "debit" },
          { accountCode: "3101", currency: "YER", amountMinor: 8_500, side: "credit" },
        ],
      },
      {
        source: "manual",
        reference: "JM-78",
        date: "2026-11-28",
        description: "قيد سليم بالدولار",
        lines: [
          { accountCode: "1103", currency: "USD", amountMinor: 5_000, side: "debit" },
          { accountCode: "3101", currency: "USD", amountMinor: 5_000, side: "credit" },
        ],
      },
    ];

    const report = verifyLedgerEquilibrium({
      clinicDay: "2026-11-28",
      entries,
    });

    expect(report.balanced).toBe(false);
    const yer = report.currencies.find((c) => c.currency === "YER")!;
    const usd = report.currencies.find((c) => c.currency === "USD")!;
    expect(yer.balanced).toBe(false);
    expect(yer.differenceMinor).toBe(1_500);
    expect(usd.balanced).toBe(true);
    expect(usd.differenceMinor).toBe(0);
    expect(report.anomalies.map((a) => a.kind)).toContain("unbalanced_entry");
    expect(report.anomalies.map((a) => a.kind)).toContain("trial_balance_mismatch");
  });

  it("يحوّل أخطاء تعارض فئات المصروفات أو عملة التسوية إلى تنبيه رقابي واضح للمدير", () => {
    const expReport = verifyLedgerEquilibrium({
      clinicDay: "2026-11-28",
      journalReadError: new JournalReadIntegrityError("ambiguous_expense_category", "expense", "expense:99"),
    });
    expect(expReport.balanced).toBe(false);
    expect(expReport.anomalies[0]).toMatchObject({
      kind: "journal_integrity_error",
      reference: "expense:99",
      source: "expense",
    });

    const fxReport = verifyLedgerEquilibrium({
      clinicDay: "2026-11-28",
      journalReadError: new FinancialCurrencyIntegrityError("payment", "RC-99", "EUR"),
    });
    expect(fxReport.balanced).toBe(false);
    expect(fxReport.anomalies[0]).toMatchObject({
      kind: "journal_integrity_error",
      reference: "payment:RC-99",
      source: "payment",
    });
  });
});

describe("مسارات API لفحص توازن الميزانية اليومي والتنبيه الفوري", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const sampleOutcome = {
    clinicDay: "2026-11-28",
    checkedAt: "2026-11-28T06:00:00.000Z",
    lastDailyCheckAt: "2026-11-28T06:00:00.000Z",
    balanced: false,
    entryCount: 12,
    currencies: [],
    anomalies: [
      {
        kind: "unbalanced_manual_entry" as const,
        reference: "JM-5",
        source: "manual",
        date: "2026-11-28",
        currency: "YER" as const,
        debitMinor: 1000,
        creditMinor: 900,
        differenceMinor: 100,
        message: "غير متوازن",
      },
    ],
    anomalyFingerprint: "abcdef0123456789abcdef01",
    summary: "رُصد عدم توازن محاسبي",
    trigger: "auto" as const,
    dailyCheckRecorded: true,
    adminAlerted: true,
    alertedAdminCount: 1,
  };

  it("يحجب غير المسجّلين والأدوار غير المصرحة عن /api/accounting/trial-balance-check", async () => {
    mocks.session.mockResolvedValueOnce(null);
    const unauth = await getTrialBalanceCheck(new Request("http://localhost/api/accounting/trial-balance-check"));
    expect(unauth.status).toBe(401);

    mocks.session.mockResolvedValueOnce({ userId: 2, username: "rec", role: "reception" });
    const recDenied = await getTrialBalanceCheck(new Request("http://localhost/api/accounting/trial-balance-check"));
    expect(recDenied.status).toBe(403);

    mocks.session.mockResolvedValueOnce({ userId: 3, username: "acc", role: "accountant" });
    const accPostDenied = await postTrialBalanceCheck();
    expect(accPostDenied.status).toBe(403);
  });

  it("يقرأ المحاسب والمدير حالة الحساب بلا كتابة حتى مع معامل ensureDaily القديم", async () => {
    mocks.session.mockResolvedValueOnce({ userId: 3, username: "acc", role: "accountant" });
    mocks.readStatus.mockResolvedValueOnce({ ...sampleOutcome, trigger: "status", adminAlerted: false });

    const accRes = await getTrialBalanceCheck(
      new Request("http://localhost/api/accounting/trial-balance-check?ensureDaily=1"),
    );
    expect(accRes.status).toBe(200);
    expect(mocks.readStatus).toHaveBeenCalledTimes(1);
    expect(mocks.runCheck).not.toHaveBeenCalled();

    mocks.session.mockResolvedValueOnce({ userId: 1, username: "admin", role: "admin" });
    mocks.readStatus.mockResolvedValueOnce({ ...sampleOutcome, trigger: "status", adminAlerted: false });
    const adminRes = await getTrialBalanceCheck(new Request("http://localhost/api/accounting/trial-balance-check?ensureDaily=1"));
    expect(adminRes.status).toBe(200);
    expect(mocks.readStatus).toHaveBeenCalledTimes(2);
    expect(mocks.runCheck).not.toHaveBeenCalled();
    expect(await adminRes.json()).toMatchObject({ balanced: false, trigger: "status", adminAlerted: false });

    mocks.session.mockResolvedValueOnce({ userId: 1, username: "admin", role: "admin" });
    mocks.runCheck.mockResolvedValueOnce({ busy: false, result: sampleOutcome });
    expect((await postTrialBalanceCheck()).status).toBe(200);
    expect(mocks.runCheck).toHaveBeenCalledWith({ trigger: "manual", actor: "admin", actorRole: "admin" });
  });

  it("يحمي نقطة المجدول اليومي /api/internal/trial-balance/run بتوكن Bearer ثابت الزمن", async () => {
    vi.stubEnv("INTERNAL_TRIAL_BALANCE_RUN_TOKEN", "");
    const unconfigured = await postInternalCron(
      new Request("http://localhost/api/internal/trial-balance/run", { method: "POST" }),
    );
    expect(unconfigured.status).toBe(503);

    vi.stubEnv("INTERNAL_TRIAL_BALANCE_RUN_TOKEN", "daily-trial-secret-token-2026");

    const badToken = await postInternalCron(
      new Request("http://localhost/api/internal/trial-balance/run", {
        method: "POST",
        headers: { Authorization: "Bearer wrong-token" },
      }),
    );
    expect(badToken.status).toBe(401);

    mocks.runCheck.mockResolvedValueOnce({ busy: false, result: { ...sampleOutcome, trigger: "cron" } });
    const okRes = await postInternalCron(
      new Request("http://localhost/api/internal/trial-balance/run", {
        method: "POST",
        headers: { Authorization: "Bearer daily-trial-secret-token-2026" },
      }),
    );
    expect(okRes.status).toBe(200);
    const okPayload = await okRes.json();
    expect(okPayload).toMatchObject({
      ok: true,
      clinicDay: "2026-11-28",
      balanced: false,
      anomalyCount: 1,
      adminAlerted: true,
      alertedAdminCount: 1,
    });
  });
});

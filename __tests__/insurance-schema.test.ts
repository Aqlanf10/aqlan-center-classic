import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  INSURANCE_BILLING_AUTOMATION_SQL,
  INSURANCE_COMPANY_SETTINGS_SQL,
} from "@/lib/insurance-schema";
import {
  computeInvoiceInsuranceSplit,
  emptyPatientInsuranceSummary,
  isIsoDate,
  suggestedCoverageMinor,
} from "@/lib/insurance";
import {
  AR_ACCOUNT,
  INSURANCE_AR_ACCOUNT,
  INSURANCE_ASSET_ACCOUNT_CODES,
  INSURANCE_RECEIVABLE_ACCOUNT_CODES,
  REVENUE_ACCOUNT,
  insuranceApprovalEntry,
  insuranceApprovalVoidEntry,
  insurancePaymentEntry,
  isBalanced,
  trialBalance,
} from "@/lib/accounting";

describe("Insurance billing schema ownership, coverage helper & pure accounting contracts", () => {
  it("keeps lib/insurance-schema.ts byte-for-byte identical to migrations/0098 and migrations/0099", () => {
    const file0098 = readFileSync(
      resolve(process.cwd(), "migrations/0098_insurance_billing_automation.sql"),
      "utf8",
    );
    const file0099 = readFileSync(
      resolve(process.cwd(), "migrations/0099_insurance_company_settings.sql"),
      "utf8",
    );
    expect(INSURANCE_BILLING_AUTOMATION_SQL).toBe(file0098);
    expect(INSURANCE_COMPANY_SETTINGS_SQL).toBe(file0099);
    expect(file0098).not.toContain("default_coverage_percent");
    expect(file0099).toContain("ADD COLUMN IF NOT EXISTS default_coverage_percent");
    expect(file0099).toContain("insurance_companies_default_coverage_percent_check");
    expect(file0099).toContain("insurance_companies_max_coverage_minor_check");
  });

  it("computes mandatory 100k / 80k / 5k / 30k split with exact patient & insurer remaining", () => {
    const step1 = computeInvoiceInsuranceSplit({
      invoiceNetMinor: 100_000,
      insuranceApprovedMinor: 80_000,
      patientSettledMinor: 5_000,
      insurerCollectedMinor: 0,
    });
    expect(step1.patientShareMinor).toBe(20_000);
    expect(step1.patientRemainingMinor).toBe(15_000);
    expect(step1.patientCreditMinor).toBe(0);
    expect(step1.hasCreditBalanceAlert).toBe(false);
    expect(step1.insurerRemainingMinor).toBe(80_000);

    const step2 = computeInvoiceInsuranceSplit({
      invoiceNetMinor: 100_000,
      insuranceApprovedMinor: 80_000,
      patientSettledMinor: 5_000,
      insurerCollectedMinor: 30_000,
    });
    expect(step2.patientRemainingMinor).toBe(15_000);
    expect(step2.insurerRemainingMinor).toBe(50_000);
    expect(step2.hasCreditBalanceAlert).toBe(false);
  });

  it("raises a credit balance alert when patient already paid more than their post-approval share", () => {
    const split = computeInvoiceInsuranceSplit({
      invoiceNetMinor: 100_000,
      insuranceApprovedMinor: 80_000,
      patientSettledMinor: 30_000,
      insurerCollectedMinor: 0,
    });
    expect(split.patientShareMinor).toBe(20_000);
    expect(split.patientRemainingMinor).toBe(0);
    expect(split.patientCreditMinor).toBe(10_000);
    expect(split.hasCreditBalanceAlert).toBe(true);
    expect(split.insurerRemainingMinor).toBe(80_000);
  });

  it("calculates suggested coverage helper from company coverage percentage and optional ceiling without transferring AR", () => {
    expect(suggestedCoverageMinor(100_000, { defaultCoveragePercent: 80, maxCoverageMinor: null })).toBe(80_000);
    expect(suggestedCoverageMinor(100_000, { defaultCoveragePercent: 80, maxCoverageMinor: 60_000 })).toBe(60_000);
    expect(suggestedCoverageMinor(100_000, { defaultCoveragePercent: 0, maxCoverageMinor: null })).toBe(0);
    expect(suggestedCoverageMinor(0, { defaultCoveragePercent: 80, maxCoverageMinor: null })).toBe(0);
    expect(INSURANCE_RECEIVABLE_ACCOUNT_CODES).toContain("1202");
    expect(INSURANCE_RECEIVABLE_ACCOUNT_CODES).toContain("1203");
    expect(INSURANCE_ASSET_ACCOUNT_CODES).toContain("1111");
  });

  it("derives balanced double-entry journals for approval reclassification, custom AR sub-accounts, void reversal, and insurer payment/refund without touching revenue", () => {
    const approvalEntry = insuranceApprovalEntry({
      approvalId: 10,
      date: "2026-11-28",
      invoiceNumber: "INV-000001",
      insurerName: "شركة التأمين الوطنية",
      approvalNumber: "APR-8801",
      patientName: "مريض تجريبي",
      approvedMinor: 80_000,
      currency: "YER",
      receivableAccountCode: "1203",
    });
    expect(approvalEntry).not.toBeNull();
    expect(isBalanced(approvalEntry!)).toBe(true);
    expect(approvalEntry!.lines).toEqual([
      { accountCode: "1203", currency: "YER", amountMinor: 80_000, side: "debit" },
      { accountCode: AR_ACCOUNT, currency: "YER", amountMinor: 80_000, side: "credit" },
    ]);

    const paymentEntry = insurancePaymentEntry({
      receiptNumber: "INS-000001",
      date: "2026-11-28",
      insurerName: "شركة التأمين الوطنية",
      patientName: "مريض تجريبي",
      invoiceNumber: "INV-000001",
      kind: "payment",
      method: "transfer",
      amountMinor: 30_000,
      currency: "YER",
      receivableAccountCode: "1203",
      settlementAssetAccountCode: "1111",
    });
    expect(paymentEntry).not.toBeNull();
    expect(isBalanced(paymentEntry!)).toBe(true);
    expect(paymentEntry!.lines).toEqual([
      { accountCode: "1111", currency: "YER", amountMinor: 30_000, side: "debit" },
      { accountCode: "1203", currency: "YER", amountMinor: 30_000, side: "credit" },
    ]);

    const refundEntry = insurancePaymentEntry({
      receiptNumber: "INS-000002",
      date: "2026-11-28",
      insurerName: "شركة التأمين الوطنية",
      patientName: "مريض تجريبي",
      invoiceNumber: "INV-000001",
      kind: "refund",
      method: "transfer",
      amountMinor: 10_000,
      currency: "YER",
      receivableAccountCode: "1203",
      settlementAssetAccountCode: "1111",
    });
    expect(refundEntry).not.toBeNull();
    expect(isBalanced(refundEntry!)).toBe(true);
    expect(refundEntry!.lines).toEqual(
      expect.arrayContaining([
        { accountCode: "1203", currency: "YER", amountMinor: 10_000, side: "debit" },
        { accountCode: "1111", currency: "YER", amountMinor: 10_000, side: "credit" },
      ]),
    );

    const voidEntry = insuranceApprovalVoidEntry({
      approvalId: 10,
      date: "2026-11-29",
      invoiceNumber: "INV-000001",
      insurerName: "شركة التأمين الوطنية",
      approvalNumber: "APR-8801",
      patientName: "مريض تجريبي",
      approvedMinor: 80_000,
      currency: "YER",
      receivableAccountCode: "1203",
    });
    expect(voidEntry).not.toBeNull();
    expect(isBalanced(voidEntry!)).toBe(true);
    expect(voidEntry!.lines).toEqual([
      { accountCode: AR_ACCOUNT, currency: "YER", amountMinor: 80_000, side: "debit" },
      { accountCode: "1203", currency: "YER", amountMinor: 80_000, side: "credit" },
    ]);

    const defaultEntry = insuranceApprovalEntry({
      approvalId: 11,
      date: "2026-11-28",
      invoiceNumber: "INV-000002",
      insurerName: "تأمين افتراضي",
      approvalNumber: "APR-8802",
      patientName: "مريض تجريبي",
      approvedMinor: 10_000,
      currency: "YER",
    });
    expect(defaultEntry!.lines[0].accountCode).toBe(INSURANCE_AR_ACCOUNT);

    const tb = trialBalance([approvalEntry!, paymentEntry!, refundEntry!, voidEntry!]);
    expect(tb.find((row) => row.code === REVENUE_ACCOUNT)).toBeUndefined();
    expect(tb.find((row) => row.code === AR_ACCOUNT)?.balanceMinor ?? 0).toBe(0);
  });

  it("validates ISO dates and empty summaries cleanly", () => {
    expect(isIsoDate("2026-11-28")).toBe(true);
    expect(isIsoDate("2026-02-30")).toBe(false);
    expect(isIsoDate("bad")).toBe(false);
    const empty = emptyPatientInsuranceSummary();
    expect(empty.byCurrency.YER.approvedMinor).toBe(0);
    expect(empty.byCurrency.SAR.approvedMinor).toBe(0);
    expect(empty.byCurrency.USD.approvedMinor).toBe(0);
    expect(empty.creditBalanceAlerts).toEqual([]);
  });
});

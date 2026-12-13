import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const selectEnvelopeMock = vi.fn();
vi.mock("@/lib/staff-session-admission", () => ({
  selectRequestStaffEnvelope: (...args: unknown[]) => selectEnvelopeMock(...args),
}));

import { CanonicalFinanceRefusal, canonicalFinanceFailure, canonicalFinanceRoute } from "@/lib/canonical-finance-http";
import { parseCanonicalExpenseInput, projectCanonicalParty } from "@/lib/canonical-finance-operations";
import { canonicalFinanceReportAccess } from "@/lib/canonical-accounting-commissions";
import { projectFinanceSummary } from "@/lib/finance-report-visibility";
import type { FinanceSummary, Party } from "@/lib/db";

const SAMPLE_DOCTOR: Party = {
  id: 42,
  name: "د. SYN سارة",
  kind: "doctor",
  phone: "777000111",
  note: null,
  commissionPercent: 35,
  isActive: true,
};

const SAMPLE_SUPPLIER: Party = {
  id: 77,
  name: "مورد SYN الطبي",
  kind: "supplier",
  phone: "777000222",
  whatsapp: "777000222",
  currency: "USD",
  deliveryDays: 5,
  note: "توريد",
  commissionPercent: 0,
  isActive: true,
};

describe("Slice 97 & 98 unit projections, price/FX gates and HTTP mapping", () => {
  beforeEach(() => {
    selectEnvelopeMock.mockReset();
  });

  it("omits commissionPercent on /api/parties unless explicitly granted (never zeroed — rule 6615124926)", () => {
    const supplierViewer = projectCanonicalParty(SAMPLE_DOCTOR, {
      canViewAllCommissions: false,
      canViewOwnCommissions: false,
      clinicianPartyId: null,
      canManageParties: false,
    });
    expect(supplierViewer).not.toHaveProperty("commissionPercent");
    expect(JSON.stringify(supplierViewer)).not.toContain("commissionPercent");
    expect(JSON.stringify(supplierViewer)).not.toContain("35");

    // view-own sees ONLY its own linked doctor party's commissionPercent; other doctors omit it
    const ownSelf = projectCanonicalParty(SAMPLE_DOCTOR, {
      canViewAllCommissions: false,
      canViewOwnCommissions: true,
      clinicianPartyId: 42,
      canManageParties: false,
    });
    expect(ownSelf.commissionPercent).toBe(35);

    const ownOther = projectCanonicalParty({ ...SAMPLE_DOCTOR, id: 99 }, {
      canViewAllCommissions: false,
      canViewOwnCommissions: true,
      clinicianPartyId: 42,
      canManageParties: false,
    });
    expect(ownOther).not.toHaveProperty("commissionPercent");

    // view-all / manage-rates sees doctor commissionPercent, but not supplier internal fields beyond allowlist
    const allViewer = projectCanonicalParty(SAMPLE_DOCTOR, {
      canViewAllCommissions: true,
      canViewOwnCommissions: false,
      clinicianPartyId: null,
      canManageParties: false,
    });
    expect(allViewer.commissionPercent).toBe(35);

    const supplierProjected = projectCanonicalParty(SAMPLE_SUPPLIER, {
      canViewAllCommissions: true,
      canViewOwnCommissions: false,
      clinicianPartyId: null,
      canManageParties: false,
    });
    expect(supplierProjected).not.toHaveProperty("commissionPercent");
    expect(supplierProjected).toMatchObject({
      id: 77,
      name: "مورد SYN الطبي",
      kind: "supplier",
      currency: "USD",
      deliveryDays: 5,
    });
  });

  it("gates FX rate overrides by finance.fx.manage and supplier prepayments by finance.reconciliation.manage", () => {
    const rates = { YER: 1, SAR: 140, USD: 530 };

    // Ordinary expense in USD using settings rate succeeds with neither extra grant
    const standard = parseCanonicalExpenseInput(
      { category: "electricity", currency: "USD", amount: "10", payee: "SYN Power" },
      rates,
      { canOverrideRate: false, canPrepay: false },
    );
    expect(standard.ok).toBe(true);

    // Overriding exchangeRate without finance.fx.manage -> 403
    const deniedFx = parseCanonicalExpenseInput(
      {
        category: "electricity",
        currency: "USD",
        amount: "10",
        payee: "SYN Power",
        exchangeRate: 540,
        rateOverrideReason: "سعر السوق الموازي",
      },
      rates,
      { canOverrideRate: false, canPrepay: true },
    );
    expect(deniedFx).toEqual({
      ok: false,
      status: 403,
      message: "تعديل سعر الصرف عن سعر الإعدادات للمدير وحده.",
    });

    // Overriding exchangeRate WITH finance.fx.manage succeeds when reason is provided
    const allowedFx = parseCanonicalExpenseInput(
      {
        category: "electricity",
        currency: "USD",
        amount: "10",
        payee: "SYN Power",
        exchangeRate: 540,
        rateOverrideReason: "سعر السوق الموازي",
      },
      rates,
      { canOverrideRate: true, canPrepay: false },
    );
    expect(allowedFx.ok).toBe(true);

    // Supplier prepayment without finance.reconciliation.manage -> 403 even if finance.fx.manage is held
    const deniedPrepay = parseCanonicalExpenseInput(
      {
        category: "materials",
        currency: "YER",
        amount: "5000",
        partyId: 77,
        prepayment: true,
        prepaymentReason: "دفعة مقدمة لتوريد مواد",
      },
      rates,
      { canOverrideRate: true, canPrepay: false },
    );
    expect(deniedPrepay).toEqual({
      ok: false,
      status: 403,
      message: "الدفعة المقدمة فوق رصيد المورد للمدير وحده.",
    });

    // Supplier prepayment WITH finance.reconciliation.manage requires written reason, then succeeds
    const missingPrepayReason = parseCanonicalExpenseInput(
      {
        category: "materials",
        currency: "YER",
        amount: "5000",
        partyId: 77,
        prepayment: true,
      },
      rates,
      { canOverrideRate: false, canPrepay: true },
    );
    expect(missingPrepayReason.ok).toBe(false);
    if (!missingPrepayReason.ok) expect(missingPrepayReason.status).toBe(400);

    const allowedPrepay = parseCanonicalExpenseInput(
      {
        category: "materials",
        currency: "YER",
        amount: "5000",
        partyId: 77,
        prepayment: true,
        prepaymentReason: "دفعة مقدمة لتوريد مواد",
      },
      rates,
      { canOverrideRate: false, canPrepay: true },
    );
    expect(allowedPrepay.ok).toBe(true);
  });

  it("projects /api/finance/report groups strictly by explicit grants (G4-5: omitted, never zeroed)", () => {
    const summary: FinanceSummary = {
      from: "2026-11-01",
      to: "2026-11-30",
      income: { byCurrency: { YER: 100_000, SAR: 50_000, USD: 20_000 }, baseTotalMinor: 250_000, count: 5 },
      refunds: { baseTotalMinor: 10_000, count: 1 },
      expenses: { byCategory: { rent: 80_000 }, baseTotalMinor: 80_000, count: 2 },
      openingSettlements: { baseTotalMinor: 15_000, count: 1 },
      netMinor: 145_000,
      invoicedByCurrency: { YER: 120_000, SAR: 50_000, USD: 20_000 },
      invoiceCount: 6,
      patientCount: 4,
      topServices: [{ name: "SYN تنظيف", count: 3, totalMinor: 60_000, currency: "YER" }],
    };

    // Revenue only (reports.financial.view alone): no expenses, no openingSettlements, no netMinor
    const revOnly = projectFinanceSummary(
      summary,
      canonicalFinanceReportAccess({ canViewExpenses: false, canViewProfits: true }),
    )!;
    expect(revOnly).toHaveProperty("income");
    expect(revOnly).not.toHaveProperty("expenses");
    expect(revOnly).not.toHaveProperty("openingSettlements");
    expect(revOnly).not.toHaveProperty("netMinor");
    expect(JSON.stringify(revOnly)).not.toMatch(/80000|15000|145000/);

    // Revenue + expenses without profits: shows expenses & openingSettlements, still omits netMinor
    const withExpenses = projectFinanceSummary(
      summary,
      canonicalFinanceReportAccess({ canViewExpenses: true, canViewProfits: false }),
    )!;
    expect(withExpenses.expenses?.baseTotalMinor).toBe(80_000);
    expect(withExpenses.openingSettlements?.baseTotalMinor).toBe(15_000);
    expect(withExpenses).not.toHaveProperty("netMinor");

    // All three grants: includes netMinor
    const full = projectFinanceSummary(
      summary,
      canonicalFinanceReportAccess({ canViewExpenses: true, canViewProfits: true }),
    )!;
    expect(full.netMinor).toBe(145_000);
  });

  it("never falls back from a denied canonical cookie to legacy, passes legacy through as null, and stamps no-store", async () => {
    selectEnvelopeMock.mockResolvedValueOnce({ kind: "denied" });
    const denied = await canonicalFinanceRoute(null, async () => ({ ok: true }), "خطأ");
    expect(denied?.status).toBe(401);
    expect(denied?.headers.get("cache-control")).toBe("private, no-store");

    selectEnvelopeMock.mockResolvedValueOnce({ kind: "legacy" });
    const passthrough = await canonicalFinanceRoute(null, async () => ({ ok: true }), "خطأ");
    expect(passthrough).toBeNull();

    const mapped = canonicalFinanceFailure(
      new CanonicalFinanceRefusal("native_ledger", 409, "الدفاتر بعملاتها الأصلية.", { reason: "native_ledger" }),
      "خطأ",
    );
    expect(mapped.status).toBe(409);
    expect(mapped.headers.get("cache-control")).toBe("private, no-store");
    expect(await mapped.json()).toEqual({
      code: "native_ledger",
      message: "الدفاتر بعملاتها الأصلية.",
      reason: "native_ledger",
    });
  });
});

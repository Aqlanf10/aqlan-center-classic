import { describe, expect, it } from "vitest";
import { contractKindRequiresSalary } from "@/components/hr/UnifiedOnboardingModal";
import { formatHrReportMetric, METRIC_UNAVAILABLE_LABEL } from "@/components/hr/ReportsPanel";
import {
  classifyContractOperationalState,
  filterOfficialContractAddenda,
  HR_CONTRACT_ROLE_TEMPLATES,
  HR_CONTRACT_TEMPLATE_SHORT_LABEL,
  isContractActiveOnDay,
  type HrContractStatus,
} from "@/lib/hr-contracts-attendance-shared";
import { resolvePayTerms, type ContractInput, type ProfileInput } from "@/lib/hr-pay-terms";
import { resolveDoctorEffectivePolicy } from "@/lib/commission";

describe("QA-02: UnifiedOnboardingModal salary requirement parity with server", () => {
  it("requires salary only for salary and salary_commission, never for unspecified or commission", () => {
    expect(contractKindRequiresSalary("salary")).toBe(true);
    expect(contractKindRequiresSalary("salary_commission")).toBe(true);
    expect(contractKindRequiresSalary("commission")).toBe(false);
    expect(contractKindRequiresSalary("unspecified")).toBe(false);
  });
});

describe("QA-07 / QA-08 / QA-13: Contract operational state classification & report metric formatting", () => {
  const referenceDay = "2027-01-15";
  const fourContracts: Array<{ id: number; status: HrContractStatus; startDate: string; endDate: string | null }> = [
    { id: 1, status: "draft", startDate: "2027-01-01", endDate: null },
    { id: 2, status: "approved", startDate: "2027-01-01", endDate: "2027-12-31" },
    { id: 3, status: "approved", startDate: "2027-03-01", endDate: null },
    { id: 4, status: "approved", startDate: "2026-01-01", endDate: "2026-12-31" },
  ];

  it("classifies draft, active-now, approved-future, and ended accurately on the reference day", () => {
    expect(classifyContractOperationalState(fourContracts[0], referenceDay)).toBe("draft");
    expect(classifyContractOperationalState(fourContracts[1], referenceDay)).toBe("active_now");
    expect(classifyContractOperationalState(fourContracts[2], referenceDay)).toBe("approved_future");
    expect(classifyContractOperationalState(fourContracts[3], referenceDay)).toBe("ended");

    expect(fourContracts.filter((c) => isContractActiveOnDay(c, referenceDay)).map((c) => c.id)).toEqual([2]);
  });

  it("distinguishes explicit zero from unavailable/null metrics in HR reports", () => {
    expect(formatHrReportMetric(0)).toBe("0");
    expect(formatHrReportMetric(0, "موظف")).toBe("0 موظف");
    expect(formatHrReportMetric(4, "عقد")).toBe("4 عقد");
    expect(formatHrReportMetric(null)).toBe(METRIC_UNAVAILABLE_LABEL);
    expect(formatHrReportMetric(undefined, "عقد")).toBe(METRIC_UNAVAILABLE_LABEL);
  });

  it("provides concise non-truncating template labels and structured role clauses without invented salaries", () => {
    expect(HR_CONTRACT_TEMPLATE_SHORT_LABEL.support_staff.length).toBeLessThanOrEqual(22);
    for (const template of Object.values(HR_CONTRACT_ROLE_TEMPLATES)) {
      expect(template.clauses.length).toBeGreaterThanOrEqual(4);
      const joined = template.clauses.join("\n");
      expect(joined).not.toMatch(/\d{3,}\s*(ريال|دولار|YER|SAR|USD)/);
    }
  });
});

describe("QA-04: Official addenda filtering and future-dated addendum payroll isolation", () => {
  it("excludes draft, under_review, and terminated addenda and tags future approved vs effective now", () => {
    const addenda = [
      { id: 10, status: "draft" as const, startDate: "2027-01-01", endDate: null },
      { id: 11, status: "under_review" as const, startDate: "2027-01-01", endDate: null },
      { id: 12, status: "terminated" as const, startDate: "2027-01-01", endDate: null },
      { id: 13, status: "approved" as const, startDate: "2027-01-01", endDate: null },
      { id: 14, status: "approved" as const, startDate: "2027-02-01", endDate: null },
      { id: 15, status: "expired" as const, startDate: "2026-01-01", endDate: "2026-12-31" },
    ];
    const official = filterOfficialContractAddenda(addenda, "2027-01-15");
    expect(official.map((e) => ({ id: e.addendum.id, phase: e.phase }))).toEqual([
      { id: 13, phase: "effective_now" },
      { id: 14, phase: "future_approved" },
      { id: 15, phase: "ended" },
    ]);
  });

  it("does not allow a future approved addendum (2027-02-01) to alter January 2027 payroll pay terms", () => {
    const profile: ProfileInput = {
      kind: "salary",
      salaryMinor: 150000,
      currency: "YER",
      salaryPeriod: "monthly",
      effectiveOn: "2026-12-01",
      hireDate: "2026-12-01",
      endDate: null,
    };
    const contracts: ContractInput[] = [
      {
        id: 101,
        contractNumber: "CTR-2027-001",
        versionNumber: 1,
        status: "approved",
        startDate: "2027-01-01",
        endDate: null,
        kind: "salary",
        salaryMinor: 200000,
        currency: "YER",
        salaryPeriod: "monthly",
        commissionRatePercent: null,
        doctorPartyId: null,
      },
      {
        id: 102,
        contractNumber: "CTR-2027-001-A3",
        versionNumber: 2,
        status: "approved",
        startDate: "2027-02-01",
        endDate: null,
        kind: "salary",
        salaryMinor: 260000,
        currency: "YER",
        salaryPeriod: "monthly",
        commissionRatePercent: null,
        doctorPartyId: null,
      },
    ];

    const jan = resolvePayTerms(profile, contracts, { start: "2027-01-01", end: "2027-01-31" });
    const feb = resolvePayTerms(profile, contracts, { start: "2027-02-01", end: "2027-02-28" });
    expect(jan.source).toBe("contract");
    expect(jan.terms?.salaryMinor).toBe(200000);
    expect(feb.source).toBe("contract");
    expect(feb.terms?.salaryMinor).toBe(260000);
  });
});

describe("QA-05: Effective commission policy consistency without retroactive recalculation", () => {
  it("resolves 40% effective from 2027-02-01 without overwriting historical 2027-01-15 rate or legacy 0%", () => {
    const config = {
      calculationMode: "percentage" as const,
      defaultPercent: 0,
      fixedAmountPerVisitMinor: 0,
      effectiveDate: "2026-01-01",
      deductLabCost: true,
      deductMaterialCost: false,
      basis: "collected_cash" as const,
      categoryRates: {},
      customServiceRates: [],
      rateHistory: [
        {
          id: "h-1",
          fixedAmountPerVisitMinor: 0,
          updatedAt: "2026-01-01T00:00:00Z",
          updatedBy: "owner",
          effectiveDate: "2026-01-01",
          calculationMode: "percentage" as const,
          defaultPercent: 25,
          deductLabCost: true,
          deductMaterialCost: false,
          basis: "collected_cash" as const,
          categoryRates: {},
          customServiceRates: [],
        },
        {
          id: "h-2",
          fixedAmountPerVisitMinor: 0,
          updatedAt: "2027-02-01T00:00:00Z",
          updatedBy: "owner",
          effectiveDate: "2027-02-01",
          calculationMode: "percentage" as const,
          defaultPercent: 40,
          deductLabCost: true,
          deductMaterialCost: false,
          basis: "collected_cash" as const,
          categoryRates: {},
          customServiceRates: [],
        },
      ],
    };
    const beforeEffective = resolveDoctorEffectivePolicy(config, "2027-01-15");
    const afterEffective = resolveDoctorEffectivePolicy(config, "2027-02-10");
    expect(beforeEffective.percent).toBe(25);
    expect(afterEffective.percent).toBe(40);
  });
});

import fs from "node:fs";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { projectStaffViewForMoney } = await import("../lib/hr");
const { projectContractViewForMoney } = await import("../lib/hr-contracts-attendance");
const { staffRuntimeActions } = await import("../lib/staff-operation-runtime");

describe("M2 Slices 99 & 100 — Canonical HR & Tasks invariants", () => {
  it("registers all 12 HR, Tasks and staff-profile runtime actions in staffRuntimeActions()", () => {
    const actions = new Set(staffRuntimeActions());
    for (const action of [
      "staff.profile.edit",
      "tasks.use",
      "hr.directory.view",
      "hr.attendance.record",
      "hr.attendance.correct",
      "hr.staff.manage",
      "hr.leaves.request",
      "hr.leaves.approve",
      "hr.schedules.manage",
      "hr.payroll.manage",
      "hr.reports.view",
      "hr.settings.edit",
    ]) {
      expect(actions.has(action), `missing runtime action ${action}`).toBe(true);
    }
  });

  it("projects out payTerms, currentPay and contractKind from HrStaffView when hr.payroll.manage is absent (rule 6615124926)", () => {
    const sample = {
      id: 7,
      fullName: "SYN موظف تجريبي",
      jobTitle: "منسق",
      department: "coordinator" as const,
      workStatus: "active" as const,
      hireDate: "2026-01-01",
      endDate: null,
      contractKind: "salary" as const,
      payTerms: { amountMinor: 150_000, currency: "YER", period: "monthly" as const, effectiveOn: "2026-01-01" },
      currentPay: {
        asOf: "2026-12-01",
        source: "staff_profile" as const,
        terms: { kind: "salary" as const, salaryMinor: 150_000, currency: "YER" as const, salaryPeriod: "monthly" as const },
        effectiveOn: "2026-01-01",
        contract: null,
        profilePayLocked: false,
        blockers: [],
        commissionPolicyPercent: null,
      },
      userId: null,
      phone: "770000111",
      note: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };

    const stripped = projectStaffViewForMoney(sample, false);
    expect(stripped).not.toHaveProperty("payTerms");
    expect(stripped).not.toHaveProperty("currentPay");
    expect(stripped).not.toHaveProperty("contractKind");
    expect(JSON.stringify(stripped)).not.toContain("150000");

    const kept = projectStaffViewForMoney(sample, true);
    expect(kept).toHaveProperty("payTerms");
    expect(kept).toHaveProperty("currentPay");
    expect(kept).toHaveProperty("contractKind", "salary");
  });

  it("projects out salary, commissionRatePercent and allowances from HrContractView when hr.payroll.manage is absent", () => {
    const sampleContract = {
      id: 11,
      staffId: 7,
      staffName: "SYN د. تجريبي",
      contractNumber: "CTR-202601-0011",
      templateKind: "doctor_hybrid" as const,
      title: "SYN عقد طبيب",
      status: "approved" as const,
      startDate: "2026-01-01",
      endDate: null,
      probationEndDate: null,
      noticePeriodDays: 30,
      termsPayload: {
        workingHoursNote: "دوام صباحي",
        allowances: [{ name: "بدل مواصلات", amountMinor: 25_000, currency: "YER", period: "monthly" }],
        commissionNotes: "نسبة 35%",
      },
      compensationKind: "salary_commission" as const,
      baseSalaryMinor: 200_000,
      salaryCurrency: "YER",
      salaryPeriod: "monthly",
      commissionRatePercent: 35,
      doctorPartyId: 3,
      parentContractId: null,
      versionNumber: 1,
      addendumReason: null,
      approvedBy: "SYN-OWNER",
      approvedAt: "2026-01-01T00:00:00.000Z",
      signedAt: null,
      signedByStaff: true,
      signedByCenter: true,
      attachmentRefs: [],
      notes: null,
      createdBy: "SYN-OWNER",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };

    const stripped = projectContractViewForMoney(sampleContract as never, false);
    expect(stripped).not.toHaveProperty("baseSalaryMinor");
    expect(stripped).not.toHaveProperty("salaryCurrency");
    expect(stripped).not.toHaveProperty("salaryPeriod");
    expect(stripped).not.toHaveProperty("commissionRatePercent");
    expect(stripped).not.toHaveProperty("compensationKind");
    expect(stripped.termsPayload).toEqual({ workingHoursNote: "دوام صباحي" });
    const rawJson = JSON.stringify(stripped);
    expect(rawJson).not.toContain("200000");
    expect(rawJson).not.toContain("25000");
    expect(rawJson).not.toContain("35%");
  });

  it("classifies all HR and task methods and reserves dispatch delegation for the owner", () => {
    const map = JSON.parse(
      fs.readFileSync(new URL("../docs/security/staff-cutover/M2_ROUTE_CAPABILITY_MAP.json", import.meta.url), "utf8"),
    ) as Array<{ route: string; method: string; status: string; need: string[] }>;

    const hrTasks = map.filter((e) => e.route.startsWith("/api/hr/") || e.route.startsWith("/api/tasks"));
    expect(hrTasks).toHaveLength(56);
    const delegation = hrTasks.filter(e => e.status !== "canonical-done");
    expect(delegation).toEqual([expect.objectContaining({route: "/api/tasks/[id]/lab-dispatch", method: "PATCH", status: "owner-only"})]);
    expect(hrTasks.find(e => e.route === "/api/tasks/[id]/lab-dispatch" && e.method === "GET")?.need).toContain("tasks.use");

    const balancePost = map.find((e) => e.route === "/api/hr/leaves/balances" && e.method === "POST");
    expect(balancePost?.need).toEqual(["hr.leaves.approve"]);
  });
});

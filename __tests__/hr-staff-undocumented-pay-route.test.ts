import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createStaff: vi.fn(),
  hasLiveCapability: vi.fn(),
}));

vi.mock("@/lib/canonical-hr-workforce", () => ({
  canonicalHrStaffGet: vi.fn().mockResolvedValue(null),
  canonicalHrStaffPost: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/lib/session", () => ({
  requireSession: vi.fn().mockResolvedValue({ username: "synthetic-manager", role: "admin" }),
}));
vi.mock("@/lib/staff-access-server", () => ({ hasLiveCapability: mocks.hasLiveCapability }));
vi.mock("@/lib/hr", async () => ({
  ...(await import("@/lib/hr-shared")),
  createStaff: mocks.createStaff,
  listStaff: vi.fn(),
}));

import { POST } from "@/app/api/hr/staff/route";

const salary = { salaryAmountMinor: 1500, salaryCurrency: "YER", salaryPeriod: "monthly", salaryEffectiveOn: "2026-12-09" };
const request = (contractKind: string, pay: Record<string, unknown> = {}) =>
  new Request("http://localhost/api/hr/staff", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      fullName: "عامل خدمة اصطناعي", jobTitle: "عامل", department: "guard",
      hireDate: null, endDate: null, phone: null, note: null, contractKind, ...pay,
    }),
  });

describe("legacy staff profile creation, independent of the onboarding wizard", () => {
  beforeEach(() => {
    mocks.createStaff.mockReset().mockResolvedValue({ id: 123 });
    mocks.hasLiveCapability.mockReset().mockResolvedValue(true);
  });

  it.each(["unspecified", "commission"])("saves %s without inventing wage terms", async (kind) => {
    const response = await POST(request(kind));
    expect(response.status).toBe(201);
    expect(mocks.createStaff).toHaveBeenCalledWith(expect.objectContaining({ contractKind: kind, payTerms: null }), expect.anything());
  });

  it.each(["unspecified", "commission"])("rejects supplied wages for %s", async (kind) => {
    expect((await POST(request(kind, salary))).status).toBe(400);
    expect(mocks.createStaff).not.toHaveBeenCalled();
  });

  it.each(["salary", "salary_commission"])("still requires the full wage terms for %s", async (kind) => {
    expect((await POST(request(kind))).status).toBe(400);
    expect((await POST(request(kind, salary))).status).toBe(201);
    expect(mocks.createStaff).toHaveBeenCalledTimes(1);
  });

  it("does not grant staff creation to a session without its existing capability", async () => {
    mocks.hasLiveCapability.mockResolvedValue(false);
    expect((await POST(request("unspecified"))).status).toBe(403);
    expect(mocks.createStaff).not.toHaveBeenCalled();
  });
});

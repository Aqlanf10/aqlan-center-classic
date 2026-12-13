import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isPartyKind, PARTY_KIND_LABEL } from "../lib/expenses";
import { HR_PERSON_IDENTITY_AND_LIFECYCLE_SQL } from "../lib/hr-person-identity-lifecycle-schema";
import {
  computeOnboardingIntentDigest,
  HrOnboardingError,
  parseOnboardingInput,
} from "../lib/hr-unified-onboarding";
import { HTTP_PERMISSIONS } from "../lib/http-permissions";
import {
  PARTY_BALANCE_VIEW,
  partyBalanceIdentities,
  readPartyNativeBalances,
} from "../lib/party-native-balances";

describe("Stage 3 unified HR/Settings/Finance schema & contracts (unit)", () => {
  it("keeps migration 0107 byte-identical to runtime constant and embeds reviewed hr-person-identity.sql verbatim", () => {
    const migrationSql = readFileSync(
      "migrations/0107_hr_person_identity_and_lifecycle.sql",
      "utf8",
    );
    const proposalSql = readFileSync("docs/proposals/hr-person-identity.sql", "utf8").trim();
    expect(migrationSql).toBe(HR_PERSON_IDENTITY_AND_LIFECYCLE_SQL);
    expect(migrationSql).toContain(proposalSql);
    expect(createHash("sha256").update(migrationSql).digest("hex")).toBe(
      "b57c0d8652e93f920dd6de2d8664383e4287f06db6d43983cdd4e6a08faeb70a",
    );
  });

  it("registers all 4 Stage 3 endpoints in ROUTE_PERMISSIONS and M2_ROUTE_CAPABILITY_MAP.json", () => {
    for (const route of [
      "/api/hr/onboarding",
      "/api/hr/identity-reconcile",
      "/api/hr/staff/[id]/lifecycle",
      "/api/users/[id]/suspension",
    ]) {
      expect(HTTP_PERMISSIONS[route], route).toBeDefined();
    }
    const m2 = JSON.parse(
      readFileSync("docs/security/staff-cutover/M2_ROUTE_CAPABILITY_MAP.json", "utf8"),
    ) as Array<{ route: string; method: string }>;
    expect(m2.some((r) => r.route === "/api/hr/onboarding" && r.method === "GET")).toBe(true);
    expect(m2.some((r) => r.route === "/api/hr/onboarding" && r.method === "POST")).toBe(true);
    expect(m2.some((r) => r.route === "/api/hr/identity-reconcile" && r.method === "POST")).toBe(true);
    expect(m2.some((r) => r.route === "/api/hr/staff/[id]/lifecycle" && r.method === "GET")).toBe(true);
    expect(m2.some((r) => r.route === "/api/hr/staff/[id]/lifecycle" && r.method === "POST")).toBe(true);
    expect(m2.some((r) => r.route === "/api/users/[id]/suspension" && r.method === "POST")).toBe(true);
  });

  it("supports employee party kind in catalog identity checks without distorting lab/supplier native balance coverage", () => {
    expect(isPartyKind("employee")).toBe(true);
    expect(PARTY_KIND_LABEL.employee).toBe("موظف");

    const catalog = [
      { id: 1, name: "مختبر الدقة الاصطناعي", kind: "lab" as const },
      { id: 2, name: "مورّد المستلزمات الاصطناعي", kind: "supplier" as const },
      { id: 3, name: "د. سامر الاختباري", kind: "doctor" as const },
      { id: 4, name: "موظف استقبال اصطناعي", kind: "employee" as const },
    ];
    const ids = partyBalanceIdentities(catalog);
    expect(ids.size).toBe(4);

    const observedAt = new Date().toISOString();
    const balances = readPartyNativeBalances(
      {
        view: PARTY_BALANCE_VIEW,
        observedAt,
        partyIdentities: [
          { id: 1, name: "مختبر الدقة الاصطناعي", kind: "lab" },
          { id: 2, name: "مورّد المستلزمات الاصطناعي", kind: "supplier" },
        ],
        balancesByCurrency: [
          {
            partyId: 1,
            name: "مختبر الدقة الاصطناعي",
            kind: "lab",
            currency: "YER",
            dueMinor: 45000,
          },
        ],
      },
      catalog,
    );
    expect(balances.get(1)).toEqual([{ currency: "YER", dueMinor: 45000 }]);
    expect(balances.get(2)).toEqual([]);
    expect(balances.has(3)).toBe(false);
    expect(balances.has(4)).toBe(false);
  });

  it("produces deterministic onboarding intent digests and ignores secret password differences while detecting payload drift", () => {
    const basePayload = {
      personKind: "doctor",
      staff: {
        mode: "create_new",
        fullName: "د. رامي فؤاد الاختباري",
        jobTitle: "طبيب تقويم",
        department: "doctors",
        contractKind: "commission",
      },
      account: {
        mode: "create_new",
        username: "dr.rami.syn",
        password: "SyntheticPassword#2026",
        role: "doctor",
        specialty: "تقويم الأسنان",
      },
      party: {
        mode: "create_new",
        kind: "doctor",
        commissionPercent: 40,
        commissionBasis: "collected_cash",
        confirmNewParty: true,
      },
      reason: "تسجيل طبيب تقويم اصطناعي جديد",
    };

    const parsedA = parseOnboardingInput(basePayload);
    const parsedB = parseOnboardingInput({
      ...basePayload,
      party: { ...basePayload.party, commissionPercent: 35 },
    });

    expect(computeOnboardingIntentDigest(parsedA)).toBe(
      computeOnboardingIntentDigest(parseOnboardingInput(basePayload)),
    );
    expect(computeOnboardingIntentDigest(parsedA)).not.toBe(
      computeOnboardingIntentDigest(parsedB),
    );

    expect(() =>
      parseOnboardingInput({
        ...basePayload,
        staff: { ...basePayload.staff, fullName: "أ" },
      }),
    ).toThrow(HrOnboardingError);
  });
});

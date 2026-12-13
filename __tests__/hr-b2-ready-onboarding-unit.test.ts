import { describe, expect, it } from "vitest";
import { createSessionToken, signDurableSessionClaims } from "../lib/auth";
import {
  computeOnboardingIntentDigest,
  HrOnboardingError,
  parseOnboardingInput,
} from "../lib/hr-unified-onboarding";
import { STAFF_AUTHORIZATION_POLICY_VERSION } from "../lib/staff-capability-catalogue";
import {
  readVerifiedDurableSession,
  revalidateVerifiedDurableSession,
} from "../lib/staff-durable-session";

describe("B2 ready-state onboarding unit guards & dual v2/v3 durable claims", () => {
  it("accepts both strict v2 (registryRevision) and strict v3 (boundRegistryRevision) durable claims while rejecting mixed or extra keys", () => {
    process.env.SESSION_SECRET = "synthetic-b2-unit-session-secret-0123456789";
    const base = {
      policyVersion: STAFF_AUTHORIZATION_POLICY_VERSION,
      realmId: "11111111-1111-4111-8111-111111111111",
      subjectId: "22222222-2222-4222-8222-222222222222",
      generationId: "33333333-3333-4333-8333-333333333333",
      controlEpoch: "2",
      accountEpoch: "1",
      permissionRevision: 1,
      credentialVersion: "a".repeat(43),
      provider: null,
    };

    const v2Token = signDurableSessionClaims({
      userId: 10,
      username: "syn-v2-user",
      expiresAt: Date.now() + 60_000,
      durableIdentity: { ...base, schemaVersion: 2, registryRevision: "4" },
    });
    const v2Handle = readVerifiedDurableSession(v2Token);
    expect(v2Handle).not.toBeNull();
    const v2Parsed = revalidateVerifiedDurableSession(v2Handle!);
    expect(v2Parsed?.durableIdentity).toMatchObject({
      schemaVersion: 2,
      registryRevision: "4",
    });

    const v3Token = signDurableSessionClaims({
      userId: 11,
      username: "syn-v3-user",
      expiresAt: Date.now() + 60_000,
      durableIdentity: { ...base, schemaVersion: 3, boundRegistryRevision: "7" },
    });
    const v3Handle = readVerifiedDurableSession(v3Token);
    expect(v3Handle).not.toBeNull();
    const v3Parsed = revalidateVerifiedDurableSession(v3Handle!);
    expect(v3Parsed?.durableIdentity).toMatchObject({
      schemaVersion: 3,
      boundRegistryRevision: "7",
    });

    // Reject v3 with v2 key or v2 with v3 key or mixed keys
    expect(() =>
      signDurableSessionClaims({
        userId: 11,
        username: "syn-mixed",
        expiresAt: Date.now() + 60_000,
        durableIdentity: { ...base, schemaVersion: 3, registryRevision: "7" },
      }),
    ).toThrow("DURABLE_SESSION_SHAPE_INVALID");

    expect(() =>
      signDurableSessionClaims({
        userId: 11,
        username: "syn-mixed-2",
        expiresAt: Date.now() + 60_000,
        durableIdentity: { ...base, schemaVersion: 2, boundRegistryRevision: "7" },
      }),
    ).toThrow("DURABLE_SESSION_SHAPE_INVALID");

    expect(() =>
      signDurableSessionClaims({
        userId: 11,
        username: "syn-both",
        expiresAt: Date.now() + 60_000,
        durableIdentity: {
          ...base,
          schemaVersion: 3,
          registryRevision: "7",
          boundRegistryRevision: "7",
        },
      }),
    ).toThrow("DURABLE_SESSION_SHAPE_INVALID");

    // Legacy tokens still reject durableIdentity markers
    expect(() =>
      createSessionToken({
        userId: 11,
        username: "syn-legacy",
        role: "reception",
        expiresAt: Date.now() + 60_000,
        durableIdentity: { ...base, schemaVersion: 3, boundRegistryRevision: "7" },
      } as never),
    ).toThrow("CANONICAL_SESSION_ISSUANCE_UNSUPPORTED");
  });

  it.each([
    ["top-level grants", { grants: { "staff.permissions.edit": true } }],
    ["top-level permissions", { permissions: { schemaVersion: 2 } }],
    ["top-level patientScope", { patientScope: "all" }],
    ["top-level appointmentScope", { appointmentScope: "all" }],
    ["top-level isOwner", { isOwner: true }],
    ["account grants", { account: { mode: "create_new", username: "emp.syn", password: "Password#123", role: "reception", grants: { "staff.view": true } } }],
    ["account permissions", { account: { mode: "create_new", username: "emp.syn", password: "Password#123", role: "reception", permissions: "{}" } }],
    ["account confirmation", { account: { mode: "create_new", username: "emp.syn", password: "Password#123", role: "reception", confirmation: "owner" } }],
    ["account authorizationMode", { account: { mode: "create_new", username: "emp.syn", password: "Password#123", role: "reception", authorizationMode: "legacy" } }],
    ["account isOwner", { account: { mode: "create_new", username: "emp.syn", password: "Password#123", role: "reception", isOwner: true } }],
  ])("rejects privilege-escalation payload key (%s) with 403", (_label, extra) => {
    const base = {
      personKind: "staff",
      staff: {
        mode: "create_new",
        fullName: "موظف اختباري اصطناعي",
        jobTitle: "موظف استقبال",
        department: "secretariat",
        contractKind: "salary",
        salaryAmountMinor: 150000,
        salaryCurrency: "YER",
        salaryPeriod: "monthly",
        salaryEffectiveOn: "2026-12-01",
      },
      account: {
        mode: "create_new",
        username: "emp.syn",
        password: "Password#123",
        role: "reception",
      },
      party: { mode: "none" },
    };

    let thrown: unknown = null;
    try {
      parseOnboardingInput({ ...base, ...extra });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(HrOnboardingError);
    expect(thrown).toMatchObject({
      code: "privilege_escalation_forbidden",
      status: 403,
    });
  });

  it("never embeds raw password or password hashes in onboarding intent digest", () => {
    const p1 = parseOnboardingInput({
      personKind: "staff",
      staff: { mode: "create_new", fullName: "سارة الاختبارية", department: "secretariat" },
      account: { mode: "create_new", username: "sara.syn", password: "SuperSecretPassword#1", role: "reception" },
      party: { mode: "none" },
    });
    const p2 = parseOnboardingInput({
      personKind: "staff",
      staff: { mode: "create_new", fullName: "سارة الاختبارية", department: "secretariat" },
      account: { mode: "create_new", username: "sara.syn", password: "AnotherSecretPassword#2", role: "reception" },
      party: { mode: "none" },
    });
    expect(computeOnboardingIntentDigest(p1)).toBe(computeOnboardingIntentDigest(p2));
  });
});

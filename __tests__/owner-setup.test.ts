import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_OWNER_SETUP_TTL_MINUTES,
  MAX_OWNER_SETUP_TTL_MINUTES,
  hashOwnerSetupToken,
  normalizeOperatorProvenance,
  resolveOwnerSetupEnvironment,
} from "../lib/owner-setup";
import { AQLAN_CENTER_MINI_RAILWAY_PROJECT_ID } from "../lib/database-scope";
import { canonicalPageAllowed, canonicalPageFor } from "../lib/canonical-navigation";

const navMock = vi.hoisted(() => ({ pathname: "/settings" }));
const sessionMock = vi.hoisted(() => ({
  session: null as null | {
    username: string;
    role: string;
    displayName?: string;
    canonical?: boolean;
    isOwner?: boolean;
  },
}));

vi.mock("next/navigation", () => ({
  usePathname: () => navMock.pathname,
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

vi.mock("../components/SettingsProvider", () => ({
  useClinicName: () => "عيادة الاختبار الاصطناعي",
  useSetting: () => "",
}));

vi.mock("../components/SessionProvider", () => ({
  useSession: () => sessionMock.session,
  useSessionActions: () => ({
    session: sessionMock.session,
    setSession: vi.fn(),
    switchRole: null,
    logout: vi.fn(async () => {}),
    ready: true,
  }),
}));

import PatientNumberingPage from "../app/settings/patient-numbering/page";
import { AppShell } from "../components/AppShell";

afterEach(() => {
  sessionMock.session = null;
  navMock.pathname = "/settings";
});

describe("Owner account setup invariants & UI separation", () => {
  it("normalizes and requires positive operator provenance", () => {
    expect(normalizeOperatorProvenance("aqlan-ops")).toBe("operator:aqlan-ops");
    expect(normalizeOperatorProvenance("operator:release-01")).toBe("operator:release-01");
    expect(normalizeOperatorProvenance("owner-proof:ceremony-1")).toBe("owner-proof:ceremony-1");
    expect(normalizeOperatorProvenance("verified:ops-2")).toBe("verified:ops-2");

    for (const invalid of ["", "   ", "bootstrap:earliest_admin", "unknown:x", "admin:self", "operator:has space"]) {
      expect(normalizeOperatorProvenance(invalid)).toBeNull();
    }
    expect(DEFAULT_OWNER_SETUP_TTL_MINUTES).toBe(15);
    expect(MAX_OWNER_SETUP_TTL_MINUTES).toBe(60);
    expect(hashOwnerSetupToken("own_sample_1234567890")).toMatch(/^[0-9a-f]{64}$/);
  });

  it("derives deterministic environment fingerprints and blocks Mini project", async () => {
    const mockClient = {
      query: async () => ({ rows: [{ db_name: "aqlan_center_staging_v2" }] }) as never,
    };

    const envA = await resolveOwnerSetupEnvironment(mockClient, {
      NODE_ENV: "production",
      DATABASE_ENVIRONMENT: "staging",
      RAILWAY_PROJECT_ID: "69ad4134-ac96-4c4d-9cb1-17cfef5bb012",
      AQLAN_TRIAL_RAILWAY_PROJECT_ID: "69ad4134-ac96-4c4d-9cb1-17cfef5bb012",
      AQLAN_TRIAL_DATABASE_NAME: "aqlan_center_staging_v2",
      APP_ORIGIN: "https://web-production-d8b67.up.railway.app/",
    });
    const envASame = await resolveOwnerSetupEnvironment(mockClient, {
      NODE_ENV: "production",
      DATABASE_ENVIRONMENT: "staging",
      RAILWAY_PROJECT_ID: "69ad4134-ac96-4c4d-9cb1-17cfef5bb012",
      AQLAN_TRIAL_RAILWAY_PROJECT_ID: "69ad4134-ac96-4c4d-9cb1-17cfef5bb012",
      AQLAN_TRIAL_DATABASE_NAME: "aqlan_center_staging_v2",
      APP_ORIGIN: "https://web-production-d8b67.up.railway.app",
    });
    expect(envA.fingerprint).toBe(envASame.fingerprint);
    expect(envA.label).toContain("db=aqlan_center_staging_v2");

    const envOther = await resolveOwnerSetupEnvironment(mockClient, {
      NODE_ENV: "production",
      DATABASE_ENVIRONMENT: "production",
      RAILWAY_PROJECT_ID: "69ad4134-ac96-4c4d-9cb1-17cfef5bb012",
      AQLAN_TRIAL_RAILWAY_PROJECT_ID: "69ad4134-ac96-4c4d-9cb1-17cfef5bb012",
      AQLAN_TRIAL_DATABASE_NAME: "aqlan_center_staging_v2",
      APP_ORIGIN: "https://web-production-d8b67.up.railway.app",
    });
    expect(envOther.fingerprint).not.toBe(envA.fingerprint);

    await expect(
      resolveOwnerSetupEnvironment(mockClient, {
        RAILWAY_PROJECT_ID: AQLAN_CENTER_MINI_RAILWAY_PROJECT_ID,
      }),
    ).rejects.toThrow();
  });

  it("keeps PatientNumberingPage denied for unbound admin and admitted for bound owner", () => {
    sessionMock.session = { username: "syn-admin", role: "admin", isOwner: false };
    expect(renderToStaticMarkup(React.createElement(PatientNumberingPage))).toContain("لا توجد صلاحية لإعداد ترقيم الملفات.");

    sessionMock.session = { username: "syn-owner", role: "admin", isOwner: true };
    const html = renderToStaticMarkup(React.createElement(PatientNumberingPage));
    expect(html).toContain("ترقيم ملفات المرضى والأرشفة");
    expect(html).not.toContain("لا توجد صلاحية");
  });

  it("displays 'المالك' badge distinctly for verified owner and keeps 'مدير' for regular admin", () => {
    sessionMock.session = { username: "syn-admin", displayName: "المدير التجريبي", role: "admin", isOwner: false };
    const adminHtml = renderToStaticMarkup(
      React.createElement(AppShell, { clinicTimeZone: "Asia/Aden", children: React.createElement("div", null, "ok") }),
    );
    expect(adminHtml).toContain("مدير");
    expect(adminHtml).not.toContain("owner-role-badge");

    sessionMock.session = { username: "syn-owner", displayName: "المالك التجريبي", role: "admin", isOwner: true };
    const ownerHtml = renderToStaticMarkup(
      React.createElement(AppShell, { clinicTimeZone: "Asia/Aden", children: React.createElement("div", null, "ok") }),
    );
    expect(ownerHtml).toContain('data-testid="owner-role-badge"');
    expect(ownerHtml).toContain("المالك");
  });

  it("keeps /settings/patient-numbering ownerOnly in canonical navigation", () => {
    const page = canonicalPageFor("/settings/patient-numbering");
    expect(page).not.toBeNull();
    expect(page?.ownerOnly).toBe(true);
    expect(canonicalPageAllowed(page!, ["settings.operational.edit", "settings.view"], false)).toBe(false);
    expect(canonicalPageAllowed(page!, [], true)).toBe(true);
  });
});

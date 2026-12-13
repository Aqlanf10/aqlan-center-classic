import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({
  select: vi.fn(), admit: vi.fn(), legacy: vi.fn(), can: vi.fn(),
}));
vi.mock("@/lib/staff-session-admission", () => ({
  selectRequestStaffEnvelope: auth.select,
  admitCanonicalStaffSession: auth.admit,
}));
vi.mock("@/lib/session", () => ({ requireSession: auth.legacy }));
vi.mock("@/lib/staff-access-server", () => ({ hasLiveCapability: auth.can }));
vi.mock("@/components/FinanceNavigation", () => ({ FinanceNavigation: () => null }));
vi.mock("@/components/finance/InsuranceSettingsWorkspace", () => ({
  InsuranceSettingsWorkspace: ({ isAdmin }: { isAdmin: boolean }) =>
    <div data-testid="insurance-settings-workspace">{isAdmin ? "manage" : "read"}</div>,
}));
import InsuranceSettingsPage from "../app/finance/insurance/settings/page";

const markup = async () => renderToStaticMarkup(await InsuranceSettingsPage());
const workspace = 'data-testid="insurance-settings-workspace"';
beforeEach(() => vi.resetAllMocks());

describe("insurance configuration page admission", () => {
  it("does not mount settings without the canonical management grant", async () => {
    auth.select.mockResolvedValue({ kind: "canonical", handle: {} });
    auth.admit.mockResolvedValue({ isOwner: false, capabilities: ["reports.financial.view"] });
    expect(await markup()).not.toContain(workspace);
    expect(auth.legacy).not.toHaveBeenCalled();
  });

  it("mounts settings for a canonical manager without adding unrelated finance links", async () => {
    auth.select.mockResolvedValue({ kind: "canonical", handle: {} });
    auth.admit.mockResolvedValue({ isOwner: false, capabilities: ["finance.parties.manage"] });
    const page = await markup();
    expect(page).toContain(workspace);
    expect(page).not.toContain('href="/finance"');
    expect(page).not.toContain('href="/finance/insurance"');
  });

  it("uses the current per-account grant for legacy sessions, not the role label", async () => {
    const session = { username: "synthetic" };
    auth.select.mockResolvedValue({ kind: "legacy" });
    auth.legacy.mockResolvedValue(session);
    auth.can.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    expect(await markup()).not.toContain(workspace);
    expect(await markup()).toContain(workspace);
    expect(auth.can).toHaveBeenCalledWith(session, "settings.finance.edit");
  });

  it("does not fall back when canonical authorization is unavailable", async () => {
    auth.select.mockResolvedValue({ kind: "canonical", handle: {} });
    auth.admit.mockRejectedValue(new Error("synthetic authorization unavailable"));
    expect(await markup()).not.toContain(workspace);
    expect(auth.legacy).not.toHaveBeenCalled();
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";

const stubs = vi.hoisted(() => ({
  session: vi.fn(), binding: vi.fn(), config: vi.fn(), start: vi.fn(),
  query: vi.fn(), password: vi.fn(), approve: vi.fn(), revert: vi.fn(),
  status: vi.fn(), send: vi.fn(), apply: vi.fn(), cancel: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ getPool: () => ({ query: stubs.query }) }));
vi.mock("@/lib/auth", () => ({ verifyPassword: stubs.password }));
vi.mock("@/lib/backupReadOnly", () => ({ requireBackupAdminReadOnly: stubs.session }));
vi.mock("@/lib/patient-numbering-authority", () => ({ verifySovereignOwnerOnClient: stubs.binding }));
vi.mock("@/lib/restore/device-policy", () => ({ deviceRestoreConfig: stubs.config, DEVICE_RESTORE_CHUNK_BYTES: 1024 * 1024 }));
vi.mock("@/lib/restore/device", () => ({
  DeviceRestoreError: class extends Error { constructor(readonly status: number, message: string) { super(message); } },
  deviceRestoreStatus: stubs.status, startDeviceRestore: stubs.start, sendDeviceRestoreChunk: stubs.send,
  approveDeviceSelection: stubs.approve, revertDeviceSelection: stubs.revert,
  runDeviceRestore: stubs.apply, cancelDeviceRestoreUpload: stubs.cancel,
}));
import { GET, POST } from "../app/api/settings/backup/device-restore/route";

const endpoint = "https://trial.example/api/settings/backup/device-restore";
function post(action: string, body: Record<string, unknown>, site = "same-origin") {
  return POST(new Request(endpoint, {
    method: "POST", headers: { "content-type": "application/json", "sec-fetch-site": site, origin: "https://trial.example", "x-aqlan-restore-action": action },
    body: JSON.stringify(body),
  }));
}
afterEach(() => vi.resetAllMocks());

describe("device restoration route", () => {
  it("checks owner password again for each independent switch decision", async () => {
    stubs.session.mockResolvedValue({ ok: true, session: { userId: 22, role: "admin" } });
    stubs.binding.mockResolvedValue(true);
    stubs.config.mockReturnValue({ portable: true });
    stubs.query.mockResolvedValue({ rows: [{ id: 22, password_hash: "fixture" }] });
    stubs.approve.mockImplementation(async (_cfg, _actor, _id, check) => { await check(); return { approved: true }; });
    stubs.revert.mockImplementation(async (_actor, _id, check) => { await check(); return { rollbackPending: true }; });
    const approval = { id: "fixture", confirm: "activate-verified", password: "test" };
    const rollback = { ...approval, confirm: "restore-original" };
    expect((await post("activate", rollback)).status).toBe(400);
    expect(stubs.approve).not.toHaveBeenCalled();
    stubs.password.mockResolvedValue(false);
    expect((await post("activate", approval)).status).toBe(403);
    stubs.password.mockResolvedValue(true);
    expect(await (await post("activate", approval)).json()).toEqual({ approved: true });
    expect((await post("revert", approval)).status).toBe(400);
    expect(await (await post("revert", rollback)).json()).toEqual({ rollbackPending: true });
    stubs.binding.mockResolvedValue(false);
    expect((await post("revert", rollback)).status).toBe(403);
    expect(stubs.password).toHaveBeenCalledTimes(3);
  });
  it("blocks unauthenticated requests and ordinary administrators before reading any upload", async () => {
    stubs.session.mockResolvedValue({ ok: false, reason: "no-session" });
    expect((await GET()).status).toBe(401);
    stubs.session.mockResolvedValue({ ok: true, session: { userId: 22, role: "admin" } });
    stubs.binding.mockResolvedValue(false);
    expect((await post("start", { bytes: 850 })).status).toBe(403);
    expect(stubs.config).not.toHaveBeenCalled();
    expect(stubs.start).not.toHaveBeenCalled();
  });

  it("fails closed for unexpected origin metadata and missing private target", async () => {
    expect((await post("start", { bytes: 850 }, "cross-site")).status).toBe(403);
    expect(stubs.session).not.toHaveBeenCalled();
    stubs.session.mockResolvedValue({ ok: true, session: { userId: 22, role: "admin" } });
    stubs.binding.mockResolvedValue(true);
    stubs.config.mockReturnValue(null);
    expect(await (await GET()).json()).toEqual({ available: false });
    expect((await post("start", { bytes: 850 })).status).toBe(503);
    expect(stubs.start).not.toHaveBeenCalled();
  });

  it("requires explicit isolated-restore confirmation and never accepts a client target", async () => {
    stubs.session.mockResolvedValue({ ok: true, session: { userId: 22, role: "admin" } });
    stubs.binding.mockResolvedValue(true);
    const config = { bytes: 850 };
    stubs.config.mockReturnValue(config);
    stubs.apply.mockResolvedValue({ phase: "complete", documentsVerified: 1 });
    expect((await post("apply", { id: "synthetic" })).status).toBe(400);
    expect(stubs.apply).not.toHaveBeenCalled();
    const response = await post("apply", { id: "synthetic", confirm: "isolated-restore", target: "ignored" });
    expect(await response.json()).toEqual({ phase: "complete", documentsVerified: 1 });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(stubs.apply).toHaveBeenCalledWith(config, 22, "synthetic", expect.any(Function));
  });
});

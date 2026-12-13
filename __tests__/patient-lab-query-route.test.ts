import { beforeEach, describe, expect, it, vi } from "vitest";

const boundary = vi.hoisted(() => ({
  client: { query: vi.fn() }, resolveLiveStaffAccess: vi.fn(), requireSession: vi.fn(), findLegacyUserByUsernameReadOnlySnapshot: vi.fn(), listLabOrders: vi.fn(),
  listLabNames: vi.fn(), listLabServices: vi.fn(), labCounts: vi.fn(),
}));
vi.mock("@/lib/session", () => ({ requireSession: boundary.requireSession }));
vi.mock("@/lib/staff-access-server", () => ({ resolveLiveStaffAccess: boundary.resolveLiveStaffAccess }));
vi.mock("@/lib/db", () => ({
  withLabReadSnapshot: (read: (client: typeof boundary.client) => unknown) => read(boundary.client),
  listLabOrdersWith: boundary.listLabOrders, labCountsWith: boundary.labCounts,
  listLabServicesWith: boundary.listLabServices, listLabNamesWith: boundary.listLabNames,
  ...boundary, createLabOrder: vi.fn(), getSettings: vi.fn(), listParties: vi.fn(), recordAudit: vi.fn(),
}));
import { GET } from "../app/api/lab/route";

const orders = [
  { id: 12, patientId: 101, status: "delivered", costMinor: 6789, costCurrency: "USD", baseAmountMinor: 36058, exchangeRate: 531.125 },
  { id: 11, patientId: 101, status: "cancelled", costMinor: 4500, costCurrency: "SAR", baseAmountMinor: 6356, exchangeRate: 141.25 },
  { id: 10, patientId: 101, status: "sent", costMinor: 1200, costCurrency: "YER", baseAmountMinor: 1200, exchangeRate: 1 },
];
const clinicalOrders = orders.map(({ id, patientId, status }) => ({ id, patientId, status, costMinor: null, costCurrency: null }));
const request = (query = "") => new Request(`http://test.invalid/api/lab${query}`);

beforeEach(() => {
  vi.resetAllMocks();
  boundary.resolveLiveStaffAccess.mockImplementation(async (session: {role: string}) => ({
    patientScope: "all", clinicianPartyId: null, overrides: {},
    effective: { "lab.orders.view": true, "lab.pricing.view": session.role !== "reception" },
  }));
  boundary.requireSession.mockResolvedValue({ username: "synthetic-reader", role: "admin" });
  boundary.listLabOrders.mockResolvedValue(orders);
  boundary.listLabNames.mockResolvedValue([{ labName: "Synthetic lab", labPhone: null }]);
  boundary.listLabServices.mockResolvedValue([{ id: 701, name: "Synthetic service" }]);
  boundary.labCounts.mockResolvedValue({ outstanding: 3 });
});

describe("patient lab GET canonical query boundary", () => {
  it.each(["101", "0101", "101.0", "1.01e2", " 101 "])(
    "passes the existing numeric patient filter %s to the canonical query", async (value) => {
      const response = await GET(request(`?patientId=${encodeURIComponent(value)}`));
      expect(response.status).toBe(200);
      expect(boundary.listLabOrders).toHaveBeenCalledExactlyOnceWith(boundary.client, { patientId: 101 }, null);
      expect(await response.json()).toEqual({ orders, labs: [{ labName: "Synthetic lab", labPhone: null }] });
      expect(boundary.listLabServices).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, "", "0", "-0", " ", "no-patient", "NaN", "Infinity", "101.5"])(
    "preserves global-list fallback for %s", async (value) => {
      const response = await GET(request(value === undefined ? "" : `?patientId=${encodeURIComponent(value)}`));
      expect(response.status).toBe(200);
      expect(boundary.listLabOrders).toHaveBeenCalledExactlyOnceWith(boundary.client, undefined, null);
      expect((await response.json()).orders).toEqual(orders);
    },
  );

  it.each([-1, -2_147_483_648, 2_147_483_647])("keeps integer filtering for %s", async (patientId) => {
    boundary.listLabOrders.mockResolvedValue([]);
    const response = await GET(request(`?patientId=${patientId}`));
    expect(response.status).toBe(200);
    expect(boundary.listLabOrders).toHaveBeenCalledExactlyOnceWith(boundary.client, { patientId }, null);
    expect((await response.json()).orders).toEqual([]);
  });

  it.each(["2147483648", "-2147483649", "9007199254740992", "1e100"])(
    "preserves empty integer-filter results without PostgreSQL overflow for %s", async (value) => {
      const response = await GET(request(`?patientId=${value}&services=1`));
      expect(response.status).toBe(200);
      expect(boundary.listLabOrders).not.toHaveBeenCalled();
      expect(await response.json()).toEqual({ orders: [], labs: [{ labName: "Synthetic lab", labPhone: null }], labServices: [{ id: 701, name: "Synthetic service" }] });
    },
  );

  it("retains the optional services envelope", async () => {
    const response = await GET(request("?patientId=101&services=1"));
    expect(await response.json()).toEqual({ orders, labs: [{ labName: "Synthetic lab", labPhone: null }], labServices: [{ id: 701, name: "Synthetic service" }] });
    expect(boundary.listLabServices).toHaveBeenCalledOnce();
  });

  it.each(["?summary=1&patientId=101", "?summary=1&patientId=2147483648&services=1"])(
    "keeps summary precedence and global counts for %s", async (query) => {
      const response = await GET(request(query));
      expect(await response.json()).toEqual({ outstanding: 3 });
      expect(boundary.labCounts).toHaveBeenCalledOnce();
      expect(boundary.listLabOrders).not.toHaveBeenCalled();
      expect(boundary.listLabNames).not.toHaveBeenCalled();
      expect(boundary.listLabServices).not.toHaveBeenCalled();
    },
  );

  it("preserves the admin currency/cost projection and masks reception lab costs without lab.pricing.view", async () => {
    boundary.requireSession.mockResolvedValue({ username: "synthetic-reader", role: "admin" });
    const adminRes = await GET(request("?patientId=101"));
    expect((await adminRes.json()).orders).toEqual(orders);
    expect(boundary.findLegacyUserByUsernameReadOnlySnapshot).not.toHaveBeenCalled();

    boundary.requireSession.mockResolvedValue({ username: "synthetic-reader", role: "reception" });
    const recRes = await GET(request("?patientId=101"));
    expect((await recRes.json()).orders).toEqual(clinicalOrders);
    expect(boundary.findLegacyUserByUsernameReadOnlySnapshot).not.toHaveBeenCalled();
  });

  it.each([false, true])("preserves doctor cost visibility = %s", async (canViewCostPrices) => {
    boundary.requireSession.mockResolvedValue({ username: "synthetic-doctor", role: "doctor" });
    boundary.findLegacyUserByUsernameReadOnlySnapshot.mockResolvedValue({ permissions: { canViewCostPrices } });
    const response = await GET(request("?patientId=101"));
    expect(response.status).toBe(200);
    expect(boundary.findLegacyUserByUsernameReadOnlySnapshot).toHaveBeenCalledExactlyOnceWith("synthetic-doctor", boundary.client);
    expect(boundary.listLabOrders).toHaveBeenCalledExactlyOnceWith(boundary.client, { patientId: 101 }, null);
    expect((await response.json()).orders).toEqual(canViewCostPrices
      ? orders : clinicalOrders);
    expect(orders.map((order) => order.costCurrency)).toEqual(["USD", "SAR", "YER"]);
  });

  it("refuses the whole read when the doctor permission lookup fails", async () => {
    boundary.requireSession.mockResolvedValue({ username: "synthetic-doctor", role: "doctor" });
    boundary.findLegacyUserByUsernameReadOnlySnapshot.mockRejectedValue(new Error("Synthetic lookup failure"));
    const response = await GET(request("?patientId=101"));
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ message: "تعذّر تحميل أعمال المختبر." });
    expect(boundary.listLabOrders).not.toHaveBeenCalled();
    expect(boundary.listLabNames).not.toHaveBeenCalled();
  });

  it.each([null, { patientScope: "none" }, { patientScope: "own", clinicianPartyId: null }])("refuses clinical data when live scope is unverified: %j", async access => {
    boundary.resolveLiveStaffAccess.mockResolvedValue(access && { ...access, effective: { "lab.orders.view": true } });
    expect((await GET(request())).status).toBe(403);
    expect((await GET(request("?summary=1"))).status).toBe(403);
    expect(boundary.listLabOrders).not.toHaveBeenCalled();
    expect(boundary.labCounts).not.toHaveBeenCalled();
    expect(boundary.listLabNames).not.toHaveBeenCalled();
    expect(boundary.listLabServices).not.toHaveBeenCalled();
  });

  it("passes the same clinician scope to every directory, order and aggregate read", async () => {
    boundary.resolveLiveStaffAccess.mockResolvedValue({ patientScope: "own", clinicianPartyId: 17, overrides: {}, effective: {"lab.orders.view": true} });
    expect((await GET(request("?patientId=101&services=1"))).status).toBe(200);
    expect(boundary.listLabOrders).toHaveBeenCalledExactlyOnceWith(boundary.client, {patientId:101}, 17);
    expect(boundary.listLabNames).toHaveBeenCalledExactlyOnceWith(boundary.client, 17);
    expect(boundary.listLabServices).toHaveBeenCalledExactlyOnceWith(boundary.client, false, 17);
    expect((await GET(request("?summary=1"))).status).toBe(200);
    expect(boundary.labCounts).toHaveBeenCalledExactlyOnceWith(boundary.client, undefined, 17);
  });

  it("retains unauthenticated admission without reads", async () => {
    boundary.requireSession.mockResolvedValue(null);
    expect((await GET(request("?patientId=101"))).status).toBe(401);
    expect(boundary.listLabOrders).not.toHaveBeenCalled();
    expect(boundary.listLabNames).not.toHaveBeenCalled();
  });

  it.each(["listLabOrders", "listLabNames", "listLabServices"] as const)(
    "retains the 500 boundary for %s failure", async (reader) => {
      boundary[reader].mockRejectedValue(new Error("Synthetic reader failure"));
      const response = await GET(request("?patientId=101&services=1"));
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ message: "تعذّر تحميل أعمال المختبر." });
    },
  );
});

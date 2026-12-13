import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { assertRealPostgresUrl, stubPostgresEnv } from "./_setup";
import { openCanonicalInventoryDatabase, type CanonicalInventoryDatabase } from "./_canonical-inventory-fixture";

vi.mock("server-only", () => ({}));
assertRealPostgresUrl();
stubPostgresEnv();
vi.stubEnv("SESSION_SECRET", randomBytes(32).toString("hex"));
const db = await import("../../lib/db");
const { readCanonicalStaffAudit } = await import("../../lib/canonical-staff-audit");
const { readStaffCapabilityTarget, updateStaffCapabilities } = await import("../../lib/staff-capability-editor");
const accounts = {
  owner: { username: "SYN-AUDIT-OWNER", role: "admin" },
  reviewer: { username: "SYN-AUDIT-REVIEWER", role: "accountant", grants: { "audit.view": true } },
  target: { username: "SYN-AUDIT-TARGET", role: "reception" },
  other: { username: "SYN-AUDIT-OTHER", role: "doctor" },
  admin: { username: "SYN-AUDIT-ADMIN", role: "admin", grants: { "staff.view": true } },
} as const;
let fx: CanonicalInventoryDatabase<keyof typeof accounts>;
beforeAll(async () => { fx = await openCanonicalInventoryDatabase(db, accounts, "owner"); }, 180_000);
afterAll(async () => { await fx?.close(); });

it("returns only the selected employee's grant history and excludes unrelated audit data", async () => {
  const owner = await fx.session("owner");
  const target = fx.ids.target;
  const view = await readStaffCapabilityTarget(owner, target);
  await updateStaffCapabilities(owner, { targetUserId: target, expectedRevision: view.revision,
    grants: { "staff.view": true }, patientScope: "none", appointmentScope: "none" });
  await fx.pool.query("INSERT INTO audit_log(action,entity,entity_id,summary,actor) VALUES ('patient.edit','patient',$1,'synthetic patient edit','SYN')", [String(target)]);
  const reviewer = await fx.session("reviewer");
  const result = await readCanonicalStaffAudit(reviewer, target, 50);
  expect(result.entries).toHaveLength(1);
  expect(result.entries[0]).toMatchObject({ entityId: String(target), actor: accounts.owner.username,
    action: "staff.capabilities.update", added: ["staff.view"], removed: [], revision: view.revision + 1 });
  expect(result.entries[0].createdAt).toMatch(/^\d{4}-\d\d-\d\dT/);
  expect(Object.keys(result.entries[0]).sort()).toEqual([
    "action", "actor", "added", "appointmentScope", "createdAt", "entityId", "fields", "id",
    "patientScope", "removed", "revision", "summary",
  ]);
  expect(await readCanonicalStaffAudit(reviewer, fx.ids.other, 50)).toEqual({ entries: [] });
  await expect(readCanonicalStaffAudit(await fx.session("admin"), target, 50)).rejects.toThrow("CAPABILITY_DENIED");
});

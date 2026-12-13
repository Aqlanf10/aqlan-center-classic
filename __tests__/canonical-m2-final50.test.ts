import fs from "node:fs";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { staffRuntimeActions } = await import("../lib/staff-operation-runtime");
const { canonicalRecordReadRule, isCanonicalRecordRead } = await import(
  "../lib/canonical-record-reads"
);

describe("M2 Slices 101–105 — Final 50 canonical staff routes invariants", () => {
  it("registers all 6 newly activated runtime actions in staffRuntimeActions()", () => {
    const actions = new Set(staffRuntimeActions());
    for (const action of [
      "clinical.prescriptions.write",
      "messages.use",
      "audit.view",
      "finance.profits.view",
      "reports.operational.view",
      "staff.accounts.create",
    ]) {
      expect(actions.has(action), `missing runtime action ${action}`).toBe(true);
    }
  });

  it("registers all 4 newly added canonical record reads with exact capability and record scope rules", () => {
    expect(isCanonicalRecordRead("read:appointments.availability")).toBe(true);
    expect(canonicalRecordReadRule("read:appointments.availability")).toEqual({
      need: [],
      anyOf: [],
      record: "appointment",
    });

    expect(isCanonicalRecordRead("read:prescriptions.patient")).toBe(true);
    expect(canonicalRecordReadRule("read:prescriptions.patient")).toEqual({
      need: ["clinical.prescriptions.write"],
      anyOf: [],
      record: "patient",
    });

    expect(isCanonicalRecordRead("read:inventory.patient-cost")).toBe(true);
    expect(canonicalRecordReadRule("read:inventory.patient-cost")).toEqual({
      need: ["inventory.costs.view"],
      anyOf: [],
      record: "patient",
    });

    expect(isCanonicalRecordRead("read:executive.kpis")).toBe(true);
    expect(canonicalRecordReadRule("read:executive.kpis")).toEqual({
      need: [],
      anyOf: ["reports.financial.view", "finance.commissions.view-own"],
      record: null,
    });
  });

  it("completes M2 route capability map conversion with 375 canonical-done and 0 existing entries", () => {
    const map = JSON.parse(
      fs.readFileSync("docs/security/staff-cutover/M2_ROUTE_CAPABILITY_MAP.json", "utf8"),
    ) as Array<{ status: string; method: string; route: string; projection?: unknown }>;
    const projectionInventory = JSON.parse(
      fs.readFileSync("docs/security/staff-cutover/M2_PROJECTION_INVENTORY.json", "utf8"),
    ) as Record<string, string[]>;

    const counts: Record<string, number> = {};
    for (const entry of map) {
      counts[entry.status] = (counts[entry.status] ?? 0) + 1;
      if (entry.method === "GET" && entry.status === "canonical-done" && entry.route in projectionInventory) {
        expect(entry.projection, `missing projection on GET ${entry.route}`).toBeTruthy();
      }
    }

    expect(counts["existing"] ?? 0).toBe(0);
    for (const route of ["/api/accounting/trial-balance-check", "/api/staff-access", "/api/staff-access/[id]", "/api/staff-access/audit"]) {
      expect(map.find(entry => entry.method === "GET" && entry.route === route)?.status).toBe("canonical-done");
    }
    expect(counts["canonical-done"]).toBe(385);
  });

  it("forbids ensureSchema() and post-commit recordAudit() inside all canonical modules", () => {
    for (const modulePath of [
      "lib/canonical-clinical-remaining.ts",
      "lib/canonical-inventory-remaining.ts",
      "lib/canonical-messages.ts",
      "lib/canonical-settings-users.ts",
      "lib/canonical-reports-audit-executive.ts",
      "lib/canonical-insurance.ts",
      "lib/canonical-orthocore.ts",
    ]) {
      const source = fs.readFileSync(modulePath, "utf8");
      expect(source, `${modulePath} calls ensureSchema`).not.toMatch(/\bensureSchema\s*\(/);
      expect(source, `${modulePath} calls post-commit recordAudit`).not.toMatch(/\brecordAudit\s*\(/);
    }
  });
});

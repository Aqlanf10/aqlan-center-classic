process.env.USE_LOCAL_DB = "true";

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { suggestedReorderQuantity } from "@/components/inventory/InventoryOverview";
import { getHrReportSummary } from "@/lib/hr-payroll";
import { isEmbeddedPreviewFrame } from "@/lib/hr-inline-dialog";
import { ensureSchema } from "@/lib/db";

describe("Inventory & HR Module Upgrades", () => {
  it("eliminates window.alert, window.open, and target=_blank across Inventory and upgraded HR panels", () => {
    const files = [
      "components/inventory/InventoryOverview.tsx",
      "components/inventory/ProcurementRequests.tsx",
      "components/hr/StaffPanel.tsx",
      "components/hr/ContractsPanel.tsx",
      "components/hr/AttendancePanel.tsx",
      "components/hr/LeavesPanel.tsx",
      "components/hr/PayrollPanel.tsx",
      "components/hr/ReportsPanel.tsx",
    ];

    for (const rel of files) {
      const src = readFileSync(join(process.cwd(), rel), "utf8");
      expect(src, `${rel} must not call alert()`).not.toMatch(/\balert\s*\(/);
      expect(src, `${rel} must not call window.open()`).not.toMatch(/\bwindow\.open\s*\(/);
      expect(src, `${rel} must not open new tabs via target="_blank"`).not.toContain('target="_blank"');
      expect(src, `${rel} must not call raw confirm()/prompt() directly`).not.toMatch(/(?<!\.)\b(confirm|prompt)\s*\(/);
      expect(src, `${rel} must not call window.confirm()/window.prompt()`).not.toMatch(/\bwindow\.(confirm|prompt)\s*\(/);
    }
  });

  it("computes smart reorder quantities safely across stock levels", () => {
    expect(suggestedReorderQuantity(0, 10)).toBe(20);
    expect(suggestedReorderQuantity(3, 10)).toBe(17);
    expect(suggestedReorderQuantity(10, 10)).toBe(10);
    expect(suggestedReorderQuantity(0, 0)).toBe(5);
    expect(suggestedReorderQuantity(-2, 5)).toBe(10);
    expect(suggestedReorderQuantity(25, 10)).toBe(10);
  });

  it("detects non-embedded Node test context safely in isEmbeddedPreviewFrame()", () => {
    expect(isEmbeddedPreviewFrame()).toBe(false);
  });

  it("returns enriched executive HR report metrics while preserving legacy fields and strict per-currency isolation", async () => {
    await ensureSchema();
    const summary = await getHrReportSummary();

    expect(typeof summary.staffSummary.totalStaff).toBe("number");
    expect(typeof summary.staffSummary.activeStaff).toBe("number");
    expect(typeof summary.staffSummary.suspendedStaff).toBe("number");
    expect(typeof summary.staffSummary.endedStaff).toBe("number");
    expect(summary.staffSummary.departmentBreakdown).toBeTypeOf("object");
    expect(summary.staffSummary.departmentActiveBreakdown).toBeTypeOf("object");

    expect(typeof summary.contractsSummary.activeContractsCount).toBe("number");
    expect(typeof summary.contractsSummary.draftContractsCount).toBe("number");
    expect(Array.isArray(summary.expiringContracts)).toBe(true);

    expect(typeof summary.attendanceExceptions.presentTodayCount).toBe("number");
    expect(typeof summary.attendanceExceptions.pendingCorrectionsCount).toBe("number");
    expect(typeof summary.attendanceExceptions.latePunchesCount).toBe("number");
    expect(typeof summary.attendanceExceptions.incompletePunchesCount).toBe("number");

    expect(typeof summary.leaveSummary.onLeaveTodayCount).toBe("number");
    expect(typeof summary.leaveSummary.pendingRequestsCount).toBe("number");

    expect(Array.isArray(summary.payrollSummaryByCurrency)).toBe(true);
    expect(summary.payrollSummaryByCurrency.map((row) => row.currency)).toEqual(["YER", "SAR", "USD"]);
    for (const row of summary.payrollSummaryByCurrency) {
      expect(typeof row.totalNetDue).toBe("number");
      expect(typeof row.totalDisbursed).toBe("number");
      expect(typeof row.totalRemainingPayable).toBe("number");
    }
  }, 30_000);
});

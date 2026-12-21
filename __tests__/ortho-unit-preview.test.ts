import { describe, expect, it } from "vitest";
import { initialOrthoWorkspaceTab, unifiedOrthoIntent } from "../lib/ortho-unit-navigation";
import { orthoAnalysisHref, orthoUnitHref } from "../lib/patient-navigation";

describe("orthodontic unit navigation", () => {
  it("opens the same unit for patient tabs and every case-specific link", () => {
    for (const query of ["?tab=ortho", "?tab=treatment&sub=ortho", "?tab=ortho&orthoPreview=0", "?tab=ortho&orthoStudio=1"]) {
      expect(unifiedOrthoIntent(query, 5)).toMatchObject({ open: true, invalid: false });
    }
    const link = new URL(orthoUnitHref(5, 11), "https://test.invalid");
    expect(link.pathname).toBe("/patients/5");
    expect(unifiedOrthoIntent(link.search, 5)).toMatchObject({ open: true, context: { patientId: 5, orthoCaseId: 11 } });
    expect(unifiedOrthoIntent(link.search, 6).invalid).toBe(true);
    const ceph = new URL(orthoAnalysisHref(5, 11), "https://test.invalid");
    expect(unifiedOrthoIntent(ceph.search, 5).context).toMatchObject({ patientId: 5, orthoCaseId: 11, pillar: "diagnostics" });
  });

  it("honors a single known tab hint after the clinical destination", () => {
    for (const tab of ["media", "exam", "overview", "reports", "plan", "questionnaire", "diagnosis"]) {
      expect(initialOrthoWorkspaceTab(undefined, "?orthoTab=" + tab)).toBe(tab);
    }
    expect(initialOrthoWorkspaceTab(undefined, "?orthoTab=media&orthoTab=plan")).toBe("sessions");
    expect(initialOrthoWorkspaceTab(undefined, "?orthoTab=unknown")).toBe("sessions");
    expect(initialOrthoWorkspaceTab({ pillar: "wires" }, "?orthoTab=media")).toBe("sessions");
    expect(initialOrthoWorkspaceTab(undefined, "?tab=ceph&orthoTab=media")).toBe("analysis");
  });

  it("opens adjustments first, but keeps explicit case and workflow destinations", () => {
    expect(initialOrthoWorkspaceTab(undefined)).toBe("sessions");
    const intent = unifiedOrthoIntent("?tab=treatment&sub=ortho&orthoCaseId=11", 5);
    expect(intent).toMatchObject({ open: true, invalid: false, context: { patientId: 5, orthoCaseId: 11 } });
    expect(initialOrthoWorkspaceTab(intent.context)).toBe("sessions");
    expect(initialOrthoWorkspaceTab(unifiedOrthoIntent("?tab=ceph&orthoCaseId=11", 5).context)).toBe("analysis");
    expect(initialOrthoWorkspaceTab(unifiedOrthoIntent("?tab=treatment&sub=ceph", 5).context)).toBe("analysis");
    expect(initialOrthoWorkspaceTab({ pillar: "prescription" })).toBe("plan");
    expect(initialOrthoWorkspaceTab({ pillar: "retention" })).toBe("retention");
  });

  it("does not fall back to a different case for invalid references", () => {
    for (const tail of ["orthoCaseId=no", "orthoCaseId=1&orthoCaseId=2", "patientId=8"]) {
      expect(unifiedOrthoIntent("?tab=treatment&sub=ortho&" + tail, 5)).toEqual({ open: true, invalid: true });
    }
    expect(unifiedOrthoIntent("?tab=files&sub=ortho", 5)).toEqual({ open: false, invalid: false });
  });
});

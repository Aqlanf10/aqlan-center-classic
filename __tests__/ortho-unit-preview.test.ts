import { describe, expect, it } from "vitest";
import { initialOrthoWorkspaceTab, isUnifiedOrthoPreview, unifiedOrthoIntent } from "../lib/ortho-unit-preview";

describe("unified orthodontic unit navigation", () => {
  it("keeps the preview opt-in and rejects duplicate preview switches", () => {
    expect(isUnifiedOrthoPreview("", false)).toBe(false);
    expect(isUnifiedOrthoPreview("?orthoPreview=1", false)).toBe(true);
    expect(isUnifiedOrthoPreview("?orthoPreview=1&orthoPreview=1", false)).toBe(false);
    expect(isUnifiedOrthoPreview("", true)).toBe(true);
  });

  it("opens adjustments first, but keeps explicit case and workflow destinations", () => {
    expect(initialOrthoWorkspaceTab(undefined, true)).toBe("sessions");
    expect(initialOrthoWorkspaceTab(undefined)).toBe("overview");
    const intent = unifiedOrthoIntent("?tab=treatment&sub=ortho&orthoCaseId=11", 5);
    expect(intent).toMatchObject({ open: true, invalid: false, context: { patientId: 5, orthoCaseId: 11 } });
    expect(initialOrthoWorkspaceTab(intent.context, true)).toBe("sessions");
    expect(initialOrthoWorkspaceTab(unifiedOrthoIntent("?tab=ceph&orthoCaseId=11", 5).context, true)).toBe("analysis");
    expect(initialOrthoWorkspaceTab(unifiedOrthoIntent("?tab=treatment&sub=ceph", 5).context, true)).toBe("analysis");
    expect(initialOrthoWorkspaceTab({ pillar: "prescription" }, true)).toBe("plan");
    expect(initialOrthoWorkspaceTab({ pillar: "retention" }, true)).toBe("retention");
  });

  it("does not fall back to a different case for invalid references", () => {
    for (const tail of ["orthoCaseId=no", "orthoCaseId=1&orthoCaseId=2", "patientId=8"]) {
      expect(unifiedOrthoIntent("?tab=treatment&sub=ortho&" + tail, 5)).toEqual({ open: true, invalid: true });
    }
    expect(unifiedOrthoIntent("?tab=files&sub=ortho", 5)).toEqual({ open: false, invalid: false });
  });
});

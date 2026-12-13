import { readPatientLocation, type ClinicalNavigationContext } from "./patient-navigation";
import type { WorkspaceTabId } from "@/components/orthocore/PatientWorkspace";

/** Presentation switch only. No permission or persisted workflow depends on it. */
export function isUnifiedOrthoPreview(search: string, enabled = process.env.NEXT_PUBLIC_AQLAN_UNIFIED_ORTHO_UI === "1") {
  if (enabled) return true;
  const values = new URLSearchParams(search).getAll("orthoPreview");
  return values.length === 1 && values[0] === "1";
}

export function unifiedOrthoIntent(search: string, patientId: number) {
  const location = readPatientLocation(search);
  const open = location.tab === "treatment" && location.sub === "ortho";
  const context = location.context;
  if (!open) return { open, invalid: false };
  if (location.contextError || (context?.patientId !== undefined && context.patientId !== patientId)) {
    return { open, invalid: true };
  }
  const params = new URLSearchParams(search);
  const pillar = params.get("tab") === "ceph" || params.get("sub") === "ceph" ? "diagnostics" : context?.pillar;
  return {
    open, invalid: false,
    context: { patientId, orthoCaseId: context?.orthoCaseId, pillar } satisfies ClinicalNavigationContext,
  };
}

export function initialOrthoWorkspaceTab(context?: ClinicalNavigationContext, unified = false): WorkspaceTabId {
  switch (context?.pillar) {
    case "diagnostics": return "analysis";
    case "prescription": return "plan";
    case "retention": return "retention";
    case "wires": return "sessions";
    default: return unified ? "sessions" : "overview";
  }
}

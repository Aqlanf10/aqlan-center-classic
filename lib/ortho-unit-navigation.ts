import { readPatientLocation, type ClinicalNavigationContext } from "./patient-navigation";
import type { WorkspaceTabId } from "@/components/orthocore/PatientWorkspace";

const tabs: readonly WorkspaceTabId[] = [
  "sessions", "overview", "questionnaire", "exam", "media", "analysis", "diagnosis", "plan", "retention", "reports",
];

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
    context: { ...context, patientId, pillar } satisfies ClinicalNavigationContext,
  };
}

export function initialOrthoWorkspaceTab(context?: ClinicalNavigationContext, search = ""): WorkspaceTabId {
  const params = new URLSearchParams(search);
  if (params.get("tab") === "ceph" || params.get("sub") === "ceph") return "analysis";
  switch (context?.pillar) {
    case "diagnostics": return "analysis";
    case "prescription": return "plan";
    case "retention": return "retention";
    case "wires": return "sessions";
  }
  const hint = params.getAll("orthoTab");
  return hint.length === 1 ? tabs.find(tab => tab === hint[0]) ?? "sessions" : "sessions";
}

// Standalone regression tests for the retired editors' HTTP and draft contracts.
// Never imported by app/. Unit navigation is exercised on the real built pages separately.
import { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { SessionProvider, type SessionInfo } from "../../components/SessionProvider";
import { PatientOrtho } from "../../components/PatientOrtho";
import { CanonicalCephStudies } from "../../components/patient/CanonicalCephStudies";
import { CanonicalOrthoCases } from "../../components/patient/CanonicalOrthoCases";
import { createPatientNavigation, patientDestination, readPatientLocation } from "../../lib/patient-navigation";

function DraftOwner({ patientId }: { patientId: number }) {
  const [view, setView] = useState(() => readPatientLocation(location.search));
  const guard = useRef<(() => boolean) | null>(null);
  const navigation = useRef<ReturnType<typeof createPatientNavigation> | null>(null);
  const register = useCallback((check: () => boolean) => {
    guard.current = check;
    return () => { if (guard.current === check) guard.current = null; };
  }, []);
  useEffect(() => {
    const controller = createPatientNavigation(window, {
      canLeave: () => guard.current?.() ?? true, onChange: setView,
    });
    navigation.current = controller;
    return () => controller.dispose();
  }, []);
  return <>
    <nav aria-label="اختبار مغادرة المسودة">
      {(["summary", "files", "treatment", "plans", "ortho"] as const).map(target => (
        <button type="button" key={target} className="min-h-11 px-2"
          data-testid={`draft-target-${target}`}
          aria-current={(target === "plans" || target === "ortho" ? view.tab === "treatment" && view.sub === target : view.tab === target) ? "page" : undefined}
          onClick={() => navigation.current?.navigate(patientDestination(target, view))}>{target}</button>
      ))}
    </nav>
    {view.tab === "treatment" && view.sub === "ortho" &&
      <PatientOrtho patientId={patientId} onNavigationGuardChange={register} />}
  </>;
}

async function mount() {
  const [kind, id] = location.pathname.split("/").slice(-2);
  const patientId = Number(id);
  if (!Number.isSafeInteger(patientId) || patientId < 1) throw Error("Invalid synthetic patient");
  const me = await fetch("/api/auth/me", { cache: "no-store" });
  if (!me.ok) throw Error("No authenticated test session");
  const session = await me.json() as SessionInfo;
  const can = (key: string) => session.isOwner === true || session.capabilities?.includes(key) === true;
  const inScope = session.isOwner === true || session.patientScope === "own" || session.patientScope === "all";
  const props = { patientId: id, ownerKey: session.username };
  const root = createRoot(document.getElementById("root")!);
  let editor;
  if (session.canonical && inScope && kind === "studies" && can("clinical.xrays.view")) {
    editor = <CanonicalCephStudies {...props} canAnalyze={can("clinical.ceph.analyze")} canCreate={can("clinical.xrays.upload")} />;
  } else if (session.canonical && inScope && kind === "cases" && can("clinical.ortho.view")) {
    editor = <CanonicalOrthoCases {...props} canEdit={can("clinical.ortho.edit")} canDocument={can("clinical.visits.document")}
      canReadCoverage={can("finance.agreements.manage")} />;
  } else if (!session.canonical && kind === "adjustments" && session.role !== "reception") {
    editor = <DraftOwner patientId={patientId} />;
  } else {
    throw Error("No access to the requested editor");
  }
  root.render(<SessionProvider value={session}>{editor}</SessionProvider>);
}
void mount();

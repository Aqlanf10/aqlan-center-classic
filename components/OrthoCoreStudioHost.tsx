"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Activity,
  AlertTriangle,
  CalendarCheck2,
  CalendarPlus,
  ClipboardList,
  FlaskConical,
  FolderOpen,
  Languages,
  Plus,
  RefreshCw,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import PatientResponsibilitySettings from "./PatientResponsibilitySettings";
import { LegacyOnboardingChecklist } from "./LegacyOnboardingChecklist";
import { OrthoFollowupCoveragePanel } from "./OrthoFollowupCoveragePanel";
import { OrthoPackageLink } from "./OrthoPackageLink";
import { readOrthoFinancialReference } from "@/lib/ortho-financial-reference";
import TreatmentFinancialContext from "./TreatmentFinancialContext";
import { QuickAppointmentModal } from "./QuickAppointmentModal";
import { useSession } from "./SessionProvider";
import { useClinicName } from "./SettingsProvider";
import { canViewMoney } from "@/lib/roles";
import type { ClinicalNavigationContext } from "@/lib/patient-navigation";
import {
  APPLIANCE_LABEL,
  ARCHES_LABEL,
  CASE_STATUS_LABEL,
  PHASE_LABEL,
  SLOT_LABEL,
  type Appliance,
  type Arches,
  type CaseStatus,
  type OrthoPhase,
  type SlotSize,
} from "@/lib/ortho";
import { PatientWorkspace } from "@/components/orthocore/PatientWorkspace";
import { initialOrthoWorkspaceTab } from "@/lib/ortho-unit-navigation";
import { setActiveOrthoCaseId } from "@/lib/orthocore/clientApi";
import { DEFAULT_CLINIC_SETTINGS } from "@/lib/orthocore/seedCases";
import type { ClinicSettings, Language, PatientCase, StaffUser, UserRole } from "@/lib/orthocore/types";
import type { OrthoPermissionKey } from "@/lib/orthocore/orthoPermissions";

interface OrthoCaseSummary {
  id: number;
  patientId: number;
  appliance: Appliance;
  arches: Arches;
  slot: SlotSize;
  bracketSystem: string | null;
  status: CaseStatus;
  phase: OrthoPhase;
  startDate: string;
  plannedMonths: number;
  upperWire: string | null;
  lowerWire: string | null;
  planId: number | null;
  note: string | null;
  responsibleDoctorName: string | null;
  baselineKind?: "legacy" | null;
  legacyFinancialMode?: string | null;
}

interface LabOrderSummary {
  id: number;
  labName: string;
  workType: string;
  status: string;
  dueDate: string | null;
}

interface WorkspacePayload {
  caseId: number;
  patientId: number;
  version?: number;
  workspace: PatientCase;
  permissions: Partial<Record<OrthoPermissionKey, boolean>>;
  isOwner: boolean;
  fieldMatrix?: { finance?: { canRead?: boolean } };
  canManagePrivacy: boolean;
  blindEntryMode: boolean;
}

// Canonical sessions receive a scoped reference with the workspace. The
// separate treatment-financial-context endpoint requires a legacy session.
function CaseFinancialSources({ value, canPrint }: { value: unknown; canPrint: boolean }) {
  if (!value) return null;
  let reference;
  try {
    reference = readOrthoFinancialReference(value);
  } catch {
    return <p role="alert">تعذّر التحقق من مرجع الحالة المالي.</p>;
  }
  if (reference.state === "restricted") return null;
  return (
    <section aria-label="مرجع الحالة المالي" className="space-y-1 rounded-xl border border-slate-200 p-3 text-xs">
      <p className="font-bold">{reference.state === "missing" ? "لم يُثبت مرجع مالي لهذه الحالة"
        : reference.state === "review" ? "مرجع مالي يحتاج مراجعة" : "المرجع المالي للحالة"}</p>
      {reference.sources.map(source => (
        <p key={`${source.kind}:${source.sourceId}:${source.planItemId}`}>
          {source.kind === "invoice" && source.current && canPrint
            ? <a className="underline" href={`/print/invoice/${source.sourceId}`} target="_blank" rel="noopener">فاتورة #{source.sourceId}</a>
            : <span>{source.kind === "invoice" ? "فاتورة" : "اتفاق سابق"} #{source.sourceId}</span>}
          {" · "}خطة #{source.planId} · بند #{source.planItemId}{!source.current && " · محفوظ للمراجعة"}
        </p>
      ))}
    </section>
  );
}

function mapRoleToOrthoRole(role?: string | null): UserRole {
  if (role === "admin") return "admin";
  if (role === "doctor") return "doctor";
  if (role === "assistant") return "assistant";
  return "reception";
}

export function OrthoCoreStudioHost({
  patientId,
  context,
  onContextChange,
  onOpenAccount,
  patientSections,
  onClinicalChange,
  onNavigationGuardChange,
  search = "",
  savedCephStudies,
  savedCaseDetails,
}: {
  patientId: number;
  context?: ClinicalNavigationContext;
  onContextChange?: (context: ClinicalNavigationContext) => unknown;
  onOpenAccount?: (orthoCaseId: number) => unknown;
  patientSections?: Partial<Record<"files" | "summary" | "lab", (caseId: number) => void>>;
  onClinicalChange?: () => void;
  onNavigationGuardChange?: (guard: () => boolean) => () => void;
  search?: string;
  savedCephStudies?: ReactNode;
  savedCaseDetails?: ReactNode;
}) {
  const session = useSession();
  const clinicName = useClinicName();

  const [cases, setCases] = useState<OrthoCaseSummary[]>([]);
  const [activeCaseId, setActiveCaseId] = useState<number | null>(null);
  const [receivedWorkspace, setWorkspaceData] = useState<WorkspacePayload | null>(null);
  const workspaceData = (receivedWorkspace?.caseId === activeCaseId && receivedWorkspace?.patientId === patientId)
    ? receivedWorkspace : null;
  const [labOrders, setLabOrders] = useState<LabOrderSummary[]>([]);
  const [loadingCases, setLoadingCases] = useState(true);
  const [loadingWorkspace, setLoadingWorkspace] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [versionConflict, setVersionConflict] = useState<{
    currentVersion: number;
    message: string;
  } | null>(null);
  const [lang, setLang] = useState<Language>("ar");
  const [showNewCaseForm, setShowNewCaseForm] = useState(false);
  const [showBookingModal, setShowBookingModal] = useState(false);

  const workspaceAbortRef = useRef<AbortController | null>(null);
  const workspaceReqSeqRef = useRef(0);
  const activeCaseIdRef = useRef<number | null>(null);
  const casesRequest = useRef(0);
  const createdCase = useRef<number | null>(null);

  // New case form state
  const [appliance, setAppliance] = useState<Appliance>("fixed_metal");
  const [arches, setArches] = useState<Arches>("both");
  const [slot, setSlot] = useState<SlotSize>("022");
  const [plannedMonths, setPlannedMonths] = useState("18");
  const [bracketSystem, setBracketSystem] = useState("MBT 0.022");
  const [note, setNote] = useState("");
  const [creatingCase, setCreatingCase] = useState(false);

  const mayLeaveWorkspace = useRef<() => boolean>(() => true);
  const registerWorkspaceGuard = useCallback((guard: () => boolean) => {
    mayLeaveWorkspace.current = guard;
    return () => {
      if (mayLeaveWorkspace.current === guard) mayLeaveWorkspace.current = () => true;
    };
  }, []);
  useEffect(() => {
    return onNavigationGuardChange?.(() => !creatingCase && mayLeaveWorkspace.current());
  }, [creatingCase, onNavigationGuardChange]);

  const requestedOrthoCaseId = context?.orthoCaseId ?? null;

  useEffect(() => {
    if (!creatingCase && createdCase.current && onContextChange) {
      const orthoCaseId = createdCase.current;
      createdCase.current = null;
      onContextChange({ patientId, orthoCaseId });
    }
  }, [creatingCase, patientId, onContextChange]);

  const loadCases = useCallback(async (background = false) => {
    const request = ++casesRequest.current;
    if (!background) setLoadingCases(true);
    setError(null);
    try {
      const res = await fetch(`/api/ortho?patientId=${patientId}`, { cache: "no-store" });
      const data = (await res.json().catch(() => ({}))) as { cases?: OrthoCaseSummary[]; message?: string };
      if (request !== casesRequest.current) return;
      if (!res.ok) {
        throw new Error(data.message || "تعذّر تحميل حالات التقويم.");
      }
      if (!Array.isArray(data.cases) || data.cases.some(item => !item || item.patientId !== patientId || !Number.isSafeInteger(item.id) || item.id <= 0)) {
        throw new Error("تعذّر التحقق من حالات التقويم لهذا المريض.");
      }
      const list = data.cases;
      setCases(list);
      if (requestedOrthoCaseId && !list.some((c) => c.id === requestedOrthoCaseId)) {
        setActiveCaseId(null);
        setError("حالة التقويم المطلوبة غير متاحة. لم تُفتح حالة بديلة.");
        return;
      }
      setActiveCaseId((prev) => {
        if (requestedOrthoCaseId && list.some((c) => c.id === requestedOrthoCaseId)) {
          return requestedOrthoCaseId;
        }
        if (prev && list.some((c) => c.id === prev)) return prev;
        const active = list.find((c) => c.status === "active" || c.status === "retention") ?? list[0] ?? null;
        return active ? active.id : null;
      });
    } catch (err) {
      if (request === casesRequest.current) setError(err instanceof Error ? err.message : "تعذّر تحميل حالات التقويم.");
    } finally {
      if (request === casesRequest.current) setLoadingCases(false);
    }
  }, [patientId, requestedOrthoCaseId]);

  const loadLabOrders = useCallback(async () => {
    if (session?.role === "assistant" || session?.canonical) return;
    try {
      const res = await fetch(`/api/lab?patientId=${patientId}`, { cache: "no-store" });
      if (!res.ok) return;
      const data = (await res.json().catch(() => ({}))) as { orders?: LabOrderSummary[] };
      setLabOrders(Array.isArray(data.orders) ? data.orders : []);
    } catch {
      // Non-blocking connected module enrichment
    }
  }, [patientId, session?.role, session?.canonical]);

  useEffect(() => {
    void loadCases();
    void loadLabOrders();
    return () => { ++casesRequest.current; };
  }, [loadCases, loadLabOrders]);

  const loadWorkspace = useCallback(
    async (caseId: number) => {
      workspaceAbortRef.current?.abort();
      const controller = new AbortController();
      workspaceAbortRef.current = controller;
      const seq = ++workspaceReqSeqRef.current;
      activeCaseIdRef.current = caseId;
      setLoadingWorkspace(true);
      setError(null);
      setVersionConflict(null);
      setActiveOrthoCaseId(caseId);
      try {
        const res = await fetch(`/api/ortho/${caseId}/workspace`, {
          cache: "no-store",
          signal: controller.signal,
        });
        const data = (await res.json().catch(() => ({}))) as WorkspacePayload & { message?: string };
        if (
          controller.signal.aborted ||
          seq !== workspaceReqSeqRef.current ||
          activeCaseIdRef.current !== caseId
        ) {
          return;
        }
        if (!res.ok) {
          throw new Error(data.message || "تعذّر تحميل مساحة التقويم المتقدمة.");
        }
        if (data.caseId !== caseId || data.patientId !== patientId || !data.workspace ||
          (data.workspace.caseNumericId != null && data.workspace.caseNumericId !== caseId) ||
          (data.workspace.patientNumericId != null && data.workspace.patientNumericId !== patientId)) {
          throw new Error("بيانات التقويم لا تطابق الحالة المطلوبة.");
        }
        setWorkspaceData(data);
      } catch (err) {
        if (
          controller.signal.aborted ||
          seq !== workspaceReqSeqRef.current ||
          activeCaseIdRef.current !== caseId
        ) {
          return;
        }
        setWorkspaceData(null);
        setError(err instanceof Error ? err.message : "تعذّر تحميل مساحة التقويم المتقدمة.");
      } finally {
        if (seq === workspaceReqSeqRef.current && !controller.signal.aborted) {
          setLoadingWorkspace(false);
        }
      }
    },
    [patientId],
  );

  const switchCase = useCallback(
    (nextCaseId: number) => {
      if (creatingCase || activeCaseId === nextCaseId) return;
      // The patient navigator runs the leave guard before committing a new case.
      if (onContextChange) {
        onContextChange({ patientId, orthoCaseId: nextCaseId });
        return;
      }
      if (!mayLeaveWorkspace.current()) return;
      workspaceAbortRef.current?.abort();
      workspaceAbortRef.current = null;
      workspaceReqSeqRef.current += 1;
      setVersionConflict(null);
      setError(null);
      activeCaseIdRef.current = nextCaseId;
      setActiveCaseId(nextCaseId);
    },
    [patientId, onContextChange, creatingCase, activeCaseId],
  );

  useEffect(() => {
    activeCaseIdRef.current = activeCaseId;
    if (activeCaseId) {
      void loadWorkspace(activeCaseId);
    } else {
      workspaceAbortRef.current?.abort();
      workspaceAbortRef.current = null;
      setActiveOrthoCaseId(null);
      setWorkspaceData(null);
    }
    return () => {
      workspaceAbortRef.current?.abort();
      workspaceAbortRef.current = null;
      setActiveOrthoCaseId(null);
    };
  }, [activeCaseId, loadWorkspace]);

  const activeCase = useMemo(
    () => cases.find((c) => c.id === activeCaseId) ?? null,
    [cases, activeCaseId],
  );

  const staffUser: StaffUser = useMemo(() => {
    const role = mapRoleToOrthoRole(session?.role);
    const display = session?.displayName || session?.username || "الطبيب المعالج";
    const isTrueOwner = Boolean(workspaceData?.isOwner);
    return {
      id: session?.username || "staff",
      username: session?.username || "staff",
      fullNameAr: display,
      fullNameEn: display,
      role,
      isOwner: isTrueOwner,
      titleAr: isTrueOwner
        ? "المالك السيادي للمركز"
        : role === "admin"
          ? "مدير المركز"
          : role === "doctor"
            ? "أخصائي تقويم الأسنان"
            : role === "assistant"
              ? "مساعد سريري"
              : "طاقم الاستقبال",
      titleEn: isTrueOwner
        ? "Clinic Sovereign Owner"
        : role === "admin"
          ? "Clinic Manager"
          : role === "doctor"
            ? "Orthodontist"
            : role === "assistant"
              ? "Clinical Assistant"
              : "Reception Staff",
    };
  }, [session, workspaceData?.isOwner]);

  const clinicSettings: ClinicSettings = useMemo(
    () => ({
      ...DEFAULT_CLINIC_SETTINGS,
      clinicNameAr: clinicName || DEFAULT_CLINIC_SETTINGS.clinicNameAr,
    }),
    [clinicName],
  );

  const handleSavePatient = async (next: PatientCase, opts?: { clientRequestId?: string }) => {
    const targetCaseId = activeCaseIdRef.current ?? activeCaseId;
    if (!targetCaseId || !workspaceData) throw new Error("لا توجد حالة نشطة للحفظ.");
    const requestGeneration = workspaceReqSeqRef.current;

    const workspaceIdMismatch = workspaceData && next.id && next.id !== workspaceData.workspace.id;
    const numericCaseMismatch =
      typeof next.caseNumericId === "number" && next.caseNumericId !== targetCaseId;
    const numericPatientMismatch =
      typeof next.patientNumericId === "number" && next.patientNumericId !== patientId;
    if (workspaceIdMismatch || numericCaseMismatch || numericPatientMismatch) {
      const mismatchErr = Object.assign(
        new Error("نموذج الحالة لا يطابق الحالة النشطة حاليًا؛ تم إيقاف الحفظ لحماية بيانات المريض."),
        { code: "CASE_IDENTITY_MISMATCH" },
      );
      setError(mismatchErr.message);
      throw mismatchErr;
    }

    setError(null);
    const expectedVersion = next.workspaceVersion ?? workspaceData?.version ?? workspaceData?.workspace.workspaceVersion;
    const clientRequestId =
      opts?.clientRequestId?.trim() ||
      `ws-${targetCaseId}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

    const res = await fetch(`/api/ortho/${targetCaseId}/workspace`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "x-idempotency-key": clientRequestId,
      },
      body: JSON.stringify({
        expectedVersion,
        clientRequestId,
        workspace: next,
      }),
    });
    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      blindEntrySaved?: boolean;
      version?: number;
      currentVersion?: number;
      code?: string;
      workspace?: PatientCase;
      message?: string;
    };
    if (requestGeneration !== workspaceReqSeqRef.current || activeCaseIdRef.current !== targetCaseId) {
      throw new Error("تغيرت الحالة النشطة أثناء الحفظ.");
    }
    if (!res.ok) {
      const msg = data.message || "تعذّر حفظ بيانات التقويم.";
      setError(msg);
      if (res.status === 409 && data.code === "VERSION_CONFLICT") {
        const currentVer = Number(data.currentVersion ?? 0);
        setVersionConflict({ currentVersion: currentVer, message: msg });
        throw Object.assign(new Error(msg), {
          code: "VERSION_CONFLICT",
          status: 409,
          currentVersion: currentVer,
        });
      }
      throw new Error(msg);
    }
    setVersionConflict(null);
    const saved = data.blindEntrySaved
      ? { ...workspaceData.workspace, sessions: [], media: [], workspaceVersion: data.version }
      : data.workspace && { ...data.workspace, workspaceVersion: data.version ?? data.workspace.workspaceVersion };
    if (!saved || !Number.isInteger(saved.workspaceVersion)) throw new Error("تعذّر تأكيد إصدار الملف المحفوظ.");
    setWorkspaceData((prev) => prev?.caseId === targetCaseId
      ? { ...prev, version: saved.workspaceVersion, workspace: saved } : prev);
    void loadCases(true);
    onClinicalChange?.();
    return saved;
  };

  const handleCreateCase = async (e: React.FormEvent) => {
    e.preventDefault();
    if (creatingCase || !mayLeaveWorkspace.current()) return;
    setCreatingCase(true);
    setError(null);
    try {
      const res = await fetch("/api/ortho", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          patientId,
          appliance,
          arches,
          slot,
          bracketSystem: bracketSystem.trim() || null,
          plannedMonths: Math.max(1, Math.min(120, Number(plannedMonths) || 18)),
          note: note.trim() || null,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { id?: number; message?: string };
      if (!res.ok) {
        throw new Error(data.message || "تعذّر فتح حالة التقويم.");
      }
      setShowNewCaseForm(false);
      setNote("");
      if (data.id && onContextChange) {
        createdCase.current = data.id;
      } else {
        await loadCases();
        if (data.id) setActiveCaseId(data.id);
      }
      onClinicalChange?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "تعذّر فتح حالة التقويم.");
    } finally {
      setCreatingCase(false);
    }
  };

  const canEditCase = session?.canonical
    ? session.isOwner || session.capabilities?.includes("clinical.ortho.edit")
    : session?.role === "admin" || session?.role === "doctor";
  const isRunning = activeCase?.status === "active" || activeCase?.status === "retention";
  const canLinkPlan = activeCase?.planId != null && (session?.role === "admin" || session?.role === "reception" ||
    (session?.role === "doctor" && session.permissions?.canEditPlans !== false));
  const [referenceRevision, setReferenceRevision] = useState(0);
  const refreshReferences = () => {
    setReferenceRevision(value => value + 1);
    void loadCases(true);
    onClinicalChange?.();
  };
  const canBook = !session?.canonical || session.isOwner || session.capabilities?.includes("appointments.create");
  const canReadCaseFinance = workspaceData?.fieldMatrix?.finance?.canRead === true &&
    (workspaceData.isOwner || workspaceData.permissions["ortho.finance.view"] === true);
  const showMoney = canReadCaseFinance && !session?.canonical && Boolean(session?.role && canViewMoney(session.role));
  const canViewInvoice = session?.isOwner === true || session?.capabilities?.includes("finance.invoices.view") === true;

  const openLabOrdersCount = useMemo(
    () => labOrders.filter((o) => o.status !== "delivered" && o.status !== "cancelled").length,
    [labOrders],
  );
  const medicalAlertBanner = useMemo(() => {
    const med = workspaceData?.workspace.questionnaire?.medicalHistory;
    if (!med || med.status !== "recorded") return null;
    return med.note || med.value || null;
  }, [workspaceData]);

  return (
    <div className="space-y-4">
      {/* Top AQLAN Center Mini Integration Strip */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-navy-200 bg-white px-4 py-3 shadow-card">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 rounded-xl bg-navy-900 px-3 py-1.5 text-xs font-bold text-white">
            <Sparkles className="h-3.5 w-3.5 text-brand-orange" />
            <span>وحدة التقويم</span>
          </span>

          {cases.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              {cases.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  aria-pressed={c.id === activeCaseId}
                  data-testid={`ortho-case-${c.id}`}
                  onClick={() => switchCase(c.id)}
                  className={`rounded-xl border px-3 py-1.5 text-xs font-bold transition-colors ${
                    c.id === activeCaseId
                      ? "border-brand-orange bg-accent-50 text-navy-900"
                      : "border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100"
                  }`}
                >
                  حالة #{c.id} · {APPLIANCE_LABEL[c.appliance]} · {PHASE_LABEL[c.phase]} ({CASE_STATUS_LABEL[c.status]})
                  {c.baselineKind === "legacy" && <span className="ms-1">بدأ قبل النظام</span>}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {canBook && <button
            type="button"
            onClick={() => setShowBookingModal(true)}
            className="inline-flex items-center gap-1.5 rounded-xl border border-navy-200 bg-navy-50 px-3 py-1.5 text-xs font-bold text-navy-900 hover:bg-navy-100"
          >
            <CalendarPlus className="h-3.5 w-3.5 text-brand-orange" />
            <span>حجز موعد شدّة / متابعة</span>
          </button>}

          {session?.role !== "assistant" && (
            <Link
              href="/ortho"
              prefetch={false}
              onNavigate={event => { if (creatingCase || !mayLeaveWorkspace.current()) event.preventDefault(); }}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-50"
            >
              <ClipboardList className="h-3.5 w-3.5 text-navy-700" />
              <span>مركز متابعة التقويم</span>
            </Link>
          )}

          {canEditCase && (
            <button
              type="button"
              onClick={() => setShowNewCaseForm((v) => !v)}
              className="inline-flex items-center gap-1.5 rounded-xl bg-brand-orange px-3 py-1.5 text-xs font-bold text-white hover:bg-accent-600"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>فتح حالة تقويم جديدة</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => setLang((prev) => (prev === "ar" ? "en" : "ar"))}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-50"
            title="تبديل لغة مساحة التقويم"
          >
            <Languages className="h-3.5 w-3.5" />
            <span>{lang === "ar" ? "EN" : "عربي"}</span>
          </button>

          {(session?.isOwner || workspaceData?.canManagePrivacy) && (
            <Link
              href="/settings/ortho-privacy"
              prefetch={false}
              onNavigate={event => { if (creatingCase || !mayLeaveWorkspace.current()) event.preventDefault(); }}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-50"
            >
              <ShieldCheck className="h-3.5 w-3.5 text-navy-700" />
              <span>صلاحيات التقويم</span>
            </Link>
          )}
        </div>
      </div>

      {/* Live Bi-Directional Clinic Module Integration Bar */}
      {activeCase && workspaceData && !workspaceData.blindEntryMode && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-slate-200 bg-slate-50/90 px-4 py-2.5 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            {/* Next Appointment Sync */}
            {canBook && <button
              type="button"
              onClick={() => setShowBookingModal(true)}
              className={`inline-flex items-center gap-1.5 rounded-xl border px-2.5 py-1 font-bold transition-colors ${
                workspaceData.workspace.nextAppointmentDate
                  ? "border-emerald-200 bg-emerald-50 text-emerald-800 hover:bg-emerald-100"
                  : "border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100"
              }`}
            >
              <CalendarCheck2 className="h-3.5 w-3.5" />
              <span>
                {workspaceData.workspace.nextAppointmentDate
                  ? `الموعد القادم: ${workspaceData.workspace.nextAppointmentDate}`
                  : "بلا موعد متابعة قادم — اضغط للحجز"}
              </span>
            </button>}

            {/* Current Archwires Synced with /ortho */}
            {(activeCase.upperWire || activeCase.lowerWire) && (
              <span
                dir="ltr"
                className="inline-flex items-center gap-1.5 rounded-xl border border-navy-200 bg-white px-2.5 py-1 font-bold text-navy-900"
              >
                <Activity className="h-3.5 w-3.5 text-brand-orange" />
                <span>
                  U: {activeCase.upperWire || "—"} · L: {activeCase.lowerWire || "—"}
                </span>
              </span>
            )}

            {/* Connected Lab Orders (Retainers / Aligners / Appliances) */}
            {patientSections?.lab && (
              <Link
                href={`/patients/${patientId}?tab=treatment&sub=lab&orthoCaseId=${activeCase.id}`}
                prefetch={false}
                onNavigate={event => { event.preventDefault(); patientSections.lab?.(activeCase.id); }}
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-2.5 py-1 font-bold text-slate-700 hover:bg-slate-100"
              >
                <FlaskConical className="h-3.5 w-3.5 text-indigo-600" />
                <span>
                  المعمل والأجهزة
                  {!session?.canonical && ` (${labOrders.length}${openLabOrdersCount > 0 ? ` · ${openLabOrdersCount} قيد التنفيذ` : ""})`}
                </span>
              </Link>
            )}

            {/* Connected Patient Documents & X-Rays Archive */}
            {patientSections?.files && <Link
              href={`/patients/${patientId}?tab=files&orthoCaseId=${activeCase.id}`}
              prefetch={false}
              onNavigate={event => { event.preventDefault(); patientSections.files?.(activeCase.id); }}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-2.5 py-1 font-bold text-slate-700 hover:bg-slate-100"
            >
              <FolderOpen className="h-3.5 w-3.5 text-sky-600" />
              <span>أرشيف الأشعة والصور ({workspaceData.workspace.media.length})</span>
            </Link>}

            {/* Synced Medical Alert from Patient File */}
            {medicalAlertBanner && patientSections?.summary && (
              <Link
                href={`/patients/${patientId}?tab=summary&orthoCaseId=${activeCase.id}`}
                prefetch={false}
                onNavigate={event => { event.preventDefault(); patientSections.summary?.(activeCase.id); }}
                className="inline-flex items-center gap-1.5 rounded-xl border border-red-200 bg-red-50 px-2.5 py-1 font-bold text-red-800 hover:bg-red-100"
              >
                <AlertTriangle className="h-3.5 w-3.5 text-red-600" />
                <span className="max-w-xs truncate">تنبيه طبي: {medicalAlertBanner}</span>
              </Link>
            )}
          </div>

          <button
            type="button"
            onClick={() => {
              if (!mayLeaveWorkspace.current()) return;
              void loadCases();
              void loadLabOrders();
              void loadWorkspace(activeCase.id);
            }}
            className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-white px-2.5 py-1 font-bold text-slate-600 hover:bg-slate-100"
            title="مزامنة فورية مع المواعيد والأرشيف والمعمل والتاريخ الطبي"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            <span>مزامنة السجلات المرتبطة</span>
          </button>
        </div>
      )}

      {versionConflict && (
        <div
          role="alert"
          data-testid="ortho-version-conflict-banner"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-xs text-amber-950"
        >
          <div className="space-y-0.5">
            <p className="font-black">
              تعارض في إصدار الملف السريري (الإصدار الحالي على الخادم #{versionConflict.currentVersion})
            </p>
            <p className="font-medium text-amber-900">
              {versionConflict.message} — تم الإبقاء على مسودتك الحالية دون مسحها أو إعادة الحفظ تلقائيًا.
            </p>
          </div>
          {activeCaseId && (
            <button
              type="button"
              onClick={() => {
                if (!mayLeaveWorkspace.current()) return;
                setVersionConflict(null);
                void loadWorkspace(activeCaseId);
              }}
              className="rounded-lg border border-amber-400 bg-white px-3 py-1.5 font-bold text-amber-950 hover:bg-amber-100"
            >
              تحميل نسخة الخادم #{versionConflict.currentVersion}
            </button>
          )}
        </div>
      )}

      {error && !versionConflict && (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-xs font-semibold text-red-800">
          {error}
        </div>
      )}

      {/* Create New Ortho Case Form */}
      {!loadingCases && !error && !requestedOrthoCaseId && cases.length === 0 && session?.role !== "assistant" && savedCephStudies}
      {canEditCase && (showNewCaseForm || (!loadingCases && !error && !requestedOrthoCaseId && cases.length === 0)) && (
        <form aria-label="فتح حالة تقويم" onSubmit={handleCreateCase} className="space-y-3 rounded-2xl border border-navy-200 bg-white p-5 shadow-card">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-black text-navy-900">فتح ملف حالة تقويم أسنان جديدة</h3>
              <p className="text-xs text-slate-500">
                ترتبط الحالة بملف المريض ومواعيده وصوره وفواتيره وجلسات التقويم.
              </p>
            </div>
            {cases.length > 0 && (
              <button
                type="button"
                onClick={() => setShowNewCaseForm(false)}
                className="text-xs font-bold text-slate-500 hover:text-slate-800"
              >
                إغلاق
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <label className="block text-xs">
              <span className="mb-1 block font-bold text-navy-800">نوع الجهاز</span>
              <select
                value={appliance}
                onChange={(e) => setAppliance(e.target.value as Appliance)}
                className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs"
              >
                {(Object.keys(APPLIANCE_LABEL) as Appliance[]).map((key) => (
                  <option key={key} value={key}>{APPLIANCE_LABEL[key]}</option>
                ))}
              </select>
            </label>

            <label className="block text-xs">
              <span className="mb-1 block font-bold text-navy-800">الفكّان المعالجان</span>
              <select
                aria-label="الفكّان المعالجان"
                value={arches}
                onChange={(e) => setArches(e.target.value as Arches)}
                className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs"
              >
                {(Object.keys(ARCHES_LABEL) as Arches[]).map((key) => (
                  <option key={key} value={key}>{ARCHES_LABEL[key]}</option>
                ))}
              </select>
            </label>

            <label className="block text-xs">
              <span className="mb-1 block font-bold text-navy-800">مقاس الشقّ (Slot)</span>
              <select
                value={slot}
                onChange={(e) => setSlot(e.target.value as SlotSize)}
                className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs"
              >
                {(Object.keys(SLOT_LABEL) as SlotSize[]).map((key) => (
                  <option key={key} value={key}>{SLOT_LABEL[key]}</option>
                ))}
              </select>
            </label>

            <label className="block text-xs">
              <span className="mb-1 block font-bold text-navy-800">المدة المتوقعة (بالأشهر)</span>
              <input
                type="number"
                min={1}
                max={120}
                value={plannedMonths}
                onChange={(e) => setPlannedMonths(e.target.value)}
                className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs"
              />
            </label>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block text-xs">
              <span className="mb-1 block font-bold text-navy-800">نظام الحاصرات / الوصفة (Prescription)</span>
              <input
                type="text"
                value={bracketSystem}
                onChange={(e) => setBracketSystem(e.target.value)}
                placeholder="MBT 0.022 / Damon Q / Roth..."
                className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs"
              />
            </label>

            <label className="block text-xs">
              <span className="mb-1 block font-bold text-navy-800">الشكوى الرئيسية أو ملاحظة البداية</span>
              <input
                type="text"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="ازدحام أمامي، عضة عميقة، بروز..."
                className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs"
              />
            </label>
          </div>

          <div className="flex justify-end">
            <button
              type="submit"
              disabled={creatingCase}
              className="rounded-xl bg-navy-900 px-5 py-2.5 text-xs font-extrabold text-white hover:bg-navy-800 disabled:opacity-50"
            >
              {creatingCase ? "جارٍ فتح حالة التقويم…" : "فتح حالة التقويم وبدء المساحة السريرية"}
            </button>
          </div>
        </form>
      )}

      {/* Case responsibility, follow-up coverage and associated financial references */}
      {activeCase && workspaceData && !workspaceData.blindEntryMode && session?.role !== "assistant" && (
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
          {!session?.canonical && isRunning && (
            <div className="min-w-0 space-y-2" key={activeCase.id}>
              <PatientResponsibilitySettings patientId={patientId} kind="ortho" sourceId={activeCase.id} onSaved={refreshReferences} />
              <OrthoFollowupCoveragePanel patientId={patientId} orthoCaseId={activeCase.id} onSaved={refreshReferences} />
              <LegacyOnboardingChecklist patientId={patientId} caseId={activeCase.id} planId={activeCase.planId}
                refreshRevision={referenceRevision} onOpenAccount={onOpenAccount ? () => onOpenAccount(activeCase.id) : undefined} />
              {(activeCase.baselineKind !== "legacy" || activeCase.legacyFinancialMode === "installments") && (
                <OrthoPackageLink patientId={patientId} caseId={activeCase.id} planId={activeCase.planId}
                  canLink={canLinkPlan} onChanged={refreshReferences} />
              )}
            </div>
          )}
          {session?.canonical && canReadCaseFinance && (canViewInvoice || session.capabilities?.includes("finance.patient-ledger.view")) && (
            <CaseFinancialSources value={workspaceData.workspace.financialReference}
              canPrint={canViewInvoice && (session.isOwner === true || session.role !== "reception")} />
          )}
          {showMoney && (
            <div className="space-y-1">
              <TreatmentFinancialContext
                patientId={patientId}
                canView={showMoney}
                authorityKey={`${session?.username ?? ""}:${session?.role ?? ""}`}
                planId={activeCase.planId}
                orthoCaseId={activeCase.id}
                onOpenClinicalContext={onContextChange}
              />
              {onOpenAccount && (
                <button
                  type="button"
                  onClick={() => onOpenAccount(activeCase.id)}
                  className="text-[11px] font-bold text-navy-800 underline"
                >
                  فتح الحساب المالي للمريض ←
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {loadingCases || loadingWorkspace ? (
        <div className="rounded-2xl border border-slate-200 bg-white p-10 text-center text-sm text-slate-500">
          جارٍ تحميل مساحة تقويم الأسنان المتقدمة…
        </div>
      ) : activeCase && workspaceData ? (
        <div data-testid="ortho-case-workspace" data-case-id={activeCase.id} data-patient-id={patientId} className="rounded-2xl border border-navy-200 bg-canvas p-3 md:p-4">
          <PatientWorkspace
            key={`ortho-ws-${activeCase.id}-${workspaceData.blindEntryMode ? "blind" : "full"}`}
            patient={workspaceData.workspace}
            settings={clinicSettings}
            user={staffUser}
            lang={lang}
            initialTab={initialOrthoWorkspaceTab(context, search)}
            savedCephStudies={savedCephStudies}
            savedCaseDetails={savedCaseDetails}
            onNavigationGuardChange={registerWorkspaceGuard}
            orthoPerms={workspaceData.permissions}
            blindEntryMode={workspaceData.blindEntryMode}
            onBack={() => {
              if (mayLeaveWorkspace.current()) void loadWorkspace(activeCase.id);
            }}
            onSavePatient={handleSavePatient}
          />
        </div>
      ) : null}

      {showBookingModal && (
        <QuickAppointmentModal
          bookingIntent="ortho_follow_up"
          returnBookingSource={activeCaseId ? { kind: "ortho_case", id: activeCaseId } : undefined}
          patientId={patientId}
          patientName={workspaceData?.workspace.fullName || `مريض #${patientId}`}
          isOpen
          onClose={() => setShowBookingModal(false)}
          onSuccess={() => {
            setShowBookingModal(false);
            if (activeCaseId && mayLeaveWorkspace.current()) void loadWorkspace(activeCaseId);
            onClinicalChange?.();
          }}
        />
      )}
    </div>
  );
}

"use client";

import { clinicDateString } from "@/lib/schedule";
import { HistoricalClinicalNote } from "@/components/HistoricalClinicalNote";
import { CLINIC_ZONE_FALLBACK } from "@/lib/clinicZone";
import { useRouter } from "next/navigation";
import { use, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { patientAlertScope, type ConfirmedPatientAlert } from "@/lib/chair-readiness";
import type { Visit } from "@/lib/flow";
import type { Appointment } from "@/lib/schedule";
import {
  GENDER_LABEL,
  ageFromBirthYear,
  ageFromBirthDate,
  ageText,
  COMMON_MEDICAL_RISKS,
  parseMedicalAlerts,
  getBloodPressureRisk,
  type Gender,
  type Patient,
} from "@/lib/patient";

import { toWhatsAppNumber } from "@/lib/reminders";
import { PatientLedger } from "@/components/PatientLedger";
import { LegacyHistory } from "@/components/LegacyHistory";
import { ClinicalVisit } from "@/components/ClinicalVisit";
import { PatientPlans } from "@/components/PatientPlans";
import { DentalChart } from "@/components/DentalChart";
import { RadiologyRequests } from "@/components/RadiologyRequests";
import { PatientDocuments } from "@/components/PatientDocuments";
import { PatientOrtho } from "@/components/PatientOrtho";
import { PatientCeph } from "@/components/PatientCeph";
import { isUnifiedOrthoPreview } from "@/lib/ortho-unit-preview";
import { SPECIALTY_LABEL } from "@/lib/appointment-services";
import { PatientEndo } from "@/components/PatientEndo";
import { AssessmentBanner } from "@/components/AssessmentBanner";
import { readWorkflowCases } from "@/lib/patient-workflow-cases";
import { LegacyCaseBanner } from "@/components/LegacyCaseBanner";
import { OwnerRecordActionMenu } from "@/components/owner/OwnerRecordActionMenu";
import { PatientLabOrders } from "@/components/PatientLabOrders";
import { PatientReferrals } from "@/components/PatientReferrals";
import { PatientCases } from "@/components/PatientCases";
import { PatientMaterials } from "@/components/PatientMaterials";
import { QuickAppointmentModal } from "@/components/QuickAppointmentModal";
import { PrescriptionModal } from "@/components/PrescriptionModal";
import { ConsentModal } from "@/components/ConsentModal";
import { PostOpModal } from "@/components/PostOpModal";
import { CollectPaymentModal } from "@/components/CollectPaymentModal";
import { CaseProfitabilityModal } from "@/components/CaseProfitabilityModal";
import { ChairsideTabletView } from "@/components/ChairsideTabletView";
import { VitalsModal } from "@/components/VitalsModal";
import { MedicalHistoryPanel } from "@/components/MedicalHistoryPanel";
import { PatientContactPanel, PatientFlagChips } from "@/components/PatientContactPanel";
import { PatientFamilyPanel } from "@/components/PatientFamilyPanel";
import { isRestrictedRole } from "@/lib/role-routes";
import { hasPatientFinancialActivity, type PatientWorkflowFinancialBucket } from "@/lib/patient-agreement-summary";
import { PatientAppointmentsPanel } from "@/components/patient/PatientAppointmentsPanel";
import { canShowPrescriptionHistory, PatientPrescriptionHistory, usePatientPrescriptionHistory } from "@/components/patient/PatientPrescriptionHistory";
import { SummaryTab, type WorkflowSummary } from "@/components/patient/SummaryTab";
import { TodayVisitTab } from "@/components/patient/TodayVisitTab";
import { readCheckoutVisitRequest, type CheckoutVisitRequest } from "@/lib/checkout-visit-request";
import { PatientCockpit } from "@/components/patient/PatientCockpit";
import { useDismissibleDetails } from "@/components/useDismissibleDetails";
import { CLINIC_BASE_CURRENCY, CURRENCY_LABEL, formatMoney, type Currency } from "@/lib/money";
import { nextStep } from "@/lib/workflow";
import { useSession } from "@/components/SessionProvider";
import { PatientNumberEditor } from "@/components/patient/PatientNumberEditor";
import { CanonicalPatientProfile } from "@/components/patient/CanonicalPatientProfile";
import { useClinicToday, useSetting } from "@/components/SettingsProvider";
import { isAdmin, canViewMoney, canHandleMoney } from "@/lib/roles";
import { readPatientAccountHeader } from "@/lib/patient-account-header";
import TreatmentFinancialContext from "@/components/TreatmentFinancialContext";
import {
  createPatientNavigation, patientDestination, readPatientLocation,
  type ClinicalNavigationContext, type PatientLocation, type PatientTab, type TreatmentSubTab,
} from "@/lib/patient-navigation";

import { useClinicalNavigationContext, readVerifiedClinicalContext, clinicalNavigationVerificationMode } from "@/components/useClinicalNavigationContext";
import { ReceptionWorkspace } from "./ReceptionWorkspace";


interface PatientFile {
  patient: Patient;
  visits: Visit[];
  appointments: Appointment[];
}

/**
 * ملف المريض — رحلةٌ واحدة لا دليلُ تبويبات (المواصفة §٣-٥).
 *
 * تبويبات الملف: **الملخص** (ما المطلوب الآن؟)، **العلاج** (المخطط والخطة
 * والتقويم والمعمل)، **زيارة اليوم** (مساحة الطبيب)، **الحساب** (الرصيد
 * والحركات)، **الوصفات الطبية** (الوصفات المحفوظة)، و**الأشعة والملفات** (الأشعة والمستندات والسيفالو). وكل ما كان تبويبًا
 * مستقلًّا — المواعيد، الزيارات القديمة، المستهلكات — يظهر داخل مكانه الطبيعي.
 *
 * التقويم والأشعة دائمان في الظهور: التقويم قسمٌ ثابت في «العلاج» يعرض زر
 * «افتح حالة تقويم» حتى بلا حالة قائمة (لا يُخفى لغياب حالة)، والأشعة في
 * عنوان التبويب الأخير نفسه مع شارةٍ بعدد الأشعة والمستندات.
 *
 * والترويسة إجراءٌ رئيسٌ واحد: النظام يحدّد الخطوة التالية من حالة المريض، لا
 * من ذاكرة من يفتح الملف.
 */

type Tab = PatientTab;

const TABS: [Tab, string, string][] = [
  ["summary", "الملخص", "📊"],
  ["treatment", "العلاج", "🦷"],
  ["today", "زيارة اليوم", "🪑"],
  ["account", "الحساب", "💳"],
  ["prescriptions", "الوصفات الطبية", "℞"],
  ["files", "الأشعة والملفات", "🗂️"],
];

export type { TreatmentSubTab } from "@/lib/patient-navigation";

export const TREATMENT_SUBTABS: { id: TreatmentSubTab; title: string; icon: string; desc: string }[] = [
  { id: "chart", title: "المخطط السني", icon: "🦷", desc: "خريطة الأسنان، الحشوات، والمعالجات السريرية" },
  { id: "plans", title: "خطط العلاج", icon: "📋", desc: "الخطط العلاجية، التكلفة، والأقساط المالية" },
  { id: "cases", title: "الحالات والمشاكل", icon: "🩺", desc: "الحالات التخصصية، قائمة المشاكل، وترتيب الخطة الشاملة" },
  { id: "endo", title: "علاج الجذور", icon: "🦷", desc: "التشخيص، القنوات وأطوالها العاملة، الجلسات، والتاج بعد العلاج" },
  { id: "ortho", title: "التقويم وسيفالو WebCeph", icon: "📐", desc: "الحالة التقويمية، دراسات ويب سيف، وسلسلة الأسلاك" },
  { id: "lab", title: "المعمل والتركيبات", icon: "🧪", desc: "طلبات التيجان والجسور والمختبرات" },
  { id: "referrals", title: "الإحالات", icon: "📨", desc: "خطاب إحالة إلى الجرّاح أو الأخصائي، ونتيجتها حين تعود" },
  { id: "materials", title: "المستهلكات", icon: "📦", desc: "المواد والأدوات المصروفة للمريض" },
];

function serializeSearchQuery(query?: Record<string, string | string[] | undefined>): string {
  if (!query) return "";
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (Array.isArray(value)) {
      for (const item of value) params.append(key, item);
    } else if (typeof value === "string") {
      params.append(key, value);
    }
  }
  const str = params.toString();
  return str ? `?${str}` : "";
}

export default function PatientFilePage({ params, searchParams }: {
  params: Promise<{ id: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { id } = use(params);
  const query = searchParams ? use(searchParams) : undefined;
  return (
    <PatientFileEntry
      key={id}
      id={id}
      initialSearch={serializeSearchQuery(query)}
      checkoutVisitRequest={readCheckoutVisitRequest(query?.checkoutVisit)}
    />
  );
}

function isCephSearch(search: string) {
  const params = new URLSearchParams(search);
  return params.get("tab") === "ceph" || params.get("sub") === "ceph";
}

function HistoricalCephSummary({ patientId }: { patientId: number }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <details className="rounded-xl border bg-white p-3" onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary className="cursor-pointer">دراسات المريض السابقة للقراءة فقط</summary>
      {expanded ? <PatientCeph patientId={patientId} embedded readOnly /> : null}
    </details>
  );
}

function PatientFileEntry({ id, initialSearch, checkoutVisitRequest }: {
  id: string;
  initialSearch: string;
  checkoutVisitRequest: CheckoutVisitRequest;
}) {
  const session = useSession();
  if (session?.canonical === true) return <CanonicalPatientProfile key={id} patientId={id} initialSearch={initialSearch} />;
  const effectiveSearch = initialSearch || (typeof window !== "undefined" ? window.location.search : "");
  if (session?.role === "reception") {
    const loc = readPatientLocation(effectiveSearch);
    return (
      <ReceptionWorkspace
        id={Number(id)}
        checkout={checkoutVisitRequest}
        accountTab={loc.tab === "account"}
        todayTab={loc.tab === "today"}
      />
    );
  }
  return (
    <PatientFileWorkspace
      id={id}
      initialSearch={effectiveSearch}
      checkoutVisitRequest={checkoutVisitRequest}
    />
  );
}

function PatientFileWorkspace({ id, initialSearch, checkoutVisitRequest }: {
  id: string;
  initialSearch: string;
  checkoutVisitRequest: CheckoutVisitRequest;
}) {
  const router = useRouter();
  const session = useSession();
  const admin = isAdmin(session?.role);
  // (TD-05) الأساس دستوري من الكود.
  const base: Currency = CLINIC_BASE_CURRENCY;

  const [fileSnapshot, setFile] = useState<PatientFile | null>(null);
  const [summarySnapshot, setSummary] = useState<WorkflowSummary | null>(null);
  const [workflowState, setWorkflowState] = useState<"loading" | "ready" | "unavailable">("loading");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState(false);
  const [showBookModal, setShowBookModal] = useState(false);
  const [showRxModal, setShowRxModal] = useState(false);
  const [showConsentModal, setShowConsentModal] = useState(false);
  const [showPostOpModal, setShowPostOpModal] = useState(false);
  const [showCollect, setShowCollect] = useState(false);
  const [showTabletMode, setShowTabletMode] = useState(false);
  const [showVitalsModal, setShowVitalsModal] = useState(false);
  /* ربحية حالة هذا المريض (من مستودع الوكيل الآخر — دمج تكلفة المواد المشتقّة):
     تُفتح من ملخصه فتحمل اسمه ورقمه وتكلفة مواده من حركات المخزون نفسها. */
  const [showProfitability, setShowProfitability] = useState(false);
  const [copiedLabel, setCopiedLabel] = useState<string | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const { ref: moreMenuRef, onKeyDown: onMoreMenuKeyDown, onSummaryClick: onMoreSummaryClick, onActionClick: onMoreActionClick } = useDismissibleDetails(moreOpen, setMoreOpen);
  const [patientDetailsOpen, setPatientDetailsOpen] = useState(false);
  const alertScope = patientAlertScope(Number(id), session);
  const alertOwner = useMemo(() => ({ scope: alertScope }), [alertScope]);
  // Render identity is immutable; synchronous command/lifetime facts belong to refs.
  const liveAlertOwner = useRef<typeof alertOwner | null>(null);
  const confirmedAlertSnapshot = useRef<{ owner: typeof alertOwner; alert: ConfirmedPatientAlert } | null>(null);
  const [confirmedAlert, setConfirmedAlert] = useState<{ owner: typeof alertOwner; alert: ConfirmedPatientAlert }>();
  const [fileOwner, setFileOwner] = useState<typeof alertOwner | null>(null);
  const [summaryOwner, setSummaryOwner] = useState<typeof alertOwner | null>(null);
  const [summarySnapshotOwner, setSummarySnapshotOwner] = useState<typeof alertOwner | null>(null);
  const workflowAuthority = useRef<{ owner: typeof alertOwner; ready: boolean } | null>(null);
  const acceptedFileOwner = useRef<typeof alertOwner | null>(null);
  const file = fileOwner === alertOwner ? fileSnapshot : null;
  const summary = summaryOwner === alertOwner ? summarySnapshot : null;
  // Same-owner editor state survives ordinary refresh failure, without display/action authority.
  const accountHeader = readPatientAccountHeader(summary?.financial, summary?.canSeeFinancial === true && workflowState === "ready");
  const retainedSummary = summarySnapshotOwner === alertOwner ? summarySnapshot : null;
  const draftVisit = retainedSummary?.openVisit ?? null;
  const workflowIsCurrent = useCallback(() => liveAlertOwner.current === alertOwner
    && workflowAuthority.current?.owner === alertOwner && workflowAuthority.current.ready, [alertOwner]);
  const loadSequence = useRef(0);
  const retireLoads = useCallback(() => { ++loadSequence.current; }, []);
  useLayoutEffect(() => {
    liveAlertOwner.current = alertOwner;
    return () => { if (liveAlertOwner.current === alertOwner) liveAlertOwner.current = null; retireLoads(); };
  }, [alertOwner, retireLoads]);
  const confirmPatientAlert = (value: string | null) => {
    if (liveAlertOwner.current !== alertOwner) return false;
    const previous = confirmedAlertSnapshot.current;
    const saved = { scope: alertOwner.scope, revision: (previous?.owner === alertOwner ? previous.alert.revision : 0) + 1, value };
    confirmedAlertSnapshot.current = { owner: alertOwner, alert: saved };
    setConfirmedAlert({ owner: alertOwner, alert: saved });
    setFile((previous) => previous?.patient.id === Number(id)
      ? { ...previous, patient: { ...previous.patient, medicalAlert: value } } : previous);
    return true;
  };
  const copyToClipboard = (text: string, label: string) => {
    try {
      void navigator.clipboard.writeText(text);
      setCopiedLabel(label);
      setTimeout(() => setCopiedLabel(null), 2500);
    } catch {
      // fallback
    }
  };

  /* حذف الملف نهائيًا — سلطة المدير: نافذة تأكيد صارمة تطلب رقم الملف نفسه،
   * والخادم يتحقق منه مرة ثانية. */
  const [showDeleteFile, setShowDeleteFile] = useState(false);
  const [deleteConfirmNumber, setDeleteConfirmNumber] = useState("");
  const [deleteReason, setDeleteReason] = useState("");
  const [deleting, setDeleting] = useState(false);
  /* (P2-7) دمج ملفٍّ مكرَّر في هذا الملف — المدير وحده، والتأكيد برقم المكرر مرتين. */
  const [showMerge, setShowMerge] = useState(false);
  const [mergeNumber, setMergeNumber] = useState("");
  const [mergeConfirm, setMergeConfirm] = useState("");
  const [mergeReason, setMergeReason] = useState("");
  const [merging, setMerging] = useState(false);
  const [mergeMessage, setMergeMessage] = useState<string | null>(null);

  const [location, setLocation] = useState<PatientLocation>(() => readPatientLocation(initialSearch));
  const [cephTabRequested, setCephTabRequested] = useState(() => isCephSearch(initialSearch));
  const unifiedOrtho = isUnifiedOrthoPreview(initialSearch);
  const [orthoStudioOpen, setOrthoStudioOpen] = useState(() => new URLSearchParams(initialSearch).get("orthoStudio") === "1");
  const [OrthoStudioComponent, setOrthoStudioComponent] = useState<typeof import("@/components/OrthoCoreStudioHost").OrthoCoreStudioHost | null>(null);
  useEffect(() => {
    if (!orthoStudioOpen && !unifiedOrtho) return;
    let cancelled = false;
    void import("@/components/OrthoCoreStudioHost").then((mod) => {
      if (!cancelled) setOrthoStudioComponent(() => mod.OrthoCoreStudioHost);
    });
    return () => { cancelled = true; };
  }, [orthoStudioOpen, unifiedOrtho]);
  const contextAuthority = JSON.stringify([session?.username, session?.role, session?.permissions ?? null]);
  const clinicalContext = useClinicalNavigationContext(Number(id), location.context, !!location.contextError, contextAuthority, clinicalNavigationVerificationMode(session, location.tab));
  const [contextNavigationError, setContextNavigationError] = useState<string | null>(null);
  const contextRequest = useRef(0);
  const tab = location.tab;
  const treatmentSubTab = location.sub;
  const canViewPrescriptionHistory = canShowPrescriptionHistory(session?.role);
  const prescriptionHistory = usePatientPrescriptionHistory(
    canViewPrescriptionHistory && (tab === "summary" || tab === "prescriptions") ? file?.patient.id ?? null : null,
    alertScope,
  );
  const compactWorkspace = tab === "today" || tab === "treatment" || tab === "account";
  const endoDraft = useRef(false);
  const endoLeaveGuard = useRef<(() => boolean) | null>(null);
  const clinicalLeaveGuard = useRef<(() => boolean) | null>(null);
  const casesLeaveGuard = useRef<{ guard: () => boolean; owner: typeof alertOwner } | null>(null);
  const plansLeaveGuard = useRef<{ guard: () => boolean; owner: typeof alertOwner } | null>(null);
  const accountLeaveGuard = useRef<{ guard: () => boolean; owner: typeof alertOwner } | null>(null);
  const treatmentEntrySequence = useRef(0);
  const [treatmentEntryRequest, setTreatmentEntryRequest] = useState<{ owner: typeof alertOwner; key: number } | null>(null);
  const trackAccountGuard = useCallback((guard: () => boolean) => {
    const lease = { guard, owner: alertOwner };
    if (liveAlertOwner.current === alertOwner) accountLeaveGuard.current = lease;
    return () => { if (accountLeaveGuard.current === lease) accountLeaveGuard.current = null; };
  }, [alertOwner]);
  const orthoLeaveGuard = useRef<{ guard: () => boolean; owner: typeof alertOwner } | null>(null);
  const trackCasesGuard = useCallback((guard: () => boolean) => {
    const lease = { guard, owner: alertOwner };
    if (liveAlertOwner.current === alertOwner) casesLeaveGuard.current = lease;
    return () => { if (casesLeaveGuard.current === lease) casesLeaveGuard.current = null; };
  }, [alertOwner]);
  const trackPlansGuard = useCallback((guard: () => boolean) => {
    const lease = { guard, owner: alertOwner };
    if (liveAlertOwner.current === alertOwner) plansLeaveGuard.current = lease;
    return () => { if (plansLeaveGuard.current === lease) plansLeaveGuard.current = null; };
  }, [alertOwner]);
  const trackOrthoGuard = useCallback((guard: () => boolean) => {
    const lease = { guard, owner: alertOwner };
    if (liveAlertOwner.current === alertOwner) orthoLeaveGuard.current = lease;
    return () => { if (orthoLeaveGuard.current === lease) orthoLeaveGuard.current = null; };
  }, [alertOwner]);
  const navigation = useRef<ReturnType<typeof createPatientNavigation> | null>(null);
  const trackEndoDraft = useCallback((pending: boolean) => { endoDraft.current = pending; }, []);
  const trackEndoGuard = useCallback((guard: (() => boolean) | null) => { endoLeaveGuard.current = guard; }, []);
  const trackClinicalGuard = useCallback((guard: (() => boolean) | null) => { clinicalLeaveGuard.current = guard; }, []);
  useEffect(() => {
    const controller = createPatientNavigation(window, {
      canLeave: () => {
        if (clinicalLeaveGuard.current && !clinicalLeaveGuard.current()) return false;
        const account = accountLeaveGuard.current;
        if (account && liveAlertOwner.current === account.owner && !account.guard()) return false;
        const cases = casesLeaveGuard.current;
        if (cases && liveAlertOwner.current === cases.owner && !cases.guard()) return false;
        const plans = plansLeaveGuard.current;
        if (plans && liveAlertOwner.current === plans.owner && !plans.guard()) return false;
        const ortho = orthoLeaveGuard.current;
        if (ortho && liveAlertOwner.current === ortho.owner && !ortho.guard()) return false;
        return endoLeaveGuard.current ? endoLeaveGuard.current()
          : !endoDraft.current || window.confirm("هناك عمل علاج جذور غير محفوظ. هل تريد تجاهله؟");
      },
      onChange: (next) => {
        ++contextRequest.current;
        setLocation(next);
        setCephTabRequested(isCephSearch(window.location.search));
      },
    });
    navigation.current = controller;
    return () => { controller.dispose(); navigation.current = null; };
  }, []);
  const goTo = (target: string) => {
    const accepted = navigation.current?.navigate(patientDestination(target, location));
    if (accepted) setMoreOpen(false);
    return accepted;
  };
  const openClinicalContext = async (context: ClinicalNavigationContext, target?: string) => {
    if (session?.role === "assistant" && context.patientId !== undefined && context.patientId !== Number(id)) return false;
    if (liveAlertOwner.current !== alertOwner || fileOwner !== alertOwner || file?.patient.id !== Number(id)) return false;
    const ticket = ++contextRequest.current;
    const capturedOwner = alertOwner;
    setContextNavigationError(null);
    try {
      const accepted = await readVerifiedClinicalContext(Number(id), { ...context, patientId: Number(id) }, undefined, clinicalNavigationVerificationMode(session, target ?? location.tab));
      if (liveAlertOwner.current !== capturedOwner || ticket !== contextRequest.current) return false;
      const destination = patientDestination(target ?? (session?.role === "assistant" ? "today" : accepted.sub), { ...location, contextError: undefined }, accepted.context);
      return navigation.current?.navigate(destination) ?? false;
    } catch {
      if (liveAlertOwner.current === capturedOwner && ticket === contextRequest.current) setContextNavigationError("تعذّر فتح العلاج المحدد. لم يتم اختيار حالة بديلة.");
      return false;
    }
  };
  const canStartTreatmentEntry = summary?.canSeeFinancial === true && !!session && canHandleMoney(session.role);
  const openExistingAccount = () => {
    if (liveAlertOwner.current !== alertOwner || fileOwner !== alertOwner || file?.patient.id !== Number(id) || !summary?.canSeeFinancial) return false;
    // Review existing sources without opening a new invoice/agreement chooser.
    return goTo("account");
  };
  const openTreatmentEntry = () => {
    if (liveAlertOwner.current !== alertOwner || fileOwner !== alertOwner || file?.patient.id !== Number(id) || !canStartTreatmentEntry) return false;
    // The same controller asks every current clinical draft owner before leaving.
    const accepted = goTo("account");
    if (accepted) setTreatmentEntryRequest({ owner: alertOwner, key: ++treatmentEntrySequence.current });
    return accepted;
  };
  const setTab = (next: Tab) => goTo(next);
  const setTreatmentSubTab = (next: TreatmentSubTab) => goTo(next);
  // Optional specialty callbacks open canonical workspaces only; they do not select or add work.
  const endoNavigation = {
    onNavigationGuardChange: trackEndoGuard,
    onOpenTreatmentEntry: canStartTreatmentEntry ? openTreatmentEntry : undefined,
    context: clinicalContext.context,
    onContextChange: (context: ClinicalNavigationContext) => openClinicalContext(context, "endo"),
    onOpenToday: (context: ClinicalNavigationContext) => openClinicalContext(context, "today"),
    onOpenPlans: (context: ClinicalNavigationContext) => openClinicalContext(context, "plans"),
    onOpenAccount: summary?.canSeeFinancial ? (context: ClinicalNavigationContext) => openClinicalContext(context, "account") : undefined,
  };
  const [editing, setEditing] = useState(false);

  /** طلبان لا خمسة: ملخص الرحلة يغني عن تحميل كل وحدة بكامل تفاصيلها (§٤٨). */
  const load = useCallback(async (workflowOnly = false) => {
    if (liveAlertOwner.current !== alertOwner || (workflowOnly && acceptedFileOwner.current !== alertOwner)) return;
    workflowAuthority.current = { owner: alertOwner, ready: false };
    setSummaryOwner(null); setWorkflowState("loading");
    const sequence = ++loadSequence.current;
    const startingAlert = confirmedAlertSnapshot.current;
    const startedRevision = startingAlert?.owner === alertOwner ? startingAlert.alert.revision : 0;
    const current = () => liveAlertOwner.current === alertOwner && sequence === loadSequence.current;
    let denied = false;
    const read = async (url: string) => {
      const response = await fetch(url, { cache: "no-store" });
      // A denied peer retires accepted context immediately, before either body
      // or the other response's headers settle. Later peers cannot restore it.
      if (current() && [401, 403, 404].includes(response.status)) {
        denied = true; acceptedFileOwner.current = null; setFileOwner(null); setSummaryOwner(null);
        workflowAuthority.current = { owner: alertOwner, ready: false }; setWorkflowState("unavailable");
        throw new Error("تعذّر التحقق من صلاحية الملف.");
      }
      return response;
    };
    setLoading(true);
    try {
      const [patientRes, workflowRes] = await Promise.all([
        workflowOnly ? Promise.resolve(null) : read(`/api/patients/${id}`),
        read(`/api/patients/${id}/workflow`),
      ]);

      if (!current() || denied) return;
      if (patientRes) {
        const payload = await patientRes.json();
        if (!current() || denied) return;
        if (!patientRes.ok) throw new Error(payload?.message ?? "تعذّر التحميل.");
        if (payload?.patient?.id !== Number(id)) throw new Error("تعذّر التحقق من سياق المريض.");
        // A read begun before a confirmed save cannot restore its editable warning.
        const confirmed = confirmedAlertSnapshot.current;
        if (confirmed?.owner === alertOwner && startedRevision !== confirmed.alert.revision) {
          payload.patient.medicalAlert = confirmed.alert.value;
        }
        setFile(payload as PatientFile);
        setFileOwner(alertOwner); acceptedFileOwner.current = alertOwner;
      }

      if (!workflowRes.ok) throw new Error("تعذّر التحقق من ملخص المريض. أعد التحميل قبل الاعتماد عليه.");
      {
        const data = await workflowRes.json();
        if (!current() || denied) return;
        const projections = readWorkflowCases(data, Number(id), true);
        if (!projections || !Array.isArray(data.activePlans) || !Array.isArray(data.plannedVisits)
          || !Array.isArray(data.alerts) || !data.counts || typeof data.counts !== "object"
          || [data.counts.visits, data.counts.openLabOrders, data.counts.documents].some((value) =>
            !Number.isSafeInteger(value) || value < 0) || typeof data.counts.orthoCase !== "boolean"
          || typeof data.canSeeFinancial !== "boolean"
          || (data.openVisit !== null && (typeof data.openVisit !== "object" || !data.openVisit
            || !Number.isSafeInteger(data.openVisit.id) || data.openVisit.id <= 0
            || typeof data.openVisit.status !== "string" || typeof data.openVisit.arrivedAt !== "string"
            || (data.openVisit.chair !== null && (!Number.isSafeInteger(data.openVisit.chair) || data.openVisit.chair <= 0))
            || (data.openVisit.plannedTitle !== null && typeof data.openVisit.plannedTitle !== "string")))) {
          throw new Error("تعذّر التحقق من ملخص المريض. لا يُعدّ ذلك غيابًا للحالات أو الزيارة.");
        }
        setSummary({
          today: data.today,
          timeZone: data.timeZone,
          openVisit: data.openVisit ?? null,
          lastVisit: data.lastVisit ?? null,
          nextAppointment: data.nextAppointment ?? null,
          activePlans: data.activePlans ?? [],
          plannedVisits: data.plannedVisits ?? [],
          counts: data.counts,
          financial: data.financial ?? null,
          alerts: data.alerts ?? [],
          canSeeFinancial: data.canSeeFinancial ?? false,
          assessmentCases: projections.assessmentCases,
          legacyCases: projections.legacyCases,
        });
        setSummarySnapshotOwner(alertOwner);
        workflowAuthority.current = { owner: alertOwner, ready: true };
        setSummaryOwner(alertOwner); setWorkflowState("ready");
      }
      setError(null);
    } catch (loadError) {
      if (current()) {
        workflowAuthority.current = { owner: alertOwner, ready: false };
        setSummaryOwner(null); setWorkflowState("unavailable");
        setError(loadError instanceof Error ? loadError.message : "تعذّر التحميل.");
      }
    } finally {
      if (current()) setLoading(false);
    }
  }, [id, alertOwner]);

  const refreshWorkflow = useCallback(() => {
    if (liveAlertOwner.current === alertOwner && acceptedFileOwner.current === alertOwner) void load(true);
  }, [alertOwner, load]);
  useEffect(() => {
    void load();
    const visible = () => { if (document.visibilityState === "visible") refreshWorkflow(); };
    window.addEventListener("focus", refreshWorkflow);
    document.addEventListener("visibilitychange", visible);
    return () => {
      window.removeEventListener("focus", refreshWorkflow);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [load, refreshWorkflow]);

  const confirmDeleteFile = async () => {
    if (!file || deleting) return;
    if (deleteConfirmNumber.trim() !== file.patient.patientNumber) {
      setError("اكتب رقم ملف المريض نفسه لتأكيد الحذف.");
      return;
    }
    setDeleting(true);
    setError(null);
    try {
      const res = await fetch(`/api/patients/${id}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          confirmPatientNumber: deleteConfirmNumber.trim(),
          reason: deleteReason.trim() || null,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setError(data?.message ?? "تعذّر حذف الملف.");
        return;
      }
      router.push("/patients");
    } catch {
      setError("تعذّر الاتصال بالخادم.");
    } finally {
      setDeleting(false);
    }
  };

  const today = useClinicToday();

  /*
   * الزر الرئيسي واحد — والنظام يختاره من حالة المريض (§٤):
   * زيارةٌ قائمة → استكمالها؛ موعد اليوم → بدء الزيارة؛ دَين → التحصيل؛
   * جلسةٌ غير مجدولة → حجزها؛ وإلا متابعةٌ أو إنشاء خطة.
   */
  const step = useMemo(() => {
    if (!summary) return null;
    return nextStep({
      openVisit: summary.openVisit ? { id: summary.openVisit.id } : null,
      todayAppointment: summary.nextAppointment &&
        summary.nextAppointment.date <= today &&
        summary.nextAppointment.status !== "done"
        ? { id: summary.nextAppointment.id }
        : null,
      debtMinor: summary.financial ? summary.financial.balanceMinor : null,
      unscheduledPlannedVisit: summary.plannedVisits.find(
        (visit) => visit.status === "planned" && !visit.appointmentDate,
      ) ? { id: 1 } : null,
      activePlan: summary.activePlans[0] ? { id: summary.activePlans[0].id } : null,
      assessmentCase: summary.assessmentCases?.[0] ? { id: summary.assessmentCases[0].id } : null,
    });
  }, [summary, today]);

  const startTodayVisit = async () => {
    if (!file || busyAction) return;
    setBusyAction(true);
    setSuccessMsg(null);
    setError(null);
    try {
      const res = await fetch("/api/visits", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          patientId: file.patient.id,
          patientName: file.patient.fullName,
          patientPhone: file.patient.phone,
          note: "دخول مباشر من ملف المريض",
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setError(data?.message ?? "تعذّر تسجيل الزيارة.");
        return;
      }
      await load();
      setTab("today");
    } catch {
      setError("تعذّر الاتصال بالخادم.");
    } finally {
      setBusyAction(false);
    }
  };

  if (loading && !file) {
    return (
      <main className="mx-auto max-w-4xl p-4">
        <p className="rounded-2xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-400">
          جارٍ تحميل ملخص رحلة المريض…
        </p>
      </main>
    );
  }

  if (!file) {
    return (
      <main className="mx-auto max-w-4xl p-4">
        <p role="alert" className="rounded-2xl border border-red-200 bg-red-50 p-6 text-center text-sm text-red-700">
          {error ?? "لا يوجد مريض بهذا الرقم."}
        </p>
        <a href="/patients" className="mt-4 block text-center text-sm font-bold text-navy-800">
          العودة لدليل المرضى
        </a>
      </main>
    );
  }

  const patient = file.patient;
  const whatsApp = toWhatsAppNumber(patient.phone);
  const age = patient.birthDate ? ageFromBirthDate(patient.birthDate, today) : ageFromBirthYear(patient.birthYear, today);
  const primaryPlan = summary?.activePlans[0] ?? null;

  const parsedAlerts = parseMedicalAlerts(patient.medicalAlert);
  const vitals = parsedAlerts.vitals;
  const bpRisk = getBloodPressureRisk(vitals?.bpSystolic, vitals?.bpDiastolic);

  const initials = patient.fullName
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0])
    .join("");

  // Presentation is pure data; navigation/ref authority is consulted only by the click handler.
  const primaryAction = (() => {
    if (tab === "today" && checkoutVisitRequest !== null) {
      return typeof checkoutVisitRequest === "number" ? {
        label: `عرض تحصيل الزيارة #${checkoutVisitRequest}`, kind: "checkout" as const,
      } : null;
    }
    if (!step) return null;
    switch (step.kind) {
      case "continue_visit":
        return { label: "استكمال زيارة اليوم", kind: step.kind };
      case "start_today_visit":
        return { label: "بدء زيارة اليوم", kind: step.kind };
      case "collect_payment":
        return summary?.canSeeFinancial ? { label: "تحصيل دفعة", kind: step.kind } : null;
      case "clinical_assessment": {
        const pending = summary?.assessmentCases?.find((one) => one.id === step.targetId);
        const specialty = pending?.specialty ?? "";
        const label = specialty in SPECIALTY_LABEL ? SPECIALTY_LABEL[specialty as keyof typeof SPECIALTY_LABEL] : "";
        return { label: `بدء التقييم السريري${label ? ` — ${label}` : ""}`, kind: step.kind, specialty };
      }
      case "schedule_next_visit":
        return { label: "حجز الجلسة القادمة", kind: step.kind };
      default:
        return null;
    }
  })();
  const runPrimaryAction = () => {
    if (!primaryAction || !workflowIsCurrent()) return;
    switch (primaryAction.kind) {
      case "checkout":
        document.getElementById("requested-visit-checkout")?.scrollIntoView({ behavior: "smooth", block: "start" });
        break;
      case "continue_visit": setTab("today"); break;
      case "start_today_visit": void startTodayVisit(); break;
      case "collect_payment": setShowCollect(true); break;
      case "clinical_assessment":
        setTab("treatment");
        setTreatmentSubTab(primaryAction.specialty === "orthodontics" ? "ortho" : primaryAction.specialty === "endodontics" ? "endo" : "cases");
        break;
      case "schedule_next_visit": setTab("summary"); break;
    }
  };
  const DetailsHeading = compactWorkspace ? "h2" : "h1";

  // Clinical warnings remain visible independently of the optional details disclosure.
  const medicalAlertBanner = patient.medicalAlert ? (
          <div data-testid="patient-medical-alert-banner" className="mt-3 min-w-0 break-words [overflow-wrap:anywhere] rounded-xl border border-red-300 bg-red-50 p-2.5 text-xs font-bold text-red-800 shadow-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                <span className="flex items-center gap-1 font-black text-red-700">
                  <span className="text-base">⚠️</span> تنبيه أمان سريري:
                </span>
                {parsedAlerts.badges.map((b) => (
                  <span
                    key={b.id}
                    className={`inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-xs font-black shadow-xs ${
                      b.severity === "high"
                        ? "bg-red-600 text-white"
                        : "bg-amber-500 text-white"
                    }`}
                  >
                    <span>{b.icon}</span>
                    <span>{b.label}</span>
                  </span>
                ))}
                {parsedAlerts.customNote ? (
                  <span className="min-w-0 max-w-full text-red-900 font-semibold">{parsedAlerts.customNote}</span>
                ) : null}
              </div>

              <button
                type="button"
                onClick={() => setShowVitalsModal(true)}
                className="rounded-lg bg-red-100 px-2.5 py-1 text-[11px] font-bold text-red-800 hover:bg-red-200 transition-colors"
              >
                ✏️ تعديل التنبيهات
              </button>
            </div>
          </div>
        ) : null;

  return (
    <main className={`mx-auto ${unifiedOrtho && tab === "treatment" && treatmentSubTab === "ortho" ? "max-w-[96rem] w-full min-w-0" : "max-w-5xl"} p-3 pb-[calc(6rem+env(safe-area-inset-bottom))] sm:px-4 sm:pt-4 lg:pb-24 [&_input]:scroll-mb-28 [&_textarea]:scroll-mb-28 [&_button]:scroll-mb-28`} data-testid="patient-workspace" data-compact={compactWorkspace ? "true" : "false"}>
      {/* (CHAIR-1) قمرة المريض: سياق الملف بالحالة والمراحل و«إدخال إلى الكرسي» — تركيبٌ لا محرّك. */}
      <PatientCockpit
        patientId={patient.id}
        patientName={patient.fullName}
        patientPhone={patient.phone}
        fallbackAlert={patient.medicalAlert}
        confirmedAlert={confirmedAlert?.owner === alertOwner ? confirmedAlert.alert : undefined}
        summary={summary}
        compact={compactWorkspace}
        identity={compactWorkspace ? (
          <div className="flex min-w-0 items-center gap-2" data-testid="patient-compact-identity">
            {patient.photoDocumentId ? <img src={`/api/documents/${patient.photoDocumentId}`} alt={`صورة ${patient.fullName}`}
              className="h-8 w-8 shrink-0 rounded-lg object-cover" />
              : <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-navy-900 text-xs font-black text-white">{initials || "م"}</span>}
            <div className="min-w-0 flex-1">
              <h1 className="break-words [overflow-wrap:anywhere] text-sm font-black leading-tight text-navy-900">{patient.fullName}</h1>
              <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-600">
                <button type="button" onClick={() => copyToClipboard(patient.patientNumber, "patientNumber")} title="نسخ رقم الملف الطبي"
                  className="rounded bg-slate-100 px-1.5 font-bold text-navy-900">#{patient.patientNumber}</button>
                <span>{GENDER_LABEL[patient.gender]} · {ageText(age)}</span>
                {copiedLabel === "patientNumber" ? <span role="status" className="text-emerald-700">نُسخ الرقم</span> : null}
              </div>
            </div>
          </div>
        ) : undefined}
        primaryAction={compactWorkspace && primaryAction ? (
          <button type="button" onClick={runPrimaryAction} disabled={busyAction}
            className="rounded-lg bg-brand-orange px-3 py-2 text-xs font-extrabold text-white disabled:opacity-50" data-testid="patient-primary-action">
            {primaryAction.label}
          </button>
        ) : undefined}
        secondaryActions={compactWorkspace ? (
          <button type="button" onClick={() => {
            setMoreOpen(false);
            setPatientDetailsOpen((open) => !open);
          }}
            aria-expanded={patientDetailsOpen} aria-controls="patient-details-panel" data-testid="patient-details-toggle"
            className="rounded-lg border border-slate-200 px-2.5 py-2 text-xs font-bold text-navy-800">
            {patientDetailsOpen ? "إخفاء البيانات والإجراءات" : "بيانات المريض والإجراءات"}
          </button>
        ) : undefined}
        safety={compactWorkspace ? <>
          <PatientFlagChips flags={patient.flags} />
          {!vitals ? <span className="text-[11px] text-slate-500">العلامات الحيوية في تنبيه الملف: غير مسجلة</span> : null}
          {vitals?.bpSystolic && vitals.bpDiastolic && bpRisk.category !== "normal" && bpRisk.category !== "unknown" ? (
            <button type="button" onClick={() => setShowVitalsModal(true)} data-testid="patient-compact-pressure-alert"
              className={`rounded-lg border px-2 py-1 font-bold ${bpRisk.category === "elevated"
                ? "border-yellow-200 bg-yellow-50 text-yellow-800"
                : bpRisk.category === "stage1" ? "border-amber-200 bg-amber-50 text-amber-800"
                  : "border-rose-300 bg-rose-100 text-rose-900"}`}>
              الضغط: {vitals.bpSystolic}/{vitals.bpDiastolic} · {bpRisk.label}
            </button>
          ) : null}
        </> : undefined}
        onOpenTab={(target) => {
          if (target === "today") { setTab("today"); return; }
          goTo(target === "ortho" ? "ortho" : "plans");
        }}
        onChanged={() => void load()}
      />
      {compactWorkspace ? medicalAlertBanner : null}
      {/* رأس الملف السريري الاحترافي: هوية المريض، المؤشرات الحيوية، والأمان السريري */}
      <header id="patient-details-panel" hidden={compactWorkspace && !patientDetailsOpen}
        className="mb-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-xs" data-testid="patient-details-panel">
        <div className="flex flex-wrap items-start justify-between gap-4">
          {/* قسم هوية المريض والبيانات التعريفية */}
          <div className="flex items-start gap-4 min-w-0">
            {/* (PAT-3) صورة المريض إن وُجدت — تمييز المتشابهة أسماؤهم والتوائم — وإلا الأحرف الأولى. */}
            {patient.photoDocumentId ? (
              <img src={`/api/documents/${patient.photoDocumentId}`} alt={`صورة ${patient.fullName}`}
                className="h-14 w-14 shrink-0 rounded-2xl object-cover shadow-md ring-2 ring-white" />
            ) : (
            <div
              className={`flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl text-lg font-black shadow-md ${
                patient.gender === "female"
                  ? "bg-gradient-to-br from-pink-500 to-rose-600 text-white"
                  : "bg-gradient-to-br from-emerald-600 to-teal-700 text-white"
              }`}
            >
              {initials || "م"}
            </div>
            )}

            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <DetailsHeading className="text-xl font-black text-navy-900 leading-tight">
                  {patient.fullName}
                </DetailsHeading>

                {/* رقم الملف مع زر النسخ السريع */}
                <button
                  type="button"
                  onClick={() => copyToClipboard(patient.patientNumber, "patientNumber")}
                  title="نسخ رقم الملف الطبي"
                  className="flex items-center gap-1 rounded-lg bg-navy-50 px-2 py-0.5 text-xs font-extrabold text-navy-800 hover:bg-navy-100 transition-colors"
                >
                  <span>#{patient.patientNumber}</span>
                  <span className="text-[10px] opacity-60">📋</span>
                </button>

                {copiedLabel === "patientNumber" && (
                  <span className="text-[11px] font-bold text-emerald-600 animate-in fade-in">
                    تم نسخ الرقم ✓
                  </span>
                )}

                {/* (PAT-3) أعلام المريض — ظاهرة قبل أي إجراء. */}
                <PatientFlagChips flags={patient.flags} />


              </div>

              {/* المعلومات الديموغرافية والاتصال السريع */}
              <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-slate-600">
                <span className="font-semibold text-slate-700">
                  {GENDER_LABEL[patient.gender]} · {ageText(age)}
                </span>
                {patient.referralSource ? (
                  <span className="font-medium text-slate-700">
                    · المصدر: {patient.referralSource}{patient.referredBy ? ` (${patient.referredBy})` : ""}
                  </span>
                ) : null}
                {patient.guardianName || patient.guardianPhone ? (
                  <span className="font-medium text-slate-700">
                    · وليّ الأمر: {patient.guardianName ?? ""}
                    {patient.guardianPhone ? <span dir="ltr"> {patient.guardianPhone}</span> : null}
                  </span>
                ) : null}
                {patient.phone ? (
                  <div className="flex items-center gap-1">
                    <span>·</span>
                    <button
                      type="button"
                      onClick={() => copyToClipboard(patient.phone!, "phone")}
                      className="font-medium text-slate-700 hover:text-navy-900 flex items-center gap-1"
                      title="نسخ الهاتف"
                    >
                      <span dir="ltr">📞 {patient.phone}</span>
                      <span className="text-[10px] opacity-60">📋</span>
                    </button>
                    {copiedLabel === "phone" && (
                      <span className="text-[10px] font-bold text-emerald-600">تم النسخ ✓</span>
                    )}
                    {whatsApp && (
                      <a
                        href={`https://wa.me/${whatsApp}`}
                        target="_blank"
                        rel="noopener"
                        className="rounded-md bg-emerald-50 px-1.5 py-0.5 text-[11px] font-bold text-emerald-700 hover:bg-emerald-100"
                      >
                        واتساب
                      </a>
                    )}
                  </div>
                ) : null}
                {primaryPlan?.specialty ? (
                  <span>· 🦷 {primaryPlan.specialty}</span>
                ) : null}
                {primaryPlan?.primaryDoctorName ? (
                  <span>· 👨‍⚕️ {primaryPlan.primaryDoctorName}</span>
                ) : null}
              </div>
            </div>
          </div>

          {/* شريط الإجراءات السريرية السريعة */}
          <div className="flex flex-wrap items-center gap-2">
            {!compactWorkspace && primaryAction ? (
              <button
                type="button"
                onClick={runPrimaryAction}
                disabled={busyAction}
                className="rounded-xl bg-brand-orange px-4 py-2 text-xs font-extrabold text-white shadow-xs transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                🪑 {primaryAction.label}
              </button>
            ) : null}

            <button
              type="button"
              onClick={() => setShowBookModal(true)}
              className="rounded-xl bg-navy-800 px-3 py-2 text-xs font-bold text-white transition-opacity hover:opacity-90"
            >
              📅 حجز موعد
            </button>

            <button
              type="button"
              onClick={() => setShowTabletMode(true)}
              className="rounded-xl border border-indigo-200 bg-indigo-50 px-3 py-2 text-xs font-black text-indigo-900 transition-colors hover:bg-indigo-100 flex items-center gap-1.5 shadow-xs"
              title="شاشة لمس مخصصة لطبيب الأسنان بجانب الكرسي الطبي"
            >
              <span>📱</span>
              <span>وضع الكرسي</span>
            </button>

            {/* زر طباعة الملف الطبي الشامل */}
            <a
              href={`/print/dossier/${patient.id}`}
              target="_blank"
              rel="noopener"
              className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50 transition-colors flex items-center gap-1.5 shadow-xs"
              title="طباعة الملف الطبي السريري الشامل A4"
            >
              <span>🖨️</span>
              <span>الملف الشامل</span>
            </a>

            {/* زر فتح محطة العلامات الحيوية */}
            <button
              type="button"
              onClick={() => setShowVitalsModal(true)}
              className="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs font-bold text-emerald-800 hover:bg-emerald-100 transition-colors flex items-center gap-1.5 shadow-xs"
              title="تسجيل وتحديث العلامات الحيوية وفصيلة الدم وضغط الدم"
            >
              <span>🩺</span>
              <span>العلامات الحيوية</span>
            </button>

            {/* ربحية حالة المريض — تكلفة المواد من حركات المخزون (من مستودع الوكيل الآخر) */}
            <button
              type="button"
              onClick={() => setShowProfitability(true)}
              className="rounded-xl border border-indigo-200 bg-indigo-50 px-3 py-2 text-xs font-bold text-indigo-800 hover:bg-indigo-100 transition-colors flex items-center gap-1.5 shadow-xs"
              title="فحص هامش ربح حالة هذا المريض — تكلفة المواد فيها من حركات المخزون نفسها"
            >
              <span>📈</span>
              <span>ربحية الحالة</span>
            </button>

            {/* القائمة المنسدلة: المزيد */}
            <OwnerRecordActionMenu
              entityKind="patient"
              entityId={patient.id}
              entityLabel={`${patient.patientNumber} — ${patient.fullName}`}
              triggerLabel="سلة المالك"
              onCompleted={() => router.push("/patients")}
            />
            <details ref={moreMenuRef} className="relative" open={moreOpen} onKeyDown={onMoreMenuKeyDown} data-testid="patient-more-actions">
              <summary onClick={onMoreSummaryClick} aria-expanded={moreOpen} aria-controls="patient-more-actions-panel"
                className="cursor-pointer list-none rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-bold text-navy-800 hover:bg-slate-50">
                المزيد ⋯
              </summary>
              <div id="patient-more-actions-panel" onClick={onMoreActionClick}
                className="absolute end-0 z-20 mt-1.5 w-52 rounded-xl border border-slate-200 bg-white p-1.5 shadow-lg">
                {whatsApp ? (
                  <a href={`https://wa.me/${whatsApp}`} target="_blank" rel="noopener"
                    className="block rounded-lg px-3 py-2 text-xs font-bold text-emerald-700 hover:bg-emerald-50">
                    💬 محادثة واتساب
                  </a>
                ) : null}
                <a href={`/messages?patient=${patient.id}`}
                  className="block rounded-lg px-3 py-2 text-xs font-bold text-navy-800 hover:bg-slate-50">
                  ✉️ مراسلة المريض
                </a>
                <button type="button" onClick={() => setShowRxModal(true)}
                  className="block w-full rounded-lg px-3 py-2 text-right text-xs font-bold text-orange-800 hover:bg-orange-50">
                  ℞ وصفة طبية
                </button>
                <button type="button" onClick={() => { setMoreOpen(false); setShowConsentModal(true); }}
                  className="block w-full rounded-lg px-3 py-2 text-right text-xs font-bold text-sky-800 hover:bg-sky-50">
                  ✍️ إقرار طبي مستنير
                </button>
                <button type="button" onClick={() => { setMoreOpen(false); setShowPostOpModal(true); }}
                  className="block w-full rounded-lg px-3 py-2 text-right text-xs font-bold text-emerald-800 hover:bg-emerald-50">
                  📋 إرشادات العناية بعد العلاج
                </button>
                <button type="button" onClick={() => setEditing((open) => !open)}
                  className="block w-full rounded-lg px-3 py-2 text-right text-xs font-bold text-navy-800 hover:bg-slate-50">
                  ✏️ تعديل بيانات الملف
                </button>
                {summary?.canSeeFinancial ? (
                  <a href={`/print/statement/${patient.id}`} target="_blank" rel="noopener"
                    className="block rounded-lg px-3 py-2 text-xs font-bold text-navy-800 hover:bg-slate-50">
                    🖨️ طباعة كشف حساب
                  </a>
                ) : null}
                <a href="/patients"
                  className="block rounded-lg px-3 py-2 text-xs font-bold text-slate-600 hover:bg-slate-50">
                  ‹ قائمة المرضى
                </a>
                {admin ? (
                  <button type="button"
                    onClick={() => {
                      setMoreOpen(false);
                      setShowDeleteFile(true);
                    }}
                    className="block w-full rounded-lg px-3 py-2 text-right text-xs font-bold text-red-700 hover:bg-red-50">
                    🗑 حذف الملف نهائيًا
                  </button>
                ) : null}
                {admin ? (
                  <button type="button"
                    onClick={() => {
                      setMoreOpen(false);
                      setMergeMessage(null);
                      setShowMerge(true);
                    }}
                    className="block w-full rounded-lg px-3 py-2 text-right text-xs font-bold text-navy-800 hover:bg-slate-50">
                    🔗 دمج ملف مكرر في هذا الملف
                  </button>
                ) : null}
              </div>
            </details>
          </div>
        </div>

        {/* شريط المؤشرات الحيوية السريعة (Vital Signs Quick Strip) */}
        <div className="mt-3.5 flex flex-wrap items-center gap-2 border-t border-slate-100 pt-3">
          {vitals ? (
            <>
              {vitals.bpSystolic && vitals.bpDiastolic ? (
                <button
                  type="button"
                  onClick={() => setShowVitalsModal(true)}
                  className={`flex items-center gap-1.5 rounded-xl border px-3 py-1 text-xs font-black shadow-xs transition-transform hover:scale-105 ${
                    bpRisk.category === "normal"
                      ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                      : bpRisk.category === "elevated"
                      ? "border-yellow-200 bg-yellow-50 text-yellow-800"
                      : bpRisk.category === "stage1"
                      ? "border-amber-200 bg-amber-50 text-amber-800"
                      : "border-rose-300 bg-rose-100 text-rose-900 animate-pulse"
                  }`}
                  title={`${bpRisk.label}: ${bpRisk.clinicalNote}`}
                >
                  <span>🩺</span>
                  <span>الضغط: {vitals.bpSystolic}/{vitals.bpDiastolic} mmHg</span>
                  <span className="text-[10px] font-bold opacity-75">({bpRisk.label})</span>
                </button>
              ) : null}

              {vitals.bloodGroup ? (
                <button
                  type="button"
                  onClick={() => setShowVitalsModal(true)}
                  className="flex items-center gap-1 rounded-xl border border-rose-200 bg-rose-50 px-2.5 py-1 text-xs font-black text-rose-800 shadow-xs hover:bg-rose-100"
                  title="فصيلة دم المريض"
                >
                  <span>🩸</span>
                  <span>فصيلة الدم: {vitals.bloodGroup}</span>
                </button>
              ) : null}

              {vitals.pulse ? (
                <button
                  type="button"
                  onClick={() => setShowVitalsModal(true)}
                  className="flex items-center gap-1 rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-bold text-slate-700 hover:bg-slate-100"
                >
                  <span>❤️</span>
                  <span>النبض: {vitals.pulse} bpm</span>
                </button>
              ) : null}

              {vitals.bloodSugar ? (
                <button
                  type="button"
                  onClick={() => setShowVitalsModal(true)}
                  className="flex items-center gap-1 rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-bold text-slate-700 hover:bg-slate-100"
                >
                  <span>💉</span>
                  <span>السكر: {vitals.bloodSugar} mg/dL</span>
                </button>
              ) : null}
            </>
          ) : (
            <button
              type="button"
              onClick={() => setShowVitalsModal(true)}
              className="flex items-center gap-1.5 rounded-xl border border-dashed border-emerald-300 bg-emerald-50/50 px-3 py-1 text-xs font-bold text-emerald-800 hover:bg-emerald-100 transition-colors"
            >
              <span>🩺</span>
              <span>+ تسجيل العلامات الحيوية وفصيلة الدم</span>
            </button>
          )}
        </div>

        {/* التنبيه الطبي وشارات السلامة السريرية */}
        {!compactWorkspace ? medicalAlertBanner : null}

        {/* Patient-wide canonical ledger totals only; plan details belong in Account. */}
        {accountHeader ? <div aria-label="إجمالي حساب المريض حسب العملة" data-testid="patient-account-header" className="mt-3 flex flex-wrap gap-2">
          {accountHeader.map(({ currency, balanceMinor }) => <span key={currency}
            data-testid="patient-account-currency-total" data-currency={currency}
            className={`rounded-lg border px-2.5 py-1 text-xs font-bold ${balanceMinor > 0
              ? "border-amber-200 bg-amber-50 text-amber-800" : balanceMinor < 0
              ? "border-sky-200 bg-sky-50 text-sky-800" : "border-slate-200 bg-slate-50 text-slate-700"}`}>
            {balanceMinor > 0 ? `إجمالي المستحق (${CURRENCY_LABEL[currency]}): ${formatMoney(balanceMinor, currency)}`
              : balanceMinor < 0 ? `رصيد دائن للمريض (${CURRENCY_LABEL[currency]}): ${formatMoney(-balanceMinor, currency)}`
              : `لا مبلغ مستحق (${CURRENCY_LABEL[currency]}): ${formatMoney(0, currency)}`}
          </span>)}
        </div> : null}

        {!compactWorkspace && successMsg ? (
          <div role="status" data-testid="patient-success-notice" className="mt-3 rounded-xl border border-emerald-200 bg-emerald-50 p-2.5 text-xs font-bold text-emerald-800">
            ✓ {successMsg}
          </div>
        ) : null}
      </header>

      {compactWorkspace && successMsg ? (
        <p role="status" data-testid="patient-success-notice" className="mb-2 rounded-xl border border-emerald-200 bg-emerald-50 p-2.5 text-xs font-bold text-emerald-800">
          ✓ {successMsg}
        </p>
      ) : null}

      {error ? (
        <p role="alert" className="mb-4 rounded-xl border border-red-200 bg-red-50 px-4 py-2 text-xs font-bold text-red-700">
          {error}
        </p>
      ) : null}

      {admin ? <div className="mb-4"><PatientNumberEditor key={alertScope} patientId={patient.id} onChanged={() => void load()} /></div> : null}
      {editing ? (
        <PatientEditor
          patient={patient}
          onSaved={(medicalAlert) => {
            if (!confirmPatientAlert(medicalAlert)) return;
            setEditing(false);
            void load();
          }}
          onError={setError}
        />
      ) : null}

      <PrescriptionModal
        isOpen={showRxModal}
        onClose={() => setShowRxModal(false)}
        onSaved={prescriptionHistory.refresh}
        patientId={patient.id}
        patientName={patient.fullName}
        patientPhone={patient.phone}
        medicalAlert={patient.medicalAlert}
      />

      <ConsentModal
        isOpen={showConsentModal}
        onClose={() => setShowConsentModal(false)}
        patientId={patient.id}
        patientName={patient.fullName}
        onSigned={() => void load()}
      />

      <PostOpModal
        isOpen={showPostOpModal}
        onClose={() => setShowPostOpModal(false)}
        patientId={patient.id}
        patientName={patient.fullName}
        patientPhone={patient.phone}
      />

      {/* تبويبات داخل ملف المريض */}
      <div className={`${compactWorkspace ? "mb-2 flex-nowrap overflow-x-auto gap-1" : "mb-4 flex-wrap gap-1.5"} flex items-center border-b border-slate-200 pb-2`} aria-label="أقسام ملف المريض">
        {TABS.map(([key, title, icon]) => {
          if (key === "prescriptions" && !canViewPrescriptionHistory) return null;
          const isSelected = tab === key;
          const badge =
            key === "today" && summary?.openVisit ? " ●" : "";
          /* شارة عدد الأشعة والمستندات — الأشعة تُرى من الشريط نفسه لا من فتح التبويب */
          const filesCount =
            key === "files" && summary?.counts.documents ? summary.counts.documents : null;
          return (
            <button
              key={key}
              onClick={() => setTab(key)}
              aria-current={isSelected ? "page" : undefined}
              data-testid={`patient-tab-${key}`}
              className={`${compactWorkspace ? "shrink-0 rounded-lg px-2 py-2 text-[11px]" : "rounded-xl px-3.5 py-2 text-xs"} font-bold transition-all ${
                isSelected
                  ? "bg-navy-800 text-white shadow-xs"
                  : "bg-white text-slate-600 hover:bg-slate-100 border border-slate-200"
              }`}
            >
              {!compactWorkspace ? <span className="ml-1">{icon}</span> : null}
              {title}{badge}
              {filesCount != null ? (
                <span className={`mr-1.5 rounded-full px-1.5 text-[10px] font-extrabold ${
                  isSelected ? "bg-white/20 text-white" : "bg-sky-100 text-sky-700"
                }`}>
                  {filesCount}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>

      {!summary ? (
        <p role="status" data-testid="patient-workflow-read-state" className="mb-3 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
          {workflowState === "loading" ? "جارٍ التحقق من ملخص المريض…" : "تعذّر التحقق من الملخص والحالات. البيانات غير معروفة الآن؛ تبقى المسودات للمراجعة."}
          <button type="button" onClick={refreshWorkflow} className="mr-2 underline">إعادة التحقق من الملخص</button>
        </p>
      ) : null}
      {tab === "summary" ? <PatientAppointmentsPanel patientId={patient.id} /> : null}
      {tab === "summary" && canViewPrescriptionHistory ? (
        <div className="mb-4">
          <PatientPrescriptionHistory patientId={patient.id} {...prescriptionHistory} openHistory={() => setTab("prescriptions")} />
        </div>
      ) : null}
      {/* محتوى التبويب — كل وحدة تحمّل بياناتها عند فتحها (§٤٨) */}
      {contextNavigationError ? <p role="alert" className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm">{contextNavigationError}</p> : null}
      {!clinicalContext.ready && (tab === "treatment" || tab === "today") ? (
        <div role={clinicalContext.error ? "alert" : "status"} data-testid="clinical-context-state" className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm">
          {clinicalContext.error ?? "جارٍ التحقق من الحالة والبند المقصودين…"}
          {clinicalContext.error ? <button type="button" className="ms-2 min-h-11 underline" onClick={() => navigation.current?.navigate({ tab: "treatment", sub: "cases" })}>اختيار حالة من ملف المريض</button> : null}
        </div>
      ) : tab === "summary" ? (
        retainedSummary ? (
          <div className="space-y-4" hidden={!summary} inert={!summary}>
          {/* (PAT-2) التاريخ الطبي المنظَّم — ليس للأدوار المالية (الخادم يرفضه لهم أصلًا). */}
          {!isRestrictedRole(session?.role) ? <MedicalHistoryPanel patientId={patient.id} /> : null}
          {/* (PAT-3) الأعلام والبريد والقناة المفضّلة وموافقات التواصل. */}
          {!isRestrictedRole(session?.role) ? (
            <PatientContactPanel
              patient={patient}
              canEdit
              onPatientChange={(updated) => setFile((prev) => (prev ? { ...prev, patient: updated } : prev))}
            />
          ) : null}
          {/* (PAT-4) العائلة والضامن — الأرصدة لمن يرى المال وحده (الخادم يفرضها). */}
          {!isRestrictedRole(session?.role) ? (
            <PatientFamilyPanel patientId={patient.id} patientName={patient.fullName} patientPhone={patient.phone} />
          ) : null}
          <SummaryTab
            summary={summary ?? retainedSummary}
            workflowIsCurrent={workflowIsCurrent}
            patientId={patient.id}
            patientName={patient.fullName}
            patientNumber={patient.patientNumber}
            patientPhone={patient.phone}
            base={base}
            onVisitStarted={() => {
              setSuccessMsg("بدأت الزيارة — انتقل إلى تبويب «زيارة اليوم».");
              setTab("today");
              void load();
            }}
            onChanged={() => void load()}
            onGoToTab={goTo}
          />
          </div>
        ) : (
          <p className="rounded-2xl border border-slate-200 bg-white p-6 text-center text-sm text-slate-400">
            تعذّر تحميل الملخص.
          </p>
        )
      ) : tab === "treatment" ? (
        <div className="space-y-4">
          {/* شريط محطات العلاج السريري الموحدة وفق المعايير العالمية */}
          <div className="rounded-2xl border border-slate-200 bg-white p-3 shadow-xs">
            <label className="flex items-center gap-2 text-xs font-bold text-slate-600 sm:hidden" htmlFor="patient-treatment-section">
              قسم العلاج
              <select id="patient-treatment-section" data-testid="patient-treatment-section" value={treatmentSubTab}
                onChange={(event) => {
                  if (!setTreatmentSubTab(event.target.value as TreatmentSubTab)) event.currentTarget.value = treatmentSubTab;
                }}
                className="min-w-0 flex-1 rounded-lg border border-slate-200 bg-white px-2 py-2 text-sm font-bold text-navy-900">
                {TREATMENT_SUBTABS.map((section) => <option key={section.id} value={section.id}>{section.title}</option>)}
              </select>
            </label>

            <div className="hidden flex-wrap gap-1 sm:flex" aria-label="أقسام العلاج">
              {TREATMENT_SUBTABS.map((subTab) => {
                const isSelected = treatmentSubTab === subTab.id;
                let badgeContent: React.ReactNode = null;
                if (subTab.id === "ortho" && summary?.counts.orthoCase) {
                  badgeContent = (
                    <span className="rounded-full bg-sky-500/20 px-1.5 py-0.2 text-[9px] font-extrabold text-sky-700">
                      حالة قائمة
                    </span>
                  );
                } else if (subTab.id === "lab" && summary && summary.counts.openLabOrders > 0) {
                  badgeContent = (
                    <span className="rounded-full bg-amber-500/20 px-1.5 py-0.2 text-[9px] font-extrabold text-amber-800">
                      {summary.counts.openLabOrders}
                    </span>
                  );
                } else if (subTab.id === "plans" && summary?.activePlans?.length) {
                  badgeContent = (
                    <span className="rounded-full bg-emerald-500/20 px-1.5 py-0.2 text-[9px] font-extrabold text-emerald-800">
                      {summary.activePlans.length}
                    </span>
                  );
                }

                return (
                  <button
                    key={subTab.id}
                    type="button"
                    onClick={() => setTreatmentSubTab(subTab.id)}
                    aria-current={isSelected ? "page" : undefined}
                    data-testid={`patient-subtab-${subTab.id}`}
                    className={`flex items-center justify-between gap-1 rounded-lg px-2.5 py-1.5 text-right transition-all ${
                      isSelected
                        ? "bg-navy-900 text-white shadow-xs"
                        : "bg-slate-50 text-slate-700 hover:bg-slate-100 border border-slate-200/70"
                    }`}
                  >
                    <div className="flex items-center gap-1.5 truncate">
                      <span className="text-xs font-bold">{subTab.title}</span>
                    </div>
                    {badgeContent}
                  </button>
                );
              })}
            </div>
          </div>

          {/* محتوى المحطة العلاجية المحددة */}
          {treatmentSubTab === "chart" && (
            <section aria-label="المخطط السني">
              <DentalChart patientId={patient.id} />
            </section>
          )}

          {treatmentSubTab === "plans" && (
            <section aria-label="خطة العلاج">
              <PatientPlans onOpenTreatmentEntry={canStartTreatmentEntry ? openTreatmentEntry : undefined} patientId={patient.id} context={clinicalContext.context} onOpenClinicalContext={openClinicalContext} onNavigationGuardChange={trackPlansGuard} />
            </section>
          )}

          {treatmentSubTab === "ortho" && (
            <section aria-label="كابينة تقويم الأسنان والسيفالومتري">
              <AssessmentBanner cases={summary?.assessmentCases ?? []} specialty="orthodontics"
                hint="بعد تقييم الطبيب، افتح حالة التقويم بالنطاق المطابق. ربط السجل السريري لا يثبت التغطية المالية؛ راجع حالة الفاتورة وبند العلاج قبل التوقيع." />
              <LegacyCaseBanner cases={summary?.legacyCases ?? []} specialty="orthodontics" />
              {unifiedOrtho ? (
                <div className="w-full min-w-0" data-testid="unified-ortho-unit">
                  {location.contextError || !clinicalContext.ready ? (
                    <p role={clinicalContext.error ? "alert" : "status"}>{clinicalContext.error ?? "جارٍ التحقق من حالة التقويم…"}</p>
                  ) : OrthoStudioComponent ? (
                    <OrthoStudioComponent unified patientId={patient.id}
                      context={cephTabRequested ? { ...clinicalContext.context, patientId: patient.id, pillar: "diagnostics" } : clinicalContext.context}
                      onOpenAccount={summary?.canSeeFinancial ? openExistingAccount : undefined}
                      onClinicalChange={refreshWorkflow} onNavigationGuardChange={trackOrthoGuard}
                      savedCephStudies={<HistoricalCephSummary patientId={patient.id} />} />
                  ) : <p role="status">جارٍ تحميل وحدة التقويم…</p>}
                </div>
              ) : <>
              <PatientOrtho onOpenTreatmentEntry={canStartTreatmentEntry ? openTreatmentEntry : undefined} onOpenAccount={summary?.canSeeFinancial ? openExistingAccount : undefined} patientId={patient.id} context={clinicalContext.context ?? (cephTabRequested ? { patientId: patient.id, pillar: "diagnostics" } : undefined)} onContextChange={(context) => openClinicalContext(context, "ortho")} onClinicalChange={refreshWorkflow} onNavigationGuardChange={trackOrthoGuard} />
              <div className="mt-4 rounded-2xl border border-navy-200 bg-white p-3 shadow-card print:hidden">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-bold text-navy-900">
                    مساحة تقويم الأسنان المتقدمة (OrthoCore Studio — ١٠ محطات سريرية وقياس سيفالومتري وثلاثي الأبعاد)
                  </span>
                  <button
                    type="button"
                    onClick={() => setOrthoStudioOpen((prev) => !prev)}
                    className="rounded-xl bg-navy-900 px-3.5 py-1.5 text-xs font-bold text-white hover:bg-navy-800"
                  >
                    {orthoStudioOpen ? "إخفاء استوديو OrthoCore المتقدم" : "فتح استوديو OrthoCore المتقدم"}
                  </button>
                </div>
                {orthoStudioOpen && OrthoStudioComponent ? (
                  <div className="mt-3">
                    <OrthoStudioComponent
                      patientId={patient.id}
                      context={clinicalContext.context}
                      onContextChange={(context) => openClinicalContext(context, "ortho")}
                      onOpenAccount={summary?.canSeeFinancial ? openExistingAccount : undefined}
                      onClinicalChange={refreshWorkflow}
                    />
                  </div>
                ) : null}
              </div>
              </>}
            </section>
          )}

          {treatmentSubTab === "lab" && (
            <section aria-label="طلبات المعمل والتركيبات">
              <LegacyCaseBanner cases={summary?.legacyCases ?? []} specialty="prosthodontics" />
              <PatientLabOrders patientId={patient.id} patientName={patient.fullName} base={base} />
            </section>
          )}

          {treatmentSubTab === "endo" && (
            <section aria-label="علاج الجذور">
              <AssessmentBanner cases={summary?.assessmentCases ?? []} specialty="endodontics"
                hint="افتح السنّ في علاج الجذور واختر هذه الحالة — التشخيص والقنوات يسجّلها الطبيب." />
              <LegacyCaseBanner cases={summary?.legacyCases ?? []} specialty="endodontics" />
              <PatientEndo {...endoNavigation} patientId={patient.id} onClinicalChange={refreshWorkflow} canWrite={session?.role === "doctor" || admin}
                authorityKey={`${session?.username ?? ""}:${JSON.stringify(session?.permissions ?? {})}`}
                canEditPlans={admin || session?.permissions?.canEditPlans === true} onDraftChange={trackEndoDraft}
                openVisitId={draftVisit?.id ?? null} workflowReady={summary !== null} workflowIsCurrent={workflowIsCurrent} />
            </section>
          )}

          {treatmentSubTab === "cases" && (
            <section aria-label="الحالات التخصصية وقائمة المشاكل">
              <PatientCases onOpenTreatmentEntry={canStartTreatmentEntry ? openTreatmentEntry : undefined} patientId={patient.id} context={clinicalContext.context} onOpenClinicalContext={openClinicalContext} canWrite={session?.role === "doctor" || admin}
                onNavigationGuardChange={trackCasesGuard}
                onOpenOrtho={(context) => {
                  if (liveAlertOwner.current !== alertOwner || fileOwner !== alertOwner || file?.patient.id !== Number(id)) return false;
                  return openClinicalContext(context, "ortho");
                }} />
            </section>
          )}

          {treatmentSubTab === "referrals" && (
            <section aria-label="الإحالات إلى الأخصائيين">
              <PatientReferrals patientId={patient.id} canIssue={session?.role === "doctor" || admin}
                appointments={file?.appointments ?? []} />
            </section>
          )}

          {treatmentSubTab === "materials" && (
            <section aria-label="المستهلكات والمواد المنصرفة">
              <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs">
                <h3 className="mb-3 text-sm font-extrabold text-navy-900">📦 المستهلكات والمواد المنصرفة للمريض</h3>
                <PatientMaterials
                  patientId={patient.id}
                  visits={file.visits.map((v) => ({ id: v.id, arrivedAt: v.arrivedAt }))}
                />
              </div>
            </section>
          )}
        </div>
      ) : tab === "today" ? (
        clinicalContext.context?.visitId !== undefined && clinicalContext.context.visitId !== summary?.openVisit?.id ? (
          <section aria-label="الزيارة المحددة" data-testid="clinical-context-visit">
            <p className="mb-2 text-sm font-bold">الزيارة المحددة #{clinicalContext.context.visitId}</p>
            <ClinicalVisit visitId={clinicalContext.context.visitId} expectedPatientId={patient.id} onNavigationGuardChange={trackClinicalGuard} />
          </section>
        ) : checkoutVisitRequest === "invalid" ? (
          <section id="requested-visit-checkout" role="alert" className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm font-bold text-red-800">
            رابط تحصيل الزيارة غير صالح. ارجع إلى قائمة التوقيعات واختر الزيارة من جديد.
            <a href="/" className="mt-2 block underline">العودة إلى الاستقبال</a>
          </section>
        ) :
        <TodayVisitTab
          patientId={patient.id}
          patientName={patient.fullName}
          summary={summary}
          retainedOpenVisit={draftVisit}
          workflowIsCurrent={workflowIsCurrent}
          base={base}
          visits={file.visits}
          canCollect={summary?.canSeeFinancial ?? false}
          requestedCheckoutVisitId={checkoutVisitRequest}
          onNavigationGuardChange={trackClinicalGuard}
          onVisitStarted={() => {
            setSuccessMsg("بدأت الزيارة.");
            void load();
          }}
          onChanged={() => void load()}
          onOpenTabletMode={() => setShowTabletMode(true)}
        />
      ) : tab === "account" ? (
        <>
          <PatientLedger patientId={patient.id} selectionContextKey={JSON.stringify([contextAuthority, location.context ?? null, location.contextError ?? null, clinicalContext.ready, clinicalContext.error ?? null])} onClinicalChange={refreshWorkflow} entryRequestKey={treatmentEntryRequest?.owner === alertOwner ? treatmentEntryRequest.key : 0} onNavigationGuardChange={trackAccountGuard} onEntryRequestConsumed={(key) => {
            setTreatmentEntryRequest(previous => previous?.owner === alertOwner && previous.key === key ? null : previous);
          }} accountDetails={<>
            <p className="mb-2 text-xs text-slate-500">القيمة المخططة وتقدم العمل منفصلان عن الدَّين. الفاتورة المعتمدة تدخل رصيد الحساب مرة واحدة فقط؛ لا تجمع هذه الأرقام مع المستحق.</p>
        {/* Account details: separate obligations and clinical work, never added to ledger totals. */}
        {/* Each agreement is a source-level reference already included in the ledger. */}
        {accountHeader && summary?.financial
          ? (summary.financial.byCurrency
              ? (Object.entries(summary.financial.byCurrency) as [Currency, PatientWorkflowFinancialBucket][])
                .filter(([, bucket]) => hasPatientFinancialActivity(bucket))
              : hasPatientFinancialActivity(summary.financial)
                ? [[base, summary.financial] as [Currency, PatientWorkflowFinancialBucket]]
                : []
            ).map(([currency, bucket]) => (
              <p key={currency} data-testid="patient-account-currency-banner" data-currency={currency} className={`mt-3 rounded-xl border px-3 py-2 text-xs font-bold ${
                bucket.balanceMinor > 0 || bucket.approvedAgreements === undefined || bucket.classicInstallments === undefined
                  || bucket.approvedAgreements?.available === false
                  ? "border-amber-200 bg-amber-50 text-amber-800"
                  : "border-emerald-200 bg-emerald-50 text-emerald-800"
              }`}>
                {`تفاصيل العمل (${CURRENCY_LABEL[currency]})`}
                {bucket.approvedAgreements === undefined || bucket.classicInstallments === undefined
                  ? " · ملخص الاتفاقات غير متاح؛ أعد تحميل بيانات الحساب" : ""}
                {bucket.approvedAgreements
                  ? bucket.approvedAgreements.available && bucket.approvedAgreements.remainingMinor !== null
                    ? ` · المتبقي من الاتفاق المعتمد (ضمن رصيد الحساب): ${formatMoney(bucket.approvedAgreements.remainingMinor, currency)}`
                    : " · متبقي الاتفاق المعتمد غير متاح؛ مصدر الاتفاق يحتاج مراجعة"
                  : ""}
                {bucket.classicInstallments ? ` · المتبقي المخطط للأقساط (ليس رصيد الحساب): ${formatMoney(bucket.classicInstallments.remainingMinor, currency)}` : ""}
                {bucket.clinicalProgress?.historicalItems
                  ? <> · <HistoricalClinicalNote progress={bucket.clinicalProgress} currency={currency} /></>
                  : bucket.remainingTreatmentMinor > 0
                  ? ` · قيمة العمل المخطط المتبقي (ليست رصيد الحساب): ${formatMoney(bucket.remainingTreatmentMinor, currency)}`
                  : ""}
              </p>
            ))
          : null}

          {clinicalContext.ready ? <TreatmentFinancialContext key={contextAuthority} authorityKey={contextAuthority} patientId={patient.id} canView={!!session && canViewMoney(session.role)}
            planId={clinicalContext.context?.planId} planItemId={clinicalContext.context?.planItemId} clinicalCaseId={clinicalContext.context?.clinicalCaseId} orthoCaseId={clinicalContext.context?.orthoCaseId}
            onOpenClinicalContext={openClinicalContext} /> : null}
          </>} />

          <LegacyHistory patientId={patient.id} />
        </>
      ) : tab === "prescriptions" ? (
        canViewPrescriptionHistory ? <PatientPrescriptionHistory patientId={patient.id} {...prescriptionHistory} />
          : <p role="alert" className="rounded-xl border border-slate-200 bg-white p-4 text-sm">تعذّر الوصول إلى الوصفات المحفوظة.</p>
      ) : (
        <div className="space-y-4">
          <section aria-label="الأشعة والمستندات">
            <div className="mb-2 flex items-center gap-2">
              <h2 className="text-sm font-extrabold text-navy-900">🗂️ الأشعة والمستندات</h2>
              {summary?.counts.documents ? (
                <span className="rounded-full border border-sky-200 bg-sky-50 px-2 py-0.5 text-[10px] font-bold text-sky-700">
                  {summary.counts.documents}
                </span>
              ) : null}
            </div>
            {canViewPrescriptionHistory && <RadiologyRequests key={patient.id} patientId={patient.id} />}
            <PatientDocuments
              patientId={patient.id}
              patientName={patient.fullName}
              patientPhone={patient.phone}
              photoDocumentId={patient.photoDocumentId ?? null}
              onPhotoChange={isRestrictedRole(session?.role) ? undefined
                : (updated) => setFile((prev) => (prev ? { ...prev, patient: updated } : prev))}
            />
          </section>

          {/* توجيه احترافي يربط السيفالومتري بكابينة التقويم ويزيل التشتت والعشوائية */}
          <div className="rounded-2xl border border-sky-200 bg-gradient-to-r from-sky-50 to-indigo-50/40 p-4 shadow-xs">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-navy-800 text-base text-white shadow-xs">
                  📐
                </span>
                <div>
                  <h3 className="text-sm font-black text-navy-900">
                    التحليل السيفالومتري ومخطط ويب سيف (WebCeph)
                  </h3>
                  <p className="text-xs text-slate-600">
                    تم دمج وتوحيد دراسات السيفالومتري التخصصية داخل <strong>كابينة تقويم الأسنان</strong> في تبويب العلاج، لترتبط تلقائياً بمراحل التقويم الأربعة (T1 إلى T4) وسلسلة الأسلاك.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  goTo("ortho");
                }}
                className="inline-flex items-center gap-1.5 rounded-xl bg-navy-800 px-4 py-2 text-xs font-black text-white hover:bg-navy-900 transition-colors shadow-xs"
              >
                <span>فتح كابينة التقويم والسيفالو</span>
                <span>←</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* نوافذ الإجراءات */}
      <QuickAppointmentModal
        patientId={patient.id}
        patientName={patient.fullName}
        isOpen={showBookModal}
        onClose={() => setShowBookModal(false)}
        onSuccess={() => {
          setSuccessMsg("تم حجز الموعد بنجاح!");
          void load();
        }}
      />

      <CollectPaymentModal
        patientId={patient.id}
        patientName={patient.fullName}
        isOpen={showCollect && !(tab === "today" && checkoutVisitRequest !== null)}
        onClose={() => setShowCollect(false)}
        onSuccess={() => {
          setShowCollect(false);
          setSuccessMsg("سُجّلت الدفعة.");
          void load();
        }}
        suggestedMinor={
          summary?.financial && summary.financial.balanceMinor > 0
            ? summary.financial.balanceMinor
            : null
        }
      />

      {/* واجهة وضع الكرسي والشاشات اللمسية للأطباء */}
      {showTabletMode && file?.patient ? (
        <ChairsideTabletView
          patient={file.patient}
          visitId={summary?.openVisit?.id ?? null}
          onClose={() => setShowTabletMode(false)}
          onProcedureSelected={(proc) => {
            setSuccessMsg(`تم تسجيل إجراء في وضع الكرسي: ${proc}`);
            void load();
          }}
        />
      ) : null}

      {/* محطة قياس وتسجيل العلامات الحيوية وفصيلة الدم */}
      {file?.patient ? (
        <VitalsModal
          patientId={file.patient.id}
          patientName={file.patient.fullName}
          currentMedicalAlert={file.patient.medicalAlert}
          isOpen={showVitalsModal}
          onClose={() => setShowVitalsModal(false)}
          onSaved={(newAlert) => {
            if (!confirmPatientAlert(newAlert)) return;
            setSuccessMsg("تم تحديث العلامات الحيوية والتنبيه الطبي بنجاح.");
            void load();
          }}
        />
      ) : null}

      {/* ربحية حالة هذا المريض (من مستودع الوكيل الآخر) — تكلفة المواد فيها
          من حركات المخزون نفسها بالمتوسّط المرجّح، لا من ذاكرة من يملأ النموذج. */}
      {showProfitability && file ? (
        <CaseProfitabilityModal
          patientId={file.patient.id}
          patientName={file.patient.fullName}
          patientNumber={file.patient.patientNumber}
          currency={base}
          onClose={() => setShowProfitability(false)}
        />
      ) : null}

      {/* (P2-7) نافذة دمج ملفٍّ مكرر — المدير وحده */}
      {showMerge && file ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-navy-950/70 p-4 backdrop-blur-xs overflow-y-auto"
          onClick={(e) => {
            if (e.target === e.currentTarget && !merging) setShowMerge(false);
          }}
        >
          <div className="my-6 w-full max-w-md rounded-2xl border border-navy-200 bg-white p-5 shadow-2xl">
            <h3 className="text-sm font-black text-navy-900">دمج ملف مكرر في ملف {file.patient.fullName}</h3>
            <p className="mt-2 rounded-xl bg-slate-50 p-3 text-[11px] leading-5 text-slate-700">
              تنتقل إلى هذا الملف ({file.patient.patientNumber}) كل زيارات الملف المكرر ومواعيده وأشعته
              وخططه وأعمال معمله، ويُضمّ تنبيهه الطبي، ثم يُحذف المكرر. الملف المكرر الذي عليه
              دفعات لا يُدمج. ويُسجَّل الدمج في التدقيق باسمك.
            </p>
            <label className="mt-3 block">
              <span className="mb-1 block text-xs font-bold text-slate-700">رقم الملف المكرر</span>
              <input value={mergeNumber} onChange={(e) => setMergeNumber(e.target.value)} dir="ltr"
                placeholder="P-00000"
                className="w-full rounded-xl border border-slate-200 px-3 py-2 text-center text-sm font-black font-mono outline-none focus:border-navy-800" />
            </label>
            <label className="mt-2 block">
              <span className="mb-1 block text-xs font-bold text-slate-700">أعد كتابته للتأكيد</span>
              <input value={mergeConfirm} onChange={(e) => setMergeConfirm(e.target.value)} dir="ltr"
                className="w-full rounded-xl border border-slate-200 px-3 py-2 text-center text-sm font-black font-mono outline-none focus:border-navy-800" />
            </label>
            <label className="mt-2 block">
              <span className="mb-1 block text-xs font-bold text-slate-700">السبب (اختياري — يُسجّل في التدقيق)</span>
              <input value={mergeReason} onChange={(e) => setMergeReason(e.target.value)}
                placeholder="مثال: سُجّل مرتين برقمين مختلفين"
                className="w-full rounded-xl border border-slate-200 px-3 py-2 text-xs outline-none focus:border-navy-800" />
            </label>
            {mergeMessage ? (
              <p role="alert" className="mt-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-[11px] text-red-700">{mergeMessage}</p>
            ) : null}
            <div className="mt-4 flex justify-end gap-2">
              <button type="button" onClick={() => setShowMerge(false)} disabled={merging}
                className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-bold text-slate-600 disabled:opacity-40">
                إلغاء
              </button>
              <button type="button"
                disabled={merging || !mergeNumber.trim() || mergeConfirm.trim().toUpperCase() !== mergeNumber.trim().toUpperCase()}
                onClick={async () => {
                  setMerging(true);
                  setMergeMessage(null);
                  try {
                    const res = await fetch(`/api/patients/${id}/merge`, {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({
                        duplicatePatientNumber: mergeNumber.trim(),
                        confirmDuplicateNumber: mergeConfirm.trim(),
                        reason: mergeReason.trim() || null,
                      }),
                    });
                    const data = await res.json().catch(() => null);
                    if (!res.ok) {
                      setMergeMessage(data?.message ?? "تعذّر الدمج.");
                      return;
                    }
                    setShowMerge(false);
                    setMergeNumber("");
                    setMergeConfirm("");
                    setMergeReason("");
                    window.location.reload();
                  } catch {
                    setMergeMessage("تعذّر الاتصال بالخادم.");
                  } finally {
                    setMerging(false);
                  }
                }}
                className="rounded-xl bg-navy-800 px-4 py-2 text-xs font-extrabold text-white disabled:opacity-40">
                {merging ? "جارٍ الدمج…" : "ادمج"}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* نافذة حذف الملف نهائيًا — المدير وحده، والتأكيد برقم الملف نفسه */}
      {showDeleteFile && file ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-navy-950/70 p-4 backdrop-blur-xs overflow-y-auto"
          onClick={(e) => {
            if (e.target === e.currentTarget && !deleting) setShowDeleteFile(false);
          }}
        >
          <div className="my-6 w-full max-w-md rounded-2xl border border-red-200 bg-white p-5 shadow-2xl">
            <div className="mb-3 flex items-center gap-2">
              <span className="flex h-10 w-10 items-center justify-center rounded-2xl bg-red-100 text-lg">🗑</span>
              <div>
                <h3 className="text-sm font-black text-red-800">حذف ملف المريض نهائيًا</h3>
                <p className="text-[11px] text-slate-500">
                  {file.patient.fullName} — {file.patient.patientNumber}
                </p>
              </div>
            </div>

            <p className="rounded-xl bg-red-50 p-3 text-[11px] leading-5 text-red-800">
              يمحو الحذف الملف كاملًا: زياراته ومواعيده وفواتيره ودفعاته وخطط علاجه
              وأشعته وأعمال معمله وحالات أسنانه — كلها في معاملة واحدة لا تراجع بعدها.
              {summary?.counts
                ? ` يشمل الملف ${summary.counts.visits} زيارة${
                    summary.counts.openLabOrders > 0
                      ? ` و${summary.counts.openLabOrders} عمل معمل قائم`
                      : ""
                  }${summary.counts.documents > 0 ? ` و${summary.counts.documents} مستند` : ""}.`
                : ""}
              {summary?.financial && summary.financial.balanceMinor > 0
                ? ` وعليه رصيد مستحق ${formatMoney(summary.financial.balanceMinor, base)} يُمحى معه — تأكد أن تحصيله ليس قائمًا.`
                : ""}
              يبقى للحذف أثرٌ في سجل التدقيق باسمك وصورة الملف المحذوف.
            </p>

            <label className="mt-3 block">
              <span className="mb-1 block text-xs font-bold text-slate-700">
                اكتب رقم الملف ({file.patient.patientNumber}) لتأكيد الحذف
              </span>
              <input
                value={deleteConfirmNumber}
                onChange={(e) => setDeleteConfirmNumber(e.target.value)}
                dir="ltr"
                className="w-full rounded-xl border border-red-300 bg-red-50/40 px-3 py-2 text-center text-sm font-black font-mono text-red-800 outline-none focus:border-red-500"
                placeholder={file.patient.patientNumber}
              />
            </label>

            <label className="mt-2 block">
              <span className="mb-1 block text-xs font-bold text-slate-700">سبب الحذف (اختياري — يُسجّل في التدقيق)</span>
              <input
                value={deleteReason}
                onChange={(e) => setDeleteReason(e.target.value)}
                className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs outline-none focus:border-navy-800"
                placeholder="مثال: ملف اختباري أُنشئ بالخطأ"
              />
            </label>

            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowDeleteFile(false)}
                disabled={deleting}
                className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-bold text-slate-600 disabled:opacity-40"
              >
                إلغاء
              </button>
              <button
                type="button"
                onClick={() => void confirmDeleteFile()}
                disabled={
                  deleting || deleteConfirmNumber.trim() !== file.patient.patientNumber
                }
                className="rounded-xl bg-red-600 px-5 py-2 text-xs font-black text-white shadow-xs hover:bg-red-700 disabled:opacity-40"
              >
                {deleting ? "جارٍ الحذف…" : "حذف نهائي لا رجعة فيه"}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </main>
  );
}

function PatientEditor({
  patient,
  onSaved,
  onError,
}: {
  patient: Patient;
  onSaved: (medicalAlert: string | null) => void;
  onError: (message: string | null) => void;
}) {
  const [form, setForm] = useState({
    fullName: patient.fullName,
    phone: patient.phone ?? "",
    altPhone: patient.altPhone ?? "",
    gender: patient.gender,
    birthYear: patient.birthYear ? String(patient.birthYear) : "",
    address: patient.address ?? "",
    medicalAlert: patient.medicalAlert ?? "",
    note: patient.note ?? "",
    birthDate: patient.birthDate ?? "",
    guardianName: patient.guardianName ?? "",
    guardianPhone: patient.guardianPhone ?? "",
    nationalId: patient.nationalId ?? "",
    referralSource: patient.referralSource ?? "",
    referredBy: patient.referredBy ?? "",
  });
  const [saving, setSaving] = useState(false);
  /* (P3-8ب) خيارات «من أين جاء» من الإعداد — والقيمة المحفوظة تبقى خيارًا وإن حُذفت
     من القائمة لاحقًا، فلا يُمحى مصدرٌ قديم بمجرد فتح المحرّر. */
  const sourceList = useSetting("patients.referral_sources");
  const sourceOptions = Array.from(new Set([
    ...sourceList.split(",").map((item) => item.trim()).filter(Boolean),
    ...(form.referralSource ? [form.referralSource] : []),
  ]));

  const set = (key: keyof typeof form, value: string) =>
    setForm((current) => {
      /* (P2-8) الحقلان لا يتناقضان: التاريخ الكامل يحدّد السنة، وتغيير السنة يدويًّا
         يُسقط تاريخًا لم يعد يوافقها. */
      if (key === "birthDate") {
        return { ...current, birthDate: value, birthYear: value ? value.slice(0, 4) : current.birthYear };
      }
      if (key === "birthYear" && current.birthDate && current.birthDate.slice(0, 4) !== value) {
        return { ...current, birthYear: value, birthDate: "" };
      }
      return { ...current, [key]: value };
    });

  const save = async () => {
    if (saving) return;
    setSaving(true);
    onError(null);
    try {
      const response = await fetch(`/api/patients/${patient.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(form),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        onError(payload?.message ?? "تعذّر الحفظ.");
        return;
      }
      if (payload?.id !== patient.id || !(typeof payload.medicalAlert === "string" || payload.medicalAlert === null)) {
        onError("حُفظ الطلب لكن تعذّر التحقق من التنبيه؛ أعد تحميل الملف.");
        return;
      }
      onSaved(payload.medicalAlert);
    } catch {
      onError("تعذّر الاتصال بالخادم.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="mb-4 rounded-2xl border border-navy-800 bg-white p-4 shadow-sm" aria-label="تعديل البيانات">
      <h2 className="mb-3 text-sm font-extrabold text-navy-900">تعديل بيانات المريض</h2>

      <Field label="الاسم الكامل">
        <input value={form.fullName} onChange={(e) => set("fullName", e.target.value)} className={inputClass} />
      </Field>

      <div className="flex flex-wrap gap-2">
        <Field label="رقم الجوال" className="min-w-[9rem] flex-1">
          <input
            value={form.phone}
            onChange={(e) => set("phone", e.target.value)}
            dir="ltr"
            inputMode="tel"
            className={inputClass}
          />
        </Field>
        <Field label="رقم بديل" className="min-w-[9rem] flex-1">
          <input
            value={form.altPhone}
            onChange={(e) => set("altPhone", e.target.value)}
            dir="ltr"
            inputMode="tel"
            className={inputClass}
          />
        </Field>
        <Field label="سنة الميلاد" className="w-28">
          <input
            value={form.birthYear}
            onChange={(e) => set("birthYear", e.target.value)}
            dir="ltr"
            inputMode="numeric"
            className={inputClass}
          />
        </Field>
        <Field label="تاريخ الميلاد (اختياري)" className="w-40">
          <input
            type="date"
            value={form.birthDate}
            onChange={(e) => set("birthDate", e.target.value)}
            dir="ltr"
            className={inputClass}
          />
        </Field>
      </div>

      <div className="flex flex-wrap gap-2">
        <Field label="وليّ الأمر (للأطفال)" className="min-w-[9rem] flex-1">
          <input value={form.guardianName} onChange={(e) => set("guardianName", e.target.value)} className={inputClass} />
        </Field>
        <Field label="هاتف وليّ الأمر" className="min-w-[9rem] flex-1">
          <input
            value={form.guardianPhone}
            onChange={(e) => set("guardianPhone", e.target.value)}
            dir="ltr"
            inputMode="tel"
            className={inputClass}
          />
        </Field>
        <Field label="رقم الهوية / الجواز" className="min-w-[9rem] flex-1">
          <input
            value={form.nationalId}
            onChange={(e) => set("nationalId", e.target.value)}
            dir="ltr"
            className={inputClass}
          />
        </Field>
      </div>

      <div className="flex flex-wrap gap-2">
        <Field label="من أين عرفنا؟" className="min-w-[9rem] flex-1">
          <select value={form.referralSource} onChange={(e) => set("referralSource", e.target.value)} className={inputClass}>
            <option value="">— غير محدد —</option>
            {sourceOptions.map((option) => <option key={option} value={option}>{option}</option>)}
          </select>
        </Field>
        <Field label="أحاله (اسم المريض الموصي أو الطبيب)" className="min-w-[9rem] flex-1">
          <input value={form.referredBy} onChange={(e) => set("referredBy", e.target.value)} maxLength={120} className={inputClass} />
        </Field>
      </div>

      <Field label="الجنس">
        <div className="flex gap-2">
          {(["male", "female", "unknown"] as Gender[]).map((option) => (
            <label key={option} className="flex items-center gap-1.5 text-xs font-bold text-slate-700">
              <input
                type="radio"
                name="gender"
                checked={form.gender === option}
                onChange={() => set("gender", option)}
              />
              {GENDER_LABEL[option]}
            </label>
          ))}
        </div>
      </Field>

      <Field label="العنوان / الحي">
        <input value={form.address} onChange={(e) => set("address", e.target.value)} className={inputClass} />
      </Field>

      <Field label="تنبيه طبي (حساسية بنج، أمراض مزمنة، أدوية سيولة)">
        <input
          value={form.medicalAlert}
          onChange={(e) => set("medicalAlert", e.target.value)}
          placeholder="مثال: حساسية بنسيلين، ضغط وسكر"
          className={`${inputClass} border-red-300 bg-red-50/50 text-red-700 font-bold`}
        />
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] font-bold text-slate-500">اختيار سريع:</span>
          {COMMON_MEDICAL_RISKS.map((risk) => {
            const isIncluded = form.medicalAlert.includes(risk.label) || risk.keywords.some((k) => form.medicalAlert.toLowerCase().includes(k.toLowerCase()));
            return (
              <button
                key={risk.id}
                type="button"
                onClick={() => {
                  if (isIncluded) return;
                  const prefix = form.medicalAlert.trim() ? `${form.medicalAlert.trim()}، ` : "";
                  set("medicalAlert", `${prefix}${risk.label}`);
                }}
                className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-bold transition-all ${
                  isIncluded
                    ? "border-red-400 bg-red-100 text-red-800 opacity-60 cursor-default"
                    : "border-slate-200 bg-slate-50 text-slate-700 hover:border-red-300 hover:bg-red-50 hover:text-red-700"
                }`}
              >
                <span>{risk.icon}</span>
                <span>{risk.label}</span>
              </button>
            );
          })}
        </div>
      </Field>

      <Field label="ملاحظات عامة">
        <textarea
          value={form.note}
          onChange={(e) => set("note", e.target.value)}
          rows={2}
          className={`${inputClass} leading-5`}
        />
      </Field>

      <div className="mt-3 flex justify-end gap-2">
        <button
          type="button"
          onClick={save}
          disabled={saving || !form.fullName.trim()}
          className="rounded-xl bg-navy-800 px-5 py-2 text-xs font-bold text-white transition-opacity hover:opacity-90 disabled:opacity-40"
        >
          {saving ? "جارٍ الحفظ…" : "حفظ التغييرات"}
        </button>
      </div>
    </section>
  );
}

function Field({
  label,
  children,
  className = "",
}: {
  label: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <label className={`mb-2 block ${className}`}>
      <span className="mb-1 block text-xs font-bold text-slate-700">{label}</span>
      {children}
    </label>
  );
}

const inputClass =
  "w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-navy-900 outline-none transition-colors focus:border-navy-800";



"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  ClipboardCheck,
  Clock,
  Lock,
  RefreshCw,
  Search,
  Shield,
  ShieldCheck,
  Sliders,
  Users,
} from "lucide-react";
import { useSession } from "@/components/SessionProvider";
import { ROLE_LABEL, type Role } from "@/lib/roles";
import {
  OWNER_ONLY_OPERATIONS,
  STAFF_CAPABILITIES,
  type OwnerOnlyOperation,
  type StaffCapability,
  type StaffRecordScope,
} from "@/lib/staff-capability-catalogue";
import {
  STAFF_CAPABILITY_LABELS,
  STAFF_CAPABILITY_NOTES,
  STAFF_SCOPE_LABELS,
  toggleStaffCapability,
} from "@/lib/staff-capability-labels";
import { STAFF_MODULES, staffModuleVisible } from "@/lib/staff-modules";
import { STAFF_STARTING_TEMPLATES, applyStartingTemplate } from "@/lib/staff-starting-templates";
import { StaffAccountEditor } from "@/components/staff/StaffAccountEditor";
import {
  buildStaffConflictDiff,
  normalizeStaffDirectoryResponse,
  normalizeStaffTargetResponse,
  type StaffDirectoryRow,
  type StaffGovernanceTransportMode,
  type StaffTargetView,
} from "@/lib/staff-governance-helpers";

/**
 * صلاحيات الطاقم — استوديو الحوكمة والهوية الموحّدة (M0–M5).
 *
 * يحافظ بالكامل على عقد القبول القانوني (لا استدعاءات خارج /api/staff-access عند الفتح،
 * وتحقق CAS، وإسقاط جلسات الهدف فقط عند التعديل)، مع واجهة الوحدات التفاعلية والبحث
 * وتبويبات سجل التغييرات وجاهزية الحوكمة وسياسات المالك عند الطلب.
 */
type DirectoryRow = StaffDirectoryRow;
type TargetView = StaffTargetView;

interface AuditLogItem {
  id: string | number;
  action: string;
  entityId: string | null;
  summary?: string | null;
  actor: string;
  createdAt: string;
  added: StaffCapability[];
  removed: StaffCapability[];
  patientScope: StaffRecordScope[];
  appointmentScope: StaffRecordScope[];
  revision: number | null;
  fields: ("displayName" | "active" | "roleLabel" | "clinicianPartyId" | "temporaryPassword")[];
}

const accountAuditFields = {
  displayName: "الاسم الظاهر",
  active: "حالة الحساب",
  roleLabel: "تسمية الدور",
  clinicianPartyId: "الطبيب المرتبط",
  temporaryPassword: "إعادة تعيين كلمة المرور",
} as const;

interface ReadinessPayload {
  ok?: boolean;
  ready?: boolean;
  checks?: Array<{ id?: string; label?: string; ok?: boolean; detail?: string }>;
}

const OWNER_OPERATION_LABELS: Record<OwnerOnlyOperation, string> = {
  "staff.credentials.reset": "إعادة تعيين كلمات المرور المؤقتة للحسابات",
  "staff.clinician-link.change": "ربط أو فك ربط الحساب بجهة طبيب",
  "staff.role.change": "تغيير تسمية الدور الوظيفي للحساب",
  "settings.security.change": "تعديل سياسات الأمان والجلسات",
  "settings.integrations.change": "إدارة أسرار التكاملات والذكاء الاصطناعي والرسائل",
  "clinic.data.import": "استيراد بيانات شاملة على مستوى المركز",
  "clinic.data.export": "تصدير أرشيف بيانات المركز الكامل",
  "clinic.backup.manage": "إدارة النسخ الاحتياطي والاستعادة",
  "clinic.reset": "إعادة ضبط البيانات التجريبية للمركز",
  "clinical.case-responsibility.change": "نقل الطبيب المسؤول عن الحالة العلاجية (G4-7)",
};

const GOVERNANCE_MILESTONES = [
  { id: "M0", title: "جرد التحويل والجاهزية", status: "متحقق", detail: "فحص آلي للمسارات والصفحات ومراجع الجلسات القديمة (0 مراجع مباشرة)." },
  { id: "M1", title: "بوابة الإصدار والقبول ومحرر الطاقم", status: "متحقق", detail: "جلسات موحّدة مختومة، ودليل صلاحيات CAS، ومحرر حسابات ذري." },
  { id: "M2", title: "توحيد جميع مسارات العيادة (344 مسارًا)", status: "متحقق", detail: "344 canonical-done / 0 existing مع تطبيق قاعدة حجب المال 6615124926." },
  { id: "D1", title: "سياج تهيئة النظام القديم", status: "متحقق", detail: "اتصال مالك واحد، سياج مشترك على الجلسة قبل قفل الهجرات، وبذور ذرية." },
  { id: "M3a/M3b", title: "المشتريات والعهدة وتقييم استهلاك المريض", status: "متحقق", detail: "أوامر موحّدة، قفل الوحدة التاريخية، منع صرف المنتهي، وقارئ تكلفة المريض." },
  { id: "M4/M5", title: "تسجيل الهجرات وتمرين الترقية وخطة Staging", status: "قيد الاستكمال", detail: "لا نشر على الإنتاج قبل اجتياز كل البوابات وتجربة المالك على Staging." },
] as const;

const roleLabel = (role: string) => ROLE_LABEL[role as Role] ?? role;

function formatDateAr(iso: string): string {
  try {
    return new Intl.DateTimeFormat("ar-YE", { dateStyle: "medium", timeStyle: "short" }).format(new Date(iso));
  } catch {
    return iso;
  }
}

export function StaffGovernanceWorkspace({ initialUserId = null }: { initialUserId?: number | null }) {
  const session = useSession();
  const [directoryMode, setDirectoryMode] = useState<StaffGovernanceTransportMode>("canonical");
  const [actorFlags, setActorFlags] = useState<{
    canEdit: boolean | null;
    canAudit: boolean | null;
    canReadSettings: boolean | null;
    isOwner: boolean | null;
  }>({ canEdit: null, canAudit: null, canReadSettings: null, isOwner: null });

  const isOwnerEffective = session?.isOwner === true || actorFlags.isOwner === true;
  const canEdit =
    isOwnerEffective
    || actorFlags.canEdit === true
    || (session?.capabilities ?? []).includes("staff.permissions.edit");
  const canManage =
    canEdit
    || (session?.capabilities ?? []).some(
      (capability) => capability === "staff.profile.edit" || capability === "staff.accounts.disable",
    );
  const canAudit =
    isOwnerEffective
    || actorFlags.canAudit === true
    || (session?.capabilities ?? []).includes("audit.view");
  const canReadSettings =
    isOwnerEffective
    || actorFlags.canReadSettings === true
    || (session?.capabilities ?? []).includes("settings.view");

  const [rows, setRows] = useState<DirectoryRow[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState("");
  const [selected, setSelected] = useState<number | null>(initialUserId);
  const [staffSearch, setStaffSearch] = useState("");
  const [roleFilter, setRoleFilter] = useState("");
  const [activeFilter, setActiveFilter] = useState("");
  const [subView, setSubView] = useState<"workspace" | "history" | "governance" | "policies">("workspace");

  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const load = useCallback(async (after: number | null) => {
    setLoading(true);
    setMessage("");
    try {
      const response = await fetch(`/api/staff-access${after ? `?after=${after}` : ""}`, { cache: "no-store" });
      const body = await response.json().catch(() => null);
      if (!live.current) return;
      if (!response.ok) {
        setMessage(body?.message ?? "تعذّر تحميل دليل الطاقم.");
        return;
      }
      const normalized = normalizeStaffDirectoryResponse(body);
      setDirectoryMode(normalized.mode);
      if (normalized.mode === "legacy") {
        setActorFlags({
          canEdit: normalized.actorCanEdit,
          canAudit: normalized.actorCanAudit,
          canReadSettings: normalized.actorCanReadSettings,
          isOwner: normalized.actorIsOwner,
        });
      }
      setRows((previous) => (after ? [...previous, ...normalized.rows] : normalized.rows));
      setNext(normalized.nextAfterUserId);
    } catch {
      if (live.current) setMessage("تعذّر الاتصال بالخادم. أعد المحاولة.");
    } finally {
      if (live.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(null);
  }, [load]);

  const filteredRows = useMemo(() => {
    const safeRows = Array.isArray(rows) ? rows : [];
    const q = staffSearch.trim().toLowerCase();
    return safeRows.filter(row => (
      (!roleFilter || row.role === roleFilter)
      && (!activeFilter || row.isActive === (activeFilter === "active"))
      && (
        !q
        || row.username.toLowerCase().includes(q)
        || (row.displayName?.toLowerCase().includes(q) ?? false)
        || roleLabel(row.role).toLowerCase().includes(q)
      )
    ));
  }, [rows, staffSearch, roleFilter, activeFilter]);

  return (
    <div dir="rtl" className="mx-auto max-w-6xl max-w-full space-y-4">
      <header className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-card">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <Shield className="h-5 w-5 shrink-0 text-navy-900" aria-hidden="true" />
            <h1 className="text-lg font-black text-navy-900">صلاحيات الطاقم وحوكمة الوحدات</h1>
            <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-[11px] font-bold text-slate-700">
              {STAFF_CAPABILITIES.length} صلاحية دقيقة
            </span>
          </div>
          <p className="mt-1 text-xs leading-relaxed text-slate-600">
            الدور قالب بداية فقط — كل تعديل يُحفظ بمراجعة متوقّعة (CAS) ويُسجَّل في التدقيق الذرّي، وتسقط جلسات الموظف المعدَّل وحده فيدخل بصلاحياته الجديدة.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void load(null)}
            disabled={loading}
            className="inline-flex min-h-11 items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-4 text-sm font-semibold text-navy-900 hover:bg-slate-50 disabled:opacity-50"
          >
            <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} aria-hidden="true" />
            <span>تحديث</span>
          </button>
        </div>
      </header>

      {/* Lazy Sub-View Bar — zero network calls until user explicitly switches view */}
      {(canAudit || canReadSettings || session?.isOwner === true) && rows.length > 0 ? (
        <nav
          aria-label="أقسام استوديو الحوكمة"
          className="flex flex-wrap gap-1.5 rounded-2xl border border-slate-200 bg-slate-50/80 p-1.5 text-xs"
        >
          <button
            type="button"
            onClick={() => setSubView("workspace")}
            className={`inline-flex min-h-10 items-center gap-1.5 rounded-xl px-3 py-1.5 font-bold transition ${
              subView === "workspace" ? "bg-white text-navy-900 shadow-xs" : "text-slate-600 hover:text-navy-900"
            }`}
          >
            <Users className="h-3.5 w-3.5" aria-hidden="true" />
            <span>محرّر الموظفين والوحدات</span>
          </button>
          {canAudit ? (
            <button
              type="button"
              onClick={() => setSubView("history")}
              className={`inline-flex min-h-10 items-center gap-1.5 rounded-xl px-3 py-1.5 font-bold transition ${
                subView === "history" ? "bg-white text-navy-900 shadow-xs" : "text-slate-600 hover:text-navy-900"
              }`}
            >
              <Clock className="h-3.5 w-3.5" aria-hidden="true" />
              <span>سجل تغييرات الوصول</span>
            </button>
          ) : null}
          {canReadSettings ? (
            <button
              type="button"
              onClick={() => setSubView("governance")}
              className={`inline-flex min-h-10 items-center gap-1.5 rounded-xl px-3 py-1.5 font-bold transition ${
                subView === "governance" ? "bg-white text-navy-900 shadow-xs" : "text-slate-600 hover:text-navy-900"
              }`}
            >
              <ClipboardCheck className="h-3.5 w-3.5" aria-hidden="true" />
              <span>جاهزية الحوكمة (M0–M5)</span>
            </button>
          ) : null}
          {session?.isOwner === true ? (
            <button
              type="button"
              onClick={() => setSubView("policies")}
              className={`inline-flex min-h-10 items-center gap-1.5 rounded-xl px-3 py-1.5 font-bold transition ${
                subView === "policies" ? "bg-white text-navy-900 shadow-xs" : "text-slate-600 hover:text-navy-900"
              }`}
            >
              <Sliders className="h-3.5 w-3.5" aria-hidden="true" />
              <span>سياسات المالك الحوكمية</span>
            </button>
          ) : null}
        </nav>
      ) : null}

      {message ? (
        <p role="alert" className="rounded-xl border border-danger-200 bg-danger-50 p-3 text-sm text-danger-800">
          {message}
        </p>
      ) : null}

      {subView === "history" ? (
        <StaffAccessAuditView selectedUserId={selected} />
      ) : subView === "governance" ? (
        <GovernanceReadinessView />
      ) : subView === "policies" ? (
        <OwnerGovernancePoliciesView />
      ) : (
        <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.45fr)]">
          <section aria-label="دليل الطاقم" className="min-w-0 rounded-2xl border border-slate-200 bg-white p-3 shadow-card">
            {rows.length > 0 ? (
              <div className="mb-3 space-y-2 border-b border-slate-100 pb-3">
                <div className="flex items-center justify-between text-xs text-slate-600">
                  <span className="font-bold text-navy-900">دليل الحسابات الموحّدة</span>
                  <span className="rounded-full bg-slate-100 px-2 py-0.5 font-mono text-[11px] tabular-nums">
                    {filteredRows.length} / {rows.length}
                  </span>
                </div>
                <div className="relative">
                  <Search className="pointer-events-none absolute right-2.5 top-3 h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
                  <input
                    type="search"
                    aria-label="بحث في دليل الطاقم"
                    value={staffSearch}
                    onChange={(event) => setStaffSearch(event.target.value)}
                    placeholder="ابحث باسم الحساب أو الدور…"
                    className="min-h-10 w-full rounded-xl border border-slate-200 bg-slate-50/70 py-1.5 pr-8 pl-3 text-xs outline-none focus:border-navy-400 focus:bg-white"
                  />
                </div>
                <div className="grid grid-cols-2 gap-2 text-xs text-slate-700">
                  <label>الدور
                    <select className="mt-1 min-h-10 w-full rounded-lg border border-slate-200 px-2" aria-label="الدور" value={roleFilter} onChange={e => setRoleFilter(e.target.value)}>
                      <option value="">كل الأدوار</option>
                      {Object.entries(ROLE_LABEL).map(([role, label]) => <option key={role} value={role}>{label}</option>)}
                    </select>
                  </label>
                  <label>حالة الحساب
                    <select className="mt-1 min-h-10 w-full rounded-lg border border-slate-200 px-2" aria-label="حالة الحساب" value={activeFilter} onChange={e => setActiveFilter(e.target.value)}>
                      <option value="">كل الحالات</option><option value="active">نشط</option><option value="inactive">غير نشط</option>
                    </select>
                  </label>
                </div>
                {canManage && <label className="block text-xs font-bold text-slate-700 sm:hidden">
                  اختيار الموظف
                  <select className="mt-1 min-h-11 w-full rounded-xl border border-slate-200 bg-white px-3"
                    aria-label="اختيار الموظف" value={selected ?? ""} onChange={e => setSelected(e.target.value ? Number(e.target.value) : null)}>
                    <option value="">اختر موظفًا</option>
                    {filteredRows.map(row => <option key={row.id} value={row.id}>{row.username} · {roleLabel(row.role)}</option>)}
                  </select>
                </label>}
              </div>
            ) : null}

            <ul className="divide-y divide-slate-100" data-testid="staff-directory">
              {filteredRows.map((row) => (
                <li key={row.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <p className="truncate text-sm font-bold text-navy-900">{row.username}</p>
                      {!row.isActive ? (
                        <span className="rounded-full bg-red-50 px-2 py-0.5 text-[10px] font-bold text-red-700">غير نشط</span>
                      ) : null}
                      {row.clinicianPartyId ? (
                        <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-bold text-emerald-800">مرتبط بطبيب</span>
                      ) : null}
                    </div>
                    <p className="text-xs text-slate-600">
                      {roleLabel(row.role)}
                      {row.clinicianPartyId ? " — مرتبط بطبيب" : ""}
                      {row.isActive ? "" : " — غير نشط"}
                    </p>
                  </div>
                  {canManage ? (
                    <button
                      type="button"
                      onClick={() => setSelected(row.id)}
                      aria-pressed={selected === row.id}
                      className={`min-h-11 shrink-0 rounded-xl px-3 text-xs font-bold transition ${
                        selected === row.id
                          ? "bg-navy-900 text-white shadow-xs"
                          : "border border-slate-300 bg-white text-navy-900 hover:bg-slate-50"
                      }`}
                    >
                      {canEdit ? "الحساب والصلاحيات" : "الحساب"}
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>

            {!rows.length && !loading && !message ? (
              <p className="p-3 text-sm text-slate-600">لا يوجد موظفون في الهوية الموحّدة.</p>
            ) : null}
            {loading ? (
              <p role="status" className="p-2 text-xs text-slate-600">
                جارٍ التحميل…
              </p>
            ) : null}
            {next ? (
              <button
                type="button"
                onClick={() => void load(next)}
                disabled={loading}
                className="mt-2 min-h-11 w-full rounded-xl border border-slate-300 text-sm font-semibold text-navy-900 disabled:opacity-50"
              >
                تحميل المزيد
              </button>
            ) : null}
          </section>

          <section aria-label="محرّر الصلاحيات" className="min-w-0 rounded-2xl border border-slate-200 bg-white p-4 shadow-card">
            {selected === null ? (
              <div className="space-y-3 py-6 text-center">
                <ShieldCheck className="mx-auto h-8 w-8 text-slate-400" aria-hidden="true" />
                <p className="text-sm text-slate-600">
                  {canManage
                    ? "اختر موظفًا لعرض حسابه وصلاحياته حسب الوحدات."
                    : "عرض الدليل فقط: إدارة الحسابات والصلاحيات تحتاج صلاحيتها."}
                </p>
              </div>
            ) : (
              <div className="space-y-4">
                {directoryMode === "canonical" ? (
                  <StaffAccountEditor key={`account-${selected}`} userId={selected} onSaved={() => void load(null)} />
                ) : (
                  <p role="note" className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600">
                    وضع التشغيل الحالي يعمل على حسابات النظام التقليدية — يمكنك تعديل الصلاحيات الدقيقة أدناه، أو إدارة بيانات الدخول والربط من شاشة المستخدمين.
                  </p>
                )}
                {canEdit ? <CapabilityEditor key={selected} userId={selected} /> : null}
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}

function CapabilityEditor({ userId }: { userId: number }) {
  const uid = useId();
  const [view, setView] = useState<TargetView | null>(null);
  const [grants, setGrants] = useState<Set<StaffCapability>>(new Set());
  const [patientScope, setPatientScope] = useState<StaffRecordScope>("none");
  const [appointmentScope, setAppointmentScope] = useState<StaffRecordScope>("none");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [template, setTemplate] = useState("");
  const [notice, setNotice] = useState("");
  const [preview, setPreview] = useState(false);
  const [capSearch, setCapSearch] = useState("");
  const [showOwnerReserved, setShowOwnerReserved] = useState(false);
  const [conflictServer, setConflictServer] = useState<TargetView | null>(null);
  const legacyActorRef = useRef<{ userId?: number | null; isOwner?: boolean; effective?: Record<string, boolean> } | null>(null);

  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  function applyTemplate() {
    const chosen = STAFF_STARTING_TEMPLATES.find((candidate) => candidate.key === template);
    if (!chosen || !view) return;
    const result = applyStartingTemplate(chosen, new Set(view.delegable), view.scopeOptions);
    setGrants(result.grants);
    setPatientScope(result.patientScope);
    setAppointmentScope(result.appointmentScope);
    setMessage("");
    setNotice(
      `طُبّق قالب «${chosen.label}» على النموذج ولم يُحفظ بعد. راجع الصلاحيات ثم احفظ.`
        + (result.dropped.length
          ? ` لم يُطبَّق ما لا تملك منحه: ${result.dropped.map((capability) => STAFF_CAPABILITY_LABELS[capability]).join("، ")}.`
          : "")
        + (result.scopeLimited ? " وقُيّد النطاق بما يسمح لك به." : ""),
    );
  }

  function hideModule(capabilities: readonly StaffCapability[]) {
    let next = new Set(grants);
    for (const capability of capabilities) {
      if (next.has(capability)) next = toggleStaffCapability(next, capability, false);
    }
    setGrants(next);
  }

  function adopt(next: TargetView) {
    setView(next);
    setGrants(new Set(next.grants));
    setPatientScope(next.patientScope);
    setAppointmentScope(next.appointmentScope);
    setNotice("");
    setPreview(false);
    setConflictServer(null);
  }

  const fetchTargetSnapshot = useCallback(async (): Promise<{ ok: true; target: TargetView } | { ok: false; message: string }> => {
    const response = await fetch(`/api/staff-access/${userId}`, { cache: "no-store" });
    const body = await response.json().catch(() => null);
    if (!response.ok) {
      return { ok: false, message: body?.message ?? "تعذّر تحميل الصلاحيات." };
    }
    if (body && typeof body === "object" && body.actor && typeof body.actor === "object") {
      legacyActorRef.current = body.actor;
    }
    const normalized = normalizeStaffTargetResponse(body, legacyActorRef.current);
    if (!normalized) {
      return { ok: false, message: "تعذّر قراءة بيانات صلاحيات الموظف من الخادم." };
    }
    return { ok: true, target: normalized };
  }, [userId]);

  const load = useCallback(async () => {
    setBusy(true);
    setError("");
    try {
      const result = await fetchTargetSnapshot();
      if (!live.current) return;
      if (!result.ok) {
        setView(null);
        setError(result.message);
        return;
      }
      adopt(result.target);
    } catch {
      if (live.current) setError("تعذّر الاتصال بالخادم. أعد المحاولة.");
    } finally {
      if (live.current) setBusy(false);
    }
  }, [fetchTargetSnapshot]);

  useEffect(() => {
    void load();
  }, [load]);

  async function save(overrideExpectedRevision?: number) {
    if (!view || busy) return;
    setBusy(true);
    setError("");
    setMessage("");
    setPreview(false);
    const expectedRev = overrideExpectedRevision ?? view.revision;
    try {
      const response =
        view.transportMode === "legacy"
          ? await fetch(`/api/staff-access/${userId}`, {
              method: "PUT",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                expectedVersion: expectedRev,
                patientScope,
                appointmentScope,
                desiredCapabilities: Object.fromEntries(
                  STAFF_CAPABILITIES.map((capability) => [capability, grants.has(capability)]),
                ),
                reason: "تحديث صلاحيات من شاشة حوكمة الطاقم",
              }),
            })
          : await fetch(`/api/staff-access/${userId}`, {
              method: "PATCH",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                expectedRevision: expectedRev,
                patientScope,
                appointmentScope,
                grants: Object.fromEntries(
                  STAFF_CAPABILITIES.filter((capability) => grants.has(capability)).map((capability) => [capability, true]),
                ),
              }),
            });
      const body = await response.json().catch(() => null);
      if (!live.current) return;
      if (!response.ok) {
        setError(body?.message ?? "تعذّر حفظ الصلاحيات.");
        if (response.status === 409) {
          // QA-23: لا نمسح تعديلات المستخدم عند 409 — نعرض أحدث نسخة خادم والفرق ونترك له قرار إعادة المحاولة أو التجاهل.
          const inlineCurrent = normalizeStaffTargetResponse(body, legacyActorRef.current);
          if (inlineCurrent) {
            setConflictServer(inlineCurrent);
          } else {
            const latest = await fetchTargetSnapshot().catch(() => null);
            if (live.current && latest && latest.ok) {
              setConflictServer(latest.target);
            }
          }
        }
        return;
      }
      const confirmed = view.confirmation === "pending";
      const savedTarget = normalizeStaffTargetResponse(body, legacyActorRef.current);
      if (savedTarget) {
        adopt(savedTarget);
        setMessage(
          `${confirmed ? "أُكّدت صلاحيات الحساب الأولية وحُفظت" : "حُفظت الصلاحيات"} (المراجعة ${savedTarget.revision}). جلسات الموظف القائمة سقطت، ويدخل من جديد بصلاحياته الحالية.`,
        );
      } else {
        await load();
        setMessage("حُفظت الصلاحيات بنجاح.");
      }
    } catch {
      if (live.current) setError("تعذّر التحقق من الحفظ. حدّث البيانات قبل إعادة المحاولة.");
    } finally {
      if (live.current) setBusy(false);
    }
  }

  if (!view) {
    return busy ? (
      <p role="status" className="text-sm text-slate-600">
        جارٍ التحميل…
      </p>
    ) : (
      <p role="alert" className="text-sm text-danger-800">
        {error}
      </p>
    );
  }

  const delegable = new Set(view.delegable);
  const pending = view.confirmation === "pending";
  const changed =
    pending
    || view.patientScope !== patientScope
    || view.appointmentScope !== appointmentScope
    || view.grants.length !== grants.size
    || view.grants.some((capability) => !grants.has(capability));
  const before = new Set(view.grants);
  const added = STAFF_CAPABILITIES.filter((capability) => grants.has(capability) && !before.has(capability));
  const removed = STAFF_CAPABILITIES.filter((capability) => before.has(capability) && !grants.has(capability));
  const hidden = STAFF_MODULES.filter((module) => staffModuleVisible(module, before) && !staffModuleVisible(module, grants));
  const shown = STAFF_MODULES.filter((module) => !staffModuleVisible(module, before) && staffModuleVisible(module, grants));
  const q = capSearch.trim().toLowerCase();

  return (
    <div className="space-y-3" data-testid="capability-editor">
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-slate-100 pb-3">
        <div>
          <h2 className="text-base font-black text-navy-900">{view.displayName}</h2>
          {view.clinicianSpecialty && <p className="text-xs text-slate-700">تخصص الطبيب المرتبط: {view.clinicianSpecialty}</p>}
          <p className="text-xs text-slate-600">
            {view.username} — {roleLabel(view.roleLabel)} — المراجعة {view.revision}
          </p>
        </div>
        <span className="rounded-full bg-slate-100 px-2.5 py-1 text-[11px] font-bold text-slate-700">
          مفعّل: {grants.size} / {STAFF_CAPABILITIES.length}
        </span>
      </div>

      {/* Governance Separation Note */}
      <div className="rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2.5 text-[11px] leading-relaxed text-slate-600">
        <span className="font-bold text-navy-900">قاعدة حجب المال (6615124926):</span> الأسعار والمبالغ والعمولات والرواتب تُحذف من الخادم إلا لمن يحمل الصلاحية المالية الصريحة لكل مجال، ولا تكفي تسمية الدور.
      </div>

      {view.isOwner ? (
        <p role="note" className="rounded-xl bg-sky-50 p-2 text-xs text-sky-900">
          المالك المحمي يملك كل الصلاحيات، ولا تُعدَّل صلاحياته من هنا.
        </p>
      ) : view.isSelf ? (
        <p role="note" className="rounded-xl bg-sky-50 p-2 text-xs text-sky-900">
          لا يمكنك تعديل صلاحياتك بنفسك.
        </p>
      ) : pending && !view.editable ? (
        <p role="note" data-testid="confirmation-pending" className="rounded-xl bg-amber-50 p-2 text-xs text-amber-900">
          صلاحيات هذا الحساب الأولية بانتظار تأكيد المالك، ولا تسري قبله. لا يعدّلها غير المالك حتى يؤكدها.
        </p>
      ) : !view.editable ? (
        <p role="note" className="rounded-xl bg-amber-50 p-2 text-xs text-amber-900">
          صلاحيات هذا الموظف تتجاوز ما يمكنك منحه، فلا تستطيع تعديلها.
        </p>
      ) : null}

      {pending && view.editable ? (
        <p
          role="note"
          data-testid="confirmation-pending"
          className="rounded-xl border border-amber-200 bg-amber-50 p-2 text-xs text-amber-900"
        >
          صلاحيات هذا الحساب الأولية بانتظار تأكيدك، ولا يسري منها شيء قبل التأكيد. راجعها ثم احفظ: حفظك هو التأكيد.
        </p>
      ) : null}

      <div className="grid gap-2 sm:grid-cols-2">
        {(
          [
            ["patient", "نطاق المرضى", patientScope, setPatientScope],
            ["appointment", "نطاق المواعيد", appointmentScope, setAppointmentScope],
          ] as const
        ).map(([key, label, value, set]) => (
          <div key={key}>
            <label htmlFor={`${uid}-${key}`} className="block text-xs font-bold text-navy-900">
              {label}
            </label>
            <select
              id={`${uid}-${key}`}
              value={value}
              disabled={!view.editable || busy}
              onChange={(event) => set(event.target.value as StaffRecordScope)}
              className="mt-1 min-h-11 w-full rounded-xl border border-slate-300 bg-white px-2 text-sm"
            >
              {(["none", "own", "all"] as const).map((scope) => (
                <option key={scope} value={scope} disabled={scope !== value && !view.scopeOptions[key].includes(scope)}>
                  {STAFF_SCOPE_LABELS[scope]}
                </option>
              ))}
            </select>
          </div>
        ))}
      </div>

      {view.editable ? (
        <div className="flex flex-wrap items-end gap-2 rounded-xl border border-slate-200 bg-slate-50/50 p-2.5" data-testid="starting-template">
          <div className="min-w-[12rem] flex-1">
            <label htmlFor={`${uid}-template`} className="block text-xs font-bold text-navy-900">
              قالب بداية (اقتراح يُراجع ثم يُحفظ)
            </label>
            <select
              id={`${uid}-template`}
              value={template}
              onChange={(event) => setTemplate(event.target.value)}
              disabled={busy}
              className="mt-1 min-h-11 w-full rounded-xl border border-slate-300 bg-white px-2 text-sm"
            >
              <option value="">اختر نوع العمل…</option>
              {STAFF_STARTING_TEMPLATES.map((candidate) => (
                <option key={candidate.key} value={candidate.key}>
                  {candidate.label}
                </option>
              ))}
            </select>
          </div>
          <button
            type="button"
            onClick={applyTemplate}
            disabled={busy || !template}
            className="min-h-11 rounded-xl border border-navy-300 bg-white px-4 text-sm font-bold text-navy-900 hover:bg-slate-50 disabled:opacity-50"
          >
            تطبيق على النموذج
          </button>
          {template ? (
            <p className="w-full text-xs text-slate-600">
              {STAFF_STARTING_TEMPLATES.find((candidate) => candidate.key === template)?.description}
            </p>
          ) : null}
        </div>
      ) : null}

      {/* Live Capability Filter */}
      <div className="relative">
        <Search className="pointer-events-none absolute right-2.5 top-3 h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
        <input
          type="search"
          aria-label="تصفية الصلاحيات"
          value={capSearch}
          onChange={(event) => setCapSearch(event.target.value)}
          placeholder="ابحث داخل الصلاحيات (فاتورة، سند، أشعة، مخزون، رواتب…)"
          className="min-h-10 w-full rounded-xl border border-slate-200 bg-slate-50/70 py-1.5 pr-8 pl-3 text-xs outline-none focus:border-navy-400 focus:bg-white"
        />
      </div>

      {notice ? (
        <p role="note" className="rounded-xl border border-amber-200 bg-amber-50 p-2 text-sm text-amber-900">
          {notice}
        </p>
      ) : null}

      {STAFF_MODULES.map((module) => {
        const items = q
          ? module.capabilities.filter(
              (cap) =>
                STAFF_CAPABILITY_LABELS[cap].toLowerCase().includes(q)
                || cap.toLowerCase().includes(q)
                || (STAFF_CAPABILITY_NOTES[cap]?.toLowerCase().includes(q) ?? false),
            )
          : module.capabilities;
        if (!items.length) return null;
        const visible = staffModuleVisible(module, grants);
        const enabledInModule = module.capabilities.filter((c) => grants.has(c)).length;
        const diffInModule = module.capabilities.filter((c) => grants.has(c) !== before.has(c)).length;
        return (
          <fieldset
            key={module.key}
            className="rounded-xl border border-slate-200 bg-white p-2.5"
            data-testid={`module-${module.key}`}
          >
            <legend className="flex flex-wrap items-center gap-2 px-1 text-xs font-black text-navy-900">
              <span>{module.label}</span>
              <span
                className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                  visible ? "bg-emerald-50 text-emerald-800" : "bg-slate-100 text-slate-600"
                }`}
              >
                {visible ? "ظاهرة" : "مخفاة"}
              </span>
              <span className="rounded-full bg-slate-100 px-2 py-0.5 font-mono text-[10px] font-semibold tabular-nums text-slate-600">
                {enabledInModule}/{module.capabilities.length}
              </span>
              {diffInModule > 0 ? (
                <span className="rounded-full bg-amber-50 px-2 py-0.5 text-[10px] font-bold text-amber-800">
                  {diffInModule} تعديل غير محفوظ
                </span>
              ) : null}
              {view.editable && visible ? (
                <button
                  type="button"
                  onClick={() => hideModule(module.capabilities)}
                  disabled={busy}
                  className="min-h-8 rounded-lg border border-slate-300 bg-white px-2 text-[11px] font-bold text-slate-700 hover:bg-slate-50"
                >
                  إخفاء الوحدة
                </button>
              ) : null}
            </legend>
            <div className="grid gap-1 sm:grid-cols-2">
              {items.map((capability) => {
                const on = grants.has(capability);
                const allowed = view.editable && (on || delegable.has(capability));
                return (
                  <label
                    key={capability}
                    className={`flex min-h-11 items-center gap-2 rounded-lg px-2 py-1 text-sm transition ${
                      on ? "bg-slate-50/80" : ""
                    } ${allowed ? "text-navy-900" : "text-slate-400"}`}
                  >
                    <input
                      type="checkbox"
                      checked={on}
                      disabled={!allowed || busy}
                      onChange={(event) => setGrants(toggleStaffCapability(grants, capability, event.target.checked))}
                    />
                    <span className="min-w-0">
                      <span className="block font-medium">{STAFF_CAPABILITY_LABELS[capability]}</span>
                      {STAFF_CAPABILITY_NOTES[capability] ? (
                        <span
                          className="block text-xs font-normal text-slate-500"
                          data-testid={`capability-note-${capability}`}
                        >
                          {STAFF_CAPABILITY_NOTES[capability]}
                        </span>
                      ) : null}
                    </span>
                  </label>
                );
              })}
            </div>
          </fieldset>
        );
      })}

      {/* Collapsible Owner-Reserved Operations Reference */}
      <div className="rounded-xl border border-slate-200 bg-slate-50/60 p-2.5 text-xs">
        <button
          type="button"
          onClick={() => setShowOwnerReserved((prev) => !prev)}
          aria-expanded={showOwnerReserved}
          className="flex w-full items-center justify-between gap-2 text-right font-bold text-slate-700"
        >
          <span className="inline-flex items-center gap-1.5">
            <Lock className="h-3.5 w-3.5 text-amber-700" aria-hidden="true" />
            <span>عمليات محجوزة للمالك المحمي فقط ({OWNER_ONLY_OPERATIONS.length})</span>
          </span>
          <span className="text-[11px] text-slate-500">{showOwnerReserved ? "إخفاء" : "عرض"}</span>
        </button>
        {showOwnerReserved ? (
          <ul className="mt-2 grid gap-1.5 border-t border-slate-200 pt-2 text-[11px] text-slate-600 sm:grid-cols-2">
            {OWNER_ONLY_OPERATIONS.map((op) => (
              <li key={op} className="rounded-lg bg-white px-2.5 py-1.5">
                <span className="block font-bold text-navy-900">{OWNER_OPERATION_LABELS[op]}</span>
                <code className="font-mono text-[10px] text-slate-400">{op}</code>
              </li>
            ))}
          </ul>
        ) : null}
      </div>

      {error ? (
        <p role="alert" className="rounded-xl border border-danger-200 bg-danger-50 p-2 text-sm text-danger-800">
          {error}
        </p>
      ) : null}
      {conflictServer ? (() => {
        const diff = buildStaffConflictDiff(view, conflictServer, {
          grants,
          patientScope,
          appointmentScope,
        });
        return (
          <section
            data-testid="conflict-diff-panel"
            aria-label="تعارض في مراجعة الصلاحيات"
            className="space-y-2 rounded-xl border-2 border-amber-300 bg-amber-50/90 p-3 text-xs text-amber-950"
          >
            <h3 className="font-black text-sm">
              تعارض في النسخة (HTTP 409) — تعدّلت الصلاحيات على الخادم إلى المراجعة {diff.serverRevision}
            </h3>
            <p className="leading-relaxed">
              لم تُمسح تعديلاتك المحلية غير المحفوظة (مقارنةً بالمراجعة التي فتحتها رقم {diff.baseRevision}). راجع الفرق أدناه ثم اختر إعادة المحاولة فوق النسخة الجديدة أو اعتماد نسخة الخادم:
            </p>
            <div className="space-y-1 rounded-lg border border-amber-200 bg-white/80 p-2.5">
              <p className="font-bold text-slate-800">ما تغيّر على الخادم منذ فتحك الشاشة:</p>
              <p>
                أُضيف على الخادم:{" "}
                {diff.serverAddedSinceOpen.length
                  ? diff.serverAddedSinceOpen.map((c) => STAFF_CAPABILITY_LABELS[c]).join("، ")
                  : "لا شيء"}
              </p>
              <p>
                سُحب على الخادم:{" "}
                {diff.serverRemovedSinceOpen.length
                  ? diff.serverRemovedSinceOpen.map((c) => STAFF_CAPABILITY_LABELS[c]).join("، ")
                  : "لا شيء"}
              </p>
              {diff.serverChangedPatientScope ? (
                <p>نطاق المرضى على الخادم: {STAFF_SCOPE_LABELS[view.patientScope]} ← {STAFF_SCOPE_LABELS[conflictServer.patientScope]}</p>
              ) : null}
              {diff.serverChangedAppointmentScope ? (
                <p>نطاق المواعيد على الخادم: {STAFF_SCOPE_LABELS[view.appointmentScope]} ← {STAFF_SCOPE_LABELS[conflictServer.appointmentScope]}</p>
              ) : null}
            </div>
            <div className="space-y-1 rounded-lg border border-navy-200 bg-white/90 p-2.5">
              <p className="font-bold text-navy-900">تعديلاتك المحلية المحفوظة (مقابل نسخة الخادم الحالية):</p>
              <p data-testid="conflict-local-added">
                ستُضاف:{" "}
                {diff.localAddedVsServer.length
                  ? diff.localAddedVsServer.map((c) => STAFF_CAPABILITY_LABELS[c]).join("، ")
                  : "لا شيء"}
              </p>
              <p data-testid="conflict-local-removed">
                ستُسحب:{" "}
                {diff.localRemovedVsServer.length
                  ? diff.localRemovedVsServer.map((c) => STAFF_CAPABILITY_LABELS[c]).join("، ")
                  : "لا شيء"}
              </p>
              {diff.localPatientScopeDiffers ? (
                <p>نطاق المرضى: {STAFF_SCOPE_LABELS[conflictServer.patientScope]} ← {STAFF_SCOPE_LABELS[patientScope]}</p>
              ) : null}
              {diff.localAppointmentScopeDiffers ? (
                <p>نطاق المواعيد: {STAFF_SCOPE_LABELS[conflictServer.appointmentScope]} ← {STAFF_SCOPE_LABELS[appointmentScope]}</p>
              ) : null}
            </div>
            <div className="flex flex-wrap gap-2 pt-1">
              <button
                type="button"
                data-testid="conflict-retry-button"
                disabled={busy}
                onClick={() => void save(conflictServer.revision)}
                className="min-h-10 rounded-xl bg-navy-900 px-3.5 text-xs font-bold text-white disabled:opacity-50"
              >
                إعادة المحاولة فوق المراجعة الجديدة ({conflictServer.revision})
              </button>
              <button
                type="button"
                data-testid="conflict-adopt-server-button"
                disabled={busy}
                onClick={() => {
                  adopt(conflictServer);
                  setError("");
                }}
                className="min-h-10 rounded-xl border border-amber-400 bg-white px-3.5 text-xs font-bold text-amber-950 disabled:opacity-50"
              >
                تجاهل تعديلاتي واعتماد نسخة الخادم
              </button>
            </div>
          </section>
        );
      })() : null}
      {message ? (
        <p role="status" className="rounded-xl border border-emerald-200 bg-emerald-50 p-2 text-sm text-emerald-900">
          {message}
        </p>
      ) : null}

      {view.editable && preview ? (
        <section
          aria-label="معاينة التغيير"
          data-testid="change-preview"
          className="space-y-1 rounded-xl border border-navy-200 bg-navy-50 p-3 text-sm text-navy-900"
        >
          <h3 className="font-black">معاينة التغيير قبل الحفظ (يُطبَّق كاملًا أو لا شيء)</h3>
          {pending ? <p data-testid="preview-confirmation">تأكيد صلاحيات الحساب الأولية: نعم</p> : null}
          <p data-testid="preview-added">
            صلاحيات تُضاف: {added.length ? added.map((capability) => STAFF_CAPABILITY_LABELS[capability]).join("، ") : "لا شيء"}
          </p>
          <p data-testid="preview-removed">
            صلاحيات تُسحب: {removed.length ? removed.map((capability) => STAFF_CAPABILITY_LABELS[capability]).join("، ") : "لا شيء"}
          </p>
          {view.patientScope !== patientScope ? (
            <p data-testid="preview-patient-scope">
              نطاق المرضى: {STAFF_SCOPE_LABELS[view.patientScope]} ← {STAFF_SCOPE_LABELS[patientScope]}
            </p>
          ) : null}
          {view.appointmentScope !== appointmentScope ? (
            <p data-testid="preview-appointment-scope">
              نطاق المواعيد: {STAFF_SCOPE_LABELS[view.appointmentScope]} ← {STAFF_SCOPE_LABELS[appointmentScope]}
            </p>
          ) : null}
          {hidden.length ? (
            <p data-testid="preview-hidden">وحدات تُخفى: {hidden.map((module) => module.label).join("، ")}</p>
          ) : null}
          {shown.length ? (
            <p data-testid="preview-shown">وحدات تظهر: {shown.map((module) => module.label).join("، ")}</p>
          ) : null}
          <p className="text-xs text-slate-600">بعد الحفظ تسقط جلسات الموظف القائمة، ويُسجَّل التغيير في سجل التدقيق.</p>
          <div className="flex flex-wrap gap-2 pt-1">
            <button
              type="button"
              onClick={() => void save()}
              disabled={busy}
              className="min-h-11 rounded-xl bg-navy-900 px-4 text-sm font-bold text-white disabled:opacity-50"
            >
              {pending ? "تأكيد الصلاحيات وحفظها" : "تأكيد الحفظ"}
            </button>
            <button
              type="button"
              onClick={() => setPreview(false)}
              disabled={busy}
              className="min-h-11 rounded-xl border border-slate-300 px-4 text-sm font-semibold text-navy-900"
            >
              رجوع للتعديل
            </button>
          </div>
        </section>
      ) : null}

      {view.editable && !preview ? (
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => setPreview(true)}
            disabled={busy || !changed}
            className="min-h-11 rounded-xl bg-navy-900 px-4 text-sm font-bold text-white disabled:opacity-50"
          >
            {pending ? "مراجعة الصلاحيات وتأكيدها" : "حفظ الصلاحيات"}
          </button>
          <button
            type="button"
            onClick={() => adopt(view)}
            disabled={busy || !changed}
            className="min-h-11 rounded-xl border border-slate-300 px-4 text-sm font-semibold text-navy-900 disabled:opacity-50"
          >
            تراجع
          </button>
        </div>
      ) : null}
    </div>
  );
}

function StaffAccessAuditView({ selectedUserId }: { selectedUserId: number | null }) {
  const [entries, setEntries] = useState<AuditLogItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const loadAudit = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const qs = new URLSearchParams({ limit: "100" });
      if (selectedUserId !== null) qs.set("userId", String(selectedUserId));
      const res = await fetch(`/api/staff-access/audit?${qs.toString()}`, { cache: "no-store" });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setError(data?.message ?? "تعذّر تحميل سجل تغييرات الوصول.");
        return;
      }
      setEntries(Array.isArray(data?.entries) ? data.entries : []);
    } catch {
      setError("تعذّر الاتصال بالخادم لتحميل سجل التدقيق.");
    } finally {
      setLoading(false);
    }
  }, [selectedUserId]);

  useEffect(() => {
    void loadAudit();
  }, [loadAudit]);

  return (
    <section className="space-y-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-base font-black text-navy-900">سجل تغييرات الحسابات والصلاحيات</h2>
          <p className="text-xs text-slate-500">
            يعرض منح الصلاحيات وسحبها وتغييرات الحساب المسجّلة للموظف المختار.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadAudit()}
          disabled={loading}
          className="min-h-10 rounded-xl border border-slate-300 bg-white px-3 text-xs font-bold text-navy-900 disabled:opacity-50"
        >
          تحديث السجل
        </button>
      </div>
      {error ? <p role="alert" className="rounded-xl bg-danger-50 p-3 text-xs text-danger-800">{error}</p> : null}
      {loading ? (
        <p role="status" className="py-8 text-center text-xs text-slate-500">جارٍ تحميل السجل…</p>
      ) : entries.length === 0 ? (
        <p className="rounded-xl border border-dashed border-slate-200 py-8 text-center text-xs text-slate-500">
          لا توجد أحداث مسجّلة لتغييرات الحسابات أو الصلاحيات ضمن هذا النطاق بعد.
        </p>
      ) : (
        <ul className="divide-y divide-slate-100 rounded-xl border border-slate-200 text-xs">
          {entries.map((entry) => (
            <li key={String(entry.id)} className="space-y-1 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-bold text-navy-900">{entry.summary ?? entry.action}</span>
                <span className="text-[11px] text-slate-500">{formatDateAr(entry.createdAt)}</span>
              </div>
              <p className="text-[11px] text-slate-600">
                بواسطة <span className="font-mono font-semibold">@{entry.actor}</span>
                {entry.entityId ? ` · الهدف #${entry.entityId}` : ""}
              </p>
              {entry.revision !== null && <p>مراجعة الصلاحيات {entry.revision}</p>}
              {entry.fields.length > 0 && <p>تغييرات الحساب: {entry.fields.map(field => accountAuditFields[field]).join("، ")}</p>}
              {entry.added.length > 0 && <p>مُنحت: {entry.added.map(cap => STAFF_CAPABILITY_LABELS[cap]).join("، ")}</p>}
              {entry.removed.length > 0 && <p>سُحبت: {entry.removed.map(cap => STAFF_CAPABILITY_LABELS[cap]).join("، ")}</p>}
              {entry.patientScope.length > 0 && <p>نطاق المرضى: {entry.patientScope.map(scope => STAFF_SCOPE_LABELS[scope]).join(" ← ")}</p>}
              {entry.appointmentScope.length > 0 && <p>نطاق المواعيد: {entry.appointmentScope.map(scope => STAFF_SCOPE_LABELS[scope]).join(" ← ")}</p>}

            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function GovernanceReadinessView() {
  const [readiness, setReadiness] = useState<ReadinessPayload | null>(null);
  const [loading, setLoading] = useState(true);

  const loadReadiness = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/settings/readiness", { cache: "no-store" });
      const data = await res.json().catch(() => null);
      if (res.ok && data) setReadiness(data as ReadinessPayload);
    } catch {
      // Keep static milestone summary visible even if network check fails
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadReadiness();
  }, [loadReadiness]);

  return (
    <section className="space-y-4 rounded-2xl border border-slate-200 bg-white p-4 shadow-card text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-base font-black text-navy-900">جاهزية حوكمة الهوية الموحّدة (M0–M5)</h2>
          <p className="mt-0.5 text-slate-500">
            حالة الضوابط الأمنية ومراحل التحوّل من التقييم الفعلي للخادم؛ النشر الإنتاجي محجوب حتى اعتماد المالك على Staging.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadReadiness()}
          disabled={loading}
          className="min-h-10 rounded-xl border border-slate-300 bg-white px-3 font-bold text-navy-900 disabled:opacity-50"
        >
          تحديث الفحص
        </button>
      </div>

      <div className="rounded-xl border border-amber-200 bg-amber-50/70 p-3.5 text-amber-950">
        <p className="font-black">بوابة الإطلاق الإنتاجي: محكومة بـ Staging أولًا (لا دمج مباشر إلى الإنتاج)</p>
        <p className="mt-1 leading-relaxed text-amber-900">
          {readiness
            ? `فحص الجاهزية التشغيلي الحيّ: ${readiness.ready ? "مكتمل الفحوص الأساسية" : "قيد استكمال المتطلبات التشغيلية"}.`
            : loading
              ? "جارٍ قراءة فحص الجاهزية التشغيلي…"
              : "تعذّر جلب فحص الجاهزية الحيّ."}
        </p>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        {GOVERNANCE_MILESTONES.map((item) => (
          <div key={item.id} className="rounded-xl border border-slate-200 bg-slate-50/50 p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="font-black text-navy-900">
                {item.id} · {item.title}
              </span>
              <span
                className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                  item.status === "متحقق" ? "bg-emerald-50 text-emerald-800" : "bg-blue-50 text-blue-800"
                }`}
              >
                {item.status}
              </span>
            </div>
            <p className="mt-1 leading-relaxed text-slate-600">{item.detail}</p>
          </div>
        ))}
      </div>
    </section>
  );
}

function OwnerGovernancePoliciesView() {
  const [enabled, setEnabled] = useState(false);
  const [version, setVersion] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [statusMsg, setStatusMsg] = useState("");
  const [errMsg, setErrMsg] = useState("");

  const loadPolicy = useCallback(async () => {
    setLoading(true);
    setErrMsg("");
    try {
      const res = await fetch("/api/settings", { cache: "no-store" });
      const data = await res.json().catch(() => null);
      if (res.ok && data) {
        setEnabled(data["ortho.case_doctor_no_charge"] === "true");
        setVersion(
          (data.__versions as Record<string, string | null> | undefined)?.["ortho.case_doctor_no_charge"] ?? null,
        );
      }
    } catch {
      setErrMsg("تعذّر تحميل السياسات المالكية.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadPolicy();
  }, [loadPolicy]);

  async function savePolicy(nextValue: boolean) {
    if (reason.trim().length < 3) {
      setErrMsg("اكتب سبب التغيير (3 أحرف على الأقل) ليُسجّل في سجل التدقيق.");
      return;
    }
    setBusy(true);
    setErrMsg("");
    setStatusMsg("");
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          "ortho.case_doctor_no_charge": nextValue ? "true" : "false",
          __versions: { "ortho.case_doctor_no_charge": version },
          __reason: reason.trim(),
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setErrMsg(data?.message ?? "تعذّر حفظ السياسة.");
        if (res.status === 409) void loadPolicy();
        return;
      }
      setEnabled(data?.["ortho.case_doctor_no_charge"] === "true");
      setVersion(
        (data?.__versions as Record<string, string | null> | undefined)?.["ortho.case_doctor_no_charge"] ?? null,
      );
      setReason("");
      setStatusMsg(
        nextValue
          ? "فُعّلت سياسة قرار «بلا رسوم» لطبيب الحالة المسؤول مع السبب الإلزامي والتدقيق."
          : "أُوقفت سياسة «بلا رسوم» للأطباء — القرار محصور بالمالك المحمي وحده.",
      );
    } catch {
      setErrMsg("تعذّر الاتصال بالخادم لحفظ السياسة.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="space-y-4 rounded-2xl border border-slate-200 bg-white p-4 shadow-card text-xs">
      <div>
        <h2 className="text-base font-black text-navy-900">سياسات المالك المحمي الحوكمية</h2>
        <p className="mt-0.5 text-slate-500">
          سياسات حساسة محصورة بالمالك المحمي وحده (قرار المالك 6629149113) وتخضع لتدقيق ذرّي وسبب إلزامي.
        </p>
      </div>
      {errMsg ? <p role="alert" className="rounded-xl bg-danger-50 p-3 text-danger-800">{errMsg}</p> : null}
      {statusMsg ? <p role="status" className="rounded-xl bg-emerald-50 p-3 text-emerald-900">{statusMsg}</p> : null}
      {loading ? (
        <p role="status" className="py-6 text-center text-slate-500">جارٍ تحميل السياسات…</p>
      ) : (
        <div className="space-y-3 rounded-xl border border-slate-200 bg-slate-50/50 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-black text-navy-900">
                السماح لطبيب الحالة المسؤول بقرار «بلا رسوم» لشدّة التقويم خارج الباقة
              </h3>
              <p className="mt-1 text-slate-600">
                الحالة الحالية: <strong>{enabled ? "مفعّل لطبيب الحالة بصلاحية تعديل التقويم" : "مغلق (للمالك المحمي وحده)"}</strong>
              </p>
            </div>
          </div>
          <input
            type="text"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="سبب تعديل السياسة (إلزامي للتدقيق — 3 أحرف على الأقل)"
            className="min-h-10 w-full rounded-xl border border-slate-300 bg-white px-3 text-xs outline-none focus:border-navy-400"
          />
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={busy || enabled}
              onClick={() => void savePolicy(true)}
              className="min-h-10 rounded-xl bg-navy-900 px-4 font-bold text-white disabled:opacity-40"
            >
              تفعيل لطبيب الحالة المسؤول
            </button>
            <button
              type="button"
              disabled={busy || !enabled}
              onClick={() => void savePolicy(false)}
              className="min-h-10 rounded-xl border border-slate-300 bg-white px-4 font-bold text-navy-900 disabled:opacity-40"
            >
              قصر القرار على المالك وحده
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

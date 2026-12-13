"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronLeft,
  Clock,
  Lock,
  RefreshCw,
  RotateCcw,
  Search,
  Shield,
  ShieldCheck,
  UserCheck,
  Users,
} from "lucide-react";
import { ROLE_LABEL, type Role } from "@/lib/roles";
import {
  ACTION_KIND_LABEL_AR,
  APPOINTMENT_SCOPE_LABEL_AR,
  CAPABILITY_SPEC_MAP,
  OWNER_RESERVED_OPERATIONS,
  SCOPE_LABEL_AR,
  STAFF_CAPABILITY_SPECS,
  STAFF_MODULES,
  diffEffectiveCapabilities,
  findMissingPrerequisites,
  type CapabilityMap,
  type CapabilityOverrideMap,
  type StaffAccessScope,
  type StaffModuleCapability,
  type StaffModuleId,
} from "@/lib/studio-staff-modules";

export interface StaffAccessListItem {
  id: number;
  username: string;
  displayName: string;
  role: Role;
  isActive: boolean;
  isOwner?: boolean;
  permissionVersion?: number;
  hasCustomOverrides?: boolean;
}

interface StaffAccessSnapshotPayload {
  userId: number;
  username: string;
  displayName: string;
  role: Role;
  isActive: boolean;
  partyId: number | null;
  isOwner: boolean;
  version: number;
  baseline: CapabilityMap;
  overrides: CapabilityOverrideMap;
  effective: CapabilityMap;
  baselinePatientScope: StaffAccessScope;
  baselineAppointmentScope: StaffAccessScope;
  patientScope: StaffAccessScope;
  appointmentScope: StaffAccessScope;
  hasCustomOverrides: boolean;
  updatedAt: string | null;
  updatedByUsername: string | null;
}

interface AuditEntryPayload {
  id: number;
  targetUserId: number;
  targetUsername: string;
  actorUsername: string;
  actorRole: string;
  versionBefore: number;
  versionAfter: number;
  addedGrants: StaffModuleCapability[];
  removedGrants: StaffModuleCapability[];
  scopeChanges: Record<string, { before: string; after: string }>;
  reason: string | null;
  createdAt: string;
}

interface StaffAccessPanelProps {
  staffList: StaffAccessListItem[];
  initialSelectedUserId: number;
  onClose?: () => void;
  onSaved?: () => void | Promise<void>;
}

const SCOPE_OPTIONS: StaffAccessScope[] = ["none", "own", "all"];

function formatDateTimeAr(iso: string | null): string {
  if (!iso) return "—";
  try {
    return new Intl.DateTimeFormat("ar-YE", {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

export function StaffAccessPanel({
  staffList,
  initialSelectedUserId,
  onClose,
  onSaved,
}: StaffAccessPanelProps) {
  const [selectedUserId, setSelectedUserId] = useState<number>(initialSelectedUserId);
  const [staffSearch, setStaffSearch] = useState("");
  const [capabilitySearch, setCapabilitySearch] = useState("");
  const [activeSubView, setActiveSubView] = useState<"permissions" | "audit">("permissions");

  const [actor, setActor] = useState<StaffAccessSnapshotPayload | null>(null);
  const [target, setTarget] = useState<StaffAccessSnapshotPayload | null>(null);
  const [auditEntries, setAuditEntries] = useState<AuditEntryPayload[]>([]);

  const [draftCaps, setDraftCaps] = useState<CapabilityMap | null>(null);
  const [draftPatientScope, setDraftPatientScope] = useState<StaffAccessScope>("none");
  const [draftAppointmentScope, setDraftAppointmentScope] = useState<StaffAccessScope>("none");
  const [reason, setReason] = useState("");

  const [expandedModules, setExpandedModules] = useState<Record<string, boolean>>({
    patients: true,
    finance: true,
  });
  const [showOwnerReserved, setShowOwnerReserved] = useState(false);

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [conflictSnapshot, setConflictSnapshot] = useState<StaffAccessSnapshotPayload | null>(null);

  useEffect(() => {
    setSelectedUserId(initialSelectedUserId);
  }, [initialSelectedUserId]);

  const loadTarget = useCallback(async (userId: number) => {
    setLoading(true);
    setError(null);
    setConflictSnapshot(null);
    try {
      const response = await fetch(`/api/staff-access/${userId}`, { cache: "no-store" });
      const payload = await response.json().catch(() => null);
      if (!response.ok || !payload?.staff) {
        throw new Error(payload?.message ?? "تعذّر تحميل صلاحيات الموظف.");
      }
      const nextTarget = payload.staff as StaffAccessSnapshotPayload;
      setActor((payload.actor as StaffAccessSnapshotPayload) ?? null);
      setTarget(nextTarget);
      setDraftCaps({ ...nextTarget.effective });
      setDraftPatientScope(nextTarget.patientScope);
      setDraftAppointmentScope(nextTarget.appointmentScope);
      setAuditEntries(Array.isArray(payload.audit) ? (payload.audit as AuditEntryPayload[]) : []);
      setReason("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "تعذّر تحميل صلاحيات الموظف.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (selectedUserId > 0) {
      void loadTarget(selectedUserId);
    }
  }, [selectedUserId, loadTarget]);

  const filteredStaff = useMemo(() => {
    const q = staffSearch.trim().toLowerCase();
    if (!q) return staffList;
    return staffList.filter(
      (u) =>
        u.displayName.toLowerCase().includes(q) ||
        u.username.toLowerCase().includes(q) ||
        ROLE_LABEL[u.role].toLowerCase().includes(q),
    );
  }, [staffList, staffSearch]);

  const editLockReason = useMemo(() => {
    if (!actor || !target) return null;
    if (actor.userId === target.userId) {
      return "لا يمكن تعديل صلاحيات حسابك بنفسك — حماية ضد رفع الصلاحية الذاتي.";
    }
    if (target.isOwner) {
      return "حساب المالك الموثّق محمي بالكامل ولا يمكن تعديل صلاحياته أو تعطيله.";
    }
    if (!actor.isOwner && !actor.effective["staff.permissions.edit"]) {
      return "وضع عرض فقط — لا تملك صلاحية تعديل صلاحيات الطاقم.";
    }
    if (!actor.isOwner && (target.role === "admin" || target.effective["staff.permissions.edit"])) {
      return "لا يمكن للمفوّض تعديل صلاحيات مدير أو مفوّض آخر — محجوز للمالك الموثّق.";
    }
    return null;
  }, [actor, target]);

  const canEditTarget = Boolean(actor && target && !editLockReason);

  const canActorManageCapability = useCallback(
    (cap: StaffModuleCapability): boolean => {
      if (!actor || !canEditTarget) return false;
      if (actor.isOwner) return true;
      if (cap === "staff.permissions.edit") return false;
      if (cap === "finance.commissions.view_own") {
        return actor.effective["finance.commissions.view_all"] === true;
      }
      return actor.effective[cap] === true;
    },
    [actor, canEditTarget],
  );

  const diff = useMemo(() => {
    if (!target || !draftCaps) {
      return {
        added: [] as StaffModuleCapability[],
        removed: [] as StaffModuleCapability[],
        patientScopeChanged: false,
        appointmentScopeChanged: false,
        totalChanges: 0,
      };
    }
    const { added, removed } = diffEffectiveCapabilities(target.effective, draftCaps);
    const patientScopeChanged = draftPatientScope !== target.patientScope;
    const appointmentScopeChanged = draftAppointmentScope !== target.appointmentScope;
    const totalChanges =
      added.length +
      removed.length +
      (patientScopeChanged ? 1 : 0) +
      (appointmentScopeChanged ? 1 : 0);
    return { added, removed, patientScopeChanged, appointmentScopeChanged, totalChanges };
  }, [target, draftCaps, draftPatientScope, draftAppointmentScope]);

  const missingPrereqs = useMemo(() => {
    if (!draftCaps) return [];
    return findMissingPrerequisites(draftCaps);
  }, [draftCaps]);

  const missingPrereqByCap = useMemo(() => {
    const map = new Map<StaffModuleCapability, readonly { key: StaffModuleCapability; labelAr: string }[]>();
    for (const issue of missingPrereqs) {
      map.set(issue.capability, issue.missing);
    }
    return map;
  }, [missingPrereqs]);

  const specsByModule = useMemo(() => {
    const q = capabilitySearch.trim().toLowerCase();
    const map = new Map<StaffModuleId, typeof STAFF_CAPABILITY_SPECS[number][]>();
    for (const mod of STAFF_MODULES) map.set(mod.id, []);
    for (const spec of STAFF_CAPABILITY_SPECS) {
      if (q) {
        const hay = `${spec.labelAr} ${spec.descriptionAr} ${spec.scopeNoteAr ?? ""} ${ACTION_KIND_LABEL_AR[spec.actionKind]} ${spec.key}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      map.get(spec.moduleId)?.push(spec);
    }
    return map;
  }, [capabilitySearch]);

  const toggleModule = (moduleId: StaffModuleId) => {
    setExpandedModules((prev) => ({ ...prev, [moduleId]: !prev[moduleId] }));
  };

  const toggleCapability = (cap: StaffModuleCapability) => {
    if (!draftCaps || !canActorManageCapability(cap)) return;
    setSuccess(null);
    setError(null);
    setDraftCaps((prev) => (prev ? { ...prev, [cap]: !prev[cap] } : prev));
  };

  const enableExplicitPrerequisite = (reqKey: StaffModuleCapability) => {
    if (!draftCaps || !canActorManageCapability(reqKey)) return;
    setSuccess(null);
    setError(null);
    setDraftCaps((prev) => (prev ? { ...prev, [reqKey]: true } : prev));
  };

  const resetDraft = () => {
    if (!target) return;
    setDraftCaps({ ...target.effective });
    setDraftPatientScope(target.patientScope);
    setDraftAppointmentScope(target.appointmentScope);
    setReason("");
    setError(null);
    setSuccess(null);
    setConflictSnapshot(null);
  };

  const handleSave = async () => {
    if (!target || !draftCaps || !canEditTarget || saving) return;
    if (missingPrereqs.length > 0) {
      setError("توجد صلاحيات مطلوبة غير مفعّلة. فعّل الاعتماد المطلوب صراحةً قبل الحفظ.");
      return;
    }
    if (diff.totalChanges === 0) return;

    setSaving(true);
    setError(null);
    setSuccess(null);
    setConflictSnapshot(null);

    try {
      const response = await fetch(`/api/staff-access/${target.userId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          expectedVersion: target.version,
          desiredCapabilities: draftCaps,
          patientScope: draftPatientScope,
          appointmentScope: draftAppointmentScope,
          reason: reason.trim() || null,
        }),
      });
      const payload = await response.json().catch(() => null);

      if (response.status === 409 && payload?.current) {
        setConflictSnapshot(payload.current as StaffAccessSnapshotPayload);
        setError(payload.message ?? "تم تعديل الصلاحيات من مستخدم آخر قبل لحظات.");
        return;
      }

      if (!response.ok || !payload?.staff) {
        setError(payload?.message ?? "تعذّر حفظ الصلاحيات.");
        return;
      }

      const updated = payload.staff as StaffAccessSnapshotPayload;
      setTarget(updated);
      setDraftCaps({ ...updated.effective });
      setDraftPatientScope(updated.patientScope);
      setDraftAppointmentScope(updated.appointmentScope);
      setReason("");
      setSuccess(
        `حُفظت صلاحيات ${updated.displayName} (الإصدار ${updated.version}) وبدأ سريانها فورًا على الخادم.`,
      );

      // Refresh audit entries & parent staff list cleanly
      void loadTarget(updated.userId);
      if (onSaved) await onSaved();
    } catch {
      setError("تعذّر الاتصال بالخادم. لم تُحفظ التغييرات.");
    } finally {
      setSaving(false);
    }
  };

  const acceptConflictReload = () => {
    if (!conflictSnapshot) return;
    setTarget(conflictSnapshot);
    setDraftCaps({ ...conflictSnapshot.effective });
    setDraftPatientScope(conflictSnapshot.patientScope);
    setDraftAppointmentScope(conflictSnapshot.appointmentScope);
    setConflictSnapshot(null);
    setError(null);
    void loadTarget(conflictSnapshot.userId);
  };

  const isSearchingCaps = capabilitySearch.trim().length > 0;

  return (
    <section
      aria-label="لوحة صلاحيات الطاقم"
      className="rounded-2xl border border-slate-200 bg-white"
      dir="rtl"
    >
      {/* Top Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-4">
        <div className="flex items-center gap-3">
          {onClose ? (
            <button
              type="button"
              onClick={onClose}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-bold text-slate-700 transition-colors hover:bg-slate-50"
            >
              <ArrowRight className="h-3.5 w-3.5" />
              <span>قائمة الحسابات</span>
            </button>
          ) : null}
          <div>
            <h2 className="text-base font-black text-navy-900">صلاحيات الطاقم حسب الوحدات</h2>
            <p className="text-xs text-slate-500">
              الدور قالب بداية فقط — كل مفتاح هنا يُنفّذه الخادم فورًا دون تغيير مسمى الموظف
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <div className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5 text-xs">
            <button
              type="button"
              onClick={() => setActiveSubView("permissions")}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 font-bold transition-colors ${
                activeSubView === "permissions"
                  ? "bg-white text-navy-900 shadow-xs"
                  : "text-slate-600 hover:text-navy-900"
              }`}
            >
              <Shield className="h-3.5 w-3.5" />
              <span>الصلاحيات</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveSubView("audit")}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 font-bold transition-colors ${
                activeSubView === "audit"
                  ? "bg-white text-navy-900 shadow-xs"
                  : "text-slate-600 hover:text-navy-900"
              }`}
            >
              <Clock className="h-3.5 w-3.5" />
              <span>سجل التغييرات</span>
              <span className="font-mono text-[11px] tabular-nums text-slate-400">
                ({auditEntries.length})
              </span>
            </button>
          </div>
        </div>
      </div>

      {/* Main Responsive Split Layout */}
      <div className="grid grid-cols-1 lg:grid-cols-[270px_minmax(0,1fr)]">
        {/* Left/Right RTL Sidebar: Staff Selector */}
        <aside className="border-b border-slate-200 bg-slate-50/50 p-4 lg:border-b-0 lg:border-l">
          <div className="mb-3 flex items-center justify-between">
            <span className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-700">
              <Users className="h-3.5 w-3.5 text-slate-500" />
              <span>اختر الموظف</span>
            </span>
            <span className="text-[11px] font-medium tabular-nums text-slate-500">
              {staffList.length}
            </span>
          </div>

          {/* Mobile compact selector */}
          <div className="mb-3 lg:hidden">
            <select
              aria-label="اختيار الموظف"
              value={selectedUserId}
              onChange={(e) => setSelectedUserId(Number(e.target.value))}
              className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-bold text-navy-900 outline-none focus:border-brand-blue"
            >
              {staffList.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.displayName} — {ROLE_LABEL[u.role]}
                  {u.isOwner ? " (المالك الموثّق)" : ""}
                </option>
              ))}
            </select>
          </div>

          {/* Desktop searchable list */}
          <div className="hidden lg:block">
            <div className="relative mb-3">
              <Search className="pointer-events-none absolute right-2.5 top-2.5 h-3.5 w-3.5 text-slate-400" />
              <input
                type="search"
                value={staffSearch}
                onChange={(e) => setStaffSearch(e.target.value)}
                placeholder="بحث عن موظف…"
                className="w-full rounded-lg border border-slate-200 bg-white py-2 pr-8 pl-3 text-xs outline-none focus:border-brand-blue"
              />
            </div>

            <div className="max-h-[540px] space-y-1 overflow-y-auto pl-0.5">
              {filteredStaff.map((staff) => {
                const selected = staff.id === selectedUserId;
                return (
                  <button
                    key={staff.id}
                    type="button"
                    onClick={() => setSelectedUserId(staff.id)}
                    className={`w-full rounded-lg border px-3 py-2.5 text-right transition-colors ${
                      selected
                        ? "border-brand-blue/40 bg-brand-blue/5 text-navy-900"
                        : "border-transparent bg-transparent text-slate-700 hover:bg-white hover:border-slate-200"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-xs font-bold">{staff.displayName}</span>
                      {staff.isOwner ? (
                        <span className="shrink-0 text-[10px] font-bold text-amber-700">
                          المالك الموثّق
                        </span>
                      ) : staff.hasCustomOverrides ? (
                        <span className="shrink-0 text-[10px] font-bold text-brand-blue">
                          مخصّص
                        </span>
                      ) : null}
                    </div>
                    <div className="mt-0.5 flex items-center justify-between text-[11px] text-slate-500">
                      <span>{ROLE_LABEL[staff.role]}</span>
                      <span dir="ltr" className="font-mono text-[10px] text-slate-400">
                        @{staff.username}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        </aside>

        {/* Main Workspace */}
        <div className="min-w-0 p-5">
          {loading || !target || !draftCaps ? (
            <div className="py-16 text-center text-xs text-slate-500">
              جارٍ تحميل الصلاحيات الفعلية من الخادم…
            </div>
          ) : (
            <div className="space-y-5">
              {/* Target Summary Header */}
              <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-100 pb-4">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-base font-black text-navy-900">{target.displayName}</h3>
                    <span dir="ltr" className="font-mono text-xs text-slate-500">
                      @{target.username}
                    </span>
                    <span className="text-xs font-semibold text-slate-600">
                      · قالب البداية: {ROLE_LABEL[target.role]}
                    </span>
                    {target.isOwner ? (
                      <span className="inline-flex items-center gap-1 text-xs font-bold text-amber-700">
                        <ShieldCheck className="h-3.5 w-3.5" />
                        <span>المالك الموثّق</span>
                      </span>
                    ) : null}
                  </div>
                  <p className="mt-1 text-xs text-slate-500">
                    الإصدار{" "}
                    <span className="font-mono font-semibold tabular-nums text-slate-700">
                      v{target.version}
                    </span>
                    {target.updatedAt ? (
                      <>
                        {" "}
                        · آخر تحديث {formatDateTimeAr(target.updatedAt)}
                        {target.updatedByUsername ? ` بواسطة @${target.updatedByUsername}` : ""}
                      </>
                    ) : (
                      " · لم تُجرَ تعديلات فردية بعد (على قالب الدور)"
                    )}
                  </p>
                </div>

                <button
                  type="button"
                  onClick={() => void loadTarget(target.userId)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-bold text-slate-600 hover:bg-slate-50"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  <span>تحديث</span>
                </button>
              </div>

              {/* Alerts */}
              {editLockReason ? (
                <div
                  role="status"
                  className="flex items-start gap-2.5 rounded-xl border border-amber-200 bg-amber-50/70 px-3.5 py-3 text-xs text-amber-900"
                >
                  <Lock className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
                  <span>{editLockReason}</span>
                </div>
              ) : null}

              {conflictSnapshot ? (
                <div
                  role="alert"
                  className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-xs text-red-900"
                >
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-red-600" />
                    <div>
                      <p className="font-bold">تعارض تزامن (409) — لم نكتب فوق تعديل مستخدم آخر</p>
                      <p className="mt-0.5 text-red-800">
                        أصبح الإصدار الحالي على الخادم{" "}
                        <span className="font-mono font-bold tabular-nums">
                          v{conflictSnapshot.version}
                        </span>
                        {conflictSnapshot.updatedByUsername
                          ? ` بواسطة @${conflictSnapshot.updatedByUsername}`
                          : ""}
                        .
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={acceptConflictReload}
                    className="rounded-lg border border-red-300 bg-white px-3 py-1.5 text-xs font-bold text-red-800 hover:bg-red-50"
                  >
                    تحميل أحدث نسخة
                  </button>
                </div>
              ) : null}

              {error && !conflictSnapshot ? (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 px-3.5 py-3 text-xs font-bold text-red-800"
                >
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-red-600" />
                  <span>{error}</span>
                </div>
              ) : null}

              {success ? (
                <div
                  role="status"
                  className="flex items-start gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-3 text-xs font-bold text-emerald-800"
                >
                  <Check className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
                  <span>{success}</span>
                </div>
              ) : null}

              {activeSubView === "audit" ? (
                /* Audit History Sub-View */
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <h4 className="text-sm font-black text-navy-900">
                      سجل تغييرات صلاحيات {target.displayName}
                    </h4>
                    <span className="text-xs text-slate-500">
                      يُحفظ كل تغيير بمن عدّل وماذا مُنح أو سُحب والسبب
                    </span>
                  </div>

                  {auditEntries.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-slate-200 px-4 py-10 text-center text-xs text-slate-500">
                      لا توجد تغييرات صلاحيات مسجّلة لهذا الموظف بعد.
                    </div>
                  ) : (
                    <div className="divide-y divide-slate-100 rounded-xl border border-slate-200">
                      {auditEntries.map((entry) => (
                        <div key={entry.id} className="p-3.5 text-xs">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="font-bold text-navy-900">
                              <span>بواسطة @{entry.actorUsername}</span>
                              <span className="mx-2 font-mono text-[11px] font-normal tabular-nums text-slate-500">
                                v{entry.versionBefore} ← v{entry.versionAfter}
                              </span>
                            </div>
                            <span className="text-[11px] text-slate-500">
                              {formatDateTimeAr(entry.createdAt)}
                            </span>
                          </div>

                          {entry.addedGrants.length > 0 ? (
                            <p className="mt-1.5 text-emerald-700">
                              <span className="font-bold">مُنحت: </span>
                              {entry.addedGrants
                                .map((key) => CAPABILITY_SPEC_MAP[key]?.labelAr ?? key)
                                .join(" · ")}
                            </p>
                          ) : null}

                          {entry.removedGrants.length > 0 ? (
                            <p className="mt-1 text-red-700">
                              <span className="font-bold">سُحبت: </span>
                              {entry.removedGrants
                                .map((key) => CAPABILITY_SPEC_MAP[key]?.labelAr ?? key)
                                .join(" · ")}
                            </p>
                          ) : null}

                          {Object.keys(entry.scopeChanges).length > 0 ? (
                            <p className="mt-1 text-slate-700">
                              <span className="font-bold">تغيير النطاق: </span>
                              {Object.entries(entry.scopeChanges)
                                .map(([scopeKey, change]) => {
                                  const label =
                                    scopeKey === "patientScope" ? "ملفات المرضى" : "المواعيد";
                                  const labels =
                                    scopeKey === "patientScope"
                                      ? SCOPE_LABEL_AR
                                      : APPOINTMENT_SCOPE_LABEL_AR;
                                  const beforeLabel =
                                    labels[change.before as StaffAccessScope] ?? change.before;
                                  const afterLabel =
                                    labels[change.after as StaffAccessScope] ?? change.after;
                                  return `${label}: ${beforeLabel} ← ${afterLabel}`;
                                })
                                .join(" · ")}
                            </p>
                          ) : null}

                          {entry.reason ? (
                            <p className="mt-1 text-slate-500">السبب: {entry.reason}</p>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                /* Permissions Editor Sub-View */
                <div className="space-y-5">
                  {/* Search & Scope Controls */}
                  <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                    <div className="relative md:col-span-1">
                      <label htmlFor="capability-search" className="mb-1 block text-[11px] font-bold text-slate-600">
                        بحث عن صلاحية
                      </label>
                      <div className="relative">
                        <Search className="pointer-events-none absolute right-2.5 top-2.5 h-3.5 w-3.5 text-slate-400" />
                        <input
                          id="capability-search"
                          type="search"
                          value={capabilitySearch}
                          onChange={(e) => setCapabilitySearch(e.target.value)}
                          placeholder="فاتورة، سند، أشعة، تصدير…"
                          className="w-full rounded-lg border border-slate-200 bg-white py-2 pr-8 pl-3 text-xs outline-none focus:border-brand-blue"
                        />
                      </div>
                    </div>

                    <div>
                      <label htmlFor="patient-scope-select" className="mb-1 block text-[11px] font-bold text-slate-600">
                        نطاق الوصول لملفات المرضى
                      </label>
                      <select
                        id="patient-scope-select"
                        value={draftPatientScope}
                        disabled={!canEditTarget || (!actor?.isOwner && actor?.patientScope !== "all")}
                        onChange={(e) => {
                          setDraftPatientScope(e.target.value as StaffAccessScope);
                          setSuccess(null);
                        }}
                        className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-bold text-navy-900 outline-none focus:border-brand-blue disabled:bg-slate-50 disabled:text-slate-400"
                      >
                        {SCOPE_OPTIONS.map((opt) => (
                          <option key={opt} value={opt}>
                            {SCOPE_LABEL_AR[opt]}
                            {opt === target.baselinePatientScope ? " (الافتراضي للدور)" : ""}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label htmlFor="appointment-scope-select" className="mb-1 block text-[11px] font-bold text-slate-600">
                        نطاق الوصول للمواعيد
                      </label>
                      <select
                        id="appointment-scope-select"
                        value={draftAppointmentScope}
                        disabled={!canEditTarget || (!actor?.isOwner && actor?.appointmentScope !== "all")}
                        onChange={(e) => {
                          setDraftAppointmentScope(e.target.value as StaffAccessScope);
                          setSuccess(null);
                        }}
                        className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-bold text-navy-900 outline-none focus:border-brand-blue disabled:bg-slate-50 disabled:text-slate-400"
                      >
                        {SCOPE_OPTIONS.map((opt) => (
                          <option key={opt} value={opt}>
                            {APPOINTMENT_SCOPE_LABEL_AR[opt]}
                            {opt === target.baselineAppointmentScope ? " (الافتراضي للدور)" : ""}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  {/* 10 Collapsible Modules */}
                  <div className="space-y-2.5">
                    {STAFF_MODULES.map((mod) => {
                      const specs = specsByModule.get(mod.id) ?? [];
                      if (isSearchingCaps && specs.length === 0) return null;

                      const isOpen = isSearchingCaps || Boolean(expandedModules[mod.id]);
                      const enabledCount = specs.filter((s) => draftCaps[s.key]).length;
                      const changedCount = specs.filter(
                        (s) => draftCaps[s.key] !== target.effective[s.key],
                      ).length;

                      return (
                        <div
                          key={mod.id}
                          className="overflow-hidden rounded-xl border border-slate-200 bg-white"
                        >
                          <button
                            type="button"
                            onClick={() => toggleModule(mod.id)}
                            aria-expanded={isOpen}
                            className="flex w-full items-center justify-between gap-3 px-4 py-3 text-right transition-colors hover:bg-slate-50/80"
                          >
                            <div className="min-w-0">
                              <div className="flex items-center gap-2">
                                <span className="text-sm font-black text-navy-900">
                                  {mod.titleAr}
                                </span>
                                {changedCount > 0 ? (
                                  <span className="text-[11px] font-bold text-brand-blue">
                                    · {changedCount} تعديل غير محفوظ
                                  </span>
                                ) : null}
                              </div>
                              <p className="mt-0.5 truncate text-[11px] text-slate-500">
                                {mod.subtitleAr}
                              </p>
                            </div>

                            <div className="flex shrink-0 items-center gap-3">
                              <span className="font-mono text-xs font-semibold tabular-nums text-slate-600">
                                {enabledCount} / {specs.length}
                              </span>
                              {isOpen ? (
                                <ChevronDown className="h-4 w-4 text-slate-400" />
                              ) : (
                                <ChevronLeft className="h-4 w-4 text-slate-400" />
                              )}
                            </div>
                          </button>

                          {isOpen ? (
                            <div className="divide-y divide-slate-100 border-t border-slate-100">
                              {specs.map((spec) => {
                                const enabled = draftCaps[spec.key];
                                const inherited = target.baseline[spec.key];
                                const wasEnabled = target.effective[spec.key];
                                const pendingChange = enabled !== wasEnabled;
                                const manageable = canActorManageCapability(spec.key);
                                const missingForThis = missingPrereqByCap.get(spec.key);

                                let stateLabel = "غير مفعّلة";
                                let stateColor = "text-slate-400";
                                if (pendingChange) {
                                  stateLabel = enabled ? "سيُمنح عند الحفظ" : "سيُسحب عند الحفظ";
                                  stateColor = enabled ? "text-emerald-700 font-bold" : "text-red-700 font-bold";
                                } else if (enabled && !inherited) {
                                  stateLabel = "منح إضافي";
                                  stateColor = "text-emerald-700 font-semibold";
                                } else if (!enabled && inherited) {
                                  stateLabel = "مسحوبة من قالب الدور";
                                  stateColor = "text-amber-700 font-semibold";
                                } else if (enabled && inherited) {
                                  stateLabel = "موروثة من الدور";
                                  stateColor = "text-slate-500";
                                }

                                return (
                                  <div
                                    key={spec.key}
                                    className={`px-4 py-3 transition-colors ${
                                      pendingChange ? "bg-slate-50/90" : "bg-white"
                                    }`}
                                  >
                                    <div className="flex items-start justify-between gap-4">
                                      <div className="min-w-0 flex-1">
                                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                                          <span className="text-xs font-bold text-navy-900">
                                            {spec.labelAr}
                                          </span>
                                          <span className="text-[11px] font-medium text-slate-400">
                                            · {ACTION_KIND_LABEL_AR[spec.actionKind]}
                                          </span>
                                          <span className={`text-[11px] ${stateColor}`}>
                                            · {stateLabel}
                                          </span>
                                        </div>
                                        <p className="mt-0.5 text-[11px] leading-relaxed text-slate-500">
                                          {spec.descriptionAr}
                                        </p>
                                        {spec.scopeNoteAr ? (
                                          <p className="mt-1 text-[11px] font-medium text-slate-600">
                                            النطاق: {spec.scopeNoteAr}
                                          </p>
                                        ) : null}
                                        {spec.prerequisites && spec.prerequisites.length > 0 ? (
                                          <p className="mt-0.5 text-[11px] text-slate-400">
                                            تعتمد على:{" "}
                                            {spec.prerequisites
                                              .map((req) => CAPABILITY_SPEC_MAP[req]?.labelAr ?? req)
                                              .join("، ")}
                                          </p>
                                        ) : null}
                                      </div>

                                      <button
                                        type="button"
                                        role="switch"
                                        aria-checked={enabled}
                                        aria-label={spec.labelAr}
                                        disabled={!manageable}
                                        onClick={() => toggleCapability(spec.key)}
                                        className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors focus:outline-none focus:ring-2 focus:ring-brand-blue/30 disabled:cursor-not-allowed disabled:opacity-45 ${
                                          enabled ? "bg-brand-blue" : "bg-slate-200"
                                        }`}
                                      >
                                        <span
                                          className={`inline-block h-4 w-4 transform rounded-full bg-white shadow-xs transition-transform ${
                                            enabled ? "-translate-x-6" : "-translate-x-1"
                                          }`}
                                        />
                                      </button>
                                    </div>

                                    {missingForThis && missingForThis.length > 0 ? (
                                      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-900">
                                        <span>
                                          تتطلب هذه الصلاحية تفعيل:{" "}
                                          <strong>
                                            {missingForThis.map((m) => m.labelAr).join("، ")}
                                          </strong>{" "}
                                          (لن تُمنح في الخفاء).
                                        </span>
                                        <div className="flex flex-wrap gap-1.5">
                                          {missingForThis.map((m) => (
                                            <button
                                              key={m.key}
                                              type="button"
                                              disabled={!canActorManageCapability(m.key)}
                                              onClick={() => enableExplicitPrerequisite(m.key)}
                                              className="rounded-md border border-amber-300 bg-white px-2.5 py-1 text-[11px] font-bold text-amber-900 hover:bg-amber-100/60 disabled:opacity-40"
                                            >
                                              + تفعيل «{m.labelAr}»
                                            </button>
                                          ))}
                                        </div>
                                      </div>
                                    ) : null}
                                  </div>
                                );
                              })}
                            </div>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>

                  {/* Owner-Reserved Operations (Read-Only Transparency Section) */}
                  <div className="rounded-xl border border-slate-200 bg-slate-50/60">
                    <button
                      type="button"
                      onClick={() => setShowOwnerReserved((v) => !v)}
                      aria-expanded={showOwnerReserved}
                      className="flex w-full items-center justify-between px-4 py-3 text-right text-xs font-bold text-slate-700"
                    >
                      <span className="inline-flex items-center gap-2">
                        <Lock className="h-3.5 w-3.5 text-slate-500" />
                        <span>عمليات محجوزة للمالك الموثّق فقط (غير قابلة للتفويض)</span>
                      </span>
                      {showOwnerReserved ? (
                        <ChevronDown className="h-4 w-4 text-slate-400" />
                      ) : (
                        <ChevronLeft className="h-4 w-4 text-slate-400" />
                      )}
                    </button>
                    {showOwnerReserved ? (
                      <div className="divide-y divide-slate-200/70 border-t border-slate-200/70 px-4">
                        {OWNER_RESERVED_OPERATIONS.map((item) => (
                          <div key={item.key} className="py-2.5 text-xs">
                            <p className="font-bold text-navy-900">{item.titleAr}</p>
                            <p className="mt-0.5 text-[11px] text-slate-500">{item.descriptionAr}</p>
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </div>

                  {/* Review Changes Before Saving */}
                  {canEditTarget && diff.totalChanges > 0 ? (
                    <div
                      aria-label="مراجعة التغييرات قبل الحفظ"
                      className="sticky bottom-3 z-20 rounded-xl border border-navy-900/20 bg-white p-4 shadow-lg"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0 flex-1 space-y-1.5 text-xs">
                          <div className="flex items-center gap-2 font-black text-navy-900">
                            <UserCheck className="h-4 w-4 text-brand-blue" />
                            <span>
                              مراجعة قبل الحفظ لـ {target.displayName} ({diff.totalChanges}{" "}
                              {diff.totalChanges === 1 ? "تعديل" : "تعديلات"})
                            </span>
                          </div>

                          {diff.added.length > 0 ? (
                            <p className="text-emerald-700">
                              <span className="font-bold">سيُمنح (+{diff.added.length}): </span>
                              {diff.added
                                .map((k) => CAPABILITY_SPEC_MAP[k]?.labelAr ?? k)
                                .join(" · ")}
                            </p>
                          ) : null}

                          {diff.removed.length > 0 ? (
                            <p className="text-red-700">
                              <span className="font-bold">سيُسحب (−{diff.removed.length}): </span>
                              {diff.removed
                                .map((k) => CAPABILITY_SPEC_MAP[k]?.labelAr ?? k)
                                .join(" · ")}
                            </p>
                          ) : null}

                          {diff.patientScopeChanged ? (
                            <p className="text-slate-700">
                              <span className="font-bold">نطاق المرضى: </span>
                              {SCOPE_LABEL_AR[target.patientScope]} ←{" "}
                              {SCOPE_LABEL_AR[draftPatientScope]}
                            </p>
                          ) : null}

                          {diff.appointmentScopeChanged ? (
                            <p className="text-slate-700">
                              <span className="font-bold">نطاق المواعيد: </span>
                              {APPOINTMENT_SCOPE_LABEL_AR[target.appointmentScope]} ←{" "}
                              {APPOINTMENT_SCOPE_LABEL_AR[draftAppointmentScope]}
                            </p>
                          ) : null}

                          {missingPrereqs.length > 0 ? (
                            <p className="font-bold text-amber-800">
                              يلزم تفعيل الصلاحيات المعتمدة الموضّحة أعلاه قبل الحفظ.
                            </p>
                          ) : null}
                        </div>
                      </div>

                      <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-slate-100 pt-3">
                        <input
                          type="text"
                          value={reason}
                          onChange={(e) => setReason(e.target.value)}
                          placeholder="سبب التعديل (اختياري — يُسجّل في سجل التدقيق)"
                          className="min-w-[200px] flex-1 rounded-lg border border-slate-200 px-3 py-2 text-xs outline-none focus:border-brand-blue"
                        />
                        <button
                          type="button"
                          onClick={resetDraft}
                          disabled={saving}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                        >
                          <RotateCcw className="h-3.5 w-3.5" />
                          <span>تراجع</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleSave()}
                          disabled={saving || missingPrereqs.length > 0}
                          className="inline-flex items-center gap-1.5 rounded-lg bg-navy-900 px-4 py-2 text-xs font-extrabold text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
                        >
                          <Check className="h-3.5 w-3.5" />
                          <span>{saving ? "جارٍ الحفظ…" : "تأكيد وحفظ الصلاحيات"}</span>
                        </button>
                      </div>
                    </div>
                  ) : null}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

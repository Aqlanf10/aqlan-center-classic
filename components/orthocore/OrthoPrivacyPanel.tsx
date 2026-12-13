"use client";

import React, { useEffect, useState } from 'react';
import {
  Clock,
  KeyRound,
  Lock,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  UserCheck,
  UserX,
} from 'lucide-react';
import { api } from "@/lib/orthocore/clientApi";
import type { Language, OrthoPermissionAuditEntry, UserRole } from "@/lib/orthocore/types";
import {
  ORTHO_PERMISSION_CATALOG,
  ORTHO_PERMISSION_GROUPS,
  OWNER_ONLY_PERMISSIONS,
  OrthoPermissionDelegation,
  OrthoPermissionEffect,
  OrthoPermissionKey,
  OrthoPermissionRule,
  OrthoScopeType,
  OrthoSubjectType,
} from "@/lib/orthocore/orthoPermissions";
import { ROLE_LABELS, tr } from "@/lib/orthocore/translations";

interface OrthoPrivacyPanelProps {
  lang: Language;
  role: UserRole;
  onPermissionsChanged?: () => Promise<void>;
}

type PrivacySubTab = 'rules' | 'delegations' | 'audit';

export const OrthoPrivacyPanel: React.FC<OrthoPrivacyPanelProps> = ({
  lang,
  onPermissionsChanged,
}) => {
  const [subTab, setSubTab] = useState<PrivacySubTab>('rules');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const [isOwner, setIsOwner] = useState(false);
  const [rules, setRules] = useState<OrthoPermissionRule[]>([]);
  const [delegations, setDelegations] = useState<OrthoPermissionDelegation[]>([]);
  const [auditLogs, setAuditLogs] = useState<
    Array<{
      id: string;
      timestamp: string;
      actor_name: string;
      actor_role: UserRole;
      action: OrthoPermissionAuditEntry['action'] | string;
      subject_type: string;
      subject_key: string;
      permission_key: string;
      scope_type: string;
      scope_value: string | null;
      reason: string;
      details: string;
    }>
  >([]);
  const [staff, setStaff] = useState<
    Array<{
      id: string;
      username: string;
      full_name_ar: string;
      full_name_en: string;
      role: UserRole;
      is_owner?: boolean;
      title_ar: string;
      title_en: string;
    }>
  >([]);

  // Rule builder form state
  const [subjectType, setSubjectType] = useState<OrthoSubjectType>('role');
  const [subjectKey, setSubjectKey] = useState<string>('assistant');
  const [permissionKey, setPermissionKey] = useState<OrthoPermissionKey>('ortho.photo.capture');
  const [effect, setEffect] = useState<OrthoPermissionEffect>('allow');
  const [scopeType, setScopeType] = useState<OrthoScopeType>('global');
  const [scopeValue, setScopeValue] = useState('');
  const [expiresAt, setExpiresAt] = useState('');
  const [reason, setReason] = useState('');

  // Delegation form state (sovereign Owner only)
  const [delegateUserId, setDelegateUserId] = useState('');
  const [delegatePerms, setDelegatePerms] = useState<OrthoPermissionKey[]>([
    'ortho.photo.capture',
    'ortho.photo.upload',
    'ortho.tab.sessions',
  ]);
  const [delegateBranches, setDelegateBranches] = useState('main');
  const [delegateDoctors, setDelegateDoctors] = useState('');
  const [delegateCases, setDelegateCases] = useState('');
  const [delegateExpiresAt, setDelegateExpiresAt] = useState('');
  const [delegateReason, setDelegateReason] = useState('');
  const [nowMs, setNowMs] = useState(0);

  const loadConfig = async () => {
    setLoading(true);
    setError('');
    try {
      const res = await api.getOrthoPrivacyConfig();
      setNowMs(Date.now());
      setIsOwner(Boolean(res.actorIsOwner));
      setRules(res.rules);
      setDelegations(res.delegations);
      setAuditLogs(res.auditLogs);
      setStaff(res.staff);
      if (!delegateUserId) {
        const eligible = res.staff.find((s) => !s.is_owner);
        if (eligible) setDelegateUserId(eligible.id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : tr(lang, 'تعذر تحميل إعدادات الصلاحيات', 'Failed to load permissions'));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadConfig();
  }, []);

  const handleAddRule = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setNotice('');
    try {
      await api.createOrthoPermissionRule({
        subjectType,
        subjectKey,
        permissionKey,
        effect,
        scopeType,
        scopeValue: scopeType === 'global' ? null : scopeValue.trim() || null,
        expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
        reason: reason.trim(),
      });
      setReason('');
      setExpiresAt('');
      setNotice(tr(lang, 'تم تطبيق قاعدة الصلاحية وتسجيلها في سجل التدقيق.', 'Permission rule saved and recorded in audit log.'));
      await loadConfig();
      if (onPermissionsChanged) await onPermissionsChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save rule');
    }
  };

  const handleRevokeRule = async (ruleId: string) => {
    setError('');
    setNotice('');
    try {
      await api.revokeOrthoPermissionRule(ruleId, tr(lang, 'إلغاء القاعدة من لوحة الخصوصية', 'Revoked from privacy panel'));
      setNotice(tr(lang, 'تم سحب القاعدة فورًا وتحديث السجل.', 'Rule revoked immediately.'));
      await loadConfig();
      if (onPermissionsChanged) await onPermissionsChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to revoke rule');
    }
  };

  const handlePreset = async (preset: 'blind_photo_assistant' | 'hide_ortho_module' | 'standard_doctor' | 'reset_subject') => {
    setError('');
    setNotice('');
    try {
      await api.applyOrthoPrivacyPreset({
        subjectType,
        subjectKey,
        preset,
        reason: tr(lang, `تطبيق قالب الخصوصية (${preset})`, `Applied privacy preset (${preset})`),
      });
      setNotice(tr(lang, 'تم تطبيق القالب السريع بنجاح على الطرف المحدد.', 'Quick preset applied successfully.'));
      await loadConfig();
      if (onPermissionsChanged) await onPermissionsChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Preset failed');
    }
  };

  const handleCreateDelegation = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setNotice('');
    try {
      await api.createOrthoDelegation({
        delegateUserId,
        allowedPermissionKeys: delegatePerms,
        allowedBranches: delegateBranches
          .split(',')
          .map((b) => b.trim())
          .filter(Boolean),
        allowedDoctors: delegateDoctors
          .split(',')
          .map((d) => d.trim())
          .filter(Boolean),
        allowedCases: delegateCases
          .split(',')
          .map((c) => c.trim())
          .filter(Boolean),
        expiresAt: delegateExpiresAt ? new Date(delegateExpiresAt).toISOString() : null,
        reason: delegateReason.trim() || tr(lang, 'تفويض إداري مقيد من المالك', 'Bounded delegation from owner'),
      });
      setDelegateReason('');
      setDelegateExpiresAt('');
      setNotice(tr(lang, 'تم منح التفويض المقيد وتسجيله.', 'Delegation created and logged.'));
      await loadConfig();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Delegation failed');
    }
  };

  const handleRevokeDelegation = async (id: string) => {
    setError('');
    setNotice('');
    try {
      await api.revokeOrthoDelegation(id);
      setNotice(tr(lang, 'تم إلغاء التفويض بنجاح.', 'Delegation revoked.'));
      await loadConfig();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Revoke delegation failed');
    }
  };

  // Sovereign Owner is never selectable as a restriction target; non-owner `admin` (Managers) CAN be restricted by Owner!
  const targetableStaff = staff.filter((s) => !s.is_owner);
  const activeRules = rules.filter((r) => !r.revokedAt && (!r.expiresAt || Date.parse(r.expiresAt) > nowMs));
  const inactiveRules = rules.filter((r) => Boolean(r.revokedAt) || (r.expiresAt && Date.parse(r.expiresAt) <= nowMs));

  const getPermLabel = (key: string) => {
    const found = ORTHO_PERMISSION_CATALOG.find((c) => c.key === key);
    if (!found) return key;
    return lang === 'ar' ? found.labelAr : found.labelEn;
  };

  const getSubjectDisplay = (sType: string, sKey: string) => {
    if (sType === 'role') {
      if (sKey === 'admin') return lang === 'ar' ? 'دور: مدير العيادة (Manager)' : 'Role: Clinic Manager';
      const r = sKey as UserRole;
      return ROLE_LABELS[r] ? (lang === 'ar' ? `دور: ${ROLE_LABELS[r].ar}` : `Role: ${ROLE_LABELS[r].en}`) : sKey;
    }
    const found = staff.find((u) => u.id === sKey || u.username === sKey);
    return found ? (lang === 'ar' ? `${found.full_name_ar} (${found.title_ar})` : `${found.full_name_en} (${found.title_en})`) : sKey;
  };

  const scopePlaceholder = () => {
    switch (scopeType) {
      case 'branch':
        return 'main';
      case 'doctor':
        return 'د. عقلان';
      case 'patient':
        return '14';
      case 'case':
        return 'ORTHO-2026-014';
      case 'section':
        return 'diagnosis | treatment_plan | medical_history | measurements | finance';
      case 'tab':
        return 'overview | questionnaire | exam | media | analysis | diagnosis | plan | sessions | retention | reports';
      case 'field':
        return 'diagnosis | treatment_plan | medical_history | measurements_ceph | media | finance';
      case 'operation':
        return 'read | create | blind_create | edit | approve | download_media | export_report';
      default:
        return '';
    }
  };

  return (
    <div className="bg-white border border-navy-200 rounded-xl p-5 space-y-5">
      {/* Header Breadcrumb */}
      <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-navy-100">
        <div>
          <div className="flex items-center gap-2 text-xs font-semibold text-brand-orange mb-1">
            <Lock className="w-3.5 h-3.5" />
            <span>
              {tr(
                lang,
                'الإعدادات ← الخصوصية والصلاحيات ← وحدة التقويم',
                'Settings → Privacy & Permissions → Orthodontics Module',
              )}
            </span>
          </div>
          <h3 className="text-base font-bold text-navy-900">
            {tr(lang, 'مصفوفة الخصوصية والصلاحيات التفصيلية لوحدة تقويم الأسنان', 'Orthodontics Granular Privacy & RBAC Matrix')}
          </h3>
          <p className="text-xs text-navy-500 mt-0.5">
            {tr(
              lang,
              'المالك الحقيقي (Owner) مستقل عن المدير (Admin)؛ لا يستطيع المدير تعديل صلاحيات المالك أو إلغاء قيوده، وتُصفّى البيانات على الخادم قبل الإرسال.',
              'Sovereign Owner is independent from Clinic Manager (Admin); managers cannot alter Owner rules, and payloads are filtered server-side.',
            )}
          </p>
        </div>

        <div className="flex items-center gap-2">
          <span
            className={`px-2.5 py-1 rounded-md text-[11px] font-bold border ${
              isOwner
                ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                : 'bg-amber-50 text-amber-800 border-amber-200'
            }`}
          >
            {isOwner
              ? tr(lang, 'صلاحية المالك الحقيقي (Owner)', 'Sovereign Owner')
              : tr(lang, 'مفوّض مقيد النطاق (Delegated)', 'Bounded Delegate')}
          </span>
          <button
            type="button"
            onClick={loadConfig}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-navy-50 hover:bg-navy-100 text-navy-700 rounded-lg border border-navy-200"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>{tr(lang, 'تحديث', 'Refresh')}</span>
          </button>
        </div>
      </div>

      {/* Sub-Tabs */}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => setSubTab('rules')}
          className={`px-3.5 py-2 text-xs font-semibold rounded-lg transition-colors ${
            subTab === 'rules' ? 'bg-navy-900 text-white' : 'bg-navy-50 text-navy-700 hover:bg-navy-100'
          }`}
        >
          {tr(lang, `قواعد الصلاحيات (${activeRules.length} نشطة)`, `Permission Rules (${activeRules.length} active)`)}
        </button>
        <button
          type="button"
          onClick={() => setSubTab('delegations')}
          className={`px-3.5 py-2 text-xs font-semibold rounded-lg transition-colors ${
            subTab === 'delegations' ? 'bg-navy-900 text-white' : 'bg-navy-50 text-navy-700 hover:bg-navy-100'
          }`}
        >
          {tr(lang, `تفويضات المالك (${delegations.filter((d) => !d.revokedAt).length})`, `Owner Delegations (${delegations.filter((d) => !d.revokedAt).length})`)}
        </button>
        <button
          type="button"
          onClick={() => setSubTab('audit')}
          className={`px-3.5 py-2 text-xs font-semibold rounded-lg transition-colors ${
            subTab === 'audit' ? 'bg-navy-900 text-white' : 'bg-navy-50 text-navy-700 hover:bg-navy-100'
          }`}
        >
          {tr(lang, `سجل تدقيق الخصوصية (${auditLogs.length})`, `Immutable Privacy Audit (${auditLogs.length})`)}
        </button>
      </div>

      {error && (
        <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-800 flex items-center gap-2">
          <ShieldAlert className="w-4 h-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}
      {notice && (
        <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-lg text-xs text-emerald-800 flex items-center gap-2">
          <ShieldCheck className="w-4 h-4 shrink-0" />
          <span>{notice}</span>
        </div>
      )}

      {loading ? (
        <div className="py-8 text-center text-xs text-navy-500">
          {tr(lang, 'جاري تحميل مصفوفة الخصوصية...', 'Loading privacy matrix...')}
        </div>
      ) : subTab === 'rules' ? (
        <div className="space-y-5">
          {/* Quick Owner Presets */}
          {isOwner && (
            <div className="p-4 bg-navy-50/70 border border-navy-200 rounded-xl space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-xs font-bold text-navy-900">
                  {tr(lang, 'قوالب سريعة من المالك للطرف المحدد أدناه:', 'Owner Quick Presets for Selected Target Below:')}
                </div>
                <span className="text-[11px] font-mono text-navy-600">
                  {getSubjectDisplay(subjectType, subjectKey)}
                </span>
              </div>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => handlePreset('blind_photo_assistant')}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold rounded-lg"
                >
                  <UserCheck className="w-3.5 h-3.5" />
                  <span>{tr(lang, 'مساعد تصوير أعمى (التقاط/رفع دون رؤية التاريخ)', 'Blind Photo Assistant (Write-Only)')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => handlePreset('hide_ortho_module')}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-red-700 hover:bg-red-800 text-white text-xs font-semibold rounded-lg"
                >
                  <UserX className="w-3.5 h-3.5" />
                  <span>{tr(lang, 'إخفاء وحدة التقويم بالكامل (منع تام)', 'Hide Entire Ortho Module')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => handlePreset('standard_doctor')}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-teal-700 hover:bg-teal-800 text-white text-xs font-semibold rounded-lg"
                >
                  <ShieldCheck className="w-3.5 h-3.5" />
                  <span>{tr(lang, 'طبيب تقويم سريري قياسي', 'Standard Clinical Orthodontist')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => handlePreset('reset_subject')}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-white hover:bg-navy-100 text-navy-700 border border-navy-200 text-xs font-semibold rounded-lg"
                >
                  <span>{tr(lang, 'إلغاء جميع القواعد الخاصة وإعادة الضبط', 'Clear Custom Rules & Reset')}</span>
                </button>
              </div>
            </div>
          )}

          {/* Add Granular Rule Form */}
          <form onSubmit={handleAddRule} className="p-4 border border-navy-200 rounded-xl space-y-4 bg-white">
            <div className="text-xs font-bold text-navy-900 flex items-center gap-1.5">
              <Plus className="w-4 h-4 text-brand-orange" />
              <span>{tr(lang, 'إضافة قاعدة سماح أو منع صريح (على مستوى الموظف/الدور/الفرع/الطبيب/المريض/الحالة/القسم/التبويب/الحقل/العملية)', 'Add Granular Allow / Explicit Deny Rule')}</span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
              <div>
                <label className="block text-[11px] font-semibold text-navy-600 mb-1">
                  {tr(lang, 'نوع المستهدف', 'Target Type')}
                </label>
                <select
                  value={subjectType}
                  onChange={(e) => {
                    const next = e.target.value as OrthoSubjectType;
                    setSubjectType(next);
                    setSubjectKey(next === 'role' ? 'assistant' : targetableStaff[0]?.id || '');
                  }}
                  className="w-full px-2.5 py-2 text-xs border border-navy-200 rounded-lg bg-white"
                >
                  <option value="role">{tr(lang, 'دور وظيفي (Role)', 'Job Role')}</option>
                  <option value="user">{tr(lang, 'موظف محدد (User)', 'Specific Staff Member')}</option>
                </select>
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-navy-600 mb-1">
                  {tr(lang, 'الدور أو الموظف', 'Role / Staff')}
                </label>
                {subjectType === 'role' ? (
                  <select
                    value={subjectKey}
                    onChange={(e) => setSubjectKey(e.target.value)}
                    className="w-full px-2.5 py-2 text-xs border border-navy-200 rounded-lg bg-white"
                  >
                    {isOwner && (
                      <option value="admin">{tr(lang, 'مدير العيادة غير المالك (admin manager)', 'Clinic Manager (Non-Owner Admin)')}</option>
                    )}
                    <option value="doctor">{tr(lang, 'استشاري/طبيب تقويم (doctor)', 'Doctor')}</option>
                    <option value="assistant">{tr(lang, 'مساعد تقويم (assistant)', 'Assistant')}</option>
                    <option value="reception">{tr(lang, 'استقبال ومنسق (reception)', 'Reception')}</option>
                  </select>
                ) : (
                  <select
                    value={subjectKey}
                    onChange={(e) => setSubjectKey(e.target.value)}
                    className="w-full px-2.5 py-2 text-xs border border-navy-200 rounded-lg bg-white"
                  >
                    {targetableStaff.map((s) => (
                      <option key={s.id} value={s.id}>
                        {lang === 'ar' ? `${s.full_name_ar} (${s.title_ar})` : `${s.full_name_en} (${s.title_en})`}
                      </option>
                    ))}
                  </select>
                )}
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-navy-600 mb-1">
                  {tr(lang, 'نوع القرار', 'Effect')}
                </label>
                <select
                  value={effect}
                  onChange={(e) => setEffect(e.target.value as OrthoPermissionEffect)}
                  className="w-full px-2.5 py-2 text-xs border border-navy-200 rounded-lg bg-white font-semibold"
                >
                  <option value="allow">{tr(lang, 'سماح (Allow)', 'Allow')}</option>
                  <option value="deny">{tr(lang, 'منع صريح (Explicit Deny — يغلب السماح)', 'Explicit Deny (Overrides Allow)')}</option>
                </select>
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-navy-600 mb-1">
                  {tr(lang, 'نطاق التطبيق (9 مستويات)', 'Scope (9 Levels)')}
                </label>
                <select
                  value={scopeType}
                  onChange={(e) => setScopeType(e.target.value as OrthoScopeType)}
                  className="w-full px-2.5 py-2 text-xs border border-navy-200 rounded-lg bg-white"
                >
                  <option value="global">{tr(lang, 'عام (كل العيادة)', 'Global (All)')}</option>
                  <option value="branch">{tr(lang, 'فرع محدد (Branch)', 'Branch')}</option>
                  <option value="doctor">{tr(lang, 'طبيب محدد (Doctor)', 'Doctor')}</option>
                  <option value="patient">{tr(lang, 'مريض محدد (Patient ID)', 'Patient ID')}</option>
                  <option value="case">{tr(lang, 'حالة محددة (Case Number)', 'Case Number')}</option>
                  <option value="section">{tr(lang, 'قسم سريري (Section)', 'Clinical Section')}</option>
                  <option value="tab">{tr(lang, 'تبويب محدد (Tab)', 'Workspace Tab')}</option>
                  <option value="field">{tr(lang, 'حقل بيانات (Field)', 'Data Field')}</option>
                  <option value="operation">{tr(lang, 'عملية محددة (Operation)', 'Operation')}</option>
                </select>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div className="md:col-span-2">
                <label className="block text-[11px] font-semibold text-navy-600 mb-1">
                  {tr(lang, 'الصلاحية التفصيلية (40 صلاحية)', 'Granular Permission (40 keys)')}
                </label>
                <select
                  value={permissionKey}
                  onChange={(e) => setPermissionKey(e.target.value as OrthoPermissionKey)}
                  className="w-full px-2.5 py-2 text-xs border border-navy-200 rounded-lg bg-white"
                >
                  {ORTHO_PERMISSION_GROUPS.map((g) => (
                    <optgroup key={g.id} label={lang === 'ar' ? g.labelAr : g.labelEn}>
                      {ORTHO_PERMISSION_CATALOG.filter((c) => c.group === g.id).map((c) => (
                        <option key={c.key} value={c.key} disabled={!isOwner && OWNER_ONLY_PERMISSIONS.has(c.key)}>
                          {lang === 'ar' ? c.labelAr : c.labelEn}
                          {OWNER_ONLY_PERMISSIONS.has(c.key) ? (lang === 'ar' ? ' [حصري للمالك]' : ' [Owner Only]') : ''}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
              </div>

              {scopeType !== 'global' ? (
                <div>
                  <label className="block text-[11px] font-semibold text-navy-600 mb-1">
                    {tr(lang, 'قيمة النطاق', 'Scope Value')}
                  </label>
                  <input
                    type="text"
                    required
                    value={scopeValue}
                    onChange={(e) => setScopeValue(e.target.value)}
                    placeholder={scopePlaceholder()}
                    className="w-full px-2.5 py-2 text-xs border border-navy-200 rounded-lg"
                  />
                </div>
              ) : (
                <div>
                  <label className="block text-[11px] font-semibold text-navy-600 mb-1">
                    {tr(lang, 'تاريخ انتهاء مؤقت (اختياري)', 'Temporary Expiry (Optional)')}
                  </label>
                  <input
                    type="datetime-local"
                    value={expiresAt}
                    onChange={(e) => setExpiresAt(e.target.value)}
                    className="w-full px-2.5 py-2 text-xs border border-navy-200 rounded-lg"
                  />
                </div>
              )}
            </div>

            <div className="grid grid-cols-1 md:grid-cols-4 gap-3 items-end">
              <div className="md:col-span-3">
                <label className="block text-[11px] font-semibold text-navy-600 mb-1">
                  {tr(lang, 'سبب منح أو منع الصلاحية (إلزامي لسجل التدقيق)', 'Reason (Mandatory for Audit Log)')}
                </label>
                <input
                  type="text"
                  required
                  minLength={3}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder={tr(lang, 'مثال: السماح للمساعدة بتصوير الشدّات فقط دون رؤية التشخيص أو التاريخ الطبي', 'e.g., Allow assistant chairside photo capture only without reading history')}
                  className="w-full px-3 py-2 text-xs border border-navy-200 rounded-lg"
                />
              </div>
              <button
                type="submit"
                className="w-full px-4 py-2 bg-brand-orange hover:bg-accent-600 text-white text-xs font-semibold rounded-lg"
              >
                {tr(lang, 'حفظ القاعدة وتطبيقها فورًا', 'Apply Rule Now')}
              </button>
            </div>
          </form>

          {/* Active Rules Table */}
          <div className="space-y-2">
            <h4 className="text-xs font-bold text-navy-800">
              {tr(lang, `القواعد النشطة حاليًا (${activeRules.length})`, `Active Rules (${activeRules.length})`)}
            </h4>
            {activeRules.length === 0 ? (
              <div className="p-4 bg-slate-50 border border-slate-200 rounded-lg text-xs text-slate-600">
                {tr(
                  lang,
                  'لا توجد قواعد استثنائية مخصصة بعد — تُطبّق سياسة المنع الافتراضي الآمن (Default-Deny) مع صلاحيات الدور الأساسية.',
                  'No custom override rules yet — secure role baselines with Default-Deny are active.',
                )}
              </div>
            ) : (
              <div className="overflow-x-auto border border-navy-200 rounded-xl">
                <table className="w-full text-xs">
                  <thead className="bg-navy-50 text-navy-600">
                    <tr>
                      <th className="py-2 px-3 text-start">{tr(lang, 'المستهدف', 'Target')}</th>
                      <th className="py-2 px-3 text-start">{tr(lang, 'الصلاحية', 'Permission')}</th>
                      <th className="py-2 px-3 text-start">{tr(lang, 'القرار', 'Effect')}</th>
                      <th className="py-2 px-3 text-start">{tr(lang, 'النطاق والانتهاء', 'Scope & Expiry')}</th>
                      <th className="py-2 px-3 text-start">{tr(lang, 'المصدر والسبب', 'Source & Reason')}</th>
                      <th className="py-2 px-3 text-end">{tr(lang, 'سحب', 'Revoke')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-navy-100">
                    {activeRules.map((r) => {
                      const lockedByOwner = !isOwner && r.grantedByIsOwner !== false;
                      return (
                        <tr key={r.id} className="hover:bg-slate-50/70">
                          <td className="py-2 px-3 font-medium text-navy-900 whitespace-nowrap">
                            {getSubjectDisplay(r.subjectType, r.subjectKey)}
                          </td>
                          <td className="py-2 px-3">
                            <div className="font-semibold text-navy-900">{getPermLabel(r.permissionKey)}</div>
                            <div className="text-[10px] font-mono text-navy-500">{r.permissionKey}</div>
                          </td>
                          <td className="py-2 px-3">
                            <span
                              className={`inline-flex px-2 py-0.5 rounded font-semibold text-[11px] ${
                                r.effect === 'deny'
                                  ? 'bg-red-100 text-red-800 border border-red-200'
                                  : 'bg-emerald-100 text-emerald-800 border border-emerald-200'
                              }`}
                            >
                              {r.effect === 'deny' ? tr(lang, 'منع صريح', 'DENY') : tr(lang, 'سماح', 'ALLOW')}
                            </span>
                          </td>
                          <td className="py-2 px-3 text-navy-600">
                            <span className="font-mono">
                              {r.scopeType}
                              {r.scopeValue ? `: ${r.scopeValue}` : ''}
                            </span>
                            {r.expiresAt && (
                              <div className="text-[10px] text-amber-700 inline-flex items-center gap-1 ms-1">
                                <Clock className="w-3 h-3" />
                                {r.expiresAt.slice(0, 16).replace('T', ' ')}
                              </div>
                            )}
                          </td>
                          <td className="py-2 px-3 text-navy-600 max-w-xs truncate" title={r.reason}>
                            <div>{r.reason}</div>
                            {r.grantedByIsOwner !== false && (
                              <span className="text-[10px] font-semibold text-emerald-700">
                                {tr(lang, 'قاعدة سيادية من المالك', 'Owner Rule')}
                              </span>
                            )}
                          </td>
                          <td className="py-2 px-3 text-end">
                            {lockedByOwner ? (
                              <span className="text-[10px] text-slate-400 font-semibold">
                                {tr(lang, 'محمية للمالك', 'Owner Locked')}
                              </span>
                            ) : (
                              <button
                                type="button"
                                onClick={() => handleRevokeRule(r.id)}
                                className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-red-700 hover:bg-red-50 rounded"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                                <span>{tr(lang, 'سحب', 'Revoke')}</span>
                              </button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {inactiveRules.length > 0 && (
              <p className="text-[11px] text-navy-500">
                {tr(
                  lang,
                  `توجد ${inactiveRules.length} قاعدة منتهية أو مسحوبة محفوظة في الأرشيف غير القابل للحذف.`,
                  `${inactiveRules.length} revoked/expired historical rule(s) archived for compliance.`,
                )}
              </p>
            )}
          </div>
        </div>
      ) : subTab === 'delegations' ? (
        <div className="space-y-4">
          {isOwner ? (
            <form onSubmit={handleCreateDelegation} className="p-4 border border-navy-200 rounded-xl space-y-3 bg-navy-50/40">
              <div className="text-xs font-bold text-navy-900 flex items-center gap-1.5">
                <KeyRound className="w-4 h-4 text-brand-orange" />
                <span>{tr(lang, 'منح تفويض إداري مقيد لمدير فرع/طبيب (حصري بالمالك الحقيقي دون المساس بقيود المالك)', 'Grant Bounded Manager Delegation (Sovereign Owner Only)')}</span>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <div>
                  <label className="block text-[11px] font-semibold text-navy-600 mb-1">{tr(lang, 'الموظف أو المدير المفوّض', 'Delegate Staff / Manager')}</label>
                  <select
                    value={delegateUserId}
                    onChange={(e) => setDelegateUserId(e.target.value)}
                    className="w-full px-2.5 py-2 text-xs border border-navy-200 rounded-lg bg-white"
                  >
                    {targetableStaff.map((s) => (
                      <option key={s.id} value={s.id}>
                        {lang === 'ar' ? `${s.full_name_ar} (${s.title_ar})` : `${s.full_name_en} (${s.title_en})`}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-navy-600 mb-1">{tr(lang, 'الفروع المسموحة (مفصولة بفاصلة)', 'Allowed Branches')}</label>
                  <input
                    type="text"
                    value={delegateBranches}
                    onChange={(e) => setDelegateBranches(e.target.value)}
                    placeholder="main"
                    className="w-full px-2.5 py-2 text-xs border border-navy-200 rounded-lg bg-white"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-navy-600 mb-1">{tr(lang, 'تاريخ انتهاء التفويض', 'Delegation Expiry')}</label>
                  <input
                    type="datetime-local"
                    value={delegateExpiresAt}
                    onChange={(e) => setDelegateExpiresAt(e.target.value)}
                    className="w-full px-2.5 py-2 text-xs border border-navy-200 rounded-lg bg-white"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-semibold text-navy-600 mb-1">
                    {tr(lang, 'الأطباء المسموح النطاق ضمنهم (اختياري، مفصول بفاصلة)', 'Allowed Doctors Scope (Optional, comma-separated)')}
                  </label>
                  <input
                    type="text"
                    value={delegateDoctors}
                    onChange={(e) => setDelegateDoctors(e.target.value)}
                    placeholder={tr(lang, 'اتركه فارغًا لكل أطباء الفرع المسموح', 'Leave empty for all doctors in allowed branch')}
                    className="w-full px-2.5 py-2 text-xs border border-navy-200 rounded-lg bg-white"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-navy-600 mb-1">
                    {tr(lang, 'أرقام الحالات المسموحة فقط (اختياري، مفصول بفاصلة)', 'Allowed Case Numbers Only (Optional, comma-separated)')}
                  </label>
                  <input
                    type="text"
                    value={delegateCases}
                    onChange={(e) => setDelegateCases(e.target.value)}
                    placeholder="ORTHO-2026-014"
                    className="w-full px-2.5 py-2 text-xs border border-navy-200 rounded-lg bg-white"
                  />
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-navy-600 mb-1">
                  {tr(lang, 'الصلاحيات المسموح للمفوّض منحها لغيره (الصلاحيات الحصرية بالمالك مستبعدة تلقائيًا):', 'Delegatable Permissions (Owner-only keys excluded):')}
                </label>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-1.5 max-h-40 overflow-y-auto p-2 bg-white border border-navy-200 rounded-lg">
                  {ORTHO_PERMISSION_CATALOG.filter((c) => !OWNER_ONLY_PERMISSIONS.has(c.key)).map((c) => {
                    const checked = delegatePerms.includes(c.key);
                    return (
                      <label key={c.key} className="flex items-center gap-1.5 text-[11px] text-navy-700 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) =>
                            setDelegatePerms((prev) =>
                              e.target.checked ? [...prev, c.key] : prev.filter((k) => k !== c.key),
                            )
                          }
                          className="accent-brand-orange"
                        />
                        <span className="truncate">{lang === 'ar' ? c.labelAr : c.labelEn}</span>
                      </label>
                    );
                  })}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <input
                  type="text"
                  required
                  minLength={3}
                  value={delegateReason}
                  onChange={(e) => setDelegateReason(e.target.value)}
                  placeholder={tr(lang, 'سبب التفويض...', 'Reason for delegation...')}
                  className="flex-1 min-w-[200px] px-3 py-2 text-xs border border-navy-200 rounded-lg bg-white"
                />
                <button
                  type="submit"
                  className="px-4 py-2 bg-navy-900 hover:bg-navy-800 text-white text-xs font-semibold rounded-lg"
                >
                  {tr(lang, 'حفظ التفويض المقيد', 'Create Delegation')}
                </button>
              </div>
            </form>
          ) : (
            <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-800">
              {tr(lang, 'إنشاء وإلغاء التفويضات حصري بيد المالك الحقيقي (Owner) فقط ولا يملكه المدير.', 'Creating and revoking delegations is strictly Sovereign Owner-only.')}
            </div>
          )}

          <div className="space-y-2">
            {delegations.map((d) => (
              <div
                key={d.id}
                className={`p-3 rounded-lg border flex flex-wrap items-center justify-between gap-2 text-xs ${
                  d.revokedAt ? 'bg-slate-50 border-slate-200 opacity-60' : 'bg-white border-navy-200'
                }`}
              >
                <div>
                  <p className="font-bold text-navy-900">
                    {getSubjectDisplay('user', d.delegateUserId)} — {d.allowedPermissionKeys.length}{' '}
                    {tr(lang, 'صلاحية مفوّضة', 'delegated permissions')}
                  </p>
                  <p className="text-[11px] text-navy-500">
                    {tr(lang, 'الفروع:', 'Branches:')} {d.allowedBranches.join(', ') || tr(lang, 'الكل', 'All')}
                    {d.allowedDoctors && d.allowedDoctors.length > 0 ? ` · ${tr(lang, 'الأطباء:', 'Doctors:')} ${d.allowedDoctors.join(', ')}` : ''}
                    {d.allowedCases && d.allowedCases.length > 0 ? ` · ${tr(lang, 'الحالات:', 'Cases:')} ${d.allowedCases.join(', ')}` : ''}
                    {' · '}{d.reason}
                  </p>
                </div>
                {isOwner && !d.revokedAt && (
                  <button
                    type="button"
                    onClick={() => handleRevokeDelegation(d.id)}
                    className="px-2.5 py-1 text-[11px] font-semibold text-red-700 hover:bg-red-50 rounded border border-red-200"
                  >
                    {tr(lang, 'إلغاء التفويض', 'Revoke')}
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      ) : (
        /* Immutable Privacy Audit Log */
        <div className="overflow-x-auto max-h-96 overflow-y-auto border border-navy-200 rounded-xl">
          <table className="w-full text-xs">
            <thead className="bg-navy-50 text-navy-600 sticky top-0">
              <tr>
                <th className="py-2 px-3 text-start">{tr(lang, 'الوقت', 'Timestamp')}</th>
                <th className="py-2 px-3 text-start">{tr(lang, 'المنفّذ', 'Actor')}</th>
                <th className="py-2 px-3 text-start">{tr(lang, 'الإجراء', 'Action')}</th>
                <th className="py-2 px-3 text-start">{tr(lang, 'الصلاحية', 'Permission')}</th>
                <th className="py-2 px-3 text-start">{tr(lang, 'السبب / التفاصيل', 'Reason / Details')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-navy-100">
              {auditLogs.map((a) => (
                <tr key={a.id}>
                  <td className="py-2 px-3 font-mono tabular-nums text-navy-500 whitespace-nowrap">
                    {a.timestamp.slice(0, 19).replace('T', ' ')}
                  </td>
                  <td className="py-2 px-3 font-medium text-navy-900 whitespace-nowrap">
                    {a.actor_name} ({a.actor_role})
                  </td>
                  <td className="py-2 px-3">
                    <span
                      className={`inline-flex px-2 py-0.5 rounded font-mono text-[10px] font-semibold ${
                        a.action === 'DENIED_ACCESS' || a.action === 'DENY'
                          ? 'bg-red-100 text-red-800'
                          : a.action === 'GRANT' || a.action === 'DELEGATE'
                          ? 'bg-emerald-100 text-emerald-800'
                          : 'bg-amber-100 text-amber-800'
                      }`}
                    >
                      {a.action}
                    </span>
                  </td>
                  <td className="py-2 px-3 font-mono text-[11px] text-navy-700">{a.permission_key}</td>
                  <td className="py-2 px-3 text-navy-600">
                    <div>{a.reason}</div>
                    <div className="text-[10px] text-navy-400">{a.details}</div>
                  </td>
                </tr>
              ))}
              {auditLogs.length === 0 && (
                <tr>
                  <td colSpan={5} className="py-6 text-center text-navy-400">
                    {tr(lang, 'لا توجد أحداث مسجّلة بعد.', 'No privacy audit entries yet.')}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};

import type { PatientCase, UserRole } from "./types";

export const ORTHO_PERMISSION_GROUPS = [
  { id: 'module_tabs', labelAr: 'الظهور والتبويبات الفرعية', labelEn: 'Module & Sub-Tabs' },
  { id: 'data_ops', labelAr: 'القراءة والإدخال والتعديل والحذف', labelEn: 'Data Read/Write/Delete' },
  { id: 'media_photo', labelAr: 'التصوير والصور والأشعة', labelEn: 'Photography & Media' },
  { id: 'clinical_approvals', labelAr: 'القياسات والتشخيص والخطة والاعتماد', labelEn: 'Measurements & Approvals' },
  { id: 'adjustments_lock', labelAr: 'الشدّات وإعادة فتح السجلات المعتمدة', labelEn: 'Adjustments & Reopen' },
  { id: 'reports_ai_finance', labelAr: 'التقارير والعروض والمساعد الذكي والمالية', labelEn: 'Reports, AI & Finance' },
] as const;

export type OrthoPermissionGroupId = (typeof ORTHO_PERMISSION_GROUPS)[number]['id'];

export const ORTHO_PERMISSION_KEYS = [
  'ortho.module.access',
  'ortho.tab.dashboard',
  'ortho.tab.overview',
  'ortho.tab.questionnaire',
  'ortho.tab.exam',
  'ortho.tab.media',
  'ortho.tab.analysis',
  'ortho.tab.ceph',
  'ortho.tab.photos',
  'ortho.tab.models3d',
  'ortho.tab.cast_analysis',
  'ortho.tab.diagnosis',
  'ortho.tab.plan',
  'ortho.tab.sessions',
  'ortho.tab.retention',
  'ortho.tab.reports',
  'ortho.data.read',
  'ortho.data.create',
  'ortho.data.blind_create',
  'ortho.data.edit',
  'ortho.data.delete',
  'ortho.photo.capture',
  'ortho.photo.upload',
  'ortho.media.view',
  'ortho.photo.edit',
  'ortho.photo.download',
  'ortho.report.export',
  'ortho.report.print',
  'ortho.measurement.perform',
  'ortho.measurement.edit',
  'ortho.measurement.approve',
  'ortho.diagnosis.approve',
  'ortho.plan.approve',
  'ortho.adjustments.record',
  'ortho.adjustments.approve',
  'ortho.records.reopen_approved',
  'ortho.presentation.create',
  'ortho.presentation.anonymize',
  'ortho.ai.use',
  'ortho.settings.manage',
  'ortho.finance.view',
] as const;

export type OrthoPermissionKey = (typeof ORTHO_PERMISSION_KEYS)[number];

export interface OrthoPermissionDefinition {
  key: OrthoPermissionKey;
  group: OrthoPermissionGroupId;
  labelAr: string;
  labelEn: string;
  sensitive?: boolean;
}

export const ORTHO_PERMISSION_CATALOG: readonly OrthoPermissionDefinition[] = [
  { key: 'ortho.module.access', group: 'module_tabs', labelAr: 'ظهور وحدة التقويم والوصول إليها', labelEn: 'Access Orthodontics Module' },
  { key: 'ortho.tab.dashboard', group: 'module_tabs', labelAr: 'لوحة متابعة التقويم وحالات اليوم', labelEn: 'Ortho Dashboard & Follow-up' },
  { key: 'ortho.tab.overview', group: 'module_tabs', labelAr: 'تبويب بيانات الحالة والتاريخ الطبي', labelEn: 'Overview & Medical History' },
  { key: 'ortho.tab.questionnaire', group: 'module_tabs', labelAr: 'تبويب الاستبيان والموافقات', labelEn: 'Questionnaire & Consents' },
  { key: 'ortho.tab.exam', group: 'module_tabs', labelAr: 'تبويب الفحص السريري ومخطط FDI', labelEn: 'Clinical Exam & FDI Chart' },
  { key: 'ortho.tab.media', group: 'module_tabs', labelAr: 'تبويب الصور والأشعة والأرشيف', labelEn: 'Media & Radiographs' },
  { key: 'ortho.tab.analysis', group: 'module_tabs', labelAr: 'تبويب القياسات والتحليلات العام', labelEn: 'Measurements & Analyses' },
  { key: 'ortho.tab.ceph', group: 'module_tabs', labelAr: 'استوديو التحليل السيفالومتري', labelEn: 'Cephalometric Studio' },
  { key: 'ortho.tab.photos', group: 'module_tabs', labelAr: 'استوديو تحليل الصور الوجهية', labelEn: 'Photo Analysis Studio' },
  { key: 'ortho.tab.models3d', group: 'module_tabs', labelAr: 'عارض النماذج ثلاثية الأبعاد', labelEn: '3D Model Viewer' },
  { key: 'ortho.tab.cast_analysis', group: 'module_tabs', labelAr: 'قياسات الأسنان والنماذج (Bolton/Moyers/…)', labelEn: 'Cast & Tooth Measurements' },
  { key: 'ortho.tab.diagnosis', group: 'module_tabs', labelAr: 'تبويب قائمة المشكلات والتشخيص', labelEn: 'Problems & Diagnosis' },
  { key: 'ortho.tab.plan', group: 'module_tabs', labelAr: 'تبويب أهداف وخطة العلاج والميكانيكا', labelEn: 'Treatment Plan & Mechanics' },
  { key: 'ortho.tab.sessions', group: 'module_tabs', labelAr: 'تبويب الشدّات والجلسات اليومية', labelEn: 'Adjustments & Sessions' },
  { key: 'ortho.tab.retention', group: 'module_tabs', labelAr: 'تبويب التثبيت والمتابعة', labelEn: 'Retention & Follow-up' },
  { key: 'ortho.tab.reports', group: 'module_tabs', labelAr: 'تبويب التقارير وCase Presentation', labelEn: 'Reports & Case Presentation' },
  { key: 'ortho.data.read', group: 'data_ops', labelAr: 'قراءة بيانات التقويم والسجلات السابقة', labelEn: 'Read Existing Clinical Records' },
  { key: 'ortho.data.create', group: 'data_ops', labelAr: 'إدخال بيانات تقويم جديدة', labelEn: 'Create New Records' },
  { key: 'ortho.data.blind_create', group: 'data_ops', labelAr: 'إدخال بيانات دون استعراض السجلات السابقة', labelEn: 'Blind Entry (Write-Only)' },
  { key: 'ortho.data.edit', group: 'data_ops', labelAr: 'تعديل البيانات غير المعتمدة', labelEn: 'Edit Unapproved Records' },
  { key: 'ortho.data.delete', group: 'data_ops', labelAr: 'حذف السجلات وفق سياسة الحذف', labelEn: 'Delete Records', sensitive: true },
  { key: 'ortho.photo.capture', group: 'media_photo', labelAr: 'التقاط الصور المباشر من الكاميرا', labelEn: 'Capture Live Camera Photos' },
  { key: 'ortho.photo.upload', group: 'media_photo', labelAr: 'رفع الصور والأشعة من الجهاز', labelEn: 'Upload Photos & X-Rays' },
  { key: 'ortho.media.view', group: 'media_photo', labelAr: 'رؤية الصور والأشعة السابقة', labelEn: 'View Existing Photos & X-Rays' },
  { key: 'ortho.photo.edit', group: 'media_photo', labelAr: 'تعديل الصور (نسخة مشتقة غير مدمرة)', labelEn: 'Non-Destructive Photo Edit' },
  { key: 'ortho.photo.download', group: 'media_photo', labelAr: 'تنزيل الصور والأشعة الأصلية', labelEn: 'Download Original Media', sensitive: true },
  { key: 'ortho.measurement.perform', group: 'clinical_approvals', labelAr: 'إجراء القياسات والتحليلات', labelEn: 'Perform Measurements' },
  { key: 'ortho.measurement.edit', group: 'clinical_approvals', labelAr: 'تعديل القياسات قبل الاعتماد', labelEn: 'Edit Measurements' },
  { key: 'ortho.measurement.approve', group: 'clinical_approvals', labelAr: 'اعتماد القياسات رسميًا', labelEn: 'Approve Measurements', sensitive: true },
  { key: 'ortho.diagnosis.approve', group: 'clinical_approvals', labelAr: 'اعتماد التشخيص وقائمة المشكلات', labelEn: 'Approve Diagnosis', sensitive: true },
  { key: 'ortho.plan.approve', group: 'clinical_approvals', labelAr: 'اعتماد أهداف وخطة العلاج', labelEn: 'Approve Treatment Plan', sensitive: true },
  { key: 'ortho.adjustments.record', group: 'adjustments_lock', labelAr: 'تسجيل الشدّات اليومية', labelEn: 'Record Adjustments' },
  { key: 'ortho.adjustments.approve', group: 'adjustments_lock', labelAr: 'اعتماد وقفل سجل الشدّة', labelEn: 'Approve Adjustments', sensitive: true },
  { key: 'ortho.records.reopen_approved', group: 'adjustments_lock', labelAr: 'إعادة فتح السجلات المعتمدة', labelEn: 'Reopen Approved Records', sensitive: true },
  { key: 'ortho.report.export', group: 'reports_ai_finance', labelAr: 'تصدير التقارير والملفات', labelEn: 'Export Reports', sensitive: true },
  { key: 'ortho.report.print', group: 'reports_ai_finance', labelAr: 'طباعة التقارير السريرية', labelEn: 'Print Reports' },
  { key: 'ortho.presentation.create', group: 'reports_ai_finance', labelAr: 'إنشاء وتصدير Case Presentation', labelEn: 'Create Case Presentation', sensitive: true },
  { key: 'ortho.presentation.anonymize', group: 'reports_ai_finance', labelAr: 'إخفاء هوية المريض للتعليم في العروض', labelEn: 'Anonymize for Education' },
  { key: 'ortho.ai.use', group: 'reports_ai_finance', labelAr: 'استخدام AQLAN AI Assistant', labelEn: 'Use AQLAN AI Assistant' },
  { key: 'ortho.settings.manage', group: 'reports_ai_finance', labelAr: 'التحكم بإعدادات وحدة التقويم والصلاحيات', labelEn: 'Manage Module Settings', sensitive: true },
  { key: 'ortho.finance.view', group: 'reports_ai_finance', labelAr: 'رؤية المعلومات المالية للتقويم', labelEn: 'View Orthodontic Finance', sensitive: true },
];

export const OWNER_ONLY_PERMISSIONS: ReadonlySet<OrthoPermissionKey> = new Set([
  'ortho.settings.manage',
  'ortho.records.reopen_approved',
  'ortho.data.delete',
  'ortho.finance.view',
]);

export const ORTHO_SCOPE_TYPES = [
  'global',
  'branch',
  'doctor',
  'patient',
  'case',
  'section',
  'tab',
  'field',
  'operation',
] as const;

export type OrthoScopeType = (typeof ORTHO_SCOPE_TYPES)[number];
export type OrthoPermissionEffect = 'allow' | 'deny';
export type OrthoSubjectType = 'role' | 'user';

export interface OrthoPermissionRule {
  id: string;
  subjectType: OrthoSubjectType;
  subjectKey: string;
  permissionKey: OrthoPermissionKey;
  effect: OrthoPermissionEffect;
  scopeType: OrthoScopeType;
  scopeValue: string | null;
  expiresAt: string | null;
  grantedBy: string;
  grantedByRole: UserRole;
  grantedByIsOwner?: boolean;
  reason: string;
  revokedAt: string | null;
  revokedBy: string | null;
  createdAt: string;
}

export interface OrthoPermissionDelegation {
  id: string;
  delegateUserId: string;
  allowedPermissionKeys: OrthoPermissionKey[];
  allowedBranches: string[];
  allowedDoctors?: string[];
  allowedCases?: string[];
  expiresAt: string | null;
  grantedBy: string;
  createdByIsOwner?: boolean;
  reason: string;
  revokedAt: string | null;
  revokedBy?: string | null;
  createdAt: string;
}

export interface OrthoEvalContext {
  userId: string;
  username?: string;
  role: UserRole;
  /** True ONLY for the clinic's sovereign Owner (`users.is_owner = TRUE`), NOT generic `admin` managers. */
  isOwner?: boolean;
  branch?: string | null;
  doctorName?: string | null;
  patientId?: string | null;
  caseNumber?: string | null;
  section?: string | null;
  tab?: string | null;
  field?: string | null;
  operation?: string | null;
  nowMs?: number;
  /** Default-deny for non-owner roles unless role baseline is enabled. */
  useRoleBaseline?: boolean;
}

export interface OrthoPermissionDecision {
  allowed: boolean;
  reason: 'owner' | 'explicit_deny' | 'explicit_allow' | 'baseline_allow' | 'default_deny';
  matchedRuleId?: string;
}

const KEY_SET = new Set<string>(ORTHO_PERMISSION_KEYS);
const SCOPE_SET = new Set<string>(ORTHO_SCOPE_TYPES);

export function isOrthoPermissionKey(v: unknown): v is OrthoPermissionKey {
  return typeof v === 'string' && KEY_SET.has(v);
}

export function isOrthoScopeType(v: unknown): v is OrthoScopeType {
  return typeof v === 'string' && SCOPE_SET.has(v);
}

/**
 * Manager (`admin` without `is_owner`) baseline:
 * - Distinct from Owner (`is_owner = TRUE`).
 * - Excludes `OWNER_ONLY_PERMISSIONS` (`ortho.settings.manage`, `ortho.records.reopen_approved`, `ortho.data.delete`, `ortho.finance.view`) unless explicitly granted by the Owner.
 * - Subject to explicit `deny` rules set by the Owner.
 */
const ADMIN_MANAGER_BASELINE: ReadonlySet<OrthoPermissionKey> = new Set([
  'ortho.module.access',
  'ortho.tab.dashboard',
  'ortho.tab.overview',
  'ortho.tab.questionnaire',
  'ortho.tab.exam',
  'ortho.tab.media',
  'ortho.tab.analysis',
  'ortho.tab.ceph',
  'ortho.tab.photos',
  'ortho.tab.models3d',
  'ortho.tab.cast_analysis',
  'ortho.tab.diagnosis',
  'ortho.tab.plan',
  'ortho.tab.sessions',
  'ortho.tab.retention',
  'ortho.tab.reports',
  'ortho.data.read',
  'ortho.data.create',
  'ortho.data.edit',
  'ortho.photo.capture',
  'ortho.photo.upload',
  'ortho.media.view',
  'ortho.photo.edit',
  'ortho.photo.download',
  'ortho.report.export',
  'ortho.report.print',
  'ortho.adjustments.record',
  'ortho.presentation.create',
  'ortho.presentation.anonymize',
  'ortho.ai.use',
]);

const DOCTOR_BASELINE: ReadonlySet<OrthoPermissionKey> = new Set([
  'ortho.module.access',
  'ortho.tab.dashboard',
  'ortho.tab.overview',
  'ortho.tab.questionnaire',
  'ortho.tab.exam',
  'ortho.tab.media',
  'ortho.tab.analysis',
  'ortho.tab.ceph',
  'ortho.tab.photos',
  'ortho.tab.models3d',
  'ortho.tab.cast_analysis',
  'ortho.tab.diagnosis',
  'ortho.tab.plan',
  'ortho.tab.sessions',
  'ortho.tab.retention',
  'ortho.tab.reports',
  'ortho.data.read',
  'ortho.data.create',
  'ortho.data.edit',
  'ortho.photo.capture',
  'ortho.photo.upload',
  'ortho.media.view',
  'ortho.photo.edit',
  'ortho.photo.download',
  'ortho.report.export',
  'ortho.report.print',
  'ortho.measurement.perform',
  'ortho.measurement.edit',
  'ortho.measurement.approve',
  'ortho.diagnosis.approve',
  'ortho.plan.approve',
  'ortho.adjustments.record',
  'ortho.adjustments.approve',
  'ortho.presentation.create',
  'ortho.presentation.anonymize',
  'ortho.ai.use',
]);

const RECEPTION_BASELINE: ReadonlySet<OrthoPermissionKey> = new Set([
  'ortho.module.access',
  'ortho.tab.dashboard',
  'ortho.tab.overview',
  'ortho.data.read',
]);

const ASSISTANT_BASELINE: ReadonlySet<OrthoPermissionKey> = new Set([
  'ortho.module.access',
  'ortho.tab.dashboard',
  'ortho.tab.sessions',
  'ortho.data.blind_create',
  'ortho.photo.capture',
  'ortho.photo.upload',
]);

function norm(v: string | null | undefined): string {
  return (v ?? '').trim().toLowerCase();
}

function matchesSubject(rule: OrthoPermissionRule, ctx: OrthoEvalContext): boolean {
  if (rule.subjectType === 'user') {
    return (
      rule.subjectKey === ctx.userId ||
      Boolean(ctx.username && rule.subjectKey.toLowerCase() === ctx.username.toLowerCase())
    );
  }
  return rule.subjectKey === ctx.role;
}

function matchesScope(rule: OrthoPermissionRule, ctx: OrthoEvalContext): boolean {
  switch (rule.scopeType) {
    case 'global':
      return true;
    case 'branch':
      return Boolean(ctx.branch && rule.scopeValue && norm(ctx.branch) === norm(rule.scopeValue));
    case 'doctor':
      return Boolean(ctx.doctorName && rule.scopeValue && norm(ctx.doctorName) === norm(rule.scopeValue));
    case 'patient':
      return Boolean(ctx.patientId && rule.scopeValue && ctx.patientId.trim() === rule.scopeValue.trim());
    case 'case':
      return Boolean(ctx.caseNumber && rule.scopeValue && norm(ctx.caseNumber) === norm(rule.scopeValue));
    case 'section':
      return Boolean(ctx.section && rule.scopeValue && norm(ctx.section) === norm(rule.scopeValue));
    case 'tab':
      return Boolean(ctx.tab && rule.scopeValue && norm(ctx.tab) === norm(rule.scopeValue));
    case 'field':
      return Boolean(ctx.field && rule.scopeValue && norm(ctx.field) === norm(rule.scopeValue));
    case 'operation':
      return Boolean(ctx.operation && rule.scopeValue && norm(ctx.operation) === norm(rule.scopeValue));
    default:
      return false;
  }
}

function isRuleActive(rule: OrthoPermissionRule, nowMs: number): boolean {
  if (rule.revokedAt) return false;
  if (rule.expiresAt) {
    const exp = Date.parse(rule.expiresAt);
    if (!Number.isFinite(exp) || exp <= nowMs) return false;
  }
  return true;
}

/**
 * Pure deterministic RBAC evaluator.
 * - ONLY sovereign Owner (`ctx.isOwner === true`) gets unconditional `{ allowed: true, reason: 'owner' }`.
 * - Clinic managers (`role === 'admin'`, `isOwner !== true`) CANNOT bypass Owner restrictions.
 * - Owner-authored `deny` rules ALWAYS override delegate/manager `allow` rules, and ANY `deny` overrides `allow`.
 * - Denying `ortho.module.access` blocks EVERY permission across UI, search, files, AI, and API.
 * - Expired or revoked rules have zero effect.
 * - Default-deny if no active allow exists.
 */
export function evaluateOrthoPermission(
  rules: readonly OrthoPermissionRule[],
  permissionKey: OrthoPermissionKey,
  ctx: OrthoEvalContext,
): OrthoPermissionDecision {
  if (ctx.isOwner === true) {
    return { allowed: true, reason: 'owner' };
  }

  const nowMs = ctx.nowMs ?? Date.now();
  const active = rules.filter((r) => isRuleActive(r, nowMs) && matchesSubject(r, ctx) && matchesScope(r, ctx));

  const moduleDeny = active.find((r) => r.permissionKey === 'ortho.module.access' && r.effect === 'deny');
  if (moduleDeny) {
    return { allowed: false, reason: 'explicit_deny', matchedRuleId: moduleDeny.id };
  }

  const explicitDeny = active.find((r) => r.permissionKey === permissionKey && r.effect === 'deny');
  if (explicitDeny) {
    return { allowed: false, reason: 'explicit_deny', matchedRuleId: explicitDeny.id };
  }

  const explicitAllow = active.find((r) => r.permissionKey === permissionKey && r.effect === 'allow');
  if (explicitAllow) {
    // Non-owner rule grants cannot grant OWNER_ONLY_PERMISSIONS unless grantedByIsOwner !== false
    if (OWNER_ONLY_PERMISSIONS.has(permissionKey) && explicitAllow.grantedByIsOwner === false) {
      return { allowed: false, reason: 'default_deny' };
    }
    return { allowed: true, reason: 'explicit_allow', matchedRuleId: explicitAllow.id };
  }

  if (ctx.useRoleBaseline !== false) {
    if (ctx.role === 'admin' && ADMIN_MANAGER_BASELINE.has(permissionKey)) {
      return { allowed: true, reason: 'baseline_allow' };
    }
    if (ctx.role === 'doctor' && DOCTOR_BASELINE.has(permissionKey)) {
      return { allowed: true, reason: 'baseline_allow' };
    }
    if (ctx.role === 'reception' && RECEPTION_BASELINE.has(permissionKey)) {
      return { allowed: true, reason: 'baseline_allow' };
    }
    if (ctx.role === 'assistant' && ASSISTANT_BASELINE.has(permissionKey)) {
      return { allowed: true, reason: 'baseline_allow' };
    }
  }

  return { allowed: false, reason: 'default_deny' };
}

export function evaluateAllOrthoPermissions(
  rules: readonly OrthoPermissionRule[],
  ctx: OrthoEvalContext,
): Record<OrthoPermissionKey, boolean> {
  const out = {} as Record<OrthoPermissionKey, boolean>;
  for (const key of ORTHO_PERMISSION_KEYS) {
    out[key] = evaluateOrthoPermission(rules, key, ctx).allowed;
  }
  return out;
}

export type OrthoProtectedFieldId =
  | 'demographics_contact'
  | 'medical_history'
  | 'clinical_exam'
  | 'diagnosis'
  | 'treatment_plan'
  | 'measurements_ceph'
  | 'measurements_cast'
  | 'measurements_photo'
  | 'measurements_3d'
  | 'media'
  | 'sessions'
  | 'retention'
  | 'reports'
  | 'finance';

export type OrthoProtectedOperationId =
  | 'read'
  | 'create'
  | 'blind_create'
  | 'edit'
  | 'approve'
  | 'reopen'
  | 'delete'
  | 'view_media'
  | 'download_media'
  | 'edit_media'
  | 'export_report'
  | 'print_report';

export interface OrthoFieldMatrixEntry {
  field: OrthoProtectedFieldId;
  section: string;
  tab: string;
  readPermissions: readonly OrthoPermissionKey[];
  writePermissions: readonly OrthoPermissionKey[];
  approvePermission?: OrthoPermissionKey;
}

/**
 * Authoritative Server-Side Field & Operation Permission Matrix.
 * Used on the server BEFORE serializing any workspace/API payload to the browser,
 * and BEFORE accepting any write command on `/api/ortho/[id]/workspace`.
 */
export const ORTHO_FIELD_PERMISSION_MATRIX: readonly OrthoFieldMatrixEntry[] = [
  {
    field: 'demographics_contact',
    section: 'overview',
    tab: 'overview',
    readPermissions: ['ortho.data.read', 'ortho.tab.overview'],
    writePermissions: ['ortho.data.edit', 'ortho.tab.overview'],
  },
  {
    field: 'medical_history',
    section: 'medical_history',
    tab: 'questionnaire',
    readPermissions: ['ortho.data.read', 'ortho.tab.questionnaire'],
    writePermissions: ['ortho.data.create', 'ortho.data.edit', 'ortho.tab.questionnaire'],
  },
  {
    field: 'clinical_exam',
    section: 'exam',
    tab: 'exam',
    readPermissions: ['ortho.data.read', 'ortho.tab.exam'],
    writePermissions: ['ortho.data.create', 'ortho.data.edit', 'ortho.tab.exam'],
  },
  {
    field: 'diagnosis',
    section: 'diagnosis',
    tab: 'diagnosis',
    readPermissions: ['ortho.data.read', 'ortho.tab.diagnosis'],
    writePermissions: ['ortho.data.edit', 'ortho.tab.diagnosis'],
    approvePermission: 'ortho.diagnosis.approve',
  },
  {
    field: 'treatment_plan',
    section: 'treatment_plan',
    tab: 'plan',
    readPermissions: ['ortho.data.read', 'ortho.tab.plan'],
    writePermissions: ['ortho.data.edit', 'ortho.tab.plan'],
    approvePermission: 'ortho.plan.approve',
  },
  {
    field: 'measurements_ceph',
    section: 'measurements',
    tab: 'ceph',
    readPermissions: ['ortho.data.read', 'ortho.tab.analysis', 'ortho.tab.ceph'],
    writePermissions: ['ortho.measurement.perform', 'ortho.measurement.edit', 'ortho.tab.ceph'],
    approvePermission: 'ortho.measurement.approve',
  },
  {
    field: 'measurements_cast',
    section: 'measurements',
    tab: 'cast_analysis',
    readPermissions: ['ortho.data.read', 'ortho.tab.analysis', 'ortho.tab.cast_analysis'],
    writePermissions: ['ortho.measurement.perform', 'ortho.measurement.edit', 'ortho.tab.cast_analysis'],
    approvePermission: 'ortho.measurement.approve',
  },
  {
    field: 'measurements_photo',
    section: 'measurements',
    tab: 'photos',
    readPermissions: ['ortho.data.read', 'ortho.tab.analysis', 'ortho.tab.photos'],
    writePermissions: ['ortho.measurement.perform', 'ortho.measurement.edit', 'ortho.tab.photos'],
    approvePermission: 'ortho.measurement.approve',
  },
  {
    field: 'measurements_3d',
    section: 'measurements',
    tab: 'models3d',
    readPermissions: ['ortho.data.read', 'ortho.tab.models3d'],
    writePermissions: ['ortho.measurement.perform', 'ortho.measurement.edit', 'ortho.tab.models3d'],
    approvePermission: 'ortho.measurement.approve',
  },
  {
    field: 'media',
    section: 'media',
    tab: 'media',
    readPermissions: ['ortho.media.view', 'ortho.tab.media'],
    writePermissions: ['ortho.photo.capture', 'ortho.photo.upload'],
  },
  {
    field: 'sessions',
    section: 'sessions',
    tab: 'sessions',
    readPermissions: ['ortho.data.read', 'ortho.tab.sessions'],
    writePermissions: ['ortho.adjustments.record', 'ortho.tab.sessions'],
    approvePermission: 'ortho.adjustments.approve',
  },
  {
    field: 'retention',
    section: 'retention',
    tab: 'retention',
    readPermissions: ['ortho.data.read', 'ortho.tab.retention'],
    writePermissions: ['ortho.data.edit', 'ortho.tab.retention'],
  },
  {
    field: 'reports',
    section: 'reports',
    tab: 'reports',
    readPermissions: ['ortho.data.read', 'ortho.tab.reports'],
    writePermissions: ['ortho.presentation.create', 'ortho.tab.reports'],
  },
  {
    field: 'finance',
    section: 'finance',
    tab: 'overview',
    readPermissions: ['ortho.finance.view'],
    writePermissions: [],
  },
];

export interface EvaluatedFieldAccess {
  canRead: boolean;
  canWrite: boolean;
  canBlindCreate: boolean;
  canApprove: boolean;
}

export type OrthoFieldOperationMatrix = Record<OrthoProtectedFieldId, EvaluatedFieldAccess>;

export function evaluateFieldOperationMatrix(
  rules: readonly OrthoPermissionRule[],
  baseCtx: OrthoEvalContext,
): Record<OrthoProtectedFieldId, EvaluatedFieldAccess> {
  const out = {} as Record<OrthoProtectedFieldId, EvaluatedFieldAccess>;
  for (const entry of ORTHO_FIELD_PERMISSION_MATRIX) {
    const readCtx: OrthoEvalContext = {
      ...baseCtx,
      section: entry.section,
      tab: entry.tab,
      field: entry.field,
      operation: 'read',
    };
    const writeCtx: OrthoEvalContext = {
      ...baseCtx,
      section: entry.section,
      tab: entry.tab,
      field: entry.field,
      operation: 'edit',
    };
    const blindCtx: OrthoEvalContext = {
      ...baseCtx,
      section: entry.section,
      tab: entry.tab,
      field: entry.field,
      operation: 'blind_create',
    };
    const approveCtx: OrthoEvalContext = {
      ...baseCtx,
      section: entry.section,
      tab: entry.tab,
      field: entry.field,
      operation: 'approve',
    };

    const canRead =
      entry.readPermissions.length > 0 &&
      entry.readPermissions.every((perm) => evaluateOrthoPermission(rules, perm, readCtx).allowed);

    let canWrite = false;
    if (entry.writePermissions.length > 0) {
      if (entry.field === 'media') {
        canWrite = entry.writePermissions.some((perm) => evaluateOrthoPermission(rules, perm, writeCtx).allowed);
      } else if (entry.field === 'sessions' || entry.field === 'demographics_contact' || entry.field === 'diagnosis' || entry.field === 'treatment_plan' || entry.field === 'retention' || entry.field === 'reports') {
        canWrite = entry.writePermissions.every((perm) => evaluateOrthoPermission(rules, perm, writeCtx).allowed);
      } else {
        // Entry with tab + (create OR edit) or (perform OR edit)
        const tabPerm = entry.writePermissions[entry.writePermissions.length - 1];
        const actionPerms = entry.writePermissions.slice(0, -1);
        canWrite =
          evaluateOrthoPermission(rules, tabPerm, writeCtx).allowed &&
          actionPerms.some((perm) => evaluateOrthoPermission(rules, perm, writeCtx).allowed);
      }
    }

    const canBlindCreate =
      (entry.field === 'sessions' || entry.field === 'media' || entry.field === 'medical_history') &&
      evaluateOrthoPermission(rules, 'ortho.data.blind_create', blindCtx).allowed &&
      (entry.field === 'media'
        ? evaluateOrthoPermission(rules, 'ortho.photo.capture', blindCtx).allowed ||
          evaluateOrthoPermission(rules, 'ortho.photo.upload', blindCtx).allowed
        : evaluateOrthoPermission(rules, `ortho.tab.${entry.tab}` as OrthoPermissionKey, blindCtx).allowed);

    const canApprove = entry.approvePermission
      ? evaluateOrthoPermission(rules, entry.approvePermission, approveCtx).allowed
      : false;

    out[entry.field] = { canRead, canWrite, canBlindCreate, canApprove };
  }
  return out;
}

function buildEmptyRedactedQuestionnaire(): PatientCase['questionnaire'] {
  const unrec = { status: 'unrecorded' as const, value: '' };
  return {
    medicalHistory: { ...unrec },
    dentalHistory: { ...unrec },
    medications: { ...unrec },
    allergies: { ...unrec },
    previousOrtho: { ...unrec },
    oralHabits: { ...unrec },
    functionalComplaints: { ...unrec },
    customFields: [],
    revisions: [],
  };
}

function buildEmptyRedactedExam(): PatientCase['clinicalExam'] {
  const unex = { status: 'not_examined' as const, value: '' };
  return {
    examDate: '',
    examiner: '',
    extraoral: {
      symmetry: { ...unex },
      facialProportions: { ...unex },
      profile: { ...unex },
      lipCompetence: { ...unex },
      smileArc: { ...unex },
      gingivalDisplay: { ...unex },
      tmjFunction: { ...unex },
      notes: '',
    },
    intraoral: {
      dentitionStage: { ...unex },
      gingivalHealth: { ...unex },
      molarRelRight: { ...unex },
      molarRelLeft: { ...unex },
      canineRelRight: { ...unex },
      canineRelLeft: { ...unex },
      overjetMm: { ...unex },
      overbiteMm: { ...unex },
      midlineUpper: { ...unex },
      midlineLower: { ...unex },
      crowdingUpper: { ...unex },
      crowdingLower: { ...unex },
      crossbite: { ...unex },
      openBite: { ...unex },
      deepBite: { ...unex },
      archFormUpper: { ...unex },
      archFormLower: { ...unex },
      notes: '',
    },
    fdiChart: {},
  };
}

function buildEmptyRedactedDiagnosis(): PatientCase['diagnosis'] {
  return {
    objectiveFindingsSummary: '',
    clinicalInterpretation: '',
    skeletalClass: '',
    dentalClass: '',
    verticalPattern: '',
    missingDataNotes: '',
  };
}

function buildEmptyRedactedPlan(): PatientCase['treatmentPlan'] {
  return {
    estimatedDurationMonths: null,
    cooperationRequirements: '',
    referrals: [],
    phases: [],
    goals: [],
    alternatives: [],
    mechanotherapy: {
      applianceType: 'fixed_mbt',
      bracketSlot: '.022',
      wireSequence: [],
      elasticsProtocol: '',
      anchoragePlan: '',
      auxiliaries: [],
      notes: '',
    },
    versions: [],
  };
}

function buildEmptyRedactedRetention(): PatientCase['retention'] {
  return {
    debondDate: '',
    finalOutcomeVsGoals: '',
    upperRetainerType: '',
    lowerRetainerType: '',
    deliveryDate: '',
    wearProtocol: '',
    cooperation: '',
    followUpSchedule: [],
    repairsAndReplacements: [],
    postTreatmentChanges: '',
  };
}

/**
 * Server-side data scrubber: filters `PatientCase` strictly according to the evaluated
 * field/operation matrix BEFORE sending any JSON over HTTP to the browser.
 * Never relies on UI hiding for confidentiality.
 */
export function filterPatientCaseForPermissions(
  source: PatientCase,
  options: {
    permissions: Record<OrthoPermissionKey, boolean>;
    fieldMatrix: Record<OrthoProtectedFieldId, EvaluatedFieldAccess>;
    isOwner: boolean;
    blindEntryMode: boolean;
  },
): PatientCase {
  if (options.isOwner) {
    return structuredClone(source);
  }

  const { permissions, fieldMatrix, blindEntryMode } = options;

  // Blind Entry or no `ortho.data.read`: return ONLY minimal patient identification shell; zero historical records.
  if (blindEntryMode || !permissions['ortho.data.read']) {
    return {
      id: source.id,
      caseNumber: source.caseNumber,
      fullName: source.fullName,
      fullNameEn: source.fullNameEn,
      gender: source.gender,
      dateOfBirth: '',
      phone: '',
      email: '',
      nationalId: '',
      address: '',
      guardianName: '',
      guardianPhone: '',
      guardianRelation: '',
      referralSource: '',
      chiefComplaintPatientWords: '',
      patientExpectations: '',
      stage: source.stage,
      assignedDoctor: source.assignedDoctor,
      branchId: source.branchId,
      nextAppointmentDate: '',
      intakeToken: '',
      consents: {
        treatmentConsent: false,
        photoClinicalConsent: false,
        photoEducationalConsent: false,
        shareConsent: false,
        externalAiConsent: false,
      },
      questionnaire: buildEmptyRedactedQuestionnaire(),
      clinicalExam: buildEmptyRedactedExam(),
      media: [],
      analyses: [],
      problems: [],
      diagnosis: buildEmptyRedactedDiagnosis(),
      treatmentPlan: buildEmptyRedactedPlan(),
      sessions: [],
      retention: buildEmptyRedactedRetention(),
      timeline: [],
      customReports: [],
      workspaceVersion: source.workspaceVersion,
      createdAt: source.createdAt,
      updatedAt: source.updatedAt,
    };
  }

  const out: PatientCase = structuredClone(source);

  if (!fieldMatrix.demographics_contact.canRead) {
    out.phone = '';
    out.email = '';
    out.nationalId = '';
    out.address = '';
    out.dateOfBirth = '';
    out.guardianName = '';
    out.guardianRelation = '';
    out.guardianPhone = '';
    out.referralSource = '';
    out.intakeToken = '';
    out.chiefComplaintPatientWords = '';
    out.patientExpectations = '';
  }

  if (!fieldMatrix.medical_history.canRead) {
    out.questionnaire = buildEmptyRedactedQuestionnaire();
    out.consents = {
      treatmentConsent: false,
      photoClinicalConsent: false,
      photoEducationalConsent: false,
      shareConsent: false,
      externalAiConsent: false,
    };
  }

  if (!fieldMatrix.clinical_exam.canRead) {
    out.clinicalExam = buildEmptyRedactedExam();
  }

  if (!fieldMatrix.diagnosis.canRead) {
    out.problems = [];
    out.diagnosis = buildEmptyRedactedDiagnosis();
  }

  if (!fieldMatrix.treatment_plan.canRead) {
    out.treatmentPlan = buildEmptyRedactedPlan();
  }

  // Filter analyses per sub-type
  out.analyses = (out.analyses || []).filter((a) => {
    if (a.analysisType === 'cephalometric') return fieldMatrix.measurements_ceph.canRead;
    if (a.analysisType === 'photo_analysis') return fieldMatrix.measurements_photo.canRead;
    if (a.analysisType === 'cbct_3d' || a.analysisType === 'model3d_mesh') return fieldMatrix.measurements_3d.canRead;
    return fieldMatrix.measurements_cast.canRead;
  });

  // Filter media & 3D models
  const canViewMedia = permissions['ortho.media.view'] && fieldMatrix.media.canRead;
  if (!canViewMedia) {
    out.media = [];
  } else {
    out.media = (out.media || []).filter((m) => {
      if ((m.mediaKind === 'model3d' || m.mediaKind === 'dicom') && !permissions['ortho.tab.models3d']) {
        return false;
      }
      return true;
    });
  }

  // Filter sessions & strip session photo references if media viewing is denied
  if (!fieldMatrix.sessions.canRead) {
    out.sessions = [];
  } else if (!permissions['ortho.media.view']) {
    out.sessions = (out.sessions || []).map((s) => ({
      ...s,
      photoIds: [],
    }));
  }

  if (!fieldMatrix.retention.canRead) {
    out.retention = buildEmptyRedactedRetention();
  }

  if (!fieldMatrix.reports.canRead) {
    out.customReports = [];
  }

  // Filter timeline entries that could leak hidden clinical domains
  out.timeline = (out.timeline || []).filter((ev) => {
    if (ev.category === 'exam' && !fieldMatrix.clinical_exam.canRead) return false;
    if (ev.category === 'media' && !canViewMedia) return false;
    if (ev.category === 'analysis' && !permissions['ortho.tab.analysis']) return false;
    if (ev.category === 'diagnosis' && !fieldMatrix.diagnosis.canRead) return false;
    if (ev.category === 'plan' && !fieldMatrix.treatment_plan.canRead) return false;
    if (ev.category === 'session' && !fieldMatrix.sessions.canRead) return false;
    if (ev.category === 'retention' && !fieldMatrix.retention.canRead) return false;
    if (ev.category === 'intake' && !fieldMatrix.medical_history.canRead) return false;
    return true;
  });

  return out;
}

export function canManagePermissionRule(
  actor: { userId: string; username?: string; role: UserRole; isOwner?: boolean },
  target: {
    subjectType: OrthoSubjectType;
    subjectKey: string;
    targetUserRole?: UserRole;
    targetUserIsOwner?: boolean;
    permissionKey: OrthoPermissionKey;
    scopeType: OrthoScopeType;
    scopeValue: string | null;
    caseBranch?: string | null;
    caseDoctor?: string | null;
    caseNumber?: string | null;
  },
  activeDelegations: readonly OrthoPermissionDelegation[],
  nowMs = Date.now(),
): { ok: true } | { ok: false; message: string } {
  // Sovereign Owner can NEVER be restricted or modified by anyone
  if (target.targetUserIsOwner === true) {
    return { ok: false, message: 'لا يمكن تعديل أو تقييد صلاحيات حساب المالك الحقيقي.' };
  }

  // Sovereign Owner can manage all non-owner rules (including restricting `admin` managers!)
  if (actor.isOwner === true) {
    return { ok: true };
  }

  // Non-owner managers (`admin` without `is_owner`) CANNOT target the `admin` role globally or modify Owner permissions
  if (target.subjectType === 'role' && target.subjectKey === 'admin') {
    return { ok: false, message: 'لا يملك المدير تعديل صلاحيات دور الإدارة العامة — هذا الاختصاص حصري بالمالك.' };
  }

  // Anti-self-escalation: nobody except Owner can modify their own user or role permissions
  if (
    (target.subjectType === 'user' &&
      (target.subjectKey === actor.userId ||
        Boolean(actor.username && target.subjectKey.toLowerCase() === actor.username.toLowerCase()))) ||
    (target.subjectType === 'role' && target.subjectKey === actor.role)
  ) {
    return { ok: false, message: 'ممنوع على الموظف أو المدير رفع أو تعديل صلاحيات نفسه أو دوره.' };
  }

  if (OWNER_ONLY_PERMISSIONS.has(target.permissionKey)) {
    return { ok: false, message: 'هذه الصلاحية حساسة وحصرية بيد المالك الحقيقي فقط.' };
  }

  const validDelegation = activeDelegations.find((d) => {
    if (d.revokedAt) return false;
    if (d.expiresAt && Date.parse(d.expiresAt) <= nowMs) return false;
    const matchesDelegate =
      d.delegateUserId === actor.userId ||
      Boolean(actor.username && d.delegateUserId.toLowerCase() === actor.username.toLowerCase());
    if (!matchesDelegate) return false;
    if (!d.allowedPermissionKeys.includes(target.permissionKey)) return false;

    const branches = d.allowedBranches ?? [];
    if (branches.length > 0) {
      const branchMatch =
        (target.scopeType === 'branch' && target.scopeValue && branches.some((b) => norm(b) === norm(target.scopeValue))) ||
        (target.caseBranch && branches.some((b) => norm(b) === norm(target.caseBranch)));
      if (!branchMatch) return false;
    }

    const doctors = d.allowedDoctors ?? [];
    if (doctors.length > 0) {
      const doctorMatch =
        (target.scopeType === 'doctor' && target.scopeValue && doctors.some((doc) => norm(doc) === norm(target.scopeValue))) ||
        (target.caseDoctor && doctors.some((doc) => norm(doc) === norm(target.caseDoctor)));
      if (!doctorMatch) return false;
    }

    const cases = d.allowedCases ?? [];
    if (cases.length > 0) {
      const caseMatch =
        (target.scopeType === 'case' && target.scopeValue && cases.some((c) => norm(c) === norm(target.scopeValue))) ||
        (target.caseNumber && cases.some((c) => norm(c) === norm(target.caseNumber)));
      if (!caseMatch) return false;
    }

    return true;
  });

  if (!validDelegation) {
    return { ok: false, message: 'لا تملك تفويضًا نشطًا من المالك لإدارة هذه الصلاحية ضمن هذا النطاق.' };
  }

  return { ok: true };
}

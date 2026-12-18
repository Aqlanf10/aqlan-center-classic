/**
 * إعادة الضبط — مسح البيانات التجريبية وإبقاء الإعداد (قرار المالك).
 *
 * يُرفض المسح عند وجود ملفات مرضى أو أرقام سابقة لحماية هوية الملفات.
 * عند خلوها يمكن مسح التشغيل التجريبي، ويبقى ما أُعدّ للاستعمال اليومي — المستخدمون
 * والإعدادات والخدمات بأسعارها والأطباء والمختبرات وبنود المصروفات وأصناف المخزون.
 *
 * كل جدولٍ في القاعدة مصنَّف هنا **صراحةً** في إحدى القائمتين؛ واختبارٌ على القاعدة
 * الحقيقية يسقط إن ظهر جدولٌ جديد غير مصنَّف — فلا يُمسح جدولٌ بالخطأ ولا يبقى
 * جدولٌ تجريبي منسيًّا.
 *
 * وسجل التدقيق **لا يُمسح أبدًا**: السجل الذي يمكن محوه يشهد لمن يملك محوه. تُكتب فيه
 * إعادة الضبط نفسها — من نفّذها ومتى وكم مُسح ومعرّف النسخة الاحتياطية قبلها.
 */

import { INVENTORY_PROTECTED_HISTORY_TABLES } from "./inventory-domain/reset-protection";

/** ما يُمسح — مرتّبًا من الأطراف إلى الأصول (للقراءة؛ المسح في أمر TRUNCATE واحد). */
export const RESET_WIPE_TABLES = [
  "lab_dispatch_task_grants",
  "approved_agreement_principals",
  // التشغيل اليومي
  "ai_confirmation_claims",
  "document_prints",
  "message_reads",
  "messages",
  "waiting_list_contact_events",
  "message_deliveries",
  "waiting_list",
  "booking_requests",
  "appointment_status_log",
  "provider_blocks",
  // السريري
  "ceph_diagnoses",
  "ceph_measurements",
  "ceph_landmarks",
  "ceph_analyses",
  // (ENDO-1) علاج العصب: نوبات وسجلات زيارات وقنوات وملاحق — تُمسح مع مرضاها (الملاحق والقنوات أولًا)
  "endo_addenda",
  "endo_canal_records",
  "endo_visits",
  "endo_treatments",
  "ortho_adjustment_photos",
  "ortho_adjustment_locks",
  "ortho_case_workspaces",
  "ortho_ai_usage_logs",
  "ortho_adjustments",
  "ortho_strategy_revisions",
  "ortho_assessment_revisions",
  "ortho_cases",
  "tooth_conditions",
  "radiology_requests",
  "prescriptions",
  // (CASE-MODEL-1) قائمة المشاكل والحالات التخصصية واعتماديات البنود — تُمسح مع مرضاها
  "patient_problems",
  "plan_item_dependencies",
  "patient_referrals",
  "patient_intake_forms",
  // (PAT-2) التاريخ الطبي المنظَّم والعلامات الحيوية — تُمسح مع مرضاها
  "patient_medical_history",
  "patient_vitals",
  // (PAT-3) سجل موافقات التواصل — يُمسح مع مرضاه
  "patient_contact_consents",
  // (PAT-4) العائلات والضامن — تُمسح مع مرضاها (TRUNCATE واحد يحلّ الإشارة المتبادلة مع patients)
  "patient_families",
  // أرشيف النظام القديم (P1-5ج) — للقراءة، يُمسح مع مرضاه
  "legacy_payments",
  "legacy_treatments",
  "patient_diagnoses",
  "patient_documents",
  "treatment_sessions",
  "visit_procedures",
  "planned_visits",
  // المختبر والمخزون
  "lab_daily_piece_audit_items",
  "lab_daily_piece_audits",
  "lab_exceptions",
  "lab_contact_attempts",
  "lab_responsibility_handovers",
  "lab_custody_handoffs",
  "lab_order_tracking",
  "lab_orders",
  "inventory_movements",
  // (HR-2) المهام وأبناؤها — بيانات تشغيلية تُمسح، وملفات الطاقم وسجل تغييراته يبقيان مع المستخدمين
  "hr_task_events",
  "hr_task_comments",
  "hr_task_checklist",
  "hr_task_links",
  "hr_tasks",
  // (HR-3/HR-4/HR-5) الحضور والإجازات والمسير والصرف — سجلات تشغيلية تُمسح
  "hr_payroll_disbursement_parts",
  "hr_payroll_disbursements",
  "hr_payroll_items",
  "hr_payroll_runs",
  "hr_payroll_periods",
  "hr_leave_requests",
  "hr_attendance_punch_events",
  "hr_attendance_corrections",
  "hr_attendance_records",
  // المال
  "journal_manual_lines",
  "journal_manual",
  "expense_payable_allocations",
  "expense_attachments",
  "expenses",
  // (FIA-1) تصحيحات الأرصدة الافتتاحية للجهات والأرصدة المقدَّمة السابقة — مالٌ يُمسح مع الالتزامات
  "payable_adjustments",
  "party_opening_advances",
  "payables",
  "invoice_settlement_reclassification_events",
  "invoice_settlement_reclassifications",
  "payments",
  "invoice_correction_lines",
  "invoice_correction_receipts",
  "invoice_corrections",
  "legacy_treatment_document_revisions",
  "legacy_treatment_documents",
  "debt_repayment_revisions",
  "debt_repayment_arrangements",
  "insurance_payments",
  "insurance_approvals",
  "invoice_items",
  "invoices",
  "plan_installments",
  // (COMM-DETAIL-1) النسبة الخاصة بالحالة — تُمسح مع حالاتها وخططها (TRUNCATE لا يطلق حارس الصفوف)
  "commission_case_overrides",
  // (INV-LEGACY) الاتفاقات التاريخية لعلاجٍ بدأ قبل النظام — تُمسح مع بنودها وحالاتها ومرضاها (TRUNCATE لا يطلق حارسها)
  "legacy_treatment_coverage_snapshots",
  "legacy_treatment_agreements",
  "plan_items",
  "clinical_cases",
  "treatment_plans",
  "cashier_shifts",
  "legacy_balance_arrangements",
  "patient_opening_balance_history",
  "patient_opening_balances",
  // الأصول
  "visits",
  "appointments",
  "patients",
] as const;

/** ما يبقى — الإعداد الذي لا يُعاد تجهيزه، وسجل التدقيق، وسجل الهجرات. */
/** A reset must never erase either committed or terminal-rejected purchase keys. */
export const PURCHASE_RESET_FENCE = "inventory-purchase-reset-v1";
export class ProtectedPurchaseHistoryError extends Error {
  constructor() { super("لا يمكن إعادة الضبط بعد تسجيل نتائج شراء محفوظة. لم يُمسح شيء؛ يجب الاحتفاظ بسجل الشراء ومفاتيح طلباته."); this.name = "ProtectedPurchaseHistoryError"; }
}

/** Agreement amendments (0066) are immutable financial history, like purchase receipts. */
export const AGREEMENT_HISTORY_TABLES = ["agreement_reconciliation_sources", "agreement_reconciliation_rejections", "agreement_reconciliations", "agreement_delta_collection_receipts", "agreement_delta_attempt_rejections", "agreement_delta_amendments"] as const;
export class ProtectedAgreementHistoryError extends Error {
  constructor() { super("لا يمكن إعادة الضبط بعد تسجيل تعديلات اتفاق علاج أو تحصيلات موزّعة عليها. لم يُمسح شيء؛ يجب الاحتفاظ بسجل تعديلات الاتفاق ومفاتيحها."); this.name = "ProtectedAgreementHistoryError"; }
}

/**
 * (0068) A retired collection key is a permanent "never commits" proof. A reset restarts
 * patient, invoice and shift identities while sessions survive, so a delayed original send
 * could land on a reused identity once the proof is gone. A reset therefore refuses before
 * backup or deletion while any proof exists, like purchase and amendment history.
 */
export const COLLECTION_ATTEMPT_HISTORY_TABLES = ["collection_attempt_retirements"] as const;
export class ProtectedCollectionAttemptHistoryError extends Error {
  constructor() { super("لا يمكن إعادة الضبط بعد إثبات إلغاء محاولات تحصيل؛ يجب الاحتفاظ بمفاتيحها حتى لا تُسجَّل محاولة متأخرة بعد إعادة الضبط. لم يُمسح شيء."); this.name = "ProtectedCollectionAttemptHistoryError"; }
}

/** Committed and rejected invoice commands must survive identity reuse. */
export const INVOICE_ACTION_HISTORY_TABLES = ["invoice_archive_events", "invoice_archive_rejections", "invoice_service_additions", "invoice_service_addition_rejections"] as const;
export class ProtectedInvoiceActionHistoryError extends Error {
  constructor() { super("لا يمكن إعادة الضبط بعد تسجيل أرشفة فاتورة أو إضافة خدمة أو رفض محفوظ؛ يجب الاحتفاظ بسجل الطلبات ومفاتيحها. لم يُمسح شيء."); this.name = "ProtectedInvoiceActionHistoryError"; }
}

export class ProtectedPatientNumberHistoryError extends Error {
  constructor() { super("لا يمكن إعادة الضبط مع وجود ملفات مرضى أو أرقام ملفات سابقة؛ يجب الاحتفاظ بالأرقام السابقة لمنع إعادة استخدامها. لم يُمسح شيء."); this.name = "ProtectedPatientNumberHistoryError"; }
}

export const ORTHO_FOLLOWUP_HISTORY_TABLES = ["ortho_followup_coverage_revisions", "ortho_followup_coverage_rejections"] as const;
export class ProtectedOrthoFollowupHistoryError extends Error {
  constructor() { super("لا يمكن إعادة الضبط بعد تسجيل قرارات أو نتائج طلبات تغطية التقويم؛ يجب الاحتفاظ بمفاتيح الطلبات وقرارات التغطية وأدلة الزيارات الموقعة. لم يُمسح شيء."); this.name = "ProtectedOrthoFollowupHistoryError"; }
}

/** Durable lab source identity and terminal outcomes are never erased. */
export const LAB_HISTORY_TABLES = ["lab_prescription_source_memberships", "lab_work_commands", "lab_work_members", "lab_work_intents"] as const;
export class ProtectedLabHistoryError extends Error {
  constructor() { super("لا يمكن إعادة الضبط بعد حفظ هويات أعمال المختبر أو نتائج طلباتها. لم يُمسح شيء؛ يجب الاحتفاظ بالمصادر ومفاتيح إعادة المحاولة."); this.name = "ProtectedLabHistoryError"; }
}

export const RESET_KEEP_TABLES = [
  ...LAB_HISTORY_TABLES,
  "lab_work_intent_schema",
  ...ORTHO_FOLLOWUP_HISTORY_TABLES,
  ...INVOICE_ACTION_HISTORY_TABLES,
  "patient_numbering_policy",
  "patient_number_series",
  "patient_number_writer",
  "staff_owner_bindings",
  "staff_owner_setup_tokens",
  "staff_access_profiles",
  "staff_access_audit",
  "retired_patient_numbers",
  "inventory_purchase_receipts",
  ...INVENTORY_PROTECTED_HISTORY_TABLES,
  // (#390) Kept like purchase receipts: a reset refuses while any row exists, and truncates them only when empty.
  ...AGREEMENT_HISTORY_TABLES,
  ...COLLECTION_ATTEMPT_HISTORY_TABLES,
  "users",
  "user_access_suspensions",
  // (HR-1) ملفات الطاقم وسجل تغييراته: بيانات فريقٍ حقيقية كالمستخدمين — لا بيانات تجريبية
  "hr_staff",
  "hr_identity_import_runs",
  "hr_identity_events",
  "hr_staff_account_links",
  "hr_staff_party_links",
  "hr_onboarding_runs",
  "hr_service_terminations",
  "hr_staff_changes",
  "hr_effective_streams",
  "hr_effective_revisions",
  "hr_temporal_write_receipts",
  "hr_contracts",
  "hr_work_schedules",
  "hr_leave_types",
  "hr_leave_balances",
  "hr_settings",
  "settings",
  "parties",
  "doctor_commission_history",
  "services",
  "service_materials",
  "appointment_services",
  "lab_services",
  "lab_pricing_rules",
  "lab_agreements",
  "expense_categories",
  "inventory_items",
  "inventory_locations",
  "inventory_item_unit_versions",
  "inventory_approval_policies",
  "insurance_companies",
  "ortho_permission_rules",
  "ortho_permission_delegations",
  "ortho_permission_audit_logs",
  "material_rates",
  "material_rate_history",
  "ceph_reference_sets",
  "ceph_reference_values",
  "display_announcements",
  "saved_reports",
  "ai_providers",
  "ai_settings",
  "messaging_channels",
  "login_limits",
  "staff_login_limits",
  "audit_log",
  "schema_migrations",
] as const;

/** ترقيم المستندات وملفات المرضى — يعود إلى ١ مع البداية الجديدة. */
export const RESET_SEQUENCES = [
  "invoice_number_seq",
  "receipt_number_seq",
  "voucher_number_seq",
  "insurance_receipt_number_seq",
] as const;

/** الجداول التي تحمل ملفات على القرص (مفتاح التخزين) — تُحذف ملفاتها بعد نجاح المسح. */
export const RESET_FILE_TABLES = ["patient_documents", "expense_attachments"] as const;

/** عبارة التأكيد — تُكتب حرفيًّا؛ لا زرٌّ يُضغط سهوًا. */
export const RESET_CONFIRM_PHRASE = "امسح البيانات التجريبية";

/** مجموعات العرض في شاشة التأكيد: كم سيُمسح من كل نوع. */
export const RESET_PREVIEW_GROUPS: { label: string; table: (typeof RESET_WIPE_TABLES)[number] }[] = [
  { label: "المرضى", table: "patients" },
  { label: "المواعيد", table: "appointments" },
  { label: "الزيارات", table: "visits" },
  { label: "خطط العلاج", table: "treatment_plans" },
  { label: "حالات التقويم", table: "ortho_cases" },
  { label: "تحاليل السيفالو", table: "ceph_analyses" },
  { label: "الأشعة والمستندات", table: "patient_documents" },
  { label: "الفواتير", table: "invoices" },
  { label: "سندات القبض", table: "payments" },
  { label: "سندات الصرف", table: "expenses" },
  { label: "الورديات", table: "cashier_shifts" },
  { label: "أوامر المختبر", table: "lab_orders" },
  { label: "حركات المخزون", table: "inventory_movements" },
  { label: "الرسائل", table: "messages" },
  { label: "المهام", table: "hr_tasks" },
  { label: "معالجات النظام القديم (أرشيف)", table: "legacy_treatments" },
];

export function isResetPhrase(value: unknown): boolean {
  return typeof value === "string" && value.trim().replace(/\s+/g, " ") === RESET_CONFIRM_PHRASE;
}

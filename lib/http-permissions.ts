import type { Role } from "./roles";

/**
 * (TD-04 / TD-REG-006) مصفوفة صلاحيات HTTP — مصدرٌ واحد لكل مسار API وفعل.
 *
 * لكل `app/api/**\/route.ts` مدخلٌ هنا بكل فعلٍ يصدّره، وإلا:
 *  - يرفض الباب (proxy) الطلب: مسارٌ غير مسجَّل ⇒ 404، وفعلٌ غير مسجَّل ⇒ 405 — فمسارٌ
 *    جديد لا يعمل في النشر حتى يُسجَّل هنا بقرار.
 *  - ويسقط فحص CI الثابت (`__tests__/http-permissions.test.ts`).
 *
 * معنى المدخل:
 *  - قائمة أدوار: الأدوار التي **قد** تجتاز حارس المسار نفسه (بأقصى صلاحيات المستخدم).
 *    الحارس يضيّق بعدها: ملكية المريض، صلاحيات المستخدم الفردية، البيانات نفسها.
 *    **الدور الغائب مرفوضٌ دائمًا** (401/403) — يثبته على التطبيق المبني
 *    `__tests__/security-http/http-permission-matrix.test.ts` لكل مسار وفعل ودور.
 *  - `PUBLIC`: يمرّ بلا جلسة (قائمة `PUBLIC_API` في الباب) — والمسار يحرس نفسه إن لزم.
 *  - `PORTAL`: بوابة المريض — يمرّ من الباب، والمسار يفحص جلسة البوابة الموقّعة.
 *  - `SHARED_MEDIA`: وسائط الرسائل — مفتوحة بالبادئة، والمسار يفحص جلسة الطاقم أو البوابة.
 *  - `WEBHOOK`: يطرقه مزوّد خارجي — مفتوح بالبادئة، وحارسه التوقيع أو مفتاح الاستقبال.
 *  - `INTERNAL`: مهام مجدولة بتوكن Bearer سرّي — يمرّ من باب الجلسة ويفحص السرّ.
 *  - `CANONICAL`: مسار الهوية الموحّدة وحدها — يمرّ من باب الجلسة، والمسار يقبل الجلسة
 *    الموحّدة بإثبات قاعدة البيانات الحالي وقدرته الدقيقة؛ أي جلسة قديمة بأي دور مرفوضة.
 *
 * الرسائل العربية الدقيقة للرفض تبقى في المسارات نفسها (يعتمد عليها المستخدم والاختبارات)؛
 * هذه المصفوفة لا تغيّر سلوك أي مسار — تسجّله وتجعله قابلًا للتحقق.
 *
 * اشتُقّت المصفوفة من التطبيق المبني لا من رأي: كل دور بأقصى صلاحياته طرق كل مسار وفعل.
 */

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
export const HTTP_METHODS: readonly HttpMethod[] = ["GET", "POST", "PUT", "PATCH", "DELETE"];

export type HttpAccessClass = "public" | "portal" | "shared-media" | "webhook" | "internal" | "canonical";
export type HttpAccess = HttpAccessClass | readonly Role[];

const PUBLIC: HttpAccess = "public";
const PORTAL: HttpAccess = "portal";
const SHARED_MEDIA: HttpAccess = "shared-media";
const WEBHOOK: HttpAccess = "webhook";
const INTERNAL: HttpAccess = "internal";
const CANONICAL: HttpAccess = "canonical";

/** المدير وحده. */
const ADMIN: readonly Role[] = ["admin"];
/** التشغيل السريري اليومي: المدير والاستقبال والطبيب. */
const CLINIC: readonly Role[] = ["admin", "reception", "doctor"];
/** التشغيل السريري مع المساعد السريري (التصوير والإدخال المقيّد على الكرسي). */
const CLINIC_WITH_ASSISTANT: readonly Role[] = ["admin", "reception", "doctor", "assistant"];
/** مكتب الاستقبال: المدير والاستقبال. */
const FRONT_DESK: readonly Role[] = ["admin", "reception"];
/** السريري الخالص: المدير (بهوية سريرية) والطبيب. */
const CLINICAL: readonly Role[] = ["admin", "doctor"];

export const HTTP_PERMISSIONS: Readonly<Record<string, Readonly<Partial<Record<HttpMethod, HttpAccess>>>>> = {
  /* الهوية الموحّدة: دليل الطاقم (staff.view) ومحرّر الصلاحيات (staff.permissions.edit). */
  "/api/accounting/trial-balance-check": { GET: ["admin", "accountant"], POST: ADMIN },
  "/api/internal/trial-balance/run": { POST: INTERNAL },
  "/api/staff-access/audit": { GET: ADMIN },
  "/api/staff-access": { GET: ADMIN },
  "/api/staff-access/[id]": { GET: ADMIN, PUT: ADMIN, PATCH: CANONICAL },
  /* محرّر الحسابات (staff.view للقراءة؛ الكتابة بحسب الحقل: staff.profile.edit، staff.accounts.disable، عمليات المالك). */
  "/api/staff-access/[id]/account": { GET: CANONICAL, PATCH: CANONICAL },
  "/api/lab/work-intents/capability": { GET: CLINICAL },
  "/api/visits/[id]/lab-work-command": { GET: CLINICAL },
  "/api/ortho/[id]/followup-coverage": { GET: ADMIN, POST: ADMIN, PUT: ADMIN },
  "/api/settings/patient-numbering": { GET: ADMIN, PATCH: ADMIN },
  "/api/settings/patient-numbering/handoff": { GET: ADMIN, POST: ADMIN },
  "/api/patients/[id]/statement": { GET: ["admin", "reception", "cashier", "accountant"] },
  "/api/hr/identity-preview": { GET: ADMIN, POST: ADMIN },
  "/api/hr/identity-reconcile": { POST: ADMIN },
  "/api/hr/onboarding": { GET: ADMIN, POST: ADMIN },
  "/api/owner/hr-trash": { GET: ADMIN, POST: ADMIN },
  "/api/owner/trash": { GET: ADMIN, POST: ADMIN },
  "/api/owner/self-clinician-binding": { GET: ADMIN, POST: ADMIN },
  "/api/hr/staff": { GET: ADMIN, POST: ADMIN },
  "/api/hr/staff/[id]": { GET: ADMIN, PATCH: ADMIN },
  "/api/hr/staff/[id]/lifecycle": { GET: ADMIN, POST: ADMIN },
  "/api/hr/staff/[id]/history": { GET: ADMIN, POST: ADMIN },
  "/api/hr/staff/[id]/schedule-history": { GET: ADMIN, POST: ADMIN },
  "/api/hr/directory": { GET: FRONT_DESK },
  "/api/hr/contracts": { GET: ADMIN, POST: ADMIN },
  "/api/hr/contracts/[id]": { GET: ADMIN, PATCH: ADMIN, POST: ADMIN },
  "/api/hr/schedules": { GET: FRONT_DESK, POST: ADMIN },
  "/api/hr/schedules/[id]": { GET: FRONT_DESK, PATCH: ADMIN },
  "/api/hr/attendance": { GET: FRONT_DESK, POST: FRONT_DESK },
  "/api/hr/attendance/corrections": { GET: ADMIN, POST: ADMIN },
  "/api/hr/leaves": { GET: CLINIC, POST: CLINIC },
  "/api/hr/leaves/[id]": { GET: CLINIC, PATCH: ADMIN },
  "/api/hr/leaves/balances": { GET: CLINIC, POST: ADMIN },
  "/api/hr/payroll/periods": { GET: ADMIN, POST: ADMIN },
  "/api/hr/payroll/runs": { GET: ADMIN, POST: ADMIN },
  "/api/hr/payroll/disburse": { GET: ADMIN, POST: ADMIN },
  "/api/hr/payroll/history-preview": { GET: ADMIN },
  "/api/hr/settings": { GET: ADMIN, PATCH: ADMIN },
  "/api/hr/settings/history": { GET: ADMIN },
  "/api/hr/reports": { GET: ADMIN },
  "/api/tasks": { GET: CLINIC, POST: CLINIC },
  "/api/tasks/[id]": { GET: CLINIC, PATCH: CLINIC },
  "/api/tasks/[id]/comments": { POST: CLINIC },
  "/api/tasks/[id]/checklist": { POST: CLINIC },
  "/api/tasks/[id]/lab-dispatch": { GET: CLINIC, PATCH: ADMIN },
  "/api/tasks/[id]/links": { POST: CLINIC, DELETE: CLINIC },
  "/api/accounting": { GET: ["admin", "accountant"], POST: ADMIN },
  "/api/ai/aqlan-ortho": { GET: ADMIN, POST: CLINIC },
  "/api/ai/chat": { POST: CLINIC },
  "/api/ai/confirmation": { POST: CLINIC },
  "/api/appointments": { GET: CLINIC, POST: CLINIC },
  "/api/appointments/[id]": { PATCH: CLINIC, DELETE: ADMIN },
  "/api/appointments/mine": { GET: CLINICAL },
  "/api/appointments/availability": { GET: CLINIC },
  "/api/audit": { GET: ADMIN },
  "/api/auth/login": { POST: PUBLIC },
  "/api/auth/logout": { POST: PUBLIC },
  "/api/auth/me": { GET: PUBLIC },
  "/api/auth/password": { POST: ["admin", "reception", "doctor", "assistant", "cashier", "accountant"] },
  "/api/auth/setup": { POST: PUBLIC },
  "/api/backup": { GET: ADMIN },
  "/api/backup/documents": { GET: ADMIN },
  "/api/backup/full": { GET: ADMIN },
  "/api/book": { POST: PUBLIC },
  "/api/booking-requests": { GET: FRONT_DESK },
  "/api/booking-requests/[id]": { PATCH: FRONT_DESK },
  "/api/cases/[id]": { PATCH: CLINIC },
  "/api/ceph-reference-sets": { GET: CLINIC },
  "/api/ceph/[id]": { GET: CLINIC, PATCH: CLINIC, DELETE: CLINIC },
  "/api/ceph/[id]/ai-analyze": { POST: CLINIC },
  "/api/ceph/[id]/complete": { POST: CLINIC },
  "/api/ceph/[id]/duplicate": { POST: CLINIC },
  "/api/ceph/compare": { GET: CLINICAL },
  "/api/ceph/superimpose": { GET: CLINICAL },
  // الاستعلام العام عن الطابور (كشاشة الصالة) مفتوح؛ متابعة تذكرةٍ أو هاتفٍ والحضور الذاتي بجلسة البوابة.
  "/api/checkin": { GET: PUBLIC, POST: PORTAL },
  "/api/display": { GET: PUBLIC },
  "/api/display/notice": { GET: CLINIC, PATCH: CLINIC },
  "/api/documents/[id]": { GET: CLINIC, DELETE: ADMIN },
  "/api/executive": { GET: CLINICAL },
  "/api/executive/operations": { GET: ADMIN },
  "/api/executive/pulse": { GET: ADMIN },
  "/api/expense-attachments/[id]": { GET: ["admin", "reception", "cashier", "accountant"] },
  "/api/expenses": { GET: ["admin", "reception", "doctor", "cashier", "accountant"], POST: ["admin", "reception", "cashier"], DELETE: ADMIN },
  "/api/expenses/[id]/attachments": { GET: ["admin", "reception", "cashier", "accountant"], POST: ["admin", "reception", "cashier"] },
  "/api/expenses/quote": { POST: ["admin", "reception", "cashier"] },
  "/api/export": { GET: ADMIN },
  "/api/families": { GET: FRONT_DESK, POST: FRONT_DESK },
  "/api/families/[id]": { GET: CLINIC, PATCH: FRONT_DESK },
  "/api/families/[id]/guarantor": { PUT: FRONT_DESK },
  "/api/families/[id]/members": { POST: FRONT_DESK },
  "/api/families/[id]/members/[patientId]": { DELETE: FRONT_DESK },
  "/api/finance/commission-overrides": { GET: ADMIN, POST: ADMIN },
  "/api/finance/commissions": { GET: ["admin", "doctor", "accountant"] },
  "/api/finance/debts": { GET: ["admin", "reception", "cashier", "accountant"] },
  "/api/finance/expense-categories": { GET: ["admin", "reception", "doctor", "cashier", "accountant"], POST: ADMIN, PATCH: ADMIN, DELETE: ADMIN },
  "/api/finance/fx": { GET: ["admin", "accountant"], POST: ADMIN },
  "/api/finance/lab-accounting": { GET: ["admin", "accountant"], PATCH: ADMIN },
  "/api/finance/lab-reconciliation": { GET: ["admin", "accountant"], POST: ADMIN },
  "/api/finance/reconciliation": { GET: ["admin", "reception", "accountant"] },
  "/api/finance/report": { GET: ["admin", "doctor", "accountant"] },
  "/api/health": { GET: PUBLIC },
  "/api/internal/backup/run": { POST: INTERNAL },
  "/api/internal/reminders/run": { POST: INTERNAL },
  "/api/inventory": { GET: CLINIC, POST: FRONT_DESK },
  "/api/inventory/[id]": { GET: CLINIC, PATCH: FRONT_DESK },
  "/api/inventory/[id]/movements": { POST: CLINIC },
  "/api/inventory/patient-cost": { GET: CLINIC },
  // Legacy roles below; a canonical session is admitted inside the route by the exact
  // capability of each read/command (M3a, lib/inventory-domain/canonical-procurement-transport.ts).
  "/api/inventory/procurement": { GET: CLINIC, POST: CLINIC },
  "/api/inventory/value": { GET: ADMIN },
  "/api/insurance/companies": { GET: ["admin", "reception", "cashier", "accountant"], POST: ADMIN },
  "/api/insurance/companies/[id]": { PATCH: ADMIN },
  "/api/insurance/approvals": { GET: ["admin", "reception", "cashier", "accountant"], POST: FRONT_DESK },
  "/api/insurance/approvals/[id]/void": { POST: ADMIN },
  "/api/insurance/payments": { GET: ["admin", "accountant"], POST: ADMIN },
  "/api/insurance/receivables": { GET: ["admin", "accountant"] },
  "/api/invoices": { GET: ["admin", "reception", "cashier", "accountant"], POST: FRONT_DESK },
  "/api/invoices/clinical-preview": { POST: FRONT_DESK },
  "/api/invoices/[id]": { GET: ["admin", "reception", "cashier", "accountant"], PATCH: FRONT_DESK },
  "/api/invoices/[id]/correct": { GET: ADMIN, POST: ADMIN },
  "/api/invoices/[id]/add-service": { GET: ADMIN, PUT: ADMIN, POST: ADMIN },
  "/api/invoices/[id]/archive": { GET: ["admin", "reception", "cashier", "accountant"], POST: ADMIN },
  "/api/invoices/archive": { GET: ["admin", "reception", "cashier", "accountant"] },
  "/api/lab": { GET: CLINIC, POST: CLINIC },
  "/api/lab/backlog": { GET: ADMIN },
  "/api/lab/operations": { GET: CLINIC, POST: CLINIC },
  "/api/lab/[id]": { PATCH: CLINIC, DELETE: ADMIN },
  "/api/lab/pricing": { GET: CLINIC, POST: ADMIN },
  "/api/lab/pricing/[id]": { PUT: ADMIN, DELETE: ADMIN },
  "/api/lab/services": { GET: CLINIC, POST: ADMIN },
  "/api/lab/services/[id]": { GET: CLINIC, PATCH: ADMIN, DELETE: ADMIN },
  "/api/laboratories": { GET: CLINIC, POST: ADMIN },
  "/api/laboratories/[id]": { GET: CLINIC, PATCH: ADMIN, DELETE: ADMIN },
  "/api/laboratories/[id]/agreement": { GET: CLINIC, PUT: ADMIN },
  "/api/messages": { GET: CLINIC, POST: CLINIC, PATCH: CLINIC, DELETE: CLINIC },
  "/api/messages/file/[id]": { GET: SHARED_MEDIA },
  "/api/messages/outbound": { GET: FRONT_DESK, POST: FRONT_DESK },
  "/api/messages/voice/[id]": { GET: SHARED_MEDIA },
  "/api/opening-balances": { GET: ["admin", "accountant"], POST: FRONT_DESK, DELETE: ADMIN },
  "/api/opening-balances/access": { GET: CLINIC },
  "/api/ortho": { GET: CLINIC_WITH_ASSISTANT, POST: CLINIC },
  "/api/ortho/[id]": { GET: CLINIC_WITH_ASSISTANT, POST: CLINIC_WITH_ASSISTANT, PATCH: CLINIC },
  "/api/ortho/[id]/adjustments/draft": { POST: CLINIC_WITH_ASSISTANT },
  "/api/ortho/[id]/media": { POST: CLINIC_WITH_ASSISTANT },
  "/api/ortho/[id]/media/derived": { POST: CLINIC_WITH_ASSISTANT },
  "/api/ortho/[id]/workspace": { GET: CLINIC_WITH_ASSISTANT, PUT: CLINIC_WITH_ASSISTANT },
  "/api/ortho/[id]/strategy": { GET: CLINIC, POST: CLINICAL },
  "/api/ortho/[id]/assessment": { GET: CLINIC, POST: CLINICAL },
  "/api/patients/[id]/return-booking-context": { GET: ["admin", "reception", "doctor"] },
  "/api/patients/[id]/responsibility": { GET: ["admin"], PATCH: ["admin"] },
  "/api/ortho/adjustments/[id]/approval": { POST: CLINICAL },
  "/api/ortho/adjustments/[id]/billing-decision": { POST: CLINIC },
  "/api/ortho/adjustments/[id]/photos": { GET: CLINIC_WITH_ASSISTANT, POST: CLINIC_WITH_ASSISTANT, PATCH: CLINIC_WITH_ASSISTANT },
  "/api/ortho/baseline": { POST: CLINICAL },
  "/api/ortho/billing-decisions": { GET: CLINIC },
  "/api/ortho/followups": { GET: CLINIC },
  "/api/parties": { GET: ["admin", "reception", "doctor", "cashier", "accountant"], POST: ADMIN },
  "/api/parties/[id]": { PATCH: ADMIN },
  "/api/party-openings": { GET: ADMIN, POST: ADMIN, PATCH: ADMIN },
  "/api/patients": { GET: ["admin", "reception", "doctor", "cashier", "accountant"], POST: CLINIC },
  "/api/patients/[id]": { GET: ["admin", "reception", "doctor", "assistant"], PATCH: CLINIC, DELETE: ADMIN },
  "/api/patients/[id]/arrival-panel": { GET: ["admin", "reception", "doctor", "cashier"] },
  "/api/patients/[id]/cases": { GET: CLINIC, POST: CLINICAL },
  "/api/patients/[id]/ceph": { GET: CLINIC, POST: CLINIC },
  "/api/patients/[id]/chart": { GET: CLINIC, POST: CLINICAL },
  "/api/patients/[id]/contact": { GET: CLINIC, POST: FRONT_DESK },
  "/api/patients/[id]/debt-repayments": { GET: FRONT_DESK, POST: FRONT_DESK },
  "/api/patients/[id]/debt-repayments/[arrangementId]/collect": { POST: FRONT_DESK },
  "/api/patients/[id]/diagnoses": { GET: CLINIC, POST: CLINIC },
  "/api/patients/[id]/documents": { GET: CLINIC, POST: CLINIC },
  "/api/patients/[id]/endo": { GET: CLINIC, POST: CLINICAL },
  "/api/patients/[id]/endo/[treatmentId]": { PATCH: CLINICAL },
  "/api/patients/[id]/endo/[treatmentId]/crown": { PATCH: CLINICAL },
  "/api/patients/[id]/endo/[treatmentId]/visits": { PUT: CLINICAL },
  "/api/patients/[id]/endo/[treatmentId]/visits/[endoVisitId]/addenda": { POST: CLINICAL },
  "/api/patients/[id]/family": { GET: CLINIC },
  "/api/patients/[id]/intake-history": { GET: CLINIC, POST: CLINIC },
  "/api/patients/[id]/ledger": { GET: ["admin", "reception", "doctor", "cashier", "accountant"] },
  "/api/patients/[id]/legacy": { GET: CLINIC },
  "/api/patients/[id]/legacy-balance-arrangement": { GET: ["admin", "reception", "doctor", "cashier", "accountant"], POST: FRONT_DESK, PATCH: FRONT_DESK },
  "/api/patients/[id]/legacy-onboarding": { GET: CLINIC },
  "/api/patients/[id]/historical-documents": { GET: CLINIC, POST: FRONT_DESK },
  "/api/patients/[id]/historical-documents/preview": { POST: FRONT_DESK },
  "/api/patients/[id]/historical-documents/[documentId]/correct": { POST: ADMIN },
  "/api/patients/[id]/legacy-treatments": { GET: CLINIC, POST: FRONT_DESK },
  "/api/patients/[id]/legacy-treatments/preview": { POST: FRONT_DESK },
  "/api/patients/[id]/legacy-treatments/[agreementId]/void": { GET: ADMIN, POST: ADMIN },
  "/api/patients/[id]/materials": { GET: CLINIC },
  "/api/patients/[id]/medical-history": { GET: CLINIC, POST: CLINIC },
  "/api/patients/[id]/merge": { POST: ADMIN },
  "/api/patients/[id]/number": { GET: ADMIN, PATCH: ADMIN },
  "/api/patients/[id]/photo": { PUT: CLINIC },
  "/api/patients/[id]/plans": { GET: CLINIC },
  "/api/patients/[id]/clinical-context": { GET: CLINIC },
  "/api/patients/[id]/treatment-financial-context": { GET: ["admin", "reception", "cashier", "accountant"] },
  "/api/patients/[id]/prescriptions": { GET: CLINICAL },
  "/api/patients/[id]/problems": { GET: CLINIC, POST: CLINICAL },
  "/api/patients/[id]/radiology": { GET: CLINICAL, POST: CLINICAL },
  "/api/patients/[id]/referrals": { GET: CLINIC, POST: CLINICAL },
  "/api/patients/[id]/timeline": { GET: CLINIC },
  "/api/patients/[id]/vitals": { GET: CLINIC, POST: CLINIC },
  "/api/patients/[id]/workflow": { GET: ["admin", "reception", "doctor", "assistant"] },
  "/api/patients/import": { POST: ADMIN },
  "/api/patients/import/legacy": { POST: ADMIN },
  "/api/payables": { GET: ["admin", "reception", "accountant"], POST: FRONT_DESK },
  "/api/payments": { GET: ["admin", "cashier", "accountant"], POST: ["admin", "reception", "cashier"] },
  "/api/payments/attempts/retire": { POST: ["admin", "reception", "cashier"] },
  "/api/payments/[id]/correct": { POST: ADMIN },
  "/api/ping": { GET: PUBLIC },
  "/api/plan-items/[id]/case": { PUT: CLINIC },
  "/api/plan-items/[id]/dependencies": { POST: CLINIC, DELETE: CLINIC },
  "/api/plan-templates": { GET: CLINIC },
  "/api/planned-visits/[id]/schedule": { POST: CLINIC },
  "/api/planned-visits/[id]/rebook": { POST: CLINIC },
  "/api/plans": { GET: ["admin", "reception", "cashier", "accountant"], POST: CLINIC },
  "/api/plans/[id]": { POST: FRONT_DESK, PATCH: FRONT_DESK },
  "/api/plans/[id]/financial-approval": { POST: FRONT_DESK },
  "/api/plans/[id]/reconcile": { GET: ADMIN, POST: ADMIN, PUT: ADMIN },
  "/api/plans/[id]/agreement-amendment": { GET: ADMIN, POST: ADMIN, PUT: ADMIN },
  "/api/plans/[id]/consent": { POST: FRONT_DESK },
  "/api/plans/[id]/items": { POST: CLINIC, PATCH: CLINIC, DELETE: CLINIC },
  "/api/plans/proposals": { GET: FRONT_DESK, POST: FRONT_DESK },
  "/api/plans/reminders": { POST: CLINIC },
  "/api/portal/appointments": { GET: PORTAL },
  "/api/portal/appointments/confirm": { POST: PORTAL },
  "/api/portal/intake": { GET: PORTAL, POST: PORTAL },
  "/api/portal/login": { POST: PUBLIC },
  "/api/portal/logout": { POST: PUBLIC },
  "/api/portal/me": { GET: PORTAL },
  "/api/portal/messages": { GET: PORTAL, POST: PORTAL, PATCH: PORTAL, DELETE: PORTAL },
  "/api/portal/statement": { GET: PORTAL },
  "/api/prescriptions": { POST: CLINICAL },
  "/api/prescriptions/[id]/void": { POST: CLINICAL },
  "/api/print-log": { POST: ["admin", "reception", "doctor", "cashier", "accountant"] },
  "/api/problems/[id]": { PATCH: CLINIC },
  "/api/provider-blocks": { GET: CLINIC, POST: ADMIN },
  "/api/provider-blocks/[id]": { DELETE: ADMIN },
  "/api/recall": { GET: CLINIC, POST: FRONT_DESK },
  "/api/referrals/[id]": { PATCH: CLINIC },
  "/api/referrals/[id]/transition": { POST: CLINIC },
  "/api/referrals/mine": { GET: CLINICAL },
  "/api/report": { GET: CLINIC },
  "/api/reports": { GET: ["admin", "reception", "accountant"] },
  "/api/reports/daily-clinic": { GET: ADMIN },
  "/api/reports/saved": { GET: ["admin", "reception", "doctor", "accountant"], POST: CLINIC, PATCH: CLINIC, DELETE: CLINIC },
  "/api/service-materials": { GET: CLINIC, POST: FRONT_DESK, DELETE: FRONT_DESK },
  "/api/services": { GET: ["admin", "reception", "doctor", "accountant"], POST: ADMIN },
  "/api/services/[id]": { PATCH: ADMIN },
  "/api/services/prices": { POST: ADMIN },
  "/api/services/provisional": { POST: ADMIN },
  "/api/branding/login-photo": { GET: "public" },
  "/api/settings/login-photo": { GET: ADMIN, POST: ADMIN, PATCH: ADMIN },
  "/api/settings": { GET: CLINIC, POST: CLINIC, PATCH: CLINIC },
  "/api/settings/ai": { GET: ADMIN, PUT: ADMIN },
  "/api/settings/ai/providers": { GET: ADMIN, POST: ADMIN },
  "/api/settings/ai/providers/[id]": { PUT: ADMIN, DELETE: ADMIN },
  "/api/settings/ai/providers/[id]/test": { POST: ADMIN },
  "/api/settings/ai/providers/reorder": { POST: ADMIN },
  "/api/settings/ai/test": { POST: ADMIN },
  "/api/settings/appointment-services": { GET: CLINIC, POST: ADMIN },
  "/api/settings/appointment-services/[id]": { PATCH: ADMIN },
  "/api/settings/backup/device-restore": { GET: ADMIN, POST: ADMIN },
  "/api/settings/backup": { GET: ADMIN },
  "/api/settings/backup/archive/[backupId]": { DELETE: ADMIN },
  "/api/settings/backup/config": { GET: CLINIC, POST: ADMIN },
  "/api/settings/backup/restore": { GET: CLINIC, POST: ADMIN },
  "/api/settings/backup/run": { GET: CLINIC, POST: ADMIN },
  "/api/settings/display/announcements": { GET: CLINIC, POST: ADMIN },
  "/api/settings/display/announcements/[id]": { PATCH: ADMIN, DELETE: ADMIN },
  "/api/settings/display/announcements/reorder": { PATCH: ADMIN },
  "/api/settings/history": { GET: ADMIN },
  "/api/settings/material-rates": { GET: CLINIC, POST: ADMIN },
  "/api/settings/messaging": { GET: ADMIN, PUT: ADMIN },
  "/api/settings/messaging/test": { POST: ADMIN },
  "/api/settings/ortho-privacy": { GET: CLINIC },
  "/api/settings/ortho-privacy/audit-export": { POST: CLINIC },
  "/api/settings/ortho-privacy/delegations": { POST: ADMIN },
  "/api/settings/ortho-privacy/delegations/[id]": { DELETE: ADMIN },
  "/api/settings/ortho-privacy/me": { GET: CLINIC_WITH_ASSISTANT },
  "/api/settings/ortho-privacy/presets": { POST: CLINIC },
  "/api/settings/ortho-privacy/rules": { POST: CLINIC },
  "/api/settings/ortho-privacy/rules/[id]": { DELETE: CLINIC },
  "/api/settings/owner-setup": { GET: ADMIN, POST: ADMIN },
  "/api/settings/production-backup": { POST: ADMIN },
  "/api/settings/readiness": { GET: ADMIN },
  "/api/settings/reset": { GET: ADMIN, POST: ADMIN },
  "/api/shifts": { GET: ["admin", "reception", "doctor", "cashier", "accountant"], POST: ["admin", "reception", "cashier"], PATCH: ["admin", "reception", "cashier"] },
  "/api/users": { GET: ADMIN, POST: ADMIN },
  "/api/users/[id]": { PATCH: ADMIN },
  "/api/users/[id]/suspension": { POST: ADMIN },
  "/api/visits": { GET: ["admin", "reception", "doctor", "assistant"], POST: CLINIC },
  "/api/visits/[id]": { PATCH: CLINIC, DELETE: ADMIN },
  "/api/visits/[id]/billing-preview": { GET: CLINIC },
  "/api/visits/[id]/financial-context": { GET: ["admin", "reception", "doctor", "assistant"] },
  "/api/visits/[id]/clinical": { GET: ["admin", "reception", "doctor", "assistant"], POST: ["admin", "doctor", "assistant"] },
  "/api/visits/[id]/materials": { GET: CLINIC },
  "/api/visits/[id]/next": { POST: CLINIC },
  "/api/visits/[id]/reception-handoff": { POST: FRONT_DESK },
  "/api/visits/[id]/walkout": { GET: CLINIC },
  "/api/visits/readiness": { GET: ["admin", "reception", "doctor", "assistant"] },
  "/api/waiting-list": { GET: CLINIC, POST: CLINIC },
  "/api/waiting-list/[id]": { GET: CLINIC, PATCH: CLINIC },
  "/api/webhooks/sms": { GET: WEBHOOK, POST: WEBHOOK },
  "/api/webhooks/whatsapp": { GET: WEBHOOK, POST: WEBHOOK },
};

/** هل المدخل فئةٌ غير طاقمية (عامة/بوابة/وسائط/خطاف/داخلي)؟ */
export function isAccessClass(access: HttpAccess): access is HttpAccessClass {
  return typeof access === "string";
}

interface CompiledPattern {
  pattern: string;
  segments: string[];
}

const COMPILED: CompiledPattern[] = Object.keys(HTTP_PERMISSIONS).map((pattern) => ({
  pattern,
  segments: pattern.split("/").slice(1),
}));

function isDynamic(segment: string): boolean {
  return segment.startsWith("[") && segment.endsWith("]");
}

/**
 * نمط المسار المسجَّل الذي يخدم هذا العنوان — كما يختاره Next: المقطع الثابت يغلب
 * المقطع المتغيّر في أول موضعٍ يختلفان فيه. لا مطابقة ⇒ null.
 */
export function matchApiRoute(pathname: string): string | null {
  const trimmed = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  const parts = trimmed.split("/").slice(1);
  let best: CompiledPattern | null = null;
  let bestScore: number[] = [];
  for (const candidate of COMPILED) {
    if (candidate.segments.length !== parts.length) continue;
    let matches = true;
    const score: number[] = [];
    for (let index = 0; index < parts.length; index += 1) {
      const segment = candidate.segments[index];
      if (isDynamic(segment)) {
        if (!parts[index]) { matches = false; break; }
        score.push(0);
      } else if (segment === parts[index]) {
        score.push(1);
      } else {
        matches = false;
        break;
      }
    }
    if (!matches) continue;
    if (!best || compareScores(score, bestScore) > 0) {
      best = candidate;
      bestScore = score;
    }
  }
  return best?.pattern ?? null;
}

function compareScores(left: number[], right: number[]): number {
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return 0;
}

export type ApiRouteVerdict =
  | { kind: "unknown-route" }
  | { kind: "method-not-allowed"; pattern: string; allow: string[] }
  | { kind: "registered"; pattern: string; access: HttpAccess | null };

/**
 * حكم الباب على طلب API: مسارٌ غير مسجَّل، أو فعلٌ غير مسجَّل، أو مسجَّل.
 * HEAD يتبع GET، وOPTIONS يمرّ (Next يجيبه بنفسه) — `access` عندها null.
 */
export function apiRouteVerdict(pathname: string, method: string): ApiRouteVerdict {
  const pattern = matchApiRoute(pathname);
  if (!pattern) return { kind: "unknown-route" };
  const entry = HTTP_PERMISSIONS[pattern];
  const verb = method.toUpperCase();
  if (verb === "OPTIONS") return { kind: "registered", pattern, access: null };
  const lookup = (verb === "HEAD" ? "GET" : verb) as HttpMethod;
  const access = entry[lookup];
  if (access === undefined) {
    // ترويسة Allow كاملة: ما يصدّره المسار، وHEAD مع GET (Next يجيبه)، وOPTIONS دائمًا.
    const allow: string[] = HTTP_METHODS.filter((name) => entry[name] !== undefined);
    if (entry.GET !== undefined) allow.splice(allow.indexOf("GET") + 1, 0, "HEAD");
    allow.push("OPTIONS");
    return { kind: "method-not-allowed", pattern, allow };
  }
  return { kind: "registered", pattern, access };
}

/** الأدوار التي يرفضها المسار دائمًا لهذا الفعل — لاختبار المصفوفة على HTTP. */
export function rolesAlwaysDenied(access: HttpAccess, roles: readonly Role[]): Role[] {
  // مسار الهوية الموحّدة يرفض كل جلسة قديمة بأي دور.
  if (access === "canonical") return [...roles];
  if (isAccessClass(access)) return [];
  return roles.filter((role) => !access.includes(role));
}

export const API_ROUTE_UNKNOWN_MESSAGE = "هذا المسار غير موجود.";
export const API_METHOD_NOT_ALLOWED_MESSAGE = "هذه العملية غير مدعومة على هذا المسار.";


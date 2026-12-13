import { parseDoctorPermissions, type DoctorPermissions } from "./doctor-permissions";
import { financeAccessFor } from "./finance-permissions";
import { isRole, type Role } from "./roles";

/**
 * الخريطة الموحّدة لوحدات وصلاحيات الطاقم الفعلية في AQLAN Center Mini.
 *
 * كل مفتاح في هذه القائمة مربوط بحراسة خادم حقيقية (API / Print / Export).
 * لا يُعرض أي مفتاح في واجهة الصلاحيات ما لم ينفّذه الخادم فعليًا.
 */

export type StaffModuleId =
  | "patients"
  | "appointments"
  | "visits"
  | "clinical"
  | "lab"
  | "finance"
  | "reports"
  | "inventory"
  | "hr"
  | "settings";

export type CapabilityActionKind =
  | "view"
  | "create"
  | "edit"
  | "cancel"
  | "print"
  | "export"
  | "manage";

export type StaffAccessScope = "none" | "own" | "all";

export const STAFF_MODULE_CAPABILITIES = Object.freeze([
  // 1. المرضى والملفات
  "patients.view",
  "patients.create",
  "patients.edit",
  "patients.archive",
  "patients.documents.upload",
  "patients.documents.view",
  "patients.documents.delete",
  "patients.export",

  // 2. المواعيد
  "appointments.view",
  "appointments.create",
  "appointments.edit",
  "appointments.cancel",
  "appointments.override_capacity",
  "appointments.export",

  // 3. الزيارات والانتظار
  "visits.view",
  "visits.create",
  "visits.edit",
  "visits.delete",
  "visits.export",

  // 4. العيادة والتقويم والأشعة والوصفات
  "clinical.record.view",
  "clinical.record.edit",
  "clinical.plans.view",
  "clinical.plans.edit",
  "clinical.ortho.view",
  "clinical.ortho.edit",
  "clinical.prescriptions.view",
  "clinical.prescriptions.create",

  // 5. المختبر
  "lab.orders.view",
  "lab.orders.create",
  "lab.orders.edit",
  "lab.orders.cancel",
  "lab.pricing.view",
  "lab.pricing.edit",

  // 6. المالية والفواتير
  "finance.patient_balance.view",
  "finance.invoices.view",
  "finance.invoices.create",
  "finance.invoices.edit",
  "finance.payments.collect",
  "finance.payments.refund",
  "finance.receipts.print_own",
  "finance.receipts.print_all",
  "finance.shifts.operate",
  "finance.expenses.view",
  "finance.expenses.create",
  "finance.clinic_totals.view",
  "finance.commissions.view_own",
  "finance.commissions.view_all",
  "finance.export",

  // 7. التقارير
  "reports.operational.view",
  "reports.financial.view",
  "reports.clinical.view",
  "reports.export",

  // 8. المخزون والمشتريات
  "inventory.view",
  "inventory.manage",
  "inventory.movements",
  "inventory.value.view",

  // 9. الموارد البشرية
  "hr.directory.view",
  "hr.attendance.manage",
  "hr.staff.manage",
  "hr.payroll.manage",

  // 10. الإعدادات والطاقم والتدقيق
  "settings.view",
  "settings.operational.edit",
  "settings.finance.edit",
  "staff.view",
  "staff.accounts.create",
  "staff.profile.edit",
  "staff.accounts.disable",
  "staff.permissions.edit",
  "audit.view",
] as const);

export type StaffModuleCapability = typeof STAFF_MODULE_CAPABILITIES[number];

const CAPABILITY_SET = new Set<string>(STAFF_MODULE_CAPABILITIES);

export function isStaffModuleCapability(value: unknown): value is StaffModuleCapability {
  return typeof value === "string" && CAPABILITY_SET.has(value);
}

export interface StaffCapabilitySpec {
  readonly key: StaffModuleCapability;
  readonly moduleId: StaffModuleId;
  readonly labelAr: string;
  readonly descriptionAr: string;
  readonly actionKind: CapabilityActionKind;
  readonly scopeNoteAr?: string;
  readonly prerequisites?: readonly StaffModuleCapability[];
  readonly sensitive?: boolean;
  readonly uiPages: readonly string[];
  readonly serverEndpoints: readonly string[];
  readonly status: "working";
}

export interface StaffModuleSpec {
  readonly id: StaffModuleId;
  readonly titleAr: string;
  readonly subtitleAr: string;
  readonly supportsPatientScope?: boolean;
  readonly supportsAppointmentScope?: boolean;
}

export interface OwnerReservedSpec {
  readonly key: string;
  readonly titleAr: string;
  readonly descriptionAr: string;
  readonly serverEndpoints: readonly string[];
  readonly status: "owner_only";
}

export const STAFF_MODULES: readonly StaffModuleSpec[] = Object.freeze([
  {
    id: "patients",
    titleAr: "المرضى والملفات",
    subtitleAr: "البيانات الإدارية، رفع المستندات الخارجية، معاينة الصور، والأرشفة",
    supportsPatientScope: true,
  },
  {
    id: "appointments",
    titleAr: "المواعيد",
    subtitleAr: "جدول المواعيد، الحجز والتعديل والإلغاء وتجاوز السعة",
    supportsAppointmentScope: true,
  },
  {
    id: "visits",
    titleAr: "الزيارات والانتظار",
    subtitleAr: "طابور الصالة، تسجيل الوصول، إدارة الكراسي وتسليم الاستقبال",
  },
  {
    id: "clinical",
    titleAr: "العيادة والتقويم والأشعة والوصفات",
    subtitleAr: "السجل السريري، خطط العلاج، التقويم والسيفالومتري، والوصفات الطبية",
  },
  {
    id: "lab",
    titleAr: "المختبر",
    subtitleAr: "أوامر المختبر منفصلة عن تسعير المختبرات ودليل التكاليف",
  },
  {
    id: "finance",
    titleAr: "المالية والفواتير",
    subtitleAr: "فصل رصيد المريض عن إجماليات العيادة، والفوترة عن التحصيل، وسندات الموظف عن غيره",
  },
  {
    id: "reports",
    titleAr: "التقارير",
    subtitleAr: "التقارير التشغيلية والمالية والسريرية والطباعة والتصدير",
  },
  {
    id: "inventory",
    titleAr: "المخزون والمشتريات",
    subtitleAr: "الأصناف، الاستهلاك والمشتريات، والقيمة المالية للمخزون",
  },
  {
    id: "hr",
    titleAr: "الموارد البشرية",
    subtitleAr: "دليل الطاقم، الحضور والإجازات، العقود، ومسيرات الرواتب",
  },
  {
    id: "settings",
    titleAr: "الإعدادات والطاقم والتدقيق",
    subtitleAr: "الإعدادات التشغيلية والمالية، إدارة حسابات الطاقم، وسجل التدقيق",
  },
]);

export const STAFF_CAPABILITY_SPECS: readonly StaffCapabilitySpec[] = Object.freeze([
  // ── 1. المرضى والملفات ─────────────────────────────────────────────────
  {
    key: "patients.view",
    moduleId: "patients",
    labelAr: "عرض ملفات المرضى والبحث الإداري",
    descriptionAr: "البحث في المرضى وعرض البيانات الإدارية الأساسية وبطاقة المريض حسب نطاق الملفات.",
    actionKind: "view",
    scopeNoteAr: "يتبع نطاق الملفات (ملفاته / كل الملفات المصرّح بها)",
    uiPages: ["/patients", "/patients/[id]", "/print/patient-card/[id]"],
    serverEndpoints: ["GET /api/patients", "GET /api/patients/[id]", "/print/patient-card/[id]"],
    status: "working",
  },
  {
    key: "patients.create",
    moduleId: "patients",
    labelAr: "إضافة مريض جديد",
    descriptionAr: "فتح ملف مريض جديد بالبيانات الإدارية.",
    actionKind: "create",
    uiPages: ["/patients"],
    serverEndpoints: ["POST /api/patients"],
    status: "working",
  },
  {
    key: "patients.edit",
    moduleId: "patients",
    labelAr: "تعديل البيانات الإدارية للمريض",
    descriptionAr: "تعديل الاسم والهاتف والعنوان والبيانات الإدارية دون المساس بالصور أو السجل السريري.",
    actionKind: "edit",
    prerequisites: ["patients.view"],
    uiPages: ["/patients/[id]"],
    serverEndpoints: ["PATCH /api/patients/[id]"],
    status: "working",
  },
  {
    key: "patients.archive",
    moduleId: "patients",
    labelAr: "أرشفة أو حذف أو دمج ملف مريض",
    descriptionAr: "عملية حساسة لأرشفة ملف مريض أو دمج ملفين مكررين.",
    actionKind: "cancel",
    prerequisites: ["patients.view"],
    sensitive: true,
    uiPages: ["/patients/[id]"],
    serverEndpoints: ["DELETE /api/patients/[id]", "POST /api/patients/[id]/merge"],
    status: "working",
  },
  {
    key: "patients.documents.upload",
    moduleId: "patients",
    labelAr: "رفع مستندات وأشعة خارجية للملف",
    descriptionAr: "رفع ملفات وأشعة خارجية لملف المريض دون منح صلاحية معاينتها أو فتح الصور السريرية.",
    actionKind: "create",
    scopeNoteAr: "رفع فقط — منفصل عن المعاينة",
    uiPages: ["/patients/[id]"],
    serverEndpoints: ["POST /api/patients/[id]/documents"],
    status: "working",
  },
  {
    key: "patients.documents.view",
    moduleId: "patients",
    labelAr: "معاينة وتنزيل صور ومستندات المريض",
    descriptionAr: "فتح ومعاينة صور الأشعة والمستندات السريرية المخزّنة في ملف المريض.",
    actionKind: "view",
    scopeNoteAr: "معاينة الصور والمستندات — منفصلة عن الرفع والبيانات الإدارية",
    sensitive: true,
    uiPages: ["/patients/[id]"],
    serverEndpoints: ["GET /api/patients/[id]/documents", "GET /api/documents/[id]"],
    status: "working",
  },
  {
    key: "patients.documents.delete",
    moduleId: "patients",
    labelAr: "إخفاء أو أرشفة مستندات المريض",
    descriptionAr: "إخفاء مستند أو صورة مرفوعة مع توثيق السبب.",
    actionKind: "cancel",
    prerequisites: ["patients.documents.view"],
    sensitive: true,
    uiPages: ["/patients/[id]"],
    serverEndpoints: ["DELETE /api/documents/[id]"],
    status: "working",
  },
  {
    key: "patients.export",
    moduleId: "patients",
    labelAr: "تصدير قائمة المرضى (CSV)",
    descriptionAr: "تصدير بيانات المرضى الإدارية إلى ملف جدول بيانات.",
    actionKind: "export",
    prerequisites: ["patients.view"],
    sensitive: true,
    uiPages: ["/settings/export"],
    serverEndpoints: ["GET /api/export?table=patients"],
    status: "working",
  },

  // ── 2. المواعيد ────────────────────────────────────────────────────────
  {
    key: "appointments.view",
    moduleId: "appointments",
    labelAr: "عرض جدول المواعيد والتوفر",
    descriptionAr: "استعراض المواعيد اليومية والأسبوعية وتوفر الأطباء حسب نطاق المواعيد.",
    actionKind: "view",
    scopeNoteAr: "يتبع نطاق المواعيد (مواعيده / كل المواعيد المصرّح بها)",
    uiPages: ["/appointments", "/"],
    serverEndpoints: ["GET /api/appointments", "GET /api/appointments/availability", "GET /api/appointments/mine"],
    status: "working",
  },
  {
    key: "appointments.create",
    moduleId: "appointments",
    labelAr: "حجز موعد جديد",
    descriptionAr: "تسجيل موعد جديد لمريض أو جدولة زيارة مخططة.",
    actionKind: "create",
    uiPages: ["/appointments", "/patients/[id]"],
    serverEndpoints: ["POST /api/appointments", "POST /api/planned-visits/[id]/schedule"],
    status: "working",
  },
  {
    key: "appointments.edit",
    moduleId: "appointments",
    labelAr: "تعديل حالة أو توقيت الموعد",
    descriptionAr: "تأكيد الموعد أو إعادة جدولته أو تعديل ملاحظاته.",
    actionKind: "edit",
    prerequisites: ["appointments.view"],
    uiPages: ["/appointments"],
    serverEndpoints: ["PATCH /api/appointments/[id]", "POST /api/planned-visits/[id]/rebook"],
    status: "working",
  },
  {
    key: "appointments.cancel",
    moduleId: "appointments",
    labelAr: "إلغاء وحذف الموعد",
    descriptionAr: "إلغاء موعد قائم أو حذفه نهائيًا من الجدول.",
    actionKind: "cancel",
    prerequisites: ["appointments.view"],
    uiPages: ["/appointments"],
    serverEndpoints: ["DELETE /api/appointments/[id]"],
    status: "working",
  },
  {
    key: "appointments.override_capacity",
    moduleId: "appointments",
    labelAr: "تجاوز سعة المواعيد عند الامتلاء",
    descriptionAr: "السماح بالحجز فوق السعة القصوى لليوم مع توثيق سبب التجاوز.",
    actionKind: "manage",
    prerequisites: ["appointments.create"],
    sensitive: true,
    uiPages: ["/appointments"],
    serverEndpoints: ["POST /api/appointments"],
    status: "working",
  },
  {
    key: "appointments.export",
    moduleId: "appointments",
    labelAr: "تصدير جدول المواعيد (CSV)",
    descriptionAr: "تصدير سجل المواعيد لفترة محددة.",
    actionKind: "export",
    prerequisites: ["appointments.view"],
    uiPages: ["/settings/export"],
    serverEndpoints: ["GET /api/export?table=appointments"],
    status: "working",
  },

  // ── 3. الزيارات والانتظار ───────────────────────────────────────────────
  {
    key: "visits.view",
    moduleId: "visits",
    labelAr: "عرض طابور الانتظار والزيارات",
    descriptionAr: "متابعة قائمة الانتظار والزيارات الجارية وجاهزية الكراسي.",
    actionKind: "view",
    uiPages: ["/", "/waiting-list"],
    serverEndpoints: ["GET /api/visits", "GET /api/visits/readiness", "GET /api/waiting-list"],
    status: "working",
  },
  {
    key: "visits.create",
    moduleId: "visits",
    labelAr: "تسجيل وصول مريض وفتح زيارة",
    descriptionAr: "إدخال مريض إلى طابور الصالة أو قائمة الانتظار.",
    actionKind: "create",
    uiPages: ["/", "/waiting-list"],
    serverEndpoints: ["POST /api/visits", "POST /api/waiting-list"],
    status: "working",
  },
  {
    key: "visits.edit",
    moduleId: "visits",
    labelAr: "تحديث حالة الزيارة والكرسي وتسليم الاستقبال",
    descriptionAr: "النداء على المريض ونقله للكرسي وإنهاء خطوات الاستقبال.",
    actionKind: "edit",
    prerequisites: ["visits.view"],
    uiPages: ["/"],
    serverEndpoints: ["PATCH /api/visits/[id]", "POST /api/visits/[id]/next", "POST /api/visits/[id]/reception-handoff"],
    status: "working",
  },
  {
    key: "visits.delete",
    moduleId: "visits",
    labelAr: "حذف أو إلغاء زيارة",
    descriptionAr: "حذف سجل زيارة خاطئة أو ملغاة من اليوم.",
    actionKind: "cancel",
    prerequisites: ["visits.view"],
    sensitive: true,
    uiPages: ["/"],
    serverEndpoints: ["DELETE /api/visits/[id]"],
    status: "working",
  },
  {
    key: "visits.export",
    moduleId: "visits",
    labelAr: "تصدير سجل الزيارات (CSV)",
    descriptionAr: "تصدير بيانات الزيارات وأوقات الانتظار.",
    actionKind: "export",
    prerequisites: ["visits.view"],
    uiPages: ["/settings/export"],
    serverEndpoints: ["GET /api/export?table=visits"],
    status: "working",
  },

  // ── 4. العيادة والتقويم والأشعة والوصفات ────────────────────────────────
  {
    key: "clinical.record.view",
    moduleId: "clinical",
    labelAr: "عرض السجل السريري والتشخيص والمخطط السني",
    descriptionAr: "الاطلاع على التشخيص والتاريخ الطبي والمخطط السني وملف الحالة السريرية (منفصل عن البيانات الإدارية).",
    actionKind: "view",
    scopeNoteAr: "السجل السريري فقط — منفصل عن البيانات الإدارية",
    uiPages: ["/patients/[id]", "/print/dossier/[id]"],
    serverEndpoints: ["GET /api/patients/[id]/clinical-context", "GET /api/patients/[id]/chart", "GET /api/patients/[id]/diagnoses", "GET /api/visits/[id]/clinical"],
    status: "working",
  },
  {
    key: "clinical.record.edit",
    moduleId: "clinical",
    labelAr: "توثيق الزيارة السريرية وتوقيعها",
    descriptionAr: "توثيق الإجراءات السريرية والتشخيص وعلاج الجذور وتوقيع الزيارة.",
    actionKind: "edit",
    prerequisites: ["clinical.record.view"],
    uiPages: ["/patients/[id]", "/"],
    serverEndpoints: ["POST /api/visits/[id]/clinical", "POST /api/patients/[id]/chart", "POST /api/patients/[id]/diagnoses", "POST /api/patients/[id]/endo"],
    status: "working",
  },
  {
    key: "clinical.plans.view",
    moduleId: "clinical",
    labelAr: "عرض خطط العلاج وطباعتها",
    descriptionAr: "استعراض خطط العلاج المعتمدة وبنودها وطباعة الخطة للمريض.",
    actionKind: "view",
    uiPages: ["/patients/[id]", "/print/plan/[id]"],
    serverEndpoints: ["GET /api/plans", "GET /api/patients/[id]/plans", "/print/plan/[id]"],
    status: "working",
  },
  {
    key: "clinical.plans.edit",
    moduleId: "clinical",
    labelAr: "إنشاء وتعديل خطط العلاج وبنودها",
    descriptionAr: "إضافة خطة علاج وتعديل بنودها واعتماد خطط العلاج.",
    actionKind: "edit",
    prerequisites: ["clinical.plans.view"],
    uiPages: ["/patients/[id]"],
    serverEndpoints: ["POST /api/plans", "POST /api/plans/[id]/items", "PATCH /api/plans/[id]/items", "DELETE /api/plans/[id]/items"],
    status: "working",
  },
  {
    key: "clinical.ortho.view",
    moduleId: "clinical",
    labelAr: "عرض حالات التقويم والأشعة السيفالومترية",
    descriptionAr: "الوصول إلى ملفات التقويم وصور الشدّات وتحليلات السيفالومتري وطباعتها.",
    actionKind: "view",
    sensitive: true,
    uiPages: ["/ortho", "/ceph", "/print/ceph/[id]"],
    serverEndpoints: ["GET /api/ortho", "GET /api/ortho/[id]", "GET /api/patients/[id]/ceph", "GET /api/ceph/[id]", "/print/ceph/[id]"],
    status: "working",
  },
  {
    key: "clinical.ortho.edit",
    moduleId: "clinical",
    labelAr: "تعديل حالات التقويم والشدّات وصور التقويم",
    descriptionAr: "تحديث مساحة عمل التقويم وتوثيق الشدّات ورفع صور التقويم.",
    actionKind: "edit",
    prerequisites: ["clinical.ortho.view"],
    uiPages: ["/ortho", "/ceph"],
    serverEndpoints: ["POST /api/ortho", "PUT /api/ortho/[id]/workspace", "POST /api/ortho/[id]/media", "POST /api/patients/[id]/ceph"],
    status: "working",
  },
  {
    key: "clinical.prescriptions.view",
    moduleId: "clinical",
    labelAr: "عرض وطباعة الوصفات الطبية",
    descriptionAr: "استعراض الوصفات الطبية المحفوظة للمريض وطباعتها.",
    actionKind: "print",
    uiPages: ["/patients/[id]", "/print/prescription/[id]"],
    serverEndpoints: ["GET /api/patients/[id]/prescriptions", "/print/prescription/[id]"],
    status: "working",
  },
  {
    key: "clinical.prescriptions.create",
    moduleId: "clinical",
    labelAr: "إصدار وإلغاء الوصفات الطبية",
    descriptionAr: "تحرير وصفة طبية جديدة للمريض أو إلغاء وصفة صادرة.",
    actionKind: "create",
    prerequisites: ["clinical.prescriptions.view"],
    uiPages: ["/patients/[id]"],
    serverEndpoints: ["POST /api/prescriptions", "POST /api/prescriptions/[id]/void"],
    status: "working",
  },

  // ── 5. المختبر ─────────────────────────────────────────────────────────
  {
    key: "lab.orders.view",
    moduleId: "lab",
    labelAr: "عرض أوامر المختبر وطباعتها",
    descriptionAr: "متابعة طلبات المختبر وحالاتها وطباعة أمر المختبر دون كشف تسعير التكلفة.",
    actionKind: "view",
    uiPages: ["/lab", "/print/lab/[id]"],
    serverEndpoints: ["GET /api/lab", "/print/lab/[id]"],
    status: "working",
  },
  {
    key: "lab.orders.create",
    moduleId: "lab",
    labelAr: "إنشاء أمر مختبر جديد",
    descriptionAr: "إرسال طلب عمل جديد إلى المختبر مع تفاصيل اللون والأسنان.",
    actionKind: "create",
    prerequisites: ["lab.orders.view"],
    uiPages: ["/lab"],
    serverEndpoints: ["POST /api/lab"],
    status: "working",
  },
  {
    key: "lab.orders.edit",
    moduleId: "lab",
    labelAr: "تحديث حالة أمر المختبر",
    descriptionAr: "تحديث مراحل التنفيذ والتسليم والاستلام لأمر المختبر.",
    actionKind: "edit",
    prerequisites: ["lab.orders.view"],
    uiPages: ["/lab"],
    serverEndpoints: ["PATCH /api/lab/[id]"],
    status: "working",
  },
  {
    key: "lab.orders.cancel",
    moduleId: "lab",
    labelAr: "إلغاء وحذف أمر مختبر",
    descriptionAr: "حذف أو إلغاء أمر مختبر مسجل.",
    actionKind: "cancel",
    prerequisites: ["lab.orders.view"],
    sensitive: true,
    uiPages: ["/lab"],
    serverEndpoints: ["DELETE /api/lab/[id]"],
    status: "working",
  },
  {
    key: "lab.pricing.view",
    moduleId: "lab",
    labelAr: "عرض أسعار وتسعير المختبرات",
    descriptionAr: "الاطلاع على جدول تكاليف وأسعار خدمات المختبرات — منفصل تمامًا عن التقارير المالية.",
    actionKind: "view",
    scopeNoteAr: "تسعير المختبر منفصل عن التقارير المالية",
    sensitive: true,
    uiPages: ["/settings/lab-pricing"],
    serverEndpoints: ["GET /api/lab/pricing"],
    status: "working",
  },
  {
    key: "lab.pricing.edit",
    moduleId: "lab",
    labelAr: "تعديل تسعير ودليل المختبرات",
    descriptionAr: "إضافة وتعديل قواعد تسعير المختبرات ودليل المختبرات والخدمات.",
    actionKind: "edit",
    prerequisites: ["lab.pricing.view"],
    sensitive: true,
    uiPages: ["/settings/lab-pricing", "/settings/laboratories", "/settings/lab-services"],
    serverEndpoints: ["POST /api/lab/pricing", "PUT /api/lab/pricing/[id]", "DELETE /api/lab/pricing/[id]"],
    status: "working",
  },

  // ── 6. المالية والفواتير ───────────────────────────────────────────────
  {
    key: "finance.patient_balance.view",
    moduleId: "finance",
    labelAr: "عرض رصيد المريض وكشف حسابه الفردي",
    descriptionAr: "عرض رصيد مريض محدد وكشف حسابه وطباعته دون كشف إجماليات العيادة أو التقارير المالية.",
    actionKind: "view",
    scopeNoteAr: "رصيد مريض واحد فقط — منفصل عن إجماليات العيادة",
    uiPages: ["/patients/[id]", "/print/statement/[id]", "/print/family-statement/[id]"],
    serverEndpoints: [
      "GET /api/patients/[id]/ledger",
      "GET /api/patients/[id]/treatment-financial-context",
      "/print/statement/[id]",
      "/print/family-statement/[id]",
    ],
    status: "working",
  },
  {
    key: "finance.invoices.view",
    moduleId: "finance",
    labelAr: "عرض الفواتير وطباعتها",
    descriptionAr: "استعراض فواتير المريض وطباعة الفاتورة للعميل.",
    actionKind: "view",
    uiPages: ["/finance", "/patients/[id]", "/print/invoice/[id]"],
    serverEndpoints: ["GET /api/invoices", "GET /api/invoices/[id]", "/print/invoice/[id]"],
    status: "working",
  },
  {
    key: "finance.invoices.create",
    moduleId: "finance",
    labelAr: "إصدار فاتورة جديدة",
    descriptionAr: "إصدار فاتورة خدمات أو إجراءات للمريض — منفصل تمامًا عن التحصيل وعن التقارير.",
    actionKind: "create",
    scopeNoteAr: "إصدار فواتير فقط — لا يمنح تحصيلًا ولا تقارير ولا صورًا",
    prerequisites: ["finance.invoices.view"],
    uiPages: ["/finance", "/patients/[id]"],
    serverEndpoints: ["POST /api/invoices", "POST /api/invoices/clinical-preview"],
    status: "working",
  },
  {
    key: "finance.invoices.edit",
    moduleId: "finance",
    labelAr: "تعديل أو إلغاء أو تصحيح الفاتورة",
    descriptionAr: "تحديث حالة الفاتورة أو إلغاؤها أو إصدار تصحيح رسمي لها.",
    actionKind: "cancel",
    prerequisites: ["finance.invoices.view"],
    sensitive: true,
    uiPages: ["/finance"],
    serverEndpoints: ["PATCH /api/invoices/[id]", "POST /api/invoices/[id]/correct"],
    status: "working",
  },
  {
    key: "finance.payments.collect",
    moduleId: "finance",
    labelAr: "تحصيل دفعة وإصدار سند قبض",
    descriptionAr: "قبض دفعة من المريض أو على فاتورة — منفصل تمامًا عن إصدار الفاتورة.",
    actionKind: "create",
    scopeNoteAr: "تحصيل فقط — منفصل عن إصدار الفاتورة",
    uiPages: ["/finance", "/patients/[id]"],
    serverEndpoints: ["POST /api/payments", "POST /api/payments/attempts/retire"],
    status: "working",
  },
  {
    key: "finance.payments.refund",
    moduleId: "finance",
    labelAr: "رد دفعة أو تصحيح سند قبض",
    descriptionAr: "إصدار سند رد مبلغ أو تصحيح سند قبض سابق مع توثيق السبب.",
    actionKind: "cancel",
    prerequisites: ["finance.payments.collect"],
    sensitive: true,
    uiPages: ["/finance"],
    serverEndpoints: ["POST /api/payments (kind=refund)", "POST /api/payments/[id]/correct"],
    status: "working",
  },
  {
    key: "finance.receipts.print_own",
    moduleId: "finance",
    labelAr: "طباعة سندات القبض التي أصدرها الموظف نفسه",
    descriptionAr: "فتح وطباعة سندات القبض التي سجّلها الموظف بحسابه فقط.",
    actionKind: "print",
    scopeNoteAr: "سنداته فقط",
    uiPages: ["/print/receipt/[id]"],
    serverEndpoints: ["GET /print/receipt/[id] (own)"],
    status: "working",
  },
  {
    key: "finance.receipts.print_all",
    moduleId: "finance",
    labelAr: "طباعة سندات قبض بقية الموظفين",
    descriptionAr: "فتح وطباعة أي سند قبض في العيادة حتى لو أصدره موظف آخر.",
    actionKind: "print",
    scopeNoteAr: "كل السندات المصرّح بها",
    prerequisites: ["finance.receipts.print_own"],
    sensitive: true,
    uiPages: ["/print/receipt/[id]"],
    serverEndpoints: ["GET /print/receipt/[id] (all)"],
    status: "working",
  },
  {
    key: "finance.shifts.operate",
    moduleId: "finance",
    labelAr: "فتح وإقفال وردية الصندوق",
    descriptionAr: "تشغيل وردية الصندوق اليومية وإغلاقها وطباعة ملخص الوردية.",
    actionKind: "manage",
    uiPages: ["/finance", "/print/shift/[id]"],
    serverEndpoints: ["GET /api/shifts", "POST /api/shifts", "PATCH /api/shifts", "/print/shift/[id]"],
    status: "working",
  },
  {
    key: "finance.expenses.view",
    moduleId: "finance",
    labelAr: "عرض سندات الصرف والمصروفات",
    descriptionAr: "استعراض قائمة المصروفات اليومية ومعاينة وطباعة سند الصرف.",
    actionKind: "view",
    sensitive: true,
    uiPages: ["/finance", "/print/voucher/[id]"],
    serverEndpoints: ["GET /api/expenses", "GET /api/expense-attachments/[id]", "/print/voucher/[id]"],
    status: "working",
  },
  {
    key: "finance.expenses.create",
    moduleId: "finance",
    labelAr: "تسجيل سند صرف مصروف",
    descriptionAr: "تسجيل مصروف تشغيلي جديد وإرفاق الفاتورة.",
    actionKind: "create",
    uiPages: ["/finance"],
    serverEndpoints: ["POST /api/expenses", "POST /api/expenses/quote", "POST /api/expenses/[id]/attachments"],
    status: "working",
  },
  {
    key: "finance.clinic_totals.view",
    moduleId: "finance",
    labelAr: "عرض إجماليات العيادة واليومية والمطابقة وذمم التأمين",
    descriptionAr: "الاطلاع على إجماليات الإيرادات اليومية ودفتر اليومية وميزان المراجعة والمطابقة وذمم شركات التأمين.",
    actionKind: "view",
    scopeNoteAr: "إجماليات العيادة الكاملة — منفصلة عن رصيد المريض",
    sensitive: true,
    uiPages: ["/finance/accounting", "/finance/reconciliation", "/finance/reports", "/finance/insurance"],
    serverEndpoints: [
      "GET /api/payments",
      "GET /api/accounting",
      "GET /api/finance/report",
      "GET /api/finance/reconciliation",
      "GET /api/insurance/receivables",
    ],
    status: "working",
  },
  {
    key: "finance.commissions.view_own",
    moduleId: "finance",
    labelAr: "عرض عمولات الطبيب الشخصية",
    descriptionAr: "عرض مستحقات الطبيب نفسه فقط عند ارتباط الحساب بجهة طبيب.",
    actionKind: "view",
    scopeNoteAr: "مستحقاته فقط",
    uiPages: ["/finance/commissions"],
    serverEndpoints: ["GET /api/finance/commissions (own)"],
    status: "working",
  },
  {
    key: "finance.commissions.view_all",
    moduleId: "finance",
    labelAr: "عرض عمولات جميع الأطباء وكشوفها",
    descriptionAr: "عرض وطباعة كشوف مستحقات جميع أطباء العيادة.",
    actionKind: "view",
    scopeNoteAr: "كل الأطباء",
    sensitive: true,
    uiPages: ["/finance/commissions", "/print/commission-statement/[id]"],
    serverEndpoints: ["GET /api/finance/commissions (all)", "/print/commission-statement/[id]"],
    status: "working",
  },
  {
    key: "finance.export",
    moduleId: "finance",
    labelAr: "تصدير البيانات المالية والمحاسبية (CSV)",
    descriptionAr: "تصدير الفواتير والمدفوعات والمصروفات واليومية المحاسبية.",
    actionKind: "export",
    sensitive: true,
    uiPages: ["/settings/export"],
    serverEndpoints: ["GET /api/export?table=invoices|payments|expenses|journal"],
    status: "working",
  },

  // ── 7. التقارير ────────────────────────────────────────────────────────
  {
    key: "reports.operational.view",
    moduleId: "reports",
    labelAr: "عرض وطباعة التقارير التشغيلية",
    descriptionAr: "تقارير الزيارات والمواعيد والكراسي والمتابعة والمخزون دون أرقام دخل العيادة.",
    actionKind: "view",
    scopeNoteAr: "تشغيلية بدون إجماليات دخل",
    uiPages: ["/reports", "/print/report"],
    serverEndpoints: ["GET /api/reports (operational)", "/print/report (operational)"],
    status: "working",
  },
  {
    key: "reports.financial.view",
    moduleId: "reports",
    labelAr: "عرض وطباعة التقارير المالية وتقارير الدخل",
    descriptionAr: "تقارير الإيراد اليومي والشهري والسنوي والتحصيلات والديون والأرباح — منفصلة عن أسعار المختبر.",
    actionKind: "view",
    scopeNoteAr: "تقارير دخل المركز — منفصلة عن تسعير المختبر",
    sensitive: true,
    uiPages: ["/reports", "/finance/reports", "/print/report"],
    serverEndpoints: ["GET /api/reports (financial)", "GET /api/reports/daily-clinic", "/print/report (financial)"],
    status: "working",
  },
  {
    key: "reports.clinical.view",
    moduleId: "reports",
    labelAr: "عرض التقارير السريرية والمختبرية",
    descriptionAr: "تقارير الخطط العلاجية والذكاء السريري وحالات المختبر.",
    actionKind: "view",
    sensitive: true,
    uiPages: ["/reports", "/print/report"],
    serverEndpoints: ["GET /api/reports (clinical)", "/print/report (clinical)"],
    status: "working",
  },
  {
    key: "reports.export",
    moduleId: "reports",
    labelAr: "تصدير التقارير والجداول الشاملة",
    descriptionAr: "تنزيل ملفات التصدير المجمّعة للتقارير والجداول.",
    actionKind: "export",
    sensitive: true,
    uiPages: ["/settings/export", "/reports"],
    serverEndpoints: ["GET /api/export"],
    status: "working",
  },

  // ── 8. المخزون والمشتريات ──────────────────────────────────────────────
  {
    key: "inventory.view",
    moduleId: "inventory",
    labelAr: "عرض أصناف المخزون والتنبيهات",
    descriptionAr: "الاطلاع على رصيد المواد السنية وتنبيهات الحد الأدنى.",
    actionKind: "view",
    uiPages: ["/inventory"],
    serverEndpoints: ["GET /api/inventory", "GET /api/inventory/[id]"],
    status: "working",
  },
  {
    key: "inventory.manage",
    moduleId: "inventory",
    labelAr: "إضافة وتعديل أصناف المخزون",
    descriptionAr: "تعريف بنود مخزون جديدة وتعديل حدود الطلب والبيانات.",
    actionKind: "manage",
    prerequisites: ["inventory.view"],
    uiPages: ["/inventory"],
    serverEndpoints: ["POST /api/inventory", "PATCH /api/inventory/[id]"],
    status: "working",
  },
  {
    key: "inventory.movements",
    moduleId: "inventory",
    labelAr: "تسجيل الصرف والاستهلاك والمشتريات",
    descriptionAr: "تسجيل حركات صرف المواد وطلبات التوريد والمشتريات.",
    actionKind: "create",
    prerequisites: ["inventory.view"],
    uiPages: ["/inventory"],
    serverEndpoints: ["POST /api/inventory/[id]/movements", "GET/POST /api/inventory/procurement"],
    status: "working",
  },
  {
    key: "inventory.value.view",
    moduleId: "inventory",
    labelAr: "عرض القيمة المالية وتكلفة المخزون",
    descriptionAr: "الاطلاع على التكلفة المالية للأصناف وقيمة المخزون الإجمالية.",
    actionKind: "view",
    sensitive: true,
    uiPages: ["/inventory"],
    serverEndpoints: ["GET /api/inventory/value"],
    status: "working",
  },

  // ── 9. الموارد البشرية ─────────────────────────────────────────────────
  {
    key: "hr.directory.view",
    moduleId: "hr",
    labelAr: "عرض دليل الطاقم وجداول الدوام",
    descriptionAr: "الاطلاع على دليل الموظفين ومناوبات العمل دون بيانات الرواتب.",
    actionKind: "view",
    uiPages: ["/hr"],
    serverEndpoints: ["GET /api/hr/directory", "GET /api/hr/schedules"],
    status: "working",
  },
  {
    key: "hr.attendance.manage",
    moduleId: "hr",
    labelAr: "إدارة الحضور والانصراف والإجازات",
    descriptionAr: "تسجيل حضور وانصراف الطاقم وطلبات الإجازات.",
    actionKind: "edit",
    uiPages: ["/hr"],
    serverEndpoints: ["GET/POST /api/hr/attendance", "GET/POST /api/hr/leaves"],
    status: "working",
  },
  {
    key: "hr.staff.manage",
    moduleId: "hr",
    labelAr: "إدارة ملفات الموظفين والعقود وطباعتها",
    descriptionAr: "عرض وإنشاء وتعديل ملفات الموارد البشرية والعقود وشروط الأجر.",
    actionKind: "manage",
    sensitive: true,
    uiPages: ["/hr", "/print/hr/staff"],
    serverEndpoints: ["GET/POST /api/hr/staff", "GET/PATCH /api/hr/staff/[id]", "/print/hr/staff"],
    status: "working",
  },
  {
    key: "hr.payroll.manage",
    moduleId: "hr",
    labelAr: "إدارة مسيرات الرواتب وصرفها",
    descriptionAr: "فتح فترات الرواتب واحتساب المسيرات واعتماد الصرف.",
    actionKind: "manage",
    sensitive: true,
    uiPages: ["/hr"],
    serverEndpoints: ["GET/POST /api/hr/payroll/periods", "GET/POST /api/hr/payroll/runs", "GET/POST /api/hr/payroll/disburse"],
    status: "working",
  },

  // ── 10. الإعدادات والطاقم والتدقيق ─────────────────────────────────────
  {
    key: "settings.view",
    moduleId: "settings",
    labelAr: "عرض إعدادات العيادة",
    descriptionAr: "الاطلاع على إعدادات المركز دون صلاحية تعديلها.",
    actionKind: "view",
    uiPages: ["/settings"],
    serverEndpoints: ["GET /api/settings"],
    status: "working",
  },
  {
    key: "settings.operational.edit",
    moduleId: "settings",
    labelAr: "تعديل الإعدادات التشغيلية والعامة",
    descriptionAr: "تعديل بيانات المركز وساعات العمل والجدولة وشاشة الصالة دون الإعدادات المالية أو الأمنية.",
    actionKind: "edit",
    prerequisites: ["settings.view"],
    uiPages: ["/settings"],
    serverEndpoints: ["PATCH /api/settings (operational categories)"],
    status: "working",
  },
  {
    key: "settings.finance.edit",
    moduleId: "settings",
    labelAr: "تعديل الإعدادات المالية والأسعار والتأمين",
    descriptionAr: "تعديل السياسات المالية وأسعار الخدمات وإعدادات شركات التأمين والربط المحاسبي.",
    actionKind: "edit",
    prerequisites: ["settings.view"],
    sensitive: true,
    uiPages: ["/settings", "/finance/insurance/settings", "/settings/finance-expenses"],
    serverEndpoints: ["PATCH /api/settings (finance)", "POST /api/services/prices", "POST/PATCH /api/insurance/companies"],
    status: "working",
  },
  {
    key: "staff.view",
    moduleId: "settings",
    labelAr: "عرض حسابات الطاقم وصلاحياتهم",
    descriptionAr: "استعراض قائمة الموظفين وحالة الحسابات والصلاحيات الحالية.",
    actionKind: "view",
    uiPages: ["/settings/users"],
    serverEndpoints: ["GET /api/users", "GET /api/staff-access", "GET /api/staff-access/[id]"],
    status: "working",
  },
  {
    key: "staff.accounts.create",
    moduleId: "settings",
    labelAr: "إنشاء حسابات طاقم جديدة",
    descriptionAr: "إضافة حساب موظف جديد بدور بداية مناسب (دون إنشاء مدير إلا بواسطة المالك).",
    actionKind: "create",
    prerequisites: ["staff.view"],
    sensitive: true,
    uiPages: ["/settings/users"],
    serverEndpoints: ["POST /api/users"],
    status: "working",
  },
  {
    key: "staff.profile.edit",
    moduleId: "settings",
    labelAr: "تعديل بيانات حسابات الطاقم الأساسية",
    descriptionAr: "تعديل الاسم الظاهر والفرع والتخصص لحسابات غير المالك.",
    actionKind: "edit",
    prerequisites: ["staff.view"],
    uiPages: ["/settings/users"],
    serverEndpoints: ["PATCH /api/users/[id]"],
    status: "working",
  },
  {
    key: "staff.accounts.disable",
    moduleId: "settings",
    labelAr: "تفعيل أو إيقاف حسابات الطاقم",
    descriptionAr: "تعطيل أو إعادة تفعيل حسابات الموظفين (باستثناء حساب المالك المحمي).",
    actionKind: "cancel",
    prerequisites: ["staff.view"],
    sensitive: true,
    uiPages: ["/settings/users"],
    serverEndpoints: ["PATCH /api/users/[id]"],
    status: "working",
  },
  {
    key: "staff.permissions.edit",
    moduleId: "settings",
    labelAr: "تعديل صلاحيات الطاقم ضمن سقف المفوّض",
    descriptionAr: "منح أو سحب صلاحيات الموظفين ضمن ما يملكه المفوّض فقط، دون تعديل نفسه أو المالك أو منح التفويض لغيره.",
    actionKind: "manage",
    prerequisites: ["staff.view"],
    sensitive: true,
    uiPages: ["/settings/users"],
    serverEndpoints: ["PUT /api/staff-access/[id]"],
    status: "working",
  },
  {
    key: "audit.view",
    moduleId: "settings",
    labelAr: "عرض سجل التدقيق والرقابة",
    descriptionAr: "الاطلاع على سجل العمليات وسجل تغييرات صلاحيات الطاقم.",
    actionKind: "view",
    sensitive: true,
    uiPages: ["/settings/audit", "/settings/users"],
    serverEndpoints: ["GET /api/audit", "GET /api/staff-access/audit"],
    status: "working",
  },
]);

/**
 * عمليات محجوزة للمالك الموثّق حصرًا — لا يمكن تفويضها أو منحها عبر اللوحة لأي مدير آخر.
 */
export const OWNER_RESERVED_OPERATIONS: readonly OwnerReservedSpec[] = Object.freeze([
  {
    key: "owner.account.protect",
    titleAr: "حماية هوية وحساب المالك الموثّق",
    descriptionAr: "لا يمكن لأي مدير تعطيل حساب المالك أو تغيير دوره أو كلمة مروره أو تعديل صلاحياته.",
    serverEndpoints: ["PATCH /api/users/[id]", "PUT /api/staff-access/[id]"],
    status: "owner_only",
  },
  {
    key: "owner.admin.role_and_credentials",
    titleAr: "ترقية حساب لمدير أو تعديل دور/كلمة مرور مدير",
    descriptionAr: "إنشاء مدير جديد أو تغيير الدور الوظيفي لمدير أو إعادة تعيين كلمة مروره محصور بالمالك الموثّق.",
    serverEndpoints: ["POST /api/users", "PATCH /api/users/[id]"],
    status: "owner_only",
  },
  {
    key: "owner.delegation.grant",
    titleAr: "منح صلاحية «تعديل صلاحيات الطاقم» لمفوّض",
    descriptionAr: "المفوّض لا يمكنه إنشاء مفوّض آخر أو توسيع صلاحياته فوق ما مُنح له.",
    serverEndpoints: ["PUT /api/staff-access/[id]"],
    status: "owner_only",
  },
  {
    key: "owner.security_and_reset",
    titleAr: "النسخ الاحتياطي الكامل وإعادة الضبط وإعدادات الأمان والربط",
    descriptionAr: "مسح البيانات التجريبية والنسخ الكامل ومفاتيح الربط والذكاء الاصطناعي تبقى محمية للمالك.",
    serverEndpoints: ["POST /api/settings/reset", "GET /api/backup/full", "PUT /api/settings/ai", "PUT /api/settings/messaging"],
    status: "owner_only",
  },
]);

export const CAPABILITY_SPEC_MAP: Readonly<Record<StaffModuleCapability, StaffCapabilitySpec>> = Object.freeze(
  Object.fromEntries(STAFF_CAPABILITY_SPECS.map((spec) => [spec.key, spec])) as Record<StaffModuleCapability, StaffCapabilitySpec>,
);

export const ACTION_KIND_LABEL_AR: Readonly<Record<CapabilityActionKind, string>> = Object.freeze({
  view: "عرض",
  create: "إنشاء",
  edit: "تعديل",
  cancel: "إلغاء / أرشفة",
  print: "طباعة",
  export: "تصدير",
  manage: "إدارة",
});

export const SCOPE_LABEL_AR: Readonly<Record<StaffAccessScope, string>> = Object.freeze({
  none: "بلا وصول",
  own: "ملفاته فقط",
  all: "كل الملفات المصرّح بها",
});

export const APPOINTMENT_SCOPE_LABEL_AR: Readonly<Record<StaffAccessScope, string>> = Object.freeze({
  none: "بلا وصول",
  own: "مواعيده فقط",
  all: "كل المواعيد المصرّح بها",
});

export type CapabilityMap = Record<StaffModuleCapability, boolean>;
export type CapabilityOverrideMap = Partial<Record<StaffModuleCapability, boolean>>;

export function emptyCapabilityMap(): CapabilityMap {
  const map = {} as CapabilityMap;
  for (const key of STAFF_MODULE_CAPABILITIES) map[key] = false;
  return map;
}

/**
 * خط الأساس الموروث من الدور والـ JSON القديم لكل موظف — يحفظ الوصول الفعلي الحالي بدقة 100%
 * عند الانتقال، فلا يوسّع ولا يسحب أي صلاحية تلقائيًا.
 */
export function computeRoleBaseline(
  role: string,
  legacyPermissions?: Partial<DoctorPermissions> | null,
): {
  readonly capabilities: CapabilityMap;
  readonly patientScope: StaffAccessScope;
  readonly appointmentScope: StaffAccessScope;
} {
  const caps = emptyCapabilityMap();
  if (!isRole(role)) {
    return { capabilities: caps, patientScope: "none", appointmentScope: "none" };
  }

  const p = parseDoctorPermissions(legacyPermissions ?? null, role);
  const f = financeAccessFor(role, p.financeAccess);

  const enable = (cond: boolean, ...keys: StaffModuleCapability[]) => {
    if (!cond) return;
    for (const key of keys) caps[key] = true;
  };

  if (role === "admin") {
    for (const key of STAFF_MODULE_CAPABILITIES) caps[key] = true;
    return { capabilities: caps, patientScope: "all", appointmentScope: "all" };
  }

  if (role === "reception") {
    enable(true,
      "patients.view", "patients.create", "patients.edit", "patients.documents.upload",
      "appointments.view", "appointments.create", "appointments.edit",
      "visits.view", "visits.create", "visits.edit",
      "clinical.plans.view", "clinical.plans.edit",
      "lab.orders.view", "lab.orders.create", "lab.orders.edit",
      "finance.patient_balance.view",
      "finance.invoices.view", "finance.invoices.create",
      "finance.payments.collect",
      "finance.receipts.print_own", "finance.receipts.print_all",
      "finance.shifts.operate",
      "reports.operational.view",
      "inventory.view", "inventory.manage", "inventory.movements",
      "hr.directory.view", "hr.attendance.manage",
      "settings.view",
    );
    enable(Boolean(p.canOverrideCapacity), "appointments.override_capacity");
    return { capabilities: caps, patientScope: "all", appointmentScope: "all" };
  }

  if (role === "doctor") {
    enable(true,
      "patients.view",
      "appointments.view", "appointments.create", "appointments.edit",
      "visits.view", "visits.create", "visits.edit",
      "clinical.record.view", "clinical.record.edit",
      "clinical.ortho.view", "clinical.ortho.edit",
      "clinical.prescriptions.view", "clinical.prescriptions.create",
      "lab.orders.view", "lab.orders.create", "lab.orders.edit",
      "lab.pricing.view",
      "inventory.view", "inventory.movements",
      "settings.view",
    );
    enable(Boolean(p.canAddPatient), "patients.create");
    enable(Boolean(p.canEditPatient), "patients.edit");
    enable(Boolean(p.canViewPlans), "clinical.plans.view");
    enable(Boolean(p.canEditPlans), "clinical.plans.edit");
    enable(Boolean(p.canViewXrays), "patients.documents.view");
    enable(Boolean(p.canUploadXrays), "patients.documents.upload");
    enable(Boolean(p.canOverrideCapacity), "appointments.override_capacity");
    enable(Boolean(p.canViewPatientPayments), "finance.patient_balance.view");
    enable(Boolean(p.canViewExpenses), "finance.expenses.view");
    enable(Boolean(p.canViewOwnCommissions), "finance.commissions.view_own");
    enable(
      Boolean(p.canViewOwnCommissions && (p.canViewClinicRevenue || p.canViewClinicFinance || p.canViewOtherDoctorsAccounts)),
      "finance.commissions.view_all",
    );

    return {
      capabilities: caps,
      patientScope: p.canViewAllPatients ? "all" : "own",
      appointmentScope: p.canViewAllAppointments ? "all" : "own",
    };
  }

  if (role === "cashier") {
    enable(true,
      "finance.invoices.view",
      "finance.expenses.view",
      "finance.receipts.print_own",
      "finance.receipts.print_all",
    );
    enable(f.viewPatientLedger, "finance.patient_balance.view");
    enable(f.collectPayments, "finance.payments.collect");
    enable(f.operateShift, "finance.shifts.operate");
    enable(f.createExpenses, "finance.expenses.create");
    return { capabilities: caps, patientScope: "none", appointmentScope: "none" };
  }

  if (role === "accountant") {
    enable(true,
      "finance.invoices.view",
      "finance.expenses.view",
      "finance.clinic_totals.view",
      "finance.receipts.print_own",
      "finance.receipts.print_all",
    );
    enable(f.viewPatientLedger, "finance.patient_balance.view");
    enable(f.viewReports, "reports.financial.view");
    enable(f.viewCommissions, "finance.commissions.view_all");
    return { capabilities: caps, patientScope: "none", appointmentScope: "none" };
  }

  if (role === "assistant") {
    enable(true,
      "patients.view",
      "visits.view",
      "clinical.record.view",
      "clinical.record.edit",
      "clinical.ortho.view",
      "clinical.ortho.edit",
    );
    return { capabilities: caps, patientScope: "own", appointmentScope: "none" };
  }

  return { capabilities: caps, patientScope: "none", appointmentScope: "none" };
}

/** يدمج خط الأساس مع التعديلات الفردية الصريحة. */
export function applyCapabilityOverrides(
  baseline: CapabilityMap,
  overrides: CapabilityOverrideMap,
  isOwner: boolean,
): CapabilityMap {
  const effective = { ...baseline };
  if (isOwner) {
    for (const key of STAFF_MODULE_CAPABILITIES) effective[key] = true;
    return effective;
  }
  for (const key of STAFF_MODULE_CAPABILITIES) {
    const ov = overrides[key];
    if (typeof ov === "boolean") effective[key] = ov;
  }
  return effective;
}

export interface MissingPrerequisiteIssue {
  readonly capability: StaffModuleCapability;
  readonly capabilityLabelAr: string;
  readonly missing: readonly {
    readonly key: StaffModuleCapability;
    readonly labelAr: string;
  }[];
}

/**
 * يفحص الاعتماديات الصريحة — لا يمنح أي صلاحية لازمة في الخفاء أبدًا.
 * يُستعمل في الواجهة قبل الحفظ وفي الخادم قبل الكتابة.
 */
export function findMissingPrerequisites(
  effective: Readonly<CapabilityMap>,
): MissingPrerequisiteIssue[] {
  const issues: MissingPrerequisiteIssue[] = [];
  for (const spec of STAFF_CAPABILITY_SPECS) {
    if (!effective[spec.key] || !spec.prerequisites?.length) continue;
    const missing = spec.prerequisites
      .filter((req) => !effective[req])
      .map((req) => ({
        key: req,
        labelAr: CAPABILITY_SPEC_MAP[req].labelAr,
      }));
    if (missing.length > 0) {
      issues.push({
        capability: spec.key,
        capabilityLabelAr: spec.labelAr,
        missing,
      });
    }
  }
  return issues;
}

/**
 * يستخرج قائمة التعديلات الصافية (ما يُمنح إضافيًا وما يُسحب) مقارنة بالحالة الحالية.
 */
export function diffEffectiveCapabilities(
  before: Readonly<CapabilityMap>,
  after: Readonly<CapabilityMap>,
): {
  readonly added: StaffModuleCapability[];
  readonly removed: StaffModuleCapability[];
} {
  const added: StaffModuleCapability[] = [];
  const removed: StaffModuleCapability[] = [];
  for (const key of STAFF_MODULE_CAPABILITIES) {
    if (!before[key] && after[key]) added.push(key);
    else if (before[key] && !after[key]) removed.push(key);
  }
  return { added, removed };
}

/**
 * يحوّل الحالة المطلوبة إلى خريطة overrides مختصرة (فقط ما يختلف عن خط الأساس للدور).
 */
export function computeMinimalOverrides(
  baseline: Readonly<CapabilityMap>,
  desired: Readonly<CapabilityMap>,
): CapabilityOverrideMap {
  const overrides: CapabilityOverrideMap = {};
  for (const key of STAFF_MODULE_CAPABILITIES) {
    if (desired[key] !== baseline[key]) {
      overrides[key] = desired[key];
    }
  }
  return overrides;
}

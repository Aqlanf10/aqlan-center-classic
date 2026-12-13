export const OWNER_TRASH_MODULES = [
  { key: "hr", labelAr: "الموارد البشرية والطاقم" },
  { key: "finance", labelAr: "المالية والفواتير والسندات" },
  { key: "patients", labelAr: "المرضى ومرفقاتهم" },
  { key: "appointments_visits", labelAr: "المواعيد والزيارات والسريريات" },
  { key: "lab", labelAr: "المختبر والجهات" },
  { key: "inventory", labelAr: "المخزون والمشتريات" },
  { key: "settings", labelAr: "الإعدادات والمستخدمون والتدقيق" },
] as const;

export type OwnerTrashModuleKey = (typeof OWNER_TRASH_MODULES)[number]["key"];

export const OWNER_TRASH_ELIGIBLE_KINDS = [
  "hr_staff",
  "hr_contract",
  "patient",
  "appointment",
  "visit",
  "lab_order",
] as const;

export type OwnerSoftTrashableKind = (typeof OWNER_TRASH_ELIGIBLE_KINDS)[number];

export type OwnerPolicyActionType =
  | "trash"
  | "archive_or_terminate"
  | "void_or_correct"
  | "reverse_counter_entry"
  | "void_counter_voucher"
  | "archive_deactivate"
  | "cancel_status"
  | "merge_duplicate"
  | "protected_immutable";

export type OwnerRecordEntityKind =
  | "hr_staff"
  | "hr_contract"
  | "hr_work_schedule"
  | "hr_leave_request"
  | "hr_payroll_run"
  | "hr_task"
  | "invoice"
  | "payment"
  | "expense"
  | "supplier_invoice"
  | "opening_balance"
  | "journal_manual"
  | "patient"
  | "patient_document"
  | "patient_family"
  | "appointment"
  | "visit"
  | "waiting_list"
  | "booking_request"
  | "ortho_case"
  | "ceph_analysis"
  | "lab_order"
  | "lab_work_intent"
  | "lab_service"
  | "party"
  | "inventory_item"
  | "purchase_request"
  | "purchase_order"
  | "goods_receipt"
  | "inventory_movement"
  | "service"
  | "appointment_service"
  | "expense_category"
  | "insurance_company"
  | "insurance_approval"
  | "ai_provider"
  | "display_announcement"
  | "user"
  | "audit_log";

export interface OwnerRecordPolicySpec {
  readonly entityKind: OwnerRecordEntityKind;
  readonly moduleKey: OwnerTrashModuleKey;
  readonly entityLabelAr: string;
  readonly supportsSoftTrashWhenClean: boolean;
  readonly defaultActionLabelAr: string;
  readonly policySummaryAr: string;
}

export const OWNER_RECORD_POLICY_CATALOG: Readonly<Record<OwnerRecordEntityKind, OwnerRecordPolicySpec>> = {
  hr_staff: {
    entityKind: "hr_staff",
    moduleKey: "hr",
    entityLabelAr: "ملف موظف / طبيب / عامل",
    supportsSoftTrashWhenClean: true,
    defaultActionLabelAr: "نقل إلى سلة المحذوفات أو إنهاء الخدمة",
    policySummaryAr:
      "الملف غير المرتبط بحساب أو عقد معتمد أو رواتب أو حضور أو حركات مالية/سريرية يُنقل إلى السلة 30 يومًا؛ وما له أثر يُنهى خدمته أو يُؤرشف.",
  },
  hr_contract: {
    entityKind: "hr_contract",
    moduleKey: "hr",
    entityLabelAr: "عقد أو ملحق عقد",
    supportsSoftTrashWhenClean: true,
    defaultActionLabelAr: "نقل المسودة إلى السلة أو إنهاء العقد",
    policySummaryAr:
      "مسودة العقد أو الملحق غير المعتمد تُنقل إلى السلة 30 يومًا؛ والعقد المعتمد أو الساري أو التاريخي يُنهى أو يُؤرشف.",
  },
  hr_work_schedule: {
    entityKind: "hr_work_schedule",
    moduleKey: "hr",
    entityLabelAr: "جدول دوام ووردية",
    supportsSoftTrashWhenClean: false,
    defaultActionLabelAr: "إيقاف / أرشفة الجدول",
    policySummaryAr: "جداول الدوام المرتبطة بسجلات حضور لا تُنقل للسلة بل تُوقف لتبقى مراجع الحضور سليمة.",
  },
  hr_leave_request: {
    entityKind: "hr_leave_request",
    moduleKey: "hr",
    entityLabelAr: "طلب إجازة",
    supportsSoftTrashWhenClean: false,
    defaultActionLabelAr: "إلغاء طلب الإجازة",
    policySummaryAr: "طلبات الإجازة تستخدم مسار الإلغاء أو الرفض الرسمي للحفاظ على أرصدة الإجازات والحضور.",
  },
  hr_payroll_run: {
    entityKind: "hr_payroll_run",
    moduleKey: "hr",
    entityLabelAr: "مسير وصرف رواتب",
    supportsSoftTrashWhenClean: false,
    defaultActionLabelAr: "عكس الصرف من المسير (محمي)",
    policySummaryAr: "مسيرات وصرفيات الرواتب قيود مالية لا تُحذف؛ عند الخطأ يُستخدم مسار عكس الصرف من الموارد البشرية.",
  },
  hr_task: {
    entityKind: "hr_task",
    moduleKey: "hr",
    entityLabelAr: "مهمة داخلية",
    supportsSoftTrashWhenClean: false,
    defaultActionLabelAr: "إلغاء المهمة",
    policySummaryAr: "المهام تتحول إلى ملغاة عبر مسار المهام مع بقاء سجل الأحداث.",
  },
  invoice: {
    entityKind: "invoice",
    moduleKey: "finance",
    entityLabelAr: "فاتورة مريض",
    supportsSoftTrashWhenClean: false,
    defaultActionLabelAr: "إبطال / تصحيح / أرشفة الفاتورة",
    policySummaryAr:
      "فواتير المرضى مرحّلة في دفتر الحساب منذ إنشائها ولا توجد مرحلة مسودة غير مرحّلة لها؛ يُستخدم الإبطال أو التصحيح أو الأرشفة مع حفظ رقم الفاتورة.",
  },
  payment: {
    entityKind: "payment",
    moduleKey: "finance",
    entityLabelAr: "سند قبض / رد",
    supportsSoftTrashWhenClean: false,
    defaultActionLabelAr: "إبطال / تصحيح بقيد عكسي",
    policySummaryAr:
      "سندات القبض محمية بقفل منع الحذف في القاعدة (Append-Only)؛ لا تُمحى بل تُبطل أو تُصحح بسند رد عكسي مرتبط بالأصل داخل وردية مفتوحة.",
  },
  expense: {
    entityKind: "expense",
    moduleKey: "finance",
    entityLabelAr: "سند صرف",
    supportsSoftTrashWhenClean: false,
    defaultActionLabelAr: "إبطال سند الصرف بقيد عكسي",
    policySummaryAr:
      "سندات الصرف محمية بقفل منع الحذف وتخضع لقواعد مستقلة عن القبض (حالة الوردية، سداد الالتزامات، ومنع إبطال صرفيات الرواتب من الصندوق).",
  },
  supplier_invoice: {
    entityKind: "supplier_invoice",
    moduleKey: "finance",
    entityLabelAr: "فاتورة مورّد",
    supportsSoftTrashWhenClean: false,
    defaultActionLabelAr: "إلغاء مالي أو مراجعة المورد",
    policySummaryAr:
      "فواتير المورّدين مقفلة بسلاسل الاستلام والتوريد؛ غير المسددة والمرحّلة تُلغى ماليًا بقيد عكسي مع حفظ الأثر المخزني.",
  },
  opening_balance: {
    entityKind: "opening_balance",
    moduleKey: "finance",
    entityLabelAr: "رصيد افتتاحي / سلفة جهة",
    supportsSoftTrashWhenClean: false,
    defaultActionLabelAr: "تعديل / إبطال بقيد موثق",
    policySummaryAr: "الأرصدة الافتتاحية والسلف تخضع للتعديل أو الإبطال التاريخي الموثّق ولا تدخل سلة المحذوفات.",
  },
  journal_manual: {
    entityKind: "journal_manual",
    moduleKey: "finance",
    entityLabelAr: "قيد يومية يدوي",
    supportsSoftTrashWhenClean: false,
    defaultActionLabelAr: "سجل محاسبي غير قابل للحذف",
    policySummaryAr: "القيود المحاسبية غير قابلة للحذف أو التعديل الصامت؛ التصحيح يكون بقيد عكسي.",
  },
  patient: {
    entityKind: "patient",
    moduleKey: "patients",
    entityLabelAr: "ملف مريض",
    supportsSoftTrashWhenClean: true,
    defaultActionLabelAr: "نقل إلى السلة أو حماية التاريخ",
    policySummaryAr:
      "الملف الخالي تمامًا من أي تاريخ سريري أو مالي أو مرفقات يمكن نقله للسلة 30 يومًا دون إعادة استخدام رقمه؛ وذو التاريخ السريري/المالي محمي.",
  },
  patient_document: {
    entityKind: "patient_document",
    moduleKey: "patients",
    entityLabelAr: "مرفق / مستند مريض",
    supportsSoftTrashWhenClean: false,
    defaultActionLabelAr: "أرشفة / إخفاء المرفق",
    policySummaryAr:
      "المستندات السريرية والصور لا تُمحى ماديًا؛ غير المقفل بتوقيع جلسة تقويم يُؤرشف ويُخفى مع بقاء ملفه الأصلي في التخزين.",
  },
  patient_family: {
    entityKind: "patient_family",
    moduleKey: "patients",
    entityLabelAr: "ملف عائلة",
    supportsSoftTrashWhenClean: false,
    defaultActionLabelAr: "فك ربط الأعضاء",
    policySummaryAr: "سجل العائلة يُحتفظ به ويمكن فك ربط الأعضاء منه دون محو التاريخ المالي.",
  },
  appointment: {
    entityKind: "appointment",
    moduleKey: "appointments_visits",
    entityLabelAr: "موعد عيادة",
    supportsSoftTrashWhenClean: true,
    defaultActionLabelAr: "نقل إلى السلة أو إلغاء الموعد",
    policySummaryAr:
      "الموعد المحجوز قبل تسجيل الوصول وبلا زيارة يُنقل إلى السلة 30 يومًا (مع التحقق من توفر الموعد عند الاستعادة)؛ والواصل يُلغى أو يُوثّق.",
  },
  visit: {
    entityKind: "visit",
    moduleKey: "appointments_visits",
    entityLabelAr: "زيارة / انتظار",
    supportsSoftTrashWhenClean: true,
    defaultActionLabelAr: "نقل الزيارة الفارغة إلى السلة",
    policySummaryAr:
      "زيارة الانتظار غير الموقّعة والخالية من الإجراءات والفواتير وأوامر المختبر تُنقل إلى السلة 30 يومًا؛ والزيارات السريرية/المفوترة محمية.",
  },
  waiting_list: {
    entityKind: "waiting_list",
    moduleKey: "appointments_visits",
    entityLabelAr: "قيد قائمة الانتظار",
    supportsSoftTrashWhenClean: false,
    defaultActionLabelAr: "إلغاء القيد من القائمة",
    policySummaryAr: "قيود قائمة الانتظار تُلغى بسبب موثّق بدل النقل إلى السلة.",
  },
  booking_request: {
    entityKind: "booking_request",
    moduleKey: "appointments_visits",
    entityLabelAr: "طلب حجز إلكتروني",
    supportsSoftTrashWhenClean: false,
    defaultActionLabelAr: "رفض / إغلاق الطلب",
    policySummaryAr: "طلبات الحجز تُرفض أو تُؤكد عبر بوابة المواعيد.",
  },
  ortho_case: {
    entityKind: "ortho_case",
    moduleKey: "appointments_visits",
    entityLabelAr: "حالة تقويم الأسنان",
    supportsSoftTrashWhenClean: false,
    defaultActionLabelAr: "سجل سريري محمي (إنهاء/إيقاف فقط)",
    policySummaryAr: "حالات التقويم وإجراءاتها وصورها سجلات سريرية تاريخية محمية ولا تُنقل للسلة.",
  },
  ceph_analysis: {
    entityKind: "ceph_analysis",
    moduleKey: "appointments_visits",
    entityLabelAr: "تحليل سيفالومترك",
    supportsSoftTrashWhenClean: false,
    defaultActionLabelAr: "استبعاد المسودة فقط",
    policySummaryAr: "التحليلات المكتملة محمية، والمسودات تُستبعد عبر وسم discarded.",
  },
  lab_order: {
    entityKind: "lab_order",
    moduleKey: "lab",
    entityLabelAr: "أمر مختبر",
    supportsSoftTrashWhenClean: true,
    defaultActionLabelAr: "نقل غير المرسل للسلة أو إلغاء الأمر",
    policySummaryAr:
      "أمر المختبر بحالة needed قبل الإرسال وبلا نية مرتبطة أو التزام مالي يُنقل إلى السلة 30 يومًا؛ وما أُرسل أو ارتبط بمالية يُلغى سريريًا.",
  },
  lab_work_intent: {
    entityKind: "lab_work_intent",
    moduleKey: "lab",
    entityLabelAr: "نية عمل مختبر موحّدة",
    supportsSoftTrashWhenClean: false,
    defaultActionLabelAr: "سجل تشغيلي محمي",
    policySummaryAr: "نوايا عمل المختبر مقفلة بمُشغّلات قاعدة البيانات وتُلغى سريريًا فقط دون حذف.",
  },
  lab_service: {
    entityKind: "lab_service",
    moduleKey: "lab",
    entityLabelAr: "خدمة معملية",
    supportsSoftTrashWhenClean: false,
    defaultActionLabelAr: "تعطيل / أرشفة الخدمة",
    policySummaryAr: "خدمات المعمل المرتبطة بأوامر قائمة تُعطّل (isActive=false) ولا تُمحى.",
  },
  party: {
    entityKind: "party",
    moduleKey: "lab",
    entityLabelAr: "جهة (مختبر / مورّد / طبيب)",
    supportsSoftTrashWhenClean: false,
    defaultActionLabelAr: "إيقاف / أرشفة الجهة",
    policySummaryAr: "الجهات ذات الحركات تُعطّل مع حفظ الدفاتر وكشوف الحساب؛ وجهات الأطباء تُدار عبر إنهاء الخدمة.",
  },
  inventory_item: {
    entityKind: "inventory_item",
    moduleKey: "inventory",
    entityLabelAr: "صنف مخزني",
    supportsSoftTrashWhenClean: false,
    defaultActionLabelAr: "إيقاف / أرشفة الصنف",
    policySummaryAr: "أصناف المخزون تُوقف (isActive=false) حفاظًا على تاريخ الحركات والتسعير.",
  },
  purchase_request: {
    entityKind: "purchase_request",
    moduleKey: "inventory",
    entityLabelAr: "طلب شراء",
    supportsSoftTrashWhenClean: false,
    defaultActionLabelAr: "مراجعات شراء غير قابلة للحذف",
    policySummaryAr: "مراجعات طلبات الشراء محمية بسلسلة اعتماد ولا تُنقل للسلة.",
  },
  purchase_order: {
    entityKind: "purchase_order",
    moduleKey: "inventory",
    entityLabelAr: "أمر شراء",
    supportsSoftTrashWhenClean: false,
    defaultActionLabelAr: "مستند مشتريات محمي",
    policySummaryAr: "أوامر الشراء الصادرة محمية بمُشغّلات قاعدة البيانات (Append-Only).",
  },
  goods_receipt: {
    entityKind: "goods_receipt",
    moduleKey: "inventory",
    entityLabelAr: "إذن استلام مخزني",
    supportsSoftTrashWhenClean: false,
    defaultActionLabelAr: "سند استلام محمي",
    policySummaryAr: "إيصالات الاستلام والحصص والتوالف سجلات مخزنية غير قابلة للحذف.",
  },
  inventory_movement: {
    entityKind: "inventory_movement",
    moduleKey: "inventory",
    entityLabelAr: "حركة مخزون",
    supportsSoftTrashWhenClean: false,
    defaultActionLabelAr: "حركة مقيدة غير قابلة للحذف",
    policySummaryAr: "حركات المخزون مقفلة بمُشغّلات منع الحذف؛ التصحيح يكون بحركة تعديل أو إرجاع جديدة.",
  },
  service: {
    entityKind: "service",
    moduleKey: "settings",
    entityLabelAr: "خدمة علاجية (الأسعار)",
    supportsSoftTrashWhenClean: false,
    defaultActionLabelAr: "تعطيل / أرشفة الخدمة",
    policySummaryAr: "خدمات القائمة السعرية تُعطّل ولا تُمحى للحفاظ على الفواتير التاريخية.",
  },
  appointment_service: {
    entityKind: "appointment_service",
    moduleKey: "settings",
    entityLabelAr: "نوع موعد (الخدمة)",
    supportsSoftTrashWhenClean: false,
    defaultActionLabelAr: "تعطيل نوع الموعد",
    policySummaryAr: "خدمات المواعيد المرتبطة بالحجوزات تُعطّل ولا تُمحى.",
  },
  expense_category: {
    entityKind: "expense_category",
    moduleKey: "settings",
    entityLabelAr: "تصنيف مصروفات",
    supportsSoftTrashWhenClean: false,
    defaultActionLabelAr: "تعطيل / أرشفة التصنيف",
    policySummaryAr: "تصنيفات المصروفات المرتبطة بسندات صرف أو نظامية تُعطّل ولا تُمحى.",
  },
  insurance_company: {
    entityKind: "insurance_company",
    moduleKey: "settings",
    entityLabelAr: "شركة تأمين",
    supportsSoftTrashWhenClean: false,
    defaultActionLabelAr: "تعطيل / أرشفة الشركة",
    policySummaryAr: "شركات التأمين تُعطّل للحفاظ على المطالبات والموافقات التاريخية.",
  },
  insurance_approval: {
    entityKind: "insurance_approval",
    moduleKey: "settings",
    entityLabelAr: "موافقة تأمين",
    supportsSoftTrashWhenClean: false,
    defaultActionLabelAr: "إبطال الموافقة بسبب موثّق",
    policySummaryAr: "موافقات التأمين تُبطل بمسار /void الرسمي مع توثيق السبب.",
  },
  ai_provider: {
    entityKind: "ai_provider",
    moduleKey: "settings",
    entityLabelAr: "مزوّد ذكاء اصطناعي",
    supportsSoftTrashWhenClean: false,
    defaultActionLabelAr: "تعطيل أو حذف من إعدادات الذكاء",
    policySummaryAr: "مزودو الذكاء الاصطناعي يُدارون بالتعطيل أو الحذف المباشر من الإعدادات (باستثناء آخر مزود).",
  },
  display_announcement: {
    entityKind: "display_announcement",
    moduleKey: "settings",
    entityLabelAr: "إعلان شاشة الانتظار",
    supportsSoftTrashWhenClean: false,
    defaultActionLabelAr: "تعطيل أو حذف الإعلان",
    policySummaryAr: "إعلانات الشاشة تُعطّل أو تُزال من مدير الإعلانات.",
  },
  user: {
    entityKind: "user",
    moduleKey: "settings",
    entityLabelAr: "حساب مستخدم",
    supportsSoftTrashWhenClean: false,
    defaultActionLabelAr: "تعليق الدخول أو إيقاف الحساب",
    policySummaryAr:
      "حسابات الدخول لا تُمحى حفاظًا على نسب التدقيق والهوية الموحّدة؛ وحساب المالك المحمي مصون ولا يجوز تعطيله.",
  },
  audit_log: {
    entityKind: "audit_log",
    moduleKey: "settings",
    entityLabelAr: "سجل التدقيق",
    supportsSoftTrashWhenClean: false,
    defaultActionLabelAr: "سجل تدقيق محمي (غير قابل للمحو)",
    policySummaryAr: "سجلات التدقيق محمية بصورة مطلقة ولا تخضع للحذف أو السلة من أي مستخدم.",
  },
};

export function ownerTrashModuleLabel(moduleKey: OwnerTrashModuleKey): string {
  return OWNER_TRASH_MODULES.find((m) => m.key === moduleKey)?.labelAr ?? moduleKey;
}

export function isSoftTrashableKind(kind: OwnerRecordEntityKind): kind is OwnerSoftTrashableKind {
  return (OWNER_TRASH_ELIGIBLE_KINDS as readonly string[]).includes(kind);
}

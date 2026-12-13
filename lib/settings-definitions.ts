/**
 * سجلّ تعريفات الإعدادات — النموذج المقيَّد بالأنواع.
 *
 * الجدول `settings` يخزّن نصوصًا: `key TEXT` و`value TEXT`. وهذا يكفي للتخزين ولا
 * يكفي للحوكمة — «١٥» و«خمسة عشر» و«-3» و«» كلّها نصوص صالحة، وواحدٌ منها يُفسد
 * حسابًا تشغيليًّا بلا أن يشتكي أحد.
 *
 * فهذا الملفّ يضيف فوق التخزين النصّيّ ما ينقصه: نوعٌ لكل مفتاح، ونطاقٌ، وافتراضيٌّ،
 * وفئةٌ، وصلاحيةٌ لازمة، وحساسيةٌ، وقفلٌ لما لا يُهيَّأ، ونصُّ أثرٍ يقول للمالك ماذا
 * يتغيّر في عيادته إن غيّر الرقم. وهو **المصدر الوحيد** لمعنى المفتاح: الشاشة تقرأ
 * منه ولا تبني قائمةً ثانية تنزلق عنه.
 *
 * **التوافق أوّلًا**: المفاتيح القائمة تبقى كما هي حرفًا بحرف — القيم المخزَّنة في
 * الإنتاج لا تُمسّ، والافتراضيّات هي نفسها. ما يُضاف تعريفٌ فوقها لا استبدالٌ لها.
 * ولا مفتاح هنا بلا مستهلكٍ فعليّ في الشيفرة، وافتراضيُّ كلِّ مُرحَّلٍ يساوي الثابت
 * الذي حلّ محلَّه — فلا يتغيّر سلوك العيادة يوم النشر.
 */
import { CLINIC_ZONE_FALLBACK } from "./clinicZone";
import { SETTING_DEFAULTS, type SettingKey } from "./settings";

/** أنواع القيم المدعومة — كلٌّ منها له تحقّقٌ خادميّ في `settings-validate.ts`. */
export type SettingType =
  | "BOOLEAN"
  | "INTEGER"
  | "DECIMAL"
  | "STRING"
  | "ENUM"
  | "TIME"
  | "DATE"
  | "DURATION_MINUTES"
  | "DURATION_DAYS"
  | "DURATION_WEEKS"
  | "LIST"
  | "JSON"
  | "TEMPLATE";

/**
 * الفئات.
 *
 * الفئات الفارغة اليوم مسجَّلةٌ هنا **ولا تُعرض**: البنية جاهزة لوحداتٍ لم تُبنَ،
 * ولا يرى المالك مفتاحًا لا يقرؤه أحد. أوّل مفتاحٍ حقيقيّ في فئةٍ يُظهرها.
 */
export type SettingCategory =
  | "general"
  | "hours"
  | "scheduling"
  | "visit_types"
  | "capacity"
  | "patient_workflow"
  | "clinical"
  | "ortho"
  | "finance"
  | "reception"
  | "messaging"
  | "complaints"
  | "daily_closing"
  | "reports"
  | "staff"
  | "branding"
  | "backup"
  | "integrations"
  | "feature_flags"
  | "system";

export const CATEGORY_LABEL: Record<SettingCategory, string> = {
  general: "عام",
  hours: "ساعات العمل والورديات",
  scheduling: "الجدولة",
  visit_types: "أنواع الزيارات",
  capacity: "الطاقة الاستيعابية",
  patient_workflow: "رحلة المريض",
  clinical: "السريري",
  ortho: "التقويم",
  finance: "المالية",
  reception: "الاستقبال",
  messaging: "الرسائل",
  complaints: "الشكاوى",
  daily_closing: "إقفال اليوم",
  reports: "التقارير والمؤشّرات",
  staff: "الطاقم والصلاحيات",
  branding: "الطباعة والهوية",
  backup: "النسخ الاحتياطي",
  integrations: "التكاملات",
  feature_flags: "أعلام المزايا",
  system: "معلومات النظام",
};

/**
 * الصلاحية اللازمة لكل فئة.
 *
 * الاستقبال التي تملك «إعدادات عامة» لا تملك «إعدادات المالية» — والفصل في الخادم
 * لا في إخفاء تبويب.
 */
export type SettingPermission =
  | "settings.manage"
  | "settings.manage_finance"
  | "settings.manage_permissions"
  | "settings.manage_integrations"
  | "settings.manage_backup";

/** حساسية القيمة: السرّ لا يُعاد ولا يُسجَّل ولا يظهر في السجلّ. */
export type SettingSensitivity = "normal" | "secret";

/** المدى: النظام كلّه أم المركز. المدى الأوسع (فرع/دور/مستخدم) لم يُبنَ لغياب حاجته. */
export type SettingScope = "system" | "clinic";

export interface SettingDefinition {
  key: SettingKey;
  category: SettingCategory;
  label: string;
  description?: string;
  type: SettingType;
  /** الافتراضيّ — يساوي دائمًا سلوك اليوم، فالترحيل لا يغيّر شيئًا. */
  defaultValue: string;
  min?: number;
  max?: number;
  options?: readonly string[];
  unit?: string;
  help?: string;
  /** ماذا يتغيّر في العيادة إن غُيّر — نصٌّ إعلاميّ، والفرضُ في الخادم. */
  impact?: string;
  /**
   * مرادفاتٌ للبحث — لا تُعرض في الشاشة.
   *
   * المالك يكتب «تأخير» ولا يكتب «متأخّرًا»، ويكتب «صرف» لا «سعر الريال السعودي»،
   * وقد يكتب «late» بالإنجليزية. والاشتقاق النصّيّ لا يصل بين هذه، فالمرادف هو
   * الجسر — لثمانيةٍ وثلاثين مفتاحًا، لا مُفهرِسٌ خارجيّ ولا خدمةُ بحث.
   */
  keywords?: readonly string[];
  order: number;
  scope: SettingScope;
  sensitivity: SettingSensitivity;
  permission: SettingPermission;
  /**
   * لا يُكتب من أيّ مسار — ولو كان الفاعل مديرًا.
   *
   * ويحمل بعد المرحلة ١ب ثلاثة معانٍ: حارسُ سلامةٍ لا يُفتح أبدًا، وحقلٌ متقاعد حلّ
   * محلَّه غيرُه، وميزةٌ لم تُوصَل بعد **يجب أن يُفكّ قفلها يوم تُوصَل**. التفصيل
   * والجدول في `docs/SYSTEM_INVARIANTS.md`.
   */
  systemLocked?: boolean;
  /** يُطلب سببٌ عند التغيير — للسياسات الحسّاسة. والخادم يفرضه لا الشاشة وحدها. */
  requiresReason?: boolean;
}

const def = (d: SettingDefinition): SettingDefinition => d;

/**
 * التعريفات.
 *
 * الترتيب: المفاتيح القائمة أوّلًا بفئاتها الصحيحة، ثم المفاتيح المُرحَّلة من ثوابت
 * الشيفرة. ولا مفتاح هنا بلا مستهلكٍ فعليّ.
 */
export const SETTING_DEFINITIONS: readonly SettingDefinition[] = [
  // ── عام ──────────────────────────────────────────────────────────────────
  def({ key: "clinic.name", keywords: ["المركز", "اسم", "هوية", "clinic", "name"],
    category: "general", label: "اسم المركز", type: "STRING",
    defaultValue: SETTING_DEFAULTS["clinic.name"], order: 10, scope: "clinic",
    sensitivity: "normal", permission: "settings.manage",
    impact: "يظهر في كل تقرير وسند ورسالة." }),
  def({ key: "clinic.lead_doctor", category: "general", label: "الطبيب المسؤول", type: "STRING",
    defaultValue: SETTING_DEFAULTS["clinic.lead_doctor"], order: 20, scope: "clinic",
    sensitivity: "normal", permission: "settings.manage" }),
  def({ key: "clinic.lead_doctor_title", category: "general", label: "التخصص", type: "STRING",
    defaultValue: SETTING_DEFAULTS["clinic.lead_doctor_title"], order: 30, scope: "clinic",
    sensitivity: "normal", permission: "settings.manage" }),
  def({ key: "clinic.lead_doctor_credentials", category: "general", label: "المؤهل", type: "STRING",
    defaultValue: SETTING_DEFAULTS["clinic.lead_doctor_credentials"], order: 40, scope: "clinic",
    sensitivity: "normal", permission: "settings.manage",
    help: "يظهر تحت الاسم في تقارير التقويم والسيفالو." }),
  def({ key: "clinic.phone", keywords: ["هاتف", "رقم", "تواصل", "phone"],
    category: "general", label: "هاتف المركز", type: "STRING",
    defaultValue: SETTING_DEFAULTS["clinic.phone"], order: 50, scope: "clinic",
    sensitivity: "normal", permission: "settings.manage" }),
  def({ key: "clinic.address", category: "general", label: "العنوان", type: "STRING",
    defaultValue: SETTING_DEFAULTS["clinic.address"], order: 60, scope: "clinic",
    sensitivity: "normal", permission: "settings.manage" }),

  // ── ساعات العمل والطاقة ─────────────────────────────────────────────────
  def({ key: "clinic.day_start", keywords: ["دوام", "ساعات", "بداية", "hours"],
    category: "hours", label: "بداية الفترة الأولى", type: "TIME",
    defaultValue: SETTING_DEFAULTS["clinic.day_start"], order: 10, scope: "clinic",
    sensitivity: "normal", permission: "settings.manage" }),
  def({ key: "clinic.day_end", keywords: ["دوام", "ساعات", "نهاية", "hours"],
    category: "hours", label: "نهاية الفترة الأولى", type: "TIME",
    defaultValue: SETTING_DEFAULTS["clinic.day_end"], order: 20, scope: "clinic",
    sensitivity: "normal", permission: "settings.manage" }),
  def({ key: "clinic.chairs", keywords: ["كراسي", "كرسي", "طاقة", "chairs", "capacity"],
    category: "capacity", label: "عدد الكراسي", type: "INTEGER",
    defaultValue: SETTING_DEFAULTS["clinic.chairs"], min: 1, max: 50, unit: "كرسي",
    order: 10, scope: "clinic", sensitivity: "normal", permission: "settings.manage",
    impact: "يحكم الحجز وقائمة الانتظار وشاشة الصالة." }),

  // ── المالية ──────────────────────────────────────────────────────────────
  /* (TD-05) العملة الأساسية دستورية: YER ثابتةً في lib/money.ts
   * (CLINIC_BASE_CURRENCY) ولا تُغيَّر من الإعدادات — لا من الواجهة ولا من
   * الخادم. المفتاح يبقى للتوافق (قيمته المخزَّنة لا يقرؤها أحد في التشغيل)،
   * وأي محاولة كتابة تُرفض من validateTypedSetting حتى للمدير.
   * عملة الاتفاق المالي للمريض (YER/SAR/USD) تُختار عند إنشاء الخطة/الفاتورة —
   * لا علاقة لها بهذا المفتاح. */
  def({ key: "finance.base_currency", keywords: ["عملة", "أساسية", "currency"],
    category: "finance", label: "العملة الأساسية",
    type: "ENUM", options: ["YER", "SAR", "USD"] as const,
    defaultValue: SETTING_DEFAULTS["finance.base_currency"], order: 10, scope: "clinic",
    sensitivity: "normal", permission: "settings.manage_finance", requiresReason: true,
    systemLocked: true,
    impact: "ثابتة نظام: الريال اليمني (YER) — عملة الدفاتر والموازنات. لا تُغيَّر.",
    help: "دستورية لا تُعدَّل: محدَّدة في الكود (lib/money.ts — CLINIC_BASE_CURRENCY). عملة حساب المريض تُختار عند إنشاء خطته أو فاتورته." }),
  def({ key: "finance.rate.SAR", keywords: ["صرف", "سعر", "عملة", "سعودي", "exchange", "rate"],
    category: "finance", label: "سعر الريال السعودي",
    type: "DECIMAL", min: 0, defaultValue: SETTING_DEFAULTS["finance.rate.SAR"],
    order: 20, scope: "clinic", sensitivity: "normal", permission: "settings.manage_finance",
    help: "كم ريالًا يمنيًا يساوي ريالًا سعوديًا اليوم." }),
  def({ key: "finance.rate.USD", keywords: ["صرف", "سعر", "عملة", "دولار", "exchange", "rate"],
    category: "finance", label: "سعر الدولار",
    type: "DECIMAL", min: 0, defaultValue: SETTING_DEFAULTS["finance.rate.USD"],
    order: 30, scope: "clinic", sensitivity: "normal", permission: "settings.manage_finance" }),
  def({ key: "finance.rate_max_age_days", keywords: ["صرف", "سعر", "تحديث", "قديم", "exchange", "rate"],
    category: "finance", label: "عمر سعر الصرف قبل التنبيه",
    type: "INTEGER", min: 1, max: 90, unit: "يوم",
    defaultValue: SETTING_DEFAULTS["finance.rate_max_age_days"], order: 35,
    scope: "clinic", sensitivity: "normal", permission: "settings.manage_finance",
    description: "إن لم يُحدَّث سعر السعودي أو الدولار خلال هذه المدة نبّهت شاشة جاهزية النظام." }),
  def({ key: "finance.reception_adds_opening_balance", keywords: ["رصيد", "سابق", "افتتاحي", "استقبال", "opening"],
    category: "finance", label: "الاستقبال يسجّل الرصيد السابق للمرضى القدامى", type: "BOOLEAN",
    defaultValue: SETTING_DEFAULTS["finance.reception_adds_opening_balance"], order: 38,
    scope: "clinic", sensitivity: "normal", permission: "settings.manage_finance", requiresReason: true,
    impact: "مفعَّلًا: الاستقبال يضيف الرصيد السابق لمريضٍ ليس له رصيدٌ بهذه العملة (عند تسجيله أو من ملفه)، ويُسجَّل باسمه. تعديله أو حذفه للمدير وحده بسبب.",
    help: "قرار المالك في أول يوم تشغيل: مرضى كثيرون عليهم مبالغ من قبل النظام." }),
  def({ key: "finance.locked_before", keywords: ["قفل", "إقفال", "دفاتر", "lock", "closing"],
    category: "finance", label: "قفل الدفاتر قبل تاريخ",
    type: "DATE", defaultValue: SETTING_DEFAULTS["finance.locked_before"], order: 40,
    scope: "clinic", sensitivity: "normal", permission: "settings.manage_finance",
    requiresReason: true,
    help: "لا يُقبل قيدٌ قبل هذا التاريخ. اتركه فارغًا لإلغاء القفل." }),
  def({ key: "finance.commission_material_rate", keywords: ["عمولة", "إهلاك", "مواد", "commission"],
    category: "finance",
    label: "خصم إهلاك المواد من العمولة", type: "ENUM", options: ["on", "off"] as const,
    defaultValue: SETTING_DEFAULTS["finance.commission_material_rate"], order: 50,
    scope: "clinic", sensitivity: "normal", permission: "settings.manage_finance",
    requiresReason: true, impact: "يغيّر صافي عمولة كل طبيب في التقارير القادمة." }),
  def({ key: "billing.max_discount_percent", keywords: ["خصم", "سعر", "دليل", "تخفيض", "discount", "price"],
    category: "finance",
    label: "أقصى خصم للطبيب على سعر الدليل", type: "INTEGER", min: 0, max: 100, unit: "٪",
    defaultValue: SETTING_DEFAULTS["billing.max_discount_percent"], order: 60,
    scope: "clinic", sensitivity: "normal", permission: "settings.manage_finance",
    requiresReason: true,
    description: "الطبيب يخفّض سعر الإجراء عن الدليل حتى هذه النسبة بسببٍ مكتوب يُدقَّق. صفر = الخصم للمدير وحده.",
    impact: "رفعها يسمح بخصومات أكبر بلا مدير — ويخفض الإيراد والعمولة معًا. رفع السعر فوق الدليل للمدير دائمًا." }),
  def({ key: "documents.invoice_prefix", keywords: ["فاتورة", "ترقيم", "رقم", "بادئة", "invoice", "prefix"],
    category: "finance", label: "بادئة رقم الفاتورة", type: "STRING",
    defaultValue: SETTING_DEFAULTS["documents.invoice_prefix"], order: 70,
    scope: "clinic", sensitivity: "normal", permission: "settings.manage_finance",
    requiresReason: true,
    help: "حروف لاتينية كبيرة من ١ إلى ٦، والرقم يُضاف بعد شرطة: INV-00042.",
    impact: "يغيّر بادئة المستندات الجديدة فقط؛ المطبوع سابقًا يبقى برقمه، والعدّاد يتابع بلا تكرار." }),
  def({ key: "documents.receipt_prefix", keywords: ["سند", "قبض", "إيصال", "ترقيم", "بادئة", "receipt", "prefix"],
    category: "finance", label: "بادئة رقم سند القبض", type: "STRING",
    defaultValue: SETTING_DEFAULTS["documents.receipt_prefix"], order: 80,
    scope: "clinic", sensitivity: "normal", permission: "settings.manage_finance",
    requiresReason: true,
    help: "حروف لاتينية كبيرة من ١ إلى ٦، والرقم يُضاف بعد شرطة: R-00042.",
    impact: "يغيّر بادئة المستندات الجديدة فقط؛ المطبوع سابقًا يبقى برقمه، والعدّاد يتابع بلا تكرار." }),
  def({ key: "documents.voucher_prefix", keywords: ["سند", "صرف", "مصروف", "ترقيم", "بادئة", "voucher", "prefix"],
    category: "finance", label: "بادئة رقم سند الصرف", type: "STRING",
    defaultValue: SETTING_DEFAULTS["documents.voucher_prefix"], order: 90,
    scope: "clinic", sensitivity: "normal", permission: "settings.manage_finance",
    requiresReason: true,
    help: "حروف لاتينية كبيرة من ١ إلى ٦، والرقم يُضاف بعد شرطة: V-00042.",
    impact: "يغيّر بادئة المستندات الجديدة فقط؛ المطبوع سابقًا يبقى برقمه، والعدّاد يتابع بلا تكرار." }),
  def({ key: "documents.reversal_prefix", keywords: ["إبطال", "عكس", "سند", "ترقيم", "بادئة", "reversal", "prefix"],
    category: "finance", label: "بادئة رقم سند الإبطال", type: "STRING",
    defaultValue: SETTING_DEFAULTS["documents.reversal_prefix"], order: 100,
    scope: "clinic", sensitivity: "normal", permission: "settings.manage_finance",
    requiresReason: true,
    help: "حروف لاتينية كبيرة من ١ إلى ٦، والرقم يُضاف بعد شرطة: X-00042.",
    impact: "يغيّر بادئة المستندات الجديدة فقط؛ المطبوع سابقًا يبقى برقمه، والعدّاد يتابع بلا تكرار." }),

  // ── التشغيل ──────────────────────────────────────────────────────────────
  def({ key: "lab.patient_identity_mode", keywords: ["معمل", "مختبر", "إرسالية", "اسم المريض", "ترميز", "خصوصية", "lab"],
    category: "branding", label: "هوية المريض في إرسالية المعمل", type: "ENUM",
    options: ["code", "name"], defaultValue: SETTING_DEFAULTS["lab.patient_identity_mode"],
    order: 45, scope: "clinic", sensitivity: "normal", permission: "settings.manage",
    requiresReason: true,
    description: "اختر عرض رمز المريض أو اسمه في النسخة الخارجية لإرسالية المعمل.",
    help: "الترميز هو الافتراضي لحماية الخصوصية. اختيار الاسم يجعله ظاهرًا للمعمل في الطباعة والمشاركة الخارجية.",
    impact: "يسري على الإرساليات التي تُعرض أو تُطبع أو تُشارك بعد الحفظ، ولا يغيّر النسخ التي أُرسلت سابقًا. لا يضيف رقم الهاتف أو معلومات طبية خاصة." }),
  def({ key: "lab.default_days", keywords: ["مختبر", "معمل", "تراكيب", "lab"],
    category: "scheduling", label: "مهلة المختبر الافتراضية",
    type: "DURATION_DAYS", min: 1, max: 120, unit: "يوم",
    defaultValue: SETTING_DEFAULTS["lab.default_days"], order: 40, scope: "clinic",
    sensitivity: "normal", permission: "settings.manage" }),
  def({ key: "patients.referral_sources", keywords: ["مصدر", "إحالة", "توصية", "تسويق", "referral", "source"],
    category: "patient_workflow", label: "مصادر المرضى", type: "LIST",
    defaultValue: SETTING_DEFAULTS["patients.referral_sources"], order: 30,
    scope: "clinic", sensitivity: "normal", permission: "settings.manage",
    help: "مفصولة بفواصل — تظهر قائمةً في ملف المريض: «من أين عرفنا؟».",
    impact: "يغيّر خيارات القائمة للملفات الجديدة والمعدَّلة فقط؛ ما حُفظ سابقًا يبقى كما هو." }),
  def({ key: "patients.flags", keywords: ["علم", "أعلام", "وسم", "VIP", "flag", "tag"],
    category: "patient_workflow", label: "أعلام المرضى", type: "LIST",
    defaultValue: SETTING_DEFAULTS["patients.flags"], order: 35,
    scope: "clinic", sensitivity: "normal", permission: "settings.manage",
    help: "مفصولة بفواصل — شاراتٌ ملوّنة تظهر على ملف المريض وفي قائمة المرضى.",
    impact: "حذف علَمٍ من القائمة لا يمحوه عن مرضاه: يبقى ظاهرًا رماديًّا حتى يُزال من الملف." }),
  def({ key: "clinical.phrases_complaint", keywords: ["عبارات", "سريعة", "زيارة", "شكوى", "phrases"],
    category: "clinical", label: "عبارات سريعة — الشكوى الرئيسية", type: "LIST",
    defaultValue: SETTING_DEFAULTS["clinical.phrases_complaint"], order: 70,
    scope: "clinic", sensitivity: "normal", permission: "settings.manage",
    help: "مفصولة بفواصل — أزرارٌ تحت الحقل في شاشة الزيارة؛ نقرةٌ تضيف العبارة.",
    impact: "يغيّر الأزرار المعروضة فقط؛ ما كُتب في الزيارات السابقة لا يتغيّر." }),
  def({ key: "clinical.phrases_exam", keywords: ["عبارات", "سريعة", "زيارة", "فحص", "phrases"],
    category: "clinical", label: "عبارات سريعة — الفحص", type: "LIST",
    defaultValue: SETTING_DEFAULTS["clinical.phrases_exam"], order: 71,
    scope: "clinic", sensitivity: "normal", permission: "settings.manage",
    help: "مفصولة بفواصل — أزرارٌ تحت الحقل في شاشة الزيارة؛ نقرةٌ تضيف العبارة.",
    impact: "يغيّر الأزرار المعروضة فقط؛ ما كُتب في الزيارات السابقة لا يتغيّر." }),
  def({ key: "clinical.phrases_diagnosis", keywords: ["عبارات", "سريعة", "زيارة", "تشخيص", "phrases"],
    category: "clinical", label: "عبارات سريعة — التشخيص", type: "LIST",
    defaultValue: SETTING_DEFAULTS["clinical.phrases_diagnosis"], order: 72,
    scope: "clinic", sensitivity: "normal", permission: "settings.manage",
    help: "مفصولة بفواصل — أزرارٌ تحت الحقل في شاشة الزيارة؛ نقرةٌ تضيف العبارة.",
    impact: "يغيّر الأزرار المعروضة فقط؛ ما كُتب في الزيارات السابقة لا يتغيّر." }),
  def({ key: "clinical.phrases_next", keywords: ["عبارات", "سريعة", "زيارة", "خطة قادمة", "متابعة", "phrases"],
    category: "clinical", label: "عبارات سريعة — الخطة القادمة", type: "LIST",
    defaultValue: SETTING_DEFAULTS["clinical.phrases_next"], order: 73,
    scope: "clinic", sensitivity: "normal", permission: "settings.manage",
    help: "مفصولة بفواصل — أزرارٌ تحت الحقل في شاشة الزيارة؛ نقرةٌ تضيف العبارة.",
    impact: "يغيّر الأزرار المعروضة فقط؛ ما كُتب في الزيارات السابقة لا يتغيّر." }),
  def({ key: "plans.specialty_templates", keywords: ["قالب", "قوالب", "تخصص", "خطة", "عصب", "تقويم", "تيجان", "template", "plan"],
    category: "clinical", label: "قوالب الخطط حسب التخصص", type: "JSON",
    defaultValue: SETTING_DEFAULTS["plans.specialty_templates"], order: 60,
    scope: "clinic", sensitivity: "normal", permission: "settings.manage",
    help: "تُعدَّل من شاشة «قوالب الخطط» (/settings/plan-templates). فارغٌ = القوالب الجاهزة.",
    impact: "تغيّر ما يُبنى من الخطط الجديدة فقط؛ الخطط المنشأة سابقًا تبقى كما هي." }),
  def({ key: "ortho.adjustment_service_ids", keywords: ["شدّة", "تقويم", "خدمة", "فوترة", "adjustment"],
    category: "clinical", label: "خدمات شدّة التقويم (للفوترة)", type: "LIST",
    defaultValue: SETTING_DEFAULTS["ortho.adjustment_service_ids"], order: 70,
    scope: "clinic", sensitivity: "normal", permission: "settings.manage",
    help: "أرقام الخدمات التي يعني تفوترها فوترة الشدّة نفسها، مفصولة بفواصل. فارغ = خدمة الدليل «شدّة تقويم (زيارة)».",
    impact: "يحدد متى تُعدّ شدّة خارج العقد «فوتِرت» تلقائيًا عند التوقيع؛ لا يغيّر سعرًا ولا فاتورة." }),
  def({ key: "followup.proposal_days", keywords: ["عرض", "خطة", "متابعة", "استشارة", "proposal", "follow"],
    category: "patient_workflow",
    label: "متابعة عرض العلاج بعد", type: "DURATION_DAYS", min: 1, max: 90,
    unit: "يوم", defaultValue: SETTING_DEFAULTS["followup.proposal_days"], order: 25,
    scope: "clinic", sensitivity: "normal", permission: "settings.manage",
    help: "عرض علاجٍ (خطة) لم يوافق عليه المريض يظهر في «المتابعة» للاتصال بعد هذه المدة من إعداده أو من آخر تواصل.",
    impact: "تقصيرها يُظهر العروض للمتابعة أبكر؛ لا يغيّر أي خطةٍ ولا مبلغ." }),
  def({ key: "recall.lapse_weeks", keywords: ["انقطاع", "منقطع", "استدعاء", "recall", "lapse"],
    category: "patient_workflow",
    label: "مدة اعتبار المريض منقطعًا", type: "DURATION_WEEKS", min: 1, max: 104,
    unit: "أسبوع", defaultValue: SETTING_DEFAULTS["recall.lapse_weeks"], order: 20,
    scope: "clinic", sensitivity: "normal", permission: "settings.manage" }),
  def({ key: "documents.max_megabytes", keywords: ["أشعة", "ملف", "حجم", "رفع", "upload", "size"],
    category: "clinical",
    label: "أقصى حجم لملف الأشعة", type: "INTEGER", min: 1, max: 100, unit: "ميغابايت",
    defaultValue: SETTING_DEFAULTS["documents.max_megabytes"], order: 10, scope: "clinic",
    sensitivity: "normal", permission: "settings.manage" }),
  def({ key: "reminders.auto_enabled", keywords: ["تذكير", "واتساب", "آلي", "whatsapp", "reminder"],
    category: "messaging", label: "التذكير الآلي بواتساب للأعمال", type: "BOOLEAN",
    defaultValue: SETTING_DEFAULTS["reminders.auto_enabled"], order: 10, scope: "clinic",
    sensitivity: "normal", permission: "settings.manage", requiresReason: true,
    impact: "مفعَّلًا: تُرسل رسالة تذكير لمواعيد الغد وحدها كل يوم من رقم واتساب المركز.",
    help: "يتطلب حساب واتساب للأعمال وقالبًا معتمدًا لدى Meta ومفاتيحه في بيئة الخادم — انظر دليل التذكير الآلي." }),
  def({ key: "messaging.consent_mode", keywords: ["موافقة", "مراسلة", "إيقاف", "consent", "opt-in"],
    category: "messaging", label: "موافقة المريض على المراسلة", type: "ENUM",
    options: ["opt_out", "opt_in"] as const,
    defaultValue: SETTING_DEFAULTS["messaging.consent_mode"], order: 15, scope: "clinic",
    sensitivity: "normal", permission: "settings.manage", requiresReason: true,
    impact: "«بموافقة مسجّلة فقط»: لا تُرسل رسالة ولا تذكير لمريضٍ لم تُسجَّل موافقته على تلك القناة.",
    help: "في الحالتين: من سحب موافقته (أو أرسل «توقف») لا تصله رسائل ولا تذكيرات، والرد على رسالته يبقى متاحًا." }),
  def({ key: "reminders.auto_template", keywords: ["قالب", "تذكير", "واتساب", "template"],
    category: "messaging", label: "اسم قالب التذكير لدى Meta", type: "STRING",
    defaultValue: SETTING_DEFAULTS["reminders.auto_template"], order: 20, scope: "clinic",
    sensitivity: "normal", permission: "settings.manage" }),
  def({ key: "reminders.auto_language", keywords: ["لغة", "قالب", "تذكير", "language"],
    category: "messaging", label: "لغة قالب التذكير", type: "STRING",
    defaultValue: SETTING_DEFAULTS["reminders.auto_language"], order: 30, scope: "clinic",
    sensitivity: "normal", permission: "settings.manage" }),
  def({ key: "clinical.medical_history_review_months", keywords: ["تاريخ طبي", "مراجعة", "استبيان", "medical history"],
    category: "clinical", label: "مراجعة التاريخ الطبي كل", type: "INTEGER", min: 1, max: 24, unit: "شهر",
    defaultValue: SETTING_DEFAULTS["clinical.medical_history_review_months"], order: 12, scope: "clinic",
    sensitivity: "normal", permission: "settings.manage",
    description: "بعد هذه المدة من آخر تحديث يظهر في ملف المريض تنبيه «حدّث التاريخ الطبي»." }),
  def({ key: "ai.clinical_external", keywords: ["ذكاء", "مساعد", "سريري", "Claude", "خصوصية", "ai", "privacy"],
    category: "clinical",
    label: "إرسال الأسئلة السريرية للمزوّد الخارجي", type: "BOOLEAN",
    defaultValue: SETTING_DEFAULTS["ai.clinical_external"], order: 15, scope: "clinic",
    sensitivity: "normal", permission: "settings.manage", requiresReason: true,
    impact: "مفعَّلًا: تُرسل الأسئلة السريرية ووصف تحليل السيفالو (بلا اسمٍ ولا هاتف) إلى مزوّد الذكاء الخارجي.",
    help: "قرار المالك: المساعد الخارجي (Claude) للمهام الإدارية فقط. يبقى معطَّلًا ما لم تُرد صراحةً إرسال نصٍّ سريري خارج المركز." }),
  def({ key: "workflow.doctor_financial_view", keywords: ["طبيب", "مالية", "صلاحية", "doctor", "finance"],
    category: "staff",
    label: "رؤية الطبيب للمالية", type: "BOOLEAN",
    defaultValue: SETTING_DEFAULTS["workflow.doctor_financial_view"], order: 10,
    scope: "clinic", sensitivity: "normal", permission: "settings.manage_permissions",
    requiresReason: true,
    impact: "يغيّر ما يراه الأطباء من أرقام المرضى الماليّة." }),

  // ── شاشة الصالة ──────────────────────────────────────────────────────────
  def({ key: "display.privacy_mode", keywords: ["شاشة", "خصوصية", "الصالة", "display", "privacy"],
    category: "reception", label: "خصوصية الاسم على الشاشة",
    type: "ENUM", options: ["first_only", "first_initial"] as const,
    defaultValue: SETTING_DEFAULTS["display.privacy_mode"], order: 40, scope: "clinic",
    sensitivity: "normal", permission: "settings.manage" }),
  def({ key: "ortho.case_doctor_no_charge", keywords: ["تقويم", "شدّة", "بلا رسوم", "اتفاق", "طبيب الحالة", "ortho", "no charge"],
    category: "staff",
    label: "«بلا رسوم» لشدّة خارج الاتفاق بقرار طبيب الحالة", type: "BOOLEAN",
    defaultValue: SETTING_DEFAULTS["ortho.case_doctor_no_charge"], order: 20,
    scope: "clinic", sensitivity: "normal", permission: "settings.manage_permissions",
    requiresReason: true,
    help: "قرار المالك: «بلا رسوم» لشدّة تقويم خارج الاتفاق قرارٌ للمالك دائمًا. مفعَّلًا: يجوز أيضًا لطبيب حالة التقويم المسؤول عنها وحده، إن كان يملك صلاحية تعديل التقويم. لا يكفي إنشاء الفواتير ولا إدارة الاتفاقات.",
    impact: "يحدد من يقرر إعفاء الشدّة من الرسوم عند التوقيع؛ السبب ومتخذ القرار يُسجَّلان في سجل التدقيق دائمًا." }),
  def({ key: "display.voice", keywords: ["نداء", "صوت", "شاشة", "voice", "call"],
    category: "reception", label: "النداء الصوتي", type: "BOOLEAN",
    defaultValue: SETTING_DEFAULTS["display.voice"], order: 50, scope: "clinic",
    sensitivity: "normal", permission: "settings.manage" }),
  def({ key: "display.voice_uri", category: "reception", label: "الصوت العربي لشاشة الصالة", type: "STRING",
    defaultValue: SETTING_DEFAULTS["display.voice_uri"], max: 256, order: 51, scope: "clinic", sensitivity: "normal", permission: "settings.manage",
    help: "اختيار صوت عربي محلي؛ توفره يختلف بين جهاز الإدارة وجهاز الصالة. عند غيابه يُستخدم بديل عربي محلي أو الجرس وحده." }),
  def({ key: "display.voice_rate", category: "reception", label: "سرعة نطق النداء", type: "DECIMAL", min: 0.7, max: 1.1,
    defaultValue: SETTING_DEFAULTS["display.voice_rate"], order: 52, scope: "clinic", sensitivity: "normal", permission: "settings.manage" }),
  def({ key: "display.voice_pause_ms", category: "reception", label: "الوقفة بعد اسم النداء", type: "INTEGER", min: 0, max: 1000, unit: "مللي ثانية",
    defaultValue: SETTING_DEFAULTS["display.voice_pause_ms"], order: 53, scope: "clinic", sensitivity: "normal", permission: "settings.manage" }),
  def({ key: "display.delay_notice", category: "reception", label: "رسالة الاعتذار عن التأخير",
    type: "BOOLEAN", defaultValue: SETTING_DEFAULTS["display.delay_notice"], order: 60,
    scope: "clinic", sensitivity: "normal", permission: "settings.manage" }),
  def({ key: "display.show_ortho", keywords: ["تقويم", "شاشة", "ortho"],
    category: "reception", label: "عرض جلسات التقويم",
    type: "BOOLEAN", defaultValue: SETTING_DEFAULTS["display.show_ortho"], order: 70,
    scope: "clinic", sensitivity: "normal", permission: "settings.manage" }),
  def({ key: "display.announcements", category: "reception", label: "إعلانات الشاشة (قديم)",
    type: "STRING", defaultValue: SETTING_DEFAULTS["display.announcements"], order: 80,
    scope: "clinic", sensitivity: "normal", permission: "settings.manage", systemLocked: true,
    help: "حقل تاريخي للقراءة فقط؛ الإعلانات تُدار الآن كسجلات مستقلة من مدير الإعلانات." }),
  def({ key: "clinic.login_photo_asset", category: "branding", label: "صورة شاشة الدخول", type: "STRING",
    defaultValue: SETTING_DEFAULTS["clinic.login_photo_asset"], order: 20, scope: "clinic",
    sensitivity: "normal", permission: "settings.manage", systemLocked: true,
    description: "تُرفع وتُعدّل من بطاقة صورة شاشة الدخول فقط." }),
  def({ key: "clinic.login_photo_visible", category: "branding", label: "إظهار صورة شاشة الدخول", type: "BOOLEAN",
    defaultValue: SETTING_DEFAULTS["clinic.login_photo_visible"], order: 30, scope: "clinic",
    sensitivity: "normal", permission: "settings.manage", systemLocked: true,
    description: "الصورة مخفية افتراضيًا؛ إظهارها يجعلها عامة لزوار شاشة الدخول." }),
  def({ key: "display.tagline", category: "branding", label: "عبارة الشاشة", type: "STRING",
    defaultValue: SETTING_DEFAULTS["display.tagline"], order: 10, scope: "clinic",
    sensitivity: "normal", permission: "settings.manage" }),

  // ── النسخ الاحتياطي ──────────────────────────────────────────────────────
  def({ key: "backup.enabled", keywords: ["نسخ", "احتياطي", "backup"],
    category: "backup", label: "تشغيل نظام النسخ", type: "BOOLEAN",
    defaultValue: SETTING_DEFAULTS["backup.enabled"], order: 10, scope: "system",
    sensitivity: "normal", permission: "settings.manage_backup", requiresReason: true }),
  def({ key: "backup.schedule_enabled", keywords: ["نسخ", "جدولة", "تلقائي", "backup", "schedule"],
    category: "backup", label: "النسخ التلقائي المجدول",
    type: "BOOLEAN", defaultValue: SETTING_DEFAULTS["backup.schedule_enabled"], order: 20,
    scope: "system", sensitivity: "normal", permission: "settings.manage_backup",
    requiresReason: true }),
  def({ key: "backup.schedule_time", category: "backup", label: "وقت النسخ التلقائي",
    type: "TIME", defaultValue: SETTING_DEFAULTS["backup.schedule_time"], order: 30,
    scope: "system", sensitivity: "normal", permission: "settings.manage_backup" }),
  def({ key: "backup.schedule_timezone", category: "backup", label: "المنطقة الزمنية للجدولة",
    type: "STRING", defaultValue: SETTING_DEFAULTS["backup.schedule_timezone"], order: 40,
    scope: "system", sensitivity: "normal", permission: "settings.manage_backup",
    help: `مثال: ${CLINIC_ZONE_FALLBACK}` }),
  def({ key: "backup.retention_daily_count", category: "backup", label: "النسخ اليومية المحفوظة",
    type: "INTEGER", min: 1, max: 365, unit: "نسخة",
    defaultValue: SETTING_DEFAULTS["backup.retention_daily_count"], order: 50, scope: "system",
    sensitivity: "normal", permission: "settings.manage_backup" }),
  def({ key: "backup.retention_weekly_count", category: "backup", label: "النسخ الأسبوعية المحفوظة",
    type: "INTEGER", min: 1, max: 52, unit: "نسخة",
    defaultValue: SETTING_DEFAULTS["backup.retention_weekly_count"], order: 60, scope: "system",
    sensitivity: "normal", permission: "settings.manage_backup" }),
  def({ key: "backup.destination_railway_volume", category: "backup", label: "الوجهة: القرص الدائم",
    type: "BOOLEAN", defaultValue: SETTING_DEFAULTS["backup.destination_railway_volume"],
    order: 70, scope: "system", sensitivity: "normal", permission: "settings.manage_backup",
    requiresReason: true }),
  def({ key: "backup.destination_s3", category: "backup", label: "الوجهة: تخزين خارجي (R2 / Backblaze)",
    keywords: ["نسخ", "خارجي", "سحابة", "R2", "Backblaze", "S3", "offsite"],
    type: "BOOLEAN", defaultValue: SETTING_DEFAULTS["backup.destination_s3"],
    order: 75, scope: "system", sensitivity: "normal", permission: "settings.manage_backup",
    requiresReason: true,
    help: "يرفع كل نسخة مُتحقق منها مشفّرةً إلى حاويةٍ خارج منصة الاستضافة. يحتاج في بيئة الخادم: BACKUP_S3_ENDPOINT وBACKUP_S3_BUCKET وBACKUP_S3_ACCESS_KEY_ID وBACKUP_S3_SECRET_ACCESS_KEY وBACKUP_ENCRYPTION_KEY.",
    impact: "بلا نسخةٍ خارج المنصة يضيع كل شيء إن ضاعت المنصة نفسها. تفعيله بلا مفاتيح يُظهر «غير موصول» ولا يرفع شيئًا." }),
  def({ key: "backup.destination_google_drive", category: "backup", label: "الوجهة: Google Drive",
    type: "BOOLEAN", defaultValue: SETTING_DEFAULTS["backup.destination_google_drive"],
    order: 80, scope: "system", sensitivity: "normal", permission: "settings.manage_backup",
    requiresReason: true, systemLocked: true,
    help: "غير موصولة بعد. تُفتح للتعديل فقط بعد تنفيذ اتصال OAuth؛ لا تُفعَّل وجهة إنتاجية صامتة." }),

  // ── ثوابت تشغيلية لها مستهلكٌ فعلي اليوم ────────────────────────────────
  def({ key: "ops.late_tolerance_minutes", keywords: ["تأخير", "متأخر", "التأخر", "late", "tolerance"],
    category: "reception",
    label: "حدّ اعتبار المريض متأخّرًا", type: "DURATION_MINUTES", min: 0, max: 240,
    unit: "دقيقة", defaultValue: "15", order: 10, scope: "clinic", sensitivity: "normal",
    permission: "settings.manage",
    description: "بعد هذه المدّة يُعرض الموعد متأخّرًا في فقرة «مُنتظَرون».",
    impact: "رفعه يُخفي تأخّرًا حقيقيًّا عن الاستقبال؛ خفضه يُكثر التنبيه." }),
  def({ key: "ops.wait_warning_minutes", keywords: ["انتظار", "زحمة", "طابور", "wait", "warning"],
    category: "reception",
    label: "تحذير الانتظار", type: "DURATION_MINUTES", min: 1, max: 240, unit: "دقيقة",
    defaultValue: "15", order: 20, scope: "clinic", sensitivity: "normal",
    permission: "settings.manage",
    description: "عندها يصير صفّ المريض أصفر في شاشة اليوم وشاشة الصالة." }),
  def({ key: "ops.wait_critical_minutes", keywords: ["انتظار", "زحمة", "طابور", "wait", "critical"],
    category: "reception",
    label: "انتظار حرج", type: "DURATION_MINUTES", min: 1, max: 480, unit: "دقيقة",
    defaultValue: "30", order: 30, scope: "clinic", sensitivity: "normal",
    permission: "settings.manage",
    description: "عندها يصير الصفّ أحمر. يجب أن يكون أكبر من حدّ التحذير." }),
  def({ key: "ops.require_clearance_before_call", keywords: ["جاهزية", "جاهز", "الكرسي", "نداء", "إقرار", "clearance", "ready"],
    category: "reception",
    label: "منع النداء قبل إقرار الجاهزية", type: "BOOLEAN",
    defaultValue: SETTING_DEFAULTS["ops.require_clearance_before_call"], order: 40, scope: "clinic",
    sensitivity: "normal", permission: "settings.manage", requiresReason: true,
    description: "مغلقًا (الافتراضي): النداء والإدخال إلى الكرسي قبل «إقرار الجاهزية» يمرّان بتحذيرٍ فقط.",
    impact: "مفعَّلًا: يُرفض النداء أو الإدخال المباشر قبل الإقرار، إلا دخول طوارئ بسببٍ مكتوب يُسجَّل في التدقيق.",
    help: "الإجلاس بعد النداء لا يُمنع مرةً ثانية — النداء نفسه مرّ من البوابة." }),
  def({ key: "reception.balance_warning_minor", keywords: ["رصيد", "مديونية", "دين", "وصول", "تنبيه", "balance", "debt"],
    category: "reception",
    label: "تنبيه الرصيد عند الوصول", type: "JSON",
    defaultValue: SETTING_DEFAULTS["reception.balance_warning_minor"], order: 50, scope: "clinic",
    sensitivity: "normal", permission: "settings.manage_finance",
    description: "عتبةٌ لكل عملة بوحداتها الصغرى، مثل {\"YER\":50000,\"USD\":10000}. فارغ = مغلق.",
    impact: "يُلوَّن رصيد المريض عند وصوله إذا بلغ العتبة — معلومةٌ فقط: لا يمنع علاجًا ولا نداءً.",
    help: "السعودي والدولار بالهللة والسنت (١٠٠ = ريال/دولار واحد)، واليمني بالريال." }),
  def({ key: "ops.follow_up_lookback_days", keywords: ["متابعة", "لم يحضر", "تخلف", "استدعاء", "follow up", "recall", "no show"],
    category: "patient_workflow",
    label: "مدى متابعة المواعيد", type: "DURATION_DAYS", min: 1, max: 365, unit: "يوم",
    defaultValue: "30", order: 10, scope: "clinic", sensitivity: "normal",
    permission: "settings.manage",
    description: "مدى قائمتي «مواعيد مضت ولم تُغلَق» و«لم يحضروا» معًا.",
    impact: "القائمتان تقرآن هذا المفتاح نفسه — فلا يضيع مريضٌ بينهما." }),
  def({ key: "scheduling.max_days_ahead", keywords: ["حجز", "موعد", "مسبق", "booking", "ahead"],
    category: "scheduling",
    label: "أقصى مدى للحجز المسبق", type: "DURATION_DAYS", min: 1, max: 730, unit: "يوم",
    defaultValue: "60", order: 10, scope: "clinic", sensitivity: "normal",
    permission: "settings.manage",
    description: "أبعد يومٍ يقبله الحجز الإلكتروني." }),
  def({ key: "clinic.shift2_start", category: "hours", label: "بداية الفترة الثانية",
    keywords: ["وردية", "فترة", "مسائية", "shift"], type: "TIME",
    defaultValue: "", order: 30, scope: "clinic", sensitivity: "normal",
    permission: "settings.manage",
    description: "اتركها فارغة إن كان الدوام متّصلًا بلا فترة إغلاق.",
    help: "ما بين نهاية الفترة الأولى وبداية الثانية فترة استراحة. الحجز اليدوي خارج الفترات يخضع لسياسة التحذير الحالية." }),
  def({ key: "clinic.shift2_end", category: "hours", label: "نهاية الفترة الثانية",
    keywords: ["وردية", "فترة", "مسائية", "shift"], type: "TIME",
    defaultValue: "", order: 40, scope: "clinic", sensitivity: "normal",
    permission: "settings.manage" }),
  def({ key: "scheduling.emergency_reserve_minutes", category: "capacity",
    keywords: ["طوارئ", "احتياطي", "emergency", "reserve"],
    label: "احتياطي الطوارئ لكل وردية", type: "DURATION_MINUTES", min: 0, max: 240,
    unit: "دقيقة", defaultValue: "0", order: 30, scope: "clinic", sensitivity: "normal",
    permission: "settings.manage",
    description: "دقائق تُترك للطوارئ في كل وردية ولا تُحجز مسبقًا. الافتراضيّ صفر — أي مُعطَّل — فلا يتغيّر شيءٌ حتى تقرّر. وثلاثون دقيقةً مثالٌ شائعٌ إن أردت البدء.",
    impact: "رفعُها يقلّل المتاح للحجز المسبق؛ وصفرٌ يجعل اليوم كلَّه قابلًا للحجز." }),
  def({ key: "scheduling.new_patient_daily_limit", category: "capacity",
    keywords: ["مريض جديد", "حد", "new patient", "limit"],
    label: "حدّ المرضى الجدد يوميًّا", type: "INTEGER", min: 0, max: 200,
    unit: "مريض", defaultValue: "0", order: 40, scope: "clinic", sensitivity: "normal",
    permission: "settings.manage",
    description: "صفر يعني بلا حدّ — وهو الوضع الحالي حتى تقرّر رقمًا.",
    impact: "وضعُ رقمٍ يمنع حجز مريضٍ جديد بعد بلوغه في اليوم نفسه." }),
  def({ key: "scheduling.waiting_list_hold_days", category: "capacity",
    keywords: ["انتظار", "قائمة", "waiting", "list", "مدّة"],
    label: "مدّة بقاء المنتظِر في القائمة", type: "DURATION_DAYS", min: 0, max: 365,
    unit: "يوم", defaultValue: "0", order: 50, scope: "clinic", sensitivity: "normal",
    permission: "settings.manage",
    description: "صفر يعني بلا انتهاء — وهو الافتراضيّ: لا يخرج أحدٌ من القائمة إلا بقرار.",
    impact: "وضعُ رقمٍ يجعل من مضى عليه هذا العدد يظهر «منتهيًا» ليُراجَع — ولا يُحذف." }),
  def({ key: "scheduling.near_capacity_percent", category: "capacity",
    keywords: ["سعة", "ازدحام", "زحمة", "امتلاء", "capacity", "load"],
    label: "عتبة التحذير من امتلاء اليوم", type: "INTEGER", min: 10, max: 100,
    unit: "٪", defaultValue: "80", order: 20, scope: "clinic", sensitivity: "normal",
    permission: "settings.manage",
    description: "عند بلوغ اليوم هذه النسبة من طاقته يُحذَّر قبل الحجز لا بعده.",
    impact: "رفعُها يُسكت التحذير حتى يقارب اليوم الانهيار؛ خفضُها يُكثره." }),
  def({ key: "inventory.expiry_soon_days", keywords: ["صلاحية", "انتهاء", "مخزون", "expiry", "inventory"],
    category: "clinical",
    label: "تنبيه قرب انتهاء الصلاحية", type: "DURATION_DAYS", min: 1, max: 365, unit: "يوم",
    defaultValue: "30", order: 20, scope: "clinic", sensitivity: "normal",
    permission: "settings.manage",
    description: "قبلها بهذه المدّة يُعدّ صنف المخزون «يقارب الانتهاء»." }),
] as const;

const BY_KEY = new Map<string, SettingDefinition>(
  SETTING_DEFINITIONS.map((definition) => [definition.key, definition]),
);

export function settingDefinition(key: string): SettingDefinition | null {
  return BY_KEY.get(key) ?? null;
}

/** الفئات التي فيها مفتاحٌ واحد على الأقل — الفارغة لا تُعرض. */
export function visibleCategories(): SettingCategory[] {
  const seen = new Set<SettingCategory>();
  for (const definition of SETTING_DEFINITIONS) seen.add(definition.category);
  return (Object.keys(CATEGORY_LABEL) as SettingCategory[]).filter((c) => seen.has(c));
}

export function definitionsInCategory(category: SettingCategory): SettingDefinition[] {
  return SETTING_DEFINITIONS
    .filter((definition) => definition.category === category)
    .sort((a, b) => a.order - b.order);
}

/**
 * تسويةُ النصّ العربي قبل المطابقة.
 *
 * «متأخّرًا» و«متاخرا» و«مُتَأَخِّرًا» كلمةٌ واحدة عند من يكتبها في حقل بحث، وثلاثُ
 * سلاسل مختلفة عند `includes`. فتُزال الحركات والتطويل، وتُوحَّد صور الألف والياء
 * والتاء المربوطة والهمزة — وإلا كان البحث حكرًا على من يكتب بالشكل الكامل، وهو
 * لا أحد.
 */
export function normalizeArabic(input: string): string {
  return input
    .toLowerCase()
    .replace(/[\u064B-\u0652\u0670\u0640]/g, "")
    .replace(/[\u0623\u0625\u0622\u0671]/g, "\u0627")
    .replace(/\u0649/g, "\u064A")
    .replace(/\u0629/g, "\u0647")
    .replace(/\u0624/g, "\u0648")
    .replace(/\u0626/g, "\u064A")
    .trim();
}

/**
 * بحثٌ في المفتاح والاسم والوصف والمساعدة والمرادفات وفئة الإعداد.
 *
 * مصدرُ بحث الشاشة الوحيد — لا تبني الواجهة مطابقةً ثانية فوقه.
 */
export function searchDefinitions(term: string): SettingDefinition[] {
  const needle = normalizeArabic(term);
  if (!needle) return [...SETTING_DEFINITIONS];
  return SETTING_DEFINITIONS.filter((definition) => [
    definition.key,
    definition.label,
    definition.description ?? "",
    definition.help ?? "",
    CATEGORY_LABEL[definition.category],
    ...(definition.keywords ?? []),
  ].some((piece) => normalizeArabic(piece).includes(needle)));
}

/**
 * (HR-3 / HR-4) العقود، جداول العمل، الحضور والانصراف، والإجازات — **العقد المشترك الخالص**.
 *
 * أنواع، مفردات، صلاحيات، تسميات عربية، وتحقق — بلا استيراد لـ pg أو node:fs
 * ليجوز استيراده من مكونات العميل (Next.js Client Components) والخادم معًا.
 */

import type { HrDepartment } from "./hr-shared";

/* ── ١. العقود والقوالب ──────────────────────────────────────────────────── */

export type HrContractTemplateKind =
  | "doctor_percentage"
  | "doctor_salary"
  | "doctor_hybrid"
  | "support_staff"
  | "fixed_salary"
  | "percentage"
  | "hybrid"
  | "probation"
  | "fixed";

export const HR_CANONICAL_CONTRACT_KINDS = ["doctor_percentage","doctor_salary","doctor_hybrid","support_staff"] as const;
export function hrContractCompensationKind(kind:HrContractTemplateKind):"salary"|"commission"|"salary_commission"{
  return kind==="doctor_percentage"?"commission":kind==="doctor_hybrid"?"salary_commission":"salary";
}

export interface HrContractPayWitness {
 compensationKind:string;baseSalaryMinor:number|null;salaryCurrency:string|null;salaryPeriod:string|null;commissionRatePercent:number|null;doctorPartyId:number|null;
}
export function hrContractPayMissing(p:HrContractPayWitness):string[]{
 const missing:string[]=[];
 if(!["salary","commission","salary_commission"].includes(p.compensationKind))return ["نوع الأجر"];
 if(p.compensationKind!=="commission"){
  if(p.baseSalaryMinor===null||!Number.isSafeInteger(p.baseSalaryMinor)||p.baseSalaryMinor<0)missing.push("مبلغ الراتب");
  if(!p.salaryCurrency||!["YER","SAR","USD"].includes(p.salaryCurrency))missing.push("عملة الراتب");
  if(!p.salaryPeriod||!["monthly","weekly","daily","per_shift"].includes(p.salaryPeriod))missing.push("دورية الراتب");
 }
 if(p.compensationKind!=="salary"){
  if(p.commissionRatePercent===null||!Number.isFinite(p.commissionRatePercent)||p.commissionRatePercent<0||p.commissionRatePercent>100)missing.push("نسبة الطبيب");
  if(!Number.isSafeInteger(p.doctorPartyId)||Number(p.doctorPartyId)<=0)missing.push("جهة الطبيب");
 }
 return missing;
}

export type HrContractStatus =
  | "draft"
  | "under_review"
  | "approved"
  | "active"
  | "expired"
  | "terminated";

export interface HrContractLifecycleWitness {status:HrContractStatus;approvedBy?:string|null;approvedAt?:string|null}
export function hrContractHasApproval(witness:HrContractLifecycleWitness):boolean{
  return witness.status==="approved"||witness.status==="active"||witness.status==="expired"||Boolean(witness.approvedBy||witness.approvedAt);
}
export function hrContractEditable(witness:HrContractLifecycleWitness):boolean{
  return (witness.status==="draft"||witness.status==="under_review")&&!hrContractHasApproval(witness);
}
/** Administrative approval may be explicit directly from draft. Review is
 * optional; activation always follows approval and never invents signatures. */
export function hrContractNextStatuses(witness:HrContractLifecycleWitness):readonly HrContractStatus[]{
  if((witness.status==="draft"||witness.status==="under_review")&&hrContractHasApproval(witness))return [];
  const allowed:Record<HrContractStatus,readonly HrContractStatus[]>={
    draft:["approved","under_review","terminated"],under_review:["approved","draft","terminated"],
    approved:["active","expired","terminated"],active:["expired","terminated"],expired:[],terminated:[],
  };
  return Object.prototype.hasOwnProperty.call(allowed,witness.status)?allowed[witness.status]:[];
}

export const HR_CONTRACT_TEMPLATE_LABEL: Record<HrContractTemplateKind, string> = {
  doctor_percentage: "طبيب بالعمولة (نسبة)",
  doctor_salary: "طبيب براتب ثابت",
  doctor_hybrid: "طبيب بنظام مختلط (راتب ونسبة)",
  support_staff: "عقد موظف مساند (استقبال / تمريض / إدارة)",
  fixed_salary: "عقد براتب ثابت",
  percentage: "عقد بنسبة عمولة",
  hybrid: "عقد مختلط (راتب ونسبة)",
  probation: "عقد تحت التجربة",
  fixed: "عقد محدد المدة",
};

export const HR_CONTRACT_TEMPLATE_SHORT_LABEL: Record<HrContractTemplateKind, string> = {
  doctor_percentage: "طبيب بالعمولة (نسبة)",
  doctor_salary: "طبيب براتب ثابت",
  doctor_hybrid: "طبيب مختلط (راتب ونسبة)",
  support_staff: "موظف مساند (ثابت)",
  fixed_salary: "عقد براتب ثابت",
  percentage: "عقد بنسبة عمولة",
  hybrid: "عقد مختلط (راتب ونسبة)",
  probation: "عقد تحت التجربة",
  fixed: "عقد محدد المدة",
};

export const HR_CONTRACT_STATUS_LABEL: Record<HrContractStatus, string> = {
  draft: "مسودة",
  under_review: "قيد المراجعة",
  approved: "معتمد إداريًا",
  active: "سارٍ",
  expired: "منتهٍ",
  terminated: "مُنهى",
};

/** الحالة التشغيلية الموحّدة للعقد وفق التاريخ المرجعي (توقيت العيادة). */
export type HrContractOperationalState =
  | "draft"
  | "under_review"
  | "approved_future"
  | "active_now"
  | "ended"
  | "terminated";

export const HR_CONTRACT_OPERATIONAL_STATUS_LABEL: Record<HrContractOperationalState, string> = {
  draft: "مسودة",
  under_review: "قيد المراجعة",
  approved_future: "معتمد مستقبلي",
  active_now: "سارٍ الآن",
  ended: "منتهٍ",
  terminated: "مُنهى",
};

/**
 * تصنيف تشغيلي موحّد للعقد على التاريخ المرجعي (YYYY-MM-DD):
 * - العقد «سارٍ الآن» فقط إذا كان معتمدًا أو نشطًا وبدأ سريانه ولم يتجاوز تاريخ انتهائه.
 * - العقد المعتمد بتاريخ بداية مستقبلي يُصنّف «معتمد مستقبلي» ولا يُعدّ ساريًا بعد.
 * - العقد الذي تجاوز تاريخ انتهائه يُصنّف «منتهٍ».
 */
export function classifyContractOperationalState(
  contract: { status: HrContractStatus; startDate: string; endDate: string | null },
  referenceDay: string,
): HrContractOperationalState {
  if (contract.status === "draft") return "draft";
  if (contract.status === "under_review") return "under_review";
  if (contract.status === "terminated") return "terminated";
  if (contract.status === "expired") return "ended";
  if (contract.startDate > referenceDay) return "approved_future";
  if (contract.endDate !== null && contract.endDate < referenceDay) return "ended";
  return "active_now";
}

export function isContractActiveOnDay(
  contract: { status: HrContractStatus; startDate: string; endDate: string | null },
  referenceDay: string,
): boolean {
  return classifyContractOperationalState(contract, referenceDay) === "active_now";
}

export type HrOfficialAddendumPhase = "effective_now" | "future_approved" | "ended";

export interface HrOfficialAddendumEntry<T extends { status: HrContractStatus; startDate: string; endDate: string | null } = HrContractView> {
  readonly addendum: T;
  readonly phase: HrOfficialAddendumPhase;
}

/**
 * تصفية الملاحق للطباعة الرسمية للعقد:
 * تُستبعد الملاحق المسودة أو قيد المراجعة أو المُنهاة تمامًا من النسخة الرسمية،
 * وتُميَّز الملاحق المعتمدة بين نافذ الآن ومعتمد مستقبلي (غير نافذ بعد) ومنتهٍ.
 */
export function filterOfficialContractAddenda<
  T extends { status: HrContractStatus; startDate: string; endDate: string | null },
>(addenda: readonly T[], referenceDay: string): HrOfficialAddendumEntry<T>[] {
  const result: HrOfficialAddendumEntry<T>[] = [];
  for (const addendum of addenda) {
    if (addendum.status !== "approved" && addendum.status !== "active" && addendum.status !== "expired") continue;
    const phase: HrOfficialAddendumPhase =
      addendum.status === "expired" || (addendum.endDate !== null && addendum.endDate < referenceDay)
        ? "ended"
        : addendum.startDate > referenceDay
          ? "future_approved"
          : "effective_now";
    result.push({ addendum, phase });
  }
  return result;
}

export interface HrContractCommissionPolicySnapshot {
  readonly ratePercent: number;
  readonly modeLabelAr: string;
  readonly basis: "collected_cash" | "invoiced" | "on_collection" | "on_billing";
  readonly basisLabelAr: string;
  readonly deductLabCost: boolean;
  readonly deductMaterialCost: boolean;
  readonly effectiveFrom: string | null;
  readonly customServiceCount?: number;
  readonly categoryRateCount?: number;
  readonly summaryAr: string;
  readonly capturedAt: string;
}

/** قوالب عربية قابلة للتحرير حسب الوظيفة (بلا افتراض رواتب أو ساعات عمل). */
export const HR_CONTRACT_ROLE_TEMPLATES = {
  fixed: {
    kind: "support_staff" as const,
    title: "عقد عمل موظف مساند براتب ثابت",
    clauses: [
      "1. المهام والواجبات الوظيفية: يلتزم الطرف الثاني بأداء مهام وظيفته المحددة في ملفه الوظيفي وتوجيهات الإدارة بما يحقق جودة الخدمة للمرضى.",
      "2. الدوام والانضباط: يلتزم الطرف الثاني بجدول الدوام والورديات المعتمد لدى المركز وبإثبات الحضور والانصراف وفق نظام المركز.",
      "3. الأجر والمستحقات: يستحق الطرف الثاني الراتب الأساسي الموثّق في البند المالي من هذا العقد وفق الدورية والعملة المحددة.",
      "4. السرية وخصوصية المرضى: يلتزم الطرف الثاني بالحفاظ التام على سرية بيانات المرضى والملفات الطبية والمالية أثناء العقد وبعد انتهائه.",
      "5. السريان والإنهاء: يسري العقد من تاريخ البداية المحدد، ويجوز لأي من الطرفين إنهاؤه وفق فترة الإشعار المعتمدة وبموجب إشعار مكتوب.",
    ],
  },
  doctor_pct: {
    kind: "doctor_percentage" as const,
    title: "عقد طبيب بنظام العمولة",
    clauses: [
      "1. النطاق السريري والمهني: يلتزم الطبيب بتقديم الرعاية الطبية السنية وفق الأصول المهنية وتوثيق الخطط والزيارات في النظام الإلكتروني للمركز.",
      "2. السرية وملكية السجلات: تعد ملفات المرضى والأشعة والصور السريرية سجلات خاصة بالمركز ويُحظر إفشاؤها أو نسخها خارج الإطار المصرّح به.",
      "3. ساعات التواجد والمواعيد: يلتزم الطبيب بجدول العيادة والمواعيد المنسقة مع الاستقبال وبإشعار الإدارة مسبقًا عند الاعتذار أو الإجازة.",
      "4. احتساب العمولة والخصومات: تُحتسب عمولة الطبيب حصريًا وفق سياسة العمولة المعتمدة والمؤرخة الموثّقة في البند المالي لهذا العقد، ولا يغيّر أي تعديل لاحق في السياسة المعاملات السابقة لتاريخ سريانه.",
      "5. السريان والإنهاء: يسري العقد اعتبارًا من تاريخ البدء المعتمد، مع تسوية المستحقات الفعلية حتى آخر يوم عمل عند الإنهاء وفق فترة الإشعار.",
    ],
  },
  doctor_salary: {
    kind: "doctor_salary" as const,
    title: "عقد طبيب براتب ثابت",
    clauses: [
      "1. النطاق السريري والمهني: يلتزم الطبيب بتشخيص وعلاج الحالات المسندة إليه وتوثيق كافة الإجراءات والملاحظات الطبية في ملف المريض.",
      "2. السرية وخصوصية المرضى: يلتزم الطبيب بالمحافظة الكاملة على سرية بيانات المرضى وخططهم العلاجية وسجلات المركز.",
      "3. الدوام والورديات: يلتزم الطبيب بساعات العمل الأسبوعية وجدول الورديات المعتمد في المركز.",
      "4. الراتب الثابت: يستحق الطبيب الراتب الأساسي الموثّق في البند المالي من هذا العقد دون عمولات إضافية ما لم يُبرم ملحق معتمد.",
      "5. السريان والإنهاء: يبدأ السريان في التاريخ المحدد ويخضع التجديد أو الإنهاء لفترة الإشعار الموثقة.",
    ],
  },
  hybrid: {
    kind: "doctor_hybrid" as const,
    title: "عقد طبيب بنظام مختلط (راتب وعمولة)",
    clauses: [
      "1. النطاق السريري والواجبات: يلتزم الطبيب بأداء المهام السريرية والإشرافية الموكلة إليه وتوثيق الزيارات في النظام الإلكتروني.",
      "2. السرية وحماية البيانات: يلتزم الطبيب بالسرية التامة لسجلات المرضى والبيانات المالية والإدارية للمركز.",
      "3. الدوام والالتزام بالمواعيد: يلتزم الطبيب بساعات التواجد والورديات المعتمدة في جدول المركز.",
      "4. الأجر الثابت والعمولة: يستحق الطبيب الراتب الأساسي الموثّق إضافة إلى العمولة المحتسبة وفق السياسة المؤرخة المعتمدة في البند المالي، دون تطبيق رجعي لأي تعديل لاحق.",
      "5. السريان والإنهاء: يسري العقد من تاريخ البدء المعتمد وتُسوّى المستحقات الثابتة والمحصّلة عند الإنهاء وفق فترة الإشعار.",
    ],
  },
  probation: {
    kind: "support_staff" as const,
    title: "عقد عمل خلال فترة التجربة",
    clauses: [
      "1. الغرض وفترة التجربة: يعمل الطرف الثاني تحت التجربة والتقييم المهني حتى تاريخ انتهاء فترة التجربة الموضح في هذا العقد.",
      "2. المهام والانضباط: يلتزم الطرف الثاني بأداء المهام الوظيفية المحددة والالتزام بمواعيد الدوام ولوائح المركز.",
      "3. السرية وخصوصية المرضى: يلتزم الطرف الثاني بالسرية الكاملة لكافة بيانات المرضى والعمل منذ اليوم الأول.",
      "4. الأجر خلال التجربة: يُصرف الأجر الموثّق في البند المالي طوال فترة التجربة وفق الدورية والعملة المحددة.",
      "5. التثبيت أو الإنهاء: تقرر الإدارة قبل نهاية فترة التجربة تثبيت التعاقد أو إنهاءه بإشعار مكتوب مع صرف كامل المستحقات عن أيام العمل الفعلية.",
    ],
  },
} as const;

export interface HrContractTermsPayload {
  jobDescription?: string;
  workingHoursSummary?: string;
  workingHoursPerWeek?: number | null;
  hourlyRateMinor?: number | null;
  allowances?: Array<{ name: string; amountMinor: number; currency: string; period: string }>;
  clauses?: string[];
  commissionNotes?: string;
  commissionPolicySnapshot?: HrContractCommissionPolicySnapshot | null;
  confidentialityClause?: boolean;
  administrativeDisclaimer?: string;
}

export interface HrContractView {
  id: number;
  staffId: number;
  staffName?: string;
  staffJobTitle?: string | null;
  staffDepartment?: HrDepartment;
  contractNumber: string;
  templateKind: HrContractTemplateKind;
  title: string;
  status: HrContractStatus;
  startDate: string;
  endDate: string | null;
  probationEndDate: string | null;
  noticePeriodDays: number;
  termsPayload: HrContractTermsPayload;
  compensationKind: "commission" | "salary" | "salary_commission";
  baseSalaryMinor: number | null;
  salaryCurrency: string | null;
  salaryPeriod: string | null;
  commissionRatePercent: number | null;
  doctorPartyId: number | null;
  parentContractId: number | null;
  versionNumber: number;
  addendumReason: string | null;
  approvedBy: string | null;
  approvedAt: string | null;
  signedAt: string | null;
  signedByStaff: boolean;
  signedByCenter: boolean;
  attachmentRefs: Array<{ id: string; name: string; url?: string; uploadedAt: string }>;
  notes: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/* ── ٢. جداول الدوام والورديات ───────────────────────────────────────────── */

export type HrScheduleType = "morning" | "evening" | "split" | "variable" | "night";

export const HR_SCHEDULE_TYPE_LABEL: Record<HrScheduleType, string> = {
  morning: "صباحي",
  evening: "مسائي",
  split: "فترتين (منقسم)",
  variable: "متغير",
  night: "ليلي (يعبر منتصف الليل)",
};

export const WEEK_DAYS_AR: Record<number, string> = {
  0: "الأحد",
  1: "الإثنين",
  2: "الثلاثاء",
  3: "الأربعاء",
  4: "الخميس",
  5: "الجمعة",
  6: "السبت",
};

export interface HrWorkScheduleView {
  id: number;
  staffId: number | null;
  staffName?: string | null;
  department: HrDepartment | null;
  name: string;
  scheduleType: HrScheduleType;
  effectiveFrom: string;
  effectiveTo: string | null;
  workingDays: number[];
  shiftStartTime: string;
  shiftEndTime: string;
  secondShiftStart: string | null;
  secondShiftEnd: string | null;
  gracePeriodMins: number;
  expectedDailyHours: number;
  crossesMidnight: boolean;
  isActive: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/* ── ٣. الحضور والانصراف ─────────────────────────────────────────────────── */

export type HrAttendanceStatus =
  | "present"
  | "late"
  | "early_exit"
  | "incomplete"
  | "absent"
  | "on_leave"
  | "holiday"
  | "rest_day";

export const HR_ATTENDANCE_STATUS_LABEL: Record<HrAttendanceStatus, string> = {
  present: "حاضر",
  late: "متأخر",
  early_exit: "خروج مبكر",
  incomplete: "تسجيل ناقص",
  absent: "غياب",
  on_leave: "إجازة معتمدة",
  holiday: "عطلة رسمية",
  rest_day: "راحة أسبوعية",
};

export interface HrAttendanceRecordView {
  id: number;
  staffId: number;
  staffName: string;
  staffJobTitle: string;
  department: HrDepartment;
  scheduleId: number | null;
  attendanceDate: string;
  status: HrAttendanceStatus;
  checkInRaw: string | null;
  checkOutRaw: string | null;
  checkInActual: string | null;
  checkOutActual: string | null;
  workMinutes: number;
  lateMinutes: number;
  earlyExitMinutes: number;
  overtimeMinutes: number;
  overtimeApproved: boolean;
  overtimeApprovedBy: string | null;
  overtimeApprovedAt: string | null;
  isIncomplete: boolean;
  source: "manual" | "imported" | "scheduled";
  notes: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface HrAttendanceCorrectionView {
  id: number;
  attendanceId: number;
  staffId: number;
  staffName?: string;
  fieldCorrected: "check_in" | "check_out" | "status" | "overtime" | "all";
  oldCheckIn: string | null;
  newCheckIn: string | null;
  oldCheckOut: string | null;
  newCheckOut: string | null;
  oldStatus: string | null;
  newStatus: string | null;
  reason: string;
  requestedBy: string;
  approvedBy: string | null;
  approvedAt: string | null;
  status: "pending" | "approved" | "rejected";
  decisionReason: string | null;
  createdAt: string;
}

/* ── ٤. الإجازات والأرصدة ────────────────────────────────────────────────── */

export type HrLeaveTypeCode =
  | "annual"
  | "sick"
  | "unpaid"
  | "emergency"
  | "maternity"
  | "paternity"
  | "holiday";

export type HrLeaveRequestStatus = "pending" | "under_review" | "approved" | "rejected" | "cancelled";

export const HR_LEAVE_TYPE_LABEL: Record<HrLeaveTypeCode, string> = {
  annual: "إجازة سنوية",
  sick: "إجازة مرضية",
  unpaid: "إجازة بدون راتب",
  emergency: "إجازة طارئة",
  maternity: "إجازة أمومة",
  paternity: "إجازة أبوة",
  holiday: "عطلة رسمية",
};

export const HR_LEAVE_STATUS_LABEL: Record<HrLeaveRequestStatus, string> = {
  pending: "قيد الانتظار",
  under_review: "قيد المراجعة",
  approved: "مقبولة",
  rejected: "مرفوضة",
  cancelled: "ملغاة",
};

export interface HrLeaveBalanceView {
  id: number;
  staffId: number;
  staffName?: string;
  leaveTypeCode: HrLeaveTypeCode;
  leaveTypeName?: string;
  year: number;
  allocatedDays: number;
  carriedOverDays: number;
  usedDays: number;
  pendingDays: number;
  availableDays: number; // allocated + carriedOver - used - pending
  effectiveFrom: string;
  effectiveTo: string;
  updatedAt: string;
}

export interface HrLeaveRequestView {
  id: number;
  staffId: number;
  staffName: string;
  staffJobTitle: string;
  department: HrDepartment;
  leaveTypeCode: HrLeaveTypeCode;
  leaveTypeName?: string;
  startDate: string;
  endDate: string;
  daysCount: number;
  isPartialDay: boolean;
  partialHours: number | null;
  reason: string;
  status: HrLeaveRequestStatus;
  decisionBy: string | null;
  decisionAt: string | null;
  decisionReason: string | null;
  attachmentRefs: Array<{ id: string; name: string; url?: string }>;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/* ── حسابات الدوام وساعات التأخير والورديات ──────────────────────────────── */

export interface ShiftCalculation {
  workMinutes: number;
  lateMinutes: number;
  earlyExitMinutes: number;
  overtimeMinutes: number;
  isIncomplete: boolean;
  status: HrAttendanceStatus;
}

/**
 * احتساب ساعات العمل الدقيقة لوردية (تدعم الورديات التي تعبر منتصف الليل).
 */
export function calculateShiftAttendance(params: {
  checkIn: Date | null;
  checkOut: Date | null;
  scheduledStart: string; // "HH:MM"
  scheduledEnd: string;   // "HH:MM"
  graceMins: number;
  crossesMidnight: boolean;
  timeZone?: string;
}): ShiftCalculation {
  if (!params.checkIn || !params.checkOut) {
    return {
      workMinutes: 0,
      lateMinutes: 0,
      earlyExitMinutes: 0,
      overtimeMinutes: 0,
      isIncomplete: Boolean(params.checkIn || params.checkOut),
      status: params.checkIn || params.checkOut ? "incomplete" : "absent",
    };
  }

  const [startH, startM] = params.scheduledStart.split(":").map(Number);
  const [endH, endM] = params.scheduledEnd.split(":").map(Number);

  // حساب دقيقة البداية والنهاية من بداية اليوم
  const schedStartMin = startH * 60 + startM;
  let schedEndMin = endH * 60 + endM;
  if (params.crossesMidnight || schedEndMin <= schedStartMin) {
    schedEndMin += 24 * 60; // اليوم التالي
  }

  const minutes = (date: Date) => {
    if (!params.timeZone) return date.getHours()*60+date.getMinutes();
    const p = Object.fromEntries(new Intl.DateTimeFormat("en",{timeZone:params.timeZone,hour:"2-digit",minute:"2-digit",hourCycle:"h23"}).formatToParts(date).map(p=>[p.type,p.value]));
    return Number(p.hour)*60+Number(p.minute);
  };
  let actualInMin = minutes(params.checkIn);
  // A first punch after midnight still belongs to the overnight window that
  // began the previous clinic day. Duration is measured from real instants.
  if (schedEndMin >= 1440 && actualInMin <= endH * 60 + endM) actualInMin += 1440;
  const workMinutes = Math.max(0, Math.round((params.checkOut.getTime()-params.checkIn.getTime())/60000));
  const actualOutMin = actualInMin + workMinutes;

  // حساب التأخير (مع فترة السماح)
  let lateMinutes = 0;
  if (actualInMin > schedStartMin + params.graceMins) {
    lateMinutes = actualInMin - schedStartMin;
  }

  // حساب الخروج المبكر
  let earlyExitMinutes = 0;
  if (actualOutMin < schedEndMin) {
    earlyExitMinutes = schedEndMin - actualOutMin;
  }

  // حساب الساعات الإضافية (بعد انتهاء الوردية المجدولة)
  let overtimeMinutes = 0;
  if (actualOutMin > schedEndMin) {
    overtimeMinutes = actualOutMin - schedEndMin;
  }

  let status: HrAttendanceStatus = "present";
  if (lateMinutes > 0) {
    status = "late";
  } else if (earlyExitMinutes > 0) {
    status = "early_exit";
  }

  return {
    workMinutes,
    lateMinutes,
    earlyExitMinutes,
    overtimeMinutes,
    isIncomplete: false,
    status,
  };
}

/* ── تسميات متوافقة مع واجهات العرض السابقة ─────────────────────────────── */
export const HR_CONTRACT_STATUS_LABELS = HR_CONTRACT_STATUS_LABEL;
export const HR_CONTRACT_KIND_LABELS = HR_CONTRACT_TEMPLATE_LABEL;
export type HrContractKind = HrContractTemplateKind;
export const HR_ATTENDANCE_STATUS_LABELS = HR_ATTENDANCE_STATUS_LABEL;
export const HR_LEAVE_STATUS_LABELS = HR_LEAVE_STATUS_LABEL;
export type HrLeaveStatus = HrLeaveRequestStatus;

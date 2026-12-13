import { NextResponse } from "next/server";
import { JSON_BODY_LIMIT_BYTES } from "@/lib/security-limits";
import { bodyErrorResponse, readJsonBody } from "@/lib/http-body";
import { createLabOrder, findLegacyUserByUsernameReadOnlySnapshot, getSettings, labCountsWith, listLabNamesWith, listLabOrdersWith, listLabServices, listLabServicesWith, withLabReadSnapshot, listParties, recordAudit } from "@/lib/db";
import { DEFAULT_LAB_DAYS, PENDING_LAB_NAME, labToothInputProblem, parseLabTeeth } from "@/lib/lab";
import { LabOrderPricingConflict } from "@/lib/lab-order-pricing";
import { canDoctorViewCostPrices } from "@/lib/doctor-permissions";
import { isCurrency, parseAmount, type Currency, CLINIC_BASE_CURRENCY } from "@/lib/money";
import { toWhatsAppNumber } from "@/lib/reminders";
import { rateFromSettings } from "@/lib/settings";
import { addDays, clinicDateString } from "@/lib/schedule";
import { requireSession } from "@/lib/session";
import { CLINIC_ZONE_FALLBACK } from "@/lib/clinicZone";

import { parseLabShadeSpecification } from "@/lib/lab-shades";
import { hasLiveCapability, resolveLiveStaffAccess } from "@/lib/staff-access-server";
import { selectRequestStaffEnvelope } from "@/lib/staff-session-admission";
import { NO_STORE, canonicalPatientReadFailure } from "@/lib/canonical-patient-http";
import { CanonicalLabReadRefusal, clinicalLabOrder, readCanonicalLabOrders } from "@/lib/canonical-lab-reads";
import { CanonicalLabCreateRefusal, commandCanonicalLabCreate } from "@/lib/canonical-lab-create";

export const dynamic = "force-dynamic";

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const denied = () =>
  NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401 });

export async function GET(request: Request) {
  /* M2 slice 66: clinical.lab.view inside the patient scope, the money group only with
     finance.cost-prices.view, in one owning snapshot; never the legacy session. */
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  if (selected.kind === "canonical") {
    try {
      return NextResponse.json(await readCanonicalLabOrders(selected.handle, new URL(request.url).searchParams), { headers: NO_STORE });
    } catch (error) {
      if (error instanceof CanonicalLabReadRefusal) return NextResponse.json({ code: error.code, message: error.message }, { status: error.status, headers: NO_STORE });
      return canonicalPatientReadFailure(error, "تعذّر تحميل أعمال المختبر.");
    }
  }
  const session = await requireSession();
  if (!session) return denied();
  const url = new URL(request.url);
  const summaryOnly = url.searchParams.get("summary") === "1";
  const patientIdRaw = url.searchParams.get("patientId");
  const patientId = patientIdRaw ? Number(patientIdRaw) : null;
  // Keep the existing nonzero-integer filter contract, including invalid-ID fallback.
  const patientFilter = patientId && Number.isInteger(patientId) ? patientId : null;
  // patient_id is a PostgreSQL INTEGER. These IDs previously matched no rows;
  // do not turn them into a database overflow now that filtering happens in SQL.
  const patientOutOfRange = patientFilter !== null
    && (patientFilter < -2_147_483_648 || patientFilter > 2_147_483_647);
  const withServices = url.searchParams.get("services") === "1";

  try {
    return await withLabReadSnapshot(async client => {
      const access = await resolveLiveStaffAccess(session, client);
      if (!access?.effective["lab.orders.view"] || (access.patientScope !== "all"
        && (access.patientScope !== "own" || !access.clinicianPartyId))) {
        return NextResponse.json({ message: "لا تملك صلاحية عرض أوامر المختبر ضمن هذا النطاق." }, { status: 403, headers: NO_STORE });
      }
      const clinician = access.patientScope === "own" ? access.clinicianPartyId : null;
      if (summaryOnly) {
        return NextResponse.json(await labCountsWith(client, undefined, clinician), { headers: NO_STORE });
      }
      let costs = access.effective["lab.pricing.view"] === true;
      if (costs && session.role === "doctor" && access.overrides["lab.pricing.view"] !== true) {
        const user = await findLegacyUserByUsernameReadOnlySnapshot(session.username, client);
        costs = canDoctorViewCostPrices(user?.permissions, session.role);
      }
      const rawOrders = patientOutOfRange ? [] : await listLabOrdersWith(client, patientFilter === null ? undefined : { patientId: patientFilter }, clinician);
      const orders = costs ? rawOrders : rawOrders.map(order => ({ ...clinicalLabOrder(order), costMinor: null, costCurrency: null }));
      const labs = await listLabNamesWith(client, clinician);
      const labServices = withServices ? await listLabServicesWith(client, false, clinician) : undefined;
      return NextResponse.json({ orders, labs, ...(withServices ? { labServices } : {}) }, { headers: NO_STORE });
    });
  } catch {
    return NextResponse.json({ message: "تعذّر تحميل أعمال المختبر." }, { status: 500 });
  }
}

export async function POST(request: Request) {
  /* M2 slice 68: clinical.lab.order inside the patient scope, with a request key that
     prevents duplicates; money and posting fields refused; never the legacy session. */
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  if (selected.kind === "canonical") {
    let body: unknown;
    try { body = await readJsonBody(request, JSON_BODY_LIMIT_BYTES); } catch (error) { const bounded = bodyErrorResponse(error); if (bounded) return bounded;
      return NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
    }
    const source = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
    try {
      const result = await commandCanonicalLabCreate(selected.handle, source);
      return NextResponse.json(result, { status: result.replayed ? 200 : 201, headers: NO_STORE });
    } catch (error) {
      if (error instanceof CanonicalLabCreateRefusal) {
        return NextResponse.json({ code: error.code, message: error.message, ...(error.field ? { field: error.field } : {}) }, { status: error.status, headers: NO_STORE });
      }
      return canonicalPatientReadFailure(error, "تعذّر حفظ العمل. أعد المحاولة.");
    }
  }
  const session = await requireSession();
  if (!session) return denied();
  if (!(await hasLiveCapability(session, "lab.orders.create"))) {
    return NextResponse.json({ message: "لا تملك صلاحية إنشاء أوامر المختبر." }, { status: 403 });
  }
  let body: unknown;
  try { body = await readJsonBody(request, JSON_BODY_LIMIT_BYTES); } catch (error) { const bounded = bodyErrorResponse(error); if (bounded) return bounded;
    return NextResponse.json({ message: "طلب غير صالح." }, { status: 400 });
  }
  const source = (body ?? {}) as Record<string, unknown>;

  const patientId = Number(source.patientId);
  if (!Number.isInteger(patientId) || patientId <= 0) {
    return NextResponse.json({ message: "اختر المريض أولًا." }, { status: 400 });
  }

  /*
   * الطلب السياقي من الإجراء (§١٩): طبيبُ التاج نفّذ الإجراء فيريد طلب المختبر
   * من الزيارة نفسها — بلا نموذج ولا اسم مختبر. يُنشأ «لم يُرسل بعد»، ومن يعمل
   * مع المختبر يكمله من لوحة الأعمال. تاريخه اليوم ومهلته الافتراضية أسبوعًا.
   */
  const visitIdRaw = Number(source.visitId);
  const visitId = Number.isInteger(visitIdRaw) && visitIdRaw > 0 ? visitIdRaw : null;
  const toothCodeRaw = Number(source.toothCode);
  const toothCode = Number.isInteger(toothCodeRaw) && toothCodeRaw > 0 ? toothCodeRaw : null;
  const quickNeeded = source.status === "needed" && visitId !== null;

  const workType = typeof source.workType === "string" ? source.workType.trim() : "";
  if (!workType || workType.length > 80) {
    return NextResponse.json({ message: "اختر نوع العمل." }, { status: 400 });
  }

  const todayISO = clinicDateString(new Date(), CLINIC_ZONE_FALLBACK);

  let labName: string;
  let sentDate: string;
  let dueDate: string;
  if (quickNeeded) {
    labName = PENDING_LAB_NAME;
    sentDate = todayISO;
    dueDate = addDays(todayISO, DEFAULT_LAB_DAYS);
  } else {
    labName = typeof source.labName === "string" ? source.labName.trim() : "";
    if (!labName || labName.length > 80) {
      return NextResponse.json({ message: "اكتب اسم المختبر." }, { status: 400 });
    }
    sentDate = typeof source.sentDate === "string" ? source.sentDate : "";
    dueDate = typeof source.dueDate === "string" ? source.dueDate : "";
    if (!DATE_PATTERN.test(sentDate) || !DATE_PATTERN.test(dueDate)) {
      return NextResponse.json({ message: "تاريخ غير صالح." }, { status: 400 });
    }
    // موعد تسليم قبل الإرسال يجعل العمل «متأخرًا» لحظة إنشائه، فيسمّم قائمة المتأخر كلها.
    if (dueDate < sentDate) {
      return NextResponse.json({ message: "موعد التسليم قبل تاريخ الإرسال." }, { status: 400 });
    }
  }

  let labPhone: string | null = null;
  if (typeof source.labPhone === "string" && source.labPhone.trim()) {
    labPhone = toWhatsAppNumber(source.labPhone) ?? source.labPhone.trim().slice(0, 30);
  }

  const details = typeof source.details === "string" && source.details.trim()
    ? source.details.trim().slice(0, 300) : null;
  const note = typeof source.note === "string" && source.note.trim()
    ? source.note.trim().slice(0, 300) : null;

  // تكلفة العمل اختيارية، لكن متى ذُكرت لزم معها المختبر المسجّل: تكلفةٌ بلا جهة
  // لا تصير التزامًا يُطالَب به، فتظهر العيادة رابحة وهي مدينة.
  const settings = await getSettings();
  // (TD-05) الأساس دستوري من الكود — والإعدادات لأسعار الصرف.
  const base = CLINIC_BASE_CURRENCY;

  const partyIdRaw = Number(source.partyId);
  const labParties = new Set((await listParties("lab")).map((party) => party.id));
  const partyId = Number.isInteger(partyIdRaw) && labParties.has(partyIdRaw) ? partyIdRaw : null;

  let costMinor: number | null = null;
  let costCurrency: Currency | null = null;
  let exchangeRate = 1;
  if (source.cost !== undefined && String(source.cost).trim() !== "") {
    costCurrency = isCurrency(source.costCurrency) ? source.costCurrency : base;
    costMinor = parseAmount(String(source.cost), costCurrency);
    if (costMinor === null || costMinor <= 0) {
      return NextResponse.json({ message: "اكتب تكلفة صحيحة أو اتركها فارغة." }, { status: 400 });
    }
    if (!partyId) {
      return NextResponse.json(
        { message: "اختر المختبر من قائمة الجهات لتُسجَّل التكلفة عليه." },
        { status: 400 },
      );
    }
    const rate = rateFromSettings(settings, costCurrency, base);
    if (rate === null) {
      return NextResponse.json({ message: "سعر الصرف غير مضبوط في الإعدادات." }, { status: 409 });
    }
    exchangeRate = rate;
  }

  // الترحيل المحاسبي عند الإنشاء: بند المصروف وحساباه وحالة الترحيل —
  // من نموذج الإرسال للمختبر (المسؤول المالي يحدد البند قبل الإرسال).
  const expenseCategoryIdRaw = Number(source.expenseCategoryId);
  const expenseCategoryId = Number.isInteger(expenseCategoryIdRaw) && expenseCategoryIdRaw > 0
    ? expenseCategoryIdRaw : null;
  const expenseAccountCode = typeof source.expenseAccountCode === "string" && source.expenseAccountCode.trim()
    ? source.expenseAccountCode.trim().slice(0, 10) : null;
  const payableAccountCode = typeof source.payableAccountCode === "string" && source.payableAccountCode.trim()
    ? source.payableAccountCode.trim().slice(0, 10) : null;
  const isPosted = source.isPosted !== undefined ? Boolean(source.isPosted) : true;

  const toothNumbers = typeof source.toothNumbers === "string" ? source.toothNumbers.trim() : null;
  const toothProblem = labToothInputProblem(toothNumbers, workType);
  if (toothProblem) return NextResponse.json({ message: toothProblem }, { status: 400 });
  const shadeResult = parseLabShadeSpecification(source.shadeSpecification ?? null, Object.keys(parseLabTeeth(toothNumbers)).map(Number));
  if (!shadeResult.ok) return NextResponse.json({ message: shadeResult.error }, { status: 400 });
  if (typeof source.shade === "string" && source.shade.length > 30) return NextResponse.json({ message: "رمز اللون العام أطول من الحد المسموح." }, { status: 400 });
  const submittedDoctorId = source.doctorId == null || source.doctorId === "" ? null : Number(source.doctorId);
  if (submittedDoctorId !== null && (!Number.isSafeInteger(submittedDoctorId) || submittedDoctorId <= 0)) {
    return NextResponse.json({ message: "اختر طبيبًا صحيحًا للإرسالية." }, { status: 400 });
  }
  const boundDoctorId = session.role === "doctor" && typeof session.partyId === "number" && session.partyId > 0 ? session.partyId : null;
  if (session.role === "doctor" && submittedDoctorId !== null && submittedDoctorId !== boundDoctorId) {
    return NextResponse.json({ message: "لا يمكن إرسال العمل باسم طبيب آخر من هذا الحساب." }, { status: 403 });
  }
  const doctorId = session.role === "doctor" ? boundDoctorId : submittedDoctorId;
  if (!quickNeeded && doctorId === null) {
    return NextResponse.json({ message: "حدّد الطبيب المعالج قبل إرسال العمل إلى المختبر." }, { status: 400 });
  }

  try {
    if (doctorId !== null) {
      const doctors = await listParties("doctor");
      if (!doctors.some(doctor => doctor.id === doctorId && doctor.kind === "doctor" && doctor.isActive)) {
        return NextResponse.json({ message: "الطبيب غير متاح أو غير نشط؛ حدّد طبيبًا نشطًا." }, { status: 409 });
      }
    }
    const selectedLabServiceId = Number(source.labServiceId);
    if (Number.isSafeInteger(selectedLabServiceId) && selectedLabServiceId > 0) {
      const selectedService = (await listLabServices()).find(service => service.id === selectedLabServiceId && service.isActive);
      if (!selectedService) return NextResponse.json({ message: "خدمة المختبر غير متاحة؛ أعد اختيار الخدمة." }, { status: 409 });
      const serviceProblem = labToothInputProblem(toothNumbers, selectedService.name, selectedService.code);
      if (serviceProblem) return NextResponse.json({ message: serviceProblem }, { status: 400 });
    }
    const created = await createLabOrder({
      patientId, labName, labPhone, workType, details, sentDate, dueDate, note,
      partyId, costMinor, costCurrency, baseCurrency: base, exchangeRate,
      createdBy: session.username,
      visitId, toothCode,
      source: source.source === "auto" ? "auto" : "manual",
      status: quickNeeded ? "needed" : "sent",
      /* المختبرات السنية V2: الحقول السريرية الموسّعة — تُقرأ إن وُجدت وصفتها. */
      labServiceId: Number.isInteger(Number(source.labServiceId)) && Number(source.labServiceId) > 0
        ? Number(source.labServiceId) : null,
      doctorId,
      toothNumbers,
      shadeSpecification: shadeResult.value,
      shade: typeof source.shade === "string" ? source.shade.slice(0, 30) : null,
      stumpShade: typeof source.stumpShade === "string" ? source.stumpShade.slice(0, 30) : null,
      priority: source.priority === "urgent" || source.priority === "rush" ? source.priority : "normal",
      impressionType: source.impressionType === "digital_scan" || source.impressionType === "alginate"
        || source.impressionType === "silicone" || source.impressionType === "other"
        ? source.impressionType : "physical",
      technicianName: typeof source.technicianName === "string" && source.technicianName.trim()
        ? source.technicianName.trim().slice(0, 80) : null,
      actorRole: session.role,
      /* الترحيل المحاسبي (بنود المصروفات): البند يحدد الحساب إن غاب الصريح. */
      expenseCategoryId,
      expenseAccountCode,
      payableAccountCode,
      isPosted,
      requiresTryIn: typeof source.requiresTryIn === "boolean" ? source.requiresTryIn : null,
      custodyNurseUserId: Number.isSafeInteger(Number(source.custodyNurseUserId)) && Number(source.custodyNurseUserId) > 0 ? Number(source.custodyNurseUserId) : null,
      coordinatorUserId: Number.isSafeInteger(Number(source.coordinatorUserId)) && Number(source.coordinatorUserId) > 0 ? Number(source.coordinatorUserId) : null,
      closingDoctorUserId: Number.isSafeInteger(Number(source.closingDoctorUserId)) && Number(source.closingDoctorUserId) > 0 ? Number(source.closingDoctorUserId) : null,
    });
    if (!created) {
      // الفهرس الفريد: سنّ واحد في الزيارة طلبٌ واحد — سؤال ثانٍ للسنّ نفسه ليس خطأ
      // خادم بل عملٌ مسجّل سلفًا.
      if (visitId && toothCode) {
        return NextResponse.json(
          { message: "طلب مختبر مسجَّل سلفًا لهذا السن في هذه الزيارة." },
          { status: 409 },
        );
      }
      return NextResponse.json({ message: "تعذّر حفظ العمل." }, { status: 500 });
    }
    // (TD-06) أمر المختبر يحمل تكلفةً على الذمم — يُسجَّل من أنشأه كما يُسجَّل من مساعد AI.
    await recordAudit({
      action: "lab_order.create", entity: "lab_order", entityId: String(created.id),
      entityLabel: `أمر معمل: ${created.patientName} (${created.labName})`,
      details: {
        العمل: created.workType, الموعد: created.dueDate, المصدر: source.source === "auto" ? "auto" : "manual",
        // التكلفة المحسومة فعلًا (قد تُشتق من جدول تسعير المختبر حين لا تُرسَل صراحةً).
        ...(created.costMinor != null ? { التكلفة: created.costMinor, العملة: created.costCurrency ?? null } : {}),
      },
      actor: session.username, actorRole: session.role,
    });
    return NextResponse.json(created, { status: 201 });
  } catch (error) {
    if (error instanceof LabOrderPricingConflict) {
      return NextResponse.json({ code: error.code, message: error.message }, { status: 409 });
    }
    // المريض المحذوف أو غير الموجود يسقط على قيد المفتاح الأجنبي.
    return NextResponse.json({ message: "تعذّر حفظ العمل. تأكد من المريض وأعد المحاولة." }, { status: 500 });
  }
}

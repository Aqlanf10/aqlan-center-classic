import { NextResponse } from "next/server";
import { CLINIC_BASE_CURRENCY } from "@/lib/money";
import {
  CLINIC_TIME_ZONE,
  getSettings,
  listPatientPlans,
  listPatientPlannedVisits,
} from "@/lib/db";
import { clinicDateString } from "@/lib/schedule";
import { canHandleMoney } from "@/lib/roles";
import { requireSession } from "@/lib/session";
import { canAccessPatient, canViewPatientMoney } from "@/lib/patient-access";
import { withoutPlanPayments } from "@/lib/plan-payment-projection";
import { projectPlannedVisitRebooking } from "@/lib/planned-visit-projection";
import { selectRequestStaffEnvelope } from "@/lib/staff-session-admission";
import { NO_STORE, canonicalPatientReadFailure } from "@/lib/canonical-patient-http";
import { canonicalPlanPatientId, readCanonicalClinicalPlans, CanonicalPlanReadRefusal } from "@/lib/canonical-plan-reads";


export const dynamic = "force-dynamic";

const idFrom = async (context: { params: Promise<{ id: string }> }) => {
  const { id } = await context.params;
  const value = Number(id);
  return Number.isInteger(value) && value > 0 ? value : null;
};

/**
 * خطط علاج المريض كما يحتاجها ملفه — لكل الأدوار.
 *
 * كان المسار الوحيد للخطط `/api/plans` محجوزًا لصاحبي المال، فلا يرى الطبيب خطة
 * مريضه وهو الذي يكتبها وينفّذها — وملف المريض كان يطلب هذا المسار فيصمت (٤٠٤)
 * وتبقى بطاقة «الخطة النشطة» فارغة إلى الأبد. هذا المسار يصلحهما معًا:
 *
 * - الطبيب يرى البنود والجلسات والزيارات المخطَّطة وقصة العمل (أُنجز/بقي) —
 *   وكلٌّ ما هو مالي (أقساط، مدفوع، متأخر) يُسلب في الخادم إلا بإذن.
 */
export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  if (selected.kind === "canonical") {
    try {
      const patientId = canonicalPlanPatientId((await context.params).id, new URL(_request.url).searchParams);
      return NextResponse.json(await readCanonicalClinicalPlans(selected.handle, patientId), { headers: NO_STORE });
    } catch (error) {
      if (error instanceof CanonicalPlanReadRefusal) return NextResponse.json({ code: error.code, message: error.message }, { status: 409, headers: NO_STORE });
      return canonicalPatientReadFailure(error, "تعذّر تحميل الخطط السريرية؛ لم تُعتبر القائمة فارغة.");
    }
  }

  const session = await requireSession();
  if (!session) {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401 });
  }
  const patientId = await idFrom(context);
  if (!patientId) return NextResponse.json({ message: "رقم ملف غير صالح." }, { status: 400 });
  if (session.role === "reception") {
    return NextResponse.json(
      { message: "استخدم الاتفاقات المالية في حساب المريض." },
      { status: 403, headers: { "Cache-Control": "private, no-store" } },
    );
  }
  if (!(await canAccessPatient(session, patientId, session.role === "doctor" ? "canViewPlans" : undefined))) {
    return NextResponse.json({ message: "غير مصرّح لك بالاطلاع على خطط هذا المريض." }, { status: 403 });
  }

  try {
    const today = clinicDateString(new Date(), CLINIC_TIME_ZONE);
    const settings = await getSettings();
    // (TD-05) الأساس دستوري من الكود — والإعدادات لصلاحية رؤية الطبيب للمالية.
    const base = CLINIC_BASE_CURRENCY;
    const doctorSeesMoney =
      session.role === "doctor" && settings["workflow.doctor_financial_view"] === "true";
    // Preserve the legacy global restriction as well as the per-doctor deny.
    // The global switch is not a grant of patient-payment permission.
    const maySeeFinancial = (canHandleMoney(session.role) || doctorSeesMoney)
      && await canViewPatientMoney(session, patientId);

    const [plans, plannedVisits] = await Promise.all([
      listPatientPlans(patientId, today),
      listPatientPlannedVisits(patientId),
    ]);

    const visiblePlans = maySeeFinancial
      ? plans
      : plans.map((plan) => withoutPlanPayments(plan));

    return NextResponse.json({
      plans: visiblePlans,
      plannedVisits: plannedVisits.map(visit => projectPlannedVisitRebooking(visit, session)),
      today,
      baseCurrency: base === "SAR" || base === "USD" || base === "YER" ? base : "YER",
      canSeeFinancial: maySeeFinancial,
    });
  } catch {
    return NextResponse.json({ message: "تعذّر تحميل خطط المريض." }, { status: 500 });
  }
}

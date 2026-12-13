import { NextResponse } from "next/server";
import { CLINIC_TIME_ZONE, getSettings, patientWorkflow } from "@/lib/db";
import { clinicDateString } from "@/lib/schedule";
import { canHandleMoney } from "@/lib/roles";
import { requireSession } from "@/lib/session";
import { canAccessPatient } from "@/lib/patient-access";
import { HTTP_PERMISSIONS } from "@/lib/http-permissions";
import { projectPlannedVisitRebooking } from "@/lib/planned-visit-projection";
import { canonicalPatientGet } from "@/lib/canonical-patient-http";
import { readCanonicalPatientWorkflow } from "@/lib/canonical-patient-reads";


export const dynamic = "force-dynamic";

const idFrom = async (context: { params: Promise<{ id: string }> }) => {
  const { id } = await context.params;
  const value = Number(id);
  return Number.isInteger(value) && value > 0 ? value : null;
};

/**
 * ملخص رحلة المريض — الاستعلام الوحيد الذي يحتاجه رأس ملف المريض.
 *
 * يجيب عن سؤالين: «ما وضع هذا المريض؟» و«ما المطلوب مني الآن؟» — من دون تحميل
 * الأشعة والسيفالو والمعمل والمواد بكامل تفاصيلها في أول فتح (المواصفة §٤٨:
 * Summary APIs ثم Lazy Load).
 *
 * والمال هنا يُفحص في الخادم: من لا يملك رؤيته (الطبيب افتراضيًا) يصله الملخص
 * بلا أرصدة — إخفاء الزر في الشاشة ليس منعًا (المواصفة §٣٦).
 */
export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  // Canonical identity (M2 slice 6): projection by grant and scope, never by role label.
  const canonical = await canonicalPatientGet((await context.params).id, readCanonicalPatientWorkflow, "تعذّر تحميل ملخص المريض.");
  if (canonical) return canonical;

  const session = await requireSession();
  if (!session) {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401 });
  }
  if (session.role === "reception") {
    return NextResponse.json(
      { message: "استخدم ملخص الاستقبال لهذا المريض." },
      { status: 403, headers: { "Cache-Control": "private, no-store" } },
    );
  }
  const patientId = await idFrom(context);
  if (!patientId) return NextResponse.json({ message: "رقم ملف غير صالح." }, { status: 400 });

  // عزل الطبيب (§٣٩): مرضاه فقط — الفحص في الخادم قبل أي استعلام مالي.
  if (!(await canAccessPatient(session, patientId))) {
    return NextResponse.json({ message: "هذا الملف ليس من مرضاك." }, { status: 403 });
  }

  try {
    const today = clinicDateString(new Date(), CLINIC_TIME_ZONE);
    const summary = await patientWorkflow(patientId, today);
    if (!summary.patient) {
      return NextResponse.json({ message: "لا يوجد مريض بهذا الرقم." }, { status: 404 });
    }

    // Match the Cases route's existing role gate; the same patient guard already ran above.
    // A workflow-only role does not gain clinical case disclosure through this projection.
    const caseAccess = HTTP_PERMISSIONS["/api/patients/[id]/cases"].GET;
    const canSeeCases = Array.isArray(caseAccess) && caseAccess.includes(session.role);
    const caseProjection = { assessmentCases: canSeeCases ? summary.assessmentCases : [],
      legacyCases: canSeeCases ? summary.legacyCases : [] };
    const settings = await getSettings();
    const doctorSeesMoney =
      session.role === "doctor" && settings["workflow.doctor_financial_view"] === "true";
    const maySeeFinancial = canHandleMoney(session.role) || doctorSeesMoney;

    /* (P0-F) المساعد السريري: رأس الملف بلا خطط ولا أسعار ولا مواعيد ولا زيارات مخطّطة —
       يرى المريض وتنبيهاته وزيارته الجارية فقط. */
    if (session.role === "assistant") {
      return NextResponse.json({
        ...summary,
        ...caseProjection,
        today,
        timeZone: CLINIC_TIME_ZONE,
        nextAppointment: null,
        plannedVisits: [],
        activePlans: [],
        financial: null,
        canSeeFinancial: false,
      });
    }

    return NextResponse.json({
      ...summary,
      ...caseProjection,
      today,
      timeZone: CLINIC_TIME_ZONE,
      plannedVisits: summary.plannedVisits.map(visit => projectPlannedVisitRebooking(visit, session)),
      financial: maySeeFinancial ? summary.financial : null,
      canSeeFinancial: maySeeFinancial,
    });
  } catch {
    return NextResponse.json({ message: "تعذّر تحميل ملخص المريض." }, { status: 500 });
  }
}

import { NextResponse } from "next/server";
import { canonicalPatientPrescriptionsGet } from "@/lib/canonical-clinical-remaining";
import { listPatientPrescriptions, prescribedBefore } from "@/lib/db";
import { canAccessPatient } from "@/lib/patient-access";
import { requireSession } from "@/lib/session";
import { hasLiveCapability } from "@/lib/staff-access-server";

export const dynamic = "force-dynamic";

/**
 * وصفات المريض واقتراحاتها — للطبيب والمدير والمصرّح لهم.
 */
export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  const canonical = await canonicalPatientPrescriptionsGet((await context.params).id);
  if (canonical) return canonical;
  const session = await requireSession();
  if (!session) {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401 });
  }
  if (!(await hasLiveCapability(session, "clinical.prescriptions.view"))) {
    return NextResponse.json({ message: "لا تملك صلاحية عرض الوصفات الطبية." }, { status: 403 });
  }

  const { id: rawId } = await context.params;
  const patientId = Number(rawId);
  if (!Number.isInteger(patientId) || patientId <= 0) {
    return NextResponse.json({ message: "رقم الملف غير صالح." }, { status: 400 });
  }
  if (!(await canAccessPatient(session, patientId))) {
    return NextResponse.json({ message: "غير مصرّح لك بالوصول إلى وصفات هذا المريض." }, { status: 403 });
  }

  try {
    const [prescriptions, suggestions] = await Promise.all([
      listPatientPrescriptions(patientId),
      prescribedBefore(patientId),
    ]);
    return NextResponse.json({ prescriptions, suggestions });
  } catch {
    return NextResponse.json({ message: "تعذّرت قراءة الوصفات." }, { status: 500 });
  }
}

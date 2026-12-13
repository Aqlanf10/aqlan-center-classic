import { NextResponse } from "next/server";
import { NO_STORE } from "@/lib/canonical-patient-http";
import { handleHrOnboardingGet, handleHrOnboardingPost } from "@/lib/hr-stage3-route-handlers";
import { requireSession } from "@/lib/session";
import { currentStaffEntryMode } from "@/lib/staff-entry-mode";
import { selectRequestStaffEnvelope } from "@/lib/staff-session-admission";

export const dynamic = "force-dynamic";

export async function GET() {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind === "legacy" && (await currentStaffEntryMode()) === "canonical") {
    return NextResponse.json(
      {
        code: "ready_account_create_requires_b2",
        message: "هذا المسار يتطلب جلسة الهوية الموحّدة المختومة (B2).",
      },
      { status: 403, headers: NO_STORE },
    );
  }
  if (selected.kind !== "canonical" && !(await requireSession())) {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  return handleHrOnboardingGet();
}

export async function POST(request: Request) {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind === "legacy" && (await currentStaffEntryMode()) === "canonical") {
    return NextResponse.json(
      {
        code: "ready_account_create_requires_b2",
        message: "إنشاء الحسابات في وضع الهوية المختومة محجوز لمسار B2 بجلسة موحّدة مصرح بها.",
      },
      { status: 409, headers: NO_STORE },
    );
  }
  if (selected.kind !== "canonical" && !(await requireSession())) {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  return handleHrOnboardingPost(request);
}

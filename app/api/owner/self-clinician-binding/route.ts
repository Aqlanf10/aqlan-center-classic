import { NextResponse } from "next/server";
import { NO_STORE } from "@/lib/canonical-patient-http";
import {
  handleOwnerSelfClinicianBindingGet,
  handleOwnerSelfClinicianBindingPost,
} from "@/lib/owner-self-clinician-binding";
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
        code: "canonical_session_required",
        message: "يتطلب هذا المسار جلسة الهوية الموحّدة المختومة للمالك المحمي.",
      },
      { status: 403, headers: NO_STORE },
    );
  }
  if (selected.kind !== "canonical" && !(await requireSession())) {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  return handleOwnerSelfClinicianBindingGet();
}

export async function POST(request: Request) {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind === "legacy" && (await currentStaffEntryMode()) === "canonical") {
    return NextResponse.json(
      {
        code: "canonical_session_required",
        message: "يتطلب هذا المسار جلسة الهوية الموحّدة المختومة للمالك المحمي.",
      },
      { status: 403, headers: NO_STORE },
    );
  }
  if (selected.kind !== "canonical" && !(await requireSession())) {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  return handleOwnerSelfClinicianBindingPost(request);
}

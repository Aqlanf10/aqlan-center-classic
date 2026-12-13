import { NextResponse } from "next/server";
import { NO_STORE } from "@/lib/canonical-patient-http";
import {
  handleOwnerHrTrashGet,
  handleOwnerHrTrashPost,
} from "@/lib/owner-hr-trash";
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
        message: "سلة محذوفات المالك تتطلب جلسة الهوية الموحّدة المختومة.",
      },
      { status: 403, headers: NO_STORE },
    );
  }
  if (selected.kind !== "canonical" && !(await requireSession())) {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  return handleOwnerHrTrashGet();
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
        message: "سلة محذوفات المالك تتطلب جلسة الهوية الموحّدة المختومة.",
      },
      { status: 403, headers: NO_STORE },
    );
  }
  if (selected.kind !== "canonical" && !(await requireSession())) {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  return handleOwnerHrTrashPost(request, { requireIntegrityTokens: true });
}

import { NextResponse } from "next/server";
import { NO_STORE } from "@/lib/canonical-patient-http";
import { handleHrStaffLifecycleGet, handleHrStaffLifecyclePost } from "@/lib/hr-stage3-route-handlers";
import { requireSession } from "@/lib/session";
import { selectRequestStaffEnvelope } from "@/lib/staff-session-admission";

export const dynamic = "force-dynamic";

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical" && !(await requireSession())) {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  const { id } = await context.params;
  return handleHrStaffLifecycleGet(id);
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical" && !(await requireSession())) {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  const { id } = await context.params;
  return handleHrStaffLifecyclePost(request, id);
}

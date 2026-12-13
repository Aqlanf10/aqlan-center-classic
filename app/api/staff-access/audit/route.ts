import { NextResponse } from "next/server";
import { requireSession } from "@/lib/session";
import { listStaffAccessAudit, resolveLiveStaffAccess } from "@/lib/staff-access-server";

import { readCanonicalStaffAudit } from "@/lib/canonical-staff-audit";
import { selectRequestStaffEnvelope } from "@/lib/staff-session-admission";
import { currentStaffEntryMode } from "@/lib/staff-entry-mode";
import { canonicalErrorResponse, NO_STORE } from "@/lib/canonical-route";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") return NextResponse.json({ message: "انتهت الجلسة." }, { status: 401, headers: NO_STORE });
  if (selected.kind === "canonical") {
    const params = new URL(request.url).searchParams;
    const target = params.get("userId");
    const limit = params.get("limit") ?? "50";
    if ((target !== null && (!/^[1-9]\d{0,9}$/.test(target) || Number(target) > 2147483647))
        || !/^[1-9]\d{0,2}$/.test(limit) || Number(limit) > 200) {
      return NextResponse.json({ message: "معاملات سجل الصلاحيات غير صالحة." }, { status: 400, headers: NO_STORE });
    }
    try {
      return NextResponse.json(await readCanonicalStaffAudit(selected.handle, target === null ? null : Number(target),
        Number(limit)), { headers: NO_STORE });
    } catch (error) {
      return canonicalErrorResponse(error);
    }
  }
  if ((await currentStaffEntryMode()) === "canonical") {
    return NextResponse.json(
      { message: "هذه الشاشة متاحة في وضع الهوية الموحّدة فقط." },
      { status: 403, headers: NO_STORE },
    );
  }
  const session = await requireSession();
  if (!session) {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401 });
  }

  try {
    const actor = await resolveLiveStaffAccess(session);
    if (
      !actor ||
      (!actor.isOwner && !actor.effective["audit.view"] && !actor.effective["staff.permissions.edit"])
    ) {
      return NextResponse.json({ message: "الاطلاع على سجل تعديلات الصلاحيات غير مصرّح لحسابك." }, { status: 403 });
    }

    const params = new URL(request.url).searchParams;
    const rawUserId = params.get("userId");
    const userId = rawUserId && /^[1-9]\d*$/.test(rawUserId) ? Number(rawUserId) : undefined;
    const rawLimit = params.get("limit");
    const limit = rawLimit && /^[1-9]\d*$/.test(rawLimit) ? Math.min(200, Number(rawLimit)) : 50;

    const entries = await listStaffAccessAudit({ targetUserId: userId, limit });
    return NextResponse.json(
      { entries },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch {
    return NextResponse.json({ message: "تعذّر تحميل سجل تعديلات الصلاحيات." }, { status: 500 });
  }
}

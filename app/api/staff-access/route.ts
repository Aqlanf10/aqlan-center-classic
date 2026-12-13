import { NextResponse } from "next/server";
import { requireSession } from "@/lib/session";
import {
  listAllStaffAccessSnapshots,
  resolveLiveStaffAccess,
} from "@/lib/staff-access-server";

import { readCanonicalStaffDirectory } from "@/lib/canonical-staff-directory";
import { NO_STORE, canonicalErrorResponse } from "@/lib/canonical-route";

import type { VerifiedDurableSession } from "@/lib/staff-durable-session";
import { selectRequestStaffEnvelope } from "@/lib/staff-session-admission";
import { currentStaffEntryMode } from "@/lib/staff-entry-mode";

export const dynamic = "force-dynamic";

const unauthorized = () =>
  NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401 });

const forbidden = () =>
  NextResponse.json({ message: "عرض صلاحيات الطاقم غير مصرّح لحسابك." }, { status: 403 });

export async function GET(request?: Request) {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") return unauthorized();
  if (selected.kind === "canonical") return canonicalDirectory(selected.handle, request);
  if ((await currentStaffEntryMode()) === "canonical") {
    return NextResponse.json(
      { message: "هذه الشاشة متاحة في وضع الهوية الموحّدة فقط." },
      { status: 403, headers: NO_STORE },
    );
  }
  const session = await requireSession();
  if (!session) return unauthorized();

  try {
    const actor = await resolveLiveStaffAccess(session);
    if (!actor || (!actor.isOwner && !actor.effective["staff.view"])) {
      return forbidden();
    }

    const staff = await listAllStaffAccessSnapshots();
    return NextResponse.json(
      { actor, staff },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch {
    return NextResponse.json({ message: "تعذّر تحميل صلاحيات الطاقم." }, { status: 500 });
  }
}

async function canonicalDirectory(handle: VerifiedDurableSession, request?: Request) {
  const params = request ? new URL(request.url).searchParams : new URLSearchParams();
  const page: { afterUserId?: number; limit?: number } = {};
  for (const [key, name] of [["after", "afterUserId"], ["limit", "limit"]] as const) {
    const raw = params.get(key);
    if (raw === null) continue;
    if (!/^[0-9]{1,10}$/.test(raw)) return NextResponse.json({ message: "معاملات الصفحة غير صالحة." }, { status: 400, headers: NO_STORE });
    page[name] = Number(raw);
  }
  try {
    const result = await readCanonicalStaffDirectory(handle, page);
    return NextResponse.json(result, { headers: NO_STORE });
  } catch (error) {
    if (error instanceof Error && error.message === "STAFF_DIRECTORY_PAGE_INVALID") {
      return NextResponse.json({ message: "معاملات الصفحة غير صالحة." }, { status: 400, headers: NO_STORE });
    }
    return canonicalErrorResponse(error);
  }
}

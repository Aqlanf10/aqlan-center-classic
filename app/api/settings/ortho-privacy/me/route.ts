import { NextResponse } from "next/server";
import { NO_STORE } from "@/lib/canonical-patient-http";
import { canonicalOrthoPrivacyMeGet } from "@/lib/canonical-orthocore";
import { resolveSessionOrthoPermissions } from "@/lib/ortho-privacy-db";
import { requireSession } from "@/lib/session";

export const dynamic = "force-dynamic";

const ALLOWED_ROLES = new Set(["admin", "reception", "doctor", "assistant"]);

export async function GET(request: Request) {
  const canonical = await canonicalOrthoPrivacyMeGet(request);
  if (canonical) return canonical;

  const session = await requireSession();
  if (!session) {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  if (!ALLOWED_ROLES.has(session.role)) {
    return NextResponse.json({ message: "هذا القسم خارج صلاحيات دورك." }, { status: 403, headers: NO_STORE });
  }

  const url = new URL(request.url);
  const scope = {
    patientId: url.searchParams.get("patientId") || undefined,
    caseNumber: url.searchParams.get("caseNumber") || undefined,
    doctorName: url.searchParams.get("doctorName") || undefined,
    branchId: url.searchParams.get("branchId") || undefined,
    section: url.searchParams.get("section") || undefined,
    tab: url.searchParams.get("tab") || undefined,
    field: url.searchParams.get("field") || undefined,
    operation: url.searchParams.get("operation") || undefined,
  };

  const resolved = await resolveSessionOrthoPermissions(session, scope);
  return NextResponse.json(
    {
      permissions: resolved.permissions,
      fieldMatrix: resolved.fieldMatrix,
      isOwner: resolved.isOwner,
      canManagePrivacy: resolved.canManagePrivacy,
      blindEntryMode: resolved.blindEntryMode,
    },
    { headers: NO_STORE },
  );
}

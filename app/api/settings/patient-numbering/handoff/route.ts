import { NextResponse } from "next/server";
import { requireSession } from "@/lib/session";
import { selectRequestStaffEnvelope } from "@/lib/staff-session-admission";
import { NO_STORE } from "@/lib/canonical-patient-http";
import {
  canonicalSettingsPatientNumberingHandoffGet,
  canonicalSettingsPatientNumberingHandoffPost,
} from "@/lib/canonical-settings-users";
import {
  studioSettingsPatientNumberingHandoffGet,
  studioSettingsPatientNumberingHandoffPost,
} from "@/lib/patient-numbering-owner-route";

export const dynamic = "force-dynamic";

export async function GET() {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: "سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind === "canonical") {
    return canonicalSettingsPatientNumberingHandoffGet(selected.handle);
  }
  const session = await requireSession();
  return studioSettingsPatientNumberingHandoffGet(session);
}

export async function POST(request: Request) {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: "سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind === "canonical") {
    return canonicalSettingsPatientNumberingHandoffPost(request, selected.handle);
  }
  const session = await requireSession();
  return studioSettingsPatientNumberingHandoffPost(request, session);
}

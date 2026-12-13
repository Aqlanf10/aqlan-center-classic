import { NextResponse } from "next/server";
import { requireSession } from "@/lib/session";
import { selectRequestStaffEnvelope } from "@/lib/staff-session-admission";
import { NO_STORE } from "@/lib/canonical-patient-http";
import {
  canonicalSettingsPatientNumberingGet,
  canonicalSettingsPatientNumberingPatch,
} from "@/lib/canonical-settings-users";
import {
  studioSettingsPatientNumberingGet,
  studioSettingsPatientNumberingPatch,
} from "@/lib/patient-numbering-owner-route";
export const dynamic = "force-dynamic";
export async function GET() {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") return NextResponse.json({message: "سجّل الدخول من جديد."}, {status: 401, headers: NO_STORE});
  if (selected.kind === "canonical") return canonicalSettingsPatientNumberingGet(selected.handle);
  const session = await requireSession();
  return studioSettingsPatientNumberingGet(session);
}
export async function PATCH(request: Request) {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") return NextResponse.json({message: "سجّل الدخول من جديد."}, {status: 401, headers: NO_STORE});
  if (selected.kind === "canonical") return canonicalSettingsPatientNumberingPatch(request, selected.handle);
  const session = await requireSession();
  return studioSettingsPatientNumberingPatch(request, session);
}

import { NextResponse } from "next/server";
import { NO_STORE } from "@/lib/canonical-patient-http";
import { canonicalOrthoPrivacyPresetsPost } from "@/lib/canonical-orthocore";
import { recordAudit } from "@/lib/db";
import { bodyErrorResponse, readJsonBody } from "@/lib/http-body";
import { applyOrthoPrivacyPresetDb, logOrthoPrivacyAudit } from "@/lib/ortho-privacy-db";
import type { OrthoSubjectType } from "@/lib/orthocore/orthoPermissions";
import { SETTINGS_BODY_LIMIT_BYTES } from "@/lib/security-limits";
import { requireSession } from "@/lib/session";

export const dynamic = "force-dynamic";

const ALLOWED_PRESETS = new Set(["blind_photo_assistant", "hide_ortho_module", "standard_doctor", "reset_subject"]);

export async function POST(request: Request) {
  const canonical = await canonicalOrthoPrivacyPresetsPost(request);
  if (canonical) return canonical;

  const session = await requireSession();
  if (!session) {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  if (!["admin", "reception", "doctor"].includes(session.role)) {
    return NextResponse.json({ message: "تطبيق قوالب خصوصية التقويم للإدارة المخوّلة فقط." }, { status: 403, headers: NO_STORE });
  }

  let body: { subjectType?: OrthoSubjectType; subjectKey?: string; preset?: string; reason?: string };
  try {
    body = await readJsonBody<typeof body>(request, SETTINGS_BODY_LIMIT_BYTES);
  } catch (error) {
    return bodyErrorResponse(error) ?? NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
  }

  const subjectType: OrthoSubjectType = body.subjectType === "user" ? "user" : "role";
  const subjectKey = (body.subjectKey || "").trim();
  const preset = body.preset || "";
  const reason = (body.reason || "").trim() || `تطبيق القالب ${preset}`;

  if (!subjectKey || !ALLOWED_PRESETS.has(preset)) {
    return NextResponse.json({ message: "الهدف أو القالب غير صالح." }, { status: 400, headers: NO_STORE });
  }

  const result = await applyOrthoPrivacyPresetDb({
    subjectType,
    subjectKey,
    preset: preset as "blind_photo_assistant" | "hide_ortho_module" | "standard_doctor" | "reset_subject",
    reason,
    session,
  });
  if (!result.ok) {
    return NextResponse.json({ message: result.message }, { status: result.status, headers: NO_STORE });
  }

  await logOrthoPrivacyAudit({
    actorId: String(session.userId),
    actorName: session.username,
    actorRole: session.role,
    action: "GRANT",
    subjectType,
    subjectKey,
    reason,
    details: `Applied preset ${preset}`,
  });

  await recordAudit({
    action: "ortho.privacy.preset_apply",
    entity: "ortho_permission_preset",
    entityId: `${subjectType}:${subjectKey}`,
    details: { preset, reason },
    actor: session.username,
    actorRole: session.role,
  });

  return NextResponse.json({ ok: true }, { headers: NO_STORE });
}

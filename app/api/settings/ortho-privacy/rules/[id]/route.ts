import { NextResponse } from "next/server";
import { NO_STORE } from "@/lib/canonical-patient-http";
import { canonicalOrthoPrivacyRuleDelete } from "@/lib/canonical-orthocore";
import { recordAudit } from "@/lib/db";
import { bodyErrorResponse, readBoundedBody } from "@/lib/http-body";
import {
  logOrthoPrivacyAudit,
  resolveSessionOrthoPermissions,
  revokeOrthoPermissionRuleDb,
} from "@/lib/ortho-privacy-db";
import { SETTINGS_BODY_LIMIT_BYTES } from "@/lib/security-limits";
import { requireSession } from "@/lib/session";

export const dynamic = "force-dynamic";

export async function DELETE(request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const canonical = await canonicalOrthoPrivacyRuleDelete(request, id);
  if (canonical) return canonical;

  const session = await requireSession();
  if (!session) {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  if (!["admin", "reception", "doctor"].includes(session.role)) {
    return NextResponse.json({ message: "غير مصرّح بإلغاء قواعد الخصوصية." }, { status: 403, headers: NO_STORE });
  }

  const resolved = await resolveSessionOrthoPermissions(session);
  if (!resolved.canManagePrivacy) {
    return NextResponse.json({ message: "غير مصرّح بإلغاء قواعد الخصوصية." }, { status: 403, headers: NO_STORE });
  }

  let reason = "";
  try {
    const raw = await readBoundedBody(request, SETTINGS_BODY_LIMIT_BYTES);
    if (raw.length > 0) {
      const body = JSON.parse(raw.toString("utf8")) as { reason?: string };
      reason = (body.reason || "").trim();
    }
  } catch (error) {
    const bounded = bodyErrorResponse(error);
    if (bounded) return bounded;
    reason = "إلغاء القاعدة";
  }
  if (!reason) reason = "إلغاء القاعدة";

  const result = await revokeOrthoPermissionRuleDb(id, session);
  if (!result.ok) {
    return NextResponse.json({ message: result.message }, { status: result.status, headers: NO_STORE });
  }

  await logOrthoPrivacyAudit({
    actorId: String(session.userId),
    actorName: session.username,
    actorRole: session.role,
    action: "REVOKE",
    reason,
    details: `Revoked rule ${id}`,
  });

  await recordAudit({
    action: "ortho.privacy.rule_revoke",
    entity: "ortho_permission_rule",
    entityId: id,
    details: { reason },
    actor: session.username,
    actorRole: session.role,
  });

  return NextResponse.json({ ok: true }, { headers: NO_STORE });
}

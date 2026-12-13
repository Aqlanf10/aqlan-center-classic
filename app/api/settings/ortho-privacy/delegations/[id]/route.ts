import { NextResponse } from "next/server";
import { NO_STORE } from "@/lib/canonical-patient-http";
import { canonicalOrthoPrivacyDelegationDelete } from "@/lib/canonical-orthocore";
import { recordAudit } from "@/lib/db";
import { logOrthoPrivacyAudit, revokeOrthoDelegationDb } from "@/lib/ortho-privacy-db";
import { isAdmin } from "@/lib/roles";
import { requireSession } from "@/lib/session";

export const dynamic = "force-dynamic";

export async function DELETE(_request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const canonical = await canonicalOrthoPrivacyDelegationDelete(id);
  if (canonical) return canonical;

  const session = await requireSession();
  if (!session) {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  if (!isAdmin(session.role)) {
    return NextResponse.json(
      { message: "إلغاء تفويضات خصوصية التقويم محصور بإدارة المركز المخوّلة." },
      { status: 403, headers: NO_STORE },
    );
  }

  const res = await revokeOrthoDelegationDb(id, session);
  if (!res.ok) return NextResponse.json({ message: res.message }, { status: res.status, headers: NO_STORE });

  await logOrthoPrivacyAudit({
    actorId: String(session.userId),
    actorName: session.username,
    actorRole: session.role,
    action: "REVOKE",
    details: `Revoked delegation ${id}`,
  });

  await recordAudit({
    action: "ortho.privacy.delegation_revoke",
    entity: "ortho_permission_delegation",
    entityId: id,
    details: {},
    actor: session.username,
    actorRole: session.role,
  });

  return NextResponse.json({ ok: true }, { headers: NO_STORE });
}

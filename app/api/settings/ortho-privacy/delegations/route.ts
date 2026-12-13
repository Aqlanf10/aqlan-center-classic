import { NextResponse } from "next/server";
import { NO_STORE } from "@/lib/canonical-patient-http";
import { canonicalOrthoPrivacyDelegationsPost } from "@/lib/canonical-orthocore";
import { recordAudit } from "@/lib/db";
import { bodyErrorResponse, readJsonBody } from "@/lib/http-body";
import { createOrthoDelegationDb, logOrthoPrivacyAudit } from "@/lib/ortho-privacy-db";
import { isOrthoPermissionKey, type OrthoPermissionKey } from "@/lib/orthocore/orthoPermissions";
import { isAdmin } from "@/lib/roles";
import { SETTINGS_BODY_LIMIT_BYTES } from "@/lib/security-limits";
import { requireSession } from "@/lib/session";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const canonical = await canonicalOrthoPrivacyDelegationsPost(request);
  if (canonical) return canonical;

  const session = await requireSession();
  if (!session) {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  if (!isAdmin(session.role)) {
    return NextResponse.json(
      { message: "إنشاء تفويضات خصوصية التقويم محصور بإدارة المركز المخوّلة." },
      { status: 403, headers: NO_STORE },
    );
  }

  let body: {
    delegateUserId?: string;
    allowedPermissionKeys?: string[];
    allowedBranches?: string[];
    allowedDoctors?: string[];
    allowedCases?: string[];
    expiresAt?: string | null;
    reason?: string;
  };
  try {
    body = await readJsonBody<typeof body>(request, SETTINGS_BODY_LIMIT_BYTES);
  } catch (error) {
    return bodyErrorResponse(error) ?? NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
  }

  const delegateUserId = (body.delegateUserId || "").trim();
  const keys = (body.allowedPermissionKeys || []).filter((k): k is OrthoPermissionKey => isOrthoPermissionKey(k));
  const reason = (body.reason || "").trim();

  if (!delegateUserId || keys.length === 0 || reason.length < 3) {
    return NextResponse.json(
      { message: "المستخدم المفوَّض ومفاتيح الصلاحية وسبب التفويض مطلوبة." },
      { status: 400, headers: NO_STORE },
    );
  }

  const created = await createOrthoDelegationDb({
    delegateUserId,
    allowedPermissionKeys: keys,
    allowedBranches: Array.isArray(body.allowedBranches) ? body.allowedBranches.map((v) => String(v).trim()).filter(Boolean) : [],
    allowedDoctors: Array.isArray(body.allowedDoctors) ? body.allowedDoctors.map((v) => String(v).trim()).filter(Boolean) : [],
    allowedCases: Array.isArray(body.allowedCases) ? body.allowedCases.map((v) => String(v).trim()).filter(Boolean) : [],
    expiresAt: body.expiresAt ?? null,
    reason,
    session,
  });

  if (!created.ok) {
    return NextResponse.json({ message: created.message }, { status: created.status, headers: NO_STORE });
  }

  await logOrthoPrivacyAudit({
    actorId: String(session.userId),
    actorName: session.username,
    actorRole: session.role,
    action: "DELEGATE",
    subjectType: "user",
    subjectKey: delegateUserId,
    reason,
    details: `Delegated ${keys.length} permission keys`,
  });

  await recordAudit({
    action: "ortho.privacy.delegation_create",
    entity: "ortho_permission_delegation",
    entityId: created.id,
    details: { delegateUserId, count: keys.length, reason },
    actor: session.username,
    actorRole: session.role,
  });

  return NextResponse.json({ ok: true, id: created.id }, { status: 201, headers: NO_STORE });
}

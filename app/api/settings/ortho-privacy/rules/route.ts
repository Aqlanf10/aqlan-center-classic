import { NextResponse } from "next/server";
import { NO_STORE } from "@/lib/canonical-patient-http";
import { canonicalOrthoPrivacyRulesPost } from "@/lib/canonical-orthocore";
import { recordAudit } from "@/lib/db";
import { bodyErrorResponse, readJsonBody } from "@/lib/http-body";
import {
  canSessionManagePermissionKey,
  createOrthoPermissionRuleDb,
  logOrthoPrivacyAudit,
} from "@/lib/ortho-privacy-db";
import {
  isOrthoPermissionKey,
  isOrthoScopeType,
  type OrthoPermissionEffect,
  type OrthoSubjectType,
} from "@/lib/orthocore/orthoPermissions";
import { SETTINGS_BODY_LIMIT_BYTES } from "@/lib/security-limits";
import { requireSession } from "@/lib/session";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const canonical = await canonicalOrthoPrivacyRulesPost(request);
  if (canonical) return canonical;

  const session = await requireSession();
  if (!session) {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  if (!["admin", "reception", "doctor"].includes(session.role)) {
    return NextResponse.json({ message: "إنشاء قواعد خصوصية التقويم للإدارة المخوّلة فقط." }, { status: 403, headers: NO_STORE });
  }

  let body: {
    subjectType?: OrthoSubjectType;
    subjectKey?: string;
    permissionKey?: string;
    effect?: OrthoPermissionEffect;
    scopeType?: string;
    scopeValue?: string | null;
    expiresAt?: string | null;
    reason?: string;
  };
  try {
    body = await readJsonBody<typeof body>(request, SETTINGS_BODY_LIMIT_BYTES);
  } catch (error) {
    return bodyErrorResponse(error) ?? NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
  }

  const subjectType: OrthoSubjectType = body.subjectType === "user" ? "user" : "role";
  const subjectKey = (body.subjectKey || "").trim();
  const effect: OrthoPermissionEffect = body.effect === "allow" ? "allow" : "deny";
  const scopeType = isOrthoScopeType(body.scopeType) ? body.scopeType : "global";
  const scopeValue = scopeType === "global" ? null : (body.scopeValue ?? "").trim() || null;
  const reason = (body.reason || "").trim();

  if (!subjectKey || !isOrthoPermissionKey(body.permissionKey) || reason.length < 3) {
    return NextResponse.json({ message: "الهدف ومفتاح الصلاحية وسبب التعديل مطلوبة." }, { status: 400, headers: NO_STORE });
  }
  if (scopeType !== "global" && !scopeValue) {
    return NextResponse.json({ message: "قيمة النطاق مطلوبة عند اختيار نطاق غير عام." }, { status: 400, headers: NO_STORE });
  }

  const gate = await canSessionManagePermissionKey(
    session,
    body.permissionKey,
    subjectType,
    subjectKey,
    scopeType,
    scopeValue,
  );
  if (!gate.allowed) {
    await logOrthoPrivacyAudit({
      actorId: String(session.userId),
      actorName: session.username,
      actorRole: session.role,
      action: "DENIED_ACCESS",
      subjectType,
      subjectKey,
      permissionKey: body.permissionKey,
      scopeType,
      scopeValue,
      reason,
      details: gate.message || "Denied permission rule creation",
    });
    return NextResponse.json({ message: gate.message || "غير مصرّح." }, { status: 403, headers: NO_STORE });
  }

  const id = await createOrthoPermissionRuleDb({
    subjectType,
    subjectKey,
    permissionKey: body.permissionKey,
    effect,
    scopeType,
    scopeValue,
    expiresAt: body.expiresAt ?? null,
    reason,
    createdBy: session.username,
    grantedByIsOwner: gate.isOwner,
  });

  await logOrthoPrivacyAudit({
    actorId: String(session.userId),
    actorName: session.username,
    actorRole: session.role,
    action: effect === "deny" ? "DENY" : "GRANT",
    subjectType,
    subjectKey,
    permissionKey: body.permissionKey,
    scopeType,
    scopeValue,
    reason,
    details: `${effect.toUpperCase()} ${body.permissionKey} (${scopeType}${scopeValue ? `:${scopeValue}` : ""})`,
  });

  await recordAudit({
    action: "ortho.privacy.rule_create",
    entity: "ortho_permission_rule",
    entityId: id,
    details: { subjectType, subjectKey, permissionKey: body.permissionKey, effect, scopeType, scopeValue, reason },
    actor: session.username,
    actorRole: session.role,
  });

  return NextResponse.json({ ok: true, id }, { status: 201, headers: NO_STORE });
}

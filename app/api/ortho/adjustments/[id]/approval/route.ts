import { NextResponse } from "next/server";
import { NO_STORE } from "@/lib/canonical-patient-http";
import { canonicalOrthoAdjustmentApprovalPost } from "@/lib/canonical-orthocore";
import { recordAudit } from "@/lib/db";
import { bodyErrorResponse, readJsonBody } from "@/lib/http-body";
import { getAdjustmentContext, getAdjustmentLock, setAdjustmentLock } from "@/lib/ortho-adjustment-photos-db";
import { logOrthoPrivacyAudit, resolveSessionOrthoPermissions } from "@/lib/ortho-privacy-db";
import { canAccessPatient } from "@/lib/patient-access";
import { SETTINGS_BODY_LIMIT_BYTES } from "@/lib/security-limits";
import { requireSession } from "@/lib/session";

export const dynamic = "force-dynamic";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const canonical = await canonicalOrthoAdjustmentApprovalPost(request, id);
  if (canonical) return canonical;

  const session = await requireSession();
  if (!session) {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  if (session.role !== "admin" && session.role !== "doctor") {
    return NextResponse.json({ message: "اعتماد أو إعادة فتح الشدّة للأطباء والإدارة فقط." }, { status: 403, headers: NO_STORE });
  }

  const adjustmentId = Number(id);
  if (!Number.isInteger(adjustmentId) || adjustmentId <= 0) {
    return NextResponse.json({ message: "رقم الشدّة غير صالح." }, { status: 400, headers: NO_STORE });
  }

  const adj = await getAdjustmentContext(adjustmentId);
  if (!adj) return NextResponse.json({ message: "الشدّة غير موجودة." }, { status: 404, headers: NO_STORE });
  if (!(await canAccessPatient(session, adj.patient_id))) {
    return NextResponse.json({ message: "غير مصرّح لك." }, { status: 403, headers: NO_STORE });
  }

  const perms = await resolveSessionOrthoPermissions(session, {
    patientId: String(adj.patient_id),
    caseId: String(adj.case_id),
    doctorName: adj.responsible_doctor_name ?? undefined,
  });

  if (!perms.permissions["ortho.module.access"]) {
    return NextResponse.json({ message: "وحدة التقويم محجوبة لهذا الحساب." }, { status: 403, headers: NO_STORE });
  }

  let body: { action?: "approve" | "reopen"; reason?: string };
  try {
    body = await readJsonBody<{ action?: "approve" | "reopen"; reason?: string }>(request, SETTINGS_BODY_LIMIT_BYTES);
  } catch (error) {
    return bodyErrorResponse(error) ?? NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
  }

  if (body.action === "approve") {
    if (!perms.isOwner && !perms.permissions["ortho.adjustments.approve"]) {
      await logOrthoPrivacyAudit({
        actorId: String(session.userId),
        actorName: session.username,
        actorRole: session.role,
        action: "denied_attempt",
        permissionKey: "ortho.adjustments.approve",
        scopeType: "case",
        scopeValue: String(adj.case_id),
        details: `Blocked adjustment #${adjustmentId} approval`,
      });
      return NextResponse.json(
        { message: "اعتماد وقفل الشدّة يتطلب صلاحية اعتماد الشدّات (ortho.adjustments.approve)." },
        { status: 403, headers: NO_STORE },
      );
    }
    await setAdjustmentLock({ adjustmentId, locked: true, actor: session.username });
    await recordAudit({
      action: "ortho.adjustment.lock",
      entity: "ortho_adjustment",
      entityId: adjustmentId,
      details: { patientId: adj.patient_id, caseId: adj.case_id },
      actor: session.username,
      actorRole: session.role,
    });
    return NextResponse.json({ ok: true, lock: await getAdjustmentLock(adjustmentId) }, { headers: NO_STORE });
  }

  if (body.action === "reopen") {
    if (!perms.isOwner && !perms.permissions["ortho.records.reopen_approved"]) {
      await logOrthoPrivacyAudit({
        actorId: String(session.userId),
        actorName: session.username,
        actorRole: session.role,
        action: "denied_attempt",
        permissionKey: "ortho.records.reopen_approved",
        scopeType: "case",
        scopeValue: String(adj.case_id),
        details: `Blocked locked adjustment #${adjustmentId} reopen`,
      });
      return NextResponse.json(
        { message: "إعادة فتح شدّة معتمدة ومقفلة محصورة بالمالك السيادي أو من فُوِّض بصلاحية إعادة فتح السجلات المعتمدة." },
        { status: 403, headers: NO_STORE },
      );
    }
    const reason = (body.reason || "").trim();
    if (reason.length < 4) {
      return NextResponse.json({ message: "يجب كتابة سبب واضح (4 أحرف على الأقل) لإعادة فتح الشدّة." }, { status: 400, headers: NO_STORE });
    }
    await setAdjustmentLock({ adjustmentId, locked: false, actor: session.username, reason });
    await recordAudit({
      action: "ortho.adjustment.reopen",
      entity: "ortho_adjustment",
      entityId: adjustmentId,
      details: { patientId: adj.patient_id, caseId: adj.case_id, reason },
      actor: session.username,
      actorRole: session.role,
    });
    return NextResponse.json({ ok: true, lock: await getAdjustmentLock(adjustmentId) }, { headers: NO_STORE });
  }

  return NextResponse.json({ message: "إجراء غير معروف." }, { status: 400, headers: NO_STORE });
}

import { NextResponse } from "next/server";
import { NO_STORE } from "@/lib/canonical-patient-http";
import { canonicalOrthoAdjustmentDraftPost } from "@/lib/canonical-orthocore";
import { CLINIC_TIME_ZONE, getOrthoCase, getPatient, recordAudit } from "@/lib/db";
import { bodyErrorResponse, readJsonBody } from "@/lib/http-body";
import { createOrGetDraftAdjustment } from "@/lib/ortho-adjustment-photos-db";
import { logOrthoPrivacyAudit, resolveSessionOrthoPermissions } from "@/lib/ortho-privacy-db";
import { canAccessPatient } from "@/lib/patient-access";
import { clinicDateString } from "@/lib/schedule";
import { JSON_BODY_LIMIT_BYTES } from "@/lib/security-limits";
import { requireSession } from "@/lib/session";

export const dynamic = "force-dynamic";

const WRITE_ROLES = new Set(["admin", "reception", "doctor", "assistant"]);

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const canonical = await canonicalOrthoAdjustmentDraftPost(request, id);
  if (canonical) return canonical;

  const session = await requireSession();
  if (!session) {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  if (!WRITE_ROLES.has(session.role)) {
    return NextResponse.json({ message: "لا تملك صلاحية إنشاء مسودة جلسة شدّة أو رفع صورها." }, { status: 403, headers: NO_STORE });
  }

  const caseId = Number(id);
  if (!Number.isInteger(caseId) || caseId <= 0) {
    return NextResponse.json({ message: "رقم حالة التقويم غير صالح." }, { status: 400, headers: NO_STORE });
  }

  const today = clinicDateString(new Date(), CLINIC_TIME_ZONE);
  const orthoCase = await getOrthoCase(caseId, today);
  if (!orthoCase) {
    return NextResponse.json({ message: "حالة التقويم غير موجودة." }, { status: 404, headers: NO_STORE });
  }
  if (!(await canAccessPatient(session, orthoCase.patientId))) {
    return NextResponse.json({ message: "غير مصرّح لك بالوصول إلى ملف هذا المريض." }, { status: 403, headers: NO_STORE });
  }

  const patient = await getPatient(orthoCase.patientId);
  const perms = await resolveSessionOrthoPermissions(session, {
    patientId: String(orthoCase.patientId),
    caseId: String(caseId),
    caseNumber: patient?.patientNumber ? `ORT-${patient.patientNumber}-${orthoCase.id}` : `ORT-${orthoCase.id}`,
    doctorName: orthoCase.responsibleDoctorName ?? undefined,
  });

  const canCreateDraft =
    perms.isOwner ||
    perms.permissions["ortho.adjustments.record"] ||
    perms.permissions["ortho.photo.upload"] ||
    perms.permissions["ortho.data.blind_create"];

  if (!perms.permissions["ortho.module.access"] || !canCreateDraft) {
    await logOrthoPrivacyAudit({
      actorId: String(session.userId),
      actorName: session.username,
      actorRole: session.role,
      action: "denied_attempt",
      permissionKey: "ortho.adjustments.record",
      scopeType: "case",
      scopeValue: String(caseId),
      details: "Blocked draft adjustment creation",
    });
    return NextResponse.json({ message: "لا تملك صلاحية إنشاء مسودة جلسة شدّة أو رفع صورها." }, { status: 403, headers: NO_STORE });
  }

  let body: {
    clientRequestKey?: string;
    doneOn?: string;
    phase?: string;
    performingDoctor?: string;
    visitId?: number | null;
  };
  try {
    body = await readJsonBody(request, JSON_BODY_LIMIT_BYTES);
  } catch (err) {
    return bodyErrorResponse(err) ?? NextResponse.json({ message: "بيانات غير صالحة." }, { status: 400, headers: NO_STORE });
  }

  const clientRequestKey = String(body.clientRequestKey ?? "").trim();
  if (!clientRequestKey) {
    return NextResponse.json(
      { message: "مفتاح عدم التكرار (clientRequestKey) مطلوب لإنشاء مسودة الشدّة." },
      { status: 400, headers: NO_STORE },
    );
  }

  const result = await createOrGetDraftAdjustment({
    caseId,
    clientRequestKey,
    doneOn: body.doneOn ?? null,
    phase: body.phase ?? null,
    performingDoctor: body.performingDoctor ?? session.username,
    recordedBy: session.username,
    visitId: typeof body.visitId === "number" ? body.visitId : null,
  });
  if (!result.ok) {
    return NextResponse.json({ message: result.message }, { status: result.status, headers: NO_STORE });
  }

  if (!result.idempotentHit) {
    await recordAudit({
      action: "ortho.adjustment.draft_create",
      entity: "ortho_adjustment",
      entityId: result.adjustmentId,
      details: {
        caseId,
        patientId: result.patientId,
        visitId: result.visitId,
        performingDoctor: result.performingDoctor,
      },
      actor: session.username,
      actorRole: session.role,
    });
  }

  return NextResponse.json(
    {
      ok: true,
      idempotentHit: result.idempotentHit,
      adjustmentId: result.adjustmentId,
      sessionId: `adj-${result.adjustmentId}`,
      caseId: result.caseId,
      patientId: result.patientId,
      visitId: result.visitId,
      doneOn: result.doneOn,
      isDraft: result.isDraft,
      performingDoctor: result.performingDoctor,
    },
    { status: result.idempotentHit ? 200 : 201, headers: NO_STORE },
  );
}

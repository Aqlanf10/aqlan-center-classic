import { NextResponse } from "next/server";
import { NO_STORE } from "@/lib/canonical-patient-http";
import {
  canonicalOrthoWorkspaceGet,
  canonicalOrthoWorkspacePut,
} from "@/lib/canonical-orthocore";
import { getPool, recordAudit } from "@/lib/db";
import { bodyErrorResponse, readJsonBody } from "@/lib/http-body";
import { readCaseFinancialReference } from "@/lib/ortho-financial-reference-db";
import { logOrthoPrivacyAudit, resolveSessionOrthoPermissions } from "@/lib/ortho-privacy-db";
import { getHydratedOrthoWorkspace, saveOrthoWorkspace } from "@/lib/ortho-workspace-db";
import { filterPatientCaseForPermissions } from "@/lib/orthocore/orthoPermissions";
import type { PatientCase, WorkspaceWriteCommand } from "@/lib/orthocore/types";
import { canAccessPatient } from "@/lib/patient-access";
import { canViewMoney } from "@/lib/roles";
import { MESSAGES_BODY_LIMIT_BYTES } from "@/lib/security-limits";
import { requireSession } from "@/lib/session";

export const dynamic = "force-dynamic";

const READ_ROLES = new Set(["admin", "reception", "doctor", "assistant"]);
const WRITE_ROLES = new Set(["admin", "reception", "doctor", "assistant"]);

const ALLOWED_COMMANDS = new Set<WorkspaceWriteCommand>([
  "update_overview",
  "update_questionnaire",
  "update_exam",
  "update_diagnosis",
  "approve_diagnosis",
  "update_plan",
  "approve_plan",
  "save_analysis",
  "approve_ceph",
  "save_session",
  "update_retention",
  "save_custom_report",
  "blind_entry_session",
  "sync_workspace",
]);

export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const canonical = await canonicalOrthoWorkspaceGet(id);
  if (canonical) return canonical;

  const session = await requireSession();
  if (!session) {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  if (!READ_ROLES.has(session.role)) {
    return NextResponse.json({ message: "لا تملك صلاحية عرض مساحة عمل تقويم الأسنان." }, { status: 403, headers: NO_STORE });
  }

  const caseId = Number(id);
  if (!Number.isInteger(caseId) || caseId <= 0) {
    return NextResponse.json({ message: "رقم الحالة غير صالح." }, { status: 400, headers: NO_STORE });
  }

  const data = await getHydratedOrthoWorkspace(caseId);
  if (!data) return NextResponse.json({ message: "حالة التقويم غير موجودة." }, { status: 404, headers: NO_STORE });

  if (!(await canAccessPatient(session, data.patient.id))) {
    return NextResponse.json({ message: "غير مصرّح لك بالاطلاع على ملف هذا المريض." }, { status: 403, headers: NO_STORE });
  }

  const perms = await resolveSessionOrthoPermissions(session, {
    patientId: String(data.patient.id),
    caseId: String(caseId),
    caseNumber: data.workspace.caseNumber,
    doctorName: data.workspace.assignedDoctor,
  });

  if (!perms.permissions["ortho.module.access"]) {
    await logOrthoPrivacyAudit({
      actorId: String(session.userId),
      actorName: session.username,
      actorRole: session.role,
      action: "denied_attempt",
      permissionKey: "ortho.module.access",
      scopeType: "case",
      scopeValue: String(caseId),
      details: "Blocked workspace read (module access denied)",
    });
    return NextResponse.json({ message: "وحدة تقويم الأسنان محجوبة لهذا الحساب." }, { status: 403, headers: NO_STORE });
  }

  const filteredWorkspace = filterPatientCaseForPermissions(data.workspace, perms);
  filteredWorkspace.workspaceVersion = data.version;

  if (
    !perms.blindEntryMode &&
    canViewMoney(session.role) &&
    (perms.isOwner || perms.permissions["ortho.finance.view"]) &&
    perms.fieldMatrix.finance.canRead
  ) {
    filteredWorkspace.financialReference = await readCaseFinancialReference(
      getPool(),
      data.patient.id,
      caseId,
    );
  } else {
    delete filteredWorkspace.financialReference;
  }

  return NextResponse.json(
    {
      caseId,
      patientId: data.patient.id,
      version: data.version,
      workspace: filteredWorkspace,
      permissions: perms.permissions,
      fieldMatrix: perms.fieldMatrix,
      isOwner: perms.isOwner,
      canManagePrivacy: perms.canManagePrivacy,
      blindEntryMode: perms.blindEntryMode,
    },
    { headers: NO_STORE },
  );
}

export async function PUT(request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const canonical = await canonicalOrthoWorkspacePut(request, id);
  if (canonical) return canonical;

  const session = await requireSession();
  if (!session) {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  if (!WRITE_ROLES.has(session.role)) {
    return NextResponse.json({ message: "لا تملك صلاحية تعديل أو إدخال بيانات التقويم." }, { status: 403, headers: NO_STORE });
  }

  const caseId = Number(id);
  if (!Number.isInteger(caseId) || caseId <= 0) {
    return NextResponse.json({ message: "رقم الحالة غير صالح." }, { status: 400, headers: NO_STORE });
  }

  const existing = await getHydratedOrthoWorkspace(caseId);
  if (!existing) return NextResponse.json({ message: "حالة التقويم غير موجودة." }, { status: 404, headers: NO_STORE });

  if (!(await canAccessPatient(session, existing.patient.id))) {
    return NextResponse.json({ message: "غير مصرّح لك بتعديل ملف هذا المريض." }, { status: 403, headers: NO_STORE });
  }

  const perms = await resolveSessionOrthoPermissions(session, {
    patientId: String(existing.patient.id),
    caseId: String(caseId),
    caseNumber: existing.workspace.caseNumber,
    doctorName: existing.workspace.assignedDoctor,
  });

  if (!perms.permissions["ortho.module.access"]) {
    return NextResponse.json({ message: "وحدة تقويم الأسنان محجوبة لهذا الحساب." }, { status: 403, headers: NO_STORE });
  }

  const canWrite =
    perms.isOwner ||
    perms.permissions["ortho.data.edit"] ||
    perms.permissions["ortho.data.create"] ||
    perms.permissions["ortho.data.blind_create"] ||
    perms.permissions["ortho.adjustments.record"] ||
    perms.permissions["ortho.measurement.perform"] ||
    perms.permissions["ortho.measurement.edit"] ||
    perms.permissions["ortho.presentation.create"];

  if (!canWrite) {
    await logOrthoPrivacyAudit({
      actorId: String(session.userId),
      actorName: session.username,
      actorRole: session.role,
      action: "denied_attempt",
      permissionKey: "ortho.data.edit",
      scopeType: "case",
      scopeValue: String(caseId),
      details: "Blocked workspace update",
    });
    return NextResponse.json({ message: "لا تملك صلاحية تعديل أو إدخال بيانات التقويم." }, { status: 403, headers: NO_STORE });
  }

  let body: {
    command?: WorkspaceWriteCommand;
    expectedVersion?: number;
    clientRequestId?: string;
    workspace?: PatientCase;
    sessionEntry?: PatientCase["sessions"][number];
  };
  try {
    body = await readJsonBody(request, MESSAGES_BODY_LIMIT_BYTES);
  } catch (error) {
    return bodyErrorResponse(error) ?? NextResponse.json({ message: "بيانات غير صالحة." }, { status: 400, headers: NO_STORE });
  }

  if (body.command && !ALLOWED_COMMANDS.has(body.command)) {
    return NextResponse.json({ message: "أمر الحفظ غير صالح." }, { status: 400, headers: NO_STORE });
  }

  const expectedVersion =
    typeof body.expectedVersion === "number" && Number.isInteger(body.expectedVersion)
      ? body.expectedVersion
      : typeof body.workspace?.workspaceVersion === "number" && Number.isInteger(body.workspace.workspaceVersion)
        ? body.workspace.workspaceVersion
        : undefined;

  let targetWorkspace: PatientCase;

  if (perms.blindEntryMode) {
    if (
      body.command &&
      body.command !== "blind_entry_session" &&
      body.command !== "save_session" &&
      body.command !== "sync_workspace"
    ) {
      return NextResponse.json(
        { message: "حساب الإدخال المقيّد (Blind Entry) مصرّح له بإدخال الشدّة الجديدة وصورها فقط." },
        { status: 403, headers: NO_STORE },
      );
    }

    const incomingSessions = body.sessionEntry
      ? [body.sessionEntry]
      : Array.isArray(body.workspace?.sessions)
        ? body.workspace!.sessions
        : [];
    const existingSessionIds = new Set(existing.workspace.sessions.map((s) => s.id));
    const draftSessionIds = new Set(existing.workspace.sessions.filter((s) => s.isDraft).map((s) => s.id));
    const allowedIncomingSessions = incomingSessions
      .filter((s) => !existingSessionIds.has(s.id) || draftSessionIds.has(s.id))
      .map((s) => ({
        ...s,
        status: "draft" as const,
        approvedBy: undefined,
        approvedAt: undefined,
      }));

    const mergedBlindSessions = [
      ...allowedIncomingSessions.filter((s) => !existingSessionIds.has(s.id)),
      ...existing.workspace.sessions.map((ex) => {
        if (!ex.isDraft) return ex;
        const updatedDraft = allowedIncomingSessions.find((inc) => inc.id === ex.id);
        return updatedDraft ? { ...ex, ...updatedDraft, status: "draft" as const } : ex;
      }),
    ];

    targetWorkspace = {
      ...existing.workspace,
      sessions: mergedBlindSessions,
    };
  } else {
    if (!body.workspace || typeof body.workspace !== "object") {
      return NextResponse.json({ message: "ملف مساحة العمل مطلوب." }, { status: 400, headers: NO_STORE });
    }

    const canReadAnyAnalyses =
      perms.fieldMatrix.measurements_ceph.canRead ||
      perms.fieldMatrix.measurements_photo.canRead ||
      perms.fieldMatrix.measurements_3d.canRead ||
      perms.fieldMatrix.measurements_cast.canRead;

    targetWorkspace = {
      ...existing.workspace,
      ...body.workspace,
      questionnaire: perms.fieldMatrix.medical_history.canRead
        ? (body.workspace.questionnaire ?? existing.workspace.questionnaire)
        : existing.workspace.questionnaire,
      clinicalExam: perms.fieldMatrix.clinical_exam.canRead
        ? (body.workspace.clinicalExam ?? existing.workspace.clinicalExam)
        : existing.workspace.clinicalExam,
      media: perms.fieldMatrix.media.canRead
        ? (body.workspace.media ?? existing.workspace.media)
        : existing.workspace.media,
      analyses: canReadAnyAnalyses
        ? (body.workspace.analyses ?? existing.workspace.analyses)
        : existing.workspace.analyses,
      problems: perms.fieldMatrix.diagnosis.canRead
        ? (body.workspace.problems ?? existing.workspace.problems)
        : existing.workspace.problems,
      diagnosis: perms.fieldMatrix.diagnosis.canRead
        ? (body.workspace.diagnosis ?? existing.workspace.diagnosis)
        : existing.workspace.diagnosis,
      treatmentPlan: perms.fieldMatrix.treatment_plan.canRead
        ? (body.workspace.treatmentPlan ?? existing.workspace.treatmentPlan)
        : existing.workspace.treatmentPlan,
      sessions: perms.fieldMatrix.sessions.canRead
        ? (body.workspace.sessions ?? existing.workspace.sessions)
        : existing.workspace.sessions,
      retention: perms.fieldMatrix.retention.canRead
        ? (body.workspace.retention ?? existing.workspace.retention)
        : existing.workspace.retention,
      customReports: perms.fieldMatrix.reports.canRead
        ? (body.workspace.customReports ?? existing.workspace.customReports)
        : existing.workspace.customReports,
    };
  }

  const clientRequestId =
    (typeof body.clientRequestId === "string" && body.clientRequestId.trim()) ||
    request.headers.get("x-idempotency-key")?.trim() ||
    null;

  const saved = await saveOrthoWorkspace({
    caseId,
    workspace: targetWorkspace,
    actor: session.username,
    actorRole: session.role,
    expectedVersion,
    clientRequestId,
    command: body.command,
    isOwner: perms.isOwner,
    permissions: perms.permissions,
    blindEntryMode: perms.blindEntryMode,
  });

  if (!saved.ok) {
    return NextResponse.json(
      {
        ok: false,
        code: saved.code,
        currentVersion: saved.currentVersion,
        message: saved.message,
      },
      { status: saved.status, headers: NO_STORE },
    );
  }

  await recordAudit({
    action: "ortho.workspace.save",
    entity: "ortho_case",
    entityId: caseId,
    details: {
      patientId: existing.patient.id,
      command: body.command ?? "sync_workspace",
      version: saved.version,
      sessions: saved.workspace.sessions.length,
      media: saved.workspace.media.length,
      blindEntry: perms.blindEntryMode,
    },
    actor: session.username,
    actorRole: session.role,
  });

  if (perms.blindEntryMode || !perms.permissions["ortho.data.read"]) {
    return NextResponse.json(
      {
        ok: true,
        blindEntrySaved: true,
        version: saved.version,
      },
      { headers: NO_STORE },
    );
  }

  const filteredSaved = filterPatientCaseForPermissions(saved.workspace, perms);
  filteredSaved.workspaceVersion = saved.version;
  if (
    canViewMoney(session.role) &&
    (perms.isOwner || perms.permissions["ortho.finance.view"]) &&
    perms.fieldMatrix.finance.canRead
  ) {
    filteredSaved.financialReference = await readCaseFinancialReference(
      getPool(),
      existing.patient.id,
      caseId,
    );
  } else {
    delete filteredSaved.financialReference;
  }

  return NextResponse.json(
    {
      ok: true,
      version: saved.version,
      idempotentReplay: Boolean(saved.idempotentReplay),
      workspace: filteredSaved,
    },
    { headers: NO_STORE },
  );
}

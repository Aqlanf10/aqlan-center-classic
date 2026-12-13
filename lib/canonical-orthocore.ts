import "server-only";
import { NextResponse } from "next/server";
import { NO_STORE } from "./canonical-patient-http";
import { runCanonicalReadSnapshot } from "./canonical-read-snapshot";
import {
  CLINIC_TIME_ZONE,
  getOrthoCaseWith,
  getPatientWith,
  getPool,
  insertAuditRow,
  listUsersWith,
  patientInDoctorScopeWith,
  recordDocumentOn,
  type DbClient,
} from "./db";
import { putFile, removeFileByKey } from "./files";
import {
  bodyErrorResponse,
  readBoundedBody,
  readBoundedFormData,
  readJsonBody,
} from "./http-body";
import { contentMatchesMimeType } from "./magic-bytes";
import {
  createOrGetDraftAdjustment,
  findAdjustmentPhotoByDocumentId,
  findIdempotentAdjustmentPhoto,
  getAdjustmentContext,
  getAdjustmentLock,
  linkAdjustmentPhoto,
  listAdjustmentPhotos,
  normalizeCapturePhase,
  resolveActiveVisitIdForPatient,
  setAdjustmentLock,
  verifyParentPhotoBelongsToAdjustment,
  type SqlQueryable,
} from "./ortho-adjustment-photos-db";
import { readCaseFinancialReference } from "./ortho-financial-reference-db";
import {
  applyOrthoPrivacyPresetDb,
  canSessionManagePermissionKey,
  createOrthoDelegationDb,
  createOrthoPermissionRuleDb,
  listActiveOrthoDelegations,
  listAllOrthoRules,
  listOrthoPrivacyAuditLogs,
  listOwnerUserIds,
  logOrthoPrivacyAudit,
  resolveSessionOrthoPermissions,
  revokeOrthoDelegationDb,
  revokeOrthoPermissionRuleDb,
  type OrthoActorSession,
} from "./ortho-privacy-db";
import {
  countActorAiUsageWindow,
  detectWorkspaceDataConflicts,
  getHydratedOrthoWorkspace,
  listAqlanAiUsageLogs,
  logAqlanAiUsage,
  saveOrthoWorkspace,
} from "./ortho-workspace-db";
import {
  AQLAN_LOCAL_TEMPLATES,
  buildDeterministicEduCaseCode,
  buildLocalCompletenessAudit,
  buildReportPresentationDraftHelper,
  detectClinicalPhiInPrompt,
  ORTHO_SCIENTIFIC_LIBRARY,
  resolveOrthoNavigationHelper,
} from "./orthocore/aqlanAiEngine";
import {
  filterPatientCaseForPermissions,
  isOrthoPermissionKey,
  isOrthoScopeType,
  ORTHO_FIELD_PERMISSION_MATRIX,
  ORTHO_PERMISSION_CATALOG,
  ORTHO_SCOPE_TYPES,
  OWNER_ONLY_PERMISSIONS,
  type OrthoPermissionEffect,
  type OrthoPermissionKey,
  type OrthoSubjectType,
} from "./orthocore/orthoPermissions";
import type { PatientCase, UserRole, WorkspaceWriteCommand } from "./orthocore/types";
import { clinicDateString } from "./schedule";
import {
  AI_CHAT_BODY_LIMIT_BYTES,
  JSON_BODY_LIMIT_BYTES,
  MESSAGES_BODY_LIMIT_BYTES,
  SETTINGS_BODY_LIMIT_BYTES,
  UPLOAD_BODY_LIMIT_BYTES,
} from "./security-limits";
import type { StaffRecordConstraint } from "./staff-capabilities";
import { staffAdmissionRefusal } from "./staff-capability-editor";
import {
  staffOperationCapabilities,
  staffOperationIdentity,
  staffOperationIsProtectedOwner,
  staffOperationPatientScope,
  withStaffOperation,
} from "./staff-operation-runtime";
import { selectRequestStaffEnvelope } from "./staff-session-admission";

const MAX_BYTES = 8 * 1024 * 1024;
const SESSION_ENDED = "انتهت الجلسة. سجّل الدخول من جديد.";

class CanonicalOrthoCoreRefusal extends Error {
  constructor(
    readonly code: string,
    readonly status: 400 | 401 | 403 | 404 | 409 | 415 | 429,
    message: string,
    readonly extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "CanonicalOrthoCoreRefusal";
  }
}

function orthoFailure(error: unknown, fallback: string): NextResponse {
  if (error instanceof CanonicalOrthoCoreRefusal) {
    return NextResponse.json(
      { code: error.code, message: error.message, ...(error.extra ?? {}) },
      { status: error.status, headers: NO_STORE },
    );
  }
  const refusal = staffAdmissionRefusal(error);
  if (refusal) {
    return NextResponse.json(
      { code: refusal.code, message: refusal.message },
      { status: refusal.status, headers: NO_STORE },
    );
  }
  return NextResponse.json({ message: fallback }, { status: 500, headers: NO_STORE });
}

async function assertPatientInScope(
  q: Pick<DbClient, "query">,
  patientId: number,
  scope: StaffRecordConstraint,
): Promise<void> {
  if (scope.kind === "none") {
    throw new CanonicalOrthoCoreRefusal("patient_scope_none", 403, "نطاق ملفات المرضى غير مفعّل لهذا الحساب.");
  }
  const patient = await getPatientWith(q, patientId);
  if (!patient) {
    throw new CanonicalOrthoCoreRefusal("patient_not_found", 404, "ملف المريض غير موجود.");
  }
  if (scope.kind === "own") {
    const ok = await patientInDoctorScopeWith(q, scope.clinicianPartyId, patientId);
    if (!ok) {
      throw new CanonicalOrthoCoreRefusal("patient_not_found", 404, "ملف المريض غير موجود.");
    }
  }
}

function toOrthoRole(role: string): UserRole {
  if (role === "admin") return "admin";
  if (role === "doctor") return "doctor";
  if (role === "assistant") return "assistant";
  return "reception";
}

function isValidStlSignature(bytes: Buffer): boolean {
  if (bytes.length >= 84) {
    const triCount = bytes.readUInt32LE(80);
    if (triCount > 0 && triCount <= 1_000_000 && 84 + triCount * 50 === bytes.length) return true;
  }
  const head = bytes.subarray(0, Math.min(bytes.length, 4096)).toString("utf8").trimStart();
  return /^solid\b/i.test(head) && /\bfacet\s+normal\b/i.test(head) && /\bvertex\b/i.test(head);
}

function isValidObjSignature(bytes: Buffer): boolean {
  if (bytes.length < 12) return false;
  const sample = bytes.subarray(0, Math.min(bytes.length, 32768)).toString("utf8");
  return /^v\s+[-+]?\d/m.test(sample) && /^f\s+\d/m.test(sample);
}

function isValidPlySignature(bytes: Buffer): boolean {
  if (bytes.length < 16) return false;
  const head = bytes.subarray(0, Math.min(bytes.length, 512)).toString("ascii");
  return /^ply\r?\n/.test(head) && /\bend_header\r?\n/.test(head);
}

export function detectVerifiedOrthoMediaExtension(filename: string, _mime: string, bytes: Buffer): string | null {
  if (bytes.length === 0) return null;
  if (contentMatchesMimeType(bytes, "image/jpeg")) return "jpg";
  if (contentMatchesMimeType(bytes, "image/png")) return "png";
  if (contentMatchesMimeType(bytes, "image/webp")) return "webp";
  if (contentMatchesMimeType(bytes, "application/pdf")) return "pdf";
  if (bytes.length >= 132 && bytes.subarray(128, 132).toString("ascii") === "DICM") return "dcm";
  const ext = (filename.split(".").pop() || "").toLowerCase();
  if (ext === "stl" && isValidStlSignature(bytes)) return "stl";
  if (ext === "obj" && isValidObjSignature(bytes)) return "obj";
  if (ext === "ply" && isValidPlySignature(bytes)) return "ply";
  return null;
}

/* ── 1) POST /api/ortho/[id]/adjustments/draft ────────────────────────────── */

export async function canonicalOrthoAdjustmentDraftPost(
  request: Request,
  rawId: string,
): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  const caseId = Number(rawId);
  if (!Number.isInteger(caseId) || caseId <= 0) {
    return NextResponse.json({ message: "رقم حالة التقويم غير صالح." }, { status: 400, headers: NO_STORE });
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
  } catch (error) {
    const bounded = bodyErrorResponse(error);
    if (bounded) {
      bounded.headers.set("Cache-Control", "private, no-store");
      return bounded;
    }
    return NextResponse.json({ message: "بيانات غير صالحة." }, { status: 400, headers: NO_STORE });
  }

  const clientRequestKey = String(body?.clientRequestKey ?? "").trim();
  if (!clientRequestKey) {
    return NextResponse.json(
      { message: "مفتاح عدم التكرار (clientRequestKey) مطلوب لإنشاء مسودة الشدّة." },
      { status: 400, headers: NO_STORE },
    );
  }

  try {
    const outcome = await withStaffOperation(
      getPool(),
      selected.handle,
      "clinical.ortho.edit",
      async (client, handle) => {
        const pScope = await staffOperationPatientScope(client, handle, "clinical.ortho.edit");
        const today = clinicDateString(new Date(), CLINIC_TIME_ZONE);
        const orthoCase = await getOrthoCaseWith(client, caseId, today);
        if (!orthoCase) {
          throw new CanonicalOrthoCoreRefusal("case_not_found", 404, "حالة التقويم غير موجودة.");
        }
        await assertPatientInScope(client, orthoCase.patientId, pScope);

        const identity = await staffOperationIdentity(client, handle, "clinical.ortho.edit");
        const isOwner = await staffOperationIsProtectedOwner(client, handle, "clinical.ortho.edit");
        const patient = await getPatientWith(client, orthoCase.patientId);
        const actorSession: OrthoActorSession = {
          userId: identity.userId,
          username: identity.username,
          role: identity.role as never,
          isOwner,
        };
        const perms = await resolveSessionOrthoPermissions(
          actorSession,
          {
            patientId: String(orthoCase.patientId),
            caseId: String(caseId),
            caseNumber: patient?.patientNumber ? `ORT-${patient.patientNumber}-${orthoCase.id}` : `ORT-${orthoCase.id}`,
            doctorName: orthoCase.responsibleDoctorName ?? undefined,
          },
          client as unknown as SqlQueryable,
        );
        const canCreateDraft =
          perms.isOwner ||
          perms.permissions["ortho.adjustments.record"] ||
          perms.permissions["ortho.photo.upload"] ||
          perms.permissions["ortho.data.blind_create"];
        if (!perms.permissions["ortho.module.access"] || !canCreateDraft) {
          throw new CanonicalOrthoCoreRefusal(
            "ortho_privacy_denied",
            403,
            "لا تملك صلاحية إنشاء مسودة جلسة شدّة أو رفع صورها.",
          );
        }

        const result = await createOrGetDraftAdjustment(
          {
            caseId,
            clientRequestKey,
            doneOn: body.doneOn ?? null,
            phase: body.phase ?? null,
            performingDoctor: body.performingDoctor ?? identity.username,
            recordedBy: identity.username,
            visitId: typeof body.visitId === "number" ? body.visitId : null,
          },
          client as unknown as SqlQueryable,
        );
        if (!result.ok) {
          throw new CanonicalOrthoCoreRefusal(
            "draft_refused",
            result.status as 400 | 404 | 409,
            result.message,
          );
        }
        if (!result.idempotentHit) {
          await insertAuditRow(client, {
            action: "ortho.adjustment.draft_create",
            entity: "ortho_adjustment",
            entityId: result.adjustmentId,
            details: {
              caseId,
              patientId: result.patientId,
              visitId: result.visitId,
              performingDoctor: result.performingDoctor,
            },
            actor: identity.username,
            actorRole: identity.role,
          });
        }
        return result;
      },
    );

    return NextResponse.json(
      {
        ok: true,
        idempotentHit: outcome.idempotentHit,
        adjustmentId: outcome.adjustmentId,
        sessionId: `adj-${outcome.adjustmentId}`,
        caseId: outcome.caseId,
        patientId: outcome.patientId,
        visitId: outcome.visitId,
        doneOn: outcome.doneOn,
        isDraft: outcome.isDraft,
        performingDoctor: outcome.performingDoctor,
      },
      { status: outcome.idempotentHit ? 200 : 201, headers: NO_STORE },
    );
  } catch (error) {
    return orthoFailure(error, "تعذّر إنشاء مسودة جلسة الشدّة.");
  }
}

/* ── 2) POST /api/ortho/[id]/media ────────────────────────────────────────── */

export async function canonicalOrthoMediaPost(
  request: Request,
  rawId: string,
): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  const caseId = Number(rawId);
  if (!Number.isInteger(caseId) || caseId <= 0) {
    return NextResponse.json({ message: "رقم الحالة غير صالح." }, { status: 400, headers: NO_STORE });
  }

  let form: FormData;
  try {
    form = await readBoundedFormData(request, UPLOAD_BODY_LIMIT_BYTES);
  } catch (error) {
    const bounded = bodyErrorResponse(error);
    if (bounded) {
      bounded.headers.set("Cache-Control", "private, no-store");
      return bounded;
    }
    return NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
  }

  const file = form.get("file");
  if (!(file instanceof File) || file.size === 0 || file.size > 24 * 1024 * 1024) {
    return NextResponse.json({ message: "ملف صالح مطلوب (حتى 24MB)." }, { status: 400, headers: NO_STORE });
  }
  const bytes = Buffer.from(await file.arrayBuffer());
  const ext = detectVerifiedOrthoMediaExtension(file.name, file.type, bytes);
  if (!ext) {
    return NextResponse.json(
      { message: "نوع الملف غير مدعوم أو التوقيع الثنائي للملف غير صالح." },
      { status: 415, headers: NO_STORE },
    );
  }

  const stored = await putFile(bytes, ext);
  try {
    const payload = await withStaffOperation(
      getPool(),
      selected.handle,
      "clinical.ortho.edit",
      async (client, handle) => {
        const pScope = await staffOperationPatientScope(client, handle, "clinical.ortho.edit");
        const today = clinicDateString(new Date(), CLINIC_TIME_ZONE);
        const orthoCase = await getOrthoCaseWith(client, caseId, today);
        if (!orthoCase) {
          throw new CanonicalOrthoCoreRefusal("case_not_found", 404, "الحالة غير موجودة.");
        }
        await assertPatientInScope(client, orthoCase.patientId, pScope);

        const identity = await staffOperationIdentity(client, handle, "clinical.ortho.edit");
        const isOwner = await staffOperationIsProtectedOwner(client, handle, "clinical.ortho.edit");
        const perms = await resolveSessionOrthoPermissions(
          { userId: identity.userId, username: identity.username, role: identity.role as never, isOwner },
          {
            patientId: String(orthoCase.patientId),
            caseNumber: String(caseId),
            doctorName: orthoCase.responsibleDoctorName ?? undefined,
            section: "media",
            tab: "media",
            field: "media",
            operation: "edit",
          },
          client as unknown as SqlQueryable,
        );
        if (
          !perms.isOwner &&
          (!perms.permissions["ortho.module.access"] ||
            (!perms.permissions["ortho.photo.upload"] && !perms.permissions["ortho.photo.capture"]))
        ) {
          throw new CanonicalOrthoCoreRefusal("ortho_media_denied", 403, "لا تملك صلاحية رفع الصور أو الأشعة.");
        }
        if ((ext === "dcm" || ext === "stl" || ext === "obj" || ext === "ply") && !perms.isOwner && !perms.permissions["ortho.tab.models3d"]) {
          throw new CanonicalOrthoCoreRefusal("ortho_models_denied", 403, "لا تملك صلاحية رفع ملفات النماذج ثلاثية الأبعاد أو CBCT.");
        }

        const title = String(form.get("title") || file.name || `ortho-${Date.now()}`).slice(0, 140);
        const photoStage = String(form.get("photoStage") || "progress").slice(0, 40);
        const photoView = String(form.get("photoView") || "other").slice(0, 40);
        const kindRaw = String(form.get("kind") || "");
        const defaultKind =
          ext === "dcm"
            ? "cbct"
            : ext === "stl" || ext === "obj" || ext === "ply"
              ? "model_3d"
              : ext === "pdf"
                ? "pdf"
                : "photo";
        const kind = (
          ["opg", "ceph", "photo", "pdf", "cbct", "model_3d"].includes(kindRaw) ? kindRaw : defaultKind
        ) as never;
        const explicitVisitIdRaw = Number(form.get("visitId") || 0);
        const resolvedVisitId =
          Number.isInteger(explicitVisitIdRaw) && explicitVisitIdRaw > 0
            ? explicitVisitIdRaw
            : await resolveActiveVisitIdForPatient(orthoCase.patientId, today, client as unknown as SqlQueryable);
        const canonicalMime =
          ext === "jpg"
            ? "image/jpeg"
            : ext === "png"
              ? "image/png"
              : ext === "webp"
                ? "image/webp"
                : ext === "pdf"
                  ? "application/pdf"
                  : ext === "dcm"
                    ? "application/dicom"
                    : "application/octet-stream";

        const doc = await recordDocumentOn(client, {
          patientId: orthoCase.patientId,
          visitId: resolvedVisitId,
          kind,
          title,
          mimeType: canonicalMime,
          sizeBytes: stored.sizeBytes,
          sha256: stored.sha256,
          storageKey: stored.key,
          note: `مرفوع من مساحة التقويم المتقدمة — حالة #${caseId}`,
          takenOn: today,
          uploadedBy: identity.username,
          orthoCaseId: caseId,
          photoStage,
          photoView,
        });

        await insertAuditRow(client, {
          action: "document.upload",
          entity: "patient_document",
          entityId: doc.id,
          details: {
            patientId: orthoCase.patientId,
            caseId,
            visitId: resolvedVisitId,
            title,
            ext,
            deduplicated: stored.deduplicated,
          },
          actor: identity.username,
          actorRole: identity.role,
        });

        return {
          documentId: doc.id,
          visitId: resolvedVisitId,
          url: `/api/documents/${doc.id}`,
          originalName: file.name,
          mimeType: doc.mimeType,
          size: stored.sizeBytes,
          deduplicated: stored.deduplicated,
        };
      },
    );
    return NextResponse.json(payload, { status: 201, headers: NO_STORE });
  } catch (error) {
    if (!stored.deduplicated) {
      await removeFileByKey(stored.key).catch(() => {});
    }
    return orthoFailure(error, "تعذّر رفع وسائط التقويم.");
  }
}

/* ── 3) POST /api/ortho/[id]/media/derived ────────────────────────────────── */

function extractDocId(raw?: string | number | null): number | null {
  if (typeof raw === "number" && Number.isInteger(raw) && raw > 0) return raw;
  if (typeof raw === "string") {
    const m = /(?:^doc-|^\/api\/documents\/|^)(\d+)$/.exec(raw.trim());
    if (m) return Number(m[1]);
  }
  return null;
}

function extractAdjId(raw?: string | number | null): number | null {
  if (typeof raw === "number" && Number.isInteger(raw) && raw > 0) return raw;
  if (typeof raw === "string") {
    const m = /(?:^adj-|^)(\d+)$/.exec(raw.trim());
    if (m) return Number(m[1]);
  }
  return null;
}

export async function canonicalOrthoMediaDerivedPost(
  request: Request,
  rawId: string,
): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  const caseId = Number(rawId);
  if (!Number.isInteger(caseId) || caseId <= 0) {
    return NextResponse.json({ message: "رقم الحالة غير صالح." }, { status: 400, headers: NO_STORE });
  }

  let body: {
    dataUrl?: string;
    baseName?: string;
    parentMediaId?: string;
    parentDocumentId?: number;
    adjustmentId?: string | number | null;
  };
  try {
    body = await readJsonBody(request, MESSAGES_BODY_LIMIT_BYTES);
  } catch (error) {
    const bounded = bodyErrorResponse(error);
    if (bounded) {
      bounded.headers.set("Cache-Control", "private, no-store");
      return bounded;
    }
    return NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
  }

  const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(body?.dataUrl || "");
  if (!match) {
    return NextResponse.json({ message: "صيغة الصورة المشتقة غير صالحة." }, { status: 400, headers: NO_STORE });
  }
  const mimeType = match[1];
  const ext = mimeType === "image/png" ? "png" : mimeType === "image/webp" ? "webp" : "jpg";
  const bytes = Buffer.from(match[2], "base64");
  if (bytes.length === 0 || bytes.length > 15 * 1024 * 1024) {
    return NextResponse.json({ message: "حجم الصورة غير مسموح." }, { status: 400, headers: NO_STORE });
  }

  const stored = await putFile(bytes, ext);
  try {
    const payload = await withStaffOperation(
      getPool(),
      selected.handle,
      "clinical.ortho.edit",
      async (client, handle) => {
        const pScope = await staffOperationPatientScope(client, handle, "clinical.ortho.edit");
        const today = clinicDateString(new Date(), CLINIC_TIME_ZONE);
        const orthoCase = await getOrthoCaseWith(client, caseId, today);
        if (!orthoCase) {
          throw new CanonicalOrthoCoreRefusal("case_not_found", 404, "الحالة غير موجودة.");
        }
        await assertPatientInScope(client, orthoCase.patientId, pScope);

        const identity = await staffOperationIdentity(client, handle, "clinical.ortho.edit");
        const isOwner = await staffOperationIsProtectedOwner(client, handle, "clinical.ortho.edit");
        const tx = client as unknown as SqlQueryable;
        const perms = await resolveSessionOrthoPermissions(
          { userId: identity.userId, username: identity.username, role: identity.role as never, isOwner },
          {
            patientId: String(orthoCase.patientId),
            caseId: String(caseId),
            doctorName: orthoCase.responsibleDoctorName ?? undefined,
          },
          tx,
        );
        if (!perms.permissions["ortho.module.access"] || (!perms.isOwner && !perms.permissions["ortho.photo.edit"])) {
          throw new CanonicalOrthoCoreRefusal("ortho_photo_edit_denied", 403, "لا تملك صلاحية تحرير الصور السريرية.");
        }

        const parentDocId = extractDocId(body.parentDocumentId ?? body.parentMediaId ?? null);
        const requestedAdjId = extractAdjId(body.adjustmentId ?? null);
        let verifiedParentAdjPhoto: Awaited<ReturnType<typeof findAdjustmentPhotoByDocumentId>> = null;
        let verifiedAdjustmentId: number | null = requestedAdjId;
        let inheritedPhotoStage = "progress";
        let inheritedPhotoView = "other";
        let inheritedVisitId: number | null = null;

        if (parentDocId !== null) {
          const parentDocRes = await client.query<{
            id: number;
            patient_id: number;
            ortho_case_id: number | null;
            adjustment_id: number | null;
            visit_id: number | null;
            photo_stage: string | null;
            photo_view: string | null;
            removed_at: string | Date | null;
          }>(
            `SELECT id, patient_id, ortho_case_id, adjustment_id, visit_id, photo_stage, photo_view, removed_at
             FROM patient_documents WHERE id = $1`,
            [parentDocId],
          );
          const parentDoc = parentDocRes.rows[0];
          if (!parentDoc || parentDoc.removed_at !== null) {
            throw new CanonicalOrthoCoreRefusal("parent_missing", 404, "الصورة الأصلية غير موجودة.");
          }
          if (
            Number(parentDoc.patient_id) !== orthoCase.patientId ||
            (parentDoc.ortho_case_id !== null && Number(parentDoc.ortho_case_id) !== caseId)
          ) {
            throw new CanonicalOrthoCoreRefusal("parent_mismatch", 400, "الصورة المشتقة يجب أن تنتمي إلى نفس المريض وحالة التقويم الأصلية.");
          }
          verifiedParentAdjPhoto = await findAdjustmentPhotoByDocumentId(parentDocId, tx);
          const parentAdjId =
            verifiedParentAdjPhoto?.adjustmentId ??
            (parentDoc.adjustment_id !== null ? Number(parentDoc.adjustment_id) : null);
          if (requestedAdjId !== null && parentAdjId !== null && requestedAdjId !== parentAdjId) {
            throw new CanonicalOrthoCoreRefusal("adj_mismatch", 400, "الصورة المشتقة لا تنتمي إلى نفس جلسة الشدّة المرتبطة بالصورة الأصلية.");
          }
          verifiedAdjustmentId = parentAdjId ?? requestedAdjId;
          inheritedPhotoStage = verifiedParentAdjPhoto?.photoStage || parentDoc.photo_stage || "progress";
          inheritedPhotoView = verifiedParentAdjPhoto?.photoView || parentDoc.photo_view || "other";
          inheritedVisitId =
            verifiedParentAdjPhoto?.visitId ?? (parentDoc.visit_id !== null ? Number(parentDoc.visit_id) : null);
        } else if (requestedAdjId !== null) {
          throw new CanonicalOrthoCoreRefusal("parent_required", 400, "حفظ صورة مشتقة داخل جلسة شدّة يتطلب تحديد الصورة الأصلية (parentMediaId).");
        }

        if (verifiedAdjustmentId !== null) {
          const adjCaseRes = await client.query<{ case_id: number; visit_id: number | null }>(
            "SELECT case_id, visit_id FROM ortho_adjustments WHERE id = $1",
            [verifiedAdjustmentId],
          );
          if (!adjCaseRes.rows[0] || Number(adjCaseRes.rows[0].case_id) !== caseId) {
            throw new CanonicalOrthoCoreRefusal("adj_case_mismatch", 400, "جلسة الشدّة المحددة لا تنتمي إلى حالة التقويم الحالية.");
          }
          const lock = await getAdjustmentLock(verifiedAdjustmentId, tx);
          if (lock?.locked) {
            throw new CanonicalOrthoCoreRefusal(
              "adjustment_locked",
              409,
              "جلسة الشدّة المرتبطة بهذه الصورة معتمدة ومقفلة؛ أعد فتحها بصلاحية رسمية قبل تحرير صورها.",
            );
          }
          if (inheritedVisitId === null && adjCaseRes.rows[0].visit_id !== null) {
            inheritedVisitId = Number(adjCaseRes.rows[0].visit_id);
          }
        }
        if (inheritedVisitId === null) {
          inheritedVisitId = await resolveActiveVisitIdForPatient(orthoCase.patientId, today, tx);
        }

        const title = `${(body.baseName || "ortho-photo").slice(0, 90)} (نسخة معدّلة)`;
        const docRes = await client.query<{ id: number }>(
          `INSERT INTO patient_documents
             (patient_id, visit_id, kind, title, mime_type, size_bytes, sha256, storage_key,
              note, taken_on, uploaded_by, ortho_case_id, adjustment_id, photo_stage, photo_view)
           VALUES ($1,$2,'photo',$3,$4,$5,$6,$7,$8,$9::date,$10,$11,$12,$13,$14)
           RETURNING id`,
          [
            orthoCase.patientId,
            inheritedVisitId,
            title,
            mimeType,
            stored.sizeBytes,
            stored.sha256,
            stored.key,
            `نسخة معدّلة غير إتلافية (الأصل محفوظ) — حالة تقويم #${caseId}`,
            today,
            identity.username,
            caseId,
            verifiedAdjustmentId,
            inheritedPhotoStage,
            inheritedPhotoView,
          ],
        );
        const documentId = Number(docRes.rows[0].id);

        let derivedAdjustmentPhotoId: number | null = null;
        if (verifiedAdjustmentId !== null) {
          derivedAdjustmentPhotoId = await linkAdjustmentPhoto(
            {
              adjustmentId: verifiedAdjustmentId,
              caseId,
              patientId: orthoCase.patientId,
              visitId: inheritedVisitId,
              documentId,
              parentPhotoId: verifiedParentAdjPhoto?.id ?? null,
              photoStage: inheritedPhotoStage,
              capturePhase: verifiedParentAdjPhoto?.capturePhase ?? "general",
              photoView: inheritedPhotoView,
              caption: title,
              isDerived: true,
              performingDoctor: verifiedParentAdjPhoto?.performingDoctor ?? identity.username,
              uploadedBy: identity.username,
            },
            tx,
          );
        }

        await insertAuditRow(client, {
          action: "ortho.adjustment.photo_derive",
          entity: "patient_document",
          entityId: documentId,
          details: {
            patientId: orthoCase.patientId,
            caseId,
            adjustmentId: verifiedAdjustmentId,
            parentDocumentId: parentDocId,
            derivedAdjustmentPhotoId,
            title,
          },
          actor: identity.username,
          actorRole: identity.role,
        });

        return {
          documentId,
          adjustmentPhotoId: derivedAdjustmentPhotoId,
          adjustmentId: verifiedAdjustmentId,
          url: `/api/documents/${documentId}`,
        };
      },
    );
    return NextResponse.json(payload, { status: 201, headers: NO_STORE });
  } catch (error) {
    if (!stored.deduplicated) {
      await removeFileByKey(stored.key).catch(() => {});
    }
    return orthoFailure(error, "تعذّر حفظ النسخة المعدّلة للصورة.");
  }
}

/* ── 4) GET & PUT /api/ortho/[id]/workspace ───────────────────────────────── */

const ALLOWED_WORKSPACE_COMMANDS = new Set<WorkspaceWriteCommand>([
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

export async function canonicalOrthoWorkspaceGet(rawId: string): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  const caseId = Number(rawId);
  if (!Number.isInteger(caseId) || caseId <= 0) {
    return NextResponse.json({ message: "رقم الحالة غير صالح." }, { status: 400, headers: NO_STORE });
  }

  try {
    const payload = await runCanonicalReadSnapshot(
      selected.handle,
      "read:ortho.workspace",
      async (q, scope) => {
        const data = await getHydratedOrthoWorkspace(caseId, q as unknown as SqlQueryable);
        if (!data) {
          throw new CanonicalOrthoCoreRefusal("case_not_found", 404, "حالة التقويم غير موجودة.");
        }
        await assertPatientInScope(q, data.patient.id, scope.patientScope);

        const isOwner = scope.ownerMay("staff.role.change");
        const perms = await resolveSessionOrthoPermissions(
          { userId: scope.userId, username: scope.username, role: scope.role as never, isOwner },
          {
            patientId: String(data.patient.id),
            caseId: String(caseId),
            caseNumber: data.workspace.caseNumber,
            doctorName: data.workspace.assignedDoctor,
          },
          q as unknown as SqlQueryable,
        );
        if (!perms.permissions["ortho.module.access"]) {
          throw new CanonicalOrthoCoreRefusal("ortho_module_denied", 403, "وحدة تقويم الأسنان محجوبة لهذا الحساب.");
        }

        const filteredWorkspace = filterPatientCaseForPermissions(data.workspace, perms);
        filteredWorkspace.workspaceVersion = data.version;

        const canReadFinance =
          scope.granted("finance.invoices.view") || scope.granted("finance.patient-ledger.view");
        if (
          !perms.blindEntryMode &&
          canReadFinance &&
          (perms.isOwner || perms.permissions["ortho.finance.view"]) &&
          perms.fieldMatrix.finance.canRead
        ) {
          filteredWorkspace.financialReference = await readCaseFinancialReference(
            q as unknown as DbClient,
            data.patient.id,
            caseId,
          );
        } else {
          delete filteredWorkspace.financialReference;
        }

        return {
          caseId,
          patientId: data.patient.id,
          version: data.version,
          workspace: filteredWorkspace,
          permissions: perms.permissions,
          fieldMatrix: perms.fieldMatrix,
          isOwner: perms.isOwner,
          canManagePrivacy: perms.canManagePrivacy,
          blindEntryMode: perms.blindEntryMode,
        };
      },
      { errorPrefix: "CANONICAL_ORTHO_WORKSPACE", maxBytes: MAX_BYTES },
    );
    return NextResponse.json(payload, { headers: NO_STORE });
  } catch (error) {
    return orthoFailure(error, "تعذّر تحميل مساحة عمل التقويم.");
  }
}

export async function canonicalOrthoWorkspacePut(
  request: Request,
  rawId: string,
): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  const caseId = Number(rawId);
  if (!Number.isInteger(caseId) || caseId <= 0) {
    return NextResponse.json({ message: "رقم الحالة غير صالح." }, { status: 400, headers: NO_STORE });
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
    const bounded = bodyErrorResponse(error);
    if (bounded) {
      bounded.headers.set("Cache-Control", "private, no-store");
      return bounded;
    }
    return NextResponse.json({ message: "بيانات غير صالحة." }, { status: 400, headers: NO_STORE });
  }

  if (body?.command && !ALLOWED_WORKSPACE_COMMANDS.has(body.command)) {
    return NextResponse.json({ message: "أمر الحفظ غير صالح." }, { status: 400, headers: NO_STORE });
  }

  const clientRequestId =
    (typeof body?.clientRequestId === "string" && body.clientRequestId.trim()) ||
    request.headers.get("x-idempotency-key")?.trim() ||
    null;

  try {
    const payload = await withStaffOperation(
      getPool(),
      selected.handle,
      "clinical.ortho.edit",
      async (client, handle) => {
        const pScope = await staffOperationPatientScope(client, handle, "clinical.ortho.edit");
        const tx = client as unknown as SqlQueryable;
        const existing = await getHydratedOrthoWorkspace(caseId, tx);
        if (!existing) {
          throw new CanonicalOrthoCoreRefusal("case_not_found", 404, "حالة التقويم غير موجودة.");
        }
        await assertPatientInScope(client, existing.patient.id, pScope);

        const identity = await staffOperationIdentity(client, handle, "clinical.ortho.edit");
        const isOwner = await staffOperationIsProtectedOwner(client, handle, "clinical.ortho.edit");
        const extraCaps = await staffOperationCapabilities(
          client,
          handle,
          "clinical.ortho.edit",
          ["finance.invoices.view", "finance.patient-ledger.view"] as const,
        );
        const perms = await resolveSessionOrthoPermissions(
          { userId: identity.userId, username: identity.username, role: identity.role as never, isOwner },
          {
            patientId: String(existing.patient.id),
            caseId: String(caseId),
            caseNumber: existing.workspace.caseNumber,
            doctorName: existing.workspace.assignedDoctor,
          },
          tx,
        );
        if (!perms.permissions["ortho.module.access"]) {
          throw new CanonicalOrthoCoreRefusal("ortho_module_denied", 403, "وحدة تقويم الأسنان محجوبة لهذا الحساب.");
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
          throw new CanonicalOrthoCoreRefusal("ortho_write_denied", 403, "لا تملك صلاحية تعديل أو إدخال بيانات التقويم.");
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
            throw new CanonicalOrthoCoreRefusal(
              "blind_entry_restricted",
              403,
              "حساب الإدخال المقيّد (Blind Entry) مصرّح له بإدخال الشدّة الجديدة وصورها فقط.",
            );
          }
          const incomingSessions = body.sessionEntry
            ? [body.sessionEntry]
            : Array.isArray(body.workspace?.sessions)
              ? body.workspace!.sessions
              : [];
          const existingSessionIds = new Set(existing.workspace.sessions.map((s) => s.id));
          const draftSessionIds = new Set(
            existing.workspace.sessions.filter((s) => s.isDraft).map((s) => s.id),
          );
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
            throw new CanonicalOrthoCoreRefusal("workspace_required", 400, "ملف مساحة العمل مطلوب.");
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

        const saved = await saveOrthoWorkspace(
          {
            caseId,
            workspace: targetWorkspace,
            actor: identity.username,
            actorRole: identity.role,
            expectedVersion,
            clientRequestId,
            command: body.command,
            isOwner: perms.isOwner,
            permissions: perms.permissions,
            blindEntryMode: perms.blindEntryMode,
          },
          client,
        );
        if (!saved.ok) {
          throw new CanonicalOrthoCoreRefusal(
            saved.code ?? "workspace_save_refused",
            saved.status as 400 | 403 | 404 | 409,
            saved.message,
            { ok: false, ...(saved.currentVersion !== undefined ? { currentVersion: saved.currentVersion } : {}) },
          );
        }

        await insertAuditRow(client, {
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
          actor: identity.username,
          actorRole: identity.role,
        });

        if (perms.blindEntryMode || !perms.permissions["ortho.data.read"]) {
          return {
            ok: true,
            blindEntrySaved: true,
            version: saved.version,
          };
        }

        const filteredSaved = filterPatientCaseForPermissions(saved.workspace, perms);
        filteredSaved.workspaceVersion = saved.version;
        const canReadFinance =
          extraCaps.has("finance.invoices.view") || extraCaps.has("finance.patient-ledger.view");
        if (
          canReadFinance &&
          (perms.isOwner || perms.permissions["ortho.finance.view"]) &&
          perms.fieldMatrix.finance.canRead
        ) {
          filteredSaved.financialReference = await readCaseFinancialReference(
            client,
            existing.patient.id,
            caseId,
          );
        } else {
          delete filteredSaved.financialReference;
        }

        return {
          ok: true,
          version: saved.version,
          idempotentReplay: Boolean(saved.idempotentReplay),
          workspace: filteredSaved,
        };
      },
    );
    return NextResponse.json(payload, { headers: NO_STORE });
  } catch (error) {
    return orthoFailure(error, "تعذّر حفظ مساحة عمل التقويم.");
  }
}

/* ── 5) POST /api/ortho/adjustments/[id]/approval ─────────────────────────── */

export async function canonicalOrthoAdjustmentApprovalPost(
  request: Request,
  rawId: string,
): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  const adjustmentId = Number(rawId);
  if (!Number.isInteger(adjustmentId) || adjustmentId <= 0) {
    return NextResponse.json({ message: "رقم الشدّة غير صالح." }, { status: 400, headers: NO_STORE });
  }

  let body: { action?: "approve" | "reopen"; reason?: string };
  try {
    body = await readJsonBody(request, SETTINGS_BODY_LIMIT_BYTES);
  } catch (error) {
    const bounded = bodyErrorResponse(error);
    if (bounded) {
      bounded.headers.set("Cache-Control", "private, no-store");
      return bounded;
    }
    return NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
  }

  if (body?.action !== "approve" && body?.action !== "reopen") {
    return NextResponse.json({ message: "إجراء غير معروف." }, { status: 400, headers: NO_STORE });
  }

  try {
    const lock = await withStaffOperation(
      getPool(),
      selected.handle,
      "clinical.ortho.edit",
      async (client, handle) => {
        const pScope = await staffOperationPatientScope(client, handle, "clinical.ortho.edit");
        const tx = client as unknown as SqlQueryable;
        const adj = await getAdjustmentContext(adjustmentId, tx);
        if (!adj) {
          throw new CanonicalOrthoCoreRefusal("adjustment_not_found", 404, "الشدّة غير موجودة.");
        }
        await assertPatientInScope(client, Number(adj.patient_id), pScope);

        const identity = await staffOperationIdentity(client, handle, "clinical.ortho.edit");
        const isOwner = await staffOperationIsProtectedOwner(client, handle, "clinical.ortho.edit");
        const perms = await resolveSessionOrthoPermissions(
          { userId: identity.userId, username: identity.username, role: identity.role as never, isOwner },
          {
            patientId: String(adj.patient_id),
            caseId: String(adj.case_id),
            doctorName: adj.responsible_doctor_name ?? undefined,
          },
          tx,
        );
        if (!perms.permissions["ortho.module.access"]) {
          throw new CanonicalOrthoCoreRefusal("ortho_module_denied", 403, "وحدة التقويم محجوبة لهذا الحساب.");
        }

        if (body.action === "approve") {
          if (!perms.isOwner && !perms.permissions["ortho.adjustments.approve"]) {
            throw new CanonicalOrthoCoreRefusal(
              "approve_denied",
              403,
              "اعتماد وقفل الشدّة يتطلب صلاحية اعتماد الشدّات (ortho.adjustments.approve).",
            );
          }
          await setAdjustmentLock({ adjustmentId, locked: true, actor: identity.username }, tx);
          await insertAuditRow(client, {
            action: "ortho.adjustment.lock",
            entity: "ortho_adjustment",
            entityId: adjustmentId,
            details: { patientId: adj.patient_id, caseId: adj.case_id },
            actor: identity.username,
            actorRole: identity.role,
          });
          return getAdjustmentLock(adjustmentId, tx);
        }

        if (!perms.isOwner && !perms.permissions["ortho.records.reopen_approved"]) {
          throw new CanonicalOrthoCoreRefusal(
            "reopen_denied",
            403,
            "إعادة فتح شدّة معتمدة ومقفلة محصورة بالمالك السيادي أو من فُوِّض بصلاحية إعادة فتح السجلات المعتمدة.",
          );
        }
        const reason = (body.reason || "").trim();
        if (reason.length < 4) {
          throw new CanonicalOrthoCoreRefusal("reason_required", 400, "يجب كتابة سبب واضح (4 أحرف على الأقل) لإعادة فتح الشدّة.");
        }
        await setAdjustmentLock({ adjustmentId, locked: false, actor: identity.username, reason }, tx);
        await insertAuditRow(client, {
          action: "ortho.adjustment.reopen",
          entity: "ortho_adjustment",
          entityId: adjustmentId,
          details: { patientId: adj.patient_id, caseId: adj.case_id, reason },
          actor: identity.username,
          actorRole: identity.role,
        });
        return getAdjustmentLock(adjustmentId, tx);
      },
    );
    return NextResponse.json({ ok: true, lock }, { headers: NO_STORE });
  } catch (error) {
    return orthoFailure(error, "تعذّر تحديث حالة قفل الشدّة.");
  }
}

/* ── 6) GET / POST / PATCH /api/ortho/adjustments/[id]/photos ─────────────── */

export async function canonicalOrthoAdjustmentPhotosGet(rawId: string): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  const adjustmentId = Number(rawId);
  if (!Number.isInteger(adjustmentId) || adjustmentId <= 0) {
    return NextResponse.json({ message: "رقم الشدّة غير صالح." }, { status: 400, headers: NO_STORE });
  }

  try {
    const payload = await runCanonicalReadSnapshot(
      selected.handle,
      "read:ortho.adjustment-photos",
      async (q, scope) => {
        const sq = q as unknown as SqlQueryable;
        const adj = await getAdjustmentContext(adjustmentId, sq, { readOnly: true });
        if (!adj) {
          throw new CanonicalOrthoCoreRefusal("adjustment_not_found", 404, "الشدّة غير موجودة.");
        }
        await assertPatientInScope(q, Number(adj.patient_id), scope.patientScope);

        const isOwner = scope.ownerMay("staff.role.change");
        const perms = await resolveSessionOrthoPermissions(
          { userId: scope.userId, username: scope.username, role: scope.role as never, isOwner },
          {
            patientId: String(adj.patient_id),
            caseId: String(adj.case_id),
            doctorName: adj.responsible_doctor_name ?? undefined,
          },
          sq,
        );
        const lock = await getAdjustmentLock(adjustmentId, sq);
        if (perms.blindEntryMode || !perms.permissions["ortho.media.view"]) {
          return {
            photos: [],
            photosVisible: false,
            visitId: adj.visit_id,
            lock,
          };
        }
        const photos = await listAdjustmentPhotos(adjustmentId, sq);
        return { photos, photosVisible: true, visitId: adj.visit_id, lock };
      },
      { errorPrefix: "CANONICAL_ORTHO_ADJ_PHOTOS", maxBytes: MAX_BYTES },
    );
    return NextResponse.json(payload, { headers: NO_STORE });
  } catch (error) {
    return orthoFailure(error, "تعذّر تحميل صور الشدّة.");
  }
}

export async function canonicalOrthoAdjustmentPhotosPost(
  request: Request,
  rawId: string,
): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  const adjustmentId = Number(rawId);
  if (!Number.isInteger(adjustmentId) || adjustmentId <= 0) {
    return NextResponse.json({ message: "رقم الشدّة غير صالح." }, { status: 400, headers: NO_STORE });
  }

  let form: FormData;
  try {
    form = await readBoundedFormData(request, UPLOAD_BODY_LIMIT_BYTES);
  } catch (error) {
    const bounded = bodyErrorResponse(error);
    if (bounded) {
      bounded.headers.set("Cache-Control", "private, no-store");
      return bounded;
    }
    return NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
  }

  const file = form.get("file");
  if (!(file instanceof File) || file.size === 0 || file.size > 20 * 1024 * 1024) {
    return NextResponse.json({ message: "ملف صورة صالح مطلوب (حتى 20MB)." }, { status: 400, headers: NO_STORE });
  }
  const bytes = Buffer.from(await file.arrayBuffer());
  const isJpeg = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const isPng = bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  const isWebp =
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP";
  if (!isJpeg && !isPng && !isWebp) {
    return NextResponse.json({ message: "الصورة يجب أن تكون JPEG أو PNG أو WebP صالحة." }, { status: 415, headers: NO_STORE });
  }
  const ext = isJpeg ? "jpg" : isPng ? "png" : "webp";
  const mimeType = isJpeg ? "image/jpeg" : isPng ? "image/png" : "image/webp";

  const clientUploadKey =
    String(form.get("clientUploadKey") || request.headers.get("x-client-upload-key") || "").trim().slice(0, 120) || null;
  const stored = await putFile(bytes, ext);

  try {
    const outcome = await withStaffOperation(
      getPool(),
      selected.handle,
      "clinical.ortho.edit",
      async (client, handle) => {
        const pScope = await staffOperationPatientScope(client, handle, "clinical.ortho.edit");
        const tx = client as unknown as SqlQueryable;
        const adj = await getAdjustmentContext(adjustmentId, tx);
        if (!adj) {
          throw new CanonicalOrthoCoreRefusal("adjustment_not_found", 404, "الشدّة غير موجودة.");
        }
        await assertPatientInScope(client, Number(adj.patient_id), pScope);

        const txLock = await getAdjustmentLock(adjustmentId, tx);
        if (txLock?.locked) {
          throw new CanonicalOrthoCoreRefusal(
            "adjustment_locked",
            409,
            "هذه الشدّة معتمدة ومقفلة؛ لا يمكن إضافة أو تعديل صورها إلا بعد إعادة فتحها بصلاحية رسمية.",
          );
        }

        const identity = await staffOperationIdentity(client, handle, "clinical.ortho.edit");
        const isOwner = await staffOperationIsProtectedOwner(client, handle, "clinical.ortho.edit");
        const perms = await resolveSessionOrthoPermissions(
          { userId: identity.userId, username: identity.username, role: identity.role as never, isOwner },
          {
            patientId: String(adj.patient_id),
            caseId: String(adj.case_id),
            doctorName: adj.responsible_doctor_name ?? undefined,
          },
          tx,
        );
        if (
          !perms.permissions["ortho.module.access"] ||
          (!perms.isOwner && !perms.permissions["ortho.photo.capture"] && !perms.permissions["ortho.photo.upload"])
        ) {
          throw new CanonicalOrthoCoreRefusal("photo_upload_denied", 403, "لا تملك صلاحية التقاط أو رفع صور الشدّة.");
        }

        if (clientUploadKey) {
          const dup = await findIdempotentAdjustmentPhoto(adjustmentId, clientUploadKey, tx);
          if (dup) {
            return {
              status: 200 as const,
              body: {
                id: dup.id,
                adjustmentId,
                caseId: adj.case_id,
                visitId: adj.visit_id,
                documentId: dup.document_id,
                url: `/api/documents/${dup.document_id}`,
                capturePhase: normalizeCapturePhase(dup.capture_phase),
                takenAt: new Date(dup.taken_at).toISOString(),
                deduplicated: true,
              },
            };
          }
        }

        const photoView = String(form.get("photoView") || "other").trim().slice(0, 40) || "other";
        const photoStage = String(form.get("photoStage") || "progress").trim().slice(0, 40) || "progress";
        const capturePhase = normalizeCapturePhase(String(form.get("capturePhase") || "general"));
        const caption = String(form.get("caption") || "").trim().slice(0, 200);
        const isDerived = String(form.get("isDerived") || "") === "true";
        const parentPhotoIdRaw = Number(form.get("parentPhotoId"));
        const parentPhotoId = Number.isInteger(parentPhotoIdRaw) && parentPhotoIdRaw > 0 ? parentPhotoIdRaw : null;
        const rawTakenAt = String(form.get("takenAt") || "").trim();
        const takenAtIso =
          rawTakenAt && !Number.isNaN(Date.parse(rawTakenAt)) ? new Date(rawTakenAt).toISOString() : new Date().toISOString();
        const performingDoctor = (
          String(form.get("performingDoctor") || "").trim() ||
          adj.performing_doctor ||
          identity.username
        ).slice(0, 120);

        if (isDerived && !perms.isOwner && !perms.permissions["ortho.photo.edit"]) {
          throw new CanonicalOrthoCoreRefusal("photo_edit_denied", 403, "لا تملك صلاحية حفظ صور مشتقة معدّلة.");
        }
        if (parentPhotoId !== null) {
          const check = await verifyParentPhotoBelongsToAdjustment(parentPhotoId, adjustmentId, adj.case_id, tx);
          if (!check.ok) {
            throw new CanonicalOrthoCoreRefusal("parent_mismatch", 400, "الصورة الأصلية المرجعية لا تنتمي إلى نفس الحالة وجلسة الشدّة.");
          }
        } else if (isDerived) {
          throw new CanonicalOrthoCoreRefusal("parent_required", 400, "حفظ صورة مشتقة يتطلب تحديد الصورة الأصلية (parentPhotoId) من نفس الشدّة.");
        }

        const docTitle = caption || `صورة شدّة #${adjustmentId} (${photoView})`;
        const docNote = isDerived
          ? "نسخة معدّلة من صورة شدّة (الأصل محفوظ)"
          : `صورة شدّة تقويم #${adjustmentId} (${capturePhase})`;
        const docRes = await client.query<{ id: number }>(
          `INSERT INTO patient_documents
             (patient_id, visit_id, kind, title, mime_type, size_bytes, sha256, storage_key,
              note, taken_on, uploaded_by, ortho_case_id, adjustment_id, photo_stage, photo_view)
           VALUES ($1,$2,'photo',$3,$4,$5,$6,$7,$8,$9::date,$10,$11,$12,$13,$14)
           RETURNING id`,
          [
            adj.patient_id,
            adj.visit_id,
            docTitle,
            mimeType,
            stored.sizeBytes,
            stored.sha256,
            stored.key,
            docNote,
            adj.done_on,
            identity.username,
            adj.case_id,
            adjustmentId,
            photoStage,
            photoView,
          ],
        );
        const documentId = Number(docRes.rows[0].id);

        const photoId = await linkAdjustmentPhoto(
          {
            adjustmentId,
            caseId: adj.case_id,
            patientId: adj.patient_id,
            visitId: adj.visit_id,
            documentId,
            parentPhotoId,
            photoStage,
            capturePhase,
            photoView,
            caption,
            isDerived,
            clientUploadKey,
            performingDoctor,
            takenAt: takenAtIso,
            uploadedBy: identity.username,
          },
          tx,
        );

        await insertAuditRow(client, {
          action: isDerived ? "ortho.adjustment.photo_derive" : "ortho.adjustment.photo_upload",
          entity: "ortho_adjustment",
          entityId: adjustmentId,
          details: {
            patientId: adj.patient_id,
            caseId: adj.case_id,
            visitId: adj.visit_id,
            documentId,
            photoId,
            photoView,
            capturePhase,
            takenAt: takenAtIso,
            performingDoctor,
            isDerived,
          },
          actor: identity.username,
          actorRole: identity.role,
        });

        return {
          status: 201 as const,
          body: {
            id: photoId,
            adjustmentId,
            caseId: adj.case_id,
            visitId: adj.visit_id,
            documentId,
            url: `/api/documents/${documentId}`,
            mimeType,
            sizeBytes: stored.sizeBytes,
            photoView,
            capturePhase,
            takenAt: takenAtIso,
            performingDoctor,
            deduplicated: stored.deduplicated,
          },
        };
      },
    );
    return NextResponse.json(outcome.body, { status: outcome.status, headers: NO_STORE });
  } catch (error) {
    if (!stored.deduplicated) {
      await removeFileByKey(stored.key).catch(() => {});
    }
    return orthoFailure(error, "فشل حفظ الصورة داخل قاعدة البيانات.");
  }
}

export async function canonicalOrthoAdjustmentPhotosPatch(
  request: Request,
  rawId: string,
): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  const adjustmentId = Number(rawId);
  if (!Number.isInteger(adjustmentId) || adjustmentId <= 0) {
    return NextResponse.json({ message: "رقم الشدّة غير صالح." }, { status: 400, headers: NO_STORE });
  }

  let body: {
    photoId?: number;
    documentId?: number;
    capturePhase?: string;
    photoView?: string;
    caption?: string;
  };
  try {
    body = await readJsonBody(request, JSON_BODY_LIMIT_BYTES);
  } catch (error) {
    const bounded = bodyErrorResponse(error);
    if (bounded) {
      bounded.headers.set("Cache-Control", "private, no-store");
      return bounded;
    }
    return NextResponse.json({ message: "بيانات غير صالحة." }, { status: 400, headers: NO_STORE });
  }

  try {
    await withStaffOperation(
      getPool(),
      selected.handle,
      "clinical.ortho.edit",
      async (client, handle) => {
        const pScope = await staffOperationPatientScope(client, handle, "clinical.ortho.edit");
        const tx = client as unknown as SqlQueryable;
        const adj = await getAdjustmentContext(adjustmentId, tx);
        if (!adj) {
          throw new CanonicalOrthoCoreRefusal("adjustment_not_found", 404, "الشدّة غير موجودة.");
        }
        await assertPatientInScope(client, Number(adj.patient_id), pScope);

        const lock = await getAdjustmentLock(adjustmentId, tx);
        if (lock?.locked) {
          throw new CanonicalOrthoCoreRefusal(
            "adjustment_locked",
            409,
            "لا يمكن تعديل بيانات صور شدّة معتمدة ومقفلة إلا بعد إعادة فتحها.",
          );
        }

        const identity = await staffOperationIdentity(client, handle, "clinical.ortho.edit");
        const isOwner = await staffOperationIsProtectedOwner(client, handle, "clinical.ortho.edit");
        const perms = await resolveSessionOrthoPermissions(
          { userId: identity.userId, username: identity.username, role: identity.role as never, isOwner },
          {
            patientId: String(adj.patient_id),
            caseId: String(adj.case_id),
            doctorName: adj.responsible_doctor_name ?? undefined,
          },
          tx,
        );
        if (
          !perms.isOwner &&
          !perms.permissions["ortho.photo.capture"] &&
          !perms.permissions["ortho.photo.upload"] &&
          !perms.permissions["ortho.photo.edit"]
        ) {
          throw new CanonicalOrthoCoreRefusal("photo_patch_denied", 403, "لا تملك صلاحية تعديل بيانات صورة الشدّة.");
        }

        const targetRes = await client.query<{ id: number; document_id: number }>(
          `SELECT id, document_id
           FROM ortho_adjustment_photos
           WHERE adjustment_id = $1 AND ($2::int IS NOT NULL AND id = $2 OR $3::int IS NOT NULL AND document_id = $3)
           LIMIT 1`,
          [adjustmentId, body.photoId ?? null, body.documentId ?? null],
        );
        const target = targetRes.rows[0];
        if (!target) {
          throw new CanonicalOrthoCoreRefusal("photo_not_found", 404, "صورة الشدّة غير موجودة.");
        }

        const nextPhase = body.capturePhase ? normalizeCapturePhase(body.capturePhase) : null;
        const nextView = body.photoView ? String(body.photoView).trim().slice(0, 40) : null;
        const nextCaption = typeof body.caption === "string" ? body.caption.trim().slice(0, 200) : null;

        await client.query(
          `UPDATE ortho_adjustment_photos
           SET capture_phase = COALESCE($2, capture_phase),
               photo_view = COALESCE($3, photo_view),
               caption = COALESCE($4, caption)
           WHERE id = $1 AND adjustment_id = $5`,
          [target.id, nextPhase, nextView, nextCaption, adjustmentId],
        );
        if (nextView || nextCaption !== null) {
          await client.query(
            `UPDATE patient_documents
             SET photo_view = COALESCE($2, photo_view),
                 title = CASE WHEN $3::text IS NOT NULL AND $3 <> '' THEN $3 ELSE title END
             WHERE id = $1`,
            [target.document_id, nextView, nextCaption],
          );
        }

        await insertAuditRow(client, {
          action: "ortho.adjustment.photo_update",
          entity: "ortho_adjustment",
          entityId: String(adjustmentId),
          details: {
            patientId: adj.patient_id,
            caseId: adj.case_id,
            photoId: target.id,
            documentId: target.document_id,
            capturePhase: nextPhase,
            photoView: nextView,
            captionUpdated: nextCaption !== null,
          },
          actor: identity.username,
          actorRole: identity.role,
        });
      },
    );
    return NextResponse.json({ ok: true }, { headers: NO_STORE });
  } catch (error) {
    return orthoFailure(error, "تعذّر تحديث بيانات صورة الشدّة.");
  }
}

/* ── 7) /api/settings/ortho-privacy/** ─────────────────────────────────────── */

export async function canonicalOrthoPrivacyGet(): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  try {
    const payload = await runCanonicalReadSnapshot(
      selected.handle,
      "read:ortho.privacy",
      async (q, scope) => {
        const sq = q as unknown as SqlQueryable;
        const isOwner = scope.ownerMay("staff.role.change");
        const resolved = await resolveSessionOrthoPermissions(
          { userId: scope.userId, username: scope.username, role: scope.role as never, isOwner },
          undefined,
          sq,
        );
        if (!resolved.canManagePrivacy && !scope.granted("staff.permissions.edit")) {
          throw new CanonicalOrthoCoreRefusal(
            "privacy_manage_denied",
            403,
            "إدارة خصوصية التقويم للمالك الحقيقي أو المفوَّضين رسميًا فقط.",
          );
        }

        const [rules, delegations, auditLogs, users, ownerIds] = await Promise.all([
          listAllOrthoRules(300, sq),
          listActiveOrthoDelegations(sq),
          listOrthoPrivacyAuditLogs(120, sq),
          listUsersWith(q),
          listOwnerUserIds(sq),
        ]);
        const staff = users.map((u) => ({
          id: String(u.id),
          username: u.username,
          full_name_ar: u.displayName || u.username,
          full_name_en: u.displayName || u.username,
          role: toOrthoRole(u.role),
          is_owner: ownerIds.has(u.id),
          title_ar: ownerIds.has(u.id) ? "المالك (Owner)" : u.role === "admin" ? "مدير (Manager)" : u.role,
          title_en: ownerIds.has(u.id) ? "Owner" : u.role === "admin" ? "Manager" : u.role,
        }));

        return {
          isOwner: resolved.isOwner,
          rules,
          delegations,
          auditLogs,
          staff,
          catalog: ORTHO_PERMISSION_CATALOG,
          scopeTypes: ORTHO_SCOPE_TYPES,
          fieldMatrixCatalog: ORTHO_FIELD_PERMISSION_MATRIX,
          ownerOnlyKeys: Array.from(OWNER_ONLY_PERMISSIONS),
        };
      },
      { errorPrefix: "CANONICAL_ORTHO_PRIVACY_GET", maxBytes: MAX_BYTES },
    );
    return NextResponse.json(payload, { headers: NO_STORE });
  } catch (error) {
    return orthoFailure(error, "تعذّر تحميل إعدادات خصوصية التقويم.");
  }
}

export async function canonicalOrthoPrivacyMeGet(request: Request): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  const url = new URL(request.url);
  const evalScope = {
    patientId: url.searchParams.get("patientId") || undefined,
    caseNumber: url.searchParams.get("caseNumber") || undefined,
    doctorName: url.searchParams.get("doctorName") || undefined,
    branchId: url.searchParams.get("branchId") || undefined,
    section: url.searchParams.get("section") || undefined,
    tab: url.searchParams.get("tab") || undefined,
    field: url.searchParams.get("field") || undefined,
    operation: url.searchParams.get("operation") || undefined,
  };

  try {
    const payload = await runCanonicalReadSnapshot(
      selected.handle,
      "read:ortho.privacy",
      async (q, scope) => {
        const isOwner = scope.ownerMay("staff.role.change");
        const resolved = await resolveSessionOrthoPermissions(
          { userId: scope.userId, username: scope.username, role: scope.role as never, isOwner },
          evalScope,
          q as unknown as SqlQueryable,
        );
        return {
          permissions: resolved.permissions,
          fieldMatrix: resolved.fieldMatrix,
          isOwner: resolved.isOwner,
          canManagePrivacy: resolved.canManagePrivacy,
          blindEntryMode: resolved.blindEntryMode,
        };
      },
      { errorPrefix: "CANONICAL_ORTHO_PRIVACY_ME", maxBytes: MAX_BYTES },
    );
    return NextResponse.json(payload, { headers: NO_STORE });
  } catch (error) {
    return orthoFailure(error, "تعذّر تحميل صلاحيات التقويم للحساب.");
  }
}

const ALLOWED_ORTHO_PRESETS = new Set(["blind_photo_assistant", "hide_ortho_module", "standard_doctor", "reset_subject"]);

export async function canonicalOrthoPrivacyPresetsPost(request: Request): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  let body: { subjectType?: OrthoSubjectType; subjectKey?: string; preset?: string; reason?: string };
  try {
    body = await readJsonBody(request, SETTINGS_BODY_LIMIT_BYTES);
  } catch (error) {
    const bounded = bodyErrorResponse(error);
    if (bounded) {
      bounded.headers.set("Cache-Control", "private, no-store");
      return bounded;
    }
    return NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
  }

  const subjectType: OrthoSubjectType = body?.subjectType === "user" ? "user" : "role";
  const subjectKey = (body?.subjectKey || "").trim();
  const preset = body?.preset || "";
  const reason = (body?.reason || "").trim() || `تطبيق القالب ${preset}`;
  if (!subjectKey || !ALLOWED_ORTHO_PRESETS.has(preset)) {
    return NextResponse.json({ message: "الهدف أو القالب غير صالح." }, { status: 400, headers: NO_STORE });
  }

  try {
    await withStaffOperation(
      getPool(),
      selected.handle,
      "staff.permissions.edit",
      async (client, handle) => {
        const identity = await staffOperationIdentity(client, handle, "staff.permissions.edit");
        const isOwner = await staffOperationIsProtectedOwner(client, handle, "staff.permissions.edit");
        const tx = client as unknown as SqlQueryable;
        const result = await applyOrthoPrivacyPresetDb(
          {
            subjectType,
            subjectKey,
            preset: preset as "blind_photo_assistant" | "hide_ortho_module" | "standard_doctor" | "reset_subject",
            reason,
            session: { userId: identity.userId, username: identity.username, role: identity.role as never, isOwner },
          },
          tx,
        );
        if (!result.ok) {
          throw new CanonicalOrthoCoreRefusal("preset_refused", result.status as 400 | 403, result.message);
        }
        await logOrthoPrivacyAudit(
          {
            actorId: String(identity.userId),
            actorName: identity.username,
            actorRole: identity.role,
            action: "GRANT",
            subjectType,
            subjectKey,
            reason,
            details: `Applied preset ${preset}`,
          },
          tx,
        );
        await insertAuditRow(client, {
          action: "ortho.privacy.preset_apply",
          entity: "ortho_permission_preset",
          entityId: `${subjectType}:${subjectKey}`,
          details: { preset, reason },
          actor: identity.username,
          actorRole: identity.role,
        });
      },
    );
    return NextResponse.json({ ok: true }, { headers: NO_STORE });
  } catch (error) {
    return orthoFailure(error, "تعذّر تطبيق قالب خصوصية التقويم.");
  }
}

export async function canonicalOrthoPrivacyRulesPost(request: Request): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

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
    body = await readJsonBody(request, SETTINGS_BODY_LIMIT_BYTES);
  } catch (error) {
    const bounded = bodyErrorResponse(error);
    if (bounded) {
      bounded.headers.set("Cache-Control", "private, no-store");
      return bounded;
    }
    return NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
  }

  const subjectType: OrthoSubjectType = body?.subjectType === "user" ? "user" : "role";
  const subjectKey = (body?.subjectKey || "").trim();
  const effect: OrthoPermissionEffect = body?.effect === "allow" ? "allow" : "deny";
  const scopeType = isOrthoScopeType(body?.scopeType) ? body.scopeType : "global";
  const scopeValue = scopeType === "global" ? null : (body?.scopeValue ?? "").trim() || null;
  const reason = (body?.reason || "").trim();
  const permKey = body?.permissionKey;

  if (!subjectKey || !isOrthoPermissionKey(permKey) || reason.length < 3) {
    return NextResponse.json({ message: "الهدف ومفتاح الصلاحية وسبب التعديل مطلوبة." }, { status: 400, headers: NO_STORE });
  }
  if (scopeType !== "global" && !scopeValue) {
    return NextResponse.json({ message: "قيمة النطاق مطلوبة عند اختيار نطاق غير عام." }, { status: 400, headers: NO_STORE });
  }

  try {
    const id = await withStaffOperation(
      getPool(),
      selected.handle,
      "staff.permissions.edit",
      async (client, handle) => {
        const identity = await staffOperationIdentity(client, handle, "staff.permissions.edit");
        const isOwner = await staffOperationIsProtectedOwner(client, handle, "staff.permissions.edit");
        const tx = client as unknown as SqlQueryable;
        const gate = await canSessionManagePermissionKey(
          { userId: identity.userId, username: identity.username, role: identity.role as never, isOwner },
          permKey,
          subjectType,
          subjectKey,
          scopeType,
          scopeValue,
          tx,
        );
        if (!gate.allowed) {
          throw new CanonicalOrthoCoreRefusal("rule_denied", 403, gate.message || "غير مصرّح.");
        }
        const createdId = await createOrthoPermissionRuleDb(
          {
            subjectType,
            subjectKey,
            permissionKey: permKey,
            effect,
            scopeType,
            scopeValue,
            expiresAt: body.expiresAt ?? null,
            reason,
            createdBy: identity.username,
            grantedByIsOwner: gate.isOwner,
          },
          tx,
        );
        await logOrthoPrivacyAudit(
          {
            actorId: String(identity.userId),
            actorName: identity.username,
            actorRole: identity.role,
            action: effect === "deny" ? "DENY" : "GRANT",
            subjectType,
            subjectKey,
            permissionKey: permKey,
            scopeType,
            scopeValue,
            reason,
            details: `${effect.toUpperCase()} ${permKey} (${scopeType}${scopeValue ? `:${scopeValue}` : ""})`,
          },
          tx,
        );
        await insertAuditRow(client, {
          action: "ortho.privacy.rule_create",
          entity: "ortho_permission_rule",
          entityId: createdId,
          details: { subjectType, subjectKey, permissionKey: permKey, effect, scopeType, scopeValue, reason },
          actor: identity.username,
          actorRole: identity.role,
        });
        return createdId;
      },
    );
    return NextResponse.json({ ok: true, id }, { status: 201, headers: NO_STORE });
  } catch (error) {
    return orthoFailure(error, "تعذّر إنشاء قاعدة خصوصية التقويم.");
  }
}

export async function canonicalOrthoPrivacyRuleDelete(
  request: Request,
  rawId: string,
): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  let reason = "";
  try {
    const raw = await readBoundedBody(request, SETTINGS_BODY_LIMIT_BYTES);
    if (raw.length > 0) {
      const parsed = JSON.parse(raw.toString("utf8")) as { reason?: string };
      reason = (parsed.reason || "").trim();
    }
  } catch (error) {
    const bounded = bodyErrorResponse(error);
    if (bounded) {
      bounded.headers.set("Cache-Control", "private, no-store");
      return bounded;
    }
    reason = "إلغاء القاعدة";
  }
  if (!reason) reason = "إلغاء القاعدة";

  try {
    await withStaffOperation(
      getPool(),
      selected.handle,
      "staff.permissions.edit",
      async (client, handle) => {
        const identity = await staffOperationIdentity(client, handle, "staff.permissions.edit");
        const isOwner = await staffOperationIsProtectedOwner(client, handle, "staff.permissions.edit");
        const tx = client as unknown as SqlQueryable;
        const res = await revokeOrthoPermissionRuleDb(
          rawId,
          { userId: identity.userId, username: identity.username, role: identity.role as never, isOwner },
          tx,
        );
        if (!res.ok) {
          throw new CanonicalOrthoCoreRefusal("rule_revoke_refused", res.status as 403 | 404, res.message);
        }
        await logOrthoPrivacyAudit(
          {
            actorId: String(identity.userId),
            actorName: identity.username,
            actorRole: identity.role,
            action: "REVOKE",
            reason,
            details: `Revoked rule ${rawId}`,
          },
          tx,
        );
        await insertAuditRow(client, {
          action: "ortho.privacy.rule_revoke",
          entity: "ortho_permission_rule",
          entityId: rawId,
          details: { reason },
          actor: identity.username,
          actorRole: identity.role,
        });
      },
    );
    return NextResponse.json({ ok: true }, { headers: NO_STORE });
  } catch (error) {
    return orthoFailure(error, "تعذّر إلغاء قاعدة الخصوصية.");
  }
}

export async function canonicalOrthoPrivacyDelegationsPost(request: Request): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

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
    body = await readJsonBody(request, SETTINGS_BODY_LIMIT_BYTES);
  } catch (error) {
    const bounded = bodyErrorResponse(error);
    if (bounded) {
      bounded.headers.set("Cache-Control", "private, no-store");
      return bounded;
    }
    return NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
  }

  const delegateUserId = (body?.delegateUserId || "").trim();
  const keys = (body?.allowedPermissionKeys || []).filter((k): k is OrthoPermissionKey => isOrthoPermissionKey(k));
  const reason = (body?.reason || "").trim();
  if (!delegateUserId || keys.length === 0 || reason.length < 3) {
    return NextResponse.json(
      { message: "المستخدم المفوَّض ومفاتيح الصلاحية وسبب التفويض مطلوبة." },
      { status: 400, headers: NO_STORE },
    );
  }

  try {
    const id = await withStaffOperation(
      getPool(),
      selected.handle,
      "staff.permissions.edit",
      async (client, handle) => {
        const identity = await staffOperationIdentity(client, handle, "staff.permissions.edit");
        const isOwner = await staffOperationIsProtectedOwner(client, handle, "staff.permissions.edit");
        const tx = client as unknown as SqlQueryable;
        const created = await createOrthoDelegationDb(
          {
            delegateUserId,
            allowedPermissionKeys: keys,
            allowedBranches: Array.isArray(body.allowedBranches) ? body.allowedBranches.map((v) => String(v).trim()).filter(Boolean) : [],
            allowedDoctors: Array.isArray(body.allowedDoctors) ? body.allowedDoctors.map((v) => String(v).trim()).filter(Boolean) : [],
            allowedCases: Array.isArray(body.allowedCases) ? body.allowedCases.map((v) => String(v).trim()).filter(Boolean) : [],
            expiresAt: body.expiresAt ?? null,
            reason,
            session: { userId: identity.userId, username: identity.username, role: identity.role as never, isOwner },
          },
          tx,
        );
        if (!created.ok) {
          throw new CanonicalOrthoCoreRefusal("delegation_refused", created.status as 400 | 403, created.message);
        }
        await logOrthoPrivacyAudit(
          {
            actorId: String(identity.userId),
            actorName: identity.username,
            actorRole: identity.role,
            action: "DELEGATE",
            subjectType: "user",
            subjectKey: delegateUserId,
            reason,
            details: `Delegated ${keys.length} permission keys`,
          },
          tx,
        );
        await insertAuditRow(client, {
          action: "ortho.privacy.delegation_create",
          entity: "ortho_permission_delegation",
          entityId: created.id,
          details: { delegateUserId, count: keys.length, reason },
          actor: identity.username,
          actorRole: identity.role,
        });
        return created.id;
      },
    );
    return NextResponse.json({ ok: true, id }, { status: 201, headers: NO_STORE });
  } catch (error) {
    return orthoFailure(error, "تعذّر إنشاء تفويض خصوصية التقويم.");
  }
}

export async function canonicalOrthoPrivacyDelegationDelete(rawId: string): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  try {
    await withStaffOperation(
      getPool(),
      selected.handle,
      "staff.permissions.edit",
      async (client, handle) => {
        const identity = await staffOperationIdentity(client, handle, "staff.permissions.edit");
        const isOwner = await staffOperationIsProtectedOwner(client, handle, "staff.permissions.edit");
        const tx = client as unknown as SqlQueryable;
        const res = await revokeOrthoDelegationDb(
          rawId,
          { userId: identity.userId, username: identity.username, role: identity.role as never, isOwner },
          tx,
        );
        if (!res.ok) {
          throw new CanonicalOrthoCoreRefusal("delegation_revoke_refused", res.status as 403 | 404, res.message);
        }
        await logOrthoPrivacyAudit(
          {
            actorId: String(identity.userId),
            actorName: identity.username,
            actorRole: identity.role,
            action: "REVOKE",
            details: `Revoked delegation ${rawId}`,
          },
          tx,
        );
        await insertAuditRow(client, {
          action: "ortho.privacy.delegation_revoke",
          entity: "ortho_permission_delegation",
          entityId: rawId,
          details: {},
          actor: identity.username,
          actorRole: identity.role,
        });
      },
    );
    return NextResponse.json({ ok: true }, { headers: NO_STORE });
  } catch (error) {
    return orthoFailure(error, "تعذّر إلغاء تفويض خصوصية التقويم.");
  }
}

export async function canonicalOrthoPrivacyAuditExportPost(request: Request): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  let body: {
    caseId?: number | null;
    patientId?: string;
    format?: "pptx" | "pdf" | "print";
    anonymized?: boolean;
    approvedOnly?: boolean;
    selectedMediaIds?: string[];
    preview?: boolean;
  };
  try {
    body = await readJsonBody(request, SETTINGS_BODY_LIMIT_BYTES);
  } catch (error) {
    const bounded = bodyErrorResponse(error);
    if (bounded) {
      bounded.headers.set("Cache-Control", "private, no-store");
      return bounded;
    }
    return NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
  }

  const format = body?.format || "pptx";
  const anonymized = Boolean(body?.anonymized);
  const approvedOnly = body?.approvedOnly !== false;
  let numericCaseId = Number(body?.caseId);
  if ((!Number.isInteger(numericCaseId) || numericCaseId <= 0) && typeof body?.patientId === "string") {
    const m = /ortho-case-(\d+)/.exec(body.patientId);
    if (m) numericCaseId = Number(m[1]);
  }

  try {
    const payload = await withStaffOperation(
      getPool(),
      selected.handle,
      "reports.export",
      async (client, handle) => {
        const pScope = await staffOperationPatientScope(client, handle, "reports.export");
        const tx = client as unknown as SqlQueryable;
        const hydrated =
          Number.isInteger(numericCaseId) && numericCaseId > 0
            ? await getHydratedOrthoWorkspace(numericCaseId, tx)
            : null;
        if (!hydrated) throw new CanonicalOrthoCoreRefusal("ortho_case_not_found", 404, "حالة التقويم غير موجودة.");
        await assertPatientInScope(client, hydrated.patient.id, pScope);

        const identity = await staffOperationIdentity(client, handle, "reports.export");
        const isOwner = await staffOperationIsProtectedOwner(client, handle, "reports.export");
        const perms = await resolveSessionOrthoPermissions(
          { userId: identity.userId, username: identity.username, role: identity.role as never, isOwner },
          hydrated
            ? {
                patientId: String(hydrated.patient.id),
                caseId: String(hydrated.orthoCase.id),
                caseNumber: hydrated.workspace.caseNumber,
                doctorName: hydrated.orthoCase.responsibleDoctorName ?? undefined,
              }
            : { patientId: body.patientId },
          tx,
        );
        if (perms.blindEntryMode) {
          throw new CanonicalOrthoCoreRefusal("blind_export_denied", 403, "تصدير أو طباعة التقارير والعروض غير متاح في وضع الإدخال الأعمى.");
        }
        if (format === "pptx") {
          if (!perms.isOwner && !perms.permissions["ortho.presentation.create"] && !perms.permissions["ortho.report.export"]) {
            throw new CanonicalOrthoCoreRefusal("pptx_denied", 403, "لا تملك صلاحية إنشاء وتصدير عروض الحالة (PPTX).");
          }
        } else if (!perms.isOwner && !perms.permissions["ortho.report.print"] && !perms.permissions["ortho.report.export"]) {
          throw new CanonicalOrthoCoreRefusal("print_denied", 403, "لا تملك صلاحية طباعة أو تصدير تقارير التقويم.");
        }
        if (!anonymized) {
          if (!perms.isOwner && !perms.permissions["ortho.report.export"]) {
            throw new CanonicalOrthoCoreRefusal(
              "identifiable_export_denied",
              403,
              "لا تملك صلاحية تصدير تقارير تحتوي على بيانات هوية المريض الكاملة (ortho.report.export).",
            );
          }
        } else if (!perms.isOwner && !perms.permissions["ortho.presentation.anonymize"]) {
          throw new CanonicalOrthoCoreRefusal("anonymized_export_denied", 403, "لا تملك صلاحية تصدير العروض مجهولة الهوية.");
        }

        const anonymizedCaseCode = buildDeterministicEduCaseCode(`${hydrated.workspace.id}:${hydrated.workspace.caseNumber}`);
        const selectedSet = new Set(body.selectedMediaIds ?? []);
        const includedMedia =
          selectedSet.size > 0 ? hydrated.workspace.media.filter((m) => selectedSet.has(m.id)) : [];
        if (includedMedia.length !== selectedSet.size || (selectedSet.size && !perms.isOwner && !perms.permissions["ortho.media.view"])) {
          throw new CanonicalOrthoCoreRefusal("ortho_media_denied", 403, "غير مصرح بإدراج هذه الوسائط.");
        }
        if (anonymized && (selectedSet.size > 0 || includedMedia.length > 0)) {
          throw new CanonicalOrthoCoreRefusal(
            "anonymized_media_forbidden",
            400,
            "لا يُسمح بإدراج صور أو أشعة المريض في التصدير مجهول الهوية؛ يجب استبعاد جميع الوسائط السريرية بالكامل.",
          );
        }
        if (!approvedOnly && !perms.isOwner && !perms.permissions["ortho.diagnosis.approve"]) {
          throw new CanonicalOrthoCoreRefusal(
            "unapproved_export_denied",
            403,
            "تصدير المسودات غير المعتمدة محصور بالأطباء المصرّح لهم بالاعتماد أو مالك المركز.",
          );
        }

        if (body.preview === true) return { ok: true };
        await logOrthoPrivacyAudit(
          {
            actorId: String(identity.userId),
            actorName: identity.username,
            actorRole: identity.role,
            action: "presentation_exported",
            permissionKey: anonymized ? "ortho.presentation.anonymize" : "ortho.report.export",
            scopeType: "patient",
            scopeValue: hydrated ? String(hydrated.patient.id) : (body.patientId ?? null),
            details: `format=${format}, anonymized=${anonymized}, approvedOnly=${approvedOnly}, code=${anonymizedCaseCode ?? "N/A"}`,
          },
          tx,
        );
        await insertAuditRow(client, {
          action: "ortho.presentation.export",
          entity: "ortho_report",
          entityId: hydrated ? String(hydrated.orthoCase.id) : (body.patientId || "case"),
          details: {
            format,
            anonymized,
            approvedOnly,
            anonymizedCaseCode: anonymized ? anonymizedCaseCode : undefined,
            mediaCount: body.selectedMediaIds?.length ?? 0,
          },
          actor: identity.username,
          actorRole: identity.role,
        });

        return {
          ok: true,
          anonymizedCaseCode: anonymized ? anonymizedCaseCode : undefined,
        };
      },
    );
    return NextResponse.json(payload, { headers: NO_STORE });
  } catch (error) {
    return orthoFailure(error, "تعذّر تسجيل تصدير عرض حالة التقويم.");
  }
}

/* ── 8) /api/ai/aqlan-ortho (Excluded AI surface — canonical local deterministic mode) ─ */

const OFFICIAL_ASSISTANT_NAME = "AQLAN AI Assistant — عقلان المساعد الذكي";
const DEFAULT_REQUIRED_VIEWS_T0 = [
  "extraoral_frontal_rest",
  "extraoral_frontal_smile",
  "extraoral_profile_right",
  "intraoral_frontal",
  "intraoral_right_buccal",
  "intraoral_left_buccal",
  "intraoral_upper_occlusal",
  "intraoral_lower_occlusal",
  "panoramic_opg",
  "lateral_ceph",
];

export async function canonicalAqlanOrthoAiGet(): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  try {
    const payload = await runCanonicalReadSnapshot(
      selected.handle,
      "read:ortho.privacy",
      async (q, scope) => {
        const sq = q as unknown as SqlQueryable;
        const isOwner = scope.ownerMay("staff.role.change");
        const perms = await resolveSessionOrthoPermissions(
          { userId: scope.userId, username: scope.username, role: scope.role as never, isOwner },
          undefined,
          sq,
        );
        if (!perms.isOwner && !perms.permissions["ortho.settings.manage"] && !scope.granted("audit.view")) {
          throw new CanonicalOrthoCoreRefusal(
            "ortho_ai_logs_denied",
            403,
            "استعراض سجل استخدام عقلان المساعد الذكي محصور بمالك المركز أو مسؤول الصلاحيات.",
          );
        }
        const logs = await listAqlanAiUsageLogs(60, sq);
        return {
          assistantName: OFFICIAL_ASSISTANT_NAME,
          logs,
          internalAiEnabled: true,
          externalAiEnabled: false,
          providerModel: "local-rules-v2",
        };
      },
      { errorPrefix: "CANONICAL_AQLAN_ORTHO_AI_GET", maxBytes: MAX_BYTES },
    );
    return NextResponse.json(payload, { headers: NO_STORE });
  } catch (error) {
    return orthoFailure(error, "تعذّر تحميل حالة مساعد التقويم الذكي.");
  }
}

export async function canonicalAqlanOrthoAiPost(request: Request): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  let body: {
    mode?: "local_deterministic" | "external_educational";
    action?: string;
    query?: string;
    prompt?: string;
    caseId?: number | null;
    patientId?: string;
    language?: "ar" | "en";
    lang?: "ar" | "en";
  };
  try {
    body = await readJsonBody(request, AI_CHAT_BODY_LIMIT_BYTES);
  } catch (error) {
    const bounded = bodyErrorResponse(error);
    if (bounded) {
      bounded.headers.set("Cache-Control", "private, no-store");
      return bounded;
    }
    return NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
  }

  try {
    const payload = await withStaffOperation(
      getPool(),
      selected.handle,
      "clinical.ortho.view",
      async (client, handle) => {
        const pScope = await staffOperationPatientScope(client, handle, "clinical.ortho.view");
        const identity = await staffOperationIdentity(client, handle, "clinical.ortho.view");
        const isOwner = await staffOperationIsProtectedOwner(client, handle, "clinical.ortho.view");
        const caps = await staffOperationCapabilities(client, handle, "clinical.ortho.view", [
          "appointments.create",
          "appointments.edit",
          "finance.invoices.view",
          "settings.view",
        ]);
        const tx = client as unknown as SqlQueryable;

        const perms = await resolveSessionOrthoPermissions(
          { userId: identity.userId, username: identity.username, role: identity.role as never, isOwner },
          undefined,
          tx,
        );
        if (perms.blindEntryMode || (!perms.isOwner && !perms.permissions["ortho.ai.use"])) {
          throw new CanonicalOrthoCoreRefusal(
            "ortho_ai_denied",
            403,
            "استخدام عقلان المساعد الذكي غير مفعّل لحسابك.",
          );
        }

        const usage = await countActorAiUsageWindow(identity.username, 60, tx);
        if (usage.requestCount >= 60) {
          throw new CanonicalOrthoCoreRefusal(
            "rate_limited",
            429,
            "تم تجاوز الحد الساعي لطلبات المساعد الذكي.",
          );
        }

        const language = (body?.language ?? body?.lang) === "en" ? "en" : "ar";
        const mode = body?.mode === "external_educational" ? "external_educational" : "local_deterministic";
        const action = String(body?.action || "completeness_audit");
        const query = String(body?.query ?? body?.prompt ?? "").trim().slice(0, 2000);

        let numericCaseId = Number(body?.caseId);
        if ((!Number.isInteger(numericCaseId) || numericCaseId <= 0) && typeof body?.patientId === "string") {
          const m = /ortho-case-(\d+)/.exec(body.patientId);
          if (m) numericCaseId = Number(m[1]);
        }

        if (mode === "external_educational") {
          const phiCheck = detectClinicalPhiInPrompt(query);
          if (phiCheck.blocked) {
            await logAqlanAiUsage(
              {
                actorUsername: identity.username,
                actorRole: identity.role,
                mode: "external_educational",
                action,
                modelName: "phi-firewall",
                caseId: Number.isInteger(numericCaseId) && numericCaseId > 0 ? numericCaseId : null,
                phiBlocked: true,
                status: "blocked_phi",
                summary: phiCheck.reasonEn,
              },
              tx,
            );
            throw new CanonicalOrthoCoreRefusal(
              "phi_blocked",
              400,
              language === "ar" ? phiCheck.reasonAr : phiCheck.reasonEn,
            );
          }
          throw new CanonicalOrthoCoreRefusal(
            "external_ai_disabled",
            403,
            language === "ar"
              ? "الذكاء الاصطناعي السحابي الخارجي معطّل افتراضيًا لحماية خصوصية المرضى. استخدم الوضع المحلي المجاني (AQLAN AI Assistant — عقلان المساعد الذكي)."
              : "External cloud AI is disabled by default for patient privacy. Use local deterministic mode.",
          );
        }

        if (action === "scientific_library") {
          const qLower = query.toLowerCase();
          const references = qLower
            ? ORTHO_SCIENTIFIC_LIBRARY.filter(
                (r) =>
                  r.titleAr.toLowerCase().includes(qLower) ||
                  r.titleEn.toLowerCase().includes(qLower) ||
                  r.authors.toLowerCase().includes(qLower) ||
                  r.source.toLowerCase().includes(qLower) ||
                  r.summaryAr.toLowerCase().includes(qLower) ||
                  r.summaryEn.toLowerCase().includes(qLower) ||
                  r.clinicalIndicationsAr.toLowerCase().includes(qLower),
              )
            : [...ORTHO_SCIENTIFIC_LIBRARY];
          await logAqlanAiUsage(
            {
              actorUsername: identity.username,
              actorRole: identity.role,
              mode: "local_deterministic",
              action,
              modelName: "aqlan-local-library-v2",
              summary: `Scientific query (${references.length} hits)`,
            },
            tx,
          );
          return {
            assistantName: OFFICIAL_ASSISTANT_NAME,
            mode: "local_deterministic",
            action,
            references,
            externalAiEnabled: false,
          };
        }

        if (action === "templates") {
          await logAqlanAiUsage(
            {
              actorUsername: identity.username,
              actorRole: identity.role,
              mode: "local_deterministic",
              action,
              modelName: "aqlan-local-templates-v2",
              summary: `Loaded ${AQLAN_LOCAL_TEMPLATES.length} clinical templates`,
            },
            tx,
          );
          return {
            assistantName: OFFICIAL_ASSISTANT_NAME,
            mode: "local_deterministic",
            action,
            templates: AQLAN_LOCAL_TEMPLATES,
            externalAiEnabled: false,
          };
        }

        if (action === "navigation_helper") {
          const navTarget = resolveOrthoNavigationHelper(query, {
            canViewPatients: pScope.kind !== "none" && Boolean(perms.isOwner || (perms.permissions["ortho.module.access"] && !perms.blindEntryMode)),
            canViewAppointments: isOwner || caps.has("appointments.create") || caps.has("appointments.edit"),
            canViewFinance: isOwner || (caps.has("finance.invoices.view") && Boolean(perms.permissions["ortho.finance.view"])),
            canManageSettings: isOwner || caps.has("settings.view") || Boolean(perms.permissions["ortho.settings.manage"]),
          });
          await logAqlanAiUsage(
            {
              actorUsername: identity.username,
              actorRole: identity.role,
              mode: "local_deterministic",
              action,
              modelName: "aqlan-local-nav-v2",
              summary: navTarget ? `Nav -> ${navTarget.href}` : "No authorized nav target",
            },
            tx,
          );
          return {
            assistantName: OFFICIAL_ASSISTANT_NAME,
            mode: "local_deterministic",
            action,
            navigationTarget: navTarget ?? undefined,
          };
        }

        if (!Number.isInteger(numericCaseId) || numericCaseId <= 0) {
          throw new CanonicalOrthoCoreRefusal(
            "case_required",
            400,
            "حدّد حالة التقويم أولًا لتنفيذ هذا الإجراء.",
          );
        }
        const hydrated = await getHydratedOrthoWorkspace(numericCaseId, tx);
        if (!hydrated) {
          throw new CanonicalOrthoCoreRefusal("case_not_found", 404, "الحالة غير موجودة.");
        }
        await assertPatientInScope(client, hydrated.patient.id, pScope);

        const casePerms = await resolveSessionOrthoPermissions(
          { userId: identity.userId, username: identity.username, role: identity.role as never, isOwner },
          {
            patientId: String(hydrated.patient.id),
            caseId: String(numericCaseId),
            caseNumber: hydrated.workspace.caseNumber,
            doctorName: hydrated.orthoCase.responsibleDoctorName ?? undefined,
          },
          tx,
        );
        const canReadClinical =
          casePerms.isOwner || (Boolean(casePerms.permissions["ortho.data.read"]) && !casePerms.blindEntryMode);

        if (action === "data_conflict_check") {
          if (!canReadClinical) {
            throw new CanonicalOrthoCoreRefusal("read_denied", 403, "لا تملك صلاحية قراءة السجل لفحص التعارض.");
          }
          const conflictAudit = await detectWorkspaceDataConflicts(numericCaseId, tx);
          await logAqlanAiUsage(
            {
              actorUsername: identity.username,
              actorRole: identity.role,
              mode: "local_deterministic",
              action,
              modelName: "aqlan-local-conflict-v2",
              patientId: hydrated.patient.id,
              caseId: numericCaseId,
              summary: `Conflicts=${conflictAudit.conflicts.length} (v${conflictAudit.version})`,
            },
            tx,
          );
          return {
            assistantName: OFFICIAL_ASSISTANT_NAME,
            mode: "local_deterministic",
            action,
            conflictAudit,
          };
        }

        if (action === "report_draft_helper") {
          const reportOutline = buildReportPresentationDraftHelper(hydrated.workspace, canReadClinical);
          await logAqlanAiUsage(
            {
              actorUsername: identity.username,
              actorRole: identity.role,
              mode: "local_deterministic",
              action,
              modelName: "aqlan-local-report-v2",
              patientId: hydrated.patient.id,
              caseId: numericCaseId,
              summary: `Report draft outline (${hydrated.workspace.caseNumber})`,
            },
            tx,
          );
          return {
            assistantName: OFFICIAL_ASSISTANT_NAME,
            mode: "local_deterministic",
            action,
            reportOutline,
          };
        }

        const report = buildLocalCompletenessAudit(
          hydrated.workspace,
          canReadClinical,
          DEFAULT_REQUIRED_VIEWS_T0,
        );
        await logAqlanAiUsage(
          {
            actorUsername: identity.username,
            actorRole: identity.role,
            mode: "local_deterministic",
            action: "completeness_audit",
            modelName: "aqlan-local-rules-v2",
            patientId: hydrated.patient.id,
            caseId: numericCaseId,
            summary: `Completeness score ${report.scorePct}%`,
          },
          tx,
        );
        return {
          assistantName: OFFICIAL_ASSISTANT_NAME,
          mode: "local_deterministic",
          action: "completeness_audit",
          report,
          externalAiEnabled: false,
        };
      },
    );
    return NextResponse.json(payload, { headers: NO_STORE });
  } catch (error) {
    return orthoFailure(error, "تعذّر تشغيل مساعد التقويم الذكي.");
  }
}

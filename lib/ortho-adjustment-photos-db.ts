import * as dbMod from "./db";
import { CLINIC_ZONE_FALLBACK } from "./clinicZone";
import { clinicDateString } from "./schedule";
import type { CapturePhase } from "./orthocore/types";

export interface SqlQueryable {
  query: <T extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ) => Promise<{ rows: T[]; rowCount?: number | null }>;
}

/**
 * Schema is provisioned strictly via migrations 0095-0097 / ensureOrthoPhase2Schema in lib/db.ts.
 * No runtime CREATE TABLE IF NOT EXISTS statements execute during HTTP requests.
 */
export async function ensureOrthoAdjustmentPhotosSchema(): Promise<void> {
  await dbMod.ensureSchema();
}

export function normalizeCapturePhase(raw: string | null | undefined): CapturePhase {
  if (raw === "before_procedure" || raw === "during_procedure" || raw === "after_procedure" || raw === "general") {
    return raw;
  }
  return "general";
}

/**
 * Resolves the real active clinical visit (visits.id) for the patient on the target date,
 * or falls back to the patient's most recent unsigned visit today so adjustment sessions and
 * chairside photos are linked to the real visit record whenever one exists.
 */
export async function resolveActiveVisitIdForPatient(
  patientId: number,
  targetDate?: string | null,
  client?: SqlQueryable,
): Promise<number | null> {
  if (!client) await ensureOrthoAdjustmentPhotosSchema();
  const db = (client ?? dbMod.getPool()) as SqlQueryable;
  const dateStr =
    targetDate && /^\d{4}-\d{2}-\d{2}$/.test(targetDate)
      ? targetDate
      : clinicDateString(new Date(), dbMod.CLINIC_TIME_ZONE);

  const clinicZone = dbMod.CLINIC_TIME_ZONE || CLINIC_ZONE_FALLBACK;
  const exactRes = await db.query<{ id: number }>(
    `SELECT id
     FROM visits
     WHERE patient_id = $1
       AND (arrived_at AT TIME ZONE $3)::date = $2::date
     ORDER BY (finished_at IS NULL) DESC, (signed_at IS NULL) DESC, arrived_at DESC, id DESC
     LIMIT 1`,
    [patientId, dateStr, clinicZone],
  );
  if (exactRes.rows[0]?.id) {
    return Number(exactRes.rows[0].id);
  }
  return null;
}

export async function createOrGetDraftAdjustment(
  input: {
    caseId: number;
    clientRequestKey: string;
    doneOn?: string | null;
    phase?: string | null;
    performingDoctor?: string | null;
    recordedBy: string;
    visitId?: number | null;
  },
  client?: SqlQueryable,
): Promise<
  | {
      ok: true;
      idempotentHit: boolean;
      adjustmentId: number;
      caseId: number;
      patientId: number;
      visitId: number | null;
      doneOn: string;
      isDraft: boolean;
      performingDoctor: string;
    }
  | { ok: false; status: number; message: string }
> {
  if (!client) await ensureOrthoAdjustmentPhotosSchema();
  const pool = (client ?? dbMod.getPool()) as SqlQueryable;
  const cleanKey = input.clientRequestKey.trim().slice(0, 120);
  if (!cleanKey) {
    return { ok: false, status: 400, message: "مفتاح عدم التكرار (clientRequestKey) مطلوب لإنشاء مسودة الشدّة." };
  }

  const caseRes = await pool.query<{
    id: number;
    patient_id: number;
    status: string;
    phase: string;
    upper_wire: string | null;
    lower_wire: string | null;
  }>(
    `SELECT id, patient_id, status, phase, upper_wire, lower_wire
     FROM ortho_cases
     WHERE id = $1`,
    [input.caseId],
  );
  const orthoCase = caseRes.rows[0];
  if (!orthoCase) {
    return { ok: false, status: 404, message: "حالة التقويم غير موجودة." };
  }
  if (orthoCase.status === "completed" || orthoCase.status === "discontinued") {
    return { ok: false, status: 409, message: "لا يمكن إنشاء جلسة شدّة لحالة تقويم مغلقة أو متوقفة." };
  }

  // Check idempotent draft/session match first
  const existingRes = await pool.query<{
    id: number;
    visit_id: number | null;
    done_on: string;
    is_draft: boolean;
    performing_doctor: string | null;
    recorded_by: string;
  }>(
    `SELECT id, visit_id, done_on::text AS done_on, COALESCE(is_draft, FALSE) AS is_draft,
            performing_doctor, recorded_by
     FROM ortho_adjustments
     WHERE case_id = $1 AND client_request_key = $2
     LIMIT 1`,
    [input.caseId, cleanKey],
  );
  if (existingRes.rows[0]) {
    const row = existingRes.rows[0];
    return {
      ok: true,
      idempotentHit: true,
      adjustmentId: Number(row.id),
      caseId: input.caseId,
      patientId: Number(orthoCase.patient_id),
      visitId: row.visit_id !== null ? Number(row.visit_id) : null,
      doneOn: row.done_on,
      isDraft: Boolean(row.is_draft),
      performingDoctor: row.performing_doctor || row.recorded_by,
    };
  }

  const today = clinicDateString(new Date(), dbMod.CLINIC_TIME_ZONE);
  const doneOn = input.doneOn && /^\d{4}-\d{2}-\d{2}$/.test(input.doneOn) ? input.doneOn : today;
  const validPhase =
    input.phase === "aligning" ||
    input.phase === "working" ||
    input.phase === "finishing" ||
    input.phase === "retention"
      ? input.phase
      : orthoCase.phase || "aligning";
  const performingDoctor = (input.performingDoctor?.trim() || input.recordedBy).slice(0, 120);
  const resolvedVisitId =
    input.visitId && Number.isInteger(input.visitId) && input.visitId > 0
      ? input.visitId
      : await resolveActiveVisitIdForPatient(Number(orthoCase.patient_id), doneOn, pool);

  const inserted = await pool.query<{
    id: number;
    visit_id: number | null;
    done_on: string;
    is_draft: boolean;
    performing_doctor: string | null;
  }>(
    `INSERT INTO ortho_adjustments
       (case_id, visit_id, done_on, phase, upper_wire, lower_wire, elastics, done, next_weeks, recorded_by,
        performing_doctor, is_draft, client_request_key)
     VALUES ($1, $2, $3::date, $4, $5, $6, 'none', 'مسودة جلسة شدّة جارية', 4, $7, $8, TRUE, $9)
     ON CONFLICT (case_id, client_request_key) WHERE client_request_key IS NOT NULL
     DO UPDATE SET recorded_by = ortho_adjustments.recorded_by
     RETURNING id, visit_id, done_on::text AS done_on, is_draft, performing_doctor`,
    [
      input.caseId,
      resolvedVisitId,
      doneOn,
      validPhase,
      orthoCase.upper_wire,
      orthoCase.lower_wire,
      input.recordedBy,
      performingDoctor,
      cleanKey,
    ],
  );

  const row = inserted.rows[0];
  return {
    ok: true,
    idempotentHit: false,
    adjustmentId: Number(row.id),
    caseId: input.caseId,
    patientId: Number(orthoCase.patient_id),
    visitId: row.visit_id !== null ? Number(row.visit_id) : null,
    doneOn: row.done_on,
    isDraft: Boolean(row.is_draft),
    performingDoctor: row.performing_doctor || performingDoctor,
  };
}

export async function getAdjustmentContext(
  adjustmentId: number,
  client?: SqlQueryable,
  options?: { readOnly?: boolean },
) {
  if (!client) await ensureOrthoAdjustmentPhotosSchema();
  const db = (client ?? dbMod.getPool()) as SqlQueryable;
  const { rows } = await db.query<{
    id: number;
    case_id: number;
    patient_id: number;
    done_on: string;
    visit_id: number | null;
    is_draft: boolean;
    performing_doctor: string | null;
    recorded_by: string;
    responsible_doctor_name: string | null;
  }>(
    `SELECT a.id, a.case_id, c.patient_id, a.done_on::text AS done_on, a.visit_id,
            COALESCE(a.is_draft, FALSE) AS is_draft, a.performing_doctor, a.recorded_by,
            pr.name AS responsible_doctor_name
     FROM ortho_adjustments a
     JOIN ortho_cases c ON c.id = a.case_id
     LEFT JOIN parties pr ON pr.id = c.responsible_doctor_id
     WHERE a.id = $1`,
    [adjustmentId],
  );
  const row = rows[0];
  if (!row) return null;
  // Auto-resolve visit_id if null and a clinical visit exists on done_on
  let visitId = row.visit_id !== null ? Number(row.visit_id) : null;
  if (visitId === null) {
    visitId = await resolveActiveVisitIdForPatient(Number(row.patient_id), row.done_on, db);
    if (visitId !== null && !options?.readOnly) {
      await db.query(`UPDATE ortho_adjustments SET visit_id = $2 WHERE id = $1 AND visit_id IS NULL`, [
        adjustmentId,
        visitId,
      ]);
    }
  }
  return {
    ...row,
    visit_id: visitId,
  };
}

export async function listAdjustmentPhotos(adjustmentId: number, client?: SqlQueryable) {
  if (!client) await ensureOrthoAdjustmentPhotosSchema();
  const pool = (client ?? dbMod.getPool()) as SqlQueryable;
  const { rows } = await pool.query<{
    id: number;
    adjustment_id: number;
    case_id: number;
    patient_id: number;
    visit_id: number | null;
    document_id: number;
    parent_photo_id: number | null;
    photo_stage: string;
    capture_phase: string | null;
    photo_view: string;
    caption: string;
    is_derived: boolean;
    client_upload_key: string | null;
    performing_doctor: string | null;
    taken_at: string | Date;
    uploaded_by: string;
    mime_type: string;
    size_bytes: number;
    title: string;
  }>(
    `SELECT p.*, d.mime_type, d.size_bytes, d.title
     FROM ortho_adjustment_photos p
     JOIN patient_documents d ON d.id = p.document_id
     WHERE p.adjustment_id = $1 AND d.removed_at IS NULL
     ORDER BY p.taken_at DESC, p.id DESC`,
    [adjustmentId],
  );
  return rows.map((r) => ({
    id: r.id,
    adjustmentId: r.adjustment_id,
    caseId: r.case_id,
    patientId: r.patient_id,
    visitId: r.visit_id,
    documentId: r.document_id,
    url: `/api/documents/${r.document_id}`,
    parentPhotoId: r.parent_photo_id,
    photoStage: r.photo_stage,
    capturePhase: normalizeCapturePhase(r.capture_phase),
    photoView: r.photo_view,
    caption: r.caption,
    isDerived: r.is_derived,
    clientUploadKey: r.client_upload_key,
    performingDoctor: r.performing_doctor ?? null,
    takenAt: new Date(r.taken_at).toISOString(),
    uploadedBy: r.uploaded_by,
    mimeType: r.mime_type,
    sizeBytes: r.size_bytes,
    title: r.title,
  }));
}

export async function findIdempotentAdjustmentPhoto(
  adjustmentId: number,
  clientUploadKey: string,
  client?: SqlQueryable,
) {
  if (!client) await ensureOrthoAdjustmentPhotosSchema();
  const db = (client ?? dbMod.getPool()) as SqlQueryable;
  const { rows } = await db.query<{ id: number; document_id: number; taken_at: string | Date; capture_phase: string | null }>(
    `SELECT id, document_id, taken_at, capture_phase
     FROM ortho_adjustment_photos
     WHERE adjustment_id = $1 AND client_upload_key = $2`,
    [adjustmentId, clientUploadKey],
  );
  return rows[0] ?? null;
}

export async function verifyParentPhotoBelongsToAdjustment(
  parentPhotoId: number,
  adjustmentId: number,
  caseId: number,
  client?: SqlQueryable,
): Promise<{ ok: boolean; parentDocumentId: number | null; photoView: string | null; capturePhase: CapturePhase }> {
  if (!client) await ensureOrthoAdjustmentPhotosSchema();
  const db = (client ?? dbMod.getPool()) as SqlQueryable;
  const { rows } = await db.query<{
    id: number;
    adjustment_id: number;
    case_id: number;
    document_id: number;
    photo_view: string;
    capture_phase: string | null;
  }>(
    `SELECT id, adjustment_id, case_id, document_id, photo_view, capture_phase
     FROM ortho_adjustment_photos
     WHERE id = $1`,
    [parentPhotoId],
  );
  const row = rows[0];
  if (!row || Number(row.adjustment_id) !== adjustmentId || Number(row.case_id) !== caseId) {
    return { ok: false, parentDocumentId: null, photoView: null, capturePhase: "general" };
  }
  return {
    ok: true,
    parentDocumentId: Number(row.document_id),
    photoView: row.photo_view,
    capturePhase: normalizeCapturePhase(row.capture_phase),
  };
}

export async function findAdjustmentPhotoByDocumentId(
  documentId: number,
  client?: SqlQueryable,
): Promise<{
  id: number;
  adjustmentId: number;
  caseId: number;
  patientId: number;
  visitId: number | null;
  photoStage: string;
  capturePhase: CapturePhase;
  photoView: string;
  performingDoctor: string | null;
} | null> {
  if (!client) await ensureOrthoAdjustmentPhotosSchema();
  const db = (client ?? dbMod.getPool()) as SqlQueryable;
  const { rows } = await db.query<{
    id: number;
    adjustment_id: number;
    case_id: number;
    patient_id: number;
    visit_id: number | null;
    photo_stage: string;
    capture_phase: string | null;
    photo_view: string;
    performing_doctor: string | null;
  }>(
    `SELECT id, adjustment_id, case_id, patient_id, visit_id, photo_stage, capture_phase, photo_view, performing_doctor
     FROM ortho_adjustment_photos
     WHERE document_id = $1
     ORDER BY id ASC
     LIMIT 1`,
    [documentId],
  );
  const r = rows[0];
  if (!r) return null;
  return {
    id: Number(r.id),
    adjustmentId: Number(r.adjustment_id),
    caseId: Number(r.case_id),
    patientId: Number(r.patient_id),
    visitId: r.visit_id !== null ? Number(r.visit_id) : null,
    photoStage: r.photo_stage,
    capturePhase: normalizeCapturePhase(r.capture_phase),
    photoView: r.photo_view,
    performingDoctor: r.performing_doctor,
  };
}

export async function linkAdjustmentPhoto(
  input: {
    adjustmentId: number;
    caseId: number;
    patientId: number;
    visitId?: number | null;
    documentId: number;
    parentPhotoId?: number | null;
    photoStage: string;
    capturePhase?: CapturePhase | string | null;
    photoView: string;
    caption: string;
    isDerived: boolean;
    clientUploadKey?: string | null;
    performingDoctor?: string | null;
    takenAt?: string | null;
    uploadedBy: string;
  },
  client?: SqlQueryable,
) {
  if (!client) await ensureOrthoAdjustmentPhotosSchema();
  const db = (client ?? dbMod.getPool()) as SqlQueryable;
  const phase = normalizeCapturePhase(input.capturePhase);
  const parsedTakenAt =
    input.takenAt && !Number.isNaN(Date.parse(input.takenAt))
      ? new Date(input.takenAt).toISOString()
      : new Date().toISOString();

  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO ortho_adjustment_photos
       (adjustment_id, case_id, patient_id, visit_id, document_id, parent_photo_id,
        photo_stage, capture_phase, photo_view, caption, is_derived, client_upload_key,
        performing_doctor, taken_at, uploaded_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::timestamptz,$15)
     RETURNING id`,
    [
      input.adjustmentId,
      input.caseId,
      input.patientId,
      input.visitId ?? null,
      input.documentId,
      input.parentPhotoId ?? null,
      input.photoStage,
      phase,
      input.photoView,
      input.caption,
      input.isDerived,
      input.clientUploadKey ?? null,
      input.performingDoctor ?? null,
      parsedTakenAt,
      input.uploadedBy,
    ],
  );
  return Number(rows[0].id);
}

export async function getAdjustmentLock(adjustmentId: number, client?: SqlQueryable) {
  if (!client) await ensureOrthoAdjustmentPhotosSchema();
  const db = (client ?? dbMod.getPool()) as SqlQueryable;
  const { rows } = await db.query<{
    adjustment_id: number;
    locked: boolean;
    approved_by: string;
    approved_at: string | Date;
    reopened_by: string | null;
    reopened_at: string | Date | null;
    reopen_reason: string | null;
  }>(`SELECT * FROM ortho_adjustment_locks WHERE adjustment_id = $1`, [adjustmentId]);
  const r = rows[0];
  if (!r) return null;
  return {
    adjustmentId: r.adjustment_id,
    locked: r.locked,
    approvedBy: r.approved_by,
    approvedAt: new Date(r.approved_at).toISOString(),
    reopenedBy: r.reopened_by,
    reopenedAt: r.reopened_at ? new Date(r.reopened_at).toISOString() : null,
    reopenReason: r.reopen_reason,
  };
}

export async function setAdjustmentLock(
  input: {
    adjustmentId: number;
    locked: boolean;
    actor: string;
    reason?: string;
  },
  client?: SqlQueryable,
) {
  if (!client) await ensureOrthoAdjustmentPhotosSchema();
  const pool = (client ?? dbMod.getPool()) as SqlQueryable;
  if (input.locked) {
    await pool.query(`UPDATE ortho_adjustments SET is_draft = FALSE WHERE id = $1`, [input.adjustmentId]);
    await pool.query(
      `INSERT INTO ortho_adjustment_locks (adjustment_id, locked, approved_by, approved_at, reopened_by, reopened_at, reopen_reason)
       VALUES ($1, TRUE, $2, NOW(), NULL, NULL, NULL)
       ON CONFLICT (adjustment_id) DO UPDATE
         SET locked = TRUE, approved_by = EXCLUDED.approved_by, approved_at = NOW()`,
      [input.adjustmentId, input.actor],
    );
  } else {
    await pool.query(
      `UPDATE ortho_adjustment_locks
       SET locked = FALSE, reopened_by = $2, reopened_at = NOW(), reopen_reason = $3
       WHERE adjustment_id = $1`,
      [input.adjustmentId, input.actor, input.reason ?? ""],
    );
  }
}

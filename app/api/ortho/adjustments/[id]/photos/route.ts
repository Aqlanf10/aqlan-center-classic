import { NextResponse } from "next/server";
import { NO_STORE } from "@/lib/canonical-patient-http";
import {
  canonicalOrthoAdjustmentPhotosGet,
  canonicalOrthoAdjustmentPhotosPatch,
  canonicalOrthoAdjustmentPhotosPost,
} from "@/lib/canonical-orthocore";
import { getPool, recordAudit } from "@/lib/db";
import { putFile, removeFileByKey } from "@/lib/files";
import { bodyErrorResponse, readBoundedFormData, readJsonBody } from "@/lib/http-body";
import {
  findIdempotentAdjustmentPhoto,
  getAdjustmentContext,
  getAdjustmentLock,
  linkAdjustmentPhoto,
  listAdjustmentPhotos,
  normalizeCapturePhase,
  verifyParentPhotoBelongsToAdjustment,
  type SqlQueryable,
} from "@/lib/ortho-adjustment-photos-db";
import { resolveSessionOrthoPermissions } from "@/lib/ortho-privacy-db";
import { canAccessPatient } from "@/lib/patient-access";
import { JSON_BODY_LIMIT_BYTES, UPLOAD_BODY_LIMIT_BYTES } from "@/lib/security-limits";
import { requireSession } from "@/lib/session";

export const dynamic = "force-dynamic";

const READ_ROLES = new Set(["admin", "reception", "doctor", "assistant"]);
const WRITE_ROLES = new Set(["admin", "reception", "doctor", "assistant"]);

export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const canonical = await canonicalOrthoAdjustmentPhotosGet(id);
  if (canonical) return canonical;

  const session = await requireSession();
  if (!session) {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  if (!READ_ROLES.has(session.role)) {
    return NextResponse.json({ message: "غير مصرّح لك بالاطلاع على صور هذه الشدّة." }, { status: 403, headers: NO_STORE });
  }

  const adjustmentId = Number(id);
  if (!Number.isInteger(adjustmentId) || adjustmentId <= 0) {
    return NextResponse.json({ message: "رقم الشدّة غير صالح." }, { status: 400, headers: NO_STORE });
  }

  const adj = await getAdjustmentContext(adjustmentId);
  if (!adj) return NextResponse.json({ message: "الشدّة غير موجودة." }, { status: 404, headers: NO_STORE });
  if (!(await canAccessPatient(session, adj.patient_id))) {
    return NextResponse.json({ message: "غير مصرّح لك بالاطلاع على صور هذه الشدّة." }, { status: 403, headers: NO_STORE });
  }

  const perms = await resolveSessionOrthoPermissions(session, {
    patientId: String(adj.patient_id),
    caseId: String(adj.case_id),
    doctorName: adj.responsible_doctor_name ?? undefined,
  });
  if (perms.blindEntryMode || !perms.permissions["ortho.media.view"]) {
    return NextResponse.json(
      {
        photos: [],
        photosVisible: false,
        visitId: adj.visit_id,
        lock: await getAdjustmentLock(adjustmentId),
      },
      { headers: NO_STORE },
    );
  }

  const [photos, lock] = await Promise.all([
    listAdjustmentPhotos(adjustmentId),
    getAdjustmentLock(adjustmentId),
  ]);
  return NextResponse.json({ photos, photosVisible: true, visitId: adj.visit_id, lock }, { headers: NO_STORE });
}

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const canonical = await canonicalOrthoAdjustmentPhotosPost(request, id);
  if (canonical) return canonical;

  const session = await requireSession();
  if (!session) {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  if (!WRITE_ROLES.has(session.role)) {
    return NextResponse.json({ message: "لا تملك صلاحية التقاط أو رفع صور الشدّة." }, { status: 403, headers: NO_STORE });
  }

  const adjustmentId = Number(id);
  if (!Number.isInteger(adjustmentId) || adjustmentId <= 0) {
    return NextResponse.json({ message: "رقم الشدّة غير صالح." }, { status: 400, headers: NO_STORE });
  }

  const adj = await getAdjustmentContext(adjustmentId);
  if (!adj) return NextResponse.json({ message: "الشدّة غير موجودة." }, { status: 404, headers: NO_STORE });
  if (!(await canAccessPatient(session, adj.patient_id))) {
    return NextResponse.json({ message: "غير مصرّح لك برفع صور لهذه الشدّة." }, { status: 403, headers: NO_STORE });
  }

  const lock = await getAdjustmentLock(adjustmentId);
  if (lock?.locked) {
    return NextResponse.json(
      { message: "هذه الشدّة معتمدة ومقفلة؛ لا يمكن إضافة أو تعديل صورها إلا بعد إعادة فتحها بصلاحية رسمية." },
      { status: 409, headers: NO_STORE },
    );
  }

  const perms = await resolveSessionOrthoPermissions(session, {
    patientId: String(adj.patient_id),
    caseId: String(adj.case_id),
    doctorName: adj.responsible_doctor_name ?? undefined,
  });
  if (
    !perms.permissions["ortho.module.access"] ||
    (!perms.isOwner && !perms.permissions["ortho.photo.capture"] && !perms.permissions["ortho.photo.upload"])
  ) {
    return NextResponse.json({ message: "لا تملك صلاحية التقاط أو رفع صور الشدّة." }, { status: 403, headers: NO_STORE });
  }

  let form: FormData;
  try {
    form = await readBoundedFormData(request, UPLOAD_BODY_LIMIT_BYTES);
  } catch (error) {
    return bodyErrorResponse(error) ?? NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
  }
  const file = form.get("file");
  if (!(file instanceof File) || file.size === 0 || file.size > 20 * 1024 * 1024) {
    return NextResponse.json({ message: "ملف صورة صالح مطلوب (حتى 20MB)." }, { status: 400, headers: NO_STORE });
  }

  const clientUploadKey =
    String(form.get("clientUploadKey") || request.headers.get("x-client-upload-key") || "").trim().slice(0, 120) ||
    null;

  if (clientUploadKey) {
    const dup = await findIdempotentAdjustmentPhoto(adjustmentId, clientUploadKey);
    if (dup) {
      return NextResponse.json(
        {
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
        { headers: NO_STORE },
      );
    }
  }

  const bytes = Buffer.from(await file.arrayBuffer());
  const isJpeg = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const isPng =
    bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  const isWebp =
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP";
  if (!isJpeg && !isPng && !isWebp) {
    return NextResponse.json({ message: "الصورة يجب أن تكون JPEG أو PNG أو WebP صالحة." }, { status: 415, headers: NO_STORE });
  }
  const ext = isJpeg ? "jpg" : isPng ? "png" : "webp";
  const mimeType = isJpeg ? "image/jpeg" : isPng ? "image/png" : "image/webp";

  const photoView = String(form.get("photoView") || "other").trim().slice(0, 40) || "other";
  const photoStage = String(form.get("photoStage") || "progress").trim().slice(0, 40) || "progress";
  const capturePhase = normalizeCapturePhase(String(form.get("capturePhase") || "general"));
  const caption = String(form.get("caption") || "").trim().slice(0, 200);
  const isDerived = String(form.get("isDerived") || "") === "true";
  const parentPhotoIdRaw = Number(form.get("parentPhotoId"));
  const parentPhotoId = Number.isInteger(parentPhotoIdRaw) && parentPhotoIdRaw > 0 ? parentPhotoIdRaw : null;
  const rawTakenAt = String(form.get("takenAt") || "").trim();
  const takenAtIso =
    rawTakenAt && !Number.isNaN(Date.parse(rawTakenAt))
      ? new Date(rawTakenAt).toISOString()
      : new Date().toISOString();
  const performingDoctor = (
    String(form.get("performingDoctor") || "").trim() ||
    adj.performing_doctor ||
    session.username
  ).slice(0, 120);

  if (isDerived && !perms.isOwner && !perms.permissions["ortho.photo.edit"]) {
    return NextResponse.json({ message: "لا تملك صلاحية حفظ صور مشتقة معدّلة." }, { status: 403, headers: NO_STORE });
  }

  if (parentPhotoId !== null) {
    const check = await verifyParentPhotoBelongsToAdjustment(parentPhotoId, adjustmentId, adj.case_id);
    if (!check.ok) {
      return NextResponse.json(
        { message: "الصورة الأصلية المرجعية لا تنتمي إلى نفس الحالة وجلسة الشدّة." },
        { status: 400, headers: NO_STORE },
      );
    }
  } else if (isDerived) {
    return NextResponse.json(
      { message: "حفظ صورة مشتقة يتطلب تحديد الصورة الأصلية (parentPhotoId) من نفس الشدّة." },
      { status: 400, headers: NO_STORE },
    );
  }

  const stored = await putFile(bytes, ext);
  const pool = getPool();
  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    const tx = client as unknown as SqlQueryable;

    const txLock = await getAdjustmentLock(adjustmentId, tx);
    if (txLock?.locked) {
      await client.query("ROLLBACK");
      if (!stored.deduplicated) {
        const refCheck = await pool.query<{ c: string | number }>(
          `SELECT COUNT(*)::int AS c FROM patient_documents WHERE storage_key = $1`,
          [stored.key],
        );
        if (Number(refCheck.rows[0]?.c ?? 0) === 0) {
          await removeFileByKey(stored.key);
        }
      }
      return NextResponse.json(
        { message: "تم اعتماد وقفل هذه الشدّة للتو؛ لا يمكن تعديل صورها." },
        { status: 409, headers: NO_STORE },
      );
    }

    if (clientUploadKey) {
      const txDup = await findIdempotentAdjustmentPhoto(adjustmentId, clientUploadKey, tx);
      if (txDup) {
        await client.query("COMMIT");
        return NextResponse.json(
          {
            id: txDup.id,
            adjustmentId,
            caseId: adj.case_id,
            visitId: adj.visit_id,
            documentId: txDup.document_id,
            url: `/api/documents/${txDup.document_id}`,
            capturePhase: normalizeCapturePhase(txDup.capture_phase),
            takenAt: new Date(txDup.taken_at).toISOString(),
            deduplicated: true,
          },
          { headers: NO_STORE },
        );
      }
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
        session.username,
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
        uploadedBy: session.username,
      },
      tx,
    );

    await client.query("COMMIT");

    await recordAudit({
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
      actor: session.username,
      actorRole: session.role,
    });

    return NextResponse.json(
      {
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
      { status: 201, headers: NO_STORE },
    );
  } catch {
    await client.query("ROLLBACK").catch(() => {});
    if (!stored.deduplicated) {
      try {
        const refCheck = await pool.query<{ c: string | number }>(
          `SELECT COUNT(*)::int AS c FROM patient_documents WHERE storage_key = $1`,
          [stored.key],
        );
        if (Number(refCheck.rows[0]?.c ?? 0) === 0) {
          await removeFileByKey(stored.key);
        }
      } catch {
        // Ignore cleanup probe failure
      }
    }
    return NextResponse.json({ message: "فشل حفظ الصورة داخل قاعدة البيانات؛ لم يتم اعتماد الرفع." }, { status: 500, headers: NO_STORE });
  } finally {
    client.release();
  }
}

export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const canonical = await canonicalOrthoAdjustmentPhotosPatch(request, id);
  if (canonical) return canonical;

  const session = await requireSession();
  if (!session) {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  if (!WRITE_ROLES.has(session.role)) {
    return NextResponse.json({ message: "لا تملك صلاحية تعديل بيانات صورة الشدّة." }, { status: 403, headers: NO_STORE });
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

  const lock = await getAdjustmentLock(adjustmentId);
  if (lock?.locked) {
    return NextResponse.json(
      { message: "لا يمكن تعديل بيانات صور شدّة معتمدة ومقفلة إلا بعد إعادة فتحها." },
      { status: 409, headers: NO_STORE },
    );
  }

  const perms = await resolveSessionOrthoPermissions(session, {
    patientId: String(adj.patient_id),
    caseId: String(adj.case_id),
    doctorName: adj.responsible_doctor_name ?? undefined,
  });
  if (
    !perms.isOwner &&
    !perms.permissions["ortho.photo.capture"] &&
    !perms.permissions["ortho.photo.upload"] &&
    !perms.permissions["ortho.photo.edit"]
  ) {
    return NextResponse.json({ message: "لا تملك صلاحية تعديل بيانات صورة الشدّة." }, { status: 403, headers: NO_STORE });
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
  } catch (err) {
    return bodyErrorResponse(err) ?? NextResponse.json({ message: "بيانات غير صالحة." }, { status: 400, headers: NO_STORE });
  }

  const pool = getPool();
  const targetRes = await pool.query<{ id: number; document_id: number }>(
    `SELECT id, document_id
     FROM ortho_adjustment_photos
     WHERE adjustment_id = $1 AND ($2::int IS NOT NULL AND id = $2 OR $3::int IS NOT NULL AND document_id = $3)
     LIMIT 1`,
    [adjustmentId, body.photoId ?? null, body.documentId ?? null],
  );
  const target = targetRes.rows[0];
  if (!target) {
    return NextResponse.json({ message: "صورة الشدّة غير موجودة." }, { status: 404, headers: NO_STORE });
  }

  const nextPhase = body.capturePhase ? normalizeCapturePhase(body.capturePhase) : null;
  const nextView = body.photoView ? String(body.photoView).trim().slice(0, 40) : null;
  const nextCaption = typeof body.caption === "string" ? body.caption.trim().slice(0, 200) : null;

  await pool.query(
    `UPDATE ortho_adjustment_photos
     SET capture_phase = COALESCE($2, capture_phase),
         photo_view = COALESCE($3, photo_view),
         caption = COALESCE($4, caption)
     WHERE id = $1 AND adjustment_id = $5`,
    [target.id, nextPhase, nextView, nextCaption, adjustmentId],
  );

  if (nextView || nextCaption !== null) {
    await pool.query(
      `UPDATE patient_documents
       SET photo_view = COALESCE($2, photo_view),
           title = CASE WHEN $3::text IS NOT NULL AND $3 <> '' THEN $3 ELSE title END
       WHERE id = $1`,
      [target.document_id, nextView, nextCaption],
    );
  }

  await recordAudit({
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
    actor: session.username,
    actorRole: session.role,
  });

  return NextResponse.json({ ok: true }, { headers: NO_STORE });
}

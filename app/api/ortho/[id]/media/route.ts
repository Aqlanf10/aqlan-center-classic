import { NextResponse } from "next/server";
import { NO_STORE } from "@/lib/canonical-patient-http";
import {
  canonicalOrthoMediaPost,
  detectVerifiedOrthoMediaExtension,
} from "@/lib/canonical-orthocore";
import { CLINIC_TIME_ZONE, getOrthoCase, recordAudit, recordDocument } from "@/lib/db";
import { putFile } from "@/lib/files";
import { bodyErrorResponse, readBoundedFormData } from "@/lib/http-body";
import { resolveActiveVisitIdForPatient } from "@/lib/ortho-adjustment-photos-db";
import { resolveSessionOrthoPermissions } from "@/lib/ortho-privacy-db";
import { canAccessPatient } from "@/lib/patient-access";
import { clinicDateString } from "@/lib/schedule";
import { UPLOAD_BODY_LIMIT_BYTES } from "@/lib/security-limits";
import { requireSession } from "@/lib/session";

export const dynamic = "force-dynamic";

const UPLOAD_ROLES = new Set(["admin", "reception", "doctor", "assistant"]);

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const canonical = await canonicalOrthoMediaPost(request, id);
  if (canonical) return canonical;

  const session = await requireSession();
  if (!session) {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  if (!UPLOAD_ROLES.has(session.role)) {
    return NextResponse.json({ message: "لا تملك صلاحية رفع الصور أو الأشعة." }, { status: 403, headers: NO_STORE });
  }

  const caseId = Number(id);
  if (!Number.isInteger(caseId) || caseId <= 0) {
    return NextResponse.json({ message: "رقم الحالة غير صالح." }, { status: 400, headers: NO_STORE });
  }

  const today = clinicDateString(new Date(), CLINIC_TIME_ZONE);
  const orthoCase = await getOrthoCase(caseId, today);
  if (!orthoCase) return NextResponse.json({ message: "الحالة غير موجودة." }, { status: 404, headers: NO_STORE });
  if (!(await canAccessPatient(session, orthoCase.patientId))) {
    return NextResponse.json({ message: "غير مصرّح لك برفع ملفات لهذا المريض." }, { status: 403, headers: NO_STORE });
  }

  const perms = await resolveSessionOrthoPermissions(session, {
    patientId: String(orthoCase.patientId),
    caseNumber: String(caseId),
    doctorName: orthoCase.responsibleDoctorName ?? undefined,
    section: "media",
    tab: "media",
    field: "media",
    operation: "edit",
  });
  if (
    !perms.isOwner &&
    (!perms.permissions["ortho.module.access"] ||
      (!perms.permissions["ortho.photo.upload"] && !perms.permissions["ortho.photo.capture"]))
  ) {
    return NextResponse.json({ message: "لا تملك صلاحية رفع الصور أو الأشعة." }, { status: 403, headers: NO_STORE });
  }

  let form: FormData;
  try {
    form = await readBoundedFormData(request, UPLOAD_BODY_LIMIT_BYTES);
  } catch (error) {
    return bodyErrorResponse(error) ?? NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
  }
  const file = form.get("file");
  if (!(file instanceof File)) {
    return NextResponse.json({ message: "الملف مطلوب." }, { status: 400, headers: NO_STORE });
  }
  if (file.size === 0 || file.size > 24 * 1024 * 1024) {
    return NextResponse.json({ message: "حجم الملف يتجاوز الحد المسموح (24MB)." }, { status: 400, headers: NO_STORE });
  }

  const bytes = Buffer.from(await file.arrayBuffer());
  const ext = detectVerifiedOrthoMediaExtension(file.name, file.type, bytes);
  if (!ext) {
    return NextResponse.json({ message: "نوع الملف غير مدعوم أو التوقيع الثنائي للملف غير صالح." }, { status: 415, headers: NO_STORE });
  }

  if ((ext === "dcm" || ext === "stl" || ext === "obj" || ext === "ply") && !perms.isOwner && !perms.permissions["ortho.tab.models3d"]) {
    return NextResponse.json({ message: "لا تملك صلاحية رفع ملفات النماذج ثلاثية الأبعاد أو CBCT." }, { status: 403, headers: NO_STORE });
  }

  const stored = await putFile(bytes, ext);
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
    kindRaw === "opg" ||
    kindRaw === "ceph" ||
    kindRaw === "photo" ||
    kindRaw === "pdf" ||
    kindRaw === "cbct" ||
    kindRaw === "model_3d"
      ? kindRaw
      : defaultKind
  ) as never;

  const explicitVisitIdRaw = Number(form.get("visitId") || 0);
  const resolvedVisitId =
    Number.isInteger(explicitVisitIdRaw) && explicitVisitIdRaw > 0
      ? explicitVisitIdRaw
      : await resolveActiveVisitIdForPatient(orthoCase.patientId, today);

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

  const doc = await recordDocument({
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
    uploadedBy: session.username,
    orthoCaseId: caseId,
    photoStage,
    photoView,
  });

  await recordAudit({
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
    actor: session.username,
    actorRole: session.role,
  });

  return NextResponse.json(
    {
      documentId: doc.id,
      visitId: resolvedVisitId,
      url: `/api/documents/${doc.id}`,
      originalName: file.name,
      mimeType: canonicalMime,
      size: stored.sizeBytes,
      sizeBytes: stored.sizeBytes,
      deduplicated: stored.deduplicated,
    },
    { status: 201, headers: NO_STORE },
  );
}

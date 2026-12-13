import { filterVisiblePatientDocuments } from "@/lib/ortho-document-access";
import { NextResponse } from "next/server";
import {
  DocumentAssociationError, getPool, getSettings, listPatientDocuments, recordAudit, recordDocument,
  validateDocumentAssociations,
} from "@/lib/db";
import { putFile, storageStatus } from "@/lib/files";
import { imageSize } from "@/lib/imageSize";
import { isAdmin } from "@/lib/roles";
import { DEFAULT_MAX_BYTES, isDocumentKind, validateUpload } from "@/lib/storage";
import { requireSession } from "@/lib/session";
import { canAccessPatient } from "@/lib/patient-access";
import { bodyErrorResponse, readBoundedFormData } from "@/lib/http-body";
import { UPLOAD_BODY_LIMIT_BYTES } from "@/lib/security-limits";
import { contentMatchesMimeType, SIGNATURE_MISMATCH_MESSAGE } from "@/lib/magic-bytes";
import { CONSENT_RECORD_NOTE_LIMIT, DOCUMENT_NOTE_LIMIT, parseStoredConsent } from "@/lib/consent-record";
import { resolveSessionOrthoPermissions } from "@/lib/ortho-privacy-db";
import { resolveLiveStaffAccess } from "@/lib/staff-access-server";
import { selectRequestStaffEnvelope } from "@/lib/staff-session-admission";
import { NO_STORE } from "@/lib/canonical-patient-http";
import { readCanonicalPatientDocuments, canonicalDocumentFailure, commandCanonicalDocumentUpload, parseCanonicalDocumentUpload, SIGNATURE_MISMATCH_MESSAGE as CANONICAL_SIGNATURE_MESSAGE } from "@/lib/canonical-documents";


const CONSENT_NOTE_INVALID_MESSAGE = "بيانات الإقرار ناقصة أو أطول من الحد المسموح، فلم يُحفظ شيء. أعد فتح نموذج الإقرار وحاول مجددًا.";

export const dynamic = "force-dynamic";

/**
 * أشعة المريض ومستنداته.
 *
 * الملفّ يُكتب على القرص **قبل** أن يُسجَّل وصفه: ملفٌّ بلا صفٍّ في القاعدة نفايةٌ
 * صامتة تُنظَّف لاحقًا، وصفٌّ بلا ملفّ سجلٌّ يَعِد بأشعةٍ لا توجد — والثاني أسوأ،
 * لأن الطبيب يبني عليه.
 */

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const denied = () =>
  NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401 });

const patientIdFrom = async (context: { params: Promise<{ id: string }> }) => {
  const { id } = await context.params;
  const value = Number(id);
  return Number.isInteger(value) && value > 0 ? value : null;
};

export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  /* M2 slice 75: clinical.xrays.view inside the patient scope; hidden ones only with patients.documents.delete. */
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  if (selected.kind === "canonical") {
    const canonicalId = await patientIdFrom(context);
    if (!canonicalId) return NextResponse.json({ message: "رقم الملف غير صالح." }, { status: 400, headers: NO_STORE });
    try { return NextResponse.json(await readCanonicalPatientDocuments(selected.handle, canonicalId), { headers: NO_STORE }); }
    catch (error) { return canonicalDocumentFailure(error, "تعذّر تحميل المستندات."); }
  }

  const session = await requireSession();
  if (!session) return denied();
  const patientId = await patientIdFrom(context);
  if (!patientId) return NextResponse.json({ message: "رقم الملف غير صالح." }, { status: 400 });
  const liveAccess = await resolveLiveStaffAccess(session);
  if (!liveAccess || liveAccess.patientScope === "none" || !liveAccess.effective["patients.documents.view"]) {
    if (session.role === "reception") {
      return NextResponse.json(
        { message: "يمكن للاستقبال رفع المستندات الخارجية فقط." },
        { status: 403, headers: { "Cache-Control": "private, no-store" } },
      );
    }
    return NextResponse.json({ message: "غير مصرّح لك بالوصول إلى مستندات هذا المريض." }, { status: 403 });
  }
  if (liveAccess.patientScope !== "all" && !(await canAccessPatient(session, patientId))) {
    return NextResponse.json({ message: "غير مصرّح لك بالوصول إلى مستندات هذا المريض." }, { status: 403 });
  }

  try {
    const [storage, rawDocuments] = await Promise.all([
      storageStatus(),
      listPatientDocuments(patientId, isAdmin(session.role)),
    ]);
    const documents = await filterVisiblePatientDocuments(getPool(), { ...session, isOwner: liveAccess.isOwner }, patientId, rawDocuments, true);
    return NextResponse.json({
      documents,
      storageReady: storage.ready,
      storageMessage: storage.ready ? null : storage.message,
    });
  } catch {
    return NextResponse.json({ message: "تعذّر تحميل المستندات." }, { status: 500 });
  }
}

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  /* M2 slice 75: one admitted clinical.xrays.upload transaction; admission before any disk write. */
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  if (selected.kind === "canonical") {
    let canonicalForm: FormData;
    try { canonicalForm = await readBoundedFormData(request, UPLOAD_BODY_LIMIT_BYTES); } catch (error) {
      return bodyErrorResponse(error) ?? NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
    }
    try {
      const result = await commandCanonicalDocumentUpload(selected.handle, (await context.params).id, parseCanonicalDocumentUpload(canonicalForm));
      if (result.kind === "rejected_signature") return NextResponse.json({ message: CANONICAL_SIGNATURE_MESSAGE }, { status: 400, headers: NO_STORE });
      return NextResponse.json(result.document, { status: 201, headers: NO_STORE });
    } catch (error) { return canonicalDocumentFailure(error, "تعذّر حفظ الملف. أعد المحاولة."); }
  }

  const session = await requireSession();
  if (!session) return denied();
  const patientId = await patientIdFrom(context);
  if (!patientId) return NextResponse.json({ message: "رقم الملف غير صالح." }, { status: 400 });

  const liveAccess = await resolveLiveStaffAccess(session);
  if (!liveAccess || liveAccess.patientScope === "none" || !liveAccess.effective["patients.documents.upload"]) {
    return NextResponse.json({ message: "غير مصرّح لك برفع مستندات لهذا المريض." }, { status: 403 });
  }
  if (liveAccess.patientScope !== "all" && !(await canAccessPatient(session, patientId))) {
    return NextResponse.json({ message: "غير مصرّح لك بالوصول إلى مستندات هذا المريض." }, { status: 403 });
  }

  const storage = await storageStatus();
  if (!storage.ready) {
    // ٥٠٣ لا ٥٠٠: العطل في التهيئة لا في الطلب، والرسالة تقول ما يُضبط.
    return NextResponse.json({ message: storage.message }, { status: 503 });
  }

  let form: FormData;
  try {
    /* (P2/S8) multipart محدود القراءة: بلا حد، جسم غير معلن الحجم يستهلك
       الذاكرة قبل أن يصل الملف إلى أي فحص. */
    form = await readBoundedFormData(request, UPLOAD_BODY_LIMIT_BYTES);
  } catch (error) {
    const bounded = bodyErrorResponse(error);
    if (bounded) return bounded;
    return NextResponse.json({ message: "طلب غير صالح." }, { status: 400 });
  }

  if (session.role === "reception" && !liveAccess.effective["patients.documents.view"]) {
    const allowed = new Set(["file", "kind", "title", "takenOn"]);
    if (
      Array.from(form.keys()).some((k) => !allowed.has(k) || form.getAll(k).length !== 1) ||
      !["xray", "report", "other"].includes(String(form.get("kind")))
    ) {
      return NextResponse.json({ message: "اختر أشعة أو مستندًا خارجيًا." }, { status: 400 });
    }
  }

  const file = form.get("file");
  if (!(file instanceof File)) {
    return NextResponse.json({ message: "اختر ملفًّا." }, { status: 400 });
  }

  const settings = await getSettings();
  const configured = Number(settings["documents.max_megabytes"]);
  const maxBytes = Number.isFinite(configured) && configured > 0
    ? Math.round(configured * 1024 * 1024) : DEFAULT_MAX_BYTES;

  const check = validateUpload({ mimeType: file.type, sizeBytes: file.size, maxBytes });
  if (!check.ok) return NextResponse.json({ message: check.message }, { status: 400 });

  const rawKind = form.get("kind");
  const kind = isDocumentKind(rawKind) ? rawKind : "other";
  const rawTitle = typeof form.get("title") === "string" ? String(form.get("title")).trim() : "";
  const title = (rawTitle || file.name || "مستند").slice(0, 120);
  const rawNote = typeof form.get("note") === "string" ? String(form.get("note")).trim() : "";
  const rawTaken = typeof form.get("takenOn") === "string" ? String(form.get("takenOn")) : "";
  /* (Codex P1 on #291) A signed consent's structured note (JSON from the consent form) is its record: the reprint reads it
     strictly (`parseStoredConsent`). It is kept whole up to a bound, never cut at 300 characters into invalid JSON, and a
     structured record the reprint could not read is refused before anything is written. A free-text note (a scanned paper
     consent from the generic upload) and every other document keep their 300-character note unchanged. */
  const consentRecord = kind === "consent" && rawNote.startsWith("{");
  if (consentRecord && (rawNote.length > CONSENT_RECORD_NOTE_LIMIT || parseStoredConsent(rawNote) === null)) {
    return NextResponse.json({ message: CONSENT_NOTE_INVALID_MESSAGE }, { status: 400 });
  }
  const note = !rawNote ? null : consentRecord ? rawNote : rawNote.slice(0, DOCUMENT_NOTE_LIMIT);
  const takenOn = DATE_PATTERN.test(rawTaken) ? rawTaken : null;
  // ربط صور التقويم: الحالة والشدّة التي صُوّرت فيها ودورُها ووجهُها — وألبوم
  // الجلسة يُبنى من هذا الربط، فالصورة التي بلا ربطٍ تضيع في الشبكة كلها.
  // Empty optional fields remain absent; malformed explicit references fail closed.
  const optionalId = (value: FormDataEntryValue | null): number | null | undefined => {
    if (value === null || value === "") return null;
    if (typeof value !== "string" || !/^[1-9]\d*$/.test(value)) return undefined;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed <= 2147483647 ? parsed : undefined;
  };
  const visitId = optionalId(form.get("visitId"));
  const orthoCaseId = optionalId(form.get("orthoCaseId"));
  const adjustmentId = optionalId(form.get("adjustmentId"));
  if (visitId === undefined || orthoCaseId === undefined || adjustmentId === undefined) {
    return NextResponse.json({ message: new DocumentAssociationError().message }, { status: 400 });
  }
  const rawStage = form.get("photoStage");
  const photoStage = typeof rawStage === "string"
    && ["initial", "progress", "debond", "retention"].includes(rawStage) ? rawStage : null;
  const rawView = form.get("photoView");
  const photoView = typeof rawView === "string" && /^[a-z_]{3,30}$/.test(rawView)
    ? rawView.slice(0, 30) : null;

  try {
    await validateDocumentAssociations({ patientId, visitId, orthoCaseId, adjustmentId });
    if (orthoCaseId !== null || adjustmentId !== null || (kind as string) === "ceph" || (kind as string) === "opg") {
      const orthoPerms = await resolveSessionOrthoPermissions(session, {
        patientId: String(patientId),
        section: "media",
        tab: "media",
        field: "media",
        operation: "create",
      });
      if (
        !orthoPerms.isOwner &&
        (!orthoPerms.permissions["ortho.module.access"] ||
          (!orthoPerms.permissions["ortho.photo.upload"] && !orthoPerms.permissions["ortho.photo.capture"]))
      ) {
        return NextResponse.json({ message: "لا تملك صلاحية رفع صور أو أشعة التقويم." }, { status: 403 });
      }
      if (adjustmentId !== null) {
        const { rows: lockRows } = await getPool().query<{ locked: boolean }>(
          `SELECT locked FROM ortho_adjustment_locks WHERE adjustment_id = $1 LIMIT 1`,
          [adjustmentId],
        );
        if (lockRows[0]?.locked) {
          return NextResponse.json(
            { message: "هذه الشدّة معتمدة ومقفلة ولا يمكن إضافة صور إليها قبل إعادة فتحها." },
            { status: 409 },
          );
        }
      }
    }
    const bytes = Buffer.from(await file.arrayBuffer());
    /* (P2/S9) بصمة المحتوى الفعلية (magic bytes): المُمَوّه يكتبه العميل —
       البايتات لا تكذب. ملف يقول image/png ومحتواه تنفيذي/نص ⇒ رفض قبل
       أي كتابة على القرص، والتخزين يبقى content-addressed كما هو. */
    if (!contentMatchesMimeType(bytes, file.type)) {
      await recordAudit({
        action: "document.upload.rejected_signature",
        entity: "patient_documents",
        entityId: String(patientId),
        details: { declared_mime: file.type, size: bytes.length },
        actor: session.username,
        actorRole: session.role,
      });
      return NextResponse.json({ message: SIGNATURE_MISMATCH_MESSAGE }, { status: 400 });
    }
    /* أبعاد الصورة من ترويسة الملف (من مستودع الوكيل الآخر) — بلا مكتبة:
       التراكب والمقارنة يرسمان فوق الشععة فيحتاجان مقاسها، و`null` ليست عطلًا
       فالمستندُ PDF لا أبعاد صورة له. */
    const dimensions = imageSize(bytes);
    const stored = await putFile(bytes, check.extension);
    const document = await recordDocument({
      patientId, visitId, kind, title,
      mimeType: file.type,
      sizeBytes: stored.sizeBytes,
      sha256: stored.sha256,
      storageKey: stored.key,
      note,
      takenOn,
      uploadedBy: session.username,
      orthoCaseId,
      adjustmentId,
      photoStage,
      photoView,
      width: dimensions?.width ?? null,
      height: dimensions?.height ?? null,
    });
    void recordAudit({
      action: "document.upload",
      entity: "patient_documents",
      entityId: document.id,
      entityLabel: title,
      details: { المريض: patientId, النوع: kind, الحجم: document.sizeBytes },
      actor: session.username,
      actorRole: session.role,
    });
    return NextResponse.json(
      !liveAccess.effective["patients.documents.view"] ? { uploaded: true } : document,
      { status: 201, headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    if (error instanceof DocumentAssociationError) {
      return NextResponse.json({ message: error.message }, { status: 400 });
    }
    return NextResponse.json({ message: "تعذّر حفظ الملف. أعد المحاولة." }, { status: 500 });
  }
}

import { NextResponse } from "next/server";
import { JSON_BODY_LIMIT_BYTES } from "@/lib/security-limits";
import { bodyErrorResponse, readJsonBody } from "@/lib/http-body";
import { getDocumentForDownload, recordAudit, removeDocument } from "@/lib/db";
import { readFileByKey } from "@/lib/files";
import { isAdmin } from "@/lib/roles";
import { requireSession } from "@/lib/session";
import { canAccessPatient } from "@/lib/patient-access";
import { logOrthoPrivacyAudit, resolveSessionOrthoPermissions } from "@/lib/ortho-privacy-db";
import { readStudioDocumentBindings } from "@/lib/ortho-document-access";
import { resolveLiveStaffAccess } from "@/lib/staff-access-server";
import { selectRequestStaffEnvelope } from "@/lib/staff-session-admission";
import { NO_STORE } from "@/lib/canonical-patient-http";
import { readCanonicalDocumentFile, canonicalDocumentFailure, commandCanonicalDocumentHide } from "@/lib/canonical-documents";


export const dynamic = "force-dynamic";

const denied = () =>
  NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401 });

const idFrom = async (context: { params: Promise<{ id: string }> }) => {
  const { id } = await context.params;
  const value = Number(id);
  return Number.isInteger(value) && value > 0 ? value : null;
};

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  /* M2 slice 75: clinical.xrays.view inside the patient scope; the file read only after admission. */
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  if (selected.kind === "canonical") {
    try {
      const params = new URL(request.url).searchParams;
      const download = params.get("download") === "1";
      const { document, bytes } = await readCanonicalDocumentFile(selected.handle, (await context.params).id, {
        download, export: params.get("export") === "1",
      });
      return new NextResponse(new Uint8Array(bytes), { headers: {
        "Content-Type": document.mimeType, "Content-Length": String(bytes.length),
        "Content-Disposition": `${download ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(document.title)}`,
        "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
      } });
    } catch (error) { return canonicalDocumentFailure(error, "تعذّر فتح المستند."); }
  }

  const session = await requireSession();
  if (!session) return denied();
  const liveAccess = await resolveLiveStaffAccess(session);
  if (!liveAccess || liveAccess.patientScope === "none" || !liveAccess.effective["patients.documents.view"]) {
    if (session.role === "reception") {
      return NextResponse.json(
        { message: "غير مصرّح للاستقبال بفتح صور ومستندات المرضى." },
        { status: 403, headers: { "Cache-Control": "private, no-store" } },
      );
    }
    return NextResponse.json({ message: "غير مصرّح لك بعرض هذا المستند." }, { status: 403 });
  }
  const id = await idFrom(context);
  if (!id) return NextResponse.json({ message: "رقم المستند غير صالح." }, { status: 400 });

  try {
    const found = await getDocumentForDownload(id);
    if (!found) return NextResponse.json({ message: "المستند غير موجود." }, { status: 404 });
    if (liveAccess.patientScope !== "all" && !(await canAccessPatient(session, found.document.patientId))) {
      return NextResponse.json({ message: "غير مصرّح لك بعرض هذا المستند." }, { status: 403 });
    }
    if (found.document.removedAt && !isAdmin(session.role)) {
      return NextResponse.json({ message: "المستند مخفيّ." }, { status: 404 });
    }

    const searchParams = new URL(request.url).searchParams;
    const download = searchParams.get("download") === "1";
    const exportMode = searchParams.get("export") === "1";

    for (const orthoBinding of await readStudioDocumentBindings(id)) {
      if (!orthoBinding.isOrthoBound) continue;
      const operation = exportMode ? "export_report" : download ? "download_media" : "view_media";
      const orthoPerms = await resolveSessionOrthoPermissions(session, {
        patientId: String(found.document.patientId),
        caseNumber: orthoBinding.caseNumber ?? undefined,
        doctorName: orthoBinding.doctorName ?? undefined,
        branchId: orthoBinding.branchId ?? undefined,
        section: "media",
        tab: "media",
        field: "media",
        operation,
      });

      if (!orthoPerms.isOwner) {
        if (!orthoPerms.permissions["ortho.module.access"] || !orthoPerms.permissions["ortho.media.view"]) {
          await logOrthoPrivacyAudit({
            actorId: String(session.userId),
            actorName: session.username,
            actorRole: session.role,
            action: "DENIED_ACCESS",
            permissionKey: "ortho.media.view",
            scopeType: "patient",
            scopeValue: String(found.document.patientId),
            details: `Blocked viewing ortho document #${id}`,
          });
          return NextResponse.json({ message: "غير مصرّح لك بمشاهدة صور أو أشعة التقويم لهذه الحالة." }, { status: 403 });
        }

        if (download && !orthoPerms.permissions["ortho.photo.download"]) {
          await logOrthoPrivacyAudit({
            actorId: String(session.userId),
            actorName: session.username,
            actorRole: session.role,
            action: "DENIED_ACCESS",
            permissionKey: "ortho.photo.download",
            scopeType: "patient",
            scopeValue: String(found.document.patientId),
            details: `Blocked downloading original ortho document #${id}`,
          });
          return NextResponse.json(
            { message: "تملك صلاحية المشاهدة داخل النظام فقط ولا تملك صلاحية تنزيل الصور والأشعة الأصلية." },
            { status: 403 },
          );
        }

        if (exportMode && !orthoPerms.permissions["ortho.report.export"]) {
          await logOrthoPrivacyAudit({
            actorId: String(session.userId),
            actorName: session.username,
            actorRole: session.role,
            action: "DENIED_ACCESS",
            permissionKey: "ortho.report.export",
            scopeType: "patient",
            scopeValue: String(found.document.patientId),
            details: `Blocked exporting ortho document #${id}`,
          });
          return NextResponse.json({ message: "لا تملك صلاحية تصدير ملفات التقويم." }, { status: 403 });
        }
      }
    }

    const bytes = await readFileByKey(found.storageKey);
    if (!bytes) {
      return NextResponse.json(
        { message: "وصف المستند موجود وملفّه مفقود من التخزين. راجع القرص الملحق." },
        { status: 410 },
      );
    }

    const name = encodeURIComponent(found.document.title);
    return new NextResponse(new Uint8Array(bytes), {
      headers: {
        "Content-Type": found.document.mimeType,
        "Content-Length": String(bytes.length),
        "Content-Disposition": `${download ? "attachment" : "inline"}; filename*=UTF-8''${name}`,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch {
    return NextResponse.json({ message: "تعذّر فتح المستند." }, { status: 500 });
  }
}

/** إخفاء مستند — للمدير في المستندات العامة، وللمالك أو صاحب `ortho.data.delete` في مستندات التقويم (مع منع المساس بالشدّات المقفلة). */
export async function DELETE(request: Request, context: { params: Promise<{ id: string }> }) {
  /* M2 slice 75: patients.documents.delete inside the patient scope, a written reason, one transaction. */
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  if (selected.kind === "canonical") {
    let canonicalBody: Record<string, unknown> = {};
    try { const raw = await readJsonBody(request, JSON_BODY_LIMIT_BYTES); canonicalBody = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>; }
    catch (error) { return bodyErrorResponse(error) ?? NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE }); }
    try { return NextResponse.json(await commandCanonicalDocumentHide(selected.handle, (await context.params).id, canonicalBody), { headers: NO_STORE }); }
    catch (error) { return canonicalDocumentFailure(error, "تعذّر إخفاء المستند."); }
  }

  const session = await requireSession();
  if (!session) return denied();
  const liveAccess = await resolveLiveStaffAccess(session);
  if (!liveAccess || liveAccess.patientScope === "none" || !liveAccess.effective["patients.documents.delete"]) {
    return NextResponse.json({ message: "إخفاء المستندات يتطلب صلاحية أرشفة أو حذف المستندات." }, { status: 403 });
  }
  const id = await idFrom(context);
  if (!id) return NextResponse.json({ message: "رقم المستند غير صالح." }, { status: 400 });

  let body: unknown;
  try {
    body = await readJsonBody(request, JSON_BODY_LIMIT_BYTES);
  } catch (error) {
    const bounded = bodyErrorResponse(error);
    if (bounded) return bounded;
    return NextResponse.json({ message: "طلب غير صالح." }, { status: 400 });
  }
  const note = typeof (body as Record<string, unknown>)?.note === "string"
    ? String((body as Record<string, unknown>).note)
    : "";

  try {
    const found = await getDocumentForDownload(id);
    if (!found) return NextResponse.json({ message: "المستند غير موجود." }, { status: 404 });

    if (liveAccess.patientScope !== "all" && !await canAccessPatient(session, found.document.patientId)) {
      return NextResponse.json({ message: "غير مصرّح لك بإخفاء مستندات هذا المريض." }, { status: 403, headers: NO_STORE });
    }

    for (const orthoBinding of await readStudioDocumentBindings(id)) {
      if (!orthoBinding.isOrthoBound) continue;
      if (orthoBinding.adjustmentLocked) {
        return NextResponse.json(
          { message: "لا يمكن حذف أو إخفاء صورة تابعة لشدّة معتمدة ومقفلة إلا بعد إعادة فتحها رسميًا." },
          { status: 409 },
        );
      }
      const orthoPerms = await resolveSessionOrthoPermissions(session, {
        patientId: String(found.document.patientId),
        caseNumber: orthoBinding.caseNumber ?? undefined,
        doctorName: orthoBinding.doctorName ?? undefined,
        branchId: orthoBinding.branchId ?? undefined,
        section: "media",
        tab: "media",
        field: "media",
        operation: "delete",
      });
      if (!orthoPerms.isOwner && !orthoPerms.permissions["ortho.data.delete"]) {
        await logOrthoPrivacyAudit({
          actorId: String(session.userId),
          actorName: session.username,
          actorRole: session.role,
          action: "DENIED_ACCESS",
          permissionKey: "ortho.data.delete",
          scopeType: "patient",
          scopeValue: String(found.document.patientId),
          details: `Blocked deleting ortho document #${id}`,
        });
        return NextResponse.json(
          { message: "حذف أو إخفاء سجلات وصور التقويم محصور بالمالك أو من يملك صلاحية الحذف المعتمدة." },
          { status: 403 },
        );
      }
    }

    const result = await removeDocument({ id, actor: session.username, note });
    if (!result.ok) return NextResponse.json({ message: result.message }, { status: 409 });
    void recordAudit({
      action: "document.remove",
      entity: "patient_documents",
      entityId: id,
      entityLabel: found.document.title ?? null,
      details: { السبب: note.trim().slice(0, 200) },
      actor: session.username,
      actorRole: session.role,
    });
    return NextResponse.json({ ok: true });
  } catch {
    return NextResponse.json({ message: "تعذّر إخفاء المستند." }, { status: 500 });
  }
}

"use client";

import { documentEditorCopyForm, isDocumentEditorCopy } from "@/lib/document-editor-copy";
import { newRequestKey } from "@/lib/request-key";
import { useCallback, useEffect, useRef, useState } from "react";
import { KIND_LABEL, formatBytes, type DocumentKind } from "@/lib/storage";
import type { Patient } from "@/lib/patient";
import {
  PHOTO_STAGE_LABEL, PHOTO_VIEW_LABEL, type PhotoStage, type PhotoView,
} from "@/lib/ortho-photos";
import { friendlyDateLong } from "@/lib/reminders";
import { clinicDateString } from "@/lib/schedule";
import { useSession } from "./SessionProvider";
import { isAdmin } from "@/lib/roles";
import { ConsentModal } from "./ConsentModal";
import { BeforeAfterSlider } from "./BeforeAfterSlider";
import { CLINIC_ZONE_FALLBACK } from "@/lib/clinicZone";
import { OwnerRecordActionMenu } from "@/components/owner/OwnerRecordActionMenu";
import type { MediaRecord } from "@/lib/orthocore/types";
import { PhotoEditorModal } from "./orthocore/PhotoEditorModal";

/**
 * الأشعة والمستندات.
 *
 * أن تُفتح صورة الأشعة **في ملف المريض** لا في مجلّدٍ على جهازٍ في غرفة الأشعة هو
 * الفرق بين سجلٍّ يُقرأ وسجلٍّ يُبحث عنه. والأشعة القديمة أثمن ما في الملف: المقارنة
 * بين اليوم وقبل سنة هي التشخيص نفسه في كثيرٍ من الحالات.
 */

interface PatientDocument {
  id: number;
  visitId: number | null;
  kind: DocumentKind;
  title: string;
  mimeType: string;
  sizeBytes: number;
  isImage: boolean;
  note: string | null;
  takenOn: string | null;
  uploadedBy: string;
  uploadedAt: string;
  removedAt: string | null;
  removedBy: string | null;
  removedNote: string | null;
  orthoCaseId: number | null;
  adjustmentId: number | null;
  photoStage: string | null;
  photoView: string | null;
}

const KINDS = Object.keys(KIND_LABEL) as DocumentKind[];

interface PatientDocumentsProps {
  patientId: number;
  patientName?: string;
  patientPhone?: string | null;
  /** (PAT-3) صورة المريض الحالية، وما يُستدعى بعد تغييرها — يمرّره ملف المريض. */
  photoDocumentId?: number | null;
  onPhotoChange?: (patient: Patient) => void;
}

export function PatientDocuments(props: PatientDocumentsProps) {
  // Patient navigation must discard selected files, previews and pending UI state.
  return <PatientDocumentsForPatient key={props.patientId} {...props} />;
}

function PatientDocumentsForPatient({
  patientId,
  patientName = "المريض",
  patientPhone,
  photoDocumentId = null,
  onPhotoChange,
}: PatientDocumentsProps) {
  const session = useSession();
  // Canonical sessions: the explicit hide grant (the server enforces it either way).
  const admin = session?.canonical ? session.isOwner === true || (session.capabilities ?? []).includes("patients.documents.delete") : isAdmin(session?.role);
  const canRead = session?.canonical ? session.isOwner || session.capabilities?.includes("clinical.xrays.view") : session?.role !== "reception";
  const canUpload = session?.canonical ? session.isOwner || session.capabilities?.includes("clinical.xrays.upload") : session?.role !== "doctor" || session.permissions?.canUploadXrays;
  const [uploaded, setUploaded] = useState(false);
  const today = clinicDateString(new Date(), CLINIC_ZONE_FALLBACK);

  const [documents, setDocuments] = useState<PatientDocument[]>([]);
  const [ready, setReady] = useState(true);
  const [storageMessage, setStorageMessage] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // (PAT-3) صورة المريض من مستنداته — تمييز المتشابهة أسماؤهم في الترويسة.
  const setAsPhoto = async (documentId: number) => {
    const response = await fetch(`/api/patients/${patientId}/photo`, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ documentId }),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) { setError(payload?.message ?? "تعذّر تعيين الصورة."); return; }
    setError(null);
    onPhotoChange?.(payload as Patient);
  };
  const [busy, setBusy] = useState(false);
  const [viewing, setViewing] = useState<PatientDocument | null>(null);
  const [editingDoc, setEditingDoc] = useState<PatientDocument | null>(null);

  const toEditorMediaRecord = (doc: PatientDocument): MediaRecord => ({
    id: `doc-${doc.id}`,
    title: doc.title,
    mediaKind: doc.kind === "xray" ? "radiograph" : "photo",
    stage: "T0",
    viewType: doc.photoView || "general",
    captureDate: doc.takenOn || today,
    uploadDate: doc.uploadedAt.slice(0, 10) || today,
    source: doc.uploadedBy,
    notes: doc.note || "",
    originalUrl: `/api/documents/${doc.id}`,
    mimeType: doc.mimeType,
    calibration: { isCalibrated: false, pixelsPerMm: null, source: "none", unit: "mm" },
    editorState: {
      rotationDeg: 0,
      tiltDeg: 0,
      brightness: 100,
      contrast: 100,
      anonymizeBar: { enabled: false, yPct: 24, hPct: 10 },
      annotations: [],
    },
    documentId: doc.id,
  });

  const [showConsentModal, setShowConsentModal] = useState(false);
  const [showSliderModal, setShowSliderModal] = useState(false);
  const [sliderBeforeUrl, setSliderBeforeUrl] = useState<string>("");
  const [sliderAfterUrl, setSliderAfterUrl] = useState<string>("");
  const [sliderTitle, setSliderTitle] = useState<string>("مقارنة تطور العلاج");

  const [kind, setKind] = useState<DocumentKind>("xray");
  const [title, setTitle] = useState("");
  const [takenOn, setTakenOn] = useState(today);
  const [picked, setPicked] = useState<File | null>(null);
  const uploadKey = useRef(newRequestKey());
  const fileInput = useRef<HTMLInputElement>(null);
  const cameraInput = useRef<HTMLInputElement>(null);
  const [photoStage, setPhotoStage] = useState<PhotoStage>("progress");
  const [photoView, setPhotoView] = useState<PhotoView | "">("");

  const load = useCallback(async () => {
    if (!canRead) { setDocuments([]); setLoading(false); return; }
    setLoading(true);
    try {
      const response = await fetch(`/api/patients/${patientId}/documents`, { cache: "no-store" });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload?.message ?? "تعذّر التحميل.");
      setDocuments(payload.documents as PatientDocument[]);
      setReady(Boolean(payload.storageReady));
      setStorageMessage(payload.storageMessage ?? null);
      setError(null);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "تعذّر التحميل.");
    } finally {
      setLoading(false);
    }
  }, [patientId, canRead]);

  useEffect(() => { void load(); }, [load]);

  const upload = async (event: React.FormEvent) => {
    event.preventDefault();
    // The displayed selection owns the bytes; never prefer a stale alternate picker.
    const file = picked;
    if (!file || busy) return;
    setBusy(true);
    setUploaded(false);
    setError(null);
    try {
      const form = new FormData();
      form.set("file", file);
      if (session?.canonical) form.set("requestKey", uploadKey.current);
      form.set("kind", kind);
      form.set("title", title.trim() || file.name);
      form.set("takenOn", takenOn);
      if (kind === "photo") {
        form.set("photoStage", photoStage);
        if (photoView) form.set("photoView", photoView);
      }
      const response = await fetch(`/api/patients/${patientId}/documents`, { method: "POST", body: form });
      const payload = await response.json().catch(() => null);
      if (!response.ok) { setError(payload?.message ?? "تعذّر الرفع."); return; }
      setUploaded(true);
      uploadKey.current = newRequestKey();
      setTitle("");
      setPicked(null);
      setPhotoView("");
      if (fileInput.current) fileInput.current.value = "";
      if (cameraInput.current) cameraInput.current.value = "";
      await load();
    } catch {
      setError("تعذّر الاتصال بالخادم.");
    } finally {
      setBusy(false);
    }
  };

  const hide = async (document: PatientDocument) => {
    const note = window.prompt(`سبب إخفاء «${document.title}»؟`);
    if (!note?.trim()) return;
    setBusy(true);
    try {
      const response = await fetch(`/api/documents/${document.id}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ note }),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok) { setError(payload?.message ?? "تعذّر الإخفاء."); return; }
      await load();
    } finally {
      setBusy(false);
    }
  };

  const imageDocs = documents.filter((d) => d.isImage && !d.removedAt);
  const originalImageDocs = imageDocs.filter((d) => !isDocumentEditorCopy(d.photoView));

  const openComparisonSlider = (beforeDoc?: PatientDocument, afterDoc?: PatientDocument) => {
    if (beforeDoc && afterDoc) {
      setSliderBeforeUrl(`/api/documents/${beforeDoc.id}`);
      setSliderAfterUrl(`/api/documents/${afterDoc.id}`);
      setSliderTitle(`مقارنة: ${beforeDoc.title} ⟷ ${afterDoc.title}`);
      setShowSliderModal(true);
      return;
    }

    const originals = originalImageDocs;
    if (originals.length < 2) return;
    const initial = originals.find((d) => d.photoStage === "initial") || originals[originals.length - 1];
    const after = originals.find((d) => d.photoStage === "debond" || d.photoStage === "retention" || d.photoStage === "progress") || originals[0];

    if (initial && after && initial.id !== after.id) {
      setSliderBeforeUrl(`/api/documents/${initial.id}`);
      setSliderAfterUrl(`/api/documents/${after.id}`);
      setSliderTitle("مقارنة مراحل العلاج (قبل وبعد)");
    } else {
      setSliderBeforeUrl(`/api/documents/${originals[originals.length - 1].id}`);
      setSliderAfterUrl(`/api/documents/${originals[0].id}`);
      setSliderTitle("مقارنة الصور السريرية");
    }
    setShowSliderModal(true);
  };

  return (
    <div>
      {error ? (
        <p role="alert" className="mb-3 rounded-xl border border-red-200 bg-red-50 px-4 py-2 text-sm text-red-700">{error}</p>
      ) : null}

      {/*
        * تخزينٌ غير مهيَّأ يُقال قبل أن يختار أحدٌ ملفًّا — لا بعد أن يرفعه فيفشل.
        * وبلا هذا كان الرفع سينجح ظاهريًّا ثم تختفي الأشعة عند أول إعادة نشر.
        */}
      {!ready && storageMessage ? (
        <div className="mb-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3">
          {storageMessage.split("\n").map((line, index) => (
            <p key={index}
              className={index === 0
                ? "mb-1 text-sm font-bold text-amber-900"
                : "text-[11px] leading-6 text-amber-800"}>
              {line}
            </p>
          ))}
        </div>
      ) : null}

      {/* شريط الأدوات السريرية: الإقرارات الطبية ومقارنة الابتسامة */}
      {canRead && <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-slate-200 bg-gradient-to-r from-slate-50 to-navy-50/40 p-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setShowConsentModal(true)}
            className="flex items-center gap-1.5 rounded-xl bg-navy-900 px-3.5 py-1.5 text-xs font-bold text-white shadow-xs hover:bg-navy-800 active:scale-95 transition-all"
          >
            <span>✍️</span>
            <span>إقرار طبي رقمي جديد</span>
          </button>

          {originalImageDocs.length >= 2 && (
            <button
              type="button"
              onClick={() => openComparisonSlider()}
              className="flex items-center gap-1.5 rounded-xl border border-amber-300 bg-amber-50 px-3.5 py-1.5 text-xs font-bold text-amber-900 hover:bg-amber-100 active:scale-95 transition-all"
            >
              <span>✨</span>
              <span>مقارنة قبل / بعد ({originalImageDocs.length} صور)</span>
            </button>
          )}
        </div>

        <div className="text-[11px] font-semibold text-slate-500">
          إجمالي المستندات: <span className="font-mono font-bold text-navy-900">{documents.length}</span>
        </div>
      </div>}

      {canUpload && <form onSubmit={upload} className="mb-3 rounded-2xl border border-slate-200 bg-white p-3">
        <div className="mb-2 flex flex-wrap items-end gap-2">
          <label className="min-w-[7rem]">
            <span className="mb-1 block text-[10px] font-bold text-slate-500">النوع</span>
            <select value={kind} onChange={(event) => setKind(event.target.value as DocumentKind)}
              aria-label="نوع المستند"
              className="w-full rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs">
              {KINDS.map((value) => (
                <option key={value} value={value}>{KIND_LABEL[value]}</option>
              ))}
            </select>
          </label>
          <label className="min-w-[10rem] flex-1">
            <span className="mb-1 block text-[10px] font-bold text-slate-500">الوصف</span>
            <input value={title} onChange={(event) => setTitle(event.target.value)}
              aria-label="وصف المستند" placeholder="بانورامي قبل العلاج"
              className="w-full rounded-lg border border-slate-200 px-2 py-1.5 text-xs" />
          </label>
          <label className="w-36">
            <span className="mb-1 block text-[10px] font-bold text-slate-500">تاريخ التصوير</span>
            <input type="date" value={takenOn} onChange={(event) => setTakenOn(event.target.value)}
              aria-label="تاريخ التصوير"
              className="w-full rounded-lg border border-slate-200 px-2 py-1.5 text-xs" />
          </label>
        </div>
        {/*
          * زرّ اختيار الملف مكتوبٌ بالعربية.
          *
          * حقل `file` الأصلي يرسم زرًّا بلغة المتصفّح — «Choose File» و«No file
          * chosen» — فيبقى سطران إنجليزيّان وسط شاشةٍ عربية كاملة. وهو أوّل ما
          * تراه عين الاستقبال في هذه الشاشة. فيُخفى الحقل ويبقى عاملًا، ويُرسم
          * فوقه زرٌّ عربي يقول اسم الملف المختار.
          */}
        {kind === "photo" ? (
          <div className="mb-2 grid grid-cols-2 gap-2">
            <label>
              <span className="mb-1 block text-[10px] font-bold text-slate-500">دور الصورة</span>
              <select value={photoStage} onChange={(event) => setPhotoStage(event.target.value as PhotoStage)}
                aria-label="دور الصورة"
                className="w-full rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs">
                {(Object.keys(PHOTO_STAGE_LABEL) as PhotoStage[]).map((value) => (
                  <option key={value} value={value}>{PHOTO_STAGE_LABEL[value]}</option>
                ))}
              </select>
            </label>
            <label>
              <span className="mb-1 block text-[10px] font-bold text-slate-500">وجه الصورة</span>
              <select value={photoView} onChange={(event) => setPhotoView(event.target.value as PhotoView | "")}
                aria-label="وجه الصورة"
                className="w-full rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs">
                <option value="">— بلا وجه محدد —</option>
                {(Object.keys(PHOTO_VIEW_LABEL) as PhotoView[]).map((value) => (
                  <option key={value} value={value}>{PHOTO_VIEW_LABEL[value]}</option>
                ))}
              </select>
            </label>
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-2">
          <input ref={fileInput} type="file" id="document-file" aria-label="ملف الأشعة"
            accept="image/jpeg,image/png,image/webp,application/pdf"
            disabled={busy}
            onChange={(event) => {
              setPicked(event.target.files?.[0] ?? null);
              if (cameraInput.current) cameraInput.current.value = "";
            }}
            className="sr-only" />
          <label htmlFor="document-file"
            className="cursor-pointer rounded-lg border border-slate-300 bg-slate-50 px-3 py-1.5 text-xs font-bold text-navy-800">
            اختر ملفًّا
          </label>
          {/* كاميرا الجوال من داخل الملف: العنصر المخفي بـ`capture` يفتح الكاميرا
              مباشرة، والصورة تدخل مسار الرفع نفسه — لا مجلّد جوالٍ يضيع. */}
          <input ref={cameraInput} type="file" id="document-camera" aria-label="كاميرا التصوير"
            accept="image/*" capture="environment" disabled={busy}
            onChange={(event) => {
              const cameraFile = event.target.files?.[0];
              setPicked(cameraFile ?? null);
              if (fileInput.current) fileInput.current.value = "";
              if (cameraFile) setKind("photo");
            }}
            className="sr-only" />
          <button type="button" disabled={busy} onClick={() => cameraInput.current?.click()}
            className="rounded-lg bg-navy-800 px-3 py-1.5 text-xs font-extrabold text-white">
            📷 التقاط صورة الآن
          </button>
          <span className="min-w-0 flex-1 truncate text-[11px] text-slate-500">
            {picked?.name ?? "لم يُختَر ملف بعد — صورة أو PDF"}
          </span>
          <button type="submit" disabled={busy || !ready || !picked}
            className="rounded-lg bg-navy-800 px-4 py-1.5 text-xs font-extrabold text-white disabled:opacity-40">
            {busy ? "جارٍ الرفع…" : "ارفع"}
          </button>
        </div>
      </form>}
      {uploaded && !canRead && <p role="status">حُفظ المستند في ملف المريض.</p>}
      {canRead && <>

      {loading && documents.length === 0 ? (
        <p className="rounded-2xl border border-slate-200 bg-white p-6 text-center text-sm text-slate-400">جارٍ التحميل…</p>
      ) : documents.length === 0 ? (
        <p className="rounded-2xl border border-slate-200 bg-white p-6 text-center text-sm text-slate-400">
          لا أشعة ولا مستندات في هذا الملف.
        </p>
      ) : (
        <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {documents.map((document) => (
            <li key={document.id}
              className={`overflow-hidden rounded-2xl border bg-white ${
                document.removedAt ? "border-slate-200 opacity-60" : "border-slate-200"
              }`}>
              <button type="button" onClick={() => setViewing(document)}
                className="block w-full text-right">
                {document.isImage ? (
                  <img src={`/api/documents/${document.id}`} alt={document.title}
                    loading="lazy"
                    className="h-36 w-full bg-slate-900 object-contain" />
                ) : (
                  <div className="flex h-36 w-full items-center justify-center bg-slate-100 text-3xl">📄</div>
                )}
                <div className="p-2.5">
                  <p className="truncate text-sm font-bold">{document.title}</p>
                  <p className="mt-0.5 text-[11px] text-slate-500">
                    {KIND_LABEL[document.kind]} · {formatBytes(document.sizeBytes)}
                    {document.takenOn ? ` · ${friendlyDateLong(document.takenOn)}` : ""}
                  </p>
                </div>
              </button>
              <div className="flex flex-wrap items-center gap-2 border-t border-slate-100 px-2.5 py-1.5">
                <a href={`/api/documents/${document.id}?download=1`}
                  className="text-[11px] font-bold text-navy-800 underline decoration-slate-300 underline-offset-4">
                  نزّل
                </a>
                {onPhotoChange && document.isImage && !document.removedAt ? (
                  photoDocumentId === document.id ? (
                    <span className="text-[11px] font-bold text-emerald-700">✓ صورة المريض</span>
                  ) : (
                    <button type="button" onClick={() => void setAsPhoto(document.id)}
                      className="text-[11px] font-bold text-violet-700 hover:text-violet-900">
                      👤 اجعلها صورة المريض
                    </button>
                  )
                ) : null}
                {document.kind === "consent" && (
                  <a
                    href={`/print/consent/${patientId}?docId=${document.id}`}
                    target="_blank"
                    rel="noreferrer"
                    className="text-[11px] font-bold text-sky-700 hover:text-sky-900 flex items-center gap-1"
                  >
                    <span>🖨️</span>
                    <span>طباعة الإقرار (A4)</span>
                  </a>
                )}
                {document.isImage && canUpload && !document.removedAt && (
                  <button
                    type="button"
                    onClick={() => setEditingDoc(document)}
                    className="text-[11px] font-bold text-teal-700 hover:text-teal-900"
                  >
                    ✏️ تحرير
                  </button>
                )}
                {document.isImage && imageDocs.length >= 2 && (
                  <button
                    type="button"
                    onClick={() => {
                      const other = imageDocs.find((d) => d.id !== document.id) || document;
                      openComparisonSlider(other, document);
                    }}
                    className="text-[11px] font-bold text-amber-700 hover:text-amber-900 flex items-center gap-0.5"
                  >
                    <span>✨</span>
                    <span>مقارنة</span>
                  </button>
                )}
                {document.removedAt ? (
                  <span className="text-[11px] text-slate-500">
                    مخفيّ — {document.removedBy}
                    {document.removedNote ? `: ${document.removedNote}` : ""}
                  </span>
                ) : admin ? (
                  <button type="button" onClick={() => void hide(document)} disabled={busy}
                    className="mr-auto text-[11px] font-bold text-slate-400 hover:text-red-600 disabled:opacity-40">
                    أخفِ
                  </button>
                ) : null}
                {!document.removedAt && (
                  <OwnerRecordActionMenu
                    entityKind="patient_document"
                    entityId={document.id}
                    entityLabel={document.title}
                    alternativeButtonLabel="أرشفة / إخفاء المرفق"
                    onTriggerAlternative={() => void hide(document)}
                  />
                )}
              </div>
            </li>
          ))}
        </ul>
      )}

      {viewing ? (
        <div role="dialog" aria-label={viewing.title}
          onClick={() => setViewing(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4">
          <div className="max-h-full w-full max-w-4xl overflow-auto rounded-2xl bg-white p-3"
            onClick={(event) => event.stopPropagation()}>
            <div className="mb-2 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="truncate text-sm font-extrabold">{viewing.title}</p>
                <p className="text-[11px] text-slate-500">
                  {KIND_LABEL[viewing.kind]} · رفعه {viewing.uploadedBy}
                  {viewing.takenOn ? ` · صُوّر ${friendlyDateLong(viewing.takenOn)}` : ""}
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {viewing.isImage && canUpload && !viewing.removedAt && (
                  <button
                    type="button"
                    onClick={() => {
                      const doc = viewing;
                      setViewing(null);
                      setEditingDoc(doc);
                    }}
                    className="rounded-lg border border-teal-600 bg-teal-50 px-3 py-1.5 text-xs font-bold text-teal-800 hover:bg-teal-100"
                  >
                    ✏️ تحرير الصورة
                  </button>
                )}
                <button type="button" onClick={() => setViewing(null)}
                  className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-bold text-slate-600">
                  إغلاق
                </button>
              </div>
            </div>
            {viewing.isImage ? (
              <img src={`/api/documents/${viewing.id}`} alt={viewing.title}
                className="max-h-[70vh] w-full bg-slate-900 object-contain" />
            ) : (
              <iframe src={`/api/documents/${viewing.id}`} title={viewing.title}
                className="h-[70vh] w-full rounded-lg border border-slate-200" />
            )}
          </div>
        </div>
      ) : null}

      <ConsentModal
        isOpen={showConsentModal}
        onClose={() => setShowConsentModal(false)}
        patientId={patientId}
        patientName={patientName}
        onSigned={() => void load()}
      />

      {sliderBeforeUrl && sliderAfterUrl && (
        <BeforeAfterSlider
          isOpen={showSliderModal}
          onClose={() => setShowSliderModal(false)}
          patientName={patientName}
          patientPhone={patientPhone}
          beforeImageUrl={sliderBeforeUrl}
          afterImageUrl={sliderAfterUrl}
          procedureName={sliderTitle}
        />
      )}

      <PhotoEditorModal
        open={Boolean(editingDoc)}
        media={editingDoc ? toEditorMediaRecord(editingDoc) : null}
        allMedia={[]}
        lang="ar"
        allowCollage={false}
        onClose={() => setEditingDoc(null)}
        onSaveDerived={() => {}}
        onCustomSave={async ({ blob, mimeType, filename, eyeAreaMasked }) => {
          if (!editingDoc) return;
          const file = new File([blob], filename, { type: mimeType });
          const form = documentEditorCopyForm(file, editingDoc, eyeAreaMasked, today,
            session?.canonical ? newRequestKey() : undefined);
          const response = await fetch(`/api/patients/${patientId}/documents`, { method: "POST", body: form });
          const payload = await response.json().catch(() => null);
          if (!response.ok) {
            throw new Error(payload?.message ?? "تعذر حفظ النسخة المعدلة.");
          }
          await load();
        }}
      />
      </>}
    </div>
  );
}

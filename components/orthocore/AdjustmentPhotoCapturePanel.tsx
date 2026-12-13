"use client";

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { clinicTodayYmd } from "@/lib/clinicZone";
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  Loader2,
  Pencil,
  RefreshCw,
  RotateCcw,
  Smartphone,
  Trash2,
  Upload,
  Video,
  VideoOff,
  WifiOff,
} from 'lucide-react';
import type { CapturePhase, Language, MediaRecord } from "@/lib/orthocore/types";
import { api } from "@/lib/orthocore/clientApi";
import { tr } from "@/lib/orthocore/translations";

export type { CapturePhase };

export const ADJUSTMENT_PHOTO_VIEWS = [
  { id: 'intraoral_frontal', ar: 'داخل الفم — أمامي', en: 'Intraoral Frontal' },
  { id: 'intraoral_right', ar: 'داخل الفم — جانبي يمين', en: 'Intraoral Right Buccal' },
  { id: 'intraoral_left', ar: 'داخل الفم — جانبي يسار', en: 'Intraoral Left Buccal' },
  { id: 'intraoral_upper', ar: 'داخل الفم — إطباقي علوي', en: 'Intraoral Upper Occlusal' },
  { id: 'intraoral_lower', ar: 'داخل الفم — إطباقي سفلي', en: 'Intraoral Lower Occlusal' },
  { id: 'extraoral_frontal', ar: 'خارج الفم — أمامي', en: 'Extraoral Frontal' },
  { id: 'extraoral_smile', ar: 'خارج الفم — ابتسامة', en: 'Extraoral Smile' },
  { id: 'extraoral_profile', ar: 'خارج الفم — جانبي (بروفايل)', en: 'Extraoral Profile' },
  { id: 'overjet_view', ar: 'لقطة البروز الأمامي (Overjet)', en: 'Overjet Close-up' },
  { id: 'breakage_detail', ar: 'تفصيل حاصرة/سلك/جهاز', en: 'Bracket / Wire / Appliance Detail' },
] as const;

export const CAPTURE_PHASES: Array<{ id: CapturePhase; ar: string; en: string }> = [
  { id: 'before_procedure', ar: 'قبل الإجراء', en: 'Before Procedure' },
  { id: 'during_procedure', ar: 'أثناء الإجراء', en: 'During Procedure' },
  { id: 'after_procedure', ar: 'بعد الإجراء', en: 'After Procedure' },
  { id: 'general', ar: 'توثيق عام', en: 'General' },
];

export interface StagedAdjustmentPhoto {
  localId: string;
  clientUploadKey: string;
  file: File;
  previewUrl: string;
  capturePhase: CapturePhase;
  viewType: string;
  notes: string;
  capturedAt: string;
  status: 'uploading' | 'uploaded' | 'failed';
  errorMsg?: string;
  adjustmentId?: number;
  adjustmentPhotoId?: number;
  documentId?: number;
  visitId?: number | null;
  mediaRecord?: MediaRecord;
}

interface AdjustmentPhotoCapturePanelProps {
  patientId: string;
  stage: MediaRecord['stage'];
  lang: Language;
  actorName: string;
  actorUserId?: string;
  performingDoctor?: string;
  draftAdjustmentId?: number | null;
  ensureDraftAdjustment: () => Promise<{
    adjustmentId: number;
    visitId: number | null;
    performingDoctor: string;
  }>;
  canCapture: boolean;
  canUpload: boolean;
  canEditPhoto: boolean;
  stagedPhotos: StagedAdjustmentPhoto[];
  onChangeStaged: React.Dispatch<React.SetStateAction<StagedAdjustmentPhoto[]>>;
  onOpenEditor?: (media: MediaRecord) => void;
}

export const AdjustmentPhotoCapturePanel: React.FC<AdjustmentPhotoCapturePanelProps> = ({
  patientId,
  stage,
  lang,
  actorName,
  actorUserId,
  performingDoctor,
  draftAdjustmentId,
  ensureDraftAdjustment,
  canCapture,
  canUpload,
  canEditPhoto,
  stagedPhotos,
  onChangeStaged,
  onOpenEditor,
}) => {
  const [defaultPhase, setDefaultPhase] = useState<CapturePhase>('after_procedure');
  const [defaultView, setDefaultView] = useState<string>('intraoral_frontal');
  const [cameraOpen, setCameraOpen] = useState(false);
  const [cameraError, setCameraError] = useState('');
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>('');
  const [isOffline, setIsOffline] = useState(false);
  const [pendingPreview, setPendingPreview] = useState<{
    blob: Blob;
    url: string;
    capturedAt: string;
  } | null>(null);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stagedRef = useRef<StagedAdjustmentPhoto[]>(stagedPhotos);
  stagedRef.current = stagedPhotos;

  const stopCamera = () => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
    setCameraOpen(false);
  };

  useEffect(() => {
    return () => {
      streamRef.current?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  // Warn before closing tab if uploads are still in progress or failed awaiting retry
  const hasUnsyncedUploads = stagedPhotos.some((p) => p.status === 'uploading' || p.status === 'failed');
  useEffect(() => {
    if (!hasUnsyncedUploads) return;
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [hasUnsyncedUploads]);

  const refreshVideoDevices = useCallback(async () => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      const list = await navigator.mediaDevices.enumerateDevices();
      setDevices(list.filter((d) => d.kind === 'videoinput'));
    } catch {
      // Ignore enumeration errors
    }
  }, []);

  // Detect USB intraoral camera hot-plug/unplug on desktop workstations
  useEffect(() => {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.addEventListener) return;
    const handler = () => {
      void refreshVideoDevices();
    };
    navigator.mediaDevices.addEventListener('devicechange', handler);
    return () => navigator.mediaDevices.removeEventListener('devicechange', handler);
  }, [refreshVideoDevices]);

  const startCamera = async (deviceId?: string) => {
    setCameraError('');
    if (!navigator.mediaDevices?.getUserMedia) {
      setCameraError(
        tr(
          lang,
          'الكاميرا المباشرة غير مدعومة في هذا المتصفح أو السياق — يمكنك التصوير عبر كاميرا الهاتف أو رفع الصور مباشرة.',
          'Live browser camera is unavailable in this environment — use mobile capture or upload photos below.',
        ),
      );
      return;
    }

    try {
      streamRef.current?.getTracks().forEach((t) => t.stop());
      const primaryConstraints: MediaStreamConstraints = {
        video: deviceId
          ? { deviceId: { exact: deviceId }, width: { ideal: 1920 }, height: { ideal: 1080 } }
          : { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
        audio: false,
      };
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia(primaryConstraints);
      } catch {
        // Fallback for USB intraoral / UVC desktop cameras that reject resolution or facingMode constraints
        stream = await navigator.mediaDevices.getUserMedia({
          video: deviceId ? { deviceId: { exact: deviceId } } : true,
          audio: false,
        });
      }

      streamRef.current = stream;
      setCameraOpen(true);

      if (navigator.mediaDevices.enumerateDevices) {
        const list = await navigator.mediaDevices.enumerateDevices();
        const videoInputs = list.filter((d) => d.kind === 'videoinput');
        setDevices(videoInputs);
        const activeTrack = stream.getVideoTracks()[0];
        const activeId = activeTrack?.getSettings()?.deviceId || deviceId || videoInputs[0]?.deviceId || '';
        setSelectedDeviceId(activeId);
      }

      window.setTimeout(() => {
        if (videoRef.current && streamRef.current) {
          videoRef.current.srcObject = streamRef.current;
          void videoRef.current.play().catch(() => {});
        }
      }, 60);
    } catch (err) {
      setCameraError(
        err instanceof Error
          ? err.message
          : tr(
              lang,
              'تعذر تشغيل الكاميرا — يرجى التحقق من إذن الكاميرا أو توصيل كاميرا USB.',
              'Could not start camera. Check browser permissions or USB camera connection.',
            ),
      );
    }
  };

  const captureFrameForPreview = () => {
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas || !video.videoWidth) return;
    const exactCaptureIso = new Date().toISOString();
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    canvas.toBlob(
      (blob) => {
        if (!blob) return;
        const url = URL.createObjectURL(blob);
        setPendingPreview({ blob, url, capturedAt: exactCaptureIso });
      },
      'image/jpeg',
      0.92,
    );
  };

  const uploadSingleStaged = useCallback(
    async (item: StagedAdjustmentPhoto) => {
      onChangeStaged((prev) =>
        prev.map((p) => (p.localId === item.localId ? { ...p, status: 'uploading', errorMsg: undefined } : p)),
      );
      try {
        // Step 1: Mint or fetch stable idempotent draft adjustment ID on server BEFORE uploading photo!
        const draft = await ensureDraftAdjustment();
        const photoStage = stage === 'T2' ? 'debond' : stage === 'T3' ? 'retention' : 'progress';
        const viewObj = ADJUSTMENT_PHOTO_VIEWS.find((v) => v.id === item.viewType);
        const phaseObj = CAPTURE_PHASES.find((ph) => ph.id === item.capturePhase);
        const autoCaption =
          item.notes.trim() ||
          `${viewObj ? (lang === 'ar' ? viewObj.ar : viewObj.en) : item.viewType} — ${
            phaseObj ? (lang === 'ar' ? phaseObj.ar : phaseObj.en) : ''
          }`.trim();

        // Step 2: Upload via dedicated /api/ortho/adjustments/[id]/photos transactional route
        const uploaded = await api.uploadAdjustmentPhoto(draft.adjustmentId, item.file, {
          clientUploadKey: item.clientUploadKey,
          photoView: item.viewType,
          photoStage,
          capturePhase: item.capturePhase,
          caption: autoCaption,
          takenAt: item.capturedAt,
          performingDoctor: performingDoctor || draft.performingDoctor || actorName,
        });

        const mediaRec: MediaRecord = {
          id: `doc-${uploaded.documentId}`,
          title: autoCaption,
          mediaKind: 'photo',
          stage,
          viewType: item.viewType,
          captureDate: (uploaded.takenAt || item.capturedAt).slice(0, 10),
          uploadDate: clinicTodayYmd(),
          source: `chairside_adjustment (${actorName})`,
          notes: item.notes,
          originalUrl: uploaded.url,
          mimeType: uploaded.mimeType || item.file.type || 'image/jpeg',
          calibration: { isCalibrated: false, pixelsPerMm: null, source: 'uncalibrated', unit: 'mm' },
          editorState: {
            rotationDeg: 0,
            tiltDeg: 0,
            brightness: 100,
            contrast: 100,
            anonymizeBar: { enabled: false, yPct: 24, hPct: 10 },
            annotations: [],
          },
          sessionId: `adj-${uploaded.adjustmentId}`,
          visitId: uploaded.visitId ?? draft.visitId ?? null,
          capturePhase: item.capturePhase,
          capturedAt: uploaded.takenAt || item.capturedAt,
          capturedByUserId: actorUserId,
          capturedByName: actorName,
          clientUploadKey: item.clientUploadKey,
        };

        onChangeStaged((prev) =>
          prev.map((p) =>
            p.localId === item.localId
              ? {
                  ...p,
                  status: 'uploaded',
                  adjustmentId: uploaded.adjustmentId,
                  adjustmentPhotoId: uploaded.id,
                  documentId: uploaded.documentId,
                  visitId: uploaded.visitId ?? draft.visitId ?? null,
                  mediaRecord: mediaRec,
                }
              : p,
          ),
        );
      } catch (err) {
        onChangeStaged((prev) =>
          prev.map((p) =>
            p.localId === item.localId
              ? {
                  ...p,
                  status: 'failed',
                  errorMsg: err instanceof Error ? err.message : tr(lang, 'فشل الرفع', 'Upload failed'),
                }
              : p,
          ),
        );
      }
    },
    [actorName, actorUserId, ensureDraftAdjustment, lang, onChangeStaged, performingDoctor, stage],
  );

  // Offline / reconnect listener: automatically retry failed uploads idempotently upon network recovery
  useEffect(() => {
    if (typeof window === 'undefined') return;
    setIsOffline(!navigator.onLine);
    const onOffline = () => setIsOffline(true);
    const onOnline = () => {
      setIsOffline(false);
      const failed = stagedRef.current.filter((p) => p.status === 'failed');
      for (const item of failed) {
        void uploadSingleStaged(item);
      }
    };
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);
    return () => {
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
    };
  }, [uploadSingleStaged]);

  const enqueueFiles = (files: File[], explicitCapturedAt?: string) => {
    const newItems: StagedAdjustmentPhoto[] = files.map((file) => {
      const uid = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const capturedAt =
        explicitCapturedAt ||
        (file.lastModified && Number.isFinite(file.lastModified)
          ? new Date(file.lastModified).toISOString()
          : new Date().toISOString());
      return {
        localId: `staged-${uid}`,
        clientUploadKey: `adj-${patientId}-${uid}`,
        file,
        previewUrl: URL.createObjectURL(file),
        capturePhase: defaultPhase,
        viewType: defaultView,
        notes: '',
        capturedAt,
        status: 'uploading',
      };
    });
    onChangeStaged((prev) => [...prev, ...newItems]);
    for (const item of newItems) {
      void uploadSingleStaged(item);
    }
  };

  const confirmCapturedPreview = () => {
    if (!pendingPreview) return;
    const capturedIso = pendingPreview.capturedAt;
    const file = new File([pendingPreview.blob], `chairside_${defaultView}_${Date.now()}.jpg`, {
      type: 'image/jpeg',
      lastModified: Date.parse(capturedIso) || Date.now(),
    });
    URL.revokeObjectURL(pendingPreview.url);
    setPendingPreview(null);
    enqueueFiles([file], capturedIso);
  };

  const retakePreview = () => {
    if (pendingPreview) {
      URL.revokeObjectURL(pendingPreview.url);
      setPendingPreview(null);
    }
  };

  const syncUploadedMeta = (
    item: StagedAdjustmentPhoto,
    patch: { capturePhase?: CapturePhase; photoView?: string; caption?: string },
  ) => {
    if (item.status !== 'uploaded' || !item.adjustmentId) return;
    void api
      .updateAdjustmentPhotoMeta(item.adjustmentId, {
        photoId: item.adjustmentPhotoId,
        documentId: item.documentId,
        ...patch,
      })
      .catch(() => {});
  };

  if (!canCapture && !canUpload) return null;

  return (
    <div className="p-4 rounded-xl bg-slate-50 border border-navy-200 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Camera className="w-4 h-4 text-brand-orange" />
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h4 className="text-xs font-bold text-navy-900">
                {tr(
                  lang,
                  'تصوير وتوثيق الشدّة المباشر (قبل / أثناء / بعد الإجراء)',
                  'Chairside Adjustment Photography (Before / During / After)',
                )}
              </h4>
              {draftAdjustmentId && (
                <span className="px-2 py-0.5 rounded bg-emerald-100 text-emerald-900 font-mono text-[10px] font-bold">
                  {tr(lang, `مسودة شدّة #${draftAdjustmentId}`, `Draft Adj #${draftAdjustmentId}`)}
                </span>
              )}
            </div>
            <p className="text-[11px] text-navy-500">
              {tr(
                lang,
                'تُربط الصور بمسار الشدّة المخصص بمرجع تخزين واحد وتظهر في ألبوم الشدّة والأرشيف العام دون تكرار.',
                'Photos are linked directly to ortho_adjustment_photos with a single storage reference and appear in both the session album and Media Archive.',
              )}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {canCapture && (
            <>
              <button
                type="button"
                onClick={() => (cameraOpen ? stopCamera() : void startCamera(selectedDeviceId || undefined))}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border transition-colors ${
                  cameraOpen
                    ? 'bg-red-600 border-red-700 text-white'
                    : 'bg-navy-900 hover:bg-navy-800 border-navy-900 text-white'
                }`}
              >
                {cameraOpen ? <VideoOff className="w-3.5 h-3.5" /> : <Video className="w-3.5 h-3.5 text-brand-orange" />}
                <span>
                  {cameraOpen
                    ? tr(lang, 'إغلاق الكاميرا', 'Close Camera')
                    : tr(lang, 'فتح الكاميرا المباشرة / USB', 'Open Live / USB Camera')}
                </span>
              </button>

              {/* Native mobile rear-camera capture shortcut for phones & tablets */}
              <label className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg bg-white hover:bg-navy-50 text-navy-800 border border-navy-200 cursor-pointer sm:hidden">
                <Smartphone className="w-3.5 h-3.5 text-brand-orange" />
                <span>{tr(lang, 'كاميرا الجوال', 'Phone Camera')}</span>
                <input
                  type="file"
                  accept="image/*"
                  capture="environment"
                  className="hidden"
                  onChange={(e) => {
                    const files = Array.from(e.target.files || []);
                    if (files.length > 0) enqueueFiles(files, new Date().toISOString());
                    e.target.value = '';
                  }}
                />
              </label>
            </>
          )}

          {canUpload && (
            <label className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg bg-white hover:bg-navy-50 text-navy-800 border border-navy-200 cursor-pointer">
              <Upload className="w-3.5 h-3.5 text-brand-orange" />
              <span>{tr(lang, 'رفع صورة / عدة صور', 'Upload Photo(s)')}</span>
              <input
                type="file"
                accept="image/jpeg,image/png,image/webp"
                multiple
                className="hidden"
                onChange={(e) => {
                  const files = Array.from(e.target.files || []);
                  if (files.length > 0) enqueueFiles(files);
                  e.target.value = '';
                }}
              />
            </label>
          )}
        </div>
      </div>

      {isOffline && (
        <div className="p-2.5 bg-amber-50 border border-amber-300 rounded-lg text-xs text-amber-950 flex items-center gap-2">
          <WifiOff className="w-4 h-4 shrink-0 text-amber-700" />
          <span>
            {tr(
              lang,
              'انقطع الاتصال بالشبكة — تبقى الصور في قائمة الانتظار وسيُعاد رفعها تلقائيًا فور عودة الاتصال دون تكرار.',
              'Network offline — queued photos are retained and will auto-retry idempotently once reconnected.',
            )}
          </span>
        </div>
      )}

      {/* Default Phase & Clinical View Selectors */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
        <div>
          <label className="block text-[11px] font-semibold text-navy-600 mb-1">
            {tr(lang, 'مرحلة التصوير الافتراضية للقطات القادمة', 'Default Capture Phase')}
          </label>
          <div className="grid grid-cols-4 gap-1">
            {CAPTURE_PHASES.map((ph) => (
              <button
                key={ph.id}
                type="button"
                onClick={() => setDefaultPhase(ph.id)}
                className={`px-2 py-1.5 rounded-lg text-[11px] font-semibold border transition-colors ${
                  defaultPhase === ph.id
                    ? 'bg-brand-orange border-brand-orange text-white'
                    : 'bg-white border-navy-200 text-navy-700 hover:bg-navy-50'
                }`}
              >
                {lang === 'ar' ? ph.ar : ph.en}
              </button>
            ))}
          </div>
        </div>
        <div>
          <label className="block text-[11px] font-semibold text-navy-600 mb-1">
            {tr(lang, 'زاوية التصوير السريرية الافتراضية', 'Default Clinical View')}
          </label>
          <select
            value={defaultView}
            onChange={(e) => setDefaultView(e.target.value)}
            className="w-full px-2.5 py-1.5 text-xs border border-navy-200 rounded-lg bg-white"
          >
            {ADJUSTMENT_PHOTO_VIEWS.map((v) => (
              <option key={v.id} value={v.id}>
                {lang === 'ar' ? v.ar : v.en}
              </option>
            ))}
          </select>
        </div>
      </div>

      {cameraError && (
        <div className="p-2.5 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-900 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0 text-amber-600" />
          <span>{cameraError}</span>
        </div>
      )}

      {/* Live Camera Viewport + Device Picker + Retake Preview */}
      {cameraOpen && (
        <div className="p-3 bg-navy-950 rounded-xl space-y-2.5 text-white">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-semibold text-accent-300">
              {tr(
                lang,
                'البث المباشر للكاميرا (جوال / لابتوب / كاميرا USB فموية)',
                'Live Camera Feed (Mobile / Webcam / USB Intraoral Camera)',
              )}
            </span>
            {devices.length > 0 && (
              <select
                value={selectedDeviceId}
                onChange={(e) => {
                  setSelectedDeviceId(e.target.value);
                  void startCamera(e.target.value);
                }}
                className="px-2 py-1 text-xs rounded bg-navy-800 border border-navy-700 text-white"
              >
                {devices.map((d, idx) => (
                  <option key={d.deviceId || idx} value={d.deviceId}>
                    {d.label || `${tr(lang, 'كاميرا', 'Camera')} #${idx + 1}`}
                  </option>
                ))}
              </select>
            )}
          </div>

          <canvas ref={canvasRef} className="hidden" />

          {pendingPreview ? (
            <div className="space-y-2.5">
              <img
                src={pendingPreview.url}
                alt="Captured preview"
                className="w-full max-h-72 object-contain rounded-lg bg-black"
              />
              <div className="flex items-center justify-center gap-3">
                <button
                  type="button"
                  onClick={retakePreview}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-navy-800 hover:bg-navy-700 text-white text-xs font-semibold rounded-lg"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>{tr(lang, 'إعادة الالتقاط', 'Retake')}</span>
                </button>
                <button
                  type="button"
                  onClick={confirmCapturedPreview}
                  className="inline-flex items-center gap-1.5 px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold rounded-lg"
                >
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  <span>{tr(lang, 'اعتماد ورفع للشدّة', 'Confirm & Upload to Session')}</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-2.5">
              <video
                ref={videoRef}
                autoPlay
                playsInline
                muted
                className="w-full max-h-72 object-contain rounded-lg bg-black"
              />
              <div className="flex items-center justify-center gap-3">
                <button
                  type="button"
                  onClick={captureFrameForPreview}
                  className="inline-flex items-center gap-2 px-5 py-2.5 bg-brand-orange hover:bg-accent-600 text-white text-xs font-bold rounded-full shadow"
                >
                  <Camera className="w-4 h-4" />
                  <span>{tr(lang, 'التقاط صورة الآن', 'Capture Photo')}</span>
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Staged Photos Queue for Current Session */}
      {stagedPhotos.length > 0 && (
        <div className="space-y-2 pt-1">
          <div className="flex items-center justify-between gap-2 text-[11px] font-bold text-navy-700">
            <span>
              {tr(
                lang,
                `الصور المربوطة بالشدّة الحالية (${stagedPhotos.length})`,
                `Photos Attached to This Adjustment (${stagedPhotos.length})`,
              )}
            </span>
            {stagedPhotos.some((p) => p.status === 'failed') && (
              <button
                type="button"
                onClick={() => {
                  stagedPhotos.filter((p) => p.status === 'failed').forEach((item) => void uploadSingleStaged(item));
                }}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-amber-100 hover:bg-amber-200 text-amber-900 font-semibold"
              >
                <RefreshCw className="w-3 h-3" />
                <span>{tr(lang, 'إعادة محاولة كل الصور الفاشلة', 'Retry All Failed')}</span>
              </button>
            )}
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {stagedPhotos.map((item) => (
              <div
                key={item.localId}
                className="p-2.5 bg-white border border-navy-200 rounded-xl flex gap-3 items-start"
              >
                <div className="w-20 h-20 rounded-lg overflow-hidden bg-slate-100 shrink-0 relative border border-slate-200">
                  <img src={item.previewUrl} alt="" className="w-full h-full object-cover" />
                  {item.status === 'uploading' && (
                    <div className="absolute inset-0 bg-black/50 flex items-center justify-center">
                      <Loader2 className="w-5 h-5 text-white animate-spin" />
                    </div>
                  )}
                </div>

                <div className="flex-1 min-w-0 space-y-1.5 text-xs">
                  <div className="flex items-center justify-between gap-1">
                    {item.status === 'uploaded' ? (
                      <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700">
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        {tr(lang, 'مؤكدة في الخادم', 'Confirmed on Server')}
                      </span>
                    ) : item.status === 'failed' ? (
                      <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-red-700">
                        <AlertTriangle className="w-3.5 h-3.5" />
                        {item.errorMsg || tr(lang, 'فشل الرفع', 'Upload failed')}
                      </span>
                    ) : (
                      <span className="text-[11px] text-navy-500">{tr(lang, 'جاري الرفع للخادم...', 'Uploading...')}</span>
                    )}

                    <div className="flex items-center gap-1">
                      {item.status === 'failed' && (
                        <button
                          type="button"
                          onClick={() => void uploadSingleStaged(item)}
                          className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-semibold bg-amber-100 text-amber-900 rounded"
                        >
                          <RefreshCw className="w-3 h-3" />
                          {tr(lang, 'إعادة', 'Retry')}
                        </button>
                      )}
                      {item.status === 'uploaded' && canEditPhoto && item.mediaRecord && onOpenEditor && (
                        <button
                          type="button"
                          onClick={() => onOpenEditor(item.mediaRecord!)}
                          className="p-1 text-navy-600 hover:bg-navy-100 rounded"
                          title={tr(lang, 'تحرير غير مدمر (مع حفظ الأصل)', 'Non-destructive edit')}
                        >
                          <Pencil className="w-3.5 h-3.5" />
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          URL.revokeObjectURL(item.previewUrl);
                          onChangeStaged((prev) => prev.filter((p) => p.localId !== item.localId));
                        }}
                        className="p-1 text-red-600 hover:bg-red-50 rounded"
                        title={tr(lang, 'إزالة من الجلسة', 'Remove')}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-1.5">
                    <select
                      value={item.capturePhase}
                      onChange={(e) => {
                        const phase = e.target.value as CapturePhase;
                        onChangeStaged((prev) =>
                          prev.map((p) =>
                            p.localId === item.localId
                              ? {
                                  ...p,
                                  capturePhase: phase,
                                  mediaRecord: p.mediaRecord ? { ...p.mediaRecord, capturePhase: phase } : undefined,
                                }
                              : p,
                          ),
                        );
                        syncUploadedMeta(item, { capturePhase: phase });
                      }}
                      className="px-1.5 py-1 text-[11px] border border-navy-200 rounded bg-white"
                    >
                      {CAPTURE_PHASES.map((ph) => (
                        <option key={ph.id} value={ph.id}>
                          {lang === 'ar' ? ph.ar : ph.en}
                        </option>
                      ))}
                    </select>
                    <select
                      value={item.viewType}
                      onChange={(e) => {
                        const viewType = e.target.value;
                        onChangeStaged((prev) =>
                          prev.map((p) =>
                            p.localId === item.localId
                              ? {
                                  ...p,
                                  viewType,
                                  mediaRecord: p.mediaRecord ? { ...p.mediaRecord, viewType } : undefined,
                                }
                              : p,
                          ),
                        );
                        syncUploadedMeta(item, { photoView: viewType });
                      }}
                      className="px-1.5 py-1 text-[11px] border border-navy-200 rounded bg-white"
                    >
                      {ADJUSTMENT_PHOTO_VIEWS.map((v) => (
                        <option key={v.id} value={v.id}>
                          {lang === 'ar' ? v.ar : v.en}
                        </option>
                      ))}
                    </select>
                  </div>

                  <input
                    type="text"
                    value={item.notes}
                    onChange={(e) => {
                      const notes = e.target.value;
                      onChangeStaged((prev) =>
                        prev.map((p) =>
                          p.localId === item.localId
                            ? {
                                ...p,
                                notes,
                                mediaRecord: p.mediaRecord ? { ...p.mediaRecord, notes } : undefined,
                              }
                            : p,
                        ),
                      );
                    }}
                    onBlur={(e) => {
                      syncUploadedMeta(item, { caption: e.target.value });
                    }}
                    placeholder={tr(
                      lang,
                      'ملاحظة سريرية مستقلة لهذه الصورة...',
                      'Independent clinical note for this photo...',
                    )}
                    className="w-full px-2 py-1 text-[11px] border border-navy-200 rounded"
                  />
                  <div className="text-[10px] font-mono text-navy-400">
                    {tr(lang, 'وقت الالتقاط الفعلي:', 'Captured:')} {item.capturedAt.slice(0, 19).replace('T', ' ')}
                    {item.visitId ? ` · Visit #${item.visitId}` : ''}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};

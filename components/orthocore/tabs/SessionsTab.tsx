"use client";

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  Camera,
  CheckCircle2,
  Columns2,
  Copy,
  FileAudio,
  Loader2,
  Lock,
  Mic,
  Pencil,
  Sparkles,
  Square,
  Unlock,
  Wand2,
  Zap,
} from 'lucide-react';
import {
  ClinicSettings,
  ElasticClass,
  Language,
  MediaRecord,
  OrthoPhase,
  PatientCase,
  SlotSize,
  TreatmentSession,
  UserRole,
} from "@/lib/orthocore/types";
import {
  ARCHWIRE_CATALOG,
  ELASTIC_CLASSES,
  ORTHO_PHASES,
  WIRE_ALLOY_LABELS,
  WireAlloyGroup,
  addDaysIso,
  getPatientCurrentWires,
  getTodayIso,
  inferOrthoPhase,
  sinceAdjustmentText,
  daysBetweenIso,
  suggestNextWire,
} from "@/lib/orthocore/orthoCatalog";
import { tr } from "@/lib/orthocore/translations";
import { AiSessionDictationResult, api } from "@/lib/orthocore/clientApi";
import type { OrthoPermissionKey } from "@/lib/orthocore/orthoPermissions";
import {
  ADJUSTMENT_PHOTO_VIEWS,
  AdjustmentPhotoCapturePanel,
  CAPTURE_PHASES,
  StagedAdjustmentPhoto,
} from '../AdjustmentPhotoCapturePanel';
import { AdjustmentCompareModal } from '../AdjustmentCompareModal';
import { PhotoEditorModal } from '../PhotoEditorModal';

interface SessionsTabProps {
  patient: PatientCase;
  settings: ClinicSettings;
  lang: Language;
  role: UserRole;
  actorName: string;
  actorUserId?: string;
  orthoPerms?: Partial<Record<OrthoPermissionKey, boolean>>;
  blindEntryMode?: boolean;
  onChange: (next: PatientCase, timelineMsg?: { ar: string; en: string }) => void;
  onCommit?: (next: PatientCase, timelineMsg?: { ar: string; en: string }) => Promise<void>;
}

const SESSION_AUX_CHIPS = [
  { id: 'Power Chain', ar: 'سلسلة مطاطية (Power Chain)' },
  { id: 'NiTi Open Coil Spring', ar: 'نابض مفتوح (Open Coil)' },
  { id: 'NiTi Closed Coil', ar: 'نابض مغلق (Closed Coil)' },
  { id: 'Anterior Bite Turbos', ar: 'رافعات عضة أمامية (Turbos)' },
  { id: 'Posterior Bite Blocks', ar: 'كتل عضة خلفية' },
  { id: 'TAD Activation', ar: 'تفعيل زراعة تقويمية (TAD)' },
  { id: 'Lacebacks / Tie-backs', ar: 'ربط خلفي (Laceback)' },
  { id: 'IPR', ar: 'برد مينا (IPR)' },
  { id: 'Crimpable Hooks / Buttons', ar: 'خطافات / أزرار لسانية' },
];

export const SessionsTab: React.FC<SessionsTabProps> = ({
  patient,
  settings,
  lang,
  role,
  actorName,
  actorUserId,
  orthoPerms,
  blindEntryMode,
  onChange,
  onCommit,
}) => {
  const today = getTodayIso();
  const mech = patient.treatmentPlan.mechanotherapy;
  const slotSize: SlotSize = mech.slotSize || (mech.bracketSlot.includes('0.018') || mech.bracketSlot.includes('018') ? '018' : '022');
  const currentWires = useMemo(() => getPatientCurrentWires(patient), [patient]);
  const currentPhase = inferOrthoPhase(patient);

  const [date, setDate] = useState(today);
  const [performingDoctor, setPerformingDoctor] = useState(actorName);
  const [visitType, setVisitType] = useState<TreatmentSession['visitType']>('routine');
  const [sessionPhase, setSessionPhase] = useState<OrthoPhase>(currentPhase);
  const [proceduresDone, setProceduresDone] = useState('');
  const [progressNotes, setProgressNotes] = useState('');
  const [archwireUpper, setArchwireUpper] = useState(currentWires.upper || '0.014 NiTi');
  const [archwireLower, setArchwireLower] = useState(currentWires.lower || '0.014 NiTi');
  const [alignerStage, setAlignerStage] = useState('');
  const [activationDetails, setActivationDetails] = useState('');
  const [elasticClass, setElasticClass] = useState<ElasticClass>(patient.sessions[0]?.elasticClass || 'none');
  const [elasticsInstructed, setElasticsInstructed] = useState('');
  const [auxiliariesUsed, setAuxiliariesUsed] = useState<string[]>([]);
  const [cooperationLevel, setCooperationLevel] = useState<TreatmentSession['cooperationLevel']>('good');
  const [symptomsOrBreakages, setSymptomsOrBreakages] = useState('');
  const [changesFromPrevious, setChangesFromPrevious] = useState('');
  const [nextVisitPlan, setNextVisitPlan] = useState('');
  const [nextIntervalWeeks, setNextIntervalWeeks] = useState<number>(4);
  const [suggestedNextDate, setSuggestedNextDate] = useState(() => addDaysIso(today, 28));
  const [savedConfirmMsg, setSavedConfirmMsg] = useState('');
  const [sessionSaveError, setSessionSaveError] = useState('');
  const [submittingSession, setSubmittingSession] = useState(false);

  // Stable server-backed Draft Adjustment ID & Idempotency Key for current chairside session
  const [draftAdjustmentId, setDraftAdjustmentId] = useState<number | null>(null);
  const [draftVisitId, setDraftVisitId] = useState<number | null>(null);
  const draftRequestKeyRef = useRef<string | null>(null);
  const getDraftRequestKey = () => {
    if (!draftRequestKeyRef.current) {
      draftRequestKeyRef.current = `draft-${patient.id}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    }
    return draftRequestKeyRef.current;
  };
  const draftPromiseRef = useRef<Promise<{
    adjustmentId: number;
    visitId: number | null;
    performingDoctor: string;
  }> | null>(null);

  const ensureDraftAdjustment = async () => {
    if (draftAdjustmentId) {
      return {
        adjustmentId: draftAdjustmentId,
        visitId: draftVisitId,
        performingDoctor: performingDoctor.trim() || actorName,
      };
    }
    if (!draftPromiseRef.current) {
      draftPromiseRef.current = api
        .createDraftAdjustment({
          caseId: patient.id,
          clientRequestKey: getDraftRequestKey(),
          doneOn: date || today,
          phase: sessionPhase,
          performingDoctor: performingDoctor.trim() || actorName,
        })
        .then((res) => {
          setDraftAdjustmentId(res.adjustmentId);
          setDraftVisitId(res.visitId);
          return {
            adjustmentId: res.adjustmentId,
            visitId: res.visitId,
            performingDoctor: res.performingDoctor,
          };
        })
        .finally(() => {
          draftPromiseRef.current = null;
        });
    }
    return draftPromiseRef.current;
  };

  // Chairside Adjustment Photography, Editor & Comparison states
  const [stagedPhotos, setStagedPhotos] = useState<StagedAdjustmentPhoto[]>([]);
  const [editingMedia, setEditingMedia] = useState<MediaRecord | null>(null);
  const [compareState, setCompareState] = useState<{ open: boolean; sessionId?: string }>({ open: false });
  const [reopenTargetId, setReopenTargetId] = useState<string | null>(null);
  const [reopenReason, setReopenReason] = useState('');

  const canCapturePhoto = orthoPerms ? Boolean(orthoPerms['ortho.photo.capture']) : role !== 'reception';
  const canUploadPhoto = orthoPerms ? Boolean(orthoPerms['ortho.photo.upload']) : role !== 'reception';
  const canViewMedia = orthoPerms ? Boolean(orthoPerms['ortho.media.view']) : role !== 'reception';
  const canEditPhoto = orthoPerms ? Boolean(orthoPerms['ortho.photo.edit']) : role !== 'reception';
  const canRecordAdjustment = orthoPerms
    ? Boolean(orthoPerms['ortho.adjustments.record'])
    : role !== 'reception';
  const canApproveAdjustment = orthoPerms ? Boolean(orthoPerms['ortho.adjustments.approve']) : role === 'doctor';
  const approveOnSubmit = role === 'doctor' && canApproveAdjustment && !blindEntryMode;
  const canReopenApproved = orthoPerms ? Boolean(orthoPerms['ortho.records.reopen_approved']) : false;

  // Chairside Voice-to-Session Dictation states
  const [dictationOpen, setDictationOpen] = useState(false);
  const [recording, setRecording] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [dictating, setDictating] = useState(false);
  const [dictationTextInput, setDictationTextInput] = useState('');
  const [dictationTranscript, setDictationTranscript] = useState('');
  const [dictationFilledSummary, setDictationFilledSummary] = useState('');
  const [dictationError, setDictationError] = useState('');
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const recordTimerRef = useRef<number | null>(null);

  const canUseAi = orthoPerms ? Boolean(orthoPerms['ortho.ai.use']) : role === 'doctor' || role === 'assistant';
  const aiConsentReady = false; // External clinical dictation blocked by zero-PHI privacy firewall

  useEffect(() => {
    return () => {
      if (recordTimerRef.current) window.clearInterval(recordTimerRef.current);
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
        mediaRecorderRef.current.stop();
      }
      mediaStreamRef.current?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  const applyDictationResult = (result: AiSessionDictationResult) => {
    const ext = result.extracted;
    const filled: string[] = [];

    if (ext.visitType) {
      const normalizedVisitType: TreatmentSession['visitType'] =
        ext.visitType === 'debonding'
          ? 'debond'
          : ext.visitType === 'bonding' || ext.visitType === 'emergency' || ext.visitType === 'routine'
            ? ext.visitType
            : 'routine';
      setVisitType(normalizedVisitType);
      filled.push(tr(lang, 'نوع الزيارة', 'Visit Type'));
    }
    if (ext.orthoPhase) {
      setSessionPhase(ext.orthoPhase);
      filled.push(tr(lang, 'المرحلة', 'Phase'));
    }
    if (ext.archwireUpper) {
      setArchwireUpper(ext.archwireUpper);
      filled.push(tr(lang, 'السلك العلوي', 'Upper Wire'));
    }
    if (ext.archwireLower) {
      setArchwireLower(ext.archwireLower);
      filled.push(tr(lang, 'السلك السفلي', 'Lower Wire'));
    }
    if (ext.alignerStage) {
      setAlignerStage(ext.alignerStage);
      filled.push(tr(lang, 'المصفف', 'Aligner'));
    }
    if (ext.elasticClass) {
      setElasticClass(ext.elasticClass);
      filled.push(tr(lang, 'المطاطات', 'Elastics'));
    }
    if (ext.elasticsInstructed) {
      setElasticsInstructed(ext.elasticsInstructed);
      filled.push(tr(lang, 'تعليمات المطاط', 'Elastic Instructions'));
    }
    if (ext.auxiliariesUsed && ext.auxiliariesUsed.length > 0) {
      setAuxiliariesUsed(ext.auxiliariesUsed);
      filled.push(tr(lang, 'المساعدات', 'Auxiliaries'));
    }
    if (ext.cooperationLevel) {
      setCooperationLevel(ext.cooperationLevel);
      filled.push(tr(lang, 'التعاون', 'Cooperation'));
    }
    if (ext.proceduresDone) {
      setProceduresDone(ext.proceduresDone);
      filled.push(tr(lang, 'الإجراءات', 'Procedures'));
    }
    if (ext.progressNotes) {
      setProgressNotes(ext.progressNotes);
      filled.push(tr(lang, 'ملاحظات التقدم', 'Progress Notes'));
    }
    if (ext.activationDetails) {
      setActivationDetails(ext.activationDetails);
      filled.push(tr(lang, 'التفعيل', 'Activation'));
    }
    if (ext.symptomsOrBreakages) {
      setSymptomsOrBreakages(ext.symptomsOrBreakages);
      filled.push(tr(lang, 'أعراض/كسور', 'Breakages'));
    }
    if (ext.nextVisitPlan) {
      setNextVisitPlan(ext.nextVisitPlan);
      filled.push(tr(lang, 'خطة الجلسة القادمة', 'Next Plan'));
    }
    if (ext.nextIntervalWeeks && ext.nextIntervalWeeks >= 1 && ext.nextIntervalWeeks <= 24) {
      setNextIntervalWeeks(ext.nextIntervalWeeks);
      setSuggestedNextDate(addDaysIso(date || today, ext.nextIntervalWeeks * 7));
      filled.push(tr(lang, 'الموعد القادم', 'Next Interval'));
    }

    setDictationTranscript(result.transcript);
    setDictationFilledSummary(
      filled.length > 0
        ? tr(
            lang,
            `تمت تعبئة (${filled.length}) حقول تلقائياً للمراجعة: ${filled.join(' · ')}`,
            `Auto-filled ${filled.length} fields for review: ${filled.join(' · ')}`,
          )
        : tr(lang, 'تم التفريغ النصي — راجع الحقول وأكمل التعبئة.', 'Transcribed — review fields below.'),
    );
  };

  const blobToBase64 = (blob: Blob): Promise<string> =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => {
        const res = typeof reader.result === 'string' ? reader.result : '';
        resolve(res.includes(',') ? res.split(',')[1] : res);
      };
      reader.onerror = () => reject(new Error('Failed to read audio data'));
      reader.readAsDataURL(blob);
    });

  const processAudioBlob = async (blob: Blob, mimeType?: string) => {
    setDictationError('');
    setDictating(true);
    try {
      const audioBase64 = await blobToBase64(blob);
      const res = await api.aiSessionDictation({
        patientId: patient.id,
        audioBase64,
        audioMimeType: mimeType || blob.type || 'audio/webm',
        language: lang,
      });
      applyDictationResult(res);
    } catch (err) {
      setDictationError(err instanceof Error ? err.message : 'Dictation error');
    } finally {
      setDictating(false);
    }
  };

  const handleStartRecording = async () => {
    if (!aiConsentReady || recording || dictating) return;
    setDictationError('');
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setDictationError(
        tr(
          lang,
          'التسجيل المباشر غير مدعوم في هذا المتصفح — يمكنك رفع ملف صوتي أو كتابة الإملاء النصي أدناه.',
          'Live microphone recording is unavailable here — upload an audio file or type quick dictation below.',
        ),
      );
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      mediaStreamRef.current = stream;
      audioChunksRef.current = [];
      const preferredMime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : MediaRecorder.isTypeSupported('audio/webm')
        ? 'audio/webm'
        : '';
      const recorder = preferredMime ? new MediaRecorder(stream, { mimeType: preferredMime }) : new MediaRecorder(stream);
      mediaRecorderRef.current = recorder;

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) audioChunksRef.current.push(ev.data);
      };

      recorder.onstop = () => {
        if (recordTimerRef.current) {
          window.clearInterval(recordTimerRef.current);
          recordTimerRef.current = null;
        }
        stream.getTracks().forEach((t) => t.stop());
        mediaStreamRef.current = null;
        const finalBlob = new Blob(audioChunksRef.current, { type: recorder.mimeType || 'audio/webm' });
        if (finalBlob.size > 0) {
          void processAudioBlob(finalBlob, recorder.mimeType || 'audio/webm');
        }
      };

      recorder.start();
      setRecording(true);
      setRecordingSeconds(0);
      recordTimerRef.current = window.setInterval(() => {
        setRecordingSeconds((s) => s + 1);
      }, 1000);
    } catch (err) {
      setDictationError(
        err instanceof Error
          ? err.message
          : tr(lang, 'تعذر الوصول إلى الميكروفون. تحقق من أذونات المتصفح.', 'Could not access microphone.'),
      );
    }
  };

  const handleStopRecording = () => {
    if (!recording) return;
    setRecording(false);
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.stop();
    }
  };

  const handleTextDictationExtract = async () => {
    const text = dictationTextInput.trim();
    if (!text || !aiConsentReady || dictating) return;
    setDictationError('');
    setDictating(true);
    try {
      const res = await api.aiSessionDictation({
        patientId: patient.id,
        rawText: text,
        language: lang,
      });
      applyDictationResult(res);
    } catch (err) {
      setDictationError(err instanceof Error ? err.message : 'Dictation extraction error');
    } finally {
      setDictating(false);
    }
  };

  const daysSinceLast = currentWires.lastDate ? daysBetweenIso(currentWires.lastDate, today) : null;
  const nextUpperSuggestion = suggestNextWire(slotSize, archwireUpper);
  const nextLowerSuggestion = suggestNextWire(slotSize, archwireLower);

  const activeAuxItems = (mech.auxiliaryItems || []).filter((x) => x.status === 'active');
  const activeSecApps = (mech.secondaryAppliances || []).filter((x) => x.status === 'active');

  const groupedWires = useMemo(() => {
    const groups: Partial<Record<WireAlloyGroup, typeof ARCHWIRE_CATALOG>> = {};
    for (const w of ARCHWIRE_CATALOG) {
      if (!groups[w.alloyGroup]) groups[w.alloyGroup] = [];
      groups[w.alloyGroup]!.push(w);
    }
    return groups;
  }, []);

  const applyTemplate = (tplId: string) => {
    const t = settings.sessionTemplates.find((x) => x.id === tplId);
    if (!t) return;
    setProceduresDone(t.proceduresDone);
    setArchwireUpper(t.archwireUpper);
    setArchwireLower(t.archwireLower);
    setElasticsInstructed(t.elasticsInstructed);
    setNextVisitPlan(t.nextVisitPlan);
  };

  const copyPreviousAsDraft = () => {
    const prev = patient.sessions[0];
    if (!prev) return;
    setProceduresDone(prev.proceduresDone);
    setArchwireUpper(prev.archwireUpper);
    setArchwireLower(prev.archwireLower);
    setAlignerStage(prev.alignerStage);
    setElasticClass(prev.elasticClass || 'none');
    setElasticsInstructed(prev.elasticsInstructed);
    setAuxiliariesUsed(prev.auxiliariesUsed || []);
    setNextVisitPlan(prev.nextVisitPlan);
    setChangesFromPrevious(tr(lang, 'منسوخ كمسودة من الجلسة السابقة — يتطلب مراجعة الطبيب', 'Copied as draft from previous visit — verify before approval'));
  };

  const selectIntervalWeeks = (w: number) => {
    setNextIntervalWeeks(w);
    setSuggestedNextDate(addDaysIso(date || today, w * 7));
  };

  const toggleAuxChip = (id: string) => {
    setAuxiliariesUsed((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const handlePhaseSwitch = (phase: OrthoPhase) => {
    setSessionPhase(phase);
    onChange(
      {
        ...patient,
        treatmentPlan: {
          ...patient.treatmentPlan,
          mechanotherapy: {
            ...mech,
            orthoPhase: phase,
          },
        },
      },
      {
        ar: `تحديث مرحلة التقويم إلى: ${ORTHO_PHASES.find((p) => p.id === phase)?.ar || phase}`,
        en: `Updated ortho phase to ${phase}`,
      },
    );
  };

  const commitOrFallback = async (next: PatientCase, timelineMsg?: { ar: string; en: string }) => {
    if (onCommit) {
      await onCommit(next, timelineMsg);
    } else {
      onChange(next, timelineMsg);
    }
  };

  const handleAddSession = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingSession) return;
    setSessionSaveError('');
    setSavedConfirmMsg('');

    if (stagedPhotos.some((p) => p.status === 'uploading')) {
      setSessionSaveError(
        tr(
          lang,
          'يرجى انتظار اكتمال رفع الصور الجارية إلى الخادم قبل حفظ الجلسة.',
          'Please wait for in-progress photo uploads to complete before saving.',
        ),
      );
      return;
    }
    if (stagedPhotos.some((p) => p.status === 'failed')) {
      setSessionSaveError(
        tr(
          lang,
          'توجد صور فشل رفعها — يرجى الضغط على «إعادة» لرفعها أو إزالتها قبل حفظ الجلسة.',
          'One or more photos failed to upload — please retry or remove them before saving.',
        ),
      );
      return;
    }

    setSubmittingSession(true);
    try {
      const uploadedStaged = stagedPhotos.filter((p) => p.status === 'uploaded' && p.mediaRecord);
      const resolvedAdjId = draftAdjustmentId || uploadedStaged[0]?.adjustmentId || null;
      const resolvedVisitId = draftVisitId ?? uploadedStaged[0]?.visitId ?? null;
      const sessionId = resolvedAdjId ? `adj-${resolvedAdjId}` : `ses-${Date.now()}`;
      const existingNonDraftCount = patient.sessions.filter((s) => s.id !== sessionId).length;
      const nextNum = (patient.sessions[0]?.visitNumber || existingNonDraftCount) + 1;
      const clientRequestKey = getDraftRequestKey();
      const effectiveDoctor = performingDoctor.trim() || actorName;

      const linkedMediaRecords: MediaRecord[] = uploadedStaged.map((p) => ({
        ...p.mediaRecord!,
        sessionId,
        visitId: resolvedVisitId,
        capturePhase: p.capturePhase,
        viewType: p.viewType,
        notes: p.notes,
      }));
      const photoIds = linkedMediaRecords.map((m) => m.id);

      const shouldApprove = approveOnSubmit;
      const newSes: TreatmentSession = {
        id: sessionId,
        visitNumber: nextNum,
        date,
        clinician: effectiveDoctor,
        performingDoctor: effectiveDoctor,
        visitId: resolvedVisitId,
        isDraft: false,
        clientRequestKey,
        visitType,
        orthoPhase: sessionPhase,
        progressNotes,
        proceduresDone: proceduresDone || `شدّة وتعديل الأسلاك (U: ${archwireUpper} / L: ${archwireLower})`,
        archwireUpper,
        archwireLower,
        alignerStage,
        activationDetails,
        elasticClass,
        elasticsInstructed,
        auxiliariesUsed,
        cooperationLevel,
        symptomsOrBreakages,
        changesFromPrevious,
        nextVisitPlan,
        nextIntervalWeeks,
        suggestedNextDate,
        photoIds,
        status: shouldApprove ? 'approved' : 'draft',
        approvedBy: shouldApprove ? actorName : undefined,
        approvedAt: shouldApprove ? new Date().toISOString() : undefined,
        clientRequestId: clientRequestKey,
      };

      const existingMediaWithoutDups = patient.media.filter(
        (m) => !linkedMediaRecords.some((lm) => lm.id === m.id || lm.originalUrl === m.originalUrl),
      );
      const otherSessions = patient.sessions.filter((s) => s.id !== sessionId);

      // Guarantee #12: Await real server confirmation BEFORE showing save success or clearing form!
      await commitOrFallback(
        {
          ...patient,
          media: [...linkedMediaRecords, ...existingMediaWithoutDups],
          treatmentPlan: {
            ...patient.treatmentPlan,
            mechanotherapy: {
              ...mech,
              orthoPhase: sessionPhase,
            },
          },
          sessions: [newSes, ...otherSessions],
        },
        {
          ar: `توثيق الشدّة #${nextNum} (U: ${archwireUpper || '—'} / L: ${archwireLower || '—'}${photoIds.length > 0 ? ` · ${photoIds.length} صورة` : ''})`,
          en: `Recorded Adjustment #${nextNum} (U: ${archwireUpper || '—'} / L: ${archwireLower || '—'}${photoIds.length > 0 ? ` · ${photoIds.length} photo(s)` : ''})`,
        },
      );

      stagedPhotos.forEach((p) => URL.revokeObjectURL(p.previewUrl));
      setStagedPhotos([]);
      setDraftAdjustmentId(null);
      setDraftVisitId(null);
      draftRequestKeyRef.current = `draft-${patient.id}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

      setSavedConfirmMsg(
        lang === 'ar'
          ? `تم تأكيد حفظ الشدّة #${nextNum} على الخادم${photoIds.length > 0 ? ` مع ${photoIds.length} صورة في ألبوم الشدّة والأرشيف` : ''} (الزيارة المقترحة: ${suggestedNextDate || 'غير محدد'})`
          : `Server confirmed Adjustment #${nextNum}${photoIds.length > 0 ? ` with ${photoIds.length} linked photo(s)` : ''} (Suggested next: ${suggestedNextDate || '—'})`,
      );
      window.setTimeout(() => setSavedConfirmMsg(''), 4500);

      setProceduresDone('');
      setProgressNotes('');
      setSymptomsOrBreakages('');
      setChangesFromPrevious('');
      setActivationDetails('');
    } catch (err) {
      setSessionSaveError(
        err instanceof Error ? err.message : tr(lang, 'تعذر حفظ جلسة الشدّة على الخادم.', 'Failed to save session on server.'),
      );
    } finally {
      setSubmittingSession(false);
    }
  };

  const handleBlindPhotosSaveOnly = async () => {
    const uploadedStaged = stagedPhotos.filter((p) => p.status === 'uploaded' && p.mediaRecord);
    if (uploadedStaged.length === 0 || submittingSession) return;
    if (stagedPhotos.some((p) => p.status === 'uploading' || p.status === 'failed')) {
      setSessionSaveError(
        tr(lang, 'تأكد من اكتمال رفع جميع الصور بدون أخطاء قبل الإرسال.', 'Ensure all photos are uploaded cleanly before submitting.'),
      );
      return;
    }
    setSubmittingSession(true);
    setSessionSaveError('');
    try {
      // Photos are already transactionally stored & linked in ortho_adjustment_photos + patient_documents via draftAdjustmentId!
      stagedPhotos.forEach((p) => URL.revokeObjectURL(p.previewUrl));
      setStagedPhotos([]);
      setDraftAdjustmentId(null);
      setDraftVisitId(null);
      draftRequestKeyRef.current = `draft-${patient.id}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      setSavedConfirmMsg(
        tr(
          lang,
          `تم تأكيد حفظ ${uploadedStaged.length} صورة بنجاح في سجل الشدّة على الخادم دون عرض السجلات السابقة.`,
          `Server confirmed ${uploadedStaged.length} photo(s) linked to the adjustment session cleanly.`,
        ),
      );
      window.setTimeout(() => setSavedConfirmMsg(''), 4000);
    } finally {
      setSubmittingSession(false);
    }
  };

  const handleSaveDerivedPhoto = (derivedMedia: MediaRecord) => {
    const parentId = derivedMedia.parentMediaId;
    // Update staged photos if edited before session submit
    setStagedPhotos((prev) =>
      prev.map((item) =>
        item.mediaRecord && item.mediaRecord.id === parentId
          ? {
              ...item,
              previewUrl: derivedMedia.originalUrl,
              mediaRecord: { ...item.mediaRecord, derivedUrl: derivedMedia.originalUrl },
            }
          : item,
      ),
    );
    // Also persist derived copy linked to original media if parent already exists in patient.media
    if (patient.media.some((m) => m.id === parentId)) {
      const parent = patient.media.find((m) => m.id === parentId);
      const enrichedDerived: MediaRecord = {
        ...derivedMedia,
        sessionId: parent?.sessionId,
        capturePhase: parent?.capturePhase,
        capturedByName: actorName,
      };
      const updatedMedia = patient.media.map((m) =>
        m.id === parentId ? { ...m, derivedUrl: derivedMedia.originalUrl } : m,
      );
      onChange(
        {
          ...patient,
          media: [enrichedDerived, ...updatedMedia],
        },
        {
          ar: `حفظ نسخة معدّلة غير مدمرة لصورة الشدّة (مع حفظ الأصل)`,
          en: `Saved non-destructive edited adjustment photo copy (original preserved)`,
        },
      );
    }
    setEditingMedia(null);
  };

  const renderWireOptions = () => (
    <>
      <option value="لا يوجد (قبل التركيب)">{tr(lang, 'لا يوجد (قبل التركيب)', 'None (Pre-bonding)')}</option>
      <option value="تمت الإزالة">{tr(lang, 'تمت الإزالة (Debonded)', 'Removed / Debonded')}</option>
      {(Object.keys(WIRE_ALLOY_LABELS) as WireAlloyGroup[]).map((grp) => {
        const list = groupedWires[grp];
        if (!list || list.length === 0) return null;
        return (
          <optgroup key={grp} label={lang === 'ar' ? WIRE_ALLOY_LABELS[grp].ar : WIRE_ALLOY_LABELS[grp].en}>
            {list.map((w) => (
              <option key={w.code} value={w.code}>
                {w.code}
              </option>
            ))}
          </optgroup>
        );
      })}
    </>
  );

  return (
    <div className="space-y-6">
      {/* ═══════════════════════════════════════════════════════════════════════════
          1. AQLAN CENTER CHAIRSIDE DARK NAVY LIVE WIRE & APPLIANCE BOARD
          ═══════════════════════════════════════════════════════════════════════════ */}
      <div className="rounded-2xl bg-gradient-to-br from-navy-900 to-navy-950 text-white p-5 md:p-6 shadow-md space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <div className="flex items-center gap-2 text-xs text-accent-300 font-semibold">
              <Zap className="w-4 h-4 text-brand-orange" />
              <span>{tr(lang, 'لوحة الكرسي السريعة — الشدّات والأسلاك الفعّالة الآن', 'Chairside Live Wire & Tightening Board')}</span>
            </div>
            <p className="text-xs text-navy-200 mt-1">
              {mech.bracketSlot || tr(lang, 'جهاز تقويم الأسنان', 'Orthodontic Appliance')} ·{' '}
              <span className="font-mono">Slot 0.{slotSize === 'other' ? '—' : slotSize}</span>
            </p>
          </div>
          <div className="text-end text-xs">
            <div className="text-navy-300">{tr(lang, 'منذ آخر شدّة', 'Since Last Adjustment')}</div>
            <div className="font-bold text-sm text-white mt-0.5">
              {sinceAdjustmentText(daysSinceLast, lang)}
              {currentWires.lastDate && <span className="font-mono text-navy-300 text-xs ms-2">({currentWires.lastDate})</span>}
            </div>
          </div>
        </div>

        {/* Live Upper & Lower Wire Cards */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="rounded-xl bg-navy-800/80 border border-navy-700 p-3.5">
            <div className="text-[11px] text-navy-300">{tr(lang, 'السلك العلوي الحالي', 'Current Upper Wire')}</div>
            <div className="text-base font-bold font-mono text-accent-300 mt-1">{currentWires.upper || '—'}</div>
          </div>

          <div className="rounded-xl bg-navy-800/80 border border-navy-700 p-3.5">
            <div className="text-[11px] text-navy-300">{tr(lang, 'السلك السفلي الحالي', 'Current Lower Wire')}</div>
            <div className="text-base font-bold font-mono text-accent-300 mt-1">{currentWires.lower || '—'}</div>
          </div>

          <div className="rounded-xl bg-navy-800/80 border border-navy-700 p-3.5">
            <div className="text-[11px] text-navy-300">{tr(lang, 'المطاطات الفعّالة', 'Active Elastics')}</div>
            <div className="text-xs font-semibold text-white mt-1.5">
              {ELASTIC_CLASSES.find((x) => x.id === (patient.sessions[0]?.elasticClass || 'none'))?.[lang] || mech.elasticsProtocol || '—'}
            </div>
          </div>

          <div className="rounded-xl bg-navy-800/80 border border-navy-700 p-3.5">
            <div className="text-[11px] text-navy-300">{tr(lang, 'الأجهزة والمساعدات الفعّالة', 'Active Auxiliaries / Appliances')}</div>
            <div className="text-xs font-semibold text-white mt-1.5 truncate">
              {activeAuxItems.length + activeSecApps.length > 0
                ? [...activeSecApps.map((x) => x.nameAr.split('(')[0]), ...activeAuxItems.map((x) => x.nameAr.split('(')[0])].join(' · ')
                : mech.auxiliaries[0] || tr(lang, 'لا توجد مساعدات نشطة', 'None active')}
            </div>
          </div>
        </div>

        {/* Clickable 4-Stage Clinical Phase Selector */}
        <div className="pt-2 border-t border-navy-800">
          <div className="text-[11px] text-navy-300 mb-2">
            {tr(lang, 'المرحلة السريرية الحالية (اضغط للتبديل الفوري):', 'Clinical Phase (Click to advance):')}
          </div>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
            {ORTHO_PHASES.map((ph, idx) => {
              const active = currentPhase === ph.id;
              return (
                <button
                  key={ph.id}
                  type="button"
                  onClick={() => handlePhaseSwitch(ph.id)}
                  className={`p-2.5 rounded-xl border text-start transition-all ${
                    active
                      ? 'bg-brand-orange border-accent-300 text-white shadow-sm'
                      : 'bg-navy-800/50 border-navy-700 text-navy-200 hover:bg-navy-800'
                  }`}
                >
                  <div className="text-xs font-bold">
                    {idx + 1}. {lang === 'ar' ? ph.ar : ph.en}
                  </div>
                  <div className={`text-[10px] mt-0.5 line-clamp-1 ${active ? 'text-accent-50' : 'text-navy-400'}`}>
                    {lang === 'ar' ? ph.hintAr : ph.hintEn}
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* ═══════════════════════════════════════════════════════════════════════════
          2. QUICK TIGHTENING & CLINICAL SESSION FORM (⚡ سجّل شدّة وجلسة جديدة)
          ═══════════════════════════════════════════════════════════════════════════ */}
      <form onSubmit={handleAddSession} data-testid="orthocore-session-tightening-form" className="bg-white border-2 border-navy-200 rounded-2xl p-5 sm:p-6 space-y-5 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <span className="w-7 h-7 rounded-lg bg-accent-100 text-accent-700 flex items-center justify-center">
              <Zap className="w-4 h-4" />
            </span>
            <h3 className="text-sm font-bold text-navy-900">
              {tr(lang, 'سجّل شدّة وجلسة جديدة الآن', 'Record Tightening & Clinical Session')}
            </h3>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {canUseAi && (
              <button
                type="button"
                onClick={() => setDictationOpen((v) => !v)}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border transition-colors ${
                  dictationOpen || recording
                    ? 'bg-navy-900 border-navy-900 text-white'
                    : 'bg-accent-50 hover:bg-accent-100 border-accent-200 text-accent-900'
                }`}
              >
                <Mic className={`w-3.5 h-3.5 ${recording ? 'text-red-400 animate-pulse' : 'text-brand-orange'}`} />
                <span>{tr(lang, 'إملاء صوتي ذكي للجلسة', 'AI Voice Dictation')}</span>
              </button>
            )}
            <select
              onChange={(e) => {
                if (e.target.value) applyTemplate(e.target.value);
              }}
              defaultValue=""
              className="px-2.5 py-1.5 text-xs border border-navy-200 rounded-lg bg-white"
            >
              <option value="">{tr(lang, 'تطبيق قالب جلسة...', 'Apply Quick Template...')}</option>
              {settings.sessionTemplates.map((t) => (
                <option key={t.id} value={t.id}>
                  {lang === 'ar' ? t.nameAr : t.nameEn}
                </option>
              ))}
            </select>
            {patient.sessions.length > 0 && (
              <button
                type="button"
                onClick={copyPreviousAsDraft}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-navy-50 hover:bg-navy-100 text-navy-800 rounded-lg border border-navy-200"
              >
                <Copy className="w-3.5 h-3.5" />
                <span>{tr(lang, 'استيراد السابقة كمسودة', 'Copy Previous Draft')}</span>
              </button>
            )}
          </div>
        </div>

        {/* Chairside AI Voice-to-Session Dictation Panel */}
        {canUseAi && dictationOpen && (
          <div className="p-4 rounded-xl bg-navy-50/70 border border-navy-200 space-y-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Sparkles className="w-4 h-4 text-brand-orange" />
                <div>
                  <h4 className="font-bold text-navy-900">
                    {tr(lang, 'الإملاء الصوتي السريري للشدّة (Gemini 3.5 Transcribe)', 'Chairside Voice-to-Session Dictation (Gemini 3.5 Transcribe)')}
                  </h4>
                  <p className="text-[11px] text-navy-600">
                    {tr(
                      lang,
                      'سجّل ملاحظاتك بصوتك بالعربية أو الإنجليزية (مثلاً: «بدلنا العلوي 0.016×0.022 NiTi وحطينا Power Chain والموعد بعد 4 أسابيع») ليتم تفريغها وتعبئة الحقول تلقائياً.',
                      'Dictate adjustment details in Arabic or English to transcribe and auto-fill archwires, elastics, auxiliaries, and follow-up interval.',
                    )}
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {recording ? (
                  <button
                    type="button"
                    onClick={handleStopRecording}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-red-600 hover:bg-red-700 text-white font-semibold rounded-lg"
                  >
                    <Square className="w-3.5 h-3.5" />
                    <span>
                      {tr(lang, 'إيقاف وتحليل', 'Stop & Extract')} ({String(Math.floor(recordingSeconds / 60)).padStart(2, '0')}:
                      {String(recordingSeconds % 60).padStart(2, '0')})
                    </span>
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={!aiConsentReady || dictating}
                    onClick={handleStartRecording}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-teal-700 hover:bg-teal-800 disabled:opacity-45 text-white font-semibold rounded-lg"
                  >
                    {dictating ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Mic className="w-3.5 h-3.5" />}
                    <span>{dictating ? tr(lang, 'جاري التفريغ والتعبئة...', 'Transcribing...') : tr(lang, 'بدء التسجيل الصوتي', 'Start Voice Recording')}</span>
                  </button>
                )}

                <label
                  className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border font-medium cursor-pointer ${
                    !aiConsentReady || dictating || recording
                      ? 'opacity-45 pointer-events-none bg-white border-navy-200 text-navy-600'
                      : 'bg-white hover:bg-navy-100 border-navy-200 text-navy-800'
                  }`}
                >
                  <FileAudio className="w-3.5 h-3.5 text-teal-700" />
                  <span>{tr(lang, 'رفع ملف صوتي', 'Upload Audio')}</span>
                  <input
                    type="file"
                    accept="audio/*"
                    className="hidden"
                    disabled={!aiConsentReady || dictating || recording}
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) void processAudioBlob(f, f.type);
                      e.target.value = '';
                    }}
                  />
                </label>
              </div>
            </div>

            {!aiConsentReady && (
              <div className="p-2.5 bg-amber-50 border border-amber-200 rounded-lg text-amber-900 flex items-start gap-2">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-amber-700" />
                <span>
                  {tr(
                    lang,
                    'لتفعيل الإملاء الصوتي الذكي، فعّل «المعالجة بالذكاء الاصطناعي الخارجي» في الإدارة وتأكد من موافقة المريض في تبويب «البيانات».',
                    'Enable External AI in Admin Settings and grant Patient AI Consent in Overview tab to use voice dictation.',
                  )}
                </span>
              </div>
            )}

            {/* Quick Text Fallback */}
            <div className="flex flex-col sm:flex-row gap-2">
              <input
                type="text"
                value={dictationTextInput}
                disabled={!aiConsentReady || dictating || recording}
                onChange={(e) => setDictationTextInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void handleTextDictationExtract();
                  }
                }}
                placeholder={tr(
                  lang,
                  'أو اكتب اختصاراً سريعاً هنا (مثال: ترقية علوي 0.017x0.025 SS وسلسلة مطاطية وتعاون ممتاز وموعد بعد 4 أسابيع)...',
                  'Or type quick shorthand here (e.g., Upper 0.017x0.025 SS, Power Chain, good cooperation, return in 4 weeks)...',
                )}
                className="flex-1 px-3 py-2 bg-white border border-navy-200 rounded-lg text-xs"
              />
              <button
                type="button"
                disabled={!aiConsentReady || dictating || recording || !dictationTextInput.trim()}
                onClick={() => void handleTextDictationExtract()}
                className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 bg-navy-900 hover:bg-navy-800 disabled:opacity-45 text-white font-medium rounded-lg shrink-0"
              >
                <Wand2 className="w-3.5 h-3.5 text-brand-orange" />
                <span>{tr(lang, 'استخراج وتعبئة الحقول', 'Extract to Form')}</span>
              </button>
            </div>

            {dictationError && (
              <div className="p-2.5 bg-red-50 border border-red-200 rounded-lg text-red-800">{dictationError}</div>
            )}

            {dictationTranscript && (
              <div className="p-3 bg-white border border-teal-200 rounded-lg space-y-1.5">
                <div className="flex items-center gap-1.5 text-teal-800 font-semibold">
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  <span>{dictationFilledSummary}</span>
                </div>
                <p className="text-slate-700 leading-relaxed">
                  <strong className="text-slate-900">{tr(lang, 'النص المُفرّغ:', 'Transcript:')}</strong> {dictationTranscript}
                </p>
              </div>
            )}
          </div>
        )}

        {sessionSaveError && (
          <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-xs font-semibold text-red-900 flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-red-700 shrink-0" />
            <span>{sessionSaveError}</span>
          </div>
        )}

        {savedConfirmMsg && (
          <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-xs font-semibold text-emerald-900 flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
            <span>{savedConfirmMsg}</span>
          </div>
        )}

        {/* Row 1: Date, Performing Doctor, Visit Type, Phase */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <div>
            <label className="block text-xs font-medium text-navy-600 mb-1">{tr(lang, 'تاريخ الشدّة / الجلسة', 'Session Date')}</label>
            <input
              type="date"
              value={date}
              onChange={(e) => {
                setDate(e.target.value);
                setSuggestedNextDate(addDaysIso(e.target.value, nextIntervalWeeks * 7));
              }}
              className="w-full px-3 py-1.5 text-xs font-mono tabular-nums border border-navy-200 rounded-lg"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-navy-600 mb-1">
              {tr(lang, 'الطبيب المنفّذ للجلسة', 'Session Performing Doctor')}
            </label>
            <input
              type="text"
              value={performingDoctor}
              onChange={(e) => setPerformingDoctor(e.target.value)}
              placeholder={patient.assignedDoctor || actorName}
              className="w-full px-3 py-1.5 text-xs border border-navy-200 rounded-lg bg-white"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-navy-600 mb-1">{tr(lang, 'نوع الزيارة', 'Visit Type')}</label>
            <select
              value={visitType}
              onChange={(e) => setVisitType(e.target.value as TreatmentSession['visitType'])}
              className="w-full px-3 py-1.5 text-xs border border-navy-200 rounded-lg bg-white"
            >
              <option value="routine">{tr(lang, 'شد روتيني / متابعة', 'Routine Adjustment')}</option>
              <option value="bonding">{tr(lang, 'تركيب أجهزة (Bonding)', 'Appliance Bonding')}</option>
              <option value="repair">{tr(lang, 'إصلاح حاصرة / سلك', 'Repair Visit')}</option>
              <option value="emergency">{tr(lang, 'زيارة طارئة', 'Emergency Visit')}</option>
              <option value="missed">{tr(lang, 'موعد فائت / تغيّب', 'Missed Appointment')}</option>
              <option value="debond">{tr(lang, 'إنهاء وإزالة الأجهزة', 'Debonding')}</option>
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium text-navy-600 mb-1">{tr(lang, 'المرحلة السريرية في الجلسة', 'Clinical Phase')}</label>
            <select
              value={sessionPhase}
              onChange={(e) => setSessionPhase(e.target.value as OrthoPhase)}
              className="w-full px-3 py-1.5 text-xs border border-navy-200 rounded-lg bg-white"
            >
              {ORTHO_PHASES.map((ph) => (
                <option key={ph.id} value={ph.id}>
                  {lang === 'ar' ? ph.ar : ph.en}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Row 2: Smart Categorized Upper & Lower Wire Pickers with Next-Wire Suggestion */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 p-4 rounded-2xl bg-navy-50/70 border border-navy-100">
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <label className="text-xs font-bold text-navy-900">{tr(lang, 'السلك العلوي (Upper Wire)', 'Upper Archwire')}</label>
              {nextUpperSuggestion && nextUpperSuggestion !== archwireUpper && (
                <button
                  type="button"
                  onClick={() => setArchwireUpper(nextUpperSuggestion)}
                  className="inline-flex min-h-8 items-center gap-1 px-2.5 py-1 rounded-lg bg-accent-100 hover:bg-accent-200 text-accent-900 text-xs font-mono font-semibold"
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  <span>{tr(lang, 'التالي:', 'Next:')} {nextUpperSuggestion}</span>
                </button>
              )}
            </div>
            <div className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-1 xl:grid-cols-[minmax(0,1fr)_11rem]">
              <select
                value={ARCHWIRE_CATALOG.some((w) => w.code === archwireUpper) || archwireUpper.includes('لا يوجد') || archwireUpper === 'تمت الإزالة' ? archwireUpper : '__custom__'}
                onChange={(e) => {
                  if (e.target.value !== '__custom__') setArchwireUpper(e.target.value);
                }}
                className="min-h-11 w-full min-w-0 px-3 py-2 text-sm font-mono border border-navy-200 rounded-xl bg-white"
              >
                {renderWireOptions()}
                <option value="__custom__">{tr(lang, 'سلك مخصص...', 'Custom wire...')}</option>
              </select>
              <input
                type="text"
                value={archwireUpper}
                onChange={(e) => setArchwireUpper(e.target.value)}
                placeholder="0.016×0.022 NiTi"
                className="min-h-11 w-full min-w-0 px-3 py-2 text-sm font-mono border border-navy-200 rounded-xl bg-white"
              />
            </div>
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <label className="text-xs font-bold text-navy-900">{tr(lang, 'السلك السفلي (Lower Wire)', 'Lower Archwire')}</label>
              {nextLowerSuggestion && nextLowerSuggestion !== archwireLower && (
                <button
                  type="button"
                  onClick={() => setArchwireLower(nextLowerSuggestion)}
                  className="inline-flex min-h-8 items-center gap-1 px-2.5 py-1 rounded-lg bg-accent-100 hover:bg-accent-200 text-accent-900 text-xs font-mono font-semibold"
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  <span>{tr(lang, 'التالي:', 'Next:')} {nextLowerSuggestion}</span>
                </button>
              )}
            </div>
            <div className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-1 xl:grid-cols-[minmax(0,1fr)_11rem]">
              <select
                value={ARCHWIRE_CATALOG.some((w) => w.code === archwireLower) || archwireLower.includes('لا يوجد') || archwireLower === 'تمت الإزالة' ? archwireLower : '__custom__'}
                onChange={(e) => {
                  if (e.target.value !== '__custom__') setArchwireLower(e.target.value);
                }}
                className="min-h-11 w-full min-w-0 px-3 py-2 text-sm font-mono border border-navy-200 rounded-xl bg-white"
              >
                {renderWireOptions()}
                <option value="__custom__">{tr(lang, 'سلك مخصص...', 'Custom wire...')}</option>
              </select>
              <input
                type="text"
                value={archwireLower}
                onChange={(e) => setArchwireLower(e.target.value)}
                placeholder="0.016 NiTi"
                className="min-h-11 w-full min-w-0 px-3 py-2 text-sm font-mono border border-navy-200 rounded-xl bg-white"
              />
            </div>
          </div>
        </div>

        {/* Row 3: Quick Auxiliaries Multi-Toggle Pills */}
        <div className="space-y-1.5">
          <label className="block text-xs font-medium text-navy-600">
            {tr(lang, 'الأجهزة المساعدة المفعّلة في هذه الجلسة', 'Auxiliaries / Biomechanics Activated')}
          </label>
          <div className="flex flex-wrap gap-1.5">
            {SESSION_AUX_CHIPS.map((c) => {
              const active = auxiliariesUsed.includes(c.id);
              return (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => toggleAuxChip(c.id)}
                  className={`px-2.5 py-1 rounded-lg text-[11px] font-medium border transition-colors ${
                    active
                      ? 'bg-navy-900 border-navy-900 text-white'
                      : 'bg-white border-navy-200 text-navy-700 hover:bg-navy-50'
                  }`}
                >
                  {lang === 'ar' ? c.ar : c.id}
                </button>
              );
            })}
          </div>
        </div>

        {/* Row 4: Procedures & Progress */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div>
            <label className="block text-xs font-medium text-navy-600 mb-1">{tr(lang, 'الإجراءات المنفذة والتفعيل', 'Procedures & Activation')}</label>
            <textarea
              rows={2}
              value={proceduresDone}
              onChange={(e) => setProceduresDone(e.target.value)}
              placeholder={tr(lang, 'تبديل الأسلاك، ربط، سلسلة مطاطية، تفعيل نابض...', 'Wire change, ties, power chain, spring activation...')}
              className="w-full px-3 py-2 text-xs border border-navy-200 rounded-lg"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-navy-600 mb-1">{tr(lang, 'تطور الحالة وما تغيّر عن الزيارة السابقة', 'Progress & Changes Since Last Visit')}</label>
            <textarea
              rows={2}
              value={progressNotes}
              onChange={(e) => setProgressNotes(e.target.value)}
              className="w-full px-3 py-2 text-xs border border-navy-200 rounded-lg"
            />
          </div>
        </div>

        {/* Row 5: Elastics, Cooperation, Breakages & Quick Next Interval */}
        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-3">
          <div>
            <label className="block text-xs font-medium text-navy-600 mb-1">{tr(lang, 'تصنيف المطاطات', 'Elastic Class')}</label>
            <select
              value={elasticClass}
              onChange={(e) => setElasticClass(e.target.value as ElasticClass)}
              className="w-full px-3 py-1.5 text-xs border border-navy-200 rounded-lg bg-white"
            >
              {ELASTIC_CLASSES.map((el) => (
                <option key={el.id} value={el.id}>
                  {lang === 'ar' ? el.ar : el.en}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium text-navy-600 mb-1">{tr(lang, 'تعليمات المطاط / القوة', 'Elastics Protocol / Force')}</label>
            <input
              type="text"
              value={elasticsInstructed}
              onChange={(e) => setElasticsInstructed(e.target.value)}
              placeholder='3/16" 4.5oz · 20h/day'
              className="w-full px-3 py-1.5 text-xs border border-navy-200 rounded-lg"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-navy-600 mb-1">{tr(lang, 'تعاون المريض', 'Cooperation')}</label>
            <select
              value={cooperationLevel}
              onChange={(e) => setCooperationLevel(e.target.value as TreatmentSession['cooperationLevel'])}
              className="w-full px-3 py-1.5 text-xs border border-navy-200 rounded-lg bg-white"
            >
              <option value="excellent">{tr(lang, 'ممتاز', 'Excellent')}</option>
              <option value="good">{tr(lang, 'جيد', 'Good')}</option>
              <option value="fair">{tr(lang, 'مقبول', 'Fair')}</option>
              <option value="poor">{tr(lang, 'ضعيف', 'Poor')}</option>
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium text-navy-600 mb-1">{tr(lang, 'أعراض / كسر حاصرات', 'Symptoms / Breakages')}</label>
            <input
              type="text"
              value={symptomsOrBreakages}
              onChange={(e) => setSymptomsOrBreakages(e.target.value)}
              className="w-full px-3 py-1.5 text-xs border border-navy-200 rounded-lg"
            />
          </div>
        </div>

        {/* Embedded Chairside Live Camera & Multi-Photo Capture Panel (Preserves Daily Adjustment Workflow) */}
        <AdjustmentPhotoCapturePanel
          patientId={patient.id}
          stage={patient.stage === 'retention' || patient.stage === 'completed' ? 'T2' : 'T1'}
          lang={lang}
          actorName={actorName}
          actorUserId={actorUserId}
          performingDoctor={performingDoctor}
          draftAdjustmentId={draftAdjustmentId}
          ensureDraftAdjustment={ensureDraftAdjustment}
          canCapture={canCapturePhoto}
          canUpload={canUploadPhoto}
          canEditPhoto={canEditPhoto}
          stagedPhotos={stagedPhotos}
          onChangeStaged={setStagedPhotos}
          onOpenEditor={(m) => setEditingMedia(m)}
        />

        {/* Row 6: Quick Next Session Interval Buttons (matching Aqlan Center Mini) */}
        <div className="grid grid-cols-1 md:grid-cols-12 gap-3 items-end pt-2 border-t border-navy-100">
          <div className="md:col-span-5 space-y-1.5">
            <label className="block text-xs font-medium text-navy-600">{tr(lang, 'موعد الشدّة القادم (تحديد سريع)', 'Next Adjustment Interval')}</label>
            <div className="flex flex-wrap gap-1.5">
              {[2, 3, 4, 6, 8].map((w) => (
                <button
                  key={w}
                  type="button"
                  onClick={() => selectIntervalWeeks(w)}
                  className={`px-2.5 py-1.5 rounded-lg text-xs font-semibold border transition-colors ${
                    nextIntervalWeeks === w
                      ? 'bg-navy-900 border-navy-900 text-white'
                      : 'bg-navy-50 border-navy-200 text-navy-700 hover:bg-navy-100'
                  }`}
                >
                  {lang === 'ar' ? `${w} أسابيع` : `+${w}w`}
                </button>
              ))}
              <input
                type="date"
                value={suggestedNextDate}
                onChange={(e) => setSuggestedNextDate(e.target.value)}
                className="px-2.5 py-1 text-xs font-mono tabular-nums border border-navy-200 rounded-lg"
              />
            </div>
          </div>

          <div className="md:col-span-4">
            <label className="block text-xs font-medium text-navy-600 mb-1">{tr(lang, 'خطة الزيارة القادمة', 'Next Visit Plan')}</label>
            <input
              type="text"
              value={nextVisitPlan}
              onChange={(e) => setNextVisitPlan(e.target.value)}
              placeholder={tr(lang, 'مثال: ترقية إلى 0.019×0.025 SS...', 'e.g., Step up to 19×25 SS...')}
              className="w-full px-3 py-1.5 text-xs border border-navy-200 rounded-lg"
            />
          </div>

          <div className="md:col-span-3 flex flex-col gap-1.5">
            {blindEntryMode && !canRecordAdjustment ? (
              <button
                type="button"
                disabled={
                  submittingSession ||
                  stagedPhotos.filter((p) => p.status === 'uploaded').length === 0 ||
                  stagedPhotos.some((p) => p.status === 'uploading' || p.status === 'failed')
                }
                onClick={() => void handleBlindPhotosSaveOnly()}
                className="w-full inline-flex items-center justify-center gap-1.5 px-4 py-2.5 bg-brand-orange hover:bg-accent-600 disabled:opacity-45 text-white text-xs font-bold rounded-lg shadow-sm transition-colors"
              >
                {submittingSession ? <Loader2 className="w-4 h-4 animate-spin" /> : <Camera className="w-4 h-4" />}
                <span>{tr(lang, 'تأكيد إرسال صور الشدّة', 'Confirm Chairside Photos')}</span>
              </button>
            ) : (
              <button
                type="submit"
                disabled={
                  submittingSession ||
                  stagedPhotos.some((p) => p.status === 'uploading' || p.status === 'failed')
                }
                className="w-full inline-flex items-center justify-center gap-1.5 px-4 py-2.5 bg-brand-orange hover:bg-accent-600 disabled:opacity-50 text-white text-xs font-bold rounded-lg shadow-sm transition-colors"
              >
                {submittingSession ? <Loader2 className="w-4 h-4 animate-spin" /> : <Zap className="w-4 h-4" />}
                <span>
                  {submittingSession
                    ? tr(lang, 'جاري التأكيد مع الخادم...', 'Confirming with server...')
                    : approveOnSubmit
                      ? tr(lang, 'حفظ واعتماد الشدّة', 'Save & Approve Adjustment')
                      : tr(lang, 'حفظ كمسودة للمراجعة', 'Save Session Draft')}
                </span>
              </button>
            )}
          </div>
        </div>
      </form>

      {/* Session Timeline Log (Hidden in Blind Entry Mode so previous clinical records never leak!) */}
      {!blindEntryMode && (
        <div className="bg-white border border-navy-200 rounded-xl p-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-bold text-navy-900">
              {tr(lang, 'سجل الجلسات والشدّات', 'Recorded Adjustments & Sessions History')} ({patient.sessions.length})
            </h3>
            {canViewMedia && patient.sessions.length >= 2 && (
              <button
                type="button"
                onClick={() => setCompareState({ open: true, sessionId: patient.sessions[0]?.id })}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold bg-navy-900 hover:bg-navy-800 text-white rounded-lg"
              >
                <Columns2 className="w-3.5 h-3.5 text-brand-orange" />
                <span>{tr(lang, 'مقارنة صور جلستين', 'Compare Sessions')}</span>
              </button>
            )}
          </div>

          <div className="space-y-3">
            {patient.sessions.map((ses) => {
              const phObj = ses.orthoPhase ? ORTHO_PHASES.find((p) => p.id === ses.orthoPhase) : null;
              const idSet = new Set(ses.photoIds || []);
              const sesPhotos = canViewMedia
                ? patient.media.filter((m) => idSet.has(m.id) || m.sessionId === ses.id)
                : [];
              return (
                <div key={ses.id} className="p-4 border border-navy-200 rounded-xl space-y-2.5 hover:border-navy-300 transition-colors">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="font-mono font-bold text-navy-900 tabular-nums">#{ses.visitNumber}</span>
                      <span className="text-navy-300">·</span>
                      <span className="font-mono tabular-nums text-navy-600">{ses.date}</span>
                      <span className="text-navy-300">·</span>
                      <span className="font-semibold text-brand-blue">{ses.visitType}</span>
                      {phObj && (
                        <span className="px-2 py-0.5 rounded bg-navy-100 text-navy-800 text-[11px] font-medium">
                          {lang === 'ar' ? phObj.ar : phObj.en}
                        </span>
                      )}
                      <span className="text-navy-500">· {ses.performingDoctor || ses.clinician}</span>
                      {ses.visitId && (
                        <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 font-mono text-[10px]">
                          Visit #{ses.visitId}
                        </span>
                      )}
                      {sesPhotos.length > 0 && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-accent-50 text-accent-900 font-semibold text-[11px]">
                          <Camera className="w-3 h-3" />
                          {sesPhotos.length}
                        </span>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      {canViewMedia && patient.sessions.length >= 2 && (
                        <button
                          type="button"
                          onClick={() => setCompareState({ open: true, sessionId: ses.id })}
                          className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium bg-navy-50 hover:bg-navy-100 text-navy-800 rounded border border-navy-200"
                        >
                          <Columns2 className="w-3 h-3" />
                          <span>{tr(lang, 'مقارنة بجلسة سابقة', 'Compare')}</span>
                        </button>
                      )}
                      {ses.status === 'approved' ? (
                        <>
                          <span className="inline-flex items-center gap-1 text-emerald-800 font-semibold">
                            <Lock className="w-3 h-3" />
                            <span>{tr(lang, 'معتمدة ومقفلة', 'Approved & Locked')}</span>
                          </span>
                          {canReopenApproved && (
                            <button
                              type="button"
                              onClick={() => {
                                setReopenTargetId(ses.id);
                                setReopenReason('');
                              }}
                              className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-amber-800 bg-amber-50 hover:bg-amber-100 border border-amber-200 rounded"
                            >
                              <Unlock className="w-3 h-3" />
                              <span>{tr(lang, 'إعادة فتح', 'Reopen')}</span>
                            </button>
                          )}
                        </>
                      ) : (
                        canApproveAdjustment && (
                          <button
                            type="button"
                            onClick={async () => {
                              setSessionSaveError('');
                              try {
                                const adjNum = ses.id.startsWith('adj-') ? Number(ses.id.slice(4)) : null;
                                if (adjNum && Number.isInteger(adjNum) && adjNum > 0) {
                                  await api.setAdjustmentApproval(adjNum, { action: 'approve' });
                                }
                                const next = patient.sessions.map((x) =>
                                  x.id === ses.id
                                    ? {
                                        ...x,
                                        isDraft: false,
                                        status: 'approved' as const,
                                        approvedBy: actorName,
                                        approvedAt: new Date().toISOString(),
                                      }
                                    : x,
                                );
                                await commitOrFallback({ ...patient, sessions: next }, {
                                  ar: `اعتماد وقفل الشدّة #${ses.visitNumber}`,
                                  en: `Approved & locked Adjustment #${ses.visitNumber}`,
                                });
                              } catch (err) {
                                setSessionSaveError(
                                  err instanceof Error ? err.message : tr(lang, 'تعذر اعتماد الشدّة.', 'Failed to approve session.'),
                                );
                              }
                            }}
                            className="px-2.5 py-1 bg-navy-900 text-white rounded text-[11px] font-semibold"
                          >
                            {tr(lang, 'اعتماد المسودة', 'Approve Draft')}
                          </button>
                        )
                      )}
                    </div>
                  </div>

                  {reopenTargetId === ses.id && (
                    <div className="p-2.5 bg-amber-50 border border-amber-200 rounded-lg flex flex-wrap items-center gap-2 text-xs">
                      <input
                        type="text"
                        value={reopenReason}
                        onChange={(e) => setReopenReason(e.target.value)}
                        placeholder={tr(lang, 'سبب إعادة فتح الشدّة المعتمدة (4 أحرف على الأقل)...', 'Reason for reopening approved session...')}
                        className="flex-1 min-w-[200px] px-2.5 py-1 bg-white border border-amber-300 rounded text-xs"
                      />
                      <button
                        type="button"
                        disabled={reopenReason.trim().length < 4}
                        onClick={async () => {
                          setSessionSaveError('');
                          try {
                            const adjNum = ses.id.startsWith('adj-') ? Number(ses.id.slice(4)) : null;
                            if (adjNum && Number.isInteger(adjNum) && adjNum > 0) {
                              await api.setAdjustmentApproval(adjNum, {
                                action: 'reopen',
                                reason: reopenReason.trim(),
                              });
                            }
                            const next = patient.sessions.map((x) =>
                              x.id === ses.id
                                ? {
                                    ...x,
                                    status: 'draft' as const,
                                    reopenedBy: actorName,
                                    reopenedAt: new Date().toISOString(),
                                    reopenedReason: reopenReason.trim(),
                                  }
                                : x,
                            );
                            await commitOrFallback({ ...patient, sessions: next }, {
                              ar: `إعادة فتح الشدّة #${ses.visitNumber} (${reopenReason.trim()})`,
                              en: `Reopened Adjustment #${ses.visitNumber}`,
                            });
                            setReopenTargetId(null);
                            setReopenReason('');
                          } catch (err) {
                            setSessionSaveError(
                              err instanceof Error ? err.message : tr(lang, 'تعذر إعادة فتح الشدّة.', 'Failed to reopen session.'),
                            );
                          }
                        }}
                        className="px-3 py-1 bg-amber-700 disabled:opacity-45 text-white rounded font-semibold"
                      >
                        {tr(lang, 'تأكيد إعادة الفتح', 'Confirm Reopen')}
                      </button>
                      <button
                        type="button"
                        onClick={() => setReopenTargetId(null)}
                        className="px-2.5 py-1 bg-white border border-navy-200 rounded"
                      >
                        {tr(lang, 'إلغاء', 'Cancel')}
                      </button>
                    </div>
                  )}

                  <p className="text-xs font-medium text-navy-900">{ses.proceduresDone}</p>
                  {ses.progressNotes && <p className="text-xs text-navy-600">{ses.progressNotes}</p>}

                  {ses.auxiliariesUsed && ses.auxiliariesUsed.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {ses.auxiliariesUsed.map((aux) => (
                        <span key={aux} className="px-2 py-0.5 rounded bg-accent-50 border border-accent-200 text-accent-900 text-[10px] font-medium">
                          {aux}
                        </span>
                      ))}
                    </div>
                  )}

                  {/* Session Attached Photo Album */}
                  {sesPhotos.length > 0 && (
                    <div className="pt-2 border-t border-navy-100">
                      <div className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-5 gap-2">
                        {sesPhotos.map((m) => {
                          const viewObj = ADJUSTMENT_PHOTO_VIEWS.find((v) => v.id === m.viewType);
                          const phaseObj = CAPTURE_PHASES.find((ph) => ph.id === m.capturePhase);
                          return (
                            <div key={m.id} className="rounded-lg border border-navy-200 overflow-hidden bg-slate-50 group relative">
                              <img
                                src={m.derivedUrl || m.originalUrl}
                                alt={m.title}
                                className="w-full h-24 object-cover bg-slate-900"
                              />
                              <div className="p-1.5 text-[10px] space-y-0.5">
                                <div className="font-bold text-navy-900 truncate">
                                  {viewObj ? (lang === 'ar' ? viewObj.ar : viewObj.en) : m.viewType}
                                </div>
                                {phaseObj && (
                                  <div className="text-brand-orange font-semibold">
                                    {lang === 'ar' ? phaseObj.ar : phaseObj.en}
                                  </div>
                                )}
                                {m.notes && <div className="text-navy-500 truncate" title={m.notes}>{m.notes}</div>}
                              </div>
                              {canEditPhoto && ses.status !== 'approved' && (
                                <button
                                  type="button"
                                  onClick={() => setEditingMedia(m)}
                                  className="absolute top-1 end-1 p-1 bg-navy-900/80 hover:bg-navy-900 text-white rounded opacity-90"
                                  title={tr(lang, 'تحرير غير مدمر (مع حفظ الأصل)', 'Edit photo copy')}
                                >
                                  <Pencil className="w-3 h-3" />
                                </button>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-4 text-[11px] text-navy-600 font-mono tabular-nums pt-1.5 border-t border-navy-100">
                    <span className="px-1.5 py-0.5 rounded bg-navy-50 text-navy-900 font-semibold">U: {ses.archwireUpper || '—'}</span>
                    <span className="px-1.5 py-0.5 rounded bg-navy-50 text-navy-900 font-semibold">L: {ses.archwireLower || '—'}</span>
                    {ses.elasticClass && ses.elasticClass !== 'none' && (
                      <span className="font-sans text-brand-orange font-semibold">
                        {ELASTIC_CLASSES.find((x) => x.id === ses.elasticClass)?.[lang]}
                      </span>
                    )}
                    <span>{tr(lang, 'التعاون:', 'Coop:')} {ses.cooperationLevel}</span>
                    {ses.nextVisitPlan && (
                      <span className="font-sans text-navy-700 inline-flex items-center gap-1">
                        <ArrowRight className="w-3 h-3" />
                        {ses.nextVisitPlan}
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Side-by-Side Session Photo Comparison Modal */}
      <AdjustmentCompareModal
        open={compareState.open}
        sessions={patient.sessions}
        media={patient.media}
        initialLeftSessionId={compareState.sessionId}
        lang={lang}
        onClose={() => setCompareState({ open: false })}
      />

      {/* Non-Destructive Photo Editor Modal (Preserves Original Untouched) */}
      <PhotoEditorModal
        open={Boolean(editingMedia)}
        media={editingMedia}
        allMedia={patient.media}
        lang={lang}
        onClose={() => setEditingMedia(null)}
        onSaveDerived={handleSaveDerivedPhoto}
      />
    </div>
  );
};

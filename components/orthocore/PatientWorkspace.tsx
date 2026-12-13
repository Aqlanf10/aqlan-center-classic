"use client";

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ArrowLeft, ArrowRight, Printer, Save, ShieldAlert, Sparkles } from 'lucide-react';
import { ClinicSettings, Language, PatientCase, StaffUser } from "@/lib/orthocore/types";
import { STAGE_LABELS, tr } from "@/lib/orthocore/translations";
import { getCaseCompleteness } from "@/lib/orthocore/orthoMath";
import { syncAutoProblems } from "@/lib/orthocore/problemExtractor";
import type { OrthoPermissionKey } from "@/lib/orthocore/orthoPermissions";
import { OverviewTab } from './tabs/OverviewTab';
import { QuestionnaireTab } from './tabs/QuestionnaireTab';
import { ExamTab } from './tabs/ExamTab';
import { MediaTab } from './tabs/MediaTab';
import { AnalysisTab } from './tabs/AnalysisTab';
import { DiagnosisTab } from './tabs/DiagnosisTab';
import { PlanTab } from './tabs/PlanTab';
import { SessionsTab } from './tabs/SessionsTab';
import { RetentionTab } from './tabs/RetentionTab';
import { ReportsTab } from './tabs/ReportsTab';
import { AiCopilotDrawer } from './AiCopilotDrawer';
import { PrintView } from './PrintView';

import { getPatientCurrentWires, inferOrthoPhase, ORTHO_PHASES } from "@/lib/orthocore/orthoCatalog";

export type WorkspaceTabId =
  | 'overview'
  | 'questionnaire'
  | 'exam'
  | 'media'
  | 'analysis'
  | 'diagnosis'
  | 'plan'
  | 'sessions'
  | 'retention'
  | 'reports';

interface PatientWorkspaceProps {
  patient: PatientCase;
  settings: ClinicSettings;
  user: StaffUser;
  lang: Language;
  initialTab?: WorkspaceTabId;
  orthoPerms?: Partial<Record<OrthoPermissionKey, boolean>>;
  blindEntryMode?: boolean;
  onBack: () => void;
  unified?: boolean;
  savedCephStudies?: React.ReactNode;
  savedCaseDetails?: React.ReactNode;
  onNavigationGuardChange?: (guard: () => boolean) => () => void;
  onSavePatient: (next: PatientCase, opts?: { clientRequestId?: string }) => Promise<PatientCase>;
}

type TabId = WorkspaceTabId;

export const PatientWorkspace: React.FC<PatientWorkspaceProps> = ({
  patient,
  settings,
  user,
  lang,
  initialTab = 'overview',
  orthoPerms,
  blindEntryMode = false,
  onBack,
  onSavePatient,
  unified = false,
  savedCephStudies,
  savedCaseDetails,
  onNavigationGuardChange,
}) => {
  const [draft, setDraft] = useState<PatientCase>(patient);
  const [activeTab, setActiveTab] = useState<TabId>(blindEntryMode ? 'sessions' : initialTab);
  const [savingState, setSavingState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [aiOpen, setAiOpen] = useState(false);
  const [printState, setPrintState] = useState<{
    open: boolean;
    anonymize?: boolean;
    approvedOnly?: boolean;
    excludeInternalNotes?: boolean;
    selectedMediaIds?: string[];
    customNarrativeTitle?: string;
    customNarrativeBody?: string;
  }>({ open: false });

  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latestRef = useRef<PatientCase>(patient);
  const pendingReqIdRef = useRef<string | null>(null);

  const ensurePendingReqId = () => {
    if (!pendingReqIdRef.current) {
      pendingReqIdRef.current = `ws-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    }
    return pendingReqIdRef.current;
  };

  const hasPerm = (key: OrthoPermissionKey, fallback: boolean): boolean => {
    if (!orthoPerms || !(key in orthoPerms)) return fallback;
    return Boolean(orthoPerms[key]);
  };

  const inFlight = useRef<Promise<void> | null>(null);
  const mounted = useRef(false);
  const lastNavigationContextRef = useRef<string>(`${patient.id}:${initialTab}:${blindEntryMode ? '1' : '0'}`);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (timerRef.current) globalThis.clearTimeout(timerRef.current);
    };
  }, []);

  useEffect(() => {
    const nextNavKey = `${patient.id}:${initialTab}:${blindEntryMode ? '1' : '0'}`;
    if (lastNavigationContextRef.current === nextNavKey) return;
    lastNavigationContextRef.current = nextNavKey;
    if (blindEntryMode) {
      setActiveTab('sessions');
    } else if (initialTab) {
      setActiveTab(initialTab);
    }
  }, [initialTab, patient.id, blindEntryMode]);

  useEffect(() => {
    if (!onNavigationGuardChange) return;
    const pending = () => Boolean(pendingReqIdRef.current || inFlight.current);
    const unregister = onNavigationGuardChange(() => !pending() || window.confirm("في تعديل تقويم غير محفوظ. هل تريد مغادرة الحالة؟"));
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (pending()) { event.preventDefault(); event.returnValue = ""; }
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => { unregister(); window.removeEventListener("beforeunload", beforeUnload); };
  }, [onNavigationGuardChange]);

  const persistLatest = async (): Promise<void> => {
    while (inFlight.current) await inFlight.current;
    if (!mounted.current || !pendingReqIdRef.current) return;
    const submitted = latestRef.current;
    const requestId = pendingReqIdRef.current;
    const save = async () => {
      try {
        const saved = await onSavePatient(submitted, { clientRequestId: requestId });
        if (!mounted.current) return;
        // Keep edits made while the server normalized the submitted snapshot.
        const next = { ...saved };
        if (pendingReqIdRef.current !== requestId) {
          for (const key of Object.keys(latestRef.current) as (keyof PatientCase)[]) {
            if (key !== 'workspaceVersion' && submitted[key] !== latestRef.current[key]) {
              Object.assign(next, { [key]: latestRef.current[key] });
            }
          }
        } else {
          pendingReqIdRef.current = null;
          setSavingState('saved');
        }
        latestRef.current = next;
        setDraft(next);
      } catch (error) {
        if (mounted.current) setSavingState('error');
        throw error;
      }
    };
    inFlight.current = save().finally(() => { inFlight.current = null; });
    await inFlight.current;
  };

  const scheduleAutosave = () => {
    if (timerRef.current) globalThis.clearTimeout(timerRef.current);
    ensurePendingReqId();
    setSavingState('saving');
    timerRef.current = globalThis.setTimeout(() => {
      timerRef.current = null;
      void persistLatest().catch(() => { /* Error state and draft are retained. */ });
    }, 650);
  };

  const enrichCaseUpdate = (next: PatientCase, timelineMsg?: { ar: string; en: string }): PatientCase => {
    let syncedNext = next;
    if (
      !blindEntryMode &&
      (next.clinicalExam !== latestRef.current.clinicalExam ||
        next.analyses !== latestRef.current.analyses ||
        next.diagnosis !== latestRef.current.diagnosis)
    ) {
      const synced = syncAutoProblems(next, lang);
      if (synced.changed) {
        syncedNext = {
          ...next,
          problems: synced.nextProblems,
          dismissedAutoProblemIds: synced.nextDismissed,
        };
      }
    }

    const actorLabel = lang === 'ar' ? user.fullNameAr : user.fullNameEn;
    return timelineMsg
      ? {
          ...syncedNext,
          timeline: [
            {
              id: `tl-${Date.now()}`,
              timestamp: new Date().toISOString(),
              actor: actorLabel,
              actorRole: user.role,
              category:
                activeTab === 'questionnaire'
                  ? 'intake'
                  : activeTab === 'media'
                  ? 'media'
                  : activeTab === 'analysis'
                  ? 'analysis'
                  : activeTab === 'diagnosis'
                  ? 'diagnosis'
                  : activeTab === 'plan'
                  ? 'plan'
                  : activeTab === 'sessions'
                  ? 'session'
                  : activeTab === 'retention'
                  ? 'retention'
                  : 'exam',
              summaryAr: timelineMsg.ar,
              summaryEn: timelineMsg.en,
            },
            ...syncedNext.timeline,
          ],
        }
      : syncedNext;
  };

  const handleUpdate = (next: PatientCase, timelineMsg?: { ar: string; en: string }) => {
    const enriched = enrichCaseUpdate(next, timelineMsg);
    pendingReqIdRef.current = null;
    setDraft(enriched);
    latestRef.current = enriched;
    scheduleAutosave();
  };

  const handleCommitImmediate = async (next: PatientCase, timelineMsg?: { ar: string; en: string }) => {
    if (timerRef.current) {
      globalThis.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const enriched = enrichCaseUpdate(next, timelineMsg);
    pendingReqIdRef.current = null;
    ensurePendingReqId();
    setDraft(enriched);
    latestRef.current = enriched;
    setSavingState('saving');
    await persistLatest();
  };

  const handleManualSave = async () => {
    if (timerRef.current) globalThis.clearTimeout(timerRef.current);
    timerRef.current = null;
    if (!pendingReqIdRef.current) {
      ensurePendingReqId();
    }
    setSavingState('saving');
    await persistLatest().catch(() => { /* The draft remains available for review. */ });
  };

  const completeness = getCaseCompleteness(draft);
  const actorName = lang === 'ar' ? user.fullNameAr : user.fullNameEn;

  const tabs: Array<{ id: TabId; permKey: OrthoPermissionKey; ar: string; en: string; hiddenForReception?: boolean }> = [
    ...(unified ? [{ id: 'sessions', permKey: 'ortho.tab.sessions', ar: 'الشدّات والجلسات', en: 'Tightenings & Sessions', hiddenForReception: true } as const] : []),
    { id: 'overview', permKey: 'ortho.tab.overview', ar: 'البيانات', en: 'Overview' },
    { id: 'questionnaire', permKey: 'ortho.tab.questionnaire', ar: 'الاستبيان', en: 'Questionnaire' },
    { id: 'exam', permKey: 'ortho.tab.exam', ar: 'الفحص', en: 'Clinical Exam', hiddenForReception: true },
    { id: 'media', permKey: 'ortho.tab.media', ar: 'الصور والأشعة', en: 'Media & 3D', hiddenForReception: true },
    { id: 'analysis', permKey: 'ortho.tab.analysis', ar: 'القياسات والتحليلات', en: 'Measurements', hiddenForReception: true },
    { id: 'diagnosis', permKey: 'ortho.tab.diagnosis', ar: 'المشكلات والتشخيص', en: 'Problems & Diagnosis', hiddenForReception: true },
    { id: 'plan', permKey: 'ortho.tab.plan', ar: 'خطة العلاج والأجهزة', en: 'Plan & Appliances', hiddenForReception: true },
    ...(!unified ? [{ id: 'sessions', permKey: 'ortho.tab.sessions', ar: 'الشدّات والجلسات', en: 'Tightenings & Sessions', hiddenForReception: true } as const] : []),
    { id: 'retention', permKey: 'ortho.tab.retention', ar: 'التثبيت', en: 'Retention', hiddenForReception: true },
    { id: 'reports', permKey: 'ortho.tab.reports', ar: 'التقارير والطباعة', en: 'Reports & Slides', hiddenForReception: true },
  ];

  const visibleTabs = useMemo(
    () =>
      tabs.filter((t) => {
        if (blindEntryMode) {
          return t.id === 'sessions' && hasPerm('ortho.tab.sessions', true);
        }
        const defaultVisible = !(user.role === 'reception' && t.hiddenForReception);
        return hasPerm(t.permKey, defaultVisible);
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [orthoPerms, blindEntryMode, user.role, unified],
  );

  useEffect(() => {
    if (visibleTabs.length > 0 && !visibleTabs.some((t) => t.id === activeTab)) {
      setActiveTab(visibleTabs[0].id);
    }
  }, [visibleTabs, activeTab]);

  const liveWires = getPatientCurrentWires(draft);
  const livePhase = ORTHO_PHASES.find((p) => p.id === inferOrthoPhase(draft));
  const canUseAi = hasPerm('ortho.ai.use', user.role === 'doctor' || user.role === 'assistant');
  const canPrint = !blindEntryMode && hasPerm('ortho.report.print', false);

  return (
    <div className="space-y-5">
      <div className={printState.open ? 'space-y-5 no-print' : 'space-y-5'}>
        {/* Blind Entry Privacy Banner */}
        {blindEntryMode && (
          <div className="bg-amber-50 border border-amber-300 rounded-xl px-4 py-3 flex items-start gap-2.5 text-xs text-amber-950 no-print">
            <ShieldAlert className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
            <div>
              <p className="font-bold">
                {tr(
                  lang,
                  'وضع الإدخال المقيّد (بدون استعراض السجلات أو الصور السابقة)',
                  'Restricted Blind-Entry Mode (No Historical Clinical Data Visible)',
                )}
              </p>
              <p className="text-[11px] text-amber-900 mt-0.5">
                {tr(
                  lang,
                  'صلاحيتك الحالية مخصّصة لتصوير/رفع صور الشدّة وتسجيل جلسة شدّة جديدة فقط دون عرض التاريخ المرضي أو الأشعة أو الصور السابقة.',
                  'Your active permissions allow capturing/uploading new adjustment photos and recording new session entries without viewing prior history or media.',
                )}
              </p>
            </div>
          </div>
        )}

        {/* Unified Patient Header */}
        <div className="bg-white border border-slate-200 rounded-xl p-4 md:p-5 space-y-4 no-print">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="flex items-start gap-3">
              <button
                type="button"
                onClick={onBack}
                className="mt-0.5 p-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg"
                title={tr(lang, 'العودة إلى القائمة', 'Back to list')}
              >
                {lang === 'ar' ? <ArrowRight className="w-4 h-4" /> : <ArrowLeft className="w-4 h-4" />}
              </button>
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-lg font-bold text-slate-900">
                    {lang === 'ar' ? draft.fullName : draft.fullNameEn || draft.fullName}
                  </h2>
                  <span className="text-xs font-mono tabular-nums text-slate-500">· {draft.caseNumber}</span>
                </div>
                <div className="flex flex-wrap items-center gap-2 text-xs text-navy-600 mt-1">
                  <span className="font-semibold text-brand-blue">
                    {lang === 'ar' ? STAGE_LABELS[draft.stage].ar : STAGE_LABELS[draft.stage].en}
                  </span>
                  {!blindEntryMode && livePhase && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="px-2 py-0.5 rounded bg-navy-100 text-navy-800 font-semibold text-[11px]">
                        {lang === 'ar' ? livePhase.ar : livePhase.en}
                      </span>
                    </>
                  )}
                  {!blindEntryMode && (liveWires.upper || liveWires.lower) && user.role !== 'reception' && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono px-2 py-0.5 rounded bg-accent-50 border border-accent-200 text-accent-900 text-[11px]">
                        U: {liveWires.upper || '—'} / L: {liveWires.lower || '—'}
                      </span>
                    </>
                  )}
                  <span aria-hidden="true">·</span>
                  <span>{draft.assignedDoctor}</span>
                  {!blindEntryMode && draft.nextAppointmentDate && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums">
                        {tr(lang, 'الموعد القادم:', 'Next:')} {draft.nextAppointmentDate}
                      </span>
                    </>
                  )}
                  {!blindEntryMode && completeness.missingCount > 0 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="inline-flex items-center gap-1 text-amber-800 font-medium">
                        <AlertTriangle className="w-3.5 h-3.5 text-amber-600" />
                        <span>
                          {completeness.missingCount} {tr(lang, 'سجلات ناقصة', 'missing items')}
                        </span>
                      </span>
                    </>
                  )}
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-navy-500 font-mono">
                {savingState === 'saving'
                  ? tr(lang, 'جاري الحفظ التلقائي...', 'Autosaving...')
                  : savingState === 'saved'
                  ? tr(lang, 'تم الحفظ', 'Saved')
                  : savingState === 'error'
                  ? tr(lang, 'تعذر الحفظ', 'Save error')
                  : ''}
              </span>
              {canUseAi && (
                <button
                  type="button"
                  onClick={() => setAiOpen(true)}
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-navy-50 hover:bg-navy-100 text-navy-800 rounded-lg whitespace-nowrap shrink-0 border border-navy-200"
                >
                  <Sparkles className="w-3.5 h-3.5 text-brand-orange" />
                  <span>{tr(lang, 'عقلان المساعد الذكي', 'AQLAN AI Assistant')}</span>
                </button>
              )}
              {canPrint && (
                <button
                  type="button"
                  onClick={() => setPrintState({ open: true })}
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-navy-900 hover:bg-navy-800 text-white rounded-lg whitespace-nowrap shrink-0"
                >
                  <Printer className="w-3.5 h-3.5" />
                  <span>{tr(lang, 'معاينة الطباعة / PDF', 'Print Summary')}</span>
                </button>
              )}
              <button
                type="button"
                onClick={handleManualSave}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold bg-brand-orange hover:bg-accent-600 text-white rounded-lg whitespace-nowrap shrink-0"
              >
                <Save className="w-3.5 h-3.5" />
                <span>{tr(lang, 'حفظ الآن', 'Save Now')}</span>
              </button>
            </div>
          </div>

          {/* Interconnected Tabs */}
          <div className="flex items-center gap-1 overflow-x-auto pb-1 border-t border-navy-100 pt-3">
            {visibleTabs.map((t) => (
              <button
                key={t.id}
                type="button"
                aria-pressed={activeTab === t.id}
                onClick={() => setActiveTab(t.id)}
                className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap shrink-0 ${
                  activeTab === t.id
                    ? 'bg-navy-900 text-white'
                    : 'text-navy-600 hover:bg-navy-50 hover:text-navy-900'
                }`}
              >
                {lang === 'ar' ? t.ar : t.en}
              </button>
            ))}
          </div>
        </div>

        {/* Active Tab Content */}
        {visibleTabs.length === 0 ? (
          <div className="bg-white border border-slate-200 rounded-xl p-10 text-center text-xs text-slate-600">
            {tr(lang, 'لا توجد تبويبات مصرح بها لك في وحدة التقويم لهذه الحالة.', 'No orthodontic tabs are authorized for your account on this case.')}
          </div>
        ) : (
          <div>
            {activeTab === 'overview' && visibleTabs.some((t) => t.id === 'overview') && (
              <div className="space-y-3"><OverviewTab patient={draft} lang={lang} role={user.role} onChange={handleUpdate} />{!blindEntryMode && hasPerm('ortho.tab.overview', false) ? savedCaseDetails : null}</div>
            )}
            {activeTab === 'questionnaire' && visibleTabs.some((t) => t.id === 'questionnaire') && (
              <QuestionnaireTab
                patient={draft}
                lang={lang}
                role={user.role}
                actorName={actorName}
                savingState={savingState}
                onSaveSection={handleManualSave}
                onChange={handleUpdate}
              />
            )}
            {activeTab === 'exam' && visibleTabs.some((t) => t.id === 'exam') && (
              <ExamTab patient={draft} lang={lang} role={user.role} actorName={actorName} onChange={handleUpdate} />
            )}
            {activeTab === 'media' && visibleTabs.some((t) => t.id === 'media') && (
              <MediaTab patient={draft} settings={settings} lang={lang} role={user.role} actorName={actorName} onChange={handleUpdate} />
            )}
            {activeTab === 'analysis' && visibleTabs.some((t) => t.id === 'analysis') && (
              <div className="space-y-3">
              <AnalysisTab
                patient={draft}
                lang={lang}
                role={user.role}
                actorName={actorName}
                actorUserId={user.id}
                orthoPerms={orthoPerms}
                onChange={handleUpdate}
              />
              {!blindEntryMode && hasPerm('ortho.tab.analysis', false) ? savedCephStudies : null}
              </div>
            )}
            {activeTab === 'diagnosis' && visibleTabs.some((t) => t.id === 'diagnosis') && (
              <DiagnosisTab patient={draft} lang={lang} role={user.role} actorName={actorName} onChange={handleUpdate} />
            )}
            {activeTab === 'plan' && visibleTabs.some((t) => t.id === 'plan') && (
              <PlanTab patient={draft} lang={lang} role={user.role} actorName={actorName} onChange={handleUpdate} />
            )}
            {activeTab === 'sessions' && visibleTabs.some((t) => t.id === 'sessions') && (
              <div className={unified ? "w-full min-w-0 [&_form]:w-full" : undefined} data-testid={unified ? "unified-ortho-sessions" : undefined}>
              <SessionsTab
                patient={draft}
                settings={settings}
                lang={lang}
                role={user.role}
                actorName={actorName}
                actorUserId={user.id}
                orthoPerms={orthoPerms}
                blindEntryMode={blindEntryMode}
                onChange={handleUpdate}
                onCommit={handleCommitImmediate}
              />
              </div>
            )}
            {activeTab === 'retention' && visibleTabs.some((t) => t.id === 'retention') && (
              <RetentionTab patient={draft} lang={lang} onChange={handleUpdate} />
            )}
            {activeTab === 'reports' && visibleTabs.some((t) => t.id === 'reports') && (
              <ReportsTab
                patient={draft}
                settings={settings}
                lang={lang}
                actorName={actorName}
                orthoPerms={orthoPerms}
                onChange={handleUpdate}
                onOpenPrintView={(opts) => setPrintState({ open: true, ...opts })}
              />
            )}
          </div>
        )}
      </div>

      {canPrint && printState.open && (
        <PrintView
          open={printState.open}
          patient={draft}
          settings={settings}
          lang={lang}
          initialAnonymize={printState.anonymize}
          initialApprovedOnly={printState.approvedOnly ?? true}
          initialExcludeInternalNotes={printState.excludeInternalNotes}
          initialSelectedMediaIds={printState.selectedMediaIds}
          customNarrativeTitle={printState.customNarrativeTitle}
          customNarrativeBody={printState.customNarrativeBody}
          onClose={() => setPrintState({ open: false })}
        />
      )}

      {canUseAi && (
        <AiCopilotDrawer
          open={aiOpen}
          patient={draft}
          settings={settings}
          lang={lang}
          orthoPerms={orthoPerms}
          blindEntryMode={blindEntryMode}
          onClose={() => setAiOpen(false)}
          onApplyDraftToInterpretation={(text) => {
            handleUpdate(
              {
                ...draft,
                diagnosis: {
                  ...draft.diagnosis,
                  clinicalInterpretation: `${draft.diagnosis.clinicalInterpretation}\n\n[مسودة للمراجعة]:\n${text}`.trim(),
                  approvedBy: undefined,
                  approvedAt: undefined,
                },
              },
              { ar: 'إدراج مسودة عقلان للمراجعة الطبية', en: 'Inserted AQLAN draft into diagnosis for review' },
            );
            setAiOpen(false);
            if (visibleTabs.some((t) => t.id === 'diagnosis')) {
              setActiveTab('diagnosis');
            }
          }}
        />
      )}
    </div>
  );
};


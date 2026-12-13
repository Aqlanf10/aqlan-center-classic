"use client";

import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  CalendarPlus,
  Check,
  CheckCircle2,
  ClipboardList,
  Compass,
  Copy,
  ExternalLink,
  FileCheck2,
  GitCompare,
  Loader2,
  RefreshCw,
  Search,
  Send,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import { api } from "@/lib/orthocore/clientApi";
import { AqlanAiUsageLog, ClinicSettings, Language, PatientCase } from "@/lib/orthocore/types";
import { tr } from "@/lib/orthocore/translations";
import {
  AQLAN_LOCAL_TEMPLATES,
  LocalCompletenessReport,
  ORTHO_SCIENTIFIC_LIBRARY,
  ScientificReferenceItem,
} from "@/lib/orthocore/aqlanAiEngine";
import type { OrthoPermissionKey } from "@/lib/orthocore/orthoPermissions";

interface AiCopilotDrawerProps {
  open: boolean;
  patient: PatientCase;
  settings: ClinicSettings;
  lang: Language;
  orthoPerms?: Partial<Record<OrthoPermissionKey, boolean>>;
  blindEntryMode?: boolean;
  onClose: () => void;
  onApplyDraftToInterpretation: (text: string) => void;
}

type AssistantTab = 'audit' | 'library' | 'templates' | 'external';

export const AiCopilotDrawer: React.FC<AiCopilotDrawerProps> = ({
  open,
  patient,
  settings,
  lang,
  orthoPerms,
  blindEntryMode = false,
  onClose,
  onApplyDraftToInterpretation,
}) => {
  const [activeTab, setActiveTab] = useState<AssistantTab>('audit');

  // Tab 1: Local Deterministic Completeness Audit + Data Conflict Audit + Report Outline
  const [auditLoading, setAuditLoading] = useState(false);
  const [auditError, setAuditError] = useState('');
  const [auditReport, setAuditReport] = useState<LocalCompletenessReport | null>(null);
  const [conflictAudit, setConflictAudit] = useState<{
    caseId: number;
    version: number;
    hasConflicts: boolean;
    conflicts: Array<{
      field: string;
      authoritativeSource: string;
      workspaceValue: string;
      authoritativeValue: string;
    }>;
  } | null>(null);
  const [reportOutline, setReportOutline] = useState<{
    titleAr: string;
    titleEn: string;
    bodyAr: string;
    bodyEn: string;
  } | null>(null);

  // Tab 2: Curated Scientific Library
  const [libQuery, setLibQuery] = useState('');
  const [libCategory, setLibCategory] = useState<'all' | ScientificReferenceItem['category']>('all');

  // Tab 3: Templates, Clinic Navigation, Authorized Search & Governed Booking
  const [copiedTplId, setCopiedTplId] = useState<string | null>(null);
  const [adminTasks, setAdminTasks] = useState<{
    todayDate: string;
    todayVisitsTotal: number;
    waitingCount: number;
    inChairCount: number;
    doneCount: number;
    pendingDiagnosisApprovals: number;
    pendingPlanApprovals: number;
    pendingDraftSessions: number;
  } | null>(null);
  const [tasksLoading, setTasksLoading] = useState(false);

  const [assistantSearchQuery, setAssistantSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<
    Array<{
      caseId: number;
      patientId: number;
      caseNumber: string;
      fullName: string;
      phase: string;
      status: string;
      href: string;
    }>
  >([]);
  const [navTarget, setNavTarget] = useState<{ labelAr: string; labelEn: string; href: string } | null>(null);
  const [bookingDate, setBookingDate] = useState('');
  const [bookingTime, setBookingTime] = useState('10:00');
  const [bookingConfirmation, setBookingConfirmation] = useState<{
    token: string;
    expiresAt: string;
    summaryAr: string;
    summaryEn: string;
    bookingHref: string;
  } | null>(null);
  const [bookingConfirmStatus, setBookingConfirmStatus] = useState('');

  // Tab 4: External Educational & Admin Gemini (Disabled by default + Zero-PHI firewall)
  const [extQuery, setExtQuery] = useState('');
  const [extLoading, setExtLoading] = useState(false);
  const [extError, setExtError] = useState('');
  const [extAnswer, setExtAnswer] = useState<{
    model: string;
    answer: string;
    promptTokens?: number;
    completionTokens?: number;
    estimatedTokens?: number;
    billedCostUsd?: number | null;
  } | null>(null);
  const [usageLogs, setUsageLogs] = useState<AqlanAiUsageLog[]>([]);
  const [externalEnabledServer, setExternalEnabledServer] = useState<boolean>(Boolean(settings.allowExternalAi));

  const canEditDiagnosis = orthoPerms ? Boolean(orthoPerms['ortho.data.edit']) : true;
  const canViewUsageLogs = Boolean(orthoPerms?.['ortho.settings.manage']);

  const loadLocalAudit = async () => {
    setAuditLoading(true);
    setAuditError('');
    try {
      const [res, conflictRes, outlineRes] = await Promise.all([
        api.aqlanAssistant({
          mode: 'local_deterministic',
          action: 'completeness_audit',
          patientId: patient.id,
          language: lang,
        }),
        blindEntryMode
          ? Promise.resolve(null)
          : api
              .aqlanAssistant({
                mode: 'local_deterministic',
                action: 'data_conflict_check',
                patientId: patient.id,
                language: lang,
              })
              .catch(() => null),
        blindEntryMode
          ? Promise.resolve(null)
          : api
              .aqlanAssistant({
                mode: 'local_deterministic',
                action: 'report_draft_helper',
                patientId: patient.id,
                language: lang,
              })
              .catch(() => null),
      ]);
      if (res.report) setAuditReport(res.report);
      if (typeof (res as { externalAiEnabled?: boolean }).externalAiEnabled === 'boolean') {
        setExternalEnabledServer(Boolean((res as { externalAiEnabled?: boolean }).externalAiEnabled));
      }
      if (conflictRes?.conflictAudit) setConflictAudit(conflictRes.conflictAudit);
      if (outlineRes?.reportOutline) setReportOutline(outlineRes.reportOutline);
    } catch (err) {
      setAuditError(err instanceof Error ? err.message : tr(lang, 'تعذر تشغيل فحص السجل المحلي', 'Local audit failed'));
    } finally {
      setAuditLoading(false);
    }
  };

  const loadAdminTasks = async () => {
    setTasksLoading(true);
    try {
      const res = await api.aqlanAssistant({
        mode: 'local_deterministic',
        action: 'admin_tasks',
        language: lang,
      });
      if (res.summary) setAdminTasks(res.summary);
    } catch {
      // Ignore if user does not have dashboard permission
    } finally {
      setTasksLoading(false);
    }
  };

  const loadUsageLogs = async () => {
    if (!canViewUsageLogs) return;
    try {
      const res = await api.getAqlanAiUsageLogs();
      setUsageLogs(res.logs);
      setExternalEnabledServer(res.externalAiEnabled);
    } catch {
      // Ignore if unauthorized
    }
  };

  const handleAssistantSearchAndNav = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = assistantSearchQuery.trim();
    if (!q) return;
    try {
      const [navRes, searchRes] = await Promise.all([
        api
          .aqlanAssistant({
            mode: 'local_deterministic',
            action: 'navigation_helper',
            query: q,
            language: lang,
          })
          .catch(() => null),
        blindEntryMode
          ? Promise.resolve(null)
          : api
              .aqlanAssistant({
                mode: 'local_deterministic',
                action: 'patient_search',
                query: q,
                language: lang,
              })
              .catch(() => null),
      ]);
      setNavTarget(navRes?.navigationTarget ?? null);
      setSearchResults(searchRes?.searchResults ?? []);
    } catch {
      // Ignore search failure
    }
  };

  const handlePrepareBooking = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!bookingDate) return;
    setBookingConfirmStatus('');
    try {
      const res = await api.aqlanAssistant({
        mode: 'local_deterministic',
        action: 'prepare_appointment_booking',
        patientId: patient.id,
        bookingProposal: {
          scheduledDate: bookingDate,
          scheduledTime: bookingTime || '10:00',
          durationMinutes: 20,
          reason: tr(lang, 'شدّة ومتابعة تقويم أسنان', 'Orthodontic adjustment follow-up'),
        },
        language: lang,
      });
      if (res.bookingConfirmation) {
        setBookingConfirmation(res.bookingConfirmation);
      }
    } catch (err) {
      setBookingConfirmStatus(err instanceof Error ? err.message : tr(lang, 'تعذر إعداد عرض الموعد', 'Booking proposal failed'));
    }
  };

  const handleConfirmBookingOffer = async () => {
    if (!bookingConfirmation?.token) return;
    setBookingConfirmStatus('');
    try {
      const res = await fetch('/api/ai/confirmation', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'AqlanClient' },
        body: JSON.stringify({ token: bookingConfirmation.token, decision: 'confirm' }),
      });
      const json = (await res.json().catch(() => null)) as { message?: string; textSummary?: string } | null;
      if (!res.ok) {
        setBookingConfirmStatus(json?.message || tr(lang, 'تعذر تأكيد الحجز', 'Failed to confirm booking'));
        return;
      }
      setBookingConfirmStatus(
        json?.textSummary || json?.message || tr(lang, 'تم تأكيد حجز الموعد بنجاح في جدول العيادة.', 'Appointment confirmed in clinic schedule.'),
      );
      setBookingConfirmation(null);
    } catch {
      setBookingConfirmStatus(tr(lang, 'تعذر الاتصال بخدمة تأكيد المواعيد', 'Could not reach confirmation endpoint'));
    }
  };

  useEffect(() => {
    if (!open) return;
    if (activeTab === 'audit') {
      void loadLocalAudit();
    } else if (activeTab === 'templates') {
      void loadAdminTasks();
    } else if (activeTab === 'external') {
      void loadUsageLogs();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, activeTab, patient.id, lang]);

  const filteredRefs = useMemo(() => {
    const q = libQuery.trim().toLowerCase();
    return ORTHO_SCIENTIFIC_LIBRARY.filter((ref) => {
      if (libCategory !== 'all' && ref.category !== libCategory) return false;
      if (!q) return true;
      return (
        ref.titleEn.toLowerCase().includes(q) ||
        ref.titleAr.toLowerCase().includes(q) ||
        ref.authors.toLowerCase().includes(q) ||
        ref.summaryAr.toLowerCase().includes(q) ||
        ref.summaryEn.toLowerCase().includes(q) ||
        ref.clinicalIndicationsAr.toLowerCase().includes(q) ||
        ref.source.toLowerCase().includes(q)
      );
    });
  }, [libQuery, libCategory]);

  const handleCopyTemplate = async (id: string, body: string) => {
    try {
      await navigator.clipboard.writeText(body);
      setCopiedTplId(id);
      window.setTimeout(() => setCopiedTplId(null), 1800);
    } catch {
      // Clipboard fallback ignored
    }
  };

  const handleExternalSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = extQuery.trim();
    if (!q || extLoading) return;
    setExtError('');
    setExtAnswer(null);
    setExtLoading(true);
    try {
      const res = await api.aqlanAssistant({
        mode: 'external_educational',
        action: 'general_education',
        query: q,
        language: lang,
      });
      setExtAnswer({
        model: res.model || 'gemini-4-hydrogen',
        answer: res.answer || '',
        promptTokens: res.promptTokens,
        completionTokens: res.completionTokens,
        estimatedTokens: res.estimatedTokens,
        billedCostUsd: res.billedCostUsd ?? null,
      });
      void loadUsageLogs();
    } catch (err) {
      setExtError(err instanceof Error ? err.message : tr(lang, 'تعذر الاستعلام الخارجي', 'External request blocked or failed'));
      void loadUsageLogs();
    } finally {
      setExtLoading(false);
    }
  };

  if (!open) return null;

  const isExternalEnabled = Boolean(externalEnabledServer);

  return (
    <div className="fixed inset-y-0 end-0 z-40 w-full max-w-xl bg-white border-s border-slate-200 shadow-2xl flex flex-col">
      {/* Header */}
      <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200 bg-navy-900 text-white">
        <div className="flex items-center gap-2.5">
          <Sparkles className="w-4 h-4 text-brand-orange shrink-0" />
          <div>
            <h3 className="text-sm font-bold">
              {tr(lang, 'AQLAN AI Assistant — عقلان المساعد الذكي', 'AQLAN AI Assistant — عقلان المساعد الذكي')}
            </h3>
            <p className="text-[11px] text-navy-200">
              {tr(
                lang,
                'محرك محلي موحّد مع العيادة + بحث تعليمي محمي بحاجز صفر بيانات مرضى',
                'Unified clinic local engine + Zero-PHI firewalled educational assistant',
              )}
            </p>
          </div>
        </div>
        <button onClick={onClose} className="p-1.5 hover:bg-navy-800 rounded-lg text-navy-200 hover:text-white">
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* 4-Tab Bar */}
      <div className="px-4 py-2.5 border-b border-slate-200 bg-slate-50 grid grid-cols-4 gap-1 text-[11px]">
        {(
          [
            { id: 'audit', icon: <FileCheck2 className="w-3.5 h-3.5" />, ar: 'فحص السجل', en: 'Case Audit' },
            { id: 'library', icon: <BookOpen className="w-3.5 h-3.5" />, ar: 'المكتبة العلمية', en: 'Library' },
            { id: 'templates', icon: <ClipboardList className="w-3.5 h-3.5" />, ar: 'القوالب والمهام', en: 'Ops & Tools' },
            { id: 'external', icon: <ShieldCheck className="w-3.5 h-3.5" />, ar: 'بحث تعليمي', en: 'Gemini Edu' },
          ] as const
        ).map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => setActiveTab(t.id)}
            className={`inline-flex items-center justify-center gap-1 py-2 px-2 rounded-lg font-semibold transition-colors ${
              activeTab === t.id
                ? 'bg-navy-900 text-white shadow-sm'
                : 'bg-white border border-slate-200 text-slate-700 hover:bg-slate-100'
            }`}
          >
            {t.icon}
            <span className="truncate">{lang === 'ar' ? t.ar : t.en}</span>
          </button>
        ))}
      </div>

      {/* Body */}
      <div className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
        {/* TAB 1: LOCAL DETERMINISTIC COMPLETENESS & CONFLICT AUDIT */}
        {activeTab === 'audit' && (
          <div className="space-y-4">
            <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-xl flex items-start justify-between gap-3">
              <div className="space-y-0.5 text-emerald-950">
                <p className="font-bold flex items-center gap-1.5">
                  <ShieldCheck className="w-4 h-4 text-emerald-700" />
                  <span>{tr(lang, 'محرك محلي 100% — لا تغادر أي بيانات للإنترنت', '100% Local Engine — Zero External Transmission')}</span>
                </p>
                <p className="text-[11px] text-emerald-900">
                  {tr(
                    lang,
                    'يفحص اكتمال السجل وتطابق الجداول الرسمية ويجهّز ملخص التقارير وفق صلاحياتك الحالية.',
                    'Audits completeness, cross-table consistency, and report outlines respecting RBAC.',
                  )}
                </p>
              </div>
              <button
                type="button"
                onClick={() => void loadLocalAudit()}
                disabled={auditLoading}
                className="p-2 bg-white hover:bg-emerald-100 border border-emerald-300 rounded-lg text-emerald-900 shrink-0"
                title={tr(lang, 'تحديث الفحص', 'Refresh Audit')}
              >
                <RefreshCw className={`w-3.5 h-3.5 ${auditLoading ? 'animate-spin' : ''}`} />
              </button>
            </div>

            {blindEntryMode && (
              <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg text-amber-950">
                {tr(
                  lang,
                  'وضع الإدخال الأعمى مفعّل: لا يعرض المساعد الذكي السجلات التاريخية أو التشخيصات السابقة لحماية الخصوصية.',
                  'Blind-Entry Mode active: historical clinical data is withheld by RBAC policy.',
                )}
              </div>
            )}

            {auditError && <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-red-800">{auditError}</div>}

            {auditReport && (
              <div className="space-y-4">
                <div className="p-4 bg-white border border-slate-200 rounded-xl space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="font-bold text-slate-900">{tr(lang, 'نسبة اكتمال ملف التقويم', 'Orthodontic File Completeness')}</span>
                    <span className="text-base font-bold font-mono tabular-nums text-navy-900">
                      {auditReport.scorePct}%
                    </span>
                  </div>
                  <div className="w-full h-2.5 bg-slate-100 rounded-full overflow-hidden">
                    <div
                      className="h-full bg-teal-600 rounded-full transition-all"
                      style={{ width: `${auditReport.scorePct}%` }}
                    />
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-2 text-center">
                    <div className="p-2 bg-slate-50 rounded-lg border border-slate-200">
                      <p className="text-[10px] text-slate-500">{tr(lang, 'تحاليل معتمدة', 'Approved Analyses')}</p>
                      <p className="font-bold font-mono text-sm text-navy-900">{auditReport.approvedCounts.approvedAnalyses}</p>
                    </div>
                    <div className="p-2 bg-slate-50 rounded-lg border border-slate-200">
                      <p className="text-[10px] text-slate-500">{tr(lang, 'جلسات معتمدة', 'Approved Sessions')}</p>
                      <p className="font-bold font-mono text-sm text-navy-900">{auditReport.approvedCounts.approvedSessions}</p>
                    </div>
                    <div className="p-2 bg-slate-50 rounded-lg border border-slate-200">
                      <p className="text-[10px] text-slate-500">{tr(lang, 'التشخيص', 'Diagnosis')}</p>
                      <p className="font-bold text-xs mt-0.5 text-navy-900">
                        {auditReport.approvedCounts.diagnosisApproved ? '✓' : '—'}
                      </p>
                    </div>
                    <div className="p-2 bg-slate-50 rounded-lg border border-slate-200">
                      <p className="text-[10px] text-slate-500">{tr(lang, 'خطة العلاج', 'Plan')}</p>
                      <p className="font-bold text-xs mt-0.5 text-navy-900">
                        {auditReport.approvedCounts.planApproved ? '✓' : '—'}
                      </p>
                    </div>
                  </div>
                </div>

                {/* Cross-Table Data Consistency Check */}
                {conflictAudit && !blindEntryMode && (
                  <div className="p-4 bg-white border border-slate-200 rounded-xl space-y-2">
                    <div className="flex items-center justify-between">
                      <h4 className="font-bold text-slate-900 flex items-center gap-1.5">
                        <GitCompare className="w-4 h-4 text-teal-700" />
                        <span>{tr(lang, 'فحص تطابق الجداول ومصادر الحقيقة', 'Authoritative Source Consistency Check')}</span>
                      </h4>
                      <span className="font-mono text-[10px] text-slate-500">v{conflictAudit.version}</span>
                    </div>
                    {!conflictAudit.hasConflicts ? (
                      <p className="text-emerald-700 font-medium flex items-center gap-1.5">
                        <CheckCircle2 className="w-4 h-4" />
                        <span>
                          {tr(
                            lang,
                            'لا يوجد أي تعارض بين مساحة العمل وجداول الطبيب المسؤول والمواعيد والمالية.',
                            'Zero conflicts between workspace and authoritative clinic tables.',
                          )}
                        </span>
                      </p>
                    ) : (
                      <ul className="space-y-1 text-amber-900">
                        {conflictAudit.conflicts.map((c, idx) => (
                          <li key={idx} className="font-mono text-[11px]">
                            • {c.field}: {c.authoritativeSource} ({c.authoritativeValue})
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}

                {/* Missing Items */}
                <div className="p-4 bg-white border border-slate-200 rounded-xl space-y-2">
                  <h4 className="font-bold text-slate-900 flex items-center gap-1.5">
                    <AlertTriangle className="w-4 h-4 text-amber-600" />
                    <span>{tr(lang, 'النواقص والمتطلبات قبل الاعتماد والعرض', 'Missing Items & Pre-Approval Checklist')}</span>
                  </h4>
                  {(lang === 'ar' ? auditReport.missingItemsAr : auditReport.missingItemsEn).length === 0 ? (
                    <p className="text-emerald-700 font-medium flex items-center gap-1.5">
                      <CheckCircle2 className="w-4 h-4" />
                      <span>{tr(lang, 'جميع السجلات الأساسية مكتملة ومعتمدة.', 'All essential orthodontic records are complete and approved.')}</span>
                    </p>
                  ) : (
                    <ul className="list-disc list-inside space-y-1 text-amber-900">
                      {(lang === 'ar' ? auditReport.missingItemsAr : auditReport.missingItemsEn).map((item, idx) => (
                        <li key={idx}>{item}</li>
                      ))}
                    </ul>
                  )}
                </div>

                {/* Approved Summary + Report Outline Helper */}
                <div className="p-4 bg-slate-50 border border-slate-200 rounded-xl space-y-2.5">
                  <h4 className="font-bold text-slate-900">{tr(lang, 'الملخص المعتمد للتشخيص والتقارير', 'Clinician-Approved Summary & Report Draft')}</h4>
                  <ul className="space-y-1 text-slate-800 leading-relaxed">
                    {(lang === 'ar' ? auditReport.approvedSummaryAr : auditReport.approvedSummaryEn).map((line, idx) => (
                      <li key={idx}>• {line}</li>
                    ))}
                  </ul>
                  {reportOutline && !blindEntryMode && (
                    <pre className="whitespace-pre-wrap font-sans text-[11px] bg-white p-2.5 rounded-lg border border-slate-200 text-slate-700">
                      {lang === 'ar' ? reportOutline.bodyAr : reportOutline.bodyEn}
                    </pre>
                  )}
                  {canEditDiagnosis && !blindEntryMode && (
                    <button
                      type="button"
                      onClick={() =>
                        onApplyDraftToInterpretation(
                          (lang === 'ar' ? auditReport.approvedSummaryAr : auditReport.approvedSummaryEn).join('\n'),
                        )
                      }
                      className="w-full py-2 px-3 bg-navy-900 hover:bg-navy-800 text-white rounded-lg font-semibold text-xs"
                    >
                      {tr(lang, 'إدراج الملخص المعتمد في مسودة التفسير السريري', 'Insert Approved Summary into Diagnosis Draft')}
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        {/* TAB 2: SCIENTIFIC LITERATURE LIBRARY */}
        {activeTab === 'library' && (
          <div className="space-y-3">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute start-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={libQuery}
                onChange={(e) => setLibQuery(e.target.value)}
                placeholder={tr(lang, 'ابحث بالمؤلف أو التحليل (Proffit, Bolton, Moyers, Steiner...)', 'Search author, analysis, or indication (Proffit, Bolton, Steiner...)')}
                className="w-full ps-9 pe-3 py-2 border border-slate-300 rounded-lg text-xs"
              />
            </div>

            <div className="flex flex-wrap gap-1.5">
              {(
                [
                  { id: 'all', ar: 'الكل', en: 'All' },
                  { id: 'diagnostics', ar: 'مراجع أساسية', en: 'Diagnostics' },
                  { id: 'cephalometrics', ar: 'سيفالومتري', en: 'Ceph' },
                  { id: 'cast_bolton', ar: 'النماذج وبولتون', en: 'Cast/Bolton' },
                  { id: 'mixed_dentition', ar: 'المختلطة', en: 'Mixed' },
                  { id: 'biomechanics', ar: 'الميكانيكا', en: 'Biomechanics' },
                  { id: 'retention', ar: 'التثبيت', en: 'Retention' },
                ] as const
              ).map((cat) => (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => setLibCategory(cat.id)}
                  className={`px-2.5 py-1 rounded-md text-[11px] font-medium ${
                    libCategory === cat.id
                      ? 'bg-navy-900 text-white'
                      : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                  }`}
                >
                  {lang === 'ar' ? cat.ar : cat.en}
                </button>
              ))}
            </div>

            <div className="space-y-2.5">
              {filteredRefs.map((ref) => (
                <div key={ref.id} className="p-3.5 bg-white border border-slate-200 rounded-xl space-y-1.5">
                  <div className="flex items-start justify-between gap-2">
                    <h4 className="font-bold text-slate-900 leading-snug">
                      {lang === 'ar' ? ref.titleAr : ref.titleEn}
                    </h4>
                    <span className="font-mono text-[10px] px-2 py-0.5 bg-navy-50 text-navy-800 rounded shrink-0">
                      {ref.year}
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-600 font-medium">
                    {ref.authors} — <span className="italic">{ref.source}</span>
                  </p>
                  <p className="text-[11px] text-slate-700 leading-relaxed">
                    {lang === 'ar' ? ref.summaryAr : ref.summaryEn}
                  </p>
                  {lang === 'ar' && (
                    <p className="text-[10px] text-teal-800 font-medium">{ref.clinicalIndicationsAr}</p>
                  )}
                  <div className="flex items-center justify-between pt-1 text-[10px] text-slate-500 font-mono">
                    <span className="truncate">{ref.urlOrDoi}</span>
                    {ref.urlOrDoi.startsWith('http') && (
                      <a
                        href={ref.urlOrDoi}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-teal-700 hover:underline font-sans font-semibold shrink-0"
                      >
                        <span>{tr(lang, 'المرجع', 'Reference')}</span>
                        <ExternalLink className="w-3 h-3" />
                      </a>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* TAB 3: CLINIC NAVIGATION, RBAC SEARCH, GOVERNED APPOINTMENT BOOKING & TEMPLATES */}
        {activeTab === 'templates' && (
          <div className="space-y-4">
            {/* Authorized Patient Search & Screen Navigation */}
            <div className="p-4 bg-white border border-slate-200 rounded-xl space-y-2.5">
              <h4 className="font-bold text-slate-900 flex items-center gap-1.5">
                <Compass className="w-4 h-4 text-teal-700" />
                <span>{tr(lang, 'البحث المصرّح به والتنقل الذكي بين الشاشات', 'Authorized Case Search & Screen Navigation')}</span>
              </h4>
              <form onSubmit={handleAssistantSearchAndNav} className="flex gap-2">
                <input
                  type="text"
                  value={assistantSearchQuery}
                  onChange={(e) => setAssistantSearchQuery(e.target.value)}
                  placeholder={tr(lang, 'اسم مريض، رقم ملف، أو شاشة (مواعيد / تقويم)...', 'Patient name, file #, or screen (appointments / ortho)...')}
                  className="flex-1 px-3 py-1.5 border border-slate-300 rounded-lg text-xs"
                />
                <button
                  type="submit"
                  className="px-3 py-1.5 bg-navy-900 hover:bg-navy-800 text-white rounded-lg font-semibold text-xs"
                >
                  {tr(lang, 'بحث / فتح', 'Go')}
                </button>
              </form>
              {navTarget && (
                <a
                  href={navTarget.href}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-teal-50 border border-teal-200 text-teal-900 rounded-lg font-semibold text-xs hover:bg-teal-100"
                >
                  <span>{lang === 'ar' ? navTarget.labelAr : navTarget.labelEn}</span>
                  <ExternalLink className="w-3 h-3" />
                </a>
              )}
              {searchResults.length > 0 && (
                <div className="space-y-1 pt-1">
                  {searchResults.map((r) => (
                    <a
                      key={r.caseId}
                      href={r.href}
                      className="flex items-center justify-between px-2.5 py-1.5 bg-slate-50 hover:bg-slate-100 border border-slate-200 rounded-lg text-xs"
                    >
                      <span className="font-semibold text-slate-900">{r.fullName}</span>
                      <span className="font-mono text-[11px] text-slate-500">
                        {r.caseNumber} · {r.phase}
                      </span>
                    </a>
                  ))}
                </div>
              )}
            </div>

            {/* Governed Next-Appointment Booking Helper (HMAC Confirmation Required) */}
            <div className="p-4 bg-white border border-slate-200 rounded-xl space-y-2.5">
              <h4 className="font-bold text-slate-900 flex items-center gap-1.5">
                <CalendarPlus className="w-4 h-4 text-teal-700" />
                <span>{tr(lang, 'مساعد حجز موعد المتابعة (بتأكيد صريح)', 'Governed Follow-Up Appointment Helper')}</span>
              </h4>
              <form onSubmit={handlePrepareBooking} className="grid grid-cols-3 gap-2">
                <input
                  type="date"
                  value={bookingDate}
                  onChange={(e) => setBookingDate(e.target.value)}
                  className="px-2.5 py-1.5 border border-slate-300 rounded-lg text-xs"
                />
                <input
                  type="time"
                  value={bookingTime}
                  onChange={(e) => setBookingTime(e.target.value)}
                  className="px-2.5 py-1.5 border border-slate-300 rounded-lg text-xs"
                />
                <button
                  type="submit"
                  disabled={!bookingDate}
                  className="px-3 py-1.5 bg-teal-700 hover:bg-teal-800 disabled:opacity-45 text-white rounded-lg font-semibold text-xs"
                >
                  {tr(lang, 'اقتراح الحجز', 'Propose')}
                </button>
              </form>
              {bookingConfirmation && (
                <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg space-y-2 text-amber-950">
                  <p className="text-[11px] leading-relaxed">
                    {lang === 'ar' ? bookingConfirmation.summaryAr : bookingConfirmation.summaryEn}
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => void handleConfirmBookingOffer()}
                      className="px-3 py-1.5 bg-emerald-700 hover:bg-emerald-800 text-white rounded-md font-semibold text-xs"
                    >
                      {tr(lang, 'تأكيد الحجز الآن', 'Confirm Booking')}
                    </button>
                    <a
                      href={bookingConfirmation.bookingHref}
                      className="px-3 py-1.5 bg-white border border-amber-300 text-amber-900 rounded-md font-semibold text-xs"
                    >
                      {tr(lang, 'مراجعة في جدول المواعيد', 'Open Schedule')}
                    </a>
                  </div>
                </div>
              )}
              {bookingConfirmStatus && (
                <p className="text-[11px] text-teal-900 font-medium">{bookingConfirmStatus}</p>
              )}
            </div>

            {/* Live Clinic Admin Summary */}
            {adminTasks && (
              <div className="p-4 bg-navy-50 border border-navy-200 rounded-xl space-y-2.5">
                <div className="flex items-center justify-between">
                  <h4 className="font-bold text-navy-900">
                    {tr(lang, 'ملخص مهام العيادة والاعتمادات المعلّقة اليوم', 'Today Clinic Operations & Pending Approvals')}
                  </h4>
                  <button
                    type="button"
                    onClick={() => void loadAdminTasks()}
                    className="p-1.5 bg-white hover:bg-navy-100 border border-navy-200 rounded-md text-navy-700"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${tasksLoading ? 'animate-spin' : ''}`} />
                  </button>
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-center">
                  <div className="p-2 bg-white rounded-lg border border-navy-200">
                    <p className="text-[10px] text-slate-500">{tr(lang, 'زيارات اليوم', 'Today Visits')}</p>
                    <p className="font-bold font-mono text-sm text-navy-900">{adminTasks.todayVisitsTotal}</p>
                  </div>
                  <div className="p-2 bg-white rounded-lg border border-navy-200">
                    <p className="text-[10px] text-slate-500">{tr(lang, 'قائمة الانتظار', 'Waiting')}</p>
                    <p className="font-bold font-mono text-sm text-amber-700">{adminTasks.waitingCount}</p>
                  </div>
                  <div className="p-2 bg-white rounded-lg border border-navy-200">
                    <p className="text-[10px] text-slate-500">{tr(lang, 'على الكرسي', 'In Chair')}</p>
                    <p className="font-bold font-mono text-sm text-teal-700">{adminTasks.inChairCount}</p>
                  </div>
                  <div className="p-2 bg-white rounded-lg border border-navy-200">
                    <p className="text-[10px] text-slate-500">{tr(lang, 'تشخيصات بانتظار الاعتماد', 'Pending Diagnosis')}</p>
                    <p className="font-bold font-mono text-sm text-navy-900">{adminTasks.pendingDiagnosisApprovals}</p>
                  </div>
                  <div className="p-2 bg-white rounded-lg border border-navy-200">
                    <p className="text-[10px] text-slate-500">{tr(lang, 'خطط بانتظار الاعتماد', 'Pending Plans')}</p>
                    <p className="font-bold font-mono text-sm text-navy-900">{adminTasks.pendingPlanApprovals}</p>
                  </div>
                  <div className="p-2 bg-white rounded-lg border border-navy-200">
                    <p className="text-[10px] text-slate-500">{tr(lang, 'شدّات غير مقفلة', 'Unlocked Sessions')}</p>
                    <p className="font-bold font-mono text-sm text-navy-900">{adminTasks.pendingDraftSessions}</p>
                  </div>
                </div>
              </div>
            )}

            {/* Bilingual Templates */}
            <div className="space-y-2.5">
              <h4 className="font-bold text-slate-900">
                {tr(lang, 'قوالب جاهزة ثنائية اللغة (تعمل محليًا دون إنترنت)', 'Offline-Ready Bilingual Templates')}
              </h4>
              {AQLAN_LOCAL_TEMPLATES.map((tpl) => {
                const body = lang === 'ar' ? tpl.bodyAr : tpl.bodyEn;
                const copied = copiedTplId === tpl.id;
                return (
                  <div key={tpl.id} className="p-3.5 bg-white border border-slate-200 rounded-xl space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-bold text-slate-900">{lang === 'ar' ? tpl.titleAr : tpl.titleEn}</span>
                      <button
                        type="button"
                        onClick={() => void handleCopyTemplate(tpl.id, body)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 bg-slate-100 hover:bg-slate-200 text-slate-800 rounded-md text-[11px] font-semibold"
                      >
                        {copied ? <Check className="w-3 h-3 text-emerald-700" /> : <Copy className="w-3 h-3" />}
                        <span>{copied ? tr(lang, 'تم النسخ', 'Copied') : tr(lang, 'نسخ القالب', 'Copy')}</span>
                      </button>
                    </div>
                    <pre className="whitespace-pre-wrap font-sans text-[11px] text-slate-700 bg-slate-50 p-2.5 rounded-lg border border-slate-100 leading-relaxed">
                      {body}
                    </pre>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* TAB 4: OPT-IN EXTERNAL GEMINI EDUCATIONAL / ADMIN ASSISTANT (ZERO-PHI FIREWALL) */}
        {activeTab === 'external' && (
          <div className="space-y-4">
            {/* Hard Privacy Firewall Banner */}
            <div className="p-3.5 bg-amber-50 border border-amber-300 rounded-xl space-y-1.5 text-amber-950">
              <div className="flex items-center justify-between gap-2">
                <span className="font-bold inline-flex items-center gap-1.5">
                  <ShieldAlert className="w-4 h-4 text-amber-700" />
                  <span>{tr(lang, 'حاجز خصوصية صارم — صفر بيانات مرضى (Zero-PHI)', 'Hard Zero-PHI Privacy Firewall')}</span>
                </span>
                <span
                  className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                    isExternalEnabled ? 'bg-emerald-100 text-emerald-900' : 'bg-slate-200 text-slate-700'
                  }`}
                >
                  {isExternalEnabled ? tr(lang, 'مفعّل من المالك', 'Owner Enabled') : tr(lang, 'معطّل افتراضيًا', 'Disabled by Default')}
                </span>
              </div>
              <p className="text-[11px] leading-relaxed">
                {tr(
                  lang,
                  'هذا المحرك مخصّص فقط للبحث التعليمي التقويمي العام والإدارة التشغيلية (مثل بروتوكولات الأسلاك أو مراجع Bolton/Moyers أو تنظيم العيادة). يمنع الخادم تلقائيًا أي نص يحتوي على اسم مريض أو رقم حالة أو رقم هاتف أو هوية أو صور/أشعة.',
                  'Strictly for general orthodontic education & clinic administration (e.g., archwire biomechanics, Bolton/Moyers references, workflow templates). The server firewall automatically rejects any patient names, case numbers, phones, IDs, or clinical photos.',
                )}
              </p>
              {!isExternalEnabled && (
                <p className="text-[11px] font-semibold text-amber-900">
                  {tr(
                    lang,
                    'لتفعيله، يمكن للمالك فقط تفعيل خيار «المساعد التعليمي الخارجي عبر Gemini» من الإعدادات ← الإدارة.',
                    'Only the clinic owner can enable External Educational Gemini in Admin Settings.',
                  )}
                </p>
              )}
            </div>

            <form onSubmit={handleExternalSubmit} className="space-y-2.5">
              <textarea
                rows={3}
                value={extQuery}
                disabled={!isExternalEnabled || extLoading}
                onChange={(e) => setExtQuery(e.target.value)}
                placeholder={tr(
                  lang,
                  'مثال تعليمي آمن: ما الفرق العلمي بين تحليل Moyers و Tanaka-Johnston في الأسنان المختلطة؟',
                  'Safe educational example: Compare clinical indications of Moyers vs Tanaka-Johnston in mixed dentition.',
                )}
                className="w-full px-3 py-2.5 border border-slate-300 rounded-lg text-xs disabled:bg-slate-100"
              />
              <button
                type="submit"
                disabled={!isExternalEnabled || extLoading || !extQuery.trim()}
                className="w-full py-2.5 px-4 bg-navy-900 hover:bg-navy-800 disabled:opacity-45 text-white font-semibold rounded-lg inline-flex items-center justify-center gap-2"
              >
                {extLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-3.5 h-3.5 text-brand-orange" />}
                <span>{tr(lang, 'إرسال استفسار تعليمي/إداري عام', 'Send General Educational / Admin Query')}</span>
              </button>
            </form>

            {extError && (
              <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-red-900 text-xs">{extError}</div>
            )}

            {extAnswer && (
              <div className="p-4 bg-slate-50 border border-slate-200 rounded-xl space-y-2">
                <div className="flex items-center justify-between text-[10px] font-mono text-slate-500">
                  <span>Model: {extAnswer.model}</span>
                  <span>
                    {extAnswer.estimatedTokens ?? 0} tokens (in:{extAnswer.promptTokens ?? 0} / out:{extAnswer.completionTokens ?? 0})
                    {extAnswer.billedCostUsd != null ? ` · $${extAnswer.billedCostUsd.toFixed(5)}` : ''}
                  </span>
                </div>
                <div className="whitespace-pre-wrap text-slate-800 leading-relaxed">{extAnswer.answer}</div>
              </div>
            )}

            {/* Usage & Firewall Audit Log — restricted to Owner / Privacy Admins */}
            {canViewUsageLogs && (
              <div className="pt-2 border-t border-slate-200 space-y-2">
                <div className="flex items-center justify-between">
                  <h4 className="font-bold text-slate-900">
                    {tr(lang, 'سجل الاستخدام وحاجز الخصوصية (للمالك فقط)', 'AI Usage & Firewall Audit Log (Owner Only)')}
                  </h4>
                  <button
                    type="button"
                    onClick={() => void loadUsageLogs()}
                    className="text-[11px] text-teal-700 hover:underline font-medium"
                  >
                    {tr(lang, 'تحديث', 'Refresh')}
                  </button>
                </div>
                {usageLogs.length === 0 ? (
                  <p className="text-[11px] text-slate-500">{tr(lang, 'لا توجد سجلات استخدام بعد.', 'No usage logs yet.')}</p>
                ) : (
                  <div className="space-y-1.5 max-h-48 overflow-y-auto pe-1">
                    {usageLogs.slice(0, 15).map((log) => (
                      <div
                        key={log.id}
                        className={`p-2 rounded-lg border text-[11px] flex flex-wrap items-center justify-between gap-1 ${
                          log.blockedByFirewall
                            ? 'bg-red-50 border-red-200 text-red-900'
                            : 'bg-white border-slate-200 text-slate-700'
                        }`}
                      >
                        <div className="min-w-0">
                          <span className="font-semibold">{log.actorName}</span> ·{' '}
                          <span className="font-mono text-[10px]">{log.mode}</span>
                          {log.blockedByFirewall && (
                            <span className="ms-1 font-bold text-red-700">
                              [{tr(lang, 'محجوب بحاجز الخصوصية', 'PHI Blocked')}]
                            </span>
                          )}
                        </div>
                        <span className="font-mono text-[10px] text-slate-500">
                          {log.estimatedTokens}t · {log.timestamp.slice(11, 19)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

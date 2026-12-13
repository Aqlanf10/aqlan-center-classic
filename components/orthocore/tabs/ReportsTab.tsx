"use client";

import React, { useEffect, useMemo, useState } from 'react';
import { clinicTodayYmd } from "@/lib/clinicZone";
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  CheckSquare,
  Download,
  FileText,
  Globe,
  Presentation,
  Printer,
  RotateCcw,
  ShieldCheck,
  ShieldOff,
} from 'lucide-react';
import { ClinicSettings, Language, PatientCase } from "@/lib/orthocore/types";
import { STAGE_LABELS, tr } from "@/lib/orthocore/translations";
import { DEFAULT_SLIDES, PresentationSlideConfig, exportCaseToPowerPoint } from "@/lib/orthocore/pptxExport";
import { syncAutoProblems } from "@/lib/orthocore/problemExtractor";
import { scrubCaseForAnonymizedExport } from "@/lib/orthocore/aqlanAiEngine";
import {
  evaluateDocumentFinality,
  filterCaseToOfficiallyApprovedOnly,
  isAnalysisOfficiallyApproved,
  isSessionOfficiallyApproved,
} from "@/lib/orthocore/approvalGovernance";
import type { OrthoPermissionKey } from "@/lib/orthocore/orthoPermissions";
import { api } from "@/lib/orthocore/clientApi";

interface ReportsTabProps {
  patient: PatientCase;
  settings: ClinicSettings;
  lang: Language;
  actorName: string;
  orthoPerms?: Partial<Record<OrthoPermissionKey, boolean>>;
  onChange: (next: PatientCase, timelineMsg?: { ar: string; en: string }) => void;
  onOpenPrintView?: (opts: {
    anonymize?: boolean;
    approvedOnly?: boolean;
    excludeInternalNotes?: boolean;
    selectedMediaIds?: string[];
    customNarrativeTitle?: string;
    customNarrativeBody?: string;
  }) => void;
}

type ReportType = 'initial' | 'diagnosis_plan' | 'progress' | 'referral' | 'completion_retention';

export function filterPatientToApprovedOnly(patient: PatientCase, lang: Language): PatientCase {
  return filterCaseToOfficiallyApprovedOnly(patient, lang);
}

function buildReportText(
  patient: PatientCase,
  settings: ClinicSettings,
  type: ReportType,
  lang: Language,
  anonymize: boolean,
  approvedOnly: boolean,
): string {
  const clinic = lang === 'ar' ? settings.clinicNameAr : settings.clinicNameEn;
  const pName = anonymize ? `[${patient.caseNumber}]` : `${patient.fullName} (${patient.caseNumber})`;
  const stage = lang === 'ar' ? STAGE_LABELS[patient.stage].ar : STAGE_LABELS[patient.stage].en;
  const statusBanner = approvedOnly
    ? tr(lang, '[وضع السجلات المعتمدة فقط — المسودات غير المعتمدة مستبعدة]', '[Approved Records Only — Unapproved Drafts Excluded]')
    : tr(lang, '[مسودة شاملة تتضمن سجلات قيد المراجعة — ليست نهائية]', '[Draft Preview Including Unapproved Records — Not Final]');

  if (type === 'initial') {
    return (
      `${clinic}\n${statusBanner}\n${tr(lang, 'تقرير الزيارة الأولى والاستبيان', 'Initial Consultation Report')}\n` +
      `${tr(lang, 'المريض:', 'Patient:')} ${pName} · ${tr(lang, 'الطبيب:', 'Clinician:')} ${patient.assignedDoctor}\n\n` +
      `${tr(lang, 'الشكوى الرئيسية:', 'Chief Complaint:')}\n${patient.chiefComplaintPatientWords}\n\n` +
      `${tr(lang, 'التوقعات:', 'Expectations:')}\n${patient.patientExpectations}\n\n` +
      `${tr(lang, 'التاريخ الطبي:', 'Medical History:')} ${patient.questionnaire.medicalHistory.value || patient.questionnaire.medicalHistory.status}\n` +
      `${tr(lang, 'الحساسية:', 'Allergies:')} ${patient.questionnaire.allergies.value || patient.questionnaire.allergies.status}\n` +
      `${tr(lang, 'ملاحظات الفحص الأولي:', 'Initial Exam Summary:')} ${patient.clinicalExam.extraoral.profile.value} · Overjet: ${patient.clinicalExam.intraoral.overjetMm.value}`
    );
  }
  if (type === 'diagnosis_plan') {
    const syncedProblems = approvedOnly && !patient.diagnosis.approvedBy ? [] : syncAutoProblems(patient, lang).nextProblems;
    return (
      `${clinic}\n${statusBanner}\n${tr(lang, 'تقرير التشخيص وخطة العلاج المعتمدة', 'Diagnosis & Treatment Plan Report')}\n` +
      `${tr(lang, 'المريض:', 'Patient:')} ${pName} · ${tr(lang, 'المرحلة:', 'Stage:')} ${stage}\n\n` +
      `${tr(lang, 'النتائج المسجلة:', 'Objective Findings:')}\n${patient.diagnosis.objectiveFindingsSummary}\n\n` +
      `${tr(lang, 'التشخيص السريري:', 'Clinical Interpretation:')}\n${patient.diagnosis.clinicalInterpretation}\n\n` +
      `${tr(lang, 'قائمة المشكلات:', 'Problem List:')}\n` +
      (syncedProblems.length > 0
        ? syncedProblems.map((p, i) => `${i + 1}. ${p.title} (${p.priority})`).join('\n')
        : tr(lang, '— لا توجد مشكلات معتمدة بعد —', '— No approved problem list items yet —')) +
      `\n\n${tr(lang, 'الخطة المختارة والمدة التقديرية:', 'Selected Plan & Est. Duration:')} ${patient.treatmentPlan.estimatedDurationMonths ?? '—'} ${tr(lang, 'شهراً', 'months')}\n` +
      `${tr(lang, 'الميكانيكا العلاجية:', 'Mechanotherapy:')} ${patient.treatmentPlan.mechanotherapy.bracketSlot}`
    );
  }
  if (type === 'progress') {
    return (
      `${clinic}\n${statusBanner}\n${tr(lang, 'تقرير تقدم العلاج والشدات', 'Treatment Progress Report')}\n` +
      `${tr(lang, 'المريض:', 'Patient:')} ${pName} · ${tr(lang, 'عدد الجلسات المدرجة:', 'Included Sessions:')} ${patient.sessions.length}\n\n` +
      (patient.sessions.length > 0
        ? patient.sessions
            .slice(0, 8)
            .map((s) => `#${s.visitNumber} (${s.date}): ${s.proceduresDone} | U:${s.archwireUpper} L:${s.archwireLower}`)
            .join('\n')
        : tr(lang, '— لا توجد جلسات شدّة معتمدة بعد —', '— No approved adjustment sessions yet —'))
    );
  }
  if (type === 'referral') {
    return (
      `${clinic}\n${statusBanner}\n${tr(lang, 'خطاب إحالة تخصصية', 'Specialist Referral Letter')}\n` +
      `${tr(lang, 'المريض:', 'Patient:')} ${pName}\n` +
      `${tr(lang, 'سبب الإحالة / التخصص المطلوب:', 'Referral Reason / Requested Consult:')}\n${patient.treatmentPlan.referrals.join(' · ') || tr(lang, 'تقييم تخصصي مشترك', 'Interdisciplinary Consultation')}\n\n` +
      `${tr(lang, 'ملخص الحالة:', 'Clinical Summary:')}\n${patient.diagnosis.objectiveFindingsSummary}`
    );
  }
  return (
    `${clinic}\n${statusBanner}\n${tr(lang, 'تقرير إنهاء العلاج والتثبيت', 'Completion & Retention Report')}\n` +
    `${tr(lang, 'المريض:', 'Patient:')} ${pName}\n` +
    `${tr(lang, 'تاريخ إزالة الأجهزة:', 'Debond Date:')} ${patient.retention.debondDate || '—'}\n` +
    `${tr(lang, 'النتائج النهائية:', 'Final Outcomes:')}\n${patient.retention.finalOutcomeVsGoals || '—'}\n` +
    `${tr(lang, 'المثبت العلوي:', 'Upper Retainer:')} ${patient.retention.upperRetainerType}\n` +
    `${tr(lang, 'المثبت السفلي:', 'Lower Retainer:')} ${patient.retention.lowerRetainerType}\n` +
    `${tr(lang, 'تعليمات الارتداء:', 'Wear Protocol:')} ${patient.retention.wearProtocol}`
  );
}

export const ReportsTab: React.FC<ReportsTabProps> = ({
  patient,
  settings,
  lang,
  actorName,
  orthoPerms,
  onChange,
  onOpenPrintView,
}) => {
  const hasPerm = (key: OrthoPermissionKey, fallback: boolean): boolean => {
    if (!orthoPerms || !(key in orthoPerms)) return fallback;
    return Boolean(orthoPerms[key]);
  };

  // Fail-closed RBAC: missing permissions matrix must NEVER grant export, print, presentation, or approval abilities.
  const canCreatePresentation = hasPerm('ortho.presentation.create', false);
  const canAnonymize = hasPerm('ortho.presentation.anonymize', false);
  const canExportIdentifiable = hasPerm('ortho.report.export', false);
  const canPrint = hasPerm('ortho.report.print', false);
  const canExport = hasPerm('ortho.report.export', false);
  const canApproveDiagnosis = hasPerm('ortho.diagnosis.approve', false);

  const [reportType, setReportType] = useState<ReportType>('diagnosis_plan');
  const [approvedOnly, setApprovedOnly] = useState(true);
  const [anonymize, setAnonymize] = useState(() => !canExportIdentifiable && canAnonymize);
  const [excludeInternalNotes, setExcludeInternalNotes] = useState(true);
  const [reportText, setReportText] = useState('');
  const [exportError, setExportError] = useState('');
  const [exportNotice, setExportNotice] = useState('');

  const [slides, setSlides] = useState<PresentationSlideConfig[]>(DEFAULT_SLIDES);
  const [pptxLang, setPptxLang] = useState<Language>(lang);
  const [selectedMediaIds, setSelectedMediaIds] = useState<string[]>(() =>
    patient.media.filter((m) => m.mediaKind === 'photo' || m.mediaKind === 'radiograph').map((m) => m.id),
  );
  const [exportingPptx, setExportingPptx] = useState(false);

  const effectiveExcludeInternalNotes = anonymize || excludeInternalNotes;

  const finality = useMemo(
    () => evaluateDocumentFinality(patient, approvedOnly, lang),
    [patient, approvedOnly, lang],
  );

  const effectivePatient = useMemo(() => {
    const approvedFiltered = approvedOnly ? filterPatientToApprovedOnly(patient, lang) : patient;
    return anonymize ? scrubCaseForAnonymizedExport(approvedFiltered).scrubbedPatient : approvedFiltered;
  }, [approvedOnly, anonymize, patient, lang]);

  const approvedAnalysesCount = patient.analyses.filter((a) => isAnalysisOfficiallyApproved(a)).length;
  const approvedSessionsCount = patient.sessions.filter((s) => isSessionOfficiallyApproved(s)).length;

  // Anonymized exports must strictly exclude all clinical photos/media (never rely on eyeMaskApplied flag alone).
  const effectiveMediaIds = useMemo(() => {
    if (anonymize) return [];
    return selectedMediaIds;
  }, [anonymize, selectedMediaIds]);

  useEffect(() => {
    setSelectedMediaIds(
      patient.media.filter((m) => m.mediaKind === 'photo' || m.mediaKind === 'radiograph').map((m) => m.id),
    );
  }, [patient.id, patient.media.length]);

  const generatedReport = useMemo(
    () => buildReportText(effectivePatient, settings, reportType, lang, anonymize, approvedOnly),
    [effectivePatient, settings, reportType, lang, anonymize, approvedOnly],
  );
  // Saving a snapshot changes the workspace object but does not change its report
  // template. Keep the clinician's text available for printing that same snapshot.
  useEffect(() => {
    setReportText(generatedReport);
  }, [patient.id, reportType, anonymize, approvedOnly, lang, generatedReport]);

  const moveSlide = (index: number, dir: -1 | 1) => {
    const next = [...slides];
    const target = index + dir;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target], next[index]];
    setSlides(next);
  };

  const handleSaveReport = () => {
    onChange(
      {
        ...patient,
        customReports: [
          {
            id: `rep-${Date.now()}`,
            reportType,
            title: `${reportType} (${clinicTodayYmd()})`,
            body: reportText,
            createdAt: new Date().toISOString(),
            createdBy: actorName,
          },
          ...patient.customReports,
        ],
      },
      { ar: `حفظ تقرير سريري (${reportType})`, en: `Saved clinical report (${reportType})` },
    );
  };

  const handleExportPptx = async () => {
    if (!canCreatePresentation) return;
    setExportError('');
    setExportNotice('');
    setExportingPptx(true);
    try {
      await api.auditPresentationExport({
        patientId: patient.id,
        format: 'pptx',
        anonymized: anonymize,
        approvedOnly,
        selectedMediaIds: effectiveMediaIds,
        eyeMaskApplied: false,
      });
      await exportCaseToPowerPoint({
        patient,
        settings,
        lang: pptxLang,
        slides,
        selectedMediaIds: effectiveMediaIds,
        anonymize,
        approvedOnly,
        excludeInternalNotes: effectiveExcludeInternalNotes,
      });
      setExportNotice(
        tr(
          lang,
          approvedOnly
            ? 'تم تصدير عرض الحالة (.pptx) بالسجلات المعتمدة فقط وتوثيق العملية في سجل التدقيق.'
            : 'تم تصدير مسودة عرض الحالة (.pptx) وتوثيق العملية في سجل التدقيق.',
          approvedOnly
            ? 'Exported Case Presentation (.pptx) with Approved Records Only and logged to audit trail.'
            : 'Exported Draft Case Presentation (.pptx) and logged to audit trail.',
        ),
      );
    } catch (err) {
      setExportError(err instanceof Error ? err.message : tr(lang, 'تعذر تصدير العرض التقديمي', 'Presentation export failed'));
    } finally {
      setExportingPptx(false);
    }
  };

  const handlePrintPdf = async () => {
    if (!canPrint) return;
    setExportError('');
    try {
      await api.auditPresentationExport({
        patientId: patient.id,
        format: 'pdf',
        preview: Boolean(onOpenPrintView),
        anonymized: anonymize,
        approvedOnly,
        selectedMediaIds: effectiveMediaIds,
        eyeMaskApplied: false,
      });
      if (onOpenPrintView) {
        const titles: Record<ReportType, { ar: string; en: string }> = {
          initial: { ar: 'تقرير الزيارة الأولى والاستبيان', en: 'Initial Consultation Report' },
          diagnosis_plan: { ar: 'تقرير التشخيص وخطة العلاج المعتمدة', en: 'Diagnosis & Treatment Plan Report' },
          progress: { ar: 'تقرير تقدم العلاج والشدات', en: 'Treatment Progress Report' },
          referral: { ar: 'خطاب إحالة تخصصية', en: 'Specialist Referral Letter' },
          completion_retention: { ar: 'تقرير إنهاء العلاج والتثبيت', en: 'Completion & Retention Report' },
        };
        onOpenPrintView({
          anonymize,
          approvedOnly,
          excludeInternalNotes: effectiveExcludeInternalNotes,
          selectedMediaIds: effectiveMediaIds,
          customNarrativeTitle: lang === 'ar' ? titles[reportType].ar : titles[reportType].en,
          customNarrativeBody: reportText,
        });
      } else {
        window.print();
      }
    } catch (err) {
      setExportError(err instanceof Error ? err.message : tr(lang, 'تعذر الطباعة وفق الصلاحيات الحالية', 'Print blocked by permissions'));
    }
  };

  const handleExportPatientJson = async () => {
    if (!canExport) return;
    setExportError('');
    try {
      await api.auditPresentationExport({
        patientId: patient.id,
        format: 'print',
        anonymized: anonymize,
        approvedOnly,
        selectedMediaIds: effectiveMediaIds,
        eyeMaskApplied: false,
      });
      const exportPayload = anonymize
        ? { ...effectivePatient, media: [] }
        : effectivePatient;
      const blob = new Blob([JSON.stringify(exportPayload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${effectivePatient.caseNumber}_${approvedOnly ? 'approved' : 'draft'}${anonymize ? '_anonymized' : ''}_record.json`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setExportError(err instanceof Error ? err.message : tr(lang, 'تعذر تصدير الملف', 'Export denied'));
    }
  };

  return (
    <div className="space-y-6">
      {/* Governance & Approval Summary Bar */}
      <div className="bg-navy-50 border border-navy-200 rounded-xl p-4 space-y-2.5 no-print">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs font-bold text-navy-900">
            <ShieldCheck className="w-4 h-4 text-teal-700" />
            <span>{tr(lang, 'حوكمة تصدير التقارير وعرض الحالة (Case Presentation)', 'Clinical Export & Case Presentation Governance')}</span>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono tabular-nums text-navy-700">
            <span>
              {tr(lang, 'التحاليل المعتمدة:', 'Approved Analyses:')} {approvedAnalysesCount}/{patient.analyses.length}
            </span>
            <span>·</span>
            <span>
              {tr(lang, 'الجلسات المعتمدة:', 'Approved Sessions:')} {approvedSessionsCount}/{patient.sessions.length}
            </span>
            <span>·</span>
            <span>
              {tr(lang, 'التشخيص:', 'Diagnosis:')}{' '}
              {patient.diagnosis.approvedBy ? tr(lang, 'معتمد ✓', 'Approved ✓') : tr(lang, 'مسودة', 'Draft')}
            </span>
            <span>·</span>
            <span>
              {tr(lang, 'الخطة:', 'Plan:')}{' '}
              {patient.treatmentPlan.approvedBy ? tr(lang, 'معتمدة ✓', 'Approved ✓') : tr(lang, 'مسودة', 'Draft')}
            </span>
          </div>
        </div>

        {/* Shared Export Controls */}
        <div className="flex flex-wrap items-center justify-between gap-4 pt-2 border-t border-navy-200/70">
          <div className="flex flex-wrap items-center gap-4 text-xs">
            <label className="inline-flex items-center gap-2 cursor-pointer font-semibold text-teal-900">
              <input
                type="checkbox"
                checked={approvedOnly}
                disabled={!canApproveDiagnosis && approvedOnly}
                onChange={(e) => setApprovedOnly(e.target.checked)}
                className="accent-teal-700"
              />
              <span>
                {tr(
                  lang,
                  'تصدير السجلات المعتمدة فقط (الوضع الافتراضي الآمن — عدم عرض المسودات كنتائج نهائية)',
                  'Approved Records Only (Default Safe Mode — exclude unapproved drafts)',
                )}
              </span>
            </label>

            {canAnonymize && (
              <label className="inline-flex items-center gap-2 cursor-pointer font-medium text-slate-800">
                <input
                  type="checkbox"
                  checked={anonymize}
                  onChange={(e) => setAnonymize(e.target.checked)}
                  className="accent-teal-700"
                />
                <span>{tr(lang, 'إخفاء هوية المريض للتعليم (Anonymize)', 'Anonymize for Education')}</span>
              </label>
            )}

            <label className="inline-flex items-center gap-2 cursor-pointer font-medium text-slate-800">
              <input
                type="checkbox"
                checked={effectiveExcludeInternalNotes}
                disabled={anonymize}
                onChange={(e) => setExcludeInternalNotes(e.target.checked)}
                className="accent-teal-700"
              />
              <span>{tr(lang, 'استبعاد الملاحظات الداخلية', 'Exclude Internal Notes')}</span>
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {canExport && (
              <button
                type="button"
                onClick={() => void handleExportPatientJson()}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-white hover:bg-slate-100 border border-slate-300 text-slate-800 rounded-lg"
              >
                <Download className="w-3.5 h-3.5" />
                <span>{tr(lang, 'تصدير ملف الحالة (JSON)', 'Export Case JSON')}</span>
              </button>
            )}
            {canPrint && (
              <button
                type="button"
                onClick={() => void handlePrintPdf()}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-slate-900 hover:bg-slate-800 text-white rounded-lg"
              >
                <Printer className="w-3.5 h-3.5" />
                <span>{tr(lang, 'طباعة / حفظ PDF', 'Print / Save PDF')}</span>
              </button>
            )}
            {canCreatePresentation && (
              <button
                type="button"
                disabled={exportingPptx}
                onClick={() => void handleExportPptx()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold bg-teal-700 hover:bg-teal-800 disabled:opacity-45 text-white rounded-lg"
              >
                <Presentation className="w-3.5 h-3.5" />
                <span>
                  {exportingPptx
                    ? tr(lang, 'جاري إنشاء PowerPoint...', 'Generating PPTX...')
                    : tr(lang, 'تصدير عرض حالة (.pptx)', 'Export PowerPoint (.pptx)')}
                </span>
              </button>
            )}
          </div>
        </div>

        {/* Document Finality Status Banner (Draft vs Official Final) */}
        <div
          className={`p-2.5 rounded-lg border text-[11px] font-semibold flex flex-wrap items-center justify-between gap-2 ${
            finality.isOfficialFinal
              ? 'bg-emerald-50 border-emerald-300 text-emerald-950'
              : 'bg-amber-50 border-amber-300 text-amber-950'
          }`}
        >
          <span>{lang === 'ar' ? finality.bannerAr : finality.bannerEn}</span>
          {!canCreatePresentation && !canPrint && !canExport && (
            <span className="inline-flex items-center gap-1 text-red-700">
              <ShieldOff className="w-3.5 h-3.5" />
              {tr(lang, 'صلاحيات التصدير والطباعة غير مفعّلة لهذا الحساب', 'Export & print permissions are not granted')}
            </span>
          )}
        </div>

        {anonymize && (
          <div className="p-2.5 bg-amber-50 border border-amber-200 rounded-lg text-[11px] text-amber-900 flex items-start gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-amber-700" />
            <span>
              {tr(
                lang,
                'سياسة العرض المجهّل الصارمة: يتم استبعاد جميع الصور الفوتوغرافية والأشعة والملاحظات الداخلية ومعرّفات المريض بالكامل من ملف التصدير النهائي (لا يُكتفى بوسم إخفاء الوجه).',
                'Strict Anonymized Export Policy: All clinical photos, radiographs, internal notes, and patient identifiers are completely excluded from the exported file.',
              )}
            </span>
          </div>
        )}

        {exportError && (
          <div className="p-2.5 bg-red-50 border border-red-200 rounded-lg text-xs text-red-800">{exportError}</div>
        )}
        {exportNotice && (
          <div className="p-2.5 bg-emerald-50 border border-emerald-200 rounded-lg text-xs text-emerald-900 flex items-center gap-1.5">
            <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-700" />
            <span>{exportNotice}</span>
          </div>
        )}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 no-print">
        {/* Report Generator */}
        <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
              <FileText className="w-4 h-4 text-teal-700" />
              <span>{tr(lang, 'مولّد التقارير السريرية القابل للتحرير', 'Editable Clinical Report Generator')}</span>
            </div>
            <select
              value={reportType}
              onChange={(e) => setReportType(e.target.value as ReportType)}
              className="px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg bg-white"
            >
              <option value="initial">{tr(lang, 'تقرير الزيارة الأولى', 'Initial Visit Report')}</option>
              <option value="diagnosis_plan">{tr(lang, 'التشخيص وخطة العلاج', 'Diagnosis & Treatment Plan')}</option>
              <option value="progress">{tr(lang, 'تقرير تقدم العلاج', 'Treatment Progress')}</option>
              <option value="referral">{tr(lang, 'خطاب إحالة', 'Referral Letter')}</option>
              <option value="completion_retention">{tr(lang, 'إنهاء العلاج والتثبيت', 'Completion & Retention')}</option>
            </select>
          </div>

          <textarea
            rows={14}
            value={reportText}
            onChange={(e) => setReportText(e.target.value)}
            className="w-full px-3.5 py-3 text-sm leading-relaxed border border-slate-300 rounded-lg font-sans"
          />

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={handleSaveReport}
              className="px-4 py-2 bg-teal-700 hover:bg-teal-800 text-white text-xs font-medium rounded-lg"
            >
              {tr(lang, 'حفظ نسخة التقرير في الملف', 'Save Report Snapshot')}
            </button>
          </div>
        </div>

        {/* Case Presentation Slide & Photo Builder */}
        <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">
                {tr(lang, 'منسّق شرائح عرض الحالة الأكاديمي (Case Presentation)', 'Academic Case Presentation Slide Builder')}
              </h3>
              <p className="text-[11px] text-slate-500 mt-0.5">
                {tr(
                  lang,
                  'مرتّب وفق تسلسل عرض الحالات السريرية (المقابلة ← الصور ← الأشعة والتحليلات ← التشخيص ← الخطة والشدات)',
                  'Ordered by standard orthodontic case conference sequence (Interview → Records → Analyses → Diagnosis → Plan & Progress)',
                )}
              </p>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setSlides(DEFAULT_SLIDES)}
                title={tr(lang, 'إعادة الترتيب العلمي الافتراضي', 'Reset Academic Order')}
                className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg"
              >
                <RotateCcw className="w-3 h-3" />
                <span>{tr(lang, 'الترتيب القياسي', 'Reset Order')}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  const allOn = slides.every((s) => s.enabled);
                  setSlides(slides.map((s) => ({ ...s, enabled: !allOn })));
                }}
                className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium bg-teal-50 hover:bg-teal-100 text-teal-800 rounded-lg"
              >
                <CheckSquare className="w-3 h-3" />
                <span>{slides.every((s) => s.enabled) ? tr(lang, 'إلغاء الكل', 'Uncheck All') : tr(lang, 'تفعيل الكل', 'Enable All')}</span>
              </button>
            </div>
          </div>

          {/* PPTX Output Language Selector */}
          <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-xs">
            <div className="flex items-center gap-1.5 font-medium text-slate-700">
              <Globe className="w-3.5 h-3.5 text-teal-700" />
              <span>{tr(lang, 'لغة شرائح البوربوينت (.pptx):', 'Presentation Slide Language (.pptx):')}</span>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setPptxLang('en')}
                className={`px-2.5 py-1 rounded-md text-[11px] font-semibold transition-colors ${
                  pptxLang === 'en'
                    ? 'bg-slate-900 text-white'
                    : 'bg-white border border-slate-200 text-slate-700 hover:bg-slate-100'
                }`}
              >
                English (Academic Conference)
              </button>
              <button
                type="button"
                onClick={() => setPptxLang('ar')}
                className={`px-2.5 py-1 rounded-md text-[11px] font-semibold transition-colors ${
                  pptxLang === 'ar'
                    ? 'bg-slate-900 text-white'
                    : 'bg-white border border-slate-200 text-slate-700 hover:bg-slate-100'
                }`}
              >
                العربية (عرض عربي)
              </button>
            </div>
          </div>

          <div className="px-3 py-2 bg-teal-50/70 border border-teal-200/80 rounded-lg text-[11px] text-teal-950 leading-relaxed">
            {tr(
              lang,
              'يشمل ملف PowerPoint القابل للتعديل تلقائياً: الصور الخارجية والداخلية مع الرسم التوضيحي، السيفالومتري وجداوله، قياسات النماذج الدائمة والمختلطة، التشخيص وقائمة المشكلات المعتمدة، الأهداف والخطة والميكانيكا، وصور الجلسات المعتمدة.',
              'Editable PowerPoint includes traced extraoral/intraoral photos, Cephalometric tracing & tables, Permanent & Mixed cast analyses, approved Problem List & Plan, Biomechanics, and approved Session slides.',
            )}
          </div>

          <div className="space-y-1.5 max-h-72 overflow-y-auto pe-1">
            {slides.map((s, idx) => (
              <div key={s.id} className="flex items-center justify-between px-3 py-1.5 border border-slate-200 rounded-lg text-xs hover:bg-slate-50/70">
                <label className="flex items-center gap-2 cursor-pointer flex-1 min-w-0">
                  <input
                    type="checkbox"
                    checked={s.enabled}
                    onChange={(e) => {
                      const next = [...slides];
                      next[idx] = { ...s, enabled: e.target.checked };
                      setSlides(next);
                    }}
                    className="accent-teal-700 shrink-0"
                  />
                  <span className="font-medium text-slate-800 truncate">{lang === 'ar' ? s.labelAr : s.labelEn}</span>
                </label>
                <div className="flex items-center gap-1 shrink-0">
                  <button type="button" onClick={() => moveSlide(idx, -1)} className="p-1 hover:bg-slate-100 rounded">
                    <ArrowUp className="w-3.5 h-3.5 text-slate-600" />
                  </button>
                  <button type="button" onClick={() => moveSlide(idx, 1)} className="p-1 hover:bg-slate-100 rounded">
                    <ArrowDown className="w-3.5 h-3.5 text-slate-600" />
                  </button>
                </div>
              </div>
            ))}
          </div>

          <div className="pt-2 border-t border-slate-100 space-y-2">
            <div className="flex items-center justify-between">
              <p className="text-xs font-semibold text-slate-700">
                {tr(lang, 'الصور والأشعة المضمّنة في العرض:', 'Included Diagnostic Images:')}
              </p>
              <button
                type="button"
                onClick={() => {
                  const allDiag = patient.media.filter((m) => m.mediaKind === 'photo' || m.mediaKind === 'radiograph').map((m) => m.id);
                  setSelectedMediaIds(selectedMediaIds.length === allDiag.length ? [] : allDiag);
                }}
                className="text-[11px] font-medium text-teal-700 hover:underline"
              >
                {selectedMediaIds.length > 0 ? tr(lang, 'تحديد/إلغاء الكل', 'Toggle All') : tr(lang, 'تحديد الكل', 'Select All')}
              </button>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 max-h-44 overflow-y-auto">
              {patient.media
                .filter((m) => m.mediaKind === 'photo' || m.mediaKind === 'radiograph')
                .map((m) => {
                  const active = effectiveMediaIds.includes(m.id);
                  return (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() =>
                        setSelectedMediaIds((prev) =>
                          prev.includes(m.id) ? prev.filter((x) => x !== m.id) : [...prev, m.id],
                        )
                      }
                      className={`p-1.5 rounded-lg border text-start text-[11px] ${
                        active ? 'border-teal-700 bg-teal-50/60' : 'border-slate-200 bg-white'
                      }`}
                    >
                      <img src={m.originalUrl} alt={m.title} className="w-full h-16 object-cover rounded mb-1" />
                      <p className="truncate font-medium">{m.title}</p>
                    </button>
                  );
                })}
            </div>
          </div>
        </div>
      </div>

      {/* Zero-PHI External AI Privacy Policy Notice */}
      <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 flex items-start gap-3 text-xs text-slate-700 no-print">
        <ShieldOff className="w-5 h-5 text-navy-700 shrink-0 mt-0.5" />
        <div className="space-y-1">
          <p className="font-bold text-slate-900">
            {tr(lang, 'سياسة حماية خصوصية المرضى (منع إرسال البيانات السريرية لخدمات الذكاء الخارجي)', 'Zero-PHI External AI Policy')}
          </p>
          <p className="leading-relaxed">
            {tr(
              lang,
              'تم إيقاف إرسال ملفات المرضى والصور والأشعة والنصوص السريرية إلى أي نموذج ذكاء اصطناعي خارجي (بما في ذلك التوليد الصوتي السحابي). لإنشاء تعليمات العناية للمريض بالعربية والإنجليزية دون مغادرة البيانات للعيادة، استخدم «القوالب المحلية الجاهزة» داخل «عقلان — المساعد الذكي».',
              'Sending patient clinical records, photos, radiographs, or clinical audio scripts to external AI services is strictly disabled by clinic security policy. Use the bilingual local patient-care templates inside AQLAN AI Assistant instead.',
            )}
          </p>
        </div>
      </div>

      {/* Print-ready PDF Sheet */}
      <div className="bg-white border border-slate-200 rounded-xl p-8 space-y-6">
        <div className="flex items-start justify-between border-b border-slate-200 pb-4">
          <div>
            <h2 className="text-base font-bold text-slate-900">{lang === 'ar' ? settings.clinicNameAr : settings.clinicNameEn}</h2>
            <p className="text-xs text-slate-500 mt-0.5">
              {anonymize
                ? `${tr(lang, 'حالة مجهولة الهوية', 'Anonymized Case')} (${effectivePatient.caseNumber})`
                : `${effectivePatient.fullName} · ${effectivePatient.caseNumber}`}
              {' · '}
              {effectivePatient.assignedDoctor}
            </p>
          </div>
          <span className="text-xs font-mono tabular-nums text-slate-500">{clinicTodayYmd()}</span>
        </div>

        <pre className="whitespace-pre-wrap font-sans text-sm text-slate-800 leading-relaxed">{reportText}</pre>

        {effectiveMediaIds.length > 0 && (
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3 pt-4 border-t border-slate-100">
            {effectivePatient.media
              .filter((m) => effectiveMediaIds.includes(m.id))
              .slice(0, 4)
              .map((m) => (
                <div key={m.id} className="border border-slate-200 rounded-lg p-2">
                  <div className="relative w-full h-28 bg-slate-900 rounded mb-1.5 overflow-hidden">
                    <img src={m.originalUrl} alt={m.title} className="w-full h-full object-contain" />
                  </div>
                  <p className="text-[11px] text-slate-700 truncate">{m.title}</p>
                </div>
              ))}
          </div>
        )}
      </div>
    </div>
  );
};

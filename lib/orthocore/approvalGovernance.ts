import type {
  AnalysisApprovalStatus,
  Language,
  MeasurementAnalysis,
  PatientCase,
  TreatmentSession,
} from "./types";

/**
 * Canonical per-record clinical approval governance for OrthoCore.
 *
 * Rules:
 * 1. Educational/example preview data (`isExamplePreview`) and manual untraced Ceph
 *    printout entries (`isManualEntry` / `analysisSystem === 'manual'`) are NEVER
 *    officially approved clinical analyses.
 * 2. Cephalometric analyses require:
 *    - Valid calibration (`calibrationValid === true`)
 *    - >= 24 valid anatomical landmarks
 *    - Dual independent doctor sign-off (`approvedBy` + `secondaryApprovedBy`, distinct
 *      user IDs when recorded and distinct usernames) pinned to the current `version`
 *      (`approvedVersion === undefined || approvedVersion === version`).
 *    - When only the first doctor has signed on the current version, status is strictly
 *      `'pending_second_approval'` («بانتظار الموافقة الثانية»), NOT `'approved'`.
 * 3. Cast, Mixed Dentition, Photo, 3D Scanner, and CBCT analyses require:
 *    - Clinician sign-off (`approvedBy`)
 *    - Appropriate dentition stage (not blocked `'primary'` stage on permanent/mixed tools)
 *    - At least one valid finite computed metric (`value !== null`).
 * 4. Adjustment sessions require `status === 'approved'` and `!isDraft`.
 */
export function getAnalysisApprovalStatus(a: MeasurementAnalysis): AnalysisApprovalStatus {
  if (a.isExamplePreview) return "draft";

  if (a.analysisType === "cephalometric") {
    if (a.isManualEntry || a.analysisSystem === "manual") {
      return "draft";
    }
    const landmarkCount = a.landmarkCount ?? Object.keys(a.landmarks ?? {}).length;
    if (!a.calibrationValid || landmarkCount < 24) {
      return "draft";
    }
    const versionMatches =
      a.approvedVersion === undefined || a.approvedVersion === null || a.approvedVersion === a.version;
    if (!versionMatches) {
      return "draft";
    }
    const firstApprover = a.approvedBy?.trim() || "";
    if (!firstApprover) {
      return "draft";
    }
    const secondApprover = a.secondaryApprovedBy?.trim() || "";
    if (!secondApprover) {
      return "pending_second_approval";
    }
    if (
      a.approvedByUserId !== undefined &&
      a.secondaryApprovedByUserId !== undefined &&
      a.approvedByUserId === a.secondaryApprovedByUserId
    ) {
      return "pending_second_approval";
    }
    if (firstApprover.toLowerCase() === secondApprover.toLowerCase()) {
      return "pending_second_approval";
    }
    return "approved";
  }

  if (
    (a.analysisType === "cast_bolton" && a.dentitionType && a.dentitionType !== "permanent") ||
    (a.analysisType === "mixed_dentition" && a.dentitionType && a.dentitionType !== "mixed")
  ) {
    return "draft";
  }

  const hasValidMetric = (a.metrics ?? []).some(
    (m) => m.value !== null && m.value !== undefined && Number.isFinite(m.value),
  );
  if (!hasValidMetric) {
    return "draft";
  }

  return a.approvedBy?.trim() ? "approved" : "draft";
}

export function isAnalysisOfficiallyApproved(a: MeasurementAnalysis): boolean {
  return getAnalysisApprovalStatus(a) === "approved";
}

export function getAnalysisApprovalBadgeLabel(a: MeasurementAnalysis, lang: Language): string {
  if (a.isExamplePreview) {
    return lang === "ar"
      ? "مثال تعليمي (غير قابل للحفظ أو التصدير)"
      : "Educational Example (Non-Clinical)";
  }
  if (a.analysisType === "cephalometric" && (a.isManualEntry || a.analysisSystem === "manual")) {
    return lang === "ar"
      ? "مسودة إدخال يدوي (ليست تتبعًا سيفالومتريًا معتمدًا)"
      : "Manual Entry Draft (Not Approved Tracing)";
  }
  const st = getAnalysisApprovalStatus(a);
  if (st === "pending_second_approval") {
    return lang === "ar"
      ? `بانتظار الموافقة الثانية (اعتمد أولًا: ${a.approvedBy})`
      : `Pending 2nd Approval (1st: ${a.approvedBy})`;
  }
  if (st === "approved") {
    if (a.analysisType === "cephalometric") {
      return lang === "ar"
        ? `معتمد رسميًا (1: ${a.approvedBy} · 2: ${a.secondaryApprovedBy})`
        : `Officially Approved (1: ${a.approvedBy} · 2: ${a.secondaryApprovedBy})`;
    }
    return lang === "ar" ? `معتمد ✓ (${a.approvedBy})` : `Approved ✓ (${a.approvedBy})`;
  }
  return lang === "ar" ? "مسودة غير معتمدة" : "Unapproved Draft";
}

export function isSessionOfficiallyApproved(s: TreatmentSession): boolean {
  return s.status === "approved" && !s.isDraft;
}

export type DocumentFinalityStatus = "final_approved" | "draft_incomplete";

export interface DocumentFinalitySummary {
  status: DocumentFinalityStatus;
  isFinal: boolean;
  isOfficialFinal: boolean;
  bannerAr: string;
  bannerEn: string;
}

export function evaluateDocumentFinality(
  patient: PatientCase,
  approvedOnly: boolean,
  _lang?: Language,
): DocumentFinalitySummary {
  void _lang;
  if (!approvedOnly) {
    return {
      status: "draft_incomplete",
      isFinal: false,
      isOfficialFinal: false,
      bannerAr: "مسودة داخلية غير نهائية — تتضمن سجلات قيد المراجعة غير معتمدة رسميًا",
      bannerEn: "INTERNAL UNAPPROVED DRAFT — Includes unapproved records under clinical review",
    };
  }
  const hasApprovedCore =
    Boolean(patient.diagnosis.approvedBy?.trim()) && Boolean(patient.treatmentPlan.approvedBy?.trim());
  const hasPendingSecondCeph = (patient.analyses ?? []).some(
    (a) => getAnalysisApprovalStatus(a) === "pending_second_approval",
  );
  if (!hasApprovedCore) {
    return {
      status: "draft_incomplete",
      isFinal: false,
      isOfficialFinal: false,
      bannerAr: hasPendingSecondCeph
        ? "مسودة غير مكتملة الاعتماد — التشخيص/الخطة أو السيفالو بانتظار الموافقة الثانية"
        : "مسودة غير مكتملة الاعتماد — لم يُعتمد التشخيص وخطة العلاج نهائيًا بعد",
      bannerEn: hasPendingSecondCeph
        ? "INCOMPLETE OFFICIAL RECORD — Diagnosis/Plan or Ceph awaiting 2nd doctor approval"
        : "INCOMPLETE OFFICIAL RECORD — Diagnosis & Treatment Plan not yet officially approved",
    };
  }
  return {
    status: "final_approved",
    isFinal: true,
    isOfficialFinal: true,
    bannerAr: "وثيقة سريرية معتمدة رسميًا — مقتصرة على السجلات المعتمدة",
    bannerEn: "OFFICIALLY APPROVED CLINICAL RECORD — Approved Records Only",
  };
}

export function filterCaseToOfficiallyApprovedOnly(patient: PatientCase, lang: Language): PatientCase {
  const approvedExam = Boolean(patient.clinicalExam.approvedBy?.trim());
  const approvedDiagnosis = Boolean(patient.diagnosis.approvedBy?.trim());
  const approvedPlan = Boolean(patient.treatmentPlan.approvedBy?.trim());
  const approvedAnalyses = (patient.analyses ?? []).filter(isAnalysisOfficiallyApproved);
  const approvedSessions = (patient.sessions ?? []).filter(isSessionOfficiallyApproved);

  const pendingMsg = (ar: string, en: string) => (lang === "ar" ? ar : en);

  return {
    ...patient,
    clinicalExam: approvedExam
      ? patient.clinicalExam
      : {
          ...patient.clinicalExam,
          extraoral: {
            symmetry: { status: "not_examined", value: "" },
            facialProportions: { status: "not_examined", value: "" },
            profile: { status: "not_examined", value: "" },
            lipCompetence: { status: "not_examined", value: "" },
            smileArc: { status: "not_examined", value: "" },
            gingivalDisplay: { status: "not_examined", value: "" },
            tmjFunction: { status: "not_examined", value: "" },
            notes: "",
          },
          intraoral: {
            dentitionStage: { status: "not_examined", value: "" },
            gingivalHealth: { status: "not_examined", value: "" },
            molarRelRight: { status: "not_examined", value: "" },
            molarRelLeft: { status: "not_examined", value: "" },
            canineRelRight: { status: "not_examined", value: "" },
            canineRelLeft: { status: "not_examined", value: "" },
            overjetMm: { status: "not_examined", value: "" },
            overbiteMm: { status: "not_examined", value: "" },
            midlineUpper: { status: "not_examined", value: "" },
            midlineLower: { status: "not_examined", value: "" },
            crowdingUpper: { status: "not_examined", value: "" },
            crowdingLower: { status: "not_examined", value: "" },
            crossbite: { status: "not_examined", value: "" },
            openBite: { status: "not_examined", value: "" },
            deepBite: { status: "not_examined", value: "" },
            archFormUpper: { status: "not_examined", value: "" },
            archFormLower: { status: "not_examined", value: "" },
            notes: "",
          },
        },
    analyses: approvedAnalyses,
    problems: approvedDiagnosis ? patient.problems : [],
    diagnosis: approvedDiagnosis
      ? patient.diagnosis
      : {
          objectiveFindingsSummary: pendingMsg(
            "مسودة قيد المراجعة — لم يُعتمد التشخيص النهائي بعد.",
            "Draft under review — final diagnosis pending clinician approval.",
          ),
          clinicalInterpretation: pendingMsg(
            "بانتظار اعتماد الطبيب المسؤول قبل التصدير النهائي.",
            "Pending responsible orthodontist sign-off prior to official export.",
          ),
          skeletalClass: "",
          dentalClass: "",
          verticalPattern: "",
          missingDataNotes: "",
        },
    treatmentPlan: approvedPlan
      ? patient.treatmentPlan
      : {
          ...patient.treatmentPlan,
          goals: [],
          alternatives: [],
          mechanotherapy: {
            ...patient.treatmentPlan.mechanotherapy,
            wireSequence: [],
            wireSequenceUpper: [],
            wireSequenceLower: [],
            elasticsProtocol: pendingMsg("بانتظار اعتماد خطة العلاج", "Pending treatment plan approval"),
            anchoragePlan: "",
            auxiliaries: [],
            secondaryAppliances: [],
            auxiliaryItems: [],
            notes: "",
          },
        },
    sessions: approvedSessions,
  };
}

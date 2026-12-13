"use client";

import type {
  AqlanAiUsageLog,
  CapturePhase,
  ClinicSettings,
  ClinicVisit,
  OrthoPermissionAuditEntry,
  PatientCase,
  StaffUser,
  UserRole,
} from "./types";
import type {
  OrthoFieldOperationMatrix,
  OrthoPermissionDefinition,
  OrthoPermissionDelegation,
  OrthoPermissionEffect,
  OrthoPermissionKey,
  OrthoPermissionRule,
  OrthoScopeType,
  OrthoSubjectType,
} from "./orthoPermissions";
import type {
  LocalCompletenessReport,
  LocalTemplateItem,
  ScientificReferenceItem,
} from "./aqlanAiEngine";

let activeOrthoCaseId: number | null = null;

export function setActiveOrthoCaseId(caseId: number | null) {
  activeOrthoCaseId = caseId;
}

export function getActiveOrthoCaseId(): number | null {
  return activeOrthoCaseId;
}

export function setAuthToken(_token: string | null) {
  // Native AQLAN Center Mini uses HttpOnly session cookie (aqlan_flow_session).
}

export function getAuthToken(): string | null {
  return null;
}

async function clinicFetch<T>(url: string, options: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = {
    ...(options.headers as Record<string, string> | undefined),
  };
  if (!(options.body instanceof FormData) && !headers["Content-Type"]) {
    headers["Content-Type"] = "application/json";
  }
  const res = await fetch(url, { ...options, headers, credentials: "same-origin" });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg =
      (typeof data.message === "string" && data.message) ||
      (typeof data.error === "string" && data.error) ||
      `Request failed (${res.status})`;
    throw new Error(msg);
  }
  return data as T;
}

export interface AiMediaReview {
  viewMatchStatus: "matches" | "possible_mismatch" | "uncertain";
  viewMatchNotes: string;
  imageQualityRating: "good" | "acceptable" | "needs_retake";
  imageQualityNotes: string;
  visualObservations: string[];
  suggestedClinicalChecks: string[];
  draftNote: string;
}

export interface AiSessionDictationResult {
  transcript: string;
  extracted: {
    visitType: "" | "routine" | "emergency" | "bonding" | "debonding" | "aligner_delivery" | "retention_check";
    orthoPhase: "" | "aligning" | "working" | "finishing" | "retention";
    archwireUpper: string;
    archwireLower: string;
    alignerStage: string;
    elasticClass: "" | "none" | "class_ii" | "class_iii" | "vertical" | "triangle" | "box" | "cross";
    elasticsInstructed: string;
    auxiliariesUsed: string[];
    cooperationLevel: "" | "excellent" | "good" | "fair" | "poor";
    proceduresDone: string;
    progressNotes: string;
    activationDetails: string;
    symptomsOrBreakages: string;
    nextVisitPlan: string;
    nextIntervalWeeks: number;
  };
}

export interface AiPatientAudioResult {
  script: string;
  audioBase64?: string;
  mimeType?: string;
  voice: string;
}

export function resolveNumericCaseId(patientOrCaseId?: string): number {
  if (activeOrthoCaseId && activeOrthoCaseId > 0) return activeOrthoCaseId;
  if (patientOrCaseId) {
    const m = /ortho-case-(\d+)/.exec(patientOrCaseId);
    if (m) return Number(m[1]);
  }
  throw new Error("لا توجد حالة تقويم نشطة لرفع الملف.");
}

export const api = {
  uploadFile: async (
    file: File,
    opts?: {
      clientUploadKey?: string;
      patientId?: string;
      kind?: string;
      photoStage?: string;
      photoView?: string;
      title?: string;
    },
  ) => {
    const caseId = resolveNumericCaseId(opts?.patientId);
    const fd = new FormData();
    fd.append("file", file);
    if (opts?.clientUploadKey) fd.append("clientUploadKey", opts.clientUploadKey);
    if (opts?.kind) fd.append("kind", opts.kind);
    if (opts?.photoStage) fd.append("photoStage", opts.photoStage);
    if (opts?.photoView) fd.append("photoView", opts.photoView);
    if (opts?.title) fd.append("title", opts.title);
    const extraHeaders: Record<string, string> = {};
    if (opts?.clientUploadKey) extraHeaders["x-client-upload-key"] = opts.clientUploadKey;
    return clinicFetch<{
      documentId: number;
      url: string;
      originalName: string;
      mimeType: string;
      size: number;
      deduplicated?: boolean;
    }>(`/api/ortho/${caseId}/media`, {
      method: "POST",
      body: fd,
      headers: extraHeaders,
    });
  },

  /**
   * Dedicated Chairside Adjustment Draft & Photo Endpoints (Guarantees 1-15)
   */
  createDraftAdjustment: async (opts: {
    caseId?: string;
    clientRequestKey: string;
    doneOn?: string;
    phase?: string;
    performingDoctor?: string;
    visitId?: number | null;
  }) => {
    const numericCaseId = resolveNumericCaseId(opts.caseId);
    return clinicFetch<{
      ok: boolean;
      idempotentHit: boolean;
      adjustmentId: number;
      sessionId: string;
      caseId: number;
      patientId: number;
      visitId: number | null;
      doneOn: string;
      isDraft: boolean;
      performingDoctor: string;
    }>(`/api/ortho/${numericCaseId}/adjustments/draft`, {
      method: "POST",
      body: JSON.stringify({
        clientRequestKey: opts.clientRequestKey,
        doneOn: opts.doneOn,
        phase: opts.phase,
        performingDoctor: opts.performingDoctor,
        visitId: opts.visitId,
      }),
    });
  },

  uploadAdjustmentPhoto: async (
    adjustmentId: number,
    file: File,
    opts: {
      clientUploadKey: string;
      photoView: string;
      photoStage?: string;
      capturePhase: CapturePhase;
      caption?: string;
      takenAt: string;
      performingDoctor?: string;
      isDerived?: boolean;
      parentPhotoId?: number | null;
    },
  ) => {
    const fd = new FormData();
    fd.append("file", file);
    fd.append("clientUploadKey", opts.clientUploadKey);
    fd.append("photoView", opts.photoView);
    fd.append("photoStage", opts.photoStage || "progress");
    fd.append("capturePhase", opts.capturePhase);
    if (opts.caption) fd.append("caption", opts.caption);
    fd.append("takenAt", opts.takenAt);
    if (opts.performingDoctor) fd.append("performingDoctor", opts.performingDoctor);
    if (opts.isDerived) fd.append("isDerived", "true");
    if (opts.parentPhotoId) fd.append("parentPhotoId", String(opts.parentPhotoId));

    return clinicFetch<{
      id: number;
      adjustmentId: number;
      caseId: number;
      visitId: number | null;
      documentId: number;
      url: string;
      mimeType?: string;
      sizeBytes?: number;
      photoView?: string;
      capturePhase: CapturePhase;
      takenAt: string;
      performingDoctor?: string;
      deduplicated?: boolean;
    }>(`/api/ortho/adjustments/${adjustmentId}/photos`, {
      method: "POST",
      body: fd,
      headers: { "x-client-upload-key": opts.clientUploadKey },
    });
  },

  updateAdjustmentPhotoMeta: (
    adjustmentId: number,
    payload: {
      photoId?: number;
      documentId?: number;
      capturePhase?: CapturePhase;
      photoView?: string;
      caption?: string;
    },
  ) =>
    clinicFetch<{ ok: boolean }>(`/api/ortho/adjustments/${adjustmentId}/photos`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),

  setAdjustmentApproval: (
    adjustmentId: number,
    payload: { action: "approve" | "reopen"; reason?: string },
  ) =>
    clinicFetch<{
      ok: boolean;
      lock: {
        adjustmentId: number;
        locked: boolean;
        approvedBy: string;
        approvedAt: string;
        reopenedBy: string | null;
        reopenedAt: string | null;
        reopenReason: string | null;
      } | null;
    }>(`/api/ortho/adjustments/${adjustmentId}/approval`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  saveDerivedImage: (
    dataUrl: string,
    baseName: string,
    opts?: { parentMediaId?: string; adjustmentId?: string | number | null },
  ) => {
    const caseId = resolveNumericCaseId();
    return clinicFetch<{
      documentId: number;
      adjustmentPhotoId?: number | null;
      adjustmentId?: number | null;
      url: string;
    }>(`/api/ortho/${caseId}/media/derived`, {
      method: "POST",
      body: JSON.stringify({
        dataUrl,
        baseName,
        parentMediaId: opts?.parentMediaId,
        adjustmentId: opts?.adjustmentId ?? null,
      }),
    });
  },

  // Granular Orthodontic Privacy & Permissions API (native AQLAN Center Mini routes)
  getMyOrthoPermissions: (scope?: {
    patientId?: string;
    caseId?: string;
    caseNumber?: string;
    doctorName?: string;
    branch?: string;
  }) => {
    const params = new URLSearchParams();
    if (scope?.patientId) params.set("patientId", scope.patientId);
    if (scope?.caseId) params.set("caseId", scope.caseId);
    if (scope?.caseNumber) params.set("caseNumber", scope.caseNumber);
    if (scope?.doctorName) params.set("doctorName", scope.doctorName);
    if (scope?.branch) params.set("branch", scope.branch);
    const qs = params.toString();
    return clinicFetch<{
      permissions: Record<OrthoPermissionKey, boolean>;
      fieldMatrix?: OrthoFieldOperationMatrix;
      isOwner: boolean;
      canManagePrivacy: boolean;
      blindEntryMode: boolean;
    }>(`/api/settings/ortho-privacy/me${qs ? `?${qs}` : ""}`);
  },

  getOrthoPrivacyConfig: () =>
    clinicFetch<{
      actorIsOwner?: boolean;
      rules: OrthoPermissionRule[];
      delegations: OrthoPermissionDelegation[];
      auditLogs: Array<{
        id: string;
        timestamp: string;
        actor_id: string;
        actor_name: string;
        actor_role: UserRole;
        action: OrthoPermissionAuditEntry["action"];
        subject_type: string;
        subject_key: string;
        permission_key: string;
        scope_type: string;
        scope_value: string | null;
        reason: string;
        details: string;
      }>;
      staff: Array<{
        id: string;
        username: string;
        full_name_ar: string;
        full_name_en: string;
        role: UserRole;
        is_owner?: boolean;
        title_ar: string;
        title_en: string;
      }>;
      catalog: OrthoPermissionDefinition[];
      ownerOnlyKeys: OrthoPermissionKey[];
    }>("/api/settings/ortho-privacy"),

  createOrthoPermissionRule: (payload: {
    subjectType: OrthoSubjectType;
    subjectKey: string;
    permissionKey: OrthoPermissionKey;
    effect: OrthoPermissionEffect;
    scopeType: OrthoScopeType;
    scopeValue?: string | null;
    expiresAt?: string | null;
    reason: string;
  }) =>
    clinicFetch<{ ok: boolean; id: string }>("/api/settings/ortho-privacy/rules", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  revokeOrthoPermissionRule: (ruleId: string, reason: string) =>
    clinicFetch<{ ok: boolean }>(`/api/settings/ortho-privacy/rules/${encodeURIComponent(ruleId)}`, {
      method: "DELETE",
      body: JSON.stringify({ reason }),
    }),

  applyOrthoPrivacyPreset: (payload: {
    subjectType: OrthoSubjectType;
    subjectKey: string;
    preset: "blind_photo_assistant" | "hide_ortho_module" | "standard_doctor" | "reset_subject";
    reason: string;
  }) =>
    clinicFetch<{ ok: boolean }>("/api/settings/ortho-privacy/presets", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  createOrthoDelegation: (payload: {
    delegateUserId: string;
    allowedPermissionKeys: OrthoPermissionKey[];
    allowedBranches: string[];
    allowedDoctors?: string[];
    allowedCases?: string[];
    expiresAt?: string | null;
    reason: string;
  }) =>
    clinicFetch<{ ok: boolean; id: string }>("/api/settings/ortho-privacy/delegations", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  revokeOrthoDelegation: (id: string) =>
    clinicFetch<{ ok: boolean }>(`/api/settings/ortho-privacy/delegations/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),

  auditPresentationExport: (payload: {
    caseId?: number | null;
    patientId: string;
    format: "pptx" | "pdf" | "print";
    anonymized: boolean;
    approvedOnly: boolean;
    selectedMediaIds?: string[];
    eyeMaskApplied?: boolean;
    preview?: boolean;
  }) =>
    clinicFetch<{ ok: boolean; anonymizedCaseCode?: string }>("/api/settings/ortho-privacy/audit-export", {
      method: "POST",
      body: JSON.stringify({ ...payload, caseId: payload.caseId ?? activeOrthoCaseId }),
    }),

  // AQLAN AI Assistant — عقلان المساعد الذكي
  getAqlanAiUsageLogs: () =>
    clinicFetch<{
      logs: AqlanAiUsageLog[];
      internalAiEnabled?: boolean;
      externalAiEnabled: boolean;
      providerModel?: string;
    }>("/api/ai/aqlan-ortho"),

  aqlanAssistant: (payload: {
    mode: "local_deterministic" | "external_educational";
    action?:
      | "completeness_audit"
      | "data_conflict_check"
      | "patient_search"
      | "navigation_helper"
      | "prepare_appointment_booking"
      | "report_draft_helper"
      | "scientific_library"
      | "templates"
      | "admin_tasks"
      | "general_education";
    patientId?: string;
    query?: string;
    bookingProposal?: {
      scheduledDate: string;
      scheduledTime?: string;
      durationMinutes?: number;
      reason?: string;
    };
    language: "ar" | "en";
  }) =>
    clinicFetch<{
      mode: "local_deterministic" | "external_educational";
      action?: string;
      report?: LocalCompletenessReport;
      conflictAudit?: {
        caseId: number;
        version: number;
        hasConflicts: boolean;
        conflicts: Array<{
          field: string;
          authoritativeSource: string;
          workspaceValue: string;
          authoritativeValue: string;
        }>;
      };
      searchResults?: Array<{
        caseId: number;
        patientId: number;
        caseNumber: string;
        fullName: string;
        phase: string;
        status: string;
        href: string;
      }>;
      navigationTarget?: {
        labelAr: string;
        labelEn: string;
        href: string;
      };
      bookingConfirmation?: {
        token: string;
        expiresAt: string;
        summaryAr: string;
        summaryEn: string;
        bookingHref: string;
      };
      reportOutline?: {
        titleAr: string;
        titleEn: string;
        bodyAr: string;
        bodyEn: string;
      };
      references?: ScientificReferenceItem[];
      templates?: LocalTemplateItem[];
      summary?: {
        todayDate: string;
        todayVisitsTotal: number;
        waitingCount: number;
        inChairCount: number;
        doneCount: number;
        pendingDiagnosisApprovals: number;
        pendingPlanApprovals: number;
        pendingDraftSessions: number;
      };
      model?: string;
      answer?: string;
      promptTokens?: number;
      completionTokens?: number;
      estimatedTokens?: number;
      billedCostUsd?: number | null;
      estimatedCostUsd?: number;
    }>("/api/ai/aqlan-ortho", {
      method: "POST",
      body: JSON.stringify({ ...payload, caseId: activeOrthoCaseId ?? undefined }),
    }),

  aiMediaReview: async (_payload: {
    patientId: string;
    mediaId: string;
    language: "ar" | "en";
  }): Promise<{ review: AiMediaReview }> => {
    throw new Error(
      "المراجعة السحابية للصور معطّلة افتراضيًا حمايةً لخصوصية صور المرضى. استخدم التدقيق المحلي في عقلان المساعد الذكي.",
    );
  },

  aiSessionDictation: async (_payload: {
    patientId: string;
    audioBase64?: string;
    audioMimeType?: string;
    rawText?: string;
    language: "ar" | "en";
  }): Promise<AiSessionDictationResult> => {
    throw new Error(
      "الإملاء السحابي معطّل افتراضيًا حمايةً لخصوصية المرضى. يمكنك استخدام القوالب السريعة المحلية في شاشة الشدّات.",
    );
  },

  aiPatientAudio: async (_payload: {
    patientId: string;
    topic: "elastics_care" | "retainer_care" | "plan_summary" | "post_adjustment" | "custom";
    language: "ar" | "en";
    voice: "Kore" | "Aoede" | "Puck" | "Charon" | "Zephyr";
    customScript?: string;
    scriptOnly?: boolean;
  }): Promise<AiPatientAudioResult> => {
    throw new Error(
      "توليد الصوت السحابي معطّل افتراضيًا حمايةً لخصوصية المرضى. استخدم قوالب تعليمات المريض الجاهزة في عقلان المساعد الذكي.",
    );
  },

  getPatients: async (): Promise<{ patients: PatientCase[] }> => ({ patients: [] }),
  getVisits: async (): Promise<{ visits: ClinicVisit[]; chairCount: number }> => ({ visits: [], chairCount: 2 }),
  updateSettings: async (settings: ClinicSettings): Promise<{ settings: ClinicSettings }> => ({ settings }),
  me: async (): Promise<{ user: StaffUser }> => {
    const res = await clinicFetch<{ username: string; displayName: string; role: string }>("/api/auth/me");
    return {
      user: {
        id: res.username,
        username: res.username,
        fullNameAr: res.displayName || res.username,
        fullNameEn: res.displayName || res.username,
        role: (
          res.role === "admin" || res.role === "doctor" || res.role === "assistant" ? res.role : "reception"
        ) as UserRole,
        titleAr: res.role,
        titleEn: res.role,
      },
    };
  },
};

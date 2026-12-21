import { orthoUnitHref } from "@/lib/patient-navigation";
import { NO_STORE } from "@/lib/canonical-patient-http";
import {
  canonicalAqlanOrthoAiGet,
  canonicalAqlanOrthoAiPost,
} from "@/lib/canonical-orthocore";
import { NextResponse } from "next/server";
import { GoogleGenAI } from "@google/genai";
import { AI_CHAT_BODY_LIMIT_BYTES } from "@/lib/security-limits";
import { bodyErrorResponse, readJsonBody } from "@/lib/http-body";
import { requireSession } from "@/lib/session";
import { canAccessPatient } from "@/lib/patient-access";
import { CLINIC_TIME_ZONE, ensureSchema, getPool, recordAudit } from "@/lib/db";
import { clinicDateString } from "@/lib/schedule";
import { getAiSettings } from "@/lib/ai";
import { decryptSecret } from "@/lib/secretbox";
import {
  DEFAULT_GEMINI_MODEL,
  listAiProviders,
  resolveApprovedGeminiModelName,
} from "@/lib/ai-providers/registry";
import { buildToolConfirmationOffer, buildToolConfirmationPayload } from "@/lib/ai-confirmation";
import {
  countActorAiUsageWindow,
  detectWorkspaceDataConflicts,
  ensureOrthoWorkspaceSchema,
  getHydratedOrthoWorkspace,
  listAqlanAiUsageLogs,
  logAqlanAiUsage,
} from "@/lib/ortho-workspace-db";
import { resolveSessionOrthoPermissions } from "@/lib/ortho-privacy-db";
import {
  AQLAN_LOCAL_TEMPLATES,
  ORTHO_SCIENTIFIC_LIBRARY,
  buildLocalCompletenessAudit,
  buildReportPresentationDraftHelper,
  detectClinicalPhiInPrompt,
  resolveOrthoNavigationHelper,
} from "@/lib/orthocore/aqlanAiEngine";

export const dynamic = "force-dynamic";

const OFFICIAL_ASSISTANT_NAME = "AQLAN AI Assistant — عقلان المساعد الذكي";
const MAX_LOCAL_REQUESTS_PER_HOUR = 60;
const MAX_EXTERNAL_REQUESTS_PER_HOUR = 20;
const MAX_TOKENS_PER_HOUR = 80_000;

const DEFAULT_REQUIRED_VIEWS_T0 = [
  "extraoral_frontal_rest",
  "extraoral_frontal_smile",
  "extraoral_profile_right",
  "intraoral_frontal",
  "intraoral_right_buccal",
  "intraoral_left_buccal",
  "intraoral_upper_occlusal",
  "intraoral_lower_occlusal",
  "panoramic_opg",
  "lateral_ceph",
];

async function resolveClinicAiRuntimeConfig(): Promise<{
  internalAiEnabled: boolean;
  externalAiEnabled: boolean;
  providerModel: string;
  geminiApiKey: string | null;
}> {
  let settingsEnabled = true;
  let configuredModel = DEFAULT_GEMINI_MODEL;
  let providerApiKey: string | null = null;

  try {
    const [aiSettings, providers] = await Promise.all([
      getAiSettings().catch(() => null),
      listAiProviders().catch(() => []),
    ]);
    if (aiSettings && aiSettings.enabled === false) {
      settingsEnabled = false;
    }

    const geminiProvider =
      providers.find((p) => p.enabled && p.protocolType === "google-gemini") ??
      providers.find((p) => p.enabled && p.isDefault) ??
      null;

    if (geminiProvider) {
      configuredModel = resolveApprovedGeminiModelName(geminiProvider.model);
      if (geminiProvider.apiKeyEnc) {
        try {
          providerApiKey = decryptSecret(geminiProvider.apiKeyEnc);
        } catch {
          providerApiKey = null;
        }
      }
    } else if (aiSettings?.model) {
      configuredModel = resolveApprovedGeminiModelName(aiSettings.model);
    }
  } catch {
    // Safe fallback to environment defaults if DB settings not initialized yet
  }

  const internalAiEnabled =
    settingsEnabled && process.env.AQLAN_INTERNAL_AI_ENABLED !== "false";
  const resolvedApiKey =
    (providerApiKey && providerApiKey.trim()) ||
    (process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim()) ||
    null;

  // External cloud AI is strictly disabled by default unless explicitly opted in
  const externalAiEnabled = Boolean(
    settingsEnabled &&
      process.env.AQLAN_EXTERNAL_AI_ENABLED === "true" &&
      resolvedApiKey,
  );

  return {
    internalAiEnabled,
    externalAiEnabled,
    providerModel: configuredModel,
    geminiApiKey: resolvedApiKey,
  };
}

async function computeLiveAdminTasksSummary(today: string) {
  await ensureSchema();
  await ensureOrthoWorkspaceSchema();
  const pool = getPool();

  const [visitsRes, orthoRes, draftAdjRes] = await Promise.all([
    pool.query<{
      total: string | number;
      waiting: string | number;
      in_chair: string | number;
      done: string | number;
    }>(
      `SELECT
         COUNT(*)::int AS total,
         COUNT(*) FILTER (WHERE status IN ('waiting', 'called'))::int AS waiting,
         COUNT(*) FILTER (WHERE status = 'in_chair')::int AS in_chair,
         COUNT(*) FILTER (WHERE status IN ('done', 'finished'))::int AS done
       FROM visits
       WHERE (arrived_at AT TIME ZONE $1)::date = $2::date`,
      [CLINIC_TIME_ZONE, today],
    ),
    pool.query<{
      pending_diag: string | number;
      pending_plan: string | number;
    }>(
      `SELECT
         COUNT(*) FILTER (WHERE COALESCE(w.diagnosis_approved, FALSE) = FALSE)::int AS pending_diag,
         COUNT(*) FILTER (WHERE COALESCE(w.plan_approved, FALSE) = FALSE)::int AS pending_plan
       FROM ortho_cases c
       LEFT JOIN ortho_case_workspaces w ON w.case_id = c.id
       WHERE c.status IN ('active', 'retention')`,
    ),
    pool.query<{ draft_count: string | number }>(
      `SELECT COUNT(*)::int AS draft_count
       FROM ortho_adjustments a
       JOIN ortho_cases c ON c.id = a.case_id
       LEFT JOIN ortho_adjustment_locks l ON l.adjustment_id = a.id
       WHERE c.status IN ('active', 'retention')
         AND COALESCE(l.locked, FALSE) = FALSE`,
    ),
  ]);

  const v = visitsRes.rows[0];
  const o = orthoRes.rows[0];
  const d = draftAdjRes.rows[0];
  return {
    todayDate: today,
    todayVisitsTotal: Number(v?.total ?? 0),
    waitingCount: Number(v?.waiting ?? 0),
    inChairCount: Number(v?.in_chair ?? 0),
    doneCount: Number(v?.done ?? 0),
    pendingDiagnosisApprovals: Number(o?.pending_diag ?? 0),
    pendingPlanApprovals: Number(o?.pending_plan ?? 0),
    pendingDraftSessions: Number(d?.draft_count ?? 0),
  };
}

export async function GET() {
  const canonical = await canonicalAqlanOrthoAiGet();
  if (canonical) return canonical;

  const session = await requireSession();
  if (!session) return NextResponse.json({ message: "انتهت الجلسة." }, { status: 401 });

  if (session.role !== "admin") return NextResponse.json({ message: "إدارة المساعد مخصصة للمخوّل." }, { status: 403, headers: NO_STORE });
  const perms = await resolveSessionOrthoPermissions(session);
  if (!perms.isOwner && !perms.permissions["ortho.settings.manage"]) {
    return NextResponse.json(
      { message: "استعراض سجل استخدام عقلان المساعد الذكي محصور بمالك المركز أو مسؤول الصلاحيات." },
      { status: 403 },
    );
  }

  await ensureSchema();
  const [logs, runtimeCfg] = await Promise.all([
    listAqlanAiUsageLogs(60),
    resolveClinicAiRuntimeConfig(),
  ]);

  return NextResponse.json({
    assistantName: OFFICIAL_ASSISTANT_NAME,
    logs,
    internalAiEnabled: runtimeCfg.internalAiEnabled,
    externalAiEnabled: runtimeCfg.externalAiEnabled,
    providerModel: runtimeCfg.providerModel,
  });
}

export async function POST(request: Request) {
  const canonical = await canonicalAqlanOrthoAiPost(request);
  if (canonical) return canonical;

  const session = await requireSession();
  if (!session) return NextResponse.json({ message: "انتهت الجلسة." }, { status: 401 });

  if (!["admin", "reception", "doctor"].includes(session.role)) return NextResponse.json({ message: "استخدام المساعد غير مصرح لحسابك." }, { status: 403, headers: NO_STORE });
  const perms = await resolveSessionOrthoPermissions(session);
  if (!perms.isOwner && !perms.permissions["ortho.ai.use"]) {
    return NextResponse.json({ message: "استخدام عقلان المساعد الذكي غير مفعّل لحسابك." }, { status: 403 });
  }

  interface AqlanOrthoRequestBody {
    mode?: "local_deterministic" | "external_educational";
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
    caseId?: number;
    patientId?: string;
    query?: string;
    bookingProposal?: {
      scheduledDate: string;
      scheduledTime?: string;
      durationMinutes?: number;
      reason?: string;
    };
    language?: "ar" | "en";
  }

  let body: AqlanOrthoRequestBody;
  try {
    body = await readJsonBody<AqlanOrthoRequestBody>(request, AI_CHAT_BODY_LIMIT_BYTES);
  } catch (error) {
    return bodyErrorResponse(error) ?? NextResponse.json({ message: "طلب غير صالح." }, { status: 400 });
  }

  const mode = body.mode === "external_educational" ? "external_educational" : "local_deterministic";
  const action = body.action || "completeness_audit";
  const language = body.language === "en" ? "en" : "ar";

  await ensureSchema();
  await ensureOrthoWorkspaceSchema();
  const runtimeCfg = await resolveClinicAiRuntimeConfig();

  // DB-backed per-user rate & token quota enforcement
  const usageWindow = await countActorAiUsageWindow(session.username, 60);
  const maxReqs = mode === "external_educational" ? MAX_EXTERNAL_REQUESTS_PER_HOUR : MAX_LOCAL_REQUESTS_PER_HOUR;
  if (usageWindow.requestCount >= maxReqs || usageWindow.totalTokens >= MAX_TOKENS_PER_HOUR) {
    await logAqlanAiUsage({
      actorUsername: session.username,
      actorRole: session.role,
      mode,
      action,
      modelName: runtimeCfg.providerModel,
      status: "rate_limited",
      summary: `Quota exceeded (${usageWindow.requestCount} reqs / ${usageWindow.totalTokens} tokens in 60m)`,
    });
    return NextResponse.json(
      {
        message:
          language === "ar"
            ? "تم تجاوز الحد المسموح لاستخدام المساعد الذكي خلال الساعة الحالية. يرجى الانتظار قليلًا."
            : "AI Assistant hourly rate or token quota exceeded. Please try again shortly.",
      },
      { status: 429 },
    );
  }

  // Extract numeric caseId from either caseId or patientId ("ortho-case-123")
  let numericCaseId = Number(body.caseId);
  if ((!Number.isInteger(numericCaseId) || numericCaseId <= 0) && typeof body.patientId === "string") {
    const m = /ortho-case-(\d+)/.exec(body.patientId);
    if (m) numericCaseId = Number(m[1]);
  }

  if (mode === "local_deterministic") {
    if (!runtimeCfg.internalAiEnabled) {
      return NextResponse.json(
        {
          message:
            language === "ar"
              ? "المحرك المحلي لعقلان المساعد الذكي معطّل حاليًا من إعدادات المركز."
              : "Internal AQLAN AI Assistant is currently disabled in clinic settings.",
        },
        { status: 403 },
      );
    }

    if (action === "scientific_library") {
      const q = (body.query || "").trim().toLowerCase();
      const references = q
        ? ORTHO_SCIENTIFIC_LIBRARY.filter(
            (r) =>
              r.titleAr.toLowerCase().includes(q) ||
              r.titleEn.toLowerCase().includes(q) ||
              r.authors.toLowerCase().includes(q) ||
              r.source.toLowerCase().includes(q) ||
              r.summaryAr.toLowerCase().includes(q) ||
              r.summaryEn.toLowerCase().includes(q) ||
              r.clinicalIndicationsAr.toLowerCase().includes(q),
          )
        : [...ORTHO_SCIENTIFIC_LIBRARY];
      await logAqlanAiUsage({
        actorUsername: session.username,
        actorRole: session.role,
        mode,
        action,
        modelName: "aqlan-local-library-v2",
        summary: `Scientific query (${references.length} hits)`,
      });
      return NextResponse.json({
        assistantName: OFFICIAL_ASSISTANT_NAME,
        mode,
        action,
        references,
        externalAiEnabled: runtimeCfg.externalAiEnabled,
      });
    }

    if (action === "templates") {
      await logAqlanAiUsage({
        actorUsername: session.username,
        actorRole: session.role,
        mode,
        action,
        modelName: "aqlan-local-templates-v2",
        summary: `Loaded ${AQLAN_LOCAL_TEMPLATES.length} clinical templates`,
      });
      return NextResponse.json({
        assistantName: OFFICIAL_ASSISTANT_NAME,
        mode,
        action,
        templates: AQLAN_LOCAL_TEMPLATES,
        externalAiEnabled: runtimeCfg.externalAiEnabled,
      });
    }

    if (action === "navigation_helper") {
      const navTarget = resolveOrthoNavigationHelper(body.query || "", {
        canViewPatients: Boolean(perms.isOwner || (perms.permissions["ortho.module.access"] && !perms.blindEntryMode)),
        canViewAppointments: session.role === "admin" || session.role === "reception" || session.role === "doctor",
        canViewFinance: Boolean(perms.isOwner || (session.role === "admin" && perms.permissions["ortho.finance.view"])),
        canManageSettings: Boolean(perms.isOwner || perms.permissions["ortho.settings.manage"]),
      });
      await logAqlanAiUsage({
        actorUsername: session.username,
        actorRole: session.role,
        mode,
        action,
        modelName: "aqlan-local-nav-v2",
        summary: navTarget ? `Nav -> ${navTarget.href}` : "No authorized nav target",
      });
      return NextResponse.json({
        assistantName: OFFICIAL_ASSISTANT_NAME,
        mode,
        action,
        navigationTarget: navTarget ?? undefined,
      });
    }

    if (action === "patient_search") {
      if (perms.blindEntryMode || (!perms.isOwner && !perms.permissions["ortho.data.read"])) {
        return NextResponse.json(
          { message: "البحث في سجلات حالات التقويم غير متاح في وضع الإدخال الأعمى أو بدون صلاحية القراءة." },
          { status: 403 },
        );
      }
      const q = (body.query || "").trim();
      if (!q || q.length < 2) {
        return NextResponse.json({ mode, action, searchResults: [] });
      }
      const pool = getPool();
      const { rows } = await pool.query<{
        case_id: number;
        patient_id: number;
        full_name: string;
        file_number: string | null;
        phase: string;
        status: string;
        doctor_name: string | null;
      }>(
        `SELECT c.id AS case_id,
                c.patient_id,
                p.full_name,
                p.file_number,
                c.phase,
                c.status,
                u.display_name AS doctor_name
         FROM ortho_cases c
         JOIN patients p ON p.id = c.patient_id
         LEFT JOIN users u ON u.id = c.responsible_doctor_id
         WHERE p.full_name ILIKE $1
            OR COALESCE(p.file_number, '') ILIKE $1
            OR CAST(c.id AS TEXT) = $2
         ORDER BY c.id DESC
         LIMIT 20`,
        [`%${q}%`, q.replace(/\D/g, "") || "-1"],
      );

      const authorizedResults: Array<{
        caseId: number;
        patientId: number;
        caseNumber: string;
        fullName: string;
        phase: string;
        status: string;
        href: string;
      }> = [];

      for (const r of rows) {
        if (!(await canAccessPatient(session, r.patient_id))) continue;
        const casePerms = await resolveSessionOrthoPermissions(session, {
          patientId: String(r.patient_id),
          caseId: String(r.case_id),
          caseNumber: r.file_number || `ORTHO-${r.case_id}`,
          doctorName: r.doctor_name ?? undefined,
        });
        if (!casePerms.isOwner && (!casePerms.permissions["ortho.data.read"] || casePerms.blindEntryMode)) {
          continue;
        }
        authorizedResults.push({
          caseId: r.case_id,
          patientId: r.patient_id,
          caseNumber: r.file_number || `ORTHO-${r.case_id}`,
          fullName: r.full_name,
          phase: r.phase,
          status: r.status,
          href: orthoUnitHref(r.patient_id, r.case_id),
        });
      }

      await logAqlanAiUsage({
        actorUsername: session.username,
        actorRole: session.role,
        mode,
        action,
        modelName: "aqlan-local-search-v2",
        summary: `Authorized search (${authorizedResults.length} matches)`,
      });

      return NextResponse.json({
        assistantName: OFFICIAL_ASSISTANT_NAME,
        mode,
        action,
        searchResults: authorizedResults,
      });
    }

    if (
      action === "completeness_audit" ||
      action === "data_conflict_check" ||
      action === "report_draft_helper" ||
      action === "prepare_appointment_booking"
    ) {
      if (!Number.isInteger(numericCaseId) || numericCaseId <= 0) {
        return NextResponse.json({ message: "حدّد حالة التقويم أولًا لتنفيذ هذا الإجراء." }, { status: 400 });
      }
      const data = await getHydratedOrthoWorkspace(numericCaseId);
      if (!data) return NextResponse.json({ message: "الحالة غير موجودة." }, { status: 404 });
      if (!(await canAccessPatient(session, data.patient.id))) {
        return NextResponse.json({ message: "غير مصرّح لك بالوصول لهذه الحالة." }, { status: 403 });
      }
      const casePerms = await resolveSessionOrthoPermissions(session, {
        patientId: String(data.patient.id),
        caseId: String(numericCaseId),
        caseNumber: data.workspace.caseNumber,
        doctorName: data.orthoCase.responsibleDoctorName ?? undefined,
      });
      const canReadClinical =
        casePerms.isOwner || (Boolean(casePerms.permissions["ortho.data.read"]) && !casePerms.blindEntryMode);

      if (action === "data_conflict_check") {
        if (!canReadClinical) {
          return NextResponse.json({ message: "لا تملك صلاحية قراءة السجل لفحص التعارض." }, { status: 403 });
        }
        const conflictAudit = await detectWorkspaceDataConflicts(numericCaseId);
        await logAqlanAiUsage({
          actorUsername: session.username,
          actorRole: session.role,
          mode,
          action,
          modelName: "aqlan-local-conflict-v2",
          patientId: data.patient.id,
          caseId: numericCaseId,
          summary: `Conflicts=${conflictAudit.conflicts.length} (v${conflictAudit.version})`,
        });
        return NextResponse.json({
          assistantName: OFFICIAL_ASSISTANT_NAME,
          mode,
          action,
          conflictAudit,
        });
      }

      if (action === "report_draft_helper") {
        const reportOutline = buildReportPresentationDraftHelper(data.workspace, canReadClinical);
        await logAqlanAiUsage({
          actorUsername: session.username,
          actorRole: session.role,
          mode,
          action,
          modelName: "aqlan-local-report-v2",
          patientId: data.patient.id,
          caseId: numericCaseId,
          summary: `Report draft outline (${data.workspace.caseNumber})`,
        });
        return NextResponse.json({
          assistantName: OFFICIAL_ASSISTANT_NAME,
          mode,
          action,
          reportOutline,
        });
      }

      if (action === "prepare_appointment_booking") {
        if (session.role !== "admin" && session.role !== "reception" && session.role !== "doctor") {
          return NextResponse.json({ message: "لا تملك صلاحية حجز المواعيد." }, { status: 403 });
        }
        const prop = body.bookingProposal;
        const scheduledDate = prop?.scheduledDate?.trim() || "";
        if (!/^\d{4}-\d{2}-\d{2}$/.test(scheduledDate)) {
          return NextResponse.json({ message: "تاريخ الموعد المقترح غير صالح (YYYY-MM-DD)." }, { status: 400 });
        }
        const scheduledTime = prop?.scheduledTime && /^\d{2}:\d{2}$/.test(prop.scheduledTime) ? prop.scheduledTime : "10:00";
        const durationMinutes = Math.max(10, Math.min(180, Math.round(Number(prop?.durationMinutes) || 20)));
        const reason = (prop?.reason?.trim() || "شدّة ومتابعة تقويم أسنان").slice(0, 160);

        // Governed confirmation offer via clinic's native HMAC confirmation system (never mutates DB directly!)
        const payload = buildToolConfirmationPayload({
          userId: Number(session.userId) || 0,
          username: session.username,
          tool: "book_appointment",
          patientId: data.patient.id,
          params: {
            patientId: data.patient.id,
            scheduledDate,
            scheduledTime,
            durationMinutes,
            reason,
            orthoCaseId: numericCaseId,
          },
        });
        const offer = buildToolConfirmationOffer(payload, {
          title: "تأكيد حجز موعد متابعة تقويم",
          description: "يقترح المساعد الذكي الموعد التالي ولا يثبّته في جدول العيادة إلا بتأكيدك الصريح.",
          patientLabel: data.patient.fullName,
          fields: [
            { label: "المريض", value: data.patient.fullName },
            { label: "التاريخ", value: scheduledDate },
            { label: "الوقت", value: scheduledTime },
            { label: "المدة", value: `${durationMinutes} دقيقة` },
            { label: "السبب", value: reason },
          ],
        });

        await logAqlanAiUsage({
          actorUsername: session.username,
          actorRole: session.role,
          mode,
          action,
          modelName: "aqlan-local-booking-v2",
          patientId: data.patient.id,
          caseId: numericCaseId,
          summary: `Issued confirmation offer for ${scheduledDate} ${scheduledTime}`,
        });

        return NextResponse.json({
          assistantName: OFFICIAL_ASSISTANT_NAME,
          mode,
          action,
          bookingConfirmation: {
            token: offer.token,
            expiresAt: new Date(offer.expiresAt).toISOString(),
            summaryAr: `عرض حجز موقّع للمريض ${data.patient.fullName} بتاريخ ${scheduledDate} الساعة ${scheduledTime} (${reason}) — بانتظار التأكيد الصريح.`,
            summaryEn: `Signed booking proposal for ${data.patient.fullName} on ${scheduledDate} at ${scheduledTime} (${reason}) — awaiting explicit confirmation.`,
            bookingHref: `/appointments?patientId=${data.patient.id}&date=${encodeURIComponent(scheduledDate)}`,
          },
        });
      }

      const report = buildLocalCompletenessAudit(data.workspace, canReadClinical, DEFAULT_REQUIRED_VIEWS_T0);
      await logAqlanAiUsage({
        actorUsername: session.username,
        actorRole: session.role,
        mode,
        action,
        modelName: "aqlan-local-rules-v2",
        patientId: data.patient.id,
        caseId: numericCaseId,
        summary: `Completeness score ${report.scorePct}%`,
      });
      return NextResponse.json({
        assistantName: OFFICIAL_ASSISTANT_NAME,
        mode,
        action,
        report,
        externalAiEnabled: runtimeCfg.externalAiEnabled,
      });
    }

    // Admin / Daily Clinic Operations Summary — restricted to authorized clinical/admin staff
    if (
      !perms.isOwner &&
      session.role !== "admin" &&
      session.role !== "doctor" &&
      !perms.permissions["ortho.settings.manage"]
    ) {
      return NextResponse.json(
        { message: "لا تملك صلاحية استعراض ملخص العمليات الإدارية والاعتمادات المعلّقة." },
        { status: 403 },
      );
    }

    const today = clinicDateString(new Date(), CLINIC_TIME_ZONE);
    const summary = await computeLiveAdminTasksSummary(today);
    await logAqlanAiUsage({
      actorUsername: session.username,
      actorRole: session.role,
      mode,
      action: "admin_tasks",
      modelName: "aqlan-local-ops-v2",
      summary: `Visits=${summary.todayVisitsTotal}, PendingDiag=${summary.pendingDiagnosisApprovals}`,
    });
    return NextResponse.json({
      assistantName: OFFICIAL_ASSISTANT_NAME,
      mode,
      action: "admin_tasks",
      summary,
      externalAiEnabled: runtimeCfg.externalAiEnabled,
    });
  }

  // External Educational AI — disabled by default + hard Zero-PHI firewall!
  if (!runtimeCfg.externalAiEnabled || !runtimeCfg.geminiApiKey) {
    return NextResponse.json(
      {
        message:
          language === "ar"
            ? "الذكاء الاصطناعي السحابي الخارجي معطّل افتراضيًا لحماية خصوصية المرضى. استخدم الوضع المحلي المجاني (AQLAN AI Assistant — عقلان المساعد الذكي) أو فعّل AQLAN_EXTERNAL_AI_ENABLED=true."
            : "External cloud AI is disabled by default for patient privacy. Use local deterministic mode or enable AQLAN_EXTERNAL_AI_ENABLED=true.",
      },
      { status: 403 },
    );
  }

  const query = (body.query || "").trim();
  if (!query || query.length > 1500) {
    return NextResponse.json({ message: "السؤال التعليمي مطلوب (بحد أقصى 1500 حرف)." }, { status: 400 });
  }

  const patientsRes = await getPool().query<{
    full_name: string | null;
    phone: string | null;
    file_number: string | null;
  }>(`SELECT full_name, phone, file_number FROM patients ORDER BY id DESC LIMIT 500`);
  const knownIdentifiers: string[] = [];
  for (const p of patientsRes.rows) {
    if (p.full_name && p.full_name.trim().length >= 4) knownIdentifiers.push(p.full_name.trim());
    if (p.phone && p.phone.trim().length >= 6) knownIdentifiers.push(p.phone.trim());
    if (p.file_number && p.file_number.trim().length >= 4) knownIdentifiers.push(p.file_number.trim());
  }

  const phiScan = detectClinicalPhiInPrompt(query, knownIdentifiers);
  if (phiScan.blocked) {
    await logAqlanAiUsage({
      actorUsername: session.username,
      actorRole: session.role,
      mode,
      action: "general_education",
      modelName: "phi-firewall",
      phiBlocked: true,
      status: "blocked_phi",
      summary: phiScan.reasonEn,
    });
    return NextResponse.json(
      {
        message: language === "ar" ? phiScan.reasonAr : phiScan.reasonEn,
      },
      { status: 400 },
    );
  }

  const activeModel = runtimeCfg.providerModel;
  const ai = new GoogleGenAI({
    apiKey: runtimeCfg.geminiApiKey,
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });

  try {
    const response = await ai.models.generateContent({
      model: activeModel,
      contents: query,
      config: {
        systemInstruction: [
          "You are AQLAN AI Assistant (عقلان المساعد الذكي), an educational orthodontic reference assistant for licensed clinicians.",
          `Answer in ${language === "ar" ? "clear clinical Arabic with standard orthodontic English terms where helpful" : "clear clinical English"}.`,
          "Provide general evidence-based orthodontic educational guidance only (never diagnose a specific patient or accept patient-identifiable data).",
        ].join(" "),
      },
    });

    const answer = response.text || "";
    const promptTokens = Number(response.usageMetadata?.promptTokenCount ?? 0);
    const completionTokens = Number(response.usageMetadata?.candidatesTokenCount ?? 0);
    const totalTokens = Number(
      response.usageMetadata?.totalTokenCount ??
        (promptTokens + completionTokens || Math.ceil((query.length + answer.length) / 4)),
    );

    await logAqlanAiUsage({
      actorUsername: session.username,
      actorRole: session.role,
      mode,
      action: "general_education",
      modelName: activeModel,
      promptTokens,
      completionTokens,
      estimatedTokens: totalTokens,
      billedCostUsd: null,
      estimatedCostUsd: 0,
      summary: query.slice(0, 120),
    });
    await recordAudit({
      action: "ortho.ai.aqlan_use",
      entity: "ortho_ai",
      entityId: "external_educational",
      details: { mode, model: activeModel, promptTokens, completionTokens, totalTokens },
      actor: session.username,
      actorRole: session.role,
    });

    return NextResponse.json({
      assistantName: OFFICIAL_ASSISTANT_NAME,
      mode,
      action: "general_education",
      model: activeModel,
      answer,
      promptTokens,
      completionTokens,
      estimatedTokens: totalTokens,
      billedCostUsd: null,
      estimatedCostUsd: 0,
    });
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : "خطأ غير متوقع من مزود الذكاء الاصطناعي.";
    await logAqlanAiUsage({
      actorUsername: session.username,
      actorRole: session.role,
      mode,
      action: "general_education",
      modelName: activeModel,
      status: "error",
      summary: errMsg.slice(0, 120),
    });
    return NextResponse.json(
      {
        message:
          language === "ar"
            ? `تعذّر إتمام الاستعلام التعليمي عبر Gemini: ${errMsg}`
            : `Failed to complete educational Gemini query: ${errMsg}`,
      },
      { status: 502 },
    );
  }
}

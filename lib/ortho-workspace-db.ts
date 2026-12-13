import crypto from "node:crypto";
import { isDocumentEditorCopy } from "./document-editor-copy";
import * as dbMod from "./db";
import { deriveAlerts, HISTORY_QUESTIONS } from "./medical-history";
import { wiresFor } from "./ortho";
import {
  ensureOrthoAdjustmentPhotosSchema,
  normalizeCapturePhase,
  resolveActiveVisitIdForPatient,
  setAdjustmentLock,
  type SqlQueryable,
} from "./ortho-adjustment-photos-db";
import { readCaseFinancialReference } from "./ortho-financial-reference-db";
import { validateAndRecomputeCephAnalysis } from "./orthocore/orthoMath";
import {
  evaluateAllOrthoPermissions,
  type OrthoPermissionKey,
} from "./orthocore/orthoPermissions";
import { clinicDateString } from "./schedule";
import type {
  AnalysisMetric,
  CapturePhase,
  CaseStage,
  ExamField,
  MeasurementAnalysis,
  MediaKind,
  MediaRecord,
  OrthoPhase,
  PatientCase,
  RecordStage,
  ToothStatus,
  TreatmentSession,
  TriStateField,
  WorkspaceWriteCommand,
} from "./orthocore/types";
import { createDefaultFdiChart } from "./orthocore/seedCases";

/**
 * Authoritative Single Source of Truth map across AQLAN Center Mini + OrthoCore.
 * `ortho_case_workspaces.workspace_json` NEVER overrides these canonical clinic tables.
 */
export const ORTHO_AUTHORITATIVE_FIELD_SOURCES = {
  patientDemographics: "patients (full_name, gender, birth_year, phone, address, patient_number)",
  medicalHistoryAndAlerts: "patient_medical_history + patients.medical_alert",
  dentalChart: "tooth_conditions (merged onto OrthoCore FDI chart)",
  caseHeaderAndDoctor:
    "ortho_cases (responsible_doctor_id, appliance, arches, slot, bracket_system, phase, status, planned_months, upper_wire, lower_wire, retainer, retainer_on, plan_id)",
  sessionsAndLocks:
    "ortho_adjustments (performing_doctor, visit_id, is_draft, wires, elastics, done_on) + ortho_adjustment_locks",
  sessionPhotosAndMedia: "patient_documents + ortho_adjustment_photos (single storage reference)",
  cephalometrics:
    "ceph_analyses + ceph_landmarks + ceph_measurements (WebCeph) + ortho_case_workspaces.workspace_json.analyses (OrthoCore verified)",
  nextAppointment: "appointments (status IN ('booked', 'arrived'))",
  financialReference:
    "treatment_plans + invoices + invoice_payments + visits via readCaseFinancialReference (read-only, never stored in workspace_json)",
} as const;

/**
 * Schema is provisioned strictly via migrations 0095-0097 / ensureOrthoPhase2Schema in lib/db.ts.
 * Zero runtime CREATE TABLE IF NOT EXISTS statements execute during HTTP requests.
 */
export async function ensureOrthoWorkspaceSchema(): Promise<void> {
  await dbMod.ensureSchema();
  await ensureOrthoAdjustmentPhotosSchema();
}

function mapPhaseToStage(phase: string | null | undefined, status: string | null | undefined): CaseStage {
  if (status === "completed") return "completed";
  if (status === "retention" || phase === "retention") return "retention";
  if (phase === "finishing") return "finishing";
  return "active_treatment";
}

function mapStageToNativePhaseAndStatus(
  stage: CaseStage,
  sessions: TreatmentSession[],
  currentStatus: string,
): { phase: OrthoPhase; status: "active" | "retention" | "completed" | "discontinued" } {
  if (currentStatus === "discontinued") {
    return { phase: "aligning", status: "discontinued" };
  }
  if (stage === "completed") {
    return { phase: "retention", status: "completed" };
  }
  if (stage === "retention") {
    return { phase: "retention", status: "retention" };
  }
  if (stage === "finishing") {
    return { phase: "finishing", status: "active" };
  }
  const latestPhase = sessions[0]?.orthoPhase;
  if (
    latestPhase === "aligning" ||
    latestPhase === "working" ||
    latestPhase === "finishing" ||
    latestPhase === "retention"
  ) {
    return {
      phase: latestPhase,
      status: latestPhase === "retention" ? "retention" : "active",
    };
  }
  return { phase: "aligning", status: "active" };
}

function mapRetainerStringToNative(raw: string | undefined | null): "hawley" | "essix" | "bonded" | "none" | null {
  if (!raw) return null;
  const lower = raw.trim().toLowerCase();
  if (!lower) return null;
  if (lower === "none" || lower.includes("لم يُسل")) return "none";
  if (lower.includes("hawley") || lower.includes("هاولي")) return "hawley";
  if (
    lower.includes("essix") ||
    lower.includes("شفاف") ||
    lower.includes("شفّاف") ||
    lower.includes("حراري") ||
    lower.includes("vivera")
  ) {
    return "essix";
  }
  if (
    lower.includes("bonded") ||
    lower.includes("fixed") ||
    lower.includes("ثابت") ||
    lower.includes("ملصق") ||
    lower.includes("سلك")
  ) {
    return "bonded";
  }
  return null;
}

function mapDocToMediaKind(kind: string): MediaKind {
  if (kind === "opg" || kind === "ceph" || kind === "xray") return "radiograph";
  if (kind === "cbct") return "dicom";
  if (kind === "model_3d") return "model3d";
  if (kind === "photo" || kind === "image") return "photo";
  return "document";
}

function mapDocToViewType(kind: string, photoView: string | null): string {
  if (kind === "opg") return "panoramic_opg";
  if (kind === "ceph") return "lateral_ceph";
  if (kind === "cbct") return "cbct";
  if (kind === "model_3d") return "model_3d";
  if (photoView === "front" || photoView === "frontal") return "intraoral_frontal";
  if (photoView === "right") return "intraoral_right";
  if (photoView === "left") return "intraoral_left";
  if (photoView === "upper_occlusal" || photoView === "upper") return "intraoral_upper";
  if (photoView === "lower_occlusal" || photoView === "lower") return "intraoral_lower";
  if (photoView === "smile") return "extraoral_smile";
  if (photoView === "profile") return "extraoral_profile";
  if (photoView === "face_frontal") return "extraoral_frontal";
  return photoView || "other";
}

function mapPhotoStageToRecordStage(photoStage: string | null): RecordStage {
  if (photoStage === "pre" || photoStage === "initial") return "T0";
  if (photoStage === "debond" || photoStage === "post") return "T2";
  if (photoStage === "retention") return "T3";
  return "T1";
}

function mapCephPhaseToRecordStage(phase: string | null | undefined): RecordStage {
  if (phase === "pretreatment") return "T0";
  if (phase === "posttreatment") return "T2";
  if (phase === "followup") return "T3";
  return "T1";
}

function mapApplianceType(
  appliance: string | null | undefined,
): PatientCase["treatmentPlan"]["mechanotherapy"]["applianceType"] {
  if (appliance === "clear_aligners" || appliance === "aligner" || appliance === "aligners") return "clear_aligners";
  if (appliance === "self_ligating") return "fixed_self_ligating";
  if (appliance === "removable" || appliance === "functional") return "removable_functional";
  if (appliance === "hybrid") return "hybrid";
  return "fixed_mbt";
}

function mapClinicToothConditionToOrthoStatus(condition: string): ToothStatus | null {
  const c = condition.toLowerCase();
  if (c === "missing" || c === "extracted") return "missing";
  if (c === "unerupted") return "unerupted";
  if (c === "impacted") return "impacted";
  if (c === "caries" || c === "decay" || c === "fracture") return "caries";
  if (
    c === "filling" ||
    c === "crown" ||
    c === "root_canal" ||
    c === "restored" ||
    c === "bridge_abutment"
  ) {
    return "restored";
  }
  if (c === "extraction_planned") return "extract_planned";
  if (c === "ortho_bracket" || c === "bracketed") return "bracketed";
  if (c === "healthy" || c === "sound" || c === "present") return "present";
  return null;
}

const unexaminedField = (): ExamField => ({ status: "not_examined", value: "" });
const unrecordedTriState = (): TriStateField => ({ status: "unrecorded", value: "" });

function canonicalizeForJson(val: unknown): unknown {
  if (val === undefined || val === null || typeof val !== "object") {
    return val ?? null;
  }
  if (Array.isArray(val)) {
    return val.map((item) => canonicalizeForJson(item));
  }
  const obj = val as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    if (obj[key] !== undefined) {
      sorted[key] = canonicalizeForJson(obj[key]);
    }
  }
  return sorted;
}

function stableJson(val: unknown): string {
  return JSON.stringify(canonicalizeForJson(val));
}

interface AdjustmentExtraMeta {
  performingDoctor: string | null;
  visitId: number | null;
  isDraft: boolean;
  clientRequestKey: string | null;
}

interface ConnectedClinicSnapshot {
  nextAppointmentDate: string;
  medicalHistorySummary: {
    medicalField: TriStateField;
    allergiesField: TriStateField;
    medicationsField: TriStateField;
    alertHeadline: string | null;
    reviewedBy?: string;
    reviewedAt?: string;
  };
  toothConditions: Array<{ toothCode: string; condition: string; note: string | null }>;
  adjExtraMeta: Map<number, AdjustmentExtraMeta>;
  adjLocks: Map<
    number,
    {
      locked: boolean;
      approvedBy: string;
      approvedAt: string;
      reopenedBy: string | null;
      reopenedAt: string | null;
      reopenReason: string | null;
    }
  >;
  adjPhotos: Array<{
    adjustmentId: number;
    documentId: number;
    parentDocumentId: number | null;
    photoStage: string;
    capturePhase: CapturePhase;
    photoView: string;
    caption: string;
    isDerived: boolean;
    performingDoctor: string | null;
    visitId: number | null;
    takenAt: string;
    uploadedBy: string;
    clientUploadKey: string | null;
  }>;
  nativeCephAnalyses: MeasurementAnalysis[];
}

async function fetchConnectedClinicSnapshot(
  patient: NonNullable<Awaited<ReturnType<typeof dbMod.getPatient>>>,
  caseId: number,
  today: string,
  client?: SqlQueryable,
): Promise<ConnectedClinicSnapshot> {
  const pool = (client ?? dbMod.getPool()) as SqlQueryable;

  const [apptRes, medVersions, teethRes, adjMetaRes, locksRes, adjPhotosRes, cephRes] = await Promise.all([
    pool.query<{ scheduled_date: string }>(
      `SELECT scheduled_date::text AS scheduled_date
       FROM appointments
       WHERE patient_id = $1
         AND status IN ('booked', 'arrived')
         AND scheduled_date >= $2::date
       ORDER BY scheduled_date ASC, scheduled_time ASC
       LIMIT 1`,
      [patient.id, today],
    ),
    (client ? dbMod.listMedicalHistoryWith(client as never, patient.id) : dbMod.listMedicalHistory(patient.id)).catch(() => []),
    pool.query<{ tooth_code: number; condition: string; note: string | null }>(
      `SELECT DISTINCT ON (tooth_code) tooth_code, condition, note
       FROM tooth_conditions
       WHERE patient_id = $1
       ORDER BY tooth_code, recorded_at DESC, id DESC`,
      [patient.id],
    ),
    pool.query<{
      id: number;
      visit_id: number | null;
      performing_doctor: string | null;
      is_draft: boolean;
      client_request_key: string | null;
    }>(
      `SELECT id, visit_id, performing_doctor, COALESCE(is_draft, FALSE) AS is_draft, client_request_key
       FROM ortho_adjustments
       WHERE case_id = $1`,
      [caseId],
    ),
    pool.query<{
      adjustment_id: number;
      locked: boolean;
      approved_by: string;
      approved_at: string | Date;
      reopened_by: string | null;
      reopened_at: string | Date | null;
      reopen_reason: string | null;
    }>(
      `SELECT l.*
       FROM ortho_adjustment_locks l
       JOIN ortho_adjustments a ON a.id = l.adjustment_id
       WHERE a.case_id = $1`,
      [caseId],
    ),
    pool.query<{
      adjustment_id: number;
      document_id: number;
      parent_doc_id: number | null;
      photo_stage: string;
      capture_phase: string | null;
      photo_view: string;
      caption: string;
      is_derived: boolean;
      performing_doctor: string | null;
      visit_id: number | null;
      taken_at: string | Date;
      uploaded_by: string;
      client_upload_key: string | null;
    }>(
      `SELECT p.adjustment_id, p.document_id, parent_p.document_id AS parent_doc_id,
              p.photo_stage, p.capture_phase, p.photo_view, p.caption, p.is_derived,
              p.performing_doctor, p.visit_id, p.taken_at, p.uploaded_by, p.client_upload_key
       FROM ortho_adjustment_photos p
       JOIN patient_documents d ON d.id = p.document_id
       LEFT JOIN ortho_adjustment_photos parent_p ON parent_p.id = p.parent_photo_id
       WHERE p.case_id = $1 AND d.removed_at IS NULL
       ORDER BY p.taken_at DESC, p.id DESC`,
      [caseId],
    ),
    pool.query<{
      id: string | number;
      document_id: number;
      status: string;
      phase: string | null;
      mm_per_pixel: number | null;
      note: string | null;
      created_by: string;
      created_at: string | Date;
      completed_by: string | null;
      completed_at: string | Date | null;
    }>(
      `SELECT id, document_id, status, phase, mm_per_pixel, note, created_by, created_at, completed_by, completed_at
       FROM ceph_analyses
       WHERE patient_id = $1 AND status <> 'discarded' AND (ortho_case_id IS NULL OR ortho_case_id = $2)
       ORDER BY created_at ASC`,
      [patient.id, caseId],
    ),
  ]);

  const latestMed = medVersions[0] ?? null;
  const rawAlert =
    typeof patient.medicalAlert === "string" && patient.medicalAlert.trim() ? patient.medicalAlert.trim() : null;
  let medicalField: TriStateField = unrecordedTriState();
  let allergiesField: TriStateField = unrecordedTriState();
  let medicationsField: TriStateField = unrecordedTriState();
  let alertHeadline: string | null = rawAlert;

  if (latestMed) {
    const derived = deriveAlerts(latestMed);
    const yesConditions = HISTORY_QUESTIONS.filter((q) => latestMed.answers?.[q.key] === "yes").map((q) => q.label);
    const combinedConditions = [
      ...(rawAlert ? [`تنبيه ملف المريض: ${rawAlert}`] : []),
      ...yesConditions,
      ...(latestMed.notes ? [latestMed.notes] : []),
    ];
    medicalField =
      combinedConditions.length > 0
        ? {
            status: "recorded",
            value: combinedConditions.join(" · "),
            note: derived.map((d) => d.label).join("، ") || undefined,
          }
        : { status: "none", value: "لا توجد أمراض جهازية مسجلة في الاستمارة الطبية للمركز" };

    allergiesField =
      latestMed.allergies.length > 0
        ? {
            status: "recorded",
            value: latestMed.allergies.map((a) => `${a.substance}${a.reaction ? ` (${a.reaction})` : ""}`).join("، "),
          }
        : { status: "none", value: "لا توجد حساسية دوائية مسجلة" };

    medicationsField =
      latestMed.medications.length > 0
        ? {
            status: "recorded",
            value: latestMed.medications.map((m) => `${m.name}${m.dose ? ` ${m.dose}` : ""}`).join("، "),
          }
        : { status: "none", value: "لا توجد أدوية مستمرة مسجلة" };

    if (!alertHeadline && derived.length > 0) {
      alertHeadline = derived.map((d) => d.label).join(" · ");
    }
  } else if (rawAlert) {
    medicalField = { status: "recorded", value: rawAlert, note: "مزامن من التنبيه الطبي العام للمريض" };
  }

  const adjExtraMeta = new Map<number, AdjustmentExtraMeta>();
  for (const m of adjMetaRes.rows) {
    adjExtraMeta.set(Number(m.id), {
      performingDoctor: m.performing_doctor ?? null,
      visitId: m.visit_id !== null ? Number(m.visit_id) : null,
      isDraft: Boolean(m.is_draft),
      clientRequestKey: m.client_request_key ?? null,
    });
  }

  const adjLocks = new Map<
    number,
    {
      locked: boolean;
      approvedBy: string;
      approvedAt: string;
      reopenedBy: string | null;
      reopenedAt: string | null;
      reopenReason: string | null;
    }
  >();
  for (const l of locksRes.rows) {
    adjLocks.set(l.adjustment_id, {
      locked: l.locked,
      approvedBy: l.approved_by,
      approvedAt: new Date(l.approved_at).toISOString(),
      reopenedBy: l.reopened_by,
      reopenedAt: l.reopened_at ? new Date(l.reopened_at).toISOString() : null,
      reopenReason: l.reopen_reason,
    });
  }

  const nativeCephAnalyses: MeasurementAnalysis[] = [];
  if (cephRes.rows.length > 0) {
    const analysisIds = cephRes.rows.map((r) => Number(r.id));
    const [lmRes, measRes] = await Promise.all([
      pool.query<{ analysis_id: string | number; code: string; x: number; y: number }>(
        `SELECT analysis_id, code, x, y FROM ceph_landmarks WHERE analysis_id = ANY($1::bigint[])`,
        [analysisIds],
      ),
      pool.query<{ analysis_id: string | number; code: string; value: number }>(
        `SELECT analysis_id, code, value FROM ceph_measurements WHERE analysis_id = ANY($1::bigint[])`,
        [analysisIds],
      ),
    ]);

    for (let idx = 0; idx < cephRes.rows.length; idx++) {
      const c = cephRes.rows[idx];
      const cid = Number(c.id);
      const landmarks: Record<string, { x: number; y: number }> = {};
      for (const lm of lmRes.rows) {
        if (Number(lm.analysis_id) === cid) {
          landmarks[lm.code] = { x: Number(lm.x), y: Number(lm.y) };
        }
      }
      const metrics: AnalysisMetric[] = measRes.rows
        .filter((m) => Number(m.analysis_id) === cid)
        .map((m) => ({
          key: m.code,
          labelAr: m.code,
          labelEn: m.code,
          value: Number(m.value),
          unit: m.code.toLowerCase().includes("mm") || m.code.toLowerCase().includes("wits") ? "mm" : "deg",
          normRange: "—",
          formulaDesc: "مزامن من وحدة سيفالو المركز (WebCeph)",
          interpretation: "",
          requiresCalibration: false,
        }));

      nativeCephAnalyses.push({
        id: `webceph-${cid}`,
        version: idx + 1,
        stage: mapCephPhaseToRecordStage(c.phase),
        analysisType: "cephalometric",
        analysisSystem: "Steiner / WebCeph Clinic",
        templateName: `تحليل سيفالو المركز #${cid}`,
        normSource: "AQLAN WebCeph",
        linkedMediaId: `doc-${c.document_id}`,
        calibrationValid: Boolean(c.mm_per_pixel && c.mm_per_pixel > 0),
        calibrationSource: c.mm_per_pixel ? `WebCeph (${c.mm_per_pixel.toFixed(4)} mm/px)` : "غير معايَر",
        landmarks,
        landmarkCount: Object.keys(landmarks).length,
        metrics,
        notes: c.note ?? "",
        examiner: c.created_by,
        createdAt: new Date(c.created_at).toISOString(),
        approvedBy: c.status === "completed" ? (c.completed_by ?? c.created_by) : undefined,
        approvedAt: c.status === "completed" && c.completed_at ? new Date(c.completed_at).toISOString() : undefined,
      });
    }
  }

  return {
    nextAppointmentDate: apptRes.rows[0]?.scheduled_date ?? "",
    medicalHistorySummary: {
      medicalField,
      allergiesField,
      medicationsField,
      alertHeadline,
      reviewedBy: latestMed?.recordedBy,
      reviewedAt: latestMed?.recordedAt,
    },
    toothConditions: teethRes.rows.map((r) => ({
      toothCode: String(r.tooth_code),
      condition: r.condition,
      note: r.note,
    })),
    adjExtraMeta,
    adjLocks,
    adjPhotos: adjPhotosRes.rows.map((p) => ({
      adjustmentId: p.adjustment_id,
      documentId: p.document_id,
      parentDocumentId: p.parent_doc_id,
      photoStage: p.photo_stage,
      capturePhase: normalizeCapturePhase(p.capture_phase),
      photoView: p.photo_view,
      caption: p.caption,
      isDerived: p.is_derived,
      performingDoctor: p.performing_doctor,
      visitId: p.visit_id !== null ? Number(p.visit_id) : null,
      takenAt: new Date(p.taken_at).toISOString(),
      uploadedBy: p.uploaded_by,
      clientUploadKey: p.client_upload_key,
    })),
    nativeCephAnalyses,
  };
}

function buildBaselinePatientCase(
  patient: NonNullable<Awaited<ReturnType<typeof dbMod.getPatient>>>,
  orthoCase: NonNullable<Awaited<ReturnType<typeof dbMod.getOrthoCase>>>,
  documents: Awaited<ReturnType<typeof dbMod.listPatientDocuments>>,
  snapshot: ConnectedClinicSnapshot,
  version: number,
): PatientCase {
  const birthYear =
    typeof patient.birthYear === "number" && Number.isFinite(patient.birthYear) ? patient.birthYear : null;
  const age = birthYear ? Math.max(4, new Date().getFullYear() - birthYear) : 18;
  const dob = birthYear ? `${birthYear}-01-01` : `${new Date().getFullYear() - age}-01-01`;

  const fdiChart = createDefaultFdiChart();
  for (const tc of snapshot.toothConditions) {
    if (fdiChart[tc.toothCode]) {
      const mapped = mapClinicToothConditionToOrthoStatus(tc.condition);
      if (mapped) fdiChart[tc.toothCode].status = mapped;
      if (tc.note) fdiChart[tc.toothCode].note = tc.note;
    }
  }

  const slotKey = orthoCase.slot === "018" ? "018" : "022";
  const defaultWireSequence = wiresFor(slotKey).map((w) => w.code);

  const adjPhotoByDocId = new Map(snapshot.adjPhotos.map((p) => [p.documentId, p]));
  const extraDocIdsByAdj = new Map<number, string[]>();
  for (const p of snapshot.adjPhotos) {
    const list = extraDocIdsByAdj.get(p.adjustmentId) ?? [];
    const docKey = `doc-${p.documentId}`;
    if (!list.includes(docKey)) list.push(docKey);
    extraDocIdsByAdj.set(p.adjustmentId, list);
  }

  const sessions: TreatmentSession[] = (orthoCase.adjustments ?? []).map((adj, idx): TreatmentSession => {
    const lock = snapshot.adjLocks.get(adj.id);
    const meta = snapshot.adjExtraMeta.get(adj.id);
    const nativePhotoIds = (adj.photos ?? []).map((ph) => `doc-${ph.id}`);
    const linkedPhotoIds = extraDocIdsByAdj.get(adj.id) ?? [];
    const mergedPhotoIds = Array.from(new Set([...nativePhotoIds, ...linkedPhotoIds]));
    const isApproved = Boolean(lock?.locked || adj.visitSigned);
    const performingDoc = meta?.performingDoctor || adj.recordedBy;
    return {
      id: `adj-${adj.id}`,
      visitNumber: orthoCase.adjustments.length - idx,
      date: adj.doneOn,
      clinician: performingDoc,
      performingDoctor: performingDoc,
      visitId: meta?.visitId ?? adj.visitId ?? null,
      isDraft: Boolean(meta?.isDraft),
      clientRequestKey: meta?.clientRequestKey ?? undefined,
      visitType: "routine",
      orthoPhase: (adj.phase as TreatmentSession["orthoPhase"]) ?? "aligning",
      archwireUpper: adj.upperWire ?? "",
      archwireLower: adj.lowerWire ?? "",
      alignerStage: "",
      elasticClass: (adj.elastics as TreatmentSession["elasticClass"]) ?? "none",
      elasticsInstructed: adj.elasticNote ?? "",
      auxiliariesUsed: [],
      cooperationLevel: "good",
      proceduresDone: adj.done ?? "",
      progressNotes: adj.note ?? "",
      activationDetails: "",
      symptomsOrBreakages: "",
      changesFromPrevious: "",
      nextVisitPlan: `شدّة متابعة بعد ${adj.nextWeeks} أسابيع`,
      nextIntervalWeeks: adj.nextWeeks || 4,
      suggestedNextDate: "",
      photoIds: mergedPhotoIds,
      status: isApproved ? "approved" : "draft",
      approvedBy: lock?.locked ? lock.approvedBy : undefined,
      approvedAt: lock?.locked ? lock.approvedAt : undefined,
      reopenedBy: lock?.reopenedBy ?? undefined,
      reopenedAt: lock?.reopenedAt ?? undefined,
      reopenedReason: lock?.reopenReason ?? undefined,
    };
  });

  const media: MediaRecord[] = documents.map((doc): MediaRecord => {
    const linkedAdjPhoto = adjPhotoByDocId.get(doc.id);
    return {
      id: `doc-${doc.id}`,
      title: linkedAdjPhoto?.caption || doc.title,
      mediaKind: mapDocToMediaKind(doc.kind),
      stage: mapPhotoStageToRecordStage(linkedAdjPhoto?.photoStage ?? doc.photoStage),
      capturePhase: linkedAdjPhoto?.capturePhase ?? "general",
      viewType: mapDocToViewType(doc.kind, linkedAdjPhoto?.photoView ?? doc.photoView),
      captureDate: doc.takenOn ?? doc.uploadedAt.slice(0, 10),
      uploadDate: doc.uploadedAt.slice(0, 10),
      source: doc.uploadedBy || "clinic_archive",
      notes: doc.note ?? "",
      originalUrl: `/api/documents/${doc.id}`,
      mimeType: doc.mimeType,
      calibration: {
        isCalibrated: false,
        pixelsPerMm: null,
        source: "uncalibrated",
        unit: "mm",
      },
      editorState: {
        rotationDeg: 0,
        tiltDeg: 0,
        brightness: 100,
        contrast: 100,
        anonymizeBar: { enabled: false, yPct: 28, hPct: 12 },
        annotations: [],
      },
      isDerivedCopy: Boolean(linkedAdjPhoto?.isDerived),
      parentMediaId: linkedAdjPhoto?.parentDocumentId ? `doc-${linkedAdjPhoto.parentDocumentId}` : undefined,
      sessionId: linkedAdjPhoto
        ? `adj-${linkedAdjPhoto.adjustmentId}`
        : doc.adjustmentId
          ? `adj-${doc.adjustmentId}`
          : undefined,
      visitId: linkedAdjPhoto?.visitId ?? null,
      capturedAt: linkedAdjPhoto?.takenAt,
      capturedByName: linkedAdjPhoto?.uploadedBy ?? doc.uploadedBy,
      clientUploadKey: linkedAdjPhoto?.clientUploadKey ?? undefined,
    };
  });

  const retainerLabel = orthoCase.retainer && orthoCase.retainer !== "none" ? orthoCase.retainer : "";

  return {
    id: `ortho-case-${orthoCase.id}`,
    workspaceVersion: version,
    caseNumber: patient.patientNumber ? `ORT-${patient.patientNumber}-${orthoCase.id}` : `ORT-${orthoCase.id}`,
    fullName: patient.fullName,
    fullNameEn: patient.fullName,
    gender: patient.gender === "female" ? "female" : "male",
    dateOfBirth: dob,
    phone: patient.phone ?? "",
    email: "",
    nationalId: "",
    address: patient.address ?? "",
    guardianName: "",
    guardianPhone: "",
    guardianRelation: "",
    referralSource: "",
    chiefComplaintPatientWords: orthoCase.note ?? "",
    patientExpectations: "",
    stage: mapPhaseToStage(orthoCase.phase, orthoCase.status),
    assignedDoctor: orthoCase.responsibleDoctorName ?? "الطبيب المعالج",
    nextAppointmentDate: snapshot.nextAppointmentDate,
    intakeToken: `case-${orthoCase.id}`,
    consents: {
      treatmentConsent: false,
      photoClinicalConsent: false,
      photoEducationalConsent: false,
      shareConsent: false,
      externalAiConsent: false,
    },
    questionnaire: {
      medicalHistory: snapshot.medicalHistorySummary.medicalField,
      dentalHistory:
        snapshot.toothConditions.length > 0
          ? {
              status: "recorded",
              value: `مزامن من المخطط السني للمركز (${snapshot.toothConditions.length} أسنان موثّقة)`,
            }
          : unrecordedTriState(),
      medications: snapshot.medicalHistorySummary.medicationsField,
      allergies: snapshot.medicalHistorySummary.allergiesField,
      previousOrtho: unrecordedTriState(),
      oralHabits: unrecordedTriState(),
      functionalComplaints: unrecordedTriState(),
      customFields: [],
      revisions: [],
      lastReviewedBy: snapshot.medicalHistorySummary.reviewedBy,
      lastReviewedAt: snapshot.medicalHistorySummary.reviewedAt,
    },
    clinicalExam: {
      examDate: orthoCase.startDate || clinicDateString(new Date(), dbMod.CLINIC_TIME_ZONE),
      examiner: orthoCase.responsibleDoctorName ?? "",
      extraoral: {
        symmetry: unexaminedField(),
        facialProportions: unexaminedField(),
        profile: unexaminedField(),
        lipCompetence: unexaminedField(),
        smileArc: unexaminedField(),
        gingivalDisplay: unexaminedField(),
        tmjFunction: unexaminedField(),
        notes: "",
      },
      intraoral: {
        dentitionStage: unexaminedField(),
        gingivalHealth: unexaminedField(),
        molarRelRight: unexaminedField(),
        molarRelLeft: unexaminedField(),
        canineRelRight: unexaminedField(),
        canineRelLeft: unexaminedField(),
        overjetMm: unexaminedField(),
        overbiteMm: unexaminedField(),
        midlineUpper: unexaminedField(),
        midlineLower: unexaminedField(),
        crowdingUpper: unexaminedField(),
        crowdingLower: unexaminedField(),
        crossbite: unexaminedField(),
        openBite: unexaminedField(),
        deepBite: unexaminedField(),
        archFormUpper: unexaminedField(),
        archFormLower: unexaminedField(),
        notes: "",
      },
      fdiChart,
    },
    media,
    analyses: [...snapshot.nativeCephAnalyses],
    problems: [],
    diagnosis: {
      objectiveFindingsSummary: "",
      clinicalInterpretation: "",
      skeletalClass: "",
      dentalClass: "",
      verticalPattern: "",
      missingDataNotes: "",
    },
    treatmentPlan: {
      estimatedDurationMonths: orthoCase.plannedMonths || 18,
      cooperationRequirements: "",
      referrals: [],
      phases: [],
      goals: [],
      alternatives: [],
      mechanotherapy: {
        applianceType: mapApplianceType(orthoCase.appliance),
        slotSize: slotKey,
        bracketPrescription: orthoCase.bracketSystem || `Slot .${slotKey}`,
        arches: orthoCase.arches,
        orthoPhase: orthoCase.phase,
        bracketSlot: `.${slotKey}`,
        wireSequence: defaultWireSequence,
        wireSequenceUpper: defaultWireSequence,
        wireSequenceLower: defaultWireSequence,
        elasticsProtocol: "",
        anchoragePlan: "",
        auxiliaries: [],
        notes: "",
      },
      versions: [],
    },
    sessions,
    retention: {
      debondDate: orthoCase.retainerOn ?? "",
      finalOutcomeVsGoals: "",
      upperRetainerType: retainerLabel,
      lowerRetainerType: retainerLabel,
      deliveryDate: orthoCase.retainerOn ?? "",
      wearProtocol: "",
      cooperation: "",
      followUpSchedule: [],
      repairsAndReplacements: [],
      postTreatmentChanges: "",
    },
    timeline: [],
    customReports: [],
    createdAt: orthoCase.startDate || clinicDateString(new Date(), dbMod.CLINIC_TIME_ZONE),
    updatedAt: new Date().toISOString(),
  };
}

export async function getHydratedOrthoWorkspace(caseId: number, client?: SqlQueryable) {
  if (!client) await ensureOrthoWorkspaceSchema();
  const today = clinicDateString(new Date(), dbMod.CLINIC_TIME_ZONE);
  const orthoCase = client
    ? await dbMod.getOrthoCaseWith(client as never, caseId, today)
    : await dbMod.getOrthoCase(caseId, today);
  if (!orthoCase) return null;
  const patient = client
    ? await dbMod.getPatientWith(client as never, orthoCase.patientId)
    : await dbMod.getPatient(orthoCase.patientId);
  if (!patient) return null;
  const [allDocs, snapshot] = await Promise.all([
    client
      ? dbMod.listPatientDocumentsWith(client as never, orthoCase.patientId, false)
      : dbMod.listPatientDocuments(orthoCase.patientId),
    fetchConnectedClinicSnapshot(patient, caseId, today, client),
  ]);
  // Strict per-case document isolation: never leak documents bound to another ortho_case_id!
  const editedCopyIds = new Set(allDocs.filter((d) => isDocumentEditorCopy(d.photoView)).map((d) => d.id));
  const docs = allDocs.filter((d) => !editedCopyIds.has(d.id) && (d.orthoCaseId == null || d.orthoCaseId === caseId));

  const pool = (client ?? dbMod.getPool()) as SqlQueryable;
  const { rows } = await pool.query<{
    workspace_json: (Partial<PatientCase> & { __lastClientRequestId?: string }) | null;
    version: number | null;
  }>(`SELECT workspace_json, COALESCE(version, 1) AS version FROM ortho_case_workspaces WHERE case_id = $1`, [caseId]);

  const currentVersion = Number(rows[0]?.version ?? 1);
  const baseline = buildBaselinePatientCase(patient, orthoCase, docs, snapshot, currentVersion);
  baseline.caseNumericId = caseId;
  baseline.patientNumericId = patient.id;
  const saved = rows[0]?.workspace_json;

  if (!saved || typeof saved !== "object" || Object.keys(saved).length === 0) {
    return { orthoCase, patient, workspace: baseline, version: currentVersion };
  }

  // 1. Authoritative Media Merge: patient_documents + ortho_adjustment_photos own storage URLs, session links, and capture phases
  const mergedMediaByUrl = new Map<string, MediaRecord>();
  for (const m of saved.media ?? []) {
    const documentId = m?.originalUrl && /^\/api\/documents\/(\d+)(?:[?#]|$)/.exec(m.originalUrl)?.[1];
    if (m?.originalUrl && !(documentId && editedCopyIds.has(Number(documentId)))) {
      mergedMediaByUrl.set(m.originalUrl, m);
    }
  }
  for (const dm of baseline.media) {
    const existingMedia = mergedMediaByUrl.get(dm.originalUrl);
    if (!existingMedia) {
      mergedMediaByUrl.set(dm.originalUrl, dm);
    } else {
      mergedMediaByUrl.set(dm.originalUrl, {
        ...existingMedia,
        sessionId: dm.sessionId ?? existingMedia.sessionId,
        capturePhase: dm.capturePhase && dm.capturePhase !== "general" ? dm.capturePhase : (existingMedia.capturePhase ?? dm.capturePhase),
        visitId: dm.visitId ?? existingMedia.visitId ?? null,
        capturedAt: dm.capturedAt ?? existingMedia.capturedAt,
        isDerivedCopy: dm.isDerivedCopy || Boolean(existingMedia.isDerivedCopy),
        parentMediaId: dm.parentMediaId ?? existingMedia.parentMediaId,
      });
    }
  }

  // 2. Authoritative Sessions Merge: ortho_adjustments + ortho_adjustment_locks own wires, dates, performingDoctor, visitId, draft state, and lock status
  const baselineSessionsById = new Map(baseline.sessions.map((s) => [s.id, s]));
  const savedSessionIds = new Set((saved.sessions ?? []).map((s) => s.id));
  const mergedSessions: TreatmentSession[] = [];
  for (const s of saved.sessions ?? []) {
    const native = baselineSessionsById.get(s.id);
    if (!native) {
      // Only retain unsynced draft sessions without adj- prefix if any
      if (!s.id.startsWith("adj-")) {
        mergedSessions.push(s);
      }
      continue;
    }
    const combinedPhotos = Array.from(new Set([...(native.photoIds ?? []), ...(s.photoIds ?? [])]));
    mergedSessions.push({
      ...s,
      date: native.date,
      clinician: native.performingDoctor || native.clinician || s.clinician,
      performingDoctor: native.performingDoctor || s.performingDoctor || native.clinician,
      visitId: native.visitId ?? s.visitId ?? null,
      isDraft: native.isDraft,
      archwireUpper: native.archwireUpper || s.archwireUpper,
      archwireLower: native.archwireLower || s.archwireLower,
      orthoPhase: native.orthoPhase || s.orthoPhase,
      elasticClass: native.elasticClass || s.elasticClass,
      photoIds: combinedPhotos,
      status: native.status === "approved" ? "approved" : "draft",
      approvedBy: native.status === "approved" ? (native.approvedBy ?? s.approvedBy) : undefined,
      approvedAt: native.status === "approved" ? (native.approvedAt ?? s.approvedAt) : undefined,
      reopenedBy: native.reopenedBy ?? s.reopenedBy,
      reopenedAt: native.reopenedAt ?? s.reopenedAt,
      reopenedReason: native.reopenedReason ?? s.reopenedReason,
    });
  }
  for (const nativeSess of baseline.sessions) {
    if (!savedSessionIds.has(nativeSess.id)) {
      mergedSessions.push(nativeSess);
    }
  }

  // 3. Merge native WebCeph analyses
  const savedAnalysisIds = new Set((saved.analyses ?? []).map((a) => a.id));
  const mergedAnalyses: MeasurementAnalysis[] = [...(saved.analyses ?? [])];
  for (const nc of snapshot.nativeCephAnalyses) {
    if (!savedAnalysisIds.has(nc.id)) {
      mergedAnalyses.push(nc);
    }
  }

  // 4. Sync live clinic Medical History & Medical Alert
  const savedQuestionnaire = saved.questionnaire ?? baseline.questionnaire;
  let syncedMedicalField = savedQuestionnaire.medicalHistory ?? baseline.questionnaire.medicalHistory;
  if (syncedMedicalField.status === "unrecorded" && baseline.questionnaire.medicalHistory.status !== "unrecorded") {
    syncedMedicalField = baseline.questionnaire.medicalHistory;
  } else if (
    snapshot.medicalHistorySummary.alertHeadline &&
    !syncedMedicalField.value.includes(snapshot.medicalHistorySummary.alertHeadline) &&
    !(syncedMedicalField.note ?? "").includes(snapshot.medicalHistorySummary.alertHeadline)
  ) {
    syncedMedicalField = {
      ...syncedMedicalField,
      status: "recorded",
      note: `تنبيه طبي بالملف العام: ${snapshot.medicalHistorySummary.alertHeadline}`,
    };
  }

  const syncedAllergies =
    (savedQuestionnaire.allergies?.status === "unrecorded" || !savedQuestionnaire.allergies) &&
    baseline.questionnaire.allergies.status !== "unrecorded"
      ? baseline.questionnaire.allergies
      : (savedQuestionnaire.allergies ?? baseline.questionnaire.allergies);

  const syncedMedications =
    (savedQuestionnaire.medications?.status === "unrecorded" || !savedQuestionnaire.medications) &&
    baseline.questionnaire.medications.status !== "unrecorded"
      ? baseline.questionnaire.medications
      : (savedQuestionnaire.medications ?? baseline.questionnaire.medications);

  // 5. Sync FDI Tooth Chart
  const mergedFdiChart = { ...baseline.clinicalExam.fdiChart, ...(saved.clinicalExam?.fdiChart ?? {}) };
  for (const tc of snapshot.toothConditions) {
    const cur = mergedFdiChart[tc.toothCode];
    const mapped = mapClinicToothConditionToOrthoStatus(tc.condition);
    if (cur && mapped && (cur.status === "present" || cur.status === "unerupted") && !cur.note) {
      mergedFdiChart[tc.toothCode] = {
        ...cur,
        status: mapped,
        note: tc.note ?? "",
      };
    }
  }

  // Strip any stale financialReference that might have existed in older JSON payloads
  const cleanSaved = { ...saved };
  delete cleanSaved.financialReference;

  const merged: PatientCase = {
    ...baseline,
    ...cleanSaved,
    id: baseline.id,
    workspaceVersion: currentVersion,
    caseNumber: baseline.caseNumber,
    fullName: patient.fullName,
    gender: baseline.gender,
    phone: patient.phone ?? saved.phone ?? "",
    address: patient.address ?? saved.address ?? "",
    // ortho_cases.responsibleDoctorName is authoritative when assigned
    assignedDoctor: orthoCase.responsibleDoctorName || saved.assignedDoctor || baseline.assignedDoctor,
    // Live booked appointment from clinic schedule is authoritative when present
    nextAppointmentDate: snapshot.nextAppointmentDate || saved.nextAppointmentDate || "",
    stage: baseline.stage,
    questionnaire: {
      ...savedQuestionnaire,
      medicalHistory: syncedMedicalField,
      allergies: syncedAllergies,
      medications: syncedMedications,
    },
    clinicalExam: {
      ...(saved.clinicalExam ?? baseline.clinicalExam),
      fdiChart: mergedFdiChart,
    },
    media: Array.from(mergedMediaByUrl.values()),
    analyses: mergedAnalyses,
    sessions: mergedSessions,
  };

  return { orthoCase, patient, workspace: merged, version: currentVersion };
}

/**
 * Deterministic cross-table integrity & conflict audit between ortho_case_workspaces
 * and authoritative clinic tables (ortho_cases, ortho_adjustments, appointments, finance).
 */
export async function detectWorkspaceDataConflicts(caseId: number, client?: SqlQueryable): Promise<{
  caseId: number;
  version: number;
  hasConflicts: boolean;
  conflicts: Array<{ field: string; authoritativeSource: string; workspaceValue: string; authoritativeValue: string }>;
}> {
  if (!client) await ensureOrthoWorkspaceSchema();
  const today = clinicDateString(new Date(), dbMod.CLINIC_TIME_ZONE);
  const orthoCase = client
    ? await dbMod.getOrthoCaseWith(client as never, caseId, today)
    : await dbMod.getOrthoCase(caseId, today);
  if (!orthoCase) {
    return { caseId, version: 0, hasConflicts: false, conflicts: [] };
  }
  const pool = (client ?? dbMod.getPool()) as SqlQueryable;
  const [wsRes, apptRes, finRef] = await Promise.all([
    pool.query<{ workspace_json: Partial<PatientCase> | null; version: number | null }>(
      `SELECT workspace_json, COALESCE(version, 1) AS version FROM ortho_case_workspaces WHERE case_id = $1`,
      [caseId],
    ),
    pool.query<{ scheduled_date: string }>(
      `SELECT scheduled_date::text AS scheduled_date
       FROM appointments
       WHERE patient_id = $1 AND status IN ('booked', 'arrived') AND scheduled_date >= $2::date
       ORDER BY scheduled_date ASC, scheduled_time ASC LIMIT 1`,
      [orthoCase.patientId, today],
    ),
    readCaseFinancialReference(pool as never, orthoCase.patientId, caseId),
  ]);

  const saved = wsRes.rows[0]?.workspace_json;
  const version = Number(wsRes.rows[0]?.version ?? 1);
  const conflicts: Array<{
    field: string;
    authoritativeSource: string;
    workspaceValue: string;
    authoritativeValue: string;
  }> = [];

  if (saved && typeof saved === "object") {
    if (
      orthoCase.responsibleDoctorName &&
      saved.assignedDoctor &&
      saved.assignedDoctor.trim() !== orthoCase.responsibleDoctorName.trim()
    ) {
      conflicts.push({
        field: "assignedDoctor",
        authoritativeSource: "ortho_cases.responsible_doctor_id",
        workspaceValue: saved.assignedDoctor,
        authoritativeValue: orthoCase.responsibleDoctorName,
      });
    }

    const bookedNext = apptRes.rows[0]?.scheduled_date ?? "";
    if (bookedNext && saved.nextAppointmentDate && saved.nextAppointmentDate !== bookedNext) {
      conflicts.push({
        field: "nextAppointmentDate",
        authoritativeSource: "appointments.scheduled_date",
        workspaceValue: saved.nextAppointmentDate,
        authoritativeValue: bookedNext,
      });
    }

    if ("financialReference" in saved && saved.financialReference) {
      conflicts.push({
        field: "financialReference",
        authoritativeSource: "treatment_plans + invoices + legacy_treatment_agreements",
        workspaceValue: "embedded_in_workspace_json",
        authoritativeValue: `state=${finRef.state},sources=${finRef.sources.length}`,
      });
    }
  }

  return {
    caseId,
    version,
    hasConflicts: conflicts.length > 0,
    conflicts,
  };
}

export interface WorkspaceSaveValidationError {
  ok: false;
  status: number;
  code?: string;
  currentVersion?: number;
  message: string;
}

export async function saveOrthoWorkspace(
  input: {
    caseId: number;
    workspace: PatientCase;
    actor: string;
    actorRole: string;
    expectedVersion?: number;
    clientRequestId?: string | null;
    command?: WorkspaceWriteCommand;
    isOwner?: boolean;
    permissions?: Partial<Record<OrthoPermissionKey, boolean>>;
    blindEntryMode?: boolean;
  },
  client?: dbMod.DbClient,
): Promise<{ ok: true; workspace: PatientCase; version: number; idempotentReplay?: boolean } | WorkspaceSaveValidationError> {
  if (!client) await ensureOrthoWorkspaceSchema();
  const today = clinicDateString(new Date(), dbMod.CLINIC_TIME_ZONE);
  const existingHydrated = await getHydratedOrthoWorkspace(input.caseId, client);
  if (!existingHydrated) {
    return { ok: false, status: 404, message: "حالة التقويم غير موجودة." };
  }
  const { orthoCase, workspace: prevWorkspace } = existingHydrated;

  const pool = (client ?? dbMod.getPool()) as SqlQueryable;
  const existingRowRes = await pool.query<{
    version: number;
    diagnosis_approved: boolean;
    plan_approved: boolean;
    ceph_clinician_approved: boolean;
    last_client_request_id: string | null;
  }>(
    `SELECT COALESCE(version, 1) AS version,
            diagnosis_approved,
            plan_approved,
            ceph_clinician_approved,
            workspace_json->>'__lastClientRequestId' AS last_client_request_id
     FROM ortho_case_workspaces
     WHERE case_id = $1`,
    [input.caseId],
  );
  const existingRow = existingRowRes.rows[0] ?? null;
  const currentVersion = existingRow ? Number(existingRow.version) : 1;
  const normalizedClientRequestId =
    typeof input.clientRequestId === "string" && input.clientRequestId.trim().length > 0
      ? input.clientRequestId.trim().slice(0, 128)
      : null;

  // Idempotent replay: if a dropped network response caused the client to retry the EXACT same request,
  // replay the committed workspace cleanly without 409 conflict or duplicate adjustments!
  if (
    existingRow &&
    normalizedClientRequestId &&
    existingRow.last_client_request_id &&
    existingRow.last_client_request_id === normalizedClientRequestId
  ) {
    return {
      ok: true,
      workspace: prevWorkspace,
      version: currentVersion,
      idempotentReplay: true,
    };
  }

  // Optimistic Concurrency Control (OCC): prevent silent overwrite of another doctor's edits
  if (
    existingRow &&
    input.expectedVersion !== undefined &&
    input.expectedVersion !== null &&
    Number(input.expectedVersion) !== currentVersion
  ) {
    return {
      ok: false,
      status: 409,
      code: "VERSION_CONFLICT",
      currentVersion,
      message: `تعارض في نسخة الملف السريري (النسخة الحالية على الخادم #${currentVersion} بينما النسخة المرسلة #${input.expectedVersion}). يرجى تحديث الصفحة ومراجعة تعديلات الطبيب الآخر قبل الحفظ.`,
    };
  }

  // Cross-case media smuggling check: reject any patient_document belonging to another patient or another ortho_case_id
  const referencedDocIds = new Set<number>();
  for (const m of input.workspace.media ?? []) {
    if (typeof m.documentId === "number" && Number.isInteger(m.documentId) && m.documentId > 0) {
      referencedDocIds.add(m.documentId);
    } else if (typeof m.id === "string" && /^doc-(\d+)$/.test(m.id)) {
      referencedDocIds.add(Number(m.id.slice(4)));
    }
  }
  if (referencedDocIds.size > 0) {
    const docIdsArr = [...referencedDocIds];
    const { rows: docCheckRows } = await pool.query<{
      id: number;
      patient_id: number;
      ortho_case_id: number | null;
    }>(
      `SELECT id, patient_id, ortho_case_id FROM patient_documents WHERE id = ANY($1::int[])`,
      [docIdsArr],
    );
    const byId = new Map(docCheckRows.map((r) => [Number(r.id), r]));
    for (const docId of docIdsArr) {
      const row = byId.get(docId);
      if (
        !row ||
        Number(row.patient_id) !== orthoCase.patientId ||
        (row.ortho_case_id !== null && Number(row.ortho_case_id) !== input.caseId)
      ) {
        return {
          ok: false,
          status: 400,
          code: "MEDIA_DOCUMENT_MISMATCH",
          message: "لا يجوز ربط صورة أو مستند يعود لحالة تقويم أو مريض آخر.",
        };
      }
    }
  }

  // Effective RBAC permissions for per-domain write & approval enforcement
  const isOwner = Boolean(input.isOwner);
  const orthoRole =
    input.actorRole === "admin" ||
    input.actorRole === "doctor" ||
    input.actorRole === "assistant"
      ? input.actorRole
      : "reception";
  const effectivePerms: Partial<Record<OrthoPermissionKey, boolean>> =
    input.permissions ??
    evaluateAllOrthoPermissions([], {
      userId: input.actor,
      username: input.actor,
      role: orthoRole,
      isOwner,
    });

  const hasPerm = (key: OrthoPermissionKey) => isOwner || Boolean(effectivePerms[key]);
  const canReopenApproved = hasPerm("ortho.records.reopen_approved");
  const nowIso = new Date().toISOString();

  // Never allow client payload to inject or mutate financial data
  const incoming: PatientCase = { ...input.workspace };
  delete incoming.financialReference;

  // 1. Questionnaire / Medical History domain gate
  const questionnaireChanged = stableJson(incoming.questionnaire) !== stableJson(prevWorkspace.questionnaire);
  const canWriteHistory =
    hasPerm("ortho.tab.questionnaire") &&
    (hasPerm("ortho.data.create") || hasPerm("ortho.data.edit") || hasPerm("ortho.data.blind_create"));
  if (questionnaireChanged && !canWriteHistory) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_DOMAIN_HISTORY",
      message: "لا تملك صلاحية تعديل الاستبيان أو التاريخ الطبي في ملف التقويم.",
    };
  }

  // 2. Clinical Exam domain gate
  const examChanged = stableJson(incoming.clinicalExam) !== stableJson(prevWorkspace.clinicalExam);
  const canWriteExam =
    hasPerm("ortho.tab.exam") && (hasPerm("ortho.data.create") || hasPerm("ortho.data.edit"));
  if (examChanged && !canWriteExam) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_DOMAIN_EXAM",
      message: "لا تملك صلاحية تعديل الفحص السريري أو المخطط السني للتقويم.",
    };
  }

  // 3. Diagnosis & Problem List domain + approval + lock gate
  let nextDiagnosis = incoming.diagnosis ?? prevWorkspace.diagnosis;
  const prevDiagApproved = Boolean(prevWorkspace.diagnosis?.approvedBy || existingRow?.diagnosis_approved);
  const diagContentChanged =
    stableJson({ ...nextDiagnosis, approvedBy: undefined, approvedAt: undefined }) !==
      stableJson({ ...prevWorkspace.diagnosis, approvedBy: undefined, approvedAt: undefined }) ||
    stableJson(incoming.problems) !== stableJson(prevWorkspace.problems);
  const wantsDiagApprove =
    input.command === "approve_diagnosis" ||
    (Boolean(nextDiagnosis?.approvedBy) && !prevWorkspace.diagnosis?.approvedBy);
  const wantsDiagUnapprove = Boolean(prevWorkspace.diagnosis?.approvedBy) && !nextDiagnosis?.approvedBy;

  if (prevDiagApproved && (diagContentChanged || wantsDiagUnapprove) && !canReopenApproved) {
    return {
      ok: false,
      status: 409,
      code: "LOCKED_DIAGNOSIS",
      message: "التشخيص التقويمي معتمد ومقفل؛ لا يجوز تعديله أو إلغاء اعتماده إلا بصلاحية إعادة فتح السجلات المعتمدة.",
    };
  }
  const canWriteDiagnosis = hasPerm("ortho.tab.diagnosis") && hasPerm("ortho.data.edit");
  if (diagContentChanged && !canWriteDiagnosis) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_DOMAIN_DIAGNOSIS",
      message: "صلاحية الإدخال العامة لا تمنح حق تعديل التشخيص أو قائمة المشكلات التقويمية.",
    };
  }
  if (wantsDiagApprove) {
    if (!hasPerm("ortho.diagnosis.approve")) {
      return {
        ok: false,
        status: 403,
        code: "FORBIDDEN_APPROVE_DIAGNOSIS",
        message: "لا تملك صلاحية اعتماد التشخيص التقويمي.",
      };
    }
    nextDiagnosis = {
      ...nextDiagnosis,
      approvedBy: input.actor,
      approvedAt: nowIso,
    };
  } else if (prevWorkspace.diagnosis?.approvedBy && !wantsDiagUnapprove) {
    nextDiagnosis = {
      ...nextDiagnosis,
      approvedBy: prevWorkspace.diagnosis.approvedBy,
      approvedAt: prevWorkspace.diagnosis.approvedAt,
    };
  }

  // 4. Treatment Plan domain + approval + lock gate
  let nextPlan = incoming.treatmentPlan ?? prevWorkspace.treatmentPlan;
  const prevPlanApproved = Boolean(prevWorkspace.treatmentPlan?.approvedBy || existingRow?.plan_approved);
  const planContentChanged =
    stableJson({ ...nextPlan, approvedBy: undefined, approvedAt: undefined }) !==
    stableJson({ ...prevWorkspace.treatmentPlan, approvedBy: undefined, approvedAt: undefined });
  const wantsPlanApprove =
    input.command === "approve_plan" ||
    (Boolean(nextPlan?.approvedBy) && !prevWorkspace.treatmentPlan?.approvedBy);
  const wantsPlanUnapprove = Boolean(prevWorkspace.treatmentPlan?.approvedBy) && !nextPlan?.approvedBy;

  if (prevPlanApproved && (planContentChanged || wantsPlanUnapprove) && !canReopenApproved) {
    return {
      ok: false,
      status: 409,
      code: "LOCKED_PLAN",
      message: "خطة العلاج معتمدة ومقفلة؛ لا يجوز تعديلها إلا بصلاحية إعادة فتح السجلات المعتمدة.",
    };
  }
  const canWritePlan = hasPerm("ortho.tab.plan") && hasPerm("ortho.data.edit");
  if (planContentChanged && !canWritePlan) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_DOMAIN_PLAN",
      message: "صلاحية الإدخال العامة لا تمنح حق تعديل خطة العلاج أو الأجهزة التقويمية.",
    };
  }
  if (wantsPlanApprove) {
    if (!hasPerm("ortho.plan.approve")) {
      return {
        ok: false,
        status: 403,
        code: "FORBIDDEN_APPROVE_PLAN",
        message: "لا تملك صلاحية اعتماد خطة العلاج التقويمية.",
      };
    }
    nextPlan = {
      ...nextPlan,
      approvedBy: input.actor,
      approvedAt: nowIso,
    };
  } else if (prevWorkspace.treatmentPlan?.approvedBy && !wantsPlanUnapprove) {
    nextPlan = {
      ...nextPlan,
      approvedBy: prevWorkspace.treatmentPlan.approvedBy,
      approvedAt: prevWorkspace.treatmentPlan.approvedAt,
    };
  }

  // 5. Cephalometrics & Cast Analyses: Server-side recomputation + >= 24 landmarks + Dual Independent Clinician Approval
  const prevAnalysesById = new Map((prevWorkspace.analyses ?? []).map((a) => [a.id, a]));
  const mediaById = new Map((incoming.media ?? prevWorkspace.media ?? []).map((m) => [m.id, m]));
  const verifiedAnalyses: MeasurementAnalysis[] = [];

  const analysesChanged = stableJson(incoming.analyses) !== stableJson(prevWorkspace.analyses);
  if (analysesChanged) {
    const canWriteMeasurement =
      hasPerm("ortho.measurement.perform") || hasPerm("ortho.measurement.edit");
    for (const a of incoming.analyses ?? []) {
      if (a.id.startsWith("webceph-")) {
        verifiedAnalyses.push(a);
        continue;
      }
      const prevA = prevAnalysesById.get(a.id);
      const prevFullyApproved = Boolean(prevA?.approvedBy && prevA?.secondaryApprovedBy);

      const stripApprovalFields = (item: MeasurementAnalysis | undefined) =>
        item
          ? {
              ...item,
              metrics: undefined,
              landmarkCount: undefined,
              approvedBy: undefined,
              approvedAt: undefined,
              secondaryApprovedBy: undefined,
              secondaryApprovedAt: undefined,
            }
          : null;

      const contentEdited = !prevA || stableJson(stripApprovalFields(a)) !== stableJson(stripApprovalFields(prevA));
      const approvalRemoved =
        Boolean(prevA?.approvedBy && !a.approvedBy) ||
        Boolean(prevA?.secondaryApprovedBy && !a.secondaryApprovedBy);

      if (prevFullyApproved && (contentEdited || approvalRemoved) && !canReopenApproved) {
        return {
          ok: false,
          status: 409,
          code: "LOCKED_CEPH_ANALYSIS",
          message: "التحليل السيفالومتري معتمد نهائيًا بتوقيع طبيبين؛ لا يمكن تعديله إلا بعد إعادة فتحه بصلاحية رسمية.",
        };
      }

      if (contentEdited && !canWriteMeasurement) {
        return {
          ok: false,
          status: 403,
          code: "FORBIDDEN_DOMAIN_CEPH",
          message: "صلاحية الإدخال العامة لا تمنح حق إنشاء أو تعديل القياسات والتحليلات السيفالومترية.",
        };
      }

      if (a.analysisType === "cephalometric") {
        const linkedMedia = a.linkedMediaId ? mediaById.get(a.linkedMediaId) : undefined;
        const effectivePxPerMm = linkedMedia?.calibration?.pixelsPerMm ?? null;
        const recomputed = validateAndRecomputeCephAnalysis({
          landmarks: a.landmarks ?? {},
          calibrationValid: Boolean(a.calibrationValid || (effectivePxPerMm && effectivePxPerMm > 0)),
          pixelsPerMm: effectivePxPerMm,
          analysisSystem: a.analysisSystem ?? a.title ?? "all",
        });

        let approvedBy = prevA?.approvedBy;
        let approvedAt = prevA?.approvedAt;
        let secondaryApprovedBy = prevA?.secondaryApprovedBy;
        let secondaryApprovedAt = prevA?.secondaryApprovedAt;

        if (approvalRemoved && canReopenApproved) {
          approvedBy = a.approvedBy;
          approvedAt = a.approvedAt;
          secondaryApprovedBy = a.secondaryApprovedBy;
          secondaryApprovedAt = a.secondaryApprovedAt;
        }

        const clientRequestsFirstApproval = Boolean(!prevA?.approvedBy && a.approvedBy);
        const clientRequestsSecondApproval = Boolean(
          prevA?.approvedBy && !prevA?.secondaryApprovedBy && a.secondaryApprovedBy,
        );

        if (clientRequestsFirstApproval || clientRequestsSecondApproval) {
          if (!hasPerm("ortho.measurement.approve")) {
            return {
              ok: false,
              status: 403,
              code: "FORBIDDEN_APPROVE_CEPH",
              message: "اعتماد التحليل السيفالومتري يتطلب صلاحية اعتماد القياسات (ortho.measurement.approve).",
            };
          }
          if (!recomputed.validForApproval) {
            return {
              ok: false,
              status: 400,
              code: "INVALID_CEPH_FOR_APPROVAL",
              message:
                recomputed.reasonAr ||
                "لا يمكن اعتماد التحليل السيفالومتري قبل استيفاء المعايرة و24 نقطة تشريحية صحيحة.",
            };
          }

          if (clientRequestsFirstApproval) {
            approvedBy = input.actor;
            approvedAt = nowIso;
            // Enforce dual-clinician rule: a single save can NEVER stamp both 1st and 2nd clinician!
            secondaryApprovedBy = undefined;
            secondaryApprovedAt = undefined;
          } else if (clientRequestsSecondApproval && approvedBy) {
            if (approvedBy.trim().toLowerCase() === input.actor.trim().toLowerCase()) {
              return {
                ok: false,
                status: 400,
                code: "DUAL_APPROVAL_SAME_DOCTOR",
                message:
                  "يتطلب الاعتماد النهائي للتحليل السيفالومتري توقيع طبيبين مستقلين؛ لا يجوز لنفس الطبيب توقيع الاعتماد الأول والثاني.",
              };
            }
            secondaryApprovedBy = input.actor;
            secondaryApprovedAt = nowIso;
          }
        }

        verifiedAnalyses.push({
          ...a,
          landmarkCount: recomputed.validLandmarkCount,
          metrics: recomputed.recomputedMetrics.length > 0 ? recomputed.recomputedMetrics : a.metrics,
          approvedBy,
          approvedAt,
          secondaryApprovedBy,
          secondaryApprovedAt,
        });
      } else {
        // Non-cephalometric analysis (photo / cast / 3D / CBCT): never allow client-forged approval without ortho.measurement.approve
        let approvedBy = prevA?.approvedBy;
        let approvedAt = prevA?.approvedAt;
        if (!prevA?.approvedBy && a.approvedBy) {
          if (!hasPerm("ortho.measurement.approve")) {
            return {
              ok: false,
              status: 403,
              code: "FORBIDDEN_APPROVE_ANALYSIS",
              message: "لا تملك صلاحية اعتماد القياسات السريرية.",
            };
          }
          approvedBy = input.actor;
          approvedAt = nowIso;
        }
        verifiedAnalyses.push({
          ...a,
          approvedBy,
          approvedAt,
        });
      }
    }
  } else {
    verifiedAnalyses.push(...(prevWorkspace.analyses ?? []));
  }

  const orthoCephAnalyses = verifiedAnalyses.filter(
    (a) => a.analysisType === "cephalometric" && !a.id.startsWith("webceph-"),
  );
  const latestCeph = orthoCephAnalyses[orthoCephAnalyses.length - 1];
  const landmarkCount = latestCeph ? (latestCeph.landmarkCount ?? Object.keys(latestCeph.landmarks ?? {}).length) : 0;
  const isCalibrated = Boolean(latestCeph?.calibrationValid);
  const isCephDualApproved = Boolean(
    latestCeph?.approvedBy &&
      latestCeph?.secondaryApprovedBy &&
      latestCeph.approvedBy.trim().toLowerCase() !== latestCeph.secondaryApprovedBy.trim().toLowerCase(),
  );

  // 6. Sessions / Adjustments Sync + Locked Record Protection + Real Visit Resolution + Performing Doctor
  const existingLocksRes = await pool.query<{ adjustment_id: number; locked: boolean }>(
    `SELECT l.adjustment_id, l.locked
     FROM ortho_adjustment_locks l
     JOIN ortho_adjustments a ON a.id = l.adjustment_id
     WHERE a.case_id = $1`,
    [input.caseId],
  );
  const lockedAdjustmentIds = new Set(existingLocksRes.rows.filter((r) => r.locked).map((r) => r.adjustment_id));
  const prevSessionsById = new Map((prevWorkspace.sessions ?? []).map((s) => [s.id, s]));

  const syncedSessions: TreatmentSession[] = [];
  for (const sess of incoming.sessions ?? []) {
    const doneOn = /^\d{4}-\d{2}-\d{2}$/.test(sess.date) ? sess.date : today;
    const validPhase =
      sess.orthoPhase === "aligning" ||
      sess.orthoPhase === "working" ||
      sess.orthoPhase === "finishing" ||
      sess.orthoPhase === "retention"
        ? sess.orthoPhase
        : null;
    const validElastic =
      sess.elasticClass === "none" ||
      sess.elasticClass === "class_ii" ||
      sess.elasticClass === "class_iii" ||
      sess.elasticClass === "vertical" ||
      sess.elasticClass === "triangle" ||
      sess.elasticClass === "cross"
        ? sess.elasticClass
        : "none";
    const upperWire = sess.archwireUpper?.trim() ? sess.archwireUpper.trim().slice(0, 40) : null;
    const lowerWire = sess.archwireLower?.trim() ? sess.archwireLower.trim().slice(0, 40) : null;
    const elasticNote = sess.elasticsInstructed?.trim() ? sess.elasticsInstructed.trim().slice(0, 120) : null;
    const doneText = sess.proceduresDone?.trim() ? sess.proceduresDone.trim().slice(0, 400) : null;
    const nextWeeks = Math.max(1, Math.min(52, Math.round(sess.nextIntervalWeeks || 4)));
    const noteText = sess.progressNotes?.trim() ? sess.progressNotes.trim().slice(0, 300) : null;
    const performingDoctor = (sess.performingDoctor?.trim() || sess.clinician?.trim() || input.actor).slice(0, 120);

    if (!sess.id.startsWith("adj-")) {
      if (!hasPerm("ortho.adjustments.record") && !hasPerm("ortho.data.blind_create")) {
        return {
          ok: false,
          status: 403,
          code: "FORBIDDEN_CREATE_SESSION",
          message: "لا تملك صلاحية تسجيل جلسة شدّة جديدة.",
        };
      }
      if (sess.status === "approved" && !hasPerm("ortho.adjustments.approve")) {
        return {
          ok: false,
          status: 403,
          code: "FORBIDDEN_APPROVE_SESSION",
          message: "لا تملك صلاحية اعتماد وقفل جلسات الشدّات.",
        };
      }

      // Resolve real active clinical visit if one exists on doneOn (NEVER hardcode null when a visit exists!)
      const resolvedVisitId =
        sess.visitId && Number.isInteger(sess.visitId) && sess.visitId > 0
          ? sess.visitId
          : await resolveActiveVisitIdForPatient(orthoCase.patientId, doneOn, pool);

      const adjustment = {
        caseId: input.caseId,
        visitId: resolvedVisitId,
        doneOn,
        phase: validPhase,
        upperWire,
        lowerWire,
        elastics: validElastic as never,
        elasticNote,
        done: doneText,
        nextWeeks,
        note: noteText,
        recordedBy: input.actor,
        actorRole: input.actorRole,
      };
      const created = client
        ? await dbMod.recordAdjustmentOn(client, adjustment)
        : await dbMod.recordAdjustment(adjustment);
      const isSessionDraft = Boolean(sess.isDraft || sess.status === "draft");
      if (created.ok) {
        await pool.query(
          `UPDATE ortho_adjustments
           SET performing_doctor = $2,
               is_draft = $3,
               client_request_key = COALESCE(client_request_key, $4)
           WHERE id = $1`,
          [created.id, performingDoctor, isSessionDraft, sess.clientRequestKey ?? null],
        );
        if (!isSessionDraft && sess.status === "approved" && hasPerm("ortho.adjustments.approve")) {
          await setAdjustmentLock({ adjustmentId: created.id, locked: true, actor: input.actor }, pool);
        }
        syncedSessions.push({
          ...sess,
          id: `adj-${created.id}`,
          clinician: performingDoctor,
          performingDoctor,
          visitId: resolvedVisitId,
          isDraft: isSessionDraft,
          approvedBy: !isSessionDraft && sess.status === "approved" ? input.actor : undefined,
          approvedAt: !isSessionDraft && sess.status === "approved" ? nowIso : undefined,
        });
      } else {
        syncedSessions.push(sess);
      }
    } else {
      const adjId = Number(sess.id.slice(4));
      const prevSess = prevSessionsById.get(sess.id);
      if (Number.isInteger(adjId) && adjId > 0) {
        const stripTransient = (s: TreatmentSession | undefined) =>
          s
            ? {
                date: s.date,
                orthoPhase: s.orthoPhase,
                archwireUpper: s.archwireUpper,
                archwireLower: s.archwireLower,
                elasticClass: s.elasticClass,
                elasticsInstructed: s.elasticsInstructed,
                proceduresDone: s.proceduresDone,
                progressNotes: s.progressNotes,
                nextIntervalWeeks: s.nextIntervalWeeks,
                performingDoctor: s.performingDoctor || s.clinician,
              }
            : null;
        const sessionContentChanged =
          !prevSess || stableJson(stripTransient(sess)) !== stableJson(stripTransient(prevSess));

        if (lockedAdjustmentIds.has(adjId)) {
          if (sessionContentChanged) {
            return {
              ok: false,
              status: 409,
              code: "LOCKED_ADJUSTMENT",
              message: `جلسة الشدّة #${adjId} معتمدة ومقفلة؛ لا يمكن تعديل بياناتها إلا بعد إعادة فتحها بصلاحية رسمية.`,
            };
          }
          syncedSessions.push(prevSess ?? sess);
          continue;
        }

        const canEditSession = hasPerm("ortho.adjustments.record") && hasPerm("ortho.data.edit");
        if (sessionContentChanged && !canEditSession && !prevSess?.isDraft) {
          return {
            ok: false,
            status: 403,
            code: "FORBIDDEN_EDIT_SESSION",
            message: "لا تملك صلاحية تعديل جلسات الشدّات المسجلة.",
          };
        }

        if (sess.status === "approved" && !hasPerm("ortho.adjustments.approve")) {
          return {
            ok: false,
            status: 403,
            code: "FORBIDDEN_APPROVE_SESSION",
            message: "لا تملك صلاحية اعتماد وقفل جلسة الشدّة.",
          };
        }

        const resolvedVisitId =
          sess.visitId && Number.isInteger(sess.visitId) && sess.visitId > 0
            ? sess.visitId
            : (prevSess?.visitId ?? (await resolveActiveVisitIdForPatient(orthoCase.patientId, doneOn, pool)));

        const isSessionDraft = Boolean(sess.isDraft || sess.status === "draft");
        await pool.query(
          `UPDATE ortho_adjustments
           SET done_on = $2::date,
               visit_id = COALESCE(visit_id, $3),
               phase = COALESCE($4, phase),
               upper_wire = $5,
               lower_wire = $6,
               elastics = $7,
               elastic_note = $8,
               done = $9,
               next_weeks = $10,
               note = $11,
               performing_doctor = $12,
               is_draft = $13
           WHERE id = $1 AND case_id = $14`,
          [
            adjId,
            doneOn,
            resolvedVisitId,
            validPhase,
            upperWire,
            lowerWire,
            validElastic,
            elasticNote,
            doneText,
            nextWeeks,
            noteText,
            performingDoctor,
            isSessionDraft,
            input.caseId,
          ],
        );

        if (!isSessionDraft && sess.status === "approved" && hasPerm("ortho.adjustments.approve")) {
          await setAdjustmentLock({ adjustmentId: adjId, locked: true, actor: input.actor }, pool);
        }

        syncedSessions.push({
          ...sess,
          clinician: performingDoctor,
          performingDoctor,
          visitId: resolvedVisitId,
          isDraft: isSessionDraft,
          approvedBy: !isSessionDraft && sess.status === "approved" ? (prevSess?.approvedBy ?? input.actor) : undefined,
          approvedAt: !isSessionDraft && sess.status === "approved" ? (prevSess?.approvedAt ?? nowIso) : undefined,
        });
      } else {
        syncedSessions.push(sess);
      }
    }
  }

  // Sort sessions newest-first to mirror ortho_adjustments order and sync summary fields back to ortho_cases
  const sortedByDate = [...syncedSessions].sort((a, b) => (b.date || "").localeCompare(a.date || ""));
  const latestFinalSession = sortedByDate.find((s) => !s.isDraft && s.status !== "draft") ?? null;
  const { phase: syncedPhase, status: syncedStatus } = mapStageToNativePhaseAndStatus(
    incoming.stage,
    sortedByDate,
    orthoCase.status,
  );
  const syncedPlannedMonths = Math.max(
    1,
    Math.min(120, Math.round(Number(nextPlan?.estimatedDurationMonths) || orthoCase.plannedMonths || 18)),
  );
  const syncedBracketSystem = nextPlan?.mechanotherapy?.bracketPrescription?.trim()
    ? nextPlan.mechanotherapy.bracketPrescription.trim().slice(0, 80)
    : orthoCase.bracketSystem;
  // Unapproved/notes-only drafts NEVER overwrite active case wires; finalized sessions preserve explicit empty or custom wires!
  const syncedUpperWire = latestFinalSession
    ? latestFinalSession.archwireUpper?.trim()
      ? latestFinalSession.archwireUpper.trim().slice(0, 40)
      : null
    : orthoCase.upperWire;
  const syncedLowerWire = latestFinalSession
    ? latestFinalSession.archwireLower?.trim()
      ? latestFinalSession.archwireLower.trim().slice(0, 40)
      : null
    : orthoCase.lowerWire;
  const mappedRetainer =
    mapRetainerStringToNative(incoming.retention?.upperRetainerType) ??
    mapRetainerStringToNative(incoming.retention?.lowerRetainerType) ??
    orthoCase.retainer;
  const rawRetainerDate = incoming.retention?.deliveryDate || incoming.retention?.debondDate || "";
  const syncedRetainerOn = /^\d{4}-\d{2}-\d{2}$/.test(rawRetainerDate)
    ? rawRetainerDate
    : mappedRetainer && mappedRetainer !== "none"
      ? (orthoCase.retainerOn ?? today)
      : null;
  const syncedNote = incoming.chiefComplaintPatientWords?.trim()
    ? incoming.chiefComplaintPatientWords.trim().slice(0, 500)
    : orthoCase.note;

  const effectiveStatus = syncedStatus === "completed" && !mappedRetainer ? "retention" : syncedStatus;

  await pool.query(
    `UPDATE ortho_cases
     SET phase = $2,
         status = $3,
         planned_months = $4,
         bracket_system = $5,
         upper_wire = $6,
         lower_wire = $7,
         retainer = $8,
         retainer_on = $9::date,
         note = $10,
         closed_at = CASE WHEN $3 = 'completed' AND closed_at IS NULL THEN NOW() ELSE closed_at END,
         closed_by = CASE WHEN $3 = 'completed' AND closed_by IS NULL THEN $11 ELSE closed_by END
     WHERE id = $1`,
    [
      input.caseId,
      syncedPhase,
      effectiveStatus,
      syncedPlannedMonths,
      syncedBracketSystem,
      syncedUpperWire,
      syncedLowerWire,
      mappedRetainer,
      syncedRetainerOn,
      syncedNote,
      input.actor,
    ],
  );

  // Authoritative fields remain synced from canonical clinic tables
  const nextVersionTarget = existingRow ? currentVersion + 1 : 1;
  const nextWorkspace: PatientCase = {
    ...incoming,
    id: prevWorkspace.id,
    caseNumericId: input.caseId,
    patientNumericId: orthoCase.patientId,
    workspaceVersion: nextVersionTarget,
    caseNumber: prevWorkspace.caseNumber,
    fullName: prevWorkspace.fullName,
    assignedDoctor: orthoCase.responsibleDoctorName || incoming.assignedDoctor || prevWorkspace.assignedDoctor,
    nextAppointmentDate: prevWorkspace.nextAppointmentDate || incoming.nextAppointmentDate || "",
    diagnosis: nextDiagnosis,
    treatmentPlan: nextPlan,
    analyses: verifiedAnalyses,
    sessions: syncedSessions,
    updatedAt: nowIso,
  };
  delete nextWorkspace.financialReference;

  const persistedPayload = normalizedClientRequestId
    ? { ...nextWorkspace, __lastClientRequestId: normalizedClientRequestId }
    : nextWorkspace;

  let persistedVersion = nextVersionTarget;
  if (existingRow) {
    const updRes = await pool.query<{ version: number }>(
      `UPDATE ortho_case_workspaces
       SET workspace_json = $2::jsonb,
           ceph_calibrated = $3,
           ceph_landmark_count = $4,
           ceph_clinician_approved = $5,
           ceph_approved_by = $6,
           ceph_approved_at = $7,
           ceph_second_approved_by = $8,
           ceph_second_approved_at = $9,
           diagnosis_approved = $10,
           plan_approved = $11,
           educational_photo_consent = $12,
           updated_by = $13,
           updated_at = NOW(),
           version = COALESCE(version, 1) + 1
       WHERE case_id = $1 AND COALESCE(version, 1) = $14
       RETURNING version`,
      [
        input.caseId,
        JSON.stringify(persistedPayload),
        isCalibrated,
        landmarkCount,
        isCephDualApproved,
        latestCeph?.approvedBy ?? null,
        latestCeph?.approvedAt ?? null,
        latestCeph?.secondaryApprovedBy ?? null,
        latestCeph?.secondaryApprovedAt ?? null,
        Boolean(nextDiagnosis?.approvedBy),
        Boolean(nextPlan?.approvedBy),
        Boolean(nextWorkspace.consents?.photoEducationalConsent),
        input.actor,
        currentVersion,
      ],
    );
    if (!updRes.rows[0]) {
      return {
        ok: false,
        status: 409,
        code: "VERSION_CONFLICT",
        currentVersion: currentVersion + 1,
        message: "حدث حفظ متزامن على هذا الملف للتو. يرجى إعادة تحميل الصفحة والمحاولة مرة أخرى.",
      };
    }
    persistedVersion = Number(updRes.rows[0].version);
  } else {
    const insRes = await pool.query<{ version: number }>(
      `INSERT INTO ortho_case_workspaces
         (case_id, patient_id, workspace_json, version, ceph_calibrated, ceph_landmark_count,
          ceph_clinician_approved, ceph_approved_by, ceph_approved_at,
          ceph_second_approved_by, ceph_second_approved_at,
          diagnosis_approved, plan_approved, educational_photo_consent, updated_by, updated_at)
       VALUES ($1,$2,$3::jsonb,1,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,NOW())
       ON CONFLICT (case_id) DO NOTHING
       RETURNING version`,
      [
        input.caseId,
        orthoCase.patientId,
        JSON.stringify(persistedPayload),
        isCalibrated,
        landmarkCount,
        isCephDualApproved,
        latestCeph?.approvedBy ?? null,
        latestCeph?.approvedAt ?? null,
        latestCeph?.secondaryApprovedBy ?? null,
        latestCeph?.secondaryApprovedAt ?? null,
        Boolean(nextDiagnosis?.approvedBy),
        Boolean(nextPlan?.approvedBy),
        Boolean(nextWorkspace.consents?.photoEducationalConsent),
        input.actor,
      ],
    );
    if (!insRes.rows[0]) {
      return {
        ok: false,
        status: 409,
        code: "VERSION_CONFLICT",
        currentVersion: 1,
        message: "تم إنشاء سجل الحالة بالتزامن من مستخدم آخر. أعد تحميل الصفحة للمتابعة.",
      };
    }
    persistedVersion = Number(insRes.rows[0].version);
  }

  nextWorkspace.workspaceVersion = persistedVersion;
  return { ok: true, workspace: nextWorkspace, version: persistedVersion, idempotentReplay: false };
}

export async function countActorAiUsageWindow(
  actorUsername: string,
  windowMinutes = 60,
  client?: SqlQueryable,
): Promise<{
  requestCount: number;
  totalTokens: number;
}> {
  if (!client) await ensureOrthoWorkspaceSchema();
  const pool = (client ?? dbMod.getPool()) as SqlQueryable;
  const { rows } = await pool.query<{ req_count: string | number; token_sum: string | number }>(
    `SELECT COUNT(*)::int AS req_count,
            COALESCE(SUM(COALESCE(prompt_tokens, 0) + COALESCE(completion_tokens, 0) + COALESCE(estimated_tokens, 0)), 0)::int AS token_sum
     FROM ortho_ai_usage_logs
     WHERE LOWER(actor_username) = LOWER($1)
       AND timestamp >= NOW() - ($2::int * INTERVAL '1 minute')`,
    [actorUsername, Math.max(1, Math.round(windowMinutes))],
  );
  return {
    requestCount: Number(rows[0]?.req_count ?? 0),
    totalTokens: Number(rows[0]?.token_sum ?? 0),
  };
}

export async function logAqlanAiUsage(entry: {
  actorUsername: string;
  actorRole: string;
  mode: "local_deterministic" | "external_educational";
  action: string;
  modelName: string;
  providerId?: number | null;
  patientId?: number | null;
  caseId?: number | null;
  phiBlocked?: boolean;
  promptTokens?: number;
  completionTokens?: number;
  estimatedTokens?: number;
  billedCostUsd?: number | null;
  estimatedCostUsd?: number;
  status?: string;
  summary?: string;
}, client?: SqlQueryable) {
  if (!client) await ensureOrthoWorkspaceSchema();
  const pool = (client ?? dbMod.getPool()) as SqlQueryable;
  const id = `ai-${crypto.randomUUID()}`;
  const promptTokens = Math.max(0, Math.round(entry.promptTokens ?? 0));
  const completionTokens = Math.max(0, Math.round(entry.completionTokens ?? 0));
  const totalTokens = entry.estimatedTokens ?? promptTokens + completionTokens;
  const cost = entry.billedCostUsd ?? entry.estimatedCostUsd ?? 0;

  await pool.query(
    `INSERT INTO ortho_ai_usage_logs
       (id, actor_username, actor_role, mode, action, model_name, provider_id, patient_id, case_id,
        phi_blocked, prompt_tokens, completion_tokens, estimated_tokens, billed_cost_usd, estimated_cost_usd, status, summary)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
    [
      id,
      entry.actorUsername,
      entry.actorRole,
      entry.mode,
      entry.action,
      entry.modelName,
      entry.providerId ?? null,
      entry.patientId ?? null,
      entry.caseId ?? null,
      Boolean(entry.phiBlocked),
      promptTokens,
      completionTokens,
      totalTokens,
      entry.billedCostUsd ?? null,
      cost,
      entry.status ?? "ok",
      entry.summary ?? "",
    ],
  );
}

export async function listAqlanAiUsageLogs(limit = 50, client?: SqlQueryable) {
  if (!client) await ensureOrthoWorkspaceSchema();
  const pool = (client ?? dbMod.getPool()) as SqlQueryable;
  const { rows } = await pool.query<{
    id: string;
    timestamp: string | Date;
    actor_username: string;
    actor_role: string;
    mode: "local_deterministic" | "external_educational";
    action: string;
    model_name: string;
    provider_id: number | null;
    patient_id: number | null;
    case_id: number | null;
    phi_blocked: boolean;
    prompt_tokens: number | null;
    completion_tokens: number | null;
    estimated_tokens: number;
    billed_cost_usd: string | number | null;
    estimated_cost_usd: string | number;
    status: string;
    summary: string;
  }>(`SELECT * FROM ortho_ai_usage_logs ORDER BY timestamp DESC LIMIT $1`, [limit]);
  return rows.map((r) => ({
    id: r.id,
    timestamp: new Date(r.timestamp).toISOString(),
    actorId: r.actor_username,
    actorName: r.actor_username,
    actorRole: (
      r.actor_role === "admin" || r.actor_role === "doctor" || r.actor_role === "assistant"
        ? r.actor_role
        : "reception"
    ) as "admin" | "doctor" | "assistant" | "reception",
    mode: r.mode,
    action: r.action,
    model: r.model_name,
    providerId: r.provider_id,
    blockedByFirewall: Boolean(r.phi_blocked),
    promptTokens: Number(r.prompt_tokens || 0),
    completionTokens: Number(r.completion_tokens || 0),
    estimatedTokens: Number(r.estimated_tokens || 0),
    billedCostUsd: r.billed_cost_usd !== null && r.billed_cost_usd !== undefined ? Number(r.billed_cost_usd) : null,
    estimatedCostUsd: Number(r.estimated_cost_usd || 0),
    status: (
      r.status === "blocked_phi" || r.status === "blocked"
        ? "blocked"
        : r.status === "disabled"
          ? "disabled"
          : r.status === "rate_limited"
            ? "rate_limited"
            : r.status === "error"
              ? "error"
              : "ok"
    ) as "ok" | "blocked" | "disabled" | "rate_limited" | "error",
    summary: r.summary,
  }));
}

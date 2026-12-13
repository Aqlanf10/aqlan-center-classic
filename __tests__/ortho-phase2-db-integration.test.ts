import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.stubEnv("USE_LOCAL_DB", "true");
vi.stubEnv("NODE_ENV", "test");
vi.stubEnv("RAILWAY_PROJECT_ID", "");
vi.stubEnv("SESSION_SECRET", "phase2-db-integration-secret-0123456789-abcdef");

const { ensureSchema, getPool, recordDocument, resetPoolForTesting } = await import("../lib/db");
const {
  createOrGetDraftAdjustment,
  findIdempotentAdjustmentPhoto,
  getAdjustmentLock,
  linkAdjustmentPhoto,
  listAdjustmentPhotos,
  resolveActiveVisitIdForPatient,
  setAdjustmentLock,
  verifyParentPhotoBelongsToAdjustment,
} = await import("../lib/ortho-adjustment-photos-db");
const {
  detectWorkspaceDataConflicts,
  getHydratedOrthoWorkspace,
  saveOrthoWorkspace,
} = await import("../lib/ortho-workspace-db");
const { createDemoCases } = await import("../lib/orthocore/seedCases");

let patientId = 0;
let caseId = 0;
let otherCaseId = 0;
let activeVisitId = 0;

beforeAll(async () => {
  await ensureSchema();
  const pool = getPool();
  const patRes = await pool.query<{ id: number }>(
    `INSERT INTO patients (patient_number, full_name, gender, phone)
     VALUES ('P2-ORTHO-01', 'Synthetic Ortho Patient', 'female', '770000111')
     RETURNING id`,
  );
  patientId = Number(patRes.rows[0].id);

  const visitRes = await pool.query<{ id: number }>(
    `INSERT INTO visits (patient_name, patient_id, arrived_at, status)
     VALUES ('Synthetic Ortho Patient', $1, '2026-10-15T10:00:00+03:00'::timestamptz, 'seated')
     RETURNING id`,
    [patientId],
  );
  activeVisitId = Number(visitRes.rows[0].id);

  const caseRes = await pool.query<{ id: number }>(
    `INSERT INTO ortho_cases (patient_id, appliance, arches, slot, phase, status, start_date, planned_months, created_by)
     VALUES ($1, 'fixed_metal', 'both', '022', 'aligning', 'active', '2026-09-01'::date, 18, 'dr_one')
     RETURNING id`,
    [patientId],
  );
  caseId = Number(caseRes.rows[0].id);

  const otherPatRes = await pool.query<{ id: number }>(
    `INSERT INTO patients (patient_number, full_name, gender, phone)
     VALUES ('P2-ORTHO-02', 'Second Synthetic Patient', 'male', '770000222')
     RETURNING id`,
  );
  const otherPatientId = Number(otherPatRes.rows[0].id);

  const otherCaseRes = await pool.query<{ id: number }>(
    `INSERT INTO ortho_cases (patient_id, appliance, arches, slot, phase, status, start_date, planned_months, created_by)
     VALUES ($1, 'aligners', 'both', '022', 'aligning', 'active', '2026-09-01'::date, 12, 'dr_two')
     RETURNING id`,
    [otherPatientId],
  );
  otherCaseId = Number(otherCaseRes.rows[0].id);
}, 60_000);

afterAll(async () => {
  await resetPoolForTesting();
});

describe("Deliverable #3 — Chairside Adjustment Photography DB Guarantees", () => {
  it("resolves real active visits.id, creates idempotent draft adjustments, links capturePhase/takenAt, verifies derived parent ownership, and locks/reopens adjustments", async () => {
    const resolvedVisit = await resolveActiveVisitIdForPatient(patientId, "2026-10-15");
    expect(resolvedVisit).toBe(activeVisitId);

    // 1. Idempotent draft creation before uploading photos
    const draft1 = await createOrGetDraftAdjustment({
      caseId,
      clientRequestKey: "req-chairside-001",
      doneOn: "2026-10-15",
      phase: "aligning",
      performingDoctor: "Dr. Chairside",
      recordedBy: "assistant_noor",
    });
    expect(draft1.ok).toBe(true);
    if (!draft1.ok) return;
    expect(draft1.idempotentHit).toBe(false);
    expect(draft1.visitId).toBe(activeVisitId);
    expect(draft1.isDraft).toBe(true);

    const draftRetry = await createOrGetDraftAdjustment({
      caseId,
      clientRequestKey: "req-chairside-001",
      doneOn: "2026-10-15",
      phase: "aligning",
      performingDoctor: "Dr. Chairside",
      recordedBy: "assistant_noor",
    });
    expect(draftRetry.ok).toBe(true);
    if (!draftRetry.ok) return;
    expect(draftRetry.idempotentHit).toBe(true);
    expect(draftRetry.adjustmentId).toBe(draft1.adjustmentId);

    // 2. Single storage reference in patient_documents + linked ortho_adjustment_photos with capturePhase & takenAt
    const doc = await recordDocument({
      patientId,
      visitId: activeVisitId,
      kind: "photo",
      title: "Intraoral Frontal Before",
      mimeType: "image/jpeg",
      sizeBytes: 1024,
      sha256: "a".repeat(64),
      storageKey: "ab/synthetic-adj-photo-1.jpg",
      note: "Chairside test",
      takenOn: "2026-10-15",
      uploadedBy: "assistant_noor",
      orthoCaseId: caseId,
      photoStage: "progress",
      photoView: "intraoral_frontal",
    });

    const photoRowId = await linkAdjustmentPhoto({
      adjustmentId: draft1.adjustmentId,
      caseId,
      patientId,
      visitId: activeVisitId,
      documentId: doc.id,
      photoStage: "progress",
      capturePhase: "before_procedure",
      photoView: "intraoral_frontal",
      caption: "Before wire change",
      isDerived: false,
      clientUploadKey: "upload-key-001",
      performingDoctor: "Dr. Chairside",
      takenAt: "2026-10-15T09:14:22.000Z",
      uploadedBy: "assistant_noor",
    });
    expect(photoRowId).toBeGreaterThan(0);

    const idemHit = await findIdempotentAdjustmentPhoto(draft1.adjustmentId, "upload-key-001");
    expect(idemHit?.id).toBe(photoRowId);

    const photos = await listAdjustmentPhotos(draft1.adjustmentId);
    expect(photos).toHaveLength(1);
    expect(photos[0].capturePhase).toBe("before_procedure");
    expect(photos[0].visitId).toBe(activeVisitId);
    expect(photos[0].performingDoctor).toBe("Dr. Chairside");
    expect(photos[0].takenAt).toBe("2026-10-15T09:14:22.000Z");

    // 3. Derived photo parent verification: valid on same adjustment+case, rejected on foreign case/adjustment
    const validParent = await verifyParentPhotoBelongsToAdjustment(photoRowId, draft1.adjustmentId, caseId);
    expect(validParent.ok).toBe(true);
    expect(validParent.parentDocumentId).toBe(doc.id);

    const foreignCaseParent = await verifyParentPhotoBelongsToAdjustment(photoRowId, draft1.adjustmentId, otherCaseId);
    expect(foreignCaseParent.ok).toBe(false);

    // 4. Locking & governed reopening
    await setAdjustmentLock({ adjustmentId: draft1.adjustmentId, locked: true, actor: "dr_one" });
    const lockState = await getAdjustmentLock(draft1.adjustmentId);
    expect(lockState?.locked).toBe(true);
    expect(lockState?.approvedBy).toBe("dr_one");

    await setAdjustmentLock({
      adjustmentId: draft1.adjustmentId,
      locked: false,
      actor: "clinic_owner",
      reason: "Add post-procedure occlusal photo",
    });
    const reopenedState = await getAdjustmentLock(draft1.adjustmentId);
    expect(reopenedState?.locked).toBe(false);
    expect(reopenedState?.reopenedBy).toBe("clinic_owner");
    expect(reopenedState?.reopenReason).toBe("Add post-procedure occlusal photo");
  });
});

describe("Deliverable #4 & #5 — Workspace OCC, Domain Gates, Financial Stripping & Dual-Doctor Ceph Approval", () => {
  it("enforces OCC version conflicts, blocks unauthorized domain edits, strips financialReference, and requires 2 distinct doctors for final Ceph approval", async () => {
    const initialHydrated = await getHydratedOrthoWorkspace(caseId);
    expect(initialHydrated).not.toBeNull();
    if (!initialHydrated) return;

    // 1a. Reception without questionnaire/history write permission cannot mutate questionnaire
    const receptionHistoryAttempt = await saveOrthoWorkspace({
      caseId,
      workspace: {
        ...initialHydrated.workspace,
        questionnaire: {
          ...initialHydrated.workspace.questionnaire,
          medicalHistory: { status: "recorded", value: "Unauthorized edit" },
        },
      },
      actor: "reception_1",
      actorRole: "reception",
      isOwner: false,
    });
    expect(receptionHistoryAttempt.ok).toBe(false);
    if (!receptionHistoryAttempt.ok) {
      expect(receptionHistoryAttempt.status).toBe(403);
      expect(receptionHistoryAttempt.code).toBe("FORBIDDEN_DOMAIN_HISTORY");
    }

    const baseWs = structuredClone(initialHydrated.workspace);
    baseWs.diagnosis = {
      objectiveFindingsSummary: "Initial Class II",
      clinicalInterpretation: "Mild maxillary protrusion",
      skeletalClass: "Class II",
      dentalClass: "Class II Div 1",
      verticalPattern: "Normodivergent",
      missingDataNotes: "",
    };
    // Attempt to sneak financialReference into workspace_json
    (baseWs as unknown as { financialReference: unknown }).financialReference = {
      hasFinancialPlan: true,
      planId: 999,
      currency: "YER",
      agreedPackageTotal: 999999,
      invoicedTotal: 999999,
      paidTotal: 999999,
      remainingBalance: 0,
      completedAdjustmentsCount: 50,
      plannedMonths: 18,
    };

    // 24+ calibrated landmarks for dual-clinician approval check
    const landmarks24: Record<string, { x: number; y: number }> = {
      S: { x: 0.35, y: 0.30 }, N: { x: 0.62, y: 0.27 }, Po: { x: 0.26, y: 0.36 }, Or: { x: 0.58, y: 0.36 },
      Ba: { x: 0.24, y: 0.44 }, Ar: { x: 0.31, y: 0.42 }, Co: { x: 0.30, y: 0.39 }, ANS: { x: 0.64, y: 0.47 },
      PNS: { x: 0.43, y: 0.47 }, A: { x: 0.62, y: 0.50 }, B: { x: 0.59, y: 0.65 }, Pog: { x: 0.60, y: 0.72 },
      D: { x: 0.58, y: 0.70 }, Gn: { x: 0.59, y: 0.75 }, Me: { x: 0.57, y: 0.76 }, Go: { x: 0.35, y: 0.66 },
      U1Tip: { x: 0.64, y: 0.57 }, U1Apex: { x: 0.59, y: 0.49 }, L1Tip: { x: 0.62, y: 0.56 }, L1Apex: { x: 0.58, y: 0.65 },
      U6: { x: 0.50, y: 0.56 }, L6: { x: 0.50, y: 0.57 }, Pn: { x: 0.71, y: 0.44 }, Sn: { x: 0.66, y: 0.49 },
      Ls: { x: 0.68, y: 0.54 }, Li: { x: 0.67, y: 0.60 }, PogS: { x: 0.65, y: 0.72 },
    };
    baseWs.media = [
      {
        id: "m-ceph-1",
        title: "Lateral Ceph T0",
        stage: "T0",
        mediaKind: "radiograph",
        viewType: "lateral_ceph",
        originalUrl: "/orthocore/demo-ceph-t0.svg",
        captureDate: "2026-10-01",
        uploadDate: "2026-10-01",
        source: "clinic_xray",
        notes: "",
        calibration: { isCalibrated: true, pixelsPerMm: 10, referenceLengthMm: 30, source: "ruler_30mm", unit: "mm" },
        editorState: {
          rotationDeg: 0,
          tiltDeg: 0,
          brightness: 100,
          contrast: 100,
          anonymizeBar: { enabled: false, yPct: 30, hPct: 12 },
          annotations: [],
        },
      },
    ];
    baseWs.analyses = [
      {
        id: "ceph-test-1",
        version: 1,
        stage: "T0",
        analysisType: "cephalometric",
        analysisSystem: "steiner",
        title: "Steiner T0",
        templateName: "Steiner",
        normSource: "Steiner 1953",
        linkedMediaId: "m-ceph-1",
        calibrationValid: true,
        calibrationSource: "ruler_30mm",
        landmarkCount: 27,
        landmarks: landmarks24,
        metrics: [],
        notes: "T0 tracing",
        examiner: "dr_one",
        createdAt: "2026-10-01T10:00:00.000Z",
        approvedBy: "dr_one",
        approvedAt: "2026-10-01T10:05:00.000Z",
        // Even if client tries to forge secondaryApprovedBy in the same request, server strips it!
        secondaryApprovedBy: "dr_forged",
      },
    ];

    // 1b. Assistant without diagnosis permission cannot mutate diagnosis
    const assistantAttempt = await saveOrthoWorkspace({
      caseId,
      workspace: baseWs,
      actor: "assistant_noor",
      actorRole: "assistant",
      isOwner: false,
    });
    expect(assistantAttempt.ok).toBe(false);
    if (!assistantAttempt.ok) {
      expect(assistantAttempt.status).toBe(403);
      expect(assistantAttempt.code).toBe("FORBIDDEN_DOMAIN_DIAGNOSIS");
    }

    // 2. First doctor saves & signs 1st Ceph approval + Diagnosis approval -> version 1
    const firstSave = await saveOrthoWorkspace({
      caseId,
      workspace: {
        ...baseWs,
        diagnosis: { ...baseWs.diagnosis, approvedBy: "dr_one" },
      },
      actor: "dr_one",
      actorRole: "doctor",
      command: "approve_diagnosis",
      isOwner: false,
    });
    expect(firstSave.ok).toBe(true);
    if (!firstSave.ok) return;
    expect(firstSave.version).toBe(1);
    // Forged financialReference stripped from persisted workspace
    expect(firstSave.workspace.financialReference).toBeUndefined();
    const savedCeph1 = firstSave.workspace.analyses.find((a) => a.id === "ceph-test-1");
    expect(savedCeph1?.approvedBy).toBe("dr_one");
    expect(savedCeph1?.secondaryApprovedBy).toBeUndefined(); // Dual-approval prevented single-request self/forged stamp

    const conflictAudit = await detectWorkspaceDataConflicts(caseId);
    expect(conflictAudit.conflicts.find((c) => c.field === "financialReference")).toBeUndefined();

    // 3. Stale expectedVersion triggers 409 VERSION_CONFLICT
    const staleAttempt = await saveOrthoWorkspace({
      caseId,
      workspace: firstSave.workspace,
      actor: "dr_two",
      actorRole: "doctor",
      expectedVersion: 99,
      isOwner: false,
    });
    expect(staleAttempt.ok).toBe(false);
    if (!staleAttempt.ok) {
      expect(staleAttempt.status).toBe(409);
      expect(staleAttempt.code).toBe("VERSION_CONFLICT");
    }

    // 4. Approved Diagnosis is locked against non-owner mutation
    const mutateLockedDiag = await saveOrthoWorkspace({
      caseId,
      workspace: {
        ...firstSave.workspace,
        diagnosis: { ...firstSave.workspace.diagnosis, skeletalClass: "Tampered Class III" },
      },
      actor: "dr_two",
      actorRole: "doctor",
      expectedVersion: 1,
      isOwner: false,
    });
    expect(mutateLockedDiag.ok).toBe(false);
    if (!mutateLockedDiag.ok) {
      expect(mutateLockedDiag.status).toBe(409);
      expect(mutateLockedDiag.code).toBe("LOCKED_DIAGNOSIS");
    }

    // 5. Same doctor (`dr_one`) attempting 2nd Ceph signature is rejected (`DUAL_APPROVAL_SAME_DOCTOR`)
    const sameDocSecondSign = await saveOrthoWorkspace({
      caseId,
      workspace: {
        ...firstSave.workspace,
        analyses: firstSave.workspace.analyses.map((a) =>
          a.id === "ceph-test-1" ? { ...a, secondaryApprovedBy: "dr_one" } : a,
        ),
      },
      actor: "dr_one",
      actorRole: "doctor",
      expectedVersion: 1,
      isOwner: false,
    });
    expect(sameDocSecondSign.ok).toBe(false);
    if (!sameDocSecondSign.ok) {
      expect(sameDocSecondSign.status).toBe(400);
      expect(sameDocSecondSign.code).toBe("DUAL_APPROVAL_SAME_DOCTOR");
    }

    // 6. Second distinct doctor (`dr_two`) signs 2nd Ceph approval -> ceph_clinician_approved becomes TRUE!
    const secondDocSign = await saveOrthoWorkspace({
      caseId,
      workspace: {
        ...firstSave.workspace,
        analyses: firstSave.workspace.analyses.map((a) =>
          a.id === "ceph-test-1" ? { ...a, secondaryApprovedBy: "dr_two" } : a,
        ),
      },
      actor: "dr_two",
      actorRole: "doctor",
      expectedVersion: 1,
      isOwner: false,
    });
    expect(secondDocSign.ok).toBe(true);
    if (!secondDocSign.ok) return;
    expect(secondDocSign.version).toBe(2);
    const savedCeph2 = secondDocSign.workspace.analyses.find((a) => a.id === "ceph-test-1");
    expect(savedCeph2?.approvedBy).toBe("dr_one");
    expect(savedCeph2?.secondaryApprovedBy).toBe("dr_two");

    const dbCheck = await getPool().query<{ ceph_clinician_approved: boolean; version: number }>(
      `SELECT ceph_clinician_approved, version FROM ortho_case_workspaces WHERE case_id = $1`,
      [caseId],
    );
    expect(dbCheck.rows[0]?.ceph_clinician_approved).toBe(true);
    expect(Number(dbCheck.rows[0]?.version)).toBe(2);
  });
});

import { describe, expect, it } from "vitest";
import {
  OWNER_ONLY_PERMISSIONS,
  ORTHO_SCOPE_TYPES,
  canManagePermissionRule,
  evaluateAllOrthoPermissions,
  evaluateFieldOperationMatrix,
  evaluateOrthoPermission,
  filterPatientCaseForPermissions,
  type OrthoEvalContext,
  type OrthoPermissionDelegation,
  type OrthoPermissionRule,
} from "../lib/orthocore/orthoPermissions";
import {
  CEPH_LANDMARKS_CATALOG,
  acuteAngleBetweenLines,
  computeBoltonAndSpace,
  computeCephalometricMetrics,
  computeMixedDentitionSuite,
  computePermanentModelSuite,
  pointToLineDistanceMm,
  validateAndRecomputeCephAnalysis,
  type MixedDentitionInputs,
  type PermanentCastInputs,
  type Point2D,
} from "../lib/orthocore/orthoMath";
import {
  buildDeterministicEduCaseCode,
  detectClinicalPhiInPrompt,
  resolveOrthoNavigationHelper,
  scrubCaseForAnonymizedExport,
} from "../lib/orthocore/aqlanAiEngine";
import { isExtraoralView } from "../lib/orthocore/canvasTracingRenderer";
import {
  DEFAULT_GEMINI_MODEL,
  resolveApprovedGeminiModelName,
} from "../lib/ai-providers/registry";
import { GoogleGeminiAdapter } from "../lib/ai-providers/adapters";
import { encryptSecret } from "../lib/secretbox";
import {
  parseDicomSliceBuffer,
  slicesToCbctVolume,
} from "../components/orthocore/CbctStudio";
import {
  validateAndParseObjText,
  validateAndParseStlBuffer,
} from "../components/orthocore/Model3DViewer";
import { detectVerifiedOrthoMediaExtension } from "../lib/canonical-orthocore";
import { createDemoCases } from "../lib/orthocore/seedCases";

process.env.SESSION_SECRET =
  process.env.SESSION_SECRET || "phase2-test-session-secret-0123456789-abcdef";

function buildRule(overrides: Partial<OrthoPermissionRule>): OrthoPermissionRule {
  return {
    id: overrides.id ?? "rule-1",
    subjectType: overrides.subjectType ?? "user",
    subjectKey: overrides.subjectKey ?? "u-10",
    permissionKey: overrides.permissionKey ?? "ortho.tab.diagnosis",
    effect: overrides.effect ?? "deny",
    scopeType: overrides.scopeType ?? "global",
    scopeValue: overrides.scopeValue ?? null,
    expiresAt: overrides.expiresAt ?? null,
    grantedBy: overrides.grantedBy ?? "owner",
    grantedByRole: overrides.grantedByRole ?? "admin",
    grantedByIsOwner: overrides.grantedByIsOwner ?? true,
    reason: overrides.reason ?? "Phase 2 test rule",
    revokedAt: overrides.revokedAt ?? null,
    revokedBy: overrides.revokedBy ?? null,
    createdAt: overrides.createdAt ?? "2026-10-01T00:00:00.000Z",
  };
}

describe("Deliverable #2 — Sovereign Owner vs Clinic Manager & 9-Scope RBAC", () => {
  it("separates Sovereign Owner (isOwner=true) from Clinic Manager (admin, isOwner=false)", () => {
    const ownerCtx: OrthoEvalContext = { userId: "1", username: "owner", role: "admin", isOwner: true };
    const managerCtx: OrthoEvalContext = { userId: "2", username: "manager", role: "admin", isOwner: false };

    for (const ownerKey of OWNER_ONLY_PERMISSIONS) {
      expect(evaluateOrthoPermission([], ownerKey, ownerCtx)).toEqual({
        allowed: true,
        reason: "owner",
      });
      expect(evaluateOrthoPermission([], ownerKey, managerCtx).allowed).toBe(false);
    }

    // Sovereign Owner can restrict an admin manager, and the manager CANNOT bypass it
    const ownerDenyOnManager = buildRule({
      id: "r-deny-mgr-diag",
      subjectType: "user",
      subjectKey: "2",
      permissionKey: "ortho.tab.diagnosis",
      effect: "deny",
    });
    expect(evaluateOrthoPermission([ownerDenyOnManager], "ortho.tab.diagnosis", managerCtx)).toEqual({
      allowed: false,
      reason: "explicit_deny",
      matchedRuleId: "r-deny-mgr-diag",
    });
    expect(evaluateOrthoPermission([ownerDenyOnManager], "ortho.tab.diagnosis", ownerCtx).allowed).toBe(true);
  });

  it("blocks Clinic Manager from modifying Owner permissions, self-escalating, or granting OWNER_ONLY_PERMISSIONS", () => {
    const managerActor = { userId: "2", username: "manager", role: "admin" as const, isOwner: false };
    const delegation: OrthoPermissionDelegation = {
      id: "del-1",
      delegateUserId: "2",
      allowedPermissionKeys: ["ortho.photo.upload", "ortho.tab.sessions"],
      allowedBranches: ["branch-main"],
      allowedDoctors: ["Dr. Aqlan"],
      allowedCases: ["ORTHO-101"],
      expiresAt: null,
      grantedBy: "owner",
      createdByIsOwner: true,
      reason: "Limited branch delegation",
      revokedAt: null,
      createdAt: "2026-10-01T00:00:00.000Z",
    };

    // Cannot touch Sovereign Owner
    expect(
      canManagePermissionRule(
        managerActor,
        {
          subjectType: "user",
          subjectKey: "1",
          targetUserIsOwner: true,
          permissionKey: "ortho.photo.upload",
          scopeType: "branch",
          scopeValue: "branch-main",
        },
        [delegation],
      ).ok,
    ).toBe(false);

    // Cannot target global admin role
    expect(
      canManagePermissionRule(
        managerActor,
        {
          subjectType: "role",
          subjectKey: "admin",
          permissionKey: "ortho.photo.upload",
          scopeType: "branch",
          scopeValue: "branch-main",
        },
        [delegation],
      ).ok,
    ).toBe(false);

    // Cannot grant owner-only permissions
    expect(
      canManagePermissionRule(
        managerActor,
        {
          subjectType: "user",
          subjectKey: "99",
          permissionKey: "ortho.settings.manage",
          scopeType: "branch",
          scopeValue: "branch-main",
        },
        [delegation],
      ).ok,
    ).toBe(false);

    // Out-of-branch or out-of-case delegation attempt is rejected
    expect(
      canManagePermissionRule(
        managerActor,
        {
          subjectType: "user",
          subjectKey: "99",
          permissionKey: "ortho.photo.upload",
          scopeType: "branch",
          scopeValue: "branch-north",
          caseDoctor: "Dr. Aqlan",
          caseNumber: "ORTHO-101",
        },
        [delegation],
      ).ok,
    ).toBe(false);

    // Exact delegated branch + doctor + case succeeds
    expect(
      canManagePermissionRule(
        managerActor,
        {
          subjectType: "user",
          subjectKey: "99",
          permissionKey: "ortho.photo.upload",
          scopeType: "branch",
          scopeValue: "branch-main",
          caseDoctor: "Dr. Aqlan",
          caseNumber: "ORTHO-101",
        },
        [delegation],
      ).ok,
    ).toBe(true);
  });

  it("enforces all 9 independent scope levels (global, branch, doctor, patient, case, section, tab, field, operation)", () => {
    expect(ORTHO_SCOPE_TYPES).toEqual([
      "global",
      "branch",
      "doctor",
      "patient",
      "case",
      "section",
      "tab",
      "field",
      "operation",
    ]);

    const baseCtx: OrthoEvalContext = {
      userId: "u-doc",
      role: "doctor",
      branch: "branch-a",
      doctorName: "Dr. Salem",
      patientId: "42",
      caseNumber: "ORTHO-42",
      section: "diagnosis",
      tab: "diagnosis",
      field: "diagnosis",
      operation: "edit",
    };

    const scopeFixtures: Array<{ scopeType: (typeof ORTHO_SCOPE_TYPES)[number]; matchVal: string | null; missVal: string | null }> = [
      { scopeType: "global", matchVal: null, missVal: null },
      { scopeType: "branch", matchVal: "branch-a", missVal: "branch-b" },
      { scopeType: "doctor", matchVal: "Dr. Salem", missVal: "Dr. Other" },
      { scopeType: "patient", matchVal: "42", missVal: "99" },
      { scopeType: "case", matchVal: "ORTHO-42", missVal: "ORTHO-99" },
      { scopeType: "section", matchVal: "diagnosis", missVal: "retention" },
      { scopeType: "tab", matchVal: "diagnosis", missVal: "plan" },
      { scopeType: "field", matchVal: "diagnosis", missVal: "sessions" },
      { scopeType: "operation", matchVal: "edit", missVal: "approve" },
    ];

    for (const item of scopeFixtures) {
      const matchRule = buildRule({
        id: `deny-${item.scopeType}`,
        subjectKey: "u-doc",
        permissionKey: "ortho.data.edit",
        effect: "deny",
        scopeType: item.scopeType,
        scopeValue: item.matchVal,
      });
      expect(evaluateOrthoPermission([matchRule], "ortho.data.edit", baseCtx).allowed).toBe(false);

      if (item.scopeType !== "global") {
        const missRule = buildRule({
          id: `miss-${item.scopeType}`,
          subjectKey: "u-doc",
          permissionKey: "ortho.data.edit",
          effect: "deny",
          scopeType: item.scopeType,
          scopeValue: item.missVal,
        });
        expect(evaluateOrthoPermission([missRule], "ortho.data.edit", baseCtx).allowed).toBe(true);
      }
    }
  });

  it("scrubs hidden sections on the server before HTTP serialization and enforces zero-history Blind Entry", () => {
    const sampleCase = structuredClone(createDemoCases()[0]);
    sampleCase.diagnosis.skeletalClass = "Class II Division 1";
    sampleCase.treatmentPlan.cooperationRequirements = "Full-time elastics";
    sampleCase.questionnaire.medicalHistory = { status: "recorded", value: "Controlled asthma" };

    // 1. Doctor denied diagnosis & medical_history tabs
    const rules: OrthoPermissionRule[] = [
      buildRule({ id: "d1", subjectKey: "doc-limited", permissionKey: "ortho.tab.diagnosis", effect: "deny" }),
      buildRule({ id: "d2", subjectKey: "doc-limited", permissionKey: "ortho.tab.questionnaire", effect: "deny" }),
    ];
    const ctx: OrthoEvalContext = { userId: "doc-limited", role: "doctor", isOwner: false };
    const perms = evaluateAllOrthoPermissions(rules, ctx);
    const fieldMatrix = evaluateFieldOperationMatrix(rules, ctx);

    const scrubbed = filterPatientCaseForPermissions(sampleCase, {
      permissions: perms,
      fieldMatrix,
      isOwner: false,
      blindEntryMode: false,
    });
    expect(scrubbed.diagnosis.skeletalClass).toBe("");
    expect(scrubbed.problems).toEqual([]);
    expect(scrubbed.questionnaire.medicalHistory.status).toBe("unrecorded");
    expect(scrubbed.questionnaire.medicalHistory.value).toBe("");
    // Permitted section remains intact
    expect(scrubbed.treatmentPlan.cooperationRequirements).toBe("Full-time elastics");

    // 2. Assistant in Blind Entry mode (`ortho.data.blind_create` without `ortho.data.read`)
    const assistantCtx: OrthoEvalContext = { userId: "ast-1", role: "assistant", isOwner: false };
    const assistantPerms = evaluateAllOrthoPermissions([], assistantCtx);
    const assistantMatrix = evaluateFieldOperationMatrix([], assistantCtx);
    const blindPayload = filterPatientCaseForPermissions(sampleCase, {
      permissions: assistantPerms,
      fieldMatrix: assistantMatrix,
      isOwner: false,
      blindEntryMode: true,
    });
    expect(blindPayload.phone).toBe("");
    expect(blindPayload.media).toEqual([]);
    expect(blindPayload.analyses).toEqual([]);
    expect(blindPayload.sessions).toEqual([]);
    expect(blindPayload.diagnosis.skeletalClass).toBe("");
    expect(blindPayload.treatmentPlan.goals).toEqual([]);
  });
});

describe("Deliverable #5 — Scientific Cephalometrics, Cast Analyses & Dentition Guards", () => {
  function build24TestLandmarks(): Record<string, Point2D> {
    return {
      S: { x: 0.35, y: 0.30 },
      N: { x: 0.62, y: 0.27 },
      Po: { x: 0.26, y: 0.36 },
      Or: { x: 0.58, y: 0.36 },
      Ba: { x: 0.24, y: 0.44 },
      Ar: { x: 0.31, y: 0.42 },
      Co: { x: 0.30, y: 0.39 },
      ANS: { x: 0.64, y: 0.47 },
      PNS: { x: 0.43, y: 0.47 },
      A: { x: 0.62, y: 0.50 },
      B: { x: 0.59, y: 0.65 },
      Pog: { x: 0.60, y: 0.72 },
      D: { x: 0.58, y: 0.70 },
      Gn: { x: 0.59, y: 0.75 },
      Me: { x: 0.57, y: 0.76 },
      Go: { x: 0.35, y: 0.66 },
      U1Tip: { x: 0.64, y: 0.57 },
      U1Apex: { x: 0.59, y: 0.49 },
      L1Tip: { x: 0.62, y: 0.56 },
      L1Apex: { x: 0.58, y: 0.65 },
      U6: { x: 0.50, y: 0.56 },
      L6: { x: 0.50, y: 0.57 },
      Pn: { x: 0.71, y: 0.44 },
      Sn: { x: 0.66, y: 0.49 },
      Ls: { x: 0.68, y: 0.54 },
      Li: { x: 0.67, y: 0.60 },
      PogS: { x: 0.65, y: 0.72 },
    };
  }

  it("satisfies Tweed triangle identity (FMA + IMPA + FMIA = 180°), acute L1-NB angle, signed mm distances, and advisory Kim EI", () => {
    expect(CEPH_LANDMARKS_CATALOG.length).toBeGreaterThanOrEqual(24);
    const lm = build24TestLandmarks();
    const metrics = computeCephalometricMetrics(lm, 1000, 1000, 10, "all");
    const byKey = new Map(metrics.map((m) => [m.key, m]));

    const sna = byKey.get("SNA")?.value ?? 0;
    const snb = byKey.get("SNB")?.value ?? 0;
    const anb = byKey.get("ANB")?.value ?? 0;
    expect(anb).toBeCloseTo(Number((sna - snb).toFixed(1)), 1);

    const fma = byKey.get("FMA")?.value ?? 0;
    const impa = byKey.get("IMPA")?.value ?? 0;
    const fmia = byKey.get("FMIA")?.value ?? 0;
    expect(Number((fma + impa + fmia).toFixed(1))).toBe(180);

    // L1_NB_DEG must be acute (< 90°), never supplementary ~155°
    const l1NbDeg = byKey.get("L1_NB_DEG")?.value ?? 0;
    expect(l1NbDeg).toBeGreaterThan(0);
    expect(l1NbDeg).toBeLessThan(90);
    expect(acuteAngleBetweenLines(lm.N, lm.B, lm.L1Apex, lm.L1Tip)).toBe(
      acuteAngleBetweenLines(lm.N, lm.B, lm.L1Tip, lm.L1Apex),
    );

    // Signed distance: anterior point is positive, posterior point is negative
    const antDist = pointToLineDistanceMm({ x: 0.65, y: 0.55 }, { x: 0.60, y: 0.25 }, { x: 0.60, y: 0.75 }, 1000, 1000, 10, 1);
    const postDist = pointToLineDistanceMm({ x: 0.55, y: 0.55 }, { x: 0.60, y: 0.25 }, { x: 0.60, y: 0.75 }, 1000, 1000, 10, 1);
    expect(antDist).toBe(5);
    expect(postDist).toBe(-5);

    // Downs, McNamara, Wits, and Kim's Advisory Extraction Index are computed
    expect(byKey.get("FACIAL_ANGLE")?.value).not.toBeNull();
    expect(byKey.get("CONVEXITY_DEG")?.value).not.toBeNull();
    expect(byKey.get("A_NPERP")?.value).not.toBeNull();
    expect(byKey.get("WITS_MM")?.value).not.toBeNull();
    expect(byKey.get("ODI")?.value).not.toBeNull();
    expect(byKey.get("APDI")?.value).not.toBeNull();
    expect(byKey.get("KIM_CF")?.value).not.toBeNull();
    expect(byKey.get("KIM_EI")?.value).toBeNull();
    expect(byKey.get("KIM_EI")?.labelAr).toContain("مؤشر استرشادي فقط");
  });

  it("blocks cephalometric approval when uncalibrated or < 24 landmarks, and recomputes metrics on the server", () => {
    const lm = build24TestLandmarks();

    const uncalibrated = validateAndRecomputeCephAnalysis({
      landmarks: lm,
      calibrationValid: false,
      pixelsPerMm: null,
      analysisSystem: "steiner",
    });
    expect(uncalibrated.validForApproval).toBe(false);

    const tooFew = validateAndRecomputeCephAnalysis({
      landmarks: { S: lm.S, N: lm.N, A: lm.A, B: lm.B },
      calibrationValid: true,
      pixelsPerMm: 10,
      analysisSystem: "steiner",
    });
    expect(tooFew.validForApproval).toBe(false);
    expect(tooFew.validLandmarkCount).toBe(4);

    const valid = validateAndRecomputeCephAnalysis({
      landmarks: lm,
      calibrationValid: true,
      pixelsPerMm: 10,
      analysisSystem: "steiner",
    });
    expect(valid.validForApproval).toBe(true);
    expect(valid.validLandmarkCount).toBeGreaterThanOrEqual(24);
    expect(valid.recomputedMetrics.length).toBeGreaterThan(5);
  });

  it("enforces dentition-stage guards on Bolton/Permanent Cast vs Mixed Dentition (Moyers / Tanaka-Johnston / Nance)", () => {
    const widths: Record<string, number> = {
      "16": 10.2, "15": 6.8, "14": 7.0, "13": 7.8, "12": 6.6, "11": 8.6,
      "21": 8.6, "22": 6.6, "23": 7.8, "24": 7.0, "25": 6.8, "26": 10.2,
      "46": 11.0, "45": 7.1, "44": 7.0, "43": 6.8, "42": 5.9, "41": 5.4,
      "31": 5.4, "32": 5.9, "33": 6.8, "34": 7.0, "35": 7.1, "36": 11.0,
    };

    const permBolton = computeBoltonAndSpace(widths, 74, 65, "permanent");
    expect(permBolton.dentitionGuardValid).toBe(true);
    expect(permBolton.anteriorRatio).toBeCloseTo(78.7, 1);
    expect(permBolton.overallRatio).toBeCloseTo(91.9, 1);

    // Mixed dentition must NOT compute Bolton ratios
    const mixedBlocked = computeBoltonAndSpace(widths, 74, 65, "mixed");
    expect(mixedBlocked.dentitionGuardValid).toBe(false);
    expect(mixedBlocked.anteriorRatio).toBeNull();
    expect(mixedBlocked.overallRatio).toBeNull();
    expect(mixedBlocked.dentitionGuardWarningAr).toContain("للإطباق الدائم");

    const castInp: PermanentCastInputs = {
      intercanineU: 34,
      intercanineL: 26,
      interpremolarU: 38,
      premolarDiameterPmdU: 41,
      intermolarU: 48,
      intermolarL: 44,
      anteriorArchLenU: 19,
      premolarBasalWidthU: 43,
      curveOfSpee: 1.5,
      overjet: 2.5,
      overbite: 2.0,
      littleContacts: [0.5, 0.5, 1.0, 0.5, 0.5],
      flWidths: { "42": 6.2, "41": 6.0, "31": 6.0, "32": 6.2 },
    };
    const permSuite = computePermanentModelSuite(widths, 74, 65, castInp, "permanent");
    expect(permSuite.pontPremolarIdeal).toBeCloseTo((30.4 * 100) / 80, 1);
    expect(permSuite.bolton.u12).not.toBeNull();
    expect(permSuite.ashleyHowePct).toBeCloseTo((43 / permSuite.bolton.u12!) * 100, 1);

    const mixedInputs: MixedDentitionInputs = {
      dentitionType: "mixed",
      sex: "male",
      moyersConfidence: 75,
      spaceMode: "quadrant",
      archPerimeterU: 72,
      archPerimeterL: 64,
      canineSource: "predicted",
      w12: 6.5, w11: 8.5, w21: 8.5, w22: 6.5,
      w42: 5.8, w41: 5.2, w31: 5.2, w32: 5.8, // sumLowerIncisors = 22.0 mm
      primaryUpperIncisorsSum: 23.0,
      primaryLowerIncisorsSum: 17.5,
      spaceUR: 22.0, spaceUL: 22.0, spaceLR: 21.5, spaceLL: 21.5,
      primaryCdeUR: 23.2, primaryCdeUL: 23.2, primaryCdeLR: 23.8, primaryCdeLL: 23.8,
      castRefToothUR: 7.0, castRefToothUL: 7.0, castRefToothLR: 7.5, castRefToothLL: 7.5,
      xrayRefToothUR: 7.7, xrayRefToothUL: 7.7, xrayRefToothLR: 8.2, xrayRefToothLL: 8.2,
      xrayCanineUR: 8.4, xrayCanineUL: 8.4, xrayCanineLR: 7.6, xrayCanineLL: 7.6,
      xrayPmUR: 15.2, xrayPmUL: 15.2, xrayPmLR: 15.4, xrayPmLL: 15.4,
      xrayMagFactor: 0.91,
      intercanineU: 31, intercanineL: 24, intermolarU: 45, intermolarL: 41, overjet: 3, overbite: 2,
    };
    const mixedRes = computeMixedDentitionSuite(mixedInputs);
    expect(mixedRes.dentitionGuardValid).toBe(true);
    expect(mixedRes.incisorRangeValid).toBe(true);
    expect(mixedRes.tjUpperQuad).toBe(22.0); // 22/2 + 11.0
    expect(mixedRes.tjLowerQuad).toBe(21.5); // 22/2 + 10.5
    expect(mixedRes.moyersUpperQuad).toBe(21.5); // Male 75th @ 22.0 mm

    // Out-of-range lower incisor sum triggers Moyers extrapolation notice & permanent dentition triggers stage warning
    const warnMixed = computeMixedDentitionSuite({
      ...mixedInputs,
      dentitionType: "permanent",
      w42: 7.5, w41: 7.0, w31: 7.0, w32: 7.5, // 29.0 mm (> 25.5)
    });
    expect(warnMixed.dentitionGuardValid).toBe(false);
    expect(warnMixed.incisorRangeValid).toBe(false);
    expect(warnMixed.incisorRangeWarningAr).toContain("19.5 – 25.5");
  });
});

describe("Deliverable #6 — CBCT DICOM & 3D STL/OBJ Validation + Media Magic Signatures", () => {
  function buildMinimalExplicitVrDicom(options: {
    transferSyntax?: string;
    pixelSpacing?: string;
    sliceThickness?: string;
  }): ArrayBuffer {
    const chunks: Uint8Array[] = [];
    // 128-byte preamble + "DICM"
    const preamble = new Uint8Array(132);
    preamble[128] = 0x44; // D
    preamble[129] = 0x49; // I
    preamble[130] = 0x43; // C
    preamble[131] = 0x4d; // M
    chunks.push(preamble);

    const pushShortTagAscii = (group: number, elem: number, vr: string, strVal: string) => {
      const padded = strVal.length % 2 === 1 ? `${strVal} ` : strVal;
      const body = new TextEncoder().encode(padded);
      const hdr = new Uint8Array(8);
      const dv = new DataView(hdr.buffer);
      dv.setUint16(0, group, true);
      dv.setUint16(2, elem, true);
      hdr[4] = vr.charCodeAt(0);
      hdr[5] = vr.charCodeAt(1);
      dv.setUint16(6, body.length, true);
      chunks.push(hdr, body);
    };

    const pushUint16Tag = (group: number, elem: number, val: number) => {
      const buf = new Uint8Array(10);
      const dv = new DataView(buf.buffer);
      dv.setUint16(0, group, true);
      dv.setUint16(2, elem, true);
      buf[4] = "U".charCodeAt(0);
      buf[5] = "S".charCodeAt(0);
      dv.setUint16(6, 2, true);
      dv.setUint16(8, val, true);
      chunks.push(buf);
    };

    if (options.transferSyntax) {
      pushShortTagAscii(0x0002, 0x0010, "UI", options.transferSyntax);
    }
    if (options.sliceThickness) {
      pushShortTagAscii(0x0018, 0x0050, "DS", options.sliceThickness);
    }
    pushShortTagAscii(0x0020, 0x0037, "DS", "1\\0\\0\\0\\1\\0");
    pushShortTagAscii(0x0028, 0x0008, "IS", "2"); // 2 frames
    pushUint16Tag(0x0028, 0x0010, 4); // Rows = 4
    pushUint16Tag(0x0028, 0x0011, 4); // Cols = 4
    if (options.pixelSpacing) {
      pushShortTagAscii(0x0028, 0x0030, "DS", options.pixelSpacing);
    }
    pushUint16Tag(0x0028, 0x0100, 16); // BitsAllocated = 16

    // PixelData (7FE0,0010) OW long VR: 4*4*2 frames * 2 bytes = 64 bytes
    const pxHdr = new Uint8Array(12);
    const pxDv = new DataView(pxHdr.buffer);
    pxDv.setUint16(0, 0x7fe0, true);
    pxDv.setUint16(2, 0x0010, true);
    pxHdr[4] = "O".charCodeAt(0);
    pxHdr[5] = "W".charCodeAt(0);
    pxDv.setUint32(8, 64, true);
    const pxBody = new Uint8Array(64);
    chunks.push(pxHdr, pxBody);

    const totalLen = chunks.reduce((acc, c) => acc + c.length, 0);
    const out = new Uint8Array(totalLen);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.length;
    }
    return out.buffer;
  }

  it("parses uncompressed Little-Endian DICOM metadata, flags uncalibrated volumes, and rejects compressed transfer syntaxes", () => {
    const calibratedBuf = buildMinimalExplicitVrDicom({
      transferSyntax: "1.2.840.10008.1.2.1",
      pixelSpacing: "0.3\\0.25",
      sliceThickness: "0.4",
    });
    const parsedCal = parseDicomSliceBuffer(calibratedBuf);
    expect(parsedCal.pixelSpacingMm).toEqual([0.25, 0.3]); // [dx (col), dy (row)]
    expect(parsedCal.imageOrientationCosines).toEqual([1, 0, 0, 0, 1, 0]);
    const volCal = slicesToCbctVolume([parsedCal], "test.dcm");
    expect(volCal.isCalibrated).toBe(true);
    expect(volCal.spacingMm).toEqual([0.25, 0.3, 0.4]);

    // Missing PixelSpacing => isCalibrated MUST be false
    const uncalBuf = buildMinimalExplicitVrDicom({
      transferSyntax: "1.2.840.10008.1.2.1",
    });
    const volUncal = slicesToCbctVolume([parseDicomSliceBuffer(uncalBuf)], "uncal.dcm");
    expect(volUncal.isCalibrated).toBe(false);

    // JPEG-Baseline compressed TransferSyntax MUST throw explicit error
    const compressedBuf = buildMinimalExplicitVrDicom({
      transferSyntax: "1.2.840.10008.1.2.4.50",
    });
    expect(() => parseDicomSliceBuffer(compressedBuf)).toThrow(/Unsupported DICOM Transfer Syntax/);
  });

  it("validates binary/ASCII STL, OBJ meshes, and server media magic signatures", () => {
    // Valid 1-triangle binary STL (84 + 50 = 134 bytes)
    const binStl = new ArrayBuffer(134);
    const dv = new DataView(binStl);
    dv.setUint32(80, 1, true);
    // Vertex 1 (0,0,0), Vertex 2 (10,0,0), Vertex 3 (0,10,0)
    dv.setFloat32(96, 0, true); dv.setFloat32(100, 0, true); dv.setFloat32(104, 0, true);
    dv.setFloat32(108, 10, true); dv.setFloat32(112, 0, true); dv.setFloat32(116, 0, true);
    dv.setFloat32(120, 0, true); dv.setFloat32(124, 10, true); dv.setFloat32(128, 0, true);

    const parsedStl = validateAndParseStlBuffer(binStl);
    expect(parsedStl.triangleCount).toBe(1);
    parsedStl.geometry.dispose();

    // Fake file named .stl or .dcm with arbitrary text MUST be rejected both in 3D parser & server upload signature
    const fakeBytes = Buffer.from("<html>malicious payload</html>", "utf8");
    expect(() => validateAndParseStlBuffer(fakeBytes.buffer.slice(fakeBytes.byteOffset, fakeBytes.byteOffset + fakeBytes.byteLength))).toThrow();
    expect(detectVerifiedOrthoMediaExtension("scan.stl", "model/stl", fakeBytes)).toBeNull();
    expect(detectVerifiedOrthoMediaExtension("slice.dcm", "application/dicom", fakeBytes)).toBeNull();
    expect(detectVerifiedOrthoMediaExtension("arch.stl", "model/stl", Buffer.from(binStl))).toBe("stl");

    // Valid OBJ mesh
    const validObj = [
      "v 0.0 0.0 0.0",
      "v 5.0 0.0 0.0",
      "v 0.0 5.0 0.0",
      "f 1 2 3",
    ].join("\n");
    const parsedObj = validateAndParseObjText(validObj);
    expect(parsedObj.triangleCount).toBe(1);
    expect(detectVerifiedOrthoMediaExtension("arch.obj", "model/obj", Buffer.from(validObj, "utf8"))).toBe("obj");
  });
});

describe("Deliverable #7 & #8 — Unified AQLAN AI Firewall, Gemini-4 Defaults & Complete Anonymization", () => {
  it("enforces gemini-4-hydrogen default, User-Agent aistudio-build, and Zero-PHI outbound firewall", async () => {
    expect(DEFAULT_GEMINI_MODEL).toBe("gemini-4-hydrogen");
    expect(resolveApprovedGeminiModelName("gemini-1.5-pro")).toBe("gemini-4-hydrogen");
    expect(resolveApprovedGeminiModelName("gemini-2.5-flash")).toBe("gemini-4-hydrogen");
    expect(resolveApprovedGeminiModelName("gemini-4-sonnet")).toBe("gemini-4-sonnet");

    let capturedHeaders: Record<string, string> = {};
    let capturedUrl = "";
    let capturedBody: Record<string, unknown> = {};
    const adapter = new GoogleGeminiAdapter();
    await adapter.chat(
      {
        messages: [{ role: "user", content: "Explain Bolton ratio in general" }],
        fetchImpl: (async (url: string | URL, init?: RequestInit) => {
          capturedUrl = String(url);
          capturedHeaders = (init?.headers as Record<string, string>) ?? {};
          capturedBody = JSON.parse(String(init?.body ?? "{}"));
          return new Response(
            JSON.stringify({ candidates: [{ content: { parts: [{ text: "77.2% anterior" }] } }] }),
            { status: 200 },
          );
        }) as typeof fetch,
      },
      {
        id: "gem-1",
        name: "Gemini",
        protocolType: "google-gemini",
        baseUrl: "https://generativelanguage.googleapis.com",
        apiEndpoint: null,
        apiKeyEnc: encryptSecret("AIzaTestKey0000000000"),
        model: "gemini-2.0-flash",
        models: ["gemini-4-hydrogen"],
        taskModels: {},
        organizationId: null,
        customHeaders: {},
        timeoutMs: 10000,
        maxTokens: 512,
        temperature: 0.4,
        enabled: true,
        priority: 1,
        isDefault: true,
        lastTestAt: null,
        lastTestOk: null,
        lastTestMessage: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    );
    expect(capturedUrl).toContain("models/gemini-4-hydrogen:generateContent");
    expect(capturedHeaders["User-Agent"]).toBe("aistudio-build");
    // gemini-4-* omits temperature per SDK guidance
    expect((capturedBody.generationConfig as Record<string, unknown>)?.temperature).toBeUndefined();

    // Zero-PHI firewall blocks clinic patient names, phones, MRNs, emails, dates of birth, and image/DICOM refs
    expect(detectClinicalPhiInPrompt("What is Tweed FMIA norm?", ["أحمد محمد", "ORTHO-501"]).blocked).toBe(false);
    expect(detectClinicalPhiInPrompt("خطة علاج أحمد محمد", ["أحمد محمد"]).blocked).toBe(true);
    expect(detectClinicalPhiInPrompt("Contact 771234567 for follow-up").blocked).toBe(true);
    expect(detectClinicalPhiInPrompt("Analyze /api/documents/44 radiograph").blocked).toBe(true);
    expect(detectClinicalPhiInPrompt("Patient DOB 2011-05-14").blocked).toBe(true);

    // Navigation helper respects RBAC flags
    expect(
      resolveOrthoNavigationHelper("افتح المالية والفواتير", {
        canViewPatients: true,
        canViewAppointments: true,
        canViewFinance: false,
        canManageSettings: false,
      }),
    ).toBeNull();
    expect(
      resolveOrthoNavigationHelper("افتح المالية والفواتير", {
        canViewPatients: true,
        canViewAppointments: true,
        canViewFinance: true,
        canManageSettings: false,
      })?.href,
    ).toBe("/finance");
  });

  it("completely scrubs patient PII, assigns deterministic EDU-XXXX code, and forces eye-mask on all extraoral views", () => {
    const rawCase = structuredClone(createDemoCases()[0]);
    rawCase.fullName = "سارة خالد العريقي";
    rawCase.caseNumber = "ORTHO-2026-088";
    rawCase.phone = "777123456";
    rawCase.email = "sara@example.com";
    rawCase.nationalId = "01019988776";
    rawCase.address = "تعز - شارع جمال";
    rawCase.guardianName = "خالد العريقي";
    rawCase.guardianPhone = "777654321";
    rawCase.intakeToken = "intake-secret-token-99";
    rawCase.chiefComplaintPatientWords = "أنا سارة خالد العريقي رقم ملفي ORTHO-2026-088 أرغب برصف الأسنان";
    rawCase.media = [
      {
        id: "m-eo-1",
        title: "Frontal Smile",
        stage: "T0",
        mediaKind: "photo",
        viewType: "extraoral_frontal_smile",
        originalUrl: "/orthocore/demo-ceph-t0.svg",
        captureDate: "2026-10-01",
        uploadDate: "2026-10-01",
        source: "camera",
        notes: "Private note for سارة خالد العريقي",
        calibration: { isCalibrated: false, pixelsPerMm: null, source: "none", unit: "mm" },
        editorState: {
          rotationDeg: 0,
          tiltDeg: 0,
          brightness: 100,
          contrast: 100,
          anonymizeBar: { enabled: false, yPct: 30, hPct: 12 },
          annotations: [],
        },
      },
      {
        id: "m-io-1",
        title: "Intraoral Frontal",
        stage: "T0",
        mediaKind: "photo",
        viewType: "intraoral_frontal",
        originalUrl: "/orthocore/demo-ceph-t0.svg",
        captureDate: "2026-10-01",
        uploadDate: "2026-10-01",
        source: "camera",
        notes: "",
        calibration: { isCalibrated: false, pixelsPerMm: null, source: "none", unit: "mm" },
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

    expect(isExtraoralView("extraoral_frontal_smile")).toBe(true);
    expect(isExtraoralView("extraoral_profile_right")).toBe(true);
    expect(isExtraoralView("intraoral_frontal")).toBe(false);

    const { scrubbedPatient, anonymizedCaseCode } = scrubCaseForAnonymizedExport(rawCase);
    expect(anonymizedCaseCode).toMatch(/^EDU-\d{4}$/);
    expect(buildDeterministicEduCaseCode(`${rawCase.id}:${rawCase.caseNumber}`)).toBe(anonymizedCaseCode);
    expect(scrubbedPatient.caseNumber).toBe(anonymizedCaseCode);
    expect(scrubbedPatient.phone).toBe("");
    expect(scrubbedPatient.email).toBe("");
    expect(scrubbedPatient.nationalId).toBe("");
    expect(scrubbedPatient.address).toBe("");
    expect(scrubbedPatient.guardianName).toBe("");
    expect(scrubbedPatient.guardianPhone).toBe("");
    expect(scrubbedPatient.intakeToken).toBe("");
    expect(JSON.stringify(scrubbedPatient)).not.toContain("سارة خالد العريقي");
    expect(JSON.stringify(scrubbedPatient)).not.toContain("ORTHO-2026-088");
    expect(JSON.stringify(scrubbedPatient)).not.toContain("777123456");

    const eoMedia = scrubbedPatient.media.find((m) => m.id === "m-eo-1");
    expect(eoMedia?.editorState?.anonymizeBar?.enabled).toBe(true);
  });
});

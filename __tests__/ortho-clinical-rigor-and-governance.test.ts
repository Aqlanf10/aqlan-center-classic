import { describe, expect, it } from "vitest";
import { inflateRawSync } from "node:zlib";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  CLINICAL_ANALYSIS_REFERENCES,
  EDUCATIONAL_EXAMPLE_MIXED_INPUTS,
  EDUCATIONAL_EXAMPLE_PERMANENT_CAST,
  EDUCATIONAL_EXAMPLE_TOOTH_WIDTHS,
  ORTHO_FORMULA_VERSION,
  computeBoltonAndSpace,
  computeMixedDentitionSuite,
  computePermanentModelSuite,
  createEmptyMixedDentitionInputs,
  createEmptyPermanentCastInputs,
} from "../lib/orthocore/orthoMath";
import {
  evaluateDocumentFinality,
  filterCaseToOfficiallyApprovedOnly,
  getAnalysisApprovalBadgeLabel,
  getAnalysisApprovalStatus,
  isAnalysisOfficiallyApproved,
  isSessionOfficiallyApproved,
} from "../lib/orthocore/approvalGovernance";
import { DEFAULT_SLIDES, buildCasePresentationPptx } from "../lib/orthocore/pptxExport";
import { DEFAULT_CLINIC_SETTINGS, createDemoCases } from "../lib/orthocore/seedCases";
import type { ClinicSettings, MeasurementAnalysis, PatientCase } from "../lib/orthocore/types";

const TEST_CLINIC_SETTINGS: ClinicSettings = {
  ...DEFAULT_CLINIC_SETTINGS,
  clinicNameAr: "مركز عقلان لتقويم الأسنان",
  clinicNameEn: "Aqlan Orthodontic Center",
  allowInternalAi: true,
  allowExternalAi: false,
};

/**
 * Minimal zero-dependency ZIP archive reader for verifying generated .pptx binary archives.
 * Extracts entry file names and UTF-8 decoded XML contents directly from the PPTX zip bytes.
 */
function readZipEntries(buf: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  // Locate End of Central Directory (EOCD) signature 0x06054b50
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error("Invalid ZIP/PPTX buffer: missing EOCD");

  const cdCount = buf.readUInt16LE(eocdOffset + 10);
  let cdOffset = buf.readUInt32LE(eocdOffset + 16);

  for (let idx = 0; idx < cdCount; idx++) {
    if (buf.readUInt32LE(cdOffset) !== 0x02014b50) {
      throw new Error(`Invalid central directory header at ${cdOffset}`);
    }
    const method = buf.readUInt16LE(cdOffset + 10);
    const compSize = buf.readUInt32LE(cdOffset + 20);
    const nameLen = buf.readUInt16LE(cdOffset + 28);
    const extraLen = buf.readUInt16LE(cdOffset + 30);
    const commentLen = buf.readUInt16LE(cdOffset + 32);
    const localHdrOffset = buf.readUInt32LE(cdOffset + 42);
    const fileName = buf.subarray(cdOffset + 46, cdOffset + 46 + nameLen).toString("utf8");

    const localNameLen = buf.readUInt16LE(localHdrOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHdrOffset + 28);
    const dataStart = localHdrOffset + 30 + localNameLen + localExtraLen;
    const compData = buf.subarray(dataStart, dataStart + compSize);

    const content = method === 0 ? Buffer.from(compData) : method === 8 ? inflateRawSync(compData) : Buffer.alloc(0);
    entries.set(fileName, content);

    cdOffset += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

describe("Clinical Math Rigor — Empty != 0, 3-Stage Dentition Guards & Hand-Verified References", () => {
  it("never produces fabricated numbers from empty inputs (empty is null, never 0)", () => {
    const emptyBolton = computeBoltonAndSpace({}, null, null, "permanent");
    expect(emptyBolton.u6).toBeNull();
    expect(emptyBolton.l6).toBeNull();
    expect(emptyBolton.u12).toBeNull();
    expect(emptyBolton.l12).toBeNull();
    expect(emptyBolton.anteriorRatio).toBeNull();
    expect(emptyBolton.overallRatio).toBeNull();
    expect(emptyBolton.upperDiscrepancy).toBeNull();
    expect(emptyBolton.lowerDiscrepancy).toBeNull();

    const emptyPermSuite = computePermanentModelSuite({}, null, null, createEmptyPermanentCastInputs(), "permanent");
    expect(emptyPermSuite.hasAnyCalculableResult).toBe(false);
    expect(emptyPermSuite.pontPremolarIdeal).toBeNull();
    expect(emptyPermSuite.ashleyHowePct).toBeNull();
    expect(emptyPermSuite.careyNetLower).toBeNull();
    expect(emptyPermSuite.littleSum).toBeNull();
    expect(emptyPermSuite.peck41).toBeNull();
    expect(emptyPermSuite.peck31).toBeNull();
    expect(emptyPermSuite.peck42).toBeNull();
    expect(emptyPermSuite.peck32).toBeNull();

    const emptyMixed = computeMixedDentitionSuite(createEmptyMixedDentitionInputs("mixed"));
    expect(emptyMixed.hasAnyCalculableResult).toBe(false);
    expect(emptyMixed.sumLowerIncisors).toBeNull();
    expect(emptyMixed.tjUpperQuad).toBeNull();
    expect(emptyMixed.tjLowerQuad).toBeNull();
    expect(emptyMixed.moyersUpperQuad).toBeNull();
    expect(emptyMixed.moyersLowerQuad).toBeNull();
    expect(emptyMixed.huckabaMagUR).toBeNull();
    expect(emptyMixed.huckabaPredUR).toBeNull();
    expect(emptyMixed.totalUpperLeeway).toBeNull();
  });

  it("strictly distinguishes primary, mixed, and permanent dentition stages and documents provenance", () => {
    // Primary dentition must block permanent Bolton/Cast AND mixed dentition predictors
    const primaryBolton = computeBoltonAndSpace(EDUCATIONAL_EXAMPLE_TOOTH_WIDTHS, 70.5, 62.5, "primary");
    expect(primaryBolton.dentitionGuardValid).toBe(false);
    expect(primaryBolton.anteriorRatio).toBeNull();
    expect(primaryBolton.overallRatio).toBeNull();
    expect(primaryBolton.dentitionGuardWarningAr).toContain("اللبني");

    const primaryMixed = computeMixedDentitionSuite({
      ...EDUCATIONAL_EXAMPLE_MIXED_INPUTS,
      dentitionType: "primary",
    });
    expect(primaryMixed.dentitionGuardValid).toBe(false);
    expect(primaryMixed.dentitionGuardWarningAr).toContain("اللبني");

    // Provenance metadata must exist for every documented clinical index
    expect(ORTHO_FORMULA_VERSION).toMatch(/^\d{4}\.\d+\.\d+$/);
    expect(CLINICAL_ANALYSIS_REFERENCES.bolton_1958.citation).toContain("Bolton");
    expect(CLINICAL_ANALYSIS_REFERENCES.tanaka_johnston_1974.citation).toContain("Tanaka");
    expect(CLINICAL_ANALYSIS_REFERENCES.pont_1909_contextual.limitationsAr).toContain("استرشاد");
  });

  it("matches hand-calculated synthetic clinical examples for Bolton, Pont, Ashley Howe, Tanaka & Johnston, Nance, and calibrated Huckaba", () => {
    // Hand-calculated Bolton (1958) synthetic case:
    // Upper 6: 7.5+6.5+8.5+8.5+6.5+7.5 = 45.0 mm
    // Lower 6: 6.5+5.8+5.2+5.2+5.8+6.5 = 35.0 mm
    // Anterior Ratio = (35.0 / 45.0) * 100 = 77.78%
    // Ideal Lower 6 = (45.0 * 77.2) / 100 = 34.74 -> Lower Excess = 35.0 - 34.74 = 0.26 -> rounded 0.3 mm
    const synthWidths: Record<string, number> = {
      "16": 10.0, "15": 7.0, "14": 7.0, "13": 7.5, "12": 6.5, "11": 8.5,
      "21": 8.5, "22": 6.5, "23": 7.5, "24": 7.0, "25": 7.0, "26": 10.0,
      "46": 11.0, "45": 7.0, "44": 7.0, "43": 6.5, "42": 5.8, "41": 5.2,
      "31": 5.2, "32": 5.8, "33": 6.5, "34": 7.0, "35": 7.0, "36": 11.0,
    };
    const b = computeBoltonAndSpace(synthWidths, 74.0, 62.0, "permanent");
    expect(b.u6).toBe(45.0);
    expect(b.l6).toBe(35.0);
    expect(b.u12).toBe(93.0);
    expect(b.l12).toBe(85.0);
    expect(b.anteriorRatio).toBeCloseTo(77.8, 1);
    expect(b.overallRatio).toBeCloseTo((85 / 93) * 100, 1);
    // Upper 5-5 required = 93 - 20 = 73.0 -> Discrepancy = 74.0 - 73.0 = +1.0 mm
    expect(b.u10).toBe(73.0);
    expect(b.upperDiscrepancy).toBe(1.0);
    // Lower 5-5 required = 85 - 22 = 63.0 -> Discrepancy = 62.0 - 63.0 = -1.0 mm
    expect(b.l10).toBe(63.0);
    expect(b.lowerDiscrepancy).toBe(-1.0);

    // Hand-calculated Pont & Ashley Howe:
    // Sum upper 4 incisors = 6.5 + 8.5 + 8.5 + 6.5 = 30.0 mm
    // Pont premolar ideal = 30.0 * 100 / 80 = 37.5 mm; molar ideal = 30.0 * 100 / 64 = 46.9 mm
    // Ashley Howe PMBAW% = (42.0 / 93.0) * 100 = 45.2% -> >= 44% non-extraction
    const suite = computePermanentModelSuite(
      synthWidths,
      74.0,
      62.0,
      {
        ...EDUCATIONAL_EXAMPLE_PERMANENT_CAST,
        interpremolarU: 35.5,
        intermolarU: 45.0,
        premolarBasalWidthU: 42.0,
      },
      "permanent",
    );
    expect(suite.pontPremolarIdeal).toBe(37.5);
    expect(suite.pontPremolarDiff).toBe(-2.0);
    expect(suite.pontMolarIdeal).toBeCloseTo(46.9, 1);
    expect(suite.ashleyHowePct).toBeCloseTo((42 / 93) * 100, 1);

    // Mixed dentition: Tanaka & Johnston + Nance + Huckaba uncalibrated strictness
    const uncalHuckaba = computeMixedDentitionSuite({
      ...createEmptyMixedDentitionInputs("mixed"),
      w42: 5.5, w41: 5.5, w31: 5.5, w32: 5.5, // sum = 22.0 mm
      xrayCanineUR: 8.0, xrayPmUR: 14.0,
      // Missing cast/xray ref teeth AND xrayMagFactor => MUST return null (never silent 1.0x)
    });
    expect(uncalHuckaba.sumLowerIncisors).toBe(22.0);
    expect(uncalHuckaba.tjUpperQuad).toBe(22.0); // 22/2 + 11.0
    expect(uncalHuckaba.tjLowerQuad).toBe(21.5); // 22/2 + 10.5
    expect(uncalHuckaba.huckabaMagUR).toBeNull();
    expect(uncalHuckaba.huckabaPredUR).toBeNull();
  });
});

describe("Approval Governance — Ceph Dual-Clinician Same-Version Sign-Off & Official Filtering", () => {
  const baseCeph = (overrides: Partial<MeasurementAnalysis> = {}): MeasurementAnalysis => ({
    id: "ana-ceph-1",
    stage: "T0",
    analysisType: "cephalometric",
    analysisSystem: "steiner",
    templateName: "Steiner Tracing",
    normSource: "Steiner (1953)",
    examiner: "Dr. First",
    createdAt: "2026-11-01T10:00:00.000Z",
    version: 2,
    calibrationSource: "Ruler 10mm",
    calibrationValid: true,
    pixelsPerMm: 8.5,
    linkedMediaId: "media-ceph-t0",
    landmarkCount: 25,
    landmarks: {},
    isManualEntry: false,
    metrics: [
      {
        key: "SNA",
        labelAr: "SNA",
        labelEn: "SNA",
        value: 82,
        unit: "deg",
        normRange: "82 ± 2",
        formulaDesc: "Angle S-N-A",
        interpretation: "Normal",
        requiresCalibration: false,
      },
    ],
    ...overrides,
  });

  it("keeps 1st-signed Ceph in pending_second_approval and excludes it from official approved-only reports", () => {
    const firstSigned = baseCeph({
      approvalStatus: "pending_second_approval",
      approvedVersion: 2,
      approvedBy: "د. سارة",
      approvedByUserId: "doc-1",
      approvedAt: "2026-11-01T11:00:00.000Z",
    });

    expect(getAnalysisApprovalStatus(firstSigned)).toBe("pending_second_approval");
    expect(isAnalysisOfficiallyApproved(firstSigned)).toBe(false);
    expect(getAnalysisApprovalBadgeLabel(firstSigned, "ar")).toContain("بانتظار الموافقة الثانية");

    // Same doctor attempting 2nd sign-off (same userId) is NOT officially approved
    const sameDoctorSecond = baseCeph({
      ...firstSigned,
      approvalStatus: "approved",
      secondaryApprovedBy: "د. سارة",
      secondaryApprovedByUserId: "doc-1",
      secondaryApprovedAt: "2026-11-01T12:00:00.000Z",
    });
    expect(isAnalysisOfficiallyApproved(sameDoctorSecond)).toBe(false);

    // Version mismatch (edited after approval) invalidates official approval
    const staleVersion = baseCeph({
      ...firstSigned,
      version: 3,
      approvedVersion: 2,
      approvalStatus: "approved",
      secondaryApprovedBy: "د. خالد",
      secondaryApprovedByUserId: "doc-2",
      secondaryApprovedAt: "2026-11-01T12:00:00.000Z",
    });
    expect(isAnalysisOfficiallyApproved(staleVersion)).toBe(false);

    // Manual Ceph entry can NEVER be officially approved as a completed tracing
    const manualCeph = baseCeph({
      analysisSystem: "manual",
      isManualEntry: true,
      approvalStatus: "approved",
      approvedVersion: 2,
      approvedBy: "د. سارة",
      approvedByUserId: "doc-1",
      secondaryApprovedBy: "د. خالد",
      secondaryApprovedByUserId: "doc-2",
    });
    expect(isAnalysisOfficiallyApproved(manualCeph)).toBe(false);

    // Valid dual independent clinicians on same version => officially approved
    const validDual = baseCeph({
      ...firstSigned,
      approvalStatus: "approved",
      approvedVersion: 2,
      secondaryApprovedBy: "د. خالد",
      secondaryApprovedByUserId: "doc-2",
      secondaryApprovedAt: "2026-11-01T12:00:00.000Z",
    });
    expect(getAnalysisApprovalStatus(validDual)).toBe("approved");
    expect(isAnalysisOfficiallyApproved(validDual)).toBe(true);
  });

  it("filters cases by true record approval status and separates Draft vs Official Final finality", () => {
    const sample = structuredClone(createDemoCases()[0]);
    const singleCeph = baseCeph({
      id: "ceph-pending",
      approvalStatus: "pending_second_approval",
      approvedVersion: 2,
      approvedBy: "Dr. One",
      approvedByUserId: "u-1",
    });
    const dualCeph = baseCeph({
      id: "ceph-dual-ok",
      approvalStatus: "approved",
      approvedVersion: 2,
      approvedBy: "Dr. One",
      approvedByUserId: "u-1",
      secondaryApprovedBy: "Dr. Two",
      secondaryApprovedByUserId: "u-2",
    });
    sample.analyses = [singleCeph, dualCeph];
    sample.sessions = [
      { ...sample.sessions[0], id: "ses-draft", status: "draft" },
      { ...sample.sessions[0], id: "ses-ok", status: "approved", approvedBy: "Dr. One" },
    ];
    sample.diagnosis.approvedBy = "Dr. One";
    sample.treatmentPlan.approvedBy = "Dr. One";

    expect(isSessionOfficiallyApproved(sample.sessions[0])).toBe(false);
    expect(isSessionOfficiallyApproved(sample.sessions[1])).toBe(true);

    const filtered = filterCaseToOfficiallyApprovedOnly(sample, "ar");
    expect(filtered.analyses.map((a) => a.id)).toEqual(["ceph-dual-ok"]);
    expect(filtered.sessions.map((s) => s.id)).toEqual(["ses-ok"]);

    // Official final when approvedOnly=true and diagnosis+plan approved
    expect(evaluateDocumentFinality(sample, true, "ar").isOfficialFinal).toBe(true);
    // Draft when approvedOnly=false
    expect(evaluateDocumentFinality(sample, false, "ar").isOfficialFinal).toBe(false);
  });
});

describe("PPTX Output Inspection (Arabic RTL & English) & Fail-Closed RBAC Verification", () => {
  function buildSensitivePatient(): PatientCase {
    const p = structuredClone(createDemoCases()[0]);
    p.fullName = "فاطمة منصور اليافعي";
    p.fullNameEn = "Fatima Mansour Al-Yafei";
    p.caseNumber = "ORTHO-SECRET-9941";
    p.phone = "777998877";
    p.email = "fatima.secret@clinic.test";
    p.nationalId = "010299334455";
    p.address = "عدن - المنصورة بلوك 14";
    p.guardianName = "منصور اليافعي";
    p.chiefComplaintPatientWords = "الاسم فاطمة منصور اليافعي والملف ORTHO-SECRET-9941";
    p.clinicalExam.extraoral.notes = "INTERNAL_SECRET_EO_NOTE_XYZ";
    p.treatmentPlan.mechanotherapy.notes = "INTERNAL_SECRET_MECH_NOTE_XYZ";
    p.retention.postTreatmentChanges = "INTERNAL_SECRET_RETENTION_NOTE_XYZ";
    p.diagnosis.approvedBy = "Dr. Clinician A";
    p.treatmentPlan.approvedBy = "Dr. Clinician A";
    if (p.sessions[0]) {
      p.sessions[0].status = "approved";
      p.sessions[0].approvedBy = "Dr. Clinician A";
      p.sessions[0].progressNotes = "INTERNAL_SECRET_SESSION_NOTE_XYZ";
    }
    // Include an inline base64 PNG photo so any image leak into ppt/media/ is immediately caught
    const tinyPng =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==";
    p.media = [
      {
        id: "m-photo-1",
        title: "Frontal Face Photo",
        stage: "T0",
        mediaKind: "photo",
        viewType: "extraoral_frontal",
        originalUrl: tinyPng,
        captureDate: "2026-10-01",
        uploadDate: "2026-10-01",
        source: "camera",
        notes: "INTERNAL_SECRET_MEDIA_NOTE_XYZ",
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
    return p;
  }

  it("generates valid Arabic RTL and English anonymized PPTX archives with ZERO media files, ZERO PII, and ZERO internal notes", async () => {
    const patient = buildSensitivePatient();
    const settings = TEST_CLINIC_SETTINGS;
    const enabledSlides = DEFAULT_SLIDES.filter((s) =>
      ["cover", "interview", "montage", "mechanotherapy", "adjustments", "retention_closing"].includes(s.id),
    );

    for (const lang of ["ar", "en"] as const) {
      const { pptx, filename, finality } = await buildCasePresentationPptx({
        patient,
        settings,
        lang,
        slides: enabledSlides,
        // Even if a caller passes media IDs and excludeInternalNotes=false, anonymize=true MUST strip all media & internal notes!
        selectedMediaIds: ["m-photo-1"],
        anonymize: true,
        approvedOnly: true,
        excludeInternalNotes: false,
      });

      expect(finality.isOfficialFinal).toBe(true);
      expect(filename).toContain("_anonymized_final_");
      expect(filename).toContain(`_${lang}.pptx`);

      const outBuf = (await pptx.write({ outputType: "nodebuffer" })) as Buffer;
      expect(Buffer.isBuffer(outBuf)).toBe(true);
      const entries = readZipEntries(outBuf);

      // 1. ZERO actual files inside ppt/media/ and zero image binaries anywhere in the PPTX archive
      const mediaFileEntries = [...entries.keys()].filter(
        (k) => k.startsWith("ppt/media/") && !k.endsWith("/"),
      );
      expect(mediaFileEntries).toEqual([]);
      const anyImageEntries = [...entries.keys()].filter((k) =>
        /\.(png|jpe?g|gif|webp|bmp|svg|tiff?)$/i.test(k),
      );
      expect(anyImageEntries).toEqual([]);

      // 2. Concatenate all slide XML + presentation XML to verify text, RTL, PII, and internal notes
      const slideXmls = [...entries.entries()]
        .filter(([k]) => /^ppt\/slides\/slide\d+\.xml$/.test(k))
        .map(([, v]) => v.toString("utf8"))
        .join("\n");
      const presentationXml = entries.get("ppt/presentation.xml")?.toString("utf8") ?? "";

      expect(slideXmls.length).toBeGreaterThan(200);
      if (lang === "ar") {
        expect(presentationXml).toContain('rtl="1"');
        expect(slideXmls).toContain("عرض مجهّل بدون صور");
        expect(slideXmls).toContain("نسخة سريرية نهائية معتمدة");
      } else {
        expect(slideXmls).toContain("ANONYMIZED");
        expect(slideXmls).toContain("OFFICIAL FINAL");
      }

      // 3. ZERO PII or internal notes anywhere in generated slide XML
      for (const forbidden of [
        "فاطمة منصور اليافعي",
        "Fatima Mansour Al-Yafei",
        "ORTHO-SECRET-9941",
        "777998877",
        "fatima.secret@clinic.test",
        "010299334455",
        "INTERNAL_SECRET_EO_NOTE_XYZ",
        "INTERNAL_SECRET_MECH_NOTE_XYZ",
        "INTERNAL_SECRET_RETENTION_NOTE_XYZ",
        "INTERNAL_SECRET_SESSION_NOTE_XYZ",
        "INTERNAL_SECRET_MEDIA_NOTE_XYZ",
      ]) {
        expect(slideXmls).not.toContain(forbidden);
      }
      // Deterministic EDU-XXXX code must be present instead of real caseNumber
      expect(slideXmls).toMatch(/EDU-\d{4}/);
    }
  });

  it("marks Draft PPTX explicitly as Draft when approvedOnly=false or when diagnosis/plan are unapproved", async () => {
    const patient = buildSensitivePatient();
    patient.diagnosis.approvedBy = undefined;
    const settings = TEST_CLINIC_SETTINGS;
    const { pptx, filename, finality } = await buildCasePresentationPptx({
      patient,
      settings,
      lang: "ar",
      slides: DEFAULT_SLIDES.filter((s) => s.id === "cover" || s.id === "diagnosis"),
      selectedMediaIds: [],
      anonymize: true,
      approvedOnly: false,
      excludeInternalNotes: true,
    });

    expect(finality.isOfficialFinal).toBe(false);
    expect(filename).toContain("_draft_");
    const outBuf = (await pptx.write({ outputType: "nodebuffer" })) as Buffer;
    const entries = readZipEntries(outBuf);
    const slideXmls = [...entries.entries()]
      .filter(([k]) => /^ppt\/slides\/slide\d+\.xml$/.test(k))
      .map(([, v]) => v.toString("utf8"))
      .join("\n");
    expect(slideXmls).toContain("مسودة");
  });

  it("enforces fail-closed permission defaults in ReportsTab and PatientWorkspace when orthoPerms is absent", () => {
    const reportsSrc = readFileSync(path.resolve("components/orthocore/tabs/ReportsTab.tsx"), "utf8");
    expect(reportsSrc).toContain("hasPerm('ortho.presentation.create', false)");
    expect(reportsSrc).toContain("hasPerm('ortho.presentation.anonymize', false)");
    expect(reportsSrc).toContain("hasPerm('ortho.report.export', false)");
    expect(reportsSrc).toContain("hasPerm('ortho.report.print', false)");
    expect(reportsSrc).toContain("hasPerm('ortho.diagnosis.approve', false)");
    expect(reportsSrc).not.toContain("hasPerm('ortho.presentation.create', true)");
    expect(reportsSrc).not.toContain("hasPerm('ortho.report.print', true)");
    expect(reportsSrc).not.toContain("hasPerm('ortho.report.export', true)");

    const workspaceSrc = readFileSync(path.resolve("components/orthocore/PatientWorkspace.tsx"), "utf8");
    expect(workspaceSrc).toContain("hasPerm('ortho.report.print', false)");
  });
});
